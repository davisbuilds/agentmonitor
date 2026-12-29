
import type Database from 'better-sqlite3';
import { config } from '../config.js';
import type { ContentBlock, ParsedSession, ParsedSessionMetadata, ParsedMessage } from '../parser/claude-code.js';
import { resolveContextWindow } from '../pricing/context-windows.js';
import { applyLivePrivacyPolicy, normalizeClaudeBlock, normalizeInterAgentBlock } from './normalize.js';
import {
  clearProjectedSessionStream,
  FULL_PROJECTION_CAPABILITIES,
  insertProjectedItem,
  insertProjectedTurn,
  nextMessageTurnOrdinal,
  upsertProjectedSessionSnapshot,
} from './projector.js';
import { messageFinder } from '../db/item-references.js';
import type { ClaudeLiveSyncResult, LiveSyncOptions } from './claude-adapter.js';
import { liveStatusFromActivity } from './live-status.js';

const ANTIGRAVITY_SUMMARY_CAPABILITIES = Object.freeze({
  history: 'summary' as const,
  search: 'summary' as const,
  tool_analytics: 'summary' as const,
  live_items: 'summary' as const,
});

const RUNNING_SUMMARY_STATUSES = new Set([
  'RUNNING',
  'BUSY',
  'ACTIVE',
  'IN_PROGRESS',
  'PENDING',
  'QUEUED',
  'STREAMING',
  'THINKING',
]);

const ENDED_SUMMARY_STATUSES = new Set([
  'IDLE',
  'COMPLETED',
  'DONE',
  'CANCELING',
  'CANCELLING',
  'CANCELED',
  'CANCELLED',
  'ERROR',
  'FAILED',
  'KILLED',
  'STOPPED',
  'TERMINATED',
]);

function deriveAntigravityLiveStatus(metadata: ParsedSessionMetadata): {
  liveStatus: string;
  authoritative: boolean;
} {
  const runState = metadata.run_state;
  if (runState) {
    if (runState.killed === true) return { liveStatus: 'ended', authoritative: true };
    if (runState.not_fully_idle === true) return { liveStatus: 'live', authoritative: true };
    const normalized = runState.status?.trim().toUpperCase().replace(/^CASCADE_RUN_STATUS_/, '') ?? '';
    if (RUNNING_SUMMARY_STATUSES.has(normalized)) return { liveStatus: 'live', authoritative: true };
    if (ENDED_SUMMARY_STATUSES.has(normalized)) return { liveStatus: 'ended', authoritative: true };
  }
  return { liveStatus: liveStatusFromActivity(metadata.ended_at), authoritative: false };
}

function parseMessageBlocks(message: ParsedMessage): ContentBlock[] {
  try {
    return JSON.parse(message.content) as ContentBlock[];
  } catch {
    return [{ type: 'text', text: message.content }];
  }
}

export function syncAntigravityLiveSession(
  db: Database.Database,
  parsed: ParsedSession,
  options: LiveSyncOptions = {},
): ClaudeLiveSyncResult {
  const sessionId = parsed.metadata.session_id;
  const sourceTurnPrefix = 'antigravity-message:';
  let startOrdinal = nextMessageTurnOrdinal(db, sessionId, sourceTurnPrefix);
  let reset = false;
  const hasForeignProjectedStream = db.prepare(`
    SELECT EXISTS (
      SELECT 1 FROM session_turns
      WHERE session_id = ?
        AND (source_turn_id IS NULL OR source_turn_id NOT LIKE 'antigravity-message:%')
    ) OR EXISTS (
      SELECT 1 FROM session_items
      WHERE session_id = ? AND turn_id IS NULL
    )
  `).pluck().get(sessionId, sessionId) === 1;

  // WHY: A rewritten earlier step invalidates an appended projection even when some final steps
  // still match.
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
      ? normalizeInterAgentBlock(block, block.timestamp ?? message.timestamp ?? undefined)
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
      agent_type: 'antigravity',
      source_turn_id: sourceTurnId,
      status: message.role === 'error' ? 'error' : 'completed',
      title,
      started_at: message.timestamp,
      ended_at: message.timestamp,
    });
    insertedTurns++;

    for (const [itemOrdinal, normalizedItem] of items.entries()) {
      if (message.role === 'system' && normalizedItem.kind === 'assistant_message') {
        normalizedItem.kind = 'instructions';
      } else if (message.role === 'error' && normalizedItem.kind === 'assistant_message') {
        normalizedItem.kind = 'status_change';
        normalizedItem.status = 'error';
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

  const { liveStatus, authoritative } = deriveAntigravityLiveStatus(parsed.metadata);
  const usedTokens = parsed.metadata.context_used_tokens ?? null;
  const contextWindow = usedTokens != null
    ? resolveContextWindow({
        agent: 'antigravity',
        model: parsed.metadata.model,
        reportedWindow: parsed.metadata.context_window_reported,
        observedTokens: usedTokens,
      })
    : null;
  const contextWindowSource = contextWindow != null
    ? (parsed.metadata.context_window_reported != null ? 'reported' : 'inferred')
    : null;
  const isFull = parsed.metadata.fidelity === 'full';
  const integrationMode = parsed.metadata.integration_mode
    ?? (isFull ? 'antigravity-transcript' : 'antigravity-sqlite');
  upsertProjectedSessionSnapshot(db, {
    id: sessionId,
    agent: 'antigravity',
    project: parsed.metadata.project,
    first_message: parsed.metadata.first_message,
    title: parsed.metadata.title ?? null,
    started_at: parsed.metadata.started_at,
    ended_at: parsed.metadata.ended_at,
    message_count: parsed.metadata.message_count,
    user_message_count: parsed.metadata.user_message_count,
    parent_session_id: parsed.metadata.parent_session_id,
    relationship_type: parsed.metadata.relationship_type,
    live_status: liveStatus,
    live_status_authoritative: authoritative,
    last_item_at: parsed.metadata.ended_at,
    context_used_tokens: usedTokens,
    context_window_tokens: contextWindow,
    context_window_source: contextWindowSource,
  }, {
    integration_mode: integrationMode,
    fidelity: isFull ? 'full' : 'summary',
    capabilities: isFull ? FULL_PROJECTION_CAPABILITIES : ANTIGRAVITY_SUMMARY_CAPABILITIES,
  });

  return {
    inserted_turns: insertedTurns,
    inserted_items: insertedItems,
    reset,
    live_status: liveStatus,
    last_item_at: parsed.metadata.ended_at,
  };
}
