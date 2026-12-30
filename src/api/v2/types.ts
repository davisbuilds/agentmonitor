import type { ProjectionCapabilities } from '../../live/projector.js';
import type { MonitorAgentUsage } from '../../db/queries.js';
import type { OutcomeClass, OutcomeComparisonReport, SizeBucket } from '../../analytics/outcomes.js';
import type { CodexCatalogSource } from '../../skills/context-observations.js';
import type {
  TraceQualityCoverage,
  TraceQualityFindingKind,
  TraceQualityFindingSeverity,
  TraceQualityObservationRow,
  TraceQualityPromptRefRow,
  TraceQualityScoreRow,
  TraceQualityTraceRow,
} from '../../trace-quality/types.js';


export interface BrowsingSessionRow {
  id: string;
  project: string | null;
  agent: string;
  first_message: string | null;
  /** Optional name assigned by the harness or parent session. */
  title: string | null;
  started_at: string | null;
  ended_at: string | null;
  message_count: number;
  user_message_count: number;
  parent_session_id: string | null;
  relationship_type: string | null;
  /** The name the parent session uses for this subagent, such as a Codex agent path. */
  agent_handle: string | null;
  live_status: string | null;
  last_item_at: string | null;
  integration_mode: string | null;
  fidelity: string | null;
  capabilities: ProjectionCapabilities | null;
  file_path: string | null;
  file_size: number | null;
  file_hash: string | null;
  /** Occupancy is unknown when the live session has supplied no context-window evidence. */
  context_used_tokens: number | null;
  context_window_tokens: number | null;
  context_pct: number | null;
  child_count?: number;
  trace_coverage?: TraceQualityCoverage | null;
}

export interface BrowsingSessionDbRow
  extends Omit<BrowsingSessionRow, 'capabilities' | 'context_pct' | 'child_count' | 'trace_coverage'> {
  child_count?: number;
  capabilities_json: string | null;
  live_status_authoritative?: number | null;
}

export type LiveSessionRow = BrowsingSessionRow;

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

