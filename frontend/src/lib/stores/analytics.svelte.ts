import {
  fetchAnalyticsSummary,
  fetchAnalyticsHeadlines,
  fetchAnalyticsContext,
  fetchAnalyticsSessionDepth,
  fetchAnalyticsDelegation,
  fetchAnalyticsFriction,
  fetchAnalyticsChangeMarkers,
  fetchAnalyticsGitActivity,
  fetchAnalyticsOutcomes,
  fetchAnalyticsOutcomeComparison,
  fetchAnalyticsActivity,
  fetchAnalyticsProjects,
  fetchAnalyticsTools,
  fetchAnalyticsSkillsDaily,
  fetchAnalyticsSkillsHealth,
  fetchAnalyticsHourOfWeek,
  fetchAnalyticsVelocity,
  fetchAnalyticsAgents,
  type AnalyticsSummary,
  type AnalyticsHeadlines,
  type AnalyticsContext,
  type AnalyticsSessionDepth,
  type AnalyticsDelegation,
  type AnalyticsFriction,
  type AnalyticsChangeMarkers,
  type AnalyticsGitActivity,
  type GitCommitScope,
  type AnalyticsOutcomes,
  type AnalyticsOutcomeComparison,
  type AnalyticsCoverage,
  type ActivityDataPoint,
  type ProjectBreakdown,
  type ToolUsageStat,
  type SkillUsageDay,
  type SkillConsultationAnalytics,
  type HourOfWeekDataPoint,
  type VelocityMetrics,
  type AgentComparisonRow,
} from '../api/client';
import { navigateToSession, navigateToSessionMessage } from './router.svelte';
import { analyticsFilters } from './analytics-filters.svelte';
import { latestRequest } from './latest-request';
import {
  buildAnalyticsCsv,
  downloadAnalyticsCsv,
} from '../analytics-state';

type PanelKey =
  | 'summary'
  | 'headlines'
  | 'depth'
  | 'context'
  | 'delegation'
  | 'friction'
  | 'markers'
  | 'git'
  | 'outcomes'
  | 'outcomeComparison'
  | 'activity'
  | 'projects'
  | 'tools'
  | 'skills'
  | 'skillConsultations'
  | 'hourOfWeek'
  | 'velocity'
  | 'agents';

const overviewExportPanels = ['summary', 'velocity', 'activity', 'projects', 'tools', 'agents'] as const;
const skillsExportPanels = ['skills', 'skillConsultations'] as const;
type ExportPanel = (typeof overviewExportPanels | typeof skillsExportPanels)[number];

type FiltersSnapshot = {
  from: string;
  to: string;
  project: string;
  agent: string;
};

class AnalyticsStore {
  private readonly versions: Record<Exclude<PanelKey, 'git' | 'outcomeComparison' | ExportPanel>, number> = {
    headlines: 0,
    depth: 0,
    context: 0,
    delegation: 0,
    friction: 0,
    markers: 0,
    outcomes: 0,
    hourOfWeek: 0,
  };
  private readonly exportRequests: Record<ExportPanel, ReturnType<typeof latestRequest>> = {
    summary: latestRequest(),
    velocity: latestRequest(),
    activity: latestRequest(),
    projects: latestRequest(),
    tools: latestRequest(),
    agents: latestRequest(),
    skills: latestRequest(),
    skillConsultations: latestRequest(),
  };
  private exportSlices = $state<Partial<Record<ExportPanel, string>>>({});
  private readonly gitRequests = latestRequest();
  private readonly outcomeComparisonRequests = latestRequest();
  private outcomeComparisonSlice: string | null = null;
  private unsubscribe: (() => void) | null = null;
  private subscriptionMode: 'overview' | 'skills' | 'git' | null = null;

  get from(): string { return analyticsFilters.from; }
  get to(): string { return analyticsFilters.to; }
  get project(): string { return analyticsFilters.project; }
  get agent(): string { return analyticsFilters.agent; }

  get projectOptions(): string[] { return analyticsFilters.projectOptions; }
  get agentOptions(): string[] { return analyticsFilters.agentOptions; }

