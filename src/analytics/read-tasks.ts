import {
  getAnalyticsActivityResponse,
  getAnalyticsAgentsResponse,
  getAnalyticsChangeMarkersResponse,
  getAnalyticsContextResponse,
  getAnalyticsDelegationResponse,
  getAnalyticsFrictionResponse,
  getAnalyticsGitActivityResponse,
  getAnalyticsHeadlinesResponse,
  getAnalyticsHourOfWeekResponse,
  getAnalyticsOutcomeComparisonResponse,
  getAnalyticsOutcomesResponse,
  getAnalyticsProjectsResponse,
  getAnalyticsSessionDepthResponse,
  getAnalyticsSkillHealthForCatalog,
  getAnalyticsSkillsDailyResponse,
  getAnalyticsSummaryResponse,
  getAnalyticsToolsResponse,
  getAnalyticsTopSessionsResponse,
  getAnalyticsVelocityResponse,
} from './responses.js';
import {
  getUsageAgents,
  getUsageCoverage,
  getUsageDaily,
  getUsageFacets,
  getUsageModels,
  getUsageModelsDaily,
  getUsageOverview,
  getUsageProjects,
  getUsageRows,
  getUsageSummary,
  getUsageTiers,
  getUsageTopSessions,
  type OutcomeComparisonQueryParams,
} from '../db/v2-queries.js';
import { getUsageBudgets } from '../usage/budgets.js';
import { getUsagePlanValue, type PlanValueRange } from '../usage/plan-value.js';
import { getUsageTierFeedback } from '../usage/tier-feedback.js';
import type { AnalyticsParams } from '../api/v2/types.js';
import { getDb } from '../db/connection.js';

type UsageRows = ReturnType<typeof getUsageRows>;

function withUsageCoverage<T>(params: AnalyticsParams, read: (params: AnalyticsParams, rows: UsageRows) => T) {
  const usageRows = getUsageRows(params);
  return { data: read(params, usageRows), coverage: getUsageCoverage(params, usageRows) };
}

/**
 * The reads the Analytics and Usage routes serve, by name. Each runs on a read
 * worker's query-only connection (see read-pool.ts), or inline where no pool
 * runs. A task must not write: a worker's connection rejects it.
 */
export const READ_TASKS = {
  'analytics.summary': (params: AnalyticsParams) => getAnalyticsSummaryResponse(params),
  'analytics.activity': (params: AnalyticsParams) => getAnalyticsActivityResponse(params),
  'analytics.projects': (params: AnalyticsParams) => getAnalyticsProjectsResponse(params),
  'analytics.tools': (params: AnalyticsParams) => getAnalyticsToolsResponse(params),
  'analytics.skills.daily': (params: AnalyticsParams) => getAnalyticsSkillsDailyResponse(params),
  'analytics.skills.health': (
    params: AnalyticsParams,
    catalog: Parameters<typeof getAnalyticsSkillHealthForCatalog>[1],
  ) => getAnalyticsSkillHealthForCatalog(params, catalog),
  'analytics.hourOfWeek': (params: AnalyticsParams) => getAnalyticsHourOfWeekResponse(params),
  'analytics.topSessions': (params: AnalyticsParams) => getAnalyticsTopSessionsResponse(params),
  'analytics.headlines': (params: AnalyticsParams) => getAnalyticsHeadlinesResponse(params),
  'analytics.sessionDepth': (params: AnalyticsParams) => getAnalyticsSessionDepthResponse(params),
  'analytics.context': (params: AnalyticsParams) => getAnalyticsContextResponse(params),
  'analytics.delegation': (params: AnalyticsParams) => getAnalyticsDelegationResponse(params),
  'analytics.friction': (params: AnalyticsParams) => getAnalyticsFrictionResponse(params),
  'analytics.changeMarkers': (params: AnalyticsParams) => getAnalyticsChangeMarkersResponse(params),
  'analytics.outcomes': (params: AnalyticsParams) => getAnalyticsOutcomesResponse(params),
  'analytics.outcomeComparison': (params: OutcomeComparisonQueryParams) => getAnalyticsOutcomeComparisonResponse(params),
  'analytics.gitActivity': (params: AnalyticsParams, authorEmails?: ReadonlySet<string>) =>
    getAnalyticsGitActivityResponse(params, authorEmails),
  'analytics.velocity': (params: AnalyticsParams) => getAnalyticsVelocityResponse(params),
  'analytics.agents': (params: AnalyticsParams) => getAnalyticsAgentsResponse(params),
  'usage.overview': (params: AnalyticsParams) => getUsageOverview(params),
  'usage.facets': (params: AnalyticsParams) => getUsageFacets(params),
  'usage.summary': (params: AnalyticsParams) => getUsageSummary(params),
  'usage.daily': (params: AnalyticsParams) => withUsageCoverage(params, getUsageDaily),
  'usage.projects': (params: AnalyticsParams) => withUsageCoverage(params, getUsageProjects),
  'usage.models': (params: AnalyticsParams) => withUsageCoverage(params, getUsageModels),
  'usage.modelsDaily': (params: AnalyticsParams) => withUsageCoverage(params, getUsageModelsDaily),
  'usage.tiers': (params: AnalyticsParams) => withUsageCoverage(params, getUsageTiers),
  'usage.agents': (params: AnalyticsParams) => withUsageCoverage(params, getUsageAgents),
  'usage.topSessions': (params: AnalyticsParams) => withUsageCoverage(params, getUsageTopSessions),
  'usage.budgets': () => getUsageBudgets(),
  'usage.planValue': (range: PlanValueRange) => getUsagePlanValue(range),
  'usage.tierFeedback': (params: AnalyticsParams) => getUsageTierFeedback(params),
};

export type ReadTasks = typeof READ_TASKS;
export type ReadTaskName = keyof ReadTasks;

/**
 * Run a task inside one read transaction. A worker reads beside the writer, so
 * without it ingestion could commit between a task's statements, for example
 * between its usage rows and their coverage, and the response would mix two
 * states of the store.
 */
export function executeReadTask(name: ReadTaskName, args: unknown[]): unknown {
  const task = READ_TASKS[name] as (...taskArgs: unknown[]) => unknown;
  if (typeof task !== 'function') throw new Error(`Unknown read task: ${String(name)}`);
  return getDb().transaction(() => task(...args))();
}
