import type { ProviderName } from '../db/queries.js';
import { sliceWithoutSplittingSurrogates } from '../util/text.js';

export const MAX_PROVIDER_QUOTA_RAW_PAYLOAD_BYTES = 4096;

const MAX_STRING_CHARS = 256;
const MAX_CODEX_LIMIT_IDS = 16;

function asPlainObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function boundedString(value: unknown, maxLen: number = MAX_STRING_CHARS): string | undefined {
  if (typeof value !== 'string') return undefined;
  return sliceWithoutSplittingSurrogates(value, maxLen);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function booleanValue(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function resetValue(value: unknown): number | string | undefined {
  return finiteNumber(value) ?? boundedString(value);
}

function nonEmptyObject(obj: Record<string, unknown>): Record<string, unknown> | undefined {
  return Object.keys(obj).length > 0 ? obj : undefined;
}

function sanitizeClaudeWindow(value: unknown): Record<string, unknown> | undefined {
  const win = asPlainObject(value);
  if (!win) return undefined;
  const out: Record<string, unknown> = {};
  const used = finiteNumber(win.used_percentage);
  if (used !== undefined) out.used_percentage = used;
  const resets = resetValue(win.resets_at);
  if (resets !== undefined) out.resets_at = resets;
  return nonEmptyObject(out);
}

function sanitizeClaude(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const version = boundedString(raw.version);
  if (version !== undefined) out.version = version;

  const rl = asPlainObject(raw.rate_limits);
  if (rl) {
    const rateLimits: Record<string, unknown> = {};
    const fiveHour = sanitizeClaudeWindow(rl.five_hour);
    if (fiveHour) rateLimits.five_hour = fiveHour;
    const sevenDay = sanitizeClaudeWindow(rl.seven_day);
    if (sevenDay) rateLimits.seven_day = sevenDay;
    if (Object.keys(rateLimits).length > 0) out.rate_limits = rateLimits;
  }

  return out;
}

function sanitizeAntigravityBucket(value: unknown): Record<string, unknown> | undefined {
  const bucket = asPlainObject(value);
  if (!bucket) return undefined;
  const out: Record<string, unknown> = {};
  const remaining = finiteNumber(bucket.remaining_fraction);
  if (remaining !== undefined) out.remaining_fraction = remaining;
  const remainingAmount = finiteNumber(bucket.remaining_amount);
  if (remainingAmount !== undefined && remainingAmount >= 0) out.remaining_amount = remainingAmount;
  const resetTime = boundedString(bucket.reset_time);
  if (resetTime !== undefined) out.reset_time = resetTime;
  const resetIn = finiteNumber(bucket.reset_in_seconds);
  if (resetIn !== undefined) out.reset_in_seconds = resetIn;
  const disabled = booleanValue(bucket.disabled);
  if (disabled !== undefined) out.disabled = disabled;
  return nonEmptyObject(out);
}

const MAX_ANTIGRAVITY_BUCKETS = 64;
const SAFE_ANTIGRAVITY_BUCKET_KEY = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;

function sanitizeAntigravity(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of ['product', 'version', 'plan_tier', 'agent_state', 'cycle_mode'] as const) {
    const value = boundedString(raw[key]);
    if (value !== undefined) out[key] = value;
  }

  const quota = asPlainObject(raw.quota);
  if (quota) {
    const sanitizedQuota: Record<string, unknown> = {};
    let count = 0;
    for (const [bucketKey, value] of Object.entries(quota)) {
      if (count >= MAX_ANTIGRAVITY_BUCKETS) break;
      if (!SAFE_ANTIGRAVITY_BUCKET_KEY.test(bucketKey)
        || bucketKey === 'constructor' || bucketKey === 'prototype' || bucketKey === '__proto__') {
        continue;
      }
      const bucket = sanitizeAntigravityBucket(value);
      if (bucket) {
        sanitizedQuota[bucketKey] = bucket;
        count += 1;
      }
    }
    if (count > 0) out.quota = sanitizedQuota;
  }

  return out;
}

function sanitizeCodexWindow(value: unknown): Record<string, unknown> | undefined {
  const win = asPlainObject(value);
  if (!win) return undefined;
  const out: Record<string, unknown> = {};
  const used = finiteNumber(win.usedPercent);
  if (used !== undefined) out.usedPercent = used;
  const resets = resetValue(win.resetsAt);
  if (resets !== undefined) out.resetsAt = resets;
  const duration = finiteNumber(win.windowDurationMins);
  if (duration !== undefined) out.windowDurationMins = duration;
  return nonEmptyObject(out);
}

function sanitizeCodexCredits(value: unknown): Record<string, unknown> | undefined {
  const credits = asPlainObject(value);
  if (!credits) return undefined;
  const out: Record<string, unknown> = {};
  const hasCredits = booleanValue(credits.hasCredits);
  if (hasCredits !== undefined) out.hasCredits = hasCredits;
  const unlimited = booleanValue(credits.unlimited);
  if (unlimited !== undefined) out.unlimited = unlimited;
  const balance = boundedString(credits.balance) ?? finiteNumber(credits.balance);
  if (balance !== undefined) out.balance = balance;
  return nonEmptyObject(out);
}

function sanitizeCodex(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};

  const accountObj = asPlainObject(raw.account);
  const nestedAccount = asPlainObject(accountObj?.account);
  const accountPlanType = boundedString(nestedAccount?.planType ?? accountObj?.planType);
  if (accountPlanType !== undefined) {
    out.account = { planType: accountPlanType };
  }

  const rlContainer = asPlainObject(raw.rate_limits);
  if (rlContainer) {
    const byLimitId = asPlainObject(rlContainer.rateLimitsByLimitId);
    const bucket = asPlainObject(byLimitId?.codex)
      ?? asPlainObject(rlContainer.rateLimits)
      ?? rlContainer;

    const rateLimits: Record<string, unknown> = {};
    for (const key of ['limitId', 'limitName', 'planType', 'rateLimitReachedType'] as const) {
      const value = boundedString(bucket[key]);
      if (value !== undefined) rateLimits[key] = value;
    }
    const primary = sanitizeCodexWindow(bucket.primary);
    if (primary) rateLimits.primary = primary;
    const secondary = sanitizeCodexWindow(bucket.secondary);
    if (secondary) rateLimits.secondary = secondary;
    const credits = sanitizeCodexCredits(bucket.credits);
    if (credits) rateLimits.credits = credits;

    let rawLimitIds: string[] | undefined;
    if (Array.isArray(rlContainer.limit_ids)) {
      rawLimitIds = rlContainer.limit_ids
        .map(item => boundedString(item))
        .filter((item): item is string => item !== undefined)
        .slice(0, MAX_CODEX_LIMIT_IDS);
    } else if (byLimitId) {
      rawLimitIds = Object.keys(byLimitId)
        .map(key => boundedString(key))
        .filter((item): item is string => item !== undefined)
        .slice(0, MAX_CODEX_LIMIT_IDS);
    }
    if (rawLimitIds && rawLimitIds.length > 0) {
      rateLimits.limit_ids = rawLimitIds;
    }

    if (Object.keys(rateLimits).length > 0) {
      out.rate_limits = rateLimits;
    }
  }

  return out;
}

