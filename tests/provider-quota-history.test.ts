import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, beforeEach } from 'node:test';
import { analyzeQuotaDatabase } from '../scripts/verify/quota-analysis.js';
import type { ProviderQuotaSnapshotInput } from '../src/db/queries.js';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-quota-history-'));
process.env.AGENTMONITOR_DB_PATH = path.join(directory, 'fixture.db');
process.env.AGENTMONITOR_CODEX_QUOTA_POLL_INTERVAL_MS = '60000';
process.env.AGENTMONITOR_CLAUDE_QUOTA_POLL_INTERVAL_MS = '300000';
process.env.AGENTMONITOR_ANTIGRAVITY_QUOTA_POLL_INTERVAL_MS = '300000';
const { initSchema } = await import('../src/db/schema.js');
const { getDb, closeDb } = await import('../src/db/connection.js');
const { getProviderQuotas, upsertProviderQuotaSnapshot } = await import('../src/db/queries.js');
initSchema();
const db = getDb();
assert.equal(fs.realpathSync(db.name), fs.realpathSync(process.env.AGENTMONITOR_DB_PATH));
after(() => {
  closeDb();
  fs.rmSync(directory, { recursive: true, force: true });
});
beforeEach(() => getDb().exec('DELETE FROM provider_quotas; DELETE FROM provider_quota_samples; DELETE FROM provider_quota_bucket_history;'));
const at = (minute: number) => new Date(Date.UTC(2026, 11, 9, 0, minute)).toISOString();
const reset = '2026-12-16T00:00:00.123Z';
function write(minute: number, fields: Partial<ProviderQuotaSnapshotInput> = {}) {
  upsertProviderQuotaSnapshot({ provider: 'codex', source: 'codex-app-server', updated_at: at(minute),
    status: 'available', buckets: [{ id: 'weekly', used_percent: 40, resets_at: reset }], ...fields });
}
function history() {
  return getDb().prepare('SELECT * FROM provider_quota_bucket_history ORDER BY id').all() as Array<{
    id: number; bucket_id: string; used_percent: number | null; remaining_amount: number | null; reset_raw: string;
    sampled_at: string; observed_until: string; observation_count: number; max_gap_ms: number;
    start_reason: string; end_reason: string | null; source: string | null; source_version: string | null; account_key: string | null;
  }>;
}
function quota() {
  return getProviderQuotas().find(row => row.provider === 'codex')!;
}

test('one day of identical minute polls creates one interval with actual observation coverage', () => {
  for (let minute = 0; minute < 1440; minute++) write(minute);
  const rows = history();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].sampled_at, at(0));
  assert.equal(rows[0].observed_until, at(1439));
  assert.equal(rows[0].observation_count, 1440);
  assert.equal(rows[0].max_gap_ms, 60_000);
  assert.equal(db.prepare('SELECT count(*) FROM provider_quota_collection_state').pluck().get(), 1);
});

test('changed absolute readings survive within five minutes and preserve all pool identities', () => {
  const buckets = [{ id: 'gemini-5h', used_percent: 10 }, { id: 'gemini-week', used_percent: 20 },
    { id: 'thirdparty-5h', used_percent: 30 }, { id: 'thirdparty-week', used_percent: 40 }];
  write(0, { buckets });
  write(1, { buckets: buckets.map(row => row.id === 'gemini-week' ? { ...row, used_percent: 21 } : row) });
  assert.equal(history().length, 5);
  assert.deepEqual(quota().buckets.map(row => [row.id, row.used_percent]), [
    ['gemini-5h', 10], ['gemini-week', 21], ['thirdparty-5h', 30], ['thirdparty-week', 40],
  ]);
  assert.equal(history().find(row => row.end_reason === 'changed')?.bucket_id, 'gemini-week');
});

test('sleep gaps and refresh failures split unchanged readings without bridging missing time', () => {
  write(0);
  write(1);
  write(61);
  write(62, { status: 'error', buckets: undefined });
  assert.equal(quota().buckets[0].observed_at, at(61));
  assert.equal(quota().windows_observed_at, at(61));
  assert.equal(quota().stale, true);
  write(63);
  assert.deepEqual(history().map(row => [row.sampled_at, row.observed_until, row.start_reason, row.end_reason]), [
    [at(0), at(1), 'initial', 'gap'], [at(61), at(61), 'gap', 'failure'], [at(63), at(63), 'failure', null],
  ]);
});

