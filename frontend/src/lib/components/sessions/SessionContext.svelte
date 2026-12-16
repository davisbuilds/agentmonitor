<script lang="ts" module>
  let open = $state(true);
</script>

<script lang="ts">
  import type { FrictionSignal, SessionContextSeries } from '../../api/client';
  import { formatNumber } from '../../format';
  import { frictionLabel } from '../../friction-signals';
  import { sessionContextChart } from '../../session-context';
  import { DailyBarChart } from '../ui/chart';

  interface Props {
    series: SessionContextSeries;
    signals: FrictionSignal[];
    onselect: (ordinal: number) => void;
  }

  let { series, signals, onselect }: Props = $props();

  const chart = $derived(sessionContextChart(series, signals, 'var(--color-text-faint)', frictionLabel, formatNumber));
</script>

{#if chart}
  <details class="border-b border-line px-4 py-2 sm:px-6" bind:open data-testid="session-context">
    <summary class="cursor-pointer select-none text-meta text-text-muted">
      <span class="text-text">Context</span>
      <span class="tabular ml-1 font-mono" data-testid="session-context-summary">{chart.summary}</span>
    </summary>
    <DailyBarChart
      class="mt-2"
      days={chart.bars}
      label={(bar) => chart.labels.get(bar.date) ?? ''}
      formatTick={(value) => formatNumber(value).replace('.0', '')}
      formatDate={(key) => `#${Number(key) + 1}`}
      markers={chart.markers}
      plotClass="h-16"
      axisClass="w-10"
      onSelect={(key) => { const ordinal = chart.ordinals.get(key); if (ordinal !== undefined) onselect(ordinal); }}
    />
    <p class="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-meta text-text-faint">
      <span>Prompt tokens per request, in order. A bar opens the transcript there.</span>
      {#if chart.hasCompaction}
        <span class="flex items-center gap-1.5 text-text-muted">
          <span class="block h-[7px] w-[7px] rounded-[1px] bg-text-muted" aria-hidden="true"></span>
          Compaction
        </span>
      {/if}
      {#if chart.hasFriction}
        <span class="flex items-center gap-1.5 text-text-muted">
          <span class="block h-[7px] w-[7px] rotate-45 rounded-[1px] bg-text-muted" aria-hidden="true"></span>
          Friction
        </span>
      {/if}
    </p>
  </details>
{/if}
