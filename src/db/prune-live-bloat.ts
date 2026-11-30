import { createHash } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import { recountProjectedSummaryMessages, restoreProjectedSessionBounds } from '../live/projector.js';
import { maintainSessionTraceSummary } from '../trace-quality/summary.js';
import { runDatabaseMaintenance } from './database-maintenance.js';
import { inventoryCodexImportTwins, type CodexTwinExclusions } from './live-bloat-codex-twins.js';

export const DEFAULT_LIVE_BLOAT_CATEGORIES = ['dangling-codex-turns', 'empty-turns', 'orphaned-live'] as const;
export const LIVE_BLOAT_CATEGORIES = [...DEFAULT_LIVE_BLOAT_CATEGORIES, 'codex-import-twins'] as const;

export type LiveBloatCategory = typeof LIVE_BLOAT_CATEGORIES[number];

export interface LiveBloatInventory {
  db_path: string;
  categories: LiveBloatCategory[];
  counts: Partial<Record<LiveBloatCategory, { rows: number; bytes_reclaimable: number }>>;
  excluded: { codex_import_twins: CodexTwinExclusions };
  rows: number;
  bytes_reclaimable: number;
  digest: string;
  next_commands: string[];
}

const DELETE_ORDER = ['session_items', 'session_turns', 'browsing_sessions'] as const;
type TargetTable = typeof DELETE_ORDER[number];

interface SelectedRow {
  id: string;
  session_id: string;
  bytes: number;
}

interface PrunePlan {
  report: LiveBloatInventory;
  targets: Map<TargetTable, Map<string, SelectedRow>>;
  digest: string;
}

function textBytes(alias: string, fields: readonly string[]): string {
  return fields.map(field => `COALESCE(length(CAST(${alias}.${field} AS BLOB)), 0)`).join(' + ');
}

const TURN_ROW = `SELECT CAST(t.id AS TEXT) AS id, t.session_id, 8 + ${textBytes('t', [
  'session_id', 'agent_type', 'source_turn_id', 'status', 'title', 'started_at', 'ended_at', 'created_at',
])} AS bytes FROM session_turns t`;
const ITEM_ROW = `SELECT CAST(i.id AS TEXT) AS id, i.session_id, 24 + ${textBytes('i', [
  'session_id', 'source_item_id', 'kind', 'status', 'payload_json', 'created_at',
])} AS bytes FROM session_items i`;
const BROWSER_ROW = `SELECT b.id, b.id AS session_id, 40 + ${textBytes('b', [
  'id', 'project', 'agent', 'first_message', 'title', 'started_at', 'ended_at', 'parent_session_id', 'relationship_type',
  'live_status', 'last_item_at', 'integration_mode', 'fidelity', 'capabilities_json', 'file_path', 'file_hash',
  'project_identity', 'skill_context_capabilities_json', 'cwd',
])} AS bytes FROM browsing_sessions b`;

// WHY: A malformed cross-session link could reparent a non-target item through ON DELETE SET NULL.
const NO_FOREIGN_ITEMS = 'NOT EXISTS (SELECT 1 FROM session_items i WHERE i.turn_id = t.id AND i.session_id != t.session_id)';
const HAS_NO_ITEMS = 'NOT EXISTS (SELECT 1 FROM session_items i WHERE i.turn_id = t.id)';

