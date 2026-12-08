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

test('a Claude OAuth usage reading goes stale beyond three configured poll intervals', () => {
  const read = (minute: number) => {
    upsertProviderQuotaSnapshot({
      provider: 'claude',
      source: 'claude-oauth-usage',
      updated_at: at(minute),
      primary: { used_percent: 20, resets_at: at(60), window_minutes: 300 },
    });
    return getMonitorStats().quota_monitor.find(row => row.provider === 'claude')!;
  };
  assert.equal(read(-4).stale, true);
  assert.equal(read(-3).stale, false);
});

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