  summary = $state<AnalyticsSummary | null>(null);
  headlines = $state<AnalyticsHeadlines | null>(null);
  sessionDepth = $state<AnalyticsSessionDepth | null>(null);
  context = $state<AnalyticsContext | null>(null);
  delegation = $state<AnalyticsDelegation | null>(null);
  friction = $state<AnalyticsFriction | null>(null);
  changeMarkers = $state<AnalyticsChangeMarkers | null>(null);
  /** The query `changeMarkers` answers. */
  private changeMarkersSlice: string | null = null;
  gitActivity = $state<AnalyticsGitActivity | null>(null);
  gitCommitScope = $state<GitCommitScope>('mine');
  outcomes = $state<AnalyticsOutcomes | null>(null);
  outcomeComparison = $state<AnalyticsOutcomeComparison | null>(null);
  outcomeComparisonPair = $state<[string, string]>(['claude', 'codex']);
  activity = $state<ActivityDataPoint[]>([]);
  projectBreakdowns = $state<ProjectBreakdown[]>([]);
  toolUsage = $state<ToolUsageStat[]>([]);
  skillUsageDaily = $state<SkillUsageDay[]>([]);
  skillConsultations = $state<SkillConsultationAnalytics | null>(null);
  hourOfWeek = $state<HourOfWeekDataPoint[]>([]);
  velocity = $state<VelocityMetrics | null>(null);
  agentComparison = $state<AgentComparisonRow[]>([]);

  coverage = $state<Record<PanelKey, AnalyticsCoverage | null>>({
    summary: null,
    headlines: null,
    depth: null,
    context: null,
    delegation: null,
    friction: null,
    markers: null,
    git: null,
    outcomes: null,
    outcomeComparison: null,
    activity: null,
    projects: null,
    tools: null,
    skills: null,
    skillConsultations: null,
    hourOfWeek: null,
    velocity: null,
    agents: null,
  });

  loading = $state<Record<PanelKey, boolean>>({
    summary: false,
    headlines: false,
    depth: false,
    context: false,
    delegation: false,
    friction: false,
    markers: false,
    git: false,
    outcomes: false,
    outcomeComparison: false,
    activity: false,
    projects: false,
    tools: false,
    skills: false,
    skillConsultations: false,
    hourOfWeek: false,
    velocity: false,
    agents: false,
  });

  errors = $state<Record<PanelKey, string | null>>({
    summary: null,
    headlines: null,
    depth: null,
    context: null,
    delegation: null,
    friction: null,
    markers: null,
    git: null,
    outcomes: null,
    outcomeComparison: null,
    activity: null,
    projects: null,
    tools: null,
    skills: null,
    skillConsultations: null,
    hourOfWeek: null,
    velocity: null,
    agents: null,
  });

  get filters(): FiltersSnapshot {
    return {
      from: this.from,
      to: this.to,
      project: this.project,
      agent: this.agent,
    };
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
    return params;
  }

  async initialize(): Promise<void> {
    this.bindFilterSubscription('overview');
    await analyticsFilters.initialize();
    await this.fetchAll();
  }

  async initializeGit(): Promise<void> {
    this.bindFilterSubscription('git');
    await analyticsFilters.initialize();
    await this.fetchGitView();
  }

  async initializeSkills(): Promise<void> {
    this.bindFilterSubscription('skills');
    await analyticsFilters.initialize();
    await this.fetchSkillsView();
  }

  private bindFilterSubscription(mode: 'overview' | 'skills' | 'git'): void {
    if (this.unsubscribe && this.subscriptionMode === mode) return;
    this.unsubscribe?.();
    this.subscriptionMode = mode;
    this.unsubscribe = analyticsFilters.subscribe(() => {
      if (mode === 'overview') void this.fetchAll();
      else if (mode === 'git') void this.fetchGitView();
      else void this.fetchSkillsView();
    });
  }

  dispose(): void {
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
    this.subscriptionMode = null;
  }

  async fetchAll(): Promise<void> {
    await Promise.all([
      this.fetchSummary(),
      this.fetchHeadlines(),
      this.fetchSessionDepth(),
      this.fetchContext(),
      this.fetchDelegation(),
      this.fetchFriction(),
      this.fetchChangeMarkers(),
      this.fetchActivity(),
      this.fetchProjects(),
      this.fetchTools(),
      this.fetchHourOfWeek(),
      this.fetchVelocity(),
      this.fetchAgents(),
    ]);
  }

