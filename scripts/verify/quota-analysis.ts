import type Database from 'better-sqlite3';
import type { ProviderName } from '../../src/db/queries.js';

export interface BucketRow {
  id: number; provider: string; bucket_id: string; source: string | null; source_version: string | null;
  account_key: string | null; plan_type: string | null; used_percent: number | null; remaining_amount: number | null;
  resets_at: string | null; reset_raw: string; window_minutes: number | null; disabled: number; sampled_at: string; observed_until: string;
  observation_count: number; max_gap_ms: number; start_reason: string; end_reason: string | null;
}
export interface Point { at: number; used: number }
export interface Segment { id: number; rows: BucketRow[]; start_reasons: string[]; blockers: string[]; accountAssumption: AccountAssumption }
export type AccountAssumption = 'not_requested' | 'applied' | 'conflicting_observed_accounts';
interface AnalysisOptions { assumeSingleAccount?: ProviderName[] }
export interface QuotaProjection {
  rate_per_hour: number; reset_used_percent: number; exhausts_at: string | null;
}
type Method = 'persistence' | 'recent_hour' | 'whole_window';
type Models = Record<Method, QuotaProjection | null>;
const methods: Method[] = ['persistence', 'recent_hour', 'whole_window'];
const hour = 3_600_000;
export const freshness = hour / 4;
const iso = (time: number) => Number.isFinite(time) ? new Date(time).toISOString() : null;
export const present = (value: string | null) => typeof value === 'string' && value.trim().length > 0;
export const time = (value: string | null) => Date.parse(value ?? '');
const percentage = (row: BucketRow) => typeof row.used_percent === 'number' && Number.isFinite(row.used_percent) && row.used_percent >= 0 && row.used_percent <= 100;
const measurement = (row: BucketRow) => percentage(row) ? 'percentage' : row.used_percent !== null ? 'invalid_percentage' : row.remaining_amount !== null ? 'amount' : 'unavailable';
const validInterval = (row: BucketRow) => Number.isFinite(time(row.sampled_at)) && Number.isFinite(time(row.observed_until))
  && time(row.observed_until) >= time(row.sampled_at);
const emptyModels = (): Models => ({ persistence: null, recent_hour: null, whole_window: null });
const contextFields = ['source', 'source_version', 'account_key', 'plan_type', 'resets_at', 'reset_raw', 'window_minutes', 'disabled'] as const;

function metadataBlockers(row: BucketRow): string[] {
  const reasons: string[] = [];
  if (!validInterval(row)) reasons.push('invalid_observation_time');
  if (row.disabled !== 0) reasons.push('disabled');
  if (!percentage(row)) reasons.push(row.used_percent === null ? 'missing_percentage' : 'invalid_percentage');
  if (!Number.isFinite(time(row.resets_at))) reasons.push('missing_or_invalid_reset');
  if (row.window_minutes === null || !Number.isFinite(row.window_minutes) || row.window_minutes <= 0) reasons.push('missing_or_invalid_duration');
  if (!present(row.account_key)) reasons.push('unknown_account');
  if (!present(row.source)) reasons.push('unknown_source');
  return reasons;
}

function warnings(row: BucketRow, assumption: AccountAssumption) {
  return [!present(row.source_version) ? 'unknown_source_version' : null, !present(row.plan_type) ? 'unknown_plan' : null,
    !present(row.account_key) && assumption === 'applied' ? 'assumed_single_account_per_provider' : null]
    .filter((value): value is string => value !== null);
}

