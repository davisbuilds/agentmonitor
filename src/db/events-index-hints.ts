import type { Database } from 'better-sqlite3';

const presentIndexes = new WeakMap<Database, Map<string, boolean>>();

function hasEventsIndex(db: Database, name: string): boolean {
  let known = presentIndexes.get(db);
  if (!known) {
    known = new Map();
    presentIndexes.set(db, known);
  }
  let exists = known.get(name);
  if (exists === undefined) {
    exists = !!db.prepare(`
      SELECT 1 FROM sqlite_master WHERE type = 'index' AND tbl_name = 'events' AND name = ?
    `).get(name);
    known.set(name, exists);
  }
  return exists;
}

/**
 * The rows idx_events_codex_tool_results holds: Codex OTEL tool results. A query reaches the index only
 * when its WHERE repeats these terms verbatim.
 */
// WHY: json_extract throws on malformed metadata, and an index expression that throws refuses the
// row's INSERT or UPDATE; CASE evaluates it only for valid JSON.
export const CODEX_TOOL_RESULT_ROWS = `agent_type = 'codex'
  AND source = 'otel'
  AND event_type = 'tool_use'
  AND CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.otel_event_name') END = 'codex.tool_result'`;

export function pendingCostEventsTable(db: Database): string {
  return hasEventsIndex(db, 'idx_events_cost_pending') ? 'events INDEXED BY idx_events_cost_pending' : 'events';
}

/**
 * The events table pinned to the Codex OTEL tool-result index, or to the session index on a store
 * whose schema has not been upgraded yet. Queries using it must repeat the index's WHERE terms.
 */
export function codexToolResultEventsTable(db: Database): string {
  return hasEventsIndex(db, 'idx_events_codex_tool_results')
    ? 'events INDEXED BY idx_events_codex_tool_results'
    : 'events INDEXED BY idx_events_session_reconcile';
}

export function forgetEventsIndexes(db: Database): void {
  presentIndexes.delete(db);
}
