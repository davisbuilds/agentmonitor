
/** One agent's usage in a Monitor total. `tokens_in` is uncached input only. */
export interface MonitorAgentUsage {
  tokens_in: number;
  tokens_out: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_usd: number;
}

export interface Stats {
  total_events: number;
  active_sessions: number;
  live_sessions: number;
  total_sessions: number;
  active_agents: number;
  /** Uncached input only; cached input is in `total_cache_read_tokens`. */
  total_tokens_in: number;
  total_tokens_out: number;
  total_cache_read_tokens: number;
  total_cache_write_tokens: number;
  total_cost_usd: number;
  usage_by_agent: Record<string, MonitorAgentUsage>;
  tool_breakdown: Record<string, number>;
  agent_breakdown: Record<string, number>;
  model_breakdown: Record<string, number>;
  branches: string[];
  quota_monitor?: QuotaMonitorData[];
  usage_monitor?: QuotaMonitorData[];
  /** On the SSE stats snapshot only: whether the server runs an older build than the one on disk. */
  server_build?: { tracked: boolean; stale: boolean };
  /** On the SSE stats snapshot only: models whose last week of usage bills as $0 for want of a rate card. */
  unpriced_models?: UnpricedModelUsage[];
  /** On the SSE stats snapshot only: upstream harness changes the server found in transcripts. */
  harness_drift?: HarnessDriftSummary;
}

interface HarnessDriftFindingBase {
  harness: string;
  first_seen_version: string | null;
  first_seen_at: string | null;
}

/** A record kind no parser knows. */
export interface UnknownKindFinding extends HarnessDriftFindingBase {
  signal: 'unknown_record_kind';
  record_kind: string;
  records: number;
  sources: number;
}

/** Records the parsers read carry something less often than they did, as shares from 0 to 1. */
export interface YieldDropFinding extends HarnessDriftFindingBase {
  signal: 'yield_drop';
  yield: string;
  label: string;
  rate: number;
  baseline_rate: number;
  opportunities: number;
}

/** Sessions a harness reported while they ran have left no transcript. */
export interface TranscriptsMissingFinding extends HarnessDriftFindingBase {
  signal: 'transcripts_missing';
  live_source: 'hook' | 'otel';
  sessions: number;
  with_transcript: number;
}

/** Input a harness sends over OTEL or event posts is being dropped under a name nothing lists as known. */
export interface DiscardedInputFinding extends HarnessDriftFindingBase {
  signal: 'discarded_input';
  channel: 'otel_log' | 'otel_metric' | 'event_post';
  name: string;
  outcome: 'unmapped' | 'no_session' | 'untyped' | 'refused';
  records: number;
  /** Of what the harness sent on the channel, from 0 to 1. */
  share: number;
  window_days: number;
}

export type HarnessDriftFinding = UnknownKindFinding | YieldDropFinding | TranscriptsMissingFinding | DiscardedInputFinding;

export interface HarnessDriftSummary {
  collected: boolean;
  /** Every open finding; `findings` lists only the newest. */
  total: number;
  findings: HarnessDriftFinding[];
}

export interface UnpricedModelUsage {
  model: string;
  usage_events: number;
  last_seen: string;
}

export interface QuotaMonitorWindow {
  used_percent: number;
  remaining_percent: number;
  resets_at: string | null;
  window_minutes: number | null;
}

export interface QuotaMonitorBucket {
  id: string;
  label: string | null;
  used_percent: number | null;
  remaining_percent: number | null;
  remaining_amount: number | null;
  resets_at: string | null;
  window_minutes: number | null;
  disabled: boolean;
  observed_at: string;
}

export interface QuotaMonitorCredits {
  has_credits: boolean;
  unlimited: boolean;
  balance: string | null;
}

export interface QuotaMonitorData {
  provider: 'claude' | 'codex' | 'antigravity';
  agent_type: 'claude_code' | 'codex' | 'antigravity';
  status: 'available' | 'unavailable' | 'error';
  source: string | null;
  updated_at: string | null;
  account_label: string | null;
  plan_type: string | null;
  limit_id: string | null;
  limit_name: string | null;
  error_message: string | null;
  buckets?: QuotaMonitorBucket[];
  primary: QuotaMonitorWindow | null;
  secondary: QuotaMonitorWindow | null;
  credits: QuotaMonitorCredits | null;
  /** The windows are last known after their own collector's refresh error, a reset, or the source's freshness limit. */
  stale?: boolean;
  /** When the windows were read. */
  windows_observed_at?: string | null;
}

export interface AgentEvent {
  id: number;
  event_id?: string;
  session_id: string;
  agent_type: string;
  event_type: string;
  tool_name?: string;
  status: string;
  tokens_in: number;
  tokens_out: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  model?: string;
  cost_usd?: number;
  project?: string;
  branch?: string;
  duration_ms?: number;
  created_at: string;
  client_timestamp?: string;
  metadata?: Record<string, unknown> | string;
  source?: string;
}

export interface Session {
  id: string;
  agent_id: string;
  agent_type: string;
  project?: string;
  branch?: string;
  status: string;
  started_at: string;
  ended_at?: string;
  last_event_at: string;
  /** Invocation mode. Null means the provider emits no signal. Only the Monitor sessions endpoint supplies this field. */
  mode?: 'interactive' | 'headless' | null;
  metadata?: Record<string, unknown> | string;
  event_count?: number;
  tokens_in?: number;
  tokens_out?: number;
  total_cost_usd?: number;
  files_edited?: number;
  lines_added?: number;
  lines_removed?: number;
  /** Projection fields from the session's browsing row. Only the Monitor sessions endpoints supply them; null when it has none. */
  title?: string | null;
  first_message?: string | null;
  context_used_tokens?: number | null;
  context_window_tokens?: number | null;
  context_pct?: number | null;
  integration_mode?: string | null;
  fidelity?: string | null;
  parent_session_id?: string | null;
}

export interface SelectOption {
  value: string;
  label: string;
}

export interface FilterOptions {
  agent_types: string[];
  event_types: string[];
  tool_names: string[];
  models: string[];
  projects: string[];
  branches: SelectOption[];
  sources: string[];
}

export type SessionCapabilityLevel = 'none' | 'summary' | 'full';

export interface SessionCapabilities {
  history: SessionCapabilityLevel;
  search: SessionCapabilityLevel;
  tool_analytics: SessionCapabilityLevel;
  live_items: SessionCapabilityLevel;
}

export interface BrowsingSession {
  id: string;
  project: string | null;
  agent: string;
  first_message: string | null;
  title: string | null;
  /** Nested subagent count supplied by the session list. */
  child_count?: number;
  started_at: string | null;
  ended_at: string | null;
  message_count: number;
  user_message_count: number;
  parent_session_id: string | null;
  relationship_type: string | null;
  /** The name the parent session uses for this subagent, such as a Codex agent path. */
  agent_handle?: string | null;
  capabilities: SessionCapabilities | null;
  integration_mode: string | null;
  fidelity: string | null;
  trace_coverage?: TraceQualityCoverage | null;
}

export interface LiveSession extends BrowsingSession {
  live_status: string | null;
  last_item_at: string | null;
  file_path: string | null;
  file_size: number | null;
  file_hash: string | null;
  /** Context-window occupancy. Null means the provider reported no usable measurement. */
  context_used_tokens: number | null;
  context_window_tokens: number | null;
  context_pct: number | null;
}

export interface LiveTurn {
  id: number;
  session_id: string;
  agent_type: string;
  source_turn_id: string | null;
  status: string | null;
  title: string | null;
  started_at: string | null;
  ended_at: string | null;
  created_at: string;
}

export interface LiveItem {
  id: number;
  session_id: string;
  turn_id: number | null;
  ordinal: number;
  source_item_id: string | null;
  kind: string;
  status: string | null;
  payload_json: string;
  created_at: string | null;
}

