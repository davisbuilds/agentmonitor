import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import Database from 'better-sqlite3';

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-cli-readonly-'));
const dbPath = path.join(fixture, 'agentmonitor.db');
const claudeDir = path.join(fixture, 'claude');
const codexDir = path.join(fixture, 'codex');
const antigravityDir = path.join(fixture, 'antigravity');
const benchmark = path.join(fixture, 'results.jsonl');
const names = path.join(fixture, 'names.json');
const excluded = path.join(fixture, 'excluded');
const cliEntrypoint = process.env.AGENTMONITOR_TEST_CLI_ENTRYPOINT?.trim() || 'src/cli.ts';
process.env.AGENTMONITOR_DB_PATH = dbPath;

const { getDb, closeDb, openReadOnlyDb } = await import('../src/db/connection.js');
const { initSchema } = await import('../src/db/schema.js');
const { resolveDbPath } = await import('../src/db-path.js');

function invokeCli(args: string[], target = dbPath) {
  const loader = cliEntrypoint.endsWith('.ts') ? ['--import', 'tsx'] : [];
  return spawnSync(process.execPath, [...loader, cliEntrypoint, '--db-path', target, ...args, '--json'], {
    env: {
      ...process.env,
      AGENTMONITOR_CLAUDE_DIR: claudeDir,
      CODEX_HOME: codexDir,
      AGENTMONITOR_ANTIGRAVITY_DIR: antigravityDir,
      AGENTMONITOR_GIT_EXCLUDE_DIRS: excluded,
    },
    encoding: 'utf8',
    timeout: 5_000,
  });
}

function runCli(args: string[], target = dbPath) {
  const result = invokeCli(args, target);
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.doesNotMatch(result.stderr, /SQLITE_BUSY|database is locked/i);
  return { report: JSON.parse(result.stdout), stderr: result.stderr };
}

function dbSnapshot() {
  return [dbPath, dbPath + '-wal'].map(file => ({
    mtime: fs.statSync(file, { bigint: true }).mtimeNs,
    bytes: fs.readFileSync(file),
  }));
}

before(() => {
  const claudeProject = path.join(claudeDir, 'projects', '-tmp-readonly');
  const codexSessions = path.join(codexDir, 'sessions', '2026', '11', '01');
  fs.mkdirSync(claudeProject, { recursive: true });
  fs.mkdirSync(codexSessions, { recursive: true });
  fs.mkdirSync(antigravityDir);
  const at = '2026-11-01T10:00:00Z';
  fs.writeFileSync(path.join(claudeProject, 'claude-preview.jsonl'), [
    { type: 'assistant', timestamp: at, sessionId: 'claude-preview', message: {
      id: 'msg-preview', model: 'claude-sonnet-5', content: [{ type: 'text', text: 'hello' }],
      usage: { input_tokens: 1000, output_tokens: 10 },
    } },
    { type: 'cost-state', sessionId: 'claude-preview', totalCostUSD: 4, startTime: Date.parse('2026-11-01T00:00:00Z') },
  ].map(line => JSON.stringify(line)).join('\n'));
  const codexId = '019f2222-0000-7000-8000-000000000001';
  const usage = { input_tokens: 1000, cached_input_tokens: 500, output_tokens: 50 };
  fs.writeFileSync(path.join(codexSessions, `rollout-2026-11-01T10-00-00-${codexId}.jsonl`), [
    { type: 'session_meta', timestamp: at, payload: { id: codexId, cwd: '/tmp/readonly', source: 'cli' } },
    { type: 'turn_context', timestamp: at, payload: { model: 'gpt-5.6-terra' } },
    { type: 'token_usage_record', timestamp: at, payload: {
      thread_id: codexId, response_id: 'resp-preview', usage, thread_token_usage: usage,
    } },
  ].map(line => JSON.stringify(line)).join('\n'));
  fs.writeFileSync(benchmark, JSON.stringify({ run_id: 'bench-preview', harness: 'fixture', model: 'claude-sonnet-5', cost_usd: 1 }));
  fs.writeFileSync(names, JSON.stringify({ old: 'new' }));

  const db = getDb();
  initSchema(db);
  const insert = db.prepare(`
    INSERT INTO events (event_id, session_id, agent_type, event_type, source, model, tokens_in, cost_usd, project, client_timestamp)
    VALUES (?, ?, ?, 'llm_response', 'import', ?, 1000000, ?, 'old', ?)
  `);
  insert.run('import-cc-preview', 'claude-preview', 'claude_code', 'claude-sonnet-5', null, at);
  insert.run('import-cdx-preview', codexId, 'codex', 'gpt-5.6-terra', 0.01, at);
  db.pragma('user_version = 30');
  db.exec('DROP INDEX idx_events_cost_pending');
  assert.equal(db.pragma('journal_mode', { simple: true }), 'wal');
});

