import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { config } from '../config.js';
import type { ProviderName, ProviderQuotaSnapshotInput, ProviderQuotaWindow } from './queries.js';

export interface ProviderQuotaBucketInput {
  id: string;
  label?: string | null;
  used_percent?: number | null;
  remaining_amount?: number | null;
  resets_at?: string | number | null;
  window_minutes?: number | null;
  disabled?: boolean;
}

export interface ProviderQuotaBucket {
  id: string;
  label: string | null;
  used_percent: number | null;
  remaining_percent: number | null;
  remaining_amount: number | null;
  resets_at: string | null;
  window_minutes: number | null;
  disabled: boolean;
  observed_at: string;
}

interface NormalizedBucket extends ProviderQuotaBucket {
  reset_raw: string;
}

type BoundaryReason = 'initial' | 'changed' | 'gap' | 'failure' | 'unavailable' | 'context_changed' | 'bucket_missing';
type CollectionStatus = 'available' | 'unavailable' | 'error';
interface CollectionState {
  observed_at: string;
  status: CollectionStatus;
  source: string | null;
  source_version: string | null;
  account_key: string | null;
  plan_type: string | null;
  buckets_json: string;
  legacy_sample_id: number | null;
  identity_observed_at?: string | null;
}

export function normalizeQuotaReset(value: string | number | null | undefined): string | null {
  if (value == null || value === '') return null;
  const trimmed = typeof value === 'string' ? value.trim() : value;
  const numeric = Number(trimmed);
  const timestamp = typeof trimmed === 'number' || (Number.isFinite(numeric) && trimmed === String(numeric))
    ? numeric * 1000 : Date.parse(String(trimmed));
  if (!Number.isFinite(timestamp) || Math.abs(timestamp) > 8.64e15) return null;
  return new Date(timestamp).toISOString();
}

function boundedText(value: string | null | undefined, maximum: number): string | null {
  if (value == null) return null;
  if (typeof value !== 'string' || value.length > maximum) throw new RangeError('Quota text exceeds supported bounds');
  return value;
}

function finiteAmount(value: number | null | undefined): number | null {
  if (value == null) return null;
  if (!Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER) {
    throw new RangeError('Quota amount must be finite and nonnegative');
  }
  return value;
}

function legacyBucket(id: string, window: ProviderQuotaSnapshotInput['primary']): ProviderQuotaBucketInput[] {
  if (window?.used_percent == null || !Number.isFinite(window.used_percent)) return [];
  return [{
    id,
    used_percent: Math.max(0, Math.min(window.used_percent, 100)),
    resets_at: window.resets_at,
    window_minutes: window.window_minutes == null || !Number.isFinite(window.window_minutes)
      ? null : Math.max(0, Math.round(window.window_minutes)),
  }];
}

export function normalizeQuotaBuckets(input: ProviderQuotaSnapshotInput, observedAt: string): NormalizedBucket[] {
  const buckets = input.buckets ?? [...legacyBucket('primary', input.primary), ...legacyBucket('secondary', input.secondary)];
  if (buckets.length > 64) throw new RangeError('At most 64 quota buckets are supported');
  const seen = new Set<string>();
  return buckets.map(bucket => {
    if (typeof bucket.id !== 'string' || !bucket.id || bucket.id.length > 128 || seen.has(bucket.id)) throw new RangeError('Quota bucket ids must be unique and bounded');
    seen.add(bucket.id);
    const percent = finiteAmount(bucket.used_percent);
    if (percent !== null && percent > 100) throw new RangeError('Quota percent must be between 0 and 100');
    const reset = bucket.resets_at;
    if (typeof reset === 'string' && reset.length > 128) throw new RangeError('Quota reset timestamp is too long');
    return {
      id: bucket.id,
      label: boundedText(bucket.label, 256),
      used_percent: percent,
      remaining_percent: percent === null ? null : 100 - percent,
      remaining_amount: finiteAmount(bucket.remaining_amount),
      resets_at: normalizeQuotaReset(reset),
      reset_raw: JSON.stringify(reset ?? null),
      window_minutes: finiteAmount(bucket.window_minutes),
      disabled: bucket.disabled === true,
      observed_at: observedAt,
    };
  });
}

// WHY: The rate-limit headers are the Claude poll's fallback, not a second collector; when the
// poll fails, the reading it produced last must go stale whichever method produced it.
const CLAUDE_POLL_SOURCES = new Set(['claude-oauth-usage', 'claude-ratelimit-headers']);

