import type Database from 'better-sqlite3';
import type { ProviderName } from '../db/queries.js';
import { periodsOverlapping, planKey, weeklyPriceUsd, type PlanPriceConfig, type PlanPricePeriod } from './plan-prices.js';
import {
  accountLabels, accountScope, freshness, points, poolRows, readBucketHistory, segmentBlockers, segmentRows, time,
  type BucketRow, type Point, type Segment,
} from './quota-segments.js';

export interface UsageEvent {
  timestamp: string; agent_type: string; model: string; cost_usd: number;
  tokens_in: number; tokens_out: number; cache_read_tokens: number; cache_write_tokens: number;
}

export interface PlanYieldOptions {
  assumeSingleAccount?: ProviderName[];
  prices?: PlanPriceConfig | null;
  /** Keep only cycles whose window overlaps [from, to), epoch milliseconds. */
  range?: { from: number; to: number };
}

export const HARNESS_BY_PROVIDER: Record<string, string> = { claude: 'claude_code', codex: 'codex', antigravity: 'antigravity' };
const RESET_TOLERANCE_MS = 60_000;
const USAGE_LAG_MS = 5 * 60_000;
const MINIMUM_MOVEMENT_POINTS = 5;
const WEEK_MINUTES = 7 * 24 * 60;
const HANDOFF_REASONS = new Set(['source_changed', 'source_version_changed', 'resets_at_changed', 'reset_raw_changed', 'context_changed']);
const SUMMARIZED_STATES = new Set(['single', 'unknown']);

type PoolModels = 'all' | 'gemini' | 'non_gemini' | 'unknown';
const GEMINI_MODEL = /gemini/i;

function poolModels(provider: string, bucketId: string): PoolModels {
  if (provider !== 'antigravity') return 'all';
  if (bucketId.startsWith('gemini-')) return 'gemini';
  if (bucketId.startsWith('3p-')) return 'non_gemini';
  return 'unknown';
}

function drawsFrom(scope: PoolModels) {
  return (event: UsageEvent) => scope === 'all' || (scope === 'gemini' ? GEMINI_MODEL.test(event.model)
    : scope === 'non_gemini' && !GEMINI_MODEL.test(event.model));
}

type PlanState = 'single' | 'unknown' | 'straddles_plan_change' | 'partially_declared';
interface Run { segments: Segment[]; points: Point[] }
interface Step { from: number; to: number; increase: number }

const round = (value: number, places = 2) => Math.round(value * 10 ** places) / 10 ** places;
const iso = (value: number) => new Date(value).toISOString();
const rowsOf = (segments: Segment[]) => segments.flatMap(segment => segment.rows);
const resetOf = (segment: Segment) => time(segment.rows[0].resets_at);
const windowMs = (segment: Segment) => segment.rows[0].window_minutes! * 60_000;

function eventTime(value: string): number {
  const text = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(value) ? `${value.replace(' ', 'T')}Z` : value;
  return Date.parse(text);
}

function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function stat(values: number[], places = 2) {
  if (values.length === 0) return null;
  return { n: values.length, median: round(median(values), places), min: round(Math.min(...values), places), max: round(Math.max(...values), places) };
}

class UsageIndex {
  private readonly byHarness = new Map<string, { times: number[]; events: UsageEvent[] }>();

  constructor(usage: UsageEvent[]) {
    const timed = usage.map(event => ({ event, at: eventTime(event.timestamp) })).filter(entry => Number.isFinite(entry.at)).sort((a, b) => a.at - b.at);
    for (const { event, at } of timed) {
      if (!this.byHarness.has(event.agent_type)) this.byHarness.set(event.agent_type, { times: [], events: [] });
      const entry = this.byHarness.get(event.agent_type)!;
      entry.times.push(at);
      entry.events.push(event);
    }
  }

  private bound(times: number[], value: number, inclusive: boolean) {
    let low = 0;
    let high = times.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (inclusive ? times[middle] <= value : times[middle] < value) low = middle + 1;
      else high = middle;
    }
    return low;
  }

  between(harness: string | undefined, from: number, to: number): UsageEvent[] {
    const entry = harness ? this.byHarness.get(harness) : undefined;
    if (!entry || to < from) return [];
    return entry.events.slice(this.bound(entry.times, from, false), this.bound(entry.times, to, true));
  }
}

