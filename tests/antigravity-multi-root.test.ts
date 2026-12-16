import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, describe } from 'node:test';
import Database from 'better-sqlite3';
import type { closeDb as closeDbFn, getDb as getDbFn } from '../src/db/connection.js';
import type { runDoctor as runDoctorFn } from '../src/cli/doctor.js';
import type { antigravityHarnessAdapter as adapterVal } from '../src/harnesses/antigravity.js';
import type { resolveAntigravityDir as resolveDirFn, resolveAntigravityDirs as resolveDirsFn } from '../src/history-roots.js';
import type { discoverAntigravityLogs as discoverLogsFn } from '../src/import/antigravity.js';
import type { resetAntigravityHashCache as resetHashCacheFn } from '../src/import/antigravity/snapshot.js';
import type { runImport as runImportFn } from '../src/import/index.js';
import type { getSessionToolTiming as getToolTimingFn } from '../src/monitor/session-tool-timing.js';
import type {
  discoverAntigravitySessionFiles as discoverSessionsFn,
  findMissingSessionProjections as findMissingProjectionsFn,
  syncAllAntigravitySessions as syncAllSessionsFn,
} from '../src/watcher/index.js';
import type {
  startWatcher as startWatcherFn,
  stopWatcher as stopWatcherFn,
} from '../src/watcher/service.js';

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
const sField = (f: number, s: string) => lField(f, [...Buffer.from(s, 'utf8')]);
const buf = (a: number[]) => Buffer.from(a);

const stepBlob = (type: number, oneof: number) =>
  buf([...vField(1, type), ...vField(4, 3), ...lField(5, [...vField(1, 1)]), ...lField(oneof, [...vField(1, 1)])]);
const metaBlob = (secs: number) => buf(lField(1, [...vField(1, secs)]));
const genBlob = (model: string, input: number, output: number, secs: number, messageId: string) => {
  const usage = [...vField(1, 1), ...vField(2, input), ...vField(3, output), ...sField(7, messageId)];
  const startMeta = lField(4, [...vField(1, secs)]);
  const gm = [
    ...lField(4, usage),
    ...lField(9, startMeta),
    ...sField(19, model),
  ];
  return buf(lField(1, gm));
};

function createConversationDb(
  home: string,
  id: string,
  options: {
    stepCount?: number;
    wal?: boolean;
    checkpoint?: boolean;
    tsSecs?: number;
    inputTokens?: number;
  } = {},
): string {
  const convDir = path.join(home, 'conversations');
  fs.mkdirSync(convDir, { recursive: true });
  const dbPath = path.join(convDir, `${id}.db`);
  const ts = options.tsSecs ?? 1796200000;
  const stepCount = options.stepCount ?? 2;
  const db = new Database(dbPath);
  if (options.wal) {
    db.pragma('journal_mode = WAL');
    db.pragma('wal_autocheckpoint = 0');
  }
  db.exec('CREATE TABLE IF NOT EXISTS steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB, metadata BLOB);');
  db.exec('CREATE TABLE IF NOT EXISTS gen_metadata(idx INTEGER PRIMARY KEY, data BLOB);');
  const insertStep = db.prepare('INSERT OR REPLACE INTO steps(idx, step_type, status, step_payload, metadata) VALUES (?, ?, ?, ?, ?)');
  for (let i = 0; i < stepCount; i += 1) {
    const isUser = i % 2 === 0;
    insertStep.run(
      i,
      isUser ? 14 : 15,
      3,
      stepBlob(isUser ? 14 : 15, isUser ? 19 : 20),
      metaBlob(ts + i * 5),
    );
  }
  db.prepare('INSERT OR REPLACE INTO gen_metadata(idx, data) VALUES (?, ?)')
    .run(0, genBlob('gemini-4-neon', options.inputTokens ?? 2000, 150, ts + 5, `msg-${id}-0`));
  if (options.wal && options.checkpoint) {
    db.pragma('wal_checkpoint(TRUNCATE)');
  }
  db.close();
  return dbPath;
}

function writeSummaryRows(
  home: string,
  rows: Array<{ id: string; title: string; workspace?: string }>,
): string {
  const summaryPath = path.join(home, 'conversation_summaries.db');
  fs.mkdirSync(home, { recursive: true });
  const db = new Database(summaryPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      preview TEXT,
      workspace_uris TEXT,
      parent_conversation_id TEXT,
      nesting_depth INTEGER,
      agent_name TEXT
    );
  `);
  const stmt = db.prepare(`
    INSERT OR REPLACE INTO conversation_summaries (
      conversation_id, title, preview, workspace_uris, parent_conversation_id, nesting_depth, agent_name
    ) VALUES (?, ?, ?, ?, NULL, NULL, NULL)
  `);
  for (const row of rows) {
    const uris = row.workspace ? JSON.stringify([`file://${row.workspace}`]) : '[]';
    stmt.run(row.id, row.title, `${row.title} preview`, uris);
  }
  db.close();
  return summaryPath;
}

