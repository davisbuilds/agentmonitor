import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, describe } from 'node:test';
import Database from 'better-sqlite3';
import type { closeDb as closeDbFn, getDb as getDbFn } from '../src/db/connection.js';
import type { hashFile as hashImportFileFn } from '../src/import/antigravity.js';
import type {
  hashAntigravityImport as hashAgrImportFn,
  hashAntigravityWatcher as hashAgrWatcherFn,
  resetAntigravityHashCache as resetHashCacheFn,
} from '../src/import/antigravity/snapshot.js';
import type {
  createAntigravitySummaryLoader as createSummaryLoaderFn,
} from '../src/import/antigravity/summary.js';
import type { repairAntigravityImportUsage as repairFn } from '../src/import/antigravity-usage-repair.js';
import type { antigravityHarnessAdapter as adapterVal } from '../src/harnesses/antigravity.js';
import type {
  hashAntigravityDb as hashWatcherFn,
  syncAllAntigravityFiles as syncAllFn,
  syncAntigravitySessionFileDetailed as syncDetailedFn,
} from '../src/watcher/index.js';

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
  const usage = [...vField(1, 1), ...vField(2, input), ...vField(3, output)];
  const chatMeta = [
    ...lField(1, [...vField(1, secs)]),
    ...lField(3, usage),
    ...sField(6, model),
    ...sField(14, messageId),
  ];
  return buf(lField(1, chatMeta));
};

function createConversationDb(
  home: string,
  id: string,
  options: { wal?: boolean; tsSecs?: number; inputTokens?: number } = {},
): string {
  const convDir = path.join(home, 'conversations');
  fs.mkdirSync(convDir, { recursive: true });
  const dbPath = path.join(convDir, `${id}.db`);
  const ts = options.tsSecs ?? 1796100000;
  const db = new Database(dbPath);
  if (options.wal) db.pragma('journal_mode = WAL');
  db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB, metadata BLOB);');
  db.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB);');
  db.prepare('INSERT INTO steps(idx, step_type, status, step_payload, metadata) VALUES (?, ?, ?, ?, ?)')
    .run(0, 14, 3, stepBlob(14, 19), metaBlob(ts));
  db.prepare('INSERT INTO steps(idx, step_type, status, step_payload, metadata) VALUES (?, ?, ?, ?, ?)')
    .run(1, 15, 3, stepBlob(15, 20), metaBlob(ts + 5));
  db.prepare('INSERT INTO gen_metadata(idx, data) VALUES (?, ?)')
    .run(0, genBlob('gemini-4-neon', options.inputTokens ?? 2000, 150, ts + 5, `msg-${id}-0`));
  if (options.wal) db.pragma('wal_checkpoint(TRUNCATE)');
  db.close();
  return dbPath;
}

function writeTranscriptFile(
  home: string,
  id: string,
  fileName: 'transcript.jsonl' | 'transcript_full.jsonl',
  contentText: string,
): string {
  const logsDir = path.join(home, 'brain', id, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const target = path.join(logsDir, fileName);
  const lines = [
    JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-01T10:00:00Z',
      content: `<USER_REQUEST>\n${contentText}\n</USER_REQUEST>`,
    }),
    JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-01T10:00:05Z',
      content: `Reply: ${contentText}`,
    }),
  ].join('\n') + '\n';
  fs.writeFileSync(target, lines);
  return target;
}

