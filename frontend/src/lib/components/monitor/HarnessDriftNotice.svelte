<script lang="ts">
  import { getHarnessDrift } from '../../stores/monitor.svelte';
  import type { HarnessDriftFinding } from '../../api/client';
  import { agentName, formatDateOnly, formatNumber } from '../../format';
  import { Popover } from '../ui';

  const drift = $derived(getHarnessDrift());
  const unlisted = $derived(drift.total - drift.findings.length);
  const hasUnknownKind = $derived(drift.findings.some(finding => finding.signal === 'unknown_record_kind'));
  const hasYieldDrop = $derived(drift.findings.some(finding => finding.signal === 'yield_drop'));
  const hasMissingTranscripts = $derived(drift.findings.some(finding => finding.signal === 'transcripts_missing'));
  const hasDiscardedInput = $derived(drift.findings.some(finding => finding.signal === 'discarded_input'));

  const CHANNELS = { otel_log: 'OTEL log event', otel_metric: 'OTEL metric', event_post: 'event post' };
  const OUTCOMES = { unmapped: 'dropped, not mapped', no_session: 'with no session', untyped: 'stored as input tokens', refused: 'refused' };

  const percent = (share: number) => `${Math.round(share * 100)}%`;
  const subject = (finding: HarnessDriftFinding) => {
    if (finding.signal === 'discarded_input') return `${finding.channel}/${finding.outcome}/${finding.name}`;
    if (finding.signal === 'yield_drop') return finding.yield;
    return finding.signal === 'unknown_record_kind' ? finding.record_kind : finding.live_source;
  };
  const findingKey = (finding: HarnessDriftFinding) => `${finding.harness}/${finding.signal}/${subject(finding)}`;
  const since = (finding: HarnessDriftFinding) => (
    `${finding.harness === 'other' ? 'A sender that names no harness' : agentName(finding.harness)}${finding.first_seen_version ? ` ${finding.first_seen_version}` : ''}`
    + (finding.first_seen_at ? `, first seen ${formatDateOnly(finding.first_seen_at.slice(0, 10))}` : '')
  );
</script>

{#if drift.total > 0}
  <Popover align="right" width="w-96" label="Harness changes">
    {#snippet trigger({ toggle, open })}
      <button
        type="button"
        class="flex items-center gap-1.5 rounded-sm border border-warn/40 px-2 py-1 text-meta text-warn transition-colors hover:border-warn"
        aria-haspopup="dialog"
        aria-expanded={open}
        onclick={toggle}
        data-testid="harness-drift-notice"
      >
        <span class="h-1.5 w-1.5 rounded-full bg-warn"></span>
        {drift.total === 1 ? 'Harness change' : `${drift.total} harness changes`}
      </button>
    {/snippet}
    <div class="space-y-2 text-meta">
      <p class="text-text">
        A harness changed what it writes or sends, or where. Until the parsers catch up, what
        these records carry is missing from every view.
      </p>
      <ul class="space-y-1.5">
        {#each drift.findings as finding (findingKey(finding))}
          <li data-testid="harness-drift-finding">
            {#if finding.signal === 'yield_drop'}
              <div class="flex justify-between gap-3">
                <span class="text-text">Fewer {finding.label}</span>
                <span class="shrink-0 text-text-muted">{percent(finding.rate)}, was {percent(finding.baseline_rate)}</span>
              </div>
            {:else if finding.signal === 'discarded_input'}
              <div class="flex justify-between gap-3">
                <span class="font-mono text-text break-all">{finding.name}</span>
                <span class="shrink-0 text-text-muted">{formatNumber(finding.records)} {OUTCOMES[finding.outcome]}</span>
              </div>
              <div class="text-text-muted">{CHANNELS[finding.channel]}, {percent(finding.share)} of what it sent in {finding.window_days} days</div>
            {:else if finding.signal === 'transcripts_missing'}
              <div class="flex justify-between gap-3">
                <span class="text-text">Live sessions with no transcript</span>
                <span class="shrink-0 text-text-muted">{formatNumber(finding.with_transcript)} of the last {formatNumber(finding.sessions)} have one</span>
              </div>
            {:else}
              <div class="flex justify-between gap-3">
                <span class="font-mono text-text break-all">{finding.record_kind}</span>
                <span class="shrink-0 text-text-muted">{formatNumber(finding.records)} record{finding.records === 1 ? '' : 's'}</span>
              </div>
            {/if}
            <div class="text-text-muted">{since(finding)}</div>
          </li>
        {/each}
      </ul>
      {#if unlisted > 0}
        <p class="text-text-muted">and {formatNumber(unlisted)} more.</p>
      {/if}
      {#if hasUnknownKind}
        <p class="text-text-muted">
          A new record kind is skipped. <code class="font-mono">amon drift report</code> shows
          how a record of it is built; list it in
          <code class="font-mono">src/parser/record-types.ts</code> as read or known unused. It
          clears once <code class="font-mono">amon serve</code> restarts on that build.
        </p>
      {/if}
      {#if hasYieldDrop}
        <p class="text-text-muted">
          A falling share means records the parsers read have changed shape.
          <code class="font-mono">amon drift report</code> shows a record that lost it beside one
          that carried it; the shares are defined in
          <code class="font-mono">src/drift/yields.ts</code>. It clears when the share recovers,
          or when the fall is accepted in <code class="font-mono">src/drift/dispositions.ts</code>.
        </p>
      {/if}
      {#if hasDiscardedInput}
        <p class="text-text-muted">
          Input sent over OpenTelemetry or by a hook is being dropped or misread.
          <code class="font-mono">amon drift report</code> shows what arrives beside each one and
          says what to change. A refused one clears within two days of the sender being fixed; any
          other once <code class="font-mono">amon serve</code> restarts on a build that maps or
          lists it.
        </p>
      {/if}
      {#if hasMissingTranscripts}
        <p class="text-text-muted">
          Sessions reported through hooks or OpenTelemetry left no transcript, so their messages,
          tools and costs are missing. <code class="font-mono">amon drift report</code> lists
          them. Check where the harness writes transcripts now and that the watcher reads that
          directory. It clears when recent sessions have transcripts again.
        </p>
      {/if}
    </div>
  </Popover>
{/if}
