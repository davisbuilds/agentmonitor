import type Database from 'better-sqlite3';
import type { IntegrationMode } from '../contracts/integration-modes.js';
import { OPEN_LIVE_STATUSES, RECENT_LIVE_STATUSES } from '../contracts/session-lifecycle.js';
import { stripInlineImages } from '../util/inline-images.js';
import { sqlStringList } from '../util/sql-literals.js';
import type { CanonicalLiveItem } from './normalize.js';
import { messageFinder, planItemReference } from '../db/item-references.js';
import { REFERENCE_ROWS_SCHEMA_VERSION } from '../db/schema-version.js';
import { userMessageCountFor } from '../db/user-messages.js';
import { isSentByUser, takesUserMessages } from '../parser/user-message.js';

export type ProjectionFidelity = 'summary' | 'full';
export type ProjectionCapabilityLevel = 'none' | 'summary' | 'full';

export interface ProjectionCapabilities {
  history: ProjectionCapabilityLevel;
  search: ProjectionCapabilityLevel;
  tool_analytics: ProjectionCapabilityLevel;
  live_items: ProjectionCapabilityLevel;
}

export interface ProjectionContract {
  integration_mode: IntegrationMode;
  fidelity: ProjectionFidelity;
  capabilities: ProjectionCapabilities;
}

export type ContextWindowSource = 'reported' | 'inferred';

export interface ProjectedSessionSnapshot {
  id: string;
  agent: string;
  project: string | null;
  first_message: string | null;
  title?: string | null;
  started_at: string | null;
  ended_at: string | null;
  message_count: number;
  user_message_count: number;
  parent_session_id?: string | null;
  relationship_type?: string | null;
  live_status: string | null;
  live_status_authoritative?: boolean;
  last_item_at: string | null;
  context_used_tokens?: number | null;
  context_window_tokens?: number | null;
  context_window_source?: ContextWindowSource | null;
}

export interface StatuslineContextInput {
  sessionId: string;
  project: string | null;
  cwd?: string | null;
  firstMessage: string | null;
  title: string | null;
  usedTokens: number;
  windowTokens: number | null;
  windowSource?: ContextWindowSource | null;
  windowAuthoritative?: boolean;
  observedAt: string;
}

export type AntigravityStatuslineContextInput = StatuslineContextInput;
export type ClaudeStatuslineContextInput = StatuslineContextInput;

export interface ProjectedSessionIncrement {
  id: string;
  agent: string;
  project: string | null;
  first_message: string | null;
  started_at: string | null;
  ended_at: string | null;
  message_count_delta: number;
  user_message_count_delta: number;
  live_status: string | null;
  last_item_at: string | null;
  /** Kept once set: a later event does not reclassify the session. */
  relationship_type?: string | null;
}

export interface ProjectedTurnInput {
  agent_type: string;
  source_turn_id?: string | null;
  status?: string | null;
  title?: string | null;
  started_at?: string | null;
  ended_at?: string | null;
}

export interface ProjectedItemInput {
  ordinal: number;
  source_item_id?: string | null;
  kind: CanonicalLiveItem['kind'];
  status?: string | null;
  payload: Record<string, unknown>;
  created_at?: string | null;
}

export const FULL_PROJECTION_CAPABILITIES: ProjectionCapabilities = Object.freeze({
  history: 'full',
  search: 'full',
  tool_analytics: 'full',
  live_items: 'full',
});

export const SUMMARY_LIVE_PROJECTION_CAPABILITIES: ProjectionCapabilities = Object.freeze({
  history: 'none',
  search: 'none',
  tool_analytics: 'none',
  live_items: 'summary',
});

