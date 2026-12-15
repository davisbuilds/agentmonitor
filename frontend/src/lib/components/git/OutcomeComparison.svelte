<script lang="ts">
  import { InfoTip } from '../ui';
  import { analytics } from '../../stores/analytics.svelte';
  import { formatCost, formatNumber } from '../../format';
  import { uncomparedWork } from '../../outcome-comparison';

  const AGENT_LABELS: Record<string, string> = {
    claude: 'Claude',
    codex: 'Codex',
    antigravity: 'Antigravity',
  };

  function agentLabel(agent: string): string {
    return AGENT_LABELS[agent] ?? (agent.slice(0, 1).toUpperCase() + agent.slice(1));
  }

  function percent(share: number | null): string {
    if (share === null) return '–';
    if (share > 0 && share < 0.005) return '<1%';
    return `${Math.round(share * 100)}%`;
  }

  function formatDiff(diff: number | null): string {
    if (diff === null) return '–';
    const sign = diff > 0 ? '+' : diff < 0 ? '−' : '';
    return `${sign}${formatCost(Math.abs(diff))}`;
  }

  function formatRatio(ratio: number | null): string {
    if (ratio === null) return '–';
    return `${ratio.toFixed(2)}×`;
  }

  const data = $derived(analytics.outcomeComparison);
  const selectedPair = $derived(analytics.outcomeComparisonPair);
  const uncompared = $derived(uncomparedWork(data));

  const pairOptions = $derived.by(() => {
    const observed = (data?.agents ?? []).map(entry => entry.agent);
    const seen = new Set<string>();
    const pairs: Array<[string, string]> = [];
    const add = (a: string, b: string) => {
      if (a === b) return;
      const key = `${a}:${b}`;
      if (seen.has(key)) return;
      seen.add(key);
      pairs.push([a, b]);
    };
    add(selectedPair[0], selectedPair[1]);
    if (observed.includes('claude') && observed.includes('codex')) add('claude', 'codex');
    if (observed.includes('claude') && observed.includes('antigravity')) add('claude', 'antigravity');
    if (observed.includes('codex') && observed.includes('antigravity')) add('codex', 'antigravity');
    for (let i = 0; i < observed.length; i += 1) {
      for (let j = i + 1; j < observed.length; j += 1) {
        add(observed[i], observed[j]);
      }
    }
    return pairs;
  });

  const baseLabel = $derived(agentLabel(data?.pair.baseline ?? selectedPair[0]));
  const compLabel = $derived(agentLabel(data?.pair.comparison ?? selectedPair[1]));
</script>

