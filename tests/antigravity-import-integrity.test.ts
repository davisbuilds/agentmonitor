import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import test, { after, before, beforeEach } from 'node:test';
import Database from 'better-sqlite3';
import type { SyncSessionOutcome } from '../src/watcher/index.js';

const tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-agr-integrity-')));
const dbPath = path.join(tempDir, 'singleton.db');
const claudeDir = path.join(tempDir, 'claude');
const codexHome = path.join(tempDir, 'codex');
process.env.AGENTMONITOR_DB_PATH = dbPath;
process.env.AGENTMONITOR_CLAUDE_DIR = claudeDir;
process.env.CODEX_HOME = codexHome;
process.env.AGENTMONITOR_PROJECTS_DIR = path.join(tempDir, 'projects');
process.env.AGENTMONITOR_SESSION_TIMEOUT = '5';

fs.mkdirSync(path.join(claudeDir, 'projects'), { recursive: true });
fs.mkdirSync(path.join(codexHome, 'sessions'), { recursive: true });

const { closeDb, getDb } = await import('../src/db/connection.js');
const { initSchema } = await import('../src/db/schema.js');
const { antigravityHarnessAdapter } = await import('../src/harnesses/antigravity.js');
const { antigravitySnapshotToEvents, ingestAntigravitySnapshot } = await import('../src/import/antigravity.js');
const { readAntigravityConversationSnapshot } = await import('../src/import/antigravity/snapshot.js');
const { broadcaster } = await import('../src/sse/emitter.js');
const {
  syncAllAntigravityFiles,
  syncAllAntigravityFilesAsync,
  syncAntigravitySessionFileDetailed,
} = await import('../src/watcher/index.js');
const { ImportScheduler } = await import('../src/watcher/import-scheduler.js');
const { startWatcher, stopWatcher, syncWatchedFileNow } = await import('../src/watcher/service.js');
const { main: cliMain } = await import('../src/cli.js');

function varint(n: number): number[] {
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
const tag = (f: number, w: number) => varint((f << 3) | w);
const vField = (f: number, n: number) => [...tag(f, 0), ...varint(n)];
const lField = (f: number, b: number[]) => [...tag(f, 2), ...varint(b.length), ...b];
const sField = (f: number, s: string) => lField(f, [...Buffer.from(s, 'utf-8')]);
const buf = (a: number[]) => Buffer.from(a);

function stepBlob(type: number, oneof: number, payload: number[] = [...vField(1, 1)]): Buffer {
  return buf([...vField(1, type), ...vField(4, 3), ...lField(5, [...vField(1, 1)]), ...lField(oneof, payload)]);
}

function stepMetaBlob(secs: number): Buffer {
  return buf(lField(1, [...vField(1, secs)]));
}

function genMetaBlob(opts: { model: string; input: number; output: number; messageId: string; createdSecs: number }): Buffer {
  const u: number[] = [
    ...vField(1, 1531),
    ...vField(2, opts.input),
    ...vField(3, opts.output),
    ...sField(7, opts.messageId),
  ];
  const gm: number[] = [
    ...sField(19, opts.model),
    ...lField(4, u),
    ...lField(9, lField(4, [...vField(1, opts.createdSecs)])),
  ];
  return buf(lField(1, gm));
}

function writeConversationDb(
  agrDir: string,
  sessionId: string,
  options: { empty?: boolean; tsSecs?: number; inputTokens?: number } = {},
): string {
  const filePath = path.join(agrDir, 'conversations', `${sessionId}.db`);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const convDb = new Database(filePath);
  try {
    convDb.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB, metadata BLOB);');
    convDb.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB);');
    if (!options.empty) {
      const ts = options.tsSecs ?? Math.floor(Date.now() / 1000) - 10;
      convDb.prepare('INSERT INTO steps(idx, step_type, status, step_payload, metadata) VALUES (?, ?, ?, ?, ?)')
        .run(0, 14, 3, stepBlob(14, 19), stepMetaBlob(ts));
      convDb.prepare('INSERT INTO gen_metadata(idx, data) VALUES (?, ?)')
        .run(0, genMetaBlob({
          model: 'gemini-4-neon',
          input: options.inputTokens ?? 1500,
          output: 200,
          messageId: `msg-${sessionId}`,
          createdSecs: ts + 1,
        }));
    }
  } finally {
    convDb.close();
  }
  return filePath;
}

