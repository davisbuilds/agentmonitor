import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ProviderQuotaBucketInput, ProviderQuotaSnapshotInput } from '../db/queries.js';

export interface FetchAntigravityQuotaOptions {
  command?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

const runFile = promisify(execFile);

const ANTIGRAVITY_BUCKET_LABELS = new Map<string, string>([
  ['gemini-5h', 'Gemini Models · Five Hour Limit Remaining'],
  ['gemini-weekly', 'Gemini Models · Weekly Limit Remaining'],
  ['3p-5h', 'Claude and GPT models · Five Hour Limit Remaining'],
  ['3p-weekly', 'Claude and GPT models · Weekly Limit Remaining'],
]);

export function antigravityBucketLabel(id: string): string {
  return ANTIGRAVITY_BUCKET_LABELS.get(id) ?? id;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function label(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 160) : null;
}

function parseBuckets(payload: unknown): ProviderQuotaBucketInput[] | null {
  const envelope = record(payload);
  const command = record(envelope?.command);
  const groups = record(command?.data)?.groups;
  if (envelope?.status !== 'SUCCESS' || command?.name !== 'usage' || !Array.isArray(groups) || groups.length > 32) return null;
  const buckets: ProviderQuotaBucketInput[] = [];
  const ids = new Set<string>();
  for (const value of groups) {
    const group = record(value);
    if (!Array.isArray(group?.buckets) || group.buckets.length > 64) return null;
    for (const value of group.buckets) {
      const bucket = record(value);
      const id = bucket?.id;
      if (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(id)) continue;
      if (ids.has(id)) return null;
      ids.add(id);
      const fraction = bucket?.remaining_fraction;
      const amount = bucket?.remaining_amount;
      const hasFraction = typeof fraction === 'number' && Number.isFinite(fraction) && fraction >= 0 && fraction <= 1;
      const hasAmount = typeof amount === 'number' && Number.isFinite(amount) && amount >= 0 && amount <= Number.MAX_SAFE_INTEGER;
      const disabled = bucket?.disabled === true;
      if ((!hasFraction && !hasAmount && !disabled)
        || (fraction !== undefined && !hasFraction) || (amount !== undefined && !hasAmount)) continue;
      const reset = bucket?.reset_time;
      const parsedReset = typeof reset === 'string' ? Date.parse(reset) : NaN;
      if (reset !== undefined && reset !== null && (typeof reset !== 'string' || !Number.isFinite(parsedReset))) continue;
      buckets.push({
        id,
        label: [label(group.name), label(bucket?.name)].filter(Boolean).join(' · ').slice(0, 256) || antigravityBucketLabel(id),
        used_percent: hasFraction ? Number(((1 - fraction) * 100).toFixed(2)) : null,
        remaining_amount: hasAmount ? amount : null,
        resets_at: typeof reset === 'string' && parsedReset > 0 ? new Date(parsedReset).toISOString() : null,
        window_minutes: bucket?.window === '5h' ? 300 : bucket?.window === 'weekly' ? 10080 : null,
        disabled,
      });
      if (buckets.length > 64) return null;
    }
  }
  return buckets.length ? buckets : null;
}

export const MIN_ANTIGRAVITY_QUOTA_CLI_VERSION = '1.5.22';

export function isSupportedAntigravityCliVersion(version: string): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  return major > 1 || (major === 1 && (minor > 5 || (minor === 5 && patch >= 22)));
}

function legacyWindows(buckets: ProviderQuotaBucketInput[]): Pick<ProviderQuotaSnapshotInput, 'primary' | 'secondary'> {
  const enabled = (id: string) => buckets.find(bucket => bucket.id === id && !bucket.disabled && bucket.used_percent != null);
  const prefix = enabled('gemini-5h') || enabled('gemini-weekly') ? 'gemini' : '3p';
  const window = (id: string, minutes: number): ProviderQuotaSnapshotInput['primary'] => {
    const bucket = enabled(id);
    return bucket ? { used_percent: bucket.used_percent, resets_at: bucket.resets_at, window_minutes: minutes } : null;
  };
  return { primary: window(`${prefix}-5h`, 300), secondary: window(`${prefix}-weekly`, 10080) };
}

export async function fetchAntigravityQuotaSnapshot(
  options: FetchAntigravityQuotaOptions = {},
): Promise<ProviderQuotaSnapshotInput> {
  const startedAt = Date.now();
  const timeoutMs = options.timeoutMs ?? 10_000;
  const base: ProviderQuotaSnapshotInput = {
    provider: 'antigravity', agent_type: 'antigravity', source: 'antigravity-cli-usage',
    updated_at: new Date(startedAt).toISOString(),
  };
  const run = async (args: string[]): Promise<string> => {
    options.signal?.throwIfAborted();
    const pending = runFile(options.command ?? 'agy', args, {
      timeout: Math.max(1, timeoutMs - (Date.now() - startedAt)),
      killSignal: 'SIGKILL', maxBuffer: 64 * 1024, encoding: 'utf8',
      env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
    });
    const abort = () => { pending.child.kill('SIGKILL'); };
    options.signal?.addEventListener('abort', abort, { once: true });
    pending.child.stdin?.end();
    try {
      return (await pending).stdout;
    } finally {
      options.signal?.removeEventListener('abort', abort);
    }
  };
  try {
    const version = (await run(['--version'])).trim();
    if (!isSupportedAntigravityCliVersion(version)) {
      return {
        ...base,
        status: 'error',
        error_message: `Antigravity quota polling requires agy ${MIN_ANTIGRAVITY_QUOTA_CLI_VERSION} or later.`,
      };
    }
    base.source_version = version;
    const payload: unknown = JSON.parse(await run(['usage', '--json']));
    const buckets = parseBuckets(payload);
    if (!buckets) return { ...base, status: 'error', error_message: 'Antigravity returned an invalid quota response.' };
    return { ...base, status: 'available', buckets, ...legacyWindows(buckets) };
  } catch (error) {
    const code = record(error)?.code;
    return {
      ...base, status: 'error',
      error_message: code === 'ENOENT'
        ? 'Antigravity CLI is not installed or is unavailable on PATH.'
        : options.signal?.aborted
          ? 'Antigravity quota polling was cancelled.'
          : 'Could not read Antigravity quotas. Check the CLI version and sign-in in the service context.',
    };
  }
}
