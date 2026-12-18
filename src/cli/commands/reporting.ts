import { parseDateOption, parseIntegerOption, parseOptionSet } from '../args.js';
import { registerCommand } from '../commands.js';
import { invalidUsage } from '../errors.js';
import {
  formatAnalyticsContext, formatAnalyticsOverview, formatCurrency, formatOutcomeComparison, formatRows, formatUsageFacets, formatUsageOverview,
  formatUsagePlanValue, formatUsageSummary,
} from '../formatters/reporting.js';
import { writeJson, writeStdout } from '../output.js';
import type { CliContext } from '../output.js';
import { initReadDb } from '../db.js';
import type { AnalyticsParams, TraceQualityTraceListParams, UsageParams } from '../../api/v2/types.js';

const USAGE_FLAGS = new Set([
  '--date-from', '--date-to', '--project', '--agent', '--model', '--provider', '--tier',
]);
const ANALYTICS_FLAGS = new Set(['--date-from', '--date-to', '--project', '--agent']);
const PLAN_VALUE_FLAGS = new Set(['--date-from', '--date-to']);
const OUTCOME_COMPARISON_FLAGS = new Set(['--date-from', '--date-to', '--project', '--pair', '--min-cell-prs']);
const QUALITY_TRACE_FLAGS = new Set([
  '--date-from', '--date-to', '--project', '--agent', '--session-id', '--limit', '--offset',
]);

function parseValues(args: string[], valueFlags: Set<string>) {
  const parsed = parseOptionSet(args, valueFlags, new Set());
  if (parsed.positionals.length > 0) throw invalidUsage(`Unexpected argument: ${parsed.positionals[0]}`);
  return parsed.values;
}

function parseUsageParams(args: string[]): UsageParams {
  const values = parseValues(args, USAGE_FLAGS);
  return {
    date_from: parseDateOption(values.get('--date-from'), '--date-from'),
    date_to: parseDateOption(values.get('--date-to'), '--date-to'),
    project: values.get('--project'),
    agent: values.get('--agent'),
    model: values.get('--model'),
    provider: values.get('--provider'),
    tier: values.get('--tier'),
  };
}

function parseAnalyticsParams(
  args: string[],
  limitFlag?: '--limit' | '--top-sessions-limit',
): AnalyticsParams {
  const flags = limitFlag ? new Set([...ANALYTICS_FLAGS, limitFlag]) : ANALYTICS_FLAGS;
  const values = parseValues(args, flags);
  return {
    date_from: parseDateOption(values.get('--date-from'), '--date-from'),
    date_to: parseDateOption(values.get('--date-to'), '--date-to'),
    project: values.get('--project'),
    agent: values.get('--agent'),
    limit: limitFlag ? parseIntegerOption(values.get(limitFlag), limitFlag) : undefined,
  };
}

function parseQualityTraceParams(args: string[]): TraceQualityTraceListParams {
  const values = parseValues(args, QUALITY_TRACE_FLAGS);
  return {
    date_from: parseDateOption(values.get('--date-from'), '--date-from'),
    date_to: parseDateOption(values.get('--date-to'), '--date-to'),
    project: values.get('--project'),
    agent: values.get('--agent'),
    session_id: values.get('--session-id'),
    limit: parseIntegerOption(values.get('--limit'), '--limit'),
    offset: parseIntegerOption(values.get('--offset'), '--offset'),
  };
}

function rejectOptions(args: string[]): void {
  parseValues(args, new Set());
}

function writeReport(ctx: CliContext, value: unknown, human: string): void {
  if (ctx.global.json) writeJson(ctx, value);
  else writeStdout(ctx, human);
}

const USAGE_FILTER_HELP = '[--date-from <date>] [--date-to <date>] [--project <name>] [--agent <type>] [--model <name>] [--provider <name>] [--tier <name>]';
const ANALYTICS_FILTER_HELP = '[--date-from <date>] [--date-to <date>] [--project <name>] [--agent <type>]';

