import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, beforeEach } from 'node:test';
import { DATA_SCHEMA_VERSION } from '../src/db/schema-version.js';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-quota-stale-'));
process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'agentmonitor.db');
process.env.AGENTMONITOR_CODEX_QUOTA_POLL_INTERVAL_MS = '30000';
process.env.AGENTMONITOR_CLAUDE_QUOTA_POLL_INTERVAL_MS = '120000';

const { initSchema } = await import('../src/db/schema.js');
const { closeDb, getDb } = await import('../src/db/connection.js');
const { upsertProviderQuotaSnapshot, getProviderQuotas } = await import('../src/db/queries.js');
const { getMonitorStats } = await import('../src/db/v2-queries.js');

initSchema();
assert.equal(fs.realpathSync(getDb().name), fs.realpathSync(process.env.AGENTMONITOR_DB_PATH!));

after(() => {
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

beforeEach((t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(at(3)) });
  const db = getDb();
  assert.equal(fs.realpathSync(db.name), fs.realpathSync(process.env.AGENTMONITOR_DB_PATH!));
  db.exec('DELETE FROM provider_quotas');
});

const at = (minute: number) => new Date(Date.UTC(2026, 10, 11, 10, minute)).toISOString();
const codex = () => getProviderQuotas().find(row => row.provider === 'codex')!;

function statuslineRead(
  provider: 'claude' | 'antigravity',
  observedAt: string,
  resetsAt: string | null,
  secondaryResetsAt: string | null = null,
) {
  upsertProviderQuotaSnapshot({
    provider,
    status: 'available',
    source: `${provider}-statusline`,
    updated_at: observedAt,
    primary: { used_percent: 20, resets_at: resetsAt, window_minutes: 300 },
    secondary: { used_percent: 10, resets_at: secondaryResetsAt, window_minutes: 10080 },
  });
  return getProviderQuotas().find(row => row.provider === provider)!;
}

function goodRead(minute: number, usedPercent: number) {
  upsertProviderQuotaSnapshot({
    provider: 'codex',
    status: 'available',
    source: 'codex-app-server',
    updated_at: at(minute),
    plan_type: 'pro',
    primary: { used_percent: usedPercent, resets_at: '2026-11-11T15:00:00.000Z', window_minutes: 300 },
    secondary: { used_percent: 30, resets_at: '2026-11-15T15:00:00.000Z', window_minutes: 10080 },
    credits: { has_credits: true, unlimited: false, balance: '5' },
  });
}

function failedRead(minute: number) {
  upsertProviderQuotaSnapshot({
    provider: 'codex',
    status: 'error',
    source: 'codex-app-server',
    updated_at: at(minute),
    error_message: 'Timed out waiting for Codex quota response after 5000ms',
  });
}

test('a failed refresh keeps the last good windows, marked stale with when they were read', (t) => {
  t.mock.timers.setTime(Date.parse(at(0)));
  goodRead(0, 40);
  assert.equal(codex().stale, false);
  assert.equal(codex().windows_observed_at, at(0));

  t.mock.timers.tick(60_000);
  failedRead(1);
  const row = codex();
  assert.equal(row.status, 'error');
  assert.equal(row.error_message, 'Timed out waiting for Codex quota response after 5000ms');
  assert.equal(row.updated_at, at(1), 'the failed attempt is still the latest update');
  assert.equal(row.stale, true);
  assert.equal(row.windows_observed_at, at(0));
  assert.equal(row.primary?.used_percent, 40);
  assert.equal(row.secondary?.window_minutes, 10080);
  assert.equal(row.plan_type, 'pro');
  assert.deepEqual(row.credits, { has_credits: true, unlimited: false, balance: '5' });

  t.mock.timers.tick(60_000);
  failedRead(2);
  assert.equal(codex().windows_observed_at, at(0));
  assert.equal(codex().primary?.used_percent, 40);

  const monitorCodex = getMonitorStats().quota_monitor.find(row => row.provider === 'codex')!;
  assert.deepEqual(monitorCodex, codex());

  t.mock.timers.tick(60_000);
  goodRead(3, 55);
  assert.equal(codex().stale, false);
  assert.equal(codex().windows_observed_at, at(3));
  assert.equal(codex().primary?.used_percent, 55);
});

