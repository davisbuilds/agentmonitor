import {
  fetchUsageOverview,
  fetchUsageFacets,
  fetchUsagePlanValue,
  type UsagePlanValue,
  type UsageSummary,
  type UsageCoverage,
  type UsageDailyPoint,
  type UsageProjectBreakdown,
  type UsageModelBreakdown,
  type UsageModelDailyPoint,
  type UsageTierBreakdown,
  type UsageAgentBreakdown,
  type UsageTopSessionRow,
  type UsagePriorCosts,
} from '../api/client';
import { navigateToSession } from './router.svelte';
import { analyticsFilters } from './analytics-filters.svelte';
import { latestRequest } from './latest-request';
import {
  buildUsageCsv,
  downloadUsageCsv,
} from '../usage-state';

type PanelKey =
  | 'summary'
  | 'daily'
  | 'projects'
  | 'models'
  | 'modelsDaily'
  | 'tiers'
  | 'agents'
  | 'topSessions';

type FiltersSnapshot = {
  from: string;
  to: string;
  project: string;
  agent: string;
  model: string;
  provider: string;
  tier: string;
};

class UsageStore {
  private readonly overviewRequests = latestRequest();
  private readonly planValueRequests = latestRequest();
  private planValueController: AbortController | null = null;
  private planValueSlice: string | null = null;
  private overviewController: AbortController | null = null;
  private overviewSlice = $state<string | null>(null);
  private initialized = false;
  private unsubscribe: (() => void) | null = null;
  private filterOptionsVersion = 0;
  private filterOptionsController: AbortController | null = null;

  get from(): string { return analyticsFilters.from; }
  get to(): string { return analyticsFilters.to; }
  get project(): string { return analyticsFilters.project; }
  get agent(): string { return analyticsFilters.agent; }
  get model(): string { return analyticsFilters.model; }
  get provider(): string { return analyticsFilters.provider; }
  get tier(): string { return analyticsFilters.tier; }

  projectOptions = $state<string[]>([]);
  agentOptions = $state<string[]>([]);
  modelOptions = $state<string[]>([]);
  providerOptions = $state<string[]>([]);
  tierOptions = $state<string[]>([]);

  summary = $state<UsageSummary | null>(null);
  daily = $state<UsageDailyPoint[]>([]);
  projects = $state<UsageProjectBreakdown[]>([]);
  models = $state<UsageModelBreakdown[]>([]);
  modelsDaily = $state<UsageModelDailyPoint[]>([]);
  tiers = $state<UsageTierBreakdown[]>([]);
  agents = $state<UsageAgentBreakdown[]>([]);
  topSessions = $state<UsageTopSessionRow[]>([]);
  priorCosts = $state<UsagePriorCosts | null>(null);

  coverage = $state<UsageCoverage | null>(null);

  planValue = $state<UsagePlanValue | null>(null);
  planValueLoading = $state(false);
  planValueError = $state<string | null>(null);

  loading = $state<Record<PanelKey, boolean>>({
    summary: false,
    daily: false,
    projects: false,
    models: false,
    modelsDaily: false,
    tiers: false,
    agents: false,
    topSessions: false,
  });

  errors = $state<Record<PanelKey, string | null>>({
    summary: null,
    daily: null,
    projects: null,
    models: null,
    modelsDaily: null,
    tiers: null,
    agents: null,
    topSessions: null,
  });

  get filters(): FiltersSnapshot {
    return {
      from: this.from,
      to: this.to,
      project: this.project,
      agent: this.agent,
      model: this.model,
      provider: this.provider,
      tier: this.tier,
    };
  }

  get defaultFrom(): string {
    return analyticsFilters.defaultFrom;
  }

  get defaultTo(): string {
    return analyticsFilters.defaultTo;
  }

  get hasActiveFilters(): boolean {
    return (
      analyticsFilters.hasActiveSharedFilters
      || this.model !== ''
      || this.provider !== ''
      || this.tier !== ''
    );
  }

  get anyLoading(): boolean {
    return Object.values(this.loading).some(Boolean);
  }

  get queryParams(): Record<string, string> {
    const params: Record<string, string> = {
      date_from: this.from,
      date_to: this.to,
    };
    if (this.project) params.project = this.project;
    if (this.agent) params.agent = this.agent;
    if (this.model) params.model = this.model;
    if (this.provider) params.provider = this.provider;
    if (this.tier) params.tier = this.tier;
    return params;
  }

  async initialize(): Promise<void> {
    if (!this.unsubscribe) {
      this.unsubscribe = analyticsFilters.subscribe(() => {
        void this.refreshUsage();
      });
    }
    await analyticsFilters.initialize();

    if (!this.initialized) {
      await this.fetchFilterOptions();
      this.initialized = true;
    }

    await Promise.all([this.fetchAll(), this.fetchPlanValue(true)]);
  }

  dispose(): void {
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
    this.overviewController?.abort();
    this.filterOptionsController?.abort();
    this.planValueController?.abort();
  }