export interface LiveSettings {
  enabled: boolean;
  codex_mode: 'otel-only' | 'exporter';
  capture: {
    prompts: boolean;
    reasoning: boolean;
    tool_arguments: boolean;
  };
  diff_payload_max_bytes: number;
}

export interface Message {
  id: number;
  session_id: string;
  ordinal: number;
  role: string;
  /** JSON-encoded content block array. */
  content: string;
  timestamp: string | null;
  has_thinking: number;
  has_tool_use: number;
  content_length: number;
}

export interface SessionActivityBucket {
  bucket_index: number;
  start_ordinal: number | null;
  end_ordinal: number | null;
  message_count: number;
  user_message_count: number;
  assistant_message_count: number;
  first_timestamp: string | null;
  last_timestamp: string | null;
}

export interface SessionActivity {
  bucket_count: number;
  total_messages: number;
  first_timestamp: string | null;
  last_timestamp: string | null;
  timestamped_messages: number;
  untimestamped_messages: number;
  navigation_basis: 'timestamp' | 'ordinal' | 'mixed';
  data: SessionActivityBucket[];
}

export interface PinnedMessage {
  id: number;
  session_id: string;
  message_id: number | null;
  message_ordinal: number;
  role: string | null;
  content: string | null;
  message_timestamp: string | null;
  created_at: string;
  session_project: string | null;
  session_agent: string | null;
  session_first_message: string | null;
  session_title: string | null;
}

export interface ContentBlock {
  type: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: unknown;
  content?: string;
  is_error?: boolean;
  tool_use_id?: string;
  /** An inter-agent message's sender and recipient, as agent paths. */
  author?: string;
  recipient?: string;
  message_type?: string;
  /** The harness encrypted this message, so no text of it is kept. */
  encrypted?: boolean;
}

export interface SearchResult {
  session_id: string;
  message_id: number;
  message_ordinal: number;
  message_role: string;
  snippet: string;
  session_project: string | null;
  session_agent: string;
  session_started_at: string | null;
  session_ended_at: string | null;
  session_first_message: string | null;
  session_title: string | null;
}

export type SearchSort = 'recent' | 'relevance';

export interface AnalyticsSummary {
  total_sessions: number;
  total_messages: number;
  total_user_messages: number;
  daily_average_sessions: number;
  daily_average_messages: number;
  date_range: { earliest: string | null; latest: string | null };
  coverage: AnalyticsCoverage;
}

export interface ActivityDataPoint {
  date: string;
  sessions: number;
  messages: number;
  user_messages: number;
}

/** One Overview headline: the range's value, the period before's, and a value per day. */
export interface HeadlineMetric {
  value: number;
  prior: number | null;
  daily: number[];
}

export interface HeadlineToolErrors {
  agent: string;
  results: number;
  errors: number;
  rate: number | null;
  prior_rate: number | null;
}

export interface SessionDepthAgent {
  agent: string;
  sessions: number;
  unobservable_sessions: number;
  compacted_sessions: number;
  compactions: number;
  buckets: { none: number; one: number; few: number; many: number };
  median_messages: number | null;
  p90_messages: number | null;
  deepest: Array<{ id: string; title: string | null; project: string | null; started_at: string | null; compactions: number; messages: number }>;
}

export interface AnalyticsSessionDepth {
  agents: SessionDepthAgent[];
}

export interface ContextTokenSpread {
  p25: number;
  median: number;
  p75: number;
}

export interface ContextComposition {
  sessions: number;
  startup: { instructions: number | null; skills: number | null; memory: number | null; prompt: number; rest: number };
  growth: { user: number; assistant: number; tool_calls: number; tool_output: number; harness: number } | null;
}

export interface ContextAgent {
  agent: string;
  sessions: number;
  short_sessions: number;
  unobservable_sessions: number;
  startup_tokens: ContextTokenSpread | null;
  peak_tokens: ContextTokenSpread | null;
  largest: Array<{
    id: string; title: string | null; project: string | null; started_at: string | null;
    startup_tokens: number; peak_tokens: number; requests: number;
  }>;
  daily: Array<{ date: string; sessions: number; median_startup_tokens: number | null }>;
  composition: ContextComposition | null;
}

export interface AnalyticsContext {
  min_requests: number;
  agents: ContextAgent[];
}

export interface DelegationSplit {
  started: number;
  subagent: number;
  internal: number;
}

export interface DelegationDay {
  date: string;
  sessions: DelegationSplit;
  messages: DelegationSplit;
  cost_usd: DelegationSplit;
}

export interface AnalyticsDelegation {
  days: DelegationDay[];
  totals: { sessions: DelegationSplit; messages: DelegationSplit; cost_usd: DelegationSplit };
}

export type FrictionKind = 'failure_streak' | 'interruptions';

export interface FrictionSignal {
  kind: FrictionKind;
  count: number;
  ordinal: number | null;
}

export interface FrictionSession {
  id: string;
  title: string | null;
  first_message: string | null;
  project: string | null;
  agent: string;
  started_at: string | null;
  signals: FrictionSignal[];
}

export interface GitActivityDay {
  date: string;
  /** Commits sessions of each agent proved, by agent. */
  by_agent: Record<string, number>;
  outside: number;
}

export interface GitActivityAgent {
  agent: string;
  commits: number;
  sessions: number;
  prs_opened: number;
  prs_merged: number;
}

export interface GitActivityProject {
  project: string;
  commits: number;
  by_agent: Record<string, number>;
  outside: number;
}

export interface GitPullRequest {
  url: string;
  repo: string;
  number: number;
  opened_at: string;
  merged: boolean;
  session_id: string;
  agent: string;
  title: string | null;
  first_message: string | null;
}

export interface GitActivityCoverage {
  commits: number;
  proven: number;
  time_only: number;
  trailer_without_session: number;
}

export type GitCommitScope = 'mine' | 'all';

export interface AnalyticsGitActivity {
  days: GitActivityDay[];
  agents: GitActivityAgent[];
  projects: GitActivityProject[];
  pull_requests: GitPullRequest[];
  coverage: GitActivityCoverage;
  author_identity_configured?: boolean;
}

export interface SessionGitActivity {
  commits: Array<{ sha: string; subject: string; project: string; authored_at: string }>;
  pull_requests: Array<{ url: string; repo: string; number: number; opened_at: string; merged: boolean }>;
}

export interface ModelChangeMarker {
  kind: 'model';
  date: string;
  at: string;
  agent: string;
  model: string;
}

export interface InstructionsChangeMarker {
  kind: 'instructions';
  date: string;
  at: string;
  project: string;
  files: string[];
  commits: Array<{ sha: string; subject: string }>;
}

export type ChangeMarker = ModelChangeMarker | InstructionsChangeMarker;

/** Where a minute of spend went, in the order every view lists them (the server's OUTCOME_CLASSES). */
export type OutcomeClass = 'merged_pr' | 'direct' | 'other_landed' | 'not_landed' | 'nothing_after' | 'unobservable';
export type SizeBucket = '<200' | '200-499' | '500-999' | '1000+';

export interface OutcomeSpend {
  outcome: OutcomeClass;
  usd: number;
  share: number;
}

export interface OutcomeCostStats {
  prs: number;
  median_usd: number | null;
  p25_usd: number | null;
  p75_usd: number | null;
  p90_usd: number | null;
}

export interface OutcomeWeek extends OutcomeCostStats {
  /** Monday of the week, local time. */
  week: string;
  median_tokens: number | null;
  usd_per_mtok: number | null;
}

export interface OutcomeCoverage {
  observable_share: number | null;
  lookups: boolean;
  github_merged: number | null;
  github_linked: number | null;
  truncated_commit_lists: number;
  membership: { github: number; local: number; none: number };
}

