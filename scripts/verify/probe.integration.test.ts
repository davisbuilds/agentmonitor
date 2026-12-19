import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { startSession, stopSession } from './session.js';
import { zstdCompressSync } from 'node:zlib';
import { runProbe, snapshotPrefix, SUITE_TMP } from './probe.js';
import { compareReaders } from './reader-differential.js';
import { comparePipelines, PIPELINES_COPY_DIR, PIPELINES_DIR, PIPELINES_MODES, PIPELINES_TABLES } from './pipeline-differential.js';

const digest = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function protoVarintBytes(n: number): number[] {
  const out: number[] = [];
  let big = n;
  do {
    let b = big & 0x7f;
    big = Math.floor(big / 128);
    if (big > 0) b |= 0x80;
    out.push(b);
  } while (big > 0);
  return out;
}
const protoTag = (f: number, w: number) => protoVarintBytes((f << 3) | w);
const protoVarint = (f: number, n: number) => [...protoTag(f, 0), ...protoVarintBytes(n)];
const protoLen = (f: number, b: number[]) => [...protoTag(f, 2), ...protoVarintBytes(b.length), ...b];
const protoStr = (f: number, s: string) => protoLen(f, [...Buffer.from(s, 'utf8')]);
const agrStepBlob = (type: number, oneof: number) => Buffer.from([
  ...protoVarint(1, type),
  ...protoVarint(4, 3),
  ...protoLen(5, protoVarint(1, 1)),
  ...protoLen(oneof, protoVarint(1, 1)),
]);
const agrMetaBlob = (secs: number) => Buffer.from(protoLen(1, protoVarint(1, secs)));
const agrGenBlob = (model: string, inputTokens: number, outputTokens: number, cacheReadTokens: number, createdSecs: number) =>
  Buffer.from(protoLen(1, [
    ...protoStr(19, model),
    ...protoLen(4, [
      ...protoVarint(1, 1020),
      ...protoVarint(2, inputTokens),
      ...protoVarint(3, outputTokens),
      ...protoVarint(5, cacheReadTokens),
      ...protoVarint(9, 0),
      ...protoVarint(10, outputTokens),
    ]),
    ...protoLen(9, protoLen(4, protoVarint(1, createdSecs))),
  ]));

type StatementFailure = { route: string; sql: string; error: string };
type Coverage = {
  status: string; scope: string;
  routes_attempted: number; routes_succeeded: number; routes_failed: number;
  statements_recorded: number; statements_succeeded: number; statements_failed: number;
};
type RouteObservations = {
  attempted_routes: string[]; routes: number; failed_routes: Record<string, number>; coverage: Coverage;
};
function assertCoverage(observations: RouteObservations, status: 'complete' | 'partial') {
  const { coverage, attempted_routes: routes } = observations;
  assert.equal(coverage.scope, 'built-in route sample');
  assert.equal(coverage.status, status);
  assert.ok(routes.includes('/api/v2/monitor/stats?agent=codex'));
  assert.equal(routes.length, observations.routes);
  assert.equal(coverage.routes_attempted, routes.length);
  assert.equal(coverage.routes_failed, Object.keys(observations.failed_routes).length);
  assert.equal(coverage.routes_succeeded + coverage.routes_failed, routes.length);
  assert.equal(coverage.statements_succeeded + coverage.statements_failed, coverage.statements_recorded);
  if (status === 'complete') assert.equal(coverage.routes_failed + coverage.statements_failed, 0);
}

function assertTimingName(measurements: unknown) {
  const values = measurements as Record<string, unknown>;
  assert.ok(Number.isFinite(values.sum_statement_medians_ms));
  assert.equal('total_median_ms' in values, false);
}

// WHY: Evidence outlives its creating process; a prefix sweep could delete another run's results.
const created = new Set<string>();
function keep<T extends { directory?: string; session?: string | null }>(result: T): T {
  for (const dir of [result.directory, result.session]) if (dir) created.add(dir);
  return result;
}
const removeCreated = () => { for (const dir of created) fs.rmSync(dir, { recursive: true, force: true }); };
const probe = (...args: Parameters<typeof runProbe>) => runProbe(...args).then(keep);

