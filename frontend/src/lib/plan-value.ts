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

const percentOf = (value: number | null) => `${Math.round((value ?? 0) * 100)}%`;

const usedElsewhereNote = (cycle: UsagePlanValueCycle) => `Used elsewhere: ${percentOf(cycle.unexplained_share)} of movement had no usage here`;

function unpricedNote(cycle: UsagePlanValueCycle): string {
  const { unpriced_token_share: tokens, unpriced_event_share: calls } = cycle.usage;
  return (tokens ?? 0) >= (calls ?? 0)
    ? `Dollars incomplete: ${percentOf(tokens)} of tokens have no price`
    : `Dollars incomplete: ${percentOf(calls)} of calls have no price`;
}

function reasonNote(cycle: UsagePlanValueCycle, minimumPoints: number): string | null {
  switch (cycle.excluded_reason) {
    case null: return null;
    case 'straddles_plan_change': return 'Plan changed during this window';
    case 'partially_declared': return 'Plan prices cover only part of this window';
    case 'pool_models_unknown': return 'Models this pool meters are unknown';
    case 'movement_below_minimum':
      return cycle.movement_points < minimumPoints ? `Quota moved under ${minimumPoints} points` : `Usage here explains under ${minimumPoints} points`;
    case 'used_elsewhere': return usedElsewhereNote(cycle);
    case 'unpriced_usage': return unpricedNote(cycle);
    default: return 'Left out';
  }
}

/**
 * Why a cycle is left out of its summary, first reason first, then whether it
 * was used elsewhere or has unpriced usage when another reason came first.
 * Empty when it is included.
 */
export function cycleNotes(cycle: UsagePlanValueCycle, minimumPoints: number): string[] {
  const notes = [reasonNote(cycle, minimumPoints)];
  if (cycle.used_elsewhere && cycle.excluded_reason !== 'used_elsewhere') notes.push(usedElsewhereNote(cycle));
  if (cycle.unpriced_usage && cycle.excluded_reason !== 'unpriced_usage') notes.push(unpricedNote(cycle));
  return notes.filter((note): note is string => note !== null);
}

/** How a window that ended before its reset ended, or null for an open or normally reset window. */
export function cycleEnding(cycle: Pick<UsagePlanValueCycle, 'ended'>): string | null {
  if (cycle.ended === 'superseded') return 'Ended early: new window';
  if (cycle.ended === 'plan_changed') return 'Ended early: plan changed';
  return null;
}

/** One line of a window's dollars and what they yielded, for the stacked layout. */
export function cycleFigures(cycle: UsagePlanValueCycle): string {
  const parts = [`${planValueCost(cycle.usage.api_usd)} API`];
  if (cycle.api_usd_per_100_percent !== null) parts[0] += ` → ${formatPlanValue(cycle.api_usd_per_100_percent, 'usd')} per 100%`;
  if (cycle.price?.multiple != null) parts.push(formatPlanValue(cycle.price.multiple, 'multiple'));
  if (cycle.api_usd_per_100_percent_floor !== null) parts.push(`floor ${formatPlanValue(cycle.api_usd_per_100_percent_floor, 'usd')}`);
  return parts.join(' · ');
}

export function topModel(cycle: UsagePlanValueCycle): string | null {
  const [first] = cycle.usage.models;
  if (!first || first.cost_share === null) return null;
  const name = formatModelName(first.model);
  return cycle.usage.models.length === 1 ? name : `${name} ${Math.round(first.cost_share * 100)}%`;
}

/**
 * The UTC calendar days a window covers: its start through the day before it
 * ended, which for a window replaced early is when that was seen, not its
 * nominal reset.
 */
export function cycleDays(cycle: Pick<UsagePlanValueCycle, 'window_start' | 'resets_at' | 'ended_at'>): { from: string; to: string } {
  const end = Date.parse(cycle.ended_at ?? cycle.resets_at);
  return { from: cycle.window_start.slice(0, 10), to: new Date(end - 1).toISOString().slice(0, 10) };
}

/** The days from a summary's earliest window start through its latest window end. */
export function summaryDays(summary: UsagePlanValueSummary): { from: string; to: string } | null {
  if (summary.cycle_rows.length === 0) return null;
  const days = summary.cycle_rows.map(cycleDays);
  return {
    from: days.reduce((first, day) => day.from < first ? day.from : first, days[0].from),
    to: days.reduce((last, day) => day.to > last ? day.to : last, days[0].to),
  };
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