  /** Everything the Skills sub-view shows: daily invocation volume and consultation evidence. */
  async fetchSkillsView(): Promise<void> {
    await Promise.all([
      this.fetchSkills(),
      this.fetchSkillConsultations(),
    ]);
  }

  async fetchSummary(): Promise<void> {
    const isCurrent = this.exportRequests.summary.begin();
    const params = this.queryParams;
    this.loading.summary = true;
    this.errors.summary = null;
    try {
      const result = await fetchAnalyticsSummary(params);
      if (!isCurrent()) return;
      this.summary = result;
      this.coverage.summary = result.coverage;
      this.exportSlices.summary = JSON.stringify(params);
    } catch (err) {
      if (!isCurrent()) return;
      console.error('Failed to load analytics summary:', err);
      this.errors.summary = 'Failed to load analytics summary.';
    } finally {
      if (isCurrent()) {
        this.loading.summary = false;
      }
    }
  }

  async fetchHeadlines(): Promise<void> {
    const version = ++this.versions.headlines;
    this.loading.headlines = true;
    this.errors.headlines = null;
    try {
      const result = await fetchAnalyticsHeadlines(this.queryParams);
      if (version !== this.versions.headlines) return;
      this.headlines = result;
    } catch (err) {
      if (version !== this.versions.headlines) return;
      console.error('Failed to load analytics headlines:', err);
      this.errors.headlines = 'Failed to load the overview headlines.';
    } finally {
      if (version === this.versions.headlines) {
        this.loading.headlines = false;
      }
    }
  }

  async fetchDelegation(): Promise<void> {
    const version = ++this.versions.delegation;
    this.loading.delegation = true;
    this.errors.delegation = null;
    try {
      const result = await fetchAnalyticsDelegation(this.queryParams);
      if (version !== this.versions.delegation) return;
      this.delegation = result;
    } catch (err) {
      if (version !== this.versions.delegation) return;
      console.error('Failed to load delegated work:', err);
      this.errors.delegation = 'Failed to load delegated work.';
    } finally {
      if (version === this.versions.delegation) {
        this.loading.delegation = false;
      }
    }
  }

  async fetchFriction(): Promise<void> {
    const version = ++this.versions.friction;
    this.loading.friction = true;
    this.errors.friction = null;
    try {
      const result = await fetchAnalyticsFriction(this.queryParams);
      if (version !== this.versions.friction) return;
      this.friction = result;
    } catch (err) {
      if (version !== this.versions.friction) return;
      console.error('Failed to load session friction:', err);
      this.errors.friction = 'Failed to load session friction.';
    } finally {
      if (version === this.versions.friction) {
        this.loading.friction = false;
      }
    }
  }

  /** Everything the Git sub-view shows: commits and pull requests, and what the spend produced. */
  async fetchGitView(): Promise<void> {
    await Promise.all([this.fetchGitActivity(), this.fetchOutcomes(), this.fetchOutcomeComparison()]);
  }

  async fetchOutcomeComparison(): Promise<void> {
    if (this.agent) {
      this.outcomeComparisonRequests.invalidate();
      this.outcomeComparison = null;
      this.outcomeComparisonSlice = null;
      this.loading.outcomeComparison = false;
      this.errors.outcomeComparison = null;
      return;
    }
    const isCurrent = this.outcomeComparisonRequests.begin();
    const [baseline, comparison] = this.outcomeComparisonPair;
    const params: Record<string, string> = {
      date_from: this.from,
      date_to: this.to,
      baseline,
      comparison,
    };
    if (this.project) params.project = this.project;
    const slice = JSON.stringify(params);
    if (slice !== this.outcomeComparisonSlice) this.outcomeComparison = null;
    this.loading.outcomeComparison = true;
    this.errors.outcomeComparison = null;
    try {
      const result = await fetchAnalyticsOutcomeComparison(params);
      if (!isCurrent()) return;
      this.outcomeComparison = result;
      this.outcomeComparisonSlice = slice;
    } catch (err) {
      if (!isCurrent()) return;
      console.error('Failed to load controlled outcome comparison:', err);
      this.errors.outcomeComparison = 'Failed to load agent outcome comparison.';
    } finally {
      if (isCurrent()) {
        this.loading.outcomeComparison = false;
      }
    }
  }

