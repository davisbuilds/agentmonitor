import type { AnalyticsContext, ChangeMarker, ContextAgent } from './api/client';
import type { DailyBar } from './components/ui/chart/daily-bars';

/**
 * What a stretch of a context bar is. `harness` is the harness's own prompt and tool definitions;
 * `unsplit` is a stretch the transcript cannot break down.
 */
export type ContextPart = 'harness' | 'unsplit' | 'yours' | 'messages' | 'tool_calls' | 'tool_output' | 'notices';

export interface ContextSegment {
  part: ContextPart;
  tokens: number;
  /** Length as a percent of the scale the agents share. */
  pct: number;
}

/** The user's instruction files, skill list and memory at the median start-up, in tokens. */
export interface ContextYours {
  tokens: number;
  instructions: number | null;
  skills: number | null;
  memory: number | null;
  ofStartup: number;
  ofPeak: number;
}

export interface ContextSizeRow {
  row: ContextAgent;
  /** The median start-up and median peak, each split by what the composition estimate attributes to it. */
  startupSegments: ContextSegment[];
  peakSegments: ContextSegment[];
  /** The peak's parts for the list under the bars: each once, however many stretches it is drawn in. */
  peakParts: Array<Pick<ContextSegment, 'part' | 'tokens'>>;
  /** Null when the agent's transcripts do not record those blocks. */
  yours: ContextYours | null;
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

type PartTokens = Array<[ContextPart, number]>;

/** Adjacent stretches of one part drawn as one, and empty ones left out. */
function toSegments(parts: PartTokens, scale: number): ContextSegment[] {
  const segments: ContextSegment[] = [];
  for (const [part, tokens] of parts) {
    if (!(tokens > 0)) continue;
    const last = segments[segments.length - 1];
    if (last?.part === part) last.tokens += tokens;
    else segments.push({ part, tokens, pct: 0 });
  }
  return segments.map(segment => ({ ...segment, pct: (segment.tokens / scale) * 100 }));
}

function toParts(segments: ContextSegment[]): ContextSizeRow['peakParts'] {
  const tokens = new Map<ContextPart, number>();
  for (const segment of segments) tokens.set(segment.part, (tokens.get(segment.part) ?? 0) + segment.tokens);
  return [...tokens].map(([part, total]) => ({ part, tokens: total }));
}

function contextSegments(row: ContextAgent, scale: number): Pick<ContextSizeRow, 'startupSegments' | 'peakSegments' | 'peakParts' | 'yours'> {
  const startup = row.startup_tokens?.median;
  const peak = row.peak_tokens?.median;
  if (startup === undefined || peak === undefined || scale === 0) return { startupSegments: [], peakSegments: [], peakParts: [], yours: null };

  const share = row.composition?.startup;
  const recorded = share !== undefined && (share.instructions !== null || share.skills !== null || share.memory !== null);
  const instructions = share?.instructions == null ? null : share.instructions * startup;
  const skills = share?.skills == null ? null : share.skills * startup;
  const memory = share?.memory == null ? null : share.memory * startup;
  const yours = (instructions ?? 0) + (skills ?? 0) + (memory ?? 0);
  const atStartup: PartTokens = share
    ? [[recorded ? 'harness' : 'unsplit', share.rest * startup], ['yours', yours], ['messages', share.prompt * startup]]
    : [['unsplit', startup]];

  const grown = Math.max(0, peak - startup);
  const growth = row.composition?.growth;
  const added: PartTokens = growth
    ? [
        ['messages', (growth.user + growth.assistant) * grown],
        ['tool_calls', growth.tool_calls * grown],
        ['tool_output', growth.tool_output * grown],
        ['notices', growth.harness * grown],
      ]
    : [['unsplit', grown]];

  const peakSegments = toSegments([...atStartup, ...added], scale);
  return {
    startupSegments: toSegments(atStartup, scale),
    peakSegments,
    peakParts: toParts(peakSegments),
    yours: recorded ? { tokens: yours, instructions, skills, memory, ofStartup: yours / startup, ofPeak: peak > 0 ? yours / peak : 0 } : null,
  };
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
  return sorted[sorted.length - 1] > fence ? fence : null;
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
      ...contextSegments(row, scale),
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