function linkable(previous: Segment, next: Segment, run: Run) {
  if (!next.start_reasons.every(reason => HANDOFF_REASONS.has(reason))) return false;
  const gap = time(next.rows[0].sampled_at) - time(previous.rows.at(-1)!.observed_until);
  if (!(gap >= 0 && gap <= freshness)) return false;
  const shift = resetOf(next) - resetOf(previous);
  if (Math.abs(shift) <= RESET_TOLERANCE_MS) return true;
  const idle = rowsOf(run.segments).every(row => row.used_percent === 0);
  return idle && shift > 0 && shift < windowMs(previous);
}

function buildRuns(segments: Segment[]) {
  const runs: Run[] = [];
  const excluded: Record<string, number> = {};
  let current: Run | null = null;
  for (const segment of segments) {
    const blockers = segmentBlockers(segment);
    if (blockers.length > 0) {
      for (const reason of new Set(blockers)) excluded[reason] = (excluded[reason] ?? 0) + 1;
      current = null;
      continue;
    }
    if (current && linkable(current.segments.at(-1)!, segment, current)) current.segments.push(segment);
    else {
      current = { segments: [segment], points: [] };
      runs.push(current);
    }
  }
  for (const run of runs) run.points = run.segments.flatMap(points);
  return { runs, excluded };
}

function movement(run: Run, level: number) {
  const steps: Step[] = [];
  let decreases = 0;
  let largest = 0;
  let peak = Math.max(level, run.points[0]?.used ?? level);
  for (let index = 1; index < run.points.length; index++) {
    const previous = run.points[index - 1];
    const point = run.points[index];
    if (point.used < previous.used) {
      decreases++;
      largest = Math.max(largest, previous.used - point.used);
    }
    if (point.used > peak) {
      steps.push({ from: previous.at, to: point.at, increase: point.used - peak });
      peak = point.used;
    }
  }
  return { steps, decreases, largest, peak, moved: steps.reduce((sum, step) => sum + step.increase, 0) };
}

function usageSummary(events: UsageEvent[]) {
  const models = new Map<string, { events: number; api_usd: number; tokens: number }>();
  const tokens = { input: 0, output: 0, cache_read: 0, cache_write: 0 };
  let cost = 0;
  let unpriced = 0;
  for (const event of events) {
    cost += event.cost_usd;
    tokens.input += event.tokens_in;
    tokens.output += event.tokens_out;
    tokens.cache_read += event.cache_read_tokens;
    tokens.cache_write += event.cache_write_tokens;
    const total = event.tokens_in + event.tokens_out + event.cache_read_tokens + event.cache_write_tokens;
    if (event.cost_usd <= 0 && total > 0) unpriced++;
    const model = models.get(event.model) ?? { events: 0, api_usd: 0, tokens: 0 };
    model.events++;
    model.api_usd += event.cost_usd;
    model.tokens += total;
    models.set(event.model, model);
  }
  return {
    events: events.length, unpriced_events: unpriced, api_usd: round(cost), tokens,
    models: [...models].map(([model, entry]) => ({ model, events: entry.events, api_usd: round(entry.api_usd), tokens: entry.tokens,
      cost_share: cost > 0 ? round(entry.api_usd / cost, 4) : null }))
      .sort((a, b) => b.api_usd - a.api_usd || b.tokens - a.tokens || a.model.localeCompare(b.model)),
  };
}

function covers(period: PlanPricePeriod, from: number, to: number) {
  return Date.parse(period.effective_from) <= from && (period.effective_to === null || Date.parse(period.effective_to) >= to);
}

function resolvePlan(rows: BucketRow[], declaredPeriods: PlanPricePeriod[]) {
  const observed = new Map<string, string>();
  for (const row of rows) if (row.plan_type?.trim()) observed.set(planKey(row.plan_type), row.plan_type.trim());
  const declaredKeys = new Set(declaredPeriods.map(period => planKey(period.plan)));
  if (observed.size > 1) return { plan: null, source: 'observed' as const, state: 'straddles_plan_change' as PlanState, conflict: null, period: null };
  if (observed.size === 1) {
    const [[key, plan]] = [...observed];
    const conflicting = declaredPeriods.filter(period => planKey(period.plan) !== key);
    const matching = declaredPeriods.filter(period => planKey(period.plan) === key);
    return { plan, source: 'observed' as const, state: 'single' as PlanState,
      conflict: conflicting.length ? { observed_plan: plan, declared_plan: conflicting.map(period => period.plan).join(', ') } : null,
      period: conflicting.length === 0 && matching.length === 1 ? matching[0] : null };
  }
  if (declaredPeriods.length === 0) return { plan: null, source: null, state: 'unknown' as PlanState, conflict: null, period: null };
  if (declaredKeys.size > 1) return { plan: null, source: 'declared' as const, state: 'straddles_plan_change' as PlanState, conflict: null, period: null };
  return { plan: declaredPeriods[0].plan, source: 'declared' as const, state: 'partially_declared' as PlanState, conflict: null, period: declaredPeriods[0] };
}

