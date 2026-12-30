import type { Database } from 'better-sqlite3';
import type { NormalizedIngestEvent } from '../contracts/event-contract.js';
import { getDb, openReadOnlyDb } from '../db/connection.js';
import {
  deleteImportedCodexRows,
  eventIdExists,
  insertEvent,
  listImportedCodexRows,
  resolveEventGitBranch,
  serializeEventMetadata,
  updateImportedCodexRow,
  type ImportedCodexRow,
} from '../db/queries.js';
import {
  findCrossSessionGuardianOtelSessions,
  isGuardianReviewMetadata,
} from '../db/usage-reconciliation.js';
import {
  getBrowsingIntegrationMode,
  recountProjectedSummaryMessages,
  removeProjectedSourceEvent,
  restoreProjectedSessionBounds,
} from '../live/projector.js';
import { pricingRegistry } from '../pricing/index.js';
import { maintainSessionTraceSummary } from '../trace-quality/summary.js';

export interface CodexReconcileCounts {
  /** False when the parse cannot own the session's rows (no `session_meta`). */
  reconciled: boolean;
  session_id: string | null;
  inserted: number;
  updated: number;
  deleted: number;
  unchanged: number;
}

export interface CodexReconcileOptions {
  apply: boolean;
  previewDb?: Database;
  db?: Database;
  /** Test seam: runs inside the session transaction after stale rows are deleted. */
  onAfterDelete?: () => void;
  /**
   * Runs inside the session transaction after the rows are written, when
   * applying. The importer records the file's hash here, so the hash commits
   * with the rows it describes: two overlapping imports of different snapshots
   * can then never leave older rows under a newer hash.
   */
  onCommit?: (counts: CodexReconcileCounts) => void;
}

