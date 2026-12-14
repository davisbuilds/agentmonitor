import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, mock } from 'node:test';

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-cli-import-ownership-'));
const dbPath = path.join(fixture, 'agentmonitor.db');
const claudeDir = path.join(fixture, 'claude');
const codexDir = path.join(fixture, 'codex');
const antigravityDir = path.join(fixture, 'antigravity');
const cliEntrypoint = process.env.AGENTMONITOR_TEST_CLI_ENTRYPOINT?.trim() || 'src/cli.ts';
process.env.AGENTMONITOR_DB_PATH = dbPath;

const { getDb, closeDb } = await import('../src/db/connection.js');
const { initSchema } = await import('../src/db/schema.js');
const { writeRollbackCopy } = await import('../src/db/backup.js');
const { acquireRuntimeOwnership, readRuntimeOwner } = await import('../src/runtime-ownership.js');
const { runImportAsync } = await import('../src/import/index.js');
const { codexHarnessAdapter } = await import('../src/harnesses/codex.js');
const { syncSessionFileDetailed, syncCodexSessionFileDetailed } = await import('../src/watcher/index.js');

const claudeProject = path.join(claudeDir, 'projects', '-tmp-ownership-test');
const codexSessions = path.join(codexDir, 'sessions', '2026', '11', '01');
const claudeFile = path.join(claudeProject, 'claude-owned.jsonl');
const codexId = '019f3333-0000-7000-8000-000000000001';
const codexFile = path.join(codexSessions, `rollout-2026-11-01T10-00-00-${codexId}.jsonl`);

function invokeCli(args: string[], target = dbPath) {
  const loader = cliEntrypoint.endsWith('.ts') ? ['--import', 'tsx'] : [];
  return spawnSync(process.execPath, [...loader, cliEntrypoint, '--db-path', target, ...args], {
    env: {
      ...process.env,
      AGENTMONITOR_CLAUDE_DIR: claudeDir,
      CODEX_HOME: codexDir,
      AGENTMONITOR_ANTIGRAVITY_DIR: antigravityDir,
    },
    encoding: 'utf8',
    timeout: 15_000,
  });
}

function resetStore(): void {
  const db = getDb();
  assert.equal(fs.realpathSync.native(db.name), fs.realpathSync.native(dbPath));
  db.exec('DELETE FROM events; DELETE FROM sessions; DELETE FROM import_state; DELETE FROM watched_files; DELETE FROM browsing_sessions;');
}

before(() => {
  fs.mkdirSync(claudeProject, { recursive: true });
  fs.mkdirSync(codexSessions, { recursive: true });
  fs.mkdirSync(antigravityDir, { recursive: true });

  const at = '2026-11-01T10:00:00.000Z';
  fs.writeFileSync(
    claudeFile,
    `${JSON.stringify({
      type: 'assistant',
      timestamp: at,
      sessionId: 'claude-owned',
      uuid: 'claude-owned-u1',
      cwd: '/tmp/ownership-test',
      message: {
        id: 'msg-owned-1',
        model: 'claude-sonnet-4-5-20250929',
        content: [{ type: 'text', text: 'hello' }],
        usage: { input_tokens: 500, output_tokens: 25 },
      },
    })}\n`,
  );

  const usage = { input_tokens: 400, cached_input_tokens: 100, output_tokens: 20 };
  fs.writeFileSync(
    codexFile,
    [
      { type: 'session_meta', timestamp: at, payload: { id: codexId, cwd: '/tmp/ownership-test', source: 'cli' } },
      { type: 'turn_context', timestamp: at, payload: { model: 'gpt-5.2' } },
      { type: 'event_msg', timestamp: at, payload: { type: 'user_message', message: 'hello' } },
      {
        type: 'token_usage_record',
        timestamp: at,
        payload: { thread_id: codexId, response_id: 'resp-owned-1', usage, thread_token_usage: usage },
      },
    ].map(line => JSON.stringify(line)).join('\n') + '\n',
  );

  const db = getDb();
  initSchema(db);
});

after(() => {
  closeDb();
  fs.rmSync(fixture, { recursive: true, force: true });
});

