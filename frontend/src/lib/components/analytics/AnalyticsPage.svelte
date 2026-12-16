<script lang="ts">
  import { onMount } from 'svelte';
  import { analytics } from '../../stores/analytics.svelte';
  import { analyticsFilters } from '../../stores/analytics-filters.svelte';
  import { loadWithStartupRefresh } from '../../stores/startup';
  import OverviewHeadlines from './OverviewHeadlines.svelte';
  import ActivityTimeline from './ActivityTimeline.svelte';
  import ProjectBreakdown from './ProjectBreakdown.svelte';
  import ToolUsage from './ToolUsage.svelte';
  import HourOfWeekHeatmap from './HourOfWeekHeatmap.svelte';
  import AgentComparison from './AgentComparison.svelte';
  import ContextSize from './ContextSize.svelte';
  import SessionDepth from './SessionDepth.svelte';
  import DelegatedWork from './DelegatedWork.svelte';
  import SessionFriction from './SessionFriction.svelte';

  const REFRESH_INTERVAL_MS = 5 * 60 * 1000;

  onMount(() => {
    const startupLoad = loadWithStartupRefresh(() => analytics.initialize(), () => {
      void analyticsFilters.refreshOptions();
      void analytics.fetchAll();
    });
    const timer = window.setInterval(() => {
      void analytics.fetchAll();
    }, REFRESH_INTERVAL_MS);

    return () => {
      window.clearInterval(timer);
      startupLoad.dispose();
      analytics.dispose();
    };
  });
</script>

<main class="flex-1 overflow-y-auto p-4 sm:p-6 space-y-4">
  <OverviewHeadlines />

  <div class="grid grid-cols-1 gap-4 xl:grid-cols-12" data-balanced-columns="Overview">
    <div class="space-y-4 xl:col-span-7">
      <ActivityTimeline />
      <DelegatedWork />
      <ProjectBreakdown />
      <ContextSize />
    </div>

    <div class="space-y-4 xl:col-span-5">
      <SessionDepth />
      <ToolUsage />
      <SessionFriction />
      <AgentComparison />
      <HourOfWeekHeatmap />
    </div>
  </div>
</main>
