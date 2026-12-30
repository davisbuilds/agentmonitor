import type Database from 'better-sqlite3';
import { config } from '../config.js';
import type { IntegrationMode } from '../contracts/integration-modes.js';
import type { EventRow } from '../db/queries.js';
import type { ContentBlock, ParsedSession, ParsedMessage } from '../parser/claude-code.js';
import {
  applyLivePrivacyPolicy,
  normalizeClaudeBlock,
  normalizeInterAgentBlock,
  normalizeCodexItem,
  type CanonicalLiveItem,
  type LivePrivacyPolicy,
} from './normalize.js';
import {
  clearProjectedSessionStream,
  ensureProjectedItem,
  ensureProjectedTurn,
  FULL_PROJECTION_CAPABILITIES,
  insertProjectedItem,
  insertProjectedTurn,
  nextMessageTurnOrdinal,
  SUMMARY_LIVE_PROJECTION_CAPABILITIES,
  upsertProjectedSessionIncrement,
  upsertProjectedSessionSnapshot,
  type ProjectionFidelity,
} from './projector.js';
import { messageFinder } from '../db/item-references.js';
import type { ClaudeLiveSyncResult, LiveSyncOptions } from './claude-adapter.js';
import { resolveContextWindow } from '../pricing/context-windows.js';
import { CODEX_AUTO_REVIEW_MODEL, isCodexAppJobPrompt, promptTitleFromTexts } from '../parser/session-title.js';
import { isSentByUser } from '../parser/user-message.js';
import { liveStatusFromActivity } from './live-status.js';

export interface CodexSummaryLiveSyncResult {
  inserted_turns: number;
  inserted_items: number;
  live_status: string;
  last_item_at: string;
  fidelity: ProjectionFidelity;
  integration_mode: string;
}

function parseMetadata(row: EventRow): Record<string, unknown> {
  try {
    const parsed = JSON.parse(row.metadata) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    return parsed as Record<string, unknown>;
  } catch {
    return {};
  }
}

function getString(metadata: Record<string, unknown>, key: string): string | undefined {
  const value = metadata[key];
  return typeof value === 'string' ? value : undefined;
}

function getBoolean(metadata: Record<string, unknown>, key: string): boolean | undefined {
  const value = metadata[key];
  return typeof value === 'boolean' ? value : undefined;
}

function getCodexText(metadata: Record<string, unknown>): string | undefined {
  return getString(metadata, 'text')
    ?? getString(metadata, 'message')
    ?? getString(metadata, 'content_preview')
    ?? getString(metadata, 'output');
}

function getResponseItemType(metadata: Record<string, unknown>): string | undefined {
  return getString(metadata, 'response_item_type');
}

function getOtelEventName(metadata: Record<string, unknown>): string | undefined {
  return getString(metadata, 'otel_event_name');
}

function getSourceItemId(row: EventRow, metadata: Record<string, unknown>, suffix?: string): string {
  const callId = getString(metadata, 'call_id');
  if (callId && suffix) return `${callId}:${suffix}`;
  return row.event_id ?? `codex-event:${row.id}`;
}

function deriveTimestamp(row: EventRow): string {
  // WHY: SQLite emits UTC timestamps without an offset. Local parsing would shift them to the host
  // zone.
  const fallback = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(row.created_at)
    ? `${row.created_at.replace(' ', 'T')}Z`
    : row.created_at;
  return row.client_timestamp ?? fallback;
}

function deriveLiveStatus(row: EventRow, timestamp: string): string {
  if (row.event_type === 'session_end') return 'ended';
  return liveStatusFromActivity(timestamp);
}

function integrationModeFor(row: EventRow): IntegrationMode {
  return row.source === 'otel' ? 'codex-otel' : 'codex-summary';
}

function titleFor(row: EventRow, metadata: Record<string, unknown>): string {
  if (row.event_type === 'user_prompt' && typeof metadata.message === 'string' && metadata.message.trim()) {
    return metadata.message.trim().slice(0, 120);
  }
  if (row.event_type === 'response') {
    const responseText = getCodexText(metadata);
    const responseItemType = getResponseItemType(metadata);
    if (responseText?.trim()) return responseText.trim().slice(0, 120);
    if (responseItemType) return responseItemType.replace(/_/g, ' ');
    return 'Response item';
  }
  if (row.event_type === 'tool_use' && row.tool_name) {
    return getOtelEventName(metadata) === 'codex.tool_result'
      ? `Tool result ${row.tool_name}`
      : `Tool ${row.tool_name}`;
  }
  if (row.event_type === 'file_change' && typeof metadata.file_path === 'string') {
    return `Changed ${metadata.file_path}`;
  }
  if (row.event_type === 'llm_response' && row.model) {
    return `Model response (${row.model})`;
  }
  if (row.event_type === 'session_start') return 'Session started';
  if (row.event_type === 'turn_end') return 'Turn ended';
  if (row.event_type === 'session_end') return 'Session ended';
  if (row.event_type === 'error') return 'Error';
  return row.event_type.replace(/_/g, ' ');
}

