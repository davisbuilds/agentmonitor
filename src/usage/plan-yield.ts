import type Database from 'better-sqlite3';
import type { ProviderName } from '../db/queries.js';
import { periodsOverlapping, planKey, weeklyPriceUsd, type PlanPriceConfig, type PlanPricePeriod } from './plan-prices.js';
import {
  accountLabels, accountScope, freshness, percentage, poolRows, present, readBucketHistory, segmentBlockers, segmentRows, time,
  validInterval, type BucketRow, type Point, type Segment,
} from './quota-segments.js';

export interface UsageEvent {
  timestamp: string; agent_type: string; model: string; cost_usd: number; cost_missing: number | boolean;
  tokens_in: number; tokens_out: number; cache_read_tokens: number; cache_write_tokens: number;
}

export const PLAN_YIELD_USAGE_COLUMNS = ['e.cost_usd IS NULL AS cost_missing'];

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
const MAX_UNEXPLAINED_SHARE = 0.5;
const MAX_UNPRICED_TOKEN_SHARE = 0.05;
const MAX_UNPRICED_EVENT_SHARE = 0.25;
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
type ExcludedReason = Exclude<PlanState, 'single' | 'unknown'> | 'pool_models_unknown' | 'movement_below_minimum' | 'used_elsewhere' | 'unpriced_usage';
type Ending = { ended: 'superseded' | 'plan_changed'; at: number } | null;
interface Window { account: string | null; minutes: number; firstReset: number; reset: number; plans: Set<string>; ending: Ending; idle: boolean; seen: number; current: boolean }
type Reading = { row: BucketRow; segment: Segment; boundary: string[]; window: Window | null; status: 'fresh' | 'stale' | 'outside_window' | 'blocked' };
interface Run { window: Window; readings: Reading[]; points: Point[] }
interface Step { from: number; to: number; increase: number }

const round = (value: number, places = 2) => Math.round(value * 10 ** places) / 10 ** places;
const iso = (value: number) => new Date(value).toISOString();
const CONTEXT_FIELDS = ['source', 'source_version', 'account_key', 'plan_type', 'resets_at', 'reset_raw', 'window_minutes', 'disabled'] as const;
const CONTEXT_CHANGES = new Set(CONTEXT_FIELDS.map(field => `${field}_changed`));
const HANDOFF_FIELDS = ['account_key', 'plan_type', 'window_minutes', 'disabled'] as const;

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

const windowStart = (reset: number, minutes: number) => reset - minutes * 60_000 - RESET_TOLERANCE_MS;
const windowEnd = (window: Window) => window.ending?.at ?? window.reset;

function readingPoints(row: BucketRow, end = Infinity): Point[] {
  if (!validInterval(row) || !percentage(row)) return [];
  const reset = time(row.resets_at);
  const start = windowStart(reset, row.window_minutes ?? 0);
  const stop = Math.min(reset, end);
  const sampled = time(row.sampled_at);
  const until = Math.min(time(row.observed_until), stop);
  return [...(sampled < stop ? [sampled] : []), ...(until > sampled ? [until] : [])]
    .filter(at => at >= start).map(at => ({ at, used: row.used_percent! }));
}

