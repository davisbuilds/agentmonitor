import type { QuotaMonitorBucket, QuotaMonitorData, QuotaMonitorWindow } from './api/client';

export interface QuotaPillEntry {
  provider: QuotaMonitorData['provider'];
  label: string;
  /** What is left of the provider's tightest window, 0-100. */
  remainingPercent: number;
  tone: 'ok' | 'warn' | 'danger';
  /** The reading is stale according to the server. */
  stale: boolean;
}

const PROVIDER_LABELS: Record<QuotaMonitorData['provider'], string> = {
  claude: 'Claude',
  codex: 'Codex',
  antigravity: 'Antigravity',
};

export function quotaProviderLabel(row: QuotaMonitorData): string {
  return PROVIDER_LABELS[row.provider];
}

export function quotaBuckets(row: QuotaMonitorData): QuotaMonitorBucket[] {
  if (row.buckets !== undefined) return row.buckets;
  return [row.primary, row.secondary].flatMap((window, index) => window ? [{
    ...window, id: String(index), label: null, remaining_amount: null, disabled: false,
    observed_at: row.windows_observed_at ?? row.updated_at ?? '',
  }] : []);
}

export function quotaWindows(row: QuotaMonitorData): QuotaMonitorWindow[] {
  return quotaBuckets(row).flatMap(bucket => !bucket.disabled && bucket.used_percent !== null && bucket.remaining_percent !== null
    ? [{ used_percent: bucket.used_percent, remaining_percent: bucket.remaining_percent,
        resets_at: bucket.resets_at, window_minutes: bucket.window_minutes }]
    : []);
}

/**
 * Whether a snapshot's windows are worth showing: an available reading, or the
 * last good one kept through a failed refresh (shown as stale).
 */
export function quotaShowsWindows(row: QuotaMonitorData): boolean {
  return (row.status === 'available' || (row.status === 'error' && row.stale === true))
    && quotaBuckets(row).length > 0;
}

/**
 * The error of a refresh that failed after an available reading was taken: another
 * collector for the same provider failed, and the reading itself is still current.
 */
export function quotaRefreshFailure(row: QuotaMonitorData): { message: string; tried_at: string } | null {
  if (row.status !== 'available' || !row.error_message || !row.updated_at || !row.windows_observed_at) return null;
  return Date.parse(row.updated_at) > Date.parse(row.windows_observed_at)
    ? { message: row.error_message, tried_at: row.updated_at } : null;
}

/** The popover's footer: when the reading was taken, or when a failed refresh was last tried. */
export function quotaUpdatedLine(row: QuotaMonitorData): { label: 'updated' | 'last tried'; at: string } | null {
  if (!row.updated_at) return null;
  if (row.status === 'error' && row.stale) return { label: 'last tried', at: row.updated_at };
  if (quotaRefreshFailure(row)) return { label: 'updated', at: row.windows_observed_at! };
  return { label: 'updated', at: row.updated_at };
}

/**
 * One entry per provider with a usable snapshot, for the header pill: the
 * provider's name and what is left of its most-used window.
 */
export function quotaPillEntries(rows: QuotaMonitorData[]): QuotaPillEntry[] {
  const entries: QuotaPillEntry[] = [];
  for (const row of rows) {
    if (!quotaShowsWindows(row)) continue;
    const windows = quotaWindows(row);
    if (!windows.length) continue;
    const worst = windows.reduce((a, b) => (b.used_percent > a.used_percent ? b : a));
    entries.push({
      provider: row.provider,
      label: quotaProviderLabel(row),
      remainingPercent: Math.round(worst.remaining_percent),
      tone: worst.used_percent >= 85 ? 'danger' : worst.used_percent >= 60 ? 'warn' : 'ok',
      stale: row.stale === true,
    });
  }
  return entries;
}

/** The pill's accessible name, e.g. "Quota left: Claude 75%, Codex 98%". */
export function quotaPillLabel(entries: QuotaPillEntry[]): string {
  if (entries.length === 0) return 'Provider quota';
  return `Quota left: ${entries.map(e => `${e.label} ${e.remainingPercent}%${e.stale ? ' (stale)' : ''}`).join(', ')}`;
}

/**
 * Concise display label for a quota bucket, normalizing verbose Antigravity
 * window names into the same `5h` / `1w` shorthand Claude and Codex use.
 */
export function quotaBucketLabel(bucket: QuotaMonitorBucket): string {
  if (bucket.label) {
    return bucket.label
      .replace(/^Gemini Models\b/i, 'Gemini')
      .replace(/^Claude and GPT models\b/i, 'Claude / GPT')
      .replace(/\s*·\s*Five Hour Limit Remaining$/i, ' · 5h')
      .replace(/\s*·\s*Weekly Limit Remaining$/i, ' · 1w');
  }
  const minutes = bucket.window_minutes ?? 0;
  if (!minutes) return bucket.id;
  if (minutes === 300) return '5h';
  if (minutes === 10080) return '1w';
  if (minutes >= 1440 && minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes >= 60 && minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}
