import { describe, expect, it } from 'vitest';
import { agentChangeMarkers, contextCountsLabel, contextSizeRows } from './context-size';
import type { AnalyticsContext, ChangeMarker, ContextAgent } from './api/client';

const agent = (name: string, over: Partial<ContextAgent> = {}): ContextAgent => ({
  agent: name,
  sessions: 3,
  short_sessions: 0,
  unobservable_sessions: 0,
  startup_tokens: { p25: 30_000, median: 40_000, p75: 50_000 },
  peak_tokens: { p25: 80_000, median: 100_000, p75: 300_000 },
  largest: [],
  composition: null,
  daily: [
    { date: '2026-03-02', sessions: 2, median_startup_tokens: 40_000 },
    { date: '2026-03-03', sessions: 0, median_startup_tokens: null },
  ],
  ...over,
});
const data = (...agents: ContextAgent[]): AnalyticsContext => ({ min_requests: 3, agents });

describe('contextSizeRows', () => {
  it('draws every agent against the largest median peak, so agents compare on one scale', () => {
    const rows = contextSizeRows(data(
      agent('claude'),
      agent('codex', { startup_tokens: { p25: 20_000, median: 25_000, p75: 30_000 }, peak_tokens: { p25: 150_000, median: 250_000, p75: 300_000 } }),
    ), 'c', 'over');
    expect(rows.map(row => [row.row.agent, row.startupPct, row.peakPct, row.startupShare])).toEqual([
      ['claude', 16, 40, 0.4],
      ['codex', 10, 100, 0.1],
    ]);
  });

  it('charts the median start-up on every day, an idle day as an empty bar', () => {
    const [row] = contextSizeRows(data(agent('claude')), 'c', 'over');
    expect(row.days).toEqual([
      { date: '2026-03-02', segments: [{ key: 'startup', value: 40_000, color: 'c' }] },
      { date: '2026-03-03', segments: [{ key: 'startup', value: 0, color: 'c' }] },
    ]);
    expect(row.hasTrend).toBe(true);
  });

  it('draws a day far above the rest at the top of the scale, in its own colour, so one inherited session cannot flatten the chart', () => {
    const daily = [40_000, 44_000, null, 50_000, 54_000, 425_000].map((median, index) => ({
      date: `2026-03-0${index + 1}`, sessions: median === null ? 0 : 1, median_startup_tokens: median,
    }));
    const [row] = contextSizeRows(data(agent('claude', { daily })), 'c', 'over');
    expect(row.days.map(day => day.segments.map(segment => [segment.key, segment.value, segment.color]))).toEqual([
      [['startup', 40_000, 'c']], [['startup', 44_000, 'c']], [['startup', 0, 'c']], [['startup', 50_000, 'c']],
      [['startup', 54_000, 'c']], [['above', 69_000, 'over']],
    ]);
    expect(row.daysAboveScale).toBe(1);
    expect(row.startupByDate.get('2026-03-06')).toBe(425_000);
  });

  it('still caps a far day when the other days are identical', () => {
    const daily = [40_000, 40_000, 40_000, 425_000].map((median, index) => ({ date: `2026-03-0${index + 1}`, sessions: 1, median_startup_tokens: median }));
    const [row] = contextSizeRows(data(agent('claude', { daily })), 'c', 'over');
    expect(row.days.map(day => day.segments.map(segment => [segment.key, segment.value]))).toEqual([
      [['startup', 40_000]], [['startup', 40_000]], [['startup', 40_000]], [['above', 40_000]],
    ]);
    expect(row.daysAboveScale).toBe(1);
  });

  it('leaves the scale alone when no day stands apart, or there are too few days to tell', () => {
    const steady = [40_000, 44_000, 50_000, 54_000, 60_000].map((median, index) => ({ date: `2026-03-0${index + 1}`, sessions: 1, median_startup_tokens: median }));
    const few = [40_000, 40_000, 425_000].map((median, index) => ({ date: `2026-03-0${index + 1}`, sessions: 1, median_startup_tokens: median }));
    for (const daily of [steady, few]) {
      const [row] = contextSizeRows(data(agent('claude', { daily })), 'c', 'over');
      expect(row.daysAboveScale).toBe(0);
      expect(row.days.map(day => day.segments[0].value)).toEqual(daily.map(day => day.median_startup_tokens));
    }
  });

  it('keeps an agent with no measured session, without bars or a trend', () => {
    const [row] = contextSizeRows(data(agent('antigravity', {
      sessions: 0, short_sessions: 1, startup_tokens: null, peak_tokens: null,
      daily: [{ date: '2026-03-02', sessions: 0, median_startup_tokens: null }],
    })), 'c', 'over');
    expect([row.startupPct, row.peakPct, row.startupShare, row.hasTrend]).toEqual([null, null, null, false]);
    expect(contextSizeRows(null, 'c', 'over')).toEqual([]);
  });
});

