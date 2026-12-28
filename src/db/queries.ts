import type Database from 'better-sqlite3';
import { getDb } from './connection.js';
import type { CostSource } from '../pricing/cost-provenance.js';
import { config } from '../config.js';
import { getHarnessAdapter } from '../harnesses/registry.js';
import type { LiveProjectionUpdate } from '../harnesses/types.js';
import { eventSpeedExpr } from './event-speed.js';
import { pricingRegistry, type UsageSpeed } from '../pricing/index.js';
import {
  canPreserveQuotaReading, normalizeQuotaBuckets, normalizeQuotaReset, quotaCollector, readProviderQuotaBuckets, recordQuotaObservation,
  resolveProviderQuotaPlanType, type ProviderQuotaBucket, type ProviderQuotaBucketInput,
} from './quota-history.js';
import { sanitizeProviderQuotaRawPayload } from '../provider-quotas/raw-payload.js';
import { resolveGitBranch } from '../util/git-branch.js';
import type {
  EventStatus,
  EventType,
  EventSource,
  NormalizedIngestEvent,
} from '../contracts/event-contract.js';
import type { MonitorSessionTransition } from '../contracts/session-lifecycle.js';
import {
  excludeBenchmarkUsageCondition,
  excludeOverlappingOtelUsageCondition,
  usageMetricPresenceCondition,
} from './usage-reconciliation.js';

function upsertAgent(id: string, agentType: string, name?: string, db: Database.Database = getDb()): void {
  db.prepare(`
    INSERT INTO agents (id, agent_type, name)
    VALUES (?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET last_seen_at = datetime('now')
  `).run(id, agentType, name || null);
}

function upsertSession(
  id: string,
  agentId: string,
  agentType: string,
  project?: string,
  branch?: string,
  mode?: 'interactive' | 'headless',
  db: Database.Database = getDb(),
): void {
  db.prepare(`
    INSERT INTO sessions (id, agent_id, agent_type, project, branch, metadata)
    VALUES (
      @id, @agentId, @agentType, @project, @branch,
      CASE WHEN @mode IS NOT NULL THEN json_object('mode', @mode) ELSE '{}' END
    )
    ON CONFLICT(id) DO UPDATE SET
      last_event_at = datetime('now'),
      status = 'active',
      ended_at = NULL,
      project = COALESCE(excluded.project, sessions.project),
      branch = COALESCE(excluded.branch, sessions.branch),
      metadata = CASE
        WHEN @mode IS NOT NULL
          THEN json_set(COALESCE(NULLIF(sessions.metadata, ''), '{}'), '$.mode', @mode)
        ELSE sessions.metadata
      END
  `).run({
    id,
    agentId,
    agentType,
    project: project || null,
    branch: branch || null,
    mode: mode ?? null,
  });
}

// WHY: Invocation mode can arrive after the session's first event.
export function setSessionMode(sessionId: string, mode: 'interactive' | 'headless', db: Database.Database = getDb()): void {
  db.prepare(`
    UPDATE sessions
    SET metadata = json_set(COALESCE(NULLIF(metadata, ''), '{}'), '$.mode', @mode)
    WHERE id = @id
      AND (json_extract(metadata, '$.mode') IS NULL OR json_extract(metadata, '$.mode') != @mode)
  `).run({ id: sessionId, mode });
}

/** An imported Codex row as the reconciliation compares it with a parse. */
export interface ImportedCodexRow {
  id: number;
  event_id: string;
  source_ref: string | null;
  event_type: string;
  tool_name: string | null;
  status: string;
  tokens_in: number;
  tokens_out: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  speed: UsageSpeed | null;
  model: string | null;
  cost_usd: number | null;
  client_timestamp: string | null;
  metadata: string;
}

export function listImportedCodexRows(sessionId: string, db = getDb()): ImportedCodexRow[] {
  const hasSourceRef = db.prepare("SELECT 1 FROM pragma_table_info('events') WHERE name = 'source_ref'").get() !== undefined;
  const sourceRefExpr = hasSourceRef ? 'source_ref' : 'NULL AS source_ref';
  return db.prepare(`
    SELECT id, event_id, ${sourceRefExpr}, event_type, tool_name, status, tokens_in, tokens_out, cache_read_tokens,
           cache_write_tokens, ${eventSpeedExpr(db)} AS speed, model, cost_usd, client_timestamp, metadata
    FROM events
    WHERE session_id = ? AND source = 'import' AND agent_type = 'codex' AND event_id LIKE 'import-cdx-%'
  `).all(sessionId) as ImportedCodexRow[];
}

export function serializeEventMetadata(metadata: unknown): string {
  return truncateMetadata(metadata).value;
}

export function truncateEventMetadata(metadata: unknown): { value: string; truncated: boolean } {
  return truncateMetadata(metadata);
}

export function updateImportedCodexRow(
  id: number,
  event: NormalizedIngestEvent,
  db: Database.Database = getDb(),
): EventRow | null {
  const metadata = truncateMetadata(event.metadata);
  const row = db.prepare(`
    UPDATE events
    SET event_id = COALESCE(@eventId, event_id),
        source_ref = COALESCE(@sourceRef, source_ref),
        event_type = @eventType, tool_name = @toolName, status = @status,
        tokens_in = @tokensIn, tokens_out = @tokensOut,
        cache_read_tokens = @cacheRead, cache_write_tokens = @cacheWrite, speed = @speed,
        model = @model, cost_usd = @cost,
        cost_source = CASE WHEN @cost IS NULL THEN NULL ELSE 'estimated' END,
        client_timestamp = @clientTimestamp, metadata = @metadata, payload_truncated = @truncated
    WHERE id = @id AND source = 'import' AND agent_type = 'codex' AND event_id LIKE 'import-cdx-%'
    RETURNING *
  `).get({
    id,
    eventId: event.event_id ?? null,
    sourceRef: event.source_ref ?? null,
    eventType: event.event_type,
    toolName: event.tool_name ?? null,
    status: event.status,
    tokensIn: event.tokens_in,
    tokensOut: event.tokens_out,
    cacheRead: event.cache_read_tokens ?? 0,
    cacheWrite: event.cache_write_tokens ?? 0,
    speed: event.speed ?? null,
    model: event.model ?? null,
    cost: event.cost_usd ?? null,
    clientTimestamp: event.client_timestamp ?? null,
    metadata: metadata.value,
    truncated: metadata.truncated ? 1 : 0,
  }) as EventRow | undefined;
  if (row) markStatsDirty();
  return row ?? null;
}

export function deleteImportedCodexRows(ids: number[], db: Database.Database = getDb()): void {
  const remove = db.prepare(`
    DELETE FROM events
    WHERE id = ? AND source = 'import' AND agent_type = 'codex' AND event_id LIKE 'import-cdx-%'
  `);
  for (const id of ids) remove.run(id);
  if (ids.length > 0) markStatsDirty();
}

/** Every session that holds rows minted by the Codex importer. */
export function listImportedCodexSessionIds(db = getDb()): string[] {
  return (db.prepare(`
    SELECT DISTINCT session_id FROM events
    WHERE source = 'import' AND agent_type = 'codex' AND event_id LIKE 'import-cdx-%'
  `).all() as Array<{ session_id: string }>).map(row => row.session_id);
}

/**
 * Codex's own per-request usage for a session, as its OTEL rows recorded it:
 * total tokens, and the UTC hours (`YYYY-MM-DDTHH`) that carry any.
 */
