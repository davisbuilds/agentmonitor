import type { Database } from 'better-sqlite3';

const pendingCostIndex = new WeakMap<Database, boolean>();

export function pendingCostEventsTable(db: Database): string {
  let exists = pendingCostIndex.get(db);
  if (exists === undefined) {
    exists = !!db.prepare(`
      SELECT 1 FROM sqlite_master WHERE type = 'index' AND tbl_name = 'events' AND name = 'idx_events_cost_pending'
    `).get();
    pendingCostIndex.set(db, exists);
  }
  return exists ? 'events INDEXED BY idx_events_cost_pending' : 'events';
}

export function forgetPendingCostIndex(db: Database): void {
  pendingCostIndex.delete(db);
}
