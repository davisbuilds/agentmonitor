import type { Database } from 'better-sqlite3';
import { normalizeCodexSessionId } from '../util/codex-session-id.js';
import { getDb } from './connection.js';
import { CODEX_TOOL_RESULT_ROWS, codexToolResultEventsTable, pendingCostEventsTable } from './events-index-hints.js';
import { decodeSearchCursor } from './search-cursor.js';
import { config } from '../config.js';
import {
  scanSkillCatalogs,
  refreshCatalogSnapshots,
  resolveVersionAt,
  type CatalogSkill,
  type CatalogSnapshot,
} from '../skills/catalog.js';
import { hasAntigravityNonZeroExit } from '../skills/invocation-detection.js';
import type {
  BrowsingSessionRow,
  BrowsingSessionDbRow,
  LiveSessionRow,
  LiveTurnRow,
  LiveItemRow,
  MessageRow,
  ToolCallRow,
  SessionActivity,
  SessionActivityBucket,
  PinnedMessageRow,
  CountResult,
  SessionsListParams,
  MessagesListParams,
  LiveSessionsListParams,
  LiveItemsListParams,
  SearchParams,
  AnalyticsParams,
  AnalyticsSummary,
  ActivityDataPoint,
  ProjectBreakdown,
  ToolUsageStat,
  MonitorToolStat,
  MonitorSessionRow,
  MonitorEventRow,
  MonitorQuotaSnapshot,
  MonitorStats,
  MonitorFilterOptions,
  MonitorTranscriptEvent,
  MonitorTranscriptEntry,
  MonitorTranscriptRow,
  SkillUsageDay,
  SkillHealthRow,
  SkillConsultationAnalytics,
  AnalyticsCoverage,
  HourOfWeekDataPoint,
  TopSessionStat,
  VelocityMetrics,
  AnalyticsHeadlines,
  AnalyticsSessionDepth,
  AnalyticsContext,
  SessionContextSeries,
  AnalyticsDelegation,
  DelegationDay,
  DelegationSplit,
  AnalyticsFriction,
  AnalyticsGitActivity,
  GitActivityAgent,
  GitActivityCoverage,
  GitActivityDay,
  GitActivityProject,
  GitPullRequest,
  SessionGitActivity,
  AnalyticsChangeMarkers,
  AnalyticsOutcomes,
  OutcomeCostStats,
  OutcomeCoverage,
  OutcomeWeek,
  ChangeMarker,
  FrictionSession,
  FrictionSignal,
  AgentComparisonRow,
  UsageParams,
  UsageCoverage,
  UsageSourceBreakdown,
  UsageSummary,
  UsageDailyPoint,
  UsageProjectBreakdown,
  UsageModelBreakdown,
  UsageModelDailyPoint,
  UsageOverview,
  UsagePriorCosts,
  UsageFacets,
  UsageTierBreakdown,
  UsageAgentBreakdown,
  UsageTopSessionRow,
  MonitorSessionsParams,
  MonitorEventsParams,
  MonitorStatsParams,
  InsightRow,
  InsightDbRow,
  InsightInputSnapshot,
  InsightsListParams,
  GenerateInsightParams,
  SearchResultRow,
  PinsListParams,
  BenchmarkStudySummary,
  BenchmarkStudyDetail,
  BenchmarkArm,
  BenchmarkCostBasis,
} from '../api/v2/types.js';
import { inferProjectionCapabilities } from '../live/projector.js';
import {
  effectiveLiveStatus,
  effectiveLiveStatusSql,
  hasLiveStatusAuthoritativeColumn,
} from '../live/live-status.js';
import { RECENT_LIVE_STATUSES } from '../contracts/session-lifecycle.js';
import { sqlStringList } from '../util/sql-literals.js';
import { normalizeModelId, pricingRegistry, UNPRICEABLE_MODELS, type UsageSpeed } from '../pricing/index.js';
import { eventSpeedExpr } from './event-speed.js';
import { activityEventInstant, observedInstant } from './activity-evidence.js';
import { codexInterruptionCondition } from './codex-interruption.js';
import { mayBeUserMessage } from './user-messages.js';
import { INTERRUPT_MARKER, isSentByUser, isStoredUserMessage, takesUserMessages } from '../parser/user-message.js';
import { computeOccupancy } from '../pricing/context-windows.js';
import { classifyModelForUsage, type ModelClassification } from '../pricing/model-classification.js';
import { getProviderQuotas, getStatsForBroadcast, monitorUsageSql, sumMonitorUsage, updateIdleSessions } from './queries.js';
import {
  excludeBenchmarkUsageCondition,
  excludeOverlappingOtelUsageCondition,
  hasReliableUsageTimestampCondition,
  overlappingOtelUsageCondition,
  usageMetricPresenceCondition,
} from './usage-reconciliation.js';
import { selectSkillInvocationOccurrences } from '../skills/invocation-ledger.js';
import { getSkillConsultationAnalytics } from '../skills/consultation-analytics.js';
import {
  attributeCommit,
  createAttributionMemo,
  COMMIT_CALL_WINDOW_MS,
  mergedPullRequestNumber,
  pollsProcess,
  PROCESS_POLL_WINDOW_MS,
  pullRequestUrls,
  createdPullRequestUrls,
  isPullRequestTool,
  opensPullRequest,
  runningProcessIds,
  runsGitCommit,
  waitsOnCell,
  yieldedCellIds,
  type CommitAttribution,
  type CommitCall,
} from '../git/attribution.js';
import { normalizeAuthorEmail } from '../git/author-identity.js';
import { projectNameFromCwd } from '../util/project-identity.js';
import { modelUseBuckets } from './model-use-rollup.js';
import { browserAgentName, eventAgentType } from '../util/agent-identity.js';
import { contextComposition, type ContextBlock, type ContextStartupBytes } from '../analytics/context-composition.js';
import {
  dateParamLowerBound,
  dateParamUpperExclusive,
  localDayEndExclusive,
  localDayOf,
  localDayStart,
  localWeekdayHour,
  parseStoredTimestamp,
  reportingTimeZone,
} from '../util/local-day.js';
import { ITEM_REFERENCE_SELECT, resolveItemRows, type ResolvedBlockCache } from './item-references.js';
import {
  allocate,
  compareAgentOutcomes,
  OUTCOME_CLASSES,
  poolProjects,
  quantile,
  SIZE_BUCKETS,
  sizeBucket,
  type Milestone,
  type MilestoneOutcome,
  type OutcomeClass,
  type OutcomeComparisonOptions,
  type OutcomeComparisonReport,
  type OutcomePullRequestRecord,
} from '../analytics/outcomes.js';

function mapBrowsingSessionRow(row: BrowsingSessionDbRow): BrowsingSessionRow {
  return {
    id: row.id,
    project: row.project,
    agent: row.agent,
    first_message: row.first_message,
    title: row.title ?? null,
    started_at: row.started_at,
    ended_at: row.ended_at,
    message_count: row.message_count,
    user_message_count: row.user_message_count,
    parent_session_id: row.parent_session_id,
    relationship_type: row.relationship_type,
    agent_handle: row.agent_handle ?? null,
    live_status: effectiveLiveStatus(
      row.live_status,
      row.last_item_at ?? row.ended_at,
      Date.now(),
      row.live_status_authoritative === 1,
    ),
    last_item_at: row.last_item_at,
    integration_mode: row.integration_mode,
    fidelity: row.fidelity,
    capabilities: inferProjectionCapabilities({
      capabilities_json: row.capabilities_json,
      fidelity: row.fidelity,
      integration_mode: row.integration_mode,
    }),
    file_path: row.file_path,
    file_size: row.file_size,
    file_hash: row.file_hash,
    context_used_tokens: row.context_used_tokens ?? null,
    context_window_tokens: row.context_window_tokens ?? null,
    context_pct: computeOccupancy({
      usedTokens: row.context_used_tokens,
      window: row.context_window_tokens,
    })?.pct ?? null,
    ...(row.child_count === undefined ? {} : { child_count: row.child_count }),
  };
}

export interface SessionTitleFields {
  title: string | null;
  first_message: string | null;
}

export function lookupSessionTitles(ids: readonly string[]): Map<string, SessionTitleFields> {
  const titles = new Map<string, SessionTitleFields>();
  if (ids.length === 0) return titles;
  const unique = [...new Set(ids)];
  const rows = getDb().prepare(`
    SELECT id, title, first_message
    FROM browsing_sessions
    WHERE id IN (${unique.map(() => '?').join(', ')})
  `).all(...unique) as Array<{
    id: string; title: string | null; first_message: string | null;
  }>;
  for (const row of rows) {
    titles.set(row.id, { title: row.title, first_message: row.first_message });
  }
  return titles;
}

interface SessionsResult {
  data: BrowsingSessionRow[];
  total: number;
  cursor?: string;
}

interface TimeCursor {
  sort_at: string;
  id: string;
}

function encodeTimeCursor(cursor: TimeCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf-8').toString('base64url');
}

function decodeTimeCursor(cursor: string | undefined): TimeCursor | null {
  if (!cursor) return null;

  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf-8')) as Partial<TimeCursor>;
    if (typeof parsed.sort_at === 'string' && typeof parsed.id === 'string') {
      return { sort_at: parsed.sort_at, id: parsed.id };
    }
  } catch {
    // WHY: Old clients send a timestamp directly; decoding that as a structured cursor can fail.
  }

  return { sort_at: cursor, id: '\uffff' };
}

/**
 * A session someone started: not a subagent its parent delegated to, nor a
 * Codex app job. Analytics counts these as sessions; the others' messages and
 * tool calls still count toward the work of the range.
 */
const startedSessionCondition = "COALESCE(relationship_type, '') NOT IN ('subagent', 'internal')";
const startedSessionCount = `SUM(CASE WHEN ${startedSessionCondition} THEN 1 ELSE 0 END)`;

function isStartedSession(relationshipType: string | null): boolean {
  return relationshipType !== 'subagent' && relationshipType !== 'internal';
}

const browsableSessionsCte = (filterWhere: string): string => `WITH filtered_sessions AS (
  SELECT * FROM browsing_sessions ${filterWhere}
),
visible_keys AS (
  SELECT DISTINCT f.agent, f.id AS session_key FROM filtered_sessions f
  WHERE COALESCE(f.relationship_type, '') != 'internal'
),
child_counts AS (
  SELECT c.agent, c.parent_session_id AS parent_key, COUNT(*) AS child_count
  FROM browsing_sessions c
  WHERE c.parent_session_id IS NOT NULL AND COALESCE(c.relationship_type, '') != 'internal'
  GROUP BY c.agent, c.parent_session_id
),
browsable_sessions AS (
  SELECT s.*, COALESCE(cc.child_count, 0) AS child_count
  FROM filtered_sessions s
  LEFT JOIN child_counts cc ON cc.agent = s.agent AND cc.parent_key = s.id
  WHERE COALESCE(s.relationship_type, '') != 'internal'
    AND NOT (s.parent_session_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM visible_keys k WHERE k.agent = s.agent AND k.session_key = s.parent_session_id
    ))
)`;

const activityClass = `CASE WHEN b.relationship_type = 'subagent' THEN 'delegated'
  WHEN b.relationship_type = 'internal' THEN 'internal'
  WHEN b.relationship_type = 'conversation' AND b.has_user_evidence THEN 'conversation'
  WHEN b.agent = 'claude' AND b.integration_mode = 'claude-jsonl'
    AND b.parent_session_id IS NULL AND b.relationship_type IS NULL
    AND b.has_user_evidence THEN 'conversation'
  WHEN b.agent = 'antigravity' AND b.integration_mode IN ('antigravity-sqlite', 'antigravity-transcript')
    AND b.parent_session_id IS NULL AND b.has_user_evidence THEN 'conversation'
  ELSE 'unclassified' END`;

const observedSessionsCte = `WITH browser AS (
    SELECT *, id AS session_id,
      ${observedInstant('started_at')} AS instant
    FROM browsing_sessions
  ), event_evidence AS (
    SELECT CASE WHEN agent_type = 'claude_code' THEN 'claude' ELSE agent_type END AS agent,
      session_id,
      MIN(CASE WHEN client_timestamp IS NULL AND (source IS NULL OR source != 'import')
        THEN strftime('%Y-%m-%dT%H:%M:%fZ', created_at)
        ELSE ${observedInstant('client_timestamp')} END) AS instant,
      MAX(CASE WHEN ${usageMetricPresenceCondition('events')} THEN 1 ELSE 0 END) AS has_usage
    FROM events WHERE ${excludeBenchmarkUsageCondition('events')}
    GROUP BY agent, session_id
  ), identities AS (
    SELECT agent, session_id FROM browser UNION SELECT agent, session_id FROM event_evidence
  ), observed AS MATERIALIZED (
    SELECT i.agent || ':' || i.session_id AS id, i.agent, i.session_id,
      CASE WHEN b.started_at IS NOT NULL THEN b.instant ELSE e.instant END AS started_at,
      CASE WHEN b.started_at IS NOT NULL THEN 'projected_start' ELSE 'first_event' END AS time_basis,
      b.id IS NOT NULL AS has_browser_history, e.session_id IS NOT NULL AS has_events,
      COALESCE(e.has_usage, 0) AS has_usage,
      (b.id IS NOT NULL AND ${hasTranscriptHistoryCondition('b')}) AS transcript_available,
      b.integration_mode, b.fidelity
    FROM identities i
    LEFT JOIN browser b ON b.agent = i.agent AND b.session_id = i.session_id
    LEFT JOIN event_evidence e ON e.agent = i.agent AND e.session_id = i.session_id
  )`;

export function listObservedSessions(params: { limit?: number; offset?: number; agent?: string; date_from?: string; date_to?: string } = {}) {
  const db = getDb();
  const limit = Math.min(Math.max(params.limit ?? 200, 1), 500);
  const offset = Math.max(params.offset ?? 0, 0);
  const conditions: string[] = [];
  const values: (string | number)[] = [];
  if (params.agent) { conditions.push('agent = ?'); values.push(params.agent); }
  // WHY: Date filtering cannot assign unresolved timestamps to a window. Count them separately so
  // coverage stays visible.
  if (params.date_from) { conditions.push('started_at >= ?'); values.push(dateParamLowerBound(params.date_from)); }
  if (params.date_to) {
    conditions.push('started_at < ?');
    values.push(dateParamUpperExclusive(params.date_to));
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const rows = db.prepare(`${observedSessionsCte}, filtered AS MATERIALIZED (
      SELECT * FROM observed ${where}
    ), page AS (
      SELECT * FROM filtered ORDER BY started_at DESC, id ASC LIMIT ? OFFSET ?
    ), stats AS (
      SELECT (SELECT COUNT(*) FROM filtered) AS total,
        (SELECT COUNT(*) FROM observed WHERE started_at IS NULL
          ${params.agent ? 'AND agent = ?' : ''}) AS unresolved
    ) SELECT page.*, stats.total, stats.unresolved FROM stats LEFT JOIN page ON 1
    ORDER BY page.started_at DESC, page.id ASC`)
    .all(...values, limit, offset, ...(params.agent ? [params.agent] : [])) as {
      id: string; agent: string; session_id: string; started_at: string | null;
      time_basis: string; has_browser_history: number; has_events: number;
      has_usage: number; transcript_available: number;
      integration_mode: string | null; fidelity: string | null;
      total: number; unresolved: number;
    }[];
  const { total, unresolved } = rows[0];
  const data = rows.filter(row => row.id !== null).map(row => ({
    id: row.id, agent: row.agent, session_id: row.session_id, started_at: row.started_at,
    time_basis: row.time_basis, integration_mode: row.integration_mode, fidelity: row.fidelity,
    has_browser_history: Boolean(row.has_browser_history), has_events: Boolean(row.has_events),
    has_usage: Boolean(row.has_usage), transcript_available: Boolean(row.transcript_available),
  }));
  return {
    schema_version: 'observed-sessions.v1',
    data, total, limit, offset, next_offset: offset + data.length < total ? offset + data.length : null,
    unresolved_timestamps: unresolved, capture_coverage: 'unknown',
  };
}

/** Distinct identities with dated work, not sessions created or interval interpolation.
 * Fixed New York day contract; callers collect at most 31 days per request.
 */
/** Rows daily activity may examine before it refuses rather than return a partial count. */
export const DAILY_ACTIVITY_EVIDENCE_LIMIT = 200_000;
let dailyActivityEvidenceLimitOverride: number | null = null;

/**
 * Lower the evidence cap for a test; null restores it. Exceeding the real cap
 * takes 200k rows, and inserting that many blocks an in-process test server
 * past its keep-alive timeout, which resets the next request on slow runners.
 */
export function setDailyActivityEvidenceLimitForTests(limit: number | null): void {
  dailyActivityEvidenceLimitOverride = limit;
}

export function getDailyConversationActivity(since: string, until: string) {
  const db = getDb();
  const from = localDayStart(since);
  const through = localDayEndExclusive(until);
  const eventEvidence = `SELECT
    CASE WHEN agent_type = 'claude_code' THEN 'claude' ELSE agent_type END,
    session_id,
    ${activityEventInstant('events')}
    FROM events INDEXED BY idx_events_daily_activity WHERE ${excludeBenchmarkUsageCondition('events')}
      AND (event_type IN ('user_prompt', 'tool_use') OR ${usageMetricPresenceCondition('events')})`;
  const query = `WITH browser AS MATERIALIZED (
    SELECT b.*, b.id AS session_id,
      ${observedInstant('b.started_at')} AS instant,
      EXISTS (
        SELECT 1 FROM messages m WHERE m.session_id = b.id AND m.role = 'user' AND ${codexInterruptionCondition('m')} = 0
      ) AS has_user_evidence
    FROM browsing_sessions b
  ), evidence AS (
    SELECT b.agent, b.session_id, ${observedInstant('m.timestamp')} AS instant
      FROM messages m INDEXED BY idx_messages_daily_activity
      JOIN browser b ON m.session_id = b.id
      WHERE m.role IN ('user', 'assistant', 'tool')
        AND (${observedInstant('m.timestamp')} IS NULL
          OR (${observedInstant('m.timestamp')} >= ? AND ${observedInstant('m.timestamp')} < ?))
        AND (${observedInstant('m.timestamp')} IS NULL OR b.instant IS NULL
          OR ${observedInstant('m.timestamp')} >= b.instant)
    UNION ALL
    ${eventEvidence}
      AND ${activityEventInstant('events')} >= ? AND ${activityEventInstant('events')} < ?
    UNION ALL
    ${eventEvidence} AND ${activityEventInstant('events')} IS NULL
  ) SELECT e.agent || ':' || e.session_id AS id, e.agent,
      ${activityClass} AS activity_class, e.instant
      FROM evidence e LEFT JOIN browser b ON b.agent=e.agent AND b.session_id=e.session_id
      WHERE (e.instant IS NULL OR b.instant IS NULL OR e.instant >= b.instant)
      LIMIT ?`;
  const groups = new Map<string, Set<string>>();
  let examined = 0;
  let unresolved = 0;
  const limit = dailyActivityEvidenceLimitOverride ?? DAILY_ACTIVITY_EVIDENCE_LIMIT;
  for (const row of db.prepare(query).iterate(from, through, from, through, limit + 1) as Iterable<{ id: string; agent: string; activity_class: string; instant: string | null }>) {
    if (++examined > limit) throw new Error('Activity evidence limit exceeded; narrow the window');
    if (row.instant === null) { unresolved++; continue; }
    const day = localDayOf(row.instant);
    if (!day) { unresolved++; continue; }
    if (day < since || day > until) continue;
    const agent = ['codex', 'claude', 'antigravity'].includes(row.agent) ? row.agent : 'unknown';
    const key = JSON.stringify([day, agent, row.activity_class]);
    const identities = groups.get(key) ?? new Set<string>();
    identities.add(row.id);
    groups.set(key, identities);
  }
  return { schema_version: 'daily-conversations.v1', since, until,
    timezone: reportingTimeZone(), capture_coverage: 'unknown', unresolved_timestamps: unresolved,
    data: [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([key, ids]) => {
      const [date, agent, classification] = JSON.parse(key) as string[];
      return { date, agent, classification, count: ids.size };
    }) };
}

export function listBrowsingSessions(params: SessionsListParams = {}): SessionsResult {
  const db = getDb();
  const limit = Math.min(Math.max(params.limit ?? 200, 1), 500);
  const conditions: string[] = [];
  const values: unknown[] = [];

  if (params.project) {
    conditions.push('project = ?');
    values.push(params.project);
  }
  if (params.agent) {
    conditions.push('agent = ?');
    values.push(params.agent);
  }
  if (params.date_from) {
    conditions.push('datetime(started_at) >= datetime(?)');
    values.push(dateParamLowerBound(params.date_from));
  }
  if (params.date_to) {
    // WHY: Local days can span more or fewer than 24 hours at a DST transition.
    conditions.push('datetime(started_at) < datetime(?)');
    values.push(dateParamUpperExclusive(params.date_to));
  }
  if (params.min_messages != null) {
    conditions.push('message_count >= ?');
    values.push(params.min_messages);
  }
  if (params.max_messages != null) {
    conditions.push('message_count <= ?');
    values.push(params.max_messages);
  }
  if (params.exclude_empty) {
    // WHY: Opening a telemetry-only session would show an empty transcript.
    conditions.push(`${analyticsCapabilityExpr('history')} != 'none'`);
  }
  const filterWhere = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const filterValues = [...values];

  const cte = browsableSessionsCte(filterWhere);

  const total = (db.prepare(
    `${cte} SELECT COUNT(*) as c FROM browsable_sessions`
  ).get(...filterValues) as CountResult).c;

  const cursor = decodeTimeCursor(params.cursor);
  const cursorWhere = cursor ? 'WHERE (started_at < ? OR (started_at = ? AND id < ?))' : '';
  const cursorValues = cursor ? [cursor.sort_at, cursor.sort_at, cursor.id] : [];

  const data = (db.prepare(
    `${cte} SELECT * FROM browsable_sessions ${cursorWhere} ORDER BY started_at DESC, id DESC LIMIT ?`
  ).all(...filterValues, ...cursorValues, limit) as BrowsingSessionDbRow[]).map(mapBrowsingSessionRow);

  let nextCursor: string | undefined;
  if (data.length === limit && data.length > 0) {
    const last = data[data.length - 1];
    if (last.started_at) {
      nextCursor = encodeTimeCursor({ sort_at: last.started_at, id: last.id });
    }
  }

  return { data, total, cursor: nextCursor };
}

function lookupSessionTraceCoverage(id: string): BrowsingSessionRow['trace_coverage'] {
  const row = getDb().prepare(`
    SELECT coverage_json
    FROM session_trace_summary
    WHERE session_id = ?
  `).get(id) as { coverage_json: string } | undefined;
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.coverage_json) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as NonNullable<BrowsingSessionRow['trace_coverage']>
      : null;
  } catch {
    return null;
  }
}

export function getBrowsingSession(id: string): BrowsingSessionRow | undefined {
  const db = getDb();
  const row = db.prepare('SELECT * FROM browsing_sessions WHERE id = ?').get(id) as BrowsingSessionDbRow | undefined;
  if (!row) return undefined;
  return {
    ...mapBrowsingSessionRow(row),
    trace_coverage: lookupSessionTraceCoverage(id),
  };
}

export function resolveRetiredSessionAlias(db: Database, id: string): string | null {
  const hasTable = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'retired_session_aliases'",
  ).get() !== undefined;
  if (!hasTable) return null;
  const row = db.prepare(
    'SELECT canonical_session_id FROM retired_session_aliases WHERE legacy_session_id = ?',
  ).get(id) as { canonical_session_id: string } | undefined;
  return row?.canonical_session_id ?? null;
}

export function getToolTimingSession(id: string): { session_id: string; agent: string; file_path: string | null } | undefined {
  const db = getDb();
  const retired = resolveRetiredSessionAlias(db, id);
  const normalized = normalizeCodexSessionId(id);
  const candidates = [...new Set([retired, normalized !== id ? normalized : null].filter((v): v is string => v !== null && v !== id))];
  const selectBrowser = db.prepare(`
    SELECT id AS session_id, agent, file_path
    FROM browsing_sessions
    WHERE id = ?
    LIMIT 1
  `);
  let row = selectBrowser.get(id) as { session_id: string; agent: string; file_path: string | null } | undefined;
  for (const candidate of candidates) {
    if (row) break;
    row = selectBrowser.get(candidate) as { session_id: string; agent: string; file_path: string | null } | undefined;
  }
  if (row) return row;
  const selectLive = db.prepare('SELECT id, agent_type FROM sessions WHERE id = ? LIMIT 1');
  let live = selectLive.get(id) as { id: string; agent_type: string } | undefined;
  for (const candidate of candidates) {
    if (live) break;
    live = selectLive.get(candidate) as { id: string; agent_type: string } | undefined;
  }
  return live && { session_id: live.id, agent: browserAgentName(live.agent_type), file_path: null };
}