export function getCodexOtelUsage(sessionId: string, db = getDb()): { tokens: number; hours: string[] } {
  const usage = `(tokens_in > 0 OR tokens_out > 0 OR cache_read_tokens > 0 OR cache_write_tokens > 0)`;
  const total = db.prepare(`
    SELECT COALESCE(SUM(tokens_in + tokens_out + cache_read_tokens + cache_write_tokens), 0) AS tokens
    FROM events WHERE session_id = ? AND agent_type = 'codex' AND source = 'otel' AND ${usage}
  `).get(sessionId) as { tokens: number };
  const hours = db.prepare(`
    SELECT DISTINCT substr(replace(COALESCE(client_timestamp, created_at), ' ', 'T'), 1, 13) AS hour
    FROM events WHERE session_id = ? AND agent_type = 'codex' AND source = 'otel' AND ${usage}
  `).all(sessionId) as Array<{ hour: string }>;
  return { tokens: total.tokens, hours: hours.map(row => row.hour) };
}

export interface SessionSweep {
  idled: number;
  ended: number;
  /** Each session the sweep moved, with the status it was left in. */
  transitions: MonitorSessionTransition[];
}

type SessionSweepListener = (sweep: SessionSweep) => void;
const sessionSweepListeners = new Set<SessionSweepListener>();

/**
 * Hear every sweep that moved a session, whichever caller ran it: reads run the
 * sweep too, so the periodic check alone would miss their transitions.
 */
export function onSessionSweep(listener: SessionSweepListener): () => void {
  sessionSweepListeners.add(listener);
  return () => { sessionSweepListeners.delete(listener); };
}

export function updateIdleSessions(timeoutMinutes: number): SessionSweep {
  const db = getDb();
  const sweep = db.transaction((): SessionSweep => {
    const idled = db.prepare(`
      UPDATE sessions SET status = 'idle'
      WHERE status = 'active'
      AND last_event_at < datetime('now', ? || ' minutes')
      RETURNING id
    `).all(`-${timeoutMinutes}`) as Array<{ id: string }>;

    const ended = db.prepare(`
      UPDATE sessions SET status = 'ended', ended_at = datetime('now')
      WHERE status = 'idle'
      AND last_event_at < datetime('now', ? || ' minutes')
      RETURNING id
    `).all(`-${timeoutMinutes * 2}`) as Array<{ id: string }>;

    const endedIds = new Set(ended.map(row => row.id));
    return {
      idled: idled.length,
      ended: ended.length,
      transitions: [
        ...idled.filter(row => !endedIds.has(row.id)).map(row => ({ session_id: row.id, status: 'idle' as const })),
        ...ended.map(row => ({ session_id: row.id, status: 'ended' as const })),
      ],
    };
  })();

  if (sweep.transitions.length > 0) {
    markStatsDirty();
    for (const listener of sessionSweepListeners) {
      try {
        listener(sweep);
      } catch (err) {
        console.error('Session sweep listener failed:', err);
      }
    }
  }

  return sweep;
}

/**
 * The session upsert for an event delivered late: its time, not now, is the
 * activity it records, and it makes the session active only if nothing newer
 * has reached it. The periodic sweep then settles an old session's status.
 */
function upsertReplayedSession(
  id: string,
  agentId: string,
  agentType: string,
  occurredAt: string,
  project?: string,
  branch?: string,
  mode?: 'interactive' | 'headless',
  db: Database.Database = getDb(),
): void {
  db.prepare(`
    INSERT INTO sessions (id, agent_id, agent_type, project, branch, started_at, last_event_at, metadata)
    VALUES (
      @id, @agentId, @agentType, @project, @branch, datetime(@at), datetime(@at),
      CASE WHEN @mode IS NOT NULL THEN json_object('mode', @mode) ELSE '{}' END
    )
    ON CONFLICT(id) DO UPDATE SET
      status = CASE WHEN datetime(@at) >= sessions.last_event_at THEN 'active' ELSE sessions.status END,
      ended_at = CASE WHEN datetime(@at) >= sessions.last_event_at THEN NULL ELSE sessions.ended_at END,
      last_event_at = MAX(sessions.last_event_at, datetime(@at)),
      started_at = MIN(sessions.started_at, datetime(@at)),
      project = COALESCE(sessions.project, excluded.project),
      branch = COALESCE(sessions.branch, excluded.branch),
      metadata = CASE
        WHEN @mode IS NOT NULL
          THEN json_set(COALESCE(NULLIF(sessions.metadata, ''), '{}'), '$.mode', @mode)
        ELSE sessions.metadata
      END
  `).run({ id, agentId, agentType, at: occurredAt, project: project || null, branch: branch || null, mode: mode ?? null });
}

function idleSession(sessionId: string, db: Database.Database = getDb()): void {
  db.prepare(`
    UPDATE sessions SET status = 'idle', ended_at = NULL
    WHERE id = ? AND status != 'ended'
  `).run(sessionId);
}

function endSession(sessionId: string, db: Database.Database = getDb()): void {
  db.prepare(`
    UPDATE sessions SET status = 'ended', ended_at = datetime('now')
    WHERE id = ?
  `).run(sessionId);
}

export interface EventRow {
  id: number;
  event_id: string | null;
  schema_version: number;
  session_id: string;
  agent_type: string;
  event_type: EventType;
  tool_name: string | null;
  status: EventStatus;
  tokens_in: number;
  tokens_out: number;
  branch: string | null;
  project: string | null;
  duration_ms: number | null;
  created_at: string;
  client_timestamp: string | null;
  metadata: string;
  payload_truncated: number;
  model: string | null;
  cost_usd: number | null;
  cache_read_tokens: number;
  cache_write_tokens: number;
  source: EventSource;
  source_ref?: string | null;
  speed?: UsageSpeed | null;
}

function isHistoricalImportedEvent(event: {
  source?: string;
  client_timestamp?: string;
}): boolean {
  if (event.source !== 'import') return false;
  if (!event.client_timestamp) return true;

  const clientMs = Date.parse(event.client_timestamp);
  if (Number.isNaN(clientMs)) return true;

  const minutesWindow = Math.max(
    30,
    config.autoImportIntervalMinutes > 0
      ? config.autoImportIntervalMinutes * 3
      : config.sessionTimeoutMinutes * 6,
  );
  return Date.now() - clientMs > minutesWindow * 60_000;
}

const METADATA_PRIORITY_KEYS = [
  'command',
  'file_path',
  'query',
  'pattern',
  'error',
  'message',
  'tool_name',
  'path',
  'type',
];

function safeJsonStringify(value: unknown): string {
  const seen = new WeakSet<object>();
  try {
    return JSON.stringify(value ?? {}, (_key, val) => {
      if (typeof val === 'object' && val !== null) {
        if (seen.has(val)) return '[Circular]';
        seen.add(val);
      }
      return val;
    });
  } catch {
    return '{"_serialization_error":true}';
  }
}

/**
 * When the priority values alone overflow the cap, each long one keeps its
 * opening characters. A prompt over the cap otherwise vanished whole, and its
 * opening words are what mark a Codex app job (a title or catch-up prompt
 * embeds the entire thread it describes).
 */
const TRUNCATED_VALUE_HEAD_CHARS = 256;

function buildTruncatedObjectSummary(
  metadata: Record<string, unknown>,
  originalBytes: number,
  headChars = Infinity,
): string {
  const summary: Record<string, unknown> = {
    _truncated: true,
    _original_bytes: originalBytes,
  };

  for (const key of METADATA_PRIORITY_KEYS) {
    if (Object.prototype.hasOwnProperty.call(metadata, key)) {
      const value = metadata[key];
      summary[key] = typeof value === 'string' && value.length > headChars ? value.slice(0, headChars) : value;
    }
  }

  return safeJsonStringify(summary);
}

function buildTruncatedGenericSummary(originalBytes: number): string {
  return safeJsonStringify({
    _truncated: true,
    _original_bytes: originalBytes,
  });
}