test('sources, versions, plans, and private account identities cannot share intervals', () => {
  write(0, { account_label: 'first@example.com', source_version: '1' });
  write(1, { account_label: 'second@example.com', source_version: '1' });
  write(2, { account_label: 'second@example.com', source_version: '2' });
  write(3, { account_label: 'second@example.com', source_version: '2', source: 'codex-statusline' });
  write(4, { account_label: 'second@example.com', source_version: '2', source: 'codex-statusline', plan_type: 'pro' });
  const rows = history();
  assert.equal(rows.length, 5);
  assert.equal(new Set(rows.map(row => row.account_key)).size, 2);
  assert.equal(rows[0].account_key?.length, 64);
  assert.ok(rows.slice(1).every(row => row.start_reason === 'context_changed'));
  assert.doesNotMatch(JSON.stringify(rows), /example\.com/);
  assert.doesNotMatch(db.prepare('SELECT buckets_json FROM provider_quota_collection_state').pluck().get() as string, /example\.com/);
});

test('failure from a different account never exposes the old account bucket readings', () => {
  write(0, { account_key: 'first', primary: { used_percent: 40 } });
  write(1, { account_key: 'second', status: 'error', buckets: undefined });
  assert.deepEqual(quota().buckets, []);
  assert.equal(quota().primary, null);
  write(2, { account_key: 'second' });
  assert.equal(history().length, 2);
});

test('out-of-order and duplicate explicit observations cannot mutate history or current readings', () => {
  write(10);
  write(11, { status: 'error', buckets: undefined });
  const before = JSON.stringify(history());
  write(9, { buckets: [{ id: 'weekly', used_percent: 99 }] });
  write(11, { buckets: [{ id: 'weekly', used_percent: 99 }] });
  assert.equal(JSON.stringify(history()), before);
  assert.equal(quota().status, 'error');
  assert.equal(quota().updated_at, at(11));
  assert.equal(quota().buckets[0].used_percent, 40);
  write(12);
  assert.equal(history().length, 2);
});

test('unstamped same-millisecond receipts retain distinct changes with monotonic receipt times', t => {
  t.mock.method(Date, 'now', () => Date.parse(at(0)));
  write(0, { updated_at: undefined, buckets: [{ id: 'weekly', used_percent: 40 }] });
  write(0, { updated_at: undefined, buckets: [{ id: 'weekly', used_percent: 41 }] });
  assert.deepEqual(history().map(row => row.used_percent), [40, 41]);
  assert.equal(history()[0].sampled_at, at(0));
  assert.equal(history()[1].sampled_at, '2026-12-09T00:00:00.001Z');
});

test('disappearing and returning buckets create new intervals while retained buckets extend', () => {
  write(0, { buckets: [{ id: 'a', used_percent: 1 }, { id: 'b', used_percent: 2 }] });
  write(1, { buckets: [{ id: 'a', used_percent: 1 }] });
  write(2, { buckets: [{ id: 'a', used_percent: 1 }, { id: 'b', used_percent: 2 }] });
  assert.deepEqual(history().map(row => [row.bucket_id, row.observation_count, row.start_reason, row.end_reason]), [
    ['a', 3, 'initial', null], ['b', 1, 'initial', 'bucket_missing'], ['b', 1, 'bucket_missing', null],
  ]);
});

test('moving reset estimates remain raw changed observations without inferred cycle semantics', () => {
  write(0, { buckets: [{ id: 'five-hour', used_percent: 0, resets_at: '2026-12-09T05:00:00+00:00' }] });
  write(1, { buckets: [{ id: 'five-hour', used_percent: 0, resets_at: '2026-12-09T05:01:00+00:00' }] });
  assert.deepEqual(history().map(row => [row.used_percent, row.reset_raw, row.start_reason]), [
    [0, '"2026-12-09T05:00:00+00:00"', 'initial'], [0, '"2026-12-09T05:01:00+00:00"', 'changed'],
  ]);
});