after(() => {
  closeDb();
  fs.rmSync(fixture, { recursive: true, force: true });
});

test('getDb rejects a read-only request when its singleton is writable', () => {
  assert.equal(getDb().readonly, false);
  assert.throws(() => getDb({ readonly: true }), /mode|read.only/i);
});

test('initSchema refuses a read-only handle even when its schema is current', () => {
  const current = new Database(path.join(fixture, 'current.db'));
  try {
    initSchema(current);
    const reader = new Database(current.name, { readonly: true, fileMustExist: true });
    try {
      assert.throws(() => initSchema(reader), /read.only/i);
    } finally {
      reader.close();
    }
  } finally {
    current.close();
  }
});

test('import benchmark --dry-run works before the database directory exists', () => {
  const parent = path.join(fixture, 'pre-db');
  const { report } = runCli(['import', 'benchmark', benchmark, '--dry-run'], path.join(parent, 'absent.db'));
  assert.equal(report.events_imported, 1);
  assert.equal(fs.existsSync(parent), false);
});

for (const args of [
  ['import', '--dry-run'],
  ['import', 'benchmark', benchmark, '--dry-run'],
  ['sync', 'sessions', '--dry-run'],
  ['costs', 'repair-claude-usage'],
  ['costs', 'repair-antigravity-usage'],
  ['costs', 'repair-codex-usage'],
  ['sessions', 'repair-projects'],
  ['sessions', 'repair-projects', '--names', names],
  ['costs', 'recalc', '--dry-run'],
  ['costs', 'recalc', '--missing-only', '--dry-run'],
  ['costs', 'check-sessions'],
  ['costs', 'check-claude-sessions'],
  ['costs', 'check-claude-sessions', '--transcripts'],
  ['warehouse', 'publish', '--dry-run'],
  ['database', 'storage'],
  ['database', 'storage', '--detailed'],
  ['database', 'prune-live-bloat'],
  ['database', 'scrub-otel-metadata'],
  ['database', 'prune-codex-fragments'],
  ['database', 'prune-git-cache'],
]) {
  test(`${args.filter(arg => !arg.startsWith(fixture)).join(' ')} succeeds beside a WAL writer without database writes`, () => {
    const writer = getDb();
    writer.exec('BEGIN IMMEDIATE');
    try {
      writer.prepare('UPDATE events SET cost_usd = 99 WHERE event_id = ?').run('import-cc-preview');
      const before = dbSnapshot();
      const control = new Database(dbPath, { timeout: 0, fileMustExist: true });
      try {
        assert.throws(() => control.exec('BEGIN IMMEDIATE'), { code: 'SQLITE_BUSY' });
      } finally {
        control.close();
      }
      const { report } = runCli(args);
      if (args[0] === 'import' && args[1] === '--dry-run') {
        assert.equal(report.total_files, 2);
        assert.ok(report.events_found > 0);
      }
      if (args[1] === 'repair-codex-usage') {
        assert.equal(report.files_scanned, 1);
        assert.equal(report.sessions_changed, 1);
      }
      if (args[1] === 'check-sessions') {
        assert.equal(report.sources.codex.checked, 1);
      }
      if (args[1] === 'storage') {
        if (args.includes('--detailed')) {
          assert.ok(report.table_pages > 0);
          assert.ok(report.index_pages > 0);
          assert.equal(report.bloat.empty_turns.rows, 0);
        } else {
          assert.equal(report.bloat, undefined);
        }
      }
      if (args[1] === 'prune-live-bloat' || args[1] === 'scrub-otel-metadata') {
        assert.equal(report.applied, false);
        assert.equal(report.rows, 0);
        assert.match(report.digest, /^[a-f0-9]{64}$/);
      }
      assert.deepEqual(dbSnapshot(), before);
      assert.equal(writer.pragma('user_version', { simple: true }), 30);
    } finally {
      writer.exec('ROLLBACK');
    }
  });
}

