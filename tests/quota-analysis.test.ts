import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProviderName } from '../src/db/queries.js';
import Database from 'better-sqlite3';
import { analyzeQuotaDatabase } from '../scripts/verify/quota-analysis.js';
import { analyzePlanYield, type PlanYieldOptions, type UsageEvent } from '../src/usage/plan-yield.js';
import type { PlanPriceConfig } from '../src/usage/plan-prices.js';

const hour = 3_600_000;
const reset = Date.parse('2026-12-17T00:00:00Z');
const now = reset - 9 * hour;
const iso = (time: number) => new Date(time).toISOString();
const account = 'private-account-hash-must-never-appear';

type Reading = {
  provider: string; bucket_id: string; source: string | null; source_version: string | null;
  account_key: string | null; plan_type: string | null; used_percent: number | null;
  remaining_amount: number | null; resets_at: string | null; reset_raw: string; window_minutes: number | null;
  disabled: number; sampled_at: string; observed_until: string; observation_count: number;
  max_gap_ms: number; start_reason: string; end_reason: string | null;
};
const reading = (hours: number, used: number | null, fields: Partial<Reading> = {}): Reading => ({
  provider: 'codex', bucket_id: 'weekly', source: 'fixture-collector', source_version: '1',
  account_key: account, plan_type: 'fixture-plan', used_percent: used, remaining_amount: null,
  resets_at: iso(reset), reset_raw: JSON.stringify(fields.resets_at ?? iso(reset)), window_minutes: 10080, disabled: 0, sampled_at: iso(now + hours * hour),
  observed_until: iso(now + hours * hour), observation_count: 1, max_gap_ms: 0,
  start_reason: 'changed', end_reason: null, ...fields,
});

function fixture() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE provider_quota_samples (
    id INTEGER PRIMARY KEY, provider TEXT, sampled_at TEXT, observed_until TEXT, plan_type TEXT,
    primary_used_percent REAL, primary_window_minutes INTEGER, primary_resets_at TEXT,
    secondary_used_percent REAL, secondary_window_minutes INTEGER, secondary_resets_at TEXT);
    CREATE TABLE provider_quota_bucket_history (
    id INTEGER PRIMARY KEY, provider TEXT, bucket_id TEXT, source TEXT, source_version TEXT, account_key TEXT,
    plan_type TEXT, used_percent REAL, remaining_amount REAL, resets_at TEXT, reset_raw TEXT, window_minutes REAL, disabled INTEGER,
    sampled_at TEXT, observed_until TEXT, observation_count INTEGER, max_gap_ms INTEGER, start_reason TEXT, end_reason TEXT);