function analyzeCycle(runs: Run[], usage: UsageIndex, periods: PlanPricePeriod[], account: string | null, now: number) {
  const first = runs[0].segments[0];
  const provider = first.rows[0].provider;
  const harness = HARNESS_BY_PROVIDER[provider];
  const scope = poolModels(provider, first.rows[0].bucket_id);
  const inPool = drawsFrom(scope);
  const reset = resetOf(runs[0].segments.at(-1)!);
  const duration = windowMs(first);
  const start = reset - duration;
  const rows = runs.flatMap(run => rowsOf(run.segments));
  const declared = periodsOverlapping(periods, provider as ProviderName, start, reset);
  const resolved = resolvePlan(rows, declared);
  const fullyDeclared = resolved.source === 'declared' && resolved.period && covers(resolved.period, start, reset);
  const state: PlanState = fullyDeclared ? 'single' : resolved.state;
  const pricePeriod = resolved.period && covers(resolved.period, start, reset) ? resolved.period : null;
  const events: UsageEvent[] = [];
  let observed = 0;
  let moved = 0;
  let unexplained = 0;
  let decreases = 0;
  let largest = 0;
  let peak = -Infinity;
  for (const run of runs) {
    if (run.points.length === 0) continue;
    const from = Math.max(start, run.points[0].at);
    const to = Math.min(reset, run.points.at(-1)!.at);
    if (to > from) observed += to - from;
    events.push(...usage.between(harness, from, to).filter(inPool));
    const result = movement(run, peak);
    moved += result.moved;
    decreases += result.decreases;
    largest = Math.max(largest, result.largest);
    peak = Math.max(peak, result.peak);
    for (const step of result.steps) {
      if (!usage.between(harness, step.from - USAGE_LAG_MS, step.to).some(inPool)) unexplained += step.increase;
    }
  }
  const spent = usageSummary(events);
  const explained = moved - unexplained;
  const perWindow = (points: number) => scope !== 'unknown' && points >= MINIMUM_MOVEMENT_POINTS ? round(spent.api_usd * 100 / points) : null;
  const yieldAll = perWindow(moved);
  const yieldExplained = perWindow(explained);
  const weekly = pricePeriod && first.rows[0].window_minutes === WEEK_MINUTES ? weeklyPriceUsd(pricePeriod.monthly_usd) : null;
  const multiple = (value: number | null) => value !== null && weekly ? round(value / weekly) : null;
  const firstPoint = runs.find(run => run.points.length > 0)?.points[0];
  return {
    provider, bucket_id: first.rows[0].bucket_id, window_minutes: first.rows[0].window_minutes, account,
    window_start: iso(start), resets_at: iso(reset), open: reset > now,
    plan: state === 'straddles_plan_change' ? null : resolved.plan, plan_source: resolved.source, plan_state: state, plan_conflict: resolved.conflict,
    sources: [...new Set(rows.map(row => row.source!))].sort(), runs: runs.length,
    observed_fraction: round(observed / duration, 4),
    first_used_percent: firstPoint?.used ?? null, peak_used_percent: Number.isFinite(peak) ? peak : null,
    movement_points: round(moved), unexplained_points: round(unexplained),
    unexplained_share: moved > 0 ? round(unexplained / moved, 4) : null,
    decreases: { count: decreases, largest_points: largest },
    usage: spent,
    api_usd_per_100_percent: yieldAll, api_usd_per_100_percent_explained: yieldExplained,
    yield_blocker: scope === 'unknown' ? 'pool_models_unknown' as const : yieldAll === null ? 'movement_below_minimum' as const : null,
    price: pricePeriod && weekly !== null ? { monthly_usd: pricePeriod.monthly_usd, weekly_usd: round(weekly), multiple: multiple(yieldAll), multiple_explained: multiple(yieldExplained) } : null,
    in_summary: SUMMARIZED_STATES.has(state) && yieldAll !== null,
  };
}

type Cycle = ReturnType<typeof analyzeCycle>;

/** The summary a cycle belongs to: provider, pool, window, account and plan. */
export function summaryKey(cycle: Pick<Cycle, 'provider' | 'bucket_id' | 'window_minutes' | 'account' | 'plan' | 'plan_state'>): string {
  const plan = cycle.plan_state === 'single' && cycle.plan ? planKey(cycle.plan) : null;
  return JSON.stringify([cycle.provider, cycle.bucket_id, cycle.window_minutes, cycle.account, plan, plan ? 'single' : cycle.plan_state]);
}

