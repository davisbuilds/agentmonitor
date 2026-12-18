import type Database from 'better-sqlite3';
import type { ProviderName } from '../db/queries.js';

export interface BucketRow {
  id: number; provider: string; bucket_id: string; source: string | null; source_version: string | null;
  account_key: string | null; plan_type: string | null; used_percent: number | null; remaining_amount: number | null;
  resets_at: string | null; reset_raw: string; window_minutes: number | null; disabled: number; sampled_at: string; observed_until: string;
  observation_count: number; max_gap_ms: number; start_reason: string; end_reason: string | null;
}
export interface Point { at: number; used: number }
export interface Segment { id: number; rows: BucketRow[]; start_reasons: string[]; blockers: string[]; accountAssumption: AccountAssumption }
export type AccountAssumption = 'not_requested' | 'applied' | 'conflicting_observed_accounts';

const hour = 3_600_000;
export const freshness = hour / 4;
export const present = (value: string | null) => typeof value === 'string' && value.trim().length > 0;
export const time = (value: string | null) => Date.parse(value ?? '');
export const percentage = (row: BucketRow) => typeof row.used_percent === 'number' && Number.isFinite(row.used_percent) && row.used_percent >= 0 && row.used_percent <= 100;
export const measurement = (row: BucketRow) => percentage(row) ? 'percentage' : row.used_percent !== null ? 'invalid_percentage' : row.remaining_amount !== null ? 'amount' : 'unavailable';
export const validInterval = (row: BucketRow) => Number.isFinite(time(row.sampled_at)) && Number.isFinite(time(row.observed_until))
  && time(row.observed_until) >= time(row.sampled_at);
const contextFields = ['source', 'source_version', 'account_key', 'plan_type', 'resets_at', 'reset_raw', 'window_minutes', 'disabled'] as const;
const BUCKET_COLUMNS = `id, provider, bucket_id, source, source_version, account_key,
    plan_type, used_percent, remaining_amount, resets_at, reset_raw, window_minutes, disabled, sampled_at, observed_until,
    observation_count, max_gap_ms, start_reason, end_reason`;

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

export function readBucketHistory(db: Database.Database): BucketRow[] {
  return db.prepare(`SELECT ${BUCKET_COLUMNS} FROM provider_quota_bucket_history ORDER BY id`).all() as BucketRow[];
}

/** Rows whose observed interval reaches into [from, to), both ISO instants, in insertion order. */
export function readBucketHistoryBetween(db: Database.Database, from: string, to: string): BucketRow[] {
  return db.prepare(`SELECT ${BUCKET_COLUMNS} FROM provider_quota_bucket_history
    WHERE observed_until >= ? AND sampled_at < ? ORDER BY id`).all(from, to) as BucketRow[];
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