function inventory(
  db: Database, canonicalPath: string, requested: readonly LiveBloatCategory[] = DEFAULT_LIVE_BLOAT_CATEGORIES,
): PrunePlan {
  const categories = [...new Set(requested)].sort();
  if (categories.length === 0 || categories.some(category => !LIVE_BLOAT_CATEGORIES.includes(category))) {
    throw new Error('Expected one or more live-bloat categories.');
  }
  const targets = new Map<TargetTable, Map<string, SelectedRow>>();
  const counts: LiveBloatInventory['counts'] = {};
  const excluded = { codex_import_twins: { no_rollout_twin: 0, parity: 0, referenced: 0 } };
  const hash = createHash('sha256').update(JSON.stringify(['live-bloat-prune-v1', canonicalPath, categories]) + '\n');
  for (const category of categories) {
    const categoryTargets = new Map<TargetTable, Map<string, SelectedRow>>();
    let rows = 0;
    let bytes = 0;
    const add = (table: TargetTable, row: SelectedRow, primary: boolean) => {
      let selected = categoryTargets.get(table);
      if (!selected) {
        selected = new Map();
        categoryTargets.set(table, selected);
      }
      if (selected.has(row.id)) return;
      selected.set(row.id, row);
      if (primary) rows++;
      bytes += row.bytes;
    };

    switch (category) {
      case 'dangling-codex-turns': {
        const childItems = db.prepare(`${ITEM_ROW} WHERE i.turn_id = ?`);
        const turns = db.prepare(`
          ${TURN_ROW}
          WHERE t.agent_type = 'codex' AND t.source_turn_id GLOB 'codex-event:*'
            AND ${NO_FOREIGN_ITEMS}
            AND (${HAS_NO_ITEMS} OR (
              NOT EXISTS (SELECT 1 FROM events e WHERE e.event_id = t.source_turn_id
                AND e.session_id = t.session_id AND e.agent_type = 'codex')
              AND NOT EXISTS (SELECT 1 FROM events e
                WHERE e.id = CAST(substr(t.source_turn_id, length('codex-event:') + 1) AS INTEGER)
                  AND t.source_turn_id = 'codex-event:' || e.id AND e.event_id IS NULL
                  AND e.session_id = t.session_id AND e.agent_type = 'codex')
            ))
        `);
        for (const row of turns.iterate() as Iterable<SelectedRow>) {
          add('session_turns', row, true);
          for (const child of childItems.iterate(row.id) as Iterable<SelectedRow>) add('session_items', child, false);
        }
        break;
      }
      case 'empty-turns':
        for (const row of db.prepare(`${TURN_ROW} WHERE ${HAS_NO_ITEMS}`).iterate() as Iterable<SelectedRow>) {
          add('session_turns', row, true);
        }
        break;
      case 'orphaned-live':
        for (const row of db.prepare(`
          ${TURN_ROW} WHERE ${NO_FOREIGN_ITEMS}
            AND NOT EXISTS (SELECT 1 FROM browsing_sessions b WHERE b.id = t.session_id)
        `).iterate() as Iterable<SelectedRow>) add('session_turns', row, true);
        for (const row of db.prepare(`
          ${ITEM_ROW} WHERE NOT EXISTS (SELECT 1 FROM browsing_sessions b WHERE b.id = i.session_id)
            AND NOT EXISTS (SELECT 1 FROM session_turns t WHERE t.id = i.turn_id AND t.session_id != i.session_id)
        `).iterate() as Iterable<SelectedRow>) add('session_items', row, true);
        break;
      case 'codex-import-twins': {
        const twins = inventoryCodexImportTwins(db);
        excluded.codex_import_twins = twins.excluded;
        const browser = db.prepare(`${BROWSER_ROW} WHERE b.id = ?`);
        const turns = db.prepare(`${TURN_ROW} WHERE t.session_id = ?`);
        const items = db.prepare(`${ITEM_ROW} WHERE i.session_id = ?`);
        for (const id of twins.eligible) {
          add('browsing_sessions', browser.get(id) as SelectedRow, true);
          for (const row of turns.iterate(id) as Iterable<SelectedRow>) add('session_turns', row, false);
          for (const row of items.iterate(id) as Iterable<SelectedRow>) add('session_items', row, false);
        }
        break;
      }
    }

    counts[category] = { rows, bytes_reclaimable: bytes };
    for (const [table, rows] of categoryTargets) {
      let combined = targets.get(table);
      if (!combined) {
        combined = new Map();
        targets.set(table, combined);
      }
      for (const id of [...rows.keys()].sort()) {
        const row = rows.get(id)!;
        hash.update(JSON.stringify([category, table, row.id, row.session_id]) + '\n');
        combined.set(id, row);
      }
    }
  }

  let rows = 0;
  let bytes = 0;
  for (const selected of targets.values()) {
    rows += selected.size;
    for (const row of selected.values()) bytes += row.bytes;
  }
  const digest = hash.digest('hex');
  return { digest, targets, report: {
    digest, categories, counts, excluded, db_path: canonicalPath, rows, bytes_reclaimable: bytes,
    next_commands: rows > 0 ? ['amon database compact --backup <path>'] : [],
  } };
}

