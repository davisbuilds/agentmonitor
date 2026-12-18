import path from 'node:path';

import { config } from '../config.js';
import { getDb } from '../db/connection.js';
import type { ProviderName } from '../db/queries.js';
import { usageRowsStatement } from '../db/v2-queries.js';
import { dateParamLowerBound, dateParamUpperExclusive, localDayOf } from '../util/local-day.js';
import type {
  UsagePlanValueAccount,
  UsagePlanValueCycle,
  UsagePlanValueParams,
  UsagePlanValueResponse,
  UsagePlanValueSummary,
} from '../api/v2/types.js';
import { loadPlanPrices } from './plan-prices.js';
import { analyzePlanYieldRows, HARNESS_BY_PROVIDER, PLAN_YIELD_USAGE_COLUMNS, summaryKey, type UsageEvent } from './plan-yield.js';
import { present, readBucketHistoryBetween, type BucketRow } from './quota-segments.js';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;
const PLAN_VALUE_DEFAULT_DAYS = 30;
const PROVIDERS: ProviderName[] = ['claude', 'codex', 'antigravity'];
// WHY: A cycle overlapping the range can open up to seven days before it or reset up to seven days after it; one more day absorbs the reporting time zone.
const LEAD_MS = 8 * DAY_MS;

const BLOCKED_REASON = 'More than one account was observed for this provider in the history read. Plan value assumes one account per provider, so it is not computed.';
const ASSUMED_REASON = 'Some readings record no account; they are treated as the one account observed for this provider.';
const UNIDENTIFIED_REASON = 'Its readings record no account, so they are all treated as one account.';

const LIMITS = [
  'Read-only: quota history and this store\'s usage events inside the range plus an eight-day lead on each side, and the optional plan price file. No provider requests.',
  'Quota is account-wide and this store is one machine\'s: movement from other machines, cloud tasks or chat apps is unattributed. The unexplained share is a lower bound on it. The headline yield divides by movement this store\'s usage explains, over windows not mostly used elsewhere; it is still a lower estimate when other sources used the account during steps with local usage. The floor divides by all movement.',
  'Each provider is treated as one account unless two identities are observed for it in the history read: readings that record no account join the one observed, and a provider with two is blocked rather than split. An account switch the history does not record cannot be detected.',
  'Quota is not denominated in API dollars: model mix and cache reads move the ratio. Per-model yield is not estimated; each cycle reports its model mix only.',
  'Usage joins only the pool that meters its model: Antigravity gemini-* pools take Gemini models and 3p-* pools the rest; an unrecognized Antigravity pool gets no usage, yield or unexplained movement, and is never counted as used elsewhere.',
  'A cycle with less than 5 points of movement, or of explained movement, has no headline yield: most collectors report whole percents. A cycle more than half of whose movement is unexplained counts as used elsewhere, not as a low yield.',
  'A cycle that straddles a plan change or is only partly declared is listed but not summarized; a window that ended early is judged over the span its readings cover, not its nominal window. Prices are declared, never observed; only 7-day windows are priced, at monthly x 12 / 52.',
  'An open cycle is its pool\'s current window: its figures cover the part observed so far. A window a new window or plan replaced before its reset is closed and dated to the first reading of its successor. Readings that report a window already replaced, or an earlier reset than the current window, are stale and dropped: they cannot reopen it, end its successor or add to either.',
  'API-rate dollars are the stored event costs: an unpriced model counts as $0. A cycle where unpriced events carry 5% of its tokens or make up a quarter of its calls is flagged and left out of the summary.',
  'Readings from a status line can repeat a stale value from an idle session; movement counts only rises in the high-water mark, so stale lower values add nothing, but they split history into more segments and count as decreases.',
];

const PRODUCT_DEFINITIONS = {
  range: 'Cycles whose quota window overlaps the requested local days. Without dates, the last 30 days ending today.',
  account: 'A label for an observed account (account-1, account-2) or null when readings record none; account keys are never returned.',
  cycle_rows: 'Every cycle behind a summary, including those left out, with excluded_reason saying why.',
};

export type PlanValueRange = { date_from: string; date_to: string; defaulted: boolean };