test('ingestion reports Antigravity SQLite coverage and detects a WAL-only change', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'verification-antigravity-ingestion-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const antigravityDir = path.join(home, 'antigravity');
  const conversations = path.join(antigravityDir, 'conversations');
  const target = path.join(home, 'agentmonitor.db');
  const sessionIds = ['11111111', '22222222', '33333333', '44444444'].map(prefix => `${prefix}-0000-0000-0000-000000000000`);
  const [currentId, missingId, unseenId, excludedId] = sessionIds;
  const prompt = 'Synthetic Antigravity probe message';
  fs.mkdirSync(conversations, { recursive: true });
  const createConversation = (id: string, directory = conversations) => {
    fs.mkdirSync(directory, { recursive: true });
    const file = path.join(directory, `${id}.db`);
    const db = new Database(file);
    db.exec('CREATE TABLE steps(idx INTEGER, step_type INTEGER, status INTEGER, step_payload BLOB, metadata BLOB)');
    db.prepare('INSERT INTO steps VALUES (0, 14, 3, ?, NULL)').run(Buffer.from('080e20032a0208019a01020801', 'hex'));
    db.close();
    const logs = path.join(antigravityDir, 'brain', id, '.system_generated', 'logs');
    fs.mkdirSync(logs, { recursive: true });
    fs.writeFileSync(path.join(logs, 'transcript_full.jsonl'), JSON.stringify({
      step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE',
      created_at: '2026-11-26T04:00:00Z', content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>`,
    }) + '\n');
    return file;
  };
  const currentFile = createConversation(currentId);
  createConversation(missingId);
  const source = new Database(currentFile);
  try {
    source.pragma('journal_mode = WAL');
    source.pragma('wal_autocheckpoint = 0');
    assert.equal(source.prepare('SELECT count(*) FROM steps').pluck().get(), 1);
    const env = { PATH: process.env.PATH, HOME: home, AGENTMONITOR_DB_PATH: target };
    execFileSync(process.execPath, [
      'dist/cli.js', '--db-path', target, 'sync', 'sessions', '--source', 'antigravity', '--antigravity-dir', antigravityDir, '--json',
    ], { env, encoding: 'utf8' });
    execFileSync(process.execPath, [
      'dist/cli.js', '--db-path', target, 'import', '--source', 'antigravity', '--antigravity-dir', antigravityDir, '--json',
    ], { env, encoding: 'utf8' });
    const db = new Database(target, { fileMustExist: true });
    try {
      assert.equal(db.prepare('SELECT count(*) FROM import_state WHERE source = ? AND file_mtime IS NULL').pluck().get('antigravity'), 2);
      assert.equal(db.prepare('SELECT count(*) FROM browsing_sessions WHERE agent = ?').pluck().get('antigravity'), 2);
      assert.equal(db.prepare('DELETE FROM browsing_sessions WHERE id = ?').run(missingId).changes, 1);
    } finally { db.close(); }
    createConversation(unseenId);
    createConversation(excludedId, path.join(conversations, 'excluded'));

    const claudeDir = path.join(home, 'claude');
    const codexHome = path.join(home, 'codex');
    const before = digest(target);
    const invoke = (args: string[], root: string) => {
      const run = spawnSync(process.execPath, [
        '--import', 'tsx', 'scripts/verify/cli.ts', 'probe', 'ingestion', '--db', target,
        '--claude-dir', claudeDir, '--codex-home', codexHome, ...args, '--json',
      ], { encoding: 'utf8', env: { ...env, AGENTMONITOR_ANTIGRAVITY_DIR: root, AGENTMONITOR_SYNC_EXCLUDE_PATTERNS: 'excluded' } });
      assert.ifError(run.error);
      const result = JSON.parse(run.stdout) as Awaited<ReturnType<typeof runProbe>>;
      if (result.directory) t.after(() => fs.rmSync(result.directory, { recursive: true, force: true }));
      assert.equal(run.status, 0, result.errors?.join(' ') ?? run.stderr);
      assert.equal(result.status, 'observed', result.errors.join(' '));
      for (const privateValue of [...sessionIds, prompt]) assert.ok(!run.stdout.includes(privateValue));
      return result.observations;
    };
    const current = invoke([], antigravityDir);
    type AntigravityRecordTypes = {
      lines: number;
      untyped: number;
      read: Record<string, number>;
      known_unused: Record<string, number>;
      unknown: Record<string, number>;
    };
    type AntigravityObservation = {
      discovered: number;
      import_state: Record<string, number>;
      watcher: Record<string, number>;
      missing_browser_projection: number;
      record_types: AntigravityRecordTypes;
    };
    const currentAgr = current.antigravity as AntigravityObservation;
    assert.deepEqual({
      discovered: currentAgr.discovered,
      import_state: currentAgr.import_state,
      watcher: currentAgr.watcher,
      missing_browser_projection: currentAgr.missing_browser_projection,
    }, {
      discovered: 3,
      import_state: { unchanged: 2, changed_since_import: 0, invalidated: 0, never_imported: 1, fingerprint_unavailable: 0 },
      watcher: { parsed: 2, skipped: 0, error: 0, unwatched: 1 },
      missing_browser_projection: 1,
    });
    assert.equal(currentAgr.record_types.lines, 6);
    assert.equal(currentAgr.record_types.untyped, 0);
    assert.equal(currentAgr.record_types.read['sqlite/user_input'], 3);
    assert.equal(currentAgr.record_types.read['transcript/USER_INPUT'], 3);
    assert.equal(currentAgr.record_types.known_unused['transcript_field/source'], 3);
    assert.deepEqual(currentAgr.record_types.unknown, {});
    assert.deepEqual(current.discovery, {
      claude_dir: claudeDir, codex_home: codexHome, antigravity_dir: antigravityDir,
      exclude_patterns: ['excluded'], matches_running_service: 'unknown',
    });

    fs.appendFileSync(
      path.join(antigravityDir, 'brain', currentId, '.system_generated', 'logs', 'transcript_full.jsonl'),
      JSON.stringify({
        step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
        created_at: '2026-11-26T04:00:05Z', content: 'Transcript-only append',
        exit_code: 0, media: [{ mime: 'image/png' }], future_drift_field: true,
      }) + '\n'
      + JSON.stringify({ step_index: 2, type: 'FUTURE_STEP_TYPE', content: 'drift' }) + '\n',
    );
    const afterTranscriptAppend = invoke([], antigravityDir);
    const afterAgr = afterTranscriptAppend.antigravity as AntigravityObservation;
    assert.deepEqual(afterAgr.import_state, currentAgr.import_state);
    assert.deepEqual(afterAgr.watcher, currentAgr.watcher);
    assert.equal(afterAgr.discovered, currentAgr.discovered);
    assert.equal(afterAgr.missing_browser_projection, currentAgr.missing_browser_projection);
    assert.equal(afterAgr.record_types.read['transcript/PLANNER_RESPONSE'], 1);
    assert.equal(afterAgr.record_types.known_unused['transcript_field/exit_code'], 1);
    assert.equal(afterAgr.record_types.known_unused['transcript_field/media'], 1);
    assert.deepEqual(afterAgr.record_types.unknown, {
      'transcript/FUTURE_STEP_TYPE': 1,
      'transcript_field/future_drift_field': 1,
    });

    const stamp = fs.statSync(currentFile, { bigint: true });
    source.prepare('INSERT INTO steps VALUES (1, 199, 3, ?, NULL)').run(agrStepBlob(199, 250));
    const changedStamp = fs.statSync(currentFile, { bigint: true });
    assert.equal(changedStamp.mtimeNs, stamp.mtimeNs);
    assert.equal(changedStamp.size, stamp.size);
    const wal = `${currentFile}-wal`;
    assert.ok(fs.statSync(wal).size > 0);
    const walBefore = digest(wal);
    const changed = invoke(['--antigravity-dir', path.relative(process.cwd(), antigravityDir), '--exclude', ''], path.join(home, 'empty'));
    const changedAgr = changed.antigravity as AntigravityObservation;
    assert.deepEqual({
      discovered: changedAgr.discovered,
      import_state: changedAgr.import_state,
      watcher: changedAgr.watcher,
      missing_browser_projection: changedAgr.missing_browser_projection,
    }, {
      discovered: 4,
      import_state: { unchanged: 1, changed_since_import: 1, invalidated: 0, never_imported: 2, fingerprint_unavailable: 0 },
      watcher: { parsed: 2, skipped: 0, error: 0, unwatched: 2 },
      missing_browser_projection: 1,
    });
    assert.equal(changedAgr.record_types.unknown['sqlite/field:250'], 1);
    assert.equal(changedAgr.record_types.read['sqlite/user_input'], 4);
    assert.equal(digest(wal), walBefore);
    assert.equal(digest(target), before);

    const cliRoot = path.join(home, '.gemini', 'antigravity-cli');
    const desktopRoot = path.join(home, '.gemini', 'antigravity');
    const cliDefaultId = '55555555-0000-0000-0000-000000000000';
    const desktopDefaultId = '66666666-0000-0000-0000-000000000000';
    createConversation(cliDefaultId, path.join(cliRoot, 'conversations'));
    createConversation(desktopDefaultId, path.join(desktopRoot, 'conversations'));
    fs.writeFileSync(path.join(desktopRoot, 'conversations', 'legacy.pb'), 'opaque');
    const multiRootRun = spawnSync(process.execPath, [
      '--import', 'tsx', 'scripts/verify/cli.ts', 'probe', 'ingestion', '--db', target,
      '--claude-dir', claudeDir, '--codex-home', codexHome, '--json',
    ], { encoding: 'utf8', env: { ...env, AGENTMONITOR_SYNC_EXCLUDE_PATTERNS: 'excluded' } });
    assert.ifError(multiRootRun.error);
    const multiRootResult = JSON.parse(multiRootRun.stdout) as Awaited<ReturnType<typeof runProbe>>;
    if (multiRootResult.directory) t.after(() => fs.rmSync(multiRootResult.directory, { recursive: true, force: true }));
    assert.equal(multiRootRun.status, 0, multiRootResult.errors?.join(' ') ?? multiRootRun.stderr);
    assert.equal(multiRootResult.status, 'observed', multiRootResult.errors.join(' '));
    assert.deepEqual((multiRootResult.observations.discovery as Record<string, unknown>).antigravity_dirs, [cliRoot, desktopRoot]);
    assert.equal((multiRootResult.observations.antigravity as { discovered: number }).discovered, 2);
  } finally { source.close(); }
});

test('probes report observations a wrong answer would contradict', { timeout: 240_000 }, async t => {
  t.after(removeCreated);
  const session = keep(await startSession());
  const fixture = path.join(session.directory, 'fixture.db');
  try {
    await t.test('health reports size equality without claiming database identity', async () => {
      const result = await probe('health', { url: session.url, db: fixture });
      assert.equal(result.status, 'observed', result.errors.join(' '));
      const observations = result.observations as { server: { status: string }; listener: { pid: number } | null; target_matches_running_server: unknown };
      assert.equal(observations.server.status, 'ok');
      assert.notEqual(observations.target_matches_running_server, true, 'equal bytes do not establish identity');
      assert.ok(observations.listener && observations.listener.pid > 0);
      const different = path.join(session.directory, 'different.db');
      const other = new Database(different);
      other.pragma('user_version = 123');
      other.close();
      fs.truncateSync(different, fs.statSync(fixture).size);
      const mismatch = await probe('health', { url: session.url, db: different });
      assert.equal(mismatch.status, 'observed');
      assert.equal(mismatch.observations.database_size_matches, true);
      assert.equal(mismatch.observations.target_matches_running_server, 'unknown');

    });
  } finally { await stopSession(session); }

  await t.test('quota forecast separates per-pool history from legacy evidence without changing its source', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verification-quota-'));
    try {
      const source = path.join(dir, 'quota.db');
      fs.copyFileSync(fixture, source);
      const writer = new Database(source);
      assert.equal(fs.realpathSync(writer.name), fs.realpathSync(source));
      writer.exec('DELETE FROM provider_quota_samples; DELETE FROM provider_quota_bucket_history;');
      writer.prepare(`INSERT INTO provider_quota_samples
        (provider, sampled_at, observed_until, plan_type, primary_used_percent, primary_window_minutes, primary_resets_at)
        VALUES ('codex', ?, ?, 'fixture', ?, 10080, '2026-12-10T00:00:00Z')`)
        .run('2026-12-09T14:00:00Z', '2026-12-09T14:00:00Z', 60);
      const insert = writer.prepare(`INSERT INTO provider_quota_bucket_history
        (provider, bucket_id, source, source_version, account_key, used_percent, remaining_amount,
         resets_at, reset_raw, window_minutes, disabled, sampled_at, observed_until,
         observation_count, max_gap_ms, start_reason, end_reason)
        VALUES ('antigravity', ?, 'antigravity-cli-usage', '1.5.27', ?, ?, ?,
          '2026-12-09T19:00:00Z', '"2026-12-09T19:00:00Z"', 300, 0, ?, ?, ?, ?, ?, ?)`);
      const account = 'f'.repeat(64);
      insert.run('gemini-5h', account, 10, null, '2026-12-09T14:00:00Z', '2026-12-09T14:50:00Z', 11, 300_000, 'initial', 'changed');
      insert.run('gemini-5h', account, 20, null, '2026-12-09T14:55:00Z', '2026-12-09T14:55:00Z', 1, 0, 'changed', 'failure');
      insert.run('gemini-5h', account, 20, null, '2026-12-09T15:00:00Z', '2026-12-09T15:05:00Z', 2, 300_000, 'failure', null);
      insert.run('requests', account, null, 42, '2026-12-09T15:05:00Z', '2026-12-09T15:05:00Z', 1, 0, 'initial', null);
      writer.close();
      const before = digest(source);
      const result = await probe('quota-forecast', { db: source });
      assert.equal(result.status, 'observed', result.errors.join(' '));
      const measurements = result.measurements as {
        legacy: { rows: number };
        bucket_history: { rows: number; observation_count: number };
        series: Array<{ provider: string; bucket_id: string; coverage: { segments: number } }>;
      };
      assert.deepEqual(measurements.series.map(series => series.provider), ['antigravity', 'antigravity']);
      assert.deepEqual(measurements.series.map(series => series.bucket_id), ['gemini-5h', 'requests']);
      assert.equal(measurements.legacy.rows, 1);
      assert.equal(measurements.bucket_history.rows, 4);
      assert.equal(measurements.bucket_history.observation_count, 15);
      assert.equal(measurements.series[0].coverage.segments, 2);
      assert.ok(!JSON.stringify(result.measurements).includes(account));
      assert.equal(digest(source), before);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await t.test('plan yield joins one quota cycle with the store\'s usage and declared price without changing its source', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verification-plan-yield-'));
    try {
      const source = path.join(dir, 'plan-yield.db');
      fs.copyFileSync(fixture, source);
      const writer = new Database(source);
      assert.equal(fs.realpathSync(writer.name), fs.realpathSync(source));
      writer.exec("DELETE FROM provider_quota_bucket_history; DELETE FROM events WHERE agent_type = 'codex';");
      const insert = writer.prepare(`INSERT INTO provider_quota_bucket_history
        (provider, bucket_id, source, source_version, account_key, plan_type, used_percent, resets_at, reset_raw, window_minutes,
         disabled, sampled_at, observed_until, observation_count, max_gap_ms, start_reason, end_reason)
        VALUES ('codex', 'weekly', ?, '1', ?, NULL, ?, ?, ?, 10080, 0, ?, ?, 1, 0, ?, ?)`);
      const account = 'e'.repeat(64);
      const reset = (ms: number) => new Date(Date.parse('2026-11-30T00:00:00Z') + ms).toISOString();
      insert.run('fixture-a', account, 10, reset(0), JSON.stringify(reset(0)), '2026-11-24T00:00:00Z', '2026-11-24T01:00:00Z', 'initial', 'context_changed');
      insert.run('fixture-b', account, 9, reset(700), JSON.stringify(reset(700)), '2026-11-24T01:05:00Z', '2026-11-24T01:06:00Z', 'context_changed', 'context_changed');
      insert.run('fixture-a', account, 30, reset(0), JSON.stringify(reset(0)), '2026-11-24T01:10:00Z', '2026-11-24T02:00:00Z', 'context_changed', null);
      const event = writer.prepare(`INSERT INTO events (session_id, agent_type, event_type, model, cost_usd, tokens_in, tokens_out, client_timestamp, created_at, source)
        VALUES ('plan-yield-fixture', 'codex', 'llm_response', ?, ?, 100, 10, ?, ?, 'import')`);
      event.run('fixture-model-a', 6, '2026-11-24T00:30:00.000Z', '2026-11-24 00:30:00');
      event.run('fixture-model-b', 18, '2026-11-24T01:08:00.000Z', '2026-11-24 01:08:00');
      event.run('fixture-model-b', 50, '2026-11-24T05:00:00.000Z', '2026-11-24 05:00:00');
      writer.close();
      const prices = path.join(dir, 'plan-prices.json');
      fs.writeFileSync(prices, JSON.stringify({ plans: [{ provider: 'codex', plan: 'Fixture Plan', monthly_usd: 52, effective_from: '2026-11-01' }] }));
      const before = digest(source);
      const result = await probe('plan-yield', { db: source, planPrices: prices });
      assert.equal(result.status, 'observed', result.errors.join(' '));
      const measurements = result.measurements as {
        pools: Array<{ cycles: Array<{ runs: number; movement_points: number; usage: { api_usd: number; models: Array<{ model: string }> };
          api_usd_per_100_percent: number; plan: string; plan_source: string; price: { weekly_usd: number; multiple: number } }> }>;
        summaries: Array<{ api_usd_per_100_percent: { n: number; median: number } }>;
      };
      const [cycle] = measurements.pools[0].cycles;
      assert.equal(measurements.pools[0].cycles.length, 1);
      assert.equal(cycle.runs, 1);
      assert.equal(cycle.movement_points, 20);
      assert.equal(cycle.usage.api_usd, 24, 'usage after the observed span is not counted');
      assert.deepEqual(cycle.usage.models.map(model => model.model), ['fixture-model-b', 'fixture-model-a']);
      assert.equal(cycle.api_usd_per_100_percent, 120);
      assert.deepEqual([cycle.plan, cycle.plan_source, cycle.price.weekly_usd, cycle.price.multiple], ['Fixture Plan', 'declared', 12, 10]);
      assert.deepEqual(measurements.summaries[0].api_usd_per_100_percent, { n: 1, median: 120, min: 120, max: 120 });
      assert.equal(result.observations.plan_prices_source, 'flag');
      assert.ok(result.limits.some(limit => /account-wide/.test(limit)));
      assert.ok(!JSON.stringify(result.measurements).includes(account));
      assert.equal(digest(source), before);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await t.test('monitor-stats times the product statements, applies its filter, and leaves the file unchanged', async () => {
    const before = digest(fixture);
    const all = await probe('monitor-stats', { db: fixture });
    const claude = await probe('monitor-stats', { db: fixture, agent: 'claude_code' });
    assert.equal(all.status, 'observed', all.errors.join(' '));
    type Statements = { statements: Array<{ name: string; rows: number; plan: string[] }> };
    const rows = (result: typeof all) => Object.fromEntries((result.measurements as Statements).statements.map(entry => [entry.name, entry.rows]));
    assert.deepEqual(Object.keys(rows(all)), [
      'total_events', 'usage', 'active_sessions', 'total_sessions', 'live_sessions',
      'active_agents', 'tool_breakdown', 'agent_breakdown', 'model_breakdown', 'branches',
    ]);
    assert.equal(rows(all).model_breakdown, 1);
    assert.equal(rows(claude).model_breakdown, 0, 'the agent filter reaches the statements');
    assert.ok((all.measurements as Statements).statements.every(entry => entry.plan.length > 0));
    assertTimingName(all.measurements);
    assert.equal(digest(fixture), before, 'a read probe must not modify the database');
  });

  await t.test('a probe past its deadline is killed and reported blocked', async () => {
    const result = await probe('monitor-stats', { db: fixture, timeoutMs: 1 });
    assert.equal(result.status, 'blocked');
    assert.match(result.errors.join(' '), /deadline/);
    const processes = execFileSync('ps', ['-A', '-o', 'args='], { encoding: 'utf8' });
    assert.ok(!processes.includes(path.join(result.directory, 'request.json')), 'the worker is gone');
  });

  await t.test('the deadline also kills what the worker started', async () => {
    // WHY: Killing only the worker would leave its child test suite running.
    const recorderImport = ' --import ./scripts/verify/record-sql.ts ';
    const running = () => {
      const output = execFileSync('ps', ['-A', '-ww', '-o', 'pid=', '-o', 'ppid=', '-o', 'pgid=', '-o', 'stat=', '-o', 'args='], { encoding: 'utf8' });
      return Array.from(output.matchAll(/^ *([0-9]+) +([0-9]+) +([0-9]+) +(\S+) *(.*)$/gm),
        ([, pid, parent, group, status, args]) => ({ pid: Number(pid), parent: Number(parent), group: Number(group), status, args }))
        .filter(({ status }) => !status.startsWith('Z'));
    };
    let worker: ReturnType<typeof running>[number] | undefined;
    let sawRecorder = false;
    let finished = false;
    const pending = probe('index-audit', { db: fixture, timeoutMs: 6_000 }).finally(() => { finished = true; });
    let result: Awaited<typeof pending>;
    try {
      while (!finished) {
        const processes = running();
        worker ??= processes.find(({ parent, args }) => parent === process.pid && args.includes('/scripts/verify/probe-worker.ts '));
        sawRecorder = processes.some(({ group, args }) => group === worker?.group && args.includes(recorderImport));
        if (sawRecorder) break;
        await delay(50);
      }
    } finally { result = await pending; }

    assert.ok(worker, 'the probe started a worker');
    assert.ok(worker.args.endsWith(' ' + path.join(result.directory, 'request.json')), 'the observed worker belongs to this probe');
    assert.equal(worker.group, worker.pid, 'the worker is its group leader');
    assert.equal(sawRecorder, true, 'the recorder must start in the worker group before the deadline');
    assert.equal(result.status, 'blocked');
    assert.match(result.errors.join(' '), /deadline/);
    const workerGroup = worker.group;
    const members = () => running().filter(({ group }) => group === workerGroup);
    let remaining = members();
    for (let i = 0; remaining.length && i < 10; i++) {
      await delay(50);
      remaining = members();
    }
    assert.deepEqual(remaining.map(({ pid }) => pid), [], 'the worker group has no living processes after the deadline');
    assert.equal(result.cleanup, 'complete');
    assert.equal(fs.existsSync(path.join(result.directory, SUITE_TMP)), false, 'the killed suite leaves no temp files');
  });

  await t.test('ingestion classifies each transcript against import and watcher state', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'verification-probe-home-'));
    const previous = process.env.AGENTMONITOR_CLAUDE_DIR;
    const previousAntigravity = process.env.AGENTMONITOR_ANTIGRAVITY_DIR;
    const previousExcludes = process.env.AGENTMONITOR_SYNC_EXCLUDE_PATTERNS;
    const antigravityDir = path.join(home, 'antigravity');
    try {
      const projects = path.join(home, '.claude', 'projects', 'proj');
      fs.mkdirSync(projects, { recursive: true });
      fs.mkdirSync(path.join(home, '.codex', 'sessions'), { recursive: true });
      const transcripts = ['stamped', 'unstamped', 'new', 'touched'].map(name => {
        const file = path.join(projects, `${name}.jsonl`);
        fs.writeFileSync(file, '{}\n');
        return file;
      });
      const [stamped, unstamped, newTranscript, touched] = transcripts;
      fs.writeFileSync(newTranscript, '{"type":"user"}\n{"type":"brand-new-record"}\n');
      fs.writeFileSync(path.join(home, '.codex', 'sessions', 'rollout-probe.jsonl'),
        '{"type":"session_meta","payload":{}}\n{"type":"event_msg","payload":{"type":"agent_reasoning_v2"}}\n');
      fs.writeFileSync(path.join(home, '.codex', 'sessions', 'rollout-probe-old.jsonl.zst'),
        zstdCompressSync(Buffer.from('{"type":"session_meta","payload":{}}\n{"type":"event_msg","payload":{"type":"compressed_v3"}}\n')));
      const copy = path.join(home, 'probe.db');
      fs.copyFileSync(fixture, copy);
      const db = new Database(copy);
      const stamp = (file: string) => fs.statSync(file, { bigint: true });
      const insert = db.prepare(`INSERT INTO import_state (file_path, file_hash, file_size, source, file_mtime)
        VALUES (?, 'hash', ?, 'claude-code', ?)`);
      insert.run(stamped, Number(stamp(stamped).size), stamp(stamped).mtimeNs.toString());
      insert.run(unstamped, Number(stamp(unstamped).size), null);
      insert.run(touched, Number(stamp(touched).size), (stamp(touched).mtimeNs - 1_000_000n).toString());
      db.prepare(`INSERT INTO watched_files (file_path, file_hash, file_mtime, status) VALUES (?, 'hash', '', 'parsed')`).run(stamped);
      db.close();

      process.env.AGENTMONITOR_CLAUDE_DIR = path.join(home, '.claude');
      process.env.AGENTMONITOR_ANTIGRAVITY_DIR = antigravityDir;
      process.env.AGENTMONITOR_SYNC_EXCLUDE_PATTERNS = 'excluded';
      fs.mkdirSync(path.join(projects, 'excluded'));
      fs.writeFileSync(path.join(projects, 'excluded', 'hidden.jsonl'), '{}\n');
      const result = await probe('ingestion', { db: copy, codexHome: path.join(home, '.codex') });
      assert.equal(result.status, 'observed', result.errors.join(' '));
      const claude = (result.observations as Record<string, { discovered: number; import_state: Record<string, number>; watcher: Record<string, number> }>).claude;
      assert.equal(claude.discovered, 4);
      assert.deepEqual(claude.import_state, { unchanged: 1, changed_since_import: 1, unstamped: 1, invalidated: 0, never_imported: 1 });
      assert.deepEqual(claude.watcher, { parsed: 1, skipped: 0, error: 0, unwatched: 3 });
      const types = (source: unknown) => (source as { record_types: { untyped: number; read: object; unknown: object } }).record_types;
      assert.deepEqual(types(claude), { lines: 5, untyped: 3, read: { user: 1 }, known_unused: {}, unknown: { 'brand-new-record': 1 } });
      assert.deepEqual(types(result.observations.codex).unknown, { 'event_msg/agent_reasoning_v2': 1, 'event_msg/compressed_v3': 1 });
      assert.equal(types(result.observations.codex).untyped, 0);
      assert.deepEqual(types(result.observations.codex).read, { session_meta: 2 });
      assert.deepEqual(result.observations.discovery, {
        claude_dir: path.join(home, '.claude'), codex_home: path.join(home, '.codex'),
        antigravity_dir: antigravityDir, exclude_patterns: ['excluded'], matches_running_service: 'unknown',
      });
      const override = await probe('ingestion', {
        db: copy, claudeDir: path.join(home, '.claude'), codexHome: path.join(home, '.codex'), excludePatterns: [],
      });
      assert.equal((override.observations.claude as { discovered: number }).discovered, 5);
      const emptyRoot = path.join(home, 'empty');
      fs.mkdirSync(path.join(emptyRoot, 'projects'), { recursive: true });
      const empty = await probe('ingestion', { db: copy, claudeDir: emptyRoot, codexHome: path.join(home, '.codex') });
      assert.equal((empty.observations.claude as { discovered: number }).discovered, 0);
      const fromCli = keep(JSON.parse(execFileSync(process.execPath, [
        '--import', 'tsx', 'scripts/verify/cli.ts', 'probe', 'ingestion', '--db', copy,
        '--claude-dir', path.join(home, '.claude'), '--codex-home', path.join(home, '.codex'),
        '--exclude', 'excluded', '--exclude', 'new.jsonl', '--json',
      ], { encoding: 'utf8' })));
      assert.equal(fromCli.status, 'observed');
      assert.equal(fromCli.observations.claude.discovered, 3);
      assert.deepEqual(fromCli.observations.claude.record_types.unknown, {}, 'the excluded transcript held the only unknown type');
      assert.deepEqual(fromCli.observations.discovery.exclude_patterns, ['excluded', 'new.jsonl']);


    } finally {
      if (previous === undefined) delete process.env.AGENTMONITOR_CLAUDE_DIR; else process.env.AGENTMONITOR_CLAUDE_DIR = previous;
      if (previousAntigravity === undefined) delete process.env.AGENTMONITOR_ANTIGRAVITY_DIR; else process.env.AGENTMONITOR_ANTIGRAVITY_DIR = previousAntigravity;
      if (previousExcludes === undefined) delete process.env.AGENTMONITOR_SYNC_EXCLUDE_PATTERNS; else process.env.AGENTMONITOR_SYNC_EXCLUDE_PATTERNS = previousExcludes;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  await t.test('resync keeps the prefix and writes only the appended messages', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verification-probe-transcript-'));
    try {
      const transcript = path.join(dir, 'probe-resync.jsonl');
      const lines = Array.from({ length: 30 }, (_, index) => JSON.stringify({
        type: index % 2 ? 'assistant' : 'user', sessionId: 'probe-resync', cwd: '/probe',
        timestamp: new Date(Date.UTC(2026, 9, 1, 12, 0, index)).toISOString(),
        message: { role: index % 2 ? 'assistant' : 'user', content: [{ type: 'text', text: `message ${index}` }] },
      })).join('\n') + '\n';
      fs.writeFileSync(transcript, lines);
      const result = await probe('resync', { transcript, appendLines: 5 });
      assert.equal(result.status, 'observed', result.errors.join(' '));
      const append = (result.measurements as { phases: { append: { write: { messagesKept: number; messagesWritten: number } } } }).phases.append;
      assert.deepEqual(append.write, { messagesKept: 25, messagesWritten: 5 });
      const observations = result.observations as { end_to_end_results: string[]; end_to_end_parses: string[]; messages_after: number };
      assert.deepEqual(observations.end_to_end_results, ['parsed', 'parsed']);
      assert.deepEqual(observations.end_to_end_parses, ['full', 'resumed'], 'the append parses only the new lines');
      assert.equal(observations.messages_after, 30);
      assert.equal(fs.existsSync(result.target!.path), false, 'the scratch database is removed');
      assert.equal(fs.existsSync(path.join(result.directory, 'transcripts')), false, 'transcript copies must not survive default cleanup');
      assert.equal(result.cleanup, 'complete');
      assert.deepEqual(result.content_artifacts, []);
      const retained = await probe('resync', { transcript, appendLines: 5, retainTranscripts: true });
      assert.equal(retained.status, 'observed', retained.errors.join(' '));
      const copies = path.join(retained.directory, 'transcripts');
      assert.deepEqual(retained.content_artifacts, [copies]);
      assert.equal(fs.readdirSync(copies).length, 2);
      assert.ok(fs.readdirSync(copies).every(file => fs.readFileSync(path.join(copies, file), 'utf8') === lines));
      assert.equal(fs.existsSync(retained.target!.path), false);
      fs.rmSync(copies, { recursive: true });

      const backup = await probe('snapshot', { db: fixture });
      assert.equal(backup.status, 'observed', backup.errors.join(' '));
      const snapshot = String(backup.observations.snapshot);
      try {
        const db = new Database(snapshot);
        db.exec("CREATE TRIGGER fail_probe BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'verification write failure'); END");
        db.close();
        const failed = await probe('resync', { transcript, db: snapshot });
        assert.equal(failed.status, 'blocked');
        assert.equal(failed.cleanup, 'complete');
        assert.equal(fs.existsSync(path.join(failed.directory, 'transcripts')), false);
        assert.deepEqual(failed.content_artifacts, [fs.realpathSync(snapshot)], 'explicit snapshots are retained and labeled');
        assert.ok(fs.existsSync(snapshot));
      } finally { fs.rmSync(path.dirname(snapshot), { recursive: true }); }

      const sessionUuid = '019c0000-0000-7000-8000-000000000901';
      const rollout = path.join(dir, `rollout-2026-10-01T12-00-00-019c0000-0000-7000-8000-000000000902.jsonl`);
      fs.writeFileSync(rollout, [
        { timestamp: '2026-10-01T12:00:00Z', type: 'session_meta', payload: { id: sessionUuid, cwd: '/probe', originator: 'codex_cli_rs', timestamp: '2026-10-01T12:00:00Z' } },
        ...Array.from({ length: 6 }, (_, index) => ({
          timestamp: new Date(Date.UTC(2026, 9, 1, 12, 0, index + 1)).toISOString(), type: 'response_item',
          payload: index % 2
            ? { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `answer ${index}` }] }
            : { type: 'message', role: 'user', content: [{ type: 'input_text', text: `question ${index}` }] },
        })),
      ].map(line => JSON.stringify(line)).join('\n') + '\n');
      const codexBackup = await probe('snapshot', { db: fixture });
      assert.equal(codexBackup.status, 'observed', codexBackup.errors.join(' '));
      const codexSnapshot = String(codexBackup.observations.snapshot);
      try {
        const replayed = await probe('resync', { transcript: rollout, db: codexSnapshot, appendLines: 2 });
        assert.equal(replayed.status, 'observed', replayed.errors.join(' '));
        const measured = replayed.observations as { agent: string; messages_after: number; stored_bytes: { messages: number; item_payloads: number } };
        assert.equal(measured.agent, 'codex');
        assert.equal(measured.messages_after, 6, 'a snapshot replay counts the canonical session, not the rollout filename');
        assert.ok(measured.stored_bytes.messages > 0, 'a snapshot replay measures the canonical session\'s message bytes');
        assert.ok(measured.stored_bytes.item_payloads > 0);
      } finally { fs.rmSync(path.dirname(codexSnapshot), { recursive: true }); }

      fs.writeFileSync(transcript, lines.repeat(300));
      const before = new Set(fs.readdirSync(os.tmpdir()));
      const abort = new AbortController();
      let sawCopy = false;
      const timer = setInterval(() => {
        for (const entry of fs.readdirSync(os.tmpdir())) {
          if (before.has(entry) || !entry.startsWith('agentmonitor-evidence-')) continue;
          const copies = path.join(os.tmpdir(), entry, 'transcripts');
          if (fs.existsSync(copies) && fs.readdirSync(copies).length) {
            sawCopy = true;
            abort.abort(new Error('Test interruption with transcript copy present'));
          }
        }
      }, 5);
      try {
        const interrupted = await probe('resync', { transcript, signal: abort.signal });
        assert.equal(sawCopy, true);
        assert.equal(interrupted.status, 'blocked');
        assert.match(interrupted.errors.join(' '), /interrupted/);
        assert.equal(interrupted.cleanup, 'complete');
        assert.equal(fs.existsSync(path.join(interrupted.directory, 'transcripts')), false);
        assert.equal(fs.existsSync(interrupted.target!.path), false);
      } finally { clearInterval(timer); }

      for (const short of ['', lines.split('\n')[0] + '\n']) {
        fs.writeFileSync(transcript, short);
        const refused = await probe('resync', { transcript });
        assert.equal(refused.status, 'blocked');
        assert.match(fs.readFileSync(path.join(refused.directory, 'worker.log'), 'utf8'), /at least two lines/);
        assert.equal(refused.cleanup, 'complete');
      }

      const agrRoot = path.join(dir, 'antigravity-resync');
      const agrSessionId = '77777777-0000-4000-8000-000000000001';
      const agrDbPath = path.join(agrRoot, 'conversations', `${agrSessionId}.db`);
      fs.mkdirSync(path.dirname(agrDbPath), { recursive: true });
      const agrDb = new Database(agrDbPath);
      try {
        agrDb.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB, metadata BLOB);');
        agrDb.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB);');
        const baseSecs = Math.floor(Date.UTC(2026, 9, 1, 12, 0, 0) / 1000);
        const insStep = agrDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)');
        for (let idx = 0; idx < 6; idx++) {
          insStep.run(idx, idx % 2 === 0 ? 14 : 15, 3, agrStepBlob(idx % 2 === 0 ? 14 : 15, idx % 2 === 0 ? 19 : 20), agrMetaBlob(baseSecs + idx));
        }
        agrDb.prepare('INSERT INTO gen_metadata VALUES (0, ?)').run(agrGenBlob('gemini-4-neon', 500, 100, 20, baseSecs + 1));
      } finally {
        agrDb.close();
      }
      const agrLogsDir = path.join(agrRoot, 'brain', agrSessionId, '.system_generated', 'logs');
      fs.mkdirSync(agrLogsDir, { recursive: true });
      const agrTranscriptPath = path.join(agrLogsDir, 'transcript_full.jsonl');
      fs.writeFileSync(agrTranscriptPath, Array.from({ length: 6 }, (_, idx) => JSON.stringify({
        step_index: idx,
        source: idx % 2 === 0 ? 'USER_EXPLICIT' : 'MODEL',
        type: idx % 2 === 0 ? 'USER_INPUT' : 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(Date.UTC(2026, 9, 1, 12, 0, idx)).toISOString(),
        content: idx % 2 === 0 ? `<USER_REQUEST>\nPrompt ${idx}\n</USER_REQUEST>` : `Reply ${idx}`,
      })).join('\n') + '\n');

      const agrResync = await probe('resync', { transcript: agrDbPath, appendLines: 2 });
      assert.equal(agrResync.status, 'observed', agrResync.errors.join(' '));
      const agrObs = agrResync.observations as {
        agent: string;
        source_kind: string;
        end_to_end_results: string[];
        steady_result: string;
        messages_after: number;
        stored_bytes: { messages: number; item_payloads: number };
      };
      const agrAppend = (agrResync.measurements as {
        end_to_end: { prefix_ms: number; append_ms: number; steady_ms: number };
        phases: { append: { import_ms: number; write: { messagesKept: number; messagesWritten: number } } };
      });
      assert.equal(agrObs.agent, 'antigravity');
      assert.equal(agrObs.source_kind, 'transcript');
      assert.deepEqual(agrObs.end_to_end_results, ['parsed', 'parsed']);
      assert.equal(agrObs.steady_result, 'skipped');
      assert.equal(agrObs.messages_after, 6);
      assert.ok(agrObs.stored_bytes.messages > 0 && agrObs.stored_bytes.item_payloads > 0);
      assert.deepEqual(agrAppend.phases.append.write, { messagesKept: 4, messagesWritten: 2 });
      assert.ok(agrAppend.phases.append.import_ms >= 0);
      assert.ok(agrAppend.end_to_end.steady_ms >= 0);
      assert.equal(agrResync.cleanup, 'complete');
      assert.equal(fs.existsSync(path.join(agrResync.directory, 'transcripts')), false);

      const agrSqliteOnlyId = '77777777-0000-4000-8000-000000000002';
      const agrSqliteOnlyPath = path.join(agrRoot, 'conversations', `${agrSqliteOnlyId}.db`);
      fs.copyFileSync(agrDbPath, agrSqliteOnlyPath);
      const agrSqliteResync = await probe('resync', { transcript: agrSqliteOnlyPath, appendLines: 2 });
      assert.equal(agrSqliteResync.status, 'observed', agrSqliteResync.errors.join(' '));
      const agrSqliteObs = agrSqliteResync.observations as {
        agent: string;
        source_kind: string;
        end_to_end_results: string[];
        steady_result: string;
        messages_after: number;
      };
      assert.equal(agrSqliteObs.agent, 'antigravity');
      assert.equal(agrSqliteObs.source_kind, 'sqlite');
      assert.deepEqual(agrSqliteObs.end_to_end_results, ['parsed', 'parsed']);
      assert.equal(agrSqliteObs.steady_result, 'skipped');
      assert.equal(agrSqliteObs.messages_after, 6);
      assert.equal(agrSqliteResync.cleanup, 'complete');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await t.test('an interrupted snapshot leaves no copy behind', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-snapshot-test-'));
    const seen = new Set(fs.readdirSync(os.tmpdir()));
    const fresh = () => fs.readdirSync(os.tmpdir()).filter(entry => !seen.has(entry) && entry.startsWith(snapshotPrefix));
    const abort = new AbortController();
    let sawCopy = false;
    const timer = setInterval(() => {
      if (fresh().some(entry => fs.existsSync(path.join(os.tmpdir(), entry, 'agentmonitor.db')))) {
        sawCopy = true;
        abort.abort(new Error('Test interruption with snapshot copy present'));
      }
    }, 2);
    try {
      const store = path.join(dir, 'agentmonitor.db');
      fs.copyFileSync(fixture, store);
      const grow = new Database(store);
      grow.exec(`CREATE TABLE ballast (b BLOB);
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20000) INSERT INTO ballast SELECT randomblob(4000) FROM n;`);
      grow.close();
      const interrupted = await probe('snapshot', { db: store, signal: abort.signal });
      assert.equal(sawCopy, true);
      assert.equal(interrupted.status, 'blocked');
      assert.equal(interrupted.cleanup, 'complete');
      assert.deepEqual(interrupted.content_artifacts, []);
      assert.deepEqual(fresh(), [], 'the partial snapshot directory is removed');

      const kept = await probe('snapshot', { db: fixture });
      assert.equal(kept.status, 'observed', kept.errors.join(' '));
      assert.equal(kept.cleanup, 'retained');
      assert.deepEqual(kept.content_artifacts, [kept.observations.snapshot]);
      assert.ok(fs.existsSync(String(kept.observations.snapshot)));
    } finally {
      clearInterval(timer);
      for (const entry of fresh()) fs.rmSync(path.join(os.tmpdir(), entry), { recursive: true, force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test('plans shows which recorded reads an index changes, on a snapshot copy only', async () => {
    const snapshot = fs.mkdtempSync(path.join(os.tmpdir(), snapshotPrefix));
    try {
      const copy = path.join(snapshot, 'agentmonitor.db');
      fs.copyFileSync(fixture, copy);
      const seedAgr = new Database(copy);
      const agrSessionId = '88888888-0000-4000-8000-000000000001';
      const recentIso = new Date(Date.now() - 3_600_000).toISOString();
      const recentSql = recentIso.slice(0, 19).replace('T', ' ');
      seedAgr.prepare(`INSERT INTO sessions (id, agent_id, agent_type, project, status, started_at, last_event_at)
        VALUES (?, 'antigravity', 'antigravity', 'probe-agr', 'ended', ?, ?)`).run(agrSessionId, recentSql, recentSql);
      seedAgr.prepare(`INSERT INTO browsing_sessions (id, agent, integration_mode, fidelity, project, title, started_at, ended_at, message_count, user_message_count, live_status, last_item_at)
        VALUES (?, 'antigravity', 'antigravity-transcript', 'full', 'probe-agr', 'Antigravity plan probe', ?, ?, 1, 1, 'ended', ?)`).run(agrSessionId, recentIso, recentIso, recentIso);
      seedAgr.prepare(`INSERT INTO messages (session_id, ordinal, role, content, timestamp)
        VALUES (?, 0, 'user', '[{"type":"text","text":"Plan probe prompt"}]', ?)`).run(agrSessionId, recentIso);
      seedAgr.prepare(`INSERT INTO events (event_id, session_id, agent_type, event_type, tool_name, status, model, project, tokens_in, tokens_out, cost_usd, cost_source, client_timestamp, created_at, source, source_ref)
        VALUES ('plan-agr-dated', ?, 'antigravity', 'llm_response', NULL, 'success', 'gemini-4-neon', 'probe-agr', 1000, 200, 0.05, 'estimated', ?, ?, 'import', 'agr:gen:0')`).run(agrSessionId, recentIso, recentSql);
      seedAgr.prepare(`INSERT INTO events (event_id, session_id, agent_type, event_type, tool_name, status, model, project, tokens_in, tokens_out, cost_usd, cost_source, client_timestamp, created_at, source, source_ref)
        VALUES ('plan-agr-undated', ?, 'antigravity', 'llm_response', NULL, 'success', 'gemini-4-neon', 'probe-agr', 500, 100, 0.02, 'estimated', NULL, ?, 'import', 'agr:gen:1')`).run(agrSessionId, recentSql);
      seedAgr.prepare(`INSERT INTO events (event_id, session_id, agent_type, event_type, tool_name, status, model, project, tokens_in, tokens_out, client_timestamp, created_at, source, source_ref)
        VALUES ('plan-agr-tool', ?, 'antigravity', 'tool_use', 'run_command', 'success', 'gemini-4-neon', 'probe-agr', 0, 0, ?, ?, 'import', 'agr:step:0')`).run(agrSessionId, recentIso, recentSql);
      seedAgr.pragma('wal_checkpoint(TRUNCATE)');
      seedAgr.close();

      const before = digest(fixture);
      const result = await probe('plans', { db: copy, index: 'idx_events_agent_created_order' });
      assert.equal(result.status, 'observed', result.errors.join(' '));
      type Changed = { route: string; plan_with: string; plan_without: string };
      const measurements = result.measurements as { statements: number; unchanged: number; changed: Changed[] };
      const observations = result.observations as RouteObservations & { index: string; table: string; compare_errors: StatementFailure[] };
      assertCoverage(observations, 'complete');
      assert.deepEqual([observations.index, observations.table], ['idx_events_agent_created_order', 'events']);
      assert.deepEqual(observations.compare_errors, []);
      assert.equal(measurements.unchanged + measurements.changed.length, measurements.statements);
      assert.ok(observations.attempted_routes.includes('/api/v2/monitor/events?agent=antigravity'));
      assert.ok(observations.attempted_routes.includes(`/api/v2/sessions/${agrSessionId}`));
      assert.ok(observations.attempted_routes.includes(`/api/v2/live/sessions/${agrSessionId}/items?limit=50`));
      assert.ok(observations.attempted_routes.includes(`/api/v2/monitor/sessions/${agrSessionId}`));
      // WHY: This index exists for the agent-filtered feed.
      const page = measurements.changed.find(entry => entry.route === '/api/v2/monitor/events?agent=codex'
        && entry.plan_with.includes('idx_events_agent_created_order'));
      assert.ok(page, JSON.stringify(measurements.changed.map(entry => entry.route)));
      assert.match(page.plan_without, /TEMP B-TREE FOR ORDER BY/);
      const agrPage = measurements.changed.find(entry => entry.route === '/api/v2/monitor/events?agent=antigravity'
        && entry.plan_with.includes('idx_events_agent_created_order'));
      assert.ok(agrPage, JSON.stringify(measurements.changed.map(entry => entry.route)));
      assert.match(agrPage.plan_without, /TEMP B-TREE FOR ORDER BY/);

      const candidate = await probe('plans', { db: copy, indexSql: 'CREATE INDEX "idx_probe""candidate" ON events(branch, id)' });
      assert.equal(candidate.status, 'observed', candidate.errors.join(' '));
      assert.equal((candidate.observations as { index: string }).index, 'idx_probe"candidate');
      assert.deepEqual(candidate.observations.compare_errors, []);

      // WHY: INDEXED BY makes a dropped index a planning error; treating that as an unchanged plan
      // would hide missing evidence.
      const pinned = await probe('plans', { db: copy, index: 'idx_events_usage_covering' });
      assert.equal(pinned.status, 'observed', pinned.errors.join(' '));
      const pinnedMeasurements = pinned.measurements as { changed: Changed[] };
      const partial = pinned.observations as RouteObservations & { compare_errors: StatementFailure[] };
      assertCoverage(partial, 'partial');
      assert.ok(partial.compare_errors.length > 0);
      assert.equal(partial.coverage.statements_failed, partial.compare_errors.length);
      const agrUsagePlan = pinnedMeasurements.changed.find(entry => entry.route.includes('agent=antigravity')
        && entry.plan_with.includes('idx_events_usage_covering'));
      assert.ok(agrUsagePlan, JSON.stringify(pinnedMeasurements.changed.map(entry => entry.route)));
      const routesCorpus = fs.readFileSync(path.join(pinned.directory, 'sql-corpus', 'routes.jsonl'), 'utf8');
      assert.ok(
        routesCorpus.includes("e.client_timestamp IS NOT NULL OR e.source IS NULL OR e.source != 'import'") && routesCorpus.includes('antigravity'),
        'recorded route corpus must cover Antigravity undated-import usage queries',
      );
      for (const failure of partial.compare_errors) {
        assert.ok(partial.attempted_routes.includes(failure.route));
        assert.ok(failure.sql.length > 0);
        assert.match(failure.error, /idx_events_usage_covering/);
      }
      assert.equal(digest(fixture), before, 'only the snapshot copy is written');
      assert.deepEqual(result.content_artifacts, [fs.realpathSync(copy)]);
    } finally { fs.rmSync(snapshot, { recursive: true, force: true }); }
  });

  await t.test('candidate SQL cannot mutate outside the snapshot or run an extra statement', async () => {
    const snapshot = fs.mkdtempSync(path.join(os.tmpdir(), snapshotPrefix));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'verification-index-sentinel-'));
    try {
      const copy = path.join(snapshot, 'agentmonitor.db');
      fs.copyFileSync(fixture, copy);
      const sentinel = path.join(outside, 'sentinel.db');
      const db = new Database(sentinel);
      db.exec("CREATE TABLE sentinel(value TEXT); INSERT INTO sentinel VALUES ('unchanged')");
      db.close();
      const before = digest(sentinel);
      const sql = `CREATE INDEX idx_boundary_test ON events(branch, id);
        ATTACH DATABASE '${sentinel.replaceAll("'", "''")}' AS outside;
        UPDATE outside.sentinel SET value = 'changed'; DETACH DATABASE outside;`;
      const result = await probe('plans', { db: copy, indexSql: sql });
      assert.equal(digest(sentinel), before, 'rejected SQL must have no external side effects');
      assert.equal(result.status, 'blocked');
      const check = new Database(copy, { readonly: true });
      assert.equal(check.prepare("SELECT name FROM sqlite_schema WHERE name = 'idx_boundary_test'").get(), undefined,
        'reject the entire input before even creating its first index');
      check.close();
    } finally {
      fs.rmSync(snapshot, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  await t.test('reclaim projects what compact would free, from a deleted copy', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-reclaim-test-'));
    try {
      const store = path.join(dir, 'agentmonitor.db');
      fs.copyFileSync(fixture, store);
      const writer = new Database(store);
      writer.exec(`CREATE TABLE filler (b BLOB);
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000) INSERT INTO filler SELECT randomblob(2000) FROM n;
        DROP TABLE filler;`);
      // WHY: Disable automerge so deleted search entries still occupy FTS segments when the probe
      // runs.
      writer.exec("INSERT INTO messages_fts(messages_fts, rank) VALUES('automerge', 0)");
      writer.exec("INSERT INTO messages_fts(messages_fts, rank) VALUES('crisismerge', 64)");
      const insert = writer.prepare('INSERT INTO messages (session_id, ordinal, role, content) VALUES (?, ?, ?, ?)');
      for (let pass = 0; pass < 30; pass++) {
        writer.transaction(() => {
          writer.prepare("DELETE FROM messages WHERE session_id = 'reclaim-fixture'").run();
          for (let i = 0; i < 100; i++) insert.run('reclaim-fixture', i, 'user', `alpha${i % 97} bravo${(i * 7) % 89} charlie${(i * 3) % 83} delta${i}`.repeat(4));
        })();
      }
      writer.close();
      const before = digest(store);

      const result = await probe('reclaim', { db: store });
      assert.equal(result.status, 'observed', result.errors.join(' '));
      type Sizes = { database_bytes: number; wal_bytes?: number; free_bytes?: number; search_index_bytes: number };
      const m = result.measurements as { current: Sizes; projected: Sizes; reclaimable_bytes: number };
      assert.ok(m.current.free_bytes! > 2000 * 2000 * 0.9, `free ${m.current.free_bytes}`);
      assert.ok(m.projected.database_bytes < m.current.database_bytes);
      assert.ok(m.projected.search_index_bytes * 2 <= m.current.search_index_bytes,
        `search index ${m.current.search_index_bytes} -> ${m.projected.search_index_bytes}`);
      assert.equal(m.reclaimable_bytes, m.current.database_bytes + m.current.wal_bytes! - m.projected.database_bytes);
      assert.ok(m.reclaimable_bytes >= m.current.free_bytes! * 0.9, 'the dropped data is what compact frees');
      assert.equal(result.cleanup, 'complete');
      assert.deepEqual(fs.readdirSync(result.directory).filter(name => name.startsWith('reclaim-copy')), []);
      assert.deepEqual(result.content_artifacts, []);
      assert.equal(digest(store), before, 'reclaim reads the store and writes only its copy');

      const grow = new Database(store);
      grow.exec(`CREATE TABLE ballast (b BLOB);
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20000) INSERT INTO ballast SELECT randomblob(4000) FROM n;`);
      grow.close();
      const seen = new Set(fs.readdirSync(os.tmpdir()));
      const abort = new AbortController();
      let sawCopy = false;
      const timer = setInterval(() => {
        for (const entry of fs.readdirSync(os.tmpdir())) {
          if (seen.has(entry) || !entry.startsWith('agentmonitor-evidence-')) continue;
          if (fs.existsSync(path.join(os.tmpdir(), entry, 'reclaim-copy.db'))) {
            sawCopy = true;
            abort.abort(new Error('Test interruption with reclaim copy present'));
          }
        }
      }, 2);
      try {
        const interrupted = await probe('reclaim', { db: store, signal: abort.signal });
        assert.equal(sawCopy, true);
        assert.equal(interrupted.status, 'blocked');
        assert.equal(interrupted.cleanup, 'complete');
        assert.deepEqual(fs.readdirSync(interrupted.directory).filter(name => name.startsWith('reclaim-copy')), []);
      } finally { clearInterval(timer); }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await t.test('hotspots ranks every read the routes ran, on a snapshot copy only', async () => {
    const snapshot = fs.mkdtempSync(path.join(os.tmpdir(), snapshotPrefix));
    try {
      const copy = path.join(snapshot, 'agentmonitor.db');
      fs.copyFileSync(fixture, copy);
      const before = digest(fixture);
      const result = await probe('hotspots', { db: copy });
      assert.equal(result.status, 'observed', result.errors.join(' '));
      type Entry = { route: string; sql: string; median_ms: number; plan: string[]; flags: string[] };
      const measurements = result.measurements as { statements: number; flagged: Record<string, number>; slowest: Entry[] };
      const observations = result.observations as RouteObservations & { errors: StatementFailure[] };
      assertCoverage(observations, 'complete');
      assert.ok(observations.attempted_routes.includes('/api/v2/monitor/stats?agent=antigravity'));
      assert.ok(observations.attempted_routes.includes('/api/v2/live/sessions?agent=antigravity'));
      assertTimingName(measurements);
      assert.deepEqual(observations.errors, []);
      assert.deepEqual(observations.failed_routes, {});
      assert.ok(measurements.statements > measurements.slowest.length, 'more statements than the listed slowest');
      assert.deepEqual(measurements.slowest.map(entry => entry.median_ms), [...measurements.slowest.map(entry => entry.median_ms)].sort((a, b) => b - a));
      assert.ok(measurements.slowest.every(entry => entry.plan.length > 0));
      const all = measurements.slowest.map(entry => entry.sql).join('\n');
      assert.match(all, /\bevents\b/);
      assert.match(all, /\b(messages|browsing_sessions|sessions)\b/);
      assert.equal(digest(fixture), before, 'only the snapshot copy is written');
      assert.deepEqual(result.content_artifacts, [fs.realpathSync(copy)]);
    } finally { fs.rmSync(snapshot, { recursive: true, force: true }); }
  });

  await t.test('layout measures the marked columns of every page in a browser, on a snapshot copy only', async () => {
    const snapshot = fs.mkdtempSync(path.join(os.tmpdir(), snapshotPrefix));
    try {
      const copy = path.join(snapshot, 'agentmonitor.db');
      fs.copyFileSync(fixture, copy);
      const before = digest(fixture);
      const result = await probe('layout', { db: copy, from: '2026-07-01', to: '2026-07-31' });
      assert.equal(result.status, 'observed', result.errors.join(' '));
      type Layout = { route: string; width: number; name: string; side_by_side: boolean; ratio: number | null; even: boolean; columns: Array<{ height: number; panels: Array<{ name: string; height: number }> }> };
      const measurements = result.measurements as { min_ratio: number; widths: number[]; pages: number; layouts_judged: number; unmeasured_pages: string[]; uneven: Array<{ name: string; ratio: number }> };
      const observations = result.observations as { layouts: Layout[]; failed_pages: Record<string, string> };
      assert.deepEqual(observations.failed_pages, {});
      assert.deepEqual(measurements.unmeasured_pages, []);
      assert.deepEqual([measurements.min_ratio, measurements.widths, measurements.pages], [0.8, [1440, 1920], 8]);
      const overview = observations.layouts.filter(layout => layout.name === 'Overview');
      assert.deepEqual(overview.map(layout => [layout.route, layout.width, layout.side_by_side]), [
        ['analytics?from=2026-07-01&to=2026-07-31', 1440, true],
        ['analytics?from=2026-07-01&to=2026-07-31', 1920, true],
      ]);
      for (const layout of overview) {
        assert.equal(layout.columns.length, 2);
        assert.ok(layout.columns.every(column => column.height > 0 && column.panels.length >= 4), 'both columns hold measured panels');
        assert.equal(layout.columns[0].height >= layout.columns[0].panels.reduce((sum, panel) => sum + panel.height, 0), true);
        assert.equal(layout.even, (layout.ratio as number) >= 0.8);
        assert.equal(layout.ratio, Math.round((Math.min(...layout.columns.map(column => column.height)) / Math.max(...layout.columns.map(column => column.height))) * 100) / 100);
      }
      assert.ok(overview[0].columns[1].panels.some(panel => panel.name === 'Tool Usage'));
      assert.equal(measurements.layouts_judged, observations.layouts.filter(layout => layout.ratio !== null).length);
      assert.deepEqual(measurements.uneven.map(entry => entry.name), observations.layouts.filter(layout => !layout.even).map(layout => layout.name));
      assert.equal(digest(fixture), before, 'only the snapshot copy is written');
      assert.deepEqual(result.content_artifacts, [fs.realpathSync(copy)]);
    } finally { fs.rmSync(snapshot, { recursive: true, force: true }); }
  });

  await t.test('layout reports a page whose read failed as unmeasured and keeps the other pages', async () => {
    const snapshot = fs.mkdtempSync(path.join(os.tmpdir(), snapshotPrefix));
    try {
      const copy = path.join(snapshot, 'agentmonitor.db');
      fs.copyFileSync(fixture, copy);
      const db = new Database(copy);
      db.exec(`INSERT INTO sessions (id, agent_id, agent_type, status, last_event_at)
        VALUES ('layout-failure', 'probe', 'codex', 'active', '2000-01-01');
        CREATE TRIGGER fail_idle_session BEFORE UPDATE ON sessions
        BEGIN SELECT RAISE(ABORT, 'verification route failure'); END;`);
      db.close();
      const result = await probe('layout', { db: copy, from: '2026-07-01', to: '2026-07-31' });
      assert.equal(result.status, 'observed', result.errors.join(' '));
      const measurements = result.measurements as { unmeasured_pages: string[]; layouts_judged: number };
      const observations = result.observations as { failed_pages: Record<string, string> };
      assert.deepEqual(measurements.unmeasured_pages, ['1440:monitor', '1920:monitor']);
      assert.match(observations.failed_pages['1440:monitor'], /\/api\/v2\/monitor\/sessions[^ ]* \(500\)/);
      assert.equal(measurements.layouts_judged, 2);
    } finally { fs.rmSync(snapshot, { recursive: true, force: true }); }
  });

  await t.test('layout uses the configured browser, and is blocked when it cannot start', async () => {
    const snapshot = fs.mkdtempSync(path.join(os.tmpdir(), snapshotPrefix));
    const configured = process.env.PLAYWRIGHT_CHROME_EXECUTABLE_PATH;
    try {
      const copy = path.join(snapshot, 'agentmonitor.db');
      fs.copyFileSync(fixture, copy);
      process.env.PLAYWRIGHT_CHROME_EXECUTABLE_PATH = path.join(snapshot, 'missing-chrome');
      const result = await probe('layout', { db: copy });
      assert.equal(result.status, 'blocked');
      assert.deepEqual(result.measurements, {});
    } finally {
      if (configured === undefined) delete process.env.PLAYWRIGHT_CHROME_EXECUTABLE_PATH;
      else process.env.PLAYWRIGHT_CHROME_EXECUTABLE_PATH = configured;
      fs.rmSync(snapshot, { recursive: true, force: true });
    }
  });

  await t.test('failed routes make coverage partial without discarding the successful observations', async () => {
    const snapshot = fs.mkdtempSync(path.join(os.tmpdir(), snapshotPrefix));
    try {
      const copy = path.join(snapshot, 'agentmonitor.db');
      fs.copyFileSync(fixture, copy);
      const db = new Database(copy);
      db.exec(`INSERT INTO sessions (id, agent_id, agent_type, status, last_event_at)
        VALUES ('coverage-failure', 'probe', 'codex', 'active', '2000-01-01');
        CREATE TRIGGER fail_idle_session BEFORE UPDATE ON sessions
        BEGIN SELECT RAISE(ABORT, 'verification route failure'); END;`);
      db.close();
      const result = await probe('hotspots', { db: copy });
      assert.equal(result.status, 'observed', result.errors.join(' '));
      const observations = result.observations as RouteObservations;
      assertCoverage(observations, 'partial');
      assert.equal(observations.failed_routes['/api/v2/monitor/sessions'], 500);
      assert.ok(observations.coverage.routes_succeeded > 0);
      assert.ok(observations.coverage.statements_succeeded > 0);
    } finally { fs.rmSync(snapshot, { recursive: true, force: true }); }
  });

  await t.test('item-integrity counts what would convert, and --convert-copy converts only its own copy', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-integrity-test-'));
    try {
      const source = path.join(dir, 'source.db');
      fs.copyFileSync(fixture, source);
      const seed = new Database(source);
      const text = `Inspect the parser. ${'detail '.repeat(40)}`;
      seed.prepare("INSERT INTO browsing_sessions (id, agent, project, started_at) VALUES ('integrity-claude', 'claude', 'probe', '2026-11-20T10:00:00Z')").run();
      seed.prepare("INSERT INTO messages (session_id, ordinal, role, content, timestamp) VALUES ('integrity-claude', 0, 'user', ?, '2026-11-20T10:00:00Z')")
        .run(JSON.stringify([{ type: 'text', text }]));
      const turn = seed.prepare("INSERT INTO session_turns (session_id, agent_type, source_turn_id, status) VALUES ('integrity-claude', 'claude', 'claude-message:0', 'completed')").run();
      seed.prepare("INSERT INTO session_items (session_id, turn_id, ordinal, kind, status, payload_json) VALUES ('integrity-claude', ?, 0, 'user_message', 'success', ?)")
        .run(turn.lastInsertRowid, JSON.stringify({ text }));
      seed.pragma('wal_checkpoint(TRUNCATE)');
      seed.close();
      const before = digest(source);
      type Measurements = { would_convert: number; removable_payload_bytes: number; conversion: { converted: number } | null };
      type Observations = { references: { total: number; unresolved_by_reason: Record<string, number> } };
      const readOnly = await probe('item-integrity', { db: source });
      assert.equal(readOnly.status, 'observed', readOnly.errors.join(' '));
      const plan = readOnly.measurements as Measurements;
      assert.ok(plan.would_convert > 0, 'the fixture holds transcript items that convert');
      assert.ok(plan.removable_payload_bytes > 0);
      assert.equal((readOnly.observations as Observations).references.total, 0);

      const converted = path.join(dir, 'converted');
      const result = await probe('item-integrity', { db: source, convertCopy: converted });
      assert.equal(result.status, 'observed', result.errors.join(' '));
      const measured = result.measurements as Measurements;
      const observed = result.observations as Observations;
      assert.equal(measured.conversion?.converted, plan.would_convert);
      assert.equal(measured.would_convert, 0);
      assert.equal(observed.references.total, plan.would_convert);
      assert.deepEqual(observed.references.unresolved_by_reason, {});
      assert.deepEqual(result.content_artifacts, [path.join(converted, 'agentmonitor.db')]);
      assert.equal(digest(source), before, 'the source is never written');

      const copy = new Database(path.join(converted, 'agentmonitor.db'));
      copy.prepare(`UPDATE session_items SET ref_payload_sha256 = '0000000000000000'
        WHERE id = (SELECT MIN(id) FROM session_items WHERE ref_message_id IS NOT NULL)`).run();
      copy.close();
      const broken = await probe('item-integrity', { db: path.join(converted, 'agentmonitor.db') });
      assert.deepEqual((broken.observations as Observations).references.unresolved_by_reason, { payload_mismatch: 1 });

      const refused = await probe('item-integrity', { db: source, convertCopy: converted });
      assert.equal(refused.status, 'blocked');
      assert.match(refused.errors.join(' '), /must be a new or empty directory/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await t.test('subagent-links separates linked, named-but-unlinked, unnamed and orphaned subagents without writing', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-subagent-links-test-'));
    try {
      const source = path.join(dir, 'source.db');
      fs.copyFileSync(fixture, source);
      const seed = new Database(source);
      const session = seed.prepare("INSERT INTO browsing_sessions (id, agent, project, started_at, parent_session_id, relationship_type, agent_handle) VALUES (?, 'claude', 'probe', '2026-11-20T10:00:00Z', ?, ?, ?)");
      session.run('links-root', null, null, null);
      session.run('agent-alinked', 'links-root', 'subagent', 'alinked');
      session.run('agent-anamed', 'links-root', 'subagent', 'anamed');
      session.run('agent-aunnamed', 'links-root', 'subagent', 'aunnamed');
      session.run('agent-aorphan', 'links-gone', 'subagent', 'aorphan');
      session.run('agent-apre', 'links-root', 'subagent', 'apre');
      const message = seed.prepare("INSERT INTO messages (session_id, ordinal, role, content, timestamp) VALUES ('links-root', ?, ?, ?, '2026-11-20T10:00:00Z')");
      const spawn = (ordinal: number, id: string) => message.run(ordinal, 'assistant', JSON.stringify([{ type: 'tool_use', id, name: 'Agent', input: {} }])).lastInsertRowid;
      const linkedCall = spawn(0, 'toolu_linked');
      const namedCall = spawn(1, 'toolu_named');
      message.run(2, 'user', JSON.stringify([{ type: 'tool_result', tool_use_id: 'toolu_named', content: [{ type: 'text', text: 'Launched.\nagentId: anamed (internal ID)' }] }]));
      message.run(3, 'user', JSON.stringify([{ type: 'text', text: 'Earlier you said "tool_result" with\nagentId: aunnamed and agentId: apremium' }]));
      const call = seed.prepare("INSERT INTO tool_calls (message_id, session_id, tool_name, category, tool_use_id, subagent_session_id, subagent_handle) VALUES (?, 'links-root', 'Agent', 'agent', ?, ?, ?)");
      call.run(linkedCall, 'toolu_linked', 'agent-alinked', 'alinked');
      call.run(namedCall, 'toolu_named', null, null);
      seed.pragma('wal_checkpoint(TRUNCATE)');
      seed.close();
      const before = digest(source);
      const result = await probe('subagent-links', { db: source });
      assert.equal(result.status, 'observed', result.errors.join(' '));
      const claude = (result.measurements as { agents: Record<string, Record<string, unknown>> }).agents.claude;
      assert.deepEqual(
        [claude.subagent_sessions, claude.linked, claude.unlinked_named_in_store, claude.unlinked_unnamed, claude.unlinked_parent_absent],
        [5, 1, 1, 2, 1],
      );
      assert.equal(claude.linkable_coverage, 0.5);
      assert.equal(claude.spawn_calls_named_share, 0.5);
      assert.equal(digest(source), before, 'a read probe must not modify the database');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await t.test('outcome-comparison reports controlled cells, rejects invalid flags, and never writes the database', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-outcome-comparison-cli-'));
    const evidence: string[] = [];
    try {
      const source = path.join(dir, 'source.db');
      fs.copyFileSync(fixture, source);
      const db = new Database(source);
      const at = (day: number, hour: number, minute = 0, second = 0) => new Date(Date.UTC(2026, 5, day, hour, minute, second)).toISOString();
      const alpha = path.join(dir, 'alpha');
      db.prepare('INSERT INTO git_repos (root, last_scanned_at, github_repo) VALUES (?, ?, ?)').run(alpha, at(20, 0), 'owner/alpha');
      const commitRow = db.prepare(`INSERT INTO git_commits (repo_root, sha, authored_at, committed_at, author_name, author_email, subject, landing)
        VALUES (?, ?, ?, ?, 'Dev', 'dev@example.com', ?, 'merged')`);
      const session = db.prepare(`INSERT INTO browsing_sessions (id, agent, integration_mode, cwd, title, started_at, ended_at, message_count, user_message_count)
        VALUES (?, ?, ?, ?, 'work', ?, ?, 10, 1)`);
      let ordinal = 100;
      const message = db.prepare("INSERT INTO messages (session_id, ordinal, role, content, timestamp) VALUES (?, ?, 'assistant', '[]', ?)");
      const call = db.prepare('INSERT INTO tool_calls (message_id, session_id, tool_name, tool_use_id, input_json) VALUES (?, ?, ?, ?, ?)');
      const resultItem = db.prepare("INSERT INTO session_items (session_id, ordinal, source_item_id, kind, status, payload_json) VALUES (?, 0, ?, 'tool_result', 'success', ?)");
      const usage = db.prepare(`INSERT INTO events (session_id, agent_type, event_type, model, project, tokens_in, tokens_out, cost_usd, client_timestamp, source)
        VALUES (?, ?, 'llm_response', 'claude-opus-5-5', 'alpha', ?, 0, ?, ?, 'import')`);
      const pr = db.prepare(`INSERT INTO github_pull_requests (repo, number, state, merged_at, created_at, checked_at, additions, deletions, changed_files, commit_count, author_is_bot, details_at)
        VALUES ('owner/alpha', ?, 'MERGED', ?, ?, ?, ?, 0, 1, 1, 0, ?)`);
      const member = db.prepare("INSERT INTO github_pull_request_commits (repo, number, sha, source) VALUES ('owner/alpha', ?, ?, 'github')");

      for (const [num, usd, hour] of [[1, 6, 8], [2, 8, 10]] as const) {
        const sid = `cmp-c-${num}`;
        const sha = `aaaa11110${num}`;
        session.run(sid, 'claude', 'claude-jsonl', alpha, at(10, hour), at(10, hour + 1));
        usage.run(sid, 'claude_code', usd * 1000, usd, at(10, hour, 5));
        const msgId = Number(message.run(sid, ordinal++, at(10, hour, 10)).lastInsertRowid);
        call.run(msgId, sid, 'Bash', `toolu_${sha}`, JSON.stringify({ command: `git commit -m "feat: ${num}"` }));
        commitRow.run(alpha, sha, at(10, hour, 10, 20), at(10, hour, 10, 20), `feat: ${num}`);
        pr.run(num, at(10, hour + 1), at(10, hour, 15), at(20, 0), 100, at(20, 0));
        member.run(num, sha);
      }
      for (const [num, usd, hour] of [[3, 3, 12], [4, 5, 14]] as const) {
        const sid = `01990000-0000-7000-8000-00000000100${num}`;
        const sha = `cccc11110${num}`;
        session.run(sid, 'codex', 'codex-jsonl', alpha, at(10, hour), at(10, hour + 1));
        usage.run(sid, 'codex', usd * 1000, usd, at(10, hour, 5));
        const msgId = Number(message.run(sid, ordinal++, at(10, hour, 10)).lastInsertRowid);
        call.run(msgId, sid, 'exec_command', `call_${sha}`, JSON.stringify({ cmd: 'git commit -F msg.txt' }));
        resultItem.run(sid, `call_${sha}:result`, JSON.stringify({ output: `[feat/${num} ${sha}] feat: ${num}` }));
        commitRow.run(alpha, sha, at(10, hour, 10, 20), at(10, hour, 10, 20), `feat: ${num}`);
        pr.run(num, at(10, hour + 1), at(10, hour, 15), at(20, 0), 100, at(20, 0));
        member.run(num, sha);
      }
      db.pragma('wal_checkpoint(TRUNCATE)');
      db.close();

      const before = digest(source);
      const invoke = (...args: string[]) => {
        const child = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/verify/cli.ts', ...args, '--json'], {
          encoding: 'utf8',
          env: { ...process.env, AGENTMONITOR_TIMEZONE: 'UTC' },
        });
        const output = JSON.parse(child.stdout);
        if (output.directory) evidence.push(output.directory);
        return { exit: child.status, output };
      };

      const strict = invoke('probe', 'outcome-comparison', '--db', source, '--from', '2026-06-10', '--to', '2026-06-10');
      assert.equal(strict.exit, 0, JSON.stringify(strict.output.errors));
      assert.equal(strict.output.measurements.summary.status, 'insufficient_overlap');
      assert.equal(strict.output.measurements.insufficient_cells.length, 1);

      const compared = invoke(
        'probe', 'outcome-comparison', '--db', source,
        '--from', '2026-06-10', '--to', '2026-06-10', '--min-cell-prs', '2', '--pair', 'claude_code,codex',
      );
      assert.equal(compared.exit, 0, JSON.stringify(compared.output.errors));
      assert.equal(compared.output.measurements.summary.status, 'comparable');
      assert.equal(compared.output.measurements.summary.controlled.weighted_diff_usd, -3);
      assert.deepEqual(compared.output.measurements.pair, { baseline: 'claude', comparison: 'codex' });

      for (const args of [
        ['probe', 'outcome-comparison', '--from', '2026-02-30'],
        ['probe', 'outcome-comparison', '--from', '2026-06-12', '--to', '2026-06-10'],
        ['probe', 'outcome-comparison', '--min-cell-prs', '0'],
        ['probe', 'outcome-comparison', '--pair', 'claude_code,claude'],
        ['probe', 'health', '--from', '2026-06-10'],
        ['list', '--min-cell-prs', '2'],
      ]) {
        const rejected = invoke(...args);
        assert.equal(rejected.exit, 2);
        assert.equal(rejected.output.status, 'blocked');
      }

      assert.equal(digest(source), before, 'outcome-comparison must never modify the database');
    } finally {
      for (const directory of evidence) fs.rmSync(directory, { recursive: true, force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test('readers digests every item from a copy, matches itself, and names a one-byte change', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-readers-test-'));
    try {
      const source = path.join(dir, 'source.db');
      fs.copyFileSync(fixture, source);
      const before = digest(source);
      type Coverage = { items_stored: number; items_seen: number; every_item_seen: boolean; item_sessions: number };
      const first = await probe('readers', { db: source });
      assert.equal(first.status, 'observed', first.errors.join(' '));
      const coverage = (first.observations as { coverage: Coverage }).coverage;
      assert.ok(coverage.items_stored > 0, 'the fixture holds live items');
      assert.equal(coverage.every_item_seen, true);
      assert.equal(first.cleanup, 'complete');
      assert.deepEqual(fs.readdirSync(first.directory).filter(name => name.startsWith('readers-copy')), []);
      assert.deepEqual(fs.readdirSync(first.directory).filter(name => name.endsWith('.db')), []);
      assert.equal(digest(source), before, 'the source is never written');

      const second = await probe('readers', { db: source });
      assert.equal(second.status, 'observed', second.errors.join(' '));
      const same = compareReaders(first.directory, second.directory);
      assert.equal(same.equal, true, JSON.stringify(same.mismatches));
      assert.ok(same.categories.items.a === coverage.items_stored);

      const changed = path.join(dir, 'changed.db');
      fs.copyFileSync(source, changed);
      const writer = new Database(changed);
      const target = writer.prepare('SELECT id, session_id FROM session_items ORDER BY id LIMIT 1').get() as { id: number; session_id: string };
      writer.prepare("UPDATE session_items SET payload_json = payload_json || ' ' WHERE id = ?").run(target.id);
      writer.pragma('wal_checkpoint(TRUNCATE)');
      writer.close();
      const third = await probe('readers', { db: changed });
      assert.equal(third.status, 'observed', third.errors.join(' '));
      const diff = compareReaders(first.directory, third.directory);
      assert.equal(diff.equal, false);
      assert.ok(diff.mismatches.some(entry => entry.category === 'items' && entry.key === `${target.session_id}#${target.id}`), JSON.stringify(diff.mismatches));
      assert.equal(diff.categories.items.mismatched, 1);

      const partial = path.join(dir, 'partial');
      fs.cpSync(second.directory, partial, { recursive: true });
      const partialResult = JSON.parse(fs.readFileSync(path.join(partial, 'result.json'), 'utf8')) as { status: string };
      partialResult.status = 'blocked';
      fs.writeFileSync(path.join(partial, 'result.json'), JSON.stringify(partialResult));
      const incomplete = compareReaders(first.directory, partial);
      assert.equal(incomplete.equal, false, 'a run that did not finish never compares equal');
      assert.match(incomplete.incomplete.join(' '), /b: probe status is blocked/);
      partialResult.status = 'observed';
      (partialResult as { observations?: { failed_routes?: Record<string, number> } }).observations!.failed_routes = { '/api/v2/trace-quality/traces': 500 };
      fs.writeFileSync(path.join(partial, 'result.json'), JSON.stringify(partialResult));
      const failedRoute = compareReaders(first.directory, partial);
      assert.equal(failedRoute.equal, false, 'a failed reader request never compares equal');
      assert.match(failedRoute.incomplete.join(' '), /b: 1 reader request\(s\) failed/);

      const cli = (a: string, b: string) => spawnSync(process.execPath, ['--import', 'tsx', 'scripts/verify/cli.ts', 'readers-compare', a, b, '--json'], { encoding: 'utf8' });
      assert.equal(cli(first.directory, second.directory).status, 0);
      assert.equal(cli(first.directory, third.directory).status, 1);

      const eventOnly = path.join(dir, 'event-only.db');
      fs.copyFileSync(source, eventOnly);
      const events = new Database(eventOnly);
      events.prepare(`INSERT INTO events (event_id, session_id, agent_type, event_type, created_at)
        VALUES ('probe-event-only', 'probe-event-only-session', 'claude_code', 'session_start', '2026-11-01 00:00:00')`).run();
      events.prepare("DELETE FROM session_trace_summary WHERE session_id = 'probe-event-only-session'").run();
      events.prepare(`INSERT INTO session_trace_summary (session_id, trace_id, started_at, projection_version)
        VALUES ('probe-old-trace', 'probe-old-trace', '2001-01-01T00:00:00Z', 'probe')`).run();
      events.pragma('wal_checkpoint(TRUNCATE)');
      events.close();
      const rebuilt = await probe('readers', { db: eventOnly });
      assert.equal(rebuilt.status, 'observed', rebuilt.errors.join(' '));
      const rebuiltKeys = fs.readFileSync(path.join(rebuilt.directory, 'readers', 'trace-summary-rebuilt.jsonl'), 'utf8')
        .split('\n').filter(Boolean).map(line => (JSON.parse(line) as { key: string }).key);
      assert.ok(rebuiltKeys.includes('probe-event-only-session'), 'an event-only session is rebuilt, not just re-read');
      const traceKeys = fs.readFileSync(path.join(rebuilt.directory, 'readers', 'traces.jsonl'), 'utf8')
        .split('\n').filter(Boolean).map(line => (JSON.parse(line) as { key: string }).key);
      assert.ok(traceKeys.includes('/api/v2/trace-quality/traces/probe-old-trace'), 'a trace outside every recorded date is still read');
      const rebuiltTraces = path.join(rebuilt.directory, 'readers', 'observations-rebuilt.jsonl');
      assert.ok(fs.existsSync(rebuiltTraces) && fs.readFileSync(rebuiltTraces, 'utf8').trim().length > 0,
        'a trace the rebuild created has its observations read');

      const migrating = path.join(dir, 'migrating.db');
      fs.copyFileSync(source, migrating);
      const legacy = new Database(migrating);
      legacy.prepare(`INSERT INTO browsing_sessions (id, agent, project, started_at)
        VALUES ('rollout-2026-11-01T00-00-00-11111111-1111-4111-8111-111111111111', 'codex', 'probe', '2026-11-01T00:00:00Z')`).run();
      legacy.pragma('user_version = 32');
      legacy.pragma('wal_checkpoint(TRUNCATE)');
      legacy.close();
      const migrated = await probe('readers', { db: migrating });
      assert.equal(migrated.status, 'observed', migrated.errors.join(' '));
      assert.equal(migrated.cleanup, 'complete');
      assert.match(fs.readFileSync(path.join(migrated.directory, 'worker.log'), 'utf8'), /created validated pre-v\d+ rollback backup at \S*readers-copy/, 'the startup migration wrote a backup beside the copy');
      const left = fs.readdirSync(migrated.directory, { recursive: true }).map(String).filter(name => /\.db$|backups/.test(name));
      assert.deepEqual(left, [], 'a rollback backup written by a startup migration is removed with the copy');

      fs.writeFileSync(changed + '-wal', 'pending');
      const refused = await probe('readers', { db: changed });
      assert.equal(refused.status, 'blocked');
      assert.match(refused.errors.join(' '), /uncheckpointed WAL/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await t.test('index-audit classifies indexes from a corpus without writing the database', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-index-audit-test-'));
    try {
      const store = path.join(dir, 'agentmonitor.db');
      fs.copyFileSync(fixture, store);
      const writer = new Database(store);
      writer.exec('CREATE INDEX idx_probe_unused ON events(duration_ms)');
      writer.close();
      const before = digest(store);
      const corpus = path.join(dir, 'corpus');
      fs.mkdirSync(corpus);
      const line = (sql: string, params: unknown[] | null) => JSON.stringify({ sql, params: params && JSON.stringify(params) });
      fs.writeFileSync(path.join(corpus, '1.jsonl'), [
        line('SELECT id FROM events WHERE tool_name = ?', ['Edit']),
        line('EXPLAIN QUERY PLAN SELECT * FROM events WHERE session_id = ? ORDER BY datetime(created_at) DESC, id DESC LIMIT ?', ['s', 5]),
        line("UPDATE events SET cost_usd = ?, cost_source = 'estimated' WHERE id = ?", [1, 2]),
        line('SELECT COUNT(*) FROM sessions', []),
      ].join('\n') + '\n');

      const result = await probe('index-audit', { db: store, corpus: [corpus] });
      assert.equal(result.status, 'observed', result.errors.join(' '));
      type Verdict = { name: string; verdict: string; bytes: number };
      const m = result.measurements as { indexes: Verdict[]; drop_set: string[] };
      const o = result.observations as {
        corpus: { statements: number; from_plan_tests: number; table_statements: number; table_writers: number };
        control: { compared: number; mismatched: number }; schema_copy: string;
      };
      assert.deepEqual(o.corpus, { ...o.corpus, statements: 4, from_plan_tests: 1, table_statements: 3, table_writers: 1 });
      assert.deepEqual(o.control, { ...o.control, compared: 3, mismatched: 0 }, 'the schema copy plans like the real database');
      const verdict = (name: string) => m.indexes.find(index => index.name === name)?.verdict;
      assert.equal(verdict('idx_probe_unused'), 'unused');
      assert.ok(m.drop_set.includes('idx_probe_unused'));
      assert.equal(verdict('idx_events_tool_name'), 'needed', 'without it the tool lookup scans');
      assert.ok(!m.drop_set.includes('idx_events_tool_name'));
      assert.ok(m.indexes.every(index => index.bytes >= 0));
      const copy = new Database(o.schema_copy, { readonly: true });
      try {
        assert.equal((copy.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n, 0, 'the copy has no rows');
      } finally { copy.close(); }
      assert.equal(digest(store), before, 'index-audit reads the database only');

      const invalid = await probe('index-audit', { db: store, corpus: [corpus], table: 'events; DROP TABLE events' });
      assert.equal(invalid.status, 'blocked');
      assert.equal(digest(store), before);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await t.test('pipelines replays clean, incremental (split-line), and steady modes, compares equal, catches a token edit, and stays content-free', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-pipelines-test-'));
    try {
      const source = path.join(dir, 'source.db');
      fs.copyFileSync(fixture, source);
      const before = digest(source);

      const claudeCanary = 'CANARY_PROMPT_CLAUDE_NEVER_IN_EVIDENCE';
      const codexCanary = 'CANARY_PROMPT_CODEX_NEVER_IN_EVIDENCE';
      const antigravityCanary = 'CANARY_PROMPT_ANTIGRAVITY_NEVER_IN_EVIDENCE';
      const codexUuid = '019c0000-0000-7000-8000-000000000777';
      const antigravityUuid = '99999999-0000-4000-8000-000000000777';

      const writeCorpus = (root: string, claudeInputTokens: number, antigravityInputTokens = 1000) => {
        const claudeFile = path.join(root, 'claude', 'projects', 'probe-project', 'claude-pipe-01.jsonl');
        fs.mkdirSync(path.dirname(claudeFile), { recursive: true });
        fs.writeFileSync(claudeFile, [
          {
            type: 'user',
            sessionId: 'claude-pipe-01',
            uuid: 'cc-pipe-u1',
            cwd: '/probe-claude',
            timestamp: '2026-10-01T12:00:00Z',
            message: { role: 'user', content: [{ type: 'text', text: claudeCanary }] },
          },
          {
            type: 'assistant',
            sessionId: 'claude-pipe-01',
            uuid: 'cc-pipe-a1',
            cwd: '/probe-claude',
            timestamp: '2026-10-01T12:00:02Z',
            message: {
              id: 'msg_pipe_1',
              role: 'assistant',
              model: 'claude-sonnet-4-5-20250929',
              usage: { input_tokens: claudeInputTokens, output_tokens: 300, cache_read_input_tokens: 50, cache_creation_input_tokens: 0 },
              content: [{ type: 'tool_use', id: 'toolu_pipe_1', name: 'Bash', input: { command: 'echo ok' } }],
            },
          },
          {
            type: 'user',
            sessionId: 'claude-pipe-01',
            uuid: 'cc-pipe-u2',
            cwd: '/probe-claude',
            timestamp: '2026-10-01T12:00:03Z',
            message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_pipe_1', content: [{ type: 'text', text: 'ok' }] }] },
          },
          {
            type: 'assistant',
            sessionId: 'claude-pipe-01',
            uuid: 'cc-pipe-a2',
            cwd: '/probe-claude',
            timestamp: '2026-10-01T12:00:05Z',
            message: {
              id: 'msg_pipe_2',
              role: 'assistant',
              model: 'claude-sonnet-4-5-20250929',
              usage: { input_tokens: 1500, output_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
              content: [{ type: 'text', text: 'All checks passed.' }],
            },
          },
        ].map(line => JSON.stringify(line)).join('\n') + '\n');

        const codexFile = path.join(root, 'codex', 'sessions', '2026', '10', '01', `rollout-2026-10-01T12-00-00-${codexUuid}.jsonl`);
        fs.mkdirSync(path.dirname(codexFile), { recursive: true });
        fs.writeFileSync(codexFile, [
          { timestamp: '2026-10-01T12:00:00Z', type: 'session_meta', payload: { id: codexUuid, cwd: '/probe-codex', originator: 'codex_cli_rs', timestamp: '2026-10-01T12:00:00Z' } },
          { timestamp: '2026-10-01T12:00:01Z', type: 'turn_context', payload: { model: 'gpt-5', cwd: '/probe-codex' } },
          { timestamp: '2026-10-01T12:00:02Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: codexCanary }] } },
          { timestamp: '2026-10-01T12:00:03Z', type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'call_pipe_1', arguments: '{"cmd":"echo hi"}' } },
          { timestamp: '2026-10-01T12:00:04Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_pipe_1', output: 'hi' } },
          {
            timestamp: '2026-10-01T12:00:05Z',
            type: 'event_msg',
            payload: {
              type: 'token_count',
              info: {
                total_token_usage: { input_tokens: 800, cached_input_tokens: 100, output_tokens: 150, total_tokens: 950 },
                last_token_usage: { input_tokens: 800, cached_input_tokens: 100, output_tokens: 150, total_tokens: 950 },
                model_context_window: 256000,
              },
            },
          },
          { timestamp: '2026-10-01T12:00:06Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done checking.' }] } },
        ].map(line => JSON.stringify(line)).join('\n') + '\n');

        const agrRoot = path.join(root, 'antigravity');
        const agrDbPath = path.join(agrRoot, 'conversations', `${antigravityUuid}.db`);
        fs.mkdirSync(path.dirname(agrDbPath), { recursive: true });
        const baseSecs = Math.floor(Date.UTC(2026, 9, 1, 12, 0, 0) / 1000);
        const agrDb = new Database(agrDbPath);
        try {
          agrDb.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB, metadata BLOB);');
          agrDb.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB);');
          const insStep = agrDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)');
          insStep.run(0, 14, 3, agrStepBlob(14, 19), agrMetaBlob(baseSecs));
          insStep.run(1, 15, 3, agrStepBlob(15, 20), agrMetaBlob(baseSecs + 2));
          insStep.run(2, 132, 3, agrStepBlob(132, 140), agrMetaBlob(baseSecs + 3));
          insStep.run(3, 15, 3, agrStepBlob(15, 20), agrMetaBlob(baseSecs + 5));
          agrDb.prepare('INSERT INTO gen_metadata VALUES (0, ?)').run(
            agrGenBlob('gemini-4-neon', antigravityInputTokens, 250, 40, baseSecs + 2),
          );
        } finally {
          agrDb.close();
        }
        const summaryDb = new Database(path.join(agrRoot, 'conversation_summaries.db'));
        try {
          summaryDb.exec(`
            CREATE TABLE conversation_summaries (
              conversation_id TEXT PRIMARY KEY,
              title TEXT NOT NULL DEFAULT '',
              preview TEXT NOT NULL DEFAULT '',
              workspace_uris TEXT NOT NULL DEFAULT '[]',
              parent_conversation_id TEXT NOT NULL DEFAULT '',
              nesting_depth INTEGER NOT NULL DEFAULT 0,
              agent_name TEXT NOT NULL DEFAULT ''
            );
          `);
          summaryDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, 0, ?)')
            .run(antigravityUuid, 'Antigravity pipeline session', 'Verify pipeline', JSON.stringify(['file:///probe-antigravity']), '', '');
        } finally {
          summaryDb.close();
        }
        const agrTranscript = path.join(agrRoot, 'brain', antigravityUuid, '.system_generated', 'logs', 'transcript_full.jsonl');
        fs.mkdirSync(path.dirname(agrTranscript), { recursive: true });
        fs.writeFileSync(agrTranscript, [
          { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-10-01T12:00:00Z', content: `<USER_REQUEST>\n${antigravityCanary}\n</USER_REQUEST>` },
          {
            step_index: 1,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-10-01T12:00:02Z',
            model: 'gemini-4-neon',
            content: 'Running check.',
            tool_calls: [{ id: 'agr_pipe_call_1', name: 'run_command', args: { CommandLine: 'echo ok' } }],
          },
          { step_index: 2, source: 'MODEL', type: 'GENERIC', call_id: 'agr_pipe_call_1', status: 'DONE', created_at: '2026-10-01T12:00:03Z', content: 'ok' },
          { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-10-01T12:00:05Z', model: 'gemini-4-neon', content: 'Antigravity checks passed.' },
        ].map(line => JSON.stringify(line)).join('\n') + '\n');
      };

      const corpusA = path.join(dir, 'corpus-a');
      const corpusEdited = path.join(dir, 'corpus-edited');
      const corpusAgrEdited = path.join(dir, 'corpus-agr-edited');
      writeCorpus(corpusA, 1200, 1000);
      writeCorpus(corpusEdited, 1201, 1000);
      writeCorpus(corpusAgrEdited, 1200, 1001);

      const first = await probe('pipelines', { db: source, corpus: [corpusA] });
      assert.equal(first.status, 'observed', first.errors.join(' '));
      assert.equal(first.cleanup, 'complete');
      assert.equal(fs.existsSync(path.join(first.directory, PIPELINES_COPY_DIR)), false, 'working copy dir and transcripts must be deleted');
      assert.equal(digest(source), before, 'source snapshot is never written');

      const firstMeas = first.measurements as { steady_writes: number; rows: Record<string, Record<string, number>> };
      const firstObs = first.observations as {
        coverage: {
          claude_files: number;
          codex_files: number;
          antigravity_files: number;
          antigravity_sessions: number;
          incremental_split_lines: number;
          steady_writes: number;
        };
      };
      assert.equal(firstMeas.steady_writes, 0);
      assert.equal(firstObs.coverage.steady_writes, 0);
      assert.equal(firstObs.coverage.claude_files, 1);
      assert.equal(firstObs.coverage.codex_files, 1);
      assert.equal(firstObs.coverage.antigravity_files, 1);
      assert.equal(firstObs.coverage.antigravity_sessions, 1);
      assert.ok(firstObs.coverage.incremental_split_lines >= 3, 'all three harnesses exercised mid-line split replay');
      for (const mode of PIPELINES_MODES) {
        for (const table of PIPELINES_TABLES) {
          assert.ok(firstMeas.rows[mode][table] > 0, `expected non-zero rows for ${mode}/${table}`);
          const dumpPath = path.join(first.directory, PIPELINES_DIR, mode, `${table}.jsonl`);
          const dumpText = fs.readFileSync(dumpPath, 'utf8');
          assert.equal(dumpText.includes(claudeCanary), false, `${mode}/${table} must not leak raw Claude prompt`);
          assert.equal(dumpText.includes(codexCanary), false, `${mode}/${table} must not leak raw Codex prompt`);
          assert.equal(dumpText.includes(antigravityCanary), false, `${mode}/${table} must not leak raw Antigravity prompt`);
        }
      }

      const second = await probe('pipelines', { db: source, corpus: [corpusA] });
      assert.equal(second.status, 'observed', second.errors.join(' '));
      const same = comparePipelines(first.directory, second.directory);
      assert.equal(same.equal, true, JSON.stringify({ incomplete: same.incomplete, mismatches: same.mismatches }));
      assert.equal(same.mismatched, 0);
      assert.deepEqual(same.incomplete, []);

      const edited = await probe('pipelines', { db: source, corpus: [corpusEdited] });
      assert.equal(edited.status, 'observed', edited.errors.join(' '));
      const diff = comparePipelines(first.directory, edited.directory);
      assert.equal(diff.equal, false);
      assert.ok(diff.mismatched > 0);
      for (const mode of PIPELINES_MODES) {
        const eventDiff = diff.mismatches.find(entry => entry.mode === mode && entry.table === 'events');
        assert.ok(eventDiff, `expected events mismatch in ${mode}: ${JSON.stringify(diff.mismatches)}`);
        assert.ok(eventDiff.fields.includes('tokens_in'), `expected tokens_in in ${JSON.stringify(eventDiff.fields)}`);
        assert.ok(eventDiff.fields.includes('cost_usd'), `expected cost_usd in ${JSON.stringify(eventDiff.fields)}`);
        const summaryDiff = diff.mismatches.find(entry => entry.mode === mode && entry.table === 'session_trace_summary');
        assert.ok(summaryDiff, `expected session_trace_summary mismatch in ${mode}`);
        assert.ok(summaryDiff.fields.includes('tokens_in'), `expected tokens_in in ${JSON.stringify(summaryDiff.fields)}`);
      }

      const agrEdited = await probe('pipelines', { db: source, corpus: [corpusAgrEdited] });
      assert.equal(agrEdited.status, 'observed', agrEdited.errors.join(' '));
      const agrDiff = comparePipelines(first.directory, agrEdited.directory);
      assert.equal(agrDiff.equal, false);
      for (const mode of PIPELINES_MODES) {
        const eventDiff = agrDiff.mismatches.find(entry => entry.mode === mode && entry.table === 'events');
        assert.ok(eventDiff, `expected Antigravity events mismatch in ${mode}: ${JSON.stringify(agrDiff.mismatches)}`);
        assert.ok(eventDiff.fields.includes('tokens_in'), `expected Antigravity tokens_in in ${JSON.stringify(eventDiff.fields)}`);
        assert.ok(eventDiff.fields.includes('cost_usd'), `expected Antigravity cost_usd in ${JSON.stringify(eventDiff.fields)}`);
        const summaryDiff = agrDiff.mismatches.find(entry => entry.mode === mode && entry.table === 'session_trace_summary');
        assert.ok(summaryDiff, `expected Antigravity session_trace_summary mismatch in ${mode}`);
        assert.ok(summaryDiff.fields.includes('tokens_in'), `expected Antigravity tokens_in in ${JSON.stringify(summaryDiff.fields)}`);
      }

      const nonZeroSteady = path.join(dir, 'non-zero-steady');
      fs.cpSync(second.directory, nonZeroSteady, { recursive: true });
      const mutated = JSON.parse(fs.readFileSync(path.join(nonZeroSteady, 'result.json'), 'utf8')) as {
        measurements: { steady_writes: number };
      };
      mutated.measurements.steady_writes = 2;
      fs.writeFileSync(path.join(nonZeroSteady, 'result.json'), JSON.stringify(mutated));
      const steadyFail = comparePipelines(first.directory, nonZeroSteady);
      assert.equal(steadyFail.equal, false);
      assert.match(steadyFail.incomplete.join(' '), /steady_writes is 2/);

      const missingA = path.join(dir, 'missing-dump-a');
      const missingB = path.join(dir, 'missing-dump-b');
      fs.cpSync(first.directory, missingA, { recursive: true });
      fs.cpSync(second.directory, missingB, { recursive: true });
      fs.rmSync(path.join(missingA, PIPELINES_DIR, 'clean', 'events.jsonl'));
      fs.rmSync(path.join(missingB, PIPELINES_DIR, 'clean', 'events.jsonl'));
      const missingDumpFail = comparePipelines(missingA, missingB);
      assert.equal(missingDumpFail.equal, false);
      assert.match(missingDumpFail.incomplete.join(' '), /a: missing table dump clean\/events\.jsonl/);
      assert.match(missingDumpFail.incomplete.join(' '), /b: missing table dump clean\/events\.jsonl/);

      const runCli = (args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'scripts/verify/cli.ts', ...args], { encoding: 'utf8' });
      assert.equal(runCli(['pipelines-compare', first.directory, second.directory, '--json']).status, 0);
      assert.equal(runCli(['pipelines-compare', first.directory, edited.directory, '--json']).status, 1);
      assert.equal(runCli(['probe', 'pipelines', '--db', source, '--json']).status, 2, 'missing --corpus exits 2');
      assert.equal(runCli(['probe', 'pipelines', '--corpus', corpusA, '--json']).status, 2, 'missing --db exits 2');
      assert.equal(runCli(['probe', 'pipelines', '--db', source, '--corpus', corpusA, '--corpus', corpusEdited, '--json']).status, 2, 'multiple --corpus exits 2');

      const seeded = path.join(dir, 'seeded.db');
      fs.copyFileSync(source, seeded);
      const seedWriter = new Database(seeded);
      seedWriter.prepare(`INSERT INTO events (event_id, session_id, agent_type, event_type, source, tokens_in, created_at)
        VALUES ('stale-import-row', 'claude-pipe-01', 'claude_code', 'llm_response', 'import', 999999, '2026-10-01 12:00:00')`).run();
      seedWriter.prepare(`INSERT INTO events (event_id, session_id, agent_type, event_type, source, tokens_in, created_at)
        VALUES ('keep-otel-row', 'claude-pipe-01', 'claude_code', 'llm_response', 'otel', 42, '2026-10-01 12:00:01')`).run();
      seedWriter.pragma('wal_checkpoint(TRUNCATE)');
      seedWriter.close();

      const fromSeeded = await probe('pipelines', { db: seeded, corpus: [corpusA] });
      assert.equal(fromSeeded.status, 'observed', fromSeeded.errors.join(' '));
      const seededEventKeys = fs.readFileSync(path.join(fromSeeded.directory, PIPELINES_DIR, 'clean', 'events.jsonl'), 'utf8')
        .split('\n').filter(Boolean).map(line => (JSON.parse(line) as { key: string }).key);
      assert.equal(seededEventKeys.includes('stale-import-row'), false, 'clean replay must clear pre-existing corpus import rows');
      assert.equal(seededEventKeys.includes('keep-otel-row'), true, 'clean replay must preserve non-import rows');

      const walCopy = path.join(dir, 'wal-source.db');
      fs.copyFileSync(source, walCopy);
      fs.writeFileSync(walCopy + '-wal', 'pending');
      const refusedWal = await probe('pipelines', { db: walCopy, corpus: [corpusA] });
      assert.equal(refusedWal.status, 'blocked');
      assert.match(refusedWal.errors.join(' '), /uncheckpointed WAL/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

test('index-audit accepts several tables and checks a shared corpus without writes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-joint-audit-'));
  try {
    const store = path.join(dir, 'probe.db');
    const corpus = path.join(dir, 'sql-corpus');
    const db = new Database(store);
    try {
      db.exec(`
        CREATE TABLE events(id INTEGER PRIMARY KEY, agent TEXT);
        CREATE TABLE session_turns(id INTEGER PRIMARY KEY, session_id TEXT);
        CREATE TABLE session_items(id INTEGER PRIMARY KEY, turn_id INTEGER);
        CREATE INDEX ix_agent ON events(agent);
        CREATE INDEX ix_session ON session_turns(session_id);
        CREATE INDEX ix_turn ON session_items(turn_id);
      `);
    } finally { db.close(); }
    const before = fs.readFileSync(store);
    fs.mkdirSync(corpus);
    fs.writeFileSync(path.join(corpus, 'routes.jsonl'), [
      { sql: 'SELECT id FROM EVENTS WHERE agent = ?', params: '["codex"]' },
      { sql: 'SELECT i.id FROM session_items i JOIN session_turns t ON i.turn_id = t.id WHERE t.session_id = ?', params: '["s"]' },
      { sql: 'DELETE FROM session_items WHERE turn_id = ?', params: '[1]' },
    ].map(entry => JSON.stringify(entry)).join('\n'));
    const run = spawnSync(process.execPath, [
      '--import', 'tsx', 'scripts/verify/cli.ts', 'probe', 'index-audit', '--db', store, '--corpus', corpus,
      '--table', 'events', '--table', 'session_turns', '--table', 'session_items', '--json',
    ], { encoding: 'utf8' });
    const result = JSON.parse(run.stdout);
    try {
      assert.equal(run.status, 0, run.stderr || run.stdout);
      assert.deepEqual(result.observations.tables, ['events', 'session_turns', 'session_items']);
      const { control, corpus: coverage } = result.observations;
      assert.equal(control.sqlite_stat1_present, false);
      assert.equal(control.compared, 3);
      assert.equal(control.mismatched, 0);
      assert.equal(coverage.table_writers, 1);
      assert.deepEqual(result.measurements.indexes.map((index: { name: string }) => index.name).sort(), ['ix_agent', 'ix_session', 'ix_turn']);
      assert.deepEqual(result.measurements.drop_set, []);
      assert.deepEqual(fs.readFileSync(store), before);
    } finally { fs.rmSync(result.directory, { recursive: true, force: true }); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});


test('quota forecast CLI scopes explicit assumptions and leaves its database unchanged', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verification-quota-scope-'));
  const evidence: string[] = [];
  try {
    const source = path.join(dir, 'quota.db');
    const db = new Database(source);
    db.exec(`CREATE TABLE provider_quota_bucket_history (
      id INTEGER PRIMARY KEY, provider TEXT, bucket_id TEXT, source TEXT, source_version TEXT, account_key TEXT,
      plan_type TEXT, used_percent REAL, remaining_amount REAL, resets_at TEXT, reset_raw TEXT, window_minutes REAL,
      disabled INTEGER, sampled_at TEXT, observed_until TEXT, observation_count INTEGER, max_gap_ms INTEGER,
      start_reason TEXT, end_reason TEXT)`);
    const reset = new Date(Date.now() + 3_600_000).toISOString();
    const now = new Date().toISOString();
    for (const provider of ['claude', 'antigravity', 'codex']) {
      db.prepare(`INSERT INTO provider_quota_bucket_history
        (provider, bucket_id, source, used_percent, resets_at, reset_raw, window_minutes, disabled,
        sampled_at, observed_until, observation_count, max_gap_ms, start_reason)
        VALUES (?, 'primary', 'fixture', 40, ?, ?, 300, 0, ?, ?, 1, 0, 'initial')`)
        .run(provider, reset, JSON.stringify(reset), now, now);
    }
    db.close();
    const before = digest(source);
    const invoke = (...args: string[]) => {
      const child = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/verify/cli.ts', ...args, '--json'], { encoding: 'utf8' });
      const output = JSON.parse(child.stdout);
      if (output.directory) evidence.push(output.directory);
      return { exit: child.status, output };
    };
    const strict = invoke('probe', 'quota-forecast', '--db', source);
    assert.equal(strict.exit, 0, JSON.stringify(strict.output.errors));
    assert.ok(strict.output.measurements.series.every((series: { current: { blockers: string[] } }) => series.current.blockers.includes('unknown_account')));
    const assumed = invoke('probe', 'quota-forecast', '--db', source,
      '--assume-single-account', 'claude', '--assume-single-account', 'antigravity');
    assert.equal(assumed.exit, 0, JSON.stringify(assumed.output.errors));
    assert.deepEqual(assumed.output.observations.account_scope.assumed_providers, ['claude', 'antigravity']);
    for (const series of assumed.output.measurements.series) {
      assert.equal(series.current.models.persistence !== null, series.provider !== 'codex');
      assert.equal(series.segments[0].account, null);
    }
    const yieldScope = invoke('probe', 'plan-yield', '--db', source, '--assume-single-account', 'claude', '--plan-prices', path.join(dir, 'absent.json'));
    assert.equal(yieldScope.exit, 0, JSON.stringify(yieldScope.output.errors));
    assert.deepEqual(yieldScope.output.observations.account_scope.assumed_providers, ['claude']);
    assert.equal(yieldScope.output.observations.plan_prices.present, false);
    for (const args of [
      ['probe', 'quota-forecast', '--assume-single-account', 'invalid'],
      ['probe', 'health', '--assume-single-account', 'claude'],
      ['list', '--assume-single-account', 'claude'],
      ['probe', 'quota-forecast', '--assume-single-account'],
      ['probe', 'quota-forecast', '--plan-prices', 'prices.json'],
    ]) {
      const rejected = invoke(...args);
      assert.equal(rejected.exit, 2);
      assert.equal(rejected.output.status, 'blocked');
    }
    assert.equal(digest(source), before);
  } finally {
    for (const directory of evidence) fs.rmSync(directory, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
