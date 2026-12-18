import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzePlanYieldRows, type UsageEvent } from '../src/usage/plan-yield.js';
import type { BucketRow } from '../src/usage/quota-segments.js';

const MINUTE = 60_000;
const WINDOW_MINUTES = 300;
const WINDOW = WINDOW_MINUTES * MINUTE;
const TOLERANCE = 60_000;
const FRESHNESS = 15 * MINUTE;
const START = Date.parse('2026-11-23T00:00:00Z');
const DURATION = 20 * 60 * MINUTE;
const SEEDS = 300;
const HARD = new Set(['gap', 'failure']);
const iso = (time: number) => new Date(time).toISOString();

type Kind = 'fresh' | 'stale' | 'future' | 'earlier';
interface Truth { id: number; reset: number | null; plan: string; used: number; anchoredAt: number | null; endedAt: number | null; firstReported: number | null }
interface History { rows: BucketRow[]; kinds: Kind[]; windowOf: (number | null)[]; windows: Truth[]; usage: UsageEvent[]; now: number }

function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function generate(seed: number): History {
  const next = random(seed);
  const windows: Truth[] = [{ id: 0, reset: null, plan: 'Fixture A', used: 0, anchoredAt: null, endedAt: null, firstReported: null }];
  const rows: BucketRow[] = [];
  const kinds: Kind[] = [];
  const windowOf: (number | null)[] = [];
  const usage: UsageEvent[] = [];
  const observedEnded: Truth[] = [];
  let current = windows[0];
  let firstSeenOfCurrent = false;
  let usageSeen = false;
  let active = false;
  let skipUntil = -Infinity;
  let pollPausedUntil = -Infinity;
  let scheduled: number | null = null;
  let pendingStart: string | null = null;
  const reported = (window: Truth, at: number) => window.reset ?? at + WINDOW;
  const startWindow = (at: number, anchored: boolean) => {
    current.endedAt = at;
    const plan = next() < 0.3 ? (current.plan === 'Fixture A' ? 'Fixture B' : 'Fixture A') : current.plan;
    current = { id: windows.length, reset: anchored ? at + WINDOW : null, plan, used: 0, anchoredAt: anchored ? at : null, endedAt: null, firstReported: null };
    windows.push(current);
    firstSeenOfCurrent = false;
    usageSeen = false;
    scheduled = null;
  };
  const emit = (at: number, source: string, kind: Kind, reset: number, plan: string, used: number, window: number | null) => {
    if (at < skipUntil) return;
    const previous = rows.at(-1);
    const resets = iso(reset);
    const row: BucketRow = {
      id: rows.length + 1, provider: 'claude', bucket_id: 'primary', source, source_version: '1', account_key: 'fixture-account',
      plan_type: plan, used_percent: used, remaining_amount: null, resets_at: resets, reset_raw: JSON.stringify(resets),
      window_minutes: WINDOW_MINUTES, disabled: 0, sampled_at: iso(at), observed_until: iso(at), observation_count: 1, max_gap_ms: 0,
      start_reason: 'initial', end_reason: null,
    };
    if (previous) {
      const changed = previous.source !== row.source || previous.plan_type !== row.plan_type || previous.resets_at !== row.resets_at;
      row.start_reason = pendingStart ?? (changed ? 'context_changed' : 'changed');
      if (!previous.end_reason || previous.end_reason === 'changed') previous.end_reason = HARD.has(row.start_reason) ? row.start_reason : changed ? 'context_changed' : 'changed';
    }
    pendingStart = null;
    if (next() < 0.01) row.end_reason = 'failure';
    rows.push(row);
    kinds.push(kind);
    windowOf.push(window);
    if (kind === 'fresh' && window === current.id) current.firstReported ??= reset;
    if (kind === 'fresh' && window === current.id && used > 0) usageSeen = true;
    if (kind === 'fresh' && window === current.id && !firstSeenOfCurrent) {
      firstSeenOfCurrent = true;
      for (const window of windows) if (window.id !== current.id && window.reset !== null && !observedEnded.includes(window)) observedEnded.push(window);
    }
  };
  for (let at = START; at < START + DURATION; at += MINUTE) {
    if (current.reset !== null && at >= current.reset) startWindow(current.reset, false);
    if (current.reset !== null && usageSeen && at - current.anchoredAt! > 30 * MINUTE && next() < 0.002) startWindow(at, true);
    if (next() < (active ? 0.02 : 0.01)) active = !active;
    const pollAt = at + 3000;
    if (scheduled === null && current.reset === null && next() < 0.01) scheduled = pollAt + (1 + Math.floor(next() * 4)) * 5 * MINUTE;
    if (scheduled !== null && pollAt === scheduled) {
      current.reset = scheduled + WINDOW;
      current.anchoredAt = scheduled;
      scheduled = null;
    }
    if (at >= pollPausedUntil && next() < 0.004) pollPausedUntil = at + (10 + Math.floor(next() * 50)) * MINUTE;
    if (active && scheduled === null && next() < 0.5 && current.used < 100) {
      if (current.reset === null) {
        current.reset = at + WINDOW;
        current.anchoredAt = at;
      }
      current.used = Math.min(100, current.used + 1 + Math.floor(next() * 2));
      usage.push({ timestamp: iso(at + 1000), agent_type: 'claude_code', model: 'fixture-model', cost_usd: 1, cost_missing: 0,
        tokens_in: 10, tokens_out: 1, cache_read_tokens: 0, cache_write_tokens: 0 });
    }
    if (at >= skipUntil && next() < 0.003) {
      skipUntil = at + (20 + Math.floor(next() * 20)) * MINUTE;
      pendingStart = 'gap';
    }
    const minute = Math.round((at - START) / MINUTE);
    if (minute % 5 === 0 && at >= pollPausedUntil) {
      emit(pollAt, 'fixture-poll', 'fresh', reported(current, pollAt), current.plan, current.used, current.id);
    }
    if (minute % 7 === 2) {
      const sampled = at + 20_000;
      const roll = next();
      if (scheduled !== null && current.reset === null) {
        const early = sampled < scheduled - TOLERANCE;
        emit(sampled, 'fixture-status', early ? 'future' : 'fresh', scheduled + WINDOW, current.plan, 0, early ? null : current.id);
      } else if (roll < 0.08 && observedEnded.length > 0) {
        const old = observedEnded[Math.floor(next() * observedEnded.length)];
        emit(sampled, 'fixture-status', 'stale', old.reset!, old.plan, old.used, null);
      } else if (roll < 0.12) {
        const ahead = (Math.ceil((sampled - START) / (5 * MINUTE)) + 1 + Math.floor(next() * 4)) * 5 * MINUTE + START + 3000;
        emit(sampled, 'fixture-status', 'future', ahead + WINDOW, current.plan, 0, null);
      } else if (roll < 0.15 && current.reset !== null && firstSeenOfCurrent) {
        emit(sampled, 'fixture-status', 'earlier', current.firstReported! - 2 * 60 * MINUTE, current.plan, current.used, null);
      } else {
        const lag = current.reset === null ? Math.floor(next() * 30_000) : 0;
        emit(sampled, 'fixture-status', 'fresh', reported(current, sampled - lag), current.plan, current.used, current.id);
      }
    }
  }
  return { rows, kinds, windowOf, windows, usage, now: START + DURATION };
}

