import { formatTable, sanitizeTerminal } from '../output.js';
import type {
  AnalyticsContext, AnalyticsOutcomeComparison, AnalyticsOverview, UsageFacets, UsageOverview, UsagePlanValueResponse, UsagePlanValueStat,
} from '../../api/v2/types.js';

export function formatCurrency(value: number | null | undefined): string {
  return `$${(value ?? 0).toFixed(4)}`;
}

export function formatUsageSummary(summary: { total_cost_usd: number; total_usage_events: number; total_sessions: number; total_input_tokens: number; total_output_tokens: number }): string {
  return [
    `Cost: ${formatCurrency(summary.total_cost_usd)}`,
    `Usage events: ${summary.total_usage_events}`,
    `Sessions: ${summary.total_sessions}`,
    `Tokens: ${summary.total_input_tokens} in / ${summary.total_output_tokens} out`,
  ].join('\n');
}

export function formatUsageOverview(overview: UsageOverview): string {
  return [
    formatUsageSummary(overview.summary),
    `Daily points: ${overview.daily.length}`,
    `Projects: ${overview.projects.length}`,
    `Models: ${overview.models.length}`,
    `Model-day points: ${overview.models_daily.length}`,
    `Tiers: ${overview.tiers.length}`,
    `Agents: ${overview.agents.length}`,
    `Top sessions: ${overview.top_sessions.length}`,
  ].join('\n');
}

/** One row per agent; sizes are prompt tokens. The per-day series stays in `--json`. */
export function formatAnalyticsContext(context: AnalyticsContext): string {
  return formatRows(context.agents.map(row => ({
    agent: row.agent,
    sessions: row.sessions,
    startup_median: row.startup_tokens?.median,
    peak_median: row.peak_tokens?.median,
    peak_p25: row.peak_tokens?.p25,
    peak_p75: row.peak_tokens?.p75,
    short_sessions: row.short_sessions,
    unobservable_sessions: row.unobservable_sessions,
  })), ['agent', 'sessions', 'startup_median', 'peak_median', 'peak_p25', 'peak_p75', 'short_sessions', 'unobservable_sessions']);
}

export function formatAnalyticsOverview(overview: AnalyticsOverview): string {
  return [
    `Sessions: ${overview.summary.total_sessions}`,
    `Messages: ${overview.summary.total_messages}`,
    `Activity days: ${overview.activity.data.length}`,
    `Projects: ${overview.projects.data.length}`,
    `Tools: ${overview.tools.data.length}`,
    `Skills: ${overview.skills_health.data.length}`,
    `Top sessions: ${overview.top_sessions.data.length}`,
    `Agents: ${overview.agents.data.length}`,
  ].join('\n');
}

export function formatUsageFacets(facets: UsageFacets): string {
  return formatTable([
    ['DIMENSION', 'VALUES'],
    ...Object.entries(facets).map(([dimension, values]) => [
      dimension.toUpperCase(),
      sanitizeTerminal(values.join(', ') || '-'),
    ]),
  ]);
}

export function formatOutcomeComparison(report: AnalyticsOutcomeComparison): string {
  const { pair, summary } = report;
  const lines = [
    `Controlled comparison: ${sanitizeTerminal(pair.baseline)} vs ${sanitizeTerminal(pair.comparison)} (min ${report.min_cell_prs} PRs/cell)`,
    `Status: ${summary.status} (${summary.comparable_cells} comparable cell(s), ${summary.comparable_prs.total} PRs)`,
  ];
  if (summary.status === 'comparable') {
    const { controlled, raw_uncontrolled: raw } = summary;
    const ratio = controlled.weighted_ratio !== null ? `${controlled.weighted_ratio.toFixed(2)}x` : '-';
    const diff = controlled.weighted_diff_usd !== null
      ? `${controlled.weighted_diff_usd >= 0 ? '+' : '-'}${formatCurrency(Math.abs(controlled.weighted_diff_usd))}`
      : '-';
    lines.push(
      `Controlled median: ${formatCurrency(controlled.weighted_baseline_median_usd)} vs ${formatCurrency(controlled.weighted_comparison_median_usd)} (${diff}, ${ratio})`,
    );
    if (raw.baseline_median_usd !== null && raw.comparison_median_usd !== null) {
      lines.push(
        `Uncontrolled raw median: ${formatCurrency(raw.baseline_median_usd)} vs ${formatCurrency(raw.comparison_median_usd)}`,
      );
    }
  } else if (summary.reason) {
    lines.push(sanitizeTerminal(summary.reason));
  }
  if (report.mixed_agent.prs > 0) {
    lines.push(`Mixed-agent PRs excluded: ${report.mixed_agent.prs} (median ${formatCurrency(report.mixed_agent.median_usd)})`);
  }
  if (report.comparable_cells.length > 0) {
    lines.push(
      formatTable([
        ['PROJECT', 'SIZE', pair.baseline.toUpperCase(), pair.comparison.toUpperCase(), 'DIFF', 'RATIO'],
        ...report.comparable_cells.map(cell => [
          sanitizeTerminal(cell.project),
          cell.size_bucket,
          `${formatCurrency(cell.baseline.median_usd)} (${cell.baseline.prs})`,
          `${formatCurrency(cell.comparison.median_usd)} (${cell.comparison.prs})`,
          `${cell.median_diff_usd >= 0 ? '+' : '-'}${formatCurrency(Math.abs(cell.median_diff_usd))}`,
          cell.median_ratio !== null ? `${cell.median_ratio.toFixed(2)}x` : '-',
        ]),
      ]),
    );
  }
  return lines.join('\n');
}