export function segmentRows(rows: BucketRow[], accountAssumption: AccountAssumption): Segment[] {
  const segments: Segment[] = [];
  let latestObservation = -Infinity;
  for (const row of rows) {
    const previous = segments.at(-1)?.rows.at(-1);
    const chronologyInvalid = Number.isFinite(time(row.sampled_at)) && time(row.sampled_at) <= latestObservation;
    const invalidReasons = chronologyInvalid ? ['nonmonotonic_observation_time'] : [];
    const changed = previous ? contextFields.filter(field => previous[field] !== row[field]).map(field => `${field}_changed`) : [];
    changed.push(...invalidReasons);
    if (segments.at(-1)?.blockers.length) changed.push('previous_invalid_segment');
    if (!validInterval(row) || (previous && !validInterval(previous))) changed.push('invalid_observation_time');
    if (previous && measurement(previous) !== measurement(row)) changed.push('measurement_changed');
    if (previous?.end_reason !== null && previous?.end_reason !== undefined && previous.end_reason !== 'changed') changed.push(previous.end_reason);
    if (row.start_reason !== 'changed') changed.push(row.start_reason);
    if (!previous || changed.length > 0) segments.push({ id: segments.length + 1, rows: [], start_reasons: [...new Set(changed.length ? changed : ['initial'])], blockers: invalidReasons, accountAssumption });
    segments.at(-1)!.rows.push(row);
    if (validInterval(row)) latestObservation = Math.max(latestObservation, time(row.observed_until));
  }
  return segments;
}

export function segmentBlockers(segment: Segment) {
  const reasons = [...metadataBlockers(segment.rows[0]), ...segment.blockers];
  if (!reasons.includes('unknown_account') || segment.accountAssumption === 'not_requested') return reasons;
  return segment.accountAssumption === 'applied' ? reasons.filter(reason => reason !== 'unknown_account')
    : [...reasons, 'single_account_assumption_conflicts_with_observed_accounts'];
}

export function points(segment: Segment): Point[] {
  const row = segment.rows[0];
  const reset = time(row.resets_at);
  const start = reset - (row.window_minutes ?? 0) * 60_000;
  const result: Point[] = [];
  for (const entry of segment.rows) {
    if (!validInterval(entry) || !percentage(entry)) continue;
    const sampled = time(entry.sampled_at);
    const until = time(entry.observed_until);
    if (sampled >= start && sampled < reset) result.push({ at: sampled, used: entry.used_percent! });
    if (until > sampled && until >= start && until < reset) result.push({ at: until, used: entry.used_percent! });
  }
  return result;
}

function decreases(samples: Point[]) {
  return samples.some((point, index) => index > 0 && point.used < samples[index - 1].used);
}

function project(segment: Segment, cutoff: number): { models: Models; blockers: string[]; method_blockers: Record<Method, string[]> } {
  const models = emptyModels();
  const blockers = segmentBlockers(segment);
  const methodBlockers: Record<Method, string[]> = { persistence: [], recent_hour: [], whole_window: [] };
  const reset = time(segment.rows[0].resets_at);
  const known = points(segment).filter(point => point.at <= cutoff);
  const last = known.at(-1);
  if (!last) blockers.push('no_cutoff_observation');
  else if (cutoff - last.at > freshness) blockers.push('stale_cutoff');
  if (cutoff >= reset) blockers.push('reset_elapsed');
  if (decreases(known)) blockers.push('nonmonotonic_history');
  if (blockers.length || !last) return { models, blockers, method_blockers: methodBlockers };
  const start = reset - segment.rows[0].window_minutes! * 60_000;
  for (const method of methods) {
    let rate = 0;
    if (method === 'whole_window') {
      if (last.at <= start) { methodBlockers[method].push('insufficient_elapsed_window'); continue; }
      rate = last.used / ((last.at - start) / hour);
    } else if (method === 'recent_hour') {
      const recent = known.filter(point => point.at >= last.at - hour);
      if (recent.length < 2 || last.at - recent[0].at < 0.75 * hour) { methodBlockers[method].push('insufficient_recent_span'); continue; }
      rate = (last.used - recent[0].used) / ((last.at - recent[0].at) / hour);
    }
    const exhaustion = last.used >= 100 ? last.at : rate > 0 ? last.at + (100 - last.used) / rate * hour : Infinity;
    models[method] = { rate_per_hour: rate, reset_used_percent: last.used + rate * ((reset - last.at) / hour),
      exhausts_at: exhaustion < reset ? iso(exhaustion) : null };
  }
  return { models, blockers, method_blockers: methodBlockers };
}