describe('context segments', () => {
  const sizes = { startup_tokens: { p25: 20_000, median: 25_000, p75: 30_000 }, peak_tokens: { p25: 150_000, median: 250_000, p75: 300_000 } };
  const growth = { user: 0.1, assistant: 0.1, tool_calls: 0.2, tool_output: 0.5, harness: 0.1 };
  const shape = (segments: Array<{ part: string; tokens: number; pct: number }>) =>
    segments.map(segment => [segment.part, Math.round(segment.tokens), Math.round(segment.pct * 10) / 10]);

  it('splits start-up into the harness, the user\'s own files and the first prompt, and the peak by what was added', () => {
    const [row] = contextSizeRows(data(agent('codex', {
      ...sizes,
      composition: { sessions: 3, startup: { instructions: 0.1, skills: 0.2, memory: 0, prompt: 0.1, rest: 0.6 }, growth },
    })), 'c', 'over');
    expect(shape(row.startupSegments)).toEqual([['harness', 15_000, 6], ['yours', 7_500, 3], ['messages', 2_500, 1]]);
    expect(shape(row.peakSegments)).toEqual([
      ['harness', 15_000, 6], ['yours', 7_500, 3], ['messages', 47_500, 19],
      ['tool_calls', 45_000, 18], ['tool_output', 112_500, 45], ['notices', 22_500, 9],
    ]);
    expect(row.yours).toEqual({ tokens: 7_500, instructions: 2_500, skills: 5_000, memory: 0, ofStartup: 0.3, ofPeak: 0.03 });
  });

  it('leaves start-up unsplit, apart from the first prompt, when the transcript records no instruction blocks', () => {
    const [row] = contextSizeRows(data(agent('claude', {
      ...sizes,
      composition: { sessions: 3, startup: { instructions: null, skills: null, memory: null, prompt: 0.02, rest: 0.98 }, growth },
    })), 'c', 'over');
    expect(shape(row.startupSegments)).toEqual([['unsplit', 24_500, 9.8], ['messages', 500, 0.2]]);
    expect(row.peakSegments.map(segment => segment.part)).toEqual(['unsplit', 'messages', 'tool_calls', 'tool_output', 'notices']);
    expect(row.yours).toBeNull();
  });

  it('draws one unsplit stretch for whatever has no estimate', () => {
    const [bare] = contextSizeRows(data(agent('claude', { ...sizes })), 'c', 'over');
    expect(shape(bare.startupSegments)).toEqual([['unsplit', 25_000, 10]]);
    expect(shape(bare.peakSegments)).toEqual([['unsplit', 250_000, 100]]);

    const [quiet] = contextSizeRows(data(agent('codex', {
      ...sizes,
      composition: { sessions: 1, startup: { instructions: 0.2, skills: null, memory: null, prompt: 0, rest: 0.8 }, growth: null },
    })), 'c', 'over');
    expect(shape(quiet.peakSegments)).toEqual([['harness', 20_000, 8], ['yours', 5_000, 2], ['unsplit', 225_000, 90]]);
    expect(quiet.yours).toEqual({ tokens: 5_000, instructions: 5_000, skills: null, memory: null, ofStartup: 0.2, ofPeak: 0.02 });

    const [none] = contextSizeRows(data(agent('antigravity', { startup_tokens: null, peak_tokens: null })), 'c', 'over');
    expect([none.startupSegments, none.peakSegments, none.yours]).toEqual([[], [], null]);
  });

  it('lists a part once under the bars when it is drawn in two stretches', () => {
    const [row] = contextSizeRows(data(agent('claude', {
      ...sizes,
      composition: { sessions: 1, startup: { instructions: null, skills: null, memory: null, prompt: 0.02, rest: 0.98 }, growth: null },
    })), 'c', 'over');
    expect(row.peakSegments.map(segment => segment.part)).toEqual(['unsplit', 'messages', 'unsplit']);
    expect(row.peakParts.map(item => [item.part, Math.round(item.tokens)])).toEqual([['unsplit', 249_500], ['messages', 500]]);
  });
});

describe('agentChangeMarkers', () => {
  it('keeps an agent its own model changes and every instruction change', () => {
    const markers = [
      { kind: 'model', date: '2026-03-02', at: '2026-03-02T00:00:00Z', agent: 'claude', model: 'a' },
      { kind: 'model', date: '2026-03-03', at: '2026-03-03T00:00:00Z', agent: 'codex', model: 'b' },
      { kind: 'instructions', date: '2026-03-04', project: 'demo', files: ['AGENTS.md'], commits: [] },
    ] as unknown as ChangeMarker[];
    expect(agentChangeMarkers(markers, 'claude').map(marker => marker.date)).toEqual(['2026-03-02', '2026-03-04']);
    expect(agentChangeMarkers(null, 'claude')).toEqual([]);
  });
});

describe('contextCountsLabel', () => {
  it('counts the measured sessions and names what was left out', () => {
    expect(contextCountsLabel(agent('claude'), 3)).toBe('3 sessions');
    expect(contextCountsLabel(agent('claude', { sessions: 1, short_sessions: 2, unobservable_sessions: 4 }), 3))
      .toBe('1 session · 2 under 3 requests · 4 with no request sizes');
  });
});