`);
  return db;
}
function add(db: Database.Database, row: Reading) {
  const keys = Object.keys(row);
  db.prepare(`INSERT INTO provider_quota_bucket_history (${keys.join(',')}) VALUES (${keys.map(key => `@${key}`).join(',')})`).run(row);
}
function run(rows: Reading[], at = now, options: { assumeSingleAccount?: ProviderName[] } = {}) {
  const db = fixture();
  try {
    for (const row of rows) add(db, row);
    return analyzeQuotaDatabase(db, at, options);
  } finally { db.close(); }
}

test('bucket history is authoritative and legacy rows are coverage only, even when no new history exists', () => {
  const db = fixture();
  try {
    db.prepare(`INSERT INTO provider_quota_samples (provider, sampled_at, observed_until, primary_used_percent, primary_window_minutes, primary_resets_at)
      VALUES ('codex', ?, ?, 90, 10080, ?)`).run(iso(now - hour), iso(now), iso(reset));
    let result = analyzeQuotaDatabase(db, now);
    assert.deepEqual(result.measurements.series, [], 'legacy samples cannot produce forecasts');
    assert.equal(result.measurements.legacy.rows, 1);
    assert.equal(result.measurements.bucket_history.rows, 0);
    assert.deepEqual(result.measurements.series, []);
    const row = reading(0, 20);
    add(db, row);
    result = analyzeQuotaDatabase(db, now);
    assert.equal(result.measurements.bucket_history.rows, 1);
    assert.equal(result.measurements.series[0].current.used_percent, 20);
    assert.doesNotMatch(JSON.stringify(result), new RegExp(account));
  } finally { db.close(); }
});

test('all pools remain visible while only supported percentage pools have conditional math', () => {
  const rows = [reading(-1, 60, { observed_until: iso(now - 60_000), observation_count: 60, max_gap_ms: 60_000, end_reason: 'changed' }), reading(0, 70),
    reading(0, null, { bucket_id: 'credits', remaining_amount: 123, window_minutes: null, resets_at: null }),
    reading(0, 30, { bucket_id: 'disabled', disabled: 1 }),
    reading(0, 30, { bucket_id: 'anonymous', account_key: null })];
  const report = run(rows);
  assert.equal(report.measurements.series.length, 4);
  const weekly = report.measurements.series.find(s => s.bucket_id === 'weekly')!;
  assert.equal(weekly.current.models.recent_hour?.rate_per_hour, 10);
  assert.equal(weekly.current.models.recent_hour?.reset_used_percent, 160);
  assert.equal(weekly.current.models.persistence?.reset_used_percent, 70);
  for (const id of ['credits', 'disabled', 'anonymous']) {
    const entry = report.measurements.series.find(s => s.bucket_id === id)!;
    assert.equal(entry.current.models.whole_window, null, id);
    assert.ok(entry.current.blockers.length > 0, id);
  }
  assert.equal(report.measurements.series.find(s => s.bucket_id === 'credits')!.current.remaining_amount, 123);
});

test('A to B to A contexts and resets never reconnect previous segments', () => {
  for (const change of [
    { account_key: 'different' }, { source: 'other' }, { source_version: '2' }, { plan_type: 'other' },
    { resets_at: iso(reset + 1000) }, { reset_raw: JSON.stringify('2026-12-17T00:00:00+00:00') }, { window_minutes: 10079 }, { disabled: 1 }, { used_percent: null, remaining_amount: 99 },
  ]) {
    const result = run([reading(-1, 60, { observed_until: iso(now - 31 * 60_000), observation_count: 30, max_gap_ms: 60_000, end_reason: 'changed' }),
      reading(-0.5, 65, { observed_until: iso(now - 60_000), observation_count: 30, max_gap_ms: 60_000, ...change, end_reason: 'changed' }), reading(0, 70)]);
    const series = result.measurements.series[0];
    assert.equal(series.segments.length, 3, JSON.stringify(change));
    assert.equal(series.current.models.recent_hour, null, JSON.stringify(change));
  }
});

test('collection boundaries split identical contexts and current closed rows never fall back', () => {
  for (const boundary of ['gap', 'failure', 'unavailable', 'context_changed', 'bucket_missing']) {
    const series = run([reading(-1, 60, { end_reason: boundary }), reading(0, 70, { start_reason: boundary })]).measurements.series[0];
    assert.equal(series.segments.length, 2, boundary);
    assert.equal(series.current.models.recent_hour, null, boundary);
    const closed = run([reading(-1, 60, { observed_until: iso(now - 60_000), observation_count: 60, max_gap_ms: 60_000, end_reason: 'changed' }), reading(0, 70, { end_reason: boundary })]).measurements.series[0];
    assert.equal(closed.current.models.whole_window, null, boundary);
    assert.ok(closed.current.blockers.includes('segment_closed'), boundary);
  }
});

test('future held endpoints and final interval counts cannot manufacture cutoff observations', () => {
  const held = reading(-1, 70, { observed_until: iso(now + 8.9 * hour), observation_count: 595, max_gap_ms: 60_000 });
  const result = run([held], reset + hour).measurements.series[0];
  const nine = result.backtests.find(b => b.horizon_hours === 9)!;
  assert.equal(nine.paired_segments, 0);
  assert.equal(nine.excluded.stale_cutoff, 1);
  assert.equal(result.coverage.observation_count, 595);
  assert.equal(result.coverage.max_gap_ms, 60_000);
});

test('paired backtests compare persistence and both pace methods on the same segment without future leakage', () => {
  const rows = [reading(-1, 60, { observed_until: iso(now - 60_000), observation_count: 60, max_gap_ms: 60_000, end_reason: 'changed' }), reading(0, 70, { observed_until: iso(now + 8.8 * hour), observation_count: 529, max_gap_ms: 60_000, end_reason: 'changed' }),
    reading(8.9, 80, { end_reason: 'failure' })];
  const result = run(rows, reset + hour).measurements.series[0];
  const nine = result.backtests.find(b => b.horizon_hours === 9)!;
  assert.equal(nine.paired_segments, 1);
  assert.equal(nine.mean_absolute_error_points.persistence, 10);
  assert.equal(nine.mean_absolute_error_points.recent_hour, 20);
  assert.equal(nine.pairs[0].models.recent_hour.reset_used_percent, 160);
  assert.equal(nine.pairs[0].models.whole_window.rate_per_hour, 70 / 159);
  const decreased = run([...rows.slice(0, 2), reading(8.9, 50)], reset + hour).measurements.series[0].backtests.find(b => b.horizon_hours === 9)!;
  assert.equal(decreased.paired_segments, 0);
  assert.equal(decreased.excluded.nonmonotonic_segment, 1);
});

test('unknown version and plan are disclosed without inventing metadata or blocking known-account scenarios', () => {
  const series = run([reading(-1, 60, { source_version: null, plan_type: null, observed_until: iso(now - 60_000), observation_count: 60, max_gap_ms: 60_000, end_reason: 'changed' }),
    reading(0, 70, { source_version: null, plan_type: null })]).measurements.series[0];
  assert.equal(series.current.models.recent_hour?.rate_per_hour, 10);
  assert.deepEqual(series.segments[0].warnings, ['unknown_source_version', 'unknown_plan']);
});

test('recovered samples cannot supply the outcome of a forecast made before a failure', () => {
  const rows = [reading(-1, 60, { observed_until: iso(now - 60_000), observation_count: 60, max_gap_ms: 60_000, end_reason: 'changed' }),
    reading(0, 70, { end_reason: 'failure' }), reading(8.9, 80, { start_reason: 'failure' })];
  const series = run(rows, reset + hour).measurements.series[0];
  const nine = series.backtests.find(b => b.horizon_hours === 9)!;
  assert.equal(series.segments.length, 2);
  assert.equal(nine.paired_segments, 0);
  assert.equal(nine.candidate_segments, Object.values(nine.excluded).reduce((a, b) => a + b, 0));
});

test('later interval extension, observation counts, and closure do not alter a valid past prediction', () => {
  const before = [reading(-1, 60, { observed_until: iso(now - 60_000), observation_count: 60, max_gap_ms: 60_000, end_reason: 'changed' }),
    reading(0, 70, { observed_until: iso(now + 8.8 * hour), observation_count: 529, max_gap_ms: 60_000, end_reason: 'changed' }), reading(8.9, 80)];
  const after = [...before.slice(0, 2), { ...before[2], observed_until: iso(reset - 60_000), observation_count: 6, max_gap_ms: 60_000, end_reason: 'failure' }];
  const forecast = (rows: Reading[]) => run(rows, reset + hour).measurements.series[0].backtests.find(b => b.horizon_hours === 9)!.pairs[0].models;
  assert.deepEqual(forecast(before), forecast(after));
  assert.equal(forecast(after).recent_hour.reset_used_percent, 160);
});

test('unknown source and stale or unsupported latest readings block models without falling back', () => {
  for (const change of [{ source: null }, { account_key: null }, { disabled: 1 }, { used_percent: null, remaining_amount: 10 },
    { window_minutes: null }, { resets_at: null }]) {
    const series = run([reading(-1, 60, { end_reason: 'changed' }), reading(0, 70, change)]).measurements.series[0];
    assert.equal(series.current.models.persistence, null, JSON.stringify(change));
    assert.equal(series.current.models.whole_window, null, JSON.stringify(change));
    assert.ok(series.current.blockers.length > 0);
  }
  const stale = run([reading(-1, 60)]).measurements.series[0];
  assert.ok(stale.current.blockers.includes('stale_cutoff'));
  assert.equal(stale.current.models.whole_window, null);
});

test('malformed and reversed intervals form barriers and never provide observations to a model', () => {
  for (const fields of [{ observed_until: iso(now - hour) }, { sampled_at: 'invalid' }, { observed_until: 'invalid' }]) {
    const bad = reading(0, 70, fields);
    const standalone = run([bad]).measurements.series[0];
    assert.ok(standalone.current.blockers.includes('invalid_observation_time'));
    assert.equal(standalone.current.models.persistence, null);
    const series = run([reading(-1, 60, { end_reason: 'changed' }), bad, reading(8.9, 80)], reset + hour).measurements.series[0];
    assert.equal(series.segments.length, 3);
    assert.equal(series.coverage.invalid_intervals, 1);
    assert.equal(series.backtests.find(b => b.horizon_hours === 9)!.paired_segments, 0);
  }
});

test('a pre-history database reports legacy coverage without migrations or fallback forecasts', () => {
  const db = fixture();
  try {
    db.exec('DROP TABLE provider_quota_bucket_history; PRAGMA user_version = 36');
    db.prepare(`INSERT INTO provider_quota_samples (provider, sampled_at, observed_until, primary_used_percent)
      VALUES ('codex', ?, ?, 40)`).run(iso(now - hour), iso(now));
    const report = analyzeQuotaDatabase(db, now);
    assert.equal(report.measurements.legacy.rows, 1);
    assert.equal(report.measurements.bucket_history.table_present, false);
    assert.deepEqual(report.measurements.series, []);
    assert.equal(db.pragma('user_version', { simple: true }), 36);
    assert.equal(db.prepare("SELECT count(*) FROM sqlite_master WHERE name = 'provider_quota_bucket_history'").pluck().get(), 0);
  } finally { db.close(); }
});

test('an observed flat interval retains the zero-rate projection', () => {
  const current = run([reading(-1, 70, { observed_until: iso(now), observation_count: 61, max_gap_ms: 60_000 })]).measurements.series[0].current;
  assert.deepEqual(current.models.recent_hour, { rate_per_hour: 0, reset_used_percent: 70, exhausts_at: null });
});

test('backwards or overlapping receipt timestamps are blocked rather than sorted into a plausible rate', () => {
  for (const timestamp of [now - hour, now, now - 60_000]) {
    const broken = run([reading(0, 70, { end_reason: 'changed' }),
      reading(0, 60, { sampled_at: iso(timestamp), observed_until: iso(timestamp) })]).measurements.series[0];
    assert.equal(broken.segments.length, 2);
    assert.ok(broken.current.blockers.includes('nonmonotonic_observation_time'));
    assert.equal(broken.current.models.persistence, null);
    const recovered = run([reading(0, 70, { end_reason: 'changed' }),
      reading(0, 60, { sampled_at: iso(timestamp), observed_until: iso(timestamp), end_reason: 'changed' }), reading(0.1, 75)], now + 0.1 * hour).measurements.series[0];
    assert.equal(recovered.segments.length, 3);
    assert.equal(recovered.current.models.recent_hour, null);
  }
});


test('explicit provider assumptions allow unknown identity without manufacturing it or altering history', () => {
  const rows = [reading(-1, 60, { account_key: null, end_reason: 'changed' }), reading(0, 70, { account_key: null })];
  const db = fixture();
  try {
    for (const row of rows) add(db, row);
    const before = db.prepare('SELECT * FROM provider_quota_bucket_history').all();
    const defaultReport = analyzeQuotaDatabase(db, now);
    assert.ok(defaultReport.measurements.series[0].current.blockers.includes('unknown_account'));
    const report = analyzeQuotaDatabase(db, now, { assumeSingleAccount: ['codex'] });
    const series = report.measurements.series[0];
    assert.equal(series.current.models.recent_hour?.rate_per_hour, 10);
    assert.equal(series.segments[0].account, null);
    assert.ok(series.current.warnings.includes('assumed_single_account_per_provider'));
    assert.equal(report.observations.account_scope.mode, 'selected_provider_single_account_assumptions');
    assert.deepEqual(report.observations.account_scope.assumed_providers, ['codex']);
    assert.deepEqual(db.prepare('SELECT * FROM provider_quota_bucket_history').all(), before);
    assert.ok(analyzeQuotaDatabase(db, now, { assumeSingleAccount: ['claude'] })
      .measurements.series[0].current.blockers.includes('unknown_account'));
  } finally { db.close(); }
});

test('assumptions never join identities, sources, resets or collection boundaries', () => {
  for (const fields of [{ account_key: 'known' }, { source: 'different' }, { resets_at: iso(reset + hour) },
    { start_reason: 'gap' }, { start_reason: 'failure' }]) {
    const report = run([reading(-1, 60, { account_key: null, end_reason: 'changed' }),
      reading(0, 70, { account_key: null, ...fields })], now, { assumeSingleAccount: ['codex'] });
    assert.equal(report.measurements.series[0].segments.length, 2);
    assert.equal(report.measurements.series[0].current.models.recent_hour, null);
  }
});

test('conflicting observed accounts reject only that provider unknown-identity assumption across its pools', () => {
  const report = run([reading(-2, 40, { account_key: 'first', end_reason: 'context_changed' }),
    reading(-1, 50, { account_key: 'second', start_reason: 'context_changed', end_reason: 'changed' }),
    reading(0, 60, { account_key: 'second' }),
    reading(-1, 60, { bucket_id: 'unknown', account_key: null, end_reason: 'changed' }),
    reading(0, 70, { bucket_id: 'unknown', account_key: null }),
    reading(-1, 60, { provider: 'claude', account_key: null, end_reason: 'changed' }),
    reading(0, 70, { provider: 'claude', account_key: null })], now, { assumeSingleAccount: ['claude', 'codex'] });
  const [known, unknown, otherProvider] = report.measurements.series;
  assert.equal(known.current.models.recent_hour?.rate_per_hour, 10);
  assert.equal(unknown.current.models.persistence, null);
  assert.ok(unknown.current.blockers.includes('single_account_assumption_conflicts_with_observed_accounts'));
  assert.equal(otherProvider.current.models.recent_hour?.rate_per_hour, 10);
  assert.deepEqual(report.observations.account_scope.providers[0], {
    provider: 'codex', observed_identity_count: 2, unknown_identity_assumption: 'conflicting_observed_accounts',
  });
});

test('explicit assumptions permit paired backtests but retain all other eligibility rules', () => {
  const rows = [reading(-1, 60, { account_key: null, end_reason: 'changed' }),
    reading(0, 70, { account_key: null, end_reason: 'changed' }), reading(8.9, 80, { account_key: null })];
  const result = run(rows, reset + hour, { assumeSingleAccount: ['codex'] }).measurements.series[0];
  const nine = result.backtests.find(b => b.horizon_hours === 9)!;
  assert.equal(nine.paired_segments, 1);
  assert.equal(nine.pairs[0].models.recent_hour.reset_used_percent, 160);
  const blocked = run(rows.map(row => ({ ...row, source: null })), reset + hour,
    { assumeSingleAccount: ['codex'] }).measurements.series[0];
  assert.equal(blocked.backtests.find(b => b.horizon_hours === 9)!.paired_segments, 0);
});

const cycleStart = Date.parse('2026-11-23T00:00:00Z');
const round4 = (value: number) => Math.round(value * 10_000) / 10_000;
const week = 7 * 24 * hour;
const yieldRow = (h0: number, h1: number, used: number, fields: Partial<Reading> = {}): Reading => {
  const resets = fields.resets_at ?? iso(cycleStart + week);
  return { provider: 'claude', bucket_id: 'weekly', source: 'fixture-a', source_version: '1', account_key: account,
    plan_type: null, used_percent: used, remaining_amount: null, resets_at: resets, reset_raw: JSON.stringify(resets), window_minutes: 10080,
    disabled: 0, sampled_at: iso(cycleStart + h0 * hour), observed_until: iso(cycleStart + h1 * hour), observation_count: 1,
    max_gap_ms: 0, start_reason: 'changed', end_reason: 'changed', ...fields, ...(fields.reset_raw ? {} : { reset_raw: JSON.stringify(resets) }) };
};
const spend = (h: number, cost: number, model = 'fixture-model-a', agent = 'claude_code', base = cycleStart): UsageEvent => ({
  timestamp: iso(base + h * hour), agent_type: agent, model, cost_usd: cost, cost_missing: 0, tokens_in: 100, tokens_out: 10, cache_read_tokens: 1000, cache_write_tokens: 50,
});
function planYield(rows: Reading[], usage: UsageEvent[], options: PlanYieldOptions = {}, at = cycleStart + 30 * 24 * hour) {
  const db = fixture();
  try {
    for (const row of rows) add(db, row);
    return analyzePlanYield(db, usage, at, options);
  } finally { db.close(); }
}
const cyclesOf = (report: ReturnType<typeof analyzePlanYield>) => report.measurements.pools.flatMap(pool => pool.cycles);
const handoff = (jitterMs: number) => [
  yieldRow(0, 1, 10, { start_reason: 'initial', end_reason: 'context_changed' }),
  yieldRow(1.05, 1.1, 9, { source: 'fixture-b', resets_at: iso(cycleStart + week + jitterMs), start_reason: 'context_changed', end_reason: 'context_changed' }),
  yieldRow(1.15, 2, 20, { start_reason: 'context_changed' }),
  yieldRow(2.05, 3, 30, { end_reason: null }),
];
const handoffSpend = [spend(0.5, 5), spend(1.5, 10, 'fixture-model-b'), spend(2.5, 5)];

test('plan yield keeps one cycle across collectors whose reset timestamps differ slightly', () => {
  const report = planYield(handoff(400), handoffSpend);
  const cycles = cyclesOf(report);
  assert.equal(cycles.length, 1);
  const [cycle] = cycles;
  assert.equal(cycle.runs, 1);
  assert.deepEqual(cycle.sources, ['fixture-a', 'fixture-b']);
  assert.equal(cycle.movement_points, 20, 'a lagging lower reading from the second collector adds nothing');
  assert.equal(cycle.decreases.count, 1);
  assert.equal(cycle.usage.api_usd, 20);
  assert.equal(cycle.api_usd_per_100_percent_floor, 100);
  assert.equal(cycle.observed_fraction, round4(3 / 168));
  assert.deepEqual(cycle.usage.tokens, { input: 300, output: 30, cache_read: 3000, cache_write: 150 });
  assert.deepEqual(cycle.usage.models.map(model => [model.model, model.api_usd, model.cost_share]),
    [['fixture-model-a', 10, 0.5], ['fixture-model-b', 10, 0.5]]);
  assert.doesNotMatch(JSON.stringify(report), new RegExp(account));
  const far = planYield(handoff(-2 * hour), handoffSpend);
  assert.equal(cyclesOf(far).length, 1, 'a reading of a reset earlier than the current window is stale, not another cycle');
  assert.equal(far.measurements.pools[0].stale_readings, 1);
});

test('plan yield never infers movement across gaps, failures, identity changes or late handoffs', () => {
  for (const [name, change] of [
    ['gap', { start_reason: 'gap' }], ['failure', { start_reason: 'failure' }], ['unavailable', { start_reason: 'unavailable' }],
    ['late handoff', { sampled_at: iso(cycleStart + 1.5 * hour) }],
  ] as const) {
    const rows = handoff(0);
    rows[2] = { ...rows[2], ...change };
    const cycles = cyclesOf(planYield(rows, handoffSpend));
    assert.equal(cycles.length, 1, name);
    assert.equal(cycles[0].runs, 2, name);
    assert.equal(cycles[0].movement_points, 10, name);
  }
  const switched = handoff(0).map((row, index) => index >= 2 ? { ...row, account_key: 'other-account' } : row);
  const cycles = cyclesOf(planYield(switched, handoffSpend));
  assert.equal(cycles.reduce((sum, cycle) => sum + cycle.movement_points, 0), 10);
  assert.deepEqual(cycles.map(cycle => cycle.account), ['account-1', 'account-2']);
});

test('plan yield treats a decrease as a reset or correction, never negative consumption', () => {
  const rows = [yieldRow(0, 1, 20, { start_reason: 'initial' }), yieldRow(1.1, 2, 30), yieldRow(2.1, 3, 10), yieldRow(3.1, 4, 35),
    yieldRow(168.1, 169, 0, { resets_at: iso(cycleStart + 2 * week) }), yieldRow(169.1, 170, 12, { resets_at: iso(cycleStart + 2 * week), end_reason: null })];
  const cycles = cyclesOf(planYield(rows, []));
  assert.equal(cycles.length, 2);
  assert.equal(cycles[0].movement_points, 15);
  assert.deepEqual(cycles[0].decreases, { count: 1, largest_points: 20 });
  assert.equal(cycles[1].movement_points, 12);
  assert.equal(cycles[1].decreases.count, 0);
});

test('plan yield counts a run only above the level earlier runs of the cycle reached', () => {
  const rows = [yieldRow(0, 1, 10, { start_reason: 'initial' }), yieldRow(1.1, 2, 40, { end_reason: 'gap' }),
    yieldRow(3, 3.1, 5, { start_reason: 'gap' }), yieldRow(3.2, 4, 45, { end_reason: 'failure' }),
    yieldRow(5, 5.1, 50, { start_reason: 'failure' }), yieldRow(5.2, 6, 60, { end_reason: null })];
  const [cycle] = cyclesOf(planYield(rows, []));
  assert.equal(cycle.runs, 3);
  assert.equal(cycle.movement_points, 30 + 5 + 10, 'a stale low reading after a break cannot re-count movement');
  assert.ok(cycle.movement_points <= cycle.peak_used_percent - cycle.first_used_percent!);
});

test('plan yield links an idle window whose reset slides into the cycle it anchors', () => {
  const base = Date.parse('2026-11-23T10:00:00Z');
  const at = (minutes: number) => iso(base + minutes * 60_000);
  const idle = (minutes: number, used: number, reset: number, fields: Partial<Reading> = {}): Reading => ({
    ...yieldRow(0, 0, used), provider: 'codex', bucket_id: 'primary', window_minutes: 300, sampled_at: at(minutes), observed_until: at(minutes + 4),
    resets_at: iso(base + reset * 60_000), reset_raw: JSON.stringify(iso(base + reset * 60_000)), ...fields,
  });
  const rows = [idle(0, 0, 300, { start_reason: 'initial' }), idle(5, 0, 305), idle(10, 0, 310), idle(15, 4, 312), idle(20, 12, 312), idle(25, 20, 312, { end_reason: null })];
  const cycles = cyclesOf(planYield(rows, [spend(17 / 60, 10, 'fixture-model-a', 'codex', base)]));
  assert.equal(cycles.length, 1);
  assert.equal(cycles[0].runs, 1);
  assert.equal(cycles[0].movement_points, 20);
});

test('plan yield keeps a lagging reading of a reset an idle window slid through in that window', () => {
  const base = Date.parse('2026-11-23T10:00:00Z');
  const at = (minutes: number) => iso(base + minutes * 60_000);
  const idle = (minutes: number, used: number, reset: number, fields: Partial<Reading> = {}): Reading => ({
    ...yieldRow(0, 0, used), provider: 'codex', bucket_id: 'primary', window_minutes: 300, sampled_at: at(minutes), observed_until: at(minutes + 1),
    resets_at: iso(base + reset * 60_000), reset_raw: JSON.stringify(iso(base + reset * 60_000)), ...fields,
  });
  const rows = [idle(0, 0, 300, { start_reason: 'initial' }), idle(5, 0, 305, { source: 'fixture-b', plan_type: 'Fixture Plan' }),
    idle(10, 0, 300, { plan_type: 'Fixture Plan' }), idle(15, 4, 312, { source: 'fixture-b', plan_type: 'Fixture Plan' }),
    idle(20, 12, 312, { source: 'fixture-b', plan_type: 'Fixture Plan', end_reason: null })];
  const report = planYield(rows, [spend(17 / 60, 10, 'fixture-model-a', 'codex', base)]);
  assert.deepEqual(cyclesOf(report).map(cycle => [cycle.ended, cycle.open, cycle.sources]), [['reset', false, ['fixture-a', 'fixture-b']]]);
  assert.equal(report.measurements.pools[0].idle_cycles, 0, 'the lagging reading is neither stale nor another window');
});

test('plan yield separates local and unexplained movement and defines both yields', () => {
  const rows = [yieldRow(0, 1, 0, { start_reason: 'initial' }), yieldRow(1.1, 2, 15), yieldRow(2.1, 3, 25, { end_reason: null })];
  const report = planYield(rows, [spend(1.05, 10)]);
  const [cycle] = cyclesOf(report);
  assert.equal(cycle.movement_points, 25);
  assert.equal(cycle.unexplained_points, 10);
  assert.equal(cycle.api_usd_per_100_percent, 66.67);
  assert.equal(cycle.api_usd_per_100_percent_floor, 40);
  const definitions = report.observations.definitions as Record<string, string>;
  assert.match(definitions.unexplained_points, /no usage/);
  assert.match(definitions.unexplained_points, /lower bound/);
});

test('plan yield summarizes cycles with count, median and range, never one bare number', () => {
  const cycle = (index: number, used: number): Reading[] => {
    const resets = iso(cycleStart + (index + 1) * week);
    return [yieldRow(index * 168 + 1, index * 168 + 2, 0, { resets_at: resets, start_reason: 'gap' }),
      yieldRow(index * 168 + 2.1, index * 168 + 3, used, { resets_at: resets })];
  };
  const rows = [...cycle(0, 10), ...cycle(1, 10), ...cycle(2, 10), ...cycle(3, 3)];
  const usage = [spend(2.05, 10), spend(170.05, 20), spend(338.05, 40), spend(506.05, 40)];
  const report = planYield(rows, usage);
  const [summary] = report.measurements.summaries;
  assert.equal(summary.cycles, 4);
  assert.equal(summary.included_cycles, 3);
  assert.deepEqual(summary.excluded, { movement_below_minimum: 1 });
  assert.deepEqual(summary.api_usd_per_100_percent, { n: 3, median: 200, min: 100, max: 400 });
});

test('plan yield resolves declared plans, reports straddles and conflicts, and prices weekly yield', () => {
  const second = iso(cycleStart + 2 * week);
  const rows = [yieldRow(1, 2, 0, { start_reason: 'initial' }), yieldRow(2.1, 3, 40),
    yieldRow(169, 170, 0, { resets_at: second, start_reason: 'gap' }), yieldRow(170.1, 171, 50, { resets_at: second, end_reason: null }),
    { ...yieldRow(169, 170, 0, { resets_at: second, start_reason: 'initial' }), provider: 'codex', plan_type: 'Fixture Observed' },
    { ...yieldRow(170.1, 171, 50, { resets_at: second, end_reason: null }), provider: 'codex', plan_type: 'Fixture Observed' }];
  const prices: PlanPriceConfig = { path: null, present: true, valid: true, errors: [], periods: [
    { provider: 'claude', plan: 'Fixture Low', monthly_usd: 52, effective_from: '2026-11-01T00:00:00.000Z', effective_to: '2026-11-26T12:00:00.000Z' },
    { provider: 'claude', plan: 'Fixture High', monthly_usd: 104, effective_from: '2026-11-26T12:00:00.000Z', effective_to: null },
    { provider: 'codex', plan: 'Fixture Declared', monthly_usd: 52, effective_from: '2026-11-01T00:00:00.000Z', effective_to: null },
  ] };
  const report = planYield(rows, [spend(2.05, 10), spend(170.05, 60), spend(170.05, 30, 'fixture-model-a', 'codex')], { prices });
  const claude = cyclesOf(report).filter(cycle => cycle.provider === 'claude');
  assert.equal(claude[0].plan_state, 'straddles_plan_change');
  assert.equal(claude[0].in_summary, false);
  assert.equal(claude[1].plan, 'Fixture High');
  assert.equal(claude[1].plan_source, 'declared');
  assert.equal(claude[1].api_usd_per_100_percent, 120);
  assert.deepEqual(claude[1].price, { monthly_usd: 104, weekly_usd: 24, multiple: 5, multiple_floor: 5 });
  const codex = cyclesOf(report).find(cycle => cycle.provider === 'codex')!;
  assert.equal(codex.plan, 'Fixture Observed');
  assert.equal(codex.plan_source, 'observed');
  assert.equal(codex.price, null);
  assert.deepEqual(report.measurements.plan_conflicts.map(conflict => [conflict.provider, conflict.observed_plan, conflict.declared_plan]),
    [['codex', 'Fixture Observed', 'Fixture Declared']]);
  const summaries = report.measurements.summaries.filter(summary => summary.provider === 'claude');
  const straddle = summaries.find(summary => summary.plan_state === 'straddles_plan_change')!;
  assert.equal(straddle.cycles, 1);
  assert.equal(straddle.api_usd_per_100_percent, null);
  const high = summaries.find(summary => summary.plan === 'Fixture High')!;
  assert.deepEqual(high.price_multiple, { n: 1, median: 5, min: 5, max: 5 });
  assert.match(String(report.observations.price_convention), /52 weeks/);
});

test('plan yield attributes usage only to the pool its model draws from', () => {
  const pool = (bucket: string, used: number[]): Reading[] => used.map((value, index) => ({
    ...yieldRow(index * 1.1, index * 1.1 + 1, value, index === 0 ? { start_reason: 'initial' } : {}), provider: 'antigravity', bucket_id: bucket,
  }));
  const usage = [spend(1.05, 10, 'gemini-fixture-pro', 'antigravity'), spend(2.15, 4, 'claude-fixture', 'antigravity')];
  const report = planYield([...pool('gemini-weekly', [0, 10, 10]), ...pool('3p-weekly', [0, 10, 20]), ...pool('other-weekly', [0, 10, 20])], usage);
  const byBucket = Object.fromEntries(cyclesOf(report).map(cycle => [cycle.bucket_id, cycle]));
  assert.equal(byBucket['gemini-weekly'].usage.api_usd, 10);
  assert.deepEqual(byBucket['gemini-weekly'].usage.models.map(model => model.model), ['gemini-fixture-pro']);
  assert.equal(byBucket['3p-weekly'].usage.api_usd, 4);
  assert.equal(byBucket['3p-weekly'].unexplained_points, 10, 'a Gemini event does not explain third-party pool movement');
  assert.equal(byBucket['other-weekly'].usage.api_usd, 0);
  assert.equal(byBucket['other-weekly'].excluded_reason, 'pool_models_unknown');
  assert.equal(byBucket['other-weekly'].in_summary, false);
  assert.deepEqual([byBucket['other-weekly'].used_elsewhere, byBucket['other-weekly'].unexplained_points, byBucket['other-weekly'].unexplained_share],
    [false, null, null], 'usage that cannot be attributed to a pool is not evidence of use elsewhere');
  const other = report.measurements.summaries.find(summary => summary.bucket_id === 'other-weekly')!;
  assert.deepEqual([other.used_elsewhere_cycles, other.unexplained_points, other.unexplained_share], [0, null, null]);
  assert.deepEqual(Object.fromEntries(report.measurements.pools.map(entry => [entry.bucket_id, entry.usage_models])),
    { 'gemini-weekly': 'gemini', '3p-weekly': 'non_gemini', 'other-weekly': 'unknown' });
});

test('plan yield applies the quota identity rules: unknown accounts need an explicit assumption', () => {
  const rows = handoff(0).map(row => ({ ...row, account_key: null }));
  const strict = planYield(rows, handoffSpend);
  assert.deepEqual(cyclesOf(strict), []);
  assert.ok((strict.measurements.pools[0].excluded_segments.unknown_account ?? 0) > 0);
  const assumed = planYield(rows, handoffSpend, { assumeSingleAccount: ['claude'] });
  assert.equal(cyclesOf(assumed)[0].movement_points, 20);
  assert.equal(cyclesOf(assumed)[0].account, null);
});

const weeklyCycle = (index: number, used: number[], fields: Partial<Reading> = {}): Reading[] => {
  const resets = iso(cycleStart + (index + 1) * week);
  return used.map((value, step) => yieldRow(index * 168 + 1 + step, index * 168 + 1 + step, value,
    { resets_at: resets, start_reason: step > 0 ? 'changed' : index === 0 ? 'initial' : 'gap', ...fields }));
};
const fixturePrice: PlanPriceConfig = { path: null, present: true, valid: true, errors: [], periods: [
  { provider: 'claude', plan: 'Fixture High', monthly_usd: 104, effective_from: '2026-11-01T00:00:00.000Z', effective_to: null },
] };

test('plan yield leads with the yield of movement this store explains and counts windows used elsewhere apart', () => {
  const rows = [...weeklyCycle(0, [0, 20]), ...weeklyCycle(1, [0, 20]), ...weeklyCycle(2, [0, 30]),
    ...weeklyCycle(3, [0, 10, 25]), ...weeklyCycle(4, [0, 30, 50])];
  const usage = [spend(1.5, 20), spend(169.5, 40), spend(505.5, 1), spend(673.5, 60)];
  const report = planYield(rows, usage, { prices: fixturePrice }, cycleStart + 40 * 24 * hour);
  const [summary] = report.measurements.summaries;
  assert.deepEqual(summary.api_usd_per_100_percent, { n: 3, median: 200, min: 100, max: 200 },
    'a window with no local usage is not a zero-yield window');
  assert.deepEqual(summary.api_usd_per_100_percent_floor, { n: 3, median: 120, min: 100, max: 200 });
  assert.deepEqual(summary.price_multiple, { n: 3, median: 8.33, min: 4.17, max: 8.33 });
  assert.deepEqual(summary.price_multiple_floor, { n: 3, median: 5, min: 4.17, max: 8.33 });
  assert.equal(summary.used_elsewhere_cycles, 2);
  assert.deepEqual(summary.excluded, { used_elsewhere: 2 });
  assert.equal(summary.unexplained_share, round4((30 + 15 + 20) / (20 + 20 + 30 + 25 + 50)));
  const cycles = cyclesOf(report);
  assert.deepEqual(cycles.map(cycle => cycle.excluded_reason), [null, null, 'used_elsewhere', 'used_elsewhere', null]);
  assert.equal(cycles[2].api_usd_per_100_percent, null);
  assert.equal(cycles[3].api_usd_per_100_percent, null, 'a mostly unexplained window has no headline yield');
  assert.equal(cycles[3].api_usd_per_100_percent_floor, 4);
  assert.equal(cycles[4].api_usd_per_100_percent, 200);
  assert.equal(cycles[4].api_usd_per_100_percent_floor, 120);
  assert.deepEqual(cycles[4].price, { monthly_usd: 104, weekly_usd: 24, multiple: 8.33, multiple_floor: 5 });
  assert.equal(report.observations.max_unexplained_share, 0.5);
});

test('plan yield closes a window a new window or plan replaced before its reset, dated to what was observed', () => {
  const nowAt = cycleStart + 72 * hour;
  const later = iso(cycleStart + 48 * hour + week);
  const replaced = [yieldRow(1, 1, 0, { start_reason: 'initial' }), yieldRow(2, 2, 10), yieldRow(3, 3, 20),
    yieldRow(48, 48, 0, { resets_at: later }), yieldRow(49, 49, 5, { resets_at: later }), yieldRow(50, 50, 12, { resets_at: later })];
  const stale = yieldRow(60, 60, 40, { resets_at: iso(cycleStart), end_reason: null });
  const report = planYield([...replaced, stale], [spend(1.5, 5), spend(2.5, 5), spend(48.5, 5), spend(49.5, 5)], {}, nowAt);
  const [first, second] = cyclesOf(report).filter(cycle => cycle.bucket_id === 'weekly');
  assert.equal(first.open, false, 'a window a later reading replaced is not open');
  assert.equal(first.ended, 'superseded');
  assert.equal(first.ended_at, iso(cycleStart + 48 * hour));
  assert.equal(first.observed_fraction, round4(2 / 48), 'observed over the span the window lasted, not its nominal length');
  assert.equal(second.open, true);
  assert.equal(second.ended, null);
  assert.equal(second.ended_at, null);
  assert.equal(second.observed_fraction, round4(2 / 24), 'an open window is observed over its elapsed span');
  const [summary] = report.measurements.summaries.filter(entry => entry.bucket_id === 'weekly');
  assert.equal(summary.open_cycles, 1);
  assert.equal(summary.ended_early_cycles, 1);

  const plan = (rows: Reading[], planType: string) => rows.map(row => ({ ...row, provider: 'codex', plan_type: planType }));
  const fiveHour = iso(cycleStart + 7 * hour);
  const changed = [...plan([yieldRow(1, 1, 0, { start_reason: 'initial' }), yieldRow(2, 2, 10)], 'Fixture Lite'),
    ...plan([yieldRow(3, 3, 0, { resets_at: fiveHour, window_minutes: 300 }), yieldRow(4, 4, 10, { resets_at: fiveHour, window_minutes: 300 }),
      yieldRow(5, 5, 15, { resets_at: fiveHour, window_minutes: 300, end_reason: null })], 'Fixture Plus'),
    { ...yieldRow(8, 8, 3, { resets_at: iso(cycleStart + 3 * hour), end_reason: null }), provider: 'codex', bucket_id: 'stale', plan_type: 'Fixture Plus' }];
  const byPlan = cyclesOf(planYield(changed, [spend(1.5, 5, 'fixture-model-a', 'codex')], {}, nowAt)).filter(cycle => cycle.bucket_id === 'weekly');
  const lite = byPlan.find(cycle => cycle.plan === 'Fixture Lite')!;
  assert.deepEqual([lite.open, lite.ended, lite.ended_at], [false, 'plan_changed', iso(cycleStart + 3 * hour)]);
  const plus = byPlan.find(cycle => cycle.plan === 'Fixture Plus')!;
  assert.deepEqual([plus.open, plus.ended, plus.ended_at], [false, 'reset', fiveHour]);
});

test('plan yield flags a window whose usage is materially unpriced and keeps it out of the median', () => {
  const rows = [0, 1, 2, 3, 4, 5].flatMap(index => weeklyCycle(index, [0, index === 2 ? 25 : 20]));
  const at = (index: number, step = 0) => index * 168 + 1.1 + step * 0.01;
  const priced = (index: number, count: number, cost: number) => Array.from({ length: count }, (_, step) => spend(at(index, step), cost));
  const unpriced = (index: number, tokens: Partial<UsageEvent> = {}) => ({ ...spend(at(index, 50), 0, 'fixture-unpriced'), cost_missing: 1, ...tokens });
  const reportedZero = (index: number) => ({ ...spend(at(index, 60), 0), tokens_in: 1_000_000 });
  const tiny = { tokens_in: 2, tokens_out: 0, cache_read_tokens: 0, cache_write_tokens: 0 };
  const usage = [
    ...priced(0, 1, 20), unpriced(0),
    ...priced(1, 1, 40), reportedZero(1),
    ...priced(2, 25, 1), unpriced(2),
    ...priced(3, 20, 1.5), unpriced(3, { tokens_in: 1_000_000 }),
    ...priced(4, 3, 10), unpriced(4, tiny),
    ...priced(5, 10, 3), unpriced(5, tiny),
  ];
  const report = planYield(rows, usage, {}, cycleStart + 50 * 24 * hour);
  const [summary] = report.measurements.summaries;
  assert.deepEqual(summary.api_usd_per_100_percent, { n: 3, median: 150, min: 100, max: 200 },
    'a window whose dollars are incomplete does not feed the median, and a reported zero cost is not missing');
  const cycles = cyclesOf(report);
  assert.equal(cycles[1].usage.unpriced_events, 0, 'a token event whose cost was reported as zero is priced');
  assert.deepEqual(cycles.map(cycle => cycle.unpriced_usage), [true, false, false, true, true, false],
    'flagged at 5% of tokens or a quarter of calls; a few small unpriced calls are not material');
  assert.deepEqual([cycles[0].usage.unpriced_event_share, cycles[0].usage.unpriced_token_share], [0.5, 0.5]);
  assert.equal(cycles[2].usage.unpriced_token_share, round4(1 / 26));
  assert.equal(cycles[4].usage.unpriced_event_share, 0.25);
  assert.ok(cycles[5].usage.unpriced_token_share! < 0.001);
  assert.deepEqual(cycles.map(cycle => cycle.excluded_reason), ['unpriced_usage', null, null, 'unpriced_usage', 'unpriced_usage', null]);
  assert.deepEqual(summary.excluded, { unpriced_usage: 3 });
  assert.equal(summary.unpriced_cycles, 3);
  assert.deepEqual([report.observations.max_unpriced_token_share, report.observations.max_unpriced_event_share], [0.05, 0.25]);
});

test('plan yield judges the declared plan of a window that ended early over the span its readings cover', () => {
  const later = iso(cycleStart + 60 * hour + week);
  const rows = [yieldRow(1, 1, 0, { start_reason: 'initial' }), yieldRow(2, 2, 10),
    yieldRow(60, 60, 0, { resets_at: later }), yieldRow(61, 61, 10, { resets_at: later, end_reason: null })];
  const prices: PlanPriceConfig = { path: null, present: true, valid: true, errors: [], periods: [
    { provider: 'claude', plan: 'Fixture Low', monthly_usd: 52, effective_from: '2026-11-01T00:00:00.000Z', effective_to: iso(cycleStart + 50 * hour) },
    { provider: 'claude', plan: 'Fixture High', monthly_usd: 104, effective_from: iso(cycleStart + 50 * hour), effective_to: null },
  ] };
  const [replaced, current] = cyclesOf(planYield(rows, [spend(1.5, 6), spend(60.5, 12)], { prices }));
  assert.equal(replaced.ended, 'superseded');
  assert.deepEqual([replaced.plan, replaced.plan_state], ['Fixture Low', 'single'],
    'a declared change after its last reading does not make it straddle');
  assert.deepEqual(replaced.price, { monthly_usd: 52, weekly_usd: 12, multiple: 5, multiple_floor: 5 });
  assert.deepEqual([current.ended, current.plan, current.plan_state], ['reset', 'Fixture High', 'single']);
  const straddling = cyclesOf(planYield(rows.slice(0, 2), [spend(1.5, 6)], { prices }));
  assert.equal(straddling[0].plan_state, 'straddles_plan_change', 'a window that ran to its reset is judged over its nominal span');
});

test('plan yield counts a declared plan change at the final reading of a window that ended early', () => {
  const later = iso(cycleStart + 60 * hour + week);
  const rows = [yieldRow(1, 1, 0, { start_reason: 'initial' }), yieldRow(2, 2, 10),
    yieldRow(60, 60, 0, { resets_at: later }), yieldRow(61, 61, 10, { resets_at: later, end_reason: null })];
  const prices: PlanPriceConfig = { path: null, present: true, valid: true, errors: [], periods: [
    { provider: 'claude', plan: 'Fixture Low', monthly_usd: 52, effective_from: '2026-11-01T00:00:00.000Z', effective_to: iso(cycleStart + 2 * hour) },
    { provider: 'claude', plan: 'Fixture High', monthly_usd: 104, effective_from: iso(cycleStart + 2 * hour), effective_to: null },
  ] };
  const [replaced] = cyclesOf(planYield(rows, [spend(1.5, 6), spend(60.5, 12)], { prices }));
  assert.equal(replaced.ended, 'superseded');
  assert.deepEqual([replaced.plan_state, replaced.price], ['straddles_plan_change', null],
    'the span its readings cover includes the last reading');
});

test('plan yield ends a window at its replacement even when a stale reading repeats the old reset afterwards', () => {
  const later = iso(cycleStart + 48 * hour + week);
  const rows = [yieldRow(1, 1, 0, { start_reason: 'initial' }), yieldRow(2, 2, 10),
    yieldRow(48, 48, 0, { resets_at: later }), yieldRow(49, 49, 5, { resets_at: later }),
    yieldRow(50, 50, 10, { source: 'fixture-stale' }), yieldRow(50.1, 50.1, 25, { source: 'fixture-stale', end_reason: null })];
  const usage = [spend(1.5, 5), spend(48.5, 5), spend(50.05, 5)];
  const [replaced, current] = cyclesOf(planYield(rows, usage, {}, cycleStart + 72 * hour));
  assert.deepEqual([replaced.open, replaced.ended, replaced.ended_at], [false, 'superseded', iso(cycleStart + 48 * hour)],
    'a stale repeat of the old reset does not reopen the window');
  assert.equal(replaced.movement_points, 10, 'readings after the end add no movement');
  assert.equal(replaced.usage.api_usd, 5, 'nor usage');
  assert.deepEqual(replaced.sources, ['fixture-a']);
  assert.equal(current.open, true);
});

test('plan yield counts a window used elsewhere or unpriced even when an earlier reason excludes it', () => {
  const second = iso(cycleStart + 2 * week);
  const rows = [yieldRow(1, 1, 0, { start_reason: 'initial' }), yieldRow(2, 2, 20),
    yieldRow(169, 169, 0, { resets_at: second, start_reason: 'gap' }), yieldRow(170, 170, 20, { resets_at: second, end_reason: null })];
  const prices: PlanPriceConfig = { path: null, present: true, valid: true, errors: [], periods: [
    { provider: 'claude', plan: 'Fixture Low', monthly_usd: 52, effective_from: '2026-11-01T00:00:00.000Z', effective_to: iso(cycleStart + 100 * hour) },
    { provider: 'claude', plan: 'Fixture High', monthly_usd: 104, effective_from: iso(cycleStart + 100 * hour), effective_to: null },
  ] };
  const usage = [{ ...spend(169.5, 0, 'fixture-unpriced'), cost_missing: 1 }];
  const report = planYield(rows, usage, { prices });
  const straddle = report.measurements.summaries.find(summary => summary.plan_state === 'straddles_plan_change')!;
  assert.equal(straddle.used_elsewhere_cycles, 1, 'a straddling window used elsewhere is still counted as used elsewhere');
  assert.deepEqual(straddle.excluded, { straddles_plan_change: 1 });
  const [straddling, unpriced] = cyclesOf(report);
  assert.deepEqual([straddling.excluded_reason, straddling.used_elsewhere], ['straddles_plan_change', true]);
  assert.deepEqual([unpriced.excluded_reason, unpriced.unpriced_usage], ['unpriced_usage', true]);
});

test('plan yield drops a stale reading of an ended window instead of letting it close the window that replaced it', () => {
  const later = iso(cycleStart + 48 * hour + week);
  const rows = [yieldRow(1, 1, 0, { plan_type: 'Fixture Low', start_reason: 'initial' }), yieldRow(2, 2, 10, { plan_type: 'Fixture Low' }),
    yieldRow(48, 48, 0, { plan_type: 'Fixture High', resets_at: later }), yieldRow(49, 49, 5, { plan_type: 'Fixture High', resets_at: later }),
    yieldRow(49.1, 49.1, 10, { plan_type: 'Fixture Low', source: 'fixture-stale' }),
    yieldRow(49.2, 49.2, 20, { plan_type: 'Fixture High', resets_at: later, end_reason: null })];
  const usage = [spend(1.5, 5), spend(48.5, 5), spend(49.15, 5)];
  const [replaced, current] = cyclesOf(planYield(rows, usage, {}, cycleStart + 72 * hour));
  assert.deepEqual([replaced.ended, replaced.plan], ['plan_changed', 'Fixture Low']);
  assert.deepEqual([current.open, current.ended, current.plan], [true, null, 'Fixture High'],
    'a stale reading of the old plan does not close its successor');
  assert.equal(current.movement_points, 20, 'nor cut its later movement');
  assert.equal(current.usage.api_usd, 10, 'or usage');
});

test('plan yield does not let a reading of a window that has not started end the current one', () => {
  const rows = [yieldRow(1, 1, 0, { start_reason: 'initial' }), yieldRow(2, 2, 10),
    yieldRow(3, 3, 0, { resets_at: iso(cycleStart + 3 * week) }),
    yieldRow(4, 4, 20, { end_reason: null })];
  const usage = [spend(1.5, 5), spend(3.5, 5)];
  const [current] = cyclesOf(planYield(rows, usage, {}, cycleStart + 72 * hour));
  assert.deepEqual([current.open, current.ended, current.resets_at], [true, null, iso(cycleStart + week)]);
});

test('plan yield judges a replaced window idle when its only positive reading is a stale one after it ended', () => {
  const later = iso(cycleStart + 48 * hour + week);
  const rows = [yieldRow(1, 1, 0, { start_reason: 'initial' }), yieldRow(2, 2, 0),
    yieldRow(48, 48, 0, { resets_at: later }), yieldRow(49, 49, 5, { resets_at: later }),
    yieldRow(50, 50, 10, { source: 'fixture-stale', end_reason: null })];
  const report = planYield(rows, [spend(48.5, 5)], {}, cycleStart + 72 * hour);
  assert.deepEqual(cyclesOf(report).map(cycle => cycle.resets_at), [later], 'the replaced window is idle, not an excluded active window');
  assert.equal(report.measurements.pools[0].idle_cycles, 1);
});

test('plan yield drops a stale reading of an ended window even after that window\'s nominal reset', () => {
  const later = iso(cycleStart + 48 * hour + week);
  const rows = [yieldRow(1, 1, 0, { plan_type: 'Fixture Low', start_reason: 'initial' }), yieldRow(2, 2, 10, { plan_type: 'Fixture Low' }),
    yieldRow(48, 48, 0, { plan_type: 'Fixture Low', resets_at: later }), yieldRow(49, 49, 5, { plan_type: 'Fixture Low', resets_at: later }),
    yieldRow(170, 170, 10, { plan_type: 'Fixture High', source: 'fixture-stale', end_reason: null })];
  const [replaced] = cyclesOf(planYield(rows, [spend(1.5, 5), spend(48.5, 5)], {}, cycleStart + 200 * hour));
  assert.deepEqual([replaced.ended, replaced.plan_state, replaced.plan], ['superseded', 'single', 'Fixture Low'],
    'the stale reading\'s plan is no evidence about the window it repeats');
  assert.deepEqual(replaced.sources, ['fixture-a']);
});

test('plan yield builds cycles from the windows its classification assigned, not from a second reset comparison', () => {
  const reset = cycleStart + week;
  const rows = [yieldRow(1, 1, 5, { plan_type: 'Fixture Low', start_reason: 'initial' }),
    yieldRow(1.1, 1.1, 15, { plan_type: 'Fixture Low', resets_at: iso(reset + 50_000) }),
    yieldRow(3, 3, 0, { plan_type: 'Fixture High', resets_at: iso(reset + 100_000), start_reason: 'gap' }),
    yieldRow(4, 4, 20, { plan_type: 'Fixture High', resets_at: iso(reset + 100_000), end_reason: null })];
  const usage = [spend(1.05, 5), spend(3.5, 5)];
  const cycles = cyclesOf(planYield(rows, usage, {}, cycleStart + 72 * hour));
  assert.deepEqual(cycles.map(cycle => [cycle.plan, cycle.plan_state, cycle.ended, cycle.open, cycle.movement_points]),
    [['Fixture Low', 'single', 'plan_changed', false, 10], ['Fixture High', 'single', null, true, 20]]);
});

test('plan yield drops a reading taken after its window reset, before any successor was seen', () => {
  const rows = [yieldRow(1, 1, 0, { plan_type: 'Fixture Low', start_reason: 'initial' }), yieldRow(2, 2, 10, { plan_type: 'Fixture Low' }),
    yieldRow(170, 170, 10, { plan_type: 'Fixture High', source: 'fixture-stale', end_reason: null })];
  const [ended] = cyclesOf(planYield(rows, [spend(1.5, 5)], {}, cycleStart + 200 * hour));
  assert.deepEqual([ended.ended, ended.plan_state, ended.plan, ended.sources], ['reset', 'single', 'Fixture Low', ['fixture-a']]);
});

test('plan yield never links two readings across a stale stretch longer than the handoff gap', () => {
  const minute = hour / 60;
  const stale = iso(cycleStart + week - 2 * hour);
  const rows = [yieldRow(1, 1, 0, { start_reason: 'initial' }), yieldRow(1 + 5 / 60, 1 + 5 / 60, 10),
    yieldRow(1 + 10 / 60, 1 + 10 / 60, 10, { resets_at: stale }), yieldRow(1 + 20 / 60, 1 + 20 / 60, 10, { resets_at: stale }),
    yieldRow(1 + 30 / 60, 1 + 30 / 60, 10, { resets_at: stale }), yieldRow(1 + 40 / 60, 1 + 40 / 60, 30, { end_reason: null })];
  const usage = [spend(1 + 2 / 60, 5), spend(1 + 20 / 60, 7)];
  const [cycle] = cyclesOf(planYield(rows, usage, {}, cycleStart + 2 * hour + 30 * minute));
  assert.equal(cycle.movement_points, 10, 'the rise across the 35-minute stretch of stale readings is not movement');
  assert.equal(cycle.usage.api_usd, 5, 'nor is the usage inside it');
  assert.equal(cycle.runs, 2);
});

test('plan yield keeps a reading taken within the tolerance before its window starts in the run', () => {
  const minute = hour / 60;
  const rows = [yieldRow(-0.5 / 60, -0.5 / 60, 0, { start_reason: 'initial' }), yieldRow(5 / 60, 5 / 60, 10),
    yieldRow(10 / 60, 10 / 60, 15, { end_reason: null })];
  const usage = [spend(2 / 60, 5), spend(7 / 60, 5)];
  const [cycle] = cyclesOf(planYield(rows, usage, {}, cycleStart + 20 * minute));
  assert.equal(cycle.movement_points, 15);
  assert.equal(cycle.usage.api_usd, 10, 'usage before the second reading is inside the run');
  assert.equal(cycle.unexplained_points, 0);
});

test('plan yield cuts movement at a window\'s reset even when a reading reports that reset a little later', () => {
  const reset = cycleStart + week;
  const minute = hour / 60;
  const rows = [yieldRow(week / hour - 20 / 60, week / hour - 20 / 60, 40, { start_reason: 'initial' }),
    yieldRow(week / hour - 10 / 60, week / hour - 10 / 60, 50),
    yieldRow(week / hour + 20 / 3600, week / hour + 20 / 3600, 60, { source: 'fixture-b', resets_at: iso(reset + 40_000), end_reason: null })];
  const usage = [spend(week / hour - 15 / 60, 5)];
  const cycles = cyclesOf(planYield(rows, usage, {}, reset + 30 * minute));
  assert.equal(cycles.length, 1);
  assert.deepEqual([cycles[0].ended, cycles[0].ended_at, cycles[0].movement_points], ['reset', iso(reset), 10],
    'a rise reported after the reset the usage join stops at is not movement');
});

const fiveHourBase = Date.parse('2026-11-23T10:00:00Z');
const fiveHour = (from: number, until: number, used: number, reset: number, fields: Partial<Reading> = {}): Reading => ({
  ...yieldRow(0, 0, used), provider: 'codex', bucket_id: 'primary', window_minutes: 300,
  sampled_at: iso(fiveHourBase + from * 60_000), observed_until: iso(fiveHourBase + until * 60_000),
  resets_at: iso(fiveHourBase + reset * 60_000), reset_raw: JSON.stringify(iso(fiveHourBase + reset * 60_000)), ...fields,
});
const fiveHourSpend = (minutes: number, cost: number) => spend(minutes / 60, cost, 'fixture-model-a', 'codex', fiveHourBase);

test('plan yield never lets an idle window slide onto the reset of a window that already ended', () => {
  const rows = [fiveHour(3, 3, 0, 303, { start_reason: 'initial' }), fiveHour(5, 5, 10, 303),
    fiveHour(7, 7, 0, 367, { window_minutes: 360 }), fiveHour(9, 9, 0, 300),
    fiveHour(12, 12, 10, 303, { source: 'fixture-stale' }),
    fiveHour(20, 20, 5, 320), fiveHour(25, 25, 8, 320, { end_reason: null })];
  const report = planYield(rows, [fiveHourSpend(4, 5), fiveHourSpend(18, 5)], {}, fiveHourBase + 60 * 60_000);
  assert.deepEqual(cyclesOf(report).map(cycle => [cycle.resets_at, cycle.ended, cycle.movement_points]),
    [[iso(fiveHourBase + 303 * 60_000), 'plan_changed', 10], [iso(fiveHourBase + 320 * 60_000), null, 8]],
    'a stale repeat of the ended window is stale, so the idle window keeps its own identity');
});

test('plan yield counts a reading held across its window\'s reset as observed up to the reset', () => {
  const rows = [fiveHour(270, 270, 0, 300, { start_reason: 'initial' }), fiveHour(280, 280, 10, 300), fiveHour(290, 302, 20, 300),
    fiveHour(305, 305, 0, 605, { end_reason: null })];
  const [cycle] = cyclesOf(planYield(rows, [fiveHourSpend(275, 5), fiveHourSpend(285, 5), fiveHourSpend(295, 5)], {}, fiveHourBase + 400 * 60_000));
  assert.deepEqual([cycle.ended, cycle.movement_points], ['reset', 20]);
  assert.equal(cycle.usage.api_usd, 15, 'usage while the held reading still showed the window counts');
});

test('plan yield never explains movement with usage from before the window started', () => {
  const rows = [fiveHour(0, 0, 0, 300, { start_reason: 'initial' }), fiveHour(10, 10, 0, 310), fiveHour(15, 15, 20, 314),
    fiveHour(20, 20, 20, 314, { end_reason: null })];
  const report = planYield(rows, [fiveHourSpend(11, 5)], {}, fiveHourBase + 30 * 60_000);
  const [cycle] = cyclesOf(report);
  assert.deepEqual([cycle.resets_at, cycle.movement_points, cycle.unexplained_points, cycle.usage.api_usd],
    [iso(fiveHourBase + 314 * 60_000), 20, 20, 0], 'usage the join leaves out cannot explain the rise');
  assert.equal(cycle.excluded_reason, 'used_elsewhere');
  assert.equal(cycle.api_usd_per_100_percent, null, 'so no zero yield enters the median');
});
