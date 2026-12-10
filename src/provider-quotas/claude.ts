import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { upsertProviderQuotaSnapshot, type ProviderQuotaSnapshotInput } from '../db/queries.js';

interface ClaudeQuotaTestOptions {
  securityPath: string;
  baseUrl: string;
  timeoutMs?: number;
}

const readSecurity = promisify(execFile);
const CLAUDE_PLANS = new Set(['pro', 'max', 'team', 'enterprise']);

async function readAccessToken(securityPath: string, timeout: number): Promise<string | null> {
  const { stdout } = await readSecurity(securityPath, [
    'find-generic-password', '-s', 'Claude Code-credentials', '-w',
  ], { timeout, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 });
  const credentials = JSON.parse(stdout)?.claudeAiOauth as {
    accessToken?: unknown;
    expiresAt?: unknown;
    subscriptionType?: unknown;
  } | undefined;
  if (!credentials
      || typeof credentials.accessToken !== 'string' || !credentials.accessToken.trim()
      || typeof credentials.expiresAt !== 'number' || !Number.isFinite(credentials.expiresAt)
      || credentials.expiresAt <= Date.now()
      || typeof credentials.subscriptionType !== 'string' || !CLAUDE_PLANS.has(credentials.subscriptionType)) {
    return null;
  }
  return credentials.accessToken;
}

function quotaWindow(window: unknown, minutes: number): ProviderQuotaSnapshotInput['primary'] {
  if (!window || typeof window !== 'object') return null;
  const { utilization, resets_at } = window as { utilization?: unknown; resets_at?: unknown };
  if (typeof utilization !== 'number' || !Number.isFinite(utilization) || utilization < 0 || utilization > 100) {
    return null;
  }
  const resetTime = typeof resets_at === 'string' ? Date.parse(resets_at) : NaN;
  return {
    used_percent: utilization,
    resets_at: Number.isFinite(resetTime) ? new Date(resetTime).toISOString() : null,
    window_minutes: minutes,
  };
}

async function fetchClaudeQuotaSnapshot(options?: ClaudeQuotaTestOptions): Promise<ProviderQuotaSnapshotInput> {
  const base: ProviderQuotaSnapshotInput = {
    provider: 'claude', agent_type: 'claude_code', source: 'claude-oauth-usage', updated_at: new Date().toISOString(),
  };
  try {
    const token = await readAccessToken(options?.securityPath ?? '/usr/bin/security', options?.timeoutMs ?? 5_000);
    if (!token) return { ...base, status: 'error', error_message: 'Claude subscription credentials are unavailable or expired.' };

    const endpoint = new URL('/api/oauth/usage', options?.baseUrl ?? 'https://api.anthropic.com');
    const response = await fetch(endpoint, {
      headers: {
        Authorization: `Bearer ${token}`,
        'anthropic-beta': 'oauth-2025-04-20',
        'Content-Type': 'application/json',
        'User-Agent': 'claude-code/2.1.330',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(options?.timeoutMs ?? 10_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { ...base, status: 'error', error_message: 'Claude quota request failed.' };
    }

    const usage = await response.json() as { five_hour?: unknown; seven_day?: unknown } | null;
    const primary = quotaWindow(usage?.five_hour, 300);
    const secondary = quotaWindow(usage?.seven_day, 10080);
    if (!primary && !secondary) return { ...base, status: 'error', error_message: 'Claude returned an invalid quota response.' };

    return {
      ...base,
      status: 'available',
      primary,
      secondary,
    };
  } catch {
    // WHY: Errors from the subprocess and HTTP client can contain credential material.
    return { ...base, status: 'error', error_message: 'Could not read Claude quotas. Check subscription sign-in in the service context.' };
  }
}

export async function pollClaudeQuotaSnapshot(options?: ClaudeQuotaTestOptions): Promise<void> {
  const snapshot = await fetchClaudeQuotaSnapshot(options);
  upsertProviderQuotaSnapshot(snapshot, { onlyIfNewer: true });
}