function analyze(rows: BucketRow[], usage: UsageEvent[], now: number) {
  return analyzePlanYieldRows({ present: true, rows }, usage, now).measurements.pools.flatMap(pool => pool.cycles);
}

function withoutNoise(history: History): BucketRow[] {
  const kept: BucketRow[] = [];
  let carried: string | null = null;
  for (const [index, row] of history.rows.entries()) {
    if (history.kinds[index] !== 'fresh') {
      if (HARD.has(row.start_reason)) carried ??= row.start_reason;
      if (row.end_reason && HARD.has(row.end_reason)) carried ??= row.end_reason;
      continue;
    }
    const copy = { ...row };
    if (carried && !HARD.has(copy.start_reason)) copy.start_reason = carried;
    carried = null;
    kept.push(copy);
  }
  return kept;
}

function oracleMovement(history: History, window: Truth): number {
  const { rows, kinds, windowOf } = history;
  const successor = rows.findIndex((row, index) => kinds[index] === 'fresh' && windowOf[index]! > window.id);
  const end = successor === -1 ? Infinity : Date.parse(rows[successor].sampled_at);
  let moved = 0;
  let peak = -Infinity;
  let previous = -1;
  for (const [index, row] of rows.entries()) {
    if (kinds[index] !== 'fresh' || windowOf[index] !== window.id) continue;
    const at = Date.parse(row.sampled_at);
    const reset = Date.parse(row.resets_at!);
    if (!(at >= reset - WINDOW && at < reset && at < end)) continue;
    const broken = previous === -1 || at - Date.parse(rows[previous].observed_until) > FRESHNESS
      || rows.slice(previous + 1, index + 1).some((between, offset) => HARD.has(between.start_reason) || HARD.has(rows[previous + offset].end_reason ?? ''));
    if (broken) peak = Math.max(peak, row.used_percent!);
    else if (row.used_percent! > peak) {
      moved += row.used_percent! - peak;
      peak = row.used_percent!;
    }
    previous = index;
  }
  return Math.round(moved * 100) / 100;
}