  /**
   * One request, not eight. Every panel is a rollup of the same rows and each
   * per-panel response carried an identical `coverage` block, so fanning out
   * made the server scan (and recompute coverage) eight times over — and since
   * it is synchronous, the requests serialized rather than overlapping.
   */
  async fetchAll(): Promise<void> {
    const keys: PanelKey[] = [
      'summary', 'daily', 'projects', 'models', 'modelsDaily', 'tiers', 'agents', 'topSessions',
    ];
    const isCurrent = this.overviewRequests.begin();
    const params = this.queryParams;

    this.overviewController?.abort();
    const controller = new AbortController();
    this.overviewController = controller;
    for (const key of keys) {
      this.loading[key] = true;
      this.errors[key] = null;
    }

    try {
      const overview = await fetchUsageOverview(params, { signal: controller.signal });
      if (!isCurrent() || controller.signal.aborted) return;

      this.summary = overview.summary;
      this.daily = overview.daily;
      this.projects = overview.projects;
      this.models = overview.models;
      this.modelsDaily = overview.models_daily;
      this.tiers = overview.tiers;
      this.agents = overview.agents;
      this.topSessions = overview.top_sessions;
      this.priorCosts = overview.prior_costs;
      this.coverage = overview.coverage;
      this.overviewSlice = JSON.stringify(params);
    } catch (err) {
      if (!isCurrent() || isAbortError(err)) return;
      console.error('Failed to load usage overview:', err);
      for (const key of keys) this.errors[key] = 'Failed to load usage data.';
    } finally {
      if (isCurrent()) {
        this.overviewController = null;
        for (const key of keys) this.loading[key] = false;
      }
    }
  }









  /** Plan value reads only the date range; other filters leave it as it is unless `force`. */
  async fetchPlanValue(force = false): Promise<void> {
    const params = { date_from: this.from, date_to: this.to };
    const slice = JSON.stringify(params);
    if (!force && slice === this.planValueSlice && (this.planValue || this.planValueLoading)) return;
    const isCurrent = this.planValueRequests.begin();
    this.planValueController?.abort();
    const controller = new AbortController();
    this.planValueController = controller;
    if (slice !== this.planValueSlice) this.planValue = null;
    this.planValueSlice = slice;
    this.planValueLoading = true;
    this.planValueError = null;
    try {
      const result = await fetchUsagePlanValue(params, { signal: controller.signal });
      if (!isCurrent() || controller.signal.aborted) return;
      this.planValue = result;
    } catch (err) {
      if (!isCurrent() || isAbortError(err)) return;
      console.error('Failed to load plan value:', err);
      this.planValueError = 'Failed to load plan value.';
    } finally {
      if (isCurrent()) {
        this.planValueController = null;
        this.planValueLoading = false;
      }
    }
  }

  // WHY: Let shared filter subscribers reload so these callers cannot start a duplicate request.
  async setDateRange(from: string, to: string): Promise<void> {
    analyticsFilters.setDateRange(from, to);
  }

  async applyQuickRange(days: number): Promise<void> {
    analyticsFilters.applyQuickRange(days);
  }

  async setProject(project: string): Promise<void> {
    analyticsFilters.setProject(project);
  }

  async setAgent(agent: string): Promise<void> {
    analyticsFilters.setAgent(agent);
  }

  async setModel(model: string): Promise<void> {
    analyticsFilters.setModel(model);
  }

  async setProvider(provider: string): Promise<void> {
    analyticsFilters.setProvider(provider);
  }

  async setTier(tier: string): Promise<void> {
    analyticsFilters.setTier(tier);
  }

  async clearAllFilters(): Promise<void> {
    analyticsFilters.batch(() => {
      analyticsFilters.clearSharedFilters();
      analyticsFilters.setModel('');
      analyticsFilters.setProvider('');
      analyticsFilters.setTier('');
    });
  }

  openSession(sessionId: string): void {
    navigateToSession(sessionId);
  }

  get canExport(): boolean {
    return this.overviewSlice === JSON.stringify(this.queryParams) && !this.loading.summary && !this.errors.summary;
  }

  exportCsv(): void {
    if (!this.canExport) return;
    const csv = buildUsageCsv({
      generatedAt: new Date().toISOString(),
      filters: this.filters,
      summary: this.summary,
      daily: this.daily,
      projects: this.projects,
      models: this.models,
      tiers: this.tiers,
      agents: this.agents,
      topSessions: this.topSessions,
    });
    downloadUsageCsv(`agentmonitor-usage-${this.from}-to-${this.to}.csv`, csv);
  }

  private async refreshUsage(): Promise<void> {
    await Promise.all([
      this.fetchFilterOptions(),
      this.fetchAll(),
      this.fetchPlanValue(),
    ]);
  }

  private async fetchFilterOptions(): Promise<void> {
    const version = ++this.filterOptionsVersion;
    this.filterOptionsController?.abort();
    const controller = new AbortController();
    this.filterOptionsController = controller;

    try {
      // WHY: Read distinct facets in one request to avoid rescanning and classifying the same usage
      // rows once per facet.
      const facets = await fetchUsageFacets(this.queryParams, { signal: controller.signal });

      if (version !== this.filterOptionsVersion) return;

      this.projectOptions = withSelectedOption(facets.projects, this.project);
      this.agentOptions = withSelectedOption(facets.agents, this.agent);
      this.modelOptions = withSelectedOption(facets.models, this.model);
      this.providerOptions = withSelectedOption(facets.providers, this.provider);
      this.tierOptions = withSelectedOption(facets.tiers, this.tier);
    } catch (err) {
      if (isAbortError(err)) return;
    } finally {
      if (this.filterOptionsController === controller) {
        this.filterOptionsController = null;
      }
    }
  }


}

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError';
}

function withSelectedOption(options: string[], selected: string): string[] {
  const unique = new Set(options.filter(Boolean));
  if (selected) unique.add(selected);
  return [...unique].sort((a, b) => a.localeCompare(b));
}

export const usage = new UsageStore();
