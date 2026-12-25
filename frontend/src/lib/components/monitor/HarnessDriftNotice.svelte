<script lang="ts">
  import { getHarnessDrift } from '../../stores/monitor.svelte';
  import { agentName, formatDateOnly, formatNumber } from '../../format';
  import { Popover } from '../ui';

  const drift = $derived(getHarnessDrift());
  const unlisted = $derived(drift.total - drift.findings.length);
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
        Transcripts hold record kinds no parser knows. They are skipped, so whatever they carry is
        missing from every view.
      </p>
      <ul class="space-y-1.5">
        {#each drift.findings as finding (`${finding.harness}/${finding.record_kind}`)}
          <li data-testid="harness-drift-finding">
            <div class="flex justify-between gap-3">
              <span class="font-mono text-text break-all">{finding.record_kind}</span>
              <span class="shrink-0 text-text-muted">{formatNumber(finding.records)} record{finding.records === 1 ? '' : 's'}</span>
            </div>
            <div class="text-text-muted">
              {agentName(finding.harness)}{finding.first_seen_version ? ` ${finding.first_seen_version}` : ''}{finding.first_seen_at ? `, first seen ${formatDateOnly(finding.first_seen_at.slice(0, 10))}` : ''}
            </div>
          </li>
        {/each}
      </ul>
      {#if unlisted > 0}
        <p class="text-text-muted">and {formatNumber(unlisted)} more.</p>
      {/if}
      <p class="text-text-muted">
        Check what each kind holds, then list it in
        <code class="font-mono">src/parser/record-types.ts</code> as read or known unused. The notice
        clears once <code class="font-mono">amon serve</code> restarts on that build.
      </p>
    </div>
  </Popover>
{/if}
