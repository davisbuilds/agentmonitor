import assert from 'node:assert/strict';
import fs from 'node:fs';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import test, { after, before } from 'node:test';

import type { UsagePlanValueResponse, UsagePlanValueSummary } from '../src/api/v2/types.js';
import { PLAN_VALUE_FIXTURE_PRICES, seedPlanValueFixture } from './helpers/plan-value-fixture.js';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-plan-value-api-'));
const pricesPath = path.join(tempDir, 'plan-prices.json');
process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'test.db');
process.env.AGENTMONITOR_TIMEZONE = 'UTC';
process.env.AGENTMONITOR_PLAN_PRICES_PATH = pricesPath;

const { initSchema } = await import('../src/db/schema.js');
const { getDb, closeDb } = await import('../src/db/connection.js');
const { createApp } = await import('../src/app.js');
const { main } = await import('../src/cli.js');
const { resolvePlanValueRange } = await import('../src/usage/plan-value.js');
const { formatUsagePlanValue } = await import('../src/cli/formatters/reporting.js');

class CaptureStream extends Writable {
  output = '';

  override _write(chunk: Buffer | string, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.output += chunk.toString();
    callback();
  }
}

async function runCli(args: string[]) {
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const result = await main(['/usr/local/bin/node', '/repo/dist/cli.js', ...args], { stdout, stderr });
  return { ...result, stdout: stdout.output, stderr: stderr.output };
}

const now = Date.now();
let server: http.Server | null = null;
let baseUrl = '';

async function planValue(query: string): Promise<UsagePlanValueResponse> {
  const res = await fetch(`${baseUrl}/api/v2/usage/plan-value${query}`);
  assert.equal(res.status, 200, await res.clone().text());
  return await res.json() as UsagePlanValueResponse;
}

const june = '?date_from=2026-06-01&date_to=2026-06-30';
const find = (report: UsagePlanValueResponse, bucket: string, plan: string | null, state = 'single') =>
  report.summaries.find(summary => summary.provider === 'claude' && summary.bucket_id === bucket && summary.plan === plan && summary.plan_state === state);
const withoutClock = (report: UsagePlanValueResponse) => ({ ...report, analyzed_at: null });