class CaptureStream extends Writable {
  output = '';
  override _write(chunk: Buffer | string, _enc: BufferEncoding, cb: (err?: Error | null) => void): void {
    this.output += chunk.toString();
    cb();
  }
}

const extraHandles: Database.Database[] = [];

before(() => {
  initSchema(getDb());
});

beforeEach(async () => {
  broadcaster.closeAllClients();
  await stopWatcher();
  const db = getDb();
  assert.equal(fs.realpathSync(db.name), dbPath);
  db.exec(`
    DELETE FROM events;
    DELETE FROM sessions;
    DELETE FROM agents;
    DELETE FROM import_state;
    DELETE FROM watched_files;
    DELETE FROM browsing_sessions;
    DELETE FROM messages;
    DELETE FROM tool_calls;
    DELETE FROM session_turns;
    DELETE FROM session_items;
    DELETE FROM session_trace_summary;
  `);
});

after(async () => {
  broadcaster.closeAllClients();
  await stopWatcher();
  for (const handle of extraHandles) {
    if (handle.open) handle.close();
  }
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('ingestAntigravitySnapshot writes only into the caller db handle and rolls back atomically on transaction failure', () => {
  const agrDir = path.join(tempDir, 'isolated-db-case');
  const sessionId = 'agr-isolated-001';
  const convPath = writeConversationDb(agrDir, sessionId);
  const snapshot = readAntigravityConversationSnapshot(convPath, {
    includeTranscript: false,
    includeSummary: true,
    throwOnError: true,
  });

  const isolatedPath = path.join(tempDir, 'isolated-target.db');
  const isolatedDb = new Database(isolatedPath);
  extraHandles.push(isolatedDb);
  initSchema(isolatedDb);

  const result = ingestAntigravitySnapshot(isolatedDb, snapshot, {
    importStateHash: 'isolated-hash-1',
    parserVersion: antigravityHarnessAdapter.importParserVersion,
  });

  assert.equal(result.eventsImported, 3);
  assert.equal(
    (isolatedDb.prepare('SELECT COUNT(*) AS n FROM events WHERE session_id = ?').get(sessionId) as { n: number }).n,
    3,
  );
  assert.equal(
    (isolatedDb.prepare('SELECT COUNT(*) AS n FROM sessions WHERE id = ?').get(sessionId) as { n: number }).n,
    1,
  );
  assert.equal(
    (getDb().prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n,
    0,
    'singleton DB must receive zero rows when caller passed an isolated handle',
  );
  assert.equal(
    (getDb().prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n,
    0,
  );

  const rollbackDb = new Database(path.join(tempDir, 'isolated-rollback.db'));
  extraHandles.push(rollbackDb);
  initSchema(rollbackDb);
  rollbackDb.exec(`
    CREATE TRIGGER abort_import_state BEFORE INSERT ON import_state
    BEGIN SELECT RAISE(ABORT, 'injected import_state failure'); END;
  `);
  assert.throws(
    () => ingestAntigravitySnapshot(rollbackDb, snapshot, {
      importStateHash: 'rollback-hash-1',
      parserVersion: antigravityHarnessAdapter.importParserVersion,
    }),
    /injected import_state failure/,
  );
  assert.equal(
    (rollbackDb.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n,
    0,
    'inserted events must roll back with the caller transaction',
  );
});

test('syncAntigravitySessionFileDetailed and amon sync sessions are browse-only unless importParserVersion is requested', async () => {
  const agrDir = path.join(tempDir, 'browse-only-case');
  const sessionId = 'agr-browse-only-001';
  const convPath = writeConversationDb(agrDir, sessionId);
  const db = getDb();

  const direct = syncAntigravitySessionFileDetailed(db, convPath);
  assert.equal(direct.result, 'parsed');
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM browsing_sessions WHERE id = ?').get(sessionId) as { n: number }).n, 1);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n, 0);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM import_state').get() as { n: number }).n, 0);

  db.exec('DELETE FROM browsing_sessions; DELETE FROM watched_files; DELETE FROM messages; DELETE FROM session_turns; DELETE FROM session_items;');
  closeDb();

  for (const args of [
    ['sync', 'sessions', '--source', 'antigravity', '--antigravity-dir', agrDir, '--json'],
    ['sync', 'sessions', '--source', 'all', '--force', '--claude-dir', claudeDir, '--codex-home', codexHome, '--antigravity-dir', agrDir, '--json'],
  ]) {
    const stdout = new CaptureStream();
    const stderr = new CaptureStream();
    const res = await cliMain(['node', 'amon', ...args], { stdout, stderr });
    assert.equal(res.exitCode, 0, stderr.output);
    const checkDb = getDb();
    assert.equal((checkDb.prepare('SELECT COUNT(*) AS n FROM browsing_sessions WHERE id = ?').get(sessionId) as { n: number }).n, 1);
    assert.equal((checkDb.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n, 0);
    assert.equal((checkDb.prepare('SELECT COUNT(*) AS n FROM import_state').get() as { n: number }).n, 0);
    closeDb();
  }
});

test('startWatcher respects noImport and AGENTMONITOR_AUTO_IMPORT_MINUTES=0 for Antigravity', async () => {
  const agrDir = path.join(tempDir, 'no-import-watcher');
  const sessionId = 'agr-no-import-001';
  writeConversationDb(agrDir, sessionId);

  await startWatcher({ claudeDir, codexHome, antigravityDir: agrDir }, { noImport: true });
  await stopWatcher();

  const db = getDb();
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM browsing_sessions WHERE id = ?').get(sessionId) as { n: number }).n, 1);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n, 0);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM import_state').get() as { n: number }).n, 0);

  const subDbPath = path.join(tempDir, 'auto-import-zero.db');
  const marker = '__COUNTS__:';
  const probeScript = `
    import { initSchema } from './src/db/schema.js';
    import { getDb, closeDb } from './src/db/connection.js';
    import { startWatcher, stopWatcher } from './src/watcher/service.js';
    initSchema(getDb());
    await startWatcher({
      claudeDir: process.env.TEST_CLAUDE_DIR,
      codexHome: process.env.TEST_CODEX_HOME,
      antigravityDir: process.env.TEST_AGR_DIR,
    });
    await stopWatcher();
    const db = getDb();
    const counts = {
      browsing: db.prepare('SELECT COUNT(*) AS n FROM browsing_sessions').get().n,
      events: db.prepare('SELECT COUNT(*) AS n FROM events').get().n,
      importState: db.prepare('SELECT COUNT(*) AS n FROM import_state').get().n,
    };
    closeDb();
    process.stdout.write('${marker}' + JSON.stringify(counts) + '\\n');
  `;
  const raw = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', probeScript], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      AGENTMONITOR_DB_PATH: subDbPath,
      AGENTMONITOR_AUTO_IMPORT_MINUTES: '0',
      TEST_CLAUDE_DIR: claudeDir,
      TEST_CODEX_HOME: codexHome,
      TEST_AGR_DIR: agrDir,
    },
    encoding: 'utf8',
    timeout: 15_000,
  });
  const line = raw.split('\n').find(entry => entry.startsWith(marker));
  assert.ok(line, `missing marker line in output: ${raw}`);
  assert.deepEqual(JSON.parse(line.slice(marker.length)), { browsing: 1, events: 0, importState: 0 });

  await startWatcher({ claudeDir, codexHome, antigravityDir: agrDir });
  await stopWatcher();
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM events WHERE session_id = ?').get(sessionId) as { n: number }).n, 3);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM import_state').get() as { n: number }).n, 1);
});