function formatStat(stat: UsagePlanValueStat | null, format: (value: number) => string): string {
  if (!stat) return '-';
  return stat.min === stat.max ? `${format(stat.median)} (n=${stat.n})` : `${format(stat.median)} (${format(stat.min)}-${format(stat.max)}, n=${stat.n})`;
}

function formatShare(value: number | null): string {
  return value === null ? '-' : `${Math.round(value * 100)}%`;
}

function formatWindow(minutes: number | null): string {
  if (minutes === null) return '-';
  return minutes % 1440 === 0 ? `${minutes / 1440}d` : minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`;
}

export function formatUsagePlanValue(report: UsagePlanValueResponse): string {
  const dollars = (value: number) => `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const lines = [`Plan value: quota cycles overlapping ${report.range.date_from} to ${report.range.date_to}`];
  if (report.history.first_sampled_at === null) {
    lines.push('No quota history recorded yet. It is collected while AgentMonitor runs with provider quota collection on.');
  } else if (report.summaries.length === 0) {
    lines.push(`No quota cycles with movement in this range (history from ${report.history.first_sampled_at} to ${report.history.last_observed_at}).`);
  }
  if (!report.plan_prices.present) lines.push(`No plan price file at ${sanitizeTerminal(report.plan_prices.path)}: no price multiples.`);
  else if (!report.plan_prices.valid) lines.push(`Plan price file is invalid: ${sanitizeTerminal(report.plan_prices.errors.join('; '))}`);
  for (const account of report.accounts) {
    if (account.reason) lines.push(`${sanitizeTerminal(account.provider)}: ${sanitizeTerminal(account.reason)}`);
  }
  if (report.summaries.length > 0) {
    lines.push(formatTable([
      ['PROVIDER', 'POOL', 'WINDOW', 'PLAN', 'CYCLES', 'USD/100%', 'PRICE MULTIPLE', 'USED ELSEWHERE', 'UNEXPLAINED', 'FLOOR USD/100%', 'OBSERVED'],
      ...report.summaries.map(summary => {
        const states = [summary.open_cycles ? `${summary.open_cycles} open` : '', summary.ended_early_cycles ? `${summary.ended_early_cycles} ended early` : '',
          summary.unpriced_cycles ? `${summary.unpriced_cycles} unpriced` : ''].filter(Boolean);
        return [
          sanitizeTerminal(summary.provider),
          sanitizeTerminal(summary.bucket_id),
          formatWindow(summary.window_minutes),
          sanitizeTerminal(summary.plan ?? summary.plan_state.replaceAll('_', ' ')),
          `${summary.included_cycles}/${summary.cycles}${states.length ? ` (${states.join(', ')})` : ''}`,
          formatStat(summary.api_usd_per_100_percent, dollars),
          formatStat(summary.price_multiple, value => `${value.toFixed(2)}x`),
          String(summary.used_elsewhere_cycles),
          formatShare(summary.unexplained_share),
          formatStat(summary.api_usd_per_100_percent_floor, dollars),
          formatStat(summary.observed_fraction, value => `${Math.round(value * 100)}%`),
        ];
      }),
    ]));
    lines.push('USD/100% is API-rate dollars per 100% of a window over the quota movement this machine\'s usage explains, median (min-max, n) across included cycles. Windows mostly used by other machines or apps count under USED ELSEWHERE, not as low yields; FLOOR divides by all movement. See --json for definitions, limits and per-cycle rows.');
  }
  return lines.join('\n');
}

export function formatRows(rows: Array<Record<string, unknown>>, columns: string[]): string {
  if (rows.length === 0) return '(no rows)';
  return formatTable([
    columns.map(column => column.toUpperCase()),
    ...rows.map(row => columns.map(column => sanitizeTerminal(row[column] ?? '-'))),
  ]);
}