function coverage(rows: BucketRow[]) {
  let maximumGap = 0;
  let observations = 0;
  let retainedSpan = 0;
  let first = Infinity;
  let last = -Infinity;
  for (const row of rows) {
    const start = time(row.sampled_at);
    const end = time(row.observed_until);
    if (Number.isFinite(start)) first = Math.min(first, start);
    if (Number.isFinite(end)) last = Math.max(last, end);
    observations += row.observation_count;
    maximumGap = Math.max(maximumGap, row.max_gap_ms);
    if (end >= start) retainedSpan += end - start;
  }
  return { intervals: rows.length, invalid_intervals: rows.filter(row => !validInterval(row)).length, observation_count: observations, max_gap_ms: maximumGap,
    first_sampled_at: iso(first), last_observed_at: iso(last), retained_interval_span_ms: retainedSpan };
}

function segmentCoverage(segment: Segment) {
  const result = coverage(segment.rows);
  for (let index = 1; index < segment.rows.length; index++) {
    const gap = time(segment.rows[index].sampled_at) - time(segment.rows[index - 1].observed_until);
    if (Number.isFinite(gap)) result.max_gap_ms = Math.max(result.max_gap_ms, gap);
  }
  const span = time(result.last_observed_at) - time(result.first_sampled_at);
  return { ...result, continuous_span_ms: Number.isFinite(span) && segment.rows.every(validInterval) ? Math.max(0, span) : null };
}

function boundaryCounts(rows: BucketRow[]) {
  const starts: Record<string, number> = {};
  const ends: Record<string, number> = {};
  for (const row of rows) {
    starts[row.start_reason] = (starts[row.start_reason] ?? 0) + 1;
    if (row.end_reason) ends[row.end_reason] = (ends[row.end_reason] ?? 0) + 1;
  }
  return { starts, ends };
}

function resetChanges(rows: BucketRow[]) {
  const counts = { changes: 0, backwards: 0, within_minute: 0, within_hour: 0, within_day: 0, larger: 0 };
  for (let index = 1; index < rows.length; index++) {
    const previous = time(rows[index - 1].resets_at);
    const next = time(rows[index].resets_at);
    if (!Number.isFinite(previous) || !Number.isFinite(next) || next === previous) continue;
    counts.changes++;
    if (next < previous) counts.backwards++;
    const delta = Math.abs(next - previous);
    if (delta <= 60_000) counts.within_minute++;
    else if (delta <= hour) counts.within_hour++;
    else if (delta <= 24 * hour) counts.within_day++;
    else counts.larger++;
  }
  return counts;
}

function backtests(segments: Segment[], now: number) {
  return [1, 3, 9, 24].map(horizon => {
    const candidates = segments.filter(segment => time(segment.rows[0].resets_at) <= now && (segment.rows[0].window_minutes ?? 0) > horizon * 60);
    const excluded: Record<string, number> = {};
    const pairs: Array<{ segment_id: number; reset_at: string; cutoff_at: string; observed_at: string; observed_used_percent: number; models: Record<Method, QuotaProjection> }> = [];
    for (const segment of candidates) {
      const reset = time(segment.rows[0].resets_at);
      const samples = points(segment);
      const outcome = samples.at(-1);
      const projection = project(segment, reset - horizon * hour);
      const reason = segmentBlockers(segment)[0]
        ?? (decreases(samples) ? 'nonmonotonic_segment' : null)
        ?? (!outcome || reset - outcome.at > freshness ? 'missing_near_reset_observation' : null)
        ?? projection.blockers[0]
        ?? methods.flatMap(method => projection.method_blockers[method])[0];
      if (reason) { excluded[reason] = (excluded[reason] ?? 0) + 1; continue; }
      pairs.push({ segment_id: segment.id, reset_at: iso(reset)!, cutoff_at: iso(reset - horizon * hour)!,
        observed_at: iso(outcome!.at)!, observed_used_percent: outcome!.used, models: projection.models as Record<Method, QuotaProjection> });
    }
    return { horizon_hours: horizon, candidate_segments: candidates.length, paired_segments: pairs.length, excluded,
      mean_absolute_error_points: Object.fromEntries(methods.map(method => [method, pairs.length
        ? pairs.reduce((sum, pair) => sum + Math.abs(Math.min(100, pair.models[method].reset_used_percent) - pair.observed_used_percent), 0) / pairs.length : null])) as Record<Method, number | null>, pairs };
  });
}

