import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import type { UsageEvent } from '../src/usage/plan-yield.js';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-plan-yield-invariants-'));
process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'test.db');
const { getDb, closeDb } = await import('../src/db/connection.js');
const { initSchema } = await import('../src/db/schema.js');
const { upsertProviderQuotaSnapshot } = await import('../src/db/queries.js');
const { analyzePlanYield } = await import('../src/usage/plan-yield.js');

after(() => {
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

initSchema();
const db = getDb();
assert.equal(db.name, process.env.AGENTMONITOR_DB_PATH);
db.pragma('synchronous = OFF');

const MINUTE = 60_000;
const WINDOW_MINUTES = 300;
const OTHER_WINDOW_MINUTES = 360;
const TOLERANCE = 60_000;
const FRESHNESS = 15 * MINUTE;
const USAGE_LAG = 5 * MINUTE;
const START = Date.parse('2026-11-23T00:00:00Z');
const DURATION = 20 * 60 * MINUTE;
const NOW = START + DURATION;
const SEEDS = 150;
const POLL = 'claude-oauth-usage';
const STATUS = 'claude-statusline';
const iso = (time: number) => new Date(time).toISOString();
const ceilMinute = (time: number) => Math.ceil(time / MINUTE) * MINUTE;
const round = (value: number) => Math.round(value * 100) / 100;

type Kind = 'fresh' | 'stale' | 'future' | 'earlier' | 'failure';
interface Truth { id: number; minutes: number; coarse: boolean; reset: number | null; plan: string; used: number; anchoredAt: number | null; endedAt: number | null; firstReported: number | null;
  seen: { used: number; reset: number } | null }
interface Observation { at: number; source: string; kind: Kind; window: number | null; used: number; reset: number; minutes: number; plan: string; lagging: boolean; repeat: boolean }
interface History { observations: Observation[]; windows: Truth[]; usage: UsageEvent[] }
const span = (window: Truth) => window.minutes * MINUTE;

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
  const windows: Truth[] = [{ id: 0, minutes: WINDOW_MINUTES, coarse: false, reset: null, plan: 'Fixture A', used: 0, anchoredAt: null, endedAt: null, firstReported: null, seen: null }];
  const observations: Observation[] = [];
  const usage: UsageEvent[] = [];
  const observedEnded: Truth[] = [];
  let current = windows[0];
  let previous = { window: current, used: 0, reset: current.reset };
  let usageSeen = false;
  let active = false;
  let remote = false;
  let quietUntil = -Infinity;
  let skipUntil = -Infinity;
  let pollPausedUntil = -Infinity;
  let staleUntil = -Infinity;
  let flap: { at: number; back: number; original: Truth } | null = null;
  let staleTarget: Truth | null = null;
  const reported = (window: Truth, at: number) => window.reset
    ?? (window.coarse ? Math.floor(at / (10 * MINUTE)) * 10 * MINUTE : ceilMinute(at)) + span(window);
  const anchor = (window: Truth, at: number) => {
    window.reset = ceilMinute(at + 1) + span(window);
    window.anchoredAt = at;
  };
  const local = (at: number) => usage.push({ timestamp: iso(at), agent_type: 'claude_code', model: 'fixture-model', cost_usd: 1, cost_missing: 0,
    tokens_in: 10, tokens_out: 1, cache_read_tokens: 0, cache_write_tokens: 0 });
  const startWindow = (at: number, anchored: boolean, forced: { minutes: number; coarse: boolean } | null = null) => {
    current.endedAt = at;
    const plan = forced ? current.plan : next() < 0.3 ? (current.plan === 'Fixture A' ? 'Fixture B' : 'Fixture A') : current.plan;
    const minutes = forced?.minutes ?? (current.minutes === WINDOW_MINUTES && next() < 0.15 ? OTHER_WINDOW_MINUTES : WINDOW_MINUTES);
    current = { id: windows.length, minutes, coarse: forced?.coarse ?? false, reset: null, plan, used: 0, anchoredAt: null, endedAt: null, firstReported: null, seen: null };
    if (anchored) anchor(current, at);
    windows.push(current);
    usageSeen = false;
  };
  const emit = (observation: Omit<Observation, 'lagging' | 'repeat'> & { lagging?: boolean; repeat?: boolean }) => {
    if (observation.at < skipUntil) return;
    observations.push({ lagging: false, repeat: false, ...observation });
    if (observation.kind !== 'fresh' || observation.window !== current.id) return;
    current.seen = { used: observation.used, reset: observation.reset };
    if (current.firstReported === null) {
      current.firstReported = observation.reset;
      for (const window of windows) {
        if (window.id !== current.id && window.seen !== null && !observedEnded.includes(window)) observedEnded.push(window);
      }
    }
    if (observation.used > 0) usageSeen = true;
  };
  const fresh = (at: number, source: string) => ({ at, source, kind: 'fresh' as const, window: current.id, used: current.used, reset: reported(current, at),
    minutes: current.minutes, plan: current.plan });
  for (let at = START; at < NOW; at += MINUTE) {
    let rolled: Truth | null = null;
    if (current.reset !== null && at >= current.reset) {
      rolled = current;
      startWindow(current.reset, false);
      const last = observations.at(-1);
      if (last?.repeat && last.window === rolled.id) emit({ ...last, at: at + 2000, kind: 'stale', window: null });
    }
    const flapped = flap !== null && at === flap.at;
    let flappedBack = false;
    if (flapped) startWindow(at, true, { minutes: OTHER_WINDOW_MINUTES, coarse: false });
    if (flap && at === flap.back) {
      startWindow(at, false, { minutes: WINDOW_MINUTES, coarse: true });
      staleTarget = flap.original;
      flap = null;
      flappedBack = true;
      if (next() < 0.7) quietUntil = at + 30 * MINUTE;
      if (next() < 0.7) staleUntil = at + 20 * MINUTE;
    }
    if (current.reset !== null && usageSeen && at - current.anchoredAt! > 30 * MINUTE && next() < 0.002) startWindow(at, true);
    if (next() < (active ? 0.02 : 0.01)) active = !active;
    if (next() < (remote ? 0.05 : 0.004)) remote = !remote;
    if ((active || remote) && at >= quietUntil && next() < 0.5 && current.used < 100) {
      if (current.reset === null) {
        if (!active && next() < 0.6) local(at - (2 + Math.floor(next() * 3)) * MINUTE + 1000);
        anchor(current, at + 1000);
        const grid = Math.floor(current.reset! / (10 * MINUTE)) * 10 * MINUTE;
        const offGrid = grid <= Math.min(current.firstReported ?? Infinity, current.reset!) - 2 * MINUTE && current.reset! <= grid + 6 * MINUTE;
        if (current.minutes === WINDOW_MINUTES && offGrid && next() < 0.6) flap = { at: at + 2 * MINUTE, back: at + 4 * MINUTE, original: current };
      }
      current.used = Math.min(100, current.used + 1 + Math.floor(next() * 2));
      if (active) local(at + 1000);
    }
    if (at >= skipUntil && next() < 0.003) skipUntil = at + (20 + Math.floor(next() * 20)) * MINUTE;
    if (at >= pollPausedUntil && next() < 0.006) pollPausedUntil = at + (10 + Math.floor(next() * 50)) * MINUTE;
    if (at >= staleUntil && next() < 0.004) staleUntil = at + (15 + Math.floor(next() * 30)) * MINUTE;
    const minute = Math.round((at - START) / MINUTE);
    if (minute % 5 === 0 && at >= pollPausedUntil) {
      const pollAt = at + 3000;
      if (next() < 0.015) emit({ at: pollAt, source: POLL, kind: 'failure', window: null, used: 0, reset: 0, minutes: current.minutes, plan: current.plan });
      else emit(fresh(pollAt, POLL));
    }
    if (minute % 7 === 2) {
      const sampled = at + 20_000;
      const roll = next();
      const old = observedEnded.length === 0 ? null
        : staleTarget && observedEnded.includes(staleTarget) && at < staleUntil ? staleTarget
          : observedEnded[Math.floor(next() * observedEnded.length)];
      if (old && (at < staleUntil || roll < 0.05)) {
        emit({ at: sampled, source: STATUS, kind: 'stale', window: null, used: old.seen!.used, reset: old.seen!.reset, minutes: old.minutes, plan: old.plan });
      } else if (roll < 0.09) {
        emit({ at: sampled, source: STATUS, kind: 'future', window: null, used: 0, reset: sampled + span(current) + (2 + Math.floor(next() * 18)) * MINUTE,
          minutes: current.minutes, plan: current.plan });
      } else if (roll < 0.12 && current.firstReported !== null && current.reset !== null) {
        emit({ at: sampled, source: STATUS, kind: 'earlier', window: null, used: current.used, reset: current.firstReported - 2 * 60 * MINUTE,
          minutes: current.minutes, plan: current.plan });
      } else if (roll < 0.4) {
        const lag = 21_000 + Math.floor(next() * 30_000);
        const seen = previous.window;
        if (seen === current) {
          emit({ at: sampled, source: STATUS, kind: 'fresh', window: current.id, used: previous.used, reset: previous.reset ?? ceilMinute(sampled - lag) + span(current),
            minutes: current.minutes, plan: current.plan, lagging: true });
        } else if (seen.reset !== null && seen.endedAt === seen.reset) {
          const jitter = Math.floor(next() * 40_000);
          emit({ at: sampled, source: STATUS, kind: 'stale', window: null, used: previous.used, reset: seen.reset + jitter, minutes: seen.minutes, plan: seen.plan, lagging: true });
        } else emit(fresh(sampled, STATUS));
      } else emit(fresh(sampled, STATUS));
    }
    if (flapped || flappedBack) emit(fresh(at + 55_000, STATUS));
    if (current.reset !== null && at + MINUTE === current.reset && current.used > 0 && next() < 0.4) {
      emit({ ...fresh(at + 30_000, STATUS), repeat: true });
      local(at + 40_000);
      emit({ ...fresh(at + 50_000, STATUS), repeat: true });
    }
    if (rolled && rolled.used > 0 && next() < 0.5) {
      const offset = 25_000 + Math.floor(next() * 20_000);
      emit({ at: at + offset, source: STATUS, kind: 'stale', window: null, used: rolled.used, reset: rolled.reset! + offset + 5000 + Math.floor(next() * 10_000),
        minutes: rolled.minutes, plan: rolled.plan, lagging: true });
    }
    previous = { window: current, used: current.used, reset: current.reset };
  }
  return { observations, windows, usage };
}

function write(history: History) {
  db.transaction(() => {
    for (const table of ['provider_quota_bucket_history', 'provider_quota_collection_state', 'provider_quota_samples', 'provider_quotas']) db.prepare(`DELETE FROM ${table}`).run();
    for (const observation of history.observations) {
      const base = { provider: 'claude' as const, source: observation.source, source_version: '1', account_key: 'fixture-account',
        plan_type: observation.plan, updated_at: iso(observation.at) };
      if (observation.kind === 'failure') upsertProviderQuotaSnapshot({ ...base, status: 'error', error_message: 'fixture failure' });
      else upsertProviderQuotaSnapshot({ ...base, status: 'available', buckets: [{ id: 'primary', used_percent: observation.used, resets_at: iso(observation.reset), window_minutes: observation.minutes }] });
    }
  })();
}

interface Expected { reset: number; movement: number; unexplained: number; events: number; ended: string | null; endedAt: number | null; open: boolean }

function oracle(history: History): Expected[] {
  const { observations, windows, usage } = history;
  const usageTimes = usage.map(event => Date.parse(event.timestamp));
  const between = (from: number, to: number) => usageTimes.filter(time => time >= from && time <= to).length;
  const isFresh = (observation: Observation) => observation.kind === 'fresh';
  const breaks: number[] = [];
  let recorded: Observation | null = null;
  for (const observation of observations) {
    if (observation.kind === 'failure' && recorded && recorded.kind !== 'failure' && recorded.source !== observation.source) continue;
    if (observation.kind === 'failure') breaks.push(observation.at);
    recorded = observation;
  }
  const heldPast = (index: number, end: number) => {
    for (let next = index + 1; next < observations.length; next++) {
      const [before, after] = [observations[next - 1], observations[next]];
      const held = after.kind !== 'failure' && after.source === before.source && after.used === before.used && after.reset === before.reset
        && after.minutes === before.minutes && after.plan === before.plan && after.at - before.at <= FRESHNESS;
      if (!held) return false;
      if (after.at >= end) return true;
    }
    return false;
  };
  const expected: Expected[] = [];
  for (const window of windows) {
    if (window.reset === null) continue;
    const successor = observations.find(observation => isFresh(observation) && observation.window! > window.id);
    const early = successor !== undefined && successor.at < window.reset;
    const end = early ? successor.at : window.reset;
    const points = observations.filter(observation => isFresh(observation) && observation.window === window.id && observation.at < end);
    if (!points.some(point => point.used > 0)) continue;
    const start = window.reset - span(window) - TOLERANCE;
    let movement = 0;
    let unexplained = 0;
    let events = 0;
    let peak = -Infinity;
    let runStart = 0;
    const closeRun = (last: Observation) => {
      const from = Math.max(start, points[runStart].at);
      const to = heldPast(observations.indexOf(last), end) ? end : Math.min(end, last.at);
      if (to >= from) events += between(from, to);
    };
    for (const [index, point] of points.entries()) {
      const before = points[index - 1];
      const linked = before !== undefined && point.at - before.at <= FRESHNESS && !breaks.some(at => at > before.at && at < point.at);
      if (!linked) {
        if (before) closeRun(before);
        runStart = index;
        peak = Math.max(peak, point.used);
      } else if (point.used > peak) {
        movement += point.used - peak;
        if (between(Math.max(start, before.at - USAGE_LAG), point.at) === 0) unexplained += point.used - peak;
        peak = point.used;
      }
    }
    closeRun(points.at(-1)!);
    const planChanged = early && (windows[successor.window!].plan !== window.plan || windows[successor.window!].minutes !== window.minutes);
    expected.push({
      reset: window.reset, movement: round(movement), unexplained: round(unexplained), events,
      ended: early ? (planChanged ? 'plan_changed' : 'superseded') : window.reset <= NOW ? 'reset' : null,
      endedAt: early ? successor.at : window.reset <= NOW ? window.reset : null,
      open: !early && window.reset > NOW,
    });
  }
  return expected;
}

function violations(seed: number): string[] {
  const history = generate(seed);
  write(history);
  const cycles = analyzePlanYield(db, history.usage, NOW).measurements.pools.flatMap(pool => pool.cycles);
  const expected = oracle(history);
  const found: string[] = [];
  for (const cycle of cycles) {
    const behind = expected.filter(entry => iso(entry.reset) === cycle.resets_at).length;
    if (behind !== 1) found.push(`a cycle with ${behind === 0 ? 'no window' : `${behind} windows`} behind it: ${cycle.resets_at}`);
  }
  for (const entry of expected) {
    const label = `window ${iso(entry.reset)}`;
    const matching = cycles.filter(candidate => candidate.resets_at === iso(entry.reset));
    if (matching.length !== 1) {
      found.push(`${label} has ${matching.length} cycles`);
      continue;
    }
    const [cycle] = matching;
    if (cycle.movement_points !== entry.movement) found.push(`${label}: movement ${cycle.movement_points}, expected ${entry.movement}`);
    if (cycle.unexplained_points !== entry.unexplained) found.push(`${label}: unexplained ${cycle.unexplained_points}, expected ${entry.unexplained}`);
    if (cycle.usage.events !== entry.events || cycle.usage.api_usd !== entry.events) found.push(`${label}: usage ${cycle.usage.events} events $${cycle.usage.api_usd}, expected ${entry.events}`);
    if (cycle.ended !== entry.ended || cycle.ended_at !== (entry.endedAt === null ? null : iso(entry.endedAt))) {
      found.push(`${label}: ended ${cycle.ended} at ${cycle.ended_at}, expected ${entry.ended} at ${entry.endedAt === null ? null : iso(entry.endedAt)}`);
    }
    if (cycle.open !== entry.open) found.push(`${label}: open ${cycle.open}, expected ${entry.open}`);
  }
  return found;
}

test('plan yield matches an independent oracle on histories written by the quota history writer', () => {
  const failures: string[] = [];
  for (let seed = 1; seed <= SEEDS; seed++) {
    const found = violations(seed);
    if (found.length > 0) failures.push(`seed ${seed}: ${[...new Set(found)].slice(0, 3).join('; ')}`);
  }
  assert.deepEqual(failures, [], failures.slice(0, 15).join('\n'));
});

test('the history generator produces every case the oracle covers', () => {
  const counts: Record<string, number> = {};
  const add = (name: string, value: number) => { counts[name] = (counts[name] ?? 0) + value; };
  for (let seed = 1; seed <= SEEDS; seed++) {
    const history = generate(seed);
    for (const kind of ['stale', 'future', 'earlier', 'failure'] as const) add(kind, history.observations.filter(observation => observation.kind === kind).length);
    add('lagging_after_reset', history.observations.filter(observation => observation.lagging && observation.kind === 'stale').length);
    add('early_in_window', history.observations.filter(observation => observation.kind === 'fresh' && observation.at < observation.reset - observation.minutes * MINUTE).length);
    add('replaced', history.windows.filter(window => window.endedAt !== null && window.reset !== null && window.endedAt < window.reset).length);
    add('plan_changes', history.windows.filter((window, index) => index > 0 && window.plan !== history.windows[index - 1].plan).length);
    add('length_changes', history.windows.filter((window, index) => index > 0 && window.minutes !== history.windows[index - 1].minutes).length);
    const flappedBack = history.windows.filter(window => window.coarse);
    add('length_changed_and_back', flappedBack.length);
    add('stale_original_after_length_change', flappedBack.map(window => history.observations.filter(observation => observation.kind === 'stale'
      && observation.reset === history.windows[window.id - 2].seen?.reset && observation.at < (window.anchoredAt ?? Infinity)
      && observation.at > history.windows[window.id - 1].endedAt!).length).reduce((sum, count) => sum + count, 0));
    add('held_past_end', history.observations.filter(observation => observation.repeat && observation.kind === 'stale').length);
    add('usage_before_anchored_start', history.windows.filter(window => window.anchoredAt !== null && history.usage.some(event => {
      const at = Date.parse(event.timestamp);
      return at < window.reset! - span(window) - TOLERANCE && at >= window.reset! - span(window) - TOLERANCE - USAGE_LAG;
    })).length);
    const gaps = history.observations.filter((observation, index) => index > 0 && observation.at - history.observations[index - 1].at > FRESHNESS);
    add('gaps', gaps.length);
  }
  for (const [name, count] of Object.entries(counts)) assert.ok(count > 20, `${name}: ${count}`);
});