  async setOutcomeComparisonPair(baseline: string, comparison: string): Promise<void> {
    if (this.outcomeComparisonPair[0] === baseline && this.outcomeComparisonPair[1] === comparison) return;
    this.outcomeComparisonPair = [baseline, comparison];
    await this.fetchOutcomeComparison();
  }

  async fetchOutcomes(): Promise<void> {
    const version = ++this.versions.outcomes;
    this.loading.outcomes = true;
    this.errors.outcomes = null;
    try {
      const result = await fetchAnalyticsOutcomes(this.queryParams);
      if (version !== this.versions.outcomes) return;
      this.outcomes = result;
    } catch (err) {
      if (version !== this.versions.outcomes) return;
      console.error('Failed to load cost per outcome:', err);
      this.errors.outcomes = 'Failed to load cost per outcome.';
    } finally {
      if (version === this.versions.outcomes) {
        this.loading.outcomes = false;
      }
    }
  }

  async fetchGitActivity(): Promise<void> {
    const isCurrent = this.gitRequests.begin();
    this.loading.git = true;
    this.errors.git = null;
    try {
      const result = await fetchAnalyticsGitActivity({ ...this.queryParams, commit_scope: this.gitCommitScope });
      if (!isCurrent()) return;
      this.gitActivity = result;
    } catch (err) {
      if (!isCurrent()) return;
      console.error('Failed to load git activity:', err);
      this.errors.git = 'Failed to load git activity.';
    } finally {
      if (isCurrent()) {
        this.loading.git = false;
      }
    }
  }

  async setGitCommitScope(scope: GitCommitScope): Promise<void> {
    if (this.gitCommitScope === scope) return;
    this.gitCommitScope = scope;
    this.gitActivity = null;
    await this.fetchGitActivity();
  }

  async fetchChangeMarkers(): Promise<void> {
    const version = ++this.versions.markers;
    const params = this.queryParams;
    const slice = JSON.stringify(params);
    this.loading.markers = true;
    this.errors.markers = null;
    // WHY: Drop markers from the previous slice so an unsuccessful fetch cannot leave unrelated
    // annotations on the current chart.
    if (slice !== this.changeMarkersSlice) this.changeMarkers = null;
    try {
      const result = await fetchAnalyticsChangeMarkers(params);
      if (version !== this.versions.markers) return;
      this.changeMarkers = result;
      this.changeMarkersSlice = slice;
    } catch (err) {
      if (version !== this.versions.markers) return;
      console.error('Failed to load change markers:', err);
      this.errors.markers = 'Failed to load change markers.';
    } finally {
      if (version === this.versions.markers) {
        this.loading.markers = false;
      }
    }
  }

  async fetchContext(): Promise<void> {
    const version = ++this.versions.context;
    this.loading.context = true;
    this.errors.context = null;
    try {
      const result = await fetchAnalyticsContext(this.queryParams);
      if (version !== this.versions.context) return;
      this.context = result;
    } catch (err) {
      if (version !== this.versions.context) return;
      console.error('Failed to load context sizes:', err);
      this.errors.context = 'Failed to load context sizes.';
    } finally {
      if (version === this.versions.context) {
        this.loading.context = false;
      }
    }
  }

  async fetchSessionDepth(): Promise<void> {
    const version = ++this.versions.depth;
    this.loading.depth = true;
    this.errors.depth = null;
    try {
      const result = await fetchAnalyticsSessionDepth(this.queryParams);
      if (version !== this.versions.depth) return;
      this.sessionDepth = result;
    } catch (err) {
      if (version !== this.versions.depth) return;
      console.error('Failed to load session depth:', err);
      this.errors.depth = 'Failed to load session depth.';
    } finally {
      if (version === this.versions.depth) {
        this.loading.depth = false;
      }
    }
  }

