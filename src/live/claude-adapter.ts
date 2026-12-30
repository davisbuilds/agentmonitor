import { config } from '../config.js';
import type Database from 'better-sqlite3';
import type { EventRow } from '../db/queries.js';
import type { ContentBlock, ParsedMessage, ParsedSession } from '../parser/claude-code.js';
import { promptTitleFromTexts } from '../parser/session-title.js';
import { isSentByUser } from '../parser/user-message.js';
import { resolveContextWindow } from '../pricing/context-windows.js';
import {
  applyLivePrivacyPolicy,
  normalizeClaudeBlock,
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
import { liveStatusFromActivity } from './live-status.js';

export interface ClaudeHookLiveSyncResult {
  inserted_turns: number;
  inserted_items: number;
  live_status: string;
  last_item_at: string;
  fidelity: ProjectionFidelity;
  integration_mode: string;
}

export interface LiveSyncOptions {
  privacyPolicy?: LivePrivacyPolicy;
  /**
   * How many leading messages the browser write kept unchanged
   * (`insertParsedSession`'s messagesKept). Turns past it describe messages
   * that changed, so the stream is projected again from the start.
   */
  keptMessages?: number;
  forceResetLive?: boolean;
}

export interface ClaudeLiveSyncResult {
  inserted_turns: number;
  inserted_items: number;
  reset: boolean;
  live_status: string;
  last_item_at: string | null;
}

function parseMessageBlocks(message: ParsedMessage): ContentBlock[] {
  try {
    return JSON.parse(message.content) as ContentBlock[];
  } catch {
    return [{ type: 'text', text: message.content }];
  }
}

function resetLiveSession(db: Database.Database, sessionId: string): void {
  clearProjectedSessionStream(db, sessionId);
}

function parseMetadata(row: EventRow): Record<string, unknown> {
  try {
    const parsed = JSON.parse(row.metadata) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    return parsed as Record<string, unknown>;
  } catch {
    return {};
  }
}

function getString(metadata: Record<string, unknown>, key: string): string | undefined {
  const value = metadata[key];
  return typeof value === 'string' ? value : undefined;
}

function deriveTimestamp(row: EventRow): string {
  // WHY: SQLite emits UTC timestamps without an offset. Local parsing would shift them to the host
  // zone.
  const fallback = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(row.created_at)
    ? `${row.created_at.replace(' ', 'T')}Z`
    : row.created_at;
  return row.client_timestamp ?? fallback;
}

function deriveHookLiveStatus(row: EventRow, timestamp: string): string {
  if (row.event_type === 'session_end') return 'ended';
  return liveStatusFromActivity(timestamp);
}

function hookPromptText(metadata: Record<string, unknown>): string | null {
  const text = getString(metadata, 'message') ?? getString(metadata, 'prompt');
  return text !== undefined ? text : null;
}

function hookTitleFor(row: EventRow, metadata: Record<string, unknown>): string {
  if (row.event_type === 'user_prompt') {
    const prompt = hookPromptText(metadata)?.trim();
    if (prompt) return prompt.slice(0, 120);
  }
  if (row.event_type === 'tool_use' && row.tool_name) {
    return `Tool ${row.tool_name}`;
  }
  if (row.event_type === 'file_change') {
    const filePath = getString(metadata, 'file_path');
    if (filePath) return `Changed ${filePath}`;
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

const HOOK_FLATTENED_ARGUMENT_KEYS = ['command', 'file_path', 'pattern', 'query', 'url'] as const;

function hookToolCallPayload(row: EventRow, metadata: Record<string, unknown>): Record<string, unknown> {
  const { tool_input: toolInput, input, ...rest } = metadata;
  const flattened: Record<string, unknown> = {};
  for (const key of HOOK_FLATTENED_ARGUMENT_KEYS) {
    if (key in rest) {
      flattened[key] = rest[key];
      delete rest[key];
    }
  }
  return {
    ...rest,
    tool_name: row.tool_name ?? 'unknown',
    input: toolInput ?? input ?? (Object.keys(flattened).length > 0 ? flattened : null),
  };
}

function buildClaudeHookLiveItem(
  row: EventRow,
  metadata: Record<string, unknown>,
  createdAt: string,
): CanonicalLiveItem | null {
  const baseId = `claude-hook:${row.event_id ?? row.id}`;

  switch (row.event_type) {
    case 'user_prompt':
      return {
        kind: 'user_message',
        status: row.status,
        created_at: createdAt,
        source_item_id: baseId,
        payload: {
          text: hookPromptText(metadata) ?? '',
        },
      };
    case 'tool_use': {
      const toolUseId = getString(metadata, 'tool_use_id');
      return {
        kind: 'tool_call',
        status: row.status,
        created_at: createdAt,
        source_item_id: toolUseId ? `claude-hook:${toolUseId}:${row.event_id ?? row.id}` : baseId,
        payload: hookToolCallPayload(row, metadata),
      };
    }
    case 'file_change':
      return {
        kind: 'file_change',
        status: row.status,
        created_at: createdAt,
        source_item_id: baseId,
        payload: metadata,
      };
    case 'llm_response':
      return {
        kind: 'assistant_message',
        status: row.status,
        created_at: createdAt,
        source_item_id: baseId,
        payload: {
          summary: 'Model response',
          model: row.model,
          tokens_in: row.tokens_in,
          tokens_out: row.tokens_out,
          cache_read_tokens: row.cache_read_tokens,
          cache_write_tokens: row.cache_write_tokens,
          cost_usd: row.cost_usd,
        },
      };
    case 'response': {
      const text = getString(metadata, 'text') ?? getString(metadata, 'message');
      if (!text?.trim()) return null;
      return {
        kind: 'assistant_message',
        status: row.status,
        created_at: createdAt,
        source_item_id: baseId,
        payload: { text },
      };
    }
    case 'session_start':
    case 'turn_end':
    case 'session_end':
    case 'error':
    case 'instruction_load':
      return {
        kind: 'status_change',
        status: row.event_type,
        created_at: createdAt,
        source_item_id: baseId,
        payload: {
          event_type: row.event_type,
          status: row.status,
        },
      };
    default:
      return null;
  }
}

export function syncClaudeHookLiveEvent(
  db: Database.Database,
  row: EventRow,
  options: { privacyPolicy?: LivePrivacyPolicy } = {},
): ClaudeHookLiveSyncResult {
  const metadata = parseMetadata(row);
  const timestamp = deriveTimestamp(row);
  const liveStatus = deriveHookLiveStatus(row, timestamp);
  const privacyPolicy = options.privacyPolicy ?? {
    capturePrompts: config.live.capture.prompts,
    captureReasoning: config.live.capture.reasoning,
    captureToolArguments: config.live.capture.toolArguments,
    diffPayloadMaxBytes: config.live.diffPayloadMaxBytes,
  };

  const normalizedItem = buildClaudeHookLiveItem(row, metadata, timestamp);
  const item = normalizedItem ? applyLivePrivacyPolicy(normalizedItem, privacyPolicy) : null;
  const endedAt = row.event_type === 'session_end' ? timestamp : null;
  const prompt = row.event_type === 'user_prompt' ? hookPromptText(metadata) : null;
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
    && (existing.integration_mode === 'claude-jsonl' || existing.file_path !== null);

  upsertProjectedSessionIncrement(db, {
    id: row.session_id,
    agent: 'claude',
    project: row.project,
    first_message: firstMessage,
    started_at: timestamp,
    ended_at: endedAt,
    message_count_delta: messageCount,
    user_message_count_delta: userMessageCount,
    live_status: liveStatus,
    last_item_at: timestamp,
  }, {
    integration_mode: 'claude-hook',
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
      fidelity: stored?.fidelity ?? existing.fidelity ?? 'full',
      integration_mode: stored?.integration_mode ?? existing.integration_mode ?? 'claude-jsonl',
    };
  }

  let insertedTurns = 0;
  let insertedItems = 0;
  if (item) {
    const sourceTurnId = `claude-hook:${row.event_id ?? row.id}`;
    const turn = ensureProjectedTurn(db, row.session_id, {
      agent_type: 'claude',
      source_turn_id: sourceTurnId,
      status: row.status,
      title: hookTitleFor(row, metadata),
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
    integration_mode: 'claude-hook',
  };
}

export function syncClaudeLiveSession(
  db: Database.Database,
  parsed: ParsedSession,
  options: LiveSyncOptions = {},
): ClaudeLiveSyncResult {
  const sessionId = parsed.metadata.session_id;
  const sourceTurnPrefix = 'claude-message:';
  let startOrdinal = nextMessageTurnOrdinal(db, sessionId, sourceTurnPrefix);
  let reset = false;
  const hasForeignProjectedStream = db.prepare(`
    SELECT EXISTS (
      SELECT 1 FROM session_turns
      WHERE session_id = ?
        AND (source_turn_id IS NULL OR source_turn_id NOT LIKE 'claude-message:%')
    ) OR EXISTS (
      SELECT 1 FROM session_items
      WHERE session_id = ? AND turn_id IS NULL
    )
  `).pluck().get(sessionId, sessionId) === 1;

  if (options.forceResetLive
    || hasForeignProjectedStream
    || parsed.metadata.message_count < startOrdinal
    || (options.keptMessages !== undefined && options.keptMessages < startOrdinal)) {
    resetLiveSession(db, sessionId);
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
    const items = blocks.map(block => normalizeClaudeBlock(
      message.role === 'user' ? 'user' : 'assistant',
      block,
      message.timestamp ?? undefined,
    )).filter(item => item !== null);
    if (items.length === 0) continue;

    const sourceTurnId = `${sourceTurnPrefix}${message.ordinal}`;
    const titleBlock = blocks.find(block => block.type === 'text' && typeof block.text === 'string' && block.text.trim());
    const title = titleBlock?.text?.trim().slice(0, 120) || `${message.role} message ${message.ordinal + 1}`;

    const turnId = insertProjectedTurn(db, sessionId, {
      agent_type: parsed.metadata.agent,
      source_turn_id: sourceTurnId,
      status: 'completed',
      title,
      started_at: message.timestamp,
      ended_at: message.timestamp,
    });
    insertedTurns++;

    for (const [itemOrdinal, normalizedItem] of items.entries()) {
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

  const liveStatus = liveStatusFromActivity(parsed.metadata.ended_at);
  const usedTokens = parsed.metadata.context_used_tokens ?? null;
  const contextWindow = usedTokens != null
    ? resolveContextWindow({
        agent: parsed.metadata.agent,
        model: parsed.metadata.model,
        reportedWindow: parsed.metadata.context_window_reported,
        observedTokens: usedTokens,
      })
    : null;
  const contextWindowSource = contextWindow != null
    ? (parsed.metadata.context_window_reported != null ? 'reported' : 'inferred')
    : null;
  upsertProjectedSessionSnapshot(db, {
    id: sessionId,
    agent: parsed.metadata.agent,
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
    integration_mode: 'claude-jsonl',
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