test('syncWatchedFileNow broadcasts ingestedEvents over SSE when watcherUpToDate && !importUpToDate', () => {
  const agrDir = path.join(tempDir, 'sse-import-catchup');
  const sessionId = 'agr-sse-catchup-001';
  const convPath = writeConversationDb(agrDir, sessionId, { tsSecs: Math.floor(Date.now() / 1000) - 5 });
  const db = getDb();

  const browseOutcome = syncAntigravitySessionFileDetailed(db, convPath, {
    parserVersion: antigravityHarnessAdapter.watcherParserVersion,
  });
  assert.equal(browseOutcome.result, 'parsed');
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n, 0);

  const chunks: string[] = [];
  const fakeRes = {
    writableEnded: false,
    destroyed: false,
    writeHead: () => fakeRes,
    write: (chunk: string) => {
      chunks.push(chunk);
      return true;
    },
    on: () => fakeRes,
    off: () => fakeRes,
    once: () => fakeRes,
    end: () => {},
  };
  broadcaster.addClient(fakeRes as unknown as Parameters<typeof broadcaster.addClient>[0]);

  const scheduler = new ImportScheduler({ windowMs: 30_000, enabled: true });
  try {
    const catchup = syncWatchedFileNow(antigravityHarnessAdapter, convPath, db, { importScheduler: scheduler });
    assert.equal(catchup.result, 'skipped');
    assert.equal(catchup.sessionStatus, 'active');
    assert.ok((catchup.ingestedEvents?.length ?? 0) > 0);
    const joined = chunks.join('');
    assert.ok(joined.includes('"type":"event"') && joined.includes(sessionId), 'SSE event must broadcast even when watcher was already up to date');
  } finally {
    scheduler.stop();
    broadcaster.closeAllClients();
  }
});