  async fetchActivity(): Promise<void> {
    const isCurrent = this.exportRequests.activity.begin();
    const params = this.queryParams;
    this.loading.activity = true;
    this.errors.activity = null;
    try {
      const result = await fetchAnalyticsActivity(params);
      if (!isCurrent()) return;
      this.activity = result.data;
      this.coverage.activity = result.coverage;
      this.exportSlices.activity = JSON.stringify(params);
    } catch (err) {
      if (!isCurrent()) return;
      console.error('Failed to load analytics activity:', err);
      this.errors.activity = 'Failed to load activity.';
    } finally {
      if (isCurrent()) {
        this.loading.activity = false;
      }
    }
  }

  async fetchProjects(): Promise<void> {
    const isCurrent = this.exportRequests.projects.begin();
    const params = this.queryParams;
    this.loading.projects = true;
    this.errors.projects = null;
    try {
      const result = await fetchAnalyticsProjects(params);
      if (!isCurrent()) return;
      this.projectBreakdowns = result.data;
      this.coverage.projects = result.coverage;
      this.exportSlices.projects = JSON.stringify(params);
    } catch (err) {
      if (!isCurrent()) return;
      console.error('Failed to load analytics projects:', err);
      this.errors.projects = 'Failed to load project breakdown.';
    } finally {
      if (isCurrent()) {
        this.loading.projects = false;
      }
    }
  }

  async fetchTools(): Promise<void> {
    const isCurrent = this.exportRequests.tools.begin();
    const params = this.queryParams;
    this.loading.tools = true;
    this.errors.tools = null;
    try {
      const result = await fetchAnalyticsTools(params);
      if (!isCurrent()) return;
      this.toolUsage = result.data;
      this.coverage.tools = result.coverage;
      this.exportSlices.tools = JSON.stringify(params);
    } catch (err) {
      if (!isCurrent()) return;
      console.error('Failed to load analytics tools:', err);
      this.errors.tools = 'Failed to load tool usage.';
    } finally {
      if (isCurrent()) {
        this.loading.tools = false;
      }
    }
  }

  async fetchSkills(): Promise<void> {
    const isCurrent = this.exportRequests.skills.begin();
    const params = this.queryParams;
    this.loading.skills = true;
    this.errors.skills = null;
    try {
      const result = await fetchAnalyticsSkillsDaily(params);
      if (!isCurrent()) return;
      this.skillUsageDaily = result.data;
      this.coverage.skills = result.coverage;
      this.exportSlices.skills = JSON.stringify(params);
    } catch (err) {
      if (!isCurrent()) return;
      console.error('Failed to load skill analytics:', err);
      this.errors.skills = 'Failed to load skill analytics.';
    } finally {
      if (isCurrent()) {
        this.loading.skills = false;
      }
    }
  }

  async fetchSkillConsultations(): Promise<void> {
    const isCurrent = this.exportRequests.skillConsultations.begin();
    const params = this.queryParams;
    this.loading.skillConsultations = true;
    this.errors.skillConsultations = null;
    // WHY: Consultation rows include their filter denominator. Clear them when a new slice starts so a
    // failed replacement cannot misattribute the old rows.
    this.skillConsultations = null;
    this.coverage.skillConsultations = null;
    try {
      const result = await fetchAnalyticsSkillsHealth(params);
      if (!isCurrent()) return;
      this.skillConsultations = result.consultations;
      this.coverage.skillConsultations = result.coverage;
      this.exportSlices.skillConsultations = JSON.stringify(params);
    } catch (err) {
      if (!isCurrent()) return;
      console.error('Failed to load skill consultation analytics:', err);
      this.errors.skillConsultations = 'Failed to load skill consultation evidence.';
    } finally {
      if (isCurrent()) {
        this.loading.skillConsultations = false;
      }
    }
  }