function buildCodexToolItem(row: EventRow, metadata: Record<string, unknown>, createdAt: string): CanonicalLiveItem {
  const otelEventName = getOtelEventName(metadata);

  if (otelEventName === 'codex.tool_result') {
    return normalizeCodexItem({
      type: 'tool_result',
      id: getSourceItemId(row, metadata, 'result'),
      created_at: createdAt,
      status: row.status,
      payload: {
        tool_name: row.tool_name ?? 'unknown',
        call_id: getString(metadata, 'call_id'),
        output: getString(metadata, 'output') ?? getString(metadata, 'content_preview') ?? '',
        success: getBoolean(metadata, 'success'),
        mcp_server: getString(metadata, 'mcp_server'),
        mcp_server_origin: getString(metadata, 'mcp_server_origin'),
      },
    })!;
  }

  return normalizeCodexItem({
    type: 'mcpToolCall',
    id: getSourceItemId(row, metadata, otelEventName === 'codex.tool_decision' ? 'decision' : undefined),
    created_at: createdAt,
    status: row.status,
    payload: {
      tool_name: row.tool_name ?? 'unknown',
      input: metadata.arguments ?? metadata.input ?? null,
      ...metadata,
    },
  })!;
}

function buildCodexResponseItem(row: EventRow, metadata: Record<string, unknown>, createdAt: string): CanonicalLiveItem | null {
  const responseItemType = getResponseItemType(metadata);
  const text = getCodexText(metadata);
  const baseId = row.event_id ?? `codex-event:${row.id}`;

  switch (responseItemType) {
    case 'message_from_user':
      return normalizeCodexItem({
        type: 'user_message',
        id: baseId,
        created_at: createdAt,
        status: row.status,
        payload: { text: text ?? '' },
      });
    case 'assistant_message':
    case 'agent_message':
    case 'message_from_assistant':
      return normalizeCodexItem({
        type: 'assistant_message',
        id: baseId,
        created_at: createdAt,
        status: row.status,
        payload: { text: text ?? '', item_type: responseItemType },
      });
    case 'reasoning':
    case 'reasoning_summary_delta':
    case 'reasoning_content_delta':
    case 'reasoning_summary_part_added':
      // WHY: Encrypted reasoning has no renderable text.
      if (!text?.trim()) return null;
      return normalizeCodexItem({
        type: 'reasoning',
        id: baseId,
        created_at: createdAt,
        status: row.status,
        payload: { text: text ?? '', item_type: responseItemType },
      });
    case 'local_shell_call':
      return normalizeCodexItem({
        type: 'commandExecution',
        id: baseId,
        created_at: createdAt,
        status: row.status,
        payload: {
          command: metadata.arguments ?? metadata.input ?? text ?? '',
          item_type: responseItemType,
          ...metadata,
        },
      });
    case 'function_call':
    case 'tool_search_call':
    case 'custom_tool_call':
    case 'web_search_call':
    case 'image_generation_call':
      return normalizeCodexItem({
        type: 'mcpToolCall',
        id: baseId,
        created_at: createdAt,
        status: row.status,
        payload: {
          tool_name: row.tool_name ?? responseItemType,
          input: metadata.arguments ?? metadata.input ?? null,
          item_type: responseItemType,
          ...metadata,
        },
      });
    case 'function_call_output':
    case 'tool_search_output':
    case 'custom_tool_call_output':
      return normalizeCodexItem({
        type: 'tool_result',
        id: baseId,
        created_at: createdAt,
        status: row.status,
        payload: {
          tool_name: row.tool_name ?? responseItemType,
          content: text ?? '',
          item_type: responseItemType,
        },
      });
    default:
      if (text) {
        return normalizeCodexItem({
          type: 'assistant_message',
          id: baseId,
          created_at: createdAt,
          status: row.status,
          payload: {
            text,
            item_type: responseItemType ?? 'response',
          },
        });
      }
      return null;
  }
}

