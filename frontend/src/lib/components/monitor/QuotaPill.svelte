<script lang="ts">
  import { getQuotaMonitor } from '../../stores/monitor.svelte';
  import type { QuotaMonitorBucket, QuotaMonitorData } from '../../api/client';
  import { parseTimestamp, timeAgo } from '../../format';
  import { Popover, Bar } from '../ui';
  import AgentIcon from '../shared/AgentIcon.svelte';
  import { quotaPillEntries, quotaPillLabel, quotaProviderLabel as providerLabel, quotaRefreshFailure, quotaShowsWindows, quotaUpdatedLine, quotaBuckets as buckets } from '../../quota-pill';

  const rows = $derived(getQuotaMonitor());
  const entries = $derived(quotaPillEntries(rows));
  const toneDot = { ok: 'bg-ok', warn: 'bg-warn', danger: 'bg-danger' } as const;

  function windowLabel(window: QuotaMonitorBucket): string {
    if (window.label) return window.label;
    const minutes = window.window_minutes ?? 0;
    if (!minutes) return window.id;
    if (minutes === 300) return '5h';
    if (minutes === 10080) return '1w';
    if (minutes >= 1440 && minutes % 1440 === 0) return `${minutes / 1440}d`;
    if (minutes >= 60 && minutes % 60 === 0) return `${minutes / 60}h`;
    return `${minutes}m`;
  }

  function resetLabel(value: string | null): string {
    if (!value) return 'reset unavailable';
    const resetAt = parseTimestamp(value);
    const msRemaining = resetAt.getTime() - Date.now();
    if (msRemaining <= 0) return 'reset passed';
    if (msRemaining < 60 * 60 * 1000) return `resets in ${Math.ceil(msRemaining / 60000)}m`;
    if (msRemaining < 24 * 60 * 60 * 1000) return `resets ${resetAt.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }).toLowerCase()}`;
    return `resets ${resetAt.toLocaleDateString([], { month: 'short', day: 'numeric' })}`;
  }

  function unavailableCopy(row: QuotaMonitorData): string {
    if (row.status === 'error') return row.error_message || 'quota unavailable';
    return 'native quota unavailable';
  }

</script>

{#if rows.length > 0}
  <Popover align="right" width="w-80" label="Provider quota detail">
    {#snippet trigger({ toggle, open })}
      <button
        type="button"
        class="flex items-center gap-2 rounded-sm border border-line bg-surface px-2.5 py-1.5 text-meta text-text-muted transition-colors hover:border-line-strong hover:text-text"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={quotaPillLabel(entries)}
        onclick={toggle}
      >
        {#if entries.length > 0}
          {#each entries as entry (entry.provider)}
            <span class="flex items-center gap-1.5" title={entry.stale ? `${entry.label}. Last known reading (stale)` : entry.label}>
              <span class="h-1.5 w-1.5 rounded-full {entry.stale ? 'bg-line-strong' : toneDot[entry.tone]}"></span>
              <AgentIcon agent={entry.provider} />
              <span class="tabular font-mono {entry.stale ? 'text-text-muted' : 'text-text'}">{entry.remainingPercent}%</span>
            </span>
          {/each}
          <span class="text-text-faint">left</span>
        {:else}
          <span class="h-1.5 w-1.5 rounded-full bg-line-strong"></span>
          <span>Quota</span>
        {/if}
        <svg class="h-3 w-3 text-text-faint" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="m6 9 6 6 6-6" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </button>
    {/snippet}

    <div class="max-h-[70vh] space-y-3 overflow-y-auto">
      {#each rows as row (row.provider)}
        <div class="space-y-1.5">
          <div class="flex items-center justify-between">
            <h3 class="flex items-center" title={providerLabel(row)}>
              <AgentIcon agent={row.provider} />
              <span class="sr-only">{providerLabel(row)}</span>
            </h3>
            {#if row.plan_type}
              <span class="text-meta uppercase tracking-wide text-text-faint">{row.plan_type}</span>
            {/if}
          </div>

          {#if quotaShowsWindows(row)}
            {#if row.stale}
              <p class="text-meta text-warn">
                Stale{#if row.windows_observed_at}: read {timeAgo(row.windows_observed_at)}{/if}{#if row.status === 'error' && row.error_message}. Refresh failed: {row.error_message}{/if}
              </p>
            {/if}
            {@const failure = quotaRefreshFailure(row)}
            {#if failure}
              <p class="text-meta text-text-faint">Another refresh source failed {timeAgo(failure.tried_at)}: {failure.message}</p>
            {/if}
            {#each buckets(row) as bucket (bucket.id)}
              <div class="space-y-1 text-meta {row.stale ? 'opacity-60' : ''}">
                <div class="flex items-start justify-between gap-2">
                  <span class="min-w-0 break-words text-text-muted">{windowLabel(bucket)}</span>
                  {#if bucket.disabled}
                    <span class="text-text-faint">disabled</span>
                  {:else if bucket.remaining_percent !== null}
                    <span class="tabular shrink-0 font-mono text-text-muted">{Math.round(bucket.remaining_percent)}% left</span>
                  {:else if bucket.remaining_amount !== null}
                    <span class="tabular shrink-0 font-mono text-text-muted">{bucket.remaining_amount.toLocaleString()} left</span>
                  {:else}
                    <span class="text-text-faint">unavailable</span>
                  {/if}
                </div>
                {#if !bucket.disabled && bucket.used_percent !== null}
                  <Bar value={bucket.used_percent} tone="auto" />
                {/if}
                {#if !bucket.disabled}
                  <p class="text-right text-text-faint">{resetLabel(bucket.resets_at)}</p>
                {/if}
              </div>
            {/each}
          {:else}
            <p class="text-meta text-text-faint">{unavailableCopy(row)}</p>
          {/if}

          {#if quotaUpdatedLine(row)}
            {@const updated = quotaUpdatedLine(row)!}
            <p class="text-meta text-text-faint">{updated.label} {timeAgo(updated.at)}</p>
          {/if}
        </div>
      {/each}
    </div>
  </Popover>
{/if}