function shiftDay(day: string, days: number): string {
  const date = new Date(`${day}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function validDay(value: string): boolean {
  if (!DAY.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/**
 * Validate and complete the requested local days. A missing end is today, a
 * missing start is 30 days before the end, inclusive.
 */
export function resolvePlanValueRange(params: UsagePlanValueParams, now = Date.now()): { range: PlanValueRange } | { error: string } {
  for (const key of ['date_from', 'date_to'] as const) {
    const value = params[key];
    if (value !== undefined && !validDay(value)) return { error: `${key} must be a date as YYYY-MM-DD` };
  }
  const today = localDayOf(new Date(now).toISOString()) ?? new Date(now).toISOString().slice(0, 10);
  const date_to = params.date_to ?? (params.date_from && params.date_from > today ? params.date_from : today);
  const date_from = params.date_from ?? shiftDay(date_to, 1 - PLAN_VALUE_DEFAULT_DAYS);
  if (date_from > date_to) return { error: 'date_from must not be after date_to' };
  return { range: { date_from, date_to, defaulted: params.date_from === undefined && params.date_to === undefined } };
}

function planPricesPath(): string {
  return path.resolve(process.cwd(), config.usage.planPricesPath);
}

function accountsOf(rows: BucketRow[]): UsagePlanValueAccount[] {
  const providers = new Map<string, { identities: Set<string>; unknown: number }>();
  for (const row of rows) {
    const entry = providers.get(row.provider) ?? { identities: new Set<string>(), unknown: 0 };
    if (present(row.account_key)) entry.identities.add(row.account_key!);
    else entry.unknown++;
    providers.set(row.provider, entry);
  }
  return [...providers].sort(([a], [b]) => a.localeCompare(b)).map(([provider, entry]) => {
    const blocked = entry.identities.size > 1;
    const assumed = !blocked && entry.unknown > 0;
    return {
      provider,
      observed_identity_count: entry.identities.size,
      status: blocked ? 'blocked' : assumed ? 'assumed_single_account' : 'observed',
      rests_on_assumption: assumed,
      reason: blocked ? BLOCKED_REASON : !assumed ? null : entry.identities.size === 0 ? UNIDENTIFIED_REASON : ASSUMED_REASON,
    };
  });
}

function asOneAccount(rows: BucketRow[]): BucketRow[] {
  const identities = new Map<string, Set<string>>();
  for (const row of rows) {
    if (!present(row.account_key)) continue;
    identities.set(row.provider, (identities.get(row.provider) ?? new Set<string>()).add(row.account_key!));
  }
  return rows.map(row => {
    const known = identities.get(row.provider);
    return present(row.account_key) || known?.size !== 1 ? row : { ...row, account_key: [...known][0] };
  });
}

/** The usage read behind plan value: the plan-value harnesses' usage rows in [from, to), ISO instants. */
export function planValueUsageStatement(from: string, to: string, db = getDb()): { sql: string; values: unknown[] } {
  const harnesses = Object.values(HARNESS_BY_PROVIDER);
  return usageRowsStatement({ date_from: from, date_to: to },
    [`+e.agent_type IN (${harnesses.map(() => '?').join(', ')})`], harnesses, db, PLAN_YIELD_USAGE_COLUMNS);
}

/**
 * What each subscription window yielded inside a range of local days: quota
 * cycles joined with this store's usage, per provider, pool and plan. Callers
 * validate the range with resolvePlanValueRange first.
 */
export function getUsagePlanValue(range: PlanValueRange, db = getDb(), now = Date.now()): UsagePlanValueResponse {
  const from = Date.parse(dateParamLowerBound(range.date_from));
  const toExclusive = Date.parse(dateParamUpperExclusive(range.date_to));
  const readFrom = new Date(from - LEAD_MS).toISOString();
  const readTo = new Date(toExclusive + LEAD_MS).toISOString();
  const rows = readBucketHistoryBetween(db, readFrom, readTo);
  const extent = db.prepare('SELECT MIN(sampled_at) AS first, MAX(observed_until) AS last FROM provider_quota_bucket_history')
    .get() as { first: string | null; last: string | null };
  let usage: UsageEvent[] = [];
  if (rows.length > 0) {
    const statement = planValueUsageStatement(readFrom, readTo, db);
    usage = db.prepare(statement.sql).all(...statement.values) as UsageEvent[];
  }
  const prices = loadPlanPrices(planPricesPath());
  const accounts = accountsOf(rows);
  const blocked = new Set(accounts.filter(account => account.status === 'blocked').map(account => account.provider));
  const report = analyzePlanYieldRows({ present: true, rows: asOneAccount(rows) }, usage, now,
    { assumeSingleAccount: PROVIDERS, prices, range: { from, to: toExclusive } });
  const { measurements, observations } = report;
  const cyclesByKey = new Map<string, UsagePlanValueCycle[]>();
  for (const cycle of measurements.pools.flatMap(pool => pool.cycles)) {
    const key = summaryKey(cycle);
    cyclesByKey.set(key, [...(cyclesByKey.get(key) ?? []), cycle]);
  }
  const summaries: UsagePlanValueSummary[] = measurements.summaries
    .filter(summary => !blocked.has(summary.provider))
    .map(summary => ({ ...summary, cycle_rows: cyclesByKey.get(summaryKey(summary)) ?? [] }));
  return {
    range: { ...range, from: new Date(from).toISOString(), to_exclusive: new Date(toExclusive).toISOString() },
    analyzed_at: observations.analyzed_at,
    history: { rows_read: rows.length, usage_rows_read: usage.length, first_sampled_at: extent.first, last_observed_at: extent.last },
    plan_prices: { path: prices.path ?? planPricesPath(), present: prices.present, valid: prices.valid, errors: prices.errors, periods: prices.periods.length },
    accounts,
    summaries,
    pools: measurements.pools.map(pool => ({
      provider: pool.provider, bucket_id: pool.bucket_id, usage_models: pool.usage_models, blocked: blocked.has(pool.provider),
      segments: pool.segments, eligible_segments: pool.eligible_segments, excluded_segments: pool.excluded_segments,
      stale_readings: pool.stale_readings, outside_window_readings: pool.outside_window_readings, runs: pool.runs, cycles: blocked.has(pool.provider) ? 0 : pool.cycles.length, idle_cycles: pool.idle_cycles,
    })),
    plan_conflicts: measurements.plan_conflicts.filter(conflict => !blocked.has(conflict.provider)),
    parameters: {
      harness_by_provider: observations.harness_by_provider,
      reset_tolerance_seconds: observations.reset_tolerance_seconds,
      handoff_max_gap_minutes: observations.handoff_max_gap_minutes,
      usage_lag_minutes: observations.usage_lag_minutes,
      minimum_movement_points: observations.minimum_movement_points,
      max_unexplained_share: observations.max_unexplained_share,
      max_unpriced_token_share: observations.max_unpriced_token_share,
      max_unpriced_event_share: observations.max_unpriced_event_share,
      price_convention: observations.price_convention,
    },
    definitions: { ...PRODUCT_DEFINITIONS, ...observations.definitions },
    limits: LIMITS,
  };
}