function cloneCapabilities(capabilities: ProjectionCapabilities): ProjectionCapabilities {
  return { ...capabilities };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function normalizeCapabilityLevel(value: unknown): ProjectionCapabilityLevel | null {
  return value === 'none' || value === 'summary' || value === 'full' ? value : null;
}

function normalizeProjectionCapabilities(
  value: unknown,
  fallback: ProjectionCapabilities = FULL_PROJECTION_CAPABILITIES,
): ProjectionCapabilities {
  const record = asRecord(value);
  if (!record) return cloneCapabilities(fallback);

  return {
    history: normalizeCapabilityLevel(record['history']) ?? fallback.history,
    search: normalizeCapabilityLevel(record['search']) ?? fallback.search,
    tool_analytics: normalizeCapabilityLevel(record['tool_analytics']) ?? fallback.tool_analytics,
    live_items: normalizeCapabilityLevel(record['live_items']) ?? fallback.live_items,
  };
}

function serializeProjectionCapabilities(capabilities: ProjectionCapabilities): string {
  return JSON.stringify(normalizeProjectionCapabilities(capabilities));
}

export function inferProjectionCapabilities(input: {
  capabilities_json?: string | null;
  fidelity?: string | null;
  integration_mode?: string | null;
}): ProjectionCapabilities | null {
  if (input.capabilities_json) {
    try {
      return normalizeProjectionCapabilities(JSON.parse(input.capabilities_json), projectionCapabilityFallback(input));
    } catch {
      return normalizeProjectionCapabilities(null, projectionCapabilityFallback(input));
    }
  }

  if (!input.fidelity && !input.integration_mode) return null;
  return cloneCapabilities(projectionCapabilityFallback(input));
}

function projectionCapabilityFallback(input: {
  fidelity?: string | null;
  integration_mode?: string | null;
}): ProjectionCapabilities {
  if (
    input.integration_mode === 'claude-jsonl'
    || input.integration_mode === 'codex-jsonl'
    || input.integration_mode === 'antigravity-transcript'
    || input.fidelity === 'full'
  ) {
    return FULL_PROJECTION_CAPABILITIES;
  }
  return SUMMARY_LIVE_PROJECTION_CAPABILITIES;
}

function serializeContract(contract: ProjectionContract): {
  integration_mode: string;
  fidelity: ProjectionFidelity;
  capabilities_json: string;
} {
  return {
    integration_mode: contract.integration_mode,
    fidelity: contract.fidelity,
    capabilities_json: serializeProjectionCapabilities(contract.capabilities),
  };
}

export function clearProjectedSessionStream(db: Database.Database, sessionId: string): void {
  db.prepare('DELETE FROM session_items WHERE session_id = ?').run(sessionId);
  db.prepare('DELETE FROM session_turns WHERE session_id = ?').run(sessionId);
}

export function removeProjectedSourceEvent(db: Database.Database, sessionId: string, sourceId: string): boolean {
  const items = db.prepare('DELETE FROM session_items WHERE session_id = ? AND source_item_id = ?').run(sessionId, sourceId);
  const turns = db.prepare('DELETE FROM session_turns WHERE session_id = ? AND source_turn_id = ?').run(sessionId, sourceId);
  return items.changes > 0 || turns.changes > 0;
}

/**
 * Recount a summary projection's message counters from its items. Summary
 * projections accumulate the counters by increment, which drifts once items are
 * removed or projected again.
 */
export function recountProjectedSummaryMessages(db: Database.Database, sessionId: string): void {
  const session = db.prepare(`
    SELECT relationship_type FROM browsing_sessions
    WHERE id = ? AND integration_mode IN ('codex-import', 'codex-otel', 'codex-summary')
  `).get(sessionId) as { relationship_type: string | null } | undefined;
  if (!session) return;
  const items = db.prepare(`
    SELECT kind, payload_json FROM session_items
    WHERE session_id = ? AND kind IN ('user_message', 'assistant_message')
  `).all(sessionId) as Array<{ kind: string; payload_json: string }>;
  const sent = takesUserMessages(session.relationship_type)
    ? items.filter(item => item.kind === 'user_message' && isSentItem(item.payload_json)).length : 0;
  db.prepare('UPDATE browsing_sessions SET message_count = ?, user_message_count = ? WHERE id = ?')
    .run(items.length, sent, sessionId);
}

function isSentItem(payloadJson: string): boolean {
  const { text, injected } = JSON.parse(payloadJson) as { text?: unknown; injected?: unknown };
  if (typeof text !== 'string') return injected !== true;
  return isSentByUser([{ type: 'text', text }]);
}

/**
 * Projecting one row moves the session's end to that row's time. After rows
 * are re-projected out of order, put it back at the latest projected turn.
 */
export function restoreProjectedSessionBounds(db: Database.Database, sessionId: string): void {
  db.prepare(`
    UPDATE browsing_sessions
    SET ended_at = CASE WHEN ended_at IS NOT NULL THEN COALESCE(latest.at, ended_at) END,
        last_item_at = COALESCE(latest.at, last_item_at)
    FROM (
      SELECT MAX(COALESCE(ended_at, started_at)) AS at FROM session_turns WHERE session_id = @id
    ) AS latest
    WHERE id = @id AND integration_mode IN ('codex-import', 'codex-otel', 'codex-summary')
  `).run({ id: sessionId });
}

export function upsertProjectedSessionSnapshot(
  db: Database.Database,
  session: ProjectedSessionSnapshot,
  contract: ProjectionContract,
): void {
  const encoded = serializeContract(contract);
  db.prepare(`
    INSERT INTO browsing_sessions (
      id, project, agent, first_message, title, started_at, ended_at, message_count, user_message_count,
      parent_session_id, relationship_type, live_status, live_status_authoritative, last_item_at, integration_mode, fidelity, capabilities_json,
      context_used_tokens, context_window_tokens, context_window_source
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      project = COALESCE(excluded.project, browsing_sessions.project),
      agent = COALESCE(excluded.agent, browsing_sessions.agent),
      first_message = CASE
        WHEN excluded.agent = 'antigravity' AND excluded.title IS NULL AND browsing_sessions.title IS NOT NULL
          THEN COALESCE(browsing_sessions.first_message, browsing_sessions.title)
        ELSE COALESCE(excluded.first_message, browsing_sessions.first_message)
      END,
      title = COALESCE(excluded.title, browsing_sessions.title),
      started_at = COALESCE(excluded.started_at, browsing_sessions.started_at),
      ended_at = COALESCE(excluded.ended_at, browsing_sessions.ended_at),
      message_count = excluded.message_count,
      user_message_count = ${userMessageCountFor('COALESCE(excluded.relationship_type, browsing_sessions.relationship_type)', 'excluded.user_message_count')},
      parent_session_id = COALESCE(excluded.parent_session_id, browsing_sessions.parent_session_id),
      relationship_type = COALESCE(excluded.relationship_type, browsing_sessions.relationship_type),
      live_status = CASE
        WHEN excluded.live_status_authoritative = 1 AND excluded.live_status IS NOT NULL
          THEN excluded.live_status
        WHEN browsing_sessions.live_status = 'live'
          AND browsing_sessions.last_item_at IS NOT NULL
          AND (
            excluded.last_item_at IS NULL
            OR (
              julianday(excluded.last_item_at) IS NOT NULL
              AND julianday(browsing_sessions.last_item_at) IS NOT NULL
              AND julianday(excluded.last_item_at) < julianday(browsing_sessions.last_item_at)
            )
            OR (
              (julianday(excluded.last_item_at) IS NULL OR julianday(browsing_sessions.last_item_at) IS NULL)
              AND excluded.last_item_at < browsing_sessions.last_item_at
            )
          )
          THEN browsing_sessions.live_status
        ELSE COALESCE(excluded.live_status, browsing_sessions.live_status)
      END,
      live_status_authoritative = CASE
        WHEN excluded.live_status_authoritative = 1 AND excluded.live_status IS NOT NULL
          THEN 1
        WHEN browsing_sessions.live_status = 'live'
          AND browsing_sessions.last_item_at IS NOT NULL
          AND (
            excluded.last_item_at IS NULL
            OR (
              julianday(excluded.last_item_at) IS NOT NULL
              AND julianday(browsing_sessions.last_item_at) IS NOT NULL
              AND julianday(excluded.last_item_at) < julianday(browsing_sessions.last_item_at)
            )
            OR (
              (julianday(excluded.last_item_at) IS NULL OR julianday(browsing_sessions.last_item_at) IS NULL)
              AND excluded.last_item_at < browsing_sessions.last_item_at
            )
          )
          THEN browsing_sessions.live_status_authoritative
        WHEN excluded.live_status IS NOT NULL
          THEN 0
        ELSE browsing_sessions.live_status_authoritative
      END,
      last_item_at = CASE
        WHEN browsing_sessions.last_item_at IS NULL THEN excluded.last_item_at
        WHEN excluded.last_item_at IS NULL THEN browsing_sessions.last_item_at
        WHEN excluded.agent = 'antigravity' OR browsing_sessions.live_status = 'live' THEN
          CASE
            WHEN julianday(excluded.last_item_at) IS NOT NULL AND julianday(browsing_sessions.last_item_at) IS NOT NULL THEN
              CASE WHEN julianday(excluded.last_item_at) > julianday(browsing_sessions.last_item_at) THEN excluded.last_item_at ELSE browsing_sessions.last_item_at END
            WHEN excluded.last_item_at > browsing_sessions.last_item_at THEN excluded.last_item_at
            ELSE browsing_sessions.last_item_at
          END
        ELSE excluded.last_item_at
      END,
      integration_mode = excluded.integration_mode,
      fidelity = excluded.fidelity,
      capabilities_json = excluded.capabilities_json,
      -- Occupancy always reflects the latest sync (excluded), but never clobbers
      -- a known value with NULL (e.g. a summary sync that carries no usage).
      context_used_tokens = COALESCE(excluded.context_used_tokens, browsing_sessions.context_used_tokens),
      context_window_tokens = COALESCE(excluded.context_window_tokens, browsing_sessions.context_window_tokens),
      context_window_source = CASE
        WHEN excluded.context_window_tokens IS NOT NULL THEN excluded.context_window_source
        ELSE browsing_sessions.context_window_source
      END
  `).run(
    session.id,
    session.project,
    session.agent,
    session.first_message,
    session.title ?? null,
    session.started_at,
    session.ended_at,
    session.message_count,
    session.user_message_count,
    session.parent_session_id ?? null,
    session.relationship_type ?? null,
    session.live_status,
    session.live_status_authoritative ? 1 : 0,
    session.last_item_at,
    encoded.integration_mode,
    encoded.fidelity,
    encoded.capabilities_json,
    session.context_used_tokens ?? null,
    session.context_window_tokens ?? null,
    session.context_window_source ?? null,
  );
}

function upsertStatuslineContext(
  db: Database.Database,
  agent: 'antigravity' | 'claude',
  statuslineMode: IntegrationMode,
  input: StatuslineContextInput,
  options: { preserveLifecycleOnConflict?: boolean } = {},
): { integration_mode: string; fidelity: ProjectionFidelity; last_item_at: string; created: boolean } {
  const preserveLifecycle = options.preserveLifecycleOnConflict === true;
  const existed = preserveLifecycle
    ? db.prepare('SELECT 1 FROM browsing_sessions WHERE id = ?').get(input.sessionId) !== undefined
    : false;
  const capabilitiesJson = serializeProjectionCapabilities(SUMMARY_LIVE_PROJECTION_CAPABILITIES);
  const windowSource: ContextWindowSource | null = input.windowSource !== undefined
    ? input.windowSource
    : (input.windowTokens != null ? 'reported' : null);
  const keepExistingReported = `browsing_sessions.context_window_source = 'reported' AND browsing_sessions.context_window_tokens IS NOT NULL`;
  const windowConflictExpr = input.windowAuthoritative === false
    ? `CASE WHEN ${keepExistingReported} THEN browsing_sessions.context_window_tokens ELSE COALESCE(excluded.context_window_tokens, browsing_sessions.context_window_tokens) END`
    : 'COALESCE(excluded.context_window_tokens, browsing_sessions.context_window_tokens)';
  const sourceConflictExpr = input.windowAuthoritative === false
    ? `CASE WHEN ${keepExistingReported} THEN browsing_sessions.context_window_source WHEN excluded.context_window_tokens IS NOT NULL THEN excluded.context_window_source ELSE browsing_sessions.context_window_source END`
    : `CASE WHEN excluded.context_window_tokens IS NOT NULL THEN excluded.context_window_source ELSE browsing_sessions.context_window_source END`;
  const lifecycleConflictSql = preserveLifecycle
    ? ''
    : `
      live_status = 'live',
      live_status_authoritative = CASE
        WHEN browsing_sessions.live_status = 'live' THEN browsing_sessions.live_status_authoritative
        ELSE 0
      END,
      last_item_at = CASE
        WHEN browsing_sessions.last_item_at IS NULL THEN excluded.last_item_at
        WHEN julianday(excluded.last_item_at) IS NOT NULL AND julianday(browsing_sessions.last_item_at) IS NOT NULL THEN
          CASE WHEN julianday(excluded.last_item_at) > julianday(browsing_sessions.last_item_at) THEN excluded.last_item_at ELSE browsing_sessions.last_item_at END
        WHEN excluded.last_item_at > browsing_sessions.last_item_at THEN excluded.last_item_at
        ELSE browsing_sessions.last_item_at
      END,`;
  db.prepare(`
    INSERT INTO browsing_sessions (
      id, project, cwd, agent, first_message, title, started_at, ended_at, message_count, user_message_count,
      live_status, live_status_authoritative, last_item_at, integration_mode, fidelity, capabilities_json,
      context_used_tokens, context_window_tokens, context_window_source
    ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 0, 0, 'live', 0, ?, ?, 'summary', ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      project = COALESCE(browsing_sessions.project, excluded.project),
      cwd = COALESCE(browsing_sessions.cwd, excluded.cwd),
      first_message = COALESCE(browsing_sessions.first_message, excluded.first_message),
      title = COALESCE(browsing_sessions.title, excluded.title),${lifecycleConflictSql}
      context_used_tokens = COALESCE(excluded.context_used_tokens, browsing_sessions.context_used_tokens),
      context_window_tokens = ${windowConflictExpr},
      context_window_source = ${sourceConflictExpr}
  `).run(
    input.sessionId,
    input.project,
    input.cwd ?? null,
    agent,
    input.firstMessage,
    input.title,
    input.observedAt,
    input.observedAt,
    statuslineMode,
    capabilitiesJson,
    input.usedTokens,
    input.windowTokens,
    windowSource,
  );
  const stored = db.prepare(
    'SELECT integration_mode, fidelity, last_item_at FROM browsing_sessions WHERE id = ?'
  ).get(input.sessionId) as {
    integration_mode: string | null;
    fidelity: ProjectionFidelity | null;
    last_item_at: string | null;
  };
  return {
    integration_mode: stored.integration_mode ?? statuslineMode,
    fidelity: stored.fidelity ?? 'summary',
    last_item_at: stored.last_item_at ?? input.observedAt,
    created: !existed,
  };
}

export function upsertAntigravityStatuslineContext(
  db: Database.Database,
  input: AntigravityStatuslineContextInput,
): { integration_mode: string; fidelity: ProjectionFidelity; last_item_at: string } {
  const { integration_mode, fidelity, last_item_at } = upsertStatuslineContext(
    db,
    'antigravity',
    'antigravity-statusline',
    input,
  );
  return { integration_mode, fidelity, last_item_at };
}

export function upsertClaudeStatuslineContext(
  db: Database.Database,
  input: ClaudeStatuslineContextInput,
): { integration_mode: string; fidelity: ProjectionFidelity; last_item_at: string; created: boolean } {
  return upsertStatuslineContext(db, 'claude', 'claude-statusline', input, {
    preserveLifecycleOnConflict: true,
  });
}

export function upsertProjectedSessionIncrement(
  db: Database.Database,
  session: ProjectedSessionIncrement,
  contract: ProjectionContract,
  options: { clearEndedAtOnActive?: boolean } = {},
): void {
  const encoded = serializeContract(contract);
  const clearEndedAtOnActive = options.clearEndedAtOnActive === true;
  const isTranscriptBacked = `(browsing_sessions.file_path IS NOT NULL OR browsing_sessions.integration_mode IN ('codex-jsonl', 'claude-jsonl', 'antigravity-transcript'))`;
  const isOlderThanStored = `(julianday(excluded.last_item_at) < julianday(browsing_sessions.last_item_at))`;

  db.prepare(`
    INSERT INTO browsing_sessions (
      id, project, agent, first_message, started_at, ended_at, message_count, user_message_count,
      live_status, last_item_at, integration_mode, fidelity, capabilities_json, relationship_type
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      project = CASE
        WHEN ${isTranscriptBacked} THEN COALESCE(browsing_sessions.project, excluded.project)
        ELSE COALESCE(excluded.project, browsing_sessions.project)
      END,
      agent = COALESCE(excluded.agent, browsing_sessions.agent),
      first_message = COALESCE(browsing_sessions.first_message, excluded.first_message),
      relationship_type = COALESCE(browsing_sessions.relationship_type, excluded.relationship_type),
      started_at = COALESCE(browsing_sessions.started_at, excluded.started_at),
      ended_at = CASE
        WHEN ${isOlderThanStored} THEN browsing_sessions.ended_at
        WHEN excluded.ended_at IS NOT NULL THEN excluded.ended_at
        WHEN ${isTranscriptBacked} THEN CASE
          WHEN ${clearEndedAtOnActive ? `excluded.live_status IN (${sqlStringList(RECENT_LIVE_STATUSES)})` : '0'} THEN NULL
          ELSE browsing_sessions.ended_at
        END
        WHEN ${clearEndedAtOnActive ? `excluded.live_status IN (${sqlStringList(OPEN_LIVE_STATUSES)})` : '0'} THEN NULL
        ELSE browsing_sessions.ended_at
      END,
      message_count = CASE
        WHEN ${isTranscriptBacked} THEN browsing_sessions.message_count
        ELSE browsing_sessions.message_count + excluded.message_count
      END,
      user_message_count = CASE
        WHEN ${isTranscriptBacked} THEN browsing_sessions.user_message_count
        ELSE ${userMessageCountFor(
          'COALESCE(browsing_sessions.relationship_type, excluded.relationship_type)',
          'browsing_sessions.user_message_count + excluded.user_message_count',
        )}
      END,
      live_status = CASE
        WHEN ${isOlderThanStored} THEN COALESCE(browsing_sessions.live_status, excluded.live_status)
        WHEN ${isTranscriptBacked} THEN CASE
          WHEN excluded.ended_at IS NOT NULL
            OR excluded.live_status IN (${sqlStringList(RECENT_LIVE_STATUSES)})
            OR browsing_sessions.live_status IS NULL
            OR browsing_sessions.last_item_at IS NULL
            OR (excluded.last_item_at IS NOT NULL AND excluded.last_item_at >= browsing_sessions.last_item_at)
            THEN COALESCE(excluded.live_status, browsing_sessions.live_status)
          ELSE browsing_sessions.live_status
        END
        ELSE COALESCE(excluded.live_status, browsing_sessions.live_status)
      END,
      last_item_at = CASE
        WHEN ${isTranscriptBacked} THEN CASE
          WHEN browsing_sessions.last_item_at IS NULL THEN excluded.last_item_at
          WHEN excluded.last_item_at IS NOT NULL AND excluded.last_item_at > browsing_sessions.last_item_at THEN excluded.last_item_at
          ELSE browsing_sessions.last_item_at
        END
        WHEN ${isOlderThanStored} THEN browsing_sessions.last_item_at
        ELSE COALESCE(excluded.last_item_at, browsing_sessions.last_item_at)
      END,
      integration_mode = CASE
        WHEN ${isTranscriptBacked} THEN browsing_sessions.integration_mode
        ELSE excluded.integration_mode
      END,
      fidelity = CASE
        WHEN ${isTranscriptBacked} THEN browsing_sessions.fidelity
        ELSE excluded.fidelity
      END,
      capabilities_json = CASE
        WHEN ${isTranscriptBacked} THEN browsing_sessions.capabilities_json
        ELSE excluded.capabilities_json
      END
  `).run(
    session.id,
    session.project,
    session.agent,
    session.first_message,
    session.started_at,
    session.ended_at,
    session.message_count_delta,
    takesUserMessages(session.relationship_type) ? session.user_message_count_delta : 0,
    session.live_status,
    session.last_item_at,
    encoded.integration_mode,
    encoded.fidelity,
    encoded.capabilities_json,
    session.relationship_type ?? null,
  );
}

export function nextMessageTurnOrdinal(
  db: Database.Database,
  sessionId: string,
  sourceTurnPrefix: string,
): number {
  const row = db.prepare(`
    SELECT COALESCE(MAX(CAST(substr(source_turn_id, @suffixStart) AS INTEGER)) + 1, 0) AS ordinal
    FROM session_turns
    WHERE session_id = @sessionId
      AND source_turn_id GLOB @pattern
      AND substr(source_turn_id, @suffixStart) NOT GLOB '*[^0-9]*'
  `).get({
    sessionId,
    suffixStart: sourceTurnPrefix.length + 1,
    pattern: `${sourceTurnPrefix}[0-9]*`,
  }) as { ordinal: number };
  return row.ordinal;
}

export function insertProjectedTurn(
  db: Database.Database,
  sessionId: string,
  turn: ProjectedTurnInput,
): number {
  const result = db.prepare(`
    INSERT INTO session_turns (
      session_id, agent_type, source_turn_id, status, title, started_at, ended_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    sessionId,
    turn.agent_type,
    turn.source_turn_id ?? null,
    turn.status ?? null,
    turn.title ?? null,
    turn.started_at ?? null,
    turn.ended_at ?? null,
  );
  return Number(result.lastInsertRowid);
}

export function ensureProjectedTurn(
  db: Database.Database,
  sessionId: string,
  turn: ProjectedTurnInput,
): { id: number; inserted: boolean } {
  if (turn.source_turn_id) {
    const existing = db.prepare(
      'SELECT id FROM session_turns WHERE session_id = ? AND source_turn_id = ?'
    ).get(sessionId, turn.source_turn_id) as { id: number } | undefined;
    if (existing) return { id: existing.id, inserted: false };
  }

  return {
    id: insertProjectedTurn(db, sessionId, turn),
    inserted: true,
  };
}

type MessageFinder = ReturnType<typeof messageFinder>;

function planReference(
  db: Database.Database, sessionId: string, turnId: number | null, ordinal: number, payload: string, findMessage?: MessageFinder,
) {
  if (turnId === null) return null;
  if (Number(db.pragma('user_version', { simple: true })) < REFERENCE_ROWS_SCHEMA_VERSION) return null;
  const turn = db.prepare('SELECT source_turn_id FROM session_turns WHERE id = ?').get(turnId) as { source_turn_id: string | null } | undefined;
  const plan = planItemReference(
    { session_id: sessionId, ordinal, payload_json: payload, turn_source_id: turn?.source_turn_id ?? null },
    findMessage ?? messageFinder(db),
  );
  return plan.kind === 'reference' ? plan : null;
}

export function insertProjectedItem(
  db: Database.Database,
  sessionId: string,
  turnId: number | null,
  item: ProjectedItemInput,
  findMessage?: MessageFinder,
): void {
  const payload = stripInlineImages(JSON.stringify(item.payload));
  const plan = planReference(db, sessionId, turnId, item.ordinal, payload, findMessage);
  const row = [sessionId, turnId, item.ordinal, item.source_item_id ?? null, item.kind, item.status ?? null];
  if (!plan) {
    db.prepare(`
      INSERT INTO session_items (session_id, turn_id, ordinal, source_item_id, kind, status, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(...row, payload, item.created_at ?? null);
    return;
  }
  const { reference } = plan;
  db.prepare(`
    INSERT INTO session_items (
      session_id, turn_id, ordinal, source_item_id, kind, status, payload_json, created_at,
      ref_message_id, ref_block_index, ref_resolver, ref_payload_sha256, ref_payload_bytes
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    ...row, plan.residue, item.created_at ?? null,
    reference.ref_message_id, reference.ref_block_index, reference.ref_resolver, reference.ref_payload_sha256, reference.ref_payload_bytes,
  );
}

export function ensureProjectedItem(
  db: Database.Database,
  sessionId: string,
  turnId: number | null,
  item: ProjectedItemInput,
): boolean {
  if (item.source_item_id) {
    const existing = db.prepare(
      'SELECT id FROM session_items WHERE session_id = ? AND source_item_id = ?'
    ).get(sessionId, item.source_item_id) as { id: number } | undefined;
    if (existing) return false;
  }

  insertProjectedItem(db, sessionId, turnId, item);
  return true;
}

/** The browser row's producer mode, or null when the session has none. */
export function getBrowsingIntegrationMode(db: Database.Database, sessionId: string): string | null {
  const row = db.prepare('SELECT integration_mode FROM browsing_sessions WHERE id = ?').get(sessionId) as
    { integration_mode: string | null } | undefined;
  return row ? row.integration_mode ?? '' : null;
}