test('amount-only and disabled pools remain distinct with no fabricated percent', () => {
  write(0, { buckets: [{ id: 'credits', remaining_amount: 123 }, { id: 'disabled', disabled: true }] });
  assert.equal(quota().buckets[0].used_percent, null);
  assert.equal(quota().buckets[0].remaining_percent, null);
  assert.equal(quota().buckets[0].remaining_amount, 123);
  assert.equal(quota().buckets[1].disabled, true);
});

test('invalid or unbounded bucket payloads roll back the complete snapshot', () => {
  write(0);
  for (const buckets of [
    [{ id: 'bad', used_percent: Number.NaN }], [{ id: 'bad', remaining_amount: Infinity }],
    [{ id: 'same' }, { id: 'same' }], Array.from({ length: 65 }, (_, index) => ({ id: String(index) })),
  ]) assert.throws(() => write(1, { buckets }), RangeError);
  assert.equal(history().length, 1);
  assert.equal(quota().updated_at, at(0));
});

test('additive migration leaves legacy history untouched and does not infer old continuity', () => {
  db.exec(`DROP TABLE provider_quota_collection_state; DROP TABLE provider_quota_bucket_history; PRAGMA user_version = 36`);
  db.prepare(`INSERT INTO provider_quota_samples (provider, sampled_at, observed_until, primary_used_percent)
    VALUES ('codex', ?, ?, 40)`).run(at(0), at(720));
  const legacy = db.prepare('SELECT * FROM provider_quota_samples').all();
  initSchema();
  assert.deepEqual(db.prepare('SELECT * FROM provider_quota_samples').all(), legacy);
  assert.deepEqual(history(), []);
  write(721, { primary: { used_percent: 40 } });
  assert.deepEqual(db.prepare('SELECT * FROM provider_quota_samples ORDER BY id LIMIT 1').all(), legacy);
  assert.equal(history()[0].sampled_at, at(721));
  assert.equal(history()[0].observation_count, 1);
});


test('a failure from another collector keeps the reading and its history, and a later success switches source', () => {
  write(0, { source: 'codex-statusline', account_key: 'same', primary: { used_percent: 40 } });
  write(1, { source: 'codex-app-server', account_key: 'same', status: 'error', buckets: undefined, error_message: 'poll failed' });
  assert.equal(quota().status, 'available');
  assert.equal(quota().source, 'codex-statusline');
  assert.equal(quota().error_message, 'poll failed');
  assert.equal(quota().updated_at, at(1));
  assert.equal(quota().buckets[0].used_percent, 40);
  assert.equal(quota().primary?.used_percent, 40);
  assert.equal(quota().buckets[0].observed_at, at(0));
  assert.deepEqual(history().map(row => [row.source, row.end_reason]), [['codex-statusline', null]]);
  write(2, { account_key: 'same' });
  assert.equal(history().length, 2);
  assert.equal(history()[0].end_reason, 'context_changed');
  assert.equal(history()[1].source, 'codex-app-server');
});

test('a failure from another collector that names a different account does not keep the old reading', () => {
  write(0, { source: 'codex-statusline', account_key: 'first', primary: { used_percent: 40 } });
  write(1, { source: 'codex-app-server', account_key: 'second', status: 'error', buckets: undefined });
  assert.equal(quota().status, 'error');
  assert.deepEqual(quota().buckets, []);
  assert.equal(quota().primary, null);
});


test('source-specific continuity thresholds permit expected polls but end substantially missed coverage', () => {
  for (const [source, limit] of [['codex-app-server', 3], ['claude-oauth-usage', 15],
    ['antigravity-cli-usage', 15], ['push-statusline', 15]] as const) {
    db.exec('DELETE FROM provider_quotas; DELETE FROM provider_quota_bucket_history;');
    write(0, { source });
    write(limit, { source });
    write(2 * limit + 1, { source });
    assert.deepEqual(history().map(row => [row.observation_count, row.start_reason]), [[2, 'initial'], [1, 'gap']], source);
  }
});