export interface AnalyticsOutcomes {
  total_usd: number;
  spend: OutcomeSpend[];
  merged_prs: OutcomeCostStats & { all_in_usd: number | null };
  weeks: OutcomeWeek[];
  sizes: Array<{ bucket: SizeBucket; prs: number; median_usd: number | null }>;
  unknown_size: number;
  projects: Array<{ project: string; prs: number; median_usd: number; pooled_usd: number }>;
  coverage: OutcomeCoverage;
}

export interface AgentOutcomeStats {
  prs: number;
  median_usd: number | null;
  p25_usd: number | null;
  p75_usd: number | null;
  mean_usd: number | null;
  total_usd: number;
  median_tokens: number | null;
  usd_per_mtok: number | null;
  zero_cost_prs: number;
}

export interface AgentOverallOutcomeSummary extends AgentOutcomeStats {
  agent: string;
  sized_prs: number;
  unknown_size_prs: number;
}

export interface ComparableOutcomeCell {
  project: string;
  size_bucket: SizeBucket;
  baseline: AgentOutcomeStats;
  comparison: AgentOutcomeStats;
  median_diff_usd: number;
  median_ratio: number | null;
  combined_prs: number;
  combined_weight: number;
  overlap_weight: number;
}

export interface InsufficientOutcomeCell {
  project: string;
  size_bucket: SizeBucket;
  reason: 'below_min_cell_prs';
  baseline: AgentOutcomeStats;
  comparison: AgentOutcomeStats;
}

export interface SingleAgentOutcomeCell {
  project: string;
  size_bucket: SizeBucket;
  present_agent: string;
  stats: AgentOutcomeStats;
}

export interface AnalyticsOutcomeComparison {
  pair: { baseline: string; comparison: string };
  min_cell_prs: number;
  total_attributed_merged_prs: number;
  single_agent_prs: number;
  mixed_agent: {
    prs: number;
    share: number | null;
    median_usd: number | null;
    total_usd: number;
    by_agent_set: Array<{ agents: string[]; prs: number; median_usd: number | null }>;
  };
  unknown_size: {
    prs: number;
    share: number | null;
    median_usd: number | null;
    by_agent: Record<string, { prs: number; median_usd: number | null }>;
  };
  agents: AgentOverallOutcomeSummary[];
  summary: {
    status: 'comparable' | 'insufficient_overlap';
    reason: string | null;
    comparable_cells: number;
    comparable_prs: { baseline: number; comparison: number; total: number };
    coverage: {
      comparable_share_of_baseline_prs: number | null;
      comparable_share_of_comparison_prs: number | null;
      comparable_share_of_pair_prs: number | null;
    };
    controlled: {
      weighted_baseline_median_usd: number | null;
      weighted_comparison_median_usd: number | null;
      weighted_diff_usd: number | null;
      weighted_ratio: number | null;
      overlap_weighted_baseline_median_usd: number | null;
      overlap_weighted_comparison_median_usd: number | null;
      overlap_weighted_diff_usd: number | null;
      overlap_weighted_ratio: number | null;
    };
    raw_uncontrolled: {
      baseline_median_usd: number | null;
      comparison_median_usd: number | null;
      diff_usd: number | null;
      ratio: number | null;
    };
  };
  comparable_cells: ComparableOutcomeCell[];
  insufficient_cells: InsufficientOutcomeCell[];
  single_agent_cells: SingleAgentOutcomeCell[];
  filter: { date_from: string | null; date_to: string | null; project: string | null };
  coverage: {
    observable_share: number | null;
    lookups: boolean;
    github_merged: number | null;
    github_linked: number | null;
    truncated_commit_lists: number;
    membership: { github: number; local: number; none: number };
  };
}

export interface AnalyticsChangeMarkers {
  markers: ChangeMarker[];
}

export interface AnalyticsFriction {
  sessions: number;
  with_friction: number;
  failure_streaks: number;
  interruptions: number;
  recent: FrictionSession[];
}

export interface AnalyticsHeadlines {
  days: string[];
  prior_range: { from: string; to: string } | null;
  cost: HeadlineMetric & { per_session_usd: number | null; sessions_with_transcript: number; usage_sessions: number };
  prompts: HeadlineMetric;
  sessions: HeadlineMetric & { delegated_share: number; daily_delegated_share: Array<number | null> };
  tool_errors: HeadlineToolErrors[];
  active_hours: HeadlineMetric;
}

export interface ProjectBreakdown {
  project: string;
  session_count: number;
  message_count: number;
  user_message_count: number;
}

export interface ToolUsageStat {
  tool_name: string;
  category: string | null;
  count: number;
}

export interface SkillUsageBreakdown {
  skill_name: string;
  count: number;
}

export interface SkillUsageDay {
  date: string;
  total: number;
  skills: SkillUsageBreakdown[];
}

export interface SkillConsultationClassCounts {
  first_read: number;
  rehydration_after_compaction: number;
  repeat_no_compaction: number;
  unclassifiable: number;
}

export interface SkillConsultationVersionRow {
  version: string | null;
  attribution: 'exact' | 'approximate' | 'unknown';
  invocations: number;
  classes: SkillConsultationClassCounts;
}

export interface SkillConsultationRow {
  name: string;
  harness: string;
  invocations: number;
  classes: SkillConsultationClassCounts;
  sessionsInWindow: number;
  eligibleSessionsInWindow: number;
  sessionsWithFirstRead: number;
  firstReadEngagementRate: number | null;
  ineligibleSessionsByReason: Array<{ reason: string; sessions: number }>;
  projectBreadth: {
    distinctObservedProjects: number;
    sessions: Array<{ id: string; label: string; sessions: number }>;
  };
  versions: SkillConsultationVersionRow[];
  exposure: {
    jointlyEligiblePresentedSessions: number;
    presentedWithFirstRead: number;
    presentedWithoutFirstRead: number;
  };
}

export interface SkillConsultationAnalytics {
  asOf: string;
  windowSemantics: {
    interval: 'local_day_half_open';
    from: string | null;
    toExclusive: string | null;
    sessionMembership: 'observed_interval_overlap_or_in_window_occurrence';
    windowMembershipUnobservable: number;
  };
  byHarness: Array<{
    harness: string;
    detectionSemantics: 'explicit_skill_tool' | 'concrete_skill_path';
    skills: SkillConsultationRow[];
  }>;
  comparability: {
    status: 'single_harness' | 'comparable' | 'not_directly_comparable';
    limitingEvidence: string[];
  };
}

export interface SkillHealthResponse {
  data: Array<{
    name: string;
    invocations: number;
    neverFired: boolean;
    compatibilityOnly: boolean;
    crossHarnessComparable: boolean;
  }>;
  coverage: AnalyticsCoverage;
  dataSemantics: {
    data: 'phase_1_compatibility';
    window: 'session_start_legacy';
    compatibilityOnly: boolean;
    crossHarnessComparable: boolean;
  };
  consultations: SkillConsultationAnalytics;
}

export interface AnalyticsCapabilityBreakdown {
  full: number;
  summary: number;
  none: number;
  unknown: number;
}

export interface AnalyticsCoverage {
  metric_scope: 'all_sessions' | 'tool_analytics_capable';
  matching_sessions: number;
  included_sessions: number;
  excluded_sessions: number;
  fidelity_breakdown: {
    full: number;
    summary: number;
    unknown: number;
  };
  capability_breakdown: {
    history: AnalyticsCapabilityBreakdown;
    search: AnalyticsCapabilityBreakdown;
    tool_analytics: AnalyticsCapabilityBreakdown;
    live_items: AnalyticsCapabilityBreakdown;
  };
  note: string;
}

export interface HourOfWeekDataPoint {
  day_of_week: number;
  hour_of_day: number;
  session_count: number;
  message_count: number;
  user_message_count: number;
}