  async fetchHourOfWeek(): Promise<void> {
    const version = ++this.versions.hourOfWeek;
    this.loading.hourOfWeek = true;
    this.errors.hourOfWeek = null;
    try {
      const result = await fetchAnalyticsHourOfWeek(this.queryParams);
      if (version !== this.versions.hourOfWeek) return;
      this.hourOfWeek = result.data;
      this.coverage.hourOfWeek = result.coverage;
    } catch (err) {
      if (version !== this.versions.hourOfWeek) return;
      console.error('Failed to load hour-of-week analytics:', err);
      this.errors.hourOfWeek = 'Failed to load hour-of-week view.';
    } finally {
      if (version === this.versions.hourOfWeek) {
        this.loading.hourOfWeek = false;
      }
    }
  }

  async fetchVelocity(): Promise<void> {
    const isCurrent = this.exportRequests.velocity.begin();
    const params = this.queryParams;
    this.loading.velocity = true;
    this.errors.velocity = null;
    try {
      const result = await fetchAnalyticsVelocity(params);
      if (!isCurrent()) return;
      this.velocity = result;
      this.coverage.velocity = result.coverage;
      this.exportSlices.velocity = JSON.stringify(params);
    } catch (err) {
      if (!isCurrent()) return;
      console.error('Failed to load analytics velocity:', err);
      this.errors.velocity = 'Failed to load velocity metrics.';
    } finally {
      if (isCurrent()) {
        this.loading.velocity = false;
      }
    }
  }

  async fetchAgents(): Promise<void> {
    const isCurrent = this.exportRequests.agents.begin();
    const params = this.queryParams;
    this.loading.agents = true;
    this.errors.agents = null;
    try {
      const result = await fetchAnalyticsAgents(params);
      if (!isCurrent()) return;
      this.agentComparison = result.data;
      this.coverage.agents = result.coverage;
      this.exportSlices.agents = JSON.stringify(params);
    } catch (err) {
      if (!isCurrent()) return;
      console.error('Failed to load agent comparison:', err);
      this.errors.agents = 'Failed to load agent comparison.';
    } finally {
      if (isCurrent()) {
        this.loading.agents = false;
      }
    }
  }

  // WHY: Delegate to the shared filters to synchronize the link and avoid a second fetch alongside the
  // subscriber.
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

  async drillDownToDay(date: string): Promise<void> {
    await this.setDateRange(date, date);
  }

  async drillDownToProject(project: string): Promise<void> {
    await this.setProject(project);
  }

  async drillDownToAgent(agent: string): Promise<void> {
    await this.setAgent(agent);
  }

  openSession(sessionId: string): void {
    navigateToSession(sessionId);
  }

  /** Open a session at one message, or at its start when the message is not known. */
  openSessionAt(sessionId: string, ordinal: number | null): void {
    if (ordinal === null) navigateToSession(sessionId);
    else navigateToSessionMessage(sessionId, ordinal);
  }

  get canExportOverview(): boolean {
    return this.canExport(overviewExportPanels);
  }

  get canExportSkills(): boolean {
    return this.canExport(skillsExportPanels);
  }

  private canExport(panels: readonly ExportPanel[]): boolean {
    const slice = JSON.stringify(this.queryParams);
    return panels.every(panel => this.exportSlices[panel] === slice && !this.loading[panel] && !this.errors[panel]);
  }

  exportCsv(): void {
    if (!this.canExportOverview) return;
    const csv = buildAnalyticsCsv({
      generatedAt: new Date().toISOString(),
      filters: this.filters,
      summary: this.summary,
      velocity: this.velocity,
      activity: this.activity,
      projects: this.projectBreakdowns,
      tools: this.toolUsage,
      agents: this.agentComparison,
    });
    downloadAnalyticsCsv(`agentmonitor-analytics-${this.from}-to-${this.to}.csv`, csv);
  }

  /** The Skills sub-view's export: daily invocation volume and consultation evidence. */
  exportSkillsCsv(): void {
    if (!this.canExportSkills) return;
    const csv = buildAnalyticsCsv({
      generatedAt: new Date().toISOString(),
      filters: this.filters,
      summary: null,
      velocity: null,
      activity: [],
      projects: [],
      tools: [],
      skills: this.skillUsageDaily,
      skillConsultations: this.skillConsultations,
      agents: [],
    });
    downloadAnalyticsCsv(`agentmonitor-skills-${this.from}-to-${this.to}.csv`, csv);
  }
}

export const analytics = new AnalyticsStore();