function parseInputPayload(rawPayload: unknown): Record<string, unknown> | null {
  if (rawPayload === null || rawPayload === undefined) return null;
  if (typeof rawPayload === 'string') {
    const trimmed = rawPayload.trim();
    if (!trimmed) return null;
    try {
      return asPlainObject(JSON.parse(trimmed));
    } catch {
      return null;
    }
  }
  return asPlainObject(rawPayload);
}

function normalizeTruncatedSentinel(
  parsed: Record<string, unknown>,
  provider: ProviderName,
): string | null {
  if (parsed._truncated !== true) return null;
  const origBytes = finiteNumber(parsed._original_bytes);
  if (origBytes === undefined || origBytes < 0) return null;
  return JSON.stringify({
    _truncated: true,
    _original_bytes: Math.trunc(origBytes),
    provider,
  });
}

export function sanitizeProviderQuotaRawPayload(
  provider: ProviderName,
  rawPayload: unknown,
  maxBytes: number = MAX_PROVIDER_QUOTA_RAW_PAYLOAD_BYTES,
): string | null {
  const parsed = parseInputPayload(rawPayload);
  if (!parsed) return null;

  const existingSentinel = normalizeTruncatedSentinel(parsed, provider);
  if (existingSentinel !== null) return existingSentinel;

  const sanitized = provider === 'claude'
    ? sanitizeClaude(parsed)
    : provider === 'antigravity'
      ? sanitizeAntigravity(parsed)
      : sanitizeCodex(parsed);

  if (Object.keys(sanitized).length === 0) return null;

  const serialized = JSON.stringify(sanitized);
  const bytes = Buffer.byteLength(serialized, 'utf8');
  if (bytes <= maxBytes) return serialized;

  return JSON.stringify({
    _truncated: true,
    _original_bytes: bytes,
    provider,
  });
}