export interface TopSessionStat {
  id: string;
  project: string | null;
  agent: string;
  title: string | null;
  first_message: string | null;
  started_at: string | null;
  ended_at: string | null;
  message_count: number;
  user_message_count: number;
  tool_call_count: number;
  fidelity: string | null;
}

export interface VelocityMetrics {
  total_sessions: number;
  total_messages: number;
  total_user_messages: number;
  active_days: number;
  span_days: number;
  sessions_per_active_day: number;
  messages_per_active_day: number;
  sessions_per_calendar_day: number;
  messages_per_calendar_day: number;
  average_messages_per_session: number;
  average_user_messages_per_session: number;
  coverage: AnalyticsCoverage;
}

export interface AgentComparisonRow {
  agent: string;
  session_count: number;
  message_count: number;
  user_message_count: number;
  average_messages_per_session: number;
  full_fidelity_sessions: number;
  summary_fidelity_sessions: number;
  tool_analytics_capable_sessions: number;
  first_started_at: string | null;
  last_started_at: string | null;
}

export interface UsageSourceBreakdown {
  source: string;
  event_count: number;
  usage_event_count: number;
  session_count: number;
  cost_usd: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
}

export interface UsageCoverage {
  metric_scope: 'event_usage';
  matching_events: number;
  usage_events: number;
  missing_usage_events: number;
  matching_sessions: number;
  usage_sessions: number;
  sources_with_usage: number;
  source_breakdown: UsageSourceBreakdown[];
  note: string;
}

export interface UsageSummary {
  total_cost_usd: number;
  total_input_tokens: number;
  total_output_tokens: number;
  total_cache_read_tokens: number;
  total_cache_write_tokens: number;
  total_usage_events: number;
  total_sessions: number;
  active_days: number;
  span_days: number;
  average_cost_per_active_day: number;
  average_cost_per_session: number;
  cache_hit_rate: number;
  estimated_cache_savings_usd: number;
  pricing_known_events: number;
  pricing_unknown_events: number;
  unknown_model_events: number;
  prior_total_cost_usd: number;
  cost_delta_pct: number;
  peak_day: {
    date: string | null;
    cost_usd: number;
  };
  coverage: UsageCoverage;
}

export interface UsageDailyPoint {
  date: string;
  cost_usd: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  usage_events: number;
  session_count: number;
}

export interface UsageProjectBreakdown {
  project: string;
  cost_usd: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  usage_events: number;
  session_count: number;
}

export interface UsageModelBreakdown {
  model: string;
  canonical_model: string;
  provider: string;
  family: string;
  tier: string;
  known: boolean;
  deprecated: boolean;
  pricing_status: 'known' | 'deprecated' | 'unknown';
  cost_usd: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  usage_events: number;
  session_count: number;
}

/** One day of the date axis. `models` is empty on days with no usage. */
export interface UsageModelDailyPoint {
  date: string;
  models: UsageModelBreakdown[];
}

export interface UsageTierBreakdown {
  provider: string;
  tier: string;
  cost_usd: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  usage_events: number;
  session_count: number;
  unknown_model_events: number;
}

export interface UsageAgentBreakdown {
  agent: string;
  cost_usd: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  usage_events: number;
  session_count: number;
}

export interface UsageTopSessionRow {
  id: string;
  project: string | null;
  agent: string;
  title: string | null;
  first_message: string | null;
  started_at: string | null;
  ended_at: string | null;
  last_activity_at: string | null;
  message_count: number | null;
  user_message_count: number | null;
  fidelity: string | null;
  cost_usd: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  event_count: number;
  usage_events: number;
  primary_model: string;
  primary_tier: string;
  primary_provider: string;
  model_count: number;
  tier_costs: Array<{
    provider: string;
    tier: string;
    cost_usd: number;
    usage_events: number;
  }>;
  unknown_model_events: number;
  browsing_session_available: boolean;
}

export type UsageTierFeedbackConfidence = 'low' | 'medium' | 'high';

export interface UsageTierFeedbackReport {
  generated_at: string;
  window: {
    date_from: string | null;
    date_to: string | null;
    project: string | null;
    agent: string | null;
    model: string | null;
    provider: string | null;
    tier: string | null;
  };
  tier_mismatches: Array<{
    kind: 'high_cost_low_tier' | 'low_complexity_premium_tier';
    recommendation: string;
    confidence: UsageTierFeedbackConfidence;
    evidence: {
      provider: string;
      tier: string;
      session_count: number;
      total_cost_usd: number;
      average_cost_usd: number;
      sample_sessions: string[];
    };
  }>;
  cost_outliers: Array<{
    kind: 'unknown_model_spend';
    recommendation: string;
    confidence: UsageTierFeedbackConfidence;
    evidence: {
      total_cost_usd: number;
      share_of_window_cost: number;
      usage_events: number;
      sample_models: string[];
    };
  }>;
  confidence: UsageTierFeedbackConfidence;
  evidence: {
    total_cost_usd: number;
    usage_events: number;
    session_count: number;
    method: string;
  };
  human_review_required: true;
}

export type InsightKind = 'overview' | 'workflow' | 'usage';
export type InsightProvider = 'openai' | 'anthropic' | 'gemini';

export interface InsightInputSnapshot {
  analytics_activity: ActivityDataPoint[];
  analytics_projects: ProjectBreakdown[];
  analytics_tools: ToolUsageStat[];
  analytics_hour_of_week: HourOfWeekDataPoint[];
  analytics_top_sessions: TopSessionStat[];
  analytics_velocity: VelocityMetrics;
  analytics_agents: AgentComparisonRow[];
  usage_daily: UsageDailyPoint[];
  usage_projects: UsageProjectBreakdown[];
  usage_models: UsageModelBreakdown[];
  usage_tiers: UsageTierBreakdown[];
  usage_agents: UsageAgentBreakdown[];
  usage_top_sessions: UsageTopSessionRow[];
}

export interface Insight {
  id: number;
  kind: InsightKind;
  title: string;
  prompt: string | null;
  content: string;
  date_from: string;
  date_to: string;
  project: string | null;
  agent: string | null;
  provider: string;
  model: string;
  analytics_summary: AnalyticsSummary;
  analytics_coverage: AnalyticsCoverage;
  usage_summary: UsageSummary;
  usage_coverage: UsageCoverage;
  input_snapshot: InsightInputSnapshot;
  created_at: string;
}

export interface InsightGenerationStatus {
  default_provider: InsightProvider;
  providers: Record<InsightProvider, {
    configured: boolean;
    /** How a new insight would be generated: the user's own plan, a paid API key, or neither. */
    auth: 'subscription' | 'api_key' | null;
    /** What to set up before the provider can be used, or null when it can be. */
    setup: string | null;
    default_model: string;
  }>;
}

export interface TraceQualityAggregateMetrics {
  observation_count: number;
  error_count: number;
  total_tokens_in: number;
  total_tokens_out: number;
  total_cache_read_tokens: number;
  total_cache_write_tokens: number;
  total_cost_usd: number;
  total_duration_ms: number;
  first_observation_at: string | null;
  last_observation_at: string | null;
}

export interface TraceQualityScoreCoverage {
  scored_traces: number;
  unscored_traces: number;
  total_scores: number;
  trace_score_count: number;
  observation_score_count: number;
  numeric_score_count: number;
}

export type TraceQualityUsageCoverage = 'observed' | 'observed_zero' | 'unavailable';
export type TraceQualityCostCoverage = 'priced' | 'partial' | 'unpriced' | 'unavailable';
export type TraceQualityCostProvenance = 'reported' | 'estimated' | 'mixed' | 'unknown' | 'unavailable';
export type TraceQualityTimestampCoverage = 'exact' | 'approximate' | 'unavailable';
export type TraceQualityToolOutcomeCoverage = 'complete' | 'partial' | 'unrecorded' | 'not_applicable';