export function buildCodexSummaryLiveItem(row: EventRow, metadata = parseMetadata(row)): CanonicalLiveItem | null {
  const createdAt = deriveTimestamp(row);

  switch (row.event_type) {
    case 'user_prompt':
      return normalizeCodexItem({
        type: 'user_message',
        id: row.event_id ?? `codex-event:${row.id}`,
        created_at: createdAt,
        status: row.status,
        payload: {
          text: typeof metadata.message === 'string' ? metadata.message : '',
        },
      });
    case 'tool_use':
      return buildCodexToolItem(row, metadata, createdAt);
    case 'response':
      return buildCodexResponseItem(row, metadata, createdAt);
    case 'file_change':
      return normalizeCodexItem({
        type: 'fileChange',
        id: row.event_id ?? `codex-event:${row.id}`,
        created_at: createdAt,
        status: row.status,
        payload: metadata,
      });
    case 'llm_response':
      return normalizeCodexItem({
        type: 'assistant_message',
        id: row.event_id ?? `codex-event:${row.id}`,
        created_at: createdAt,
        status: row.status,
        payload: {
          summary: 'Model response',
          model: row.model,
          event_kind: getString(metadata, 'event_kind'),
          tokens_in: row.tokens_in,
          tokens_out: row.tokens_out,
          cache_read_tokens: row.cache_read_tokens,
          cache_write_tokens: row.cache_write_tokens,
          cost_usd: row.cost_usd,
          reasoning_token_count: metadata.reasoning_token_count,
          tool_token_count: metadata.tool_token_count,
        },
      });
    case 'session_start':
    case 'turn_end':
    case 'session_end':
    case 'error':
      return normalizeCodexItem({
        type: 'status',
        id: row.event_id ?? `codex-event:${row.id}`,
        created_at: createdAt,
        status: row.event_type,
        payload: {
          event_type: row.event_type,
          status: row.status,
        },
      });
    default:
      return null;
  }
}

export function normalizeCodexExporterRecord(input: {
  type: string;
  created_at?: string;
  id?: string;
  status?: string;
  payload?: Record<string, unknown>;
}): CanonicalLiveItem | null {
  return normalizeCodexItem(input);
}

/**
 * A thread Codex runs on its own: an app job (named by its prompt) or an
 * approval review (named by its reviewer model, since it sends no prompt).
 * Neither leaves a rollout, and neither is a session someone started.
 */
function isCodexInternalThread(row: EventRow, prompt: string | null): boolean {
  return row.model === CODEX_AUTO_REVIEW_MODEL || (prompt !== null && isCodexAppJobPrompt(prompt));
}