export interface LiveTurnRow {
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

export interface LiveItemRow {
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

export interface LivePlanStep {
  id?: string;
  label: string;
  status?: string;
}

export interface LivePlanState {
  summary?: string;
  steps: LivePlanStep[];
}

export interface MessageRow {
  id: number;
  session_id: string;
  ordinal: number;
  role: string;
  /** JSON-encoded array of message content blocks. */
  content: string;
  timestamp: string | null;
  has_thinking: number;
  has_tool_use: number;
  content_length: number;
}

export interface ToolCallRow {
  id: number;
  message_id: number;
  session_id: string;
  tool_name: string;
  category: string | null;
  tool_use_id: string | null;
  input_json: string | null;
  subagent_session_id: string | null;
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

export interface PinnedMessageRow {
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

export interface CountResult {
  c: number;
}

export interface AnalyticsSummary {
  total_sessions: number;
  total_messages: number;
  total_user_messages: number;
  daily_average_sessions: number;
  daily_average_messages: number;
  date_range: {
    earliest: string | null;
    latest: string | null;
  };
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
  /** The same measure over the equal-length period just before; null without a range. */
  prior: number | null;
  /** One value per day of `AnalyticsHeadlines.days`. */
  daily: number[];
}

export interface HeadlineToolErrors {
  agent: string;
  /** Tool results whose outcome the agent records (success or error). */
  results: number;
  errors: number;
  /** errors / results; null with no results. */
  rate: number | null;
  prior_rate: number | null;
}

export interface AnalyticsHeadlines {
  days: string[];
  prior_range: { from: string; to: string } | null;
  cost: HeadlineMetric & {
    /** Cost per session, over the usage sessions that have a transcript; null with none. */
    per_session_usd: number | null;
    sessions_with_transcript: number;
    usage_sessions: number;
  };
  prompts: HeadlineMetric;
  sessions: HeadlineMetric & {
    /** Share of the range's session rows that are delegated work (subagents, Codex app jobs). */
    delegated_share: number;
    daily_delegated_share: Array<number | null>;
  };
  /** One entry per agent with recorded tool outcomes; never pooled across agents. */
  tool_errors: HeadlineToolErrors[];
  /** Inferred: time with agent activity, each gap between messages capped at 15 minutes. */
  active_hours: HeadlineMetric;
}

/** One agent's session depth: how far its sessions ran, read as depth, not as trouble. */
export interface SessionDepthAgent {
  agent: string;
  /** Sessions someone started whose transcript can show compactions. */
  sessions: number;
  /** Started sessions with no transcript to show compactions (telemetry-only rows). */
  unobservable_sessions: number;
  compacted_sessions: number;
  compactions: number;
  /** Sessions by compaction count: none, one, two or three, four or more. */
  buckets: { none: number; one: number; few: number; many: number };
  /** Messages per session, over `sessions`; null with none. */
  median_messages: number | null;
  p90_messages: number | null;
  /** Up to three sessions that compacted most, then ran longest. */
  deepest: Array<{ id: string; title: string | null; project: string | null; started_at: string | null; compactions: number; messages: number }>;
}

/** Per agent, never pooled: each compacts at its own context window. */
export interface AnalyticsSessionDepth {
  agents: SessionDepthAgent[];
}

/** A spread of per-session prompt sizes in tokens: nearest-rank quartiles. */
export interface ContextTokenSpread {
  p25: number;
  median: number;
  p75: number;
}

/**
 * What the measured sessions' context was made of. An estimate: stored message text is sized in
 * characters, and at start-up converted at four characters a token against the first request's
 * measured size. Every share is the mean over `sessions` of each session's own share.
 */
export interface ContextComposition {
  /** Measured sessions with stored messages. */
  sessions: number;
  /** Shares of a session's start-up tokens; they sum to 1. */
  startup: {
    /** The user's instruction files, skill list and memory. Null when no session's transcript records such a block. */
    instructions: number | null;
    skills: number | null;
    memory: number | null;
    /** The user's own text before the first reply. */
    prompt: number;
    /** The remainder: the harness's prompt and tool definitions, and whatever the transcript does not record. */
    rest: number;
  };
  /** Shares of the characters a session added from its first reply on, over the sessions that added any; null with none. */
  growth: { user: number; assistant: number; tool_calls: number; tool_output: number; harness: number } | null;
}

/** One agent's context sizes: what its sessions hold before any work, and at their largest. */
export interface ContextAgent {
  agent: string;
  /** Sessions someone started that recorded at least `min_requests` request sizes. */
  sessions: number;
  /** Started sessions that recorded fewer requests than that: one-shot runs, left out. */
  short_sessions: number;
  /** Started sessions with no recorded request size (telemetry only, or never imported). */
  unobservable_sessions: number;
  /** The first request's prompt size per session, over `sessions`; null with none. */
  startup_tokens: ContextTokenSpread | null;
  /** The largest request's prompt size per session, over `sessions`; null with none. */
  peak_tokens: ContextTokenSpread | null;
  /** Up to three sessions with the largest peak. */
  largest: Array<{
    id: string; title: string | null; project: string | null; started_at: string | null;
    startup_tokens: number; peak_tokens: number; requests: number;
  }>;
  /** Every day of the range, by the day its sessions started; the median is null on a day with none. */
  daily: Array<{ date: string; sessions: number; median_startup_tokens: number | null }>;
  /** Null when no measured session has stored messages. */
  composition: ContextComposition | null;
}

/** A run of a session's consecutive requests, drawn as one column. */
export interface SessionContextBucket {
  /** Position of the run's first request, from 0. */
  first_request: number;
  requests: number;
  /** The largest prompt in the run, in tokens. */
  max_tokens: number;
  /** When the run's first request was made. */
  at: string | null;
  /** The latest message at or before the run's first request, to open the session there; null when not known. */
  ordinal: number | null;
  /** Compactions the transcript records between the run's first request and the next run's. */
  compactions: number;
}

/** One session's context over its own requests, from the usage its transcript import stored. */
export interface SessionContextSeries {
  /** Requests with a recorded prompt size; zero for a session known only from telemetry. */
  requests: number;
  /** The first request's prompt and the largest, in tokens; null with no requests. */
  startup_tokens: number | null;
  peak_tokens: number | null;
  /** The requests in order, in at most 90 runs of equal length. */
  buckets: SessionContextBucket[];
  /** Compactions the transcript records, including any that cannot be placed in time. */
  compactions: number;
}

/** Per agent, never pooled: each harness loads its own prompt and has its own context window. */
export interface AnalyticsContext {
  /** A session counts once it has recorded this many requests. */
  min_requests: number;
  agents: ContextAgent[];
}

/** One measure split by who did the work: sessions someone started, or the work they delegated. */
export interface DelegationSplit {
  started: number;
  /** Subagents a session spawned. */
  subagent: number;
  /** Codex's own threads: approval reviews, app jobs. */
  internal: number;
}

export interface DelegationDay {
  date: string;
  /** Session rows by the day each started. */
  sessions: DelegationSplit;
  /** Messages, by the day their session started, as Activity counts them. */
  messages: DelegationSplit;
  /** Cost by the day it was spent, as Usage counts it. */
  cost_usd: DelegationSplit;
}

/** How much of the range's work was delegated, per day. */
export interface AnalyticsDelegation {
  days: DelegationDay[];
  totals: { sessions: DelegationSplit; messages: DelegationSplit; cost_usd: DelegationSplit };
}

/**
 * Evidence that a session met friction, inferred from its transcript and
 * telemetry: heuristics to look into, not a verdict. Both are independent of
 * how long a session ran, so a deep session is not read as a troubled one.
 */
export type FrictionKind = 'failure_streak' | 'interruptions';

export interface FrictionSignal {
  kind: FrictionKind;
  /** The longest run of tool calls that failed in a row, or the times the user interrupted. */
  count: number;
  /** The message where the signal starts, to open the session there; null when not known. */
  ordinal: number | null;
}

export interface FrictionSession {
  id: string;
  title: string | null;
  /** The opening of the first message, for a session with no title. */
  first_message: string | null;
  project: string | null;
  agent: string;
  started_at: string | null;
  signals: FrictionSignal[];
}

/** Friction over the range's started sessions, with the latest sessions that met it. */
export interface AnalyticsFriction {
  sessions: number;
  /** Sessions with at least one signal. */
  with_friction: number;
  /** Sessions with each signal. */
  failure_streaks: number;
  interruptions: number;
  recent: FrictionSession[];
}

/**
 * Commits and pull requests agents made, read from local git and credited to
 * a session only on evidence it left: the commit's hash in a result, or its
 * subject in a command. A commit no session proves counts as outside.
 */
export interface GitActivityDay {
  date: string;
  /** Commits sessions of each agent proved, by agent. */
  by_agent: Record<string, number>;
  outside: number;
}

export interface GitActivityAgent {
  agent: string;
  commits: number;
  /** Sessions that made at least one of them. */
  sessions: number;
  prs_opened: number;
  /** Of the pull requests this agent opened, those GitHub or a merge commit in local git shows merged. */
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
  /** Credited to a session by its hash or subject. */
  proven: number;
  /** A session committed close by, but nothing proved this commit was its. */
  time_only: number;
  /** Claude co-authored, by its trailer, with no session left to prove which. */
  trailer_without_session: number;
}

export interface AnalyticsGitActivity {
  days: GitActivityDay[];
  agents: GitActivityAgent[];
  projects: GitActivityProject[];
  /** The latest pull requests sessions opened in the range. */
  pull_requests: GitPullRequest[];
  coverage: GitActivityCoverage;
  /** Present on the personal commit view. An empty identity only shows proven session commits. */
  author_identity_configured?: boolean;
}

/** One session's commits and pull requests, for its viewer. */
export interface SessionGitActivity {
  commits: Array<{ sha: string; subject: string; project: string; authored_at: string }>;
  pull_requests: Array<{ url: string; repo: string; number: number; opened_at: string; merged: boolean }>;
}

/** An agent's first day on a model it went on to use: a change to how it works, marked on the timelines. */
export interface ModelChangeMarker {
  kind: 'model';
  /** Local day. */
  date: string;
  at: string;
  agent: string;
  model: string;
}

/** A project's commits on one day that changed its agent instructions (AGENTS.md, CLAUDE.md). */
export interface InstructionsChangeMarker {
  kind: 'instructions';
  date: string;
  /** The day's first such commit. */
  at: string;
  project: string;
  /** The instruction files they changed, as paths in the repository. */
  files: string[];
  commits: Array<{ sha: string; subject: string }>;
}

export type ChangeMarker = ModelChangeMarker | InstructionsChangeMarker;

export interface AnalyticsChangeMarkers {
  markers: ChangeMarker[];
}

/** One class of where the range's spend went. */
export interface OutcomeSpend {
  outcome: OutcomeClass;
  usd: number;
  /** Of the range's dollars. */
  share: number;
}

/** Cost per pull request merged in a span, from the spend allocated to it. */
export interface OutcomeCostStats {
  prs: number;
  median_usd: number | null;
  p25_usd: number | null;
  p75_usd: number | null;
  p90_usd: number | null;
}

/** Pull requests merged in one week (starting Monday, local time), by what they cost. */
export interface OutcomeWeek extends OutcomeCostStats {
  week: string;
  /** All four token kinds, per pull request. */
  median_tokens: number | null;
  /** The week's allocated dollars per million tokens: price, apart from quantity. */
  usd_per_mtok: number | null;
}

export interface OutcomeSize {
  bucket: SizeBucket;
  prs: number;
  median_usd: number | null;
}

export interface OutcomeProject {
  project: string;
  prs: number;
  median_usd: number;
  /** Pooled toward the overall figure as far as the project's few PRs warrant. */
  pooled_usd: number;
}

export interface OutcomeCoverage {
  /** Share of the range's dollars in sessions whose tool calls are stored. */
  observable_share: number | null;
  /** Whether GitHub lookups are on, which the next two need. */
  lookups: boolean;
  /** Pull requests GitHub says merged in the range, bots' left out; null with lookups off or a project or agent filter. */
  github_merged: number | null;
  /** Of those, how many any of the range's spend reached. */
  github_linked: number | null;
  /** Merged pull requests here whose commit list GitHub cut short. */
  truncated_commit_lists: number;
  /** Where the merged pull requests' commit lists came from. */
  membership: { github: number; local: number; none: number };
}

export interface AnalyticsOutcomes {
  /** The range's dollars, as Usage counts them. */
  total_usd: number;
  spend: OutcomeSpend[];
  /** Pull requests merged in the range, and their spend over all of it divided by them. */
  merged_prs: OutcomeCostStats & { all_in_usd: number | null };
  weeks: OutcomeWeek[];
  sizes: OutcomeSize[];
  /** Merged pull requests whose size GitHub has not given. */
  unknown_size: number;
  projects: OutcomeProject[];
  coverage: OutcomeCoverage;
}

export type AnalyticsOutcomeComparison = OutcomeComparisonReport;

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

export interface MonitorToolStat {
  tool_name: string;
  total_calls: number;
  error_count: number;
  error_rate: number;
  avg_duration_ms: number | null;
  by_agent: Record<string, number>;
}

export interface MonitorSessionRow {
  id: string;
  agent_id: string;
  agent_type: string;
  project: string | null;
  branch: string | null;
  status: string;
  started_at: string;
  ended_at: string | null;
  last_event_at: string;
  metadata: string | null;
  mode: 'interactive' | 'headless' | null;
  event_count: number;
  tokens_in: number;
  tokens_out: number;
  total_cost_usd: number;
  files_edited: number;
  lines_added: number;
  lines_removed: number;
  /** Projection fields from the session's `browsing_sessions` row; null when it has none. */
  title: string | null;
  first_message: string | null;
  context_used_tokens: number | null;
  context_window_tokens: number | null;
  context_pct: number | null;
  integration_mode: string | null;
  fidelity: string | null;
  parent_session_id: string | null;
}

export interface MonitorEventRow {
  id: number;
  event_id: string | null;
  schema_version: number;
  session_id: string;
  agent_type: string;
  event_type: string;
  tool_name: string | null;
  status: string;
  tokens_in: number;
  tokens_out: number;
  branch: string | null;
  project: string | null;
  duration_ms: number | null;
  created_at: string;
  client_timestamp: string | null;
  metadata: string | null;
  payload_truncated: number;
  model: string | null;
  cost_usd: number | null;
  cache_read_tokens: number;
  cache_write_tokens: number;
  source: string;
}

export interface MonitorQuotaWindow {
  used_percent: number;
  remaining_percent: number;
  resets_at: string | null;
  window_minutes: number | null;
}

export interface MonitorQuotaBucket {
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

export interface MonitorQuotaCredits {
  has_credits: boolean;
  unlimited: boolean;
  balance: string | null;
}

export interface MonitorQuotaSnapshot {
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
  buckets?: MonitorQuotaBucket[];
  primary: MonitorQuotaWindow | null;
  secondary: MonitorQuotaWindow | null;
  credits: MonitorQuotaCredits | null;
  /** The windows are last known after their own collector's refresh error, a reset, or the source's freshness limit. */
  stale: boolean;
  /** When the windows were read; null without windows. */
  windows_observed_at: string | null;
}

export interface MonitorStats {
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
  quota_monitor: MonitorQuotaSnapshot[];
  usage_monitor: MonitorQuotaSnapshot[];
}

export interface MonitorFilterOptions {
  agent_types: string[];
  event_types: string[];
  tool_names: string[];
  models: string[];
  projects: string[];
  branches: Array<{ value: string; label: string }>;
  sources: string[];
}

export interface MonitorTranscriptEvent {
  id: number;
  event_type: string;
  tool_name: string | null;
  status: string;
  tokens_in: number;
  tokens_out: number;
  model: string | null;
  cost_usd: number | null;
  duration_ms: number | null;
  created_at: string;
  client_timestamp: string | null;
  metadata: string | null;
}

export interface MonitorTranscriptEntry {
  role: 'system' | 'user' | 'assistant' | 'tool';
  type: string;
  tool_name?: string;
  detail?: string;
  status?: string;
  model?: string;
  tokens_in?: number;
  tokens_out?: number;
  cost_usd?: number;
  duration_ms?: number;
  timestamp: string;
}

export interface MonitorTranscriptRow {
  role: string;
  content: string;
  timestamp?: string;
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

export interface SkillHealthRow {
  name: string;
  /** Version installed when the skill was invoked (or currently installed, for
   *  never-fired skills); null when it cannot be resolved from the catalog. */
  version: string | null;
  /** True when at least one invocation's version was an approximate fallback. */
  versionApproximate: boolean;
  /** Total invocations in range (explicit Skill calls + Codex SKILL.md reads). */
  invocations: number;
  lastInvokedAt: string | null;
  neverFired: boolean;
  /** Invocations that could be assessed for misfire — explicit Skill calls with
   *  a linked assistant turn. Excludes Codex reads (no turn linkage). The
   *  denominator behind misfireRate; use it to weight the rate by sample size. */
  misfireEligible: number;
  /** Misfiring explicit invocations; null when none are misfire-eligible
   *  (e.g. a skill invoked only via Codex, which has no assistant-turn linkage). */
  misfires: number | null;
  /** misfires / misfireEligible; null when none are eligible. */
  misfireRate: number | null;
}

export interface SkillHealthCompatibilityRow extends SkillHealthRow {
  /** The row uses the phase-1 session-start window and must not be consumed as
   *  rich consultation analytics when multiple harnesses are pooled. */
  compatibilityOnly: boolean;
  /** False for mixed-harness rows because detection semantics differ. */
  crossHarnessComparable: boolean;
}

export type SkillConsultationClass =
  | 'first_read'
  | 'rehydration_after_compaction'
  | 'repeat_no_compaction'
  | 'unclassifiable';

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

export interface SkillConsultationComparability {
  status: 'single_harness' | 'comparable' | 'not_directly_comparable';
  limitingEvidence: string[];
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
  comparability: SkillConsultationComparability;
}

export interface SkillHealthDataSemantics {
  data: 'phase_1_compatibility';
  window: 'session_start_legacy';
  compatibilityOnly: boolean;
  crossHarnessComparable: boolean;
}

export interface SkillHealthResponse {
  data: SkillHealthCompatibilityRow[];
  coverage: AnalyticsCoverage;
  dataSemantics: SkillHealthDataSemantics;
  consultations: SkillConsultationAnalytics;
}

export type SkillExpectedRealizationHarness = 'claude' | 'codex';
export type SkillContextHarness = SkillExpectedRealizationHarness | 'antigravity';

export interface SkillExpectedRealizationMemberInput {
  name: string;
  descriptionFingerprint: string;
  version?: string | null;
  contentIdentity?: string | null;
}

export interface SkillExpectedRealizationMember {
  name: string;
  descriptionFingerprint: string;
  version: string | null;
  contentIdentity: string | null;
}

export interface SkillExpectedRealizationProvenance {
  producer: string;
  producerVersion: string;
  artifactId: string;
  artifactRevision: string;
  sourceUri: string;
}

interface SkillExpectedPolicyArtifactBase {
  artifactId: string;
  artifactRevision: string;
  contentHash: string;
  harness: SkillExpectedRealizationHarness;
  harnessVersion: string;
  model: string | null;
  modelVersion: string | null;
  contextWindowIdentity: string;
  runtimeRepresentation: string;
  limitValue: number;
  limitUnit: string;
  measurementMethod: string;
  observedAt: string;
  expiresAt: string;
  producer: string;
  producerVersion: string;
}

export interface SkillExpectedVendorPolicyArtifact
  extends SkillExpectedPolicyArtifactBase {
  kind: 'vendor_policy_snapshot';
  sourceUri: string;
  probeIdentity?: never;
}

export interface SkillExpectedProbePolicyArtifact
  extends SkillExpectedPolicyArtifactBase {
  kind: 'version_scoped_probe';
  probeIdentity: string;
  sourceUri?: never;
}

export type SkillExpectedPolicyArtifact =
  | SkillExpectedVendorPolicyArtifact
  | SkillExpectedProbePolicyArtifact;

export interface SkillExpectedRealizationInput {
  id: string;
  harness: SkillExpectedRealizationHarness;
  profileIdentity: string;
  profileComposition: string[];
  canonicalRevision: string;
  validFrom: string;
  validTo?: string | null;
  skills: SkillExpectedRealizationMemberInput[];
  policyArtifacts?: SkillExpectedPolicyArtifact[];
  provenance: SkillExpectedRealizationProvenance;
}

export interface SkillExpectedRealization
  extends Omit<SkillExpectedRealizationInput, 'validTo' | 'skills' | 'policyArtifacts'> {
  validTo: string | null;
  skills: SkillExpectedRealizationMember[];
  policyArtifacts: SkillExpectedPolicyArtifact[];
  contentHash: string;
}

export interface ExpectedRealizationValidationIssue {
  path: string;
  code: string;
  message: string;
}

export type ExpectedRealizationCreateResponse =
  | {
      ok: true;
      status: 'created' | 'replayed';
      realization: SkillExpectedRealization;
    }
  | {
      ok: false;
      status: 'invalid';
      code: 'invalid_expected_realization';
      issues: ExpectedRealizationValidationIssue[];
    }
  | {
      ok: false;
      status: 'conflict';
      code: 'expected_realization_content_conflict';
      existingContentHash: string;
    };

export type ExpectedRealizationAssociationResponse =
  | {
      ok: true;
      status: 'associated' | 'replayed';
      sessionId: string;
      realizationId: string;
    }
  | {
      ok: false;
      status: 'not_found';
      code: 'session_not_found' | 'expected_realization_not_found';
    }
  | {
      ok: false;
      status: 'invalid';
      code: 'invalid_association';
      issues: ExpectedRealizationValidationIssue[];
    }
  | {
      ok: false;
      status: 'unprocessable';
      code: 'expected_realization_harness_mismatch';
      sessionHarness: string;
      realizationHarness: string;
    }
  | {
      ok: false;
      status: 'conflict';
      code: 'session_expected_realization_conflict';
      existingRealizationId: string;
    };

export interface JsonObjectValidationErrorResponse {
  ok: false;
  status: 'invalid';
  code: 'invalid_json_object';
  issues: ExpectedRealizationValidationIssue[];
}

export interface ResourceIdMismatchResponse {
  ok: false;
  status: 'invalid';
  code: 'resource_id_mismatch';
  issues: ExpectedRealizationValidationIssue[];
}

export type ExpectedRealizationPutResponse =
  | ExpectedRealizationCreateResponse
  | JsonObjectValidationErrorResponse
  | ResourceIdMismatchResponse;

export type ExpectedRealizationAssociationPutResponse =
  | ExpectedRealizationAssociationResponse
  | JsonObjectValidationErrorResponse;

export type SkillContextCapability =
  | { observable: true }
  | { observable: false; reason: string };

export interface SessionSkillContextObservation {
  id: number;
  ordinal: number;
  kind: 'consultation' | 'compaction' | 'catalog_presentation' | 'instruction_load';
  source: string;
  observedAt: string | null;
  skillName: string | null;
  commandFingerprint: string | null;
  projectIdentity: string | null;
  reason: string | null;
  consultationClass: SkillConsultationClass | null;
}

export interface SkillCatalogPresentationEntry {
  ordinal: number;
  name: string;
  description: string | null;
  descriptionFingerprint: string | null;
  sourceLocation: string | null;
  sourceScope: string | null;
}

export interface SkillCatalogPresentationMeasurement {
  value: number;
  unit: string;
  method: string;
  exact: true;
}

export interface SkillExpectedRealizationReference {
  id: string;
  contentHash: string;
  profileIdentity: string;
  canonicalRevision: string;
  validFrom: string;
  validTo: string | null;
  provenance: SkillExpectedRealizationProvenance;
}

export type SkillExpectedComparison =
  | {
      status: 'compared';
      realization: SkillExpectedRealizationReference;
      matching: string[];
      omitted: string[];
      unexpected: string[];
      descriptionMismatched: Array<{
        name: string;
        expectedFingerprint: string;
        observedFingerprints: Array<string | null>;
      }>;
    }
  | {
      status: 'unavailable';
      reason:
        | 'no_expected_realization'
        | 'invalid_expected_realization'
        | 'presentation_unobservable'
        | 'catalog_scope_unverified'
        | 'occurrence_timestamp_unavailable'
        | 'realization_not_valid_for_occurrence';
    };

export type SkillCatalogBudget =
  | {
      status: 'available';
      used: number;
      limit: number;
      ratio: number;
      unit: string;
      measurementMethod: string;
      policyArtifactId: string;
      policyArtifactRevision: string;
      policyArtifactHash: string;
    }
  | {
      status: 'unknown';
      reason:
        | 'measurement_unavailable'
        | 'no_authoritative_limit'
        | 'limit_authority_unrecognized'
        | 'limit_authority_ambiguous'
        | 'policy_not_fresh'
        | 'policy_scope_mismatch'
        | 'incompatible_units'
        | 'incompatible_measurement_methods';
    };

export interface SkillCatalogPresentationOccurrence {
  catalogKind?: 'full' | 'delta';
  catalogSource?: CodexCatalogSource;
  catalogScope?: 'source' | 'harness';
  observationId: number;
  ordinal: number;
  source: string;
  observedAt: string | null;
  projectIdentity: string | null;
  fingerprint: string;
  entries: SkillCatalogPresentationEntry[];
  measurement: SkillCatalogPresentationMeasurement | null;
  truncation: 'observed' | 'not_observed' | 'unknown';
  runtime: {
    harnessVersion: string | null;
    model: string | null;
    modelVersion: string | null;
    contextWindowIdentity: string | null;
    representation: string | null;
  };
  comparison: SkillExpectedComparison;
  budget: SkillCatalogBudget;
}

export type SkillCatalogCurrentSource = {
  source: CodexCatalogSource;
  observedAt: string | null;
  projectIdentity: string | null;
} & (
  | { status: 'observed'; basis: 'full' | 'delta'; entries: SkillCatalogPresentationEntry[] }
  | { status: 'unknown'; reason: string }
);

export type SkillCatalogPresentationState = { current?: SkillCatalogCurrentSource[] } & (
  | {
      observable: true;
      occurrences: SkillCatalogPresentationOccurrence[];
    }
  | {
      observable: false;
      reason: string;
      occurrences: [];
      comparison: {
        status: 'unavailable';
        reason: 'presentation_unobservable';
      };
      budget: {
        status: 'unknown';
        reason: 'measurement_unavailable';
      };
    }
);

export interface SkillInstructionLoadOccurrence {
  ordinal: number;
  source: string;
  observedAt: string | null;
  filePath: string | null;
  memoryType: string | null;
  loadReason: string | null;
  triggerFilePath: string | null;
  parentFilePath: string | null;
}

export type SkillInstructionReachState =
  | {
      observable: true;
      occurrences: SkillInstructionLoadOccurrence[];
    }
  | {
      observable: false;
      reason:
        | 'instruction_load_signal_absent'
        | 'instrumented_no_events_received'
        | 'harness_signal_unavailable'
        | 'codex_context_evidence_unverified'
        | 'instruction_signal_unsupported'
        | 'instruction_payload_limit';
      occurrences: [];
    };

export type SessionExpectedRealizationState =
  | {
      status: 'associated';
      realization: SkillExpectedRealizationReference;
    }
  | {
      status: 'unavailable';
      reason: 'no_expected_realization' | 'invalid_expected_realization';
    };

export interface SessionSkillContext {
  sessionId: string;
  harness: SkillContextHarness;
  startedAt: string | null;
  endedAt: string | null;
  active: boolean;
  consultationClassification: SkillContextCapability;
  diagnostics?: string[];
  observations: SessionSkillContextObservation[];
  catalog: SkillCatalogPresentationState;
  expectedRealization: SessionExpectedRealizationState;
  instructions: SkillInstructionReachState;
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

export interface AnalyticsDataResponse<T> {
  data: T[];
  coverage: AnalyticsCoverage;
}

/** Every read contract consumed by the Analytics page, in one CLI-friendly payload. */
export interface AnalyticsOverview {
  summary: AnalyticsSummary;
  activity: AnalyticsDataResponse<ActivityDataPoint>;
  projects: AnalyticsDataResponse<ProjectBreakdown>;
  tools: AnalyticsDataResponse<ToolUsageStat>;
  skills_daily: AnalyticsDataResponse<SkillUsageDay>;
  skills_health: SkillHealthResponse;
  hour_of_week: AnalyticsDataResponse<HourOfWeekDataPoint>;
  top_sessions: AnalyticsDataResponse<TopSessionStat>;
  velocity: VelocityMetrics;
  agents: AnalyticsDataResponse<AgentComparisonRow>;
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


export type BenchmarkCostBasis = 'captured' | 'derived' | 'unpriced';
export type BenchmarkVerdict =
  | 'value-pick' | 'on-frontier' | 'dominated' | 'trivial-only' | 'unreliable';

/** One row in the Studies list — a single bake-off run. */
export interface BenchmarkStudySummary {
  /** Exact study-run identity supplied by OpenBench as study_sha256. */
  study_id: string;
  study: string;
  suite: string | null;
  arm_count: number;
  cell_count: number;
  tasks: string[];
  date_from: string | null;
  date_to: string | null;
  /** Null when any arm lacks pricing. */
  total_cost_usd: number | null;
  cost_basis: BenchmarkCostBasis;
}

/** One arm (model + effort) aggregated across its trials. */
export interface BenchmarkArm {
  canonical_model: string;
  reasoning_effort: string | null;
  label: string;
  n: number;
  mean_score: number;
  /** Null when any cell lacks pricing. */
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
  /** False if a cell was explicitly excluded, true if all cells were eligible, and null when upstream supplied no decision. */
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

/** Option lists for the five Usage filter dropdowns. */
export interface UsageFacets {
  projects: string[];
  agents: string[];
  models: string[];
  providers: string[];
  tiers: string[];
}

/** Every Usage-page panel from a single scan. Fields mirror the per-panel endpoints. */
/**
 * Each breakdown's cost over the equal-length period just before, keyed by the
 * row's identity: project, model, `provider/tier`, agent. A row the period
 * before lacks costs 0 there; without a date range there is no period before.
 */
export interface UsagePriorCosts {
  range: { from: string; to: string } | null;
  projects: Record<string, number>;
  models: Record<string, number>;
  tiers: Record<string, number>;
  agents: Record<string, number>;
}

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

export type UsageBudgetPeriod = 'day' | 'week' | 'month' | 'all_time';
export type UsageBudgetAlertState = 'ok' | 'info' | 'warning' | 'critical' | 'hard_stop_candidate';

export interface UsageBudgetThresholds {
  info: number;
  warning: number;
  critical: number;
  hard_stop_candidate: number;
}

export interface UsageBudgetFilters {
  project?: string;
  agent?: string;
  model?: string;
  provider?: string;
  tier?: string;
}

export interface UsageBudgetReport {
  name: string;
  period: UsageBudgetPeriod;
  limit_usd: number;
  spent_usd: number;
  remaining_usd: number;
  percent_used: number;
  state: UsageBudgetAlertState;
  thresholds: UsageBudgetThresholds;
  filters: UsageBudgetFilters;
  date_from: string | null;
  date_to: string | null;
  enforcing: false;
}

export interface UsageBudgetConfigStatus {
  path: string;
  present: boolean;
  valid: boolean;
  errors: string[];
}

export interface UsageBudgetsResponse {
  data: UsageBudgetReport[];
  config: UsageBudgetConfigStatus;
}

export interface UsagePlanValueParams {
  date_from?: string;
  date_to?: string;
}

export interface UsagePlanValueStat {
  n: number;
  median: number;
  min: number;
  max: number;
}

export type UsagePlanValuePlanState = 'single' | 'unknown' | 'straddles_plan_change' | 'partially_declared';
export type UsagePlanValuePlanSource = 'observed' | 'declared' | null;
export type UsagePlanValueEnded = 'reset' | 'superseded' | 'plan_changed';
export type UsagePlanValueExcludedReason = 'straddles_plan_change' | 'partially_declared' | 'pool_models_unknown'
  | 'movement_below_minimum' | 'used_elsewhere' | 'unpriced_usage';

export interface UsagePlanValueModelShare {
  model: string;
  events: number;
  api_usd: number;
  tokens: number;
  cost_share: number | null;
}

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
  plan_source: UsagePlanValuePlanSource;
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
    models: UsagePlanValueModelShare[];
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
  plan_sources: UsagePlanValuePlanSource[];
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

export type UsagePlanValueAccountStatus = 'observed' | 'assumed_single_account' | 'blocked';

export interface UsagePlanValueAccount {
  provider: string;
  observed_identity_count: number;
  status: UsagePlanValueAccountStatus;
  rests_on_assumption: boolean;
  reason: string | null;
}

export interface UsagePlanValuePool {
  provider: string;
  bucket_id: string;
  usage_models: 'all' | 'gemini' | 'non_gemini' | 'unknown';
  blocked: boolean;
  segments: number;
  eligible_segments: number;
  excluded_segments: Record<string, number>;
  stale_readings: number;
  outside_window_readings: number;
  runs: number;
  cycles: number;
  idle_cycles: number;
}

export interface UsagePlanValueResponse {
  range: { date_from: string; date_to: string; defaulted: boolean; from: string; to_exclusive: string };
  analyzed_at: string;
  history: {
    rows_read: number;
    usage_rows_read: number;
    first_sampled_at: string | null;
    last_observed_at: string | null;
  };
  plan_prices: { path: string; present: boolean; valid: boolean; errors: string[]; periods: number };
  accounts: UsagePlanValueAccount[];
  summaries: UsagePlanValueSummary[];
  pools: UsagePlanValuePool[];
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

export type UsageTierFeedbackConfidence = 'low' | 'medium' | 'high';

export interface UsageTierFeedbackWindow {
  date_from: string | null;
  date_to: string | null;
  project: string | null;
  agent: string | null;
  model: string | null;
  provider: string | null;
  tier: string | null;
}

export interface UsageTierFeedbackFinding {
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
}

export interface UsageTierFeedbackCostOutlier {
  kind: 'unknown_model_spend';
  recommendation: string;
  confidence: UsageTierFeedbackConfidence;
  evidence: {
    total_cost_usd: number;
    share_of_window_cost: number;
    usage_events: number;
    sample_models: string[];
  };
}

export interface UsageTierFeedbackReport {
  generated_at: string;
  window: UsageTierFeedbackWindow;
  tier_mismatches: UsageTierFeedbackFinding[];
  cost_outliers: UsageTierFeedbackCostOutlier[];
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
export type InsightAuth = 'subscription' | 'api_key';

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

export interface InsightRow {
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

export interface InsightDbRow extends Omit<
  InsightRow,
  'analytics_summary' | 'analytics_coverage' | 'usage_summary' | 'usage_coverage' | 'input_snapshot'
> {
  analytics_summary_json: string;
  analytics_coverage_json: string;
  usage_summary_json: string;
  usage_coverage_json: string;
  input_json: string;
}

export interface SearchResultRow {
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

export interface TraceQualityPromptRef extends Omit<TraceQualityPromptRefRow, 'metadata_json'> {
  metadata: Record<string, unknown>;
  observation_count: number;
  trace_count: number;
}

export interface TraceQualityScore extends Omit<TraceQualityScoreRow, 'metadata_json'> {
  metadata: Record<string, unknown>;
  value: number | string | boolean | null;
}

export type TraceQualityScoreMutationValue = number | string | boolean;

export interface TraceQualityScoreCreateInput {
  target_type: 'session' | 'trace' | 'observation' | 'message' | 'event' | 'session_item';
  target_id: string;
  name: string;
  value_type: 'numeric' | 'categorical' | 'boolean' | 'text';
  value?: TraceQualityScoreMutationValue;
  numeric_value?: number;
  categorical_value?: string;
  boolean_value?: boolean | 0 | 1;
  text_value?: string;
  source?: 'human' | 'code_evaluator' | 'llm_judge' | 'api';
  evaluator_name?: string | null;
  comment?: string | null;
  metadata?: Record<string, unknown> | null;
}

export type TraceQualityScorePatchInput = Partial<TraceQualityScoreCreateInput>;

export interface TraceQualityScoreSummary {
  name: string;
  value_type: string;
  count: number;
  numeric_avg: number | null;
  numeric_min: number | null;
  numeric_max: number | null;
  boolean_true: number;
  boolean_false: number;
  categorical_values: Record<string, number>;
  scored_traces: number;
}

export type TraceQualityScoreRollupDimension = 'trace' | 'session' | 'model' | 'tool' | 'prompt' | 'day';

export interface TraceQualityScoreRollup {
  dimension: TraceQualityScoreRollupDimension;
  key: string;
  label: string | null;
  score_count: number;
  numeric_score_count: number;
  numeric_avg: number | null;
  boolean_true: number;
  boolean_false: number;
  categorical_values: Record<string, number>;
  trace_count: number;
  observation_count: number;
  first_score_at: string | null;
  last_score_at: string | null;
}

export type TraceQualityScoreRollups = Record<TraceQualityScoreRollupDimension, TraceQualityScoreRollup[]>;

export interface TraceQualityTrace extends Omit<TraceQualityTraceRow, 'metadata_json' | 'tags_json' | 'coverage_json'> {
  metadata: Record<string, unknown>;
  tags: unknown[];
  coverage: Record<string, unknown>;
  aggregate: TraceQualityAggregateMetrics;
  score_count: number;
  numeric_score_avg: number | null;
}

export interface TraceQualityTraceDetail extends TraceQualityTrace {
  prompt_refs: TraceQualityPromptRef[];
  score_summary: TraceQualityScoreSummary[];
}

export interface TraceQualityObservation extends Omit<TraceQualityObservationRow, 'metadata_json'> {
  metadata: Record<string, unknown>;
}

export interface TraceQualityObservationDetail extends TraceQualityObservation {
  trace: Pick<TraceQualityTraceRow, 'id' | 'session_id' | 'agent_type' | 'name' | 'status' | 'project' | 'started_at'>;
  prompt_refs: TraceQualityPromptRef[];
  scores: TraceQualityScore[];
}

export interface TraceQualityObservationTreeNode extends TraceQualityObservation {
  children: TraceQualityObservationTreeNode[];
}

export interface TraceQualityPromptRollup extends TraceQualityPromptRef {
  generation_count: number;
  median_duration_ms: number | null;
  total_cost_usd: number;
  total_tokens_in: number;
  total_tokens_out: number;
  score_count: number;
  median_numeric_score: number | null;
  last_seen: string | null;
}

export interface TraceQualityFindingInspection {
  /** Where the operator should drill in next. */
  target: 'traces' | 'trace' | 'observation' | 'scores' | 'usage';
  params: Record<string, string | number | boolean>;
}

export interface TraceQualityFindingWindow {
  from: string | null;
  to: string | null;
  /** e.g. 'selected_range' | 'latest_day' | 'baseline_7d'. */
  label?: string;
}

export interface TraceQualityFindingEvidence {
  metric_value?: number;
  threshold?: number;
  comparator?: 'gte' | 'lte';
  unit?: 'ratio' | 'ms' | 'usd' | 'tokens' | 'count' | 'minutes';
  window?: TraceQualityFindingWindow;
  baseline_value?: number;
  baseline_window?: TraceQualityFindingWindow;
  sample_size?: number;
  dimension?: { type: 'tool' | 'model' | 'budget' | 'score'; value: string };
  /** Capped at DEFAULT_TRACE_QUALITY_FINDING_THRESHOLDS.impacted_id_cap; impacted_total is the true count. */
  impacted_trace_ids?: string[];
  impacted_observation_ids?: string[];
  impacted_session_ids?: string[];
  impacted_total?: number;
  coverage_caveat?: string | null;
  next_inspection?: TraceQualityFindingInspection;
  [key: string]: unknown;
}

export interface TraceQualityFinding {
  id: string;
  kind: TraceQualityFindingKind;
  severity: TraceQualityFindingSeverity;
  /** null for aggregate findings that span many or no traces. */
  trace_id: string | null;
  observation_id: string | null;
  score_id: number | null;
  title: string;
  message: string;
  evidence: TraceQualityFindingEvidence;
  created_at: string | null;
}

export interface SessionsListParams {
  limit?: number;
  cursor?: string;
  project?: string;
  agent?: string;
  date_from?: string;
  date_to?: string;
  min_messages?: number;
  max_messages?: number;
  /** Drop sessions with no browsable transcript (history capability 'none'). */
  exclude_empty?: boolean;
}

export interface MessagesListParams {
  offset?: number;
  limit?: number;
  around_ordinal?: number;
}

export interface LiveSessionsListParams {
  limit?: number;
  cursor?: string;
  project?: string;
  agent?: string;
  live_status?: string;
  fidelity?: string;
  active_only?: boolean;
}

export interface LiveItemsListParams {
  /** Items after this id, oldest first (paging forward). */
  cursor?: string;
  /** Items before this id: the page just older than it. */
  before?: string;
  /** The newest page, where a stream opens. */
  tail?: boolean;
  limit?: number;
  kinds?: string[];
}

export interface SearchParams {
  q: string;
  project?: string;
  agent?: string;
  sort?: 'recent' | 'relevance';
  limit?: number;
  cursor?: string;
}

export interface AnalyticsParams {
  date_from?: string;
  date_to?: string;
  project?: string;
  agent?: string;
  model?: string;
  provider?: string;
  tier?: string;
  limit?: number;
}

export interface UsageParams {
  date_from?: string;
  date_to?: string;
  project?: string;
  agent?: string;
  model?: string;
  provider?: string;
  tier?: string;
  limit?: number;
  /**
   * Include batch-imported benchmark events (source='benchmark') in the result.
   * Off by default: benchmark runs are segregated so a bake-off does not pollute
   * real-activity cost/usage aggregates. See the 'benchmark' EventSource.
   */
  include_benchmark?: boolean;
}

export interface TraceQualityTraceListParams {
  date_from?: string;
  date_to?: string;
  project?: string;
  agent?: string;
  session_id?: string;
  status?: string;
  observation_type?: string;
  model?: string;
  tool?: string;
  tool_name?: string;
  score_name?: string;
  min_score?: number;
  max_score?: number;
  exclude_low_coverage?: boolean;
  kind?: string;
  severity?: string;
  limit?: number;
  offset?: number;
}

export interface TraceQualityObservationListParams {
  limit?: number;
  offset?: number;
}

export interface TraceQualityScoreListParams extends TraceQualityTraceListParams {
  trace_id?: string;
  observation_id?: string;
  target_type?: string;
  target_id?: string;
  name?: string;
  source?: string;
}

export interface MonitorSessionsParams {
  status?: string;
  exclude_status?: string;
  project?: string;
  agent?: string;
  date_from?: string;
  date_to?: string;
  limit?: number;
}

export interface MonitorEventsParams {
  limit?: number;
  offset?: number;
  agent?: string;
  event_type?: string;
  tool_name?: string;
  session_id?: string;
  branch?: string;
  model?: string;
  source?: string;
  since?: string;
  until?: string;
}

export interface MonitorStatsParams {
  agent?: string;
  since?: string;
}

export interface PinsListParams {
  project?: string;
}

export interface InsightsListParams {
  date_from?: string;
  date_to?: string;
  project?: string;
  agent?: string;
  kind?: InsightKind;
  limit?: number;
}

export interface GenerateInsightParams {
  date_from: string;
  date_to: string;
  kind: InsightKind;
  project?: string;
  agent?: string;
  prompt?: string;
  provider?: InsightProvider;
  model?: string;
  /** The access the caller was shown; generation refuses if it would now use another. */
  auth?: InsightAuth;
}
