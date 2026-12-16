import type { FrictionSignal, SessionContextBucket, SessionContextSeries } from './api/client';
import type { DailyBar, DayMarkerGlyph } from './components/ui/chart';

export interface SessionContextChart {
  /** One bar per run of requests, keyed by the run's position. */
  bars: DailyBar[];
  markers: Map<string, DayMarkerGlyph[]>;
  /** The message each bar opens; absent when not known. */
  ordinals: Map<string, number>;
  labels: Map<string, string>;
  summary: string;
  hasCompaction: boolean;
  hasFriction: boolean;
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;

/** `Request 7`, or `Requests 7–12` for a run of several, counted from one. */
export function requestRange(bucket: SessionContextBucket): string {
  const first = bucket.first_request + 1;
  return bucket.requests === 1 ? `Request ${first}` : `Requests ${first}–${first + bucket.requests - 1}`;
}

/** A session's context as bars with compaction and friction marks; null with fewer than two requests. */
export function sessionContextChart(
  series: SessionContextSeries,
  signals: FrictionSignal[],
  color: string,
  describe: (signal: FrictionSignal) => string,
  tokens: (value: number) => string,
): SessionContextChart | null {
  if (series.requests < 2 || series.startup_tokens === null || series.peak_tokens === null) return null;

  const key = (bucket: SessionContextBucket) => String(bucket.first_request);
  const markers = new Map<string, DayMarkerGlyph[]>();
  const mark = (bucket: SessionContextBucket, glyph: DayMarkerGlyph) => markers.set(key(bucket), [...(markers.get(key(bucket)) ?? []), glyph]);
  const ordinals = new Map<string, number>();
  const labels = new Map<string, string>();
  for (const bucket of series.buckets) {
    if (bucket.ordinal !== null) ordinals.set(key(bucket), bucket.ordinal);
    labels.set(key(bucket), `${requestRange(bucket)}: ${bucket.requests === 1 ? '' : 'largest '}${tokens(bucket.max_tokens)} tokens${bucket.ordinal === null ? '. No stored message to open' : ''}`);
    if (bucket.compactions > 0) {
      mark(bucket, { shape: 'square', label: bucket.compactions === 1 ? 'A compaction follows' : `${bucket.compactions} compactions follow` });
    }
  }

  const placed = series.buckets.filter(bucket => bucket.ordinal !== null);
  let hasFriction = false;
  for (const signal of signals) {
    if (signal.ordinal === null || placed.length === 0) continue;
    const at = signal.ordinal;
    const holder = placed.findLast(bucket => (bucket.ordinal as number) <= at) ?? placed[0];
    mark(holder, { shape: 'diamond', label: describe(signal) });
    hasFriction = true;
  }

  return {
    bars: series.buckets.map(bucket => ({ date: key(bucket), segments: [{ key: 'context', value: bucket.max_tokens, color }] })),
    markers,
    ordinals,
    labels,
    summary: [
      plural(series.requests, 'request'),
      `start-up ${tokens(series.startup_tokens)}`,
      `peak ${tokens(series.peak_tokens)}`,
      ...(series.compactions > 0 ? [plural(series.compactions, 'compaction')] : []),
    ].join(' · '),
    hasCompaction: series.buckets.some(bucket => bucket.compactions > 0),
    hasFriction,
  };
}