test('legacy windows keep their bounded normalization without fabricating empty fallback buckets', () => {
  write(0, { buckets: undefined, primary: { used_percent: 101, window_minutes: -1 } });
  assert.equal(quota().primary?.used_percent, 100);
  assert.equal(quota().buckets[0].used_percent, 100);
  assert.equal(quota().buckets[0].window_minutes, 0);
  write(1, { status: undefined, buckets: undefined, primary: { used_percent: null } });
  assert.equal(quota().status, 'unavailable');
  assert.deepEqual(quota().buckets, []);
});

test('upgraded legacy windows remain visible as buckets before a successful new collection', () => {
  db.exec('DROP TABLE provider_quota_collection_state; DROP TABLE provider_quota_bucket_history; PRAGMA user_version = 36');
  db.prepare(`INSERT INTO provider_quotas (provider, agent_type, status, source, updated_at, windows_observed_at,
    primary_used_percent, primary_window_minutes, primary_resets_at,
    secondary_used_percent, secondary_window_minutes, secondary_resets_at)
    VALUES ('codex', 'codex', 'available', 'codex-app-server', ?, ?, 40, 300, ?, 70, 10080, ?)`)
    .run(at(0), at(0), reset, reset);
  initSchema();
  const expected = [
    { id: 'primary', label: null, used_percent: 40, remaining_percent: 60, remaining_amount: null,
      resets_at: reset, window_minutes: 300, disabled: false, observed_at: at(0) },
    { id: 'secondary', label: null, used_percent: 70, remaining_percent: 30, remaining_amount: null,
      resets_at: reset, window_minutes: 10080, disabled: false, observed_at: at(0) },
  ];
  assert.deepEqual(quota().buckets, expected);
  assert.equal(db.prepare('SELECT count(*) FROM provider_quota_collection_state').pluck().get(), 0);
  assert.deepEqual(history(), []);

  write(1, { status: 'error', buckets: undefined });
  assert.deepEqual(quota().buckets, expected);
  assert.equal(quota().windows_observed_at, at(0));
  assert.equal(quota().stale, true);
  assert.deepEqual(history(), []);
});

test('legacy bucket display uses the saved update timestamp when window observation time is absent', () => {
  db.prepare(`INSERT INTO provider_quotas (provider, agent_type, status, updated_at, primary_used_percent)
    VALUES ('codex', 'codex', 'available', ?, 40)`).run(at(0));
  assert.equal(quota().buckets[0]?.observed_at, at(0));
  assert.equal(db.prepare('SELECT count(*) FROM provider_quota_collection_state').pluck().get(), 0);
  assert.deepEqual(history(), []);
});


test('undated legacy windows remain visible without fabricating a fresh observation', () => {
  db.exec(`INSERT INTO provider_quotas (provider, agent_type, status, primary_used_percent)
    VALUES ('codex', 'codex', 'available', 40)`);
  assert.equal(quota().buckets[0]?.used_percent, 40);
  assert.equal(quota().buckets[0]?.observed_at, '');
  assert.equal(quota().windows_observed_at, null);
  assert.equal(quota().stale, true);
  assert.deepEqual(history(), []);
});