test('amon import refuses while a server owns the store and writes nothing', () => {
  resetStore();
  const ownership = acquireRuntimeOwnership(dbPath);
  try {
    const result = invokeCli(['import', '--source', 'all']);
    assert.notEqual(result.status, 0, 'amon import must exit non-zero while store is owned');
    assert.match(result.stderr, new RegExp(`PID ${process.pid}`));
    assert.match(result.stderr, /server.*already imports|already imports/i);

    const db = getDb();
    const eventsCount = (db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n;
    const stateCount = (db.prepare('SELECT COUNT(*) AS n FROM import_state').get() as { n: number }).n;
    assert.equal(eventsCount, 0);
    assert.equal(stateCount, 0);
  } finally {
    ownership.release();
  }
});

test('amon import --dry-run succeeds read-only beside a held runtime ownership lock', () => {
  resetStore();
  const ownership = acquireRuntimeOwnership(dbPath);
  try {
    const result = invokeCli(['import', '--source', 'all', '--dry-run', '--json']);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout) as {
      dry_run: boolean;
      total_files: number;
      events_found: number;
      events_imported: number;
    };
    assert.equal(report.dry_run, true);
    assert.equal(report.total_files, 2);
    assert.ok(report.events_found >= 2);

    const db = getDb();
    const eventsCount = (db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n;
    const stateCount = (db.prepare('SELECT COUNT(*) AS n FROM import_state').get() as { n: number }).n;
    assert.equal(eventsCount, 0);
    assert.equal(stateCount, 0);
  } finally {
    ownership.release();
  }
});

test('amon import succeeds when unowned and releases runtime ownership on exit', () => {
  resetStore();
  assert.equal(readRuntimeOwner(dbPath), null);

  const result = invokeCli(['import', '--source', 'all', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout) as {
    dry_run: boolean;
    total_files: number;
    events_imported: number;
  };
  assert.equal(report.dry_run, false);
  assert.equal(report.total_files, 2);
  assert.ok(report.events_imported >= 2);
  assert.equal(readRuntimeOwner(dbPath), null);
});

test('interval fallback keys on import_state: zero reads for current files and no watched_files shortcut', async () => {
  resetStore();
  const db = getDb();

  const warm = await runImportAsync({
    source: 'all',
    claudeDir,
    codexDir,
    antigravityDir,
    coordinateWithWatcher: true,
  }, db);
  assert.equal(warm.totalFiles, 2);
  assert.ok(warm.totalEventsImported >= 2);

  const trackedPaths = new Set([path.resolve(claudeFile), path.resolve(codexFile)]);
  const originalReadFileSync = fs.readFileSync.bind(fs);
  let transcriptReads = 0;
  const readSpy = mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
    const target = args[0];
    if (typeof target === 'string' && trackedPaths.has(path.resolve(target))) {
      transcriptReads += 1;
    }
    return originalReadFileSync(...args);
  });

  try {
    const rerun = await runImportAsync({
      source: 'all',
      claudeDir,
      codexDir,
      antigravityDir,
      coordinateWithWatcher: true,
    }, db);
    assert.equal(rerun.skippedFiles, 2);
    assert.equal(transcriptReads, 0, 'warmed interval run must not read current transcripts');
  } finally {
    readSpy.mock.restore();
  }

  syncSessionFileDetailed(db, claudeFile);
  syncCodexSessionFileDetailed(db, codexFile);
  assert.equal(fs.realpathSync.native(db.name), fs.realpathSync.native(dbPath));
  db.exec('DELETE FROM events; DELETE FROM import_state;');

  const recovered = await runImportAsync({
    source: 'all',
    claudeDir,
    codexDir,
    antigravityDir,
    coordinateWithWatcher: true,
  }, db);
  assert.equal(recovered.skippedFiles, 0);
  assert.ok(recovered.totalEventsImported >= 2, 'interval fallback must import when import_state is stale even if watched_files is current');
});

test('amon import preserves an existing rollback copy when watcher parser upgrade already ran', () => {
  resetStore();
  const db = getDb();
  const resolvedCodexFile = path.resolve(codexFile);
  db.prepare(
    "INSERT INTO watched_files (file_path, file_hash, status, parser_version) VALUES (?, 'w-hash', 'parsed', ?)",
  ).run(resolvedCodexFile, codexHarnessAdapter.watcherParserVersion - 1);
  db.prepare(
    "INSERT INTO import_state (file_path, file_hash, file_size, source, events_imported, parser_version) VALUES (?, 'i-hash', 100, 'codex', 1, ?)",
  ).run(resolvedCodexFile, codexHarnessAdapter.importParserVersion - 1);

  const rollbackPath = path.join(path.dirname(dbPath), 'backups', 'rollback.db');
  writeRollbackCopy(db);
  db.prepare('UPDATE watched_files SET parser_version = ? WHERE file_path = ?')
    .run(codexHarnessAdapter.watcherParserVersion, resolvedCodexFile);
  const preUpgrade = fs.readFileSync(rollbackPath);
  try {
    const result = invokeCli(['import', '--source', 'codex', '--json']);
    assert.equal(result.status, 0, result.stderr);
    const state = db.prepare('SELECT parser_version FROM import_state WHERE file_path = ?')
      .get(resolvedCodexFile) as { parser_version: number } | undefined;
    assert.equal(state?.parser_version, codexHarnessAdapter.importParserVersion);
    assert.deepEqual(fs.readFileSync(rollbackPath), preUpgrade);
  } finally {
    fs.rmSync(rollbackPath, { force: true });
  }
});