export function quotaCollector(source: string): string {
  return CLAUDE_POLL_SOURCES.has(source) ? 'claude-poll' : source;
}

function continuityLimit(source: string | null): number {
  if (source === 'codex-app-server') return 3 * config.quotas.codexPollIntervalMs;
  if (CLAUDE_POLL_SOURCES.has(source ?? '')) return 3 * config.quotas.claudePollIntervalMs;
  if (source === 'antigravity-cli-usage') return 3 * config.quotas.antigravityPollIntervalMs;
  return 15 * 60_000;
}

function accountKey(input: ProviderQuotaSnapshotInput): string | null {
  const identity = boundedText(input.account_key ?? input.account_label, 512);
  return identity ? createHash('sha256').update(`${input.provider}\0${identity}`).digest('hex') : null;
}

export function canPreserveQuotaReading(db: Database.Database, input: ProviderQuotaSnapshotInput): boolean {
  const identity = accountKey(input);
  if (identity === null) return true;
  const previous = db.prepare('SELECT account_key FROM provider_quota_collection_state WHERE provider = ?')
    .get(input.provider) as { account_key: string | null } | undefined;
  if (previous) return identity === previous.account_key;
  const legacy = db.prepare('SELECT account_label FROM provider_quotas WHERE provider = ?')
    .get(input.provider) as { account_label: string | null } | undefined;
  return !!legacy && input.account_key == null && input.account_label === legacy.account_label;
}

export function readProviderQuotaBuckets(db: Database.Database, provider: ProviderName): ProviderQuotaBucket[] {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'provider_quota_collection_state'").get()) return [];
  const row = db.prepare('SELECT buckets_json FROM provider_quota_collection_state WHERE provider = ?')
    .get(provider) as { buckets_json: string } | undefined;
  return row ? JSON.parse(row.buckets_json) as ProviderQuotaBucket[] : [];
}

const ANTIGRAVITY_COMPANION_SOURCES = new Set(['antigravity-statusline', 'antigravity-cli-usage']);
const CLAUDE_COMPANION_SOURCES = new Set(['claude-oauth-usage', 'claude-ratelimit-headers', 'claude-statusline']);
const CLAUDE_PLANLESS_SOURCES = new Set(['claude-ratelimit-headers', 'claude-statusline']);
const COMPANION_IDENTITY_CARRY_MS = 24 * 60 * 60_000;

function readCollectionState(db: Database.Database, provider: ProviderName): CollectionState | undefined {
  return db.prepare('SELECT * FROM provider_quota_collection_state WHERE provider = ?')
    .get(provider) as CollectionState | undefined;
}

function carryAnchor(previous: CollectionState, observedAt: string): string | null {
  const anchorIso = previous.identity_observed_at ?? previous.observed_at;
  const anchorMs = Date.parse(anchorIso);
  const observedAtMs = Date.parse(observedAt);
  return Number.isFinite(anchorMs) && Number.isFinite(observedAtMs)
    && observedAtMs >= anchorMs && observedAtMs - anchorMs <= COMPANION_IDENTITY_CARRY_MS ? anchorIso : null;
}

function resolveIdentityCarry(
  input: ProviderQuotaSnapshotInput,
  previous: CollectionState | undefined,
  observedAt: string,
  status: CollectionStatus,
): { account: string | null; plan: string | null; identityObservedAt: string | null } {
  const explicitAccount = accountKey(input);
  const explicitPlan = boundedText(input.plan_type, 128);
  if (status !== 'available') {
    return {
      account: explicitAccount ?? previous?.account_key ?? null,
      plan: explicitPlan ?? previous?.plan_type ?? null,
      identityObservedAt: explicitAccount !== null ? observedAt : (previous?.identity_observed_at ?? null),
    };
  }
  if (input.provider === 'claude') {
    if (explicitPlan !== null) return { account: explicitAccount, plan: explicitPlan, identityObservedAt: observedAt };
    const fallbackPlan = boundedText(input.fallback_plan_type, 128);
    const anchor = (CLAUDE_PLANLESS_SOURCES.has(input.source ?? '') || fallbackPlan !== null) && previous?.plan_type
      && CLAUDE_COMPANION_SOURCES.has(previous.source ?? '') ? carryAnchor(previous, observedAt) : null;
    if (anchor && previous) return { account: explicitAccount, plan: previous.plan_type, identityObservedAt: anchor };
    return fallbackPlan !== null
      ? { account: explicitAccount, plan: fallbackPlan, identityObservedAt: observedAt }
      : { account: explicitAccount, plan: null, identityObservedAt: explicitAccount !== null ? observedAt : null };
  }
  if (input.provider !== 'antigravity') {
    return {
      account: explicitAccount,
      plan: explicitPlan,
      identityObservedAt: explicitAccount !== null ? observedAt : null,
    };
  }
  if (explicitAccount !== null) {
    return {
      account: explicitAccount,
      plan: explicitPlan,
      identityObservedAt: observedAt,
    };
  }
  if (input.source !== 'antigravity-cli-usage' || !previous?.account_key
    || !ANTIGRAVITY_COMPANION_SOURCES.has(previous.source ?? '')) {
    return { account: null, plan: explicitPlan, identityObservedAt: null };
  }
  const anchor = carryAnchor(previous, observedAt);
  return anchor
    ? { account: previous.account_key, plan: explicitPlan ?? previous.plan_type, identityObservedAt: anchor }
    : { account: null, plan: explicitPlan, identityObservedAt: null };
}

