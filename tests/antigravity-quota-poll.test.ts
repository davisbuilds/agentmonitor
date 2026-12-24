import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, beforeEach } from 'node:test';
import { antigravityBucketLabel, fetchAntigravityQuotaSnapshot } from '../src/provider-quotas/antigravity.js';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-agy-quota-'));
const command = path.join(tempDir, 'agy');
const calls = path.join(tempDir, 'calls');
const fixture = {
  status: 'SUCCESS', num_turns: 0, response: 'private response', conversation_id: 'private-conversation',
  command: {
    name: 'usage', data: { groups: [
      { name: 'Gemini Models', buckets: [
        { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.9950763583183289, reset_time: '2035-12-15T19:08:19Z' },
        { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1, reset_time: '2035-12-10T05:09:14Z' },
      ] },
      { name: 'Claude and GPT models', buckets: [
        { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1 },
        { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1 },
      ] },
    ] },
  },
};

function cli(body: string, version = '1.5.22') {
  fs.writeFileSync(command, `#!${process.execPath}
const fs = require('node:fs');
if (process.env.AGY_CLI_DISABLE_AUTO_UPDATE !== 'true') process.exit(3);
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');
if (args.join(' ') === '--version') { process.stdout.write(${JSON.stringify(version)}); }
else if (args.join(' ') === 'usage --json') { ${body} }
else { process.stderr.write('unexpected CLI command'); process.exitCode = 1; }
`, { mode: 0o700 });
}

beforeEach(() => {
  fs.rmSync(calls, { force: true });
  cli(`process.stdout.write(${JSON.stringify(JSON.stringify(fixture))});`);
});

after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

test('native usage preserves every model pool from the observed command envelope', async () => {
  const before = Date.now();
  const result = await fetchAntigravityQuotaSnapshot({ command });
  assert.equal(result.status, 'available');
  assert.equal(result.source, 'antigravity-cli-usage');
  assert.equal(result.source_version, '1.5.22');
  assert.ok(Date.parse(result.updated_at!) >= before);
  assert.deepEqual(result.buckets?.map(b => [b.id, b.used_percent, b.window_minutes]), [
    ['gemini-weekly', 0.49, 10080], ['gemini-5h', 0, 300], ['3p-weekly', 0, 10080], ['3p-5h', 0, 300],
  ]);
  assert.equal(result.buckets?.[0]?.label, 'Gemini Models · Weekly Limit Remaining');
  assert.equal(result.buckets?.[0]?.resets_at, '2035-12-15T19:08:19.000Z');
  assert.equal(result.buckets?.[2]?.resets_at, null);
  assert.deepEqual(result.primary, { used_percent: 0, resets_at: '2035-12-10T05:09:14.000Z', window_minutes: 300 });
  assert.deepEqual(result.secondary, { used_percent: 0.49, resets_at: '2035-12-15T19:08:19.000Z', window_minutes: 10080 });
  assert.equal(result.raw_payload, undefined);
  assert.ok(!JSON.stringify(result).includes('private'));
  assert.deepEqual(fs.readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line)), [['--version'], ['usage', '--json']]);
});

test('older and malformed versions never execute the usage command', async () => {
  for (const version of ['1.5.21', 'unknown', '1.5.22-beta']) {
    fs.rmSync(calls, { force: true });
    cli('throw new Error("must not query");', version);
    const result = await fetchAntigravityQuotaSnapshot({ command });
    assert.equal(result.status, 'error');
    assert.match(result.error_message!, /1\.5\.22/);
    assert.equal(fs.readFileSync(calls, 'utf8').trim(), '["--version"]');
  }
});

test('count quotas remain counts rather than fabricated percentages', async () => {
  const payload = { status: 'SUCCESS', command: { name: 'usage', data: { groups: [
    { name: 'Other models', buckets: [{ id: 'argon', name: 'Requests', remaining_amount: 12 }] },
  ] } } };
  cli(`process.stdout.write(${JSON.stringify(JSON.stringify(payload))});`);
  const result = await fetchAntigravityQuotaSnapshot({ command });
  assert.equal(result.status, 'available');
  assert.equal(result.buckets?.[0]?.remaining_amount, 12);
  assert.equal(result.buckets?.[0]?.used_percent, null);
  assert.equal(result.primary, null);
  assert.equal(result.secondary, null);
});