test('Antigravity sync reports importVersionMismatch in parserUpgrade, skips empty import_state, and forwards onOutcome', async () => {
  const agrDir = path.join(tempDir, 'edge-cases');
  const nonEmptyPath = writeConversationDb(agrDir, 'agr-upgrade-001');
  const emptyPath = writeConversationDb(agrDir, 'agr-empty-001', { empty: true });
  const db = getDb();

  const emptyOutcome = syncAntigravitySessionFileDetailed(db, emptyPath, {
    parserVersion: 1,
    importParserVersion: 1,
  });
  assert.equal(emptyOutcome.result, 'skipped');
  assert.equal(
    db.prepare('SELECT * FROM import_state WHERE file_path = ?').get(emptyPath),
    undefined,
    'empty skipped session must not commit import_state',
  );

  const emptySecond = syncAntigravitySessionFileDetailed(db, emptyPath, {
    parserVersion: 1,
    importParserVersion: 1,
  });
  assert.equal(emptySecond.result, 'skipped');
  assert.equal(
    db.prepare('SELECT * FROM import_state WHERE file_path = ?').get(emptyPath),
    undefined,
    'repeated sync of empty skipped session must still not commit import_state',
  );

  const initial = syncAntigravitySessionFileDetailed(db, nonEmptyPath, {
    parserVersion: 1,
    importParserVersion: 1,
  });
  assert.equal(initial.result, 'parsed');
  assert.equal(initial.parserUpgrade, false);

  const importOnlyUpgrade = syncAntigravitySessionFileDetailed(db, nonEmptyPath, {
    parserVersion: 1,
    importParserVersion: 2,
  });
  assert.equal(importOnlyUpgrade.result, 'skipped');
  assert.equal(importOnlyUpgrade.parserUpgrade, true);

  const syncSeen: Array<{ filePath: string; result: SyncSessionOutcome['result'] }> = [];
  syncAllAntigravityFiles(db, agrDir, {
    parserVersion: 1,
    importParserVersion: 2,
    onOutcome: (filePath, outcome) => syncSeen.push({ filePath, result: outcome.result }),
  });
  assert.equal(syncSeen.length, 2);

  const asyncSeen: Array<{ filePath: string; result: SyncSessionOutcome['result'] }> = [];
  await syncAllAntigravityFilesAsync(db, agrDir, {
    parserVersion: 1,
    importParserVersion: 2,
    onOutcome: (filePath, outcome) => asyncSeen.push({ filePath, result: outcome.result }),
  });
  assert.equal(asyncSeen.length, 2);
});

test('an empty conversation with an older import record is brought up to date, and an unreadable one stays pending', () => {
  const dir = path.join(tempDir, 'stale-empty');
  const db = getDb();
  const recordImport = (filePath: string) => db.prepare(`
    INSERT INTO import_state (file_path, file_hash, file_size, source, events_imported, parser_version) VALUES (?, 'old', 1, 'antigravity', 0, 1)
  `).run(filePath);
  const importVersion = (filePath: string) => db.prepare('SELECT parser_version FROM import_state WHERE file_path = ?').pluck().get(filePath);
  const sync = (filePath: string, parserVersion: number) => syncAntigravitySessionFileDetailed(db, filePath, { parserVersion, importParserVersion: 2 });

  for (const { name, watchedVersion } of [{ name: 'import-only', watchedVersion: 2 }, { name: 'both', watchedVersion: 1 }]) {
    const filePath = writeConversationDb(dir, `agr-stale-${name}`, { empty: true });
    assert.equal(syncAntigravitySessionFileDetailed(db, filePath, { parserVersion: watchedVersion }).result, 'skipped');
    recordImport(filePath);
    const upgraded = sync(filePath, 2);
    assert.deepEqual([upgraded.result, upgraded.parserUpgrade], ['skipped', true], name);
    assert.equal(importVersion(filePath), 2, name);
    assert.equal(sync(filePath, 2).parserUpgrade ?? false, false, `${name}: the next sync has nothing left to upgrade`);
  }

  const broken = path.join(dir, 'conversations', 'agr-stale-broken.db');
  fs.mkdirSync(path.dirname(broken), { recursive: true });
  fs.writeFileSync(broken, 'not a database');
  recordImport(broken);
  assert.equal(sync(broken, 2).result, 'error');
  assert.equal(importVersion(broken), 1);
});