export function resolveProviderQuotaPlanType(
  db: Database.Database,
  input: ProviderQuotaSnapshotInput,
  observedAt: string,
  status: CollectionStatus,
): string | null {
  const previous = readCollectionState(db, input.provider);
  return resolveIdentityCarry(input, previous, observedAt, status).plan;
}

export function recordQuotaObservation(
  db: Database.Database,
  input: ProviderQuotaSnapshotInput,
  observedAt: string,
  status: CollectionStatus,
  buckets: NormalizedBucket[],
  primary: ProviderQuotaWindow | null,
  secondary: ProviderQuotaWindow | null,
): void {
  const previous = readCollectionState(db, input.provider);
  const inputSource = boundedText(input.source ?? (status !== 'available' ? previous?.source : null), 128);
  const sourceVersion = boundedText(input.source_version ?? (status !== 'available' ? previous?.source_version : null), 128);
  const { account, plan, identityObservedAt } = resolveIdentityCarry(input, previous, observedAt, status);
  const sameAntigravityCompanion = input.provider === 'antigravity'
    && !!previous
    && ANTIGRAVITY_COMPANION_SOURCES.has(previous.source ?? '')
    && ANTIGRAVITY_COMPANION_SOURCES.has(inputSource ?? '');
  const sourceChanged = status === 'available' ? previous?.source !== inputSource
    : quotaCollector(previous?.source ?? '') !== quotaCollector(inputSource ?? '');
  const contextChanged = !!previous && ((!sameAntigravityCompanion && sourceChanged)
    || previous.source_version !== sourceVersion
    || previous.account_key !== account || previous.plan_type !== plan);
  const gap = previous ? Date.parse(observedAt) - Date.parse(previous.observed_at) : 0;
  const boundary: BoundaryReason | null = !previous ? 'initial'
    : contextChanged ? 'context_changed'
      : previous.status !== 'available' ? previous.status === 'error' ? 'failure' : 'unavailable'
        : gap > continuityLimit(inputSource) ? 'gap' : null;
  const source = !boundary && sameAntigravityCompanion ? previous.source : inputSource;
  const close = (reason: Exclude<BoundaryReason, 'initial'>) => db.prepare(`
    UPDATE provider_quota_bucket_history SET end_reason = ? WHERE provider = ? AND end_reason IS NULL
  `).run(reason, input.provider);
  if (boundary) close(boundary === 'initial' ? 'context_changed' : boundary);

  let publicBuckets: ProviderQuotaBucket[] = [];
  let legacySampleId: number | null = null;
  if (status !== 'available') {
    close(status === 'error' ? 'failure' : 'unavailable');
    publicBuckets = status !== 'error' || !previous || account !== previous.account_key
      ? [] : JSON.parse(previous.buckets_json) as ProviderQuotaBucket[];
  } else {
    const ids = new Set(buckets.map(bucket => bucket.id));
    const active = db.prepare(`SELECT id, bucket_id, label, used_percent, remaining_amount, resets_at,
      reset_raw, window_minutes, disabled, observed_until FROM provider_quota_bucket_history
      WHERE provider = ? AND end_reason IS NULL`).all(input.provider) as Array<{
        id: number; bucket_id: string; label: string | null; used_percent: number | null;
        remaining_amount: number | null; resets_at: string | null; reset_raw: string;
        window_minutes: number | null; disabled: number; observed_until: string;
      }>;
    for (const old of active) {
      if (!ids.has(old.bucket_id)) {
        db.prepare("UPDATE provider_quota_bucket_history SET end_reason = 'bucket_missing' WHERE id = ?").run(old.id);
      }
    }
    for (const bucket of buckets) {
      const old = active.find(row => row.bucket_id === bucket.id);
      const held = old && old.label === bucket.label && old.used_percent === bucket.used_percent
        && old.remaining_amount === bucket.remaining_amount && old.reset_raw === bucket.reset_raw
        && old.window_minutes === bucket.window_minutes && old.disabled === Number(bucket.disabled);
      if (held) {
        db.prepare(`UPDATE provider_quota_bucket_history SET observed_until = ?, observation_count = observation_count + 1,
          max_gap_ms = MAX(max_gap_ms, ?) WHERE id = ?`).run(observedAt, Date.parse(observedAt) - Date.parse(old.observed_until), old.id);
      } else {
        if (old) db.prepare("UPDATE provider_quota_bucket_history SET end_reason = 'changed' WHERE id = ?").run(old.id);
        const priorBucket = !boundary && !old && db.prepare(`SELECT 1 FROM provider_quota_bucket_history
          WHERE provider = ? AND bucket_id = ? LIMIT 1`).get(input.provider, bucket.id);
        db.prepare(`INSERT INTO provider_quota_bucket_history
          (provider, bucket_id, label, source, source_version, account_key, plan_type, used_percent, remaining_amount,
           resets_at, reset_raw, window_minutes, disabled, sampled_at, observed_until, start_reason)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(input.provider, bucket.id, bucket.label, source, sourceVersion, account, plan, bucket.used_percent,
            bucket.remaining_amount, bucket.resets_at, bucket.reset_raw, bucket.window_minutes, Number(bucket.disabled),
            observedAt, observedAt, boundary ?? (old ? 'changed' : priorBucket ? 'bucket_missing' : 'initial'));
      }
      const { reset_raw: _resetRaw, ...publicBucket } = bucket;
      publicBuckets.push(publicBucket);
    }
    if (primary || secondary) {
      legacySampleId = recordLegacySample(db, input.provider, observedAt, plan, primary, secondary,
        boundary ? null : previous?.legacy_sample_id ?? null);
    }
  }
  db.prepare(`INSERT INTO provider_quota_collection_state
    (provider, observed_at, status, source, source_version, account_key, plan_type, buckets_json, legacy_sample_id, identity_observed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(provider) DO UPDATE SET
    observed_at = excluded.observed_at, status = excluded.status, source = excluded.source,
    source_version = excluded.source_version, account_key = excluded.account_key, plan_type = excluded.plan_type,
    buckets_json = excluded.buckets_json, legacy_sample_id = excluded.legacy_sample_id,
    identity_observed_at = excluded.identity_observed_at`)
    .run(input.provider, observedAt, status, source, sourceVersion, account, plan, JSON.stringify(publicBuckets), legacySampleId, identityObservedAt);
}

function recordLegacySample(
  db: Database.Database,
  provider: ProviderName,
  observedAt: string,
  planType: string | null,
  primary: ProviderQuotaWindow | null,
  secondary: ProviderQuotaWindow | null,
  previousId: number | null,
): number {
  const reading = {
    plan_type: planType,
    primary_used_percent: primary?.used_percent ?? null,
    primary_window_minutes: primary?.window_minutes ?? null,
    primary_resets_at: primary?.resets_at ?? null,
    secondary_used_percent: secondary?.used_percent ?? null,
    secondary_window_minutes: secondary?.window_minutes ?? null,
    secondary_resets_at: secondary?.resets_at ?? null,
  };
  const previous = previousId === null ? undefined : db.prepare('SELECT * FROM provider_quota_samples WHERE id = ? AND provider = ?')
    .get(previousId, provider) as (typeof reading & { id: number }) | undefined;
  if (previous && (Object.keys(reading) as Array<keyof typeof reading>).every(key => previous[key] === reading[key])) {
    db.prepare('UPDATE provider_quota_samples SET observed_until = ? WHERE id = ?').run(observedAt, previous.id);
    return previous.id;
  }
  const result = db.prepare(`INSERT INTO provider_quota_samples (
    provider, sampled_at, observed_until, plan_type, primary_used_percent, primary_window_minutes,
    primary_resets_at, secondary_used_percent, secondary_window_minutes, secondary_resets_at
  ) VALUES (@provider, @observed_at, @observed_at, @plan_type, @primary_used_percent, @primary_window_minutes,
    @primary_resets_at, @secondary_used_percent, @secondary_window_minutes, @secondary_resets_at)
  `).run({ provider, observed_at: observedAt, ...reading });
  return Number(result.lastInsertRowid);
}