export interface TraceQualityCoverage {
  has_full_transcript?: boolean;
  has_tool_details?: boolean;
  has_token_usage?: boolean;
  has_cost?: boolean;
  has_parent_child_structure?: boolean;
  has_raw_input?: boolean;
  has_raw_output?: boolean;
  has_reasoning?: boolean;
  has_prompt_refs?: boolean;
  usage_coverage?: TraceQualityUsageCoverage;
  cost_coverage?: TraceQualityCostCoverage;
  cost_provenance?: TraceQualityCostProvenance;
  timestamp_coverage?: TraceQualityTimestampCoverage;
  tool_outcome_coverage?: TraceQualityToolOutcomeCoverage;
  projection_source?: string;
  projection_confidence?: 'high' | 'medium' | 'low' | 'unknown';
  [key: string]: unknown;
}

export interface TraceQualityReadCoverage {
  matching_traces: number;
  included_traces: number;
  excluded_low_coverage_traces: number;
  observations_with_usage: number;
  observations_missing_usage: number;
  usage_coverage_breakdown?: {
    observed: number;
    observed_zero: number;
    unavailable: number;
  };
  cost_coverage_breakdown?: {
    priced: number;
    partial: number;
    unpriced: number;
    unavailable: number;
  };
  timestamp_coverage_breakdown?: {
    exact: number;
    approximate: number;
    unavailable: number;
  };
  tool_outcome_coverage_breakdown?: {
    complete: number;
    partial: number;
    unrecorded: number;
    not_applicable: number;
  };
  score_coverage: TraceQualityScoreCoverage;
  note: string;
}

export interface TraceQualityTrace {
  id: string;
  session_id: string;
  browsing_session_id: string | null;
  source_trace_id: string | null;
  agent_type: string;
  name: string;
  status: string | null;
  project: string | null;
  branch: string | null;
  started_at: string | null;
  ended_at: string | null;
  duration_ms: number | null;
  metadata: Record<string, unknown>;
  tags: unknown[];
  coverage: TraceQualityCoverage;
  aggregate: TraceQualityAggregateMetrics;
  score_count: number;
  numeric_score_avg: number | null;
  created_at: string;
}

/** Summary-backed detail. Persisted prompt references and scores belong to the deferred export. */
export type TraceQualityTraceDetail = TraceQualityTrace;

export interface TraceQualityObservation {
  id: string;
  trace_id: string;
  parent_observation_id: string | null;
  session_id: string;
  source_kind: string;
  source_id: string | null;
  source_item_id: string | null;
  observation_type: string;
  name: string;
  status: string | null;
  status_message: string | null;
  severity: string | null;
  model: string | null;
  tool_name: string | null;
  started_at: string | null;
  ended_at: string | null;
  duration_ms: number | null;
  tokens_in: number;
  tokens_out: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_usd: number | null;
  input_hash: string | null;
  output_hash: string | null;
  input_summary: string | null;
  output_summary: string | null;
  payload_policy: string;
  metadata: Record<string, unknown>;
  created_at: string;
}

export interface TraceQualityObservationTreeNode extends TraceQualityObservation {
  children: TraceQualityObservationTreeNode[];
}

type Filters = Record<string, string>;

function qs(params: Record<string, string | number | boolean | undefined>): string {
  const entries = Object.entries(params).filter(([, v]) => v != null);
  if (entries.length === 0) return '';
  return '?' + new URLSearchParams(entries.map(([k, v]) => [k, String(v)])).toString();
}

/** A non-2xx API response, keeping the status so callers can tell 404 from failure. */
export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'ApiError';
  }
}

async function checkedJson<T>(res: Response, context: string): Promise<T> {
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new ApiError(`${context} failed (${res.status}): ${body}`, res.status);
  }
  return res.json();
}

/** The only filters Monitor stats honour: an agent and a start time. */
export function statsParams(filters: Filters = {}): Record<string, string> {
  const params: Record<string, string> = {};
  if (filters.agent_type) params.agent = filters.agent_type;
  if (filters.agent) params.agent = filters.agent;
  if (filters.since) params.since = filters.since;
  if (filters.date_from) params.since = filters.date_from;
  return params;
}

export async function fetchStats(filters: Filters = {}): Promise<Stats> {
  const res = await fetch(`/api/v2/monitor/stats${qs(statsParams(filters))}`);
  return checkedJson(res, 'fetchStats');
}

export async function fetchEvents(filters: Filters = {}, limit = 100): Promise<{ events: AgentEvent[]; total: number }> {
  const params: Record<string, string | number> = { limit };
  if (filters.offset) params.offset = filters.offset;
  if (filters.agent_type) params.agent = filters.agent_type;
  if (filters.agent) params.agent = filters.agent;
  if (filters.event_type) params.event_type = filters.event_type;
  if (filters.tool_name) params.tool_name = filters.tool_name;
  if (filters.session_id) params.session_id = filters.session_id;
  if (filters.branch) params.branch = filters.branch;
  if (filters.model) params.model = filters.model;
  if (filters.source) params.source = filters.source;
  if (filters.since) params.since = filters.since;
  if (filters.until) params.until = filters.until;

  const res = await fetch(`/api/v2/monitor/events${qs(params)}`);
  return checkedJson(res, 'fetchEvents');
}

export async function fetchMonitorSessions(filters: Filters = {}): Promise<{ sessions: Session[]; total: number }> {
  const params: Record<string, string> = {};
  if (filters.status) params.status = filters.status;
  if (filters.exclude_status) params.exclude_status = filters.exclude_status;
  if (filters.project) params.project = filters.project;
  if (filters.agent_type) params.agent = filters.agent_type;
  if (filters.agent) params.agent = filters.agent;
  if (filters.since) params.date_from = filters.since;
  if (filters.date_from) params.date_from = filters.date_from;
  if (filters.date_to) params.date_to = filters.date_to;
  if (filters.limit) params.limit = filters.limit;

  const res = await fetch(`/api/v2/monitor/sessions${qs(params)}`);
  return checkedJson(res, 'fetchMonitorSessions');
}

export async function fetchFilterOptions(): Promise<FilterOptions> {
  const res = await fetch('/api/v2/monitor/filter-options');
  return checkedJson(res, 'fetchFilterOptions');
}

export async function fetchSessionDetail(id: string, eventLimit = 10): Promise<{ session: Session; events: AgentEvent[] }> {
  const res = await fetch(`/api/v2/monitor/sessions/${encodeURIComponent(id)}?event_limit=${eventLimit}`);
  return checkedJson(res, 'fetchSessionDetail');
}

export async function fetchBrowsingSessions(params: Record<string, string | number | undefined> = {}): Promise<{ data: BrowsingSession[]; total: number; cursor?: string }> {
  const res = await fetch(`/api/v2/sessions${qs(params)}`);
  return checkedJson(res, 'fetchBrowsingSessions');
}

export async function fetchBrowsingSession(id: string): Promise<BrowsingSession> {
  const res = await fetch(`/api/v2/sessions/${id}`);
  return checkedJson(res, 'fetchBrowsingSession');
}

export async function fetchMessages(sessionId: string, params: { offset?: number; limit?: number; around_ordinal?: number } = {}): Promise<{ data: Message[]; total: number }> {
  const res = await fetch(`/api/v2/sessions/${sessionId}/messages${qs(params)}`);
  return checkedJson(res, 'fetchMessages');
}

export async function fetchSessionActivity(sessionId: string): Promise<SessionActivity> {
  const res = await fetch(`/api/v2/sessions/${sessionId}/activity`);
  return checkedJson(res, 'fetchSessionActivity');
}

export interface SessionContextBucket {
  first_request: number;
  requests: number;
  max_tokens: number;
  at: string | null;
  ordinal: number | null;
  compactions: number;
}

