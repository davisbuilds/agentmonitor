import {
  fetchInsights,
  generateInsight,
  deleteInsight,
  type Insight,
  type InsightGenerationStatus,
  type InsightKind,
  type InsightProvider,
} from '../api/client';
import {
  insightMatchesListFilters,
  sameInsightListFilters,
  type InsightListFilters,
} from '../insights-state';
import { latestRequest } from './latest-request';
import { analyticsFilters } from './analytics-filters.svelte';
import {
  anyInsightProviderConfigured,
  insightsViewAvailable,
  type InsightsAvailability,
} from '../analytics-views';

class InsightsStore {
  private listVersion = 0;
  private accessRequest = latestRequest();
  private providerPicked = false;
  private availabilityVersion = 0;
  private initialized = false;
  private unsubscribe: (() => void) | null = null;
  /** Whether any insight is saved at all, whatever the current filters select. */
  private hasSavedInsights = false;

  get defaultFrom(): string { return analyticsFilters.defaultFrom; }
  get defaultTo(): string { return analyticsFilters.defaultTo; }

  get from(): string { return analyticsFilters.from; }
  get to(): string { return analyticsFilters.to; }
  get project(): string { return analyticsFilters.project; }
  get agent(): string { return analyticsFilters.agent; }
  get kind(): InsightKind { return analyticsFilters.kind; }
  get provider(): InsightProvider { return analyticsFilters.insightProvider; }
  get model(): string { return analyticsFilters.insightModel; }
  prompt = $state('');

  get projectOptions(): string[] { return analyticsFilters.projectOptions; }
  get agentOptions(): string[] { return analyticsFilters.agentOptions; }

  items = $state<Insight[]>([]);
  selectedId = $state<number | null>(null);
  generation = $state<InsightGenerationStatus>({
    default_provider: 'openai',
    providers: {
      openai: { configured: false, auth: null, setup: null, default_model: '' },
      anthropic: { configured: false, auth: null, setup: null, default_model: '' },
      gemini: { configured: false, auth: null, setup: null, default_model: '' },
    },
  });

  /** Whether a provider is usable or an insight is saved; null until the status first loads. */
  availability = $state<InsightsAvailability>(null);

  loading = $state(false);
  generating = $state(false);
  deleting = $state(false);
  error = $state<string | null>(null);

  get selected(): Insight | null {
    return this.items.find(item => item.id === this.selectedId) ?? null;
  }

  get selectedProviderConfigured(): boolean {
    return this.generation.providers[this.provider]?.configured ?? false;
  }

  get selectedProviderAuth(): 'subscription' | 'api_key' | null {
    return this.generation.providers[this.provider]?.auth ?? null;
  }

  get queryParams(): Record<string, string> {
    const filters = this.listFilters;
    const params: Record<string, string> = {
      date_from: filters.from,
      date_to: filters.to,
      kind: filters.kind,
    };
    if (filters.project) params.project = filters.project;
    if (filters.agent) params.agent = filters.agent;
    return params;
  }

  get listFilters(): InsightListFilters {
    return {
      from: this.from,
      to: this.to,
      project: this.project,
      agent: this.agent,
      kind: this.kind,
    };
  }

  async initialize(): Promise<void> {
    if (!this.unsubscribe) {
      this.unsubscribe = analyticsFilters.subscribe(() => {
        void this.load();
      });
    }
    await analyticsFilters.initialize();
    this.initialized = true;
    await this.load();
  }

  /**
   * Learn whether any provider is configured or any insight is saved, without
   * loading the Insights page. The status rides the list response, so one
   * unfiltered row is requested.
   */
  async loadAvailability(): Promise<void> {
    const version = ++this.availabilityVersion;
    try {
      const result = await fetchInsights({ limit: 1 });
      if (version !== this.availabilityVersion) return;
      this.hasSavedInsights = result.data.length > 0;
      this.availability = insightsViewAvailable(result.generation, this.hasSavedInsights);
    } catch (err) {
      if (version !== this.availabilityVersion) return;
      // WHY: An unsuccessful status request cannot disprove previously observed access or a saved insight.
      // Fall back only when there was no prior answer.
      console.error('Failed to load insight provider status:', err);
      if (this.availability === null) this.availability = false;
    }
  }

  /**
   * Without provider access, Insights stays offered only while an insight is saved. An
   * empty slice can't tell whether any remain elsewhere, so ask unfiltered.
   */
  private needsAvailabilityCheck(): boolean {
    return this.items.length === 0 && !anyInsightProviderConfigured(this.generation);
  }

  dispose(): void {
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
  }