const shape = (cycles: ReturnType<typeof analyze>) => cycles.map(cycle => ({
  resets_at: cycle.resets_at, ended: cycle.ended, ended_at: cycle.ended_at, open: cycle.open, plan: cycle.plan, plan_state: cycle.plan_state,
  movement_points: cycle.movement_points, observed_fraction: cycle.observed_fraction, api_usd: cycle.usage.api_usd, sources: cycle.sources,
}));

function violations(seed: number): string[] {
  const history = generate(seed);
  const cycles = analyze(history.rows, history.usage, history.now);
  const found: string[] = [];
  const open = cycles.filter(cycle => cycle.open);
  if (open.length > 1) found.push(`two open windows: ${open.map(cycle => cycle.resets_at).join(', ')}`);
  const last = cycles.at(-1);
  if (open.length === 1 && open[0] !== last) found.push(`an open window that is not the latest: ${open[0].resets_at}`);
  for (const [index, cycle] of cycles.entries()) {
    for (const other of cycles.slice(index + 1)) {
      if (Math.abs(Date.parse(cycle.resets_at) - Date.parse(other.resets_at)) <= TOLERANCE) found.push(`two cycles share a reset: ${cycle.resets_at}, ${other.resets_at}`);
    }
  }
  const expected = history.windows.filter(window => window.reset !== null)
    .map(window => ({ window, movement: oracleMovement(history, window) })).filter(entry => entry.movement > 0);
  for (const cycle of cycles) {
    const match = history.windows.find(window => window.reset !== null && Math.abs(window.reset - Date.parse(cycle.resets_at)) <= TOLERANCE);
    if (!match) found.push(`a cycle with no window behind it: ${cycle.resets_at}`);
  }
  for (const { window, movement } of expected) {
    const cycle = cycles.find(candidate => Math.abs(window.reset! - Date.parse(candidate.resets_at)) <= TOLERANCE);
    if (!cycle) found.push(`window ${iso(window.reset!)} with ${movement} points of movement has no cycle`);
    else if (cycle.movement_points !== movement) found.push(`window ${iso(window.reset!)}: movement ${cycle.movement_points}, boundaries allow ${movement}`);
  }
  const clean = analyze(withoutNoise(history), history.usage, history.now);
  try {
    assert.deepEqual(shape(cycles), shape(clean));
  } catch {
    found.push('stale, future or earlier readings changed the result');
  }
  return found;
}

test('plan yield keeps its window invariants on generated histories', () => {
  const failures: string[] = [];
  for (let seed = 1; seed <= SEEDS; seed++) {
    const found = violations(seed);
    if (found.length > 0) failures.push(`seed ${seed}: ${[...new Set(found)].slice(0, 3).join('; ')}`);
  }
  assert.deepEqual(failures, [], failures.slice(0, 15).join('\n'));
});

test('the history generator produces every case the invariants cover', () => {
  const kinds = new Set<string>();
  let failures = 0;
  let gaps = 0;
  let replaced = 0;
  let planChanges = 0;
  for (let seed = 1; seed <= SEEDS; seed++) {
    const history = generate(seed);
    for (const kind of history.kinds) kinds.add(kind);
    failures += history.rows.filter(row => row.end_reason === 'failure').length;
    gaps += history.rows.filter(row => row.start_reason === 'gap').length;
    replaced += history.windows.filter(window => window.endedAt !== null && window.reset !== null && window.endedAt < window.reset).length;
    planChanges += history.windows.filter((window, index) => index > 0 && window.plan !== history.windows[index - 1].plan).length;
  }
  assert.deepEqual([...kinds].sort(), ['earlier', 'fresh', 'future', 'stale']);
  for (const [name, count] of Object.entries({ failures, gaps, replaced, planChanges })) assert.ok(count > 20, `${name}: ${count}`);
});