function classify(segments: Segment[]): Reading[] {
  const readings: Reading[] = [];
  const accounts = new Map<string | null, { current: Window | null; ended: Window[] }>();
  const same = (window: Window, minutes: number, reset: number) => window.minutes === minutes
    && reset >= window.firstReset - RESET_TOLERANCE_MS && reset <= window.reset + RESET_TOLERANCE_MS;
  for (const segment of segments) {
    const blocked = segmentBlockers(segment).length > 0;
    for (const [index, row] of segment.rows.entries()) {
      const reading: Reading = { row, segment, boundary: index === 0 ? segment.start_reasons : [], window: null, status: 'blocked' };
      readings.push(reading);
      if (blocked) continue;
      const minutes = row.window_minutes!;
      const reset = time(row.resets_at);
      const sampled = time(row.sampled_at);
      const plan = present(row.plan_type) ? planKey(row.plan_type!) : null;
      if (!accounts.has(row.account_key)) accounts.set(row.account_key, { current: null, ended: [] });
      const account = accounts.get(row.account_key)!;
      const current = account.current;
      const at = readingPoints(row)[0]?.at ?? null;
      const ofCurrent = current !== null && same(current, minutes, reset);
      const earlier = current !== null && !ofCurrent && minutes === current.minutes && reset < current.firstReset;
      const slides = current !== null && at !== null && current.idle && minutes === current.minutes && reset > current.reset
        && at < current.reset && (ofCurrent || (reset - current.reset < minutes * 60_000 && at - current.seen <= freshness
          && !(plan !== null && current.plans.size > 0 && !current.plans.has(plan))));
      if (account.ended.some(ended => same(ended, minutes, reset)) || (!slides && (ofCurrent ? sampled >= windowEnd(current) : earlier))) {
        reading.status = 'stale';
        continue;
      }
      if (at === null) {
        reading.status = 'outside_window';
        continue;
      }
      let window: Window;
      if (current && slides) {
        current.reset = reset;
        window = current;
      } else if (current && ofCurrent) window = current;
      else {
        window = { account: row.account_key, minutes, firstReset: reset, reset, plans: new Set(), ending: null, idle: true, seen: -Infinity, current: true };
        if (current) {
          const planChanged = minutes !== current.minutes || (plan !== null && current.plans.size > 0 && !current.plans.has(plan));
          if (at < current.reset) current.ending = { ended: planChanged ? 'plan_changed' : 'superseded', at };
          current.current = false;
          account.ended.push(current);
        }
        account.current = window;
      }
      if (plan) window.plans.add(plan);
      if (row.used_percent! > 0) window.idle = false;
      window.seen = Math.max(window.seen, time(row.observed_until));
      reading.window = window;
      reading.status = 'fresh';
    }
  }
  return readings;
}