function truncateMetadata(metadata: unknown): { value: string; truncated: boolean } {
  const maxBytes = Math.max(0, config.maxPayloadKB * 1024);
  const minJson = '{}';
  const minJsonBytes = Buffer.byteLength(minJson, 'utf8');
  if (maxBytes < minJsonBytes) {
    return { value: minJson, truncated: true };
  }

  const serialized = safeJsonStringify(metadata ?? {});
  const serializedBytes = Buffer.byteLength(serialized, 'utf8');
  if (serializedBytes <= maxBytes) {
    return { value: serialized, truncated: false };
  }

  let summary = buildTruncatedGenericSummary(serializedBytes);
  if (metadata && typeof metadata === 'object' && !Array.isArray(metadata)) {
    summary = buildTruncatedObjectSummary(metadata as Record<string, unknown>, serializedBytes);
    if (Buffer.byteLength(summary, 'utf8') > maxBytes) {
      summary = buildTruncatedObjectSummary(metadata as Record<string, unknown>, serializedBytes, TRUNCATED_VALUE_HEAD_CHARS);
    }
  }

  if (Buffer.byteLength(summary, 'utf8') <= maxBytes) {
    return { value: summary, truncated: true };
  }

  const compactSummary = safeJsonStringify({
    _truncated: true,
    _original_bytes: serializedBytes,
  });
  if (Buffer.byteLength(compactSummary, 'utf8') <= maxBytes) {
    return { value: compactSummary, truncated: true };
  }

  return {
    value: minJson,
    truncated: true,
  };
}

/**
 * Whether an event is already stored under this id. Used by the importer to
 * recognize rows written before Claude ids moved onto the producer's `uuid`,
 * so a derivation change does not make existing events look new.
 */
export function eventIdExists(eventId: string, db = getDb()): boolean {
  return db.prepare('SELECT 1 FROM events WHERE event_id = ?').get(eventId) !== undefined;
}

/**
 * Bring an imported row up to date with a later read of the same transcript
 * line, returning its id when it changed. A transcript can be imported while a
 * turn is still being written, and the turn's final usage is only on its last
 * line. Only the transcript that stored the row may refresh it, so a resumed
 * session's copy of the line cannot rewrite its predecessor's row. A reported
 * cost is kept; an estimate follows the tokens.
 */
export function refreshImportedUsage(event: {
  event_id: string;
  session_id: string;
  tokens_in: number;
  tokens_out: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  cache_write_1h_tokens?: number;
  speed?: UsageSpeed;
}, db: Database.Database = getDb()): number | null {
  const row = db.prepare(`
    SELECT id, session_id, tokens_in, tokens_out, cache_read_tokens, cache_write_tokens,
           cache_write_1h_tokens, speed, cost_usd, cost_source, model, client_timestamp
    FROM events WHERE event_id = ? AND source = 'import'
  `).get(event.event_id) as {
    id: number; session_id: string; tokens_in: number; tokens_out: number;
    cache_read_tokens: number; cache_write_tokens: number; cache_write_1h_tokens: number; speed: UsageSpeed | null;
    cost_usd: number | null; cost_source: CostSource | null; model: string | null; client_timestamp: string | null;
  } | undefined;
  if (!row || row.session_id !== event.session_id) return null;
  const tokens = {
    input: event.tokens_in,
    output: event.tokens_out,
    cacheRead: event.cache_read_tokens ?? 0,
    cacheWrite: event.cache_write_tokens ?? 0,
    cacheWrite1h: event.cache_write_1h_tokens ?? 0,
    speed: event.speed ?? null,
  };
  if (row.tokens_in === tokens.input && row.tokens_out === tokens.output
    && row.cache_read_tokens === tokens.cacheRead && row.cache_write_tokens === tokens.cacheWrite
    && row.cache_write_1h_tokens === tokens.cacheWrite1h && row.speed === tokens.speed) return null;
  // WHY: This path has no transcript lineage to tell a copy the usage repair zeroed from a stale
  // row, so it never bills a row that bills nothing; the full-file reconcile decides those.
  if (row.tokens_in === 0 && row.tokens_out === 0 && row.cache_read_tokens === 0 && row.cache_write_tokens === 0) {
    return null;
  }

  let cost = row.cost_usd;
  let costSource = row.cost_source;
  if (row.model && (costSource === 'estimated' || cost === null)) {
    const estimate = pricingRegistry.calculate(row.model, tokens, row.client_timestamp);
    if (estimate !== null) {
      cost = estimate;
      costSource = 'estimated';
    }
  }
  db.prepare(`
    UPDATE events
    SET tokens_in = ?, tokens_out = ?, cache_read_tokens = ?, cache_write_tokens = ?, cache_write_1h_tokens = ?,
        speed = ?, cost_usd = ?, cost_source = ?
    WHERE id = ?
  `).run(tokens.input, tokens.output, tokens.cacheRead, tokens.cacheWrite, tokens.cacheWrite1h, tokens.speed, cost, costSource, row.id);
  markStatsDirty();
  return row.id;
}

/**
 * The branch `insertEvent` can fall back to for local importers when an event
 * carries no branch of its own. It may run `git`, so it must be called outside
 * any write transaction and never on untrusted HTTP input.
 */
export function resolveEventGitBranch(event: {
  project?: string;
  branch?: string;
  source?: string;
  client_timestamp?: string;
}): string | null {
  if (!event.project || event.branch || event.source === 'benchmark') return null;
  if (event.source === 'import' && isHistoricalImportedEvent(event)) return null;
  return resolveGitBranch(event.project);
}

/** Thrown out of insertEvent's transaction so a skipped duplicate rolls back. */
const DUPLICATE_EVENT_ID = new Error('duplicate event_id');