for (const [provider, readSource, pollSource] of [
  ['claude', 'claude-statusline', 'claude-oauth-usage'],
  ['antigravity', 'antigravity-statusline', 'antigravity-cli-usage'],
] as const) {
  test(`a failed ${pollSource} poll records its error without touching a ${readSource} reading`, (t) => {
    const db = getDb();
    db.exec('DELETE FROM provider_quota_bucket_history; DELETE FROM provider_quota_collection_state;');
    const history = () => db.prepare(`SELECT bucket_id, source, observation_count, end_reason
      FROM provider_quota_bucket_history WHERE provider = ? ORDER BY id`).all(provider);
    const push = (minute: number) => upsertProviderQuotaSnapshot({
      provider,
      status: 'available',
      source: readSource,
      updated_at: at(minute),
      primary: { used_percent: 20, resets_at: at(60), window_minutes: 300 },
      secondary: { used_percent: 10, resets_at: at(120), window_minutes: 10080 },
    });
    const read = () => getProviderQuotas().find(row => row.provider === provider)!;

    t.mock.timers.setTime(Date.parse(at(0)));
    push(0);
    t.mock.timers.setTime(Date.parse(at(1)));
    upsertProviderQuotaSnapshot({
      provider, status: 'error', source: pollSource, updated_at: at(1), error_message: 'Quota request failed.',
    });

    const row = read();
    assert.equal(row.status, 'available');
    assert.equal(row.source, readSource);
    assert.equal(row.stale, false);
    assert.equal(row.error_message, 'Quota request failed.');
    assert.equal(row.updated_at, at(1), 'the failed attempt is when the provider was last tried');
    assert.equal(row.windows_observed_at, at(0));
    assert.equal(row.primary?.used_percent, 20);
    assert.deepEqual(history(), [
      { bucket_id: 'primary', source: readSource, observation_count: 1, end_reason: null },
      { bucket_id: 'secondary', source: readSource, observation_count: 1, end_reason: null },
    ]);
    assert.deepEqual(getMonitorStats().quota_monitor.find(quota => quota.provider === provider), row);

    t.mock.timers.setTime(Date.parse(at(2)));
    push(2);
    assert.equal(read().error_message, null);
    assert.equal(read().updated_at, at(2));
    assert.deepEqual(history(), [
      { bucket_id: 'primary', source: readSource, observation_count: 2, end_reason: null },
      { bucket_id: 'secondary', source: readSource, observation_count: 2, end_reason: null },
    ]);
  });
}

test('a failure from the collector that produced the reading still marks it stale and ends its history', (t) => {
  const db = getDb();
  db.exec('DELETE FROM provider_quota_bucket_history; DELETE FROM provider_quota_collection_state;');
  t.mock.timers.setTime(Date.parse(at(1)));
  upsertProviderQuotaSnapshot({
    provider: 'claude', status: 'available', source: 'claude-statusline', updated_at: at(0),
    primary: { used_percent: 20, resets_at: at(60), window_minutes: 300 },
  });
  upsertProviderQuotaSnapshot({
    provider: 'claude', status: 'error', source: 'claude-statusline', updated_at: at(1), error_message: 'Bridge failed.',
  });
  const row = getProviderQuotas().find(quota => quota.provider === 'claude')!;
  assert.equal(row.status, 'error');
  assert.equal(row.stale, true);
  assert.equal(row.primary?.used_percent, 20);
  assert.deepEqual(db.prepare(`SELECT end_reason FROM provider_quota_bucket_history WHERE provider = 'claude'`)
    .pluck().all(), ['failure']);
});

test('a failed refresh with no earlier reading has no windows and is not stale', () => {
  failedRead(0);
  const row = codex();
  assert.equal(row.status, 'error');
  assert.equal(row.primary, null);
  assert.equal(row.stale, false);
  assert.equal(row.windows_observed_at, null);
});

test('an available statusline reading goes stale when its primary window resets', () => {
  const row = statuslineRead('claude', at(2), at(2), at(60));
  assert.equal(row.status, 'available');
  assert.equal(row.windows_observed_at, at(2));
  assert.equal(row.primary?.resets_at, at(2));
  assert.equal(row.primary?.used_percent, 20);
  assert.equal(row.stale, true);
});