  async load(): Promise<void> {
    const version = ++this.listVersion;
    const isCurrentAccess = this.accessRequest.begin();
    this.loading = true;
    this.error = null;
    let recheck = false;

    try {
      const result = await fetchInsights(this.queryParams);
      if (version !== this.listVersion) return;
      this.items = result.data;
      if (isCurrentAccess()) this.generation = result.generation;
      // WHY: An empty filtered list cannot tell us whether other saved insights keep the view available
      // without a key.
      if (result.data.length > 0) this.hasSavedInsights = true;
      recheck = this.needsAvailabilityCheck();
      // WHY: Prefer a known key or saved row to an older availability response still in flight.
      if (!recheck) this.availabilityVersion++;
      this.availability = insightsViewAvailable(this.generation, this.hasSavedInsights);
      if (!analyticsFilters.insightModel) {
        const provider = this.providerPicked ? this.provider : result.generation.default_provider;
        analyticsFilters.setInsightProvider(provider);
        analyticsFilters.setInsightModel(result.generation.providers[provider].default_model);
      }
      if (this.items.length === 0) {
        this.selectedId = null;
      } else if (!this.items.some(item => item.id === this.selectedId)) {
        this.selectedId = this.items[0]?.id ?? null;
      }
    } catch (err) {
      if (version !== this.listVersion) return;
      console.error('Failed to load insights:', err);
      this.error = 'Failed to load insights.';
      this.items = [];
      this.selectedId = null;
    } finally {
      if (version === this.listVersion) {
        this.loading = false;
      }
    }
    if (recheck) await this.loadAvailability();
  }

  async setDateRange(from: string, to: string): Promise<void> {
    analyticsFilters.setDateRange(from, to);
  }

  async setProject(project: string): Promise<void> {
    analyticsFilters.setProject(project);
  }

  async setAgent(agent: string): Promise<void> {
    analyticsFilters.setAgent(agent);
  }

  async setKind(kind: InsightKind): Promise<void> {
    analyticsFilters.setKind(kind);
  }

  setProvider(provider: InsightProvider): void {
    this.providerPicked = true;
    analyticsFilters.setInsightProvider(provider);
    analyticsFilters.setInsightModel(this.generation.providers[provider].default_model);
  }

  setModel(model: string): void {
    analyticsFilters.setInsightModel(model);
  }

  setPrompt(prompt: string): void {
    this.prompt = prompt;
  }

  select(id: number): void {
    this.selectedId = id;
  }

  async applyQuickRange(days: number): Promise<void> {
    analyticsFilters.applyQuickRange(days);
  }

  async clearFilters(): Promise<void> {
    analyticsFilters.batch(() => {
      analyticsFilters.clearSharedFilters();
      analyticsFilters.setKind('overview');
      analyticsFilters.setInsightProvider(this.generation.default_provider);
      analyticsFilters.setInsightModel(this.generation.providers[this.generation.default_provider].default_model);
    });
  }

  async generate(): Promise<void> {
    // WHY: Keep existing insights readable when provider access is removed. Require access only for
    // generation.
    if (!this.selectedProviderConfigured) return;
    const requestFilters = this.listFilters;
    this.generating = true;
    this.error = null;

    try {
      const created = await generateInsight({
        kind: this.kind,
        date_from: this.from,
        date_to: this.to,
        project: this.project || undefined,
        agent: this.agent || undefined,
        prompt: this.prompt.trim() || undefined,
        provider: this.provider,
        model: this.model.trim() || undefined,
        auth: this.selectedProviderAuth ?? undefined,
      });
      if (
        sameInsightListFilters(requestFilters, this.listFilters)
        && insightMatchesListFilters(created, this.listFilters)
      ) {
        this.items = [created, ...this.items.filter(item => item.id !== created.id)];
        this.selectedId = created.id;
      }
    } catch (err) {
      console.error('Failed to generate insight:', err);
      this.error = err instanceof Error ? err.message : 'Failed to generate insight.';
      // WHY: The provider's access may have changed since the page loaded. Show the current one before
      // the user tries again.
      const isCurrentAccess = this.accessRequest.begin();
      const status = await fetchInsights({ limit: 1 }).catch(() => null);
      if (status && isCurrentAccess()) this.generation = status.generation;
    } finally {
      this.generating = false;
    }
  }

  async removeSelected(): Promise<void> {
    if (!this.selectedId) return;

    this.deleting = true;
    this.error = null;
    const id = this.selectedId;
    let reload = false;
    let recheck = false;
    try {
      await deleteInsight(id);
      this.items = this.items.filter(item => item.id !== id);
      this.selectedId = this.items[0]?.id ?? null;
      // WHY: Supersede a pending list read after delete so a response captured earlier cannot restore
      // the deleted row.
      reload = this.loading;
      recheck = !reload && this.needsAvailabilityCheck();
    } catch (err) {
      console.error('Failed to delete insight:', err);
      this.error = err instanceof Error ? err.message : 'Failed to delete insight.';
    } finally {
      this.deleting = false;
    }
    if (reload) await this.load();
    else if (recheck) await this.loadAvailability();
  }
}

export const insights = new InsightsStore();