export function readLiveBloatInventory(
  db: Database, canonicalPath: string, categories?: readonly LiveBloatCategory[],
): LiveBloatInventory {
  return inventory(db, canonicalPath, categories).report;
}

function applyPlan(db: Database, plan: PrunePlan): void {
  const affected = new Set<string>();
  const changes = db.prepare<[], { n: number }>('SELECT total_changes() AS n');
  const beforeDeletes = changes.get()!.n;
  for (const table of DELETE_ORDER) {
    const rows = plan.targets.get(table);
    if (!rows) continue;
    const deleteRow = db.prepare(`DELETE FROM ${table} WHERE id = ?`);
    for (const row of rows.values()) {
      if (deleteRow.run(row.id).changes !== 1) throw new Error(`Could not remove inventoried row from ${table}`);
      affected.add(row.session_id);
    }
  }

  if (changes.get()!.n - beforeDeletes !== plan.report.rows) {
    throw new Error('Unexpected database changes during prune; preview again.');
  }

  const hasBrowser = db.prepare('SELECT 1 FROM browsing_sessions WHERE id = ?');
  const hasEvents = db.prepare('SELECT 1 FROM events WHERE session_id = ? LIMIT 1');
  const hasMessages = db.prepare('SELECT 1 FROM messages WHERE session_id = ? LIMIT 1');
  const restoreWithoutTurns = db.prepare(`
    UPDATE browsing_sessions
    SET ended_at = CASE WHEN ended_at IS NOT NULL THEN COALESCE(latest.at, started_at) END,
        last_item_at = COALESCE(latest.at, started_at)
    FROM (
      SELECT (
        SELECT at FROM (
          SELECT created_at AS at FROM session_items WHERE session_id = @id
          UNION ALL
          SELECT COALESCE(client_timestamp, strftime('%Y-%m-%dT%H:%M:%fZ', created_at))
          FROM events WHERE session_id = @id
        ) WHERE julianday(at) IS NOT NULL ORDER BY julianday(at) DESC, at DESC LIMIT 1
      ) AS at
    ) AS latest
    WHERE id = @id AND fidelity = 'summary'
      AND NOT EXISTS (
        SELECT 1 FROM session_turns WHERE session_id = @id AND COALESCE(ended_at, started_at) IS NOT NULL
      )
  `);
  for (const sessionId of affected) {
    const browse = hasBrowser.get(sessionId);
    if (browse && !hasMessages.get(sessionId)) {
      recountProjectedSummaryMessages(db, sessionId);
      restoreProjectedSessionBounds(db, sessionId);
      restoreWithoutTurns.run({ id: sessionId });
    }
    if (browse || hasEvents.get(sessionId)) maintainSessionTraceSummary(sessionId, db);
  }
}

export function pruneLiveBloat(options: {
  dbPath: string;
  categories?: readonly LiveBloatCategory[];
  expectDigest?: string;
}): LiveBloatInventory & { applied: boolean } {
  const { report, applied } = runDatabaseMaintenance(options,
    (db, canonicalPath) => inventory(db, canonicalPath, options.categories), applyPlan);
  return { ...report, applied };
}