before(async () => {
  initSchema();
  const db = getDb();
  assert.equal(fs.realpathSync(db.name), fs.realpathSync(process.env.AGENTMONITOR_DB_PATH!));
  seedPlanValueFixture(db, now);
  fs.writeFileSync(pricesPath, JSON.stringify(PLAN_VALUE_FIXTURE_PRICES));
  const app = createApp({ serveStatic: false, enableOtel: false });
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server!.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('plan value summarizes each pool and plan as a count, median and range with the cycles behind it', async () => {
  const report = await planValue(june);
  const max = find(report, 'secondary', 'Fixture Max') as UsagePlanValueSummary;
  assert.ok(max, JSON.stringify(report.summaries.map(summary => [summary.bucket_id, summary.plan, summary.plan_state])));
  assert.equal(max.cycles, 2);
  assert.equal(max.included_cycles, 2);
  assert.deepEqual(max.api_usd_per_100_percent, { n: 2, median: 125, min: 100, max: 150 });
  assert.deepEqual(max.price_multiple, { n: 2, median: 5.21, min: 4.17, max: 6.25 });
  assert.deepEqual(max.cycle_rows.map(cycle => cycle.resets_at), ['2026-06-22T00:00:00.000Z', '2026-06-29T00:00:00.000Z']);
  assert.equal(max.cycle_rows[1].usage.unpriced_events, 0, 'a cost reported as zero is a price, not a missing one');
  assert.ok(max.cycle_rows.every(cycle => cycle.open === false));

  const pro = find(report, 'secondary', 'Fixture Pro')!;
  assert.deepEqual(pro.api_usd_per_100_percent, { n: 1, median: 33.33, min: 33.33, max: 33.33 }, 'the headline divides by explained movement');
  assert.deepEqual(pro.api_usd_per_100_percent_floor, { n: 1, median: 25, min: 25, max: 25 });
  assert.equal(pro.unexplained_share, 0.25);

  const straddle = find(report, 'secondary', null, 'straddles_plan_change')!;
  assert.equal(straddle.cycles, 1);
  assert.equal(straddle.included_cycles, 0);
  assert.equal(straddle.api_usd_per_100_percent, null);
  assert.equal(straddle.cycle_rows.length, 1);

  const fiveHour = find(report, 'primary', 'Fixture Max')!;
  assert.deepEqual(fiveHour.api_usd_per_100_percent, { n: 1, median: 125, min: 125, max: 125 },
    'a window moved with no usage here is not a zero-yield window');
  assert.equal(fiveHour.cycles, 2);
  assert.equal(fiveHour.used_elsewhere_cycles, 1);
  assert.deepEqual(fiveHour.excluded, { used_elsewhere: 1 });
  assert.equal(fiveHour.unexplained_share, 0.4);
  assert.equal(fiveHour.price_multiple, null, 'only 7-day windows are priced');

  assert.equal(report.summaries.reduce((sum, summary) => sum + summary.cycle_rows.length, 0),
    report.summaries.reduce((sum, summary) => sum + summary.cycles, 0));
  for (const key of ['api_usd_per_100_percent_floor', 'unexplained_points', 'used_elsewhere', 'ended', 'unpriced_usage', 'range', 'summary', 'api_usd_per_100_percent']) {
    assert.ok(report.definitions[key], key);
  }
  assert.equal(report.parameters.max_unexplained_share, 0.5);
  assert.equal(report.parameters.max_unpriced_token_share, 0.05);
  assert.equal(report.parameters.max_unpriced_event_share, 0.25);
  assert.ok(report.limits.some(limit => /treated as one account/.test(limit)));
  assert.equal(report.plan_prices.present, true);
  assert.equal(report.plan_prices.periods, 4);
});

test('plan value treats a provider as one account unless two are observed, and says which providers rest on it', async () => {
  const report = await planValue(june);
  const claude = report.accounts.find(account => account.provider === 'claude')!;
  assert.equal(claude.status, 'assumed_single_account');
  assert.equal(claude.rests_on_assumption, true);
  const codex = report.accounts.find(account => account.provider === 'codex')!;
  assert.equal(codex.status, 'blocked');
  assert.equal(codex.observed_identity_count, 2);
  assert.match(codex.reason ?? '', /More than one account/);
  assert.equal(report.summaries.filter(summary => summary.provider === 'codex').length, 0);
  assert.ok(report.pools.filter(pool => pool.provider === 'codex').every(pool => pool.blocked && pool.cycles === 0));
  assert.ok(!JSON.stringify(report).includes('fixture-account-a'), 'account keys are never returned');

  const antigravity = report.accounts.find(account => account.provider === 'antigravity')!;
  assert.equal(antigravity.status, 'assumed_single_account');
  assert.equal(antigravity.observed_identity_count, 1);
  const pools = report.summaries.filter(summary => summary.provider === 'antigravity' && summary.bucket_id === 'gemini-5h');
  assert.equal(pools.length, 1, 'readings with no account join the one observed account');
  assert.equal(pools[0].cycles, 3);
  assert.deepEqual(pools[0].api_usd_per_100_percent, { n: 2, median: 25, min: 25, max: 25 },
    'a window whose usage is half unpriced does not feed the median');
  assert.deepEqual(pools[0].excluded, { unpriced_usage: 1 });
  assert.equal(pools[0].unpriced_cycles, 1);
  const unpriced = pools[0].cycle_rows.find(cycle => cycle.unpriced_usage)!;
  assert.equal(unpriced.excluded_reason, 'unpriced_usage');
  assert.deepEqual([unpriced.usage.unpriced_event_share, unpriced.usage.unpriced_token_share], [0.5, 0.5]);
});

test('plan value prices a window that ended at a plan change by the plan its readings record', async () => {
  const report = await planValue(june);
  const third = report.summaries.filter(summary => summary.provider === 'antigravity' && summary.bucket_id === '3p-weekly');
  const before = third.find(summary => summary.plan === 'fixture-plan')!;
  assert.ok(before, JSON.stringify(third.map(summary => [summary.plan, summary.plan_state])));
  const [ended] = before.cycle_rows;
  assert.deepEqual([ended.ended, ended.plan_state, ended.plan_conflict], ['plan_changed', 'single', null],
    'the declared plan after the change does not conflict with readings taken before it');
  assert.deepEqual(ended.price, { monthly_usd: 52, weekly_usd: 12, multiple: 5, multiple_floor: 5 });
  assert.equal(report.plan_conflicts.length, 0);
  const after = third.find(summary => summary.plan === 'Fixture Ultra')!;
  assert.deepEqual(after.price_multiple, { n: 1, median: 2.5, min: 2.5, max: 2.5 });
});

test('plan value keeps only cycles whose window overlaps the range, and marks open cycles', async () => {
  const late = await planValue('?date_from=2026-06-23&date_to=2026-06-30');
  assert.deepEqual(late.summaries.flatMap(summary => summary.cycle_rows.map(cycle => cycle.resets_at)), ['2026-06-29T00:00:00.000Z']);

  const today = new Date(now).toISOString().slice(0, 10);
  const current = await planValue('');
  assert.equal(current.range.defaulted, true);
  assert.equal(current.range.date_to, today);
  assert.equal(Date.parse(current.range.date_to) - Date.parse(current.range.date_from), 29 * 86_400_000);
  const open = current.summaries.flatMap(summary => summary.cycle_rows).filter(cycle => cycle.open);
  assert.deepEqual(open.map(cycle => cycle.bucket_id).sort(), ['gemini-weekly', 'primary'],
    'a replaced window is not open, even after a stale reading repeats its reset');
  assert.equal(current.summaries.find(summary => summary.bucket_id === 'primary')!.open_cycles, 1);
  const weekly = current.summaries.find(summary => summary.bucket_id === 'gemini-weekly')!;
  assert.deepEqual([weekly.cycles, weekly.open_cycles, weekly.ended_early_cycles], [2, 1, 1]);
  const [replaced] = weekly.cycle_rows;
  assert.equal(replaced.ended, 'superseded');
  assert.equal(replaced.ended_at, new Date(now - 2 * 86_400_000).toISOString());
  assert.ok(Date.parse(replaced.resets_at) > now, 'its nominal reset is still ahead');
  assert.equal(replaced.movement_points, 10, 'the stale readings add nothing to it');
  assert.equal(current.history.rows_read, 8, 'only the history near the range is read');
  assert.equal(current.history.usage_rows_read, 3);
});

test('plan value reads an empty range and a missing price file honestly', async () => {
  fs.rmSync(pricesPath);
  try {
    const empty = await planValue('?date_from=2025-01-01&date_to=2025-01-31');
    assert.deepEqual(empty.summaries, []);
    assert.equal(empty.history.rows_read, 0);
    assert.equal(empty.history.usage_rows_read, 0);
    assert.ok(empty.history.first_sampled_at, 'history outside the range is still reported');
    assert.equal(empty.plan_prices.present, false);
    const unpriced = await planValue(june);
    assert.equal(find(unpriced, 'secondary', null, 'unknown')!.price_multiple, null);
  } finally {
    fs.writeFileSync(pricesPath, JSON.stringify(PLAN_VALUE_FIXTURE_PRICES));
  }
});

test('plan value rejects malformed and inverted date ranges', async () => {
  for (const query of ['?date_from=2026-13-01', '?date_to=yesterday', '?date_from=2026-06-30&date_to=2026-06-01', '?date_from=2026-06-01T00:00:00Z']) {
    const res = await fetch(`${baseUrl}/api/v2/usage/plan-value${query}`);
    assert.equal(res.status, 400, query);
    assert.equal((await res.json() as { code: string }).code, 'invalid_query');
  }
  for (const params of [{ date_from: '2026-13-01' }, { date_to: '2026-00-10' }, { date_from: '2026-02-31' }]) {
    assert.match((resolvePlanValueRange(params) as { error: string }).error, /must be a date as YYYY-MM-DD/, JSON.stringify(params));
  }
  assert.deepEqual(resolvePlanValueRange({ date_from: '2026-06-01' }, Date.parse('2026-05-01T00:00:00Z')),
    { range: { date_from: '2026-06-01', date_to: '2026-06-01', defaulted: false } });
});

test('amon usage plan-value matches the HTTP JSON and validates its flags', async () => {
  const httpBody = await planValue(june);
  closeDb();
  const cliJson = await runCli(['usage', 'plan-value', '--date-from', '2026-06-01', '--date-to', '2026-06-30', '--json']);
  assert.equal(cliJson.exitCode, 0, cliJson.stderr);
  assert.deepEqual(withoutClock(JSON.parse(cliJson.stdout) as UsagePlanValueResponse), withoutClock(httpBody));

  const human = await runCli(['usage', 'plan-value', '--date-from', '2026-06-01', '--date-to', '2026-06-30']);
  assert.equal(human.exitCode, 0, human.stderr);
  assert.match(human.stdout, /Fixture Max/);
  assert.match(human.stdout, /\$125\.00 \(\$100\.00-\$150\.00, n=2\)/);
  assert.match(human.stdout, /USED ELSEWHERE/);
  assert.match(human.stdout, /FLOOR USD\/100%/);
  assert.match(human.stdout, /codex: More than one account/);

  for (const args of [['--date-from', '2026-06-30', '--date-to', '2026-06-01'], ['--date-from', 'nope'], ['--project', 'x']]) {
    const bad = await runCli(['usage', 'plan-value', ...args]);
    assert.equal(bad.exitCode, 2, args.join(' '));
  }
});

test('the plan value text groups thousands in dollar figures', async () => {
  const report = await planValue(june);
  const [first] = report.summaries;
  const wide = { ...report, summaries: [{ ...first, api_usd_per_100_percent: { n: 2, median: 1177, min: 580.6, max: 1774.4 } }] };
  assert.match(formatUsagePlanValue(wide), /\$1,177\.00 \(\$580\.60-\$1,774\.40, n=2\)/);
});
