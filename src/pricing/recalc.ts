import type { Database } from 'better-sqlite3';
import { markStatsDirty } from '../db/queries.js';
import { eventSpeedExpr } from '../db/event-speed.js';
import { pendingCostEventsTable } from '../db/pending-cost-index.js';
import { pricingRegistry, storedEventPricingInstant, type UsageSpeed } from './index.js';
import { attributeCostSources, previewCostSourceAttributions, type CostSource } from './cost-provenance.js';
import { maintainSessionTraceSummary } from '../trace-quality/summary.js';

export interface CostRecalcOptions {
  apply: boolean;
  /**
   * Only price rows that have no cost yet: the backfill after a model gains a
   * rate card. The server runs it on every startup.
   */
  missingOnly?: boolean;
}

export type CostRecalcReport = {
  dry_run: boolean;
  missing_only: boolean;
  scanned: number;
  updated: number;
  unchanged: number;
  unknown_model: number;
  /** Pre-provenance cost rows labelled before recalculating (or, dry, that would be). */
  costs_attributed: number;
  sessions_resummarized: number;
};

interface CostRow {
  id: number;
  session_id: string;
  source: string | null;
  model: string;
  tokens_in: number;
  tokens_out: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cache_write_1h_tokens: number;
  speed: UsageSpeed | null;
  cost_usd: number | null;
  cost_source: CostSource | null;
  created_at: string;
  client_timestamp: string | null;
}

export function recalculateEventCosts(db: Database, options: CostRecalcOptions): CostRecalcReport {
  const report = db.transaction(() => recalculate(db, options))();
  if (options.apply && report.updated > 0) markStatsDirty();
  return report;
}

function recalculate(db: Database, options: CostRecalcOptions): CostRecalcReport {
  const missingOnly = options.missingOnly ?? false;
  const previewAttributions = !options.apply && !missingOnly ? previewCostSourceAttributions(db) : undefined;
  // WHY: Provenance of already priced rows does not change the missing-only candidate set.
  const costsAttributed = options.apply
    ? attributeCostSources(db)
    : previewAttributions?.count
      ?? db.prepare('SELECT count(*) FROM events WHERE cost_usd IS NOT NULL AND cost_source IS NULL').pluck().get() as number;
  const speed = eventSpeedExpr(db);
  // WHY: This predicate matches the partial index so startup can find missing prices without
  // scanning all events.
  const events = db.prepare(`
    SELECT id, session_id, source, model, tokens_in, tokens_out, cache_read_tokens, cache_write_tokens,
           cache_write_1h_tokens, ${speed} AS speed, cost_usd, cost_source, created_at, client_timestamp
    FROM ${missingOnly ? pendingCostEventsTable(db) : 'events'}
    WHERE cost_usd IS NULL AND model IS NOT NULL
      AND (tokens_in > 0 OR tokens_out > 0 OR cache_read_tokens > 0 OR cache_write_tokens > 0)
    ${missingOnly ? '' : `
    UNION ALL
    SELECT id, session_id, source, model, tokens_in, tokens_out, cache_read_tokens, cache_write_tokens,
           cache_write_1h_tokens, ${speed} AS speed, cost_usd, cost_source, created_at, client_timestamp
    FROM events
    WHERE (cost_source = 'estimated' ${previewAttributions ? 'OR (cost_source IS NULL AND cost_usd IS NOT NULL)' : ''})
      AND model IS NOT NULL
      AND (tokens_in > 0 OR tokens_out > 0 OR cache_read_tokens > 0 OR cache_write_tokens > 0)`}
  `).all() as CostRow[];
  const candidates = previewAttributions
    ? events.filter(event => event.cost_usd === null || event.cost_source === 'estimated'
        || previewAttributions.byRowId.get(event.id) === 'estimated')
    : events;

  const update = options.apply ? db.prepare("UPDATE events SET cost_usd = ?, cost_source = 'estimated' WHERE id = ?") : undefined;
  const touchedSessions = new Set<string>();
  let updated = 0;
  let unchanged = 0;
  let unknownModel = 0;

  for (const event of candidates) {
    const cost = pricingRegistry.calculate(event.model, {
      input: event.tokens_in,
      output: event.tokens_out,
      cacheRead: event.cache_read_tokens,
      cacheWrite: event.cache_write_tokens,
      cacheWrite1h: event.cache_write_1h_tokens,
      speed: event.speed,
    }, storedEventPricingInstant(event));
    if (cost === null) {
      unknownModel++;
      continue;
    }
    const rounded = Math.round(cost * 1e10) / 1e10;
    const existing = event.cost_usd !== null ? Math.round(event.cost_usd * 1e10) / 1e10 : null;
    if (existing === rounded) {
      unchanged++;
      continue;
    }
    update?.run(rounded, event.id);
    if (event.source !== 'benchmark') touchedSessions.add(event.session_id);
    updated++;
  }

  // WHY: Cached per-session totals must change in the same transaction as their event costs.
  if (options.apply) {
    for (const sessionId of touchedSessions) maintainSessionTraceSummary(sessionId, db);
  }

  return {
    dry_run: !options.apply,
    missing_only: missingOnly,
    scanned: candidates.length,
    updated,
    unchanged,
    unknown_model: unknownModel,
    costs_attributed: costsAttributed,
    sessions_resummarized: touchedSessions.size,
  };
}
