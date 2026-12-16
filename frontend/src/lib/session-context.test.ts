import { describe, expect, it } from 'vitest';
import type { FrictionSignal, SessionContextBucket, SessionContextSeries } from './api/client';
import { requestRange, sessionContextChart } from './session-context';

const bucket = (first: number, tokens: number, extra: Partial<SessionContextBucket> = {}): SessionContextBucket =>
  ({ first_request: first, requests: 1, max_tokens: tokens, at: null, ordinal: first * 10, compactions: 0, ...extra });
const series = (buckets: SessionContextBucket[], compactions = 0): SessionContextSeries => ({
  requests: buckets.reduce((sum, row) => sum + row.requests, 0),
  startup_tokens: buckets[0]?.max_tokens ?? null,
  peak_tokens: buckets.length > 0 ? Math.max(...buckets.map(row => row.max_tokens)) : null,
  buckets,
  compactions,
});
const describe_ = (signal: FrictionSignal) => `${signal.kind} ${signal.count}`;
const tokens = (value: number) => `${value / 1000}K`;
const chart = (data: SessionContextSeries, signals: FrictionSignal[] = []) => sessionContextChart(data, signals, 'grey', describe_, tokens);

describe('session context chart', () => {
  it('draws one bar per run, with the message it opens and a label naming its requests', () => {
    const result = chart(series([bucket(0, 40_000), bucket(1, 90_000, { requests: 3, ordinal: null }), bucket(4, 60_000)]))!;
    expect(result.bars).toEqual([
      { date: '0', segments: [{ key: 'context', value: 40_000, color: 'grey' }] },
      { date: '1', segments: [{ key: 'context', value: 90_000, color: 'grey' }] },
      { date: '4', segments: [{ key: 'context', value: 60_000, color: 'grey' }] },
    ]);
    expect([...result.ordinals]).toEqual([['0', 0], ['4', 40]]);
    expect([...result.labels.values()]).toEqual(['Request 1: 40K tokens', 'Requests 2–4: largest 90K tokens. No stored message to open', 'Request 5: 60K tokens']);
    expect(result.summary).toBe('5 requests · start-up 40K · peak 90K');
    expect([result.hasCompaction, result.hasFriction, result.markers.size]).toEqual([false, false, 0]);
  });

  it('marks the run a compaction follows and the run holding a friction signal', () => {
    const data = series([bucket(0, 40_000), bucket(1, 150_000, { compactions: 2 }), bucket(2, 45_000), bucket(3, 60_000)], 3);
    const result = chart(data, [
      { kind: 'interruptions', count: 2, ordinal: 25 },
      { kind: 'failure_streak', count: 4, ordinal: 30 },
      { kind: 'interruptions', count: 1, ordinal: null },
    ])!;
    expect([...result.markers]).toEqual([
      ['1', [{ shape: 'square', label: '2 compactions follow' }]],
      ['2', [{ shape: 'diamond', label: 'interruptions 2' }]],
      ['3', [{ shape: 'diamond', label: 'failure_streak 4' }]],
    ]);
    expect(result.summary).toBe('4 requests · start-up 40K · peak 150K · 3 compactions');
    expect([result.hasCompaction, result.hasFriction]).toEqual([true, true]);
  });

  it('places a signal before the first known message on the first run, and skips runs with no known message', () => {
    const data = series([bucket(0, 40_000, { ordinal: 5 }), bucket(1, 50_000, { ordinal: null }), bucket(2, 60_000, { ordinal: 20 })]);
    expect([...chart(data, [{ kind: 'interruptions', count: 1, ordinal: 2 }])!.markers.keys()]).toEqual(['0']);
    expect([...chart(data, [{ kind: 'interruptions', count: 1, ordinal: 19 }])!.markers.keys()]).toEqual(['0']);
    expect([...chart(data, [{ kind: 'interruptions', count: 1, ordinal: 20 }])!.markers.keys()]).toEqual(['2']);
  });

  it('is absent for a session with fewer than two requests', () => {
    expect(chart(series([]))).toBeNull();
    expect(chart(series([bucket(0, 40_000)]))).toBeNull();
  });

  it('names a run by its requests, counted from one', () => {
    expect(requestRange(bucket(0, 1))).toBe('Request 1');
    expect(requestRange(bucket(6, 1, { requests: 6 }))).toBe('Requests 7–12');
  });
});
