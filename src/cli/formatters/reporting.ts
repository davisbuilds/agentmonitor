import { formatTable, sanitizeTerminal } from '../output.js';
import type { AnalyticsContext, AnalyticsOutcomeComparison, AnalyticsOverview, UsageFacets, UsageOverview } from '../../api/v2/types.js';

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

export function formatRows(rows: Array<Record<string, unknown>>, columns: string[]): string {
  if (rows.length === 0) return '(no rows)';
  return formatTable([
    columns.map(column => column.toUpperCase()),
    ...rows.map(row => columns.map(column => sanitizeTerminal(row[column] ?? '-'))),
  ]);
}