export function insertEvent(event: {
  event_id?: string;
  session_id: string;
  agent_type: string;
  event_type: EventType;
  tool_name?: string;
  status: EventStatus;
  tokens_in: number;
  tokens_out: number;
  branch?: string;
  project?: string;
  duration_ms?: number;
  metadata: unknown;
  client_timestamp?: string;
  model?: string;
  cost_usd?: number | null;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  cache_write_1h_tokens?: number;
  speed?: UsageSpeed;
  source?: string;
  mode?: 'interactive' | 'headless';
  /** Benchmark study grouping (source='benchmark' only). study_id = exact per-run key. */
  study_id?: string;
  study?: string;
  /** Who produced `cost_usd`; defaults to 'reported' when a cost is supplied. */
  cost_source?: CostSource;
  source_ref?: string | null;
}, options: {
  /**
   * The branch already resolved by `resolveEventGitBranch`. A caller that wraps
   * this insert in its own transaction passes it so `git` never runs while the
   * write lock is held.
   */
  gitBranch?: string | null;
  /**
   * The event is delivered late (a hook spooled it while the server was away),
   * at `client_timestamp`. It moves its session's lifecycle only when it is at
   * least as new as the session's last activity: an old Stop must not idle a
   * session that has worked since, nor an old tool call wake one that stopped.
   */
  replayed?: boolean;
  onLiveProjection?: (projection: LiveProjectionUpdate) => void;
  db?: Database.Database;
} = {}): EventRow | null {
  const db = options.db ?? getDb();
  const isHistoricalImport = isHistoricalImportedEvent(event);
  // WHY: A batch-imported benchmark owns historical cells and cannot establish current session
  // liveness.
  const isBenchmark = event.source === 'benchmark';
  if (event.event_id) {
    const existing = db.prepare('SELECT id FROM events WHERE event_id = ?').get(event.event_id) as { id: number } | undefined;
    if (existing) return null;
  }

  // WHY: Git resolution and filesystem reads can block; doing them under the write transaction would
  // stall other writers.

  const gitBranch = options.gitBranch ?? null;
  if (gitBranch && !event.branch) event.branch = gitBranch;

  if (!event.project || !event.branch) {
    const session = db.prepare('SELECT project, branch FROM sessions WHERE id = ?').get(event.session_id) as { project: string | null; branch: string | null } | undefined;
    if (session) {
      if (!event.project && session.project) event.project = session.project;
      if (!event.branch && session.branch) event.branch = session.branch;
    }
  }

  let costSource: CostSource | null = event.cost_usd === undefined || event.cost_usd === null
    ? null
    : event.cost_source ?? 'reported';
  const hasUsage = event.tokens_in > 0 || event.tokens_out > 0
    || (event.cache_read_tokens ?? 0) > 0 || (event.cache_write_tokens ?? 0) > 0;
  if (event.model && hasUsage && costSource === null) {
    event.cost_usd = pricingRegistry.calculate(event.model, {
      input: event.tokens_in,
      output: event.tokens_out,
      cacheRead: event.cache_read_tokens,
      cacheWrite: event.cache_write_tokens,
      cacheWrite1h: event.cache_write_1h_tokens,
      speed: event.speed,
    }, event.client_timestamp);
    if (event.cost_usd !== null) costSource = 'estimated';
  }

  const metadata = truncateMetadata(event.metadata);

  // WHY: A partial event insert must not leave session totals or lifecycle ahead of the committed
  // event.
  const occurredAt = options.replayed && event.client_timestamp ? event.client_timestamp : null;
  const insert = db.transaction((): EventRow => {
    const agentId = `${event.agent_type}-default`;
    upsertAgent(agentId, event.agent_type, undefined, db);
    const leads = occurredAt === null || (db.prepare(`
      SELECT 1 FROM sessions WHERE id = ? AND last_event_at > datetime(?)
    `).get(event.session_id, occurredAt) === undefined);
    if (occurredAt === null) {
      upsertSession(event.session_id, agentId, event.agent_type, event.project, event.branch, event.mode, db);
    } else {
      upsertReplayedSession(event.session_id, agentId, event.agent_type, occurredAt, event.project, event.branch, event.mode, db);
    }

    const eventSource = event.source || 'api';
    const sourceRef = eventSource === 'import' ? (event.source_ref ?? null) : null;
    let result: Database.RunResult;
    try {
      result = db.prepare(`
        INSERT INTO events (event_id, session_id, agent_type, event_type, tool_name, status,
          tokens_in, tokens_out, branch, project, duration_ms, created_at, client_timestamp,
          metadata, payload_truncated, model, cost_usd, cache_read_tokens, cache_write_tokens,
          cache_write_1h_tokens, source, study_id, study, cost_source, source_ref, speed)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        event.event_id || null,
        event.session_id,
        event.agent_type,
        event.event_type,
        event.tool_name || null,
        event.status,
        event.tokens_in,
        event.tokens_out,
        event.branch || null,
        event.project || null,
        event.duration_ms ?? null,
        event.client_timestamp || null,
        metadata.value,
        metadata.truncated ? 1 : 0,
        event.model || null,
        event.cost_usd ?? null,
        event.cache_read_tokens ?? 0,
        event.cache_write_tokens ?? 0,
        event.cache_write_1h_tokens ?? 0,
        eventSource,
        event.study_id ?? null,
        event.study ?? null,
        costSource,
        sourceRef,
        event.speed ?? null
      );
    } catch (err: unknown) {
      // WHY: Only a duplicate event ID proves a concurrent writer already ingested the event.
      if (err instanceof Error && err.message.includes('UNIQUE constraint failed: events.event_id')) {
        throw DUPLICATE_EVENT_ID;
      }
      throw err;
    }

    if (result.changes === 0) throw DUPLICATE_EVENT_ID;

    // WHY: Imported lifecycle markers may describe a snapshot rather than a live process transition.
    if (event.event_type === 'turn_end' && leads && event.source !== 'import' && !isHistoricalImport) {
      idleSession(event.session_id, db);
    } else if (event.event_type === 'session_end' && leads && (event.source !== 'import' || isHistoricalImport)) {
      endSession(event.session_id, db);
    }

    if (isHistoricalImport || isBenchmark) {
      db.prepare(`
        UPDATE sessions SET status = 'ended', ended_at = COALESCE(ended_at, datetime('now'))
        WHERE id = ? AND status != 'ended'
      `).run(event.session_id);
    }

    return db.prepare('SELECT * FROM events WHERE id = ?').get(result.lastInsertRowid) as EventRow;
  });

  let row: EventRow;
  try {
    row = insert();
  } catch (err) {
    if (err === DUPLICATE_EVENT_ID) return null;
    throw err;
  }
  markStatsDirty();

  // WHY: A historical benchmark can carry a real harness name; that alone cannot make it a live
  // session.
  const harness = !isBenchmark && row.source !== 'import'
    ? getHarnessAdapter(row.agent_type)
    : undefined;
  if (harness?.onEventIngested) {
    // WHY: Returning a write error after commit would tell the caller to retry a row already stored.
    try {
      const projection = harness.onEventIngested(db, row);
      if (projection) options.onLiveProjection?.(projection);
    } catch (err) {
      console.error(`[ingest] ${harness.id} live projection failed for event ${row.id}:`, err);
    }
  }

  return row;
}

/**
 * Backfill a benchmark cell's cost after its model gains a price. Benchmark
 * re-imports hit the duplicate early-return in `insertEvent`, so a row first
 * stored with `cost_usd = NULL` (unpriced at import time) would otherwise keep
 * billing as $0 even once rates are added — the "$0 rather than raising" trap.
 * Updates only null-cost benchmark rows so a real captured cost is never
 * clobbered; returns true when a row was updated.
 */
/**
 * Retire the row a pre-Harbor-identity import created for this cell. Those
 * imports keyed canonical Harbor rows by the shared results directory
 * (`<dir>::<run_id>`, `study_id = <dir>`, no `metadata.suite`), so a corrected
 * re-import would otherwise leave the collapsed study beside the real one.
 * Matching the exact legacy key from the same directory limits this to the row
 * that file produced; returns true when a row was removed.
 */
export function retireLegacyHarborBenchmarkEvent(legacyEventId: string, legacyStudy: string): boolean {
  const db = getDb();
  const result = db.prepare(`
    DELETE FROM events
    WHERE event_id = ? AND source = 'benchmark' AND study_id = ?
      AND json_extract(metadata, '$.suite') IS NULL
  `).run(legacyEventId, legacyStudy);
  if (result.changes === 0) return false;
  db.prepare(`
    DELETE FROM sessions
    WHERE id = ? AND NOT EXISTS (SELECT 1 FROM events WHERE session_id = sessions.id)
  `).run(legacyEventId);
  markStatsDirty();
  return true;
}

export function backfillBenchmarkCost(eventId: string, cost: number, costSource: CostSource): boolean {
  const db = getDb();
  const result = db.prepare(`
    UPDATE events SET cost_usd = ?, cost_source = ?
    WHERE event_id = ? AND source = 'benchmark' AND cost_usd IS NULL
  `).run(cost, costSource, eventId);
  if (result.changes > 0) {
    markStatsDirty();
    return true;
  }
  return false;
}

/**
 * Backfill a benchmark cell's ranking-eligibility metadata after re-import from a
 * file that now carries openbench's `usage_ranking_eligible` /
 * `usage_ranking_exclusion_reason`. Re-imports hit the duplicate early-return in
 * `insertEvent`, so a cell first stored before these fields existed would never
 * surface its eligibility without deleting the row. Updates only rows that lack
 * the field (json_extract → NULL for an absent key), so a genuine verdict is
 * never clobbered; returns true when a row was updated. Callers pass a real
 * verdict (eligible !== null) — there is nothing to backfill otherwise.
 */
export function backfillBenchmarkEvidence(
  eventId: string,
  eligible: boolean,
  reason: string | null,
): boolean {
  const db = getDb();
  const result = db.prepare(`
    UPDATE events
    SET metadata = json_set(
      COALESCE(NULLIF(metadata, ''), '{}'),
      '$.usage_ranking_eligible', json(@eligible),
      '$.usage_ranking_exclusion_reason', @reason
    )
    WHERE event_id = @id AND source = 'benchmark'
      AND json_extract(metadata, '$.usage_ranking_eligible') IS NULL
  `).run({ id: eventId, eligible: eligible ? 'true' : 'false', reason });
  if (result.changes > 0) {
    markStatsDirty();
    return true;
  }
  return false;
}

export function listTraceQualityEventSourcesForSession(sessionId: string, db: Database.Database = getDb()): EventRow[] {
  return db.prepare(`
    SELECT *
    FROM events
    WHERE session_id = ?
    ORDER BY COALESCE(client_timestamp, created_at), id
  `).all(sessionId) as EventRow[];
}

/** One agent's usage in a Monitor total. `tokens_in` is uncached input only. */
export interface MonitorAgentUsage {
  tokens_in: number;
  tokens_out: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_usd: number;
}

export interface MonitorUsageTotals {
  total_tokens_in: number;
  total_tokens_out: number;
  total_cache_read_tokens: number;
  total_cache_write_tokens: number;
  total_cost_usd: number;
  usage_by_agent: Record<string, MonitorAgentUsage>;
}

/**
 * One pass grouped by agent; the totals are the sum of the groups. The unary
 * `+` keeps SQLite from grouping through an agent_type index that does not
 * cover the token columns: that plan looks up every row (seconds on a large
 * store) instead of scanning the covering usage index (milliseconds).
 */
export function monitorUsageSql(usageWhere: string): string {
  return `
    SELECT
      e.agent_type as agent_type,
      COALESCE(SUM(e.tokens_in), 0) as tokens_in,
      COALESCE(SUM(e.tokens_out), 0) as tokens_out,
      COALESCE(SUM(e.cache_read_tokens), 0) as cache_read_tokens,
      COALESCE(SUM(e.cache_write_tokens), 0) as cache_write_tokens,
      COALESCE(SUM(e.cost_usd), 0) as cost_usd
    FROM events e ${usageWhere}
    GROUP BY +e.agent_type
  `;
}

/**
 * Sum the Monitor's usage rows (`usageWhere` already reconciles OTEL usage the
 * import covers away), per agent and in total. The v2 stats read and the SSE
 * broadcast share this, so the bar they both feed never changes shape.
 */
export function sumMonitorUsage(db: Database.Database, usageWhere: string, params: unknown[]): MonitorUsageTotals {
  const rows = db.prepare(monitorUsageSql(usageWhere)).all(...params) as Array<MonitorAgentUsage & { agent_type: string }>;
  const totals: MonitorUsageTotals = {
    total_tokens_in: 0,
    total_tokens_out: 0,
    total_cache_read_tokens: 0,
    total_cache_write_tokens: 0,
    total_cost_usd: 0,
    usage_by_agent: {},
  };
  for (const { agent_type, ...usage } of rows) {
    totals.usage_by_agent[agent_type] = usage;
    totals.total_tokens_in += usage.tokens_in;
    totals.total_tokens_out += usage.tokens_out;
    totals.total_cache_read_tokens += usage.cache_read_tokens;
    totals.total_cache_write_tokens += usage.cache_write_tokens;
    totals.total_cost_usd += usage.cost_usd;
  }
  return totals;
}

export interface Stats extends MonitorUsageTotals {
  total_events: number;
  active_sessions: number;
  total_sessions: number;
  live_sessions: number;
  active_agents: number;
  tool_breakdown: Record<string, number>;
  agent_breakdown: Record<string, number>;
  model_breakdown: Record<string, number>;
  branches: string[];
}

function subtractBreakdownRows(
  allRows: Array<{ key: string; count: number }>,
  excludedRows: Array<{ key: string; count: number }>,
): Record<string, number> {
  const excluded = new Map(excludedRows.map(row => [row.key, row.count]));
  return Object.fromEntries(allRows
    .map(row => [row.key, row.count - (excluded.get(row.key) ?? 0)] as const)
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1]));
}

export function getStats(filters?: { agentType?: string; since?: string }): Stats {
  const db = getDb();
  updateIdleSessions(config.sessionTimeoutMinutes);
  const conditions: string[] = [excludeBenchmarkUsageCondition('e')];
  const params: unknown[] = [];

  if (filters?.agentType) {
    conditions.push('e.agent_type = ?');
    params.push(filters.agentType);
  }
  if (filters?.since) {
    conditions.push('datetime(e.created_at) >= datetime(?)');
    params.push(filters.since);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  // WHY: Overlapping OTEL and import records are two events but only one billable usage observation.
  const hasFilters = Boolean(filters?.agentType || filters?.since);
  const totalEvents = hasFilters
    ? (db.prepare(`SELECT COUNT(*) as count FROM events e ${where}`).get(...params) as { count: number }).count
    : (db.prepare('SELECT COUNT(*) as count FROM events').get() as { count: number }).count
      - (db.prepare("SELECT COUNT(*) as count FROM events WHERE source = 'benchmark'").get() as { count: number }).count;
  const usageWhere = `${where}
    AND ${usageMetricPresenceCondition('e')}
    AND ${excludeOverlappingOtelUsageCondition('e')}`;
  const usageTotals = sumMonitorUsage(db, usageWhere, params);

  const activeSessions = (db.prepare(
    `SELECT COUNT(*) as count FROM sessions WHERE status = 'active'`
  ).get() as { count: number }).count;

  // WHY: Benchmark-only sessions would otherwise inflate the lifetime count even with benchmark
  // events excluded.
  const totalSessions = (db.prepare(
    `SELECT COUNT(*) as count FROM sessions s
     WHERE NOT EXISTS (
       SELECT 1 FROM events e WHERE e.session_id = s.id AND e.source = 'benchmark'
     )`
  ).get() as { count: number }).count;
  const liveSessions = (db.prepare(
    `SELECT COUNT(*) as count FROM sessions WHERE status != 'ended'`
  ).get() as { count: number }).count;
  const activeAgents = (db.prepare(
    `SELECT COUNT(DISTINCT agent_type) as count FROM sessions WHERE status != 'ended'`
  ).get() as { count: number }).count;

  let toolBreakdown: Record<string, number>;
  let agentBreakdown: Record<string, number>;
  let modelBreakdown: Record<string, number>;
  if (hasFilters) {
    const toolRows = db.prepare(`
      SELECT tool_name as key, COUNT(*) as count FROM events e
      ${where} AND tool_name IS NOT NULL
      GROUP BY tool_name ORDER BY count DESC
    `).all(...params) as Array<{ key: string; count: number }>;
    const agentRows = db.prepare(`
      SELECT agent_type as key, COUNT(*) as count FROM events e ${where}
      GROUP BY agent_type ORDER BY count DESC
    `).all(...params) as Array<{ key: string; count: number }>;
    const modelRows = db.prepare(`
      SELECT model as key, COUNT(*) as count FROM events e
      ${where} AND model IS NOT NULL
      GROUP BY model ORDER BY count DESC
    `).all(...params) as Array<{ key: string; count: number }>;
    toolBreakdown = subtractBreakdownRows(toolRows, []);
    agentBreakdown = subtractBreakdownRows(agentRows, []);
    modelBreakdown = subtractBreakdownRows(modelRows, []);
  } else {
    const dimensionRows = (column: 'tool_name' | 'agent_type' | 'model', benchmarkOnly: boolean) => db.prepare(`
      SELECT ${column} as key, COUNT(*) as count
      FROM events
      WHERE ${benchmarkOnly ? "source = 'benchmark' AND " : ''}${column} IS NOT NULL
      GROUP BY ${column}
      ORDER BY count DESC
    `).all() as Array<{ key: string; count: number }>;
    toolBreakdown = subtractBreakdownRows(dimensionRows('tool_name', false), dimensionRows('tool_name', true));
    agentBreakdown = subtractBreakdownRows(dimensionRows('agent_type', false), dimensionRows('agent_type', true));
    modelBreakdown = subtractBreakdownRows(dimensionRows('model', false), dimensionRows('model', true));
  }

  const branchRows = db.prepare(`
    SELECT DISTINCT branch FROM sessions WHERE branch IS NOT NULL ORDER BY last_event_at DESC
  `).all() as { branch: string }[];

  return {
    total_events: totalEvents,
    active_sessions: activeSessions,
    total_sessions: totalSessions,
    live_sessions: liveSessions,
    active_agents: activeAgents,
    ...usageTotals,
    tool_breakdown: toolBreakdown,
    agent_breakdown: agentBreakdown,
    model_breakdown: modelBreakdown,
    branches: branchRows.map(r => r.branch),
  };
}

// WHY: The SSE broadcaster polls even on an idle dashboard. Repeating the full-table aggregates then
// would waste work.
let cachedBroadcastStats: Stats | null = null;
// WHY: Reopening the connection can expose writes that never marked this process's cache dirty.
let cachedBroadcastStatsDb: Database.Database | null = null;
let broadcastStatsDirty = true;

export function markStatsDirty(): void {
  broadcastStatsDirty = true;
}

export function getStatsForBroadcast(): Stats {
  const db = getDb();
  if (broadcastStatsDirty || cachedBroadcastStats === null || cachedBroadcastStatsDb !== db) {
    cachedBroadcastStats = getStats();
    cachedBroadcastStatsDb = db;
    broadcastStatsDirty = false;
  }
  return cachedBroadcastStats;
}

export type { ProviderQuotaBucket, ProviderQuotaBucketInput } from './quota-history.js';

export type ProviderName = 'claude' | 'codex' | 'antigravity';

export interface ProviderQuotaWindow {
  used_percent: number;
  remaining_percent: number;
  resets_at: string | null;
  window_minutes: number | null;
}

export interface ProviderQuotaCredits {
  has_credits: boolean;
  unlimited: boolean;
  balance: string | null;
}

export interface ProviderQuotaSnapshot {
  provider: ProviderName;
  agent_type: 'claude_code' | 'codex' | 'antigravity';
  status: 'available' | 'unavailable' | 'error';
  source: string | null;
  updated_at: string | null;
  account_label: string | null;
  plan_type: string | null;
  limit_id: string | null;
  limit_name: string | null;
  error_message: string | null;
  primary: ProviderQuotaWindow | null;
  secondary: ProviderQuotaWindow | null;
  buckets: ProviderQuotaBucket[];
  credits: ProviderQuotaCredits | null;
  /** The windows are last known after their own collector's refresh error, a reset, or the source's freshness limit. */
  stale: boolean;
  /** When the windows were read; null without windows. */
  windows_observed_at: string | null;
}

interface ProviderQuotaWindowInput {
  used_percent?: number | null;
  resets_at?: string | number | null;
  window_minutes?: number | null;
}

export interface ProviderQuotaSnapshotInput {
  provider: ProviderName;
  agent_type?: 'claude_code' | 'codex' | 'antigravity';
  status?: ProviderQuotaSnapshot['status'];
  source?: string | null;
  updated_at?: string | null;
  account_label?: string | null;
  plan_type?: string | null;
  fallback_plan_type?: string | null;
  limit_id?: string | null;
  limit_name?: string | null;
  error_message?: string | null;
  primary?: ProviderQuotaWindowInput | null;
  secondary?: ProviderQuotaWindowInput | null;
  credits?: {
    has_credits?: boolean | null;
    unlimited?: boolean | null;
    balance?: string | null;
  } | null;
  raw_payload?: unknown;
  buckets?: ProviderQuotaBucketInput[];
  account_key?: string | null;
  source_version?: string | null;
}

const PROVIDER_DEFAULTS: Record<ProviderName, Omit<ProviderQuotaSnapshot, 'provider'>> = {
  claude: {
    agent_type: 'claude_code',
    status: 'unavailable',
    source: null,
    updated_at: null,
    account_label: null,
    plan_type: null,
    limit_id: null,
    limit_name: null,
    error_message: null,
    primary: null,
    secondary: null,
    credits: null,
    stale: false,
    windows_observed_at: null,
    buckets: [],
  },
  codex: {
    agent_type: 'codex',
    status: 'unavailable',
    source: null,
    updated_at: null,
    account_label: null,
    plan_type: null,
    limit_id: null,
    limit_name: null,
    error_message: null,
    primary: null,
    secondary: null,
    credits: null,
    stale: false,
    windows_observed_at: null,
    buckets: [],
  },
  antigravity: {
    agent_type: 'antigravity',
    status: 'unavailable',
    source: null,
    updated_at: null,
    account_label: null,
    plan_type: null,
    limit_id: null,
    limit_name: null,
    error_message: null,
    primary: null,
    secondary: null,
    credits: null,
    stale: false,
    windows_observed_at: null,
    buckets: [],
  },
};

function normalizeQuotaWindow(input: ProviderQuotaWindowInput | null | undefined): ProviderQuotaWindow | null {
  if (!input) return null;
  if (input.used_percent == null || !Number.isFinite(input.used_percent)) return null;
  const usedPercent = Math.max(0, Math.min(input.used_percent, 100));
  return {
    used_percent: usedPercent,
    remaining_percent: Math.max(0, Math.min(100 - usedPercent, 100)),
    resets_at: normalizeQuotaReset(input.resets_at),
    window_minutes: input.window_minutes == null || !Number.isFinite(input.window_minutes)
      ? null
      : Math.max(0, Math.round(input.window_minutes)),
  };
}

function normalizeQuotaTimestamp(value: string | null | undefined): string {
  if (value) {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }
  return new Date(Date.now()).toISOString();
}

interface StoredQuotaReading {
  account_label: string | null;
  plan_type: string | null;
  limit_id: string | null;
  limit_name: string | null;
  primary_used_percent: number | null;
  primary_window_minutes: number | null;
  primary_resets_at: string | null;
  secondary_used_percent: number | null;
  secondary_window_minutes: number | null;
  secondary_resets_at: string | null;
  credits_has_credits: number | null;
  credits_unlimited: number | null;
  credits_balance: string | null;
  raw_payload: string | null;
  windows_observed_at: string | null;
}

export function upsertProviderQuotaSnapshot(
  input: ProviderQuotaSnapshotInput,
  _options: { onlyIfNewer?: boolean } = {},
): void {
  const db = getDb();
  db.transaction(() => writeProviderQuotaSnapshot(db, input))();
}

function writeProviderQuotaSnapshot(
  db: Database.Database,
  input: ProviderQuotaSnapshotInput,
): void {
  const defaults = PROVIDER_DEFAULTS[input.provider];
  const primary = normalizeQuotaWindow(input.primary);
  const secondary = normalizeQuotaWindow(input.secondary);
  const credits = input.credits
    ? {
        has_credits: Boolean(input.credits.has_credits),
        unlimited: Boolean(input.credits.unlimited),
        balance: input.credits.balance ?? null,
      }
    : null;
  const previous = db.prepare('SELECT updated_at, status, source, error_message, windows_observed_at FROM provider_quotas WHERE provider = ?').get(input.provider) as
    { updated_at: string | null; status: string; source: string | null; error_message: string | null; windows_observed_at: string | null } | undefined;
  const timestamp = normalizeQuotaTimestamp(input.updated_at);
  const lastTimestamp = Date.parse(previous?.updated_at ?? '');
  const updatedAt = input.updated_at ? timestamp
    : new Date(Math.max(Date.parse(timestamp), Number.isFinite(lastTimestamp) ? lastTimestamp + 1 : 0)).toISOString();
  const hasIncomingBuckets = Array.isArray(input.buckets) && input.buckets.length > 0;
  const incomingStatus = input.status ?? (primary || secondary || hasIncomingBuckets ? 'available' : defaults.status);
  const isSecondaryErrorOnAvailable = previous?.status === 'available'
    && previous.error_message != null
    && previous.windows_observed_at != null
    && previous.updated_at != null
    && Date.parse(previous.updated_at) > Date.parse(previous.windows_observed_at);
  const guardTimestamp = incomingStatus === 'available' && isSecondaryErrorOnAvailable
    ? previous.windows_observed_at!
    : previous?.updated_at;
  if (guardTimestamp && Date.parse(updatedAt) <= Date.parse(guardTimestamp)) return;
  const buckets = normalizeQuotaBuckets(input, updatedAt);
  const status = input.status ?? (primary || secondary || buckets.length ? 'available' : defaults.status);

  // WHY: A failed refresh gives no new quota evidence; keep the last known reading available as
  // stale.
  const lastGood = status === 'error' && !primary && !secondary && canPreserveQuotaReading(db, input)
    ? db.prepare(`
        SELECT account_label, plan_type, limit_id, limit_name, primary_used_percent,
          primary_window_minutes, primary_resets_at, secondary_used_percent,
          secondary_window_minutes, secondary_resets_at, credits_has_credits,
          credits_unlimited, credits_balance, raw_payload, windows_observed_at
        FROM provider_quotas
        WHERE provider = ? AND (primary_used_percent IS NOT NULL OR secondary_used_percent IS NOT NULL
          OR EXISTS (SELECT 1 FROM provider_quota_collection_state s WHERE s.provider = provider_quotas.provider AND s.buckets_json != '[]'))
      `).get(input.provider) as StoredQuotaReading | undefined
    : undefined;

  // WHY: Error state is kept per provider, but Claude and Antigravity each have two collectors. A
  // failure of one says nothing about a reading the other produced, so it must not stale that
  // reading or end its history.
  if (lastGood && previous?.status === 'available' && previous.source && input.source
    && quotaCollector(input.source) !== quotaCollector(previous.source)) {
    db.prepare('UPDATE provider_quotas SET updated_at = ?, error_message = ?, raw_payload = ? WHERE provider = ?')
      .run(updatedAt, input.error_message ?? defaults.error_message,
        sanitizeProviderQuotaRawPayload(input.provider, lastGood.raw_payload), input.provider);
    return;
  }

  const resolvedPlanType = resolveProviderQuotaPlanType(db, input, updatedAt, status);
  const result = db.prepare(`
    INSERT INTO provider_quotas (
      provider, agent_type, status, source, updated_at, account_label, plan_type,
      limit_id, limit_name, error_message, primary_used_percent, primary_window_minutes,
      primary_resets_at, secondary_used_percent, secondary_window_minutes,
      secondary_resets_at, credits_has_credits, credits_unlimited, credits_balance, raw_payload,
      windows_observed_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(provider) DO UPDATE SET
      agent_type = excluded.agent_type,
      status = excluded.status,
      source = excluded.source,
      updated_at = excluded.updated_at,
      account_label = excluded.account_label,
      plan_type = excluded.plan_type,
      limit_id = excluded.limit_id,
      limit_name = excluded.limit_name,
      error_message = excluded.error_message,
      primary_used_percent = excluded.primary_used_percent,
      primary_window_minutes = excluded.primary_window_minutes,
      primary_resets_at = excluded.primary_resets_at,
      secondary_used_percent = excluded.secondary_used_percent,
      secondary_window_minutes = excluded.secondary_window_minutes,
      secondary_resets_at = excluded.secondary_resets_at,
      credits_has_credits = excluded.credits_has_credits,
      credits_unlimited = excluded.credits_unlimited,
      credits_balance = excluded.credits_balance,
      raw_payload = excluded.raw_payload,
      windows_observed_at = excluded.windows_observed_at
  `).run(
    input.provider,
    input.agent_type ?? defaults.agent_type,
    status,
    input.source ?? defaults.source,
    updatedAt,
    input.account_label ?? lastGood?.account_label ?? defaults.account_label,
    resolvedPlanType ?? lastGood?.plan_type ?? defaults.plan_type,
    input.limit_id ?? lastGood?.limit_id ?? defaults.limit_id,
    input.limit_name ?? lastGood?.limit_name ?? defaults.limit_name,
    input.error_message ?? defaults.error_message,
    ...(lastGood
      ? [
          lastGood.primary_used_percent,
          lastGood.primary_window_minutes,
          lastGood.primary_resets_at,
          lastGood.secondary_used_percent,
          lastGood.secondary_window_minutes,
          lastGood.secondary_resets_at,
          lastGood.credits_has_credits,
          lastGood.credits_unlimited,
          lastGood.credits_balance,
          sanitizeProviderQuotaRawPayload(input.provider, lastGood.raw_payload),
          lastGood.windows_observed_at,
        ]
      : [
          primary?.used_percent ?? null,
          primary?.window_minutes ?? null,
          primary?.resets_at ?? null,
          secondary?.used_percent ?? null,
          secondary?.window_minutes ?? null,
          secondary?.resets_at ?? null,
          credits ? (credits.has_credits ? 1 : 0) : null,
          credits ? (credits.unlimited ? 1 : 0) : null,
          credits?.balance ?? null,
          sanitizeProviderQuotaRawPayload(input.provider, input.raw_payload),
          primary || secondary || buckets.length ? updatedAt : null,
        ]),
  );

  if (result.changes) recordQuotaObservation(db, input, updatedAt, status, buckets, primary, secondary);
}

const PUSH_QUOTA_FRESHNESS_MS = 60 * 60_000;
const POLLED_QUOTA_FRESHNESS_MS = new Map([
  ['codex-app-server', 3 * config.quotas.codexPollIntervalMs],
  ['claude-oauth-usage', 3 * config.quotas.claudePollIntervalMs],
  ['claude-ratelimit-headers', 3 * config.quotas.claudePollIntervalMs],
  ['antigravity-cli-usage', 3 * config.quotas.antigravityPollIntervalMs],
]);

export function getProviderQuotas(): ProviderQuotaSnapshot[] {
  const db = getDb();
  const rows = db.prepare(`
    SELECT
      provider, agent_type, status, source, updated_at, account_label, plan_type,
      limit_id, limit_name, error_message, primary_used_percent, primary_window_minutes,
      primary_resets_at, secondary_used_percent, secondary_window_minutes,
      secondary_resets_at, credits_has_credits, credits_unlimited, credits_balance,
      windows_observed_at
    FROM provider_quotas
  `).all() as Array<{
    provider: ProviderName;
    agent_type: 'claude_code' | 'codex' | 'antigravity';
    status: ProviderQuotaSnapshot['status'];
    source: string | null;
    updated_at: string | null;
    account_label: string | null;
    plan_type: string | null;
    limit_id: string | null;
    limit_name: string | null;
    error_message: string | null;
    primary_used_percent: number | null;
    primary_window_minutes: number | null;
    primary_resets_at: string | null;
    secondary_used_percent: number | null;
    secondary_window_minutes: number | null;
    secondary_resets_at: string | null;
    credits_has_credits: number | null;
    credits_unlimited: number | null;
    credits_balance: string | null;
    windows_observed_at: string | null;
  }>;

  const byProvider = new Map(rows.map((row) => [row.provider, row]));
  const now = Date.now();

  return (['claude', 'codex', 'antigravity'] as const).map((provider) => {
    const row = byProvider.get(provider);
    if (!row) {
      return { provider, ...PROVIDER_DEFAULTS[provider] };
    }

    const primary = normalizeQuotaWindow({
      used_percent: row.primary_used_percent,
      resets_at: row.primary_resets_at,
      window_minutes: row.primary_window_minutes,
    });
    const secondary = normalizeQuotaWindow({
      used_percent: row.secondary_used_percent,
      resets_at: row.secondary_resets_at,
      window_minutes: row.secondary_window_minutes,
    });
    const storedBuckets = readProviderQuotaBuckets(db, provider);
    const buckets = storedBuckets.length > 0 ? storedBuckets
      : normalizeQuotaBuckets({ provider, primary, secondary }, row.windows_observed_at ?? row.updated_at ?? '')
        .map(({ reset_raw: _resetRaw, ...bucket }) => bucket);
    const hasWindows = primary !== null || secondary !== null || buckets.length > 0;
    const freshnessMs = POLLED_QUOTA_FRESHNESS_MS.get(row.source ?? '') ?? PUSH_QUOTA_FRESHNESS_MS;
    const stale = hasWindows && (
      row.status !== 'available'
      || Date.parse(primary?.resets_at ?? '') < now
      || Date.parse(secondary?.resets_at ?? '') < now
      || buckets.some(bucket => !bucket.disabled && (!bucket.observed_at || Date.parse(bucket.resets_at ?? '') < now || Date.parse(bucket.observed_at) < now - freshnessMs))
      || Date.parse(row.windows_observed_at ?? '') < now - freshnessMs
    );
    return {
      provider,
      agent_type: row.agent_type,
      status: row.status,
      source: row.source,
      updated_at: row.updated_at,
      account_label: row.account_label,
      plan_type: row.plan_type,
      limit_id: row.limit_id,
      limit_name: row.limit_name,
      error_message: row.error_message,
      primary,
      secondary,
      buckets,
      credits: row.credits_has_credits == null && row.credits_unlimited == null && row.credits_balance == null
        ? null
        : {
            has_credits: Boolean(row.credits_has_credits),
            unlimited: Boolean(row.credits_unlimited),
            balance: row.credits_balance,
          },
      stale,
      windows_observed_at: hasWindows ? row.windows_observed_at ?? (buckets[0]?.observed_at || null) : null,
    };
  });
}

/** Claude Code's running totals for one session, as its statusline reports them. */
export interface ClaudeSessionAccounting {
  session_id: string;
  observed_at: string;
  /** When the process whose totals these are started; the totals cover only it. */
  process_started_at: string;
  /** How long that process had run when the totals were read; it only grows. */
  process_duration_ms: number;
  cost_usd: number;
  claude_version: string | null;
}

/**
 * Keep a session's latest totals. The bridge posts in the background, so a
 * sample can arrive after a newer one, even from the process before a restart.
 * A sample's process is identified by its start (receipt time less its
 * duration), which is stable within a process up to delivery delay:
 *
 * - a sample from a process that started later replaces the stored one (a
 *   restart or resume resets the counters);
 * - one from the same process replaces it only if it has run at least as long;
 * - one from an older process is dropped.
 */
export function recordClaudeSessionAccounting(snapshot: ClaudeSessionAccounting): void {
  getDb().prepare(`
    INSERT INTO claude_session_accounting
      (session_id, observed_at, process_started_at, process_duration_ms, cost_usd, claude_version)
    VALUES (@session_id, @observed_at, @process_started_at, @process_duration_ms, @cost_usd, @claude_version)
    ON CONFLICT(session_id) DO UPDATE SET
      observed_at = excluded.observed_at,
      process_started_at = excluded.process_started_at,
      process_duration_ms = excluded.process_duration_ms,
      cost_usd = excluded.cost_usd,
      claude_version = excluded.claude_version
    WHERE (julianday(excluded.process_started_at) - julianday(claude_session_accounting.process_started_at))
            * 86400000 > @same_process_ms
       OR (ABS(julianday(excluded.process_started_at) - julianday(claude_session_accounting.process_started_at))
            * 86400000 <= @same_process_ms
           AND excluded.process_duration_ms >= claude_session_accounting.process_duration_ms)
  `).run({ ...snapshot, same_process_ms: SAME_PROCESS_MS });
}

/** Derived starts within this of each other belong to one process: delivery delay, not a restart. */
const SAME_PROCESS_MS = 60_000;

/** One session's harness cost beside what amon recorded for the same window. */
export interface ClaudeSessionCostCheck extends ClaudeSessionAccounting {
  amon_cost_usd: number;
  /** Imported rows in the window with usage but no cost; any makes the ratio unknowable. */
  unpriced_rows: number;
  /** amon's cost over the harness's; null when the harness reports no cost. */
  ratio: number | null;
}

/**
 * The latest sessions' harness cost beside amon's imported cost for the same
 * session and window. Both count once per API response, so they should agree
 * closely; amon runs slightly low because the harness also pays for calls that
 * never reach a transcript, such as compaction; the split is unmeasured. A ratio near 2 would mean
 * imports are counting every content-block line, as Claude Code's `/stats` did before 2.1.354.
 */
interface ClaudeModelCostRow {
  model: string | null;
  cost: number;
  unpriced: number;
  cache_write: number;
  cache_write_1h: number;
  fast_rows: number;
}

/**
 * A Claude session's imported cost per model between two producer times, with
 * the rows that carry usage but no cost (an unpriced model), which a sum skips.
 */
export function importedClaudeCostByModel(
  sessionId: string,
  since: string,
  until: string,
  db = getDb(),
): ClaudeModelCostRow[] {
  return db.prepare(`
    SELECT model, COUNT(${eventSpeedExpr(db)}) AS fast_rows, COALESCE(SUM(cost_usd), 0) AS cost,
      COALESCE(SUM(cache_write_tokens), 0) AS cache_write, COALESCE(SUM(cache_write_1h_tokens), 0) AS cache_write_1h,
      SUM(CASE WHEN cost_usd IS NULL
        AND (tokens_in > 0 OR tokens_out > 0 OR cache_read_tokens > 0 OR cache_write_tokens > 0) THEN 1 ELSE 0 END) AS unpriced
    FROM events
    WHERE session_id = ? AND agent_type = 'claude_code' AND source = 'import'
      AND client_timestamp >= ? AND client_timestamp <= ?
    GROUP BY model
  `).all(sessionId, since, until) as ClaudeModelCostRow[];
}

export function checkClaudeSessionCosts(limit = 20, db = getDb()): ClaudeSessionCostCheck[] {
  const rows = db.prepare(`
    SELECT a.session_id, a.observed_at, a.process_started_at, a.process_duration_ms, a.cost_usd, a.claude_version,
      COALESCE((
        SELECT SUM(e.cost_usd) FROM events e
        WHERE e.session_id = a.session_id AND e.agent_type = 'claude_code' AND e.source = 'import'
          AND e.client_timestamp >= a.process_started_at AND e.client_timestamp <= a.observed_at
      ), 0) AS amon_cost_usd,
      (
        SELECT COUNT(*) FROM events e
        WHERE e.session_id = a.session_id AND e.agent_type = 'claude_code' AND e.source = 'import'
          AND e.client_timestamp >= a.process_started_at AND e.client_timestamp <= a.observed_at
          AND e.cost_usd IS NULL
          AND (e.tokens_in > 0 OR e.tokens_out > 0 OR e.cache_read_tokens > 0 OR e.cache_write_tokens > 0)
      ) AS unpriced_rows
    FROM claude_session_accounting a
    ORDER BY a.observed_at DESC
    LIMIT ?
  `).all(limit) as Array<Omit<ClaudeSessionCostCheck, 'ratio'>>;
  // WHY: SQL SUM skips unpriced rows, which would understate the total and distort the ratio.
  return rows.map(row => ({
    ...row,
    ratio: row.cost_usd > 0 && row.unpriced_rows === 0 ? row.amon_cost_usd / row.cost_usd : null,
  }));
}