function current(segment: Segment, now: number) {
  const last = segment.rows.at(-1)!;
  const projection = project(segment, now);
  const blockers = [...projection.blockers];
  if (last.end_reason !== null) blockers.push('segment_closed');
  if (time(last.sampled_at) > now || time(last.observed_until) > now) blockers.push('future_observation');
  const models = blockers.length ? emptyModels() : projection.models;
  return { segment_id: segment.id, state: blockers.length || !models.recent_hour || !models.whole_window ? 'insufficient_data' : 'conditional_projection',
    blockers: [...new Set(blockers)], method_blockers: projection.method_blockers, warnings: warnings(last, segment.accountAssumption), observed_at: last.observed_until,
    used_percent: last.used_percent, remaining_amount: last.remaining_amount, models };
}

export function poolRows(rows: BucketRow[]) {
  const pools = new Map<string, BucketRow[]>();
  for (const row of rows) {
    const key = JSON.stringify([row.provider, row.bucket_id]);
    if (!pools.has(key)) pools.set(key, []);
    pools.get(key)!.push(row);
  }
  return pools;
}

export function accountLabels(rows: BucketRow[]) {
  const accounts = new Map<string, string>();
  for (const row of rows) {
    if (present(row.account_key) && !accounts.has(row.account_key!)) accounts.set(row.account_key!, `account-${accounts.size + 1}`);
  }
  return accounts;
}

function analyzeRows(rows: BucketRow[], now: number, accountAssumptions: Map<string, AccountAssumption>) {
  const accounts = accountLabels(rows);
  return [...poolRows(rows).values()].map(pool => {
    const segments = segmentRows(pool, accountAssumptions.get(pool[0].provider) ?? 'not_requested');
    return { provider: pool[0].provider, bucket_id: pool[0].bucket_id,
      coverage: { ...coverage(pool), max_gap_ms: segments.reduce((max, segment) => Math.max(max, segmentCoverage(segment).max_gap_ms), 0),
        continuous_span_ms: segments.reduce((sum, segment) => sum + (segmentCoverage(segment).continuous_span_ms ?? 0), 0), segments: segments.length, boundary_reasons: boundaryCounts(pool), reset_changes: resetChanges(pool) },
      segments: segments.map(segment => {
        const first = segment.rows[0];
        return { segment_id: segment.id, source: first.source, source_version: first.source_version,
          account: accounts.get(first.account_key ?? '') ?? null, plan_type: first.plan_type,
          resets_at: first.resets_at, window_minutes: first.window_minutes, disabled: first.disabled !== 0,
          measurement: measurement(first), warnings: warnings(first, segment.accountAssumption), blockers: segmentBlockers(segment), coverage: segmentCoverage(segment),
          start_reasons: segment.start_reasons, end_reason: segment.rows.at(-1)!.end_reason };
      }),
      current: current(segments.at(-1)!, now), backtests: backtests(segments, now),
    };
  });
}

export function readBucketHistory(db: Database.Database): BucketRow[] {
  return db.prepare(`SELECT id, provider, bucket_id, source, source_version, account_key,
    plan_type, used_percent, remaining_amount, resets_at, reset_raw, window_minutes, disabled, sampled_at, observed_until,
    observation_count, max_gap_ms, start_reason, end_reason FROM provider_quota_bucket_history ORDER BY id`).all() as BucketRow[];
}