/** A stored row's metadata; empty when it holds no readable object. */
export function storedMetadata(row: Pick<ImportedCodexRow, 'metadata'>): Record<string, unknown> {
  try {
    const metadata: unknown = JSON.parse(row.metadata);
    return metadata && typeof metadata === 'object' ? metadata as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/** A stored usage row billed from one per-request record (not a compaction the counter path billed). */
export function isRequestUsageRow(row: Pick<ImportedCodexRow, 'event_type' | 'metadata'>): boolean {
  return row.event_type === 'llm_response' && storedMetadata(row)._usage_source === 'request';
}

/** A stored usage row billed from the cumulative counter, not from a per-request record. */
export function isCounterUsageRow(row: Pick<ImportedCodexRow, 'event_type' | 'metadata'>): boolean {
  return row.event_type === 'llm_response' && !('_usage_source' in storedMetadata(row));
}
const OWN_ID_PREFIX = 'import-cdx-';
// WHY: Full transcript projections can share the summary ID and must survive a summary-only repair.
const SUMMARY_MODES = new Set(['codex-import', 'codex-otel', 'codex-summary']);
const RECONCILABLE_MODES = new Set([...SUMMARY_MODES, 'codex-jsonl']);

/**
 * Costs are sums of floating-point products, so the same tokens priced by the
 * same table can differ in the last bits. Such a difference is not a change.
 */
export function sameCost(a: number | null | undefined, b: number | null | undefined): boolean {
  if (a == null || b == null) return (a ?? null) === (b ?? null);
  return Math.abs(a - b) <= Math.max(1e-9, 1e-6 * Math.abs(b));
}

/**
 * The event a stored row is reconciled to. A rollout that never names its
 * model gets today's `config.toml` model from the parse, which says nothing
 * about the session: the model stored when it was imported is kept, and a
 * changed row is priced with it.
 */
export function reconciledEvent(row: ImportedCodexRow | undefined, event: NormalizedIngestEvent): NormalizedIngestEvent {
  const metadata = event.metadata as Record<string, unknown> | undefined;
  if (!row?.model || metadata?._model_source !== 'config' || row.model === event.model) return event;
  const cost_usd = event.cost_usd == null
    ? event.cost_usd
    : pricingRegistry.calculate(row.model, {
      input: event.tokens_in,
      output: event.tokens_out,
      cacheRead: event.cache_read_tokens ?? 0,
      speed: event.speed,
    }, event.client_timestamp) ?? undefined;
  return { ...event, model: row.model, cost_usd };
}

export function importedRowMatches(row: ImportedCodexRow, event: NormalizedIngestEvent): boolean {
  return row.event_id === (event.event_id ?? row.event_id)
    && row.event_type === event.event_type
    && row.tool_name === (event.tool_name ?? null)
    && row.status === event.status
    && row.tokens_in === event.tokens_in
    && row.tokens_out === event.tokens_out
    && row.cache_read_tokens === (event.cache_read_tokens ?? 0)
    && row.cache_write_tokens === (event.cache_write_tokens ?? 0)
    && row.speed === (event.speed ?? null)
    && row.model === (event.model ?? null)
    && sameCost(row.cost_usd, event.cost_usd)
    && row.client_timestamp === (event.client_timestamp ?? null)
    && row.metadata === serializeEventMetadata(event.metadata)
    && (event.source_ref === undefined || row.source_ref === event.source_ref);
}

function matchCodexImportRows(
  parsed: ReadonlyMap<string, NormalizedIngestEvent>,
  storedRows: readonly ImportedCodexRow[],
  db: Database,
): { matched: Map<string, ImportedCodexRow>; stale: ImportedCodexRow[] } {
  const storedById = new Map(storedRows.map(row => [row.event_id, row]));
  const storedBySourceRef = new Map<string, ImportedCodexRow>();
  for (const row of storedRows) {
    if (row.source_ref) storedBySourceRef.set(row.source_ref, row);
  }
  const claimed = new Set<number>();
  const matched = new Map<string, ImportedCodexRow>();

  for (const [id] of parsed) {
    const hit = storedById.get(id);
    if (hit && !claimed.has(hit.id)) {
      claimed.add(hit.id);
      matched.set(id, hit);
    }
  }

  for (const [id, parsedEvent] of parsed) {
    if (matched.has(id) || !parsedEvent.source_ref) continue;
    const hit = storedBySourceRef.get(parsedEvent.source_ref);
    if (!hit || claimed.has(hit.id)) continue;
    if (hit.event_type !== parsedEvent.event_type) continue;
    if (parsedEvent.event_type === 'tool_use' && hit.tool_name !== (parsedEvent.tool_name ?? null)) continue;
    if (id !== hit.event_id && !storedById.has(id) && eventIdExists(id, db)) continue;
    claimed.add(hit.id);
    matched.set(id, hit);
  }

  const stale = storedRows.filter(row => !claimed.has(row.id));
  return { matched, stale };
}

export function findClaimableGuardianPlaceholder(
  db: Database,
  event: NormalizedIngestEvent,
): { id: number; session_id: string } | null {
  if (!event.event_id) return null;
  if ((event.metadata as Record<string, unknown> | undefined)?._usage_source === 'guardian_review') {
    return null;
  }
  const holder = db.prepare(`
    SELECT id, session_id, metadata
    FROM events
    WHERE event_id = ? AND agent_type = 'codex' AND source = 'import'
  `).get(event.event_id) as { id: number; session_id: string; metadata: string | null } | undefined;
  if (!holder || holder.session_id === event.session_id) return null;
  try {
    const meta = holder.metadata ? JSON.parse(holder.metadata) as Record<string, unknown> : null;
    if (meta?._usage_source !== 'guardian_review') return null;
  } catch {
    return null;
  }
  return { id: holder.id, session_id: holder.session_id };
}

function previewCodexImport(
  db: Database,
  sessionId: string,
  parsed: ReadonlyMap<string, NormalizedIngestEvent>,
  counts: CodexReconcileCounts,
): CodexReconcileCounts {
  return db.transaction(() => {
    const browsingMode = getBrowsingIntegrationMode(db, sessionId);
    if (browsingMode !== null && !RECONCILABLE_MODES.has(browsingMode)) return counts;
    counts.reconciled = true;

    const storedRows = listImportedCodexRows(sessionId, db);
    const { matched, stale } = matchCodexImportRows(parsed, storedRows, db);
    counts.deleted = stale.length;
    for (const [id, parsedEvent] of parsed) {
      const row = matched.get(id);
      if (!row) {
        if (!eventIdExists(id, db) || findClaimableGuardianPlaceholder(db, parsedEvent) !== null) {
          counts.inserted++;
        }
      } else if (importedRowMatches(row, reconciledEvent(row, parsedEvent))) {
        counts.unchanged++;
      } else {
        counts.updated++;
      }
    }
    return counts;
  })();
}

/**
 * Make a Codex session's `import-cdx-` rows equal to its rollout's parse.
 *
 * The rollout is the only authority for these rows, and their ids are derived
 * from positions in it, so a rewritten rollout re-keys them: inserting only the
 * ids not yet stored left the old rows behind and refreshed cost onto stale
 * tokens. Here a row whose id the parse still produces is updated in place
 * (keeping its id and `created_at`), a row whose id it no longer produces is
 * deleted, and a new id is inserted. Event rows, stale legacy projections and
 * the trace summary change in one transaction.
 *
 * A parse without `session_meta` cannot prove which session it owns, so it is
 * reported unreconciled and nothing is written.
 */
export function reconcileCodexImport(
  events: NormalizedIngestEvent[],
  options: CodexReconcileOptions,
): CodexReconcileCounts {
  // WHY: Newer rollouts repeat session metadata; use the occurrence that insertion actually kept.
  const parsed = new Map<string, NormalizedIngestEvent>();
  for (const event of events) {
    if (event.event_id?.startsWith(OWN_ID_PREFIX) && !parsed.has(event.event_id)) parsed.set(event.event_id, event);
  }
  const sessionId = parsed.values().next().value?.session_id ?? null;
  const counts: CodexReconcileCounts = {
    reconciled: false, session_id: sessionId, inserted: 0, updated: 0, deleted: 0, unchanged: 0,
  };
  const ownsSession = sessionId !== null
    && events.some(event => event.event_type === 'session_start')
    && [...parsed.values()].every(event => event.session_id === sessionId);
  if (!ownsSession) return counts;

  if (!options.apply) {
    const readDb = options.previewDb ?? options.db;
    const db = readDb ?? openReadOnlyDb();
    try {
      return previewCodexImport(db, sessionId, parsed, counts);
    } finally {
      if (!readDb) db.close();
    }
  }

  const db = options.db ?? getDb();
  const browsingMode = getBrowsingIntegrationMode(db, sessionId);
  if (browsingMode !== null && !RECONCILABLE_MODES.has(browsingMode)) return counts;
  const canMutateSummaryProjection = browsingMode !== null && SUMMARY_MODES.has(browsingMode);
  counts.reconciled = true;

  const storedRows = listImportedCodexRows(sessionId, db);
  const { matched: preMatched } = matchCodexImportRows(parsed, storedRows, db);
  const additions = [...parsed.values()].filter(event => !preMatched.has(event.event_id!));
  const newest = additions.at(-1);
  const gitBranch = newest ? resolveEventGitBranch(newest) : null;

  db.transaction(() => {
    const rows = listImportedCodexRows(sessionId, db);
    const { matched, stale } = matchCodexImportRows(parsed, rows, db);
    const affectedGuardianOtelSessions = new Set<string>();
    const collectGuardianOtelSessions = (row: {
      session_id: string;
      client_timestamp?: string | null;
      model?: string | null;
      tokens_in?: number | null;
      tokens_out?: number | null;
      cache_read_tokens?: number | null;
      cache_write_tokens?: number | null;
      metadata?: unknown;
    }) => {
      if (!isGuardianReviewMetadata(row.metadata)) return;
      for (const otelSessionId of findCrossSessionGuardianOtelSessions(db, row)) {
        affectedGuardianOtelSessions.add(otelSessionId);
      }
    };
    for (const staleRow of stale) {
      collectGuardianOtelSessions({ ...staleRow, session_id: sessionId });
    }
    deleteImportedCodexRows(stale.map(row => row.id), db);
    const touched = stale.map(row => row.event_id);
    let projectionChanged = false;
    if (canMutateSummaryProjection) {
      for (const eventId of touched) {
        if (removeProjectedSourceEvent(db, sessionId, eventId)) projectionChanged = true;
      }
    }
    counts.deleted = stale.length;
    options.onAfterDelete?.();

    const claimedParents = new Set<string>();
    for (const parsedEvent of parsed.values()) {
      const existing = matched.get(parsedEvent.event_id!);
      const event = reconciledEvent(existing, parsedEvent);
      if (!existing) {
        const placeholder = findClaimableGuardianPlaceholder(db, event);
        if (placeholder) {
          deleteImportedCodexRows([placeholder.id], db);
          claimedParents.add(placeholder.session_id);
        }
        const inserted = insertEvent({ ...event }, { gitBranch, db });
        if (inserted) {
          counts.inserted++;
          touched.push(event.event_id!);
          collectGuardianOtelSessions(event);
        }
        continue;
      }
      if (importedRowMatches(existing, event)) {
        counts.unchanged++;
        continue;
      }
      const updated = updateImportedCodexRow(existing.id, event, db);
      if (!updated) continue;
      counts.updated++;
      touched.push(existing.event_id);
      if (event.event_id && event.event_id !== existing.event_id) touched.push(event.event_id);
      collectGuardianOtelSessions({ ...existing, session_id: sessionId });
      collectGuardianOtelSessions(event);
      if (canMutateSummaryProjection && removeProjectedSourceEvent(db, sessionId, existing.event_id)) {
        projectionChanged = true;
      }
    }

    if (canMutateSummaryProjection && projectionChanged) {
      recountProjectedSummaryMessages(db, sessionId);
      if (browsingMode === 'codex-import') restoreProjectedSessionBounds(db, sessionId);
    }
    const refreshedSummaries = new Set<string>();
    if (touched.length > 0) {
      if (canMutateSummaryProjection) assertNoImportedProjection(db, sessionId, touched);
      maintainSessionTraceSummary(sessionId, db);
      refreshedSummaries.add(sessionId);
    }
    for (const parentSessionId of claimedParents) {
      if (refreshedSummaries.has(parentSessionId)) continue;
      maintainSessionTraceSummary(parentSessionId, db);
      refreshedSummaries.add(parentSessionId);
    }
    for (const otelSessionId of affectedGuardianOtelSessions) {
      if (refreshedSummaries.has(otelSessionId)) continue;
      maintainSessionTraceSummary(otelSessionId, db);
      refreshedSummaries.add(otelSessionId);
    }
    options.onCommit?.(counts);
  })();
  return counts;
}

function assertNoImportedProjection(db: Database, sessionId: string, eventIds: string[]): void {
  const projected = db.prepare(`
    SELECT EXISTS (
      SELECT 1 FROM session_turns WHERE session_id = @sessionId AND source_turn_id = @eventId
    ) OR EXISTS (
      SELECT 1 FROM session_items WHERE session_id = @sessionId AND source_item_id = @eventId
    )
  `).pluck();
  for (const eventId of eventIds) {
    if (projected.get({ sessionId, eventId })) {
      throw new Error(`Codex import event ${eventId} still has a live projection`);
    }
  }
}
