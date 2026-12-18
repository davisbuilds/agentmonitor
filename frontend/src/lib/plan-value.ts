import type { UsagePlanValue, UsagePlanValueCycle, UsagePlanValueStat, UsagePlanValueSummary } from './api/client';
import { formatModelName } from './format';

export type PlanValueEmptyState = 'no_history' | 'no_cycles' | null;
type StatKind = 'usd' | 'multiple' | 'percent';

const PROVIDER_ORDER = ['claude', 'codex', 'antigravity'];
const PROVIDER_LABELS: Record<string, string> = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' };

export function providerLabel(provider: string): string {
  return PROVIDER_LABELS[provider] ?? provider;
}

export function windowLabel(minutes: number | null): string {
  if (minutes === null) return 'Unknown window';
  if (minutes === 10080) return 'Weekly';
  if (minutes % 1440 === 0) return `${minutes / 1440}-day`;
  if (minutes % 60 === 0) return `${minutes / 60}-hour`;
  return `${minutes}-minute`;
}

function grouped(value: number, digits: number): string {
  return value.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

export function planValueCost(value: number): string {
  if (value === 0) return '$0.00';
  if (value < 0.01) return '<$0.01';
  return `$${grouped(value, 2)}`;
}

export function formatPlanValue(value: number, kind: StatKind): string {
  if (kind === 'usd') return value >= 100 ? `$${grouped(value, 0)}` : `$${value.toFixed(2)}`;
  if (kind === 'multiple') return `${value.toFixed(1)}×`;
  return `${Math.round(value * 100)}%`;
}

/** A summary figure as median, its range when cycles differ, and how many cycles it rests on. */
export function planValueStat(stat: UsagePlanValueStat | null, kind: StatKind): { median: string; range: string | null; n: number } | null {
  if (!stat) return null;
  const [min, max] = [formatPlanValue(stat.min, kind), formatPlanValue(stat.max, kind)];
  return { median: formatPlanValue(stat.median, kind), range: min === max ? null : `${min}–${max}`, n: stat.n };
}

export function planLabel(row: Pick<UsagePlanValueSummary, 'plan' | 'plan_state'>): string {
  if (row.plan_state === 'straddles_plan_change') return 'Plan changed';
  if (row.plan_state === 'partially_declared') return `${row.plan ?? 'Plan'} (partly declared)`;
  return row.plan ?? 'Plan unknown';
}

/** Why a cycle is left out of its summary, or null when it is included. */
export function cycleNote(cycle: UsagePlanValueCycle, minimumPoints: number): string | null {
  if (cycle.in_summary) return null;
  if (cycle.plan_state === 'straddles_plan_change') return 'Plan changed during this window';
  if (cycle.plan_state === 'partially_declared') return 'Plan prices cover only part of this window';
  if (cycle.yield_blocker === 'pool_models_unknown') return 'Models this pool meters are unknown';
  if (cycle.yield_blocker === 'movement_below_minimum') return `Quota moved under ${minimumPoints} points`;
  return 'Left out';
}

export function topModel(cycle: UsagePlanValueCycle): string | null {
  const [first] = cycle.usage.models;
  if (!first || first.cost_share === null) return null;
  const name = formatModelName(first.model);
  return cycle.usage.models.length === 1 ? name : `${name} ${Math.round(first.cost_share * 100)}%`;
}

/** The UTC calendar days a window covers: its start through the day before it resets. */
export function cycleDays(cycle: Pick<UsagePlanValueCycle, 'window_start' | 'resets_at'>): { from: string; to: string } {
  return { from: cycle.window_start.slice(0, 10), to: new Date(Date.parse(cycle.resets_at) - 1).toISOString().slice(0, 10) };
}

/** The days from a summary's first window start through its last window's end. */
export function summaryDays(summary: UsagePlanValueSummary): { from: string; to: string } | null {
  const first = summary.cycle_rows[0];
  const last = summary.cycle_rows.at(-1);
  if (!first || !last) return null;
  return { from: cycleDays(first).from, to: cycleDays(last).to };
}

export function planValueEmptyState(report: UsagePlanValue | null): PlanValueEmptyState {
  if (!report) return null;
  if (report.history.first_sampled_at === null) return 'no_history';
  if (report.summaries.length === 0) return 'no_cycles';
  return null;
}

/**
 * Summaries per provider, known providers first. Within a provider, shorter
 * windows first, then pool, then the earliest reset, so a plan change reads
 * top to bottom in the order it happened.
 */
export function planValueGroups(report: UsagePlanValue | null): Array<{ provider: string; summaries: UsagePlanValueSummary[] }> {
  if (!report) return [];
  const byProvider = new Map<string, UsagePlanValueSummary[]>();
  for (const summary of report.summaries) byProvider.set(summary.provider, [...(byProvider.get(summary.provider) ?? []), summary]);
  const rank = (provider: string) => {
    const index = PROVIDER_ORDER.indexOf(provider);
    return index === -1 ? PROVIDER_ORDER.length : index;
  };
  return [...byProvider]
    .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
    .map(([provider, summaries]) => ({
      provider,
      summaries: [...summaries].sort((a, b) => (a.window_minutes ?? Infinity) - (b.window_minutes ?? Infinity)
        || a.bucket_id.localeCompare(b.bucket_id) || a.first_reset.localeCompare(b.first_reset)),
    }));
}