test('a reset in the secondary window also makes the reading stale', () => {
  assert.equal(statuslineRead('claude', at(2), at(60), at(2)).stale, true);
});

test('a statusline reading goes stale after an hour even without reset times', () => {
  assert.equal(statuslineRead('antigravity', at(-58), null).stale, true);
});

test('a fresh statusline reading with unexpired windows stays current', () => {
  assert.equal(statuslineRead('claude', at(-57), at(60), at(90)).stale, false);
});

test('a Codex app-server reading goes stale beyond three configured poll intervals', () => {
  goodRead(1, 40);
  assert.equal(codex().stale, true);
  goodRead(2, 55);
  assert.equal(codex().stale, false);
});

for (const source of ['claude-oauth-usage', 'claude-ratelimit-headers']) {
  test(`a Claude ${source} reading goes stale beyond three configured poll intervals`, () => {
    getDb().exec('DELETE FROM provider_quota_bucket_history; DELETE FROM provider_quota_collection_state;');
    const read = (minute: number) => {
      upsertProviderQuotaSnapshot({
        provider: 'claude',
        source,
        updated_at: at(minute),
        primary: { used_percent: 20, resets_at: at(60), window_minutes: 300 },
      });
      return getMonitorStats().quota_monitor.find(row => row.provider === 'claude')!;
    };
    assert.equal(read(-4).stale, true);
    assert.equal(read(-3).stale, false);
  });
}

test('Claude rate-limit header readings keep history continuity for three configured poll intervals', (t) => {
  const db = getDb();
  db.exec('DELETE FROM provider_quota_bucket_history; DELETE FROM provider_quota_collection_state;');
  const read = (minute: number) => {
    t.mock.timers.setTime(Date.parse(at(minute)));
    upsertProviderQuotaSnapshot({
      provider: 'claude', status: 'available', source: 'claude-ratelimit-headers', updated_at: at(minute),
      primary: { used_percent: 20, resets_at: at(60), window_minutes: 300 },
    });
  };
  read(0);
  read(6);
  read(13);
  assert.deepEqual(db.prepare(`SELECT observation_count, start_reason FROM provider_quota_bucket_history
    WHERE provider = 'claude' ORDER BY id`).all(), [
    { observation_count: 2, start_reason: 'initial' },
    { observation_count: 1, start_reason: 'gap' },
  ]);
});

for (const [readSource, failedSource] of [
  ['claude-oauth-usage', 'claude-ratelimit-headers'],
  ['claude-ratelimit-headers', 'claude-oauth-usage'],
] as const) {
  test(`the Claude poll is one collector: a failure reported as ${failedSource} stales a ${readSource} reading`, (t) => {
    const db = getDb();
    db.exec('DELETE FROM provider_quota_bucket_history; DELETE FROM provider_quota_collection_state;');
    t.mock.timers.setTime(Date.parse(at(1)));
    upsertProviderQuotaSnapshot({
      provider: 'claude', status: 'available', source: readSource, updated_at: at(0),
      primary: { used_percent: 20, resets_at: at(60), window_minutes: 300 },
    });
    upsertProviderQuotaSnapshot({
      provider: 'claude', status: 'error', source: failedSource, updated_at: at(1), error_message: 'Poll failed.',
    });
    const row = getProviderQuotas().find(quota => quota.provider === 'claude')!;
    assert.equal(row.status, 'error');
    assert.equal(row.stale, true);
    assert.equal(row.primary?.used_percent, 20);
    assert.deepEqual(db.prepare(`SELECT end_reason FROM provider_quota_bucket_history WHERE provider = 'claude'`)
      .pluck().all(), ['failure']);
  });
}

test('an unavailable snapshot still clears the windows', () => {
  goodRead(0, 40);
  upsertProviderQuotaSnapshot({ provider: 'codex', status: 'unavailable', updated_at: at(1) });
  assert.equal(codex().primary, null);
  assert.equal(codex().stale, false);
});

