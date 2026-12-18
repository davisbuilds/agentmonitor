import { describe, expect, it } from 'vitest';
import type { UsagePlanValue, UsagePlanValueCycle, UsagePlanValueSummary } from './api/client';
import { cycleDays, cycleNote, planLabel, planValueCost, summaryDays, planValueEmptyState, planValueGroups, planValueStat, topModel, windowLabel } from './plan-value';

function cycle(overrides: Partial<UsagePlanValueCycle> = {}): UsagePlanValueCycle {
  return {
    provider: 'claude', bucket_id: 'secondary', window_minutes: 10080, account: null,
    window_start: '2026-06-15T00:00:00.000Z', resets_at: '2026-06-22T00:00:00.000Z', open: false,
    plan: 'Fixture Max', plan_source: 'declared', plan_state: 'single', plan_conflict: null, sources: ['fixture'], runs: 1,
    observed_fraction: 0.01, first_used_percent: 0, peak_used_percent: 50, movement_points: 50, unexplained_points: 0, unexplained_share: 0,
    decreases: { count: 0, largest_points: 0 },
    usage: { events: 2, unpriced_events: 0, api_usd: 75, tokens: { input: 1, output: 1, cache_read: 0, cache_write: 0 },
      models: [{ model: 'claude-opus-4-1', events: 2, api_usd: 75, tokens: 2, cost_share: 1 }] },
    api_usd_per_100_percent: 150, api_usd_per_100_percent_explained: 150, yield_blocker: null, price: null, in_summary: true,
    ...overrides,
  };
}

function summary(overrides: Partial<UsagePlanValueSummary> = {}): UsagePlanValueSummary {
  return {
    provider: 'claude', bucket_id: 'secondary', window_minutes: 10080, account: null, plan: 'Fixture Max', plan_sources: ['declared'],
    plan_state: 'single', cycles: 1, included_cycles: 1, open_cycles: 0, excluded: {},
    first_reset: '2026-06-22T00:00:00.000Z', last_reset: '2026-06-22T00:00:00.000Z',
    api_usd_per_100_percent: { n: 1, median: 150, min: 150, max: 150 }, api_usd_per_100_percent_explained: null,
    observed_fraction: null, movement_points: 50, unexplained_points: 0, unexplained_share: 0, api_usd: 75,
    price_multiple: null, price_multiple_explained: null, cycle_rows: [cycle()],
    ...overrides,
  };
}

function report(overrides: Partial<UsagePlanValue> = {}): UsagePlanValue {
  return {
    range: { date_from: '2026-06-01', date_to: '2026-06-30', defaulted: false, from: '', to_exclusive: '' },
    analyzed_at: '2026-07-01T00:00:00.000Z',
    history: { rows_read: 4, usage_rows_read: 2, first_sampled_at: '2026-06-01T00:00:00.000Z', last_observed_at: '2026-06-30T00:00:00.000Z' },
    plan_prices: { path: '/tmp/plan-prices.json', present: false, valid: true, errors: [], periods: 0 },
    accounts: [], summaries: [summary()], pools: [], plan_conflicts: [],
    parameters: { harness_by_provider: {}, reset_tolerance_seconds: 60, handoff_max_gap_minutes: 15, usage_lag_minutes: 5, minimum_movement_points: 5, price_convention: '' },
    definitions: {}, limits: [],
    ...overrides,
  };
}

