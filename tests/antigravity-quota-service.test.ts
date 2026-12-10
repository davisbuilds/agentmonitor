import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-agy-service-'));
const dbPath = path.join(tempDir, 'store.db');
const agy = path.join(tempDir, 'agy');
const calls = path.join(tempDir, 'calls');
const pidFile = path.join(tempDir, 'pid');
const modeFile = path.join(tempDir, 'mode');
process.env.AGENTMONITOR_DB_PATH = dbPath;
process.env.AGENTMONITOR_CLAUDE_QUOTA_POLL_ENABLED = 'false';
process.env.AGENTMONITOR_ANTIGRAVITY_QUOTA_POLL_ENABLED = 'true';
process.env.AGENTMONITOR_ANTIGRAVITY_QUOTA_POLL_INTERVAL_MS = '1000';
process.env.AGENTMONITOR_ANTIGRAVITY_COMMAND = agy;
process.env.PATH = `${tempDir}${path.delimiter}${process.env.PATH}`;

fs.writeFileSync(path.join(tempDir, 'codex'), `#!${process.execPath}
process.stdout.write(JSON.stringify({id: 2, result: {account: null}}) + '\\n');
process.stdout.write(JSON.stringify({id: 3, result: {rateLimits: {primary: {usedPercent: 1, windowDurationMins: 300}}}}) + '\\n');
process.stdin.resume();
`, { mode: 0o700 });
fs.writeFileSync(agy, `#!${process.execPath}
const fs = require('node:fs');
if (process.argv[2] === '--version') process.stdout.write('1.5.22');
else if (process.argv.slice(2).join(' ') === 'usage --json') {
  fs.appendFileSync(${JSON.stringify(calls)}, 'query\\n');
  fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
  const mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8');
  if (mode === 'hang') { process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); }
  else if (mode === 'error') { process.stderr.write('private-diagnostic'); process.exitCode = 1; }
  else process.stdout.write(JSON.stringify({status: 'SUCCESS', command: {name: 'usage', data: {groups: [{name: 'Gemini', buckets: [{id: 'gemini-5h', name: 'Five hour', window: '5h', remaining_fraction: 0.8}]}]}}}));
} else process.exitCode = 2;
`, { mode: 0o700 });

const { initSchema } = await import('../src/db/schema.js');
const { closeDb, getDb } = await import('../src/db/connection.js');
const { getProviderQuotas } = await import('../src/db/queries.js');
const { startProviderQuotaPolling, stopProviderQuotaPolling } = await import('../src/provider-quotas/service.js');
initSchema();

async function until(predicate: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(predicate(), 'polling did not reach the expected state');
}

const quota = () => getProviderQuotas().find(q => q.provider === 'antigravity')!;
const queryCount = () => fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').length : 0;

after(async () => {
  await stopProviderQuotaPolling();
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('service stores native pools, records failures, prevents overlap and cancels its child on shutdown', async () => {
  assert.equal(fs.realpathSync(getDb().name), fs.realpathSync(dbPath));
  fs.writeFileSync(modeFile, 'success');
  startProviderQuotaPolling();
  await until(() => quota().status === 'available');
  assert.equal(quota().source, 'antigravity-cli-usage');
  assert.equal(quota().buckets[0]?.id, 'gemini-5h');
  assert.equal(quota().buckets[0]?.used_percent, 20);
  const observation = quota().windows_observed_at;
  await stopProviderQuotaPolling();

  fs.writeFileSync(modeFile, 'error');
  startProviderQuotaPolling();
  await until(() => quota().status === 'error');
  assert.equal(quota().windows_observed_at, observation);
  assert.equal(quota().buckets[0]?.used_percent, 20);
  assert.ok(!JSON.stringify(quota()).includes('private-diagnostic'));
  await stopProviderQuotaPolling();

  fs.writeFileSync(modeFile, 'hang');
  const before = queryCount();
  const lastReading = quota();
  startProviderQuotaPolling();
  await until(() => queryCount() === before + 1);
  await new Promise(resolve => setTimeout(resolve, 1100));
  assert.equal(queryCount(), before + 1);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  const stoppedAt = Date.now();
  await stopProviderQuotaPolling();
  assert.ok(Date.now() - stoppedAt < 1000);
  assert.throws(() => process.kill(pid, 0));
  assert.deepEqual(quota(), lastReading);
  await new Promise(resolve => setTimeout(resolve, 1100));
  assert.equal(queryCount(), before + 1);
});