test('alternating Antigravity statusline and CLI usage collectors preserve segment continuity and identity', () => {
  const agyReset = '2026-12-09T05:00:00.000Z';
  const bucket = (used: number) => [{
    id: 'gemini-5h',
    label: 'Gemini Models · Five Hour Limit Remaining',
    used_percent: used,
    resets_at: agyReset,
    window_minutes: 300,
  }];
  const statusline = (minute: number, used: number, extra: Partial<ProviderQuotaSnapshotInput> = {}) =>
    upsertProviderQuotaSnapshot({
      provider: 'antigravity',
      agent_type: 'antigravity',
      status: 'available',
      source: 'antigravity-statusline',
      source_version: '1.5.27',
      account_key: 'alice@example.com',
      plan_type: 'Google AI Pro',
      updated_at: at(minute),
      buckets: bucket(used),
      ...extra,
    });
  const cliUsage = (minute: number, used: number, extra: Partial<ProviderQuotaSnapshotInput> = {}) =>
    upsertProviderQuotaSnapshot({
      provider: 'antigravity',
      agent_type: 'antigravity',
      status: 'available',
      source: 'antigravity-cli-usage',
      source_version: '1.5.27',
      updated_at: at(minute),
      buckets: bucket(used),
      ...extra,
    });

  statusline(0, 10);
  cliUsage(5, 10);
  statusline(10, 10);
  cliUsage(15, 15);
  statusline(30, 20);
  cliUsage(40, 20);
  statusline(50, 25);
  cliUsage(55, 25);

  const rows = history();
  assert.equal(rows.length, 4);
  assert.equal(rows[0].observation_count, 3);
  assert.equal(rows[0].observed_until, at(10));
  assert.equal(rows[2].observation_count, 2);
  assert.equal(rows[3].observation_count, 2);
  assert.ok(rows.slice(1).every(row => row.start_reason === 'changed'));
  assert.ok(rows.every(row => row.end_reason !== 'context_changed'));
  assert.equal(new Set(rows.map(row => row.account_key)).size, 1);
  assert.ok(rows[0].account_key && rows[0].account_key.length === 64);

  const current = getProviderQuotas().find(row => row.provider === 'antigravity')!;
  assert.equal(current.plan_type, 'Google AI Pro');

  const report = analyzeQuotaDatabase(db, Date.parse(at(55)));
  const series = report.measurements.series.find(s => s.provider === 'antigravity' && s.bucket_id === 'gemini-5h')!;
  assert.equal(series.segments.length, 1);
  assert.deepEqual(series.current.blockers, []);
  assert.ok(series.current.models.recent_hour !== null);
});

test('Antigravity CLI usage never fabricates identity, splits on account/plan/gap/failure, and expires carry-forward after 24h', () => {
  const agyReset = '2026-12-16T00:00:00.000Z';
  const bucket = (used: number) => [{
    id: 'gemini-weekly',
    label: 'Gemini Models · Weekly Limit Remaining',
    used_percent: used,
    resets_at: agyReset,
    window_minutes: 10080,
  }];

  upsertProviderQuotaSnapshot({
    provider: 'antigravity',
    agent_type: 'antigravity',
    status: 'available',
    source: 'antigravity-cli-usage',
    source_version: '1.5.27',
    updated_at: at(0),
    buckets: bucket(10),
  });
  assert.equal(history()[0].account_key, null);
  assert.equal(getProviderQuotas().find(row => row.provider === 'antigravity')!.plan_type, null);
  const anonReport = analyzeQuotaDatabase(db, Date.parse(at(0)));
  assert.ok(anonReport.measurements.series[0].current.blockers.includes('unknown_account'));

  upsertProviderQuotaSnapshot({
    provider: 'antigravity',
    agent_type: 'antigravity',
    status: 'available',
    source: 'antigravity-statusline',
    source_version: '1.5.27',
    account_key: 'alice@example.com',
    plan_type: 'Google AI Pro',
    updated_at: at(5),
    buckets: bucket(10),
  });
  assert.equal(history().length, 2);
  assert.equal(history()[1].start_reason, 'context_changed');

  upsertProviderQuotaSnapshot({
    provider: 'antigravity',
    agent_type: 'antigravity',
    status: 'available',
    source: 'antigravity-cli-usage',
    source_version: '1.5.27',
    updated_at: at(65),
    buckets: bucket(12),
  });
  assert.equal(history().length, 3);
  assert.equal(history()[1].end_reason, 'gap');
  assert.equal(history()[2].start_reason, 'gap');
  assert.equal(history()[2].account_key, history()[1].account_key);

  upsertProviderQuotaSnapshot({
    provider: 'antigravity',
    agent_type: 'antigravity',
    status: 'available',
    source: 'antigravity-statusline',
    source_version: '1.5.27',
    account_key: 'bob@example.com',
    plan_type: 'Google AI Ultra',
    updated_at: at(70),
    buckets: bucket(12),
  });
  assert.equal(history().length, 4);
  assert.equal(history()[3].start_reason, 'context_changed');
  assert.notEqual(history()[3].account_key, history()[2].account_key);

  upsertProviderQuotaSnapshot({
    provider: 'antigravity',
    agent_type: 'antigravity',
    status: 'available',
    source: 'antigravity-statusline',
    source_version: '1.5.27',
    account_key: 'bob@example.com',
    plan_type: 'Google AI Pro',
    updated_at: at(72),
    buckets: bucket(12),
  });
  assert.equal(history().length, 5);
  assert.equal(history()[4].start_reason, 'context_changed');

  upsertProviderQuotaSnapshot({
    provider: 'antigravity',
    agent_type: 'antigravity',
    status: 'available',
    source: 'antigravity-cli-usage',
    source_version: '1.5.27',
    updated_at: at(74),
    buckets: bucket(12),
  });
  upsertProviderQuotaSnapshot({
    provider: 'antigravity',
    agent_type: 'antigravity',
    status: 'error',
    source: 'antigravity-cli-usage',
    source_version: '1.5.27',
    updated_at: at(76),
    error_message: 'CLI failed',
  });
  upsertProviderQuotaSnapshot({
    provider: 'antigravity',
    agent_type: 'antigravity',
    status: 'available',
    source: 'antigravity-cli-usage',
    source_version: '1.5.27',
    updated_at: at(78),
    buckets: bucket(12),
  });
  assert.equal(history().length, 6);
  assert.equal(history()[4].end_reason, 'failure');
  assert.equal(history()[5].start_reason, 'failure');
  assert.equal(history()[5].account_key, history()[4].account_key);

  for (let m = 80; m <= 72 + 24 * 60; m += 10) {
    upsertProviderQuotaSnapshot({
      provider: 'antigravity',
      agent_type: 'antigravity',
      status: 'available',
      source: 'antigravity-cli-usage',
      source_version: '1.5.27',
      updated_at: at(m),
      buckets: bucket(12),
    });
  }
  assert.equal(history().length, 6);
  assert.equal(history()[5].account_key?.length, 64);

  upsertProviderQuotaSnapshot({
    provider: 'antigravity',
    agent_type: 'antigravity',
    status: 'available',
    source: 'antigravity-cli-usage',
    source_version: '1.5.27',
    updated_at: at(72 + 24 * 60 + 5),
    buckets: bucket(12),
  });
  assert.equal(history().length, 7);
  assert.equal(history()[6].start_reason, 'context_changed');
  assert.equal(history()[6].account_key, null);
  assert.equal(getProviderQuotas().find(row => row.provider === 'antigravity')!.plan_type, null);
});