test('legacy windows select enabled Gemini percentages and otherwise the third-party pool', async () => {
  for (const { gemini, expectGemini } of [
    { gemini: [{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.9 }], expectGemini: true },
    { gemini: [{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.9, disabled: true }], expectGemini: false },
    { gemini: [{ id: 'gemini-weekly', window: 'weekly', remaining_amount: 12 }], expectGemini: false },
  ]) {
    const payload = { status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ buckets: [
      ...gemini,
      { id: '3p-5h', window: '5h', remaining_fraction: 0.75 },
      { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.5 },
    ] }] } } };
    cli(`process.stdout.write(${JSON.stringify(JSON.stringify(payload))});`);
    const result = await fetchAntigravityQuotaSnapshot({ command });
    assert.equal(result.status, 'available');
    assert.equal(result.buckets?.length, 3);
    if (expectGemini) {
      assert.equal(result.primary, null);
      assert.deepEqual(result.secondary, { used_percent: 10, resets_at: null, window_minutes: 10080 });
    } else {
      assert.deepEqual(result.primary, { used_percent: 25, resets_at: null, window_minutes: 300 });
      assert.deepEqual(result.secondary, { used_percent: 50, resets_at: null, window_minutes: 10080 });
    }
  }
});

test('invalid quota responses and duplicate bucket IDs become sanitized failures', async () => {
  for (const payload of [
    { status: 'SUCCESS', command: { name: 'usage', data: { groups: [] } } },
    { ...fixture, status: 'ERROR', response: 'credential-marker' },
    { status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ buckets: [
      { id: 'bad', remaining_fraction: 2 },
    ] }] } } },
    { status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ buckets: [
      { id: 'same', remaining_fraction: 0.5 }, { id: 'same', remaining_fraction: 0.2 },
    ] }] } } },
  ]) {
    cli(`process.stdout.write(${JSON.stringify(JSON.stringify(payload))});`);
    const result = await fetchAntigravityQuotaSnapshot({ command });
    assert.equal(result.status, 'error');
    assert.equal(result.buckets, undefined);
    assert.ok(!JSON.stringify(result).includes('credential-marker'));
  }
});

test('individual malformed buckets are skipped when valid buckets remain', async () => {
  const payload = { status: 'SUCCESS', command: { name: 'usage', data: { groups: [
    { name: 'Gemini Models', buckets: [
      { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.8, reset_time: '2035-12-10T05:09:14Z' },
      { id: 'bad-fraction', remaining_fraction: 2 },
      { id: 'bad-reset', remaining_fraction: 0.5, reset_time: 'not-a-date' },
      { id: 'bad id with spaces', remaining_fraction: 0.5 },
      { id: 'missing-values' },
      { id: 'bad-amount', remaining_amount: -5 },
    ] },
    { buckets: [
      { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.6 },
      { id: 'custom-pool', remaining_amount: 10 },
    ] },
  ] } } };
  cli(`process.stdout.write(${JSON.stringify(JSON.stringify(payload))});`);
  const result = await fetchAntigravityQuotaSnapshot({ command });
  assert.equal(result.status, 'available');
  assert.deepEqual(result.buckets?.map(b => [b.id, b.label, b.used_percent, b.remaining_amount]), [
    ['gemini-5h', 'Gemini Models · Five Hour Limit Remaining', 20, null],
    ['3p-weekly', 'Claude and GPT models · Weekly Limit Remaining', 40, null],
    ['custom-pool', 'custom-pool', null, 10],
  ]);
});