function buildRuns(readings: Reading[]) {
  const runs: Run[] = [];
  const excluded: Record<string, number> = {};
  let run: Run | null = null;
  let broken = false;
  for (const reading of readings) {
    if (reading.status === 'blocked') {
      if (reading.boundary.length > 0) for (const reason of new Set(segmentBlockers(reading.segment))) excluded[reason] = (excluded[reason] ?? 0) + 1;
      run = null;
      continue;
    }
    if (reading.boundary.some(reason => !HANDOFF_REASONS.has(reason) && !CONTEXT_CHANGES.has(reason))) broken = true;
    if (reading.status !== 'fresh') continue;
    const previous = run?.readings.at(-1);
    const last = previous?.row;
    const gap = last === undefined ? NaN : time(reading.row.sampled_at) - time(last.observed_until);
    const linked = run !== null && last !== undefined && run.window === reading.window && !broken
      && HANDOFF_FIELDS.every(field => last[field] === reading.row[field]) && (previous!.segment === reading.segment || (gap >= 0 && gap <= freshness));
    if (!linked) {
      run = { window: reading.window!, readings: [], points: [] };
      runs.push(run);
    }
    run!.readings.push(reading);
    broken = false;
  }
  for (const entry of runs) entry.points = entry.readings.flatMap(reading => readingPoints(reading.row, windowEnd(entry.window)));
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
  let unpricedTokens = 0;
  let tokenEvents = 0;
  for (const event of events) {
    cost += event.cost_usd;
    tokens.input += event.tokens_in;
    tokens.output += event.tokens_out;
    tokens.cache_read += event.cache_read_tokens;
    tokens.cache_write += event.cache_write_tokens;
    const total = event.tokens_in + event.tokens_out + event.cache_read_tokens + event.cache_write_tokens;
    if (total > 0) tokenEvents++;
    if (event.cost_missing && total > 0) {
      unpriced++;
      unpricedTokens += total;
    }
    const model = models.get(event.model) ?? { events: 0, api_usd: 0, tokens: 0 };
    model.events++;
    model.api_usd += event.cost_usd;
    model.tokens += total;
    models.set(event.model, model);
  }
  const allTokens = tokens.input + tokens.output + tokens.cache_read + tokens.cache_write;
  return {
    events: events.length, unpriced_events: unpriced, unpriced_tokens: unpricedTokens,
    unpriced_event_share: tokenEvents > 0 ? round(unpriced / tokenEvents, 4) : null,
    unpriced_token_share: allTokens > 0 ? round(unpricedTokens / allTokens, 4) : null,
    api_usd: round(cost), tokens,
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

function readSpan(runs: Run[], end: number) {
  let from = Infinity;
  let to = -Infinity;
  for (const run of runs) {
    for (const point of run.points) {
      from = Math.min(from, point.at);
      to = Math.max(to, point.at);
    }
  }
  return Number.isFinite(from) ? { from, to: Math.min(to + 1, end) } : null;
}

function analyzeCycle(runs: Run[], window: Window, usage: UsageIndex, periods: PlanPricePeriod[], account: string | null, now: number) {
  const first = runs[0].readings[0].row;
  const provider = first.provider;
  const harness = HARNESS_BY_PROVIDER[provider];
  const scope = poolModels(provider, first.bucket_id);
  const inPool = drawsFrom(scope);
  const { reset, ending } = window;
  const duration = window.minutes * 60_000;
  const start = reset - duration;
  const rows = runs.flatMap(run => run.readings.map(reading => reading.row));
  const judged = ending ? readSpan(runs, ending.at) ?? { from: start, to: reset } : { from: start, to: reset };
  const declared = periodsOverlapping(periods, provider as ProviderName, judged.from, judged.to);
  const resolved = resolvePlan(rows, declared);
  const fullyDeclared = resolved.source === 'declared' && resolved.period && covers(resolved.period, judged.from, judged.to);
  const state: PlanState = fullyDeclared ? 'single' : resolved.state;
  const pricePeriod = resolved.period && covers(resolved.period, judged.from, judged.to) ? resolved.period : null;
  const events: UsageEvent[] = [];
  let observed = 0;
  let moved = 0;
  let unexplained = 0;
  let decreases = 0;
  let largest = 0;
  let peak = -Infinity;
  const within = (from: number, to: number) => usage.between(harness, Math.max(from, windowStart(reset, window.minutes)), Math.min(to, windowEnd(window))).filter(inPool);
  for (const run of runs) {
    if (run.points.length === 0) continue;
    const from = Math.max(windowStart(reset, window.minutes), run.points[0].at);
    const to = Math.min(windowEnd(window), run.points.at(-1)!.at);
    if (to > from) observed += to - from;
    events.push(...within(from, to));
    const result = movement(run, peak);
    moved += result.moved;
    decreases += result.decreases;
    largest = Math.max(largest, result.largest);
    peak = Math.max(peak, result.peak);
    for (const step of result.steps) {
      if (within(step.from - USAGE_LAG_MS, step.to).length === 0) unexplained += step.increase;
    }
  }
  const spent = usageSummary(events);
  const explained = moved - unexplained;
  const attributable = scope !== 'unknown';
  const usedElsewhere = attributable && moved >= MINIMUM_MOVEMENT_POINTS && unexplained / moved > MAX_UNEXPLAINED_SHARE;
  const unpricedUsage = (spent.unpriced_token_share ?? 0) >= MAX_UNPRICED_TOKEN_SHARE || (spent.unpriced_event_share ?? 0) >= MAX_UNPRICED_EVENT_SHARE;
  const perWindow = (points: number) => attributable && points >= MINIMUM_MOVEMENT_POINTS ? round(spent.api_usd * 100 / points) : null;
  const yieldFloor = perWindow(moved);
  const yieldLocal = usedElsewhere ? null : perWindow(explained);
  const excludedReason: ExcludedReason | null = !SUMMARIZED_STATES.has(state) ? state as ExcludedReason
    : scope === 'unknown' ? 'pool_models_unknown'
      : moved < MINIMUM_MOVEMENT_POINTS ? 'movement_below_minimum'
        : usedElsewhere ? 'used_elsewhere'
          : yieldLocal === null ? 'movement_below_minimum'
            : unpricedUsage ? 'unpriced_usage' : null;
  const weekly = pricePeriod && window.minutes === WEEK_MINUTES ? weeklyPriceUsd(pricePeriod.monthly_usd) : null;
  const multiple = (value: number | null) => value !== null && weekly ? round(value / weekly) : null;
  const firstPoint = runs.find(run => run.points.length > 0)?.points[0];
  const end = ending ? ending.at : Math.min(reset, now);
  const span = end - start;
  return {
    provider, bucket_id: first.bucket_id, window_minutes: window.minutes, account,
    window_start: iso(start), resets_at: iso(reset), open: window.current && !ending && reset > now,
    ended: ending ? ending.ended : reset <= now ? 'reset' as const : null,
    ended_at: ending ? iso(ending.at) : reset <= now ? iso(reset) : null,
    plan: state === 'straddles_plan_change' ? null : resolved.plan, plan_source: resolved.source, plan_state: state, plan_conflict: resolved.conflict,
    sources: [...new Set(rows.map(row => row.source!))].sort(), runs: runs.length,
    observed_fraction: span > 0 ? round(Math.min(1, observed / span), 4) : 0,
    first_used_percent: firstPoint?.used ?? null, peak_used_percent: Number.isFinite(peak) ? peak : null,
    movement_points: round(moved), unexplained_points: attributable ? round(unexplained) : null,
    unexplained_share: attributable && moved > 0 ? round(unexplained / moved, 4) : null,
    decreases: { count: decreases, largest_points: largest },
    usage: spent,
    used_elsewhere: usedElsewhere,
    unpriced_usage: unpricedUsage,
    api_usd_per_100_percent: yieldLocal, api_usd_per_100_percent_floor: yieldFloor,
    excluded_reason: excludedReason,
    price: pricePeriod && weekly !== null ? { monthly_usd: pricePeriod.monthly_usd, weekly_usd: round(weekly), multiple: multiple(yieldLocal), multiple_floor: multiple(yieldFloor) } : null,
    in_summary: excludedReason === null,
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
      if (cycle.excluded_reason) excluded[cycle.excluded_reason] = (excluded[cycle.excluded_reason] ?? 0) + 1;
    }
    const moved = group.reduce((sum, cycle) => sum + cycle.movement_points, 0);
    const attributed = group.filter(cycle => cycle.unexplained_points !== null);
    const attributedMoved = attributed.reduce((sum, cycle) => sum + cycle.movement_points, 0);
    const unexplained = attributed.reduce((sum, cycle) => sum + cycle.unexplained_points!, 0);
    const values = (pick: (cycle: Cycle) => number | null | undefined) => included.map(pick).filter((value): value is number => typeof value === 'number');
    return {
      provider: first.provider, bucket_id: first.bucket_id, window_minutes: first.window_minutes, account: first.account,
      plan: summarized ? first.plan_state === 'single' ? first.plan : null : null,
      plan_sources: [...new Set(group.map(cycle => cycle.plan_source))],
      plan_state: first.plan_state,
      cycles: group.length, included_cycles: included.length, open_cycles: group.filter(cycle => cycle.open).length,
      ended_early_cycles: group.filter(cycle => cycle.ended === 'superseded' || cycle.ended === 'plan_changed').length,
      used_elsewhere_cycles: group.filter(cycle => cycle.used_elsewhere).length,
      unpriced_cycles: group.filter(cycle => cycle.unpriced_usage).length, excluded,
      first_reset: group[0].resets_at, last_reset: group.at(-1)!.resets_at,
      api_usd_per_100_percent: stat(values(cycle => cycle.api_usd_per_100_percent)),
      api_usd_per_100_percent_floor: stat(values(cycle => cycle.api_usd_per_100_percent_floor)),
      price_multiple: stat(values(cycle => cycle.price?.multiple)),
      price_multiple_floor: stat(values(cycle => cycle.price?.multiple_floor)),
      observed_fraction: stat(values(cycle => cycle.observed_fraction), 4),
      movement_points: round(moved), unexplained_points: attributed.length > 0 ? round(unexplained) : null,
      unexplained_share: attributedMoved > 0 ? round(unexplained / attributedMoved, 4) : null,
      api_usd: round(included.reduce((sum, cycle) => sum + cycle.usage.api_usd, 0)),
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
    const assumption = accountAssumptions.get(pool[0].provider) ?? 'not_requested';
    const segments = segmentRows(pool, assumption);
    const readings = classify(segments);
    const { runs, excluded } = buildRuns(readings);
    const grouped = new Map<Window, Run[]>();
    for (const run of runs) {
      if (!grouped.has(run.window)) grouped.set(run.window, []);
      grouped.get(run.window)!.push(run);
    }
    const range = options.range;
    const windows = [...grouped].map(([window, cycleRuns]) => ({ window, runs: cycleRuns }));
    const inRange = range ? windows.filter(({ window }) => (window.ending?.at ?? window.reset) > range.from && window.reset - window.minutes * 60_000 < range.to) : windows;
    const active = inRange.filter(entry => entry.runs.some(run => run.points.some(point => point.used > 0)));
    const cycles = active.map(({ window, runs: cycleRuns }) => analyzeCycle(cycleRuns, window, index, periods, labels.get(window.account ?? '') ?? null, now))
      .sort((a, b) => a.resets_at.localeCompare(b.resets_at));
    return {
      provider: pool[0].provider, bucket_id: pool[0].bucket_id, usage_models: poolModels(pool[0].provider, pool[0].bucket_id), segments: segments.length,
      eligible_segments: new Set(runs.flatMap(run => run.readings.map(reading => reading.segment))).size, excluded_segments: excluded,
      stale_readings: readings.filter(reading => reading.status === 'stale').length,
      outside_window_readings: readings.filter(reading => reading.status === 'outside_window').length,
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
      max_unexplained_share: MAX_UNEXPLAINED_SHARE,
      max_unpriced_token_share: MAX_UNPRICED_TOKEN_SHARE,
      max_unpriced_event_share: MAX_UNPRICED_EVENT_SHARE,
      price_convention: 'Weekly price = monthly price x 12 / 52 (52 weeks in 12 months); multiple = API-rate dollars per 100% of a 7-day window / weekly price. Only 7-day windows are priced.',
      definitions: {
        cycle: 'One window of the pool, with its runs. Each reading is classified once per account, in insertion order, before runs are built: blocked; stale (it reports a window that already ended, the current window at or after its reset, or a reset of the same length earlier than the current window\'s first reset by more than the tolerance; counted in stale_readings); outside its window (no observation from the tolerance before its window\'s start up to its reset; counted in outside_window_readings); or fresh, assigned to exactly one window: the current one when its reset agrees with it within the tolerance, or a new window that becomes current. While a window is idle, a reading taken before its reset that reports a later reset moves the reset: within the tolerance always, and beyond it when the reading is within the handoff gap of the window\'s last one, moves the reset by less than the window and records no different plan. Any reset from a window\'s first to its latest belongs to it. A cycle\'s reset is the one its window was first seen with, or the latest an idle window moved to.',
        run: 'A chain of fresh readings of one window, with the same account, plan, window length and disabled state, each in the same history segment as the previous one (consecutive rows with no context change or boundary between them) or starting within the handoff gap of its last observation; a stretch of dropped readings never lets two fresh readings link across more than the handoff gap. Collector handoffs (source or version) and reset jitter do not end a run. A collection gap, failure, unavailability, missing bucket or invalid reading ends it, also when carried by a stale or outside reading in between. A run holds observations from the tolerance before its window\'s start up to the window\'s end (ended_at, or its reset), and movement is never inferred between runs.',
        movement_points: 'Sum of rises in the cycle\'s high-water mark of used percent between consecutive readings of a run, in percentage points of the window. A run\'s first reading only sets the level, so nothing is counted across a break, and a reading below the level an earlier run reached counts nothing. A decrease is a reset or correction, counted under decreases and never subtracted.',
        ended: 'How the window ended: reset (another window started at or after its nominal reset, or that reset passed), superseded (a fresh reading of another window arrived before that reset), plan_changed (that reading also records a different plan or window length), or null while open. ended_at is the window\'s reset, or for a window that ended early the time of that reading; movement and usage after it are cut, even from a reading that reports the reset a little later. Stale and outside readings add no movement, usage, observed span or plan evidence, start or end no window, and do not make an idle window active.',
        open: 'The window is its account\'s current one in the pool, nothing ended it, and its reset is in the future. At most one window per pool and account is open.',
        observed_fraction: 'Time covered by runs inside the window divided by the span the window lasted: from its start to its reset, to ended_at when it ended early, or to the analysis time while open.',
        usage: 'Usage events of the provider\'s harness in this store, by event time, inside the observed span of each run, from the tolerance before the window\'s start up to its ended_at or reset, limited to the models the pool meters (usage_models): Antigravity gemini-* pools take Gemini models, 3p-* pools take every other model, and an unrecognized Antigravity pool takes none and gets no yield. API-rate dollars are the stored cost_usd; unpriced events count as $0.',
        unexplained_points: 'Increase in the running high-water mark between two consecutive readings when this store holds no usage for the harness from the lag before the earlier reading to the later reading. Null for a pool whose models are unknown (pool_models_unknown), where no usage can be attributed, so it is never counted as used elsewhere. It is a lower bound on movement from usage this store did not record (another machine, cloud tasks, chat apps): a step with any local usage counts as explained even if another source also contributed.',
        used_elsewhere: 'A window with at least the minimum movement of which more than max_unexplained_share is unexplained: mostly used by another machine, cloud task or chat app. It has no headline yield and is counted under used_elsewhere_cycles, not as a low-yield window, even when an earlier excluded_reason (such as a plan change) applies.',
        api_usd_per_100_percent: 'The headline yield: usage.api_usd x 100 / (movement_points - unexplained_points), the movement this store\'s usage explains, when that is >= the minimum and the window was not used elsewhere. Still a lower estimate if other sources used the account during steps that also had local usage.',
        api_usd_per_100_percent_floor: 'usage.api_usd x 100 / movement_points, when movement_points >= the minimum: all movement, including movement from usage this store did not record. A floor under the headline yield, never above it.',
        unpriced_usage: 'An event is unpriced when it carries tokens and its stored cost is missing (no price was found); a cost reported or estimated as zero is a price. True when unpriced events carry at least max_unpriced_token_share of the window\'s tokens (usage.unpriced_token_share) or make up at least max_unpriced_event_share of its token-bearing events (usage.unpriced_event_share). Its dollars are incomplete, so it is listed but left out of the summary.',
        excluded_reason: 'Why a cycle is left out of its summary, first that applies: straddles_plan_change, partially_declared, pool_models_unknown, movement_below_minimum (all movement, or explained movement, under the minimum), used_elsewhere, unpriced_usage; null when included.',
        price_multiple: 'price.multiple is the headline yield / the weekly price; price.multiple_floor uses the floor.',
        summary: 'Cycles of one provider, pool, window length, account and plan. Each yield, multiple and observed fraction is a count, median and range (n, median, min, max) over the included cycles only, never one number. movement_points, unexplained_points and unexplained_share add up every cycle of the group, including those left out; used_elsewhere_cycles, unpriced_cycles and ended_early_cycles count windows used elsewhere, with unpriced usage, or that ended before their reset, whatever their excluded_reason; excluded counts each left-out window once, by its excluded_reason.',
        plan: 'An observed plan_type wins; a declared period from the plan price file fills a cycle whose readings have none. Declared periods are matched against the nominal window of a cycle that reset or is open, and against the span its readings cover for one that ended early, so a plan change after its last reading neither conflicts with it nor makes it straddle. A cycle with two observed or declared plans, or a declared period covering only part of that span, is reported but not summarized.',
      },
    },
  };
}
