import type { Database } from 'better-sqlite3';
import { eventSpeedExpr } from '../db/event-speed.js';
import { pricingRegistry, storedEventPricingInstant, type UsageSpeed } from './index.js';

/**
 * Where a stored cost came from. `reported` is the producer's own figure (a
 * captured provider bill, Claude Code's cost attribute) and is never rewritten
 * by a recalc. `estimated` came from our pricing tables and can be re-derived
 * when a rate is added or corrected.
 */
export type CostSource = 'reported' | 'estimated';

// WHY: SQLite's partial-index predicate must match for the pending-cost lookup to use the index.
const UNATTRIBUTED = 'cost_usd IS NOT NULL AND cost_source IS NULL';

interface UnattributedRow {
  id: number;
  source: string | null;
  agent_type: string | null;
  model: string | null;
  tokens_in: number;
  tokens_out: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cache_write_1h_tokens: number;
  speed: UsageSpeed | null;
  cost_usd: number;
  created_at: string;
  client_timestamp: string | null;
}

function sameCost(a: number, b: number): boolean {
  return Math.abs(a - b) <= Math.max(1e-9, 1e-6 * Math.abs(b));
}

function inferCostSource(row: UnattributedRow): CostSource {
  if (row.source === 'import' && (row.agent_type === 'codex' || row.agent_type === 'antigravity')) {
    return 'estimated';
  }
  if (row.source === 'benchmark') return 'reported';
  const estimate = row.model
    ? pricingRegistry.calculate(row.model, {
        input: row.tokens_in,
        output: row.tokens_out,
        cacheRead: row.cache_read_tokens,
        cacheWrite: row.cache_write_tokens,
        cacheWrite1h: row.cache_write_1h_tokens,
        speed: row.speed,
      }, storedEventPricingInstant(row))
    : null;
  return estimate !== null && sameCost(row.cost_usd, estimate) ? 'estimated' : 'reported';
}

const unattributedRowsSql = (db: Database) => `
  SELECT id, source, agent_type, model, tokens_in, tokens_out, cache_read_tokens, cache_write_tokens,
         cache_write_1h_tokens, ${eventSpeedExpr(db)} AS speed, cost_usd, created_at, client_timestamp
  FROM events WHERE ${UNATTRIBUTED}
`;

export function previewCostSourceAttributions(db: Database): { count: number; byRowId: Map<number, CostSource> } {
  const byRowId = new Map<number, CostSource>();
  for (const row of db.prepare(unattributedRowsSql(db)).iterate() as Iterable<UnattributedRow>) {
    byRowId.set(row.id, inferCostSource(row));
  }
  return { count: byRowId.size, byRowId };
}

/**
 * Label cost rows written before provenance was recorded. Returns rows labelled.
 *
 * Producers that never send a cost (the Codex and Antigravity importers) wrote
 * estimates, even where a later rate correction means the stored
 * value no longer matches the tables. A benchmark cost is the captured bill.
 * Everywhere else a producer may have sent its own figure, and the row does not
 * say whether it did, so a cost equal to what the tables give at the event's
 * time is taken as an estimate and any other as reported. Ambiguity resolves
 * toward `reported`: mislabelling an estimate only leaves it stale, which is
 * today's behavior, while mislabelling a reported cost would let a recalc
 * overwrite it.
 */
export function attributeCostSources(db: Database): number {
  return db.transaction(() => {
    let labelled = db.prepare(`
      UPDATE events SET cost_source = 'estimated'
      WHERE ${UNATTRIBUTED}
        AND source = 'import' AND agent_type IN ('codex', 'antigravity')
    `).run().changes;
    labelled += db.prepare(`
      UPDATE events SET cost_source = 'reported' WHERE ${UNATTRIBUTED} AND source = 'benchmark'
    `).run().changes;

    const rows = db.prepare(unattributedRowsSql(db)).all() as UnattributedRow[];
    const label = db.prepare('UPDATE events SET cost_source = ? WHERE id = ?');
    for (const row of rows) {
      label.run(inferCostSource(row), row.id);
    }
    return labelled + rows.length;
  })();
}