test('the total quota pool count is bounded across model groups', async () => {
  for (const count of [64, 65]) {
    const buckets = Array.from({ length: count }, (_, i) => ({ id: `pool-${i}`, remaining_fraction: 0.5 }));
    const payload = { status: 'SUCCESS', command: { name: 'usage', data: { groups: [
      { buckets: buckets.slice(0, 32) }, { buckets: buckets.slice(32) },
    ] } } };
    cli(`process.stdout.write(${JSON.stringify(JSON.stringify(payload))});`);
    const result = await fetchAntigravityQuotaSnapshot({ command });
    assert.equal(result.status, count === 64 ? 'available' : 'error');
    assert.equal(result.buckets?.length, count === 64 ? 64 : undefined);
  }
});

test('combined native labels fit the stored label contract', async () => {
  const payload = { status: 'SUCCESS', command: { name: 'usage', data: { groups: [
    { name: 'g'.repeat(160), buckets: [{ id: 'pool', name: 'b'.repeat(160), remaining_fraction: 0.5 }] },
  ] } } };
  cli(`process.stdout.write(${JSON.stringify(JSON.stringify(payload))});`);
  const result = await fetchAntigravityQuotaSnapshot({ command });
  assert.equal(result.status, 'available');
  assert.equal(result.buckets?.[0]?.label, `${'g'.repeat(160)} · ${'b'.repeat(93)}`);
});

test('out-of-range amounts produce an error observation instead of a storage rejection', async () => {
  for (const amount of [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1]) {
    const payload = { status: 'SUCCESS', command: { name: 'usage', data: { groups: [
      { buckets: [{ id: 'pool', remaining_amount: amount }] },
    ] } } };
    cli(`process.stdout.write(${JSON.stringify(JSON.stringify(payload))});`);
    const result = await fetchAntigravityQuotaSnapshot({ command });
    assert.equal(result.status, amount === Number.MAX_SAFE_INTEGER ? 'available' : 'error');
    assert.equal(result.buckets?.[0]?.remaining_amount, amount === Number.MAX_SAFE_INTEGER ? amount : undefined);
  }
});

test('missing executables, sign-in failures, oversized output and timeouts stay bounded', async () => {
  const missing = await fetchAntigravityQuotaSnapshot({ command: path.join(tempDir, 'absent') });
  assert.equal(missing.status, 'error');
  for (const body of [
    "process.stderr.write('Please sign in to view account usage. credential-marker'); process.exitCode = 1;",
    "process.stdout.write('credential-marker'.repeat(10000));",
    "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);",
  ]) {
    cli(body);
    const start = Date.now();
    const result = await fetchAntigravityQuotaSnapshot({ command, timeoutMs: 300 });
    assert.ok(Date.now() - start < 8000);
    assert.notEqual(result.status, 'available');
    assert.ok(!JSON.stringify(result).includes('credential-marker'));
  }
});

test('cancellation terminates a running quota child without waiting for its timeout', async () => {
  const pidFile = path.join(tempDir, 'pid');
  cli(`fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);`);
  const abort = new AbortController();
  const pending = fetchAntigravityQuotaSnapshot({ command, timeoutMs: 10_000, signal: abort.signal });
  const until = Date.now() + 3000;
  while (!fs.existsSync(pidFile) && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(fs.existsSync(pidFile));
  abort.abort();
  const result = await pending;
  assert.equal(result.status, 'error');
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  const exitedBy = Date.now() + 1000;
  while (Date.now() < exitedBy) {
    try { process.kill(pid, 0); } catch { return; }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('quota child remained alive after cancellation');
});

test('unknown prototype-named bucket ids fall back to string labels without leaking Object.prototype', async () => {
  assert.equal(antigravityBucketLabel('constructor'), 'constructor');
  assert.equal(antigravityBucketLabel('toString'), 'toString');
  const payload = { status: 'SUCCESS', command: { name: 'usage', data: { groups: [
    { buckets: [
      { id: 'constructor', remaining_fraction: 0.5 },
      { id: 'toString', remaining_fraction: 0.75 },
    ] },
  ] } } };
  cli(`process.stdout.write(${JSON.stringify(JSON.stringify(payload))});`);
  const result = await fetchAntigravityQuotaSnapshot({ command });
  assert.equal(result.status, 'available');
  assert.deepEqual(
    result.buckets?.map(b => [b.id, b.label]),
    [['constructor', 'constructor'], ['toString', 'toString']],
  );
});