describe('plan value view helpers', () => {
  it('shows a range and the cycle count beside every median, and no range when cycles agree', () => {
    expect(planValueStat({ n: 3, median: 125, min: 100, max: 150 }, 'usd')).toEqual({ median: '$125', range: '$100–$150', n: 3 });
    expect(planValueStat({ n: 1, median: 33.33, min: 33.33, max: 33.33 }, 'usd')).toEqual({ median: '$33.33', range: null, n: 1 });
    expect(planValueStat({ n: 2, median: 5.21, min: 4.17, max: 6.25 }, 'multiple')).toEqual({ median: '5.2×', range: '4.2×–6.3×', n: 2 });
    expect(planValueStat({ n: 2, median: 0.0131, min: 0.0119, max: 0.0143 }, 'percent')).toEqual({ median: '1%', range: null, n: 2 });
    expect(planValueStat(null, 'usd')).toBeNull();
    expect(planValueStat({ n: 2, median: 1177, min: 580.6, max: 1774.4 }, 'usd')).toEqual({ median: '$1,177', range: '$581–$1,774', n: 2 });
    expect(planValueStat({ n: 1, median: 12345.6, min: 12345.6, max: 12345.6 }, 'usd')).toEqual({ median: '$12,346', range: null, n: 1 });
  });

  it('names plan states so a plan change reads as one', () => {
    expect(planLabel(summary())).toBe('Fixture Max');
    expect(planLabel(summary({ plan: null, plan_state: 'unknown' }))).toBe('Plan unknown');
    expect(planLabel(summary({ plan: null, plan_state: 'straddles_plan_change' }))).toBe('Plan changed');
    expect(planLabel(summary({ plan: 'Fixture Pro', plan_state: 'partially_declared' }))).toBe('Fixture Pro (partly declared)');
  });

  it('says why a cycle is left out of its summary', () => {
    expect(cycleNote(cycle(), 5)).toBeNull();
    expect(cycleNote(cycle({ in_summary: false, plan_state: 'straddles_plan_change' }), 5)).toBe('Plan changed during this window');
    expect(cycleNote(cycle({ in_summary: false, yield_blocker: 'movement_below_minimum' }), 5)).toBe('Quota moved under 5 points');
  });

  it('tells no history from no cycles in the range', () => {
    expect(planValueEmptyState(report({ summaries: [], history: { rows_read: 0, usage_rows_read: 0, first_sampled_at: null, last_observed_at: null } })))
      .toBe('no_history');
    expect(planValueEmptyState(report({ summaries: [] }))).toBe('no_cycles');
    expect(planValueEmptyState(report())).toBeNull();
  });

  it('orders providers, then shorter windows, then plans by when they started', () => {
    const groups = planValueGroups(report({ summaries: [
      summary({ provider: 'codex', bucket_id: 'primary', window_minutes: 300 }),
      summary({ plan: 'Fixture Max', first_reset: '2026-06-22T00:00:00.000Z' }),
      summary({ bucket_id: 'primary', window_minutes: 300 }),
      summary({ plan: 'Fixture Pro', first_reset: '2026-06-08T00:00:00.000Z' }),
    ] }));
    expect(groups.map(group => group.provider)).toEqual(['claude', 'codex']);
    expect(groups[0].summaries.map(entry => `${windowLabel(entry.window_minutes)} ${entry.plan}`))
      .toEqual(['5-hour Fixture Max', 'Weekly Fixture Pro', 'Weekly Fixture Max']);
  });

  it('names the top model with its share only when the cycle used more than one', () => {
    expect(topModel(cycle())).toBe('claude-opus-4-1');
    expect(topModel(cycle({ usage: { ...cycle().usage, models: [
      { model: 'claude-opus-4-1', events: 1, api_usd: 3, tokens: 1, cost_share: 0.75 },
      { model: 'claude-sonnet-4-5', events: 1, api_usd: 1, tokens: 1, cost_share: 0.25 },
    ] } }))).toBe('claude-opus-4-1 75%');
    expect(topModel(cycle({ usage: { ...cycle().usage, models: [] } }))).toBeNull();
  });

  it('spans windows from their start to the day before they reset', () => {
    expect(cycleDays(cycle())).toEqual({ from: '2026-06-15', to: '2026-06-21' });
    expect(summaryDays(summary({ cycle_rows: [cycle({ window_start: '2026-06-08T00:00:00.000Z', resets_at: '2026-06-15T00:00:00.000Z' }), cycle()] })))
      .toEqual({ from: '2026-06-08', to: '2026-06-21' });
    expect(summaryDays(summary({ cycle_rows: [] }))).toBeNull();
  });

  it('groups the thousands of a window\'s API dollars the way the figures beside it do', () => {
    expect(planValueCost(1177.5)).toBe('$1,177.50');
    expect(planValueCost(75)).toBe('$75.00');
    expect(planValueCost(0)).toBe('$0.00');
    expect(planValueCost(0.004)).toBe('<$0.01');
  });
});