test('Antigravity identity carry-forward expiry persists across database close and reopen', () => {
  const startMs = Date.parse('2026-12-12T00:00:00.000Z');
  const atHour = (hours: number) => new Date(startMs + hours * 60 * 60_000).toISOString();
  const bucket = (used: number) => [{
    id: 'gemini-5h',
    label: 'Gemini Models · Five Hour Limit Remaining',
    used_percent: used,
    resets_at: '2026-12-12T05:00:00.000Z',
    window_minutes: 300,
    disabled: false,
  }];

  upsertProviderQuotaSnapshot({
    provider: 'antigravity',
    agent_type: 'antigravity',
    status: 'available',
    source: 'antigravity-statusline',
    source_version: '1.5.27',
    account_key: 'acct-restart@example.com',
    plan_type: 'Google AI Pro',
    updated_at: atHour(0),
    buckets: bucket(10),
  });

  upsertProviderQuotaSnapshot({
    provider: 'antigravity',
    agent_type: 'antigravity',
    status: 'available',
    source: 'antigravity-cli-usage',
    source_version: '1.5.27',
    updated_at: atHour(23),
    buckets: bucket(10),
  });
  const beforeRestart = getDb().prepare(
    'SELECT account_key, observed_at, identity_observed_at FROM provider_quota_collection_state WHERE provider = ?',
  ).get('antigravity') as { account_key: string | null; observed_at: string; identity_observed_at: string | null };
  assert.equal(beforeRestart.account_key?.length, 64);
  assert.equal(beforeRestart.observed_at, atHour(23));
  assert.equal(beforeRestart.identity_observed_at, atHour(0));

  closeDb();
  initSchema();

  upsertProviderQuotaSnapshot({
    provider: 'antigravity',
    agent_type: 'antigravity',
    status: 'available',
    source: 'antigravity-cli-usage',
    source_version: '1.5.27',
    updated_at: atHour(25),
    buckets: bucket(10),
  });

  const rows = history();
  const latest = rows[rows.length - 1]!;
  assert.equal(latest.start_reason, 'context_changed');
  assert.equal(latest.account_key, null);
  assert.equal(getProviderQuotas().find(row => row.provider === 'antigravity')!.plan_type, null);
  const afterRestart = getDb().prepare(
    'SELECT account_key, identity_observed_at FROM provider_quota_collection_state WHERE provider = ?',
  ).get('antigravity') as { account_key: string | null; identity_observed_at: string | null };
  assert.equal(afterRestart.account_key, null);
  assert.equal(afterRestart.identity_observed_at, null);
});

