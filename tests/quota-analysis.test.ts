import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProviderName } from '../src/db/queries.js';
import Database from 'better-sqlite3';
import { analyzeQuotaDatabase } from '../scripts/verify/quota-analysis.js';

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