export interface SessionContextSeries {
  requests: number;
  startup_tokens: number | null;
  peak_tokens: number | null;
  buckets: SessionContextBucket[];
  compactions: number;
}

export async function fetchSessionContext(sessionId: string): Promise<SessionContextSeries> {
  const res = await fetch(`/api/v2/sessions/${sessionId}/context`);
  return checkedJson(res, 'fetchSessionContext');
}

export async function fetchSessionFriction(sessionId: string): Promise<{ signals: FrictionSignal[] }> {
  const res = await fetch(`/api/v2/sessions/${sessionId}/friction`);
  return checkedJson(res, 'fetchSessionFriction');
}

export async function fetchSessionChildren(id: string): Promise<{ data: BrowsingSession[] }> {
  const res = await fetch(`/api/v2/sessions/${id}/children`);
  return checkedJson(res, 'fetchSessionChildren');
}

export async function fetchPins(params: { project?: string } = {}): Promise<{ data: PinnedMessage[] }> {
  const res = await fetch(`/api/v2/pins${qs(params)}`);
  return checkedJson(res, 'fetchPins');
}

export async function fetchSessionPins(sessionId: string): Promise<{ data: PinnedMessage[] }> {
  const res = await fetch(`/api/v2/sessions/${sessionId}/pins`);
  return checkedJson(res, 'fetchSessionPins');
}

export async function pinSessionMessage(sessionId: string, messageId: number): Promise<PinnedMessage> {
  const res = await fetch(`/api/v2/sessions/${sessionId}/messages/${messageId}/pin`, {
    method: 'POST',
  });
  return checkedJson(res, 'pinSessionMessage');
}

export async function unpinSessionMessage(sessionId: string, messageId: number): Promise<{ removed: boolean; message_ordinal: number | null }> {
  const res = await fetch(`/api/v2/sessions/${sessionId}/messages/${messageId}/pin`, {
    method: 'DELETE',
  });
  return checkedJson(res, 'unpinSessionMessage');
}

export async function fetchLiveSettings(): Promise<LiveSettings> {
  const res = await fetch('/api/v2/live/settings');
  return checkedJson(res, 'fetchLiveSettings');
}

export async function fetchLiveSession(id: string): Promise<LiveSession> {
  const res = await fetch(`/api/v2/live/sessions/${id}`);
  return checkedJson(res, 'fetchLiveSession');
}

export async function fetchLiveTurns(sessionId: string): Promise<{ data: LiveTurn[] }> {
  const res = await fetch(`/api/v2/live/sessions/${sessionId}/turns`);
  return checkedJson(res, 'fetchLiveTurns');
}

export async function fetchLiveItems(
  sessionId: string,
  params: { cursor?: string; before?: string; tail?: boolean; limit?: number; kinds?: string } = {},
): Promise<{ data: LiveItem[]; total: number; cursor?: string; before_cursor?: string }> {
  const res = await fetch(`/api/v2/live/sessions/${sessionId}/items${qs(params)}`);
  return checkedJson(res, 'fetchLiveItems');
}

export async function searchMessages(params: { q: string; project?: string; agent?: string; sort?: SearchSort; limit?: number; cursor?: string }): Promise<{ data: SearchResult[]; total: number; cursor?: string }> {
  const res = await fetch(`/api/v2/search${qs(params)}`);
  return checkedJson(res, 'searchMessages');
}

export async function fetchAnalyticsSummary(params: Record<string, string | undefined> = {}): Promise<AnalyticsSummary> {
  const res = await fetch(`/api/v2/analytics/summary${qs(params)}`);
  return checkedJson(res, 'fetchAnalyticsSummary');
}

export async function fetchAnalyticsActivity(params: Record<string, string | number | undefined> = {}): Promise<{ data: ActivityDataPoint[]; coverage: AnalyticsCoverage }> {
  const res = await fetch(`/api/v2/analytics/activity${qs(params)}`);
  return checkedJson(res, 'fetchAnalyticsActivity');
}

export async function fetchAnalyticsProjects(params: Record<string, string | number | undefined> = {}): Promise<{ data: ProjectBreakdown[]; coverage: AnalyticsCoverage }> {
  const res = await fetch(`/api/v2/analytics/projects${qs(params)}`);
  return checkedJson(res, 'fetchAnalyticsProjects');
}

export async function fetchAnalyticsTools(params: Record<string, string | number | undefined> = {}): Promise<{ data: ToolUsageStat[]; coverage: AnalyticsCoverage }> {
  const res = await fetch(`/api/v2/analytics/tools${qs(params)}`);
  return checkedJson(res, 'fetchAnalyticsTools');
}

export async function fetchAnalyticsSkillsDaily(params: Record<string, string | number | undefined> = {}): Promise<{ data: SkillUsageDay[]; coverage: AnalyticsCoverage }> {
  const res = await fetch(`/api/v2/analytics/skills/daily${qs(params)}`);
  return checkedJson(res, 'fetchAnalyticsSkillsDaily');
}

export async function fetchAnalyticsSkillsHealth(params: Record<string, string | number | undefined> = {}): Promise<SkillHealthResponse> {
  const res = await fetch(`/api/v2/analytics/skills/health${qs(params)}`);
  return checkedJson(res, 'fetchAnalyticsSkillsHealth');
}

export async function fetchAnalyticsHourOfWeek(params: Record<string, string | number | undefined> = {}): Promise<{ data: HourOfWeekDataPoint[]; coverage: AnalyticsCoverage }> {
  const res = await fetch(`/api/v2/analytics/hour-of-week${qs(params)}`);
  return checkedJson(res, 'fetchAnalyticsHourOfWeek');
}

export async function fetchAnalyticsContext(params: Record<string, string | number | undefined> = {}): Promise<AnalyticsContext> {
  const res = await fetch(`/api/v2/analytics/context${qs(params)}`);
  return checkedJson(res, 'fetchAnalyticsContext');
}

export async function fetchAnalyticsSessionDepth(params: Record<string, string | number | undefined> = {}): Promise<AnalyticsSessionDepth> {
  const res = await fetch(`/api/v2/analytics/session-depth${qs(params)}`);
  return checkedJson(res, 'fetchAnalyticsSessionDepth');
}

export async function fetchAnalyticsDelegation(params: Record<string, string | number | undefined> = {}): Promise<AnalyticsDelegation> {
  const res = await fetch(`/api/v2/analytics/delegation${qs(params)}`);
  return checkedJson(res, 'fetchAnalyticsDelegation');
}

export async function fetchAnalyticsGitActivity(params: Record<string, string | number | undefined> = {}): Promise<AnalyticsGitActivity> {
  const res = await fetch(`/api/v2/analytics/git-activity${qs(params)}`);
  return checkedJson(res, 'fetchAnalyticsGitActivity');
}

export async function fetchSessionGitActivity(sessionId: string): Promise<SessionGitActivity> {
  const res = await fetch(`/api/v2/sessions/${sessionId}/git`);
  return checkedJson(res, 'fetchSessionGitActivity');
}

export async function fetchAnalyticsOutcomes(params: Record<string, string | number | undefined> = {}): Promise<AnalyticsOutcomes> {
  const res = await fetch(`/api/v2/analytics/outcomes${qs(params)}`);
  return checkedJson(res, 'fetchAnalyticsOutcomes');
}

export async function fetchAnalyticsOutcomeComparison(
  params: Record<string, string | number | undefined> = {},
): Promise<AnalyticsOutcomeComparison> {
  const res = await fetch(`/api/v2/analytics/outcome-comparison${qs(params)}`);
  return checkedJson(res, 'fetchAnalyticsOutcomeComparison');
}