export function syncCodexSummaryLiveEvent(
  db: Database.Database,
  row: EventRow,
  options: { privacyPolicy?: LivePrivacyPolicy } = {},
): CodexSummaryLiveSyncResult {
  const metadata = parseMetadata(row);
  const timestamp = deriveTimestamp(row);
  const liveStatus = deriveLiveStatus(row, timestamp);
  const integrationMode = integrationModeFor(row);
  const privacyPolicy = options.privacyPolicy ?? {
    capturePrompts: config.live.capture.prompts,
    captureReasoning: config.live.capture.reasoning,
    captureToolArguments: config.live.capture.toolArguments,
    diffPayloadMaxBytes: config.live.diffPayloadMaxBytes,
  };

  const normalizedItem = buildCodexSummaryLiveItem(row, metadata);
  const item = normalizedItem ? applyLivePrivacyPolicy(normalizedItem, privacyPolicy) : null;
  const endedAt = row.event_type === 'session_end' ? timestamp : null;
  const prompt = row.event_type === 'user_prompt' && typeof metadata.message === 'string'
    ? metadata.message
    : null;
  const firstMessage = prompt === null ? null : promptTitleFromTexts([prompt]);
  const messageCount = item && (item.kind === 'user_message' || item.kind === 'assistant_message') ? 1 : 0;
  const sent = prompt === null || isSentByUser([{ type: 'text', text: prompt }]);
  const userMessageCount = item?.kind === 'user_message' && sent ? 1 : 0;
  const existing = db.prepare(`
    SELECT integration_mode, fidelity, file_path
    FROM browsing_sessions
    WHERE id = ?
  `).get(row.session_id) as {
    integration_mode: string | null;
    fidelity: ProjectionFidelity | null;
    file_path: string | null;
  } | undefined;
  const isTranscriptBacked = existing !== undefined
    && (existing.integration_mode === 'codex-jsonl' || existing.file_path !== null);

  upsertProjectedSessionIncrement(db, {
    id: row.session_id,
    agent: 'codex',
    project: row.project,
    first_message: firstMessage,
    started_at: timestamp,
    ended_at: endedAt,
    message_count_delta: messageCount,
    user_message_count_delta: userMessageCount,
    live_status: liveStatus,
    last_item_at: timestamp,
    relationship_type: isCodexInternalThread(row, prompt) ? 'internal' : null,
  }, {
    integration_mode: integrationMode,
    fidelity: 'summary',
    capabilities: SUMMARY_LIVE_PROJECTION_CAPABILITIES,
  }, {
    clearEndedAtOnActive: true,
  });

  const stored = db.prepare(`
    SELECT live_status, last_item_at, fidelity, integration_mode
    FROM browsing_sessions
    WHERE id = ?
  `).get(row.session_id) as {
    live_status: string | null;
    last_item_at: string | null;
    fidelity: ProjectionFidelity | null;
    integration_mode: string | null;
  } | undefined;

  if (isTranscriptBacked) {
    return {
      inserted_turns: 0,
      inserted_items: 0,
      live_status: stored?.live_status ?? liveStatus,
      last_item_at: stored?.last_item_at ?? timestamp,
      fidelity: stored?.fidelity ?? existing.fidelity ?? 'summary',
      integration_mode: stored?.integration_mode ?? existing.integration_mode ?? integrationMode,
    };
  }

  let insertedTurns = 0;
  let insertedItems = 0;
  if (item) {
    const sourceTurnId = row.event_id ?? `codex-event:${row.id}`;
    const turn = ensureProjectedTurn(db, row.session_id, {
      agent_type: row.agent_type,
      source_turn_id: sourceTurnId,
      status: row.status,
      title: titleFor(row, metadata),
      started_at: timestamp,
      ended_at: endedAt ?? timestamp,
    });
    insertedTurns = turn.inserted ? 1 : 0;
    insertedItems = ensureProjectedItem(db, row.session_id, turn.id, {
      ordinal: 0,
      source_item_id: item.source_item_id ?? sourceTurnId,
      kind: item.kind,
      status: item.status ?? row.status,
      payload: item.payload,
      created_at: item.created_at ?? timestamp,
    }) ? 1 : 0;
  }

  return {
    inserted_turns: insertedTurns,
    inserted_items: insertedItems,
    live_status: stored?.live_status ?? liveStatus,
    last_item_at: stored?.last_item_at ?? timestamp,
    fidelity: 'summary',
    integration_mode: integrationMode,
  };
}


function parseMessageBlocks(message: ParsedMessage): ContentBlock[] {
  try {
    return JSON.parse(message.content) as ContentBlock[];
  } catch {
    return [{ type: 'text', text: message.content }];
  }
}