test('maintenance CLI rejects invalid apply and category flags before opening the database', () => {
  const missing = path.join(fixture, 'invalid-arguments.db');
  for (const [args, message] of [
    [['prune-live-bloat', '--apply'], /preview first/],
    [['scrub-otel-metadata', '--expect-digest', 'a'.repeat(64)], /preview first/],
    [['scrub-otel-metadata', '--apply', '--expect-digest', 'invalid'], /64-character sha256/],
    [['prune-live-bloat', '--category', 'empty-turns,unknown'], /unknown.*category/i],
  ] as const) {
    const result = invokeCli(['database', ...args], missing);
    assert.equal(result.status, 2, result.error?.message ?? result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, message);
    assert.equal(fs.existsSync(missing), false);
  }
});

test('warehouse publish --dry-run reports pending summaries without backfilling them', () => {
  const db = getDb();
  const summaryCount = db.prepare('SELECT count(*) FROM session_trace_summary').pluck();
  assert.equal(summaryCount.get(), 0);
  const before = dbSnapshot();
  const { report, stderr } = runCli(['warehouse', 'publish', '--dry-run']);
  assert.equal(report.rows_planned, 0);
  assert.match(stderr, /trace summary backfill.*pending/i);
  assert.equal(summaryCount.get(), 0);
  assert.deepEqual(dbSnapshot(), before);
});

test('a Codex fragment prune preview cannot create a missing database', () => {
  const missing = path.join(fixture, 'missing.db');
  assert.throws(() => runCli(['database', 'prune-codex-fragments'], missing));
  assert.equal(fs.existsSync(missing), false);
});

test('dedicated read-only handles are independent, fail closed, and require an existing test store', () => {
  const writer = getDb();
  const reader = openReadOnlyDb(dbPath);
  try {
    const another = openReadOnlyDb(dbPath);
    try {
      assert.notEqual(reader, writer);
      assert.notEqual(reader, another);
      assert.equal(reader.readonly, true);
      assert.equal(reader.pragma('query_only', { simple: true }), 1);
      assert.equal(reader.pragma('busy_timeout', { simple: true }), 30_000);
      assert.equal(reader.prepare('SELECT COUNT(*) FROM events').pluck().get(), 2);
      assert.throws(() => reader.exec('CREATE TABLE forbidden (id INTEGER)'), { code: 'SQLITE_READONLY' });
    } finally {
      another.close();
    }
  } finally {
    reader.close();
  }
  assert.equal(writer.open, true);

  const missing = path.join(fixture, 'missing-reader.db');
  assert.throws(() => openReadOnlyDb(missing), { code: 'SQLITE_CANTOPEN' });
  assert.equal(fs.existsSync(missing), false);
  assert.throws(() => openReadOnlyDb(resolveDbPath({})), /Refusing to open the install database/);
});

test('a read-only singleton never aliases a writable request', () => {
  closeDb();
  const reader = getDb({ readonly: true });
  try {
    assert.equal(reader.readonly, true);
    assert.equal(getDb({ readonly: true }), reader);
    assert.throws(() => getDb(), /mode|read.only/i);
  } finally {
    closeDb();
  }
  assert.equal(getDb().readonly, false);
});