function summarize(cycles: Cycle[]) {
  const groups = new Map<string, Cycle[]>();
  for (const cycle of cycles) {
    const key = summaryKey(cycle);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(cycle);
  }
  return [...groups.values()].map(group => {
    const [first] = group;
    const summarized = SUMMARIZED_STATES.has(first.plan_state);
    const included = group.filter(cycle => cycle.in_summary);
    const excluded: Record<string, number> = {};
    for (const cycle of group) {
      if (cycle.in_summary) continue;
      const reason = summarized ? cycle.yield_blocker ?? 'excluded' : cycle.plan_state;
      excluded[reason] = (excluded[reason] ?? 0) + 1;
    }
    const moved = included.reduce((sum, cycle) => sum + cycle.movement_points, 0);
    const unexplained = included.reduce((sum, cycle) => sum + cycle.unexplained_points, 0);
    const values = (pick: (cycle: Cycle) => number | null | undefined) => included.map(pick).filter((value): value is number => typeof value === 'number');
    return {
      provider: first.provider, bucket_id: first.bucket_id, window_minutes: first.window_minutes, account: first.account,
      plan: summarized ? first.plan_state === 'single' ? first.plan : null : null,
      plan_sources: [...new Set(group.map(cycle => cycle.plan_source))],
      plan_state: first.plan_state,
      cycles: group.length, included_cycles: included.length, open_cycles: group.filter(cycle => cycle.open).length, excluded,
      first_reset: group[0].resets_at, last_reset: group.at(-1)!.resets_at,
      api_usd_per_100_percent: stat(values(cycle => cycle.api_usd_per_100_percent)),
      api_usd_per_100_percent_explained: stat(values(cycle => cycle.api_usd_per_100_percent_explained)),
      observed_fraction: stat(values(cycle => cycle.observed_fraction), 4),
      movement_points: round(moved), unexplained_points: round(unexplained), unexplained_share: moved > 0 ? round(unexplained / moved, 4) : null,
      api_usd: round(included.reduce((sum, cycle) => sum + cycle.usage.api_usd, 0)),
      price_multiple: stat(values(cycle => cycle.price?.multiple)),
      price_multiple_explained: stat(values(cycle => cycle.price?.multiple_explained)),
    };
  });
}

/**
 * Join provider quota history with the store's usage events per quota cycle,
 * reading the whole history. `usage` holds the store's usage rows for the
 * harnesses in HARNESS_BY_PROVIDER; `prices` is the parsed plan price file, or
 * null when none is configured.
 */
export function analyzePlanYield(db: Database.Database, usage: UsageEvent[], now = Date.now(), options: PlanYieldOptions = {}) {
  const snapshot = db.transaction(() => {
    const present = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'provider_quota_bucket_history'").get();
    return { present, rows: present ? readBucketHistory(db) : [] };
  }).deferred();
  return analyzePlanYieldRows(snapshot, usage, now, options);
}

export type PlanYieldReport = ReturnType<typeof analyzePlanYieldRows>;

/**
 * The same join over history rows the caller read, in insertion order.
 * `present` says whether the history table exists.
 */