export function listObservedExecutions(params: { limit?: number; offset?: number; agent?: string; date_from?: string; date_to?: string } = {}) {
  const db = getDb();
  const limit = Math.min(Math.max(params.limit ?? 200, 1), 500);
  const offset = Math.max(params.offset ?? 0, 0);
  const clauses: string[] = [];
  const values: (string | number)[] = [];
  if (params.agent) { clauses.push('agent = ?'); values.push(params.agent); }
  if (params.date_from) { clauses.push('started_at >= ?'); values.push(dateParamLowerBound(params.date_from)); }
  if (params.date_to) {
    clauses.push('started_at < ?');
    values.push(dateParamUpperExclusive(params.date_to));
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const total = (db.prepare(`SELECT COUNT(*) AS c FROM execution_receipts ${where}`).get(...values) as CountResult).c;
  const data = db.prepare(`SELECT producer || ':' || execution_id AS id, execution_id,
    run_id, producer, agent, role, started_at, finished_at, exit_code,
    CASE WHEN finished_at IS NULL THEN 'unconfirmed'
      WHEN exit_code = 0 THEN 'succeeded' ELSE 'failed' END AS outcome
    FROM execution_receipts ${where} ORDER BY started_at DESC, producer, execution_id LIMIT ? OFFSET ?`)
    .all(...values, limit, offset);
  return { schema_version: 'observed-executions.v1', data, total, limit, offset,
    next_offset: offset + data.length < total ? offset + data.length : null, capture_coverage: 'unknown' };
}

export function getSessionChildren(parentId: string): BrowsingSessionRow[] {
  const db = getDb();
  const parent = db.prepare('SELECT agent FROM browsing_sessions WHERE id = ?')
    .get(parentId) as { agent: string } | undefined;
  if (!parent) return [];
  return (db.prepare(`
    SELECT * FROM browsing_sessions
    WHERE parent_session_id = ? AND agent = ?
    ORDER BY started_at, id
  `).all(parentId, parent.agent) as BrowsingSessionDbRow[]).map(mapBrowsingSessionRow);
}

interface LiveSessionsResult {
  data: LiveSessionRow[];
  total: number;
  cursor?: string;
}

export function listLiveSessions(params: LiveSessionsListParams = {}): LiveSessionsResult {
  const db = getDb();
  const limit = Math.min(Math.max(params.limit ?? 200, 1), 500);
  const conditions: string[] = [];
  const values: unknown[] = [];

  if (params.project) {
    conditions.push('project = ?');
    values.push(params.project);
  }
  if (params.agent) {
    conditions.push('agent = ?');
    values.push(params.agent);
  }
  const liveStatusSql = (params.live_status || params.active_only)
    ? effectiveLiveStatusSql('', undefined, {
        authoritativeColumn: hasLiveStatusAuthoritativeColumn(db),
      })
    : '';
  if (params.live_status) {
    conditions.push(`${liveStatusSql} = ?`);
    values.push(params.live_status);
  }
  if (params.fidelity) {
    conditions.push('fidelity = ?');
    values.push(params.fidelity);
  }
  if (params.active_only) {
    conditions.push(`COALESCE(${liveStatusSql}, '') IN (${sqlStringList(RECENT_LIVE_STATUSES)})`);
  }

  const filterWhere = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const filterValues = [...values];
  const total = (db.prepare(
    `SELECT COUNT(*) as c FROM browsing_sessions ${filterWhere}`
  ).get(...filterValues) as CountResult).c;

  const cursor = decodeTimeCursor(params.cursor);
  if (cursor) {
    conditions.push(`(
      COALESCE(last_item_at, started_at, '') < ?
      OR (COALESCE(last_item_at, started_at, '') = ? AND id < ?)
    )`);
    values.push(cursor.sort_at, cursor.sort_at, cursor.id);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  values.push(limit);
  const data = (db.prepare(
    `SELECT * FROM browsing_sessions
     ${where}
     ORDER BY COALESCE(last_item_at, started_at) DESC, id DESC
     LIMIT ?`
  ).all(...values) as BrowsingSessionDbRow[]).map(mapBrowsingSessionRow);

  let nextCursor: string | undefined;
  if (data.length === limit && data.length > 0) {
    const last = data[data.length - 1];
    const sortAt = last.last_item_at ?? last.started_at;
    if (sortAt) {
      nextCursor = encodeTimeCursor({ sort_at: sortAt, id: last.id });
    }
  }

  return { data, total, cursor: nextCursor };
}

export function getLiveSession(id: string): LiveSessionRow | undefined {
  const db = getDb();
  const row = db.prepare('SELECT * FROM browsing_sessions WHERE id = ?').get(id) as BrowsingSessionDbRow | undefined;
  if (!row) return undefined;
  return {
    ...mapBrowsingSessionRow(row),
    trace_coverage: lookupSessionTraceCoverage(id),
  };
}

export function getSessionTurns(sessionId: string): LiveTurnRow[] {
  const db = getDb();
  return db.prepare(
    'SELECT * FROM session_turns WHERE session_id = ? ORDER BY COALESCE(started_at, created_at), id'
  ).all(sessionId) as LiveTurnRow[];
}

interface LiveItemsResult {
  data: LiveItemRow[];
  total: number;
  /** Pass as `cursor` for the next newer page; set when this page was full. */
  cursor?: string;
  /** Pass as `before` for the next older page; set when older items exist. */
  before_cursor?: string;
}

/**
 * A page of a session's live items, always oldest first. By default it pages
 * forward from the start (`cursor`); `tail` reads the newest page, where a
 * stream opens, and `before` the page just older than an item, for scrolling up.
 */
const LIVE_ITEM_COLUMNS = 'id, session_id, turn_id, ordinal, source_item_id, kind, status, payload_json, created_at';

export function getSessionItems(sessionId: string, params: LiveItemsListParams = {}): LiveItemsResult {
  const db = getDb();
  const limit = Math.min(Math.max(params.limit ?? 200, 1), 500);
  const conditions = ['session_id = ?'];
  const values: unknown[] = [sessionId];

  if (params.kinds && params.kinds.length > 0) {
    conditions.push(`kind IN (${params.kinds.map(() => '?').join(', ')})`);
    values.push(...params.kinds);
  }
  const backward = params.tail === true || params.before !== undefined;
  if (params.before !== undefined) {
    conditions.push('id < ?');
    values.push(Number(params.before));
  } else if (params.cursor && !backward) {
    conditions.push('id > ?');
    values.push(Number(params.cursor));
  }

  const where = `WHERE ${conditions.join(' AND ')}`;
  const total = (db.prepare(
    `SELECT COUNT(*) as c FROM session_items WHERE session_id = ?`
  ).get(sessionId) as CountResult).c;

  values.push(limit + 1);
  const rows = resolveItemRows(db, db.prepare(
    `SELECT ${LIVE_ITEM_COLUMNS}, ${ITEM_REFERENCE_SELECT} FROM session_items ${where} ORDER BY id ${backward ? 'DESC' : 'ASC'} LIMIT ?`
  ).all(...values) as LiveItemRow[]);
  const more = rows.length > limit;
  const page = rows.slice(0, limit);

  if (backward) {
    const data = page.reverse();
    return { data, total, before_cursor: more && data.length > 0 ? String(data[0].id) : undefined };
  }
  // WHY: Existing clients expect a cursor on every full forward page.
  return { data: page, total, cursor: page.length === limit ? String(page[page.length - 1].id) : undefined };
}

export interface TraceQualitySessionSourceRows {
  browsingSession: BrowsingSessionDbRow | undefined;
  turns: LiveTurnRow[];
  sessionItems: LiveItemRow[];
  messages: MessageRow[];
  toolCalls: ToolCallRow[];
}

export function getTraceQualitySessionSourceRows(sessionId: string, db: Database = getDb()): TraceQualitySessionSourceRows {
  const browsingSession = db.prepare(
    'SELECT * FROM browsing_sessions WHERE id = ?'
  ).get(sessionId) as BrowsingSessionDbRow | undefined;
  const turns = db.prepare(
    'SELECT * FROM session_turns WHERE session_id = ? ORDER BY COALESCE(started_at, created_at), id'
  ).all(sessionId) as LiveTurnRow[];
  const messages = db.prepare(
    'SELECT * FROM messages WHERE session_id = ? ORDER BY ordinal, id'
  ).all(sessionId) as MessageRow[];
  const sessionItems = resolveItemRows(db, db.prepare(
    `SELECT ${LIVE_ITEM_COLUMNS}, ${ITEM_REFERENCE_SELECT} FROM session_items WHERE session_id = ? ORDER BY ordinal, id`
  ).all(sessionId) as LiveItemRow[], new Map(messages.map(message => [message.id, message])));
  const toolCalls = db.prepare(
    'SELECT * FROM tool_calls WHERE session_id = ? ORDER BY id'
  ).all(sessionId) as ToolCallRow[];

  return {
    browsingSession,
    turns,
    sessionItems,
    messages,
    toolCalls,
  };
}

interface MessagesResult {
  data: MessageRow[];
  total: number;
}

export function getSessionMessages(sessionId: string, params: MessagesListParams = {}): MessagesResult {
  const db = getDb();
  const limit = Math.min(Math.max(params.limit ?? 100, 1), 1000);

  const total = (db.prepare(
    'SELECT COUNT(*) as c FROM messages WHERE session_id = ?'
  ).get(sessionId) as CountResult).c;

  if (params.around_ordinal != null) {
    const beforeCount = Math.floor((limit - 1) / 2);
    const maxStartOrdinal = Math.max(0, total - limit);
    const requestedStartOrdinal = Math.max(0, params.around_ordinal - beforeCount);
    const startOrdinal = Math.min(requestedStartOrdinal, maxStartOrdinal);
    const data = db.prepare(
      'SELECT * FROM messages WHERE session_id = ? AND ordinal >= ? ORDER BY ordinal LIMIT ?'
    ).all(sessionId, startOrdinal, limit) as MessageRow[];

    return { data, total };
  }

  const offset = Math.max(params.offset ?? 0, 0);
  const data = db.prepare(
    'SELECT * FROM messages WHERE session_id = ? ORDER BY ordinal LIMIT ? OFFSET ?'
  ).all(sessionId, limit, offset) as MessageRow[];

  return { data, total };
}

export function getSessionActivity(sessionId: string): SessionActivity {
  const db = getDb();
  const summary = db.prepare(`
    SELECT
      COUNT(*) as total_messages,
      COUNT(timestamp) as timestamped_messages,
      MIN(timestamp) as first_timestamp,
      MAX(timestamp) as last_timestamp
    FROM messages
    WHERE session_id = ?
  `).get(sessionId) as {
    total_messages: number;
    timestamped_messages: number;
    first_timestamp: string | null;
    last_timestamp: string | null;
  };

  if (summary.total_messages === 0) {
    return {
      bucket_count: 0,
      total_messages: 0,
      first_timestamp: null,
      last_timestamp: null,
      timestamped_messages: 0,
      untimestamped_messages: 0,
      navigation_basis: 'ordinal',
      data: [],
    };
  }

  const bucketCount = Math.min(40, Math.max(8, summary.total_messages));
  const bucketed = `
    WITH ordered AS (
      SELECT
        id,
        ordinal,
        role,
        timestamp,
        ROW_NUMBER() OVER (ORDER BY ordinal) - 1 as seq,
        COUNT(*) OVER () as total_count
      FROM messages m
      WHERE session_id = ?
    ),
    bucketed AS (
      SELECT
        MIN(CAST((seq * ?) / total_count AS INTEGER), ? - 1) as bucket_index,
        id,
        ordinal,
        role,
        timestamp
      FROM ordered
    )
  `;
  const rows = db.prepare(`
    ${bucketed}
    SELECT
      bucket_index,
      MIN(ordinal) as start_ordinal,
      MAX(ordinal) as end_ordinal,
      COUNT(*) as message_count,
      0 as user_message_count,
      COALESCE(SUM(CASE WHEN role != 'user' THEN 1 ELSE 0 END), 0) as assistant_message_count,
      MIN(timestamp) as first_timestamp,
      MAX(timestamp) as last_timestamp
    FROM bucketed
    GROUP BY bucket_index
    ORDER BY bucket_index
  `).all(sessionId, bucketCount, bucketCount) as SessionActivityBucket[];

  const rowByIndex = new Map(rows.map(row => [row.bucket_index, row]));
  const relationship = db.prepare('SELECT relationship_type FROM browsing_sessions WHERE id = ?').pluck().get(sessionId) as string | null | undefined;
  if (takesUserMessages(relationship)) {
    const candidates = db.prepare(`
      ${bucketed}
      SELECT b.bucket_index, m.content FROM bucketed b JOIN messages m ON m.id = b.id WHERE ${mayBeUserMessage('m')}
    `).all(sessionId, bucketCount, bucketCount) as Array<{ bucket_index: number; content: string }>;
    for (const candidate of candidates) {
      const bucket = rowByIndex.get(candidate.bucket_index);
      if (bucket && isStoredUserMessage(candidate.content)) bucket.user_message_count += 1;
    }
  }
  const data: SessionActivityBucket[] = [];
  for (let bucketIndex = 0; bucketIndex < bucketCount; bucketIndex++) {
    data.push(rowByIndex.get(bucketIndex) ?? {
      bucket_index: bucketIndex,
      start_ordinal: null,
      end_ordinal: null,
      message_count: 0,
      user_message_count: 0,
      assistant_message_count: 0,
      first_timestamp: null,
      last_timestamp: null,
    });
  }

  const untimestampedMessages = Math.max(0, summary.total_messages - summary.timestamped_messages);
  const navigationBasis = summary.timestamped_messages === 0
    ? 'ordinal'
    : untimestampedMessages === 0
      ? 'timestamp'
      : 'mixed';

  return {
    bucket_count: bucketCount,
    total_messages: summary.total_messages,
    first_timestamp: summary.first_timestamp,
    last_timestamp: summary.last_timestamp,
    timestamped_messages: summary.timestamped_messages,
    untimestamped_messages: untimestampedMessages,
    navigation_basis: navigationBasis,
    data,
  };
}

interface PinnedMessageRecord extends PinnedMessageRow {
  message_ordinal: number;
}

interface PinMessageLookup {
  id: number;
  ordinal: number;
}

export function listPinnedMessages(params: PinsListParams & { session_id?: string } = {}): PinnedMessageRow[] {
  const db = getDb();
  const conditions: string[] = [];
  const values: unknown[] = [];

  if (params.session_id) {
    conditions.push('p.session_id = ?');
    values.push(params.session_id);
  } else if (params.project) {
    conditions.push('bs.project = ?');
    values.push(params.project);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  return db.prepare(`
    SELECT
      p.id,
      p.session_id,
      COALESCE(m.id, p.message_id) as message_id,
      p.message_ordinal,
      m.role,
      m.content,
      m.timestamp as message_timestamp,
      p.created_at,
      bs.project as session_project,
      bs.agent as session_agent,
      bs.first_message as session_first_message,
      bs.title as session_title
    FROM pinned_messages p
    LEFT JOIN messages m
      ON m.session_id = p.session_id
     AND m.ordinal = p.message_ordinal
    LEFT JOIN browsing_sessions bs
      ON bs.id = p.session_id
    ${where}
    ORDER BY p.created_at DESC, p.id DESC
  `).all(...values) as PinnedMessageRecord[];
}

function getPinMessageLookup(sessionId: string, messageId: number): PinMessageLookup | undefined {
  const db = getDb();
  return db.prepare(`
    SELECT id, ordinal
    FROM messages
    WHERE session_id = ? AND id = ?
  `).get(sessionId, messageId) as PinMessageLookup | undefined;
}

export function pinMessage(sessionId: string, messageId: number): PinnedMessageRow | undefined {
  const db = getDb();
  const message = getPinMessageLookup(sessionId, messageId);
  if (!message) return undefined;

  db.prepare(`
    INSERT INTO pinned_messages (session_id, message_id, message_ordinal)
    VALUES (?, ?, ?)
    ON CONFLICT(session_id, message_ordinal)
    DO UPDATE SET message_id = excluded.message_id
  `).run(sessionId, message.id, message.ordinal);

  return db.prepare(`
    SELECT
      p.id,
      p.session_id,
      m.id as message_id,
      p.message_ordinal,
      m.role,
      m.content,
      m.timestamp as message_timestamp,
      p.created_at,
      bs.project as session_project,
      bs.agent as session_agent,
      bs.first_message as session_first_message,
      bs.title as session_title
    FROM pinned_messages p
    LEFT JOIN messages m
      ON m.session_id = p.session_id
     AND m.ordinal = p.message_ordinal
    LEFT JOIN browsing_sessions bs
      ON bs.id = p.session_id
    WHERE p.session_id = ? AND p.message_ordinal = ?
  `).get(sessionId, message.ordinal) as PinnedMessageRecord | undefined;
}

export function unpinMessage(sessionId: string, messageId: number): { removed: boolean; message_ordinal: number | null } {
  const db = getDb();
  const message = getPinMessageLookup(sessionId, messageId);

  if (message) {
    const result = db.prepare(`
      DELETE FROM pinned_messages
      WHERE session_id = ? AND message_ordinal = ?
    `).run(sessionId, message.ordinal);
    return { removed: result.changes > 0, message_ordinal: message.ordinal };
  }

  const storedPin = db.prepare(`
    SELECT message_ordinal
    FROM pinned_messages
    WHERE session_id = ? AND message_id = ?
  `).get(sessionId, messageId) as { message_ordinal: number } | undefined;

  const result = db.prepare(`
    DELETE FROM pinned_messages
    WHERE session_id = ? AND message_id = ?
  `).run(sessionId, messageId);
  return { removed: result.changes > 0, message_ordinal: storedPin?.message_ordinal ?? null };
}

interface FtsSearchResult {
  data: SearchResultRow[];
  total: number;
  cursor?: string;
}

type FtsSearchBaseRow = FtsSearchResult['data'][number];

type FtsSearchRow = FtsSearchBaseRow & {
  search_rank?: number;
};

interface RelevanceCursor {
  rank: number;
  message_id: number;
}

function encodeRelevanceCursor(cursor: RelevanceCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf-8').toString('base64url');
}

/**
 * Search message text. A query is read as FTS5 syntax first; when SQLite
 * rejects it (a hyphenated name, an unmatched quote, a stray colon), each
 * whitespace-separated word is matched literally instead.
 */
export function searchMessages(params: SearchParams): FtsSearchResult {
  try {
    return runMessageSearch(params, params.q);
  } catch (err) {
    const literal = literalMatchQuery(params.q);
    if ((err as { code?: string }).code !== 'SQLITE_ERROR' || literal === params.q) throw err;
    return runMessageSearch(params, literal);
  }
}

function literalMatchQuery(q: string): string {
  return q.trim().split(/\s+/).filter(Boolean).map(word => `"${word.replaceAll('"', '""')}"`).join(' ');
}

function runMessageSearch(params: SearchParams, match: string): FtsSearchResult {
  const db = getDb();
  const limit = Math.min(Math.max(params.limit ?? 20, 1), 100);
  const sort = params.sort === 'relevance' ? 'relevance' : 'recent';
  const cursorState = decodeSearchCursor(params.cursor, sort);

  const conditions: string[] = [];
  const values: unknown[] = [];

  if (params.project) {
    conditions.push('bs.project = ?');
    values.push(params.project);
  }
  if (params.agent) {
    conditions.push('bs.agent = ?');
    values.push(params.agent);
  }

  const joinFilter = conditions.length > 0 ? `AND ${conditions.join(' AND ')}` : '';

  const countSql = `
    SELECT COUNT(*) as c
    FROM messages_fts
    JOIN messages m ON m.rowid = messages_fts.rowid
    JOIN browsing_sessions bs ON bs.id = m.session_id
    WHERE messages_fts MATCH ? ${joinFilter}
  `;
  const total = (db.prepare(countSql).get(match, ...values) as CountResult).c;

  if (sort === 'relevance') {
    const offsetCondition = cursorState
      ? `AND (
          bm25(messages_fts) > ?
          OR (bm25(messages_fts) = ? AND m.id < ?)
        )`
      : '';
    const offsetValues = cursorState
      ? [cursorState.rank, cursorState.rank, cursorState.message_id]
      : [];

    const searchSql = `
      SELECT
        m.session_id,
        m.id as message_id,
        m.ordinal as message_ordinal,
        m.role as message_role,
        snippet(messages_fts, 0, '<mark>', '</mark>', '...', 20) as snippet,
        bs.project as session_project,
        bs.agent as session_agent,
        bs.started_at as session_started_at,
        bs.ended_at as session_ended_at,
        bs.first_message as session_first_message,
        bs.title as session_title,
        bm25(messages_fts) as search_rank
      FROM messages_fts
      JOIN messages m ON m.rowid = messages_fts.rowid
      JOIN browsing_sessions bs ON bs.id = m.session_id
      WHERE messages_fts MATCH ? ${joinFilter} ${offsetCondition}
      ORDER BY search_rank ASC, m.id DESC
      LIMIT ?
    `;

    const rows = db.prepare(searchSql).all(
      match, ...values, ...offsetValues, limit,
    ) as FtsSearchRow[];

    let cursor: string | undefined;
    if (rows.length === limit && rows.length > 0) {
      const last = rows[rows.length - 1];
      if (typeof last?.search_rank === 'number') {
        cursor = encodeRelevanceCursor({
          rank: last.search_rank,
          message_id: last.message_id,
        });
      }
    }

    return {
      data: rows.map(({ search_rank: _searchRank, ...row }) => row as FtsSearchBaseRow),
      total,
      cursor,
    };
  }

  const offsetCondition = cursorState ? `AND m.id < ?` : '';
  const offsetValues = cursorState ? [cursorState.message_id] : [];

  const searchSql = `
    SELECT
      m.session_id,
      m.id as message_id,
      m.ordinal as message_ordinal,
      m.role as message_role,
      snippet(messages_fts, 0, '<mark>', '</mark>', '...', 20) as snippet,
      bs.project as session_project,
      bs.agent as session_agent,
      bs.started_at as session_started_at,
      bs.ended_at as session_ended_at,
      bs.first_message as session_first_message,
      bs.title as session_title
    FROM messages_fts
    JOIN messages m ON m.rowid = messages_fts.rowid
    JOIN browsing_sessions bs ON bs.id = m.session_id
    WHERE messages_fts MATCH ? ${joinFilter} ${offsetCondition}
    ORDER BY m.id DESC
    LIMIT ?
  `;

  const data = db.prepare(searchSql).all(
    match, ...values, ...offsetValues, limit,
  ) as FtsSearchResult['data'];

  let cursor: string | undefined;
  if (data.length === limit && data.length > 0) {
    cursor = String(data[data.length - 1].message_id);
  }

  return { data, total, cursor };
}

type AnalyticsCoverageScope = AnalyticsCoverage['metric_scope'];

interface AnalyticsFilterState {
  conditions: string[];
  values: unknown[];
  where: string;
}

function qualifyColumn(alias: string | undefined, column: string): string {
  return alias ? `${alias}.${column}` : column;
}

function buildAnalyticsFilterState(params: AnalyticsParams = {}, alias?: string): AnalyticsFilterState {
  const conditions: string[] = [];
  const values: unknown[] = [];

  if (params.project) {
    conditions.push(`${qualifyColumn(alias, 'project')} = ?`);
    values.push(params.project);
  }
  if (params.agent) {
    conditions.push(`${qualifyColumn(alias, 'agent')} = ?`);
    values.push(browserAgentName(params.agent));
  }
  const startedAt = qualifyColumn(alias, 'started_at');
  if (params.date_from) {
    conditions.push(`datetime(${startedAt}) >= datetime(?)`);
    values.push(dateParamLowerBound(params.date_from));
  }
  if (params.date_to) {
    conditions.push(`datetime(${startedAt}) < datetime(?)`);
    values.push(dateParamUpperExclusive(params.date_to));
  }

  return {
    conditions,
    values,
    where: conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '',
  };
}

function analyticsFidelityExpr(alias?: string): string {
  const fidelityColumn = qualifyColumn(alias, 'fidelity');
  const integrationModeColumn = qualifyColumn(alias, 'integration_mode');
  return `CASE
    WHEN ${fidelityColumn} = 'full' THEN 'full'
    WHEN ${fidelityColumn} = 'summary' THEN 'summary'
    WHEN ${integrationModeColumn} IN ('claude-jsonl', 'codex-jsonl', 'antigravity-transcript') THEN 'full'
    ELSE 'unknown'
  END`;
}

function analyticsCapabilityExpr(
  capability: 'history' | 'search' | 'tool_analytics' | 'live_items',
  alias?: string,
): string {
  const capabilitiesColumn = qualifyColumn(alias, 'capabilities_json');
  const fidelityColumn = qualifyColumn(alias, 'fidelity');
  const integrationModeColumn = qualifyColumn(alias, 'integration_mode');
  return `COALESCE(
    json_extract(${capabilitiesColumn}, '$.${capability}'),
    CASE
      WHEN ${integrationModeColumn} IN ('claude-jsonl', 'codex-jsonl', 'antigravity-transcript') OR ${fidelityColumn} = 'full' THEN 'full'
      WHEN ${fidelityColumn} = 'summary' THEN 'none'
      ELSE 'unknown'
    END
  )`;
}

function hasTranscriptHistoryCondition(alias?: string): string {
  const idCol = qualifyColumn(alias, 'id');
  const agentCol = qualifyColumn(alias, 'agent');
  const modeCol = qualifyColumn(alias, 'integration_mode');
  const fidelityCol = qualifyColumn(alias, 'fidelity');
  return `${analyticsCapabilityExpr('history', alias)} != 'none'
    AND COALESCE(${modeCol}, '') != 'antigravity-sqlite'
    AND NOT (${agentCol} = 'antigravity' AND ${fidelityCol} = 'summary' AND COALESCE(${modeCol}, '') != 'antigravity-transcript')
    AND EXISTS (SELECT 1 FROM messages m WHERE m.session_id = ${idCol})`;
}

function toolAnalyticsCapableCondition(alias?: string): string {
  return `${analyticsCapabilityExpr('tool_analytics', alias)} IN ('summary', 'full')`;
}

function roundMetric(value: number): number {
  return Math.round(value * 100) / 100;
}

function inclusiveDateSpanDays(earliest: string | null, latest: string | null): number {
  if (!earliest || !latest) return 0;
  const earliestDate = new Date(`${localDayOf(earliest) ?? earliest.slice(0, 10)}T00:00:00.000Z`);
  const latestDate = new Date(`${localDayOf(latest) ?? latest.slice(0, 10)}T00:00:00.000Z`);
  return Math.max(1, Math.round(
    (latestDate.getTime() - earliestDate.getTime()) / 86_400_000
  ) + 1);
}

function enumerateDateRange(from: string, to: string): string[] {
  const start = new Date(`${from}T00:00:00.000Z`);
  const end = new Date(`${to}T00:00:00.000Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end) {
    return [];
  }

  const dates: string[] = [];
  for (let cursor = start.getTime(); cursor <= end.getTime(); cursor += 86_400_000) {
    dates.push(new Date(cursor).toISOString().slice(0, 10));
  }
  return dates;
}

function addDaysToDateString(date: string, days: number): string | null {
  const parsed = new Date(`${date}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) return null;
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().slice(0, 10);
}

function parseJsonString(value: string | null | undefined): unknown {
  if (!value) return undefined;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

interface SkillAccumulator {
  total: number;
  skills: Map<string, number>;
}

function addSkillCount(days: Map<string, SkillAccumulator>, date: string, skillName: string): void {
  const existing = days.get(date) ?? { total: 0, skills: new Map<string, number>() };
  existing.total += 1;
  existing.skills.set(skillName, (existing.skills.get(skillName) ?? 0) + 1);
  days.set(date, existing);
}

export function getAnalyticsCoverage(
  params: AnalyticsParams = {},
  scope: AnalyticsCoverageScope = 'all_sessions',
): AnalyticsCoverage {
  const db = getDb();
  const filter = buildAnalyticsFilterState(params);
  const includedCondition = scope === 'tool_analytics_capable' ? toolAnalyticsCapableCondition() : '1 = 1';
  const fidelityExpr = analyticsFidelityExpr();
  const historyExpr = analyticsCapabilityExpr('history');
  const searchExpr = analyticsCapabilityExpr('search');
  const toolAnalyticsExpr = analyticsCapabilityExpr('tool_analytics');
  const liveItemsExpr = analyticsCapabilityExpr('live_items');

  const row = db.prepare(`
    SELECT
      COUNT(*) as matching_sessions,
      COALESCE(SUM(CASE WHEN ${includedCondition} THEN 1 ELSE 0 END), 0) as included_sessions,
      COALESCE(SUM(CASE WHEN ${fidelityExpr} = 'full' THEN 1 ELSE 0 END), 0) as fidelity_full,
      COALESCE(SUM(CASE WHEN ${fidelityExpr} = 'summary' THEN 1 ELSE 0 END), 0) as fidelity_summary,
      COALESCE(SUM(CASE WHEN ${fidelityExpr} = 'unknown' THEN 1 ELSE 0 END), 0) as fidelity_unknown,
      COALESCE(SUM(CASE WHEN ${historyExpr} = 'full' THEN 1 ELSE 0 END), 0) as history_full,
      COALESCE(SUM(CASE WHEN ${historyExpr} = 'summary' THEN 1 ELSE 0 END), 0) as history_summary,
      COALESCE(SUM(CASE WHEN ${historyExpr} = 'none' THEN 1 ELSE 0 END), 0) as history_none,
      COALESCE(SUM(CASE WHEN ${historyExpr} = 'unknown' THEN 1 ELSE 0 END), 0) as history_unknown,
      COALESCE(SUM(CASE WHEN ${searchExpr} = 'full' THEN 1 ELSE 0 END), 0) as search_full,
      COALESCE(SUM(CASE WHEN ${searchExpr} = 'summary' THEN 1 ELSE 0 END), 0) as search_summary,
      COALESCE(SUM(CASE WHEN ${searchExpr} = 'none' THEN 1 ELSE 0 END), 0) as search_none,
      COALESCE(SUM(CASE WHEN ${searchExpr} = 'unknown' THEN 1 ELSE 0 END), 0) as search_unknown,
      COALESCE(SUM(CASE WHEN ${toolAnalyticsExpr} = 'full' THEN 1 ELSE 0 END), 0) as tool_analytics_full,
      COALESCE(SUM(CASE WHEN ${toolAnalyticsExpr} = 'summary' THEN 1 ELSE 0 END), 0) as tool_analytics_summary,
      COALESCE(SUM(CASE WHEN ${toolAnalyticsExpr} = 'none' THEN 1 ELSE 0 END), 0) as tool_analytics_none,
      COALESCE(SUM(CASE WHEN ${toolAnalyticsExpr} = 'unknown' THEN 1 ELSE 0 END), 0) as tool_analytics_unknown,
      COALESCE(SUM(CASE WHEN ${liveItemsExpr} = 'full' THEN 1 ELSE 0 END), 0) as live_items_full,
      COALESCE(SUM(CASE WHEN ${liveItemsExpr} = 'summary' THEN 1 ELSE 0 END), 0) as live_items_summary,
      COALESCE(SUM(CASE WHEN ${liveItemsExpr} = 'none' THEN 1 ELSE 0 END), 0) as live_items_none,
      COALESCE(SUM(CASE WHEN ${liveItemsExpr} = 'unknown' THEN 1 ELSE 0 END), 0) as live_items_unknown
    FROM browsing_sessions
    ${filter.where}
  `).get(...filter.values) as Record<string, number>;

  const matchingSessions = row['matching_sessions'] ?? 0;
  const includedSessions = row['included_sessions'] ?? 0;

  return {
    metric_scope: scope,
    matching_sessions: matchingSessions,
    included_sessions: includedSessions,
    excluded_sessions: Math.max(0, matchingSessions - includedSessions),
    fidelity_breakdown: {
      full: row['fidelity_full'] ?? 0,
      summary: row['fidelity_summary'] ?? 0,
      unknown: row['fidelity_unknown'] ?? 0,
    },
    capability_breakdown: {
      history: {
        full: row['history_full'] ?? 0,
        summary: row['history_summary'] ?? 0,
        none: row['history_none'] ?? 0,
        unknown: row['history_unknown'] ?? 0,
      },
      search: {
        full: row['search_full'] ?? 0,
        summary: row['search_summary'] ?? 0,
        none: row['search_none'] ?? 0,
        unknown: row['search_unknown'] ?? 0,
      },
      tool_analytics: {
        full: row['tool_analytics_full'] ?? 0,
        summary: row['tool_analytics_summary'] ?? 0,
        none: row['tool_analytics_none'] ?? 0,
        unknown: row['tool_analytics_unknown'] ?? 0,
      },
      live_items: {
        full: row['live_items_full'] ?? 0,
        summary: row['live_items_summary'] ?? 0,
        none: row['live_items_none'] ?? 0,
        unknown: row['live_items_unknown'] ?? 0,
      },
    },
    note: scope === 'tool_analytics_capable'
      ? 'Only sessions whose capability contract exposes tool analytics are included in this metric.'
      : 'This metric includes every session matching the current filters, including summary-only sessions.',
  };
}

export function getAnalyticsSummary(params: AnalyticsParams = {}): AnalyticsSummary {
  const db = getDb();
  const filter = buildAnalyticsFilterState(params);

  const row = db.prepare(`
    SELECT
      COALESCE(${startedSessionCount}, 0) as total_sessions,
      COALESCE(SUM(message_count), 0) as total_messages,
      COALESCE(SUM(user_message_count), 0) as total_user_messages,
      MIN(started_at) as earliest,
      MAX(started_at) as latest
    FROM browsing_sessions
    ${filter.where}
  `).get(...filter.values) as {
    total_sessions: number;
    total_messages: number;
    total_user_messages: number;
    earliest: string | null;
    latest: string | null;
  };

  let dailyAvgSessions = 0;
  let dailyAvgMessages = 0;
  if (row.earliest && row.latest) {
    const days = Math.max(rangeSpanDays(params, row.earliest, row.latest), 1);
    dailyAvgSessions = roundMetric(row.total_sessions / days);
    dailyAvgMessages = roundMetric(row.total_messages / days);
  }

  return {
    total_sessions: row.total_sessions,
    total_messages: row.total_messages,
    total_user_messages: row.total_user_messages,
    daily_average_sessions: dailyAvgSessions,
    daily_average_messages: dailyAvgMessages,
    date_range: {
      earliest: row.earliest,
      latest: row.latest,
    },
    coverage: getAnalyticsCoverage(params, 'all_sessions'),
  };
}

export function getAnalyticsActivity(params: AnalyticsParams = {}): ActivityDataPoint[] {
  const db = getDb();
  const filter = buildAnalyticsFilterState(params);

  const rows = db.prepare(`
    SELECT started_at, message_count, user_message_count, relationship_type
    FROM browsing_sessions
    ${filter.where}
  `).all(...filter.values) as Array<{
    started_at: string | null; message_count: number; user_message_count: number; relationship_type: string | null;
  }>;

  // WHY: SQLite cannot bucket timestamps by the configured IANA time zone.
  const byDate = new Map<string, ActivityDataPoint>();
  for (const row of rows) {
    const date = row.started_at ? localDayOf(row.started_at) : null;
    if (!date) continue;
    const point = byDate.get(date) ?? { date, sessions: 0, messages: 0, user_messages: 0 };
    if (isStartedSession(row.relationship_type)) point.sessions += 1;
    point.messages += row.message_count ?? 0;
    point.user_messages += row.user_message_count ?? 0;
    byDate.set(date, point);
  }
  // WHY: Omitting idle days would compress the chart's time axis.
  const active = [...byDate.keys()].sort();
  const from = rangeDay(params.date_from, 'from') ?? active[0];
  const to = rangeDay(params.date_to, 'to') ?? active[active.length - 1];
  if (!from || !to) return [];
  return enumerateDateRange(from, to)
    .map(date => byDate.get(date) ?? { date, sessions: 0, messages: 0, user_messages: 0 });
}

/**
 * The calendar days a per-day average divides by: the selected range, or,
 * without one, the first to the last active day.
 */
function rangeSpanDays(
  params: { date_from?: string; date_to?: string },
  earliest: string | null,
  latest: string | null,
): number {
  const from = rangeDay(params.date_from, 'from') ?? (earliest ? localDayOf(earliest) ?? undefined : undefined);
  const to = rangeDay(params.date_to, 'to') ?? (latest ? localDayOf(latest) ?? undefined : undefined);
  if (!from || !to) return 0;
  return enumerateDateRange(from, to).length;
}

/** The local day a `date_from`/`date_to` param names. */
function rangeDay(param: string | undefined, side: 'from' | 'to'): string | undefined {
  if (!param) return undefined;
  if (/^\d{4}-\d{2}-\d{2}$/.test(param)) return param;
  return localDayOf(side === 'from' ? dateParamLowerBound(param) : param) ?? undefined;
}

export function getAnalyticsProjects(params: AnalyticsParams = {}): ProjectBreakdown[] {
  const db = getDb();
  const filter = buildAnalyticsFilterState(params);
  const where = ['project IS NOT NULL', ...filter.conditions].join(' AND ');

  return db.prepare(`
    SELECT
      project,
      COALESCE(${startedSessionCount}, 0) as session_count,
      COALESCE(SUM(message_count), 0) as message_count,
      COALESCE(SUM(user_message_count), 0) as user_message_count
    FROM browsing_sessions
    WHERE ${where}
    GROUP BY project
    ORDER BY message_count DESC, session_count DESC, project ASC
  `).all(...filter.values) as ProjectBreakdown[];
}

export function getAnalyticsTools(params: AnalyticsParams = {}): ToolUsageStat[] {
  const db = getDb();
  const filter = buildAnalyticsFilterState(params, 'bs');
  const where = [...filter.conditions, toolAnalyticsCapableCondition('bs')].join(' AND ');

  return db.prepare(`
    SELECT
      tc.tool_name,
      tc.category,
      COUNT(*) as count
    FROM tool_calls tc
    JOIN browsing_sessions bs ON bs.id = tc.session_id
    WHERE ${where}
    GROUP BY tc.tool_name, tc.category
    ORDER BY count DESC, tc.tool_name ASC
  `).all(...filter.values) as ToolUsageStat[];
}

export function getMonitorToolStats(params: UsageParams = {}): MonitorToolStat[] {
  const db = getDb();
  const filter = buildUsageFilterState(params, 'e');
  const where = [...filter.conditions, 'e.tool_name IS NOT NULL'].join(' AND ');

  const rows = db.prepare(`
    SELECT
      e.tool_name,
      COUNT(*) as total_calls,
      COALESCE(SUM(CASE WHEN e.status = 'error' THEN 1 ELSE 0 END), 0) as error_count,
      ROUND(CAST(COALESCE(SUM(CASE WHEN e.status = 'error' THEN 1 ELSE 0 END), 0) AS REAL) / COUNT(*), 4) as error_rate,
      ROUND(AVG(e.duration_ms)) as avg_duration_ms
    FROM events e
    WHERE ${where}
    GROUP BY e.tool_name
    ORDER BY total_calls DESC, e.tool_name ASC
  `).all(...filter.values) as Array<Omit<MonitorToolStat, 'by_agent'>>;

  const agentRows = db.prepare(`
    SELECT
      e.tool_name,
      e.agent_type,
      COUNT(*) as count
    FROM events e
    WHERE ${where}
    GROUP BY e.tool_name, e.agent_type
    ORDER BY e.tool_name, count DESC
  `).all(...filter.values) as Array<{ tool_name: string; agent_type: string; count: number }>;

  const byAgent = new Map<string, Record<string, number>>();
  for (const row of agentRows) {
    const next = byAgent.get(row.tool_name) ?? {};
    next[row.agent_type] = row.count;
    byAgent.set(row.tool_name, next);
  }

  return rows.map(row => ({
    ...row,
    by_agent: byAgent.get(row.tool_name) ?? {},
  }));
}

export const MONITOR_SESSIONS_MAX_LIMIT = 500;

const MONITOR_FILE_EDIT_TOOLS = [
  'Edit', 'Write', 'MultiEdit', 'apply_patch', 'write_stdin',
  'edit_file', 'write_file', 'write_to_file', 'replace_file_content',
  'multi_replace_file_content', 'file_change', 'code_action',
] as const;

function monitorEditedFilePathExpr(alias: string): string {
  return `COALESCE(
    NULLIF(json_extract(${alias}.metadata, '$.file_path'), ''),
    NULLIF(json_extract(${alias}.metadata, '$.Path'), ''),
    NULLIF(json_extract(${alias}.metadata, '$.TargetFile'), ''),
    NULLIF(json_extract(${alias}.metadata, '$.AbsolutePath'), '')
  )`;
}

const MONITOR_BROWSING_COLUMNS = `
      bs.title AS title,
      bs.first_message AS first_message,
      bs.context_used_tokens AS context_used_tokens,
      bs.context_window_tokens AS context_window_tokens,
      bs.integration_mode AS integration_mode,
      bs.fidelity AS fidelity,
      bs.parent_session_id AS parent_session_id`;

function withMonitorOccupancy(row: Omit<MonitorSessionRow, 'context_pct'>): MonitorSessionRow {
  return {
    ...row,
    context_pct: computeOccupancy({
      usedTokens: row.context_used_tokens,
      window: row.context_window_tokens,
    })?.pct ?? null,
  };
}

export function listMonitorSessions(params: MonitorSessionsParams = {}): { sessions: MonitorSessionRow[]; total: number } {
  const db = getDb();
  updateIdleSessions(config.sessionTimeoutMinutes);

  const conditions: string[] = [];
  const values: unknown[] = [];

  if (params.status) {
    conditions.push('s.status = ?');
    values.push(params.status);
  }
  if (params.exclude_status) {
    conditions.push('s.status != ?');
    values.push(params.exclude_status);
  }
  if (params.project) {
    conditions.push('s.project = ?');
    values.push(params.project);
  }
  if (params.agent) {
    conditions.push('s.agent_type = ?');
    values.push(params.agent);
  }
  if (params.date_from) {
    conditions.push('datetime(s.last_event_at) >= datetime(?)');
    values.push(dateParamLowerBound(params.date_from));
  }
  if (params.date_to) {
    conditions.push('datetime(s.last_event_at) < datetime(?)');
    values.push(dateParamUpperExclusive(params.date_to));
  }
  conditions.push(`(
    NOT EXISTS (SELECT 1 FROM events b WHERE b.session_id = s.id AND b.source = 'benchmark')
    OR EXISTS (SELECT 1 FROM events r WHERE r.session_id = s.id AND ${excludeBenchmarkUsageCondition('r')})
  )`);

  // WHY: The Monitor sends zero when it requests every live session.
  const requestedLimit = Number.isFinite(params.limit) ? Math.trunc(params.limit as number) : 50;
  const limit = requestedLimit > 0
    ? Math.min(requestedLimit, MONITOR_SESSIONS_MAX_LIMIT)
    : MONITOR_SESSIONS_MAX_LIMIT;
  const where = `WHERE ${conditions.join(' AND ')}`;
  const queryValues = [...values, limit];

  // WHY: Usage from both import and OTEL must appear once in cost totals even when both event rows
  // remain visible.
  const countedUsage = excludeOverlappingOtelUsageCondition('e');

  // WHY: Grouping only the selected page avoids seven correlated aggregates per returned session.
  const sessions = db.prepare(`
    WITH page AS (
      SELECT s.*
      FROM sessions s
      ${where}
      ORDER BY
        CASE s.status WHEN 'active' THEN 0 WHEN 'idle' THEN 1 ELSE 2 END,
        datetime(s.last_event_at) DESC,
        s.id DESC
      LIMIT ?
    ),
    agg AS (
      SELECT
        e.session_id,
        COUNT(*) AS event_count,
        SUM(CASE WHEN ${countedUsage} THEN e.tokens_in END) AS tokens_in,
        SUM(CASE WHEN ${countedUsage} THEN e.tokens_out END) AS tokens_out,
        SUM(CASE WHEN ${countedUsage} THEN e.cost_usd END) AS total_cost_usd,
        COUNT(DISTINCT CASE
          WHEN json_valid(e.metadata) = 1
            AND e.tool_name IN (${sqlStringList(MONITOR_FILE_EDIT_TOOLS)})
          THEN ${monitorEditedFilePathExpr('e')}
        END) AS files_edited,
        SUM(CASE
          WHEN json_valid(e.metadata) = 1 AND json_extract(e.metadata, '$.lines_added') IS NOT NULL
          THEN CAST(json_extract(e.metadata, '$.lines_added') AS INTEGER)
        END) AS lines_added,
        SUM(CASE
          WHEN json_valid(e.metadata) = 1 AND json_extract(e.metadata, '$.lines_removed') IS NOT NULL
          THEN CAST(json_extract(e.metadata, '$.lines_removed') AS INTEGER)
        END) AS lines_removed
      FROM events e
      WHERE e.session_id IN (SELECT id FROM page)
        AND ${excludeBenchmarkUsageCondition('e')}
      GROUP BY e.session_id
    )
    SELECT
      page.*,
      json_extract(page.metadata, '$.mode') as mode,
      COALESCE(agg.event_count, 0) as event_count,
      COALESCE(agg.tokens_in, 0) as tokens_in,
      COALESCE(agg.tokens_out, 0) as tokens_out,
      COALESCE(agg.total_cost_usd, 0) as total_cost_usd,
      COALESCE(agg.files_edited, 0) as files_edited,
      COALESCE(agg.lines_added, 0) as lines_added,
      COALESCE(agg.lines_removed, 0) as lines_removed,
      ${MONITOR_BROWSING_COLUMNS}
    FROM page
    LEFT JOIN agg ON agg.session_id = page.id
    LEFT JOIN browsing_sessions bs ON bs.id = page.id
    ORDER BY
      CASE page.status WHEN 'active' THEN 0 WHEN 'idle' THEN 1 ELSE 2 END,
      datetime(page.last_event_at) DESC,
      page.id DESC
  `).all(...queryValues) as Array<Omit<MonitorSessionRow, 'context_pct'>>;

  return { sessions: sessions.map(withMonitorOccupancy), total: sessions.length };
}

/**
 * The count and page reads behind the Monitor event feed, shared with plan
 * tests so they explain the statements the endpoint runs.
 */
export function monitorEventsStatements(params: MonitorEventsParams = {}): {
  count: { sql: string; values: unknown[] };
  page: { sql: string; values: unknown[] };
} {
  const conditions: string[] = [];
  const values: unknown[] = [];

  if (params.agent) {
    // WHY: The agent filter reads an agent-ordered index newest-first, alone or with
    // an event type or tool (idx_events_agent_event_covering/_tool_order). A model
    // or session has no agent-ordered composite, and walking the agent index
    // for a rare or absent value visits every row of the agent (seconds), so the
    // unary `+` lets that filter's own index lead. branch and source have no
    // index, so the agent index stays the narrower path for them.
    const narrower = params.session_id || params.model;
    conditions.push(narrower ? '+agent_type = ?' : 'agent_type = ?');
    values.push(params.agent);
  }
  if (params.event_type) {
    conditions.push('event_type = ?');
    values.push(params.event_type);
  }
  if (params.tool_name) {
    conditions.push('tool_name = ?');
    values.push(params.tool_name);
  }
  if (params.session_id) {
    conditions.push('session_id = ?');
    values.push(params.session_id);
  }
  if (params.branch) {
    conditions.push('branch = ?');
    values.push(params.branch);
  }
  if (params.model) {
    conditions.push('model = ?');
    values.push(params.model);
  }
  if (params.source) {
    conditions.push('source = ?');
    values.push(params.source);
  } else {
    conditions.push(excludeBenchmarkUsageCondition('events'));
  }
  if (params.since) {
    conditions.push('datetime(created_at) >= datetime(?)');
    values.push(params.since);
  }
  if (params.until) {
    conditions.push('datetime(created_at) <= datetime(?)');
    values.push(params.until);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const limit = Math.min(Math.max(params.limit ?? 50, 1), 500);
  const offset = Math.max(params.offset ?? 0, 0);
  return {
    count: { sql: `SELECT COUNT(*) as c FROM events ${where}`, values },
    page: {
      sql: `
    SELECT * FROM events ${where}
    ORDER BY datetime(created_at) DESC, id DESC
    LIMIT ? OFFSET ?
  `,
      values: [...values, limit, offset],
    },
  };
}

export function listMonitorEvents(params: MonitorEventsParams = {}): { events: MonitorEventRow[]; total: number } {
  const db = getDb();
  const { count, page } = monitorEventsStatements(params);
  const total = (db.prepare(count.sql).get(...count.values) as CountResult).c;
  const events = db.prepare(page.sql).all(...page.values) as MonitorEventRow[];

  return { events, total };
}

function listMonitorProviderQuotas(): MonitorQuotaSnapshot[] {
  return getProviderQuotas();
}

export type MonitorStatsStatementName =
  | 'total_events' | 'usage' | 'active_sessions' | 'total_sessions' | 'live_sessions'
  | 'active_agents' | 'tool_breakdown' | 'agent_breakdown' | 'model_breakdown' | 'branches';

export interface MonitorStatsStatement {
  name: MonitorStatsStatementName;
  sql: string;
  values: unknown[];
}

/**
 * The reads a filtered Monitor stats request runs, in order. The verification
 * CLI times these same statements, so a probe measures the product's queries
 * rather than a copy that can drift.
 */
export function monitorStatsStatements(params: MonitorStatsParams = {}): {
  statements: MonitorStatsStatement[];
  usageWhere: string;
  values: unknown[];
} {
  const conditions: string[] = [excludeBenchmarkUsageCondition('e')];
  const values: unknown[] = [];

  if (params.agent) {
    conditions.push('e.agent_type = ?');
    values.push(params.agent);
  }
  if (params.since) {
    conditions.push('datetime(e.created_at) >= datetime(?)');
    values.push(params.since);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  // WHY: Event count retains overlapping OTEL rows; usage totals reconcile them
  // away. Put the reconciliation predicate in WHERE so SQLite performs its
  // session+timestamp lookup once per candidate row, not once per SUM column.
  // The unary `+` on the agent filter keeps SQLite from seeking an agent-led
  // index, none of which covers the token columns, and looking up every row of
  // that agent (seconds); it scans the covering usage index instead.
  const usageConditions = conditions.map(condition => condition === 'e.agent_type = ?' ? '+e.agent_type = ?' : condition);
  const usageWhere = `WHERE ${usageConditions.join(' AND ')}
    AND ${usageMetricPresenceCondition('e')}
    AND ${excludeOverlappingOtelUsageCondition('e')}`;
  const toolWhere = conditions.length > 0 ? `${where} AND tool_name IS NOT NULL` : 'WHERE tool_name IS NOT NULL';
  const modelWhere = conditions.length > 0 ? `${where} AND model IS NOT NULL` : 'WHERE model IS NOT NULL';

  const statements: MonitorStatsStatement[] = [
    { name: 'total_events', sql: `SELECT COUNT(*) as count FROM events e ${where}`, values },
    { name: 'usage', sql: monitorUsageSql(usageWhere), values },
    { name: 'active_sessions', sql: `SELECT COUNT(*) as count FROM sessions WHERE status = 'active'`, values: [] },
    { name: 'total_sessions', sql: `SELECT COUNT(*) as count FROM sessions`, values: [] },
    { name: 'live_sessions', sql: `SELECT COUNT(*) as count FROM sessions WHERE status != 'ended'`, values: [] },
    { name: 'active_agents', sql: `SELECT COUNT(DISTINCT agent_type) as count FROM sessions WHERE status != 'ended'`, values: [] },
    { name: 'tool_breakdown', sql: `
      SELECT tool_name, COUNT(*) as count FROM events e
      ${toolWhere}
      GROUP BY tool_name ORDER BY count DESC, tool_name
    `, values },
    { name: 'agent_breakdown', sql: `
      SELECT agent_type, COUNT(*) as count FROM events e ${where}
      GROUP BY agent_type ORDER BY count DESC, agent_type
    `, values },
    { name: 'model_breakdown', sql: `
      SELECT model, COUNT(*) as count FROM events e
      ${modelWhere}
      GROUP BY model ORDER BY count DESC, model
    `, values },
    { name: 'branches', sql: `
      SELECT DISTINCT branch FROM sessions WHERE branch IS NOT NULL ORDER BY last_event_at DESC
    `, values: [] },
  ];
  return { statements, usageWhere, values };
}

export function getMonitorStats(params: MonitorStatsParams = {}): MonitorStats {
  if (!params.agent && !params.since) {
    // WHY: The Monitor and its SSE broadcaster must agree on the same all-time snapshot.
    const stats = getStatsForBroadcast();
    const quotaMonitor = listMonitorProviderQuotas();
    return {
      ...stats,
      quota_monitor: quotaMonitor,
      usage_monitor: quotaMonitor,
    };
  }

  const db = getDb();
  updateIdleSessions(config.sessionTimeoutMinutes);

  const { statements, usageWhere, values } = monitorStatsStatements(params);
  const run = (name: MonitorStatsStatementName) => {
    const statement = statements.find(entry => entry.name === name)!;
    return db.prepare(statement.sql).all(...statement.values) as Array<Record<string, unknown>>;
  };
  const count = (name: MonitorStatsStatementName) => Number(run(name)[0]?.count ?? 0);

  const totalEvents = count('total_events');
  const usageTotals = sumMonitorUsage(db, usageWhere, values);
  const activeSessions = count('active_sessions');
  const totalSessions = count('total_sessions');
  const liveSessions = count('live_sessions');
  const activeAgents = count('active_agents');
  const toolBreakdown = Object.fromEntries(
    (run('tool_breakdown') as Array<{ tool_name: string; count: number }>).map(row => [row.tool_name, row.count]));
  const agentBreakdown = Object.fromEntries(
    (run('agent_breakdown') as Array<{ agent_type: string; count: number }>).map(row => [row.agent_type, row.count]));
  const modelBreakdown = Object.fromEntries(
    (run('model_breakdown') as Array<{ model: string; count: number }>).map(row => [row.model, row.count]));
  const branchRows = run('branches') as Array<{ branch: string }>;

  const quotaMonitor = listMonitorProviderQuotas();
  return {
    total_events: totalEvents,
    active_sessions: activeSessions,
    total_sessions: totalSessions,
    live_sessions: liveSessions,
    active_agents: activeAgents,
    ...usageTotals,
    tool_breakdown: toolBreakdown,
    agent_breakdown: agentBreakdown,
    model_breakdown: modelBreakdown,
    branches: branchRows.map(row => row.branch),
    quota_monitor: quotaMonitor,
    usage_monitor: quotaMonitor,
  };
}

export function getMonitorFilterOptions(): MonitorFilterOptions {
  const db = getDb();

  const agentTypes = (db.prepare(
    'SELECT DISTINCT agent_type FROM events WHERE agent_type IS NOT NULL ORDER BY agent_type'
  ).all() as { agent_type: string }[]).map(row => row.agent_type);

  const eventTypes = (db.prepare(
    'SELECT DISTINCT event_type FROM events WHERE event_type IS NOT NULL ORDER BY event_type'
  ).all() as { event_type: string }[]).map(row => row.event_type);

  const toolNames = (db.prepare(
    'SELECT DISTINCT tool_name FROM events WHERE tool_name IS NOT NULL ORDER BY tool_name'
  ).all() as { tool_name: string }[]).map(row => row.tool_name);

  const models = (db.prepare(
    'SELECT DISTINCT model FROM events WHERE model IS NOT NULL ORDER BY model'
  ).all() as { model: string }[]).map(row => row.model);

  const projects = (db.prepare(
    'SELECT DISTINCT project FROM sessions WHERE project IS NOT NULL ORDER BY project'
  ).all() as { project: string }[]).map(row => row.project);

  const branchRows = db.prepare(`
    SELECT branch, project, MAX(last_event_at) as latest
    FROM sessions
    WHERE branch IS NOT NULL AND branch != 'HEAD'
    GROUP BY branch
    ORDER BY latest DESC
  `).all() as { branch: string; project: string | null; latest: string }[];
  const branches = branchRows.map(row => ({
    value: row.branch,
    label: row.project ? `${row.project} / ${row.branch}` : row.branch,
  }));

  const sources = (db.prepare(
    'SELECT DISTINCT source FROM events WHERE source IS NOT NULL ORDER BY source'
  ).all() as { source: string }[]).map(row => row.source);

  return { agent_types: agentTypes, event_types: eventTypes, tool_names: toolNames, models, projects, branches, sources };
}

export function getMonitorSessionWithEvents(sessionId: string, eventLimit = 10): {
  session: MonitorSessionRow | undefined;
  events: MonitorEventRow[];
} {
  const db = getDb();
  updateIdleSessions(config.sessionTimeoutMinutes);
  const limit = Math.min(Math.max(eventLimit, 0), 500);
  const countedUsage = excludeOverlappingOtelUsageCondition('e');

  const session = db.prepare(`
    SELECT s.*,
      json_extract(s.metadata, '$.mode') as mode,
      COALESCE((SELECT COUNT(*) FROM events e WHERE e.session_id = s.id), 0) as event_count,
      COALESCE((SELECT SUM(e.tokens_in) FROM events e WHERE e.session_id = s.id AND ${countedUsage}), 0) as tokens_in,
      COALESCE((SELECT SUM(e.tokens_out) FROM events e WHERE e.session_id = s.id AND ${countedUsage}), 0) as tokens_out,
      COALESCE((SELECT SUM(e.cost_usd) FROM events e WHERE e.session_id = s.id AND ${countedUsage}), 0) as total_cost_usd,
      COALESCE((SELECT COUNT(DISTINCT ${monitorEditedFilePathExpr('e')}) FROM events e WHERE e.session_id = s.id AND json_valid(e.metadata) = 1 AND e.tool_name IN (${sqlStringList(MONITOR_FILE_EDIT_TOOLS)}) AND ${monitorEditedFilePathExpr('e')} IS NOT NULL), 0) as files_edited,
      COALESCE((SELECT SUM(CAST(json_extract(e.metadata, '$.lines_added') AS INTEGER)) FROM events e WHERE e.session_id = s.id AND json_valid(e.metadata) = 1 AND json_extract(e.metadata, '$.lines_added') IS NOT NULL), 0) as lines_added,
      COALESCE((SELECT SUM(CAST(json_extract(e.metadata, '$.lines_removed') AS INTEGER)) FROM events e WHERE e.session_id = s.id AND json_valid(e.metadata) = 1 AND json_extract(e.metadata, '$.lines_removed') IS NOT NULL), 0) as lines_removed,
      ${MONITOR_BROWSING_COLUMNS}
    FROM sessions s
    LEFT JOIN browsing_sessions bs ON bs.id = s.id
    WHERE s.id = ?
  `).get(sessionId) as Omit<MonitorSessionRow, 'context_pct'> | undefined;

  const events = db.prepare(`
    SELECT * FROM events
    WHERE session_id = ?
    ORDER BY datetime(created_at) DESC, id DESC
    LIMIT ?
  `).all(sessionId, limit) as MonitorEventRow[];

  return { session: session ? withMonitorOccupancy(session) : undefined, events };
}

function monitorTranscriptDetail(event: MonitorTranscriptEvent): string | undefined {
  try {
    const meta = JSON.parse(event.metadata || '{}') as Record<string, unknown>;
    if (typeof meta.message === 'string' && event.event_type === 'user_prompt') return meta.message;
    if (typeof meta.content_preview === 'string') return meta.content_preview;
    if (meta.otel_event_name === 'codex.tool_result' && typeof meta.output === 'string' && meta.output) return meta.output;
    if (typeof meta.command === 'string') return meta.command;
    if (typeof meta.file_path === 'string') return meta.file_path;
    if (typeof meta.pattern === 'string') return meta.pattern;
    if (typeof meta.query === 'string') return meta.query;
    if (typeof meta.diff_preview === 'string') return meta.diff_preview;
    if (typeof meta.error === 'string') return meta.error;
    if (meta.error && typeof meta.error === 'object' && 'message' in meta.error) {
      const message = (meta.error as { message?: unknown }).message;
      if (typeof message === 'string') return message;
    }
    if (meta.arguments && typeof meta.arguments === 'object' && 'cmd' in meta.arguments) {
      const command = (meta.arguments as { cmd?: unknown }).cmd;
      if (typeof command === 'string') return command;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function monitorTranscriptRole(eventType: string): MonitorTranscriptEntry['role'] {
  switch (eventType) {
    case 'session_start':
    case 'turn_end':
    case 'session_end':
      return 'system';
    case 'user_prompt':
      return 'user';
    case 'tool_use':
      return 'tool';
    case 'error':
      return 'assistant';
    default:
      return 'assistant';
  }
}

function monitorTranscriptEntry(event: MonitorTranscriptEvent): MonitorTranscriptEntry {
  const entry: MonitorTranscriptEntry = {
    role: monitorTranscriptRole(event.event_type),
    type: event.event_type,
    timestamp: event.client_timestamp || event.created_at,
  };

  if (event.tool_name) entry.tool_name = event.tool_name;
  const detail = monitorTranscriptDetail(event);
  if (detail) entry.detail = detail;
  if (event.status !== 'success') entry.status = event.status;
  if (event.model) entry.model = event.model;
  if (event.tokens_in > 0) entry.tokens_in = event.tokens_in;
  if (event.tokens_out > 0) entry.tokens_out = event.tokens_out;
  if (event.cost_usd && event.cost_usd > 0) entry.cost_usd = event.cost_usd;
  if (event.duration_ms) entry.duration_ms = event.duration_ms;

  return entry;
}

function monitorTranscriptContent(entry: MonitorTranscriptEntry): string {
  const label = entry.tool_name ? `${entry.type} > ${entry.tool_name}` : entry.type;
  return entry.detail ? `${label}: ${entry.detail}` : label;
}

export function getMonitorSessionTranscript(sessionId: string): {
  session_id: string;
  entries: MonitorTranscriptEntry[];
  transcript: MonitorTranscriptRow[];
} | null {
  const db = getDb();
  const events = db.prepare(`
    SELECT id, event_type, tool_name, status, tokens_in, tokens_out,
           model, cost_usd, duration_ms, created_at, client_timestamp, metadata
    FROM events
    WHERE session_id = ?
    ORDER BY datetime(created_at) ASC, id ASC
  `).all(sessionId) as MonitorTranscriptEvent[];

  if (events.length === 0) return null;

  const entries = events.map(monitorTranscriptEntry);
  return {
    session_id: sessionId,
    entries,
    transcript: entries.map(entry => ({
      role: entry.role,
      content: monitorTranscriptContent(entry),
      timestamp: entry.timestamp,
    })),
  };
}

export function getAnalyticsSkillsDaily(params: AnalyticsParams = {}): SkillUsageDay[] {
  const days = new Map<string, SkillAccumulator>();

  for (const occurrence of selectSkillInvocationOccurrences(getDb(), params)) {
    addSkillCount(days, localDayOf(occurrence.timestamp) ?? occurrence.timestamp.slice(0, 10), occurrence.skillName);
  }

  return [...days.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([date, info]) => ({
      date,
      total: info.total,
      skills: [...info.skills.entries()]
        .map(([skill_name, count]) => ({ skill_name, count }))
        .sort((left, right) => right.count - left.count || left.skill_name.localeCompare(right.skill_name)),
    }));
}

type UserMessageKind = 'interrupt' | 'prompt';

/**
 * Classify a stored user-message content payload for misfire detection: an
 * interrupt is a text block starting with the interrupt marker, a prompt is a
 * message the user sent. Anything else under the user role is no turn
 * boundary, such as a tool result or the skill's own instructions, which
 * follow every Skill call. A marker quoted inside a tool result is ignored.
 */
function classifyUserMessage(contentJson: string | null): UserMessageKind | null {
  const blocks = parseJsonString(contentJson);
  if (!Array.isArray(blocks)) return null;
  const interrupted = (blocks as Array<{ type?: unknown; text?: unknown } | null>).some(block =>
    block?.type === 'text' && typeof block.text === 'string' && block.text.trimStart().startsWith(INTERRUPT_MARKER));
  if (interrupted) return 'interrupt';
  return isSentByUser(blocks) ? 'prompt' : null;
}

interface UserTurnBoundary {
  ordinal: number;
  kind: UserMessageKind;
}

/**
 * For each session, the ordinal-sorted list of genuine user turns (interrupts
 * and prompts).
 */
function loadUserTurnBoundaries(sessionIds: string[]): Map<string, UserTurnBoundary[]> {
  const boundaries = new Map<string, UserTurnBoundary[]>();
  if (sessionIds.length === 0) return boundaries;

  const db = getDb();
  const CHUNK = 400;
  for (let i = 0; i < sessionIds.length; i += CHUNK) {
    const chunk = sessionIds.slice(i, i + CHUNK);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = db.prepare(`
      SELECT session_id, ordinal, content, ${codexInterruptionCondition('m')} AS codex_interruption
      FROM messages m
      WHERE role IN ('user', 'developer')
        AND session_id IN (${placeholders})
        AND content LIKE '%"type":"text"%'
        AND (role = 'user' OR ${codexInterruptionCondition('m')} = 1)
      ORDER BY session_id, ordinal
    `).all(...chunk) as Array<{ session_id: string; ordinal: number; content: string | null; codex_interruption: number }>;

    for (const row of rows) {
      const kind = row.codex_interruption ? 'interrupt' : classifyUserMessage(row.content);
      if (!kind) continue;
      const list = boundaries.get(row.session_id) ?? [];
      list.push({ ordinal: row.ordinal, kind });
      boundaries.set(row.session_id, list);
    }
  }
  return boundaries;
}

/** True when the invoking turn was interrupted before the next genuine prompt. */
function invocationMisfired(boundaries: UserTurnBoundary[] | undefined, invocationOrdinal: number): boolean {
  if (!boundaries) return false;
  for (const boundary of boundaries) {
    if (boundary.ordinal <= invocationOrdinal) continue;
    return boundary.kind === 'interrupt';
  }
  return false;
}

const CATALOG_REFRESH_TTL_MS = 60_000;
let lastCatalogRefreshMs = 0;
let lastCatalogScan: CatalogSkill[] | null = null;

/**
 * Stamp the currently-installed skill catalog into the snapshot table, throttled
 * so repeated requests don't rescan the filesystem. Call before serving trigger
 * health so version attribution reflects the present install without a startup
 * hook. Filesystem read errors are already swallowed by scanSkillCatalogs.
 */
export function refreshSkillCatalogSnapshots(nowMs: number = Date.now()): CatalogSkill[] {
  if (
    lastCatalogScan
    && nowMs - lastCatalogRefreshMs < CATALOG_REFRESH_TTL_MS
  ) {
    return lastCatalogScan;
  }
  lastCatalogRefreshMs = nowMs;
  const skills = scanSkillCatalogs(config.skillCatalogDirs);
  lastCatalogScan = skills;
  refreshCatalogSnapshots(getDb(), skills, new Date(nowMs).toISOString());
  return skills;
}

function loadCatalogSnapshots(): CatalogSnapshot[] {
  const db = getDb();
  return db.prepare(`
    SELECT name, version, first_seen_at AS firstSeenAt, last_seen_at AS lastSeenAt
    FROM skill_catalog_snapshots
  `).all() as CatalogSnapshot[];
}

interface HealthAccumulator {
  name: string;
  version: string | null;
  versionApproximate: boolean;
  invocations: number;
  lastInvokedAt: string | null;
  misfireEligible: number;
  misfires: number;
}

function healthKey(name: string, version: string | null): string {
  // WHY: NUL cannot appear in either half of the name/version key.
  return `${name}${String.fromCharCode(0)}${version ?? ''}`;
}

function recordHealthInvocation(
  acc: Map<string, HealthAccumulator>,
  unpinnedNames: Set<string>,
  name: string,
  version: string | null,
  approximate: boolean,
  timestamp: string,
  misfire: boolean | null,
): void {
  // WHY: An approximate version cannot establish which installed version handled the invocation.
  if (version === null || approximate) unpinnedNames.add(name);
  const key = healthKey(name, version);
  const entry = acc.get(key) ?? {
    name,
    version,
    versionApproximate: false,
    invocations: 0,
    lastInvokedAt: null,
    misfireEligible: 0,
    misfires: 0,
  };
  entry.invocations += 1;
  if (approximate) entry.versionApproximate = true;
  if (!entry.lastInvokedAt || timestamp > entry.lastInvokedAt) entry.lastInvokedAt = timestamp;
  if (misfire !== null) {
    entry.misfireEligible += 1;
    if (misfire) entry.misfires += 1;
  }
  acc.set(key, entry);
}

/**
 * Per-skill trigger health: invocation counts, last-invoked, interrupt-based
 * misfire rate, and never-fired flags, attributed to the skill version installed
 * at each invocation. Computed at query time over existing tool_calls/messages/
 * events rows, so it covers historical sessions with no reingest.
 */
function buildAnalyticsSkillsHealth(
  occurrences: ReturnType<typeof selectSkillInvocationOccurrences>,
  snapshots: CatalogSnapshot[],
  catalog: CatalogSkill[],
): SkillHealthRow[] {
  const acc = new Map<string, HealthAccumulator>();
  const unpinnedNames = new Set<string>();
  const explicitInvocations = occurrences.filter(
    occurrence => occurrence.detectionSource === 'explicit_skill_tool',
  );

  const boundaries = loadUserTurnBoundaries([
    ...new Set(explicitInvocations.map(invocation => invocation.sessionId)),
  ]);

  for (const occurrence of occurrences) {
    const misfire = occurrence.detectionSource === 'explicit_skill_tool'
      && occurrence.messageOrdinal != null
      ? invocationMisfired(
        boundaries.get(occurrence.sessionId),
        occurrence.messageOrdinal,
      )
      : null;
    const resolved = resolveVersionAt(
      snapshots,
      occurrence.skillName,
      occurrence.timestamp,
    );
    recordHealthInvocation(
      acc,
      unpinnedNames,
      occurrence.skillName,
      resolved.version,
      resolved.approximate,
      occurrence.timestamp,
      misfire,
    );
  }

  const rows: SkillHealthRow[] = [...acc.values()].map(entry => ({
    name: entry.name,
    version: entry.version,
    versionApproximate: entry.versionApproximate,
    invocations: entry.invocations,
    lastInvokedAt: entry.lastInvokedAt,
    neverFired: false,
    misfireEligible: entry.misfireEligible,
    misfires: entry.misfireEligible > 0 ? entry.misfires : null,
    misfireRate: entry.misfireEligible > 0 ? entry.misfires / entry.misfireEligible : null,
  }));

  // WHY: Invoking an older version does not establish that its replacement was used.
  for (const skill of catalog) {
    if (acc.has(healthKey(skill.name, skill.version))) continue;
    if (unpinnedNames.has(skill.name)) continue;
    rows.push({
      name: skill.name,
      version: skill.version,
      versionApproximate: false,
      invocations: 0,
      lastInvokedAt: null,
      neverFired: true,
      misfireEligible: 0,
      misfires: null,
      misfireRate: null,
    });
  }

  return rows.sort((a, b) =>
    b.invocations - a.invocations
    || (b.misfireRate ?? -1) - (a.misfireRate ?? -1)
    || a.name.localeCompare(b.name),
  );
}

export function getAnalyticsSkillsHealth(params: AnalyticsParams = {}): SkillHealthRow[] {
  const db = getDb();
  const snapshots = loadCatalogSnapshots();
  const occurrences = selectSkillInvocationOccurrences(db, params);
  const catalog = scanSkillCatalogs(config.skillCatalogDirs);
  return buildAnalyticsSkillsHealth(occurrences, snapshots, catalog);
}

export function getAnalyticsSkillConsultations(
  params: AnalyticsParams = {},
  now?: Date,
): SkillConsultationAnalytics {
  return getSkillConsultationAnalytics(
    getDb(),
    params,
    loadCatalogSnapshots(),
    { now },
  );
}

export function getAnalyticsSkillHealthParts(
  params: AnalyticsParams = {},
  catalog: CatalogSkill[] = scanSkillCatalogs(config.skillCatalogDirs),
): { data: SkillHealthRow[]; consultations: SkillConsultationAnalytics } {
  const db = getDb();
  const snapshots = loadCatalogSnapshots();
  const occurrences = selectSkillInvocationOccurrences(db, params);
  return {
    data: buildAnalyticsSkillsHealth(occurrences, snapshots, catalog),
    consultations: getSkillConsultationAnalytics(
      db,
      params,
      snapshots,
      { occurrences },
    ),
  };
}

export function getAnalyticsHourOfWeek(params: AnalyticsParams = {}): HourOfWeekDataPoint[] {
  const db = getDb();
  const filter = buildAnalyticsFilterState(params);
  // WHY: Resumed sessions can span days, so filtering on session start would misplace later
  // messages.
  const instant = observedInstant('m.timestamp');
  const slot = `substr(${instant}, 1, 14)
    || printf('%02d', (CAST(substr(${instant}, 15, 2) AS INTEGER) / 15) * 15) || ':00Z'`;
  const scope = buildAnalyticsFilterState({ project: params.project, agent: params.agent });
  const windowConditions = [`${instant} IS NOT NULL`];
  const windowValues: unknown[] = [];
  if (params.date_from) {
    windowConditions.push(`${instant} >= ?`);
    windowValues.push(dateParamLowerBound(params.date_from));
  }
  if (params.date_to) {
    windowConditions.push(`${instant} < ?`);
    windowValues.push(dateParamUpperExclusive(params.date_to));
  }
  const slots = db.prepare(`
    SELECT m.session_id, ${slot} AS slot, COUNT(*) AS message_count
    FROM messages m INDEXED BY idx_messages_daily_activity
    WHERE ${windowConditions.join(' AND ')}
    GROUP BY m.session_id, slot
  `).all(...windowValues) as Array<{ session_id: string; slot: string; message_count: number }>;
  const inScope = new Map((db.prepare(`
    SELECT id, relationship_type FROM browsing_sessions ${scope.where}
  `).all(...scope.values) as Array<{ id: string; relationship_type: string | null }>).map(row => [row.id, row.relationship_type]));
  // WHY: Summary-only sessions have no timestamped messages from which to derive their active hour.
  const untimed = db.prepare(`
    SELECT id, started_at, message_count, user_message_count
    FROM browsing_sessions
    ${filter.where}${filter.where ? ' AND' : ' WHERE'} NOT EXISTS (
      SELECT 1 FROM messages m WHERE m.session_id = browsing_sessions.id AND ${instant} IS NOT NULL
    )
  `).all(...filter.values) as Array<{ id: string; started_at: string | null; message_count: number; user_message_count: number }>;

  const buckets = new Map<string, HourOfWeekDataPoint>();
  const sessionsByBucket = new Map<string, Set<string>>();
  const add = (sessionId: string, timestamp: string, messages: number, userMessages: number): void => {
    const cell = localWeekdayHour(timestamp);
    if (!cell) return;
    const key = `${cell.weekday}:${cell.hour}`;
    const point = buckets.get(key) ?? {
      day_of_week: cell.weekday, hour_of_day: cell.hour, session_count: 0, message_count: 0, user_message_count: 0,
    };
    const seen = sessionsByBucket.get(key) ?? new Set<string>();
    if (!seen.has(sessionId)) {
      seen.add(sessionId);
      point.session_count += 1;
    }
    point.message_count += messages;
    point.user_message_count += userMessages;
    buckets.set(key, point);
    sessionsByBucket.set(key, seen);
  };
  for (const row of slots) {
    if (inScope.has(row.session_id)) add(row.session_id, row.slot, row.message_count, 0);
  }
  const promptSlots = db.prepare(`
    SELECT m.session_id, ${slot} AS slot, m.content
    FROM messages m INDEXED BY idx_messages_daily_activity
    WHERE ${windowConditions.join(' AND ')} AND ${mayBeUserMessage('m')}
  `);
  for (const row of promptSlots.iterate(...windowValues) as IterableIterator<{ session_id: string; slot: string; content: string }>) {
    if (!inScope.has(row.session_id) || !takesUserMessages(inScope.get(row.session_id))) continue;
    if (isStoredUserMessage(row.content)) add(row.session_id, row.slot, 0, 1);
  }
  for (const session of untimed) {
    if (session.started_at) add(session.id, session.started_at, session.message_count ?? 0, session.user_message_count ?? 0);
  }
  const rows = [...buckets.values()];

  const byBucket = new Map(rows.map(row => [`${row.day_of_week}:${row.hour_of_day}`, row]));
  const grid: HourOfWeekDataPoint[] = [];
  for (let day = 0; day < 7; day++) {
    for (let hour = 0; hour < 24; hour++) {
      grid.push(byBucket.get(`${day}:${hour}`) ?? {
        day_of_week: day,
        hour_of_day: hour,
        session_count: 0,
        message_count: 0,
        user_message_count: 0,
      });
    }
  }
  return grid;
}

export function getAnalyticsTopSessions(params: AnalyticsParams = {}): TopSessionStat[] {
  const db = getDb();
  const filter = buildAnalyticsFilterState(params, 'bs');
  const limit = Math.min(Math.max(params.limit ?? 10, 1), 50);

  return db.prepare(`
    SELECT
      bs.id,
      bs.project,
      bs.agent,
      bs.title,
      bs.first_message,
      bs.started_at,
      bs.ended_at,
      bs.message_count,
      bs.user_message_count,
      COALESCE(tc.tool_call_count, 0) as tool_call_count,
      bs.fidelity
    FROM browsing_sessions bs
    LEFT JOIN (
      SELECT session_id, COUNT(*) as tool_call_count
      FROM tool_calls
      GROUP BY session_id
    ) tc ON tc.session_id = bs.id
    ${filter.where}
    ORDER BY bs.message_count DESC, bs.started_at DESC, bs.id DESC
    LIMIT ?
  `).all(...filter.values, limit) as TopSessionStat[];
}

export function getAnalyticsHeadlines(params: AnalyticsParams = {}): AnalyticsHeadlines {
  const from = rangeDay(params.date_from, 'from');
  const to = rangeDay(params.date_to, 'to');
  const days = from && to ? enumerateDateRange(from, to) : [];
  const priorTo = from ? addDaysToDateString(from, -1) : null;
  const priorFrom = priorTo && days.length > 0 ? addDaysToDateString(priorTo, -(days.length - 1)) : null;
  const prior = priorFrom && priorTo ? { ...params, date_from: priorFrom, date_to: priorTo } : null;
  const daily = (byDay: Map<string, number>, round: (value: number) => number = value => value) =>
    days.map(day => round(byDay.get(day) ?? 0));

  const usageRows = getUsageRows(params);
  const costByDay = new Map(getUsageDaily(params, usageRows).map(point => [point.date, point.cost_usd]));
  const costBySession = new Map<string, number>();
  for (const row of usageRows) {
    const key = row.session_id.toLowerCase();
    costBySession.set(key, (costBySession.get(key) ?? 0) + row.cost_usd);
  }
  const transcriptKeys = transcriptSessionKeys();
  const transcribed = [...costBySession].filter(([key]) => transcriptKeys.has(key));
  const transcribedCost = transcribed.reduce((sum, [, cost]) => sum + cost, 0);

  const summary = getAnalyticsSummary(params);
  const priorSummary = prior ? getAnalyticsSummary(prior) : null;
  const activity = new Map(getAnalyticsActivity(params).map(point => [point.date, point]));
  const delegation = sessionDelegationByDay(params);
  const delegatedRows = [...delegation.values()].reduce((sum, day) => sum + day.delegated, 0);
  const allRows = [...delegation.values()].reduce((sum, day) => sum + day.rows, 0);

  const toolErrors = toolOutcomesByAgent(params);
  const priorToolErrors = prior ? toolOutcomesByAgent(prior) : new Map<string, ToolOutcomeTally>();
  const activeMinutes = activeMinutesByDay(params);
  const totalActiveMinutes = [...activeMinutes.values()].reduce((sum, minutes) => sum + minutes, 0);
  const priorActiveMinutes = prior ? [...activeMinutesByDay(prior).values()].reduce((sum, minutes) => sum + minutes, 0) : null;
  const hours = (minutes: number) => roundMetric(minutes / 60);

  return {
    days,
    prior_range: priorFrom && priorTo ? { from: priorFrom, to: priorTo } : null,
    cost: {
      value: roundCost(usageRows.reduce((sum, row) => sum + row.cost_usd, 0)),
      prior: prior ? selectUsageCostTotal(prior) : null,
      daily: daily(costByDay, roundCost),
      per_session_usd: transcribed.length > 0 ? roundCost(transcribedCost / transcribed.length) : null,
      sessions_with_transcript: transcribed.length,
      usage_sessions: costBySession.size,
    },
    prompts: {
      value: summary.total_user_messages,
      prior: priorSummary?.total_user_messages ?? null,
      daily: days.map(day => activity.get(day)?.user_messages ?? 0),
    },
    sessions: {
      value: summary.total_sessions,
      prior: priorSummary?.total_sessions ?? null,
      daily: days.map(day => activity.get(day)?.sessions ?? 0),
      delegated_share: allRows > 0 ? roundMetric(delegatedRows / allRows) : 0,
      daily_delegated_share: days.map(day => {
        const tally = delegation.get(day);
        return tally && tally.rows > 0 ? roundMetric(tally.delegated / tally.rows) : null;
      }),
    },
    tool_errors: [...toolErrors.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([agent, tally]) => ({
      agent,
      results: tally.results,
      errors: tally.errors,
      rate: outcomeRate(tally),
      prior_rate: priorToolErrors.has(agent) ? outcomeRate(priorToolErrors.get(agent)!) : null,
    })),
    active_hours: {
      value: hours(totalActiveMinutes),
      prior: priorActiveMinutes === null ? null : hours(priorActiveMinutes),
      daily: daily(activeMinutes, hours),
    },
  };
}

function transcriptSessionKeys(): Set<string> {
  return new Set((getDb().prepare(`
    SELECT b.id FROM browsing_sessions b
    WHERE ${hasTranscriptHistoryCondition('b')}
  `).all() as Array<{ id: string }>).map(row => row.id.toLowerCase()));
}

function sessionDelegationByDay(params: AnalyticsParams): Map<string, { rows: number; delegated: number }> {
  const filter = buildAnalyticsFilterState(params);
  const rows = getDb().prepare(`
    SELECT started_at, relationship_type FROM browsing_sessions ${filter.where}
  `).all(...filter.values) as Array<{ started_at: string | null; relationship_type: string | null }>;
  const byDay = new Map<string, { rows: number; delegated: number }>();
  for (const row of rows) {
    const day = row.started_at ? localDayOf(row.started_at) : null;
    if (!day) continue;
    const tally = byDay.get(day) ?? { rows: 0, delegated: 0 };
    tally.rows += 1;
    if (!isStartedSession(row.relationship_type)) tally.delegated += 1;
    byDay.set(day, tally);
  }
  return byDay;
}

interface ToolOutcomeTally {
  results: number;
  errors: number;
}

function outcomeRate(tally: ToolOutcomeTally): number | null {
  return tally.results > 0 ? roundRate(tally.errors / tally.results) : null;
}

function toolOutcomesByAgent(params: AnalyticsParams): Map<string, ToolOutcomeTally> {
  const db = getDb();
  const filter = buildAnalyticsFilterState(params);
  const listed = db.prepare(`
    SELECT id, agent FROM browsing_sessions ${filter.where}
  `).all(...filter.values) as Array<{ id: string; agent: string }>;
  const sessionById = new Map(listed.map(row => [row.id, row]));

  const byAgent = new Map<string, ToolOutcomeTally>();
  const codexIds = listed.filter(row => row.agent === 'codex').map(row => row.id);
  const codexIdsWithEvents = new Set<string>();
  const seenBySession = new Map<string, { calls: Set<string>; sources: Set<string> }>();
  const seenFor = (sessionId: string) => {
    let seen = seenBySession.get(sessionId);
    if (!seen) {
      seen = { calls: new Set(), sources: new Set() };
      seenBySession.set(sessionId, seen);
    }
    return seen;
  };
  for (let i = 0; i < codexIds.length; i += 500) {
    const chunk = codexIds.slice(i, i + 500);
    // WHY: SQLite does not pick the partial tool-result index on its own, and a query only qualifies for it when its WHERE repeats the index's terms.
    const eventRows = db.prepare(`
      SELECT id, event_id, session_id, status, json_extract(metadata, '$.call_id') AS call_id
      FROM ${codexToolResultEventsTable(db)}
      WHERE session_id IN (${chunk.map(() => '?').join(', ')})
        AND ${CODEX_TOOL_RESULT_ROWS}
        AND status IN ('success', 'error')
      ORDER BY id
    `).all(...chunk) as Array<{
      id: number;
      event_id: string | null;
      session_id: string;
      status: string;
      call_id: string | null;
    }>;
    for (const row of eventRows) {
      const session = sessionById.get(row.session_id);
      if (!session || session.agent !== 'codex') continue;
      codexIdsWithEvents.add(session.id);
      const seen = seenFor(session.id);
      if (typeof row.call_id === 'string' && row.call_id.length > 0) {
        if (seen.calls.has(row.call_id)) continue;
        seen.calls.add(row.call_id);
        seen.sources.add(row.call_id);
        seen.sources.add(`${row.call_id}:result`);
      }
      if (typeof row.event_id === 'string' && row.event_id.length > 0) {
        seen.sources.add(row.event_id);
      }
      seen.sources.add(`codex-event:${row.id}`);
      const tally = byAgent.get('codex') ?? { results: 0, errors: 0 };
      tally.results += 1;
      if (row.status === 'error') tally.errors += 1;
      byAgent.set('codex', tally);
    }
  }

  const aggregatedIds: string[] = [];
  const codexFallbackIds: string[] = [];
  for (const [id, session] of sessionById.entries()) {
    if (session.agent === 'codex' && codexIdsWithEvents.has(id)) {
      codexFallbackIds.push(id);
    } else {
      aggregatedIds.push(id);
    }
  }

  const outcomes: Array<{ session_id: string; results: number; errors: number }> = [];
  for (let i = 0; i < aggregatedIds.length; i += 500) {
    const chunk = aggregatedIds.slice(i, i + 500);
    outcomes.push(...db.prepare(`
      SELECT session_id, COUNT(*) AS results, SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS errors
      FROM session_items
      WHERE session_id IN (${chunk.map(() => '?').join(', ')}) AND kind = 'tool_result' AND status IN ('success', 'error')
      GROUP BY session_id
    `).all(...chunk) as typeof outcomes);
  }

  for (const row of outcomes) {
    const session = sessionById.get(row.session_id);
    if (!session) continue;
    const tally = byAgent.get(session.agent) ?? { results: 0, errors: 0 };
    tally.results += row.results;
    tally.errors += row.errors;
    byAgent.set(session.agent, tally);
  }

  for (let i = 0; i < codexFallbackIds.length; i += 500) {
    const chunk = codexFallbackIds.slice(i, i + 500);
    const itemRows = db.prepare(`
      SELECT session_id, source_item_id, status, json_extract(payload_json, '$.call_id') AS call_id
      FROM session_items
      WHERE session_id IN (${chunk.map(() => '?').join(', ')}) AND kind = 'tool_result' AND status IN ('success', 'error')
      ORDER BY id
    `).all(...chunk) as Array<{
      session_id: string;
      source_item_id: string | null;
      status: string;
      call_id: string | null;
    }>;
    for (const row of itemRows) {
      const session = sessionById.get(row.session_id);
      if (!session) continue;
      const seen = seenFor(session.id);
      const sourceId = typeof row.source_item_id === 'string' && row.source_item_id.length > 0
        ? row.source_item_id
        : null;
      const explicitCallId = typeof row.call_id === 'string' && row.call_id.length > 0
        ? row.call_id
        : sourceId?.endsWith(':result')
          ? sourceId.slice(0, -':result'.length)
          : sourceId;
      if (sourceId && seen.sources.has(sourceId)) continue;
      if (explicitCallId && seen.calls.has(explicitCallId)) continue;
      if (sourceId) seen.sources.add(sourceId);
      if (explicitCallId) {
        seen.calls.add(explicitCallId);
        seen.sources.add(explicitCallId);
        seen.sources.add(`${explicitCallId}:result`);
      }
      const tally = byAgent.get('codex') ?? { results: 0, errors: 0 };
      tally.results += 1;
      if (row.status === 'error') tally.errors += 1;
      byAgent.set('codex', tally);
    }
  }
  return byAgent;
}

/** An idle gap longer than this ends a stretch of activity. */
const ACTIVE_GAP_CAP_MS = 15 * 60 * 1000;

/**
 * Inferred active time per local day: the range's messages, from every
 * session in scope, on one timeline, each gap to the previous message counted
 * up to ACTIVE_GAP_CAP_MS and credited to the later message's day. One
 * timeline, so parallel sessions and subagents add no time of their own.
 */
function activeMinutesByDay(params: AnalyticsParams): Map<string, number> {
  const db = getDb();
  const instant = observedInstant('m.timestamp');
  const conditions = [`${instant} IS NOT NULL`];
  const values: unknown[] = [];
  if (params.date_from) {
    conditions.push(`${instant} >= ?`);
    values.push(dateParamLowerBound(params.date_from));
  }
  if (params.date_to) {
    conditions.push(`${instant} < ?`);
    values.push(dateParamUpperExclusive(params.date_to));
  }
  const scope = buildAnalyticsFilterState({ project: params.project, agent: params.agent });
  const inScope = new Set((db.prepare(`SELECT id FROM browsing_sessions ${scope.where}`)
    .all(...scope.values) as Array<{ id: string }>).map(row => row.id));
  const rows = db.prepare(`
    SELECT m.session_id, ${instant} AS instant
    FROM messages m INDEXED BY idx_messages_daily_activity
    WHERE ${conditions.join(' AND ')}
    ORDER BY ${instant}
  `).all(...values) as Array<{ session_id: string; instant: string }>;

  const byDay = new Map<string, number>();
  let previous: number | null = null;
  for (const row of rows) {
    if (!inScope.has(row.session_id)) continue;
    const at = Date.parse(row.instant);
    if (Number.isNaN(at)) continue;
    if (previous !== null) {
      const day = localDayOf(row.instant);
      if (day) byDay.set(day, (byDay.get(day) ?? 0) + Math.min(at - previous, ACTIVE_GAP_CAP_MS) / 60_000);
    }
    previous = at;
  }
  return byDay;
}

/**
 * Session depth per agent: how many of the range's started sessions compacted,
 * how often, and how long sessions ran. A compaction marks a session that went
 * deep (a long investigation, a backlog sweep, cross-repo work), not one that
 * struggled. Agents are never pooled: each compacts at its own context window.
 * Only a transcript records compactions, so a session without one counts apart.
 */
/**
 * Per day, how much work was delegated: session rows and messages by the day
 * each session started, as Activity counts them, and cost by the day it was
 * spent, as Usage counts it. A Codex row is delegated by its session's
 * relationship. Claude records a subagent's usage under its parent session,
 * marked with the subagent's agent_id.
 */
export function getAnalyticsDelegation(params: AnalyticsParams = {}): AnalyticsDelegation {
  const db = getDb();
  const filter = buildAnalyticsFilterState(params);
  const empty = (): DelegationSplit => ({ started: 0, subagent: 0, internal: 0 });
  const byDay = new Map<string, DelegationDay>();
  const dayOf = (date: string) => {
    let day = byDay.get(date);
    if (!day) byDay.set(date, day = { date, sessions: empty(), messages: empty(), cost_usd: empty() });
    return day;
  };

  const sessions = db.prepare(`
    SELECT started_at, message_count, relationship_type FROM browsing_sessions ${filter.where}
  `).all(...filter.values) as Array<{ started_at: string | null; message_count: number; relationship_type: string | null }>;
  for (const row of sessions) {
    const date = row.started_at ? localDayOf(row.started_at) : null;
    if (!date) continue;
    const day = dayOf(date);
    const kind = delegationKind(row.relationship_type);
    day.sessions[kind] += 1;
    day.messages[kind] += row.message_count ?? 0;
  }

  const delegated = new Map((db.prepare(`
    SELECT id, relationship_type FROM browsing_sessions
    WHERE relationship_type IN ('subagent', 'internal')
  `).all() as Array<{ id: string; relationship_type: string }>)
    .map(row => [row.id.toLowerCase(), delegationKind(row.relationship_type)]));
  const usageDay = (timestamp: string) => dayOf(localDayOf(timestamp) ?? timestamp.slice(0, 10));
  for (const row of getUsageRows(params)) {
    if (!row.timestamp) continue;
    usageDay(row.timestamp).cost_usd[delegated.get(row.session_id.toLowerCase()) ?? 'started'] += row.cost_usd;
  }
  for (const row of claudeSubagentUsageRows(params)) {
    if (!row.timestamp || delegated.has(row.session_id.toLowerCase())) continue;
    const cost = usageDay(row.timestamp).cost_usd;
    cost.started -= row.cost_usd;
    cost.subagent += row.cost_usd;
  }

  const active = [...byDay.keys()].sort();
  const from = rangeDay(params.date_from, 'from') ?? active[0];
  const to = rangeDay(params.date_to, 'to') ?? active[active.length - 1];
  const days = from && to ? enumerateDateRange(from, to).map(date => byDay.get(date) ?? dayOf(date)) : [];
  const totals = { sessions: empty(), messages: empty(), cost_usd: empty() };
  for (const day of days) {
    for (const kind of DELEGATION_KINDS) {
      day.cost_usd[kind] = roundCost(day.cost_usd[kind]);
      totals.sessions[kind] += day.sessions[kind];
      totals.messages[kind] += day.messages[kind];
      totals.cost_usd[kind] += day.cost_usd[kind];
    }
  }
  for (const kind of DELEGATION_KINDS) totals.cost_usd[kind] = roundCost(totals.cost_usd[kind]);
  return { days, totals };
}

const DELEGATION_KINDS = ['started', 'subagent', 'internal'] as const;

function delegationKind(relationshipType: string | null): keyof DelegationSplit {
  return relationshipType === 'subagent' || relationshipType === 'internal' ? relationshipType : 'started';
}

/**
 * Claude usage a subagent spent, which Claude records under its parent session
 * with the subagent's agent_id. Read through getUsageRows, so every filter that
 * shaped the range's cost shapes this part of it too.
 */
function claudeSubagentUsageRows(params: AnalyticsParams): UsageRow[] {
  return getUsageRows(params, [
    "e.agent_type = 'claude_code'",
    `e.metadata LIKE '%"agent_id"%'`,
    "CASE WHEN json_valid(e.metadata) THEN json_extract(e.metadata, '$.agent_id') END IS NOT NULL",
  ]);
}

/** Friction over the range's started sessions, with the latest sessions that met it. */
export function getAnalyticsFriction(params: AnalyticsParams = {}): AnalyticsFriction {
  const filter = buildAnalyticsFilterState(params);
  const where = [startedSessionCondition, ...filter.conditions].join(' AND ');
  const sessions = getDb().prepare(`
    SELECT id, title, substr(first_message, 1, 500) AS first_message, project, agent, started_at
    FROM browsing_sessions WHERE ${where}
  `).all(...filter.values) as Array<Omit<FrictionSession, 'signals'>>;
  const signals = frictionSignals(sessions.map(row => row.id));

  const met: FrictionSession[] = [];
  const bySignal = { failure_streak: 0, interruptions: 0 };
  for (const row of sessions) {
    const found = signals.get(row.id);
    if (!found) continue;
    met.push({ ...row, signals: found });
    for (const signal of found) bySignal[signal.kind] += 1;
  }
  met.sort((a, b) => (b.started_at ?? '').localeCompare(a.started_at ?? '') || a.id.localeCompare(b.id));
  return {
    sessions: sessions.length,
    with_friction: met.length,
    failure_streaks: bySignal.failure_streak,
    interruptions: bySignal.interruptions,
    recent: met.slice(0, params.limit ?? FRICTION_RECENT_SESSIONS),
  };
}

/** A `git commit` or `gh pr create` a session ran, with its result, timed by the message that ran it. */
interface GitToolCall extends CommitCall {
  title: string | null;
  first_message: string | null;
}

const ANTIGRAVITY_BACKGROUND_TASK_ID = /Tool is running as a background task with task id:\s*"?([A-Za-z0-9][A-Za-z0-9_.:-]*)"?/gi;

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function antigravityBackgroundTaskIds(text: string): string[] {
  const ids = new Set<string>();
  for (const match of text.matchAll(ANTIGRAVITY_BACKGROUND_TASK_ID)) {
    const cleaned = match[1].replace(/\.+$/, '');
    if (cleaned) ids.add(cleaned);
  }
  return [...ids];
}

function isAntigravityStillRunningText(text: string): boolean {
  return text.includes('Tool is running as a background task')
    || /^\s*Status:\s*RUNNING\b/im.test(text)
    || /"status"\s*:\s*"running"/i.test(text)
    || /\b(?:command|task) is still running\b/i.test(text);
}

function isAntigravityBackgroundFailureText(text: string): boolean {
  return hasAntigravityNonZeroExit(text)
    || /\bexit(?:ed with)?\s+code[:\s]+(?!0\b)-?\d+/i.test(text)
    || /^\s*Status:\s*(?:ERROR|FAILED|FAILURE|KILLED|CANCELLED|CANCELED)\b/im.test(text)
    || /"status"\s*:\s*"(?:error|failed|failure|killed|cancelled|canceled)"/i.test(text)
    || /\bnothing to commit\b/i.test(text);
}

function pollsAntigravityTask(toolName: string, input: string, taskId: string): boolean {
  if (toolName !== 'command_status' && toolName !== 'manage_task') return false;
  try {
    const parsed = JSON.parse(input) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      if (toolName === 'manage_task') {
        const action = record['Action'] ?? record['action'];
        if (typeof action === 'string' && action.toLowerCase() !== 'status') return false;
      }
      for (const key of ['TaskId', 'taskId', 'task_id', 'CommandId', 'commandId', 'command_id', 'id']) {
        if (record[key] === taskId) return true;
      }
      return false;
    }
  } catch {
    const escaped = escapeRegexLiteral(taskId);
    return new RegExp(`"(?:TaskId|taskId|task_id|CommandId|commandId|command_id|id)"\\s*:\\s*"${escaped}"`).test(input);
  }
  return false;
}

function extractMessageText(content: string): string {
  try {
    const parsed = JSON.parse(content) as unknown;
    if (typeof parsed === 'string') return parsed;
    if (Array.isArray(parsed)) {
      return parsed
        .map(block => (block && typeof block === 'object' && typeof (block as { text?: unknown }).text === 'string'
          ? (block as { text: string }).text
          : ''))
        .filter(Boolean)
        .join('\n');
    }
  } catch {
    return content;
  }
  return content;
}

function extractAntigravityTaskCompletionResults(text: string, taskId: string): string[] {
  const escaped = escapeRegexLiteral(taskId);
  const pattern = new RegExp(`Task id ["']?${escaped}["']?\\s+finished with result:\\s*`, 'gi');
  const boundary = /(?:\r?\n|^)\s*(?:Task id ["']?[A-Za-z0-9][A-Za-z0-9_.:-]*["']?\s+finished with result:|<\/SYSTEM_MESSAGE>)/i;
  const results: string[] = [];
  for (const match of text.matchAll(pattern)) {
    const start = (match.index ?? 0) + match[0].length;
    const rest = text.slice(start);
    const nextBoundary = boundary.exec(rest);
    const chunk = (nextBoundary ? rest.slice(0, nextBoundary.index) : rest).trim();
    if (chunk) results.push(chunk);
  }
  return results;
}

/**
 * The `git commit` and `gh pr create` calls made between two instants, each
 * with its result, read from the session's items under the call's id on the
 * rollout row or, for Codex, on its UUID row. One scan serves both commands,
 * over the sessions whose span overlaps the window rather than all of history.
 * Reads browser rows directly: it looks calls up by session and counts no
 * sessions.
 */
function gitToolCalls(
  fromMs: number,
  toMs: number,
  sessionId?: string,
  db: Database = getDb(),
): { commits: GitToolCall[]; pullRequests: GitToolCall[] } {
  const from = new Date(fromMs).toISOString();
  const to = new Date(toMs).toISOString();
  // WHY: SQLite otherwise scans every tool call in history for the LIKE patterns, or, with ANALYZE
  // stats from a small store, scans tool_calls once per session; seek each span session's calls.
  const rows = db.prepare(`
    SELECT tc.session_id, b.agent, b.cwd, b.title, substr(b.first_message, 1, 500) AS first_message,
      m.timestamp, tc.tool_name, tc.input_json, tc.tool_use_id
    FROM browsing_sessions b
    CROSS JOIN tool_calls tc INDEXED BY idx_tc_session_id ON tc.session_id = b.id
    JOIN messages m ON m.id = tc.message_id
    WHERE ${sessionId ? 'b.id = @session' : `(b.started_at IS NULL OR julianday(b.started_at) <= julianday(@to))
      AND ((b.last_item_at IS NULL AND b.ended_at IS NULL) OR julianday(b.last_item_at) >= julianday(@from) OR julianday(b.ended_at) >= julianday(@from))`}
      AND ((tc.input_json LIKE '%git %' AND tc.input_json LIKE '%commit%') OR (tc.input_json LIKE '%gh %' AND tc.input_json LIKE '% create%') OR tc.tool_name LIKE '%create_pull_request')
      AND m.timestamp IS NOT NULL AND julianday(m.timestamp) BETWEEN julianday(@from) AND julianday(@to)
  `).all({ from, to, ...(sessionId ? { session: sessionId } : {}) }) as Array<{
    session_id: string; agent: string; cwd: string | null; title: string | null; first_message: string | null;
    timestamp: string; tool_name: string; input_json: string | null; tool_use_id: string | null;
  }>;
  const resolvedBlocks: ResolvedBlockCache = new Map();
  // WHY: Without the hint SQLite seeks by session and sorts its whole item list for every call.
  const result = db.prepare(`
    SELECT session_id, status, payload_json, ${ITEM_REFERENCE_SELECT} FROM session_items INDEXED BY idx_si_source_item_id
    WHERE kind = 'tool_result' AND source_item_id IN (?, ?) AND session_id = ?
    ORDER BY ordinal DESC, id DESC
    LIMIT 1
  `);
  // WHY: SQLite does not pick the partial tool-result index on its own, and a query only qualifies for it when its WHERE repeats the index's terms.
  const codexEventResultsForSession = db.prepare(`
    SELECT status, metadata, json_extract(metadata, '$.call_id') AS call_id FROM ${codexToolResultEventsTable(db)}
    WHERE session_id = ?
      AND ${CODEX_TOOL_RESULT_ROWS}
    ORDER BY id DESC
  `);
  const codexEventResultsBySession = new Map<string, Map<string, { status: string | null; metadata: string }>>();
  const codexEventResultOf = (sessionId: string, toolUseId: string): { status: string | null; metadata: string } | undefined => {
    let byCall = codexEventResultsBySession.get(sessionId);
    if (!byCall) {
      byCall = new Map();
      const eventRows = codexEventResultsForSession.all(sessionId) as Array<{
        status: string | null;
        metadata: string | null;
        call_id: string | null;
      }>;
      for (const eventRow of eventRows) {
        if (typeof eventRow.call_id === 'string' && eventRow.call_id.length > 0 && !byCall.has(eventRow.call_id)) {
          byCall.set(eventRow.call_id, { status: eventRow.status, metadata: eventRow.metadata ?? '' });
        }
      }
      codexEventResultsBySession.set(sessionId, byCall);
    }
    return byCall.get(toolUseId);
  };
  const hasPayloadText = (payload: string): boolean => {
    try {
      const parsed = JSON.parse(payload) as { content?: unknown; output?: unknown };
      return (typeof parsed.content === 'string' && parsed.content.length > 0)
        || (typeof parsed.output === 'string' && parsed.output.length > 0);
    } catch {
      return payload.trim().length > 0;
    }
  };
  const extractCodexEventResultPayload = (metadataJson: string): string => {
    try {
      const parsed = JSON.parse(metadataJson) as { output?: unknown; content_preview?: unknown; content?: unknown };
      const text = typeof parsed.output === 'string'
        ? parsed.output
        : typeof parsed.content_preview === 'string'
          ? parsed.content_preview
          : typeof parsed.content === 'string'
            ? parsed.content
            : '';
      return text.length > 0 ? JSON.stringify({ output: text }) : '';
    } catch {
      return '';
    }
  };
  const resultInfoOf = (sessionId: string, toolUseId: string | null, agent?: string): { status: string | null; payload: string } | null => {
    if (!toolUseId) return null;
    const stored = result.get(toolUseId, `${toolUseId}:result`, sessionId) as { session_id: string; status: string | null; payload_json: string } | undefined;
    const row = stored ? resolveItemRows(db, [stored], undefined, resolvedBlocks)[0] : undefined;
    if (agent === 'codex') {
      if (row && row.status !== 'completed' && hasPayloadText(row.payload_json)) {
        return { status: row.status, payload: row.payload_json };
      }
      const eventRow = codexEventResultOf(sessionId, toolUseId);
      const eventPayload = eventRow?.metadata ? extractCodexEventResultPayload(eventRow.metadata) : '';
      if (row) {
        const payload = !hasPayloadText(row.payload_json) && eventPayload ? eventPayload : row.payload_json;
        const status = row.status === 'completed' && eventRow?.status ? eventRow.status : row.status;
        return { status, payload };
      }
      return eventRow ? { status: eventRow.status, payload: eventPayload } : null;
    }
    return row ? { status: row.status, payload: row.payload_json } : null;
  };
  const resultOf = (sessionId: string, toolUseId: string | null, agent?: string): string =>
    resultInfoOf(sessionId, toolUseId, agent)?.payload ?? '';
  const extractAntigravityResult = (info: { status: string | null; payload: string } | null): { status: string | null; text: string; isError: boolean } | null => {
    if (!info) return null;
    try {
      const parsed = JSON.parse(info.payload) as { content?: unknown; output?: unknown; is_error?: unknown };
      const text = typeof parsed.content === 'string'
        ? parsed.content
        : typeof parsed.output === 'string'
          ? parsed.output
          : '';
      return { status: info.status, text, isError: parsed.is_error === true || info.status === 'error' };
    } catch {
      return { status: info.status, text: info.payload, isError: info.status === 'error' };
    }
  };
  const hasConfirmingAntigravityResult = (info: { status: string | null; payload: string } | null): boolean => {
    const extracted = extractAntigravityResult(info);
    if (!extracted || extracted.status !== 'success' || extracted.isError) return false;
    const trimmed = extracted.text.trim();
    if (!trimmed) return false;
    if (trimmed.includes('Tool is running as a background task')) return false;
    if (hasAntigravityNonZeroExit(trimmed)) return false;
    if (/\bnothing to commit\b/i.test(trimmed)) return false;
    return true;
  };
  const antigravityPollRows = db.prepare(`
    SELECT tc.tool_name, tc.input_json, tc.tool_use_id, m.timestamp FROM tool_calls tc JOIN messages m ON m.id = tc.message_id
    WHERE tc.session_id = ? AND tc.tool_name IN ('command_status', 'manage_task')
      AND m.timestamp IS NOT NULL AND julianday(m.timestamp) >= julianday(?) AND julianday(m.timestamp) <= julianday(?)
    ORDER BY julianday(m.timestamp), tc.id
  `);
  const antigravityPollsBySession = new Map<string, Array<{ tool_name: string; input: string; tool_use_id: string | null; at: number }>>();
  const antigravityPollsOf = (sessionId: string) => {
    let found = antigravityPollsBySession.get(sessionId);
    if (!found) {
      const rows = antigravityPollRows.all(sessionId, from, new Date(toMs + PROCESS_POLL_WINDOW_MS).toISOString()) as Array<{
        tool_name: string; input_json: string | null; tool_use_id: string | null; timestamp: string;
      }>;
      found = rows.map(row => ({ tool_name: row.tool_name, input: row.input_json ?? '', tool_use_id: row.tool_use_id, at: Date.parse(row.timestamp) }));
      antigravityPollsBySession.set(sessionId, found);
    }
    return found;
  };
  const antigravityCompletionRows = db.prepare(`
    SELECT m.content, m.timestamp FROM messages m
    WHERE m.session_id = ? AND m.role IN ('system', 'user') AND m.content LIKE '%finished with result:%'
      AND m.timestamp IS NOT NULL AND julianday(m.timestamp) >= julianday(?) AND julianday(m.timestamp) <= julianday(?)
    ORDER BY julianday(m.timestamp), m.ordinal, m.id
  `);
  const antigravityCompletionsBySession = new Map<string, Array<{ text: string; at: number }>>();
  const antigravityCompletionsOf = (sessionId: string) => {
    let found = antigravityCompletionsBySession.get(sessionId);
    if (!found) {
      const rows = antigravityCompletionRows.all(sessionId, from, new Date(toMs + PROCESS_POLL_WINDOW_MS).toISOString()) as Array<{
        content: string; timestamp: string;
      }>;
      found = rows.map(row => ({ text: extractMessageText(row.content), at: Date.parse(row.timestamp) }));
      antigravityCompletionsBySession.set(sessionId, found);
    }
    return found;
  };
  const resolveAntigravityResult = (
    sessionId: string,
    at: number,
    info: { status: string | null; payload: string } | null,
  ): string | null => {
    if (hasConfirmingAntigravityResult(info)) return info!.payload;
    const extracted = extractAntigravityResult(info);
    if (!extracted || extracted.isError) return null;
    const taskIds = antigravityBackgroundTaskIds(extracted.text);
    if (taskIds.length === 0) return null;

    let failed = false;
    const confirmingOutputs: string[] = [];
    for (const poll of antigravityPollsOf(sessionId)) {
      if (poll.at < at || poll.at > at + PROCESS_POLL_WINDOW_MS) continue;
      if (!taskIds.some(taskId => pollsAntigravityTask(poll.tool_name, poll.input, taskId))) continue;
      const pollExtracted = extractAntigravityResult(resultInfoOf(sessionId, poll.tool_use_id, 'antigravity'));
      if (!pollExtracted) continue;
      if (pollExtracted.isError || isAntigravityBackgroundFailureText(pollExtracted.text)) {
        failed = true;
        continue;
      }
      const trimmed = pollExtracted.text.trim();
      if (pollExtracted.status !== 'success' || !trimmed || isAntigravityStillRunningText(trimmed)) continue;
      confirmingOutputs.push(trimmed);
    }
    for (const msg of antigravityCompletionsOf(sessionId)) {
      if (msg.at < at || msg.at > at + PROCESS_POLL_WINDOW_MS) continue;
      for (const taskId of taskIds) {
        for (const chunk of extractAntigravityTaskCompletionResults(msg.text, taskId)) {
          if (isAntigravityBackgroundFailureText(chunk)) {
            failed = true;
            continue;
          }
          if (!chunk || isAntigravityStillRunningText(chunk)) continue;
          confirmingOutputs.push(chunk);
        }
      }
    }
    if (failed || confirmingOutputs.length === 0) return null;
    return JSON.stringify({ content: confirmingOutputs.join('\n') });
  };
  const pollRows = db.prepare(`
    SELECT tc.tool_name, tc.input_json, tc.tool_use_id, m.timestamp FROM tool_calls tc JOIN messages m ON m.id = tc.message_id
    WHERE tc.session_id = ? AND (tc.tool_name IN ('write_stdin', 'wait') OR tc.input_json LIKE '%write_stdin%')
      AND m.timestamp IS NOT NULL AND julianday(m.timestamp) > julianday(?) AND julianday(m.timestamp) <= julianday(?)
    ORDER BY julianday(m.timestamp), tc.id
  `);
  const pollsBySession = new Map<string, Array<{ tool_name: string; input: string; tool_use_id: string | null; at: number }>>();
  const pollsOf = (sessionId: string) => {
    let found = pollsBySession.get(sessionId);
    if (!found) {
      const rows = pollRows.all(sessionId, from, new Date(toMs + PROCESS_POLL_WINDOW_MS).toISOString()) as Array<{
        tool_name: string; input_json: string | null; tool_use_id: string | null; timestamp: string;
      }>;
      found = rows.map(row => ({ tool_name: row.tool_name, input: row.input_json ?? '', tool_use_id: row.tool_use_id, at: Date.parse(row.timestamp) }));
      pollsBySession.set(sessionId, found);
    }
    return found;
  };
  // WHY: A Codex call can return while its process is still running; later poll output may contain
  // the actual result.
  const withPolls = (sessionId: string, at: number, own: string): string => {
    const processes = new Set(runningProcessIds(own));
    const cells = new Set(yieldedCellIds(own));
    if (processes.size === 0 && cells.size === 0) return own;
    const outputs: string[] = [];
    for (const poll of pollsOf(sessionId)) {
      if (poll.at <= at || poll.at > at + PROCESS_POLL_WINDOW_MS) continue;
      const follows = [...processes].some(id => pollsProcess(poll.tool_name, poll.input, id))
        || [...cells].some(id => waitsOnCell(poll.tool_name, poll.input, id));
      if (!follows) continue;
      const output = resultOf(sessionId, poll.tool_use_id, 'codex');
      outputs.push(output);
      for (const id of runningProcessIds(output)) processes.add(id);
      for (const id of yieldedCellIds(output)) cells.add(id);
    }
    return [own, ...outputs].join('\n');
  };
  const commits: GitToolCall[] = [];
  const pullRequests: GitToolCall[] = [];
  for (const row of rows) {
    const at = Date.parse(row.timestamp);
    const info = resultInfoOf(row.session_id, row.tool_use_id, row.agent);
    let own = info?.payload ?? '';
    if (row.agent === 'antigravity') {
      const resolved = resolveAntigravityResult(row.session_id, at, info);
      if (resolved === null) continue;
      own = resolved;
    }
    const call: GitToolCall = {
      session_id: row.session_id,
      agent: row.agent,
      at,
      input: row.input_json ?? '',
      result: row.agent === 'codex' ? withPolls(row.session_id, at, own) : own,
      project: row.cwd ? projectNameFromCwd(row.cwd) : null,
      cwd: row.cwd,
      title: row.title,
      first_message: row.first_message,
    };
    if (runsGitCommit(call.input)) commits.push(call);
    if (isPullRequestTool(row.tool_name)) pullRequests.push({ ...call, result: createdPullRequestUrls(call.result).map(ref => ref.url).join('\n') });
    else if (opensPullRequest(call.input)) pullRequests.push(call);
  }
  const byTime = (a: GitToolCall, b: GitToolCall) => a.at - b.at;
  return { commits: commits.sort(byTime), pullRequests: pullRequests.sort(byTime) };
}

/**
 * A session's tool call inputs between two instants, for a commit message
 * written before its commit or the repository an earlier call moved into.
 * Each session is read once per use: a range asks about it for every commit.
 */
function sessionInputReader(db: Database = getDb()): (sessionId: string, fromMs: number, toMs: number) => string[] {
  const statement = db.prepare(`
    SELECT m.timestamp, tc.input_json FROM tool_calls tc JOIN messages m ON m.id = tc.message_id
    WHERE tc.session_id = ? AND m.timestamp IS NOT NULL
  `);
  const bySession = new Map<string, Array<{ at: number; input: string }>>();
  const firstAtOrAfter = (inputs: Array<{ at: number }>, ms: number): number => {
    let low = 0;
    let high = inputs.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (inputs[middle].at < ms) low = middle + 1;
      else high = middle;
    }
    return low;
  };
  return (sessionId, fromMs, toMs) => {
    let inputs = bySession.get(sessionId);
    if (!inputs) {
      inputs = (statement.all(sessionId) as Array<{ timestamp: string; input_json: string | null }>)
        .map(row => ({ at: Date.parse(row.timestamp), input: row.input_json ?? '' }))
        .filter(row => !Number.isNaN(row.at))
        .sort((x, y) => x.at - y.at);
      bySession.set(sessionId, inputs);
    }
    const start = firstAtOrAfter(inputs, fromMs);
    const results: string[] = [];
    for (let index = start; index < inputs.length && inputs[index].at <= toMs; index++) results.push(inputs[index].input);
    return results;
  };
}

interface AttributedCommit {
  repo_root: string;
  sha: string;
  subject: string;
  authored_at: string;
  author_email: string | null;
  project: string;
  co_authors: string[];
  attribution: CommitAttribution;
}

/** The range's commits, each credited to the session that proves it, if any. Merges are nobody's work. */
interface CommitRow {
  repo_root: string;
  sha: string;
  subject: string | null;
  authored_at: string;
  author_email: string | null;
  committed_at: string;
  co_authors_json: string;
  /** Whether it reached a main branch: on one's first-parent line, or merged into it. */
  landing: 'direct' | 'merged' | null;
}

/**
 * Commits that are no merge, authored in a range or, with `orCommitted`,
 * created in it: an amend keeps its author date, so a session's own commits
 * are found by either.
 */
function commitRows(fromMs: number, toMs: number, orCommitted = false, db: Database = getDb()): CommitRow[] {
  return db.prepare(`
    SELECT repo_root, sha, subject, authored_at, author_email, committed_at, co_authors_json, landing FROM git_commits
    WHERE is_merge = 0 AND ((authored_at >= @from AND authored_at < @to)${orCommitted ? ' OR (committed_at >= @from AND committed_at < @to)' : ''})
    ORDER BY authored_at, sha
  `).all({ from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString() }) as CommitRow[];
}

/** The span of calls that could have made these commits, around both of each one's dates, and the range itself. */
function commitCallSpan(commits: CommitRow[], fromMs: number, toMs: number): [number, number] {
  let from = fromMs;
  let to = toMs;
  for (const row of commits) {
    for (const time of [Date.parse(row.authored_at), Date.parse(row.committed_at)]) {
      if (time < from) from = time;
      if (time > to) to = time;
    }
  }
  return [from - COMMIT_CALL_WINDOW_MS, to + COMMIT_CALL_WINDOW_MS];
}

/** The project a repository names, as a session there is named; its folder's name where that gives none (scratch space). */
function repositoryProject(root: string): string {
  return projectNameFromCwd(root) ?? root.split('/').filter(Boolean).pop() ?? root;
}

function attributedCommits(commits: CommitRow[], calls: GitToolCall[], db: Database = getDb()): AttributedCommit[] {
  const sessionInputsBetween = sessionInputReader(db);
  const memo = createAttributionMemo();
  return commits.map(row => {
    const project = repositoryProject(row.repo_root);
    const fact = {
      sha: row.sha,
      subject: row.subject ?? '',
      at: Date.parse(row.authored_at),
      committed_at: Date.parse(row.committed_at),
      repo_root: row.repo_root,
      project,
    };
    return {
      repo_root: row.repo_root,
      sha: row.sha,
      subject: row.subject ?? '',
      authored_at: row.authored_at,
      author_email: row.author_email,
      project,
      co_authors: parseJsonString(row.co_authors_json) as string[] ?? [],
      attribution: attributeCommit(fact, calls, sessionInputsBetween, memo),
    };
  });
}

/**
 * Pull requests merged, by `owner/name#number`, with when: from merge commits
 * in local repositories with a GitHub remote, which show a merge only once it
 * was pulled. GitHub's own word is read beside it (openedPullRequests).
 */
function locallyMergedPullRequests(db: Database = getDb()): Map<string, string> {
  const merged = new Map<string, string>();
  const rows = db.prepare(`
    SELECT r.github_repo, c.subject, c.is_merge, c.committed_at FROM git_commits c JOIN git_repos r ON r.root = c.repo_root
    WHERE r.github_repo IS NOT NULL AND (c.is_merge = 1 OR c.subject LIKE '%(#%)')
  `).all() as Array<{ github_repo: string; subject: string | null; is_merge: number; committed_at: string }>;
  for (const row of rows) {
    const number = mergedPullRequestNumber(row.subject ?? '', row.is_merge === 1);
    if (number === null) continue;
    const key = `${row.github_repo}#${number}`;
    const earlier = merged.get(key);
    if (earlier === undefined || Date.parse(row.committed_at) < Date.parse(earlier)) merged.set(key, row.committed_at);
  }
  return merged;
}

/**
 * The pull requests sessions opened between two instants, once each, by the
 * first call that named them. A call's output can list existing pull requests
 * beside the one it created (`gh pr list; gh pr create`), so where GitHub has
 * said when a pull request was opened, a call names one opened before it ran
 * as listed, not opened; without GitHub's word, the link stands. A pull
 * request is merged on local git's merge commit, or on GitHub's word about it.
 */
function openedPullRequests(
  calls: GitToolCall[],
  db: Database = getDb(),
): Array<GitPullRequest & { project: string | null }> {
  const mergedLocally = locallyMergedPullRequests(db);
  const onGithub = new Map((db.prepare('SELECT repo, number, state, created_at FROM github_pull_requests')
    .all() as Array<{ repo: string; number: number; state: string | null; created_at: string | null }>)
    .map(row => [`${row.repo}#${row.number}`, { state: row.state, created: row.created_at ? Date.parse(row.created_at) : null }]));
  const opened = new Map<string, GitPullRequest & { project: string | null }>();
  for (const call of calls) {
    for (const ref of pullRequestUrls(call.result)) {
      const key = `${ref.repo}#${ref.number}`;
      if (opened.has(key)) continue;
      const github = onGithub.get(key);
      const created = github?.created ?? null;
      if (created !== null && created < call.at - COMMIT_CALL_WINDOW_MS) continue;
      // WHY: A newly opened PR can reuse a name from an older repository and must not acquire the
      // older attribution.
      const aboutThis = created === null || created <= call.at + PROCESS_POLL_WINDOW_MS;
      opened.set(key, {
        url: ref.url,
        repo: ref.repo,
        number: ref.number,
        opened_at: new Date(call.at).toISOString(),
        merged: mergedLocally.has(key) || (aboutThis && github?.state === 'MERGED'),
        session_id: call.session_id,
        agent: call.agent,
        title: call.title,
        first_message: call.first_message,
        project: call.cwd ? projectNameFromCwd(call.cwd) : null,
      });
    }
  }
  return [...opened.values()];
}

/** The pull requests sessions opened between two instants, for asking GitHub about. */
export function pullRequestsOpenedBetween(fromMs: number, toMs: number): Array<{ repo: string; number: number }> {
  return openedPullRequests(gitToolCalls(fromMs, toMs).pullRequests).map(pr => ({ repo: pr.repo, number: pr.number }));
}

const GIT_RECENT_PULL_REQUESTS = 10;

/**
 * Commits and pull requests in the range, by agent, project and day. A commit
 * counts for an agent only when one of its sessions proves it (see
 * attributeCommit); every other commit counts as outside, and coverage says
 * how many were only near a session's commit, or carry a Claude trailer with
 * no session left. A pull request is merged when GitHub says so or a merge
 * commit for it is in local git.
 */
export function getAnalyticsGitActivity(params: AnalyticsParams = {}, authorEmails?: ReadonlySet<string>): AnalyticsGitActivity {
  const fromDay = rangeDay(params.date_from, 'from');
  const toDay = rangeDay(params.date_to, 'to');
  const fromMs = params.date_from ? Date.parse(dateParamLowerBound(params.date_from)) : 0;
  const toMs = params.date_to ? Date.parse(dateParamUpperExclusive(params.date_to)) : Date.now() + COMMIT_CALL_WINDOW_MS;
  const wantAgent = params.agent ? browserAgentName(params.agent) : null;

  const rows = commitRows(fromMs, toMs);
  const calls = gitToolCalls(...commitCallSpan(rows, fromMs, toMs));
  const commits = attributedCommits(rows, calls.commits)
    .filter(commit => !params.project || commit.project === params.project)
    .filter(commit => !authorEmails || commit.attribution.kind === 'session'
      || (commit.author_email !== null && authorEmails.has(normalizeAuthorEmail(commit.author_email))))
    .filter(commit => !wantAgent || (commit.attribution.kind === 'session' && commit.attribution.agent === wantAgent));
  const pullRequests = openedPullRequests(calls.pullRequests.filter(call => call.at >= fromMs && call.at < toMs))
    .filter(pr => !params.project || pr.project === params.project)
    .filter(pr => !wantAgent || pr.agent === wantAgent);

  const byDay = new Map<string, GitActivityDay>();
  const agents = new Map<string, GitActivityAgent & { sessionIds: Set<string> }>();
  const projects = new Map<string, GitActivityProject>();
  const coverage: GitActivityCoverage = { commits: 0, proven: 0, time_only: 0, trailer_without_session: 0 };
  const agentOf = (agent: string) => {
    let row = agents.get(agent);
    if (!row) agents.set(agent, row = { agent, commits: 0, sessions: 0, prs_opened: 0, prs_merged: 0, sessionIds: new Set() });
    return row;
  };
  for (const commit of commits) {
    const date = localDayOf(commit.authored_at) ?? commit.authored_at.slice(0, 10);
    const day = byDay.get(date) ?? { date, by_agent: {}, outside: 0 };
    const project = projects.get(commit.project) ?? { project: commit.project, commits: 0, by_agent: {}, outside: 0 };
    coverage.commits += 1;
    project.commits += 1;
    if (commit.attribution.kind === 'session') {
      const { agent, session_id } = commit.attribution;
      coverage.proven += 1;
      day.by_agent[agent] = (day.by_agent[agent] ?? 0) + 1;
      project.by_agent[agent] = (project.by_agent[agent] ?? 0) + 1;
      const row = agentOf(agent);
      row.commits += 1;
      row.sessionIds.add(session_id);
    } else {
      if (commit.attribution.kind === 'time_only') coverage.time_only += 1;
      if (commit.co_authors.some(author => /^Claude\b/i.test(author))) coverage.trailer_without_session += 1;
      day.outside += 1;
      project.outside += 1;
    }
    byDay.set(date, day);
    projects.set(commit.project, project);
  }
  for (const pr of pullRequests) {
    const row = agentOf(pr.agent);
    row.prs_opened += 1;
    if (pr.merged) row.prs_merged += 1;
  }

  const active = [...byDay.keys()].sort();
  const first = fromDay ?? active[0];
  const last = toDay ?? active[active.length - 1];
  const days = first && last
    ? enumerateDateRange(first, last).map(date => byDay.get(date) ?? { date, by_agent: {}, outside: 0 })
    : [];
  return {
    days,
    agents: [...agents.values()]
      .map(({ sessionIds, ...row }) => ({ ...row, sessions: sessionIds.size }))
      .sort((a, b) => b.commits - a.commits || b.prs_opened - a.prs_opened || a.agent.localeCompare(b.agent)),
    projects: [...projects.values()].sort((a, b) => b.commits - a.commits || a.project.localeCompare(b.project)),
    pull_requests: pullRequests
      .sort((a, b) => b.opened_at.localeCompare(a.opened_at))
      .slice(0, GIT_RECENT_PULL_REQUESTS)
      .map(({ project: _project, ...pr }) => pr),
    coverage,
    ...(authorEmails && { author_identity_configured: authorEmails.size > 0 }),
  };
}

/** One session's proven commits and the pull requests it opened, for its viewer. */
export function getSessionGitActivity(sessionId: string): SessionGitActivity {
  const session = getDb().prepare('SELECT started_at, ended_at, last_item_at FROM browsing_sessions WHERE id = ?')
    .get(sessionId) as { started_at: string | null; ended_at: string | null; last_item_at: string | null } | undefined;
  const start = session?.started_at ? Date.parse(session.started_at) : Number.NaN;
  if (!session || Number.isNaN(start)) return { commits: [], pull_requests: [] };
  const ends = [session.ended_at, session.last_item_at]
    .map(iso => (iso ? Date.parse(iso) : Number.NaN))
    .filter(ms => !Number.isNaN(ms));
  const end = ends.length > 0 ? Math.max(...ends) : Date.now();
  // WHY: Multiple sessions can compete for one commit, so restricting the candidate calls to one
  // session could misattribute it.
  const rows = commitRows(start - COMMIT_CALL_WINDOW_MS, end + COMMIT_CALL_WINDOW_MS, true);
  const calls = gitToolCalls(...commitCallSpan(rows, start - COMMIT_CALL_WINDOW_MS, end + COMMIT_CALL_WINDOW_MS));
  const commits = attributedCommits(rows, calls.commits)
    .filter(commit => commit.attribution.kind === 'session' && commit.attribution.session_id === sessionId)
    .map(commit => ({ sha: commit.sha, subject: commit.subject, project: commit.project, authored_at: commit.authored_at }));
  const pullRequests = openedPullRequests(calls.pullRequests.filter(call => call.session_id === sessionId))
    .map(pr => ({ url: pr.url, repo: pr.repo, number: pr.number, opened_at: pr.opened_at, merged: pr.merged }));
  return { commits, pull_requests: pullRequests };
}

/** How far past the range a minute's milestone is looked for, and how far before it a merged PR's work. */
const OUTCOME_REACH_MS = 30 * 86_400_000;
const MINUTE_MS = 60_000;

/**
 * Each browser row's session key, each key's root (delegated work rolls up,
 * through parent_session_id, to the session that started it; a key with no
 * browser row has none), and whether a root's sessions have any tool calls
 * stored, without which none of its milestones could be seen.
 */
function outcomeSessions(
  db: Database = getDb(),
): { keyOf: Map<string, string>; rootOf: (key: string) => string | null; observable: (root: string) => boolean } {
  const rows = db.prepare(`
    SELECT b.id, lower(b.id) AS session_key, b.parent_session_id,
      EXISTS (SELECT 1 FROM tool_calls t WHERE t.session_id = b.id) AS tools
    FROM browsing_sessions b
  `).all() as Array<{ id: string; session_key: string; parent_session_id: string | null; tools: number }>;
  const keyOf = new Map(rows.map(row => [row.id, row.session_key]));
  const known = new Set(keyOf.values());
  const parentOf = new Map<string, string>();
  for (const row of rows) {
    const named = row.parent_session_id;
    const parent = named ? keyOf.get(named) ?? (known.has(named.toLowerCase()) ? named.toLowerCase() : undefined) : undefined;
    if (parent && parent !== row.session_key) parentOf.set(row.session_key, parent);
  }
  const roots = new Map<string, string>();
  const rootOf = (key: string): string | null => {
    if (!known.has(key)) return null;
    let root = roots.get(key);
    if (root === undefined) {
      root = key;
      const seen = new Set([key]);
      for (let parent = parentOf.get(root); parent !== undefined && !seen.has(parent); parent = parentOf.get(root)) {
        seen.add(parent);
        root = parent;
      }
      roots.set(key, root);
    }
    return root;
  };
  const observableRoots = new Set(rows.filter(row => row.tools).map(row => rootOf(row.session_key)));
  return { keyOf, rootOf, observable: root => observableRoots.has(root) };
}

/** The Monday (local time) of the week an instant falls in. */
function localWeekOf(iso: string): string | null {
  const day = localDayOf(iso);
  if (!day) return null;
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
  return date.toISOString().slice(0, 10);
}

function outcomeCostStats(costs: number[]): OutcomeCostStats {
  const sorted = [...costs].sort((a, b) => a - b);
  const at = (q: number) => (sorted.length > 0 ? roundCost(quantile(sorted, q)) : null);
  return { prs: sorted.length, median_usd: at(0.5), p25_usd: at(0.25), p75_usd: at(0.75), p90_usd: at(0.9) };
}

/**
 * What the range's spend produced, with "landed on main" as the bar.
 * Each minute of spend goes to its root session's next milestone (see
 * allocate): a credited commit, which counts as its pull request's when one
 * lists it (a merged one first), or a pull request the session opened. A
 * milestone landed through a merged pull request, by a direct push to a
 * main, or another way (on a main, in a pull request not known merged), or
 * not at all. Milestones are read up to OUTCOME_REACH_MS past the range, and a
 * pull request merged in the range costs what was allocated to it, from as far
 * back. The agent and project filters narrow spend and milestones together.
 */
function collectOutcomeAttribution(params: AnalyticsParams, db: Database) {
  const parsedFrom = params.date_from ? Date.parse(dateParamLowerBound(params.date_from)) : Number.NaN;
  const fromMs = Number.isNaN(parsedFrom) ? null : parsedFrom;
  const toMs = params.date_to ? Date.parse(dateParamUpperExclusive(params.date_to)) : Date.now() + COMMIT_CALL_WINDOW_MS;
  const wantAgent = params.agent ? browserAgentName(params.agent) : null;
  const sessions = outcomeSessions(db);

  const ranged = getUsageRows(params, [], [], db);
  const before = params.date_from && fromMs !== null
    ? getUsageRows(
      { ...params, date_from: new Date(fromMs - OUTCOME_REACH_MS).toISOString() },
      [`datetime(${usageTimestampExpr('e')}) < datetime(?)`],
      [dateParamLowerBound(params.date_from)],
      db,
    )
    : [];
  interface Spent { root: string | null; at: number; observable: boolean; usd: number; tokens: number; ranged: boolean }
  const minutes = new Map<string, Spent>();
  let undatedUsd = 0;
  for (const [rows, inRange] of [[ranged, true], [before, false]] as const) {
    for (const row of rows) {
      const instant = row.timestamp ? parseStoredTimestamp(row.timestamp) : null;
      if (!instant) {
        if (inRange) undatedUsd += row.cost_usd;
        continue;
      }
      const root = sessions.rootOf(row.session_id.toLowerCase());
      const at = Math.floor(instant.getTime() / MINUTE_MS) * MINUTE_MS;
      const id = `${root ?? ''}\0${at}\0${inRange}`;
      let minute = minutes.get(id);
      if (!minute) {
        minute = { root, at, observable: root !== null && sessions.observable(root), usd: 0, tokens: 0, ranged: inRange };
        minutes.set(id, minute);
      }
      minute.usd += row.cost_usd;
      minute.tokens += row.tokens_in + row.tokens_out + row.cache_read_tokens + row.cache_write_tokens;
    }
  }

  const github = new Map((db.prepare(`
    SELECT p.repo, p.number, p.state, p.merged_at, p.additions, p.deletions, p.commit_count, p.author_is_bot,
      (SELECT COUNT(*) FROM github_pull_request_commits c WHERE c.repo = p.repo AND c.number = p.number AND c.source = 'github') AS listed
    FROM github_pull_requests p
  `).all() as Array<{
    repo: string; number: number; state: string | null; merged_at: string | null; additions: number | null; deletions: number | null;
    commit_count: number | null; author_is_bot: number | null; listed: number;
  }>).map(row => [`${row.repo}#${row.number}`, row]));
  const listedIn = new Map<string, Array<{ pull: string; number: number }>>();
  const sources = new Map<string, Set<string>>();
  for (const row of db.prepare('SELECT repo, number, sha, source FROM github_pull_request_commits').all() as Array<{ repo: string; number: number; sha: string; source: string }>) {
    const pull = `${row.repo}#${row.number}`;
    const pulls = listedIn.get(row.sha) ?? [];
    pulls.push({ pull, number: row.number });
    listedIn.set(row.sha, pulls);
    const kinds = sources.get(pull) ?? new Set<string>();
    kinds.add(row.source);
    sources.set(pull, kinds);
  }
  const mergedLocally = locallyMergedPullRequests(db);

  const reachFrom = Math.max(0, (fromMs ?? 0) - OUTCOME_REACH_MS);
  const reachTo = toMs + OUTCOME_REACH_MS;
  // WHY: Amend and rebase can move the committer date while preserving the original author date.
  const rows = commitRows(reachFrom, reachTo, true, db);
  const calls = gitToolCalls(reachFrom - COMMIT_CALL_WINDOW_MS, reachTo + COMMIT_CALL_WINDOW_MS, undefined, db);
  const commitCallsOf = new Map<string, number[]>();
  for (const call of calls.commits) commitCallsOf.set(call.session_id, [...(commitCallsOf.get(call.session_id) ?? []), call.at]);
  const opened = openedPullRequests(calls.pullRequests, db);
  const isMerged = (pull: string) => mergedLocally.has(pull) || github.get(pull)?.state === 'MERGED';
  const mergedAt = (pull: string) => github.get(pull)?.merged_at ?? mergedLocally.get(pull) ?? null;
  const pullOf = (sha: string): string | null => {
    const pulls = [...(listedIn.get(sha) ?? [])].sort((a, b) => Number(isMerged(b.pull)) - Number(isMerged(a.pull)) || a.number - b.number);
    return pulls[0]?.pull ?? null;
  };

  interface Reached extends Milestone { pull: string | null; project: string; agent: string }
  const milestones: Reached[] = [];
  const pullMilestoneAgents = new Map<string, Set<string>>();
  const recordPullAgent = (pull: string | null, outcome: MilestoneOutcome, agent: string) => {
    if (outcome !== 'merged_pr' || pull === null) return;
    const normalizedAgent = browserAgentName(agent);
    let set = pullMilestoneAgents.get(pull);
    if (!set) pullMilestoneAgents.set(pull, set = new Set());
    set.add(normalizedAgent);
  };

  attributedCommits(rows, calls.commits, db).forEach((commit, index) => {
    if (commit.attribution.kind !== 'session') return;
    if (params.project && commit.project !== params.project) return;
    const normalizedAgent = browserAgentName(commit.attribution.agent);
    if (wantAgent && normalizedAgent !== wantAgent) return;
    const key = sessions.keyOf.get(commit.attribution.session_id);
    const root = key === undefined ? null : sessions.rootOf(key);
    if (root === null) return;
    const pull = pullOf(commit.sha);
    const { landing, committed_at } = rows[index];
    const committed = Date.parse(committed_at);
    const amended = (commitCallsOf.get(commit.attribution.session_id) ?? []).some(at => Math.abs(at - committed) <= COMMIT_CALL_WINDOW_MS);
    const outcome: MilestoneOutcome = pull !== null && isMerged(pull) ? 'merged_pr'
      : landing === 'direct' && pull === null ? 'direct'
        : landing !== null ? 'other_landed' : 'not_landed';
    recordPullAgent(pull, outcome, normalizedAgent);
    milestones.push({
      root,
      at: amended ? committed : Date.parse(commit.authored_at),
      outcome,
      pull,
      project: commit.project,
      agent: normalizedAgent,
    });
  });
  for (const pull of opened) {
    if (params.project && pull.project !== params.project) continue;
    const normalizedAgent = browserAgentName(pull.agent);
    if (wantAgent && normalizedAgent !== wantAgent) continue;
    const key = sessions.keyOf.get(pull.session_id);
    const root = key === undefined ? null : sessions.rootOf(key);
    if (root === null) continue;
    const pullKey = `${pull.repo}#${pull.number}`;
    const outcome: MilestoneOutcome = pull.merged ? 'merged_pr' : 'not_landed';
    recordPullAgent(pullKey, outcome, normalizedAgent);
    milestones.push({
      root,
      at: Date.parse(pull.opened_at),
      outcome,
      pull: pullKey,
      project: pull.project ?? pull.repo,
      agent: normalizedAgent,
    });
  }

  const spent = [...minutes.values()];
  const allocated = allocate(spent, milestones);
  const byClass = new Map<OutcomeClass, number>(OUTCOME_CLASSES.map(outcome => [outcome, 0]));
  byClass.set('unobservable', undatedUsd);
  const toPull = new Map<string, { usd: number; tokens: number; projects: Map<string, number>; agents: Set<string> }>();
  spent.forEach((minute, index) => {
    const { outcome, milestone } = allocated[index];
    if (minute.ranged) byClass.set(outcome, (byClass.get(outcome) ?? 0) + minute.usd);
    if (outcome !== 'merged_pr' || !milestone?.pull) return;
    let cost = toPull.get(milestone.pull);
    if (!cost) toPull.set(milestone.pull, cost = { usd: 0, tokens: 0, projects: new Map(), agents: new Set() });
    cost.usd += minute.usd;
    cost.tokens += minute.tokens;
    cost.projects.set(milestone.project, (cost.projects.get(milestone.project) ?? 0) + minute.usd);
    cost.agents.add(milestone.agent);
  });

  const within = (iso: string | null) => {
    const instant = iso ? parseStoredTimestamp(iso)?.getTime() : undefined;
    return instant !== undefined && (fromMs === null || instant >= fromMs) && instant < toMs;
  };
  const merged = [...toPull].filter(([pull]) => within(mergedAt(pull))).map(([pull, cost]) => {
    const milestoneAgents = pullMilestoneAgents.get(pull);
    const allAgents = new Set<string>(cost.agents);
    if (milestoneAgents) {
      for (const agent of milestoneAgents) allAgents.add(agent);
    }
    const known = github.get(pull);
    const lines = known?.additions != null ? known.additions + (known.deletions ?? 0) : null;
    return {
      pull,
      usd: cost.usd,
      tokens: cost.tokens,
      week: localWeekOf(mergedAt(pull) as string),
      project: [...cost.projects].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0],
      lines,
      size_bucket: lines !== null ? sizeBucket(lines) : null,
      agents: [...allAgents].sort(),
    };
  });

  return {
    fromMs,
    toMs,
    ranged,
    github,
    sources,
    within,
    byClass,
    merged,
  };
}

function outcomeCoverage(
  attribution: ReturnType<typeof collectOutcomeAttribution>,
  filters: Pick<AnalyticsParams, 'project' | 'agent'>,
): OutcomeCoverage {
  const { ranged, github, sources, within, byClass, merged } = attribution;
  const mergedSet = new Set(merged.map(row => row.pull));
  const totalUsd = ranged.reduce((sum, row) => sum + row.cost_usd, 0);
  const unobservable = byClass.get('unobservable') ?? 0;
  const lookups = config.git.githubLookups;
  // WHY: GitHub rows stop updating once lookups are off, and GitHub cannot apply a project or agent filter.
  const countable = lookups && !filters.project && !filters.agent;
  const githubMerged = countable
    ? [...github].filter(([, row]) => row.state === 'MERGED' && row.author_is_bot !== 1 && within(row.merged_at)).map(([pull]) => pull)
    : null;
  const membership = { github: 0, local: 0, none: 0 };
  for (const pull of mergedSet) {
    const kinds = sources.get(pull);
    if (kinds?.has('github')) membership.github += 1;
    else if (kinds?.has('local')) membership.local += 1;
    else membership.none += 1;
  }
  return {
    observable_share: totalUsd > 0 ? (totalUsd - unobservable) / totalUsd : null,
    lookups,
    github_merged: githubMerged ? githubMerged.length : null,
    github_linked: githubMerged ? githubMerged.filter(pull => mergedSet.has(pull)).length : null,
    truncated_commit_lists: [...mergedSet].filter(pull => {
      const known = github.get(pull);
      return known?.commit_count != null && known.commit_count > known.listed;
    }).length,
    membership,
  };
}

export function getAnalyticsOutcomes(params: AnalyticsParams = {}, db: Database = getDb()): AnalyticsOutcomes {
  const attribution = collectOutcomeAttribution(params, db);
  const { fromMs, toMs, ranged, byClass, merged } = attribution;

  const totalUsd = ranged.reduce((sum, row) => sum + row.cost_usd, 0);
  const weeks: OutcomeWeek[] = [];
  const mergedWeeks = merged.map(row => row.week).filter((week): week is string => week !== null).sort();
  const firstWeek = fromMs !== null ? localWeekOf(new Date(fromMs).toISOString()) : mergedWeeks[0];
  const lastWeek = params.date_to ? localWeekOf(new Date(toMs - 1).toISOString()) : mergedWeeks[mergedWeeks.length - 1];
  if (firstWeek && lastWeek) {
    for (let week = firstWeek; week <= lastWeek;) {
      const prs = merged.filter(row => row.week === week);
      const usd = prs.reduce((sum, row) => sum + row.usd, 0);
      const tokens = prs.reduce((sum, row) => sum + row.tokens, 0);
      const sortedTokens = prs.map(row => row.tokens).sort((a, b) => a - b);
      weeks.push({
        week,
        ...outcomeCostStats(prs.map(row => row.usd)),
        median_tokens: sortedTokens.length > 0 ? Math.round(quantile(sortedTokens, 0.5)) : null,
        usd_per_mtok: tokens > 0 ? roundCost((usd / tokens) * 1_000_000) : null,
      });
      const next = new Date(`${week}T00:00:00Z`);
      next.setUTCDate(next.getUTCDate() + 7);
      week = next.toISOString().slice(0, 10);
    }
  }

  const byProject = new Map<string, number[]>();
  for (const row of merged) {
    if (row.usd <= 0) continue;
    byProject.set(row.project, [...(byProject.get(row.project) ?? []), row.usd]);
  }

  return {
    total_usd: roundCost(totalUsd),
    spend: OUTCOME_CLASSES.map(outcome => {
      const usd = byClass.get(outcome) ?? 0;
      return { outcome, usd: roundCost(usd), share: totalUsd > 0 ? usd / totalUsd : 0 };
    }),
    merged_prs: { ...outcomeCostStats(merged.map(row => row.usd)), all_in_usd: merged.length > 0 ? roundCost(totalUsd / merged.length) : null },
    weeks,
    sizes: SIZE_BUCKETS.map(bucket => {
      const costs = merged.filter(row => row.size_bucket === bucket).map(row => row.usd);
      const stats = outcomeCostStats(costs);
      return { bucket, prs: stats.prs, median_usd: stats.median_usd };
    }),
    unknown_size: merged.filter(row => row.size_bucket === null).length,
    projects: poolProjects([...byProject].map(([project, costs]) => ({ project, costs })))
      .map(row => ({ ...row, median_usd: roundCost(row.median_usd), pooled_usd: roundCost(row.pooled_usd) }))
      .sort((a, b) => b.prs - a.prs || a.project.localeCompare(b.project)),
    coverage: outcomeCoverage(attribution, params),
  };
}

export interface OutcomeComparisonQueryParams {
  date_from?: string;
  date_to?: string;
  project?: string;
  baseline?: string;
  comparison?: string;
  minCellPrs?: number;
}

export function getOutcomeComparison(
  params: OutcomeComparisonQueryParams = {},
  db: Database = getDb(),
): OutcomeComparisonReport {
  const filters = { date_from: params.date_from, date_to: params.date_to, project: params.project };
  const attribution = collectOutcomeAttribution(filters, db);
  const { merged } = attribution;
  const records: OutcomePullRequestRecord[] = merged.map(row => ({
    project: row.project,
    size_bucket: row.size_bucket,
    usd: row.usd,
    tokens: row.tokens,
    agents: row.agents,
  }));
  const options: OutcomeComparisonOptions = {
    baseline: params.baseline ? browserAgentName(params.baseline) : 'claude',
    comparison: params.comparison ? browserAgentName(params.comparison) : 'codex',
    minCellPrs: params.minCellPrs,
  };
  const comparison = compareAgentOutcomes(records, options);
  const coverage = outcomeCoverage(attribution, filters);
  return {
    ...comparison,
    filter: {
      date_from: params.date_from ?? null,
      date_to: params.date_to ?? null,
      project: params.project ?? null,
    },
    coverage: {
      ...coverage,
      observable_share: coverage.observable_share === null ? null : Math.round(coverage.observable_share * 10_000) / 10_000,
    },
  };
}

/**
 * Changes to how agents work in the range, to mark on the timelines.
 * - An agent's first day on a model it then used on MODEL_ADOPTION_DAYS or more
 *   days, by the events' own times: a model tried once is not a change.
 *   Benchmark runs, Codex's internal auto-review model, and Claude Code's
 *   `<synthetic>` notices (local errors and rate limits) are left out.
 * - A project's commits on one day that changed an AGENTS.md, CLAUDE.md, or
 *   GEMINI.md, at any depth, merges left out; one marker per project and day, so
 *   a branch commit and its squash on the same day count once.
 * A model applies to every project, and instructions to every agent, so the
 * project filter narrows only instructions and the agent filter only models.
 */
export function getAnalyticsChangeMarkers(params: AnalyticsParams = {}): AnalyticsChangeMarkers {
  const db = getDb();
  const from = params.date_from ? dateParamLowerBound(params.date_from) : '0000';
  const to = params.date_to ? dateParamUpperExclusive(params.date_to) : '9999';
  const wantAgent = params.agent ? browserAgentName(params.agent) : null;
  const markers: ChangeMarker[] = [];

  // WHY: A UTC quarter hour stays within the same local reporting bucket for the supported time-zone
  // offsets.
  const uses = modelUseBuckets(db);
  const models = new Map<string, { agent_type: string; model: string; first_at: string; days: Set<string> }>();
  for (const use of uses) {
    const key = `${use.agent_type}\0${use.model}`;
    let model = models.get(key);
    if (!model) {
      model = { ...use, days: new Set() };
      models.set(key, model);
    } else if (use.first_at < model.first_at) {
      model.first_at = use.first_at;
    }
    model.days.add(localDayOf(use.first_at) ?? use.first_at.slice(0, 10));
  }
  for (const row of models.values()) {
    const at = row.first_at;
    const agent = browserAgentName(row.agent_type);
    if (row.days.size < MODEL_ADOPTION_DAYS || at < from || at >= to) continue;
    if (wantAgent && agent !== wantAgent) continue;
    markers.push({ kind: 'model', date: localDayOf(at) ?? at.slice(0, 10), at, agent, model: row.model });
  }

  const commits = db.prepare(`
    SELECT c.repo_root, c.sha, c.authored_at, c.subject, j.value AS file
    FROM git_commits c, json_each(c.files_json) j
    WHERE c.is_merge = 0 AND c.authored_at >= ? AND c.authored_at < ?
      AND (j.value IN ('AGENTS.md', 'CLAUDE.md', 'GEMINI.md') OR j.value LIKE '%/AGENTS.md' OR j.value LIKE '%/CLAUDE.md' OR j.value LIKE '%/GEMINI.md')
    ORDER BY c.authored_at, c.sha, j.value
  `).all(from, to) as Array<{ repo_root: string; sha: string; authored_at: string; subject: string | null; file: string }>;
  const byProjectDay = new Map<string, Extract<ChangeMarker, { kind: 'instructions' }>>();
  for (const row of commits) {
    const project = repositoryProject(row.repo_root);
    if (params.project && project !== params.project) continue;
    const date = localDayOf(row.authored_at) ?? row.authored_at.slice(0, 10);
    const key = `${project}\0${date}`;
    let marker = byProjectDay.get(key);
    if (!marker) {
      marker = { kind: 'instructions', date, at: row.authored_at, project, files: [], commits: [] };
      byProjectDay.set(key, marker);
      markers.push(marker);
    }
    if (!marker.files.includes(row.file)) marker.files.push(row.file);
    if (!marker.commits.some(commit => commit.sha === row.sha)) marker.commits.push({ sha: row.sha, subject: row.subject ?? '' });
  }
  for (const marker of byProjectDay.values()) marker.files.sort();

  const tieBreak = (marker: ChangeMarker) => marker.kind === 'model' ? `${marker.agent}\0${marker.model}` : '';
  markers.sort((a, b) => a.at.localeCompare(b.at) || a.kind.localeCompare(b.kind) || tieBreak(a).localeCompare(tieBreak(b)));
  return { markers };
}

/** A model used on fewer days than this was tried, not taken up. */
const MODEL_ADOPTION_DAYS = 3;

export function getSessionFriction(sessionId: string): FrictionSignal[] {
  const row = getDb().prepare('SELECT id FROM browsing_sessions WHERE id = ?')
    .get(sessionId) as { id: string } | undefined;
  return row ? frictionSignals([row.id]).get(row.id) ?? [] : [];
}

/** Tool calls failing this many times in a row is a signal: the agent was stuck, however long the session. */
const FRICTION_FAILURE_STREAK = 3;
const FRICTION_RECENT_SESSIONS = 5;
const MESSAGE_TURN_PATTERN = /^(?:claude|codex|antigravity)-message:(\d+)$/;

function frictionSignals(targetIds: string[]): Map<string, FrictionSignal[]> {
  const db = getDb();
  const result = new Map<string, FrictionSignal[]>();
  const CHUNK = 400;
  for (let start = 0; start < targetIds.length; start += CHUNK) {
    const ids = targetIds.slice(start, start + CHUNK);
    const marks = (values: unknown[]) => values.map(() => '?').join(', ');

    const callOrdinal = new Map((db.prepare(`
      SELECT tc.session_id, tc.tool_use_id, m.ordinal
      FROM tool_calls tc JOIN messages m ON m.id = tc.message_id
      WHERE tc.session_id IN (${marks(ids)}) AND tc.tool_use_id IS NOT NULL
    `).all(...ids) as Array<{ session_id: string; tool_use_id: string; ordinal: number }>)
      .map(call => [`${call.session_id}\u0000${call.tool_use_id}`, call.ordinal]));

    const streaks = new Map<string, {
      run: number; runStart: number | null; runAt: string | null; best: number; bestStart: number | null; bestAt: string | null;
    }>();
    const idSet = new Set(ids);
    // WHY: SQLite does not pick the partial tool-result index on its own, and a query only qualifies for it when its WHERE repeats the index's terms.
    const eventOutcomes = db.prepare(`
      SELECT id, session_id, status, event_id,
        json_extract(metadata, '$.call_id') AS call_id,
        COALESCE(client_timestamp, CASE WHEN created_at GLOB '????-??-?? ??:??:??' THEN replace(created_at, ' ', 'T') || 'Z' ELSE created_at END) AS created_at
      FROM ${codexToolResultEventsTable(db)}
      WHERE session_id IN (${marks(ids)})
        AND ${CODEX_TOOL_RESULT_ROWS}
        AND status IN ('success', 'error')
      ORDER BY COALESCE(client_timestamp, created_at, ''), +id
    `).all(...ids) as Array<{
      id: number; session_id: string; status: string; event_id: string | null; call_id: string | null; created_at: string | null;
    }>;
    const seenEventCallIds = new Map<string, Set<string>>();
    const seenEventKeys = new Map<string, Set<string>>();
    const mergedOutcomes: Array<{
      id: string; status: string; callId: string | null; created_at: string | null; source_turn_id: string | null; order: number;
    }> = [];
    for (const row of eventOutcomes) {
      if (!idSet.has(row.session_id)) continue;
      const targetId = row.session_id;
      let calls = seenEventCallIds.get(targetId);
      if (!calls) {
        calls = new Set<string>();
        seenEventCallIds.set(targetId, calls);
      }
      const callId = typeof row.call_id === 'string' && row.call_id.length > 0 ? row.call_id : null;
      if (callId) {
        if (calls.has(callId)) continue;
        calls.add(callId);
      }
      let keys = seenEventKeys.get(targetId);
      if (!keys) {
        keys = new Set<string>();
        seenEventKeys.set(targetId, keys);
      }
      if (callId) {
        keys.add(callId);
        keys.add(`${callId}:result`);
      }
      if (row.event_id) keys.add(row.event_id);
      keys.add(`codex-event:${row.id}`);
      mergedOutcomes.push({
        id: targetId,
        status: row.status,
        callId,
        created_at: row.created_at,
        source_turn_id: null,
        order: row.id,
      });
    }

    const itemOutcomes = db.prepare(`
      SELECT i.id, b.agent, i.session_id, i.status, i.source_item_id, i.created_at, t.source_turn_id
      FROM session_items i JOIN browsing_sessions b ON b.id = i.session_id
      LEFT JOIN session_turns t ON t.id = i.turn_id
      WHERE i.session_id IN (${marks(ids)}) AND i.kind = 'tool_result' AND i.status IN ('success', 'error')
      ORDER BY COALESCE(i.created_at, ''), i.id
    `).all(...ids) as Array<{
      id: number; agent: string; session_id: string; status: string; source_item_id: string | null; created_at: string | null; source_turn_id: string | null;
    }>;
    for (const row of itemOutcomes) {
      const targetId = row.session_id;
      const callId = row.source_item_id?.replace(/:result$/, '') ?? null;
      if (row.agent === 'codex' && seenEventKeys.has(targetId)) {
        const keys = seenEventKeys.get(targetId)!;
        if (!row.source_item_id || keys.has(row.source_item_id) || (callId !== null && keys.has(callId))) continue;
      }
      mergedOutcomes.push({
        id: targetId,
        status: row.status,
        callId,
        created_at: row.created_at,
        source_turn_id: row.source_turn_id,
        order: row.id,
      });
    }
    mergedOutcomes.sort((a, b) => (a.created_at ?? '').localeCompare(b.created_at ?? '') || a.order - b.order);

    for (const row of mergedOutcomes) {
      const tally = streaks.get(row.id) ?? { run: 0, runStart: null, runAt: null, best: 0, bestStart: null, bestAt: null };
      if (row.status === 'error') {
        if (tally.run === 0) {
          const turnOrdinal = row.source_turn_id?.match(MESSAGE_TURN_PATTERN)?.[1];
          tally.runStart = turnOrdinal !== undefined ? Number(turnOrdinal) : callOrdinal.get(`${row.id}\u0000${row.callId}`) ?? null;
          tally.runAt = row.created_at;
        }
        tally.run += 1;
        if (tally.run > tally.best) {
          tally.best = tally.run;
          tally.bestStart = tally.runStart;
          tally.bestAt = tally.runAt;
        }
      } else {
        tally.run = 0;
      }
      streaks.set(row.id, tally);
    }

    // WHY: Older rollouts and nested code-mode failures can lack a matching stored call.
    const messageBefore = db.prepare(`
      SELECT MAX(ordinal) AS ordinal FROM messages
      WHERE session_id = ? AND timestamp IS NOT NULL AND julianday(timestamp) <= julianday(?)
    `);
    const boundaries = loadUserTurnBoundaries(ids);
    for (const id of ids) {
      const signals: FrictionSignal[] = [];
      const streak = streaks.get(id);
      if (streak && streak.best >= FRICTION_FAILURE_STREAK) {
        const ordinal = streak.bestStart
          ?? (streak.bestAt ? (messageBefore.get(id, streak.bestAt) as { ordinal: number | null }).ordinal : null);
        signals.push({ kind: 'failure_streak', count: streak.best, ordinal });
      }
      const interrupts = (boundaries.get(id) ?? []).filter(boundary => boundary.kind === 'interrupt');
      if (interrupts.length > 0) signals.push({ kind: 'interruptions', count: interrupts.length, ordinal: interrupts[0].ordinal });
      if (signals.length > 0) result.set(id, signals);
    }
  }
  return result;
}

export function getAnalyticsSessionDepth(params: AnalyticsParams = {}): AnalyticsSessionDepth {
  const db = getDb();
  const filter = buildAnalyticsFilterState(params);
  const where = [...filter.conditions, startedSessionCondition].join(' AND ');
  const sessions = db.prepare(`
    SELECT id, agent, project, started_at, message_count, COALESCE(title, substr(first_message, 1, 120)) AS title,
      COALESCE(json_extract(skill_context_capabilities_json, '$.compactionVisibility.observable'), 0) = 1 AS observable
    FROM browsing_sessions WHERE ${where}
  `).all(...filter.values) as Array<{
    id: string; agent: string; project: string | null; started_at: string | null;
    message_count: number | null; title: string | null; observable: number;
  }>;

  const observed = sessions.filter(row => row.observable);
  const compactions = new Map<string, number>();
  const ids = observed.map(row => row.id);
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    for (const row of db.prepare(`
      SELECT session_id, COUNT(*) AS compactions FROM session_context_observations
      WHERE kind = 'compaction' AND session_id IN (${chunk.map(() => '?').join(', ')})
      GROUP BY session_id
    `).all(...chunk) as Array<{ session_id: string; compactions: number }>) {
      compactions.set(row.session_id, row.compactions);
    }
  }

  const agents = [...new Set(sessions.map(row => row.agent))].sort();
  return {
    agents: agents.map(agent => {
      const rows = observed.filter(row => row.agent === agent)
        .map(row => ({ ...row, compactions: compactions.get(row.id) ?? 0, messages: row.message_count ?? 0 }));
      const messages = rows.map(row => row.messages).sort((a, b) => a - b);
      const buckets = { none: 0, one: 0, few: 0, many: 0 };
      for (const row of rows) {
        if (row.compactions === 0) buckets.none += 1;
        else if (row.compactions === 1) buckets.one += 1;
        else if (row.compactions <= 3) buckets.few += 1;
        else buckets.many += 1;
      }
      return {
        agent,
        sessions: rows.length,
        unobservable_sessions: sessions.filter(row => row.agent === agent && !row.observable).length,
        compacted_sessions: rows.filter(row => row.compactions > 0).length,
        compactions: rows.reduce((sum, row) => sum + row.compactions, 0),
        buckets,
        median_messages: nearestRank(messages, 0.5),
        p90_messages: nearestRank(messages, 0.9),
        deepest: rows.filter(row => row.compactions > 0)
          .sort((a, b) => b.compactions - a.compactions || b.messages - a.messages || a.id.localeCompare(b.id))
          .slice(0, 3)
          .map(row => ({ id: row.id, title: row.title, project: row.project, started_at: row.started_at, compactions: row.compactions, messages: row.messages })),
      };
    }),
  };
}

const CONTEXT_MIN_REQUESTS = 3;

/**
 * Per agent, what its started sessions held in context: the first request's
 * prompt (what loads before any work) and the largest. Sizes are the prompt
 * tokens each harness reported per request, as the transcript import stored
 * them, so a session known only from telemetry has none.
 */
export function getAnalyticsContext(params: AnalyticsParams = {}): AnalyticsContext {
  const db = getDb();
  const filter = buildAnalyticsFilterState(params);
  const where = [...filter.conditions, startedSessionCondition].join(' AND ');
  const sessions = db.prepare(`
    SELECT id, agent, project, started_at, COALESCE(title, substr(first_message, 1, 120)) AS title
    FROM browsing_sessions WHERE ${where}
  `).all(...filter.values) as Array<{
    id: string; agent: string; project: string | null; started_at: string | null; title: string | null;
  }>;

  const sizes = new Map<string, { startup: number; peak: number; requests: number }>();
  const ids = sessions.map(row => row.id);
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const rows = db.prepare(`
      SELECT e.session_id, ${REQUEST_PROMPT_TOKENS} AS prompt
      FROM events e
      WHERE e.session_id IN (${chunk.map(() => '?').join(', ')}) AND ${OWN_REQUEST_CONDITION}
      ORDER BY e.session_id, ${REQUEST_ORDER}
    `).all(...chunk) as Array<{ session_id: string; prompt: number }>;
    for (const row of rows) {
      const size = sizes.get(row.session_id);
      if (!size) sizes.set(row.session_id, { startup: row.prompt, peak: row.prompt, requests: 1 });
      else {
        size.peak = Math.max(size.peak, row.prompt);
        size.requests += 1;
      }
    }
  }

  const blocks = new Map<string, ContextBlock[]>();
  const startupBytesBySession = new Map<string, ContextStartupBytes>();
  const measuredIds = ids.filter(id => (sizes.get(id)?.requests ?? 0) >= CONTEXT_MIN_REQUESTS);
  for (let i = 0; i < measuredIds.length; i += 500) {
    const chunk = measuredIds.slice(i, i + 500);
    const placeholders = chunk.map(() => '?').join(', ');
    // WHY: Codex's import keeps a preview of each tool result and the full output's size in bytes.
    // The full size is the one that was in the context, so it is converted to characters at the
    // preview's own bytes-per-character rate, and taken as is when no preview was kept.
    const rows = db.prepare(`
      SELECT m.session_id, m.ordinal, m.role, json_extract(j.value, '$.type') AS type,
        CASE json_extract(j.value, '$.type')
          WHEN 'tool_use' THEN length(json_extract(j.value, '$.input'))
          WHEN 'tool_result' THEN CASE
            WHEN COALESCE(json_type(j.value, '$.output_bytes'), '') NOT IN ('integer', 'real') THEN length(json_extract(j.value, '$.content'))
            WHEN COALESCE(length(json_extract(j.value, '$.content')), 0) = 0 THEN json_extract(j.value, '$.output_bytes')
            ELSE json_extract(j.value, '$.output_bytes') * length(json_extract(j.value, '$.content'))
              / length(CAST(json_extract(j.value, '$.content') AS BLOB))
          END
          ELSE length(COALESCE(json_extract(j.value, '$.text'), json_extract(j.value, '$.thinking')))
        END AS chars,
        CASE WHEN json_extract(j.value, '$.type') = 'text' AND m.role IN ('user', 'developer', 'system')
          THEN json_extract(j.value, '$.text') END AS text
      FROM messages m, json_each(m.content) j
      WHERE m.session_id IN (${placeholders}) AND json_valid(m.content) AND json_type(m.content) = 'array'
      ORDER BY m.session_id, m.ordinal, j.key
    `).all(...chunk) as Array<{ session_id: string; ordinal: number; role: string; type: string | null; chars: number | null; text: string | null }>;
    for (const row of rows) {
      const list = blocks.get(row.session_id) ?? [];
      list.push({ ordinal: row.ordinal, role: row.role, type: row.type ?? '', chars: row.chars ?? 0, text: row.text });
      blocks.set(row.session_id, list);
    }

    const startupRows = db.prepare(`
      SELECT session_id, kind,
        CASE kind
          WHEN 'instruction_load' THEN json_extract(metadata_json, '$.utf8_bytes')
          WHEN 'catalog_presentation' THEN json_extract(metadata_json, '$.measurement.value')
        END AS utf8_bytes
      FROM session_context_observations
      WHERE session_id IN (${placeholders})
        AND source = 'antigravity_prompt_section'
        AND kind IN ('instruction_load', 'catalog_presentation')
        AND json_valid(metadata_json)
      ORDER BY session_id, ordinal, id
    `).all(...chunk) as Array<{ session_id: string; kind: string; utf8_bytes: number | null }>;
    for (const row of startupRows) {
      if (typeof row.utf8_bytes !== 'number' || !Number.isFinite(row.utf8_bytes) || row.utf8_bytes < 0) continue;
      const entry = startupBytesBySession.get(row.session_id) ?? { instructions: null, skills: null, memory: null };
      if (row.kind === 'instruction_load') {
        entry.instructions = (entry.instructions ?? 0) + row.utf8_bytes;
      } else if (row.kind === 'catalog_presentation') {
        entry.skills = row.utf8_bytes;
      }
      startupBytesBySession.set(row.session_id, entry);
    }
  }

  const spread = (values: number[]) => {
    const sorted = [...values].sort((a, b) => a - b);
    const median = nearestRank(sorted, 0.5);
    return median === null ? null : { p25: nearestRank(sorted, 0.25)!, median, p75: nearestRank(sorted, 0.75)! };
  };
  const activeDays = sessions.flatMap(row => (row.started_at ? [localDayOf(row.started_at)] : []))
    .filter((day): day is string => day !== null).sort();
  const from = rangeDay(params.date_from, 'from') ?? activeDays[0];
  const to = rangeDay(params.date_to, 'to') ?? activeDays[activeDays.length - 1];
  const days = from && to ? enumerateDateRange(from, to) : [];

  const agents = [...new Set(sessions.map(row => row.agent))].sort();
  return {
    min_requests: CONTEXT_MIN_REQUESTS,
    agents: agents.map(agent => {
      const own = sessions.filter(row => row.agent === agent);
      const measured = own.flatMap(row => {
        const size = sizes.get(row.id);
        return size && size.requests >= CONTEXT_MIN_REQUESTS ? [{ ...row, ...size }] : [];
      });
      const startupByDay = new Map<string, number[]>();
      for (const row of measured) {
        const day = row.started_at ? localDayOf(row.started_at) : null;
        if (day) startupByDay.set(day, [...(startupByDay.get(day) ?? []), row.startup]);
      }
      return {
        agent,
        sessions: measured.length,
        short_sessions: own.filter(row => (sizes.get(row.id)?.requests ?? CONTEXT_MIN_REQUESTS) < CONTEXT_MIN_REQUESTS).length,
        unobservable_sessions: own.filter(row => !sizes.has(row.id)).length,
        startup_tokens: spread(measured.map(row => row.startup)),
        peak_tokens: spread(measured.map(row => row.peak)),
        largest: [...measured]
          .sort((a, b) => b.peak - a.peak || b.requests - a.requests || a.id.localeCompare(b.id))
          .slice(0, 3)
          .map(row => ({
            id: row.id, title: row.title, project: row.project, started_at: row.started_at,
            startup_tokens: row.startup, peak_tokens: row.peak, requests: row.requests,
          })),
        daily: days.map(date => {
          const values = startupByDay.get(date) ?? [];
          return { date, sessions: values.length, median_startup_tokens: spread(values)?.median ?? null };
        }),
        composition: contextComposition(measured.map(row => ({
          startupTokens: row.startup,
          blocks: blocks.get(row.id) ?? [],
          startupBytes: startupBytesBySession.get(row.id),
        }))),
      };
    }),
  };
}

/** One request's prompt size on an `events e` row: what the model was sent, cached or not. */
const REQUEST_PROMPT_TOKENS = 'COALESCE(e.tokens_in, 0) + COALESCE(e.cache_read_tokens, 0) + COALESCE(e.cache_write_tokens, 0)';
const REQUEST_ORDER = 'datetime(COALESCE(e.client_timestamp, e.created_at)), e.id';
// WHY: Claude files a subagent's requests under its parent, and a Codex compaction is the harness's
// own request; neither is a turn of the session's own context. Only a compaction the import stored
// as its own row is marked: one folded into Codex's cumulative counter is an ordinary row and stays
// in. The unary `+` keeps SQLite off the event-type index, which holds every response in the store,
// so it seeks each session instead.
const OWN_REQUEST_CONDITION = `e.source = 'import'
  AND ${usageMetricPresenceCondition('e')}
  AND +e.event_type = 'llm_response'
  AND ${REQUEST_PROMPT_TOKENS} > 0
  AND CASE WHEN json_valid(e.metadata) THEN json_extract(e.metadata, '$.agent_id') END IS NULL
  AND COALESCE(CASE WHEN json_valid(e.metadata) THEN json_extract(e.metadata, '$._usage_source') END, '') NOT IN ('compaction', 'guardian_review')`;

const SESSION_CONTEXT_MAX_BUCKETS = 90;

/**
 * One session's context request by request, from the same rows the Context Size read measures:
 * consecutive requests are grouped into at most 90 runs, each keeping its largest prompt.
 */
export function getSessionContext(sessionId: string): SessionContextSeries {
  const db = getDb();
  const requests = db.prepare(`
    SELECT ${REQUEST_PROMPT_TOKENS} AS prompt, COALESCE(e.client_timestamp, e.created_at) AS at
    FROM events e WHERE e.session_id = ? AND ${OWN_REQUEST_CONDITION}
    ORDER BY ${REQUEST_ORDER}
  `).all(sessionId) as Array<{ prompt: number; at: string | null }>;
  const compactionTimes = (db.prepare(`
    SELECT observed_at FROM session_context_observations WHERE session_id = ? AND kind = 'compaction'
  `).all(sessionId) as Array<{ observed_at: string | null }>).map(row => (row.observed_at ? Date.parse(row.observed_at) : NaN));
  if (requests.length === 0) {
    return { requests: 0, startup_tokens: null, peak_tokens: null, buckets: [], compactions: compactionTimes.length };
  }

  const messages = (db.prepare(`
    SELECT ordinal, timestamp FROM messages WHERE session_id = ? AND timestamp IS NOT NULL ORDER BY ordinal
  `).all(sessionId) as Array<{ ordinal: number; timestamp: string }>)
    .map(row => ({ ordinal: row.ordinal, time: Date.parse(row.timestamp) }))
    .filter(row => Number.isFinite(row.time))
    .sort((a, b) => a.time - b.time || a.ordinal - b.ordinal);

  const size = Math.ceil(requests.length / SESSION_CONTEXT_MAX_BUCKETS);
  const buckets: SessionContextSeries['buckets'] = [];
  let message = -1;
  for (let first = 0; first < requests.length; first += size) {
    const run = requests.slice(first, first + size);
    const time = run[0].at ? Date.parse(run[0].at) : NaN;
    while (message + 1 < messages.length && messages[message + 1].time <= time) message += 1;
    buckets.push({
      first_request: first,
      requests: run.length,
      max_tokens: Math.max(...run.map(row => row.prompt)),
      at: run[0].at,
      ordinal: message >= 0 && Number.isFinite(time) ? messages[message].ordinal : null,
      compactions: 0,
    });
  }
  const starts = buckets.map(bucket => (bucket.at ? Date.parse(bucket.at) : NaN));
  for (const time of compactionTimes) {
    if (!Number.isFinite(time)) continue;
    let index = -1;
    while (index + 1 < starts.length && starts[index + 1] <= time) index += 1;
    if (index >= 0) buckets[index].compactions += 1;
  }

  return {
    requests: requests.length,
    startup_tokens: requests[0].prompt,
    peak_tokens: Math.max(...requests.map(row => row.prompt)),
    buckets,
    compactions: compactionTimes.length,
  };
}

/** The nearest-rank percentile of ascending values; null with none. */
function nearestRank(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
}

export function getAnalyticsVelocity(params: AnalyticsParams = {}): VelocityMetrics {
  const db = getDb();
  const filter = buildAnalyticsFilterState(params);

  const row = db.prepare(`
    SELECT
      COALESCE(${startedSessionCount}, 0) as total_sessions,
      COUNT(*) as matched_rows,
      COALESCE(SUM(message_count), 0) as total_messages,
      COALESCE(SUM(user_message_count), 0) as total_user_messages,
      MIN(started_at) as earliest,
      MAX(started_at) as latest
    FROM browsing_sessions
    ${filter.where}
  `).get(...filter.values) as {
    total_sessions: number;
    matched_rows: number;
    total_messages: number;
    total_user_messages: number;
    earliest: string | null;
    latest: string | null;
  };
  const activeDays = new Set(
    (db.prepare(`SELECT started_at FROM browsing_sessions ${filter.where}`).all(...filter.values) as Array<{ started_at: string | null }>)
      .map(session => (session.started_at ? localDayOf(session.started_at) : null))
      .filter((day): day is string => day !== null),
  ).size;

  const hasActivity = row.matched_rows > 0;
  const hasSessions = row.total_sessions > 0;
  const spanDays = hasActivity ? rangeSpanDays(params, row.earliest, row.latest) : 0;

  const safeActiveDays = Math.max(activeDays, 1);
  const safeSpanDays = Math.max(spanDays, 1);
  const safeSessions = Math.max(row.total_sessions, 1);

  return {
    total_sessions: row.total_sessions,
    total_messages: row.total_messages,
    total_user_messages: row.total_user_messages,
    active_days: hasActivity ? activeDays : 0,
    span_days: spanDays,
    sessions_per_active_day: hasSessions ? roundMetric(row.total_sessions / safeActiveDays) : 0,
    messages_per_active_day: hasActivity ? roundMetric(row.total_messages / safeActiveDays) : 0,
    sessions_per_calendar_day: hasSessions ? roundMetric(row.total_sessions / safeSpanDays) : 0,
    messages_per_calendar_day: hasActivity ? roundMetric(row.total_messages / safeSpanDays) : 0,
    average_messages_per_session: hasSessions ? roundMetric(row.total_messages / safeSessions) : 0,
    average_user_messages_per_session: hasSessions ? roundMetric(row.total_user_messages / safeSessions) : 0,
    coverage: getAnalyticsCoverage(params, 'all_sessions'),
  };
}

export function getAnalyticsAgents(params: AnalyticsParams = {}): AgentComparisonRow[] {
  const db = getDb();
  const filter = buildAnalyticsFilterState(params);
  const fidelityExpr = analyticsFidelityExpr();

  return db.prepare(`
    SELECT
      agent,
      COALESCE(${startedSessionCount}, 0) as session_count,
      COALESCE(SUM(message_count), 0) as message_count,
      COALESCE(SUM(user_message_count), 0) as user_message_count,
      ROUND(COALESCE(1.0 * SUM(message_count) / NULLIF(${startedSessionCount}, 0), 0), 2) as average_messages_per_session,
      COALESCE(SUM(CASE WHEN ${fidelityExpr} = 'full' AND ${startedSessionCondition} THEN 1 ELSE 0 END), 0) as full_fidelity_sessions,
      COALESCE(SUM(CASE WHEN ${fidelityExpr} = 'summary' AND ${startedSessionCondition} THEN 1 ELSE 0 END), 0) as summary_fidelity_sessions,
      COALESCE(SUM(CASE WHEN ${toolAnalyticsCapableCondition()} AND ${startedSessionCondition} THEN 1 ELSE 0 END), 0) as tool_analytics_capable_sessions,
      MIN(started_at) as first_started_at,
      MAX(started_at) as last_started_at
    FROM browsing_sessions
    ${filter.where}
    GROUP BY agent
    ORDER BY message_count DESC, session_count DESC, agent ASC
  `).all(...filter.values) as AgentComparisonRow[];
}

export interface SessionSkillContextSessionRow {
  id: string;
  agent: string;
  started_at: string | null;
  ended_at: string | null;
  live_status: string | null;
  skill_context_capabilities_json: string | null;
}

export interface SessionSkillContextObservationRow {
  id: number;
  ordinal: number;
  kind: string;
  source: string;
  observed_at: string | null;
  skill_name: string | null;
  command_fingerprint: string | null;
  project_identity: string | null;
  reason: string | null;
  metadata_json: string;
}

export interface SessionSkillContextCatalogEntryRow {
  observation_id: number;
  ordinal: number;
  skill_name: string;
  description: string | null;
  description_fingerprint: string | null;
  source_location: string | null;
  scope: string | null;
}

export interface SessionSkillContextInstructionEventRow {
  id: number;
  event_type: string;
  source: string;
  observed_at: string | null;
  metadata: string;
}

export function selectSessionSkillContextSession(
  db: Database,
  sessionId: string,
): SessionSkillContextSessionRow | undefined {
  const liveStatusSql = effectiveLiveStatusSql('', undefined, {
    authoritativeColumn: hasLiveStatusAuthoritativeColumn(db),
  });
  return db.prepare(`
    SELECT id, agent, started_at, ended_at, ${liveStatusSql} AS live_status,
           skill_context_capabilities_json
    FROM browsing_sessions
    WHERE id = ?
  `).get(sessionId) as SessionSkillContextSessionRow | undefined;
}

export function selectSessionSkillContextObservations(
  db: Database,
  sessionId: string,
  limit: number,
): SessionSkillContextObservationRow[] {
  return db.prepare(`
    SELECT id, ordinal, kind, source, observed_at, skill_name,
           command_fingerprint, project_identity, reason, metadata_json
    FROM session_context_observations
    WHERE session_id = ?
    ORDER BY ordinal ASC, id ASC
    LIMIT ?
  `).all(sessionId, limit) as SessionSkillContextObservationRow[];
}

export function selectSessionSkillContextCatalogEntries(
  db: Database,
  sessionId: string,
  limit: number,
): SessionSkillContextCatalogEntryRow[] {
  return db.prepare(`
    SELECT entry.observation_id, entry.ordinal, entry.skill_name,
           entry.description, entry.description_fingerprint,
           entry.source_location, entry.scope
    FROM session_catalog_observation_entries entry
    JOIN session_context_observations observation
      ON observation.id = entry.observation_id
    WHERE observation.session_id = ?
      AND observation.kind = 'catalog_presentation'
    ORDER BY observation.ordinal ASC, observation.id ASC, entry.ordinal ASC
    LIMIT ?
  `).all(sessionId, limit) as SessionSkillContextCatalogEntryRow[];
}

export function selectSessionSkillContextInstructionEvents(
  db: Database,
  sessionId: string,
  limit: number,
): SessionSkillContextInstructionEventRow[] {
  return db.prepare(`
    SELECT id, event_type, source,
           COALESCE(client_timestamp, created_at) AS observed_at,
           metadata
    FROM events
    WHERE session_id = ?
      AND event_type IN ('session_start', 'instruction_load')
    ORDER BY COALESCE(client_timestamp, created_at) ASC, id ASC
    LIMIT ?
  `).all(sessionId, limit) as SessionSkillContextInstructionEventRow[];
}

export interface ExpectedRealizationPersistenceRow {
  payload_json: string;
  content_hash: string;
}

export interface ExpectedRealizationPersistenceInput {
  id: string;
  harness: string;
  profileIdentity: string;
  canonicalRevision: string;
  validFrom: string;
  validTo: string | null;
  canonicalJson: string;
  contentHash: string;
}

export function selectExpectedRealizationPersistenceRow(
  db: Database,
  realizationId: string,
): ExpectedRealizationPersistenceRow | undefined {
  return db.prepare(`
    SELECT payload_json, content_hash
    FROM skill_expected_realizations
    WHERE id = ?
  `).get(realizationId) as ExpectedRealizationPersistenceRow | undefined;
}

export function insertExpectedRealizationPersistenceRow(
  db: Database,
  input: ExpectedRealizationPersistenceInput,
): void {
  db.prepare(`
    INSERT INTO skill_expected_realizations (
      id, harness, profile_identity, canonical_revision,
      valid_from, valid_to, payload_json, content_hash
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    input.id,
    input.harness,
    input.profileIdentity,
    input.canonicalRevision,
    input.validFrom,
    input.validTo,
    input.canonicalJson,
    input.contentHash,
  );
}

export function selectBrowsingSessionHarness(
  db: Database,
  sessionId: string,
): string | undefined {
  const row = db.prepare(`
    SELECT agent
    FROM browsing_sessions
    WHERE id = ?
  `).get(sessionId) as { agent: string } | undefined;
  return row?.agent;
}

export function selectExpectedRealizationHarness(
  db: Database,
  realizationId: string,
): string | undefined {
  const row = db.prepare(`
    SELECT harness
    FROM skill_expected_realizations
    WHERE id = ?
  `).get(realizationId) as { harness: string } | undefined;
  return row?.harness;
}

export function selectSessionExpectedRealizationId(
  db: Database,
  sessionId: string,
): string | undefined {
  const row = db.prepare(`
    SELECT realization_id
    FROM session_expected_skill_realizations
    WHERE session_id = ?
  `).get(sessionId) as { realization_id: string } | undefined;
  return row?.realization_id;
}

export function insertSessionExpectedRealizationAssociation(
  db: Database,
  sessionId: string,
  realizationId: string,
): void {
  db.prepare(`
    INSERT INTO session_expected_skill_realizations (session_id, realization_id)
    VALUES (?, ?)
  `).run(sessionId, realizationId);
}

export function selectSessionExpectedRealizationPersistenceRow(
  db: Database,
  sessionId: string,
): ExpectedRealizationPersistenceRow | undefined {
  return db.prepare(`
    SELECT realization.payload_json, realization.content_hash
    FROM session_expected_skill_realizations association
    JOIN skill_expected_realizations realization
      ON realization.id = association.realization_id
    WHERE association.session_id = ?
  `).get(sessionId) as ExpectedRealizationPersistenceRow | undefined;
}

interface UsageFilterState {
  conditions: string[];
  values: unknown[];
  where: string;
}

interface UsageDbRow {
  session_id: string;
  source: string;
  project: string;
  agent_type: string;
  model: string;
  cost_usd: number;
  tokens_in: number;
  tokens_out: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  /** The part of cache_write_tokens written for 1 hour, which bills higher. */
  cache_write_1h_tokens: number;
  speed: UsageSpeed | null;
  timestamp: string | null;
}

interface UsageRow extends UsageDbRow {
  classification: ModelClassification;
}

interface UsageAccumulator {
  cost_usd: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  usage_events: number;
  sessions: Set<string>;
  unknown_model_events: number;
}

function usageTimestampExpr(alias = 'e'): string {
  return `COALESCE(${qualifyColumn(alias, 'client_timestamp')}, ${qualifyColumn(alias, 'created_at')})`;
}

function usageProjectExpr(alias = 'e'): string {
  return `COALESCE(NULLIF(${qualifyColumn(alias, 'project')}, ''), 'unknown')`;
}

function usageAgentExpr(alias = 'e'): string {
  return qualifyColumn(alias, 'agent_type');
}

function usageModelExpr(alias = 'e'): string {
  return `COALESCE(NULLIF(${qualifyColumn(alias, 'model')}, ''), 'unknown')`;
}

function usageMetricsCondition(alias = 'e'): string {
  return `(
    COALESCE(${qualifyColumn(alias, 'cost_usd')}, 0) > 0
    OR COALESCE(${qualifyColumn(alias, 'tokens_in')}, 0) > 0
    OR COALESCE(${qualifyColumn(alias, 'tokens_out')}, 0) > 0
    OR COALESCE(${qualifyColumn(alias, 'cache_read_tokens')}, 0) > 0
    OR COALESCE(${qualifyColumn(alias, 'cache_write_tokens')}, 0) > 0
  )`;
}

interface UsageFilterOptions {
  /**
   * With a date window, write the agent filter as `+agent_type = ?` so the
   * window-led covering usage index answers the read. Without it SQLite seeks
   * an agent-led index and looks up every row of that agent's whole history to
   * apply the window: 0.2-3.5 s for a common agent on a real store, against
   * 3-60 ms inside the window index. Only for reads measured to win: a rare
   * agent pays a few ms more, and reads that group by session do better on the
   * agent index.
   */
  windowLeads?: boolean;
  /**
   * Exclude undated imported rows when a date window is active (default `true`).
   * Only opt out for covering-index queries whose index omits `client_timestamp`.
   */
  requireReliableTimestamp?: boolean;
}

function buildUsageFilterState(params: UsageParams = {}, alias = 'e', options: UsageFilterOptions = {}): UsageFilterState {
  const conditions: string[] = [];
  const values: unknown[] = [];
  const timestampExpr = usageTimestampExpr(alias);
  const windowed = Boolean(params.date_from || params.date_to);

  if (params.project) {
    conditions.push(`${usageProjectExpr(alias)} = ?`);
    values.push(params.project);
  }
  if (params.agent) {
    conditions.push(`${options.windowLeads && windowed ? '+' : ''}${usageAgentExpr(alias)} = ?`);
    values.push(eventAgentType(params.agent));
  }
  if (params.date_from) {
    conditions.push(`datetime(${timestampExpr}) >= datetime(?)`);
    values.push(dateParamLowerBound(params.date_from));
  }
  if (params.date_to) {
    conditions.push(`datetime(${timestampExpr}) < datetime(?)`);
    values.push(dateParamUpperExclusive(params.date_to));
  }
  if (windowed && options.requireReliableTimestamp !== false) {
    conditions.push(hasReliableUsageTimestampCondition(alias));
  }
  // WHY: Benchmark sessions arrive through batch import and do not represent operator activity.
  if (!params.include_benchmark) {
    conditions.push(`(${alias}.source IS NULL OR ${alias}.source != 'benchmark')`);
  }

  return {
    conditions,
    values,
    where: conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '',
  };
}

function normalizeUsageFilterValue(value: string | undefined): string | null {
  const normalized = value?.trim().toLowerCase();
  return normalized ? normalized : null;
}

function hasUsageClassificationFilter(params: UsageParams): boolean {
  return Boolean(
    normalizeUsageFilterValue(params.model)
    || normalizeUsageFilterValue(params.provider)
    || normalizeUsageFilterValue(params.tier),
  );
}

function usageClassificationMatches(
  model: string,
  params: UsageParams,
  classification = classifyModelForUsage(model),
): boolean {
  const modelFilter = normalizeUsageFilterValue(params.model);
  const providerFilter = normalizeUsageFilterValue(params.provider);
  const tierFilter = normalizeUsageFilterValue(params.tier);
  if (!modelFilter && !providerFilter && !tierFilter) return true;

  if (
    modelFilter
    && model.toLowerCase() !== modelFilter
    && classification.canonical_model.toLowerCase() !== modelFilter
  ) {
    return false;
  }
  if (providerFilter && classification.provider.toLowerCase() !== providerFilter) {
    return false;
  }
  if (tierFilter && classification.tier.toLowerCase() !== tierFilter) {
    return false;
  }
  return true;
}

function preferUsageProject(...projects: Array<string | null | undefined>): string | null {
  for (const project of projects) {
    const normalized = project?.trim();
    if (normalized && normalized !== 'unknown') {
      return normalized;
    }
  }
  return null;
}

function roundCost(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function roundRate(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function createUsageAccumulator(): UsageAccumulator {
  return {
    cost_usd: 0,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    usage_events: 0,
    sessions: new Set(),
    unknown_model_events: 0,
  };
}

function addUsageRow(acc: UsageAccumulator, row: UsageRow, classification: ModelClassification): void {
  acc.cost_usd += row.cost_usd;
  acc.input_tokens += row.tokens_in;
  acc.output_tokens += row.tokens_out;
  acc.cache_read_tokens += row.cache_read_tokens;
  acc.cache_write_tokens += row.cache_write_tokens;
  acc.usage_events += 1;
  acc.sessions.add(row.session_id);
  if (classification.pricing_status === 'unknown') {
    acc.unknown_model_events += 1;
  }
}

function usageAccumulatorToMetrics(acc: UsageAccumulator): Omit<UsageProjectBreakdown, 'project'> {
  return {
    cost_usd: roundCost(acc.cost_usd),
    input_tokens: acc.input_tokens,
    output_tokens: acc.output_tokens,
    cache_read_tokens: acc.cache_read_tokens,
    cache_write_tokens: acc.cache_write_tokens,
    usage_events: acc.usage_events,
    session_count: acc.sessions.size,
  };
}

function usageAccumulatorToBreakdown(acc: UsageAccumulator): Omit<UsageTierBreakdown, 'provider' | 'tier'> {
  return {
    ...usageAccumulatorToMetrics(acc),
    unknown_model_events: acc.unknown_model_events,
  };
}

function usageRowsToSummaryValues(rows: UsageRow[]): {
  total_cost_usd: number;
  total_input_tokens: number;
  total_output_tokens: number;
  total_cache_read_tokens: number;
  total_cache_write_tokens: number;
  total_usage_events: number;
  total_sessions: number;
  active_days: number;
  earliest: string | null;
  latest: string | null;
  peak_day: { date: string | null; cost_usd: number };
} {
  const sessions = new Set<string>();
  const days = new Map<string, number>();
  let totalCost = 0;
  let totalInput = 0;
  let totalOutput = 0;
  let totalCacheRead = 0;
  let totalCacheWrite = 0;
  let earliest: string | null = null;
  let latest: string | null = null;

  for (const row of rows) {
    totalCost += row.cost_usd;
    totalInput += row.tokens_in;
    totalOutput += row.tokens_out;
    totalCacheRead += row.cache_read_tokens;
    totalCacheWrite += row.cache_write_tokens;
    sessions.add(row.session_id);
    if (row.timestamp) {
      if (!earliest || row.timestamp < earliest) earliest = row.timestamp;
      if (!latest || row.timestamp > latest) latest = row.timestamp;
      const date = localDayOf(row.timestamp) ?? row.timestamp.slice(0, 10);
      days.set(date, (days.get(date) ?? 0) + row.cost_usd);
    }
  }

  const peakDay = [...days.entries()]
    .sort((a, b) => b[1] - a[1] || b[0].localeCompare(a[0]))[0];

  return {
    total_cost_usd: roundCost(totalCost),
    total_input_tokens: totalInput,
    total_output_tokens: totalOutput,
    total_cache_read_tokens: totalCacheRead,
    total_cache_write_tokens: totalCacheWrite,
    total_usage_events: rows.length,
    total_sessions: sessions.size,
    active_days: rows.length > 0 ? days.size : 0,
    earliest,
    latest,
    peak_day: peakDay ? { date: peakDay[0], cost_usd: roundCost(peakDay[1]) } : { date: null, cost_usd: 0 },
  };
}

/** The usage-bearing rows every Usage rollup is computed from. */
/** `extraConditions` narrow the rows further, over alias `e`, binding `extraValues` in order. */
export function usageRowsStatement(
  params: UsageParams = {},
  extraConditions: string[] = [],
  extraValues: unknown[] = [],
  db: Database = getDb(),
  extraColumns: string[] = [],
): { sql: string; values: unknown[] } {
  const filter = buildUsageFilterState(params, 'e', { windowLeads: true });
  const usageWhere = [
    ...filter.conditions,
    usageMetricsCondition('e'),
    excludeOverlappingOtelUsageCondition('e'),
    ...extraConditions,
  ].join(' AND ');
  const timestampExpr = usageTimestampExpr('e');
  const sql = `
    SELECT
      e.session_id as session_id,
      COALESCE(NULLIF(e.source, ''), 'api') as source,
      ${usageProjectExpr('e')} as project,
      ${usageAgentExpr('e')} as agent_type,
      ${usageModelExpr('e')} as model,
      COALESCE(e.cost_usd, 0) as cost_usd,
      COALESCE(e.tokens_in, 0) as tokens_in,
      COALESCE(e.tokens_out, 0) as tokens_out,
      COALESCE(e.cache_read_tokens, 0) as cache_read_tokens,
      COALESCE(e.cache_write_tokens, 0) as cache_write_tokens,
      COALESCE(e.cache_write_1h_tokens, 0) as cache_write_1h_tokens,
      ${eventSpeedExpr(db, 'e')} as speed,
      CASE WHEN e.source = 'import' THEN e.client_timestamp ELSE ${timestampExpr} END as timestamp${extraColumns.map(column => `,
      ${column}`).join('')}
    FROM events e
    WHERE ${usageWhere}
    ORDER BY ${timestampExpr} ASC, e.id ASC
  `;
  return { sql, values: [...filter.values, ...extraValues] };
}

/**
 * Usage-bearing rows for the filter; pass them to several rollups to scan once.
 * Model, provider and tier filters apply here, after the read; `extraConditions`
 * (binding `extraValues`) narrow the read itself.
 */
export function getUsageRows(
  params: UsageParams = {},
  extraConditions: string[] = [],
  extraValues: unknown[] = [],
  db: Database = getDb(),
): UsageRow[] {
  const statement = usageRowsStatement(params, extraConditions, extraValues, db);
  const rows = db.prepare(statement.sql).all(...statement.values) as UsageDbRow[];

  const selected: UsageRow[] = [];
  for (const row of rows) {
    const usageRow = row as UsageRow;
    usageRow.classification = classifyModelForUsage(row.model);
    if (usageClassificationMatches(row.model, params, usageRow.classification)) {
      selected.push(usageRow);
    }
  }
  return selected;
}

/** The cost total, without a model/provider/tier filter (those group by model). */
export function usageCostTotalStatement(params: UsageParams = {}): { sql: string; values: unknown[] } {
  const filter = buildUsageFilterState(params, 'e', { windowLeads: true });
  const usageWhere = [
    ...filter.conditions,
    usageMetricsCondition('e'),
    excludeOverlappingOtelUsageCondition('e'),
  ].join(' AND ');
  return {
    sql: `
      SELECT COALESCE(SUM(e.cost_usd), 0) as cost_usd
      FROM events e
      WHERE ${usageWhere}
    `,
    values: filter.values,
  };
}

function selectUsageCostTotal(params: UsageParams = {}): number {
  const db = getDb();
  if (!hasUsageClassificationFilter(params)) {
    const statement = usageCostTotalStatement(params);
    const row = db.prepare(statement.sql).get(...statement.values) as { cost_usd: number };
    return roundCost(row.cost_usd);
  }

  const filter = buildUsageFilterState(params, 'e', { windowLeads: true });
  const usageWhere = [
    ...filter.conditions,
    usageMetricsCondition('e'),
    excludeOverlappingOtelUsageCondition('e'),
  ].join(' AND ');

  const groups = db.prepare(`
    SELECT
      ${usageModelExpr('e')} as model,
      COALESCE(SUM(e.cost_usd), 0) as cost_usd
    FROM events e
    WHERE ${usageWhere}
    GROUP BY ${usageModelExpr('e')}
  `).all(...filter.values) as Array<{ model: string; cost_usd: number }>;

  return roundCost(groups
    .filter(group => usageClassificationMatches(group.model, params))
    .reduce((total, group) => total + group.cost_usd, 0));
}

function estimateCacheSavings(row: UsageRow): number {
  // WHY: A single flat price would disagree with the original bill for tiered or date-dependent
  // rates.
  const rates = pricingRegistry.effectiveRates(row.model, {
    input: row.tokens_in,
    output: row.tokens_out,
    cacheRead: row.cache_read_tokens,
    cacheWrite: row.cache_write_tokens,
    speed: row.speed,
  }, row.timestamp);
  if (!rates) return 0;
  const cacheWrite1h = Math.min(Math.max(row.cache_write_1h_tokens, 0), row.cache_write_tokens);
  return (
    row.cache_read_tokens * (rates.inputCostPerToken - rates.cacheReadCostPerToken)
    + (row.cache_write_tokens - cacheWrite1h) * (rates.inputCostPerToken - rates.cacheWriteCostPerToken)
    + cacheWrite1h * (rates.inputCostPerToken - (rates.cacheWrite1hCostPerToken ?? rates.cacheWriteCostPerToken))
  );
}

function resolveUsageDateBounds(
  params: UsageParams,
  earliest: string | null,
  latest: string | null,
): { from: string | null; to: string | null } {
  const dayOf = (value: string | null | undefined) => (value ? localDayOf(value) : null);
  const from = dayOf(params.date_from) ?? dayOf(earliest);
  const to = dayOf(params.date_to) ?? dayOf(latest);
  if (!from || !to || from > to) {
    return { from: null, to: null };
  }
  return { from, to };
}

interface UsageCoverageGroup {
  source: string;
  model: string;
  session_id: string;
  event_count: number;
  usage_event_count: number;
  cost_usd: number;
  tokens_in: number;
  tokens_out: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
}

interface UsageMatchingGroup {
  source: string;
  model: string;
  session_id: string;
  event_count: number;
}

interface UsageMatchingAggregate {
  matching_events: number;
  matching_sessions: number;
  source_event_counts: Array<{ source: string; event_count: number }>;
}

function isUsageCoverageGroup(
  group: UsageCoverageGroup | UsageMatchingGroup,
): group is UsageCoverageGroup {
  return 'usage_event_count' in group;
}

/**
 * Grouped in SQL rather than materialized row-by-row: coverage only ever reports
 * counts and sums, so pulling every in-range event into JS (~133k on a 30-day
 * range) to add them up was the single most expensive read on the Usage page.
 *
 * Grouping by (source, model, session_id) — not just source — is what keeps the
 * JS-side classification filter honest: provider/tier params resolve through the
 * pricing registry, which SQL cannot see, so the model has to survive into JS.
 * Carrying session_id keeps COUNT(DISTINCT session) exact across models within a
 * source. The grouped set is a few hundred rows at most.
 */
function selectUsageCoverageGroups(params: UsageParams = {}): UsageCoverageGroup[] {
  const db = getDb();
  const filter = buildUsageFilterState(params, 'e');
  const hasUsage = usageMetricsCondition('e');
  const where = [
    ...filter.conditions,
    excludeOverlappingOtelUsageCondition('e'),
  ].join(' AND ');

  const rows = db.prepare(`
    SELECT
      COALESCE(NULLIF(e.source, ''), 'api') as source,
      ${usageModelExpr('e')} as model,
      e.session_id as session_id,
      COUNT(*) as event_count,
      SUM(CASE WHEN ${hasUsage} THEN 1 ELSE 0 END) as usage_event_count,
      SUM(CASE WHEN ${hasUsage} THEN COALESCE(e.cost_usd, 0) ELSE 0 END) as cost_usd,
      SUM(CASE WHEN ${hasUsage} THEN COALESCE(e.tokens_in, 0) ELSE 0 END) as tokens_in,
      SUM(CASE WHEN ${hasUsage} THEN COALESCE(e.tokens_out, 0) ELSE 0 END) as tokens_out,
      SUM(CASE WHEN ${hasUsage} THEN COALESCE(e.cache_read_tokens, 0) ELSE 0 END) as cache_read_tokens,
      SUM(CASE WHEN ${hasUsage} THEN COALESCE(e.cache_write_tokens, 0) ELSE 0 END) as cache_write_tokens
    FROM events e
    ${where ? `WHERE ${where}` : ''}
    GROUP BY source, model, e.session_id
  `).all(...filter.values) as UsageCoverageGroup[];

  return rows.filter(row => usageClassificationMatches(row.model, params));
}

function selectUsageMatchingGroups(params: UsageParams = {}): UsageMatchingGroup[] {
  const db = getDb();
  const filter = buildUsageFilterState(params, 'e');
  const where = [
    ...filter.conditions,
    excludeOverlappingOtelUsageCondition('e'),
  ].join(' AND ');

  if (!hasUsageClassificationFilter(params)) {
    return db.prepare(`
      SELECT
        COALESCE(NULLIF(e.source, ''), 'api') as source,
        '' as model,
        e.session_id as session_id,
        COUNT(*) as event_count
      FROM events e
      ${where ? `WHERE ${where}` : ''}
      GROUP BY source, e.session_id
    `).all(...filter.values) as UsageMatchingGroup[];
  }

  const rows = db.prepare(`
    SELECT
      COALESCE(NULLIF(e.source, ''), 'api') as source,
      ${usageModelExpr('e')} as model,
      e.session_id as session_id,
      COUNT(*) as event_count
    FROM events e
    ${where ? `WHERE ${where}` : ''}
    GROUP BY source, model, e.session_id
  `).all(...filter.values) as UsageMatchingGroup[];

  return rows.filter(row => usageClassificationMatches(row.model, params));
}

/**
 * The overview already owns the usage-bearing rows, so its coverage query only
 * needs the broader matching-event denominator. For the common path without a
 * registry-backed model/provider/tier filter, count the denominator directly
 * from the all-event covering index instead of grouping every session in SQL
 * and reconstructing the same totals in JavaScript.
 *
 * Reconciliation is intentionally split out: only metric-bearing OTEL rows
 * can overlap an authoritative import row. Counting the broad population
 * without that correlated EXISTS lets SQLite stay index-only, then the small
 * overlap set is subtracted exactly. A session disappears only when every
 * matching row was excluded, which the bounded survivor EXISTS preserves.
 */
function selectUsageMatchingAggregate(params: UsageParams = {}): UsageMatchingAggregate {
  const db = getDb();
  const baseFilter = buildUsageFilterState(params, 'e');
  const baseWhere = baseFilter.conditions.join(' AND ');
  const sourceExpr = `COALESCE(NULLIF(e.source, ''), 'api')`;

  const totals = db.prepare(`
    SELECT
      COUNT(*) as matching_events,
      COUNT(DISTINCT e.session_id) as matching_sessions
    FROM events e
    ${baseWhere ? `WHERE ${baseWhere}` : ''}
  `).get(...baseFilter.values) as { matching_events: number; matching_sessions: number };

  const sourceEventCounts = db.prepare(`
    SELECT
      ${sourceExpr} as source,
      COUNT(*) as event_count
    FROM events e
    ${baseWhere ? `WHERE ${baseWhere}` : ''}
    GROUP BY ${sourceExpr}
  `).all(...baseFilter.values) as Array<{ source: string; event_count: number }>;

  const excludedFilter = buildUsageFilterState(params, 'e');
  const survivorFilter = buildUsageFilterState(params, 'survivor');
  const excludedWhere = [
    ...excludedFilter.conditions,
    // WHY: SQLite needs the partial-index predicate in the query even when source=otel already
    // implies it.
    `(e.source IS NULL OR e.source != 'benchmark')`,
    `e.source = 'otel'`,
    usageMetricsCondition('e'),
    overlappingOtelUsageCondition('e'),
  ].join(' AND ');
  const survivorWhere = [
    `survivor.session_id = excluded.session_id`,
    ...survivorFilter.conditions,
    excludeOverlappingOtelUsageCondition('survivor'),
  ].join(' AND ');

  const excluded = db.prepare(`
    WITH excluded AS MATERIALIZED (
      SELECT e.session_id, COUNT(*) as event_count
      FROM events e INDEXED BY idx_events_usage_covering
      WHERE ${excludedWhere}
      GROUP BY e.session_id
    )
    SELECT
      COALESCE(SUM(excluded.event_count), 0) as excluded_events,
      COALESCE(SUM(CASE WHEN EXISTS (
        SELECT 1
        FROM events survivor
        WHERE ${survivorWhere}
        LIMIT 1
      ) THEN 0 ELSE 1 END), 0) as vanished_sessions
    FROM excluded
  `).get(
    ...excludedFilter.values,
    ...survivorFilter.values,
  ) as { excluded_events: number; vanished_sessions: number };

  return {
    matching_events: Math.max(0, totals.matching_events - excluded.excluded_events),
    matching_sessions: Math.max(0, totals.matching_sessions - excluded.vanished_sessions),
    source_event_counts: sourceEventCounts
      .map(row => row.source === 'otel'
        ? { ...row, event_count: Math.max(0, row.event_count - excluded.excluded_events) }
        : row)
      .filter(row => row.event_count > 0),
  };
}

function usageRowsToCoverageGroups(usageRows: UsageRow[]): UsageCoverageGroup[] {
  const groups = new Map<string, UsageCoverageGroup>();
  for (const row of usageRows) {
    const key = `${row.source}\0${row.model}\0${row.session_id}`;
    const group = groups.get(key) ?? {
      source: row.source,
      model: row.model,
      session_id: row.session_id,
      event_count: 0,
      usage_event_count: 0,
      cost_usd: 0,
      tokens_in: 0,
      tokens_out: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
    };
    group.usage_event_count += 1;
    group.cost_usd += row.cost_usd;
    group.tokens_in += row.tokens_in;
    group.tokens_out += row.tokens_out;
    group.cache_read_tokens += row.cache_read_tokens;
    group.cache_write_tokens += row.cache_write_tokens;
    groups.set(key, group);
  }

  const compareBinary = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  return [...groups.values()].sort((a, b) => (
    compareBinary(a.source, b.source)
    || compareBinary(a.model, b.model)
    || compareBinary(a.session_id, b.session_id)
  ));
}

export function getUsageCoverage(params: UsageParams = {}, usageRows?: UsageRow[]): UsageCoverage {
  const matchingAggregate = usageRows && !hasUsageClassificationFilter(params)
    ? selectUsageMatchingAggregate(params)
    : null;
  const groups = matchingAggregate
    ? []
    : usageRows
      ? selectUsageMatchingGroups(params)
      : selectUsageCoverageGroups(params);

  const matchingSessions = new Set<string>();
  const usageSessions = new Set<string>();
  const sources = new Map<string, UsageSourceBreakdown & { usageSessionIds: Set<string> }>();

  let matchingEvents = matchingAggregate?.matching_events ?? 0;
  let usageEvents = 0;

  if (matchingAggregate) {
    for (const row of matchingAggregate.source_event_counts) {
      sources.set(row.source, {
        source: row.source,
        event_count: row.event_count,
        usage_event_count: 0,
        session_count: 0,
        cost_usd: 0,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        usageSessionIds: new Set<string>(),
      });
    }
  }

  for (const group of groups) {
    matchingEvents += group.event_count;
    matchingSessions.add(group.session_id);

    const existing = sources.get(group.source) ?? {
      source: group.source,
      event_count: 0,
      usage_event_count: 0,
      session_count: 0,
      cost_usd: 0,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      usageSessionIds: new Set<string>(),
    };
    existing.event_count += group.event_count;
    if (isUsageCoverageGroup(group)) {
      usageEvents += group.usage_event_count;
      existing.usage_event_count += group.usage_event_count;
      existing.cost_usd += group.cost_usd;
      existing.input_tokens += group.tokens_in;
      existing.output_tokens += group.tokens_out;
      existing.cache_read_tokens += group.cache_read_tokens;
      existing.cache_write_tokens += group.cache_write_tokens;
      if (group.usage_event_count > 0) {
        usageSessions.add(group.session_id);
        existing.usageSessionIds.add(group.session_id);
      }
    }
    sources.set(group.source, existing);
  }

  if (usageRows) {
    for (const group of usageRowsToCoverageGroups(usageRows)) {
      usageEvents += group.usage_event_count;
      usageSessions.add(group.session_id);
      const existing = sources.get(group.source) ?? {
        source: group.source,
        event_count: 0,
        usage_event_count: 0,
        session_count: 0,
        cost_usd: 0,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        usageSessionIds: new Set<string>(),
      };
      existing.usage_event_count += group.usage_event_count;
      existing.cost_usd += group.cost_usd;
      existing.input_tokens += group.tokens_in;
      existing.output_tokens += group.tokens_out;
      existing.cache_read_tokens += group.cache_read_tokens;
      existing.cache_write_tokens += group.cache_write_tokens;
      existing.usageSessionIds.add(group.session_id);
      sources.set(group.source, existing);
    }
  }

  const sourceBreakdown = [...sources.values()]
    .map(({ usageSessionIds, ...row }) => ({
      ...row,
      session_count: usageSessionIds.size,
      cost_usd: roundCost(row.cost_usd),
    }))
    .sort((a, b) => a.source.localeCompare(b.source));

  return {
    metric_scope: 'event_usage',
    matching_events: matchingEvents,
    usage_events: usageEvents,
    missing_usage_events: Math.max(0, matchingEvents - usageEvents),
    matching_sessions: matchingAggregate?.matching_sessions ?? matchingSessions.size,
    usage_sessions: usageSessions.size,
    sources_with_usage: sourceBreakdown.filter(row => row.usage_event_count > 0).length,
    source_breakdown: sourceBreakdown,
    note: 'Usage is derived from ingested events with cost or token data. Sessions without usage-bearing events are excluded from totals but still reflected in coverage.',
  };
}

export function getUsageSummary(
  params: UsageParams = {},
  usageRows: UsageRow[] = getUsageRows(params),
  sharedCoverage?: UsageCoverage,
): UsageSummary {
  const row = usageRowsToSummaryValues(usageRows);
  const spanDays = usageRows.length > 0 ? rangeSpanDays(params, row.earliest, row.latest) : 0;
  const safeSessions = Math.max(row.total_sessions, 1);
  const cacheHitDenominator = row.total_input_tokens + row.total_cache_read_tokens + row.total_cache_write_tokens;
  let estimatedCacheSavingsUsd = 0;
  let pricingKnownEvents = 0;
  let pricingUnknownEvents = 0;
  let unknownModelEvents = 0;

  for (const usageRow of usageRows) {
    const classification = usageRow.classification;
    if (classification.known) {
      pricingKnownEvents += 1;
    } else {
      pricingUnknownEvents += 1;
    }
    if (classification.pricing_status === 'unknown') {
      unknownModelEvents += 1;
    }
    estimatedCacheSavingsUsd += estimateCacheSavings(usageRow);
  }

  const priorRange = priorUsageRange(params);
  const priorTotalCostUsd = priorRange
    ? selectUsageCostTotal({ ...params, date_from: priorRange.from, date_to: priorRange.to })
    : 0;
  const costDeltaPct = priorTotalCostUsd > 0
    ? roundMetric(((row.total_cost_usd - priorTotalCostUsd) / priorTotalCostUsd) * 100)
    : 0;

  return {
    total_cost_usd: row.total_cost_usd,
    total_input_tokens: row.total_input_tokens,
    total_output_tokens: row.total_output_tokens,
    total_cache_read_tokens: row.total_cache_read_tokens,
    total_cache_write_tokens: row.total_cache_write_tokens,
    total_usage_events: row.total_usage_events,
    total_sessions: row.total_sessions,
    active_days: row.total_usage_events > 0 ? row.active_days : 0,
    span_days: spanDays,
    average_cost_per_active_day: row.active_days > 0 ? roundMetric(row.total_cost_usd / row.active_days) : 0,
    average_cost_per_session: row.total_sessions > 0 ? roundMetric(row.total_cost_usd / safeSessions) : 0,
    cache_hit_rate: cacheHitDenominator > 0 ? roundRate(row.total_cache_read_tokens / cacheHitDenominator) : 0,
    estimated_cache_savings_usd: roundCost(estimatedCacheSavingsUsd),
    pricing_known_events: pricingKnownEvents,
    pricing_unknown_events: pricingUnknownEvents,
    unknown_model_events: unknownModelEvents,
    prior_total_cost_usd: priorTotalCostUsd,
    cost_delta_pct: costDeltaPct,
    peak_day: row.peak_day,
    coverage: sharedCoverage ?? getUsageCoverage(params, usageRows),
  };
}

export function getUsageDaily(
  params: UsageParams = {},
  usageRows: UsageRow[] = getUsageRows(params),
): UsageDailyPoint[] {
  const days = new Map<string, UsageAccumulator>();
  for (const row of usageRows) {
    if (!row.timestamp) continue;
    const date = localDayOf(row.timestamp) ?? row.timestamp.slice(0, 10);
    const acc = days.get(date) ?? createUsageAccumulator();
    addUsageRow(acc, row, row.classification);
    days.set(date, acc);
  }

  const rows = [...days.entries()]
    .map(([date, acc]) => ({
      date,
      ...usageAccumulatorToMetrics(acc),
    }))
    .sort((a, b) => a.date.localeCompare(b.date));

  const bounds = resolveUsageDateBounds(
    params,
    rows[0]?.date ?? null,
    rows.length > 0 ? rows[rows.length - 1]?.date ?? null : null,
  );
  if (!bounds.from || !bounds.to) {
    return rows;
  }

  const byDate = new Map(rows.map(row => [row.date, row]));
  return enumerateDateRange(bounds.from, bounds.to).map(date => byDate.get(date) ?? {
    date,
    cost_usd: 0,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    usage_events: 0,
    session_count: 0,
  });
}

export function getUsageProjects(
  params: UsageParams = {},
  usageRows: UsageRow[] = getUsageRows(params),
): UsageProjectBreakdown[] {
  const projects = new Map<string, UsageAccumulator>();
  for (const row of usageRows) {
    const acc = projects.get(row.project) ?? createUsageAccumulator();
    addUsageRow(acc, row, row.classification);
    projects.set(row.project, acc);
  }

  return [...projects.entries()]
    .map(([project, acc]) => ({
      project,
      ...usageAccumulatorToMetrics(acc),
    }))
    .sort((a, b) => b.cost_usd - a.cost_usd || b.input_tokens - a.input_tokens || a.project.localeCompare(b.project));
}

function toUsageModelBreakdown(model: string, acc: UsageAccumulator): UsageModelBreakdown {
  const classification = classifyModelForUsage(model);
  return {
    model,
    ...usageAccumulatorToMetrics(acc),
    canonical_model: classification.canonical_model,
    provider: classification.provider,
    family: classification.family,
    tier: classification.tier,
    known: classification.known,
    deprecated: classification.deprecated,
    pricing_status: classification.pricing_status,
  };
}

function compareUsageModelBreakdown(a: UsageModelBreakdown, b: UsageModelBreakdown): number {
  return b.cost_usd - a.cost_usd || b.input_tokens - a.input_tokens || a.model.localeCompare(b.model);
}

export function getUsageModels(
  params: UsageParams = {},
  usageRows: UsageRow[] = getUsageRows(params),
): UsageModelBreakdown[] {
  const models = new Map<string, UsageAccumulator>();
  for (const usageRow of usageRows) {
    const acc = models.get(usageRow.model) ?? createUsageAccumulator();
    addUsageRow(acc, usageRow, usageRow.classification);
    models.set(usageRow.model, acc);
  }

  return [...models.entries()]
    .map(([model, acc]) => toUsageModelBreakdown(model, acc))
    .sort(compareUsageModelBreakdown);
}

export function getUsageModelsDaily(
  params: UsageParams = {},
  usageRows: UsageRow[] = getUsageRows(params),
): UsageModelDailyPoint[] {
  const days = new Map<string, Map<string, UsageAccumulator>>();
  for (const row of usageRows) {
    if (!row.timestamp) continue;
    const date = localDayOf(row.timestamp) ?? row.timestamp.slice(0, 10);
    const models = days.get(date) ?? new Map<string, UsageAccumulator>();
    const acc = models.get(row.model) ?? createUsageAccumulator();
    addUsageRow(acc, row, row.classification);
    models.set(row.model, acc);
    days.set(date, models);
  }

  const points = [...days.entries()]
    .map(([date, models]) => ({
      date,
      models: [...models.entries()]
        .map(([model, acc]) => toUsageModelBreakdown(model, acc))
        .sort(compareUsageModelBreakdown),
    }))
    .sort((a, b) => a.date.localeCompare(b.date));

  const bounds = resolveUsageDateBounds(
    params,
    points[0]?.date ?? null,
    points.length > 0 ? points[points.length - 1]?.date ?? null : null,
  );
  if (!bounds.from || !bounds.to) {
    return points;
  }

  const byDate = new Map(points.map(point => [point.date, point]));
  return enumerateDateRange(bounds.from, bounds.to).map(date => byDate.get(date) ?? { date, models: [] });
}

export function getUsageTiers(
  params: UsageParams = {},
  usageRows: UsageRow[] = getUsageRows(params),
): UsageTierBreakdown[] {
  const tiers = new Map<string, { provider: string; tier: string; acc: UsageAccumulator }>();

  for (const row of usageRows) {
    const classification = row.classification;
    const provider = classification.provider;
    const tier = classification.tier;
    const key = `${provider}\0${tier}`;
    const existing = tiers.get(key) ?? { provider, tier, acc: createUsageAccumulator() };
    addUsageRow(existing.acc, row, classification);
    tiers.set(key, existing);
  }

  return [...tiers.values()]
    .map(({ provider, tier, acc }) => ({
      provider,
      tier,
      ...usageAccumulatorToBreakdown(acc),
    }))
    .sort((a, b) => (
      b.cost_usd - a.cost_usd
      || b.input_tokens - a.input_tokens
      || a.provider.localeCompare(b.provider)
      || a.tier.localeCompare(b.tier)
    ));
}

export function getUsageAgents(
  params: UsageParams = {},
  usageRows: UsageRow[] = getUsageRows(params),
): UsageAgentBreakdown[] {
  const agents = new Map<string, UsageAccumulator>();
  for (const row of usageRows) {
    const acc = agents.get(row.agent_type) ?? createUsageAccumulator();
    addUsageRow(acc, row, row.classification);
    agents.set(row.agent_type, acc);
  }

  return [...agents.entries()]
    .map(([agent, acc]) => ({
      agent,
      ...usageAccumulatorToMetrics(acc),
    }))
    .sort((a, b) => b.cost_usd - a.cost_usd || b.input_tokens - a.input_tokens || a.agent.localeCompare(b.agent));
}

/** Every event (not only usage-bearing ones) of the given sessions inside the filter. */
export function usageSessionEventCountStatement(ids: string[], params: UsageParams = {}): { sql: string; values: unknown[] } {
  // WHY: idx_events_session_window omits client_timestamp to stay covering; ids come from dated usageRows.
  const filter = buildUsageFilterState(params, 'e', { requireReliableTimestamp: false });
  const where = [
    `e.session_id IN (${ids.map(() => '?').join(', ')})`,
    ...filter.conditions,
  ].join(' AND ');
  return {
    sql: `
      SELECT e.session_id as id, COUNT(*) as event_count
      FROM events e
      WHERE ${where}
      GROUP BY e.session_id
    `,
    values: [...ids, ...filter.values],
  };
}

export function getUsageTopSessions(
  params: UsageParams = {},
  usageRows: UsageRow[] = getUsageRows(params),
): UsageTopSessionRow[] {
  const db = getDb();
  const limit = Math.min(Math.max(params.limit ?? 10, 1), 50);
  const sessions = new Map<string, {
    id: string;
    project: string | null;
    agent: string;
    first_activity_at: string | null;
    last_activity_at: string | null;
    acc: UsageAccumulator;
    models: Map<string, { model: string; cost_usd: number; input_tokens: number; classification: ModelClassification }>;
    tiers: Map<string, { provider: string; tier: string; cost_usd: number; usage_events: number }>;
    unknown_model_events: number;
  }>();

  for (const usageRow of usageRows) {
    const classification = usageRow.classification;
    const entry = sessions.get(usageRow.session_id) ?? {
      id: usageRow.session_id,
      project: preferUsageProject(usageRow.project),
      agent: usageRow.agent_type,
      first_activity_at: usageRow.timestamp,
      last_activity_at: usageRow.timestamp,
      acc: createUsageAccumulator(),
      models: new Map(),
      tiers: new Map(),
      unknown_model_events: 0,
    };
    addUsageRow(entry.acc, usageRow, classification);
    entry.project = preferUsageProject(entry.project, usageRow.project);
    entry.agent = usageRow.agent_type;
    if (usageRow.timestamp) {
      if (!entry.first_activity_at || usageRow.timestamp < entry.first_activity_at) {
        entry.first_activity_at = usageRow.timestamp;
      }
      if (!entry.last_activity_at || usageRow.timestamp > entry.last_activity_at) {
        entry.last_activity_at = usageRow.timestamp;
      }
    }

    const modelKey = classification.canonical_model;
    const modelEntry = entry.models.get(modelKey) ?? {
      model: usageRow.model,
      cost_usd: 0,
      input_tokens: 0,
      classification,
    };
    modelEntry.cost_usd += usageRow.cost_usd;
    modelEntry.input_tokens += usageRow.tokens_in;
    entry.models.set(modelKey, modelEntry);

    const tierKey = `${classification.provider}\0${classification.tier}`;
    const tierEntry = entry.tiers.get(tierKey) ?? {
      provider: classification.provider,
      tier: classification.tier,
      cost_usd: 0,
      usage_events: 0,
    };
    tierEntry.cost_usd += usageRow.cost_usd;
    tierEntry.usage_events += 1;
    entry.tiers.set(tierKey, tierEntry);

    if (classification.pricing_status === 'unknown') {
      entry.unknown_model_events += 1;
    }
    sessions.set(usageRow.session_id, entry);
  }

  const entries = [...sessions.values()]
    .sort((a, b) => (
      b.acc.cost_usd - a.acc.cost_usd
      || (b.last_activity_at ?? '').localeCompare(a.last_activity_at ?? '')
      || b.id.localeCompare(a.id)
    ))
    .slice(0, limit);

  if (entries.length === 0) return [];

  const ids = entries.map(entry => entry.id);
  const placeholders = ids.map(() => '?').join(', ');
  const browsingRows = db.prepare(`
    SELECT id, project, agent, started_at, ended_at, message_count, user_message_count, fidelity
    FROM browsing_sessions
    WHERE id IN (${placeholders})
  `).all(...ids) as Array<{
    id: string;
    project: string | null;
    agent: string | null;
    started_at: string | null;
    ended_at: string | null;
    message_count: number | null;
    user_message_count: number | null;
    fidelity: string | null;
  }>;
  const browsingById = new Map(browsingRows.map(row => [row.id, row]));

  const sessionRows = db.prepare(`
    SELECT id, project, agent_type, started_at, ended_at
    FROM sessions
    WHERE id IN (${placeholders})
  `).all(...ids) as Array<{
    id: string;
    project: string | null;
    agent_type: string | null;
    started_at: string | null;
    ended_at: string | null;
  }>;
  const sessionsById = new Map(sessionRows.map(row => [row.id, row]));

  const titles = lookupSessionTitles(ids);

  const eventCount = usageSessionEventCountStatement(ids, params);
  const eventCountRows = db.prepare(eventCount.sql).all(...eventCount.values) as Array<{ id: string; event_count: number }>;
  const eventCountsById = new Map(eventCountRows.map(row => [row.id, row.event_count]));

  return entries
    .map(entry => {
      const browsing = browsingById.get(entry.id);
      const session = sessionsById.get(entry.id);
      const primary = [...entry.models.values()].sort((a, b) => (
        b.cost_usd - a.cost_usd
        || b.input_tokens - a.input_tokens
        || a.model.localeCompare(b.model)
      ))[0];
      const tierCosts = [...entry.tiers.values()]
        .map(tier => ({
          ...tier,
          cost_usd: roundCost(tier.cost_usd),
        }))
        .sort((a, b) => (
          b.cost_usd - a.cost_usd
          || a.provider.localeCompare(b.provider)
          || a.tier.localeCompare(b.tier)
        ));

      return {
        id: entry.id,
        project: preferUsageProject(entry.project, browsing?.project, session?.project),
        agent: entry.agent ?? session?.agent_type ?? browsing?.agent ?? 'unknown',
        title: titles.get(entry.id)?.title ?? null,
        first_message: titles.get(entry.id)?.first_message ?? null,
        started_at: browsing?.started_at ?? session?.started_at ?? entry.first_activity_at,
        ended_at: browsing?.ended_at ?? session?.ended_at ?? entry.last_activity_at,
        last_activity_at: entry.last_activity_at,
        message_count: browsing?.message_count ?? null,
        user_message_count: browsing?.user_message_count ?? null,
        fidelity: browsing?.fidelity ?? null,
        cost_usd: roundCost(entry.acc.cost_usd),
        input_tokens: entry.acc.input_tokens,
        output_tokens: entry.acc.output_tokens,
        cache_read_tokens: entry.acc.cache_read_tokens,
        cache_write_tokens: entry.acc.cache_write_tokens,
        event_count: eventCountsById.get(entry.id) ?? 0,
        usage_events: entry.acc.usage_events,
        primary_model: primary?.model ?? 'unknown',
        primary_tier: primary?.classification.tier ?? 'unknown',
        primary_provider: primary?.classification.provider ?? 'unknown',
        model_count: entry.models.size,
        tier_costs: tierCosts,
        unknown_model_events: entry.unknown_model_events,
        browsing_session_available: Boolean(browsing),
      };
    });
}

/**
 * Options for the five Usage filter dropdowns.
 *
 * These were five separate calls to the full rollup endpoints (projects/agents/
 * models/tiers x2) — each scanning every usage row and pricing-classifying it —
 * purely to read off a list of distinct values. The distinct (project, agent,
 * model) tuples number in the low hundreds even across a year, so one DISTINCT
 * query answers all five.
 *
 * Each list omits its own filter (selecting a model must not collapse the model
 * dropdown to that one model) but honors the other four, which is why the facets
 * are derived per-key rather than shared. Provider and tier are pure functions of
 * the model via the pricing registry, so they need no extra query.
 */
export function getUsageFacets(params: UsageParams = {}): UsageFacets {
  const db = getDb();
  const filter = buildUsageFilterState(
    { date_from: params.date_from, date_to: params.date_to, include_benchmark: params.include_benchmark },
    'e',
  );
  const where = [
    ...filter.conditions,
    usageMetricsCondition('e'),
    excludeOverlappingOtelUsageCondition('e'),
  ].join(' AND ');

  const rows = db.prepare(`
    SELECT DISTINCT
      ${usageProjectExpr('e')} as project,
      ${usageAgentExpr('e')} as agent,
      ${usageModelExpr('e')} as model
    FROM events e
    WHERE ${where}
  `).all(...filter.values) as Array<{ project: string; agent: string; model: string }>;

  const collect = (
    exclude: 'project' | 'agent' | 'model' | 'provider' | 'tier',
    pick: (row: { project: string; agent: string; model: string }) => string,
  ): string[] => {
    const scoped: UsageParams = { ...params };
    delete scoped[exclude];
    delete scoped.date_from;
    delete scoped.date_to;

    const values = new Set<string>();
    for (const row of rows) {
      if (scoped.project && row.project !== scoped.project) continue;
      if (scoped.agent && row.agent !== scoped.agent) continue;
      if (!usageClassificationMatches(row.model, scoped)) continue;
      const value = pick(row);
      if (value) values.add(value);
    }
    return [...values].sort((a, b) => a.localeCompare(b));
  };

  return {
    projects: collect('project', row => row.project),
    agents: collect('agent', row => row.agent),
    models: collect('model', row => row.model),
    providers: collect('provider', row => classifyModelForUsage(row.model).provider),
    tiers: collect('tier', row => classifyModelForUsage(row.model).tier),
  };
}

/**
 * Every panel on the Usage page is a different rollup of the same rows, and each
 * response carried an identical `coverage` block. Fetching them as eight requests
 * meant eight scans plus eight identical coverage computations — and because
 * better-sqlite3 is synchronous, the "parallel" requests just serialized. One
 * scan, one coverage, all rollups.
 */
export function getUsageOverview(params: UsageParams = {}): UsageOverview {
  const db = getDb();
  return db.transaction(() => {
    const usageRows = getUsageRows(params);
    const coverage = getUsageCoverage(params, usageRows);

    return {
      summary: getUsageSummary(params, usageRows, coverage),
      daily: getUsageDaily(params, usageRows),
      projects: getUsageProjects(params, usageRows),
      models: getUsageModels(params, usageRows),
      models_daily: getUsageModelsDaily(params, usageRows),
      tiers: getUsageTiers(params, usageRows),
      agents: getUsageAgents(params, usageRows),
      top_sessions: getUsageTopSessions(params, usageRows),
      prior_costs: getUsagePriorCosts(params),
      coverage,
    };
  })();
}

/** The equal-length period just before the range, as Usage compares against it. */
function priorUsageRange(params: UsageParams): { from: string; to: string } | null {
  if (!params.date_from || !params.date_to || params.date_from > params.date_to) return null;
  const rangeDays = inclusiveDateSpanDays(params.date_from, params.date_to);
  const to = addDaysToDateString(params.date_from, -1);
  const from = to ? addDaysToDateString(to, -(rangeDays - 1)) : null;
  return from && to ? { from, to } : null;
}

/** Each breakdown's cost in the period before, by the same rollups as the range. */
function getUsagePriorCosts(params: UsageParams = {}): UsagePriorCosts {
  const range = priorUsageRange(params);
  if (!range) return { range: null, projects: {}, models: {}, tiers: {}, agents: {} };
  const prior = { ...params, date_from: range.from, date_to: range.to };
  const rows = getUsageRows(prior);
  const costs = <T extends { cost_usd: number }>(breakdown: T[], key: (row: T) => string) =>
    Object.fromEntries(breakdown.map(row => [key(row), row.cost_usd]));
  return {
    range,
    projects: costs(getUsageProjects(prior, rows), row => row.project),
    models: costs(getUsageModels(prior, rows), row => row.model),
    tiers: costs(getUsageTiers(prior, rows), row => `${row.provider}/${row.tier}`),
    agents: costs(getUsageAgents(prior, rows), row => row.agent),
  };
}

function parseInsightRow(row: InsightDbRow): InsightRow {
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    prompt: row.prompt,
    content: row.content,
    date_from: row.date_from,
    date_to: row.date_to,
    project: row.project,
    agent: row.agent,
    provider: row.provider,
    model: row.model,
    analytics_summary: JSON.parse(row.analytics_summary_json) as InsightRow['analytics_summary'],
    analytics_coverage: JSON.parse(row.analytics_coverage_json) as InsightRow['analytics_coverage'],
    usage_summary: JSON.parse(row.usage_summary_json) as InsightRow['usage_summary'],
    usage_coverage: JSON.parse(row.usage_coverage_json) as InsightRow['usage_coverage'],
    input_snapshot: JSON.parse(row.input_json) as InsightInputSnapshot,
    created_at: row.created_at,
  };
}

function buildInsightsFilterState(params: InsightsListParams = {}): {
  conditions: string[];
  values: unknown[];
  where: string;
} {
  const conditions: string[] = [];
  const values: unknown[] = [];

  if (params.kind) {
    conditions.push('kind = ?');
    values.push(params.kind);
  }
  if (params.project) {
    conditions.push('project = ?');
    values.push(params.project);
  }
  if (params.agent) {
    conditions.push('agent = ?');
    values.push(params.agent);
  }
  if (params.date_from) {
    conditions.push('date_to >= ?');
    values.push(params.date_from);
  }
  if (params.date_to) {
    conditions.push('date_from <= ?');
    values.push(params.date_to);
  }

  return {
    conditions,
    values,
    where: conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '',
  };
}

export function listInsights(params: InsightsListParams = {}): InsightRow[] {
  const db = getDb();
  const filter = buildInsightsFilterState(params);
  const limit = Math.min(Math.max(params.limit ?? 50, 1), 200);

  return (db.prepare(`
    SELECT *
    FROM insights
    ${filter.where}
    ORDER BY created_at DESC, id DESC
    LIMIT ?
  `).all(...filter.values, limit) as InsightDbRow[]).map(parseInsightRow);
}

export function getInsight(id: number): InsightRow | undefined {
  const db = getDb();
  const row = db.prepare('SELECT * FROM insights WHERE id = ?').get(id) as InsightDbRow | undefined;
  return row ? parseInsightRow(row) : undefined;
}

export function createInsight(input: {
  kind: GenerateInsightParams['kind'];
  title: string;
  prompt: string | null;
  content: string;
  date_from: string;
  date_to: string;
  project: string | null;
  agent: string | null;
  provider: string;
  model: string;
  analytics_summary: InsightRow['analytics_summary'];
  analytics_coverage: InsightRow['analytics_coverage'];
  usage_summary: InsightRow['usage_summary'];
  usage_coverage: InsightRow['usage_coverage'];
  input_snapshot: InsightInputSnapshot;
}): InsightRow {
  const db = getDb();

  const result = db.prepare(`
    INSERT INTO insights (
      kind,
      title,
      prompt,
      content,
      date_from,
      date_to,
      project,
      agent,
      provider,
      model,
      analytics_summary_json,
      analytics_coverage_json,
      usage_summary_json,
      usage_coverage_json,
      input_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    input.kind,
    input.title,
    input.prompt,
    input.content,
    input.date_from,
    input.date_to,
    input.project,
    input.agent,
    input.provider,
    input.model,
    JSON.stringify(input.analytics_summary),
    JSON.stringify(input.analytics_coverage),
    JSON.stringify(input.usage_summary),
    JSON.stringify(input.usage_coverage),
    JSON.stringify(input.input_snapshot),
  );

  const created = getInsight(Number(result.lastInsertRowid));
  if (!created) {
    throw new Error('Failed to load created insight');
  }
  return created;
}

export function deleteInsight(id: number): boolean {
  const db = getDb();
  const result = db.prepare('DELETE FROM insights WHERE id = ?').run(id);
  return result.changes > 0;
}

export function getDistinctProjects(): string[] {
  const db = getDb();
  const rows = db.prepare(
    'SELECT DISTINCT project FROM browsing_sessions WHERE project IS NOT NULL ORDER BY project'
  ).all() as Array<{ project: string }>;
  return rows.map(r => r.project);
}

export function getDistinctAgents(): string[] {
  const db = getDb();
  const rows = db.prepare(
    'SELECT DISTINCT agent FROM browsing_sessions ORDER BY agent'
  ).all() as Array<{ agent: string }>;
  return rows.map(r => r.agent);
}


/** Mean-score floor below which an arm is treated as not really engaging the task. */
const BENCH_ENGAGE_FLOOR = 0.5;

interface BenchCell {
  study: string | null;
  cost_usd: number | null;
  cache_read_tokens: number | null;
  duration_ms: number | null;
  client_timestamp: string | null;
  project: string | null;
  m: Record<string, unknown>;
}

function parseBenchMeta(metadata: string | null): Record<string, unknown> {
  if (!metadata) return {};
  try {
    const v: unknown = JSON.parse(metadata);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function benchCostBasis(cells: BenchCell[]): BenchmarkCostBasis {
  if (cells.some(c => c.cost_usd == null)) return 'unpriced';
  return cells.every(c => Boolean(c.m.cost_source)) ? 'captured' : 'derived';
}

function firstString(cells: BenchCell[], key: string): string | null {
  const hit = cells.map(c => c.m[key]).find(v => typeof v === 'string' && v.length > 0);
  return (hit as string) ?? null;
}

// WHY: Averaging evidence grades would conceal the weakest cell used to compare an arm.
const GRADE_WEAKNESS: Record<string, number> = {
  vendor_reported: 0,
  proxy_measured: 1,
  estimated: 2,
  usage_unavailable: 3,
};

function weakestEvidenceGrade(cells: BenchCell[]): string | null {
  let worst: string | null = null;
  let worstRank = -1;
  for (const c of cells) {
    const g = c.m.usage_evidence_grade;
    if (typeof g !== 'string' || !g) continue;
    const rank = GRADE_WEAKNESS[g] ?? 2;
    if (rank > worstRank) { worstRank = rank; worst = g; }
  }
  return worst;
}

/**
 * Aggregate per-cell ranking eligibility into an arm-level tri-state, mirroring
 * openbench (never re-deriving): any explicitly-excluded cell makes the arm
 * ineligible (false); an arm whose cells are *all* explicitly eligible is true;
 * anything else — legacy rows or omitted fields — stays unknown (null) rather
 * than fabricating an upstream approval.
 */
function aggregateRankingEligible(cells: BenchCell[]): boolean | null {
  if (cells.some(c => c.m.usage_ranking_eligible === false)) return false;
  if (cells.length > 0 && cells.every(c => c.m.usage_ranking_eligible === true)) return true;
  return null;
}

export function getBenchmarkStudies(): BenchmarkStudySummary[] {
  const db = getDb();
  const rows = db.prepare(`
    SELECT study_id, study, cost_usd, cache_read_tokens, duration_ms, client_timestamp, project, metadata
    FROM events WHERE source = 'benchmark' AND study_id IS NOT NULL
  `).all() as Array<{ study_id: string; study: string | null; cost_usd: number | null; cache_read_tokens: number | null; duration_ms: number | null; client_timestamp: string | null; project: string | null; metadata: string | null }>;

  const byStudy = new Map<string, BenchCell[]>();
  for (const r of rows) {
    const cell: BenchCell = { study: r.study, cost_usd: r.cost_usd, cache_read_tokens: r.cache_read_tokens, duration_ms: r.duration_ms, client_timestamp: r.client_timestamp, project: r.project, m: parseBenchMeta(r.metadata) };
    const arr = byStudy.get(r.study_id) ?? [];
    arr.push(cell);
    byStudy.set(r.study_id, arr);
  }

  const out: BenchmarkStudySummary[] = [];
  for (const [study_id, cells] of byStudy) {
    const arms = new Set(cells.map(c => `${String(c.m.canonical_model ?? '')}${String(c.m.reasoning_effort ?? '')}`));
    const stamps = cells.map(c => c.client_timestamp).filter((s): s is string => Boolean(s)).sort();
    const anyUnpriced = cells.some(c => c.cost_usd == null);
    out.push({
      study_id,
      study: cells.find(c => c.study)?.study ?? study_id,
      suite: firstString(cells, 'suite'),
      arm_count: arms.size,
      cell_count: cells.length,
      tasks: [...new Set(cells.map(c => c.project).filter((t): t is string => Boolean(t)))].sort(),
      date_from: stamps[0] ?? null,
      date_to: stamps[stamps.length - 1] ?? null,
      total_cost_usd: anyUnpriced ? null : cells.reduce((s, c) => s + (c.cost_usd ?? 0), 0),
      cost_basis: benchCostBasis(cells),
    });
  }
  out.sort((a, b) => (b.date_to ?? '').localeCompare(a.date_to ?? '') || a.study.localeCompare(b.study));
  return out;
}

/** Fill pareto / dominated_by / verdict in place from (mean_score, cost_per_trial). */
function computeBenchmarkFrontier(arms: BenchmarkArm[]): void {
  type Priced = BenchmarkArm & { cost_per_trial: number };
  const priced = arms.filter((a): a is Priced => a.cost_per_trial != null);

  for (const a of priced) {
    const dominators = priced.filter(b =>
      b !== a
      && b.mean_score >= a.mean_score && b.cost_per_trial <= a.cost_per_trial
      && (b.mean_score > a.mean_score || b.cost_per_trial < a.cost_per_trial));
    a.pareto = dominators.length === 0;
    if (dominators.length > 0) {
      dominators.sort((x, y) => x.cost_per_trial - y.cost_per_trial || y.mean_score - x.mean_score);
      a.dominated_by = dominators[0].canonical_model;
    }
  }

  let vp: Priced | null = null;
  for (const a of priced) {
    if (a.mean_score <= BENCH_ENGAGE_FLOOR || a.cost_per_trial <= 0) continue;
    if (!vp || a.mean_score / a.cost_per_trial > vp.mean_score / vp.cost_per_trial) vp = a;
  }

  for (const a of arms) {
    if (a.cost_per_trial == null) { a.verdict = 'unreliable'; a.pareto = false; continue; }
    if (a === vp) a.verdict = 'value-pick';
    else if (a.pareto && a.mean_score <= BENCH_ENGAGE_FLOOR) a.verdict = 'trivial-only';
    else if (a.pareto) a.verdict = 'on-frontier';
    else a.verdict = 'dominated';
  }
}

export function getBenchmarkStudy(studyId: string): BenchmarkStudyDetail {
  const db = getDb();
  const rows = db.prepare(`
    SELECT study, cost_usd, cache_read_tokens, duration_ms, client_timestamp, project, metadata
    FROM events WHERE source = 'benchmark' AND study_id = ?
  `).all(studyId) as Array<{ study: string | null; cost_usd: number | null; cache_read_tokens: number | null; duration_ms: number | null; client_timestamp: string | null; project: string | null; metadata: string | null }>;

  const cells: BenchCell[] = rows.map(r => ({ study: r.study, cost_usd: r.cost_usd, cache_read_tokens: r.cache_read_tokens, duration_ms: r.duration_ms, client_timestamp: r.client_timestamp, project: r.project, m: parseBenchMeta(r.metadata) }));
  // WHY: The highest trial index omits the task dimension of a multi-task study.
  const distinctTasks = new Set(cells.map(c => c.project).filter((t): t is string => Boolean(t)));
  const distinctTrials = new Set(cells.map(c => Number(c.m.trial)).filter(t => Number.isFinite(t)));
  const expected_trials = Math.max(distinctTasks.size, 1) * distinctTrials.size;

  const groups = new Map<string, BenchCell[]>();
  for (const c of cells) {
    const key = `${String(c.m.canonical_model ?? '')}${String(c.m.reasoning_effort ?? '')}`;
    const arr = groups.get(key) ?? [];
    arr.push(c);
    groups.set(key, arr);
  }

  const arms: BenchmarkArm[] = [];
  for (const cs of groups.values()) {
    const m0 = cs[0].m;
    const canonical_model = String(m0.canonical_model ?? '');
    const reasoning_effort = typeof m0.reasoning_effort === 'string' && m0.reasoning_effort ? m0.reasoning_effort : null;
    const scored = cs.map(c => c.m.score).filter((s): s is number => typeof s === 'number');
    const anyUnpriced = cs.some(c => c.cost_usd == null);
    const ineligibleCells = cs.filter(c => c.m.usage_ranking_eligible === false);
    const isOpen = typeof m0.is_open_model === 'boolean' ? m0.is_open_model : null;
    const native = isOpen === false ? true
      : isOpen === true ? false
      : ['openai', 'anthropic', 'google'].includes(classifyModelForUsage(canonical_model).provider);

    arms.push({
      canonical_model,
      reasoning_effort,
      label: reasoning_effort ? `${canonical_model} (${reasoning_effort})` : canonical_model,
      n: scored.length,
      mean_score: scored.length ? scored.reduce((a, b) => a + b, 0) / scored.length : 0,
      cost_per_trial: anyUnpriced ? null : cs.reduce((a, c) => a + (c.cost_usd ?? 0), 0) / cs.length,
      cost_basis: benchCostBasis(cs),
      mean_t_agent_s: cs.reduce((a, c) => a + (c.duration_ms ?? 0), 0) / cs.length / 1000,
      cache_reads: cs.reduce((a, c) => a + (c.cache_read_tokens ?? 0), 0),
      native,
      pareto: false,
      dominated_by: null,
      verdict: 'on-frontier',
      // WHY: An unscored failure provides no observation and must not dilute the mean as if it
      // scored zero.
      excluded_trials: Math.max(0, expected_trials - scored.length),
      noop_trials: cs.filter(c => c.m.success === true && c.m.workspace_changed === false).length,
      token_basis: firstString(cs, 'token_basis'),
      usage_evidence_grade: weakestEvidenceGrade(cs),
      // WHY: Legacy benchmarks can omit ranking eligibility; absence is distinct from an explicit
      // exclusion.
      ranking_eligible: aggregateRankingEligible(cs),
      ranking_exclusion_reason: firstString(ineligibleCells, 'usage_ranking_exclusion_reason'),
    });
  }

  computeBenchmarkFrontier(arms);
  arms.sort((a, b) => b.mean_score - a.mean_score || (a.cost_per_trial ?? Infinity) - (b.cost_per_trial ?? Infinity));

  return {
    study_id: studyId,
    study: cells.find(c => c.study)?.study ?? studyId,
    suite: firstString(cells, 'suite'),
    tasks: [...new Set(cells.map(c => c.project).filter((t): t is string => Boolean(t)))].sort(),
    expected_trials,
    arms,
  };
}


export interface OperationalMetricQuery {
  /** Prefix match on metric_name, e.g. "codex.memory." */
  namePrefix?: string;
  agentType?: string;
  sessionId?: string;
  /** Lower bound on the event time (client_timestamp else created_at). */
  since?: string;
  limit?: number;
}

/**
 * Aggregated operational-metric view: one row per (metric_name, attrs), with the
 * occurrence count, summed value, and last-seen time. This answers "is
 * codex.memory consolidation running, and what states is it hitting?" — attrs is
 * grouped verbatim so `state=skipped_rate_limit` vs `succeeded` split.
 */
export interface OperationalMetricSummaryRow {
  metric_name: string;
  attrs: Record<string, unknown> | null;
  occurrences: number;
  total_value: number;
  last_seen: string;
}

export function getOperationalMetricSummary(query: OperationalMetricQuery = {}): OperationalMetricSummaryRow[] {
  const db = getDb();
  const conditions: string[] = [];
  const values: unknown[] = [];

  // WHY: SQLite and client timestamps use different separators and timezone conventions, so lexical
  // comparison alone is unsafe.
  const eventTime = "datetime(COALESCE(client_timestamp, created_at))";

  if (query.namePrefix) {
    conditions.push('metric_name LIKE ?');
    values.push(`${query.namePrefix}%`);
  }
  if (query.agentType) {
    conditions.push('agent_type = ?');
    values.push(query.agentType);
  }
  if (query.sessionId) {
    conditions.push('session_id = ?');
    values.push(query.sessionId);
  }
  if (query.since) {
    conditions.push(`${eventTime} >= datetime(?)`);
    values.push(query.since);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const limit = Number.isFinite(query.limit) && (query.limit as number) > 0
    ? Math.min(Math.trunc(query.limit as number), 500)
    : 200;

  const rows = db.prepare(`
    SELECT metric_name,
           attrs,
           COUNT(*) AS occurrences,
           SUM(value) AS total_value,
           MAX(${eventTime}) AS last_seen
    FROM otel_metrics
    ${where}
    GROUP BY metric_name, attrs
    ORDER BY last_seen DESC
    LIMIT ?
  `).all(...values, limit) as Array<{
    metric_name: string;
    attrs: string | null;
    occurrences: number;
    total_value: number;
    last_seen: string;
  }>;

  return rows.map(row => ({
    metric_name: row.metric_name,
    attrs: row.attrs ? (JSON.parse(row.attrs) as Record<string, unknown>) : null,
    occurrences: row.occurrences,
    total_value: row.total_value,
    last_seen: row.last_seen,
  }));
}

/** A model whose recent usage carries no cost because no rate card matches it. */
export interface UnpricedModelUsage {
  model: string;
  usage_events: number;
  last_seen: string;
}

// WHY: A delayed import belongs to its event window rather than the day it reached the database.
export function recentUnpricedUsageStatement(since: string, db = getDb()): { sql: string; values: unknown[] } {
  const eventTime = 'datetime(COALESCE(client_timestamp, created_at))';
  return {
    sql: `
      SELECT model, COUNT(*) AS usage_events, MAX(${eventTime}) AS last_seen
      FROM ${pendingCostEventsTable(db)}
      WHERE ${eventTime} >= datetime(?)
        AND ${hasReliableUsageTimestampCondition()}
        AND cost_usd IS NULL
        AND model IS NOT NULL AND model <> ''
        AND (tokens_in > 0 OR tokens_out > 0 OR cache_read_tokens > 0 OR cache_write_tokens > 0)
        AND COALESCE(source, '') <> 'benchmark'
      GROUP BY +model
    `,
    values: [since],
  };
}

/**
 * Models with usage since `since` (ISO) that bill as $0 for want of a rate card,
 * most events first. A NULL cost on a model the registry can price is a row the
 * startup backfill has yet to fill, not a missing rate, so it is left out.
 */
export function listRecentUnpricedModels(since: string, db = getDb()): UnpricedModelUsage[] {
  const { sql, values } = recentUnpricedUsageStatement(since, db);
  const rows = db.prepare(sql).all(...values) as UnpricedModelUsage[];
  return rows
    .filter(row => pricingRegistry.resolve(row.model) === null && !UNPRICEABLE_MODELS.has(normalizeModelId(row.model)))
    .sort((a, b) => b.usage_events - a.usage_events || b.last_seen.localeCompare(a.last_seen) || a.model.localeCompare(b.model));
}

const UNPRICED_WINDOW_MS = 7 * 86_400_000;
const UNPRICED_CACHE_MS = 60_000;
let unpricedCache: { at: number; db: Database; models: UnpricedModelUsage[] } | null = null;

/** The last week's unpriced models, re-read at most once a minute (health and the stats snapshot poll it). */
export function getRecentUnpricedModels(nowMs = Date.now()): UnpricedModelUsage[] {
  const db = getDb();
  if (!unpricedCache || unpricedCache.db !== db || nowMs - unpricedCache.at >= UNPRICED_CACHE_MS) {
    unpricedCache = { at: nowMs, db, models: listRecentUnpricedModels(new Date(nowMs - UNPRICED_WINDOW_MS).toISOString(), db) };
  }
  return unpricedCache.models;
}