export function syncCodexLiveSession(
  db: Database.Database,
  parsed: ParsedSession,
  options: LiveSyncOptions = {},
): ClaudeLiveSyncResult {
  const sessionId = parsed.metadata.session_id;
  const sourceTurnPrefix = 'codex-message:';
  let startOrdinal = nextMessageTurnOrdinal(db, sessionId, sourceTurnPrefix);
  let reset = false;
  const hasForeignProjectedStream = db.prepare(`
    SELECT EXISTS (
      SELECT 1 FROM session_turns
      WHERE session_id = ?
        AND (source_turn_id IS NULL OR source_turn_id NOT LIKE 'codex-message:%')
    ) OR EXISTS (
      SELECT 1 FROM session_items
      WHERE session_id = ? AND turn_id IS NULL
    )
  `).pluck().get(sessionId, sessionId) === 1;

  if (options.forceResetLive
    || hasForeignProjectedStream
    || parsed.metadata.message_count < startOrdinal
    || (options.keptMessages !== undefined && options.keptMessages < startOrdinal)) {
    clearProjectedSessionStream(db, sessionId);
    reset = true;
    startOrdinal = 0;
  }

  let insertedTurns = 0;
  let insertedItems = 0;
  const privacyPolicy = options.privacyPolicy ?? {
    capturePrompts: config.live.capture.prompts,
    captureReasoning: config.live.capture.reasoning,
    captureToolArguments: config.live.capture.toolArguments,
    diffPayloadMaxBytes: config.live.diffPayloadMaxBytes,
  };

  const findMessage = messageFinder(db);
  for (const message of parsed.messages) {
    if (message.ordinal < startOrdinal) continue;
    const blocks = parseMessageBlocks(message);
    const items = blocks.map(block => block.type === 'agent_message'
      ? normalizeInterAgentBlock(block, message.timestamp ?? undefined)
      : normalizeClaudeBlock(
        message.role === 'user' ? 'user' : 'assistant',
        block,
        block.timestamp ?? message.timestamp ?? undefined,
      )).filter(item => item !== null);
    if (items.length === 0) continue;

    const sourceTurnId = `${sourceTurnPrefix}${message.ordinal}`;
    const titleBlock = blocks.find(block => block.type === 'text' && typeof block.text === 'string' && block.text.trim());
    const agentBlock = blocks.find(block => block.type === 'agent_message');
    const title = titleBlock?.text?.trim().slice(0, 120)
      || (agentBlock ? `${agentBlock.author} → ${agentBlock.recipient}` : `${message.role} message ${message.ordinal + 1}`);

    const turnId = insertProjectedTurn(db, sessionId, {
      agent_type: 'codex',
      source_turn_id: sourceTurnId,
      status: 'completed',
      title,
      started_at: message.timestamp,
      ended_at: message.timestamp,
    });
    insertedTurns++;

    for (const [itemOrdinal, normalizedItem] of items.entries()) {
      // WHY: Codex uses the developer role for injected instructions; showing it as an assistant
      // reply would misidentify the author.
      if (message.role === 'developer' && normalizedItem.kind === 'assistant_message') {
        normalizedItem.kind = 'instructions';
      }
      const normalized = applyLivePrivacyPolicy(normalizedItem, privacyPolicy);

      insertProjectedItem(db, sessionId, turnId, {
        ordinal: itemOrdinal,
        source_item_id: normalized.source_item_id ?? `${sourceTurnId}:item:${itemOrdinal}`,
        kind: normalized.kind,
        status: normalized.status ?? 'success',
        payload: normalized.payload,
        created_at: normalized.created_at ?? message.timestamp,
      }, findMessage);
      insertedItems++;
    }
  }

  // WHY: Continued parses attach late results to the same original turn as a whole-file parse.
  const turnFor = db.prepare('SELECT id FROM session_turns WHERE session_id = ? AND source_turn_id = ?');
  const itemCount = db.prepare('SELECT COUNT(*) AS n FROM session_items WHERE turn_id = ?');
  for (const receipt of parsed.receipts ?? []) {
    const sourceTurnId = `${sourceTurnPrefix}${receipt.ordinal}`;
    const turn = turnFor.get(sessionId, sourceTurnId) as { id: number } | undefined;
    const normalizedItem = turn ? normalizeClaudeBlock('assistant', receipt.block, receipt.block.timestamp) : null;
    if (!turn || !normalizedItem) continue;
    const ordinal = (itemCount.get(turn.id) as { n: number }).n;
    const normalized = applyLivePrivacyPolicy(normalizedItem, privacyPolicy);
    insertProjectedItem(db, sessionId, turn.id, {
      ordinal,
      source_item_id: normalized.source_item_id ?? `${sourceTurnId}:item:${ordinal}`,
      kind: normalized.kind,
      status: normalized.status ?? 'success',
      payload: normalized.payload,
      created_at: normalized.created_at ?? receipt.block.timestamp ?? null,
    }, findMessage);
    insertedItems++;
  }

  const liveStatus = liveStatusFromActivity(parsed.metadata.ended_at);
  const usedTokens = parsed.metadata.context_used_tokens ?? null;
  const contextWindow = usedTokens != null
    ? resolveContextWindow({
        agent: 'codex',
        model: parsed.metadata.model,
        reportedWindow: parsed.metadata.context_window_reported,
        observedTokens: usedTokens,
        codexDefaultWindow: config.contextWindow.codexDefault,
      })
    : null;
  const contextWindowSource = contextWindow != null
    ? (parsed.metadata.context_window_reported != null ? 'reported' : 'inferred')
    : null;
  upsertProjectedSessionSnapshot(db, {
    id: sessionId,
    agent: 'codex',
    project: parsed.metadata.project,
    first_message: parsed.metadata.first_message,
    started_at: parsed.metadata.started_at,
    ended_at: parsed.metadata.ended_at,
    message_count: parsed.metadata.message_count,
    user_message_count: parsed.metadata.user_message_count,
    live_status: liveStatus,
    last_item_at: parsed.metadata.ended_at,
    context_used_tokens: usedTokens,
    context_window_tokens: contextWindow,
    context_window_source: contextWindowSource,
  }, {
    integration_mode: 'codex-jsonl',
    fidelity: 'full',
    capabilities: FULL_PROJECTION_CAPABILITIES,
  });

  return {
    inserted_turns: insertedTurns,
    inserted_items: insertedItems,
    reset,
    live_status: liveStatus,
    last_item_at: parsed.metadata.ended_at,
  };
}