test('Claude statusline readings carry the OAuth plan for at most 24 hours after the poll last observed it', () => {
  const startMs = Date.parse('2026-12-12T00:00:00.000Z');
  const atHour = (hours: number) => new Date(startMs + hours * 60 * 60_000).toISOString();
  const bucket = (used: number) => [{ id: 'five_hour', used_percent: used, resets_at: '2026-12-14T00:00:00.000Z', window_minutes: 300 }];
  const oauth = (hours: number, fields: Partial<ProviderQuotaSnapshotInput> = {}) => upsertProviderQuotaSnapshot({
    provider: 'claude', agent_type: 'claude_code', status: 'available', source: 'claude-oauth-usage',
    plan_type: 'max_5x', updated_at: atHour(hours), buckets: bucket(10), ...fields,
  });
  const statusline = (hours: number, used = 10) => upsertProviderQuotaSnapshot({
    provider: 'claude', agent_type: 'claude_code', status: 'available', source: 'claude-statusline',
    updated_at: atHour(hours), buckets: bucket(used),
  });
  const claudePlan = () => getProviderQuotas().find(row => row.provider === 'claude')!.plan_type;
  const plans = () => history().map(row => [row.source, (row as unknown as { plan_type: string | null }).plan_type, row.start_reason]);

  statusline(0);
  assert.equal(claudePlan(), null);
  oauth(1);
  oauth(2, { status: 'error', buckets: undefined, plan_type: undefined, error_message: 'poll failed' });
  statusline(3);
  assert.equal(claudePlan(), 'max_5x');
  statusline(24.5, 11);
  assert.equal(claudePlan(), 'max_5x');
  statusline(25.5, 12);
  assert.equal(claudePlan(), null);
  oauth(26);
  upsertProviderQuotaSnapshot({ provider: 'claude', status: 'available', source: 'claude-custom-push',
    plan_type: 'max_5x', updated_at: atHour(27), buckets: bucket(10) });
  statusline(27.5);
  assert.equal(claudePlan(), null);

  assert.deepEqual(plans(), [
    ['claude-statusline', null, 'initial'],
    ['claude-oauth-usage', 'max_5x', 'context_changed'],
    ['claude-statusline', 'max_5x', 'context_changed'],
    ['claude-statusline', 'max_5x', 'gap'],
    ['claude-statusline', null, 'context_changed'],
    ['claude-oauth-usage', 'max_5x', 'context_changed'],
    ['claude-custom-push', 'max_5x', 'context_changed'],
    ['claude-statusline', null, 'context_changed'],
  ]);
});

test('carried Claude plans reach the forecast probe without unknown-plan warnings', () => {
  const bucket = [{ id: 'five_hour', used_percent: 10, resets_at: '2026-12-09T04:00:00.000Z', window_minutes: 300 }];
  upsertProviderQuotaSnapshot({ provider: 'claude', status: 'available', source: 'claude-oauth-usage',
    plan_type: 'max_5x', updated_at: at(0), buckets: bucket });
  upsertProviderQuotaSnapshot({ provider: 'claude', status: 'available', source: 'claude-statusline',
    updated_at: at(1), buckets: bucket });
  const series = analyzeQuotaDatabase(getDb(), Date.parse(at(1))).measurements.series.find(s => s.provider === 'claude')!;
  assert.deepEqual(series.segments.map(segment => [segment.source, segment.plan_type, segment.warnings.includes('unknown_plan')]), [
    ['claude-oauth-usage', 'max_5x', false],
    ['claude-statusline', 'max_5x', false],
  ]);
  assert.equal(series.current.warnings.includes('unknown_plan'), false);
});