test('v30 dates the windows a store already holds by their update time', async () => {
  const { runDataMigrations } = await import('../src/db/schema.js');
  const db = getDb();
  goodRead(0, 40);
  db.exec('UPDATE provider_quotas SET windows_observed_at = NULL; PRAGMA user_version = 29');
  runDataMigrations(db);
  assert.equal(codex().windows_observed_at, at(0));
  assert.equal(db.pragma('user_version', { simple: true }), DATA_SCHEMA_VERSION);
});

test('a disabled bucket with an expired reset does not mark an available snapshot stale', (t) => {
  t.mock.timers.setTime(Date.parse(at(3)));
  upsertProviderQuotaSnapshot({
    provider: 'antigravity',
    status: 'available',
    source: 'antigravity-cli-usage',
    updated_at: at(2),
    primary: { used_percent: 20, resets_at: at(60), window_minutes: 300 },
    buckets: [
      { id: 'gemini-5h', used_percent: 20, resets_at: at(60), window_minutes: 300, disabled: false },
      { id: '3p-5h', used_percent: 0, resets_at: at(-120), window_minutes: 300, disabled: true },
    ],
  });
  const agr = getProviderQuotas().find(row => row.provider === 'antigravity')!;
  assert.equal(agr.status, 'available');
  assert.equal(agr.stale, false);

  upsertProviderQuotaSnapshot({
    provider: 'antigravity',
    status: 'available',
    source: 'antigravity-cli-usage',
    updated_at: at(3),
    primary: { used_percent: 20, resets_at: at(60), window_minutes: 300 },
    buckets: [
      { id: 'gemini-5h', used_percent: 20, resets_at: at(60), window_minutes: 300, disabled: false },
      { id: '3p-5h', used_percent: 0, resets_at: at(-120), window_minutes: 300, disabled: false },
    ],
  });
  assert.equal(getProviderQuotas().find(row => row.provider === 'antigravity')!.stale, true);
});

test('a secondary collector failure does not drop an in-flight earlier-started primary success', (t) => {
  const db = getDb();
  db.exec('DELETE FROM provider_quota_bucket_history; DELETE FROM provider_quota_collection_state;');
  t.mock.timers.setTime(Date.parse(at(3)));

  upsertProviderQuotaSnapshot({
    provider: 'antigravity',
    status: 'available',
    source: 'antigravity-statusline',
    updated_at: at(0),
    buckets: [{ id: 'gemini-5h', used_percent: 20, resets_at: at(60), window_minutes: 300 }],
  });

  upsertProviderQuotaSnapshot({
    provider: 'antigravity',
    status: 'error',
    source: 'antigravity-cli-usage',
    updated_at: at(2),
    error_message: 'Secondary poll failed.',
  });

  const afterSecondaryError = getProviderQuotas().find(row => row.provider === 'antigravity')!;
  assert.equal(afterSecondaryError.status, 'available');
  assert.equal(afterSecondaryError.error_message, 'Secondary poll failed.');
  assert.equal(afterSecondaryError.windows_observed_at, at(0));
  assert.ok(Date.parse(afterSecondaryError.updated_at!) > Date.parse(afterSecondaryError.windows_observed_at!));

  upsertProviderQuotaSnapshot({
    provider: 'antigravity',
    status: 'available',
    source: 'antigravity-statusline',
    updated_at: at(1),
    buckets: [{ id: 'gemini-5h', used_percent: 25, resets_at: at(60), window_minutes: 300 }],
  });

  const afterInFlightSuccess = getProviderQuotas().find(row => row.provider === 'antigravity')!;
  assert.equal(afterInFlightSuccess.status, 'available');
  assert.equal(afterInFlightSuccess.windows_observed_at, at(1));
  assert.equal(afterInFlightSuccess.buckets[0]?.used_percent, 25);

  upsertProviderQuotaSnapshot({
    provider: 'antigravity',
    status: 'available',
    source: 'antigravity-statusline',
    updated_at: at(0),
    buckets: [{ id: 'gemini-5h', used_percent: 99, resets_at: at(60), window_minutes: 300 }],
  });
  assert.equal(getProviderQuotas().find(row => row.provider === 'antigravity')!.buckets[0]?.used_percent, 25);
});
