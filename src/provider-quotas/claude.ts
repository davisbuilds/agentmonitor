import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';
import { upsertProviderQuotaSnapshot, type ProviderQuotaSnapshotInput } from '../db/queries.js';

interface ClaudeQuotaOptions {
  securityPath?: string;
  baseUrl?: string;
  timeoutMs?: number;
  signInFile?: string | null;
}

const readSecurity = promisify(execFile);
const CLAUDE_PLANS = new Set(['pro', 'max', 'team', 'enterprise']);
const ORGANIZATION_PLANS = new Map([
  ['claude_pro', 'pro'], ['claude_max', 'max'], ['claude_team', 'team'], ['claude_enterprise', 'enterprise'],
]);

const RATE_LIMIT_TIER = /^[a-z0-9]{1,12}(?:_[a-z0-9]{1,12}){0,5}$/;

function claudePlan(subscriptionType: string, rateLimitTier: unknown): string {
  if (typeof rateLimitTier !== 'string' || rateLimitTier.length > 48 || !RATE_LIMIT_TIER.test(rateLimitTier)) return subscriptionType;
  const tier = rateLimitTier.replace(/^(?:default_)?(?:claude_)?/, '');
  return tier === subscriptionType || tier.startsWith(`${subscriptionType}_`) ? tier : subscriptionType;
}

async function readSignIn(securityPath: string, timeout: number): Promise<{ token: string; plan: string } | null> {
  const { stdout } = await readSecurity(securityPath, [
    'find-generic-password', '-s', 'Claude Code-credentials', '-w',
  ], { timeout, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 });
  const credentials = JSON.parse(stdout)?.claudeAiOauth as {
    accessToken?: unknown;
    expiresAt?: unknown;
    subscriptionType?: unknown;
    rateLimitTier?: unknown;
  } | undefined;
  if (!credentials
      || typeof credentials.accessToken !== 'string' || !credentials.accessToken.trim()
      || typeof credentials.expiresAt !== 'number' || !Number.isFinite(credentials.expiresAt)
      || credentials.expiresAt <= Date.now()
      || typeof credentials.subscriptionType !== 'string' || !CLAUDE_PLANS.has(credentials.subscriptionType)) {
    return null;
  }
  return { token: credentials.accessToken, plan: claudePlan(credentials.subscriptionType, credentials.rateLimitTier) };
}

function quotaWindow(window: unknown, minutes: number): ProviderQuotaSnapshotInput['primary'] {
  if (!window || typeof window !== 'object') return null;
  const { utilization, resets_at } = window as { utilization?: unknown; resets_at?: unknown };
  if (typeof utilization !== 'number' || !Number.isFinite(utilization) || utilization < 0) return null;
  const resetTime = typeof resets_at === 'string' ? Date.parse(resets_at) : NaN;
  return {
    used_percent: Math.min(utilization, 100),
    resets_at: Number.isFinite(resetTime) ? new Date(resetTime).toISOString() : null,
    window_minutes: minutes,
  };
}

function oauthRequest(token: string, timeoutMs: number, init: { method?: string; body?: string; headers?: Record<string, string> } = {}): RequestInit {
  return {
    method: init.method,
    body: init.body,
    headers: {
      Authorization: `Bearer ${token}`,
      'anthropic-beta': 'oauth-2025-04-20',
      'Content-Type': 'application/json',
      'User-Agent': 'claude-code/2.1.330',
      ...init.headers,
    },
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  };
}

const TOKEN_FILE_MAX_BYTES = 64 * 1024;
const TOKEN_KEY = 'CLAUDE_CODE_OAUTH_TOKEN';
const TOKEN_VALUE = /^[\x21-\x7e]+$/;
const TOKEN_FILE_INVALID = `Claude token file must hold exactly one ${TOKEN_KEY}= record.`;

async function readTokenFile(file: string): Promise<{ token: string } | { error: string }> {
  let text: string;
  try {
    const handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || (stat.mode & 0o077) !== 0) {
        return { error: 'Claude token file must be a regular file with no group or other permissions.' };
      }
      if (stat.size > TOKEN_FILE_MAX_BYTES) return { error: TOKEN_FILE_INVALID };
      text = await handle.readFile('utf8');
    } finally {
      await handle.close();
    }
  } catch {
    return { error: 'Could not read the Claude token file.' };
  }
  let token: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const separator = line.indexOf('=');
    const value = line.slice(separator + 1);
    if (separator < 0 || line.slice(0, separator) !== TOKEN_KEY || token !== null
        || !TOKEN_VALUE.test(value) || /["'`]/.test(value)) {
      return { error: TOKEN_FILE_INVALID };
    }
    token = value;
  }
  return token === null ? { error: TOKEN_FILE_INVALID } : { token };
}

const PROBE_BODY = JSON.stringify({
  model: 'claude-haiku-5-5',
  max_tokens: 1,
  system: "You are Claude Code, Anthropic's official CLI for Claude.",
  messages: [{ role: 'user', content: 'hi' }],
});
const UTILIZATION = /^\d+(?:\.\d+)?$/;
const UNIX_SECONDS = /^\d{1,12}$/;

function headerWindow(headers: Headers, window: '5h' | '7d', minutes: number): ProviderQuotaSnapshotInput['primary'] {
  const utilization = headers.get(`anthropic-ratelimit-unified-${window}-utilization`)?.trim() ?? '';
  if (!UTILIZATION.test(utilization)) return null;
  const reset = headers.get(`anthropic-ratelimit-unified-${window}-reset`)?.trim() ?? '';
  return {
    used_percent: Math.min(Math.round(Number(utilization) * 1e8) / 1e6, 100),
    resets_at: UNIX_SECONDS.test(reset) ? new Date(Number(reset) * 1000).toISOString() : null,
    window_minutes: minutes,
  };
}

