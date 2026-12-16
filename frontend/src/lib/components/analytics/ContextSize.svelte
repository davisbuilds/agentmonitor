<script lang="ts">
  import { analytics } from '../../stores/analytics.svelte';
  import { agentName, formatNumber } from '../../format';
  import { InfoTip } from '../ui';
  import { DailyBarChart, type DailyBar } from '../ui/chart';
  import { changeMarkerDays } from '../../change-markers';
  import { agentChangeMarkers, contextCountsLabel, contextSizeRows, type ContextSizeRow } from '../../context-size';
  import ChangeMarkerLegend from './ChangeMarkerLegend.svelte';

  const agentColor: Record<string, string> = {
    claude: 'var(--color-claude)',
    codex: 'var(--color-codex)',
    antigravity: 'var(--color-antigravity)',
  };

  // WHY: Start-up keeps one colour in the bars and the daily chart, and the growth above it is the
  // stronger step of the same hue, so the pair reads as one size split in two.
  const startupColor = 'color-mix(in oklch, var(--color-accent) 48%, var(--color-surface-2))';
  const grownColor = 'var(--color-accent)';
  const aboveScaleColor = 'var(--color-text-faint)';

  const rows = $derived(contextSizeRows(analytics.context, startupColor, aboveScaleColor));
  const minRequests = $derived(analytics.context?.min_requests ?? 0);
  const instructions = $derived(analytics.project !== '');

  const formatTick = (value: number) => formatNumber(value).replace('.0', '');

  function dayLabel(item: ContextSizeRow) {
    const sessionsByDate = new Map(item.row.daily.map(day => [day.date, day.sessions]));
    return (day: DailyBar): string => {
      const startup = item.startupByDate.get(day.date);
      if (startup === undefined) return `${day.date}: no measured session started`;
      const sessions = sessionsByDate.get(day.date) ?? 0;
      const above = day.segments[0]?.key === 'above' ? ', above this chart\'s scale' : '';
      return `${day.date}: ${formatNumber(startup)} tokens at start-up${above}, median of ${sessions} session${sessions === 1 ? '' : 's'}`;
    };
  }
</script>

<section class="rounded-lg border border-line bg-surface p-4" aria-labelledby="context-size-heading">
  <div class="mb-3 flex items-center gap-1.5">
    <h3 id="context-size-heading" class="text-h3">Context Size</h3>
    <InfoTip label="Context Size">
      <p>How much sessions you started held in context, in the prompt tokens each agent reported per request. Start-up is a session's first request: the system prompt, tool definitions, instructions, memory and skill list, before any work. Peak is its largest request.</p>
      <p>Figures are medians over sessions with {minRequests} or more requests. Subagents and Codex app jobs are left out. A session continued under a new id starts at the size it inherited. Sessions known only from telemetry record no request sizes and are counted apart. Each agent has its own prompt and context window, so they are never pooled.</p>
    </InfoTip>
  </div>

  {#if analytics.loading.context && !analytics.context}
    <div class="py-12 text-center text-meta text-text-muted">Loading context sizes…</div>
  {:else if analytics.errors.context}
    <div class="py-12 text-center text-meta text-danger">{analytics.errors.context}</div>
  {:else if rows.length === 0}
    <div class="py-12 text-center text-meta text-text-muted">No sessions in the selected range.</div>
  {:else}
    <div class="space-y-5">
      {#each rows as item (item.row.agent)}
        {@const row = item.row}
        <div data-testid={`context-size-${row.agent}`}>
          <div class="flex items-baseline justify-between gap-3">
            <div class="flex items-center gap-2">
              <span class="h-2 w-2 rounded-full" style={`background:${agentColor[row.agent] ?? 'var(--color-accent)'}`} aria-hidden="true"></span>
              <span class="text-body font-medium text-text">{agentName(row.agent)}</span>
            </div>
            <span class="text-meta text-text-muted">{contextCountsLabel(row, minRequests)}</span>
          </div>

          {#if row.startup_tokens && row.peak_tokens && item.startupPct !== null && item.peakPct !== null}
            <dl class="mt-2 grid grid-cols-[auto_1fr_auto] items-center gap-x-3 gap-y-1.5 text-meta">
              <dt class="text-text-muted">Start-up</dt>
              <dd class="flex h-2 overflow-hidden rounded-sm bg-surface-2" aria-hidden="true">
                <span class="rounded-r-sm" style={`width:max(${item.startupPct}%, 2px);background:${startupColor}`}></span>
              </dd>
              <dd class="tabular text-right font-mono text-text" data-testid={`context-size-${row.agent}-startup`}>{formatNumber(row.startup_tokens.median)}</dd>

              <dt class="text-text-muted">Peak</dt>
              <dd class="flex h-2 gap-[2px] overflow-hidden rounded-sm bg-surface-2" aria-hidden="true">
                <span style={`width:max(${Math.min(item.startupPct, item.peakPct)}%, 2px);background:${startupColor}`}></span>
                {#if item.peakPct > item.startupPct}
                  <span class="rounded-r-sm" style={`width:${item.peakPct - item.startupPct}%;background:${grownColor}`}></span>
                {/if}
              </dd>
              <dd class="tabular text-right font-mono text-text" data-testid={`context-size-${row.agent}-peak`}>{formatNumber(row.peak_tokens.median)}</dd>
            </dl>

            <p class="mt-2 text-meta text-text-muted">
              {#if item.startupShare !== null}
                Start-up is <span class="tabular font-mono text-text">{Math.round(item.startupShare * 100)}%</span> of the median peak.
              {/if}
              {#if row.peak_tokens.p75 > row.peak_tokens.p25}
                Half of sessions peak between {formatNumber(row.peak_tokens.p25)} and {formatNumber(row.peak_tokens.p75)}.
              {/if}
            </p>

            {#if item.hasTrend}
              <div class="mt-3">
                <div class="mb-1 text-meta text-text-faint">Start-up by day</div>
                <DailyBarChart
                  days={item.days}
                  label={dayLabel(item)}
                  markers={changeMarkerDays(agentChangeMarkers(analytics.changeMarkers?.markers, row.agent), { instructions })}
                  {formatTick}
                  plotClass="h-16"
                  axisClass="w-10"
                  onSelect={(date) => analytics.drillDownToDay(date)}
                />
                {#if item.daysAboveScale > 0}
                  <p class="mt-1 flex items-center gap-1.5 text-meta text-text-faint">
                    <span class="h-2 w-2 rounded-[2px]" style={`background:${aboveScaleColor}`} aria-hidden="true"></span>
                    {item.daysAboveScale} day{item.daysAboveScale === 1 ? '' : 's'} above the scale, drawn at its top
                  </p>
                {/if}
              </div>
            {/if}

            {#if row.largest.length > 0}
              <ul class="mt-3 space-y-1">
                {#each row.largest as session (session.id)}
                  <li class="flex items-baseline justify-between gap-3 text-meta">
                    <button class="min-w-0 truncate text-left text-text hover:text-accent focus-visible:text-accent" onclick={() => analytics.openSession(session.id)}>
                      {session.title ?? session.id}
                    </button>
                    <span class="shrink-0 tabular font-mono text-text-faint">{formatNumber(session.startup_tokens)} → {formatNumber(session.peak_tokens)}</span>
                  </li>
                {/each}
              </ul>
            {/if}
          {/if}
        </div>
      {/each}
    </div>
    <ChangeMarkerLegend />
  {/if}
</section>