export async function fetchAnalyticsChangeMarkers(params: Record<string, string | number | undefined> = {}): Promise<AnalyticsChangeMarkers> {
  const res = await fetch(`/api/v2/analytics/change-markers${qs(params)}`);
  return checkedJson(res, 'fetchAnalyticsChangeMarkers');
}

export async function fetchAnalyticsFriction(params: Record<string, string | number | undefined> = {}): Promise<AnalyticsFriction> {
  const res = await fetch(`/api/v2/analytics/friction${qs(params)}`);
  return checkedJson(res, 'fetchAnalyticsFriction');
}

export async function fetchAnalyticsHeadlines(params: Record<string, string | number | undefined> = {}): Promise<AnalyticsHeadlines> {
  const res = await fetch(`/api/v2/analytics/headlines${qs(params)}`);
  return checkedJson(res, 'fetchAnalyticsHeadlines');
}

export async function fetchAnalyticsVelocity(params: Record<string, string | number | undefined> = {}): Promise<VelocityMetrics> {
  const res = await fetch(`/api/v2/analytics/velocity${qs(params)}`);
  return checkedJson(res, 'fetchAnalyticsVelocity');
}

export async function fetchAnalyticsAgents(params: Record<string, string | number | undefined> = {}): Promise<{ data: AgentComparisonRow[]; coverage: AnalyticsCoverage }> {
  const res = await fetch(`/api/v2/analytics/agents${qs(params)}`);
  return checkedJson(res, 'fetchAnalyticsAgents');
}

export async function fetchUsageSummary(params: Record<string, string | number | undefined> = {}, init: RequestInit = {}): Promise<UsageSummary> {
  const res = await fetch(`/api/v2/usage/summary${qs(params)}`, init);
  return checkedJson(res, 'fetchUsageSummary');
}

export async function fetchUsageDaily(params: Record<string, string | number | undefined> = {}, init: RequestInit = {}): Promise<{ data: UsageDailyPoint[]; coverage: UsageCoverage }> {
  const res = await fetch(`/api/v2/usage/daily${qs(params)}`, init);
  return checkedJson(res, 'fetchUsageDaily');
}

export async function fetchUsageProjects(params: Record<string, string | number | undefined> = {}, init: RequestInit = {}): Promise<{ data: UsageProjectBreakdown[]; coverage: UsageCoverage }> {
  const res = await fetch(`/api/v2/usage/projects${qs(params)}`, init);
  return checkedJson(res, 'fetchUsageProjects');
}

export async function fetchUsageModels(params: Record<string, string | number | undefined> = {}, init: RequestInit = {}): Promise<{ data: UsageModelBreakdown[]; coverage: UsageCoverage }> {
  const res = await fetch(`/api/v2/usage/models${qs(params)}`, init);
  return checkedJson(res, 'fetchUsageModels');
}

export async function fetchUsageModelsDaily(params: Record<string, string | number | undefined> = {}, init: RequestInit = {}): Promise<{ data: UsageModelDailyPoint[]; coverage: UsageCoverage }> {
  const res = await fetch(`/api/v2/usage/models/daily${qs(params)}`, init);
  return checkedJson(res, 'fetchUsageModelsDaily');
}

export interface UsagePlanValueStat {
  n: number;
  median: number;
  min: number;
  max: number;
}

export type UsagePlanValuePlanState = 'single' | 'unknown' | 'straddles_plan_change' | 'partially_declared';
export type UsagePlanValueEnded = 'reset' | 'superseded' | 'plan_changed';
export type UsagePlanValueExcludedReason = 'straddles_plan_change' | 'partially_declared' | 'pool_models_unknown'
  | 'movement_below_minimum' | 'used_elsewhere' | 'unpriced_usage';

export interface UsagePlanValueCycle {
  provider: string;
  bucket_id: string;
  window_minutes: number | null;
  account: string | null;
  window_start: string;
  resets_at: string;
  open: boolean;
  ended: UsagePlanValueEnded | null;
  ended_at: string | null;
  plan: string | null;
  plan_source: 'observed' | 'declared' | null;
  plan_state: UsagePlanValuePlanState;
  plan_conflict: { observed_plan: string; declared_plan: string } | null;
  sources: string[];
  runs: number;
  observed_fraction: number;
  first_used_percent: number | null;
  peak_used_percent: number | null;
  movement_points: number;
  unexplained_points: number | null;
  unexplained_share: number | null;
  decreases: { count: number; largest_points: number };
  usage: {
    events: number;
    unpriced_events: number;
    unpriced_tokens: number;
    unpriced_event_share: number | null;
    unpriced_token_share: number | null;
    api_usd: number;
    tokens: { input: number; output: number; cache_read: number; cache_write: number };
    models: Array<{ model: string; events: number; api_usd: number; tokens: number; cost_share: number | null }>;
  };
  used_elsewhere: boolean;
  unpriced_usage: boolean;
  api_usd_per_100_percent: number | null;
  api_usd_per_100_percent_floor: number | null;
  excluded_reason: UsagePlanValueExcludedReason | null;
  price: { monthly_usd: number; weekly_usd: number; multiple: number | null; multiple_floor: number | null } | null;
  in_summary: boolean;
}

export interface UsagePlanValueSummary {
  provider: string;
  bucket_id: string;
  window_minutes: number | null;
  account: string | null;
  plan: string | null;
  plan_sources: Array<'observed' | 'declared' | null>;
  plan_state: UsagePlanValuePlanState;
  cycles: number;
  included_cycles: number;
  open_cycles: number;
  ended_early_cycles: number;
  used_elsewhere_cycles: number;
  unpriced_cycles: number;
  excluded: Partial<Record<UsagePlanValueExcludedReason, number>>;
  first_reset: string;
  last_reset: string;
  api_usd_per_100_percent: UsagePlanValueStat | null;
  api_usd_per_100_percent_floor: UsagePlanValueStat | null;
  price_multiple: UsagePlanValueStat | null;
  price_multiple_floor: UsagePlanValueStat | null;
  observed_fraction: UsagePlanValueStat | null;
  movement_points: number;
  unexplained_points: number | null;
  unexplained_share: number | null;
  api_usd: number;
  cycle_rows: UsagePlanValueCycle[];
}

export interface UsagePlanValueAccount {
  provider: string;
  observed_identity_count: number;
  status: 'observed' | 'assumed_single_account' | 'blocked';
  rests_on_assumption: boolean;
  reason: string | null;
}

/** GET /api/v2/usage/plan-value: what each quota window yielded, per provider, pool and plan. */
export interface UsagePlanValue {
  range: { date_from: string; date_to: string; defaulted: boolean; from: string; to_exclusive: string };
  analyzed_at: string;
  history: { rows_read: number; usage_rows_read: number; first_sampled_at: string | null; last_observed_at: string | null };
  plan_prices: { path: string; present: boolean; valid: boolean; errors: string[]; periods: number };
  accounts: UsagePlanValueAccount[];
  summaries: UsagePlanValueSummary[];
  pools: Array<{
    provider: string; bucket_id: string; usage_models: 'all' | 'gemini' | 'non_gemini' | 'unknown'; blocked: boolean;
    segments: number; eligible_segments: number; excluded_segments: Record<string, number>; stale_readings: number; outside_window_readings: number;
    runs: number; cycles: number; idle_cycles: number;
  }>;
  plan_conflicts: Array<{ provider: string; bucket_id: string; resets_at: string; observed_plan: string; declared_plan: string }>;
  parameters: {
    harness_by_provider: Record<string, string>;
    reset_tolerance_seconds: number;
    handoff_max_gap_minutes: number;
    usage_lag_minutes: number;
    minimum_movement_points: number;
    max_unexplained_share: number;
    max_unpriced_token_share: number;
    max_unpriced_event_share: number;
    price_convention: string;
  };
  definitions: Record<string, string>;
  limits: string[];
}