export function registerReportingCommands(): void {
  registerCommand({
    name: 'usage overview',
    group: 'Usage Commands',
    summary: 'Show every Usage-page rollup from one scan',
    usage: `usage overview ${USAGE_FILTER_HELP} [--json]`,
    examples: ['usage overview --date-from 2026-09-01 --json', 'usage overview --project agentmonitor --agent codex --json'],
    async handler(ctx, args) {
      const params = parseUsageParams(args);
      const { closeDb } = await initReadDb();
      try {
        const { getUsageOverview } = await import('../../db/v2-queries.js');
        const overview = getUsageOverview(params);
        writeReport(ctx, overview, formatUsageOverview(overview));
      } finally {
        closeDb();
      }
    },
  });

  registerCommand({
    name: 'usage facets',
    group: 'Usage Commands',
    summary: 'Show self-excluding Usage filter values',
    usage: `usage facets ${USAGE_FILTER_HELP} [--json]`,
    examples: ['usage facets --json', 'usage facets --project agentmonitor --json'],
    async handler(ctx, args) {
      const params = parseUsageParams(args);
      const { closeDb } = await initReadDb();
      try {
        const { getUsageFacets } = await import('../../db/v2-queries.js');
        const facets = getUsageFacets(params);
        writeReport(ctx, facets, formatUsageFacets(facets));
      } finally {
        closeDb();
      }
    },
  });

  registerCommand({
    name: 'usage summary',
    group: 'Usage Commands',
    summary: 'Show usage cost and token totals',
    usage: `usage summary ${USAGE_FILTER_HELP} [--json]`,
    async handler(ctx, args) {
      const params = parseUsageParams(args);
      const { closeDb } = await initReadDb();
      try {
        const { getUsageSummary } = await import('../../db/v2-queries.js');
        const summary = getUsageSummary(params);
        writeReport(ctx, summary, formatUsageSummary(summary));
      } finally {
        closeDb();
      }
    },
  });

  registerCommand({
    name: 'usage daily',
    group: 'Usage Commands',
    summary: 'Show daily usage costs',
    usage: `usage daily ${USAGE_FILTER_HELP} [--json]`,
    async handler(ctx, args) {
      const params = parseUsageParams(args);
      const { closeDb } = await initReadDb();
      try {
        const { getUsageCoverage, getUsageDaily, getUsageRows } = await import('../../db/v2-queries.js');
        const usageRows = getUsageRows(params);
        const payload = { data: getUsageDaily(params, usageRows), coverage: getUsageCoverage(params, usageRows) };
        writeReport(ctx, payload, formatRows(payload.data as unknown as Array<Record<string, unknown>>, ['date', 'cost_usd', 'usage_events', 'session_count']));
      } finally {
        closeDb();
      }
    },
  });

  for (const [name, summary, getter, columns] of [
    ['usage models', 'Show usage grouped by model', 'getUsageModels', ['model', 'provider', 'tier', 'cost_usd', 'usage_events']],
    ['usage projects', 'Show usage grouped by project', 'getUsageProjects', ['project', 'cost_usd', 'usage_events', 'session_count']],
  ] as const) {
    registerCommand({
      name,
      group: 'Usage Commands',
      summary,
      usage: `${name} ${USAGE_FILTER_HELP} [--json]`,
      async handler(ctx, args) {
        const params = parseUsageParams(args);
        const { closeDb } = await initReadDb();
        try {
          const queries = await import('../../db/v2-queries.js');
          const usageRows = queries.getUsageRows(params);
          const data = queries[getter](params, usageRows);
          const coverage = queries.getUsageCoverage(params, usageRows);
          const payload = { data, coverage };
          writeReport(ctx, payload, formatRows(data as unknown as Array<Record<string, unknown>>, columns as unknown as string[]));
        } finally {
          closeDb();
        }
      },
    });
  }

  registerCommand({
    name: 'usage statusline',
    group: 'Usage Commands',
    summary: 'Print a one-line cost summary',
    usage: `usage statusline ${USAGE_FILTER_HELP} [--plain]`,
    async handler(ctx, args) {
      const params = parseUsageParams(args);
      const { closeDb } = await initReadDb();
      try {
        const { getUsageSummary } = await import('../../db/v2-queries.js');
        const summary = getUsageSummary(params);
        const line = ctx.global.plain ? `${formatCurrency(summary.total_cost_usd)} today` : `AgentMonitor ${formatCurrency(summary.total_cost_usd)} usage`;
        writeStdout(ctx, line);
      } finally {
        closeDb();
      }
    },
  });

  registerCommand({
    name: 'usage budgets',
    group: 'Usage Commands',
    summary: 'Show read-only usage budget state',
    usage: 'usage budgets [--json]',
    async handler(ctx, args) {
      rejectOptions(args);
      const { closeDb } = await initReadDb();
      try {
        const { getUsageBudgets } = await import('../../usage/budgets.js');
        const budgets = getUsageBudgets();
        writeReport(ctx, budgets, formatRows(budgets.data as unknown as Array<Record<string, unknown>>, ['name', 'spent_usd', 'limit_usd', 'state']));
      } finally {
        closeDb();
      }
    },
  });

  registerCommand({
    name: 'usage plan-value',
    group: 'Usage Commands',
    summary: 'Show what each subscription quota window yielded in API-rate dollars, per provider, pool and plan',
    usage: 'usage plan-value [--date-from <date>] [--date-to <date>] [--json]',
    examples: ['usage plan-value', 'usage plan-value --date-from 2026-11-01 --date-to 2026-11-30 --json'],
    async handler(ctx, args) {
      const values = parseValues(args, PLAN_VALUE_FLAGS);
      const { resolvePlanValueRange, getUsagePlanValue } = await import('../../usage/plan-value.js');
      const resolved = resolvePlanValueRange({
        date_from: parseDateOption(values.get('--date-from'), '--date-from'),
        date_to: parseDateOption(values.get('--date-to'), '--date-to'),
      });
      if ('error' in resolved) throw invalidUsage(resolved.error.replace('date_from', '--date-from').replace('date_to', '--date-to'));
      const { closeDb } = await initReadDb();
      try {
        const report = getUsagePlanValue(resolved.range);
        writeReport(ctx, report, formatUsagePlanValue(report));
      } finally {
        closeDb();
      }
    },
  });

  registerCommand({
    name: 'usage tier-feedback',
    group: 'Usage Commands',
    summary: 'Show advisory model-tier feedback',
    usage: `usage tier-feedback ${USAGE_FILTER_HELP} [--json]`,
    async handler(ctx, args) {
      const params = parseUsageParams(args);
      const { closeDb } = await initReadDb();
      try {
        const { getUsageTierFeedback } = await import('../../usage/tier-feedback.js');
        const report = getUsageTierFeedback(params);
        writeReport(ctx, report, `Tier feedback: ${report.tier_mismatches.length} mismatch(es), ${report.cost_outliers.length} cost outlier(s)`);
      } finally {
        closeDb();
      }
    },
  });

  registerCommand({
    name: 'analytics overview',
    group: 'Analytics Commands',
    summary: 'Show every Analytics-page read contract in one document',
    usage: `analytics overview ${ANALYTICS_FILTER_HELP} [--top-sessions-limit <n>] [--json]`,
    examples: [
      'analytics overview --json',
      'analytics overview --project agentmonitor --agent codex --top-sessions-limit 20 --json',
    ],
    async handler(ctx, args) {
      const params = parseAnalyticsParams(args, '--top-sessions-limit');
      const { closeDb } = await initReadDb();
      try {
        const { getAnalyticsOverview } = await import('../../analytics/responses.js');
        const overview = getAnalyticsOverview(params);
        writeReport(ctx, overview, formatAnalyticsOverview(overview));
      } finally {
        closeDb();
      }
    },
  });

  for (const [name, summary, getter, columns] of [
    ['analytics summary', 'Show historical session analytics summary', 'getAnalyticsSummaryResponse', ['total_sessions', 'total_messages', 'total_user_messages']],
    ['analytics activity', 'Show daily session and message activity', 'getAnalyticsActivityResponse', ['date', 'sessions', 'messages', 'user_messages']],
    ['analytics projects', 'Show analytics grouped by project', 'getAnalyticsProjectsResponse', ['project', 'session_count', 'message_count', 'user_message_count']],
    ['analytics tools', 'Show tool analytics', 'getAnalyticsToolsResponse', ['tool_name', 'category', 'count']],
    ['analytics skills daily', 'Show daily skill invocation analytics', 'getAnalyticsSkillsDailyResponse', ['date', 'total', 'skills']],
    ['analytics skills health', 'Show skill invocation health and comparability', 'getAnalyticsSkillHealthResponse', ['name', 'version', 'invocations', 'neverFired', 'misfireRate', 'compatibilityOnly']],
    ['analytics hour-of-week', 'Show the 7x24 historical activity grid', 'getAnalyticsHourOfWeekResponse', ['day_of_week', 'hour_of_day', 'session_count', 'message_count']],
    ['analytics top-sessions', 'Show top historical sessions', 'getAnalyticsTopSessionsResponse', ['id', 'project', 'agent', 'message_count', 'tool_call_count']],
    ['analytics velocity', 'Show session and message pace metrics', 'getAnalyticsVelocityResponse', ['total_sessions', 'total_messages', 'active_days', 'sessions_per_active_day', 'messages_per_active_day']],
    ['analytics agents', 'Show analytics grouped by agent', 'getAnalyticsAgentsResponse', ['agent', 'session_count', 'message_count', 'average_messages_per_session']],
  ] as const) {
    registerCommand({
      name,
      group: 'Analytics Commands',
      summary,
      usage: `${name} ${ANALYTICS_FILTER_HELP}${name === 'analytics top-sessions' ? ' [--limit <n>]' : ''} [--json]`,
      async handler(ctx, args) {
        const params = parseAnalyticsParams(args, name === 'analytics top-sessions' ? '--limit' : undefined);
        const { closeDb } = await initReadDb();
        try {
          const responses = await import('../../analytics/responses.js');
          const payload = (responses[getter] as (value: AnalyticsParams) => unknown)(params);
          const data = typeof payload === 'object' && payload !== null && 'data' in payload
            ? (payload as { data: unknown }).data
            : payload;
          const human = Array.isArray(data)
            ? formatRows(data as Array<Record<string, unknown>>, columns as unknown as string[])
            : formatRows([data as Record<string, unknown>], columns as unknown as string[]);
          writeReport(ctx, payload, human);
        } finally {
          closeDb();
        }
      },
    });
  }

  registerCommand({
    name: 'analytics context',
    group: 'Analytics Commands',
    summary: 'Show context size per agent: tokens loaded at start-up and at each session\'s peak',
    usage: `analytics context ${ANALYTICS_FILTER_HELP} [--json]`,
    examples: [
      'analytics context --json',
      'analytics context --date-from 2026-11-16 --date-to 2026-12-15 --agent claude',
    ],
    async handler(ctx, args) {
      const params = parseAnalyticsParams(args);
      const { closeDb } = await initReadDb();
      try {
        const { getAnalyticsContextResponse } = await import('../../analytics/responses.js');
        const context = getAnalyticsContextResponse(params);
        writeReport(ctx, context, formatAnalyticsContext(context));
      } finally {
        closeDb();
      }
    },
  });

  registerCommand({
    name: 'analytics outcome-comparison',
    group: 'Analytics Commands',
    summary: 'Compare merged PR cost per outcome between two agents controlled by project and size',
    usage: 'analytics outcome-comparison [--date-from <date>] [--date-to <date>] [--project <name>] [--pair <baseline,comparison>] [--min-cell-prs <n>] [--json]',
    examples: [
      'analytics outcome-comparison --json',
      'analytics outcome-comparison --date-from 2026-09-01 --pair claude,codex --min-cell-prs 3 --json',
    ],
    async handler(ctx, args) {
      const values = parseValues(args, OUTCOME_COMPARISON_FLAGS);
      const date_from = parseDateOption(values.get('--date-from'), '--date-from');
      const date_to = parseDateOption(values.get('--date-to'), '--date-to');
      const project = values.get('--project');
      const minCellPrs = parseIntegerOption(values.get('--min-cell-prs'), '--min-cell-prs');
      if (minCellPrs !== undefined && minCellPrs < 1) {
        throw invalidUsage('--min-cell-prs must be a positive integer');
      }
      let baseline: string | undefined;
      let comparison: string | undefined;
      const rawPair = values.get('--pair');
      if (rawPair !== undefined) {
        const parts = rawPair.split(',').map(part => part.trim()).filter(Boolean);
        if (parts.length !== 2) {
          throw invalidUsage('--pair must name two distinct agents as baseline,comparison');
        }
        const { browserAgentName } = await import('../../util/agent-identity.js');
        baseline = browserAgentName(parts[0]);
        comparison = browserAgentName(parts[1]);
        if (baseline === comparison) {
          throw invalidUsage('--pair must name two distinct agents as baseline,comparison');
        }
      }
      const { closeDb } = await initReadDb();
      try {
        const { getOutcomeComparison } = await import('../../db/v2-queries.js');
        const report = getOutcomeComparison({ date_from, date_to, project, baseline, comparison, minCellPrs });
        writeReport(ctx, report, formatOutcomeComparison(report));
      } finally {
        closeDb();
      }
    },
  });

  registerCommand({
    name: 'quality traces',
    group: 'Quality Commands',
    summary: 'List trace-quality traces (one per session, from the lean summary)',
    usage: 'quality traces [--date-from <date>] [--date-to <date>] [--project <name>] [--agent <type>] [--session-id <id>] [--limit <n>] [--offset <n>] [--json]',
    async handler(ctx, args) {
      const params = parseQualityTraceParams(args);
      const { closeDb } = await initReadDb();
      try {
        const { ensureSessionTraceSummaryBackfill } = await import('../../trace-quality/summary.js');
        const { listSessionTraces } = await import('../../trace-quality/on-demand.js');
        // WHY: This CLI bypasses the server's startup repair, so an upgraded database may still need
        // its summary populated.
        ensureSessionTraceSummaryBackfill();
        const result = listSessionTraces(params);
        writeReport(ctx, result, formatRows(result.data as unknown as Array<Record<string, unknown>>, ['id', 'session_id', 'agent_type', 'status']));
      } finally {
        closeDb();
      }
    },
  });
}