export function accountScope(rows: BucketRow[], assumeSingleAccount: ProviderName[] = []) {
  const identities = new Map<string, Set<string>>();
  for (const row of rows) {
    if (!identities.has(row.provider)) identities.set(row.provider, new Set());
    if (present(row.account_key)) identities.get(row.provider)!.add(row.account_key!);
  }
  const assumedProviders = new Set<string>(assumeSingleAccount);
  const accountAssumptions = new Map<string, AccountAssumption>([...identities].map(([provider, accounts]) =>
    [provider, !assumedProviders.has(provider) ? 'not_requested' : accounts.size > 1 ? 'conflicting_observed_accounts' : 'applied']));
  return { identities, accountAssumptions };
}

export function analyzeQuotaDatabase(db: Database.Database, now = Date.now(), options: AnalysisOptions = {}) {
  const snapshot = db.transaction(() => {
    const exists = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
    const legacyPresent = exists('provider_quota_samples');
    const bucketPresent = exists('provider_quota_bucket_history');
    const legacy = legacyPresent ? db.prepare(`SELECT COUNT(*) AS rows, MIN(sampled_at) AS first_sampled_at,
      MAX(observed_until) AS last_observed_at FROM provider_quota_samples`).get() as { rows: number; first_sampled_at: string | null; last_observed_at: string | null }
      : { rows: 0, first_sampled_at: null, last_observed_at: null };
    const rows = bucketPresent ? readBucketHistory(db) : [];
    return { legacy: { table_present: legacyPresent, ...legacy, role: 'coverage_only' }, bucketPresent, rows };
  }).deferred();
  const { identities, accountAssumptions } = accountScope(snapshot.rows, options.assumeSingleAccount);
  const series = analyzeRows(snapshot.rows, now, accountAssumptions);
  return {
    measurements: { legacy: snapshot.legacy,
      bucket_history: { table_present: snapshot.bucketPresent, rows: snapshot.rows.length, pools: series.length,
        observation_count: snapshot.rows.reduce((sum, row) => sum + row.observation_count, 0) }, series },
    observations: { account_scope: {
      mode: options.assumeSingleAccount?.length ? 'selected_provider_single_account_assumptions' : 'require_observed_identity',
      assumed_providers: [...new Set(options.assumeSingleAccount ?? [])],
      providers: [...identities].map(([provider, accounts]) => ({ provider, observed_identity_count: accounts.size,
        unknown_identity_assumption: accountAssumptions.get(provider)! })),
    }, analyzed_at: iso(now), freshness_minutes: 15, recent_minimum_span_minutes: 45, outcome_tolerance_minutes: 15,
      projection_units: 'percent of allowance demanded at unchanged pace; values above 100 exceed the allowance',
      scoring: 'paired segments; capped-at-100 reset usage mean absolute error in percentage points',
      interpretation: 'Conditional scenarios, not calibrated forecasts. No model is selected automatically.',
      coverage_limits: [
        'Bucket history is authoritative; legacy samples supply aggregate coverage only and never forecasts.',
        'Segments split exact contexts, reset timestamps, measurement types, and collection boundaries; they are not independent quota cycles.',
        'Only retained endpoints at or before a cutoff enter predictions; interval counts and maximum gaps never reconstruct lost poll timestamps.',
        'Eligible backtests select retained endpoints, often active periods. Near-reset observations are proxies, and exhaustion timing is not scored.',
        'Fixed 15-minute cutoff freshness is an analysis tolerance, not proof of collector liveness or provider-specific UI freshness.',
        'Current scenarios require the latest segment to remain open; closing times are not retained, so closure reasons are not used as historical cutoff evidence.',
        'Unknown source blocks math. Unknown account blocks math unless explicitly assuming one account per provider without conflicting observed identities.',
        'A single-account assumption does not identify accounts, rewrite history, or bridge any existing segment boundaries. Unobserved account switches cannot be detected.',
        'Unknown plan and source version remain explicit limitations.',
        'Pool-level error aggregates can mix contexts; pair segment IDs identify their source, version, account, plan, and reset.',
        'Whole-window pace assumes a fixed-duration allowance starting at zero at reset minus duration.',
      ],
    },
  };
}