<div class="mt-6 border-t border-line pt-5" data-testid="outcome-comparison">
  <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
    <div class="flex items-center gap-1.5">
      <h4 class="text-meta font-medium text-text">Controlled agent comparison</h4>
      <InfoTip label="Controlled agent comparison" width="w-96">
        <p>Compares single-agent merged pull requests only inside matching (project, size bucket) cells where both agents have at least {data?.min_cell_prs ?? 3} merged PRs. Weighting matches project and size mix so one agent's larger or harder projects do not distort the headline.</p>
        <p class="mt-2">Pull requests with commits or PR opens from more than one agent are separated as mixed-agent PRs rather than split across single-agent medians. Non-overlapping and under-powered cells are listed separately.</p>
      </InfoTip>
    </div>

    {#if pairOptions.length > 1}
      <div class="flex flex-wrap items-center gap-1" role="group" aria-label="Comparison agent pair">
        {#each pairOptions as [a, b] (`${a}:${b}`)}
          {@const active = selectedPair[0] === a && selectedPair[1] === b}
          <button
            type="button"
            class={`rounded-sm border px-2 py-0.5 text-meta transition-colors ${
              active
                ? 'border-accent bg-accent/15 text-text'
                : 'border-line bg-surface text-text-muted hover:text-text'
            }`}
            aria-pressed={active}
            onclick={() => analytics.setOutcomeComparisonPair(a, b)}
          >
            {agentLabel(a)} vs {agentLabel(b)}
          </button>
        {/each}
      </div>
    {/if}
  </div>

  {#if analytics.loading.outcomeComparison && !data}
    <div class="py-4 text-meta text-text-muted">Loading controlled agent comparison…</div>
  {:else if analytics.errors.outcomeComparison}
    <div class="py-4 text-meta text-danger">{analytics.errors.outcomeComparison}</div>
  {:else if !data || data.agents.length < 2}
    <p class="text-meta text-text-muted" data-testid="outcome-comparison-empty">
      Need single-agent merged pull requests from at least two agents in this range to compare.
    </p>
  {:else if data.summary.status === 'insufficient_overlap'}
    <div class="rounded-sm border border-line/70 bg-surface-2/60 px-3 py-2.5 text-meta text-text-muted" data-testid="outcome-comparison-insufficient">
      <p class="text-text">{data.summary.reason ?? 'Insufficient overlap in matching project and size cells.'}</p>
      <p class="mt-1">
        {#each data.agents as entry, idx (entry.agent)}
          {idx > 0 ? ' · ' : ''}{agentLabel(entry.agent)}: <span class="tabular font-mono text-text">{formatNumber(entry.prs)}</span> PRs
        {/each}
        {#if data.mixed_agent.prs > 0}
          · Mixed-agent: <span class="tabular font-mono text-text">{formatNumber(data.mixed_agent.prs)}</span>
        {/if}
      </p>
    </div>
  {:else}
    <div class="mb-3 flex flex-wrap items-baseline gap-x-8 gap-y-2 text-meta text-text-muted" role="group" aria-label="Controlled agent comparison headlines">
      <span>
        <span class="tabular font-mono text-h2 text-text">{formatCost(data.summary.controlled.weighted_baseline_median_usd)}</span>
        {baseLabel} vs
        <span class="tabular font-mono text-h2 text-text">{formatCost(data.summary.controlled.weighted_comparison_median_usd)}</span>
        {compLabel}
        <span class="tabular font-mono text-text">({formatRatio(data.summary.controlled.weighted_ratio)}, {formatDiff(data.summary.controlled.weighted_diff_usd)})</span>
      </span>
      <span>
        <span class="tabular font-mono text-text">{data.summary.comparable_cells}</span>
        matched cell{data.summary.comparable_cells === 1 ? '' : 's'}
        · <span class="tabular font-mono text-text">{percent(data.summary.coverage.comparable_share_of_pair_prs)}</span>
        of pair PRs
        (<span class="tabular font-mono">{data.summary.comparable_prs.baseline}</span> {baseLabel},
        <span class="tabular font-mono">{data.summary.comparable_prs.comparison}</span> {compLabel})
      </span>
    </div>

    <p class="mb-3 text-meta text-text-muted">
      Overlap-weighted:
      <span class="tabular font-mono text-text">{formatRatio(data.summary.controlled.overlap_weighted_ratio)}</span>
      ({formatDiff(data.summary.controlled.overlap_weighted_diff_usd)})
      {#if data.summary.raw_uncontrolled.baseline_median_usd !== null && data.summary.raw_uncontrolled.comparison_median_usd !== null}
        · Raw uncontrolled:
        <span class="tabular font-mono text-text">{formatCost(data.summary.raw_uncontrolled.baseline_median_usd)}</span>
        vs
        <span class="tabular font-mono text-text">{formatCost(data.summary.raw_uncontrolled.comparison_median_usd)}</span>
        ({formatRatio(data.summary.raw_uncontrolled.ratio)})
      {/if}
      {#if data.mixed_agent.prs > 0}
        · <span class="tabular font-mono text-text">{data.mixed_agent.prs}</span> mixed-agent PR{data.mixed_agent.prs === 1 ? '' : 's'}
        ({formatCost(data.mixed_agent.median_usd)} median) separated
      {/if}
    </p>

    <div class="overflow-x-auto">
      <table class="w-full text-meta" aria-label="Comparable project and size cells">
        <thead>
          <tr class="border-b border-line text-left text-text-muted">
            <th class="py-1.5 pr-3 font-medium">Project</th>
            <th class="py-1.5 pr-3 font-medium">Size</th>
            <th class="py-1.5 px-2 text-right font-medium">{baseLabel}</th>
            <th class="py-1.5 px-2 text-right font-medium">{compLabel}</th>
            <th class="py-1.5 px-2 text-right font-medium">Diff</th>
            <th class="py-1.5 pl-2 text-right font-medium">Ratio</th>
          </tr>
        </thead>
        <tbody>
          {#each data.comparable_cells as cell (`${cell.project}:${cell.size_bucket}`)}
            <tr class="border-b border-line/50">
              <td class="max-w-[14rem] truncate py-1.5 pr-3 text-text" title={cell.project}>{cell.project}</td>
              <td class="whitespace-nowrap py-1.5 pr-3 text-text-muted">{cell.size_bucket}</td>
              <td class="tabular whitespace-nowrap py-1.5 px-2 text-right font-mono text-text">
                {formatCost(cell.baseline.median_usd)} <span class="text-text-muted">({cell.baseline.prs})</span>
              </td>
              <td class="tabular whitespace-nowrap py-1.5 px-2 text-right font-mono text-text">
                {formatCost(cell.comparison.median_usd)} <span class="text-text-muted">({cell.comparison.prs})</span>
              </td>
              <td class="tabular whitespace-nowrap py-1.5 px-2 text-right font-mono text-text-muted">
                {formatDiff(cell.median_diff_usd)}
              </td>
              <td class="tabular whitespace-nowrap py-1.5 pl-2 text-right font-mono text-text">
                {formatRatio(cell.median_ratio)}
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {/if}

  {#if data && uncompared}
    <details class="mt-2.5 text-meta text-text-muted" data-testid="outcome-comparison-uncompared">
      <summary class="cursor-pointer">
        Uncompared cells ({uncompared.belowThreshold} below {data.min_cell_prs} PRs, {uncompared.singleAgentOnly} single-agent only{#if uncompared.unknownSize > 0}, {uncompared.unknownSize} unknown size{/if})
      </summary>
      {#if data.insufficient_cells.length > 0}
        <table class="mt-2 w-full text-meta">
          <thead>
            <tr class="border-b border-line text-left text-text-muted">
              <th class="py-1 pr-3 font-medium">Below-threshold cell</th>
              <th class="py-1 pr-3 font-medium">Size</th>
              <th class="py-1 px-2 text-right font-medium">{baseLabel}</th>
              <th class="py-1 pl-2 text-right font-medium">{compLabel}</th>
            </tr>
          </thead>
          <tbody>
            {#each data.insufficient_cells as cell (`${cell.project}:${cell.size_bucket}`)}
              <tr class="border-b border-line/40">
                <td class="py-1 pr-3 text-text">{cell.project}</td>
                <td class="py-1 pr-3">{cell.size_bucket}</td>
                <td class="tabular py-1 px-2 text-right font-mono">{formatCost(cell.baseline.median_usd)} ({cell.baseline.prs})</td>
                <td class="tabular py-1 pl-2 text-right font-mono">{formatCost(cell.comparison.median_usd)} ({cell.comparison.prs})</td>
              </tr>
            {/each}
          </tbody>
        </table>
      {/if}
      {#if data.single_agent_cells.length > 0}
        <p class="mt-2 text-text-faint">
          {data.single_agent_cells.length} project/size cell{data.single_agent_cells.length === 1 ? ' has' : 's have'} PRs from only one of {baseLabel} or {compLabel}.
        </p>
      {/if}
    </details>
  {/if}
</div>
