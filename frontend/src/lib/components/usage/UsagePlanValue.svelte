<script lang="ts">
  import { DisclosureGlyph, InfoTip } from '../ui';
  import { usage } from '../../stores/usage.svelte';
  import { formatDateRange } from '../../format';
  import {
    cycleDays,
    cycleEnding,
    cycleFigures,
    cycleNotes,
    formatPlanValue,
    planValueCost,
    planLabel,
    planValueEmptyState,
    planValueGroups,
    planValueStat,
    providerLabel,
    summaryDays,
    topModel,
    windowLabel,
  } from '../../plan-value';
  import type { UsagePlanValueCycle, UsagePlanValueSummary } from '../../api/client';

  const PROVIDER_DOTS: Record<string, string> = { claude: 'bg-claude', codex: 'bg-codex', antigravity: 'bg-antigravity' };

  const report = $derived(usage.planValue);
  const groups = $derived(planValueGroups(report));
  const empty = $derived(planValueEmptyState(report));
  const minimum = $derived(report?.parameters.minimum_movement_points ?? 5);
  const notes = $derived((report?.accounts ?? []).filter(account => account.reason));
  let expanded = $state<Record<string, boolean>>({});

  const keyOf = (summary: UsagePlanValueSummary) =>
    JSON.stringify([summary.provider, summary.bucket_id, summary.window_minutes, summary.account, summary.plan, summary.plan_state]);
  const cycleKey = (cycle: UsagePlanValueCycle) => `${cycle.window_start}:${cycle.resets_at}`;
  const span = (days: { from: string; to: string } | null) => days ? formatDateRange(days.from, days.to) : '–';
  const share = (value: number | null) => value === null ? '–' : formatPlanValue(value, 'percent');
  const usd = (value: number | null) => value === null ? '–' : formatPlanValue(value, 'usd');
  const points = (value: number | null) => value === null ? '–' : `${Math.round(value)} pts`;
  const changed = (summary: UsagePlanValueSummary) =>
    summary.plan_state === 'straddles_plan_change' || summary.plan_state === 'partially_declared';
  const toggle = (summary: UsagePlanValueSummary) => {
    const key = keyOf(summary);
    expanded[key] = !(expanded[key] ?? false);
  };
</script>

