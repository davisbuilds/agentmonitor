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
