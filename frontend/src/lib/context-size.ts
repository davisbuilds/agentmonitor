import type { AnalyticsContext, ChangeMarker, ContextAgent } from './api/client';
import type { DailyBar } from './components/ui/chart/daily-bars';

export interface ContextSizeRow {
  row: ContextAgent;
  /** Bar lengths as a percent of the largest median peak among the agents shown; null with no sizes. */
  startupPct: number | null;
  peakPct: number | null;
  /** The median start-up as a part of the median peak. */
  startupShare: number | null;
  /** One bar per day of the range: the median start-up of the sessions that started on it. */
  days: DailyBar[];
  /** Whether any day has a session to chart. */
  hasTrend: boolean;
  /** Days drawn at the top of the scale because they stand far above the rest. */
  daysAboveScale: number;
  /** Each charted day's true median start-up. */
  startupByDate: Map<string, number>;
}

const MIN_DAYS_FOR_SCALE = 4;

/**
 * The top of the daily scale when a day stands far above the rest: Tukey's upper fence over the
 * days that have a value. Null when no day does, or there are too few days to tell.
 */
function scaleCap(values: number[]): number | null {
  if (values.length < MIN_DAYS_FOR_SCALE) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = (p: number) => sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];
  const fence = rank(0.75) + 1.5 * (rank(0.75) - rank(0.25));
  return fence > rank(0.75) && sorted[sorted.length - 1] > fence ? fence : null;
}

export function contextSizeRows(data: AnalyticsContext | null, color: string, aboveColor: string): ContextSizeRow[] {
  const agents = data?.agents ?? [];
  const scale = Math.max(0, ...agents.map(row => row.peak_tokens?.median ?? 0));
  const pct = (value: number | undefined) => (value === undefined || scale === 0 ? null : (value / scale) * 100);
  return agents.map(row => {
    const startup = row.startup_tokens?.median;
    const peak = row.peak_tokens?.median;
    const startupByDate = new Map(row.daily.flatMap(day => (day.median_startup_tokens === null ? [] : [[day.date, day.median_startup_tokens] as const])));
    const cap = scaleCap([...startupByDate.values()]);
    const above = (value: number) => cap !== null && value > cap;
    return {
      row,
      startupPct: pct(startup),
      peakPct: pct(peak),
      startupShare: startup === undefined || !peak ? null : startup / peak,
      days: row.daily.map(day => {
        const value = day.median_startup_tokens ?? 0;
        return {
          date: day.date,
          segments: [above(value) ? { key: 'above', value: cap!, color: aboveColor } : { key: 'startup', value, color }],
        };
      }),
      hasTrend: startupByDate.size > 0,
      daysAboveScale: [...startupByDate.values()].filter(above).length,
      startupByDate,
    };
  });
}

/** The changes that could move one agent's start-up: its own models, and any instruction change. */
export function agentChangeMarkers(markers: ChangeMarker[] | null | undefined, agent: string): ChangeMarker[] {
  return (markers ?? []).filter(marker => marker.kind !== 'model' || marker.agent === agent);
}

export function contextCountsLabel(row: ContextAgent, minRequests: number): string {
  return [
    `${row.sessions.toLocaleString()} session${row.sessions === 1 ? '' : 's'}`,
    row.short_sessions > 0 ? `${row.short_sessions.toLocaleString()} under ${minRequests} requests` : '',
    row.unobservable_sessions > 0 ? `${row.unobservable_sessions.toLocaleString()} with no request sizes` : '',
  ].filter(Boolean).join(' · ');
}