{#snippet stat(value: ReturnType<typeof planValueStat>, quiet = false)}
  {#if value}
    <span class="tabular font-mono {quiet ? 'text-text-muted' : 'text-text'}">{value.median}</span>
    <span class="block tabular font-mono text-text-faint">{value.range ? `${value.range} · ` : ''}n={value.n}</span>
  {:else}
    <span class="text-text-faint">–</span>
  {/if}
{/snippet}

{#snippet elsewhere(summary: UsagePlanValueSummary)}
  <span class="tabular font-mono {summary.used_elsewhere_cycles > 0 ? 'text-warn' : 'text-text-muted'}">
    {summary.used_elsewhere_cycles === 0 ? 'none' : `${summary.used_elsewhere_cycles} window${summary.used_elsewhere_cycles === 1 ? '' : 's'}`}
  </span>
  {#if summary.unexplained_share !== null}<span class="block tabular font-mono text-text-faint">{share(summary.unexplained_share)} unexplained</span>{/if}
{/snippet}

{#snippet heading(summary: UsagePlanValueSummary)}
  <button
    type="button"
    class="hit-target inline-flex items-start gap-1.5 text-left text-text hover:text-accent"
    aria-expanded={expanded[keyOf(summary)] ?? false}
    onclick={() => toggle(summary)}
  >
    <DisclosureGlyph open={expanded[keyOf(summary)] ?? false} class="text-text-faint" />
    <span>
      {windowLabel(summary.window_minutes)} <span class="font-mono text-text-faint">{summary.bucket_id}</span>
      <span class="block {changed(summary) ? 'text-warn' : 'text-text-muted'}">
        {#if changed(summary)}<span class="mr-1 inline-block h-1.5 w-1.5 rounded-full bg-warn align-middle" aria-hidden="true"></span>{/if}{planLabel(summary)}
      </span>
    </span>
  </button>
{/snippet}

{#snippet counted(summary: UsagePlanValueSummary)}
  <span class="tabular font-mono text-text">{summary.included_cycles} of {summary.cycles}</span>
  <span class="block text-text-faint">{[span(summaryDays(summary)), summary.open_cycles > 0 ? `${summary.open_cycles} open` : '',
    summary.ended_early_cycles > 0 ? `${summary.ended_early_cycles} ended early` : '',
    summary.unpriced_cycles > 0 ? `${summary.unpriced_cycles} unpriced` : ''].filter(Boolean).join(' · ')}</span>
{/snippet}

{#snippet cycleLabel(cycle: UsagePlanValueCycle)}
  <span class="whitespace-nowrap text-text">{span(cycleDays(cycle))}</span>
  {#if cycle.open}<span class="ml-1.5 inline-flex items-center gap-1 text-accent"><span class="h-1.5 w-1.5 rounded-full bg-accent" aria-hidden="true"></span>open</span>{/if}
  {#if cycleEnding(cycle)}<span class="block">{cycleEnding(cycle)}</span>{/if}
  {#each cycleNotes(cycle, minimum) as note, index (note)}<span class="block {index > 0 || cycle.excluded_reason === 'used_elsewhere' || cycle.excluded_reason === 'unpriced_usage' ? 'text-warn' : ''}">{note}</span>{/each}
  {#if cycle.plan_conflict}<span class="block text-warn">Recorded {cycle.plan_conflict.observed_plan}, declared {cycle.plan_conflict.declared_plan}</span>{/if}
{/snippet}

<section class="rounded-lg border border-line bg-surface p-4" aria-labelledby="usage-plan-value-heading" data-testid="usage-plan-value">
  <div class="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
    <div class="flex items-center gap-1.5">
      <h3 id="usage-plan-value-heading" class="text-h3">Plan value</h3>
      <InfoTip label="Plan value" width="w-96">
        <p>What a full quota window bought at API rates: this machine's usage in each window, priced as API calls, divided by how far the provider's quota meter moved while this machine was using it, per 100% of the window.</p>
        <p>Quota is shared by every machine, cloud task and chat app on the account, but these figures see only this machine. Meter movement with no usage here at the time is unexplained. A window where more than half the movement is unexplained was used elsewhere: it is counted apart, not as a low yield. "Floor" divides by all movement instead, so it is never higher.</p>
        <p>Each figure is the median over the windows counted, with its range and count. A window whose usage is partly unpriced is listed but not counted. Quota is not counted in dollars: model mix and cache reads move the ratio.</p>
      </InfoTip>
    </div>
    {#if report}
      <p class="text-meta text-text-faint">
        Windows overlapping {formatDateRange(report.range.date_from, report.range.date_to)} · all projects and models
      </p>
    {/if}
  </div>

  {#if usage.planValueLoading && !report}
    <div class="mt-4 space-y-2">
      {#each Array.from({ length: 3 }) as _}
        <div class="h-10 animate-pulse rounded-sm bg-surface-2"></div>
      {/each}
    </div>
  {:else if usage.planValueError}
    <div class="mt-4 rounded-sm border border-danger/30 bg-danger/10 px-3 py-2 text-meta text-danger">{usage.planValueError}</div>
  {:else if report}
    {#if notes.length > 0 || !report.plan_prices.present || !report.plan_prices.valid || report.plan_conflicts.length > 0}
      <ul class="mt-3 max-w-[90ch] space-y-1 text-meta text-text-muted" data-testid="plan-value-notes">
        {#each notes as account (account.provider)}
          <li class="flex gap-2">
            <span class="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full {account.status === 'blocked' ? 'bg-warn' : 'bg-text-faint'}" aria-hidden="true"></span>
            <span><span class="text-text">{providerLabel(account.provider)}:</span> {account.reason}</span>
          </li>
        {/each}
        {#if !report.plan_prices.present}
          <li class="flex gap-2" data-testid="plan-value-no-prices">
            <span class="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-text-faint" aria-hidden="true"></span>
            <span>No plan prices set, so nothing is compared with what a plan costs. Declare each plan and its monthly price in
              <span class="font-mono text-text" title={report.plan_prices.path}>config/plan-prices.json</span>
              (start from <span class="font-mono">config/plan-prices.example.json</span>); it also names the plan for providers that do not report one.</span>
          </li>
        {:else if !report.plan_prices.valid}
          <li class="flex gap-2">
            <span class="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-danger" aria-hidden="true"></span>
            <span>The plan price file was not used: {report.plan_prices.errors.join('; ')}</span>
          </li>
        {/if}
        {#if report.plan_conflicts.length > 0}
          <li class="flex gap-2">
            <span class="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-warn" aria-hidden="true"></span>
            <span>{report.plan_conflicts.length} window{report.plan_conflicts.length === 1 ? '' : 's'} recorded a different plan than the price file declares; those windows get no price.</span>
          </li>
        {/if}
      </ul>
    {/if}

    {#if empty === 'no_history'}
      <div class="mt-4 rounded-sm border border-dashed border-line px-4 py-8 text-center text-meta text-text-faint" data-testid="plan-value-empty">
        <p class="text-body text-text-muted">No quota history yet.</p>
        <p class="mx-auto mt-1 max-w-[65ch]">AgentMonitor records each provider's quota meter while it runs: Claude Code through its status line, Codex and Antigravity through their own quota reports. Plan value appears once a window has moved.</p>
      </div>
    {:else if empty === 'no_cycles'}
      <div class="mt-4 rounded-sm border border-dashed border-line px-4 py-8 text-center text-meta text-text-faint" data-testid="plan-value-empty">
        <p class="text-body text-text-muted">No quota window moved in this range.</p>
        <p class="mx-auto mt-1 max-w-[65ch]">
          Quota history runs from {(report.history.first_sampled_at ?? '').slice(0, 10)} to {(report.history.last_observed_at ?? '').slice(0, 10)}. Widen the date range to include it.
        </p>
      </div>
    {:else}
      <div class="mt-4 hidden overflow-x-auto md:block">
        <table class="w-full text-meta" aria-label="Plan value by provider, pool and plan">
          <thead>
            <tr class="border-b border-line text-left text-text-muted">
              <th class="py-2 pr-3 font-medium">Window · plan</th>
              <th class="py-2 px-2 text-right font-medium">Windows counted</th>
              <th class="py-2 px-2 text-right font-medium">API $ per 100%</th>
              <th class="py-2 px-2 text-right font-medium">× plan price</th>
              <th class="py-2 px-2 text-right font-medium">Used elsewhere</th>
              <th class="py-2 px-2 text-right font-medium text-text-faint">Floor</th>
              <th class="py-2 pl-2 text-right font-medium">Observed</th>
            </tr>
          </thead>
          {#each groups as group (group.provider)}
            <tbody>
              <tr>
                <th colspan="7" scope="rowgroup" class="pt-3 pb-1 text-left text-meta font-medium text-text">
                  <span class="inline-flex items-center gap-1.5">
                    <span class="h-2 w-2 rounded-full {PROVIDER_DOTS[group.provider] ?? 'bg-text-faint'}" aria-hidden="true"></span>{providerLabel(group.provider)}
                  </span>
                </th>
              </tr>
              {#each group.summaries as summary (keyOf(summary))}
                <tr class="border-t border-line/60 align-top">
                  <td class="py-2.5 pr-3">{@render heading(summary)}</td>
                  <td class="py-2.5 px-2 text-right">{@render counted(summary)}</td>
                  <td class="py-2.5 px-2 text-right">{@render stat(planValueStat(summary.api_usd_per_100_percent, 'usd'))}</td>
                  <td class="py-2.5 px-2 text-right">{@render stat(planValueStat(summary.price_multiple, 'multiple'))}</td>
                  <td class="py-2.5 px-2 text-right">{@render elsewhere(summary)}</td>
                  <td class="py-2.5 px-2 text-right">{@render stat(planValueStat(summary.api_usd_per_100_percent_floor, 'usd'), true)}</td>
                  <td class="py-2.5 pl-2 text-right">{@render stat(planValueStat(summary.observed_fraction, 'percent'))}</td>
                </tr>
                {#if expanded[keyOf(summary)]}
                  <tr>
                    <td colspan="7" class="pb-3 pl-5">
                      <table class="w-full text-meta" aria-label={`Windows behind ${windowLabel(summary.window_minutes)} ${planLabel(summary)}`}>
                        <thead>
                          <tr class="border-b border-line/60 text-left text-text-faint">
                            <th class="w-[24%] py-1.5 pr-3 font-normal">Window</th>
                            <th class="py-1.5 px-2 text-right font-normal">Observed</th>
                            <th class="py-1.5 px-2 text-right font-normal">Moved</th>
                            <th class="py-1.5 px-2 text-right font-normal">Unexplained</th>
                            <th class="py-1.5 px-2 text-right font-normal">API $</th>
                            <th class="py-1.5 px-2 text-right font-normal">Per 100%</th>
                            <th class="py-1.5 px-2 text-right font-normal">× price</th>
                            <th class="py-1.5 px-2 text-right font-normal">Floor</th>
                            <th class="w-[18%] py-1.5 pl-3 font-normal">Top model</th>
                          </tr>
                        </thead>
                        <tbody>
                          {#each summary.cycle_rows as cycle (cycleKey(cycle))}
                            <tr class="border-b border-line/40 {cycle.in_summary ? 'text-text-muted' : 'text-text-faint'}" data-testid="plan-value-cycle">
                              <td class="py-1.5 pr-3">{@render cycleLabel(cycle)}</td>
                              <td class="py-1.5 px-2 text-right tabular font-mono">{share(cycle.observed_fraction)}</td>
                              <td class="py-1.5 px-2 text-right tabular font-mono">{Math.round(cycle.movement_points)} pts</td>
                              <td class="py-1.5 px-2 text-right tabular font-mono">{points(cycle.unexplained_points)}</td>
                              <td class="py-1.5 px-2 text-right tabular font-mono">{planValueCost(cycle.usage.api_usd)}</td>
                              <td class="py-1.5 px-2 text-right tabular font-mono">{usd(cycle.api_usd_per_100_percent)}</td>
                              <td class="py-1.5 px-2 text-right tabular font-mono">{cycle.price?.multiple == null ? '–' : formatPlanValue(cycle.price.multiple, 'multiple')}</td>
                              <td class="py-1.5 px-2 text-right tabular font-mono text-text-faint">{usd(cycle.api_usd_per_100_percent_floor)}</td>
                              <td class="max-w-[14rem] truncate py-1.5 pl-3 font-mono" title={cycle.usage.models.map(model => model.model).join(', ')}>{topModel(cycle) ?? '–'}</td>
                            </tr>
                          {/each}
                        </tbody>
                      </table>
                    </td>
                  </tr>
                {/if}
              {/each}
            </tbody>
          {/each}
        </table>
      </div>

      <div class="mt-4 space-y-4 md:hidden" data-testid="plan-value-stacked">
        {#each groups as group (group.provider)}
          <div>
            <h4 class="inline-flex items-center gap-1.5 text-meta font-medium text-text">
              <span class="h-2 w-2 rounded-full {PROVIDER_DOTS[group.provider] ?? 'bg-text-faint'}" aria-hidden="true"></span>{providerLabel(group.provider)}
            </h4>
            {#each group.summaries as summary (keyOf(summary))}
              <div class="mt-2 border-t border-line/60 pt-2.5 text-meta">
                <div class="flex items-start justify-between gap-3">
                  {@render heading(summary)}
                  <div class="shrink-0 text-right">{@render counted(summary)}</div>
                </div>
                <dl class="mt-2 grid grid-cols-2 gap-x-4 gap-y-2">
                  <div><dt class="text-text-faint">API $ per 100%</dt><dd>{@render stat(planValueStat(summary.api_usd_per_100_percent, 'usd'))}</dd></div>
                  <div><dt class="text-text-faint">× plan price</dt><dd>{@render stat(planValueStat(summary.price_multiple, 'multiple'))}</dd></div>
                  <div><dt class="text-text-faint">Used elsewhere</dt><dd>{@render elsewhere(summary)}</dd></div>
                  <div><dt class="text-text-faint">Floor</dt><dd>{@render stat(planValueStat(summary.api_usd_per_100_percent_floor, 'usd'), true)}</dd></div>
                  <div><dt class="text-text-faint">Observed</dt><dd>{@render stat(planValueStat(summary.observed_fraction, 'percent'))}</dd></div>
                </dl>
                {#if expanded[keyOf(summary)]}
                  <ul class="mt-2 space-y-2 border-l border-line pl-3">
                    {#each summary.cycle_rows as cycle (cycleKey(cycle))}
                      <li class={cycle.in_summary ? 'text-text-muted' : 'text-text-faint'}>
                        {@render cycleLabel(cycle)}
                        <span class="block tabular font-mono">
                          {share(cycle.observed_fraction)} observed · {Math.round(cycle.movement_points)} pts moved, {points(cycle.unexplained_points)} unexplained
                        </span>
                        <span class="block tabular font-mono">
                          {cycleFigures(cycle)}
                        </span>
                        {#if topModel(cycle)}<span class="block truncate font-mono">{topModel(cycle)}</span>{/if}
                      </li>
                    {/each}
                  </ul>
                {/if}
              </div>
            {/each}
          </div>
        {/each}
      </div>

      <p class="mt-3 max-w-[90ch] text-meta text-text-faint">
        Medians with range and window count, over windows this machine's usage explains. Floor divides by all movement. A window marked open is the current one and covers what has been observed so far; a window replaced before its reset is dated to when that was seen.
      </p>
    {/if}
  {/if}
</section>