/** Every Usage panel from one server-side scan — see fetchUsageOverview. */
export interface UsageOverview {
  summary: UsageSummary;
  daily: UsageDailyPoint[];
  projects: UsageProjectBreakdown[];
  models: UsageModelBreakdown[];
  models_daily: UsageModelDailyPoint[];
  tiers: UsageTierBreakdown[];
  agents: UsageAgentBreakdown[];
  top_sessions: UsageTopSessionRow[];
  prior_costs: UsagePriorCosts;
  coverage: UsageCoverage;
}

/** Each breakdown's cost in the period before, keyed by project, model, `provider/tier`, agent. */
export interface UsagePriorCosts {
  range: { from: string; to: string } | null;
  projects: Record<string, number>;
  models: Record<string, number>;
  tiers: Record<string, number>;
  agents: Record<string, number>;
}

export interface UsageFacets {
  projects: string[];
  agents: string[];
  models: string[];
  providers: string[];
  tiers: string[];
}

export async function fetchUsageFacets(params: Record<string, string | number | undefined> = {}, init: RequestInit = {}): Promise<UsageFacets> {
  const res = await fetch(`/api/v2/usage/facets${qs(params)}`, init);
  return checkedJson(res, 'fetchUsageFacets');
}

export async function fetchUsageOverview(params: Record<string, string | number | undefined> = {}, init: RequestInit = {}): Promise<UsageOverview> {
  const res = await fetch(`/api/v2/usage/overview${qs(params)}`, init);
  return checkedJson(res, 'fetchUsageOverview');
}

export async function fetchUsagePlanValue(params: { date_from?: string; date_to?: string } = {}, init: RequestInit = {}): Promise<UsagePlanValue> {
  const res = await fetch(`/api/v2/usage/plan-value${qs(params)}`, init);
  return checkedJson(res, 'fetchUsagePlanValue');
}

export async function fetchUsageTiers(params: Record<string, string | number | undefined> = {}, init: RequestInit = {}): Promise<{ data: UsageTierBreakdown[]; coverage: UsageCoverage }> {
  const res = await fetch(`/api/v2/usage/tiers${qs(params)}`, init);
  return checkedJson(res, 'fetchUsageTiers');
}

export async function fetchUsageAgents(params: Record<string, string | number | undefined> = {}, init: RequestInit = {}): Promise<{ data: UsageAgentBreakdown[]; coverage: UsageCoverage }> {
  const res = await fetch(`/api/v2/usage/agents${qs(params)}`, init);
  return checkedJson(res, 'fetchUsageAgents');
}

export async function fetchUsageTopSessions(params: Record<string, string | number | undefined> = {}, init: RequestInit = {}): Promise<{ data: UsageTopSessionRow[]; coverage: UsageCoverage }> {
  const res = await fetch(`/api/v2/usage/top-sessions${qs(params)}`, init);
  return checkedJson(res, 'fetchUsageTopSessions');
}

export async function fetchUsageTierFeedback(params: Record<string, string | number | undefined> = {}): Promise<UsageTierFeedbackReport> {
  const res = await fetch(`/api/v2/usage/tier-feedback${qs(params)}`);
  return checkedJson(res, 'fetchUsageTierFeedback');
}

export async function fetchTraceQualityTraces(
  params: Record<string, string | number | boolean | undefined> = {},
): Promise<{ data: TraceQualityTrace[]; total: number; limit: number; offset: number; coverage: TraceQualityReadCoverage }> {
  const res = await fetch(`/api/v2/trace-quality/traces${qs(params)}`);
  return checkedJson(res, 'fetchTraceQualityTraces');
}

export async function fetchTraceQualityTrace(
  id: string,
): Promise<{ trace: TraceQualityTraceDetail; coverage: TraceQualityReadCoverage }> {
  const res = await fetch(`/api/v2/trace-quality/traces/${encodeURIComponent(id)}`);
  return checkedJson(res, 'fetchTraceQualityTrace');
}

export async function fetchTraceQualityObservations(
  traceId: string,
  params: { limit?: number; offset?: number } = {},
): Promise<{
  data: TraceQualityObservation[];
  tree: TraceQualityObservationTreeNode[];
  total: number;
  limit: number;
  offset: number;
  coverage: TraceQualityReadCoverage;
}> {
  const res = await fetch(`/api/v2/trace-quality/traces/${encodeURIComponent(traceId)}/observations${qs(params)}`);
  return checkedJson(res, 'fetchTraceQualityObservations');
}

export async function fetchInsights(params: Record<string, string | number | undefined> = {}): Promise<{ data: Insight[]; generation: InsightGenerationStatus }> {
  const res = await fetch(`/api/v2/insights${qs(params)}`);
  return checkedJson(res, 'fetchInsights');
}

export async function fetchInsight(id: number): Promise<Insight> {
  const res = await fetch(`/api/v2/insights/${id}`);
  return checkedJson(res, 'fetchInsight');
}

export async function generateInsight(params: {
  kind: InsightKind;
  date_from: string;
  date_to: string;
  project?: string;
  agent?: string;
  prompt?: string;
  provider?: InsightProvider;
  model?: string;
  auth?: 'subscription' | 'api_key';
}): Promise<Insight> {
  const res = await fetch('/api/v2/insights/generate', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(params),
  });
  return checkedJson(res, 'generateInsight');
}

export async function deleteInsight(id: number): Promise<{ removed: boolean }> {
  const res = await fetch(`/api/v2/insights/${id}`, {
    method: 'DELETE',
  });
  return checkedJson(res, 'deleteInsight');
}

export async function fetchV2Projects(): Promise<{ data: string[] }> {
  const res = await fetch('/api/v2/projects');
  return checkedJson(res, 'fetchV2Projects');
}

export async function fetchV2Agents(): Promise<{ data: string[] }> {
  const res = await fetch('/api/v2/agents');
  return checkedJson(res, 'fetchV2Agents');
}

// WHY: Keep benchmark-inclusive reads on this surface so ordinary activity views remain segregated.

export type BenchmarkCostBasis = 'captured' | 'derived' | 'unpriced';
export type BenchmarkVerdict =
  | 'value-pick' | 'on-frontier' | 'dominated' | 'trivial-only' | 'unreliable';

export interface BenchmarkStudySummary {
  study_id: string;
  study: string;
  suite: string | null;
  arm_count: number;
  cell_count: number;
  tasks: string[];
  date_from: string | null;
  date_to: string | null;
  total_cost_usd: number | null;
  cost_basis: BenchmarkCostBasis;
}

export interface BenchmarkArm {
  canonical_model: string;
  reasoning_effort: string | null;
  label: string;
  n: number;
  mean_score: number;
  cost_per_trial: number | null;
  cost_basis: BenchmarkCostBasis;
  mean_t_agent_s: number;
  cache_reads: number;
  native: boolean;
  pareto: boolean;
  dominated_by: string | null;
  verdict: BenchmarkVerdict;
  excluded_trials: number;
  noop_trials: number;
  token_basis: string | null;
  usage_evidence_grade: string | null;
  ranking_eligible: boolean | null;
  ranking_exclusion_reason: string | null;
}

export interface BenchmarkStudyDetail {
  study_id: string;
  study: string;
  suite: string | null;
  tasks: string[];
  expected_trials: number;
  arms: BenchmarkArm[];
}

export async function fetchBenchmarkStudies(): Promise<{ data: BenchmarkStudySummary[] }> {
  const res = await fetch('/api/v2/benchmarks');
  return checkedJson(res, 'fetchBenchmarkStudies');
}

export async function fetchBenchmarkStudy(studyId: string): Promise<BenchmarkStudyDetail> {
  const res = await fetch(`/api/v2/benchmarks/${encodeURIComponent(studyId)}`);
  return checkedJson(res, 'fetchBenchmarkStudy');
}
