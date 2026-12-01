
import type Database from 'better-sqlite3';
import { config } from '../config.js';
import type { ContentBlock, ParsedSession, ParsedMessage } from '../parser/claude-code.js';
import { resolveContextWindow } from '../pricing/context-windows.js';
import { applyLivePrivacyPolicy, normalizeClaudeBlock } from './normalize.js';
import {
  clearProjectedSessionStream,
  FULL_PROJECTION_CAPABILITIES,
  insertProjectedItem,
  insertProjectedTurn,
  nextMessageTurnOrdinal,
  upsertProjectedSessionSnapshot,
} from './projector.js';
import type { ClaudeLiveSyncResult, LiveSyncOptions } from './claude-adapter.js';
import { liveStatusFromActivity } from './live-status.js';

const ANTIGRAVITY_SUMMARY_CAPABILITIES = Object.freeze({
  history: 'summary' as const,
  search: 'summary' as const,
  tool_analytics: 'summary' as const,
  live_items: 'summary' as const,
});

function parseMessageBlocks(message: ParsedMessage): ContentBlock[] {
  try {
    return JSON.parse(message.content) as ContentBlock[];
  } catch {
    return [{ type: 'text', text: message.content }];
  }
}

interface ExistingAntigravityProjectionRow {
  project: string | null;
  cwd: string | null;
  title: string | null;
  first_message: string | null;
  parent_session_id: string | null;
  relationship_type: string | null;
  context_used_tokens: number | null;
  context_window_tokens: number | null;
}

export function preserveAntigravitySessionMetadata(
  db: Database.Database,
  parsed: ParsedSession,
): ParsedSession {
  const existing = db.prepare(`
    SELECT project, cwd, title, first_message, parent_session_id, relationship_type,
           context_used_tokens, context_window_tokens
    FROM browsing_sessions
    WHERE id = ?
  `).get(parsed.metadata.session_id) as ExistingAntigravityProjectionRow | undefined;
  if (!existing) return parsed;

  const metadata = { ...parsed.metadata };
  metadata.project ??= existing.project;
  metadata.cwd ??= existing.cwd;
  if (!metadata.title && existing.title) {
    metadata.title = existing.title;
    metadata.first_message = existing.first_message ?? existing.title;
  } else if (!metadata.first_message && existing.first_message) {
    metadata.first_message = existing.first_message;
  }
  metadata.parent_session_id ??= existing.parent_session_id;
  metadata.relationship_type ??= existing.relationship_type;
  if (metadata.context_used_tokens == null && existing.context_used_tokens != null) {
    metadata.context_used_tokens = existing.context_used_tokens;
  }
  if (metadata.context_window_reported == null && existing.context_window_tokens != null) {
    metadata.context_window_reported = existing.context_window_tokens;
  }
  return { ...parsed, metadata };
}

export function syncAntigravityLiveSession(
  db: Database.Database,
  parsedInput: ParsedSession,
  options: LiveSyncOptions = {},
): ClaudeLiveSyncResult {
  const parsed = preserveAntigravitySessionMetadata(db, parsedInput);
  const sessionId = parsed.metadata.session_id;
  const sourceTurnPrefix = 'antigravity-message:';
  let startOrdinal = nextMessageTurnOrdinal(db, sessionId, sourceTurnPrefix);
  let reset = false;

  // WHY: A rewritten earlier step invalidates an appended projection even when some final steps
  // still match.
  if (options.forceResetLive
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

  for (const message of parsed.messages) {
    if (message.ordinal < startOrdinal) continue;
    const blocks = parseMessageBlocks(message);
    const items = blocks.map(block => normalizeClaudeBlock(
      message.role === 'user' ? 'user' : 'assistant',
      block,
      block.timestamp ?? message.timestamp ?? undefined,
    )).filter(item => item !== null);
    if (items.length === 0) continue;

    const sourceTurnId = `${sourceTurnPrefix}${message.ordinal}`;
    const titleBlock = blocks.find(block => block.type === 'text' && typeof block.text === 'string' && block.text.trim());
    const title = titleBlock?.text?.trim().slice(0, 120) || `${message.role} message ${message.ordinal + 1}`;

    const turnId = insertProjectedTurn(db, sessionId, {
      agent_type: 'antigravity',
      source_turn_id: sourceTurnId,
      status: 'completed',
      title,
      started_at: message.timestamp,
      ended_at: message.timestamp,
    });
    insertedTurns++;

    for (const [itemOrdinal, normalizedItem] of items.entries()) {
      if (message.role === 'system' && normalizedItem.kind === 'assistant_message') {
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
      });
      insertedItems++;
    }
  }

  const liveStatus = liveStatusFromActivity(parsed.metadata.ended_at);
  const usedTokens = parsed.metadata.context_used_tokens ?? null;
  const contextWindow = usedTokens != null
    ? resolveContextWindow({
        agent: 'antigravity',
        model: parsed.metadata.model,
        reportedWindow: parsed.metadata.context_window_reported,
        observedTokens: usedTokens,
      })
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
    last_item_at: parsed.metadata.ended_at,
    context_used_tokens: usedTokens,
    context_window_tokens: contextWindow,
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