function writeTranscript(
  home: string,
  id: string,
  entries: Array<Record<string, unknown>>,
): string {
  const logsDir = path.join(home, 'brain', id, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const target = path.join(logsDir, 'transcript_full.jsonl');
  fs.writeFileSync(target, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
  return target;
}

function setMtime(filePath: string, ms: number): void {
  const dt = new Date(ms);
  fs.utimesSync(filePath, dt, dt);
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000, intervalMs = 50): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  assert.ok(predicate(), 'condition did not become true before timeout');
}

describe('Antigravity multi-root SQLite discovery, dedup, watching, and alignment', () => {
  const tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-agr-multi-root-')));
  const dbPath = path.join(tempDir, 'agentmonitor.db');
  const previousDbPath = process.env.AGENTMONITOR_DB_PATH;
  const previousHome = process.env.HOME;
  const previousAgyDir = process.env.AGENTMONITOR_ANTIGRAVITY_DIR;

  let getDb: typeof getDbFn;
  let closeDb: typeof closeDbFn;
  let resolveAntigravityDir: typeof resolveDirFn;
  let resolveAntigravityDirs: typeof resolveDirsFn;
  let discoverAntigravityLogs: typeof discoverLogsFn;
  let discoverAntigravitySessionFiles: typeof discoverSessionsFn;
  let findMissingSessionProjections: typeof findMissingProjectionsFn;
  let syncAllAntigravitySessions: typeof syncAllSessionsFn;
  let antigravityHarnessAdapter: typeof adapterVal;
  let runImport: typeof runImportFn;
  let resetAntigravityHashCache: typeof resetHashCacheFn;
  let startWatcher: typeof startWatcherFn;
  let stopWatcher: typeof stopWatcherFn;
  let getSessionToolTiming: typeof getToolTimingFn;
  let runDoctor: typeof runDoctorFn;

  before(async () => {
    process.env.AGENTMONITOR_DB_PATH = dbPath;
    delete process.env.AGENTMONITOR_ANTIGRAVITY_DIR;
    const { initSchema } = await import('../src/db/schema.js');
    ({ getDb, closeDb } = await import('../src/db/connection.js'));
    ({ resolveAntigravityDir, resolveAntigravityDirs } = await import('../src/history-roots.js'));
    ({ discoverAntigravityLogs } = await import('../src/import/antigravity.js'));
    ({
      discoverAntigravitySessionFiles,
      findMissingSessionProjections,
      syncAllAntigravitySessions,
    } = await import('../src/watcher/index.js'));
    ({ antigravityHarnessAdapter } = await import('../src/harnesses/antigravity.js'));
    ({ runImport } = await import('../src/import/index.js'));
    ({ resetAntigravityHashCache } = await import('../src/import/antigravity/snapshot.js'));
    ({ startWatcher, stopWatcher } = await import('../src/watcher/service.js'));
    ({ getSessionToolTiming } = await import('../src/monitor/session-tool-timing.js'));
    ({ runDoctor } = await import('../src/cli/doctor.js'));
    initSchema();
  });

  after(async () => {
    await stopWatcher();
    closeDb();
    if (previousDbPath === undefined) delete process.env.AGENTMONITOR_DB_PATH;
    else process.env.AGENTMONITOR_DB_PATH = previousDbPath;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousAgyDir === undefined) delete process.env.AGENTMONITOR_ANTIGRAVITY_DIR;
    else process.env.AGENTMONITOR_ANTIGRAVITY_DIR = previousAgyDir;
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('resolveAntigravityDirs returns CLI + desktop defaults and strictly isolates explicit overrides', () => {
    const fakeHome = path.join(tempDir, 'isolation-home');
    const cliRoot = path.join(fakeHome, '.gemini', 'antigravity-cli');
    const desktopRoot = path.join(fakeHome, '.gemini', 'antigravity');
    const overrideRoot = path.join(tempDir, 'explicit-override-root');

    const desktopOnlyDb = createConversationDb(desktopRoot, 'desktop-leak-check');
    const overrideDb = createConversationDb(overrideRoot, 'override-only-conv');

    const defaultDirs = resolveAntigravityDirs({ HOME: fakeHome }, tempDir);
    assert.deepEqual(defaultDirs, [cliRoot, desktopRoot]);
    assert.equal(resolveAntigravityDir({ HOME: fakeHome }, tempDir), cliRoot);

    const envOverrideDirs = resolveAntigravityDirs(
      { HOME: fakeHome, AGENTMONITOR_ANTIGRAVITY_DIR: overrideRoot },
      tempDir,
    );
    assert.deepEqual(envOverrideDirs, [overrideRoot]);
    assert.equal(
      resolveAntigravityDir({ HOME: fakeHome, AGENTMONITOR_ANTIGRAVITY_DIR: overrideRoot }, tempDir),
      overrideRoot,
    );

    const savedHome = process.env.HOME;
    const savedAgy = process.env.AGENTMONITOR_ANTIGRAVITY_DIR;
    try {
      process.env.HOME = fakeHome;
      delete process.env.AGENTMONITOR_ANTIGRAVITY_DIR;
      assert.ok(discoverAntigravityLogs().includes(desktopOnlyDb));
      assert.deepEqual(discoverAntigravityLogs(overrideRoot), [overrideDb]);
      assert.deepEqual(discoverAntigravitySessionFiles(overrideRoot), [overrideDb]);
      assert.deepEqual(antigravityHarnessAdapter.discoverImportFiles({ antigravityDir: overrideRoot }), [overrideDb]);
      assert.deepEqual(antigravityHarnessAdapter.discoverSessionFiles({ antigravityDir: overrideRoot }), [overrideDb]);
      assert.deepEqual(antigravityHarnessAdapter.resolveRootDirs?.({ antigravityDir: overrideRoot }), [overrideRoot]);

      process.env.AGENTMONITOR_ANTIGRAVITY_DIR = overrideRoot;
      assert.deepEqual(discoverAntigravityLogs(), [overrideDb]);
      assert.deepEqual(antigravityHarnessAdapter.resolveRootDirs?.(), [overrideRoot]);
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      if (savedAgy === undefined) delete process.env.AGENTMONITOR_ANTIGRAVITY_DIR;
      else process.env.AGENTMONITOR_ANTIGRAVITY_DIR = savedAgy;
    }
  });

  test('multi-root discovery ignores legacy .pb files and reads per-root summaries and transcripts', () => {
    resetAntigravityHashCache();
    const fakeHome = path.join(tempDir, 'per-root-home');
    const cliRoot = path.join(fakeHome, '.gemini', 'antigravity-cli');
    const desktopRoot = path.join(fakeHome, '.gemini', 'antigravity');

    const cliId = 'multi-root-cli-only';
    const desktopId = 'multi-root-desktop-only';
    const cliDb = createConversationDb(cliRoot, cliId, { tsSecs: 1796200100 });
    const desktopDb = createConversationDb(desktopRoot, desktopId, { tsSecs: 1796200200 });

    fs.writeFileSync(path.join(desktopRoot, 'conversations', 'legacy-opaque.pb'), Buffer.from([0x0a, 0x05, 0x68, 0x65, 0x6c, 0x6c, 0x6f]));
    fs.writeFileSync(path.join(desktopRoot, 'conversations', 'legacy-notes.txt'), 'not a db');
    fs.writeFileSync(path.join(cliRoot, 'conversations', 'old-format.pb'), Buffer.from('legacy-pb'));

    writeSummaryRows(cliRoot, [
      { id: cliId, title: 'CLI Root Summary Title', workspace: '/work/cli-project' },
      { id: desktopId, title: 'WRONG CLI SUMMARY FOR DESKTOP', workspace: '/work/wrong-cli' },
    ]);
    writeSummaryRows(desktopRoot, [
      { id: desktopId, title: 'Desktop Root Summary Title', workspace: '/work/desktop-project' },
      { id: cliId, title: 'WRONG DESKTOP SUMMARY FOR CLI', workspace: '/work/wrong-desktop' },
    ]);

    writeTranscript(cliRoot, cliId, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-01T10:00:00Z', content: '<USER_REQUEST>\nCLI prompt text\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-01T10:00:05Z', content: 'CLI reply body' },
    ]);
    writeTranscript(desktopRoot, desktopId, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-01T10:05:00Z', content: '<USER_REQUEST>\nDesktop prompt text\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-01T10:05:05Z', content: 'Desktop reply body' },
    ]);

    const savedHome = process.env.HOME;
    const savedAgy = process.env.AGENTMONITOR_ANTIGRAVITY_DIR;
    try {
      process.env.HOME = fakeHome;
      delete process.env.AGENTMONITOR_ANTIGRAVITY_DIR;

      const discovered = discoverAntigravityLogs();
      assert.deepEqual(discovered, [cliDb, desktopDb].sort());
      assert.equal(discovered.some(file => file.endsWith('.pb') || file.endsWith('.txt')), false);

      const db = getDb();
      const syncStats = syncAllAntigravitySessions(db, undefined, {
        parserVersion: antigravityHarnessAdapter.watcherParserVersion,
        importParserVersion: antigravityHarnessAdapter.importParserVersion,
      });
      assert.equal(syncStats.total, 2);
      assert.equal(syncStats.parsed, 2);

      const cliSession = db.prepare('SELECT project, title, file_path, fidelity FROM browsing_sessions WHERE id = ?')
        .get(cliId) as { project: string; title: string; file_path: string; fidelity: string };
      const desktopSession = db.prepare('SELECT project, title, file_path, fidelity FROM browsing_sessions WHERE id = ?')
        .get(desktopId) as { project: string; title: string; file_path: string; fidelity: string };

      assert.equal(cliSession.project, 'cli-project');
      assert.equal(cliSession.title, 'CLI Root Summary Title');
      assert.equal(cliSession.file_path, cliDb);
      assert.equal(cliSession.fidelity, 'full');

      assert.equal(desktopSession.project, 'desktop-project');
      assert.equal(desktopSession.title, 'Desktop Root Summary Title');
      assert.equal(desktopSession.file_path, desktopDb);
      assert.equal(desktopSession.fidelity, 'full');

      const cliMsgs = db.prepare('SELECT content FROM messages WHERE session_id = ? ORDER BY ordinal')
        .all(cliId) as Array<{ content: string }>;
      const desktopMsgs = db.prepare('SELECT content FROM messages WHERE session_id = ? ORDER BY ordinal')
        .all(desktopId) as Array<{ content: string }>;
      assert.ok(cliMsgs.some(m => m.content.includes('CLI reply body')));
      assert.ok(desktopMsgs.some(m => m.content.includes('Desktop reply body')));

      const importResult = runImport({ source: 'antigravity' }, db);
      assert.equal(importResult.totalFiles, 2);
      assert.equal(importResult.skippedFiles, 2);
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      if (savedAgy === undefined) delete process.env.AGENTMONITOR_ANTIGRAVITY_DIR;
      else process.env.AGENTMONITOR_ANTIGRAVITY_DIR = savedAgy;
    }
  });

  test('duplicate conversation IDs deduplicate deterministically by (wal_or_db_mtime, step_count, cli_first)', () => {
    const caseDir = path.join(tempDir, 'dedup-case');
    const cliRoot = path.join(caseDir, 'antigravity-cli');
    const desktopRoot = path.join(caseDir, 'antigravity');

    const idMtime = 'dup-mtime-wins';
    const cliMtimeDb = createConversationDb(cliRoot, idMtime, { stepCount: 4 });
    const desktopMtimeDb = createConversationDb(desktopRoot, idMtime, { stepCount: 2 });
    setMtime(cliMtimeDb, 1_700_000_001_000);
    setMtime(desktopMtimeDb, 1_700_000_005_000);

    const idWal = 'dup-wal-mtime-wins';
    const cliWalDb = createConversationDb(cliRoot, idWal, { stepCount: 2, wal: true, checkpoint: true });
    const desktopWalDb = createConversationDb(desktopRoot, idWal, { stepCount: 2 });
    const walConn = new Database(cliWalDb);
    try {
      walConn.pragma('journal_mode = WAL');
      walConn.pragma('wal_autocheckpoint = 0');
      walConn.prepare('INSERT INTO steps(idx, step_type, status, step_payload, metadata) VALUES (?, ?, ?, ?, ?)')
        .run(2, 14, 3, stepBlob(14, 19), metaBlob(1796200020));
      setMtime(cliWalDb, 1_700_000_001_000);
      setMtime(`${cliWalDb}-wal`, 1_700_000_010_000);
      setMtime(desktopWalDb, 1_700_000_005_000);

      const idEmptyWal = 'dup-empty-wal-ignored';
      const cliEmptyWalDb = createConversationDb(cliRoot, idEmptyWal, { stepCount: 2 });
      const desktopEmptyWalDb = createConversationDb(desktopRoot, idEmptyWal, { stepCount: 2 });
      fs.writeFileSync(`${cliEmptyWalDb}-wal`, Buffer.alloc(0));
      setMtime(cliEmptyWalDb, 1_700_000_001_000);
      setMtime(`${cliEmptyWalDb}-wal`, 1_700_000_020_000);
      setMtime(desktopEmptyWalDb, 1_700_000_005_000);

      const idSteps = 'dup-step-count-breaks-tie';
      const cliStepsDb = createConversationDb(cliRoot, idSteps, { stepCount: 2 });
      const desktopStepsDb = createConversationDb(desktopRoot, idSteps, { stepCount: 5 });
      setMtime(cliStepsDb, 1_700_000_005_000);
      setMtime(desktopStepsDb, 1_700_000_005_000);

      const idEqual = 'dup-cli-breaks-equal-tie';
      const cliEqualDb = createConversationDb(cliRoot, idEqual, { stepCount: 3 });
      const desktopEqualDb = createConversationDb(desktopRoot, idEqual, { stepCount: 3 });
      setMtime(cliEqualDb, 1_700_000_005_000);
      setMtime(desktopEqualDb, 1_700_000_005_000);

      const idUniqueCorrupt = 'unique-no-sqlite-open';
      const uniqueCorruptDb = path.join(desktopRoot, 'conversations', `${idUniqueCorrupt}.db`);
      fs.writeFileSync(uniqueCorruptDb, 'not-a-valid-sqlite-database');

      const discovered = discoverAntigravityLogs([cliRoot, desktopRoot]);
      assert.deepEqual(
        discovered,
        [
          desktopMtimeDb,
          cliWalDb,
          desktopEmptyWalDb,
          desktopStepsDb,
          cliEqualDb,
          uniqueCorruptDb,
        ].sort(),
      );
    } finally {
      walConn.close();
    }
  });

  test('winner switch recovers watched_files, import_state, browsing_sessions, and events without duplicates', () => {
    resetAntigravityHashCache();
    const caseDir = path.join(tempDir, 'winner-switch-case');
    const cliRoot = path.join(caseDir, 'antigravity-cli');
    const desktopRoot = path.join(caseDir, 'antigravity');
    const sessionId = 'winner-switch-conv-1';

    const pathA = createConversationDb(cliRoot, sessionId, { stepCount: 2, tsSecs: 1796300000, inputTokens: 1500 });
    writeSummaryRows(cliRoot, [{ id: sessionId, title: 'Title from Root A', workspace: '/work/switch-proj' }]);
    writeTranscript(cliRoot, sessionId, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-01T11:00:00Z', content: '<USER_REQUEST>\nSwitch question\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-01T11:00:05Z', content: 'Answer v1 from A' },
    ]);

    const pathB = createConversationDb(desktopRoot, sessionId, { stepCount: 4, tsSecs: 1796300000, inputTokens: 1500 });
    writeSummaryRows(desktopRoot, [{ id: sessionId, title: 'Title from Root B', workspace: '/work/switch-proj' }]);
    writeTranscript(desktopRoot, sessionId, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-01T11:00:00Z', content: '<USER_REQUEST>\nSwitch question\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-01T11:00:05Z', content: 'Answer v1 from A' },
      { step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-01T11:00:10Z', content: '<USER_REQUEST>\nFollow up on desktop\n</USER_REQUEST>' },
      { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-01T11:00:15Z', content: 'Answer v2 from B' },
    ]);

    setMtime(pathA, 1_700_000_010_000);
    setMtime(pathB, 1_700_000_005_000);

    const db = getDb();
    const firstSweep = syncAllAntigravitySessions(db, [cliRoot, desktopRoot], {
      parserVersion: antigravityHarnessAdapter.watcherParserVersion,
      importParserVersion: antigravityHarnessAdapter.importParserVersion,
    });
    assert.equal(firstSweep.total, 1);
    assert.equal(firstSweep.parsed, 1);

    const sessionAfterA = db.prepare('SELECT file_path, title, message_count FROM browsing_sessions WHERE id = ?')
      .get(sessionId) as { file_path: string; title: string; message_count: number };
    assert.equal(sessionAfterA.file_path, pathA);
    assert.equal(sessionAfterA.title, 'Title from Root A');
    assert.equal(sessionAfterA.message_count, 2);

    const eventsAfterA = db.prepare('SELECT COUNT(*) AS c FROM events WHERE session_id = ?').get(sessionId) as { c: number };
    assert.equal(eventsAfterA.c, 4);

    setMtime(pathB, 1_700_000_020_000);
    const secondSweep = syncAllAntigravitySessions(db, [cliRoot, desktopRoot], {
      parserVersion: antigravityHarnessAdapter.watcherParserVersion,
      importParserVersion: antigravityHarnessAdapter.importParserVersion,
    });
    assert.equal(secondSweep.total, 1);
    assert.equal(secondSweep.parsed, 1);

    const sessionAfterB = db.prepare('SELECT file_path, title, message_count FROM browsing_sessions WHERE id = ?')
      .get(sessionId) as { file_path: string; title: string; message_count: number };
    assert.equal(sessionAfterB.file_path, pathB);
    assert.equal(sessionAfterB.title, 'Title from Root B');
    assert.equal(sessionAfterB.message_count, 4);

    const eventsAfterB = db.prepare('SELECT COUNT(*) AS c FROM events WHERE session_id = ?').get(sessionId) as { c: number };
    assert.equal(eventsAfterB.c, 6);

    const watchedRowsAfterB = db.prepare(
      'SELECT file_path, status FROM watched_files WHERE file_path IN (?, ?)',
    ).all(pathA, pathB) as Array<{ file_path: string; status: string }>;
    assert.deepEqual(watchedRowsAfterB, [{ file_path: pathB, status: 'parsed' }]);

    const importRowsAfterB = db.prepare(
      'SELECT file_path FROM import_state WHERE file_path IN (?, ?)',
    ).all(pathA, pathB) as Array<{ file_path: string }>;
    assert.deepEqual(importRowsAfterB, [{ file_path: pathB }]);
    assert.deepEqual(findMissingSessionProjections(db, [pathB]), []);

    const steadySweep = syncAllAntigravitySessions(db, [cliRoot, desktopRoot], {
      parserVersion: antigravityHarnessAdapter.watcherParserVersion,
      importParserVersion: antigravityHarnessAdapter.importParserVersion,
    });
    assert.equal(steadySweep.parsed, 0);
    assert.equal(steadySweep.skipped, 1);

    fs.rmSync(pathB);
    const switchBackSweep = syncAllAntigravitySessions(db, [cliRoot, desktopRoot], {
      parserVersion: antigravityHarnessAdapter.watcherParserVersion,
      importParserVersion: antigravityHarnessAdapter.importParserVersion,
    });
    assert.equal(switchBackSweep.total, 1);
    assert.equal(switchBackSweep.parsed, 1);

    const sessionBackOnA = db.prepare('SELECT file_path, title, message_count FROM browsing_sessions WHERE id = ?')
      .get(sessionId) as { file_path: string; title: string; message_count: number };
    assert.equal(sessionBackOnA.file_path, pathA);
    assert.equal(sessionBackOnA.title, 'Title from Root A');
    assert.equal(sessionBackOnA.message_count, 2);

    const eventsBackOnA = db.prepare('SELECT COUNT(*) AS c FROM events WHERE session_id = ?').get(sessionId) as { c: number };
    assert.equal(eventsBackOnA.c, 4);

    const watchedRowsBackOnA = db.prepare(
      'SELECT file_path, status FROM watched_files WHERE file_path IN (?, ?)',
    ).all(pathA, pathB) as Array<{ file_path: string; status: string }>;
    assert.deepEqual(watchedRowsBackOnA, [{ file_path: pathA, status: 'parsed' }]);
    assert.deepEqual(findMissingSessionProjections(db, [pathA]), []);
  });

  test('multi-root live watcher detects updates in both roots, attaches late roots, and ignores losing duplicates', async () => {
    const caseDir = path.join(tempDir, 'live-watch-case');
    const cliRoot = path.join(caseDir, 'antigravity-cli');
    const desktopRoot = path.join(caseDir, 'antigravity');

    const cliId = 'live-watch-cli-1';
    const dupId = 'live-watch-dup-1';
    const desktopId = 'live-watch-desktop-late-1';

    const cliDb = createConversationDb(cliRoot, cliId, { wal: true, checkpoint: true });
    const cliDupDb = createConversationDb(cliRoot, dupId, { stepCount: 2 });
    const desktopDupDb = createConversationDb(desktopRoot, dupId, { stepCount: 2 });
    setMtime(cliDupDb, 1_700_000_050_000);
    setMtime(desktopDupDb, 1_700_000_010_000);

    const lateRoot = path.join(caseDir, 'antigravity-late');
    fs.mkdirSync(lateRoot, { recursive: true });

    const changed: string[] = [];
    let lateSweepCalls = 0;
    const handle = antigravityHarnessAdapter.createWatchers({
      rootDir: cliRoot,
      rootDirs: [cliRoot, desktopRoot, lateRoot],
      excludePatterns: [],
      onFileChange: filePath => {
        changed.push(filePath);
      },
      onLateAttachSweep: () => {
        lateSweepCalls += 1;
      },
      isActive: () => true,
    });

    const controller = new AbortController();
    try {
      await handle.waitForReady(controller.signal);
      assert.deepEqual(handle.watchedTargets(), [
        path.join(cliRoot, 'conversations'),
        path.join(desktopRoot, 'conversations'),
      ]);
      changed.length = 0;

      writeTranscript(desktopRoot, dupId, [
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-01T12:00:00Z', content: 'losing desktop transcript' },
      ]);
      setMtime(desktopDupDb, 1_700_000_020_000);
      await new Promise(resolve => setTimeout(resolve, 900));
      assert.equal(changed.includes(desktopDupDb), false, 'updates to a losing duplicate copy must be ignored');

      const desktopOnlyDb = createConversationDb(desktopRoot, desktopId);
      await waitFor(() => changed.includes(desktopOnlyDb), 4000, 50);

      const cliConn = new Database(cliDb);
      try {
        cliConn.pragma('journal_mode = WAL');
        cliConn.pragma('wal_autocheckpoint = 0');
        cliConn.prepare('INSERT INTO steps(idx, step_type, status, step_payload, metadata) VALUES (?, ?, ?, ?, ?)')
          .run(2, 14, 3, stepBlob(14, 19), metaBlob(1796200030));
      } finally {
        cliConn.close();
      }
      await waitFor(() => changed.includes(cliDb), 4000, 50);

      setMtime(desktopDupDb, Date.now() + 60_000);
      await waitFor(() => changed.includes(desktopDupDb), 4000, 50);

      const lateConvDir = path.join(lateRoot, 'conversations');
      fs.mkdirSync(lateConvDir, { recursive: true });
      await waitFor(() => handle.watchedTargets().includes(lateConvDir), 4000, 50);
      await waitFor(() => lateSweepCalls > 0, 4000, 50);
    } finally {
      await handle.close();
    }
  });

  test('startWatcher without antigravityDir override watches both default roots and skips losing updates', async () => {
    const fakeHome = path.join(tempDir, 'service-watch-home');
    const cliRoot = path.join(fakeHome, '.gemini', 'antigravity-cli');
    const desktopRoot = path.join(fakeHome, '.gemini', 'antigravity');
    const claudeDir = path.join(tempDir, 'service-claude');
    const codexHome = path.join(tempDir, 'service-codex');
    fs.mkdirSync(path.join(claudeDir, 'projects'), { recursive: true });
    fs.mkdirSync(path.join(codexHome, 'sessions'), { recursive: true });
    fs.mkdirSync(path.join(cliRoot, 'conversations'), { recursive: true });
    fs.mkdirSync(path.join(desktopRoot, 'conversations'), { recursive: true });

    const savedHome = process.env.HOME;
    const savedAgy = process.env.AGENTMONITOR_ANTIGRAVITY_DIR;
    try {
      process.env.HOME = fakeHome;
      delete process.env.AGENTMONITOR_ANTIGRAVITY_DIR;

      await stopWatcher();
      await startWatcher({ claudeDir, codexHome }, { antigravityThrottleMs: 100 });

      const desktopLiveId = 'service-desktop-live-1';
      const desktopLiveDb = createConversationDb(desktopRoot, desktopLiveId, { tsSecs: 1796400000 });
      writeSummaryRows(desktopRoot, [{ id: desktopLiveId, title: 'Live Desktop Session', workspace: '/work/desktop-live' }]);

      await waitFor(() => {
        const row = getDb().prepare('SELECT file_path, title FROM browsing_sessions WHERE id = ?')
          .get(desktopLiveId) as { file_path: string; title: string | null } | undefined;
        return row?.file_path === desktopLiveDb && row.title === 'Live Desktop Session';
      }, 6000, 100);

      const dupLiveId = 'service-dup-live-1';
      const cliDupLiveDb = createConversationDb(cliRoot, dupLiveId, { stepCount: 2, tsSecs: 1796400100 });
      writeSummaryRows(cliRoot, [{ id: dupLiveId, title: 'CLI Winner Title', workspace: '/work/cli-win' }]);
      setMtime(cliDupLiveDb, 1_800_000_050_000);

      await waitFor(() => {
        const row = getDb().prepare('SELECT file_path, title FROM browsing_sessions WHERE id = ?')
          .get(dupLiveId) as { file_path: string; title: string | null } | undefined;
        return row?.file_path === cliDupLiveDb && row.title === 'CLI Winner Title';
      }, 6000, 100);

      const desktopDupLiveDb = createConversationDb(desktopRoot, dupLiveId, { stepCount: 4, tsSecs: 1796400100 });
      writeSummaryRows(desktopRoot, [
        { id: desktopLiveId, title: 'Live Desktop Session', workspace: '/work/desktop-live' },
        { id: dupLiveId, title: 'Desktop Loser Then Winner', workspace: '/work/desktop-win' },
      ]);
      setMtime(desktopDupLiveDb, 1_800_000_010_000);
      await new Promise(resolve => setTimeout(resolve, 900));

      const stillCli = getDb().prepare('SELECT file_path, title FROM browsing_sessions WHERE id = ?')
        .get(dupLiveId) as { file_path: string; title: string | null } | undefined;
      assert.equal(stillCli?.file_path, cliDupLiveDb);
      assert.equal(stillCli?.title, 'CLI Winner Title');

      setMtime(desktopDupLiveDb, 1_800_000_090_000);
      await waitFor(() => {
        const row = getDb().prepare('SELECT file_path, title FROM browsing_sessions WHERE id = ?')
          .get(dupLiveId) as { file_path: string; title: string | null } | undefined;
        return row?.file_path === desktopDupLiveDb && row.title === 'Desktop Loser Then Winner';
      }, 6000, 100);

      const dupWatched = getDb().prepare(
        'SELECT file_path FROM watched_files WHERE file_path IN (?, ?)',
      ).all(cliDupLiveDb, desktopDupLiveDb) as Array<{ file_path: string }>;
      assert.deepEqual(dupWatched, [{ file_path: desktopDupLiveDb }]);
    } finally {
      await stopWatcher();
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      if (savedAgy === undefined) delete process.env.AGENTMONITOR_ANTIGRAVITY_DIR;
      else process.env.AGENTMONITOR_ANTIGRAVITY_DIR = savedAgy;
    }
  });

  test('session-tool-timing locates desktop-root-only session DB and applies dedup precedence', async () => {
    const fakeHome = path.join(tempDir, 'tool-timing-home');
    const cliRoot = path.join(fakeHome, '.gemini', 'antigravity-cli');
    const desktopRoot = path.join(fakeHome, '.gemini', 'antigravity');
    const desktopId = 'timing-desktop-only-1';

    createConversationDb(desktopRoot, desktopId, { tsSecs: 1796500000 });
    writeTranscript(desktopRoot, desktopId, [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-01T13:00:00.000Z',
        content: '<USER_REQUEST>\nRun a tool\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-01T13:00:01.000Z',
        tool_calls: [
          { id: 'call-desktop-1', name: 'read_file', args: { Path: '/work/a.ts' } },
        ],
      },
      {
        step_index: 2,
        source: 'TOOL',
        type: 'READ_FILE',
        status: 'DONE',
        created_at: '2026-12-01T13:00:02.500Z',
        tool_call_id: 'call-desktop-1',
        content: 'file contents',
      },
    ]);

    const db = getDb();
    db.prepare(`
      INSERT OR REPLACE INTO browsing_sessions (id, agent, file_path, message_count, user_message_count)
      VALUES (?, 'antigravity', NULL, 2, 1)
    `).run(desktopId);

    const dupId = 'timing-dup-precedence-1';
    const cliDupDb = createConversationDb(cliRoot, dupId, { tsSecs: 1796500100 });
    const desktopDupDb = createConversationDb(desktopRoot, dupId, { tsSecs: 1796500100 });
    setMtime(cliDupDb, 1_700_000_001_000);
    setMtime(desktopDupDb, 1_700_000_010_000);
    writeTranscript(cliRoot, dupId, [
      { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-01T13:01:00.000Z', tool_calls: [{ id: 'call-cli-old', name: 'read_file', args: { Path: '/work/old.ts' } }] },
      { step_index: 1, source: 'TOOL', type: 'READ_FILE', status: 'DONE', created_at: '2026-12-01T13:01:01.000Z', tool_call_id: 'call-cli-old', content: 'old' },
    ]);
    writeTranscript(desktopRoot, dupId, [
      { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-01T13:01:00.000Z', tool_calls: [{ id: 'call-desktop-new', name: 'grep_search', args: { Query: 'foo' } }] },
      { step_index: 1, source: 'TOOL', type: 'GREP_SEARCH', status: 'DONE', created_at: '2026-12-01T13:01:03.000Z', tool_call_id: 'call-desktop-new', content: 'new' },
    ]);
    db.prepare(`
      INSERT OR REPLACE INTO browsing_sessions (id, agent, file_path, message_count, user_message_count)
      VALUES (?, 'antigravity', NULL, 2, 1)
    `).run(dupId);

    const savedHome = process.env.HOME;
    const savedAgy = process.env.AGENTMONITOR_ANTIGRAVITY_DIR;
    try {
      process.env.HOME = fakeHome;
      delete process.env.AGENTMONITOR_ANTIGRAVITY_DIR;

      const desktopTiming = await getSessionToolTiming(desktopId, { limit: 25, offset: 0 });
      assert.ok(desktopTiming);
      assert.equal(desktopTiming.source_selection, 'filename');
      assert.equal(desktopTiming.total_calls, 1);
      assert.equal(desktopTiming.calls[0]?.call_id, 'call-desktop-1');
      assert.equal(desktopTiming.calls[0]?.elapsed_ms, 1500);

      const dupTiming = await getSessionToolTiming(dupId, { limit: 25, offset: 0 });
      assert.ok(dupTiming);
      assert.equal(dupTiming.total_calls, 1);
      assert.equal(dupTiming.calls[0]?.call_id, 'call-desktop-new');
      assert.equal(dupTiming.calls[0]?.elapsed_ms, 3000);
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      if (savedAgy === undefined) delete process.env.AGENTMONITOR_ANTIGRAVITY_DIR;
      else process.env.AGENTMONITOR_ANTIGRAVITY_DIR = savedAgy;
    }
  });

  test('runDoctor recognizes desktop-only Antigravity root by default and stays single-root under override', async () => {
    const fakeHome = path.join(tempDir, 'doctor-home');
    const desktopRoot = path.join(fakeHome, '.gemini', 'antigravity');
    const overrideRoot = path.join(tempDir, 'doctor-missing-override');
    const pkgRoot = path.join(tempDir, 'doctor-pkg');
    fs.mkdirSync(path.join(desktopRoot, 'conversations'), { recursive: true });
    fs.mkdirSync(path.join(pkgRoot, 'frontend', 'dist'), { recursive: true });
    fs.mkdirSync(path.join(pkgRoot, 'dist', 'pricing', 'data'), { recursive: true });
    fs.writeFileSync(path.join(pkgRoot, 'frontend', 'dist', 'index.html'), '<!doctype html>');
    for (const table of ['claude.json', 'codex.json', 'gemini.json', 'openrouter.json']) {
      fs.writeFileSync(path.join(pkgRoot, 'dist', 'pricing', 'data', table), '{}');
    }

    const defaultReport = await runDoctor({
      url: 'http://127.0.0.1:1',
      env: { HOME: fakeHome, AGENTMONITOR_DB_PATH: dbPath },
      cwd: tempDir,
      packageRoot: pkgRoot,
    });
    const defaultHistory = defaultReport.checks.find(check => check.id === 'agent_history');
    assert.equal(defaultHistory?.status, 'pass');
    const defaultAgr = defaultHistory?.details.antigravity as { path: string; exists: boolean; roots?: Array<{ path: string; exists: boolean }> };
    assert.equal(defaultAgr.exists, true);
    assert.equal(defaultAgr.roots?.length, 2);

    const overrideReport = await runDoctor({
      url: 'http://127.0.0.1:1',
      env: { HOME: fakeHome, AGENTMONITOR_ANTIGRAVITY_DIR: overrideRoot, AGENTMONITOR_DB_PATH: dbPath },
      cwd: tempDir,
      packageRoot: pkgRoot,
    });
    const overrideHistory = overrideReport.checks.find(check => check.id === 'agent_history');
    assert.equal(overrideHistory?.status, 'warn');
    const overrideAgr = overrideHistory?.details.antigravity as { path: string; exists: boolean; roots?: Array<{ path: string; exists: boolean }> };
    assert.equal(overrideAgr.path, overrideRoot);
    assert.equal(overrideAgr.exists, false);
    assert.equal(overrideAgr.roots?.length, 1);
  });

  test('live winner resolution matches recursive discovery for nested duplicate conversation DBs', async () => {
    const { isWinningAntigravityDbPath, resolveWinningAntigravityDbForSession } = await import('../src/import/antigravity/roots.js');
    const caseDir = path.join(tempDir, 'nested-dup-case');
    const cliRoot = path.join(caseDir, 'antigravity-cli');
    const desktopRoot = path.join(caseDir, 'antigravity');
    const sessionId = 'nested-dup-conv';

    const cliNestedDir = path.join(cliRoot, 'conversations', 'archive', '2026');
    const desktopNestedDir = path.join(desktopRoot, 'conversations', 'nested');
    fs.mkdirSync(cliNestedDir, { recursive: true });
    fs.mkdirSync(desktopNestedDir, { recursive: true });

    const seedMinimalDb = (filePath: string) => {
      const conn = new Database(filePath);
      try {
        conn.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB, metadata BLOB);');
        conn.prepare('INSERT INTO steps VALUES (0, 14, 3, ?, ?)').run(stepBlob(14, 19), metaBlob(1796400000));
      } finally {
        conn.close();
      }
    };

    const cliNested = path.join(cliNestedDir, `${sessionId}.db`);
    const desktopNested = path.join(desktopNestedDir, `${sessionId}.db`);
    seedMinimalDb(cliNested);
    seedMinimalDb(desktopNested);
    setMtime(cliNested, 1_700_000_005_000);
    setMtime(desktopNested, 1_700_000_020_000);

    const roots = [cliRoot, desktopRoot];
    assert.deepEqual(discoverAntigravityLogs(roots), [desktopNested]);
    assert.equal(resolveWinningAntigravityDbForSession(sessionId, roots), desktopNested);
    assert.equal(isWinningAntigravityDbPath(desktopNested, roots), true);
    assert.equal(isWinningAntigravityDbPath(cliNested, roots), false);

    const singleRootDir = path.join(caseDir, 'single-root-nested');
    const singleOlder = path.join(singleRootDir, 'conversations', 'a', `${sessionId}.db`);
    const singleNewer = path.join(singleRootDir, 'conversations', 'b', `${sessionId}.db`);
    fs.mkdirSync(path.dirname(singleOlder), { recursive: true });
    fs.mkdirSync(path.dirname(singleNewer), { recursive: true });
    seedMinimalDb(singleOlder);
    seedMinimalDb(singleNewer);
    setMtime(singleOlder, 1_700_000_005_000);
    setMtime(singleNewer, 1_700_000_030_000);

    assert.deepEqual(discoverAntigravityLogs(singleRootDir), [singleNewer]);
    assert.equal(resolveWinningAntigravityDbForSession(sessionId, [singleRootDir]), singleNewer);
    assert.equal(isWinningAntigravityDbPath(singleNewer, [singleRootDir]), true);
    assert.equal(isWinningAntigravityDbPath(singleOlder, [singleRootDir]), false);
  });
});
