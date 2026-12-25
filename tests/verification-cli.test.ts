import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { assertUsage, usageExpected, scenarioById } from '../scripts/verify/contracts.js';
import { installedDatabase, probeById, resolveTarget, snapshotPrefix } from '../scripts/verify/probe.js';
import { openReadOnly } from '../scripts/verify/readonly.js';
import { planFlags } from '../scripts/verify/plan-flags.js';
import { createCandidateIndex } from '../scripts/verify/candidate-index.js';
import { columnBalance, layoutProblems } from '../scripts/verify/layout-balance.js';

test('a layout run passes only when every page was measured, a layout was judged, and none is uneven', () => {
  const clean = { layouts_judged: 2, uneven: [], unmeasured_pages: [] };
  assert.deepEqual(layoutProblems(clean), []);
  assert.deepEqual(layoutProblems({ ...clean, uneven: [{ route: 'analytics', width: 1440, name: 'Overview', ratio: 0.58 }] }),
    ['Overview is uneven at 1440 px on analytics: 0.58']);
  assert.deepEqual(layoutProblems({ ...clean, unmeasured_pages: ['1920:analytics'] }), ['1920:analytics could not be measured']);
  assert.deepEqual(layoutProblems({ ...clean, layouts_judged: 0 }), ['no side-by-side layout was measured']);
  assert.deepEqual(layoutProblems({}), ['no side-by-side layout was measured']);
});

test('side-by-side columns are even when the shorter is at least four fifths of the taller', () => {
  assert.deepEqual(columnBalance([1429, 2583], true), { ratio: 0.55, even: false });
  assert.deepEqual(columnBalance([1966, 2030], true), { ratio: 0.97, even: true });
  assert.deepEqual(columnBalance([800, 1000, 900], true), { ratio: 0.8, even: true });
  assert.deepEqual(columnBalance([799, 1000], true), { ratio: 0.8, even: false });
  assert.deepEqual(columnBalance([0, 1000], true), { ratio: 0, even: false });
  assert.deepEqual(columnBalance([1429, 2583], false), { ratio: null, even: true });
  assert.deepEqual(columnBalance([0, 0], true), { ratio: null, even: true });
  assert.deepEqual(columnBalance([900], true), { ratio: null, even: true });
});

test('candidate indexes use SQLite grammar while rejecting scripts and other operations before execution', () => {
  const db = new Database(':memory:');
  try {
    db.exec("CREATE TABLE t (value TEXT); INSERT INTO t VALUES ('unchanged')");
    const sql = `-- leading comment
      CREATE /* keyword comment */ UNIQUE INDEX "quoted""index" ON t(lower(value)) WHERE value != ';'; -- trailing comment`;
    assert.equal(createCandidateIndex(db, sql), 'quoted"index');
    const indexes = () => db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'index'").all();
    const before = indexes();
    for (const rejected of [
      'DELETE FROM t', 'PRAGMA user_version = 123', "ATTACH DATABASE ':memory:' AS outside",
      'CREATE TABLE unexpected(x)', 'CREATE INDEX extra ON t(value); DELETE FROM t;',
      'CREATE INDEX extra ON t(value); CREATE INDEX another ON t(value);',
      'CREATE INDEX malformed ON', 'CREATE INDEX IF NOT EXISTS "quoted""index" ON t(value)',
    ]) {
      assert.throws(() => createCandidateIndex(db, rejected), Error, rejected);
      assert.deepEqual(indexes(), before, rejected);
      assert.deepEqual(db.prepare('SELECT value FROM t').all(), [{ value: 'unchanged' }], rejected);
    }
  } finally { db.close(); }
});

test('usage oracle rejects a believable missing event, wrong cost, and malformed result', () => {
  assertUsage({ ...usageExpected.all }, usageExpected.all);
  assert.throws(() => assertUsage({ ...usageExpected.all, total_usage_events: 999 }, usageExpected.all));
  assert.throws(() => assertUsage({ ...usageExpected.all, total_cost_usd: 0 }, usageExpected.all));
  assert.throws(() => assertUsage({}, usageExpected.all));
});

test('plan flags single out an aggregate that looks up every match', () => {
  const lookup = 'SEARCH events USING INDEX idx_events_agent_event_order (agent_type=? AND event_type=?)';
  assert.deepEqual(planFlags('SELECT COUNT(*) as c FROM events WHERE agent_type = ?', [lookup]), ['row_lookups', 'aggregate_row_lookups']);
  assert.deepEqual(planFlags('SELECT * FROM events WHERE agent_type = ? LIMIT ?', [lookup]), ['row_lookups']);
  assert.deepEqual(planFlags('SELECT COUNT(*) FROM events WHERE agent_type = ?',
    ['SEARCH events USING COVERING INDEX idx_events_agent_tool_order (agent_type=? AND tool_name=?)']), []);
  assert.deepEqual(planFlags('SELECT * FROM events ORDER BY created_at', ['SCAN events', 'USE TEMP B-TREE FOR ORDER BY']), ['full_scan', 'temp_btree']);
  for (const step of ['SCAN e USING COVERING INDEX idx_events_usage_covering', 'SEARCH events USING INTEGER PRIMARY KEY (rowid=?)',
    'SCAN messages_fts VIRTUAL TABLE INDEX 0:M2', 'SCAN CONSTANT ROW']) {
    assert.deepEqual(planFlags('SELECT SUM(x) FROM t', [step]), [], step);
  }
});

test('discovery rejects unsupported scenarios', () => {
  assert.equal(scenarioById('usage').fixture, 'usage-1000-v1');
  assert.equal(scenarioById('antigravity-live').fixture, 'antigravity-live-v1');
  assert.equal(scenarioById('harness-drift').fixture, 'harness-drift-v1');
  assert.throws(() => scenarioById('all'));
});