test('antigravitySnapshotToEvents emits metadata.file_path on file-edit tool steps from argumentsJson', () => {
  const ts = 1795651200000;
  const events = antigravitySnapshotToEvents({
    sessionId: 'agr-file-path-001',
    filePath: '/tmp/agr-file-path-001.db',
    dbPresent: true,
    hasStepsTable: true,
    hasGenMetadataTable: true,
    summary: null,
    transcript: null,
    startedAtIso: new Date(ts).toISOString(),
    latestActivityIso: new Date(ts + 5000).toISOString(),
    generations: [],
    steps: [
      {
        idx: 0,
        step_type: 99,
        status: 3,
        envelope: { type: 99, status: 3, kind: 'generic', hasError: false },
        timestampMs: ts,
        toolCall: { id: 'tc-1', name: 'edit_file', argumentsJson: JSON.stringify({ Path: '/repo/src/a.ts' }) },
      },
      {
        idx: 1,
        step_type: 99,
        status: 3,
        envelope: { type: 99, status: 3, kind: 'generic', hasError: false },
        timestampMs: ts + 1000,
        toolCall: { id: 'tc-2', name: 'write_to_file', argumentsJson: JSON.stringify({ TargetFile: '/repo/src/b.ts' }) },
      },
      {
        idx: 2,
        step_type: 99,
        status: 3,
        envelope: { type: 99, status: 3, kind: 'generic', hasError: false },
        timestampMs: ts + 2000,
        toolCall: { id: 'tc-3', name: 'replace_file_content', argumentsJson: JSON.stringify({ AbsolutePath: '/repo/src/c.ts' }) },
      },
      {
        idx: 3,
        step_type: 99,
        status: 3,
        envelope: { type: 99, status: 3, kind: 'generic', hasError: false },
        timestampMs: ts + 3000,
        toolCall: { id: 'tc-4', name: 'file_change', argumentsJson: JSON.stringify({ file_path: '/repo/src/d.ts' }) },
      },
      {
        idx: 4,
        step_type: 99,
        status: 3,
        envelope: { type: 99, status: 3, kind: 'generic', hasError: false },
        timestampMs: ts + 4000,
        toolCall: { id: 'tc-5', name: 'code_action', argumentsJson: JSON.stringify({ path: '/repo/src/e.ts' }) },
      },
      {
        idx: 5,
        step_type: 99,
        status: 3,
        envelope: { type: 99, status: 3, kind: 'generic', hasError: false },
        timestampMs: ts + 5000,
        toolCall: { id: 'tc-6', name: 'read_file', argumentsJson: JSON.stringify({ Path: '/repo/src/readonly.ts' }) },
      },
    ],
  });

  const byTool = new Map(events.filter(e => e.tool_name).map(e => [e.tool_name, e]));
  assert.equal((byTool.get('edit_file')!.metadata as Record<string, unknown>).file_path, '/repo/src/a.ts');
  assert.equal((byTool.get('write_to_file')!.metadata as Record<string, unknown>).file_path, '/repo/src/b.ts');
  assert.equal((byTool.get('replace_file_content')!.metadata as Record<string, unknown>).file_path, '/repo/src/c.ts');
  assert.equal((byTool.get('file_change')!.metadata as Record<string, unknown>).file_path, '/repo/src/d.ts');
  assert.equal((byTool.get('code_action')!.metadata as Record<string, unknown>).file_path, '/repo/src/e.ts');
  assert.equal((byTool.get('read_file')!.metadata as Record<string, unknown>).file_path, undefined);
});