async function fetchHeaderQuota(
  signInFile: string,
  baseUrl: string,
  timeoutMs: number,
  base: ProviderQuotaSnapshotInput,
  fallbackPlan: string | null,
): Promise<ProviderQuotaSnapshotInput> {
  const read = await readTokenFile(signInFile);
  if ('error' in read) return { ...base, status: 'error', error_message: read.error };
  try {
    const response = await fetch(new URL('/v1/messages', baseUrl), oauthRequest(read.token, timeoutMs, {
      method: 'POST', body: PROBE_BODY, headers: { 'anthropic-version': '2023-06-01' },
    }));
    await response.body?.cancel();
    if (response.status !== 200 && response.status !== 429) {
      return { ...base, status: 'error', error_message: 'Claude rate-limit probe failed.' };
    }
    const primary = headerWindow(response.headers, '5h', 300);
    const secondary = headerWindow(response.headers, '7d', 10080);
    if (!primary && !secondary) return { ...base, status: 'error', error_message: 'Claude returned no rate-limit headers.' };
    return { ...base, status: 'available', plan_type: null, fallback_plan_type: fallbackPlan, primary, secondary };
  } catch {
    // WHY: Errors from the HTTP client can contain credential material.
    return { ...base, status: 'error', error_message: 'Could not read Claude rate-limit headers.' };
  }
}

async function fetchLivePlan(baseUrl: string, token: string, timeoutMs: number): Promise<string | null> {
  try {
    const response = await fetch(new URL('/api/oauth/profile', baseUrl), oauthRequest(token, timeoutMs));
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const organization = (await response.json() as { organization?: unknown } | null)?.organization;
    if (!organization || typeof organization !== 'object') return null;
    const { organization_type, rate_limit_tier } = organization as { organization_type?: unknown; rate_limit_tier?: unknown };
    const subscriptionType = typeof organization_type === 'string' ? ORGANIZATION_PLANS.get(organization_type) : undefined;
    return subscriptionType ? claudePlan(subscriptionType, rate_limit_tier) : null;
  } catch {
    return null;
  }
}

interface KeychainOutcome {
  snapshot: ProviderQuotaSnapshotInput;
  fallback: boolean;
  plan?: string;
}

const SIGN_IN_UNREADABLE = 'Could not read Claude quotas. Check subscription sign-in in the service context.';

async function fetchKeychainQuota(
  options: ClaudeQuotaOptions,
  baseUrl: string,
  timeoutMs: number,
  base: ProviderQuotaSnapshotInput,
): Promise<KeychainOutcome> {
  let signIn: Awaited<ReturnType<typeof readSignIn>>;
  try {
    signIn = await readSignIn(options.securityPath ?? '/usr/bin/security', options.timeoutMs ?? 5_000);
  } catch {
    // WHY: Errors from the subprocess can contain credential material.
    return { fallback: true, snapshot: { ...base, status: 'error', error_message: SIGN_IN_UNREADABLE } };
  }
  if (!signIn) {
    return { fallback: true, snapshot: { ...base, status: 'error', error_message: 'Claude subscription credentials are unavailable or expired.' } };
  }
  try {
    const response = await fetch(new URL('/api/oauth/usage', baseUrl), oauthRequest(signIn.token, timeoutMs));
    if (!response.ok) {
      await response.body?.cancel();
      return { fallback: true, plan: signIn.plan, snapshot: { ...base, status: 'error', error_message: 'Claude quota request failed.' } };
    }

    const usage = await response.json() as { five_hour?: unknown; seven_day?: unknown } | null;
    const primary = quotaWindow(usage?.five_hour, 300);
    const secondary = quotaWindow(usage?.seven_day, 10080);
    if (!primary && !secondary) {
      return { fallback: false, snapshot: { ...base, status: 'error', error_message: 'Claude returned an invalid quota response.' } };
    }

    return {
      fallback: false,
      snapshot: {
        ...base,
        status: 'available',
        plan_type: await fetchLivePlan(baseUrl, signIn.token, timeoutMs),
        fallback_plan_type: signIn.plan,
        primary,
        secondary,
      },
    };
  } catch {
    // WHY: Errors from the HTTP client can contain credential material.
    return { fallback: false, snapshot: { ...base, status: 'error', error_message: SIGN_IN_UNREADABLE } };
  }
}

async function fetchClaudeQuotaSnapshot(options: ClaudeQuotaOptions): Promise<ProviderQuotaSnapshotInput> {
  const base: ProviderQuotaSnapshotInput = {
    provider: 'claude', agent_type: 'claude_code', source: 'claude-oauth-usage', updated_at: new Date().toISOString(),
  };
  const baseUrl = options.baseUrl ?? 'https://api.anthropic.com';
  const timeoutMs = options.timeoutMs ?? 10_000;
  const keychain = await fetchKeychainQuota(options, baseUrl, timeoutMs, base);
  if (!keychain.fallback || !options.signInFile) return keychain.snapshot;

  const headers = await fetchHeaderQuota(options.signInFile, baseUrl, timeoutMs,
    { ...base, source: 'claude-ratelimit-headers' }, keychain.plan ?? null);
  return headers.status === 'available' ? headers : {
    ...headers,
    error_message: `${keychain.snapshot.error_message} The token-file fallback also failed: ${headers.error_message}`,
  };
}

export async function pollClaudeQuotaSnapshot(options: ClaudeQuotaOptions = {}): Promise<void> {
  const snapshot = await fetchClaudeQuotaSnapshot(options);
  upsertProviderQuotaSnapshot(snapshot, { onlyIfNewer: true });
}