describe('verification probes', () => {
  const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'verification-probe-test-'));

  test('the read-only opener refuses writes', () => {
    const dir = temp();
    try {
      const file = path.join(dir, 'probe.db');
      const setup = new Database(file);
      setup.exec('CREATE TABLE t (x INTEGER); INSERT INTO t VALUES (1)');
      setup.close();
      const db = openReadOnly(file);
      assert.equal(db.readonly, true);
      assert.equal(db.pragma('query_only', { simple: true }), 1);
      assert.throws(() => db.prepare('INSERT INTO t VALUES (2)').run(), /readonly|query_only/i);
      assert.equal((db.prepare('SELECT COUNT(*) AS n FROM t').get() as { n: number }).n, 1);
      db.close();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('the installed database is found through npm, pnpm and pnpm 11 amon shims', () => {
    const dir = temp();
    const pathBefore = process.env.PATH;
    try {
      const checkout = path.join(dir, 'checkout');
      fs.mkdirSync(path.join(checkout, 'dist'), { recursive: true });
      fs.mkdirSync(path.join(checkout, 'data'));
      fs.writeFileSync(path.join(checkout, 'dist', 'cli.js'), '', { mode: 0o755 });
      fs.writeFileSync(path.join(checkout, 'data', 'agentmonitor.db'), '');
      const store = fs.realpathSync(path.join(checkout, 'data', 'agentmonitor.db'));
      const global = path.join(dir, 'pnpm', 'global', 'v11', 'abc', 'node_modules');
      fs.mkdirSync(global, { recursive: true });
      fs.symlinkSync(checkout, path.join(global, 'agentmonitor'));
      const shims: Record<string, (bin: string) => void> = {
        npm: bin => fs.symlinkSync(path.join(checkout, 'dist', 'cli.js'), path.join(bin, 'amon')),
        pnpm: bin => fs.writeFileSync(path.join(bin, 'amon'),
          `#!/bin/sh\nexec node "$basedir/${path.relative(bin, checkout)}/dist/cli.js" "$@"\n`, { mode: 0o755 }),
        pnpm11: bin => fs.writeFileSync(path.join(bin, 'amon'), [
          '#!/bin/sh',
          'exec node  "$basedir_abs/../global/v11/abc/node_modules/agentmonitor/dist/cli.js" "$@"',
          `# cmd-shim-target=${path.join(global, 'agentmonitor', 'dist', 'cli.js')}`,
        ].join('\n') + '\n', { mode: 0o755 }),
      };
      for (const [kind, install] of Object.entries(shims)) {
        const bin = path.join(dir, 'pnpm', `bin-${kind}`);
        fs.mkdirSync(bin);
        install(bin);
        process.env.PATH = `${bin}${path.delimiter}/usr/bin${path.delimiter}/bin`;
        assert.equal(installedDatabase().path, store, `${kind} shim`);
      }
    } finally {
      process.env.PATH = pathBefore;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('resync writes only to a scratch database or a snapshot made by the CLI', () => {
    const evidence = temp();
    const outside = temp();
    const snapshot = fs.mkdtempSync(path.join(os.tmpdir(), snapshotPrefix));
    try {
      const resync = probeById('resync');
      const scratch = resolveTarget(resync, {}, evidence)!;
      assert.equal(scratch.kind, 'scratch');
      assert.equal(path.dirname(scratch.path), evidence);

      const other = path.join(outside, 'agentmonitor.db');
      fs.writeFileSync(other, '');
      assert.throws(() => resolveTarget(resync, { db: other }, evidence), /must be a snapshot/);

      const copy = path.join(snapshot, 'agentmonitor.db');
      fs.writeFileSync(copy, '');
      assert.equal(resolveTarget(resync, { db: copy }, evidence)!.kind, 'snapshot');
    } finally {
      for (const dir of [evidence, outside, snapshot]) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('plans runs only on a snapshot made by the CLI', () => {
    const evidence = temp();
    const snapshot = fs.mkdtempSync(path.join(os.tmpdir(), snapshotPrefix));
    try {
      const plans = probeById('plans');
      assert.throws(() => resolveTarget(plans, {}, evidence), /must be a snapshot/);
      const other = path.join(evidence, 'agentmonitor.db');
      fs.writeFileSync(other, '');
      assert.throws(() => resolveTarget(plans, { db: other }, evidence), /must be a snapshot/);
      const copy = path.join(snapshot, 'agentmonitor.db');
      fs.writeFileSync(copy, '');
      assert.equal(resolveTarget(plans, { db: copy }, evidence)!.kind, 'snapshot');
    } finally {
      for (const dir of [evidence, snapshot]) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('plans needs exactly one index option', () => {
    const invoke = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'scripts/verify/cli.ts', 'probe', ...args, '--json'], { encoding: 'utf8' });
    for (const args of [['plans', '--db', 'x'], ['plans', '--db', 'x', '--index', 'a', '--index-sql', 'CREATE INDEX b ON t(c)'], ['health', '--index', 'a']]) {
      const result = invoke(...args);
      assert.equal(result.status, 2, result.stderr);
      assert.match(JSON.parse(result.stdout).error, /index/);
    }
  });

  test('read probes label an explicit database and reject a missing one', () => {
    const dir = temp();
    try {
      const file = path.join(dir, 'other.db');
      fs.writeFileSync(file, '');
      const target = resolveTarget(probeById('monitor-stats'), { db: file }, dir)!;
      assert.deepEqual([target.kind, target.path], ['explicit', fs.realpathSync(file)]);
      assert.throws(() => resolveTarget(probeById('ingestion'), { db: path.join(dir, 'missing.db') }, dir), /does not exist/);
      assert.throws(() => probeById('all'), /Unknown probe/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