function writeSummaryRows(
  home: string,
  rows: Array<{ id: string; title: string; workspace?: string }>,
  options: { wal?: boolean; checkpoint?: boolean } = {},
): string {
  const summaryPath = path.join(home, 'conversation_summaries.db');
  fs.mkdirSync(home, { recursive: true });
  const db = new Database(summaryPath);
  if (options.wal) {
    db.pragma('journal_mode = WAL');
    db.pragma('wal_autocheckpoint = 0');
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      preview TEXT,
      workspace_uris TEXT,
      parent_conversation_id TEXT,
      nesting_depth INTEGER,
      agent_name TEXT,
      status TEXT,
      not_fully_idle INTEGER,
      killed INTEGER
    );
  `);
  const upsert = db.prepare(`
    INSERT INTO conversation_summaries (
      conversation_id, title, preview, workspace_uris, parent_conversation_id,
      nesting_depth, agent_name, status, not_fully_idle, killed
    ) VALUES (?, ?, ?, ?, NULL, 0, NULL, 'idle', 0, 0)
    ON CONFLICT(conversation_id) DO UPDATE SET
      title = excluded.title,
      preview = excluded.preview,
      workspace_uris = excluded.workspace_uris
  `);
  for (const row of rows) {
    upsert.run(
      row.id,
      row.title,
      `Preview ${row.title}`,
      JSON.stringify([row.workspace ?? 'file:///Users/example/Dev/sample-project']),
    );
  }
  if (options.wal && options.checkpoint) {
    db.pragma('wal_checkpoint(TRUNCATE)');
  }
  db.close();
  return summaryPath;
}

function ageFixtureFiles(dir: string, ageMs = 60_000): void {
  const settled = new Date(Date.now() - ageMs);
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) fs.utimesSync(path.join(entry.parentPath, entry.name), settled, settled);
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000, pollMs = 50): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  assert.fail(`Condition not met within ${timeoutMs}ms`);
}

let tempDir = '';
let getDb: typeof getDbFn;
let closeDb: typeof closeDbFn;
let hashImport: typeof hashAgrImportFn;
let hashWatcher: typeof hashAgrWatcherFn;
let resetAntigravityHashCache: typeof resetHashCacheFn;
let createAntigravitySummaryLoader: typeof createSummaryLoaderFn;
let hashImportViaImporter: typeof hashImportFileFn;
let hashWatcherViaWatcher: typeof hashWatcherFn;
let syncAllAntigravityFiles: typeof syncAllFn;
let syncAntigravitySessionFileDetailed: typeof syncDetailedFn;
let antigravityHarnessAdapter: typeof adapterVal;
let repairAntigravityImportUsage: typeof repairFn;

before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-agr-fast-skip-'));
  fs.mkdirSync(path.join(tempDir, 'db'), { recursive: true });
  process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'db', 'test.db');

  const dbModule = await import('../src/db/connection.js');
  getDb = dbModule.getDb;
  closeDb = dbModule.closeDb;
  const { initSchema } = await import('../src/db/schema.js');
  initSchema();

  ({ hashFile: hashImportViaImporter } = await import('../src/import/antigravity.js'));
  ({
    hashAntigravityImport: hashImport,
    hashAntigravityWatcher: hashWatcher,
    resetAntigravityHashCache,
  } = await import('../src/import/antigravity/snapshot.js'));
  ({ createAntigravitySummaryLoader } = await import('../src/import/antigravity/summary.js'));
  ({ repairAntigravityImportUsage } = await import('../src/import/antigravity-usage-repair.js'));
  ({ antigravityHarnessAdapter } = await import('../src/harnesses/antigravity.js'));
  ({
    hashAntigravityDb: hashWatcherViaWatcher,
    syncAllAntigravityFiles,
    syncAntigravitySessionFileDetailed,
  } = await import('../src/watcher/index.js'));
});

after(() => {
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('Wave 3.1: Antigravity hash split, stat-stamp fast-skip, batched summaries, and watcher hygiene', () => {
  test('preferred-transcript-only watcherHash vs transcript-free importHash and synced hash separation', () => {
    const home = path.join(tempDir, 'hash-split');
    const id = '10000000-0000-4000-8000-000000000001';
    const dbPath = createConversationDb(home, id);
    writeSummaryRows(home, [{ id, title: 'Initial Title' }]);

    const importBase = hashImport(dbPath);
    const watcherBase = hashWatcher(dbPath);
    assert.equal(hashImportViaImporter(dbPath), importBase);
    assert.equal(hashWatcherViaWatcher(dbPath), watcherBase);
    assert.equal(importBase, watcherBase, 'without transcripts both scopes hash the same DB + WAL + summary inputs');

    const compactPath = writeTranscriptFile(home, id, 'transcript.jsonl', 'compact v1');
    const importAfterCompact = hashImport(dbPath);
    const watcherAfterCompact = hashWatcher(dbPath);
    assert.equal(importAfterCompact, importBase, 'importHash ignores transcript.jsonl');
    assert.notEqual(watcherAfterCompact, watcherBase, 'watcherHash includes compact transcript when full is absent');

    writeTranscriptFile(home, id, 'transcript_full.jsonl', 'full v1');
    const importAfterFull = hashImport(dbPath);
    const watcherAfterFull = hashWatcher(dbPath);
    assert.equal(importAfterFull, importBase, 'importHash ignores transcript_full.jsonl');
    assert.notEqual(watcherAfterFull, watcherAfterCompact, 'watcherHash flips when transcript_full.jsonl appears');

    fs.appendFileSync(compactPath, JSON.stringify({
      step_index: 2,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-01T10:00:08Z',
      content: 'redundant compact update',
    }) + '\n');
    assert.equal(
      hashWatcher(dbPath),
      watcherAfterFull,
      'changing transcript.jsonl when transcript_full.jsonl exists does not change watcherHash',
    );
    assert.equal(hashImport(dbPath), importBase, 'changing transcript.jsonl does not change importHash');

    const db = getDb();
    const firstSync = syncAntigravitySessionFileDetailed(db, dbPath, {
      parserVersion: antigravityHarnessAdapter.watcherParserVersion,
      importParserVersion: antigravityHarnessAdapter.importParserVersion,
    });
    assert.equal(firstSync.result, 'parsed');

    const watchedRow = db.prepare('SELECT file_hash FROM watched_files WHERE file_path = ?')
      .get(dbPath) as { file_hash: string } | undefined;
    const importRow = db.prepare('SELECT file_hash FROM import_state WHERE file_path = ?')
      .get(dbPath) as { file_hash: string } | undefined;
    assert.equal(watchedRow?.file_hash, watcherAfterFull, 'watched_files stores watcherHash');
    assert.equal(importRow?.file_hash, importBase, 'import_state stores importHash');

    const impResults = antigravityHarnessAdapter.importAll(db, { antigravityDir: home });
    assert.equal(impResults.length, 1);
    assert.equal(impResults[0]?.skippedUnchanged, true, 'importAll skips unchanged after watcher sync');

    writeTranscriptFile(home, id, 'transcript_full.jsonl', 'full v2 with extra content');
    const watcherAfterFullV2 = hashWatcher(dbPath);
    assert.notEqual(watcherAfterFullV2, watcherAfterFull, 'changing transcript_full.jsonl flips watcherHash');
    assert.equal(hashImport(dbPath), importBase, 'changing transcript_full.jsonl does not flip importHash');

    const transcriptOnlySync = syncAntigravitySessionFileDetailed(db, dbPath, {
      parserVersion: antigravityHarnessAdapter.watcherParserVersion,
      importParserVersion: antigravityHarnessAdapter.importParserVersion,
    });
    assert.equal(transcriptOnlySync.result, 'parsed', 'transcript update re-parses watcher projection');
    assert.equal(transcriptOnlySync.ingestedEvents, undefined, 'transcript-only update skips event re-import');
  });

  test('WAL-only update invalidates stat stamp and re-syncs both watcher and import', () => {
    const home = path.join(tempDir, 'wal-invalidation');
    const id = '10000000-0000-4000-8000-000000000002';
    const dbPath = createConversationDb(home, id, { wal: true });
    writeTranscriptFile(home, id, 'transcript_full.jsonl', 'wal session');

    const db = getDb();
    const initial = syncAntigravitySessionFileDetailed(db, dbPath, {
      parserVersion: antigravityHarnessAdapter.watcherParserVersion,
      importParserVersion: antigravityHarnessAdapter.importParserVersion,
    });
    assert.equal(initial.result, 'parsed');
    const importBefore = hashImport(dbPath);
    const watcherBefore = hashWatcher(dbPath);

    const writer = new Database(dbPath);
    try {
      writer.pragma('wal_autocheckpoint = 0');
      writer.prepare('INSERT INTO steps(idx, step_type, status, step_payload, metadata) VALUES (?, ?, ?, ?, ?)')
        .run(2, 28, 3, stepBlob(28, 28), metaBlob(1796100020));
      writer.prepare('INSERT INTO gen_metadata(idx, data) VALUES (?, ?)')
        .run(1, genBlob('gemini-4-neon', 3100, 220, 1796100020, `msg-${id}-1`));

      assert.notEqual(hashImport(dbPath), importBefore, 'WAL-only write invalidates import stat stamp');
      assert.notEqual(hashWatcher(dbPath), watcherBefore, 'WAL-only write invalidates watcher stat stamp');

      const resync = syncAntigravitySessionFileDetailed(db, dbPath, {
        parserVersion: antigravityHarnessAdapter.watcherParserVersion,
        importParserVersion: antigravityHarnessAdapter.importParserVersion,
      });
      assert.equal(resync.result, 'parsed');
      assert.ok((resync.ingestedEvents?.length ?? 0) >= 1, 'WAL-only update ingests new events');
    } finally {
      writer.close();
    }
  });

  test('a same-size in-place rewrite that keeps the cached modification time changes both hashes', () => {
    const home = path.join(tempDir, 'same-tick-rewrite');
    const id = '10000000-0000-4000-8000-000000000009';
    const dbPath = createConversationDb(home, id);
    const transcriptPath = writeTranscriptFile(home, id, 'transcript_full.jsonl', 'same tick session');
    const tick = new Date();
    fs.utimesSync(dbPath, tick, tick);
    fs.utimesSync(transcriptPath, tick, tick);
    const before = fs.statSync(dbPath, { bigint: true });
    const importBefore = hashImport(dbPath);
    const watcherBefore = hashWatcher(dbPath);

    const writer = new Database(dbPath);
    try {
      writer.prepare('UPDATE gen_metadata SET data = ? WHERE idx = 0')
        .run(genBlob('gemini-4-neon', 3000, 150, 1796100005, `msg-${id}-0`));
    } finally {
      writer.close();
    }
    fs.utimesSync(dbPath, tick, tick);
    const rewritten = fs.statSync(dbPath, { bigint: true });
    assert.deepEqual([rewritten.ino, rewritten.size, rewritten.mtimeNs], [before.ino, before.size, before.mtimeNs]);

    assert.notEqual(hashImport(dbPath), importBefore, 'import hash reflects the rewritten row');
    assert.notEqual(hashWatcher(dbPath), watcherBefore, 'watcher hash reflects the rewritten row');

    ageFixtureFiles(path.dirname(dbPath));
    const watcherAfterRow = hashWatcher(dbPath);
    const transcriptBefore = fs.statSync(transcriptPath, { bigint: true });
    writeTranscriptFile(home, id, 'transcript_full.jsonl', 'SAME TICK SESSION');
    fs.utimesSync(transcriptPath, tick, tick);
    const transcriptRewritten = fs.statSync(transcriptPath, { bigint: true });
    assert.deepEqual([transcriptRewritten.ino, transcriptRewritten.size, transcriptRewritten.mtimeNs],
      [transcriptBefore.ino, transcriptBefore.size, transcriptBefore.mtimeNs]);
    assert.notEqual(hashWatcher(dbPath), watcherAfterRow, 'watcher hash reflects the rewritten transcript');
  });

  test('a same-size rewrite through a freshly written conversation WAL changes the import hash', () => {
    const home = path.join(tempDir, 'same-tick-conversation-wal');
    const id = '10000000-0000-4000-8000-00000000000a';
    const dbPath = createConversationDb(home, id, { wal: true });
    const walPath = `${dbPath}-wal`;
    writeTranscriptFile(home, id, 'transcript_full.jsonl', 'conversation wal session');
    ageFixtureFiles(home);

    const writer = new Database(dbPath);
    try {
      writer.pragma('wal_autocheckpoint = 0');
      writer.prepare('UPDATE gen_metadata SET data = ? WHERE idx = 0')
        .run(genBlob('gemini-4-neon', 3000, 150, 1796100005, `msg-${id}-0`));
      const aged = new Date(Date.now() - 60_000);
      const tick = new Date();
      fs.utimesSync(dbPath, aged, aged);
      fs.utimesSync(walPath, tick, tick);
      const dbBefore = fs.statSync(dbPath, { bigint: true });
      const walBefore = fs.statSync(walPath, { bigint: true });
      assert.ok(walBefore.size > 0n, 'the WAL holds uncheckpointed frames');
      const importBefore = hashImport(dbPath);

      writer.pragma('wal_checkpoint(PASSIVE)');
      writer.prepare('UPDATE gen_metadata SET data = ? WHERE idx = 0')
        .run(genBlob('gemini-4-neon', 4000, 150, 1796100005, `msg-${id}-0`));
      fs.utimesSync(dbPath, aged, aged);
      fs.utimesSync(walPath, tick, tick);
      const dbAfter = fs.statSync(dbPath, { bigint: true });
      const walAfter = fs.statSync(walPath, { bigint: true });
      assert.deepEqual([dbAfter.ino, dbAfter.size, dbAfter.mtimeNs], [dbBefore.ino, dbBefore.size, dbBefore.mtimeNs]);
      assert.deepEqual([walAfter.ino, walAfter.size, walAfter.mtimeNs], [walBefore.ino, walBefore.size, walBefore.mtimeNs]);

      assert.notEqual(hashImport(dbPath), importBefore, 'import hash reflects the row rewritten through the WAL');
    } finally {
      writer.close();
    }
  });

  test('a same-size rewrite through a freshly written conversation_summaries.db WAL changes the import hash', () => {
    const home = path.join(tempDir, 'same-tick-summary-wal');
    const id = '10000000-0000-4000-8000-00000000000b';
    const dbPath = createConversationDb(home, id);
    writeTranscriptFile(home, id, 'transcript_full.jsonl', 'summary wal session');
    const summaryPath = writeSummaryRows(home, [{ id, title: 'Title A' }], { wal: true, checkpoint: true });
    const summaryWalPath = `${summaryPath}-wal`;
    ageFixtureFiles(home);

    const writer = new Database(summaryPath);
    try {
      writer.pragma('wal_autocheckpoint = 0');
      writer.prepare('UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?').run('Title B', id);
      const aged = new Date(Date.now() - 60_000);
      const tick = new Date();
      fs.utimesSync(summaryPath, aged, aged);
      fs.utimesSync(summaryWalPath, tick, tick);
      const summaryBefore = fs.statSync(summaryPath, { bigint: true });
      const walBefore = fs.statSync(summaryWalPath, { bigint: true });
      assert.ok(walBefore.size > 0n, 'the summary WAL holds uncheckpointed frames');
      const importBefore = hashImport(dbPath);

      writer.pragma('wal_checkpoint(PASSIVE)');
      writer.prepare('UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?').run('Title C', id);
      fs.utimesSync(summaryPath, aged, aged);
      fs.utimesSync(summaryWalPath, tick, tick);
      const summaryAfter = fs.statSync(summaryPath, { bigint: true });
      const walAfter = fs.statSync(summaryWalPath, { bigint: true });
      assert.deepEqual([summaryAfter.ino, summaryAfter.size, summaryAfter.mtimeNs],
        [summaryBefore.ino, summaryBefore.size, summaryBefore.mtimeNs]);
      assert.deepEqual([walAfter.ino, walAfter.size, walAfter.mtimeNs], [walBefore.ino, walBefore.size, walBefore.mtimeNs]);

      assert.notEqual(hashImport(dbPath), importBefore, 'import hash reflects the summary rewritten through the WAL');
    } finally {
      writer.close();
    }
  });

  test('batched summary lookup opens conversation_summaries.db once and steady-state fast-skip avoids disk/SQLite reads', () => {
    const home = path.join(tempDir, 'batched-fast-skip');
    const count = 8;
    const rows: Array<{ id: string; title: string }> = [];
    for (let i = 0; i < count; i++) {
      const id = `20000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
      createConversationDb(home, id, { wal: true });
      writeTranscriptFile(home, id, 'transcript_full.jsonl', `batched session ${i}`);
      writeTranscriptFile(home, id, 'transcript.jsonl', `compact ${i}`);
      rows.push({ id, title: `Title ${i}` });
    }
    writeSummaryRows(home, rows, { wal: true, checkpoint: true });
    ageFixtureFiles(home);

    const db = getDb();
    let summaryOpens = 0;
    let readCalls = 0;
    const origPragma = Database.prototype.pragma;
    const origReadFileSync = fs.readFileSync;

    Database.prototype.pragma = function patchedPragma(source: string, options?: { simple?: boolean }) {
      if (source === 'query_only = ON' && (this as Database.Database).name.endsWith('conversation_summaries.db')) {
        summaryOpens++;
      }
      return origPragma.call(this, source, options);
    };
    (fs as unknown as { readFileSync: typeof fs.readFileSync }).readFileSync = function patchedRead(
      ...args: Parameters<typeof fs.readFileSync>
    ) {
      readCalls++;
      return origReadFileSync.apply(fs, args);
    } as typeof fs.readFileSync;

    try {
      const first = syncAllAntigravityFiles(db, home, {
        parserVersion: antigravityHarnessAdapter.watcherParserVersion,
        importParserVersion: antigravityHarnessAdapter.importParserVersion,
      });
      assert.equal(first.parsed, count);
      assert.equal(summaryOpens, 1, 'cold initial sweep opens conversation_summaries.db exactly once for N conversations');

      summaryOpens = 0;
      readCalls = 0;
      const second = syncAllAntigravityFiles(db, home, {
        parserVersion: antigravityHarnessAdapter.watcherParserVersion,
        importParserVersion: antigravityHarnessAdapter.importParserVersion,
      });
      assert.equal(second.parsed, 0);
      assert.equal(second.skipped, count);
      assert.equal(summaryOpens, 0, 'warmed steady-state sweep opens conversation_summaries.db zero times');
      assert.equal(readCalls, 0, 'warmed steady-state sweep performs zero readFileSync calls');

      resetAntigravityHashCache();
      summaryOpens = 0;
      readCalls = 0;
      const coldAgain = syncAllAntigravityFiles(db, home, {
        parserVersion: antigravityHarnessAdapter.watcherParserVersion,
        importParserVersion: antigravityHarnessAdapter.importParserVersion,
      });
      assert.equal(coldAgain.parsed, 0);
      assert.equal(coldAgain.skipped, count);
      assert.equal(summaryOpens, 1, 'cold steady-state sweep after cache reset opens conversation_summaries.db once');
      assert.ok(readCalls > 0, 'cold steady-state sweep confirms content hashes from disk');
    } finally {
      Database.prototype.pragma = origPragma;
      (fs as unknown as { readFileSync: typeof fs.readFileSync }).readFileSync = origReadFileSync;
    }
  });

  test('antigravity-usage-repair writes importHash matching import_state when transcripts exist', () => {
    const home = path.join(tempDir, 'repair-hash-parity');
    const id = '30000000-0000-4000-8000-000000000001';
    const dbPath = createConversationDb(home, id, { inputTokens: 4500 });
    writeSummaryRows(home, [{ id, title: 'Repair Parity' }]);
    writeTranscriptFile(home, id, 'transcript_full.jsonl', 'repair transcript content');

    const db = getDb();
    syncAntigravitySessionFileDetailed(db, dbPath, {
      parserVersion: antigravityHarnessAdapter.watcherParserVersion,
      importParserVersion: antigravityHarnessAdapter.importParserVersion,
    });

    db.prepare(`
      UPDATE events
      SET tokens_in = 1, source_ref = NULL
      WHERE session_id = ? AND event_type = 'llm_response'
    `).run(id);
    db.prepare('UPDATE import_state SET file_hash = ? WHERE file_path = ?').run('stale-hash', dbPath);

    const report = repairAntigravityImportUsage(db, {
      apply: true,
      antigravityDir: home,
    });
    assert.equal(report.sessions_changed, 1);

    const state = db.prepare('SELECT file_hash FROM import_state WHERE file_path = ?')
      .get(dbPath) as { file_hash: string } | undefined;
    assert.equal(state?.file_hash, hashImport(dbPath), 'repair writes importHash to import_state');
    assert.notEqual(state?.file_hash, hashWatcher(dbPath), 'import_state hash differs from watcherHash when transcript exists');

    const followUp = antigravityHarnessAdapter.importAll(db, { antigravityDir: home });
    assert.equal(followUp[0]?.skippedUnchanged, true, 'importAll skips repaired file without re-import');
  });

  test('watcher ignores .db-shm touches and triggers targeted refresh on summary-only WAL updates', async () => {
    const home = path.join(tempDir, 'watcher-hygiene');
    const idA = '40000000-0000-4000-8000-000000000001';
    const idB = '40000000-0000-4000-8000-000000000002';
    const idExcluded = '40000000-0000-4000-8000-000000000003';
    const idMissing = '40000000-0000-4000-8000-000000000004';

    const dbA = createConversationDb(home, idA, { wal: true });
    const dbB = createConversationDb(home, idB, { wal: true });
    createConversationDb(home, idExcluded, { wal: true });
    const summaryPath = writeSummaryRows(
      home,
      [
        { id: idA, title: 'Conv A v1' },
        { id: idB, title: 'Conv B v1' },
        { id: idExcluded, title: 'Conv Excluded v1' },
      ],
      { wal: true, checkpoint: true },
    );

    const changed: string[] = [];
    const handle = antigravityHarnessAdapter.createWatchers({
      rootDir: home,
      excludePatterns: [`${idExcluded}.db`],
      onFileChange: (filePath) => {
        changed.push(filePath);
      },
      isActive: () => true,
    });

    const controller = new AbortController();
    try {
      await handle.waitForReady(controller.signal);
      changed.length = 0;

      fs.writeFileSync(`${dbA}-shm`, Buffer.from('shm-read-mark-1'));
      await new Promise((resolve) => setTimeout(resolve, 750));
      fs.writeFileSync(`${dbA}-shm`, Buffer.from('shm-read-mark-2-longer'));
      await new Promise((resolve) => setTimeout(resolve, 750));
      assert.deepEqual(changed, [], '.db-shm touches must not trigger onFileChange');

      const summaryDb = new Database(summaryPath);
      try {
        summaryDb.pragma('journal_mode = WAL');
        summaryDb.pragma('wal_autocheckpoint = 0');
        summaryDb.prepare('UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?')
          .run('Conv A v2', idA);
        summaryDb.prepare('UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?')
          .run('Conv Excluded v2', idExcluded);
        summaryDb.prepare(`
          INSERT INTO conversation_summaries (conversation_id, title, preview, workspace_uris)
          VALUES (?, ?, ?, ?)
        `).run(idMissing, 'Missing DB', 'Preview', '[]');

        await waitFor(() => changed.includes(dbA), 4000, 50);
        await new Promise((resolve) => setTimeout(resolve, 650));
        assert.deepEqual(
          [...new Set(changed)],
          [dbA],
          'summary WAL update invokes onFileChange ONLY for existing, non-excluded changed conversation DB',
        );
      } finally {
        summaryDb.close();
      }

      changed.length = 0;
      const writerB = new Database(dbB);
      try {
        writerB.pragma('wal_autocheckpoint = 0');
        writerB.prepare('INSERT INTO steps(idx, step_type, status, step_payload, metadata) VALUES (?, ?, ?, ?, ?)')
          .run(2, 28, 3, stepBlob(28, 28), metaBlob(1796100099));
        await waitFor(() => changed.includes(dbB), 4000, 50);
      } finally {
        writerB.close();
      }
    } finally {
      await handle.close();
    }
  });

  test('batched summary loader reloads when conversation_summaries.db changes mid-sweep', () => {
    const home = path.join(tempDir, 'summary-loader-invalidation');
    const id1 = '50000000-0000-4000-8000-000000000001';
    const id2 = '50000000-0000-4000-8000-000000000002';
    const db1 = createConversationDb(home, id1, { wal: true });
    const db2 = createConversationDb(home, id2, { wal: true });
    const summaryPath = writeSummaryRows(
      home,
      [
        { id: id1, title: 'Sweep Conv 1' },
        { id: id2, title: 'Sweep Conv 2 v1' },
      ],
      { wal: true, checkpoint: true },
    );

    const loader = createAntigravitySummaryLoader();
    assert.equal(loader.get(db1, id1)?.title, 'Sweep Conv 1');
    const hashBeforeUpdate = hashWatcher(db2, { summaryLoader: loader });

    const summaryDb = new Database(summaryPath);
    try {
      summaryDb.pragma('journal_mode = WAL');
      summaryDb.pragma('wal_autocheckpoint = 0');
      summaryDb.prepare('UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?')
        .run('Sweep Conv 2 v2', id2);

      assert.equal(
        loader.get(db2, id2)?.title,
        'Sweep Conv 2 v2',
        'summary loader reloads when conversation_summaries.db-wal changes mid-sweep',
      );
      assert.notEqual(
        hashWatcher(db2, { summaryLoader: loader }),
        hashBeforeUpdate,
        'mid-sweep hash uses fresh summary rather than stale batched map',
      );
    } finally {
      summaryDb.close();
    }
  });

  test('failed summary read is not cached and does not pass preloadedSummary=null into snapshot sync', () => {
    const home = path.join(tempDir, 'summary-read-failure');
    const id = '60000000-0000-4000-8000-000000000001';
    const dbPath = createConversationDb(home, id);
    const summaryPath = writeSummaryRows(home, [{ id, title: 'Protected Title', workspace: 'file:///Users/example/Dev/protected-proj' }]);

    const db = getDb();
    const initial = syncAntigravitySessionFileDetailed(db, dbPath, {
      parserVersion: antigravityHarnessAdapter.watcherParserVersion,
      importParserVersion: antigravityHarnessAdapter.importParserVersion,
    });
    assert.equal(initial.result, 'parsed');
    const expectedWatcherHash = hashWatcher(dbPath);
    const expectedImportHash = hashImport(dbPath);

    const beforeRow = db.prepare('SELECT project, first_message FROM browsing_sessions WHERE id = ?')
      .get(id) as { project: string | null; first_message: string | null };
    assert.equal(beforeRow.project, 'protected-proj');
    assert.equal(beforeRow.first_message, 'Protected Title');

    resetAntigravityHashCache();
    const locker = new Database(summaryPath);
    try {
      locker.exec('BEGIN EXCLUSIVE');

      const lockedWatcherHash = hashWatcher(dbPath, { retryDelaysMs: [], busyTimeoutMs: 1 });
      const lockedImportHash = hashImport(dbPath, { retryDelaysMs: [], busyTimeoutMs: 1 });
      assert.notEqual(lockedWatcherHash, expectedWatcherHash);
      assert.notEqual(lockedImportHash, expectedImportHash);

      resetAntigravityHashCache();
      const failedSync = syncAntigravitySessionFileDetailed(db, dbPath, {
        force: true,
        parserVersion: antigravityHarnessAdapter.watcherParserVersion,
        importParserVersion: antigravityHarnessAdapter.importParserVersion,
      });
      assert.equal(failedSync.result, 'error', 'locked summary DB must fail snapshot sync instead of passing preloadedSummary=null');

      const duringLockRow = db.prepare('SELECT project, first_message FROM browsing_sessions WHERE id = ?')
        .get(id) as { project: string | null; first_message: string | null };
      assert.equal(duringLockRow.project, 'protected-proj', 'existing project metadata preserved on summary lock');
      assert.equal(duringLockRow.first_message, 'Protected Title', 'existing title metadata preserved on summary lock');
    } finally {
      locker.exec('ROLLBACK');
      locker.close();
    }

    assert.equal(
      hashWatcher(dbPath),
      expectedWatcherHash,
      'failed summary read must not poison watcher stat-stamp cache',
    );
    assert.equal(
      hashImport(dbPath),
      expectedImportHash,
      'failed summary read must not poison import stat-stamp cache',
    );
  });

  test('unparseable non-empty transcript_full.jsonl falls back to transcript.jsonl for hashing, fast-skip, sync, and brain watcher', async () => {
    const home = path.join(tempDir, 'transcript-full-fallback');
    const id = '70000000-0000-4000-8000-000000000001';
    const dbPath = createConversationDb(home, id);
    const compactPath = writeTranscriptFile(home, id, 'transcript.jsonl', 'compact fallback v1');
    const fullPath = path.join(home, 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl');
    fs.writeFileSync(fullPath, '{truncated-incomplete-json-line');

    const db = getDb();
    const initial = syncAntigravitySessionFileDetailed(db, dbPath, {
      parserVersion: antigravityHarnessAdapter.watcherParserVersion,
      importParserVersion: antigravityHarnessAdapter.importParserVersion,
    });
    assert.equal(initial.result, 'parsed');
    const initialMessages = db.prepare('SELECT COUNT(*) AS c FROM messages WHERE session_id = ?')
      .get(id) as { c: number };
    assert.equal(initialMessages.c, 2);

    const hashBeforeAppend = hashWatcher(dbPath);
    const changed: string[] = [];
    const handle = antigravityHarnessAdapter.createWatchers({
      rootDir: home,
      excludePatterns: [],
      onFileChange: (filePath) => {
        changed.push(filePath);
      },
      isActive: () => true,
    });
    const controller = new AbortController();
    try {
      await handle.waitForReady(controller.signal);
      changed.length = 0;

      fs.appendFileSync(compactPath, JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-01T10:00:09Z',
        content: 'compact fallback v2 appended',
      }) + '\n');

      await waitFor(() => changed.includes(dbPath), 4000, 50);

      const hashAfterAppend = hashWatcher(dbPath);
      assert.notEqual(
        hashAfterAppend,
        hashBeforeAppend,
        'appending transcript.jsonl must flip watcherHash when transcript_full.jsonl is unparseable',
      );

      const resync = syncAntigravitySessionFileDetailed(db, dbPath, {
        parserVersion: antigravityHarnessAdapter.watcherParserVersion,
        importParserVersion: antigravityHarnessAdapter.importParserVersion,
      });
      assert.equal(resync.result, 'parsed');
      const afterMessages = db.prepare('SELECT COUNT(*) AS c FROM messages WHERE session_id = ?')
        .get(id) as { c: number };
      assert.equal(afterMessages.c, 3, 'sync picks up appended compact transcript message');

      writeTranscriptFile(home, id, 'transcript_full.jsonl', 'full recovered v1');
      const hashAfterFullFixed = hashWatcher(dbPath);
      assert.notEqual(hashAfterFullFixed, hashAfterAppend, 'fixing transcript_full.jsonl flips watcherHash');

      fs.appendFileSync(compactPath, JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-01T10:00:12Z',
        content: 'ignored once full is usable',
      }) + '\n');
      assert.equal(
        hashWatcher(dbPath),
        hashAfterFullFixed,
        'once transcript_full.jsonl is parseable, further transcript.jsonl edits do not flip watcherHash',
      );
    } finally {
      await handle.close();
    }
  });
});