export function analyzePlanYieldRows(snapshot: { present: boolean; rows: BucketRow[] }, usage: UsageEvent[], now = Date.now(), options: PlanYieldOptions = {}) {
  const prices = options.prices ?? null;
  const periods = prices?.valid ? prices.periods : [];
  const { identities, accountAssumptions } = accountScope(snapshot.rows, options.assumeSingleAccount);
  const labels = accountLabels(snapshot.rows);
  const index = new UsageIndex(usage);
  const pools = [...poolRows(snapshot.rows).values()].map(pool => {
    const segments = segmentRows(pool, accountAssumptions.get(pool[0].provider) ?? 'not_requested');
    const { runs, excluded } = buildRuns(segments);
    const grouped: Array<{ account: string | null; window: number | null; reset: number; runs: Run[] }> = [];
    for (const run of runs) {
      const last = run.segments.at(-1)!;
      const account = last.rows[0].account_key;
      const window = last.rows[0].window_minutes;
      const reset = resetOf(last);
      const cycle = grouped.find(entry => entry.account === account && entry.window === window && Math.abs(entry.reset - reset) <= RESET_TOLERANCE_MS);
      if (cycle) cycle.runs.push(run);
      else grouped.push({ account, window, reset, runs: [run] });
    }
    const range = options.range;
    const inRange = range ? grouped.filter(entry => entry.reset > range.from && entry.reset - (entry.window ?? 0) * 60_000 < range.to) : grouped;
    const active = inRange.filter(entry => entry.runs.some(run => run.points.some(point => point.used > 0)));
    const cycles = active.map(entry => analyzeCycle(entry.runs, index, periods, labels.get(entry.account ?? '') ?? null, now))
      .sort((a, b) => a.resets_at.localeCompare(b.resets_at));
    return {
      provider: pool[0].provider, bucket_id: pool[0].bucket_id, usage_models: poolModels(pool[0].provider, pool[0].bucket_id), segments: segments.length,
      eligible_segments: runs.reduce((sum, run) => sum + run.segments.length, 0), excluded_segments: excluded,
      runs: runs.length, idle_cycles: inRange.length - active.length, cycles,
    };
  });
  const cycles = pools.flatMap(pool => pool.cycles);
  return {
    measurements: {
      bucket_history: { table_present: snapshot.present, rows: snapshot.rows.length },
      pools,
      summaries: summarize(cycles),
      plan_conflicts: cycles.filter(cycle => cycle.plan_conflict).map(cycle => ({ provider: cycle.provider, bucket_id: cycle.bucket_id,
        resets_at: cycle.resets_at, observed_plan: cycle.plan_conflict!.observed_plan, declared_plan: cycle.plan_conflict!.declared_plan })),
    },
    observations: {
      analyzed_at: iso(now),
      account_scope: {
        mode: options.assumeSingleAccount?.length ? 'selected_provider_single_account_assumptions' : 'require_observed_identity',
        assumed_providers: [...new Set(options.assumeSingleAccount ?? [])],
        providers: [...identities].map(([provider, accounts]) => ({ provider, observed_identity_count: accounts.size,
          unknown_identity_assumption: accountAssumptions.get(provider)! })),
      },
      plan_prices: prices ? { path: prices.path, present: prices.present, valid: prices.valid, errors: prices.errors, periods: prices.periods } : null,
      harness_by_provider: HARNESS_BY_PROVIDER,
      reset_tolerance_seconds: RESET_TOLERANCE_MS / 1000,
      handoff_max_gap_minutes: freshness / 60_000,
      usage_lag_minutes: USAGE_LAG_MS / 60_000,
      minimum_movement_points: MINIMUM_MOVEMENT_POINTS,
      price_convention: 'Weekly price = monthly price x 12 / 52 (52 weeks in 12 months); multiple = API-rate dollars per 100% of a 7-day window / weekly price. Only 7-day windows are priced.',
      definitions: {
        cycle: 'One quota window of a pool: readings of one provider, bucket, account and window length whose reset times agree within the tolerance. A zero-usage reading whose reset slides forward joins the cycle its reset anchors into.',
        run: 'A chain of readings within a cycle joined only by value changes, collector handoffs (source or version) or reset jitter, each starting within the handoff gap of the previous reading. Collection gaps, failures, unavailability, missing buckets, account, plan or window changes and invalid readings end a run; movement is never inferred between runs.',
        movement_points: 'Sum of rises in the cycle\'s high-water mark of used percent between consecutive readings of a run, in percentage points of the window. A run\'s first reading only sets the level, so nothing is counted across a break, and a reading below the level an earlier run reached counts nothing. A decrease is a reset or correction, counted under decreases and never subtracted.',
        observed_fraction: 'Time covered by runs inside the window divided by the window length.',
        usage: 'Usage events of the provider\'s harness in this store, by event time, inside the observed span of each run and inside the window, limited to the models the pool meters (usage_models): Antigravity gemini-* pools take Gemini models, 3p-* pools take every other model, and an unrecognized Antigravity pool takes none and gets no yield. API-rate dollars are the stored cost_usd; unpriced events count as $0.',
        api_usd_per_100_percent: 'usage.api_usd x 100 / movement_points, when movement_points >= the minimum. Counts all movement, including movement from usage this store did not record, so it is a lower estimate when other sources used the account.',
        unexplained_points: 'Increase in the running high-water mark between two consecutive readings when this store holds no usage for the harness from the lag before the earlier reading to the later reading. It is a lower bound on movement from usage this store did not record (another machine, cloud tasks, chat apps): a step with any local usage counts as explained even if another source also contributed.',
        api_usd_per_100_percent_explained: 'usage.api_usd x 100 / (movement_points - unexplained_points), when that movement is >= the minimum. Closer to the local yield than the all-movement figure, and still a lower estimate if other sources used the account during steps that also had local usage.',
        plan: 'An observed plan_type wins; a declared period from the plan price file fills a cycle whose readings have none. A cycle with two observed or declared plans, or a declared period covering only part of the window, is reported but not summarized.',
      },
    },
  };
}
