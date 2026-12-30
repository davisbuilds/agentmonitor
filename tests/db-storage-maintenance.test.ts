import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import SqliteDatabase, { type Database } from 'better-sqlite3';
import type * as StorageModule from '../src/db/storage.js';
import type * as DetailedStorageModule from '../src/db/detailed-storage.js';
import type * as SchemaModule from '../src/db/schema.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-storage-maintenance-'));
process.env.AGENTMONITOR_DB_PATH = path.join(dir, 'test.db');
let closeDb: (() => void) | undefined;
let db: Database;
let storage: typeof StorageModule;
let detailedStorage: typeof DetailedStorageModule;
let schema: typeof SchemaModule;

const WORDS = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet'];

function messageContent(i: number): string {
  return Array.from({ length: 40 }, (_, j) => `${WORDS[(i + j) % WORDS.length]}${(i * 7 + j) % 97}`).join(' ');
}

// WHY: Disable automerge so the small fixture reproduces old postings that would survive ordinary
// incremental merges.
function rewriteSession(times: number): void {
  db.exec("INSERT INTO messages_fts(messages_fts, rank) VALUES('automerge', 0)");
  db.exec("INSERT INTO messages_fts(messages_fts, rank) VALUES('crisismerge', 64)");
  const insert = db.prepare('INSERT INTO messages (session_id, ordinal, role, content) VALUES (?, ?, ?, ?)');
  for (let pass = 0; pass < times; pass++) {
    db.transaction(() => {
      db.prepare('DELETE FROM messages WHERE session_id = ?').run('bloated');
      for (let i = 0; i < 100; i++) insert.run('bloated', i, 'user', messageContent(i));
    })();
  }
}

function matches(term: string): number {
  return (db.prepare('SELECT COUNT(*) AS c FROM messages_fts WHERE messages_fts MATCH ?').get(term) as { c: number }).c;
}

before(async () => {
  const connection = await import('../src/db/connection.js');
  closeDb = connection.closeDb;
  schema = await import('../src/db/schema.js');
  schema.initSchema();
  db = connection.getDb();
  assert.equal(db.name, process.env.AGENTMONITOR_DB_PATH);
  storage = await import('../src/db/storage.js');
  detailedStorage = await import('../src/db/detailed-storage.js');
});

after(() => {
  closeDb?.();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a stepwise merge reclaims dead search-index entries without changing results', async () => {
  rewriteSession(30);
  const expected = { alpha: matches('alpha3'), golf: matches('golf50'), absent: matches('zulu') };
  const bloated = storage.searchIndexBytes(db);
  let pauses = 0;

  const result = await storage.mergeSearchIndex(db, { pages: 4, pause: async () => { pauses++; } });

  const merged = storage.searchIndexBytes(db);
  schema.rebuildMessageSearchIndex(db);
  const rebuilt = storage.searchIndexBytes(db);
  assert.ok(merged <= rebuilt * 1.25, `merged ${merged} bytes, rebuilt ${rebuilt}`);
  assert.ok(bloated >= merged * 3, `bloated ${bloated} bytes, merged ${merged}`);
  assert.equal(result.completed, true);
  assert.ok(result.steps > 1, `steps ${result.steps}`);
  assert.equal(pauses, result.steps - 1);
  assert.deepEqual({ alpha: matches('alpha3'), golf: matches('golf50'), absent: matches('zulu') }, expected);
  assert.ok(expected.alpha > 0 && expected.golf > 0);

  assert.deepEqual(await storage.mergeSearchIndex(db), { steps: 1, completed: true });
});

test('a stepwise merge stops between steps when asked', async () => {
  rewriteSession(30);
  let checks = 0;
  const result = await storage.mergeSearchIndex(db, { pages: 1, shouldStop: () => ++checks > 2 });
  assert.deepEqual(result, { steps: 2, completed: false });

  rewriteSession(30);
  assert.deepEqual(await storage.mergeSearchIndex(db, { pages: 1, maxSteps: 3 }), { steps: 3, completed: false });
});

async function until(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!condition()) {
    if (performance.now() > deadline) throw new Error('condition not met in time');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

test('the server-side maintenance merges the index on its schedule', async () => {
  rewriteSession(30);
  const bloated = storage.searchIndexBytes(db);
  const logs: string[] = [];
  const maintenance = storage.startSearchIndexMaintenance({
    db: () => db, initialDelayMs: 1, intervalMs: 60_000, pauseMs: 1, pages: 4, log: message => logs.push(message),
  });
  try {
    await until(() => logs.length > 0);
    assert.match(logs[0], /merged the search index in \d+ steps/);
    assert.ok(storage.searchIndexBytes(db) * 3 <= bloated);
  } finally {
    await maintenance.stop();
  }
});

test('stopping the maintenance ends a run in progress and cancels later ones', async () => {
  rewriteSession(30);
  let runs = 0;
  const logs: string[] = [];
  const maintenance = storage.startSearchIndexMaintenance({
    db: () => { runs++; return db; }, initialDelayMs: 1, intervalMs: 20, pauseMs: 200, pages: 1, log: message => logs.push(message),
  });
  // WHY: Interrupt between working steps so the fixture exercises a partial merge instead of an
  // untouched or finished one.
  await until(() => runs > 0);
  await new Promise(resolve => setTimeout(resolve, 250));
  await maintenance.stop();
  assert.equal(logs.length, 1);
  assert.match(logs[0], /merged the search index in \d+ steps/);
  const left = await storage.mergeSearchIndex(db, { pages: 1 });
  assert.ok(left.steps > 1, `the stopped run left work: ${left.steps} steps`);
  const started = runs;
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(runs, started, 'no run after stop');
});

test('a failed maintenance run is logged, not thrown', async () => {
  const logs: string[] = [];
  const maintenance = storage.startSearchIndexMaintenance({
    db: () => { throw new Error('database closed'); }, initialDelayMs: 1, intervalMs: 60_000, log: message => logs.push(message),
  });
  try {
    await until(() => logs.length > 0);
    assert.match(logs[0], /search index merge failed: database closed/);
  } finally {
    await maintenance.stop();
  }
});

test('detailed storage reports the locked snapshot, including physical pages and eligible bloat', () => {
  const at = '2026-11-28T12:00:00Z';
  const twin = '00000000-0000-0000-0000-000000000111';
  const rollout = `rollout-2026-11-28T12-00-00-${twin}`;
  const seedSession = db.prepare(`
    INSERT INTO browsing_sessions (id, agent, integration_mode, fidelity, message_count, user_message_count)
    VALUES (?, 'codex', ?, ?, ?, ?)
  `);
  seedSession.run('storage-fixture', 'codex-otel', 'summary', 0, 0);
  seedSession.run(twin, 'codex-import', 'summary', 0, 0);
  seedSession.run(rollout, 'codex-jsonl', 'full', 1, 1);
  db.prepare(`
    INSERT INTO messages (session_id, ordinal, role, content, timestamp)
    VALUES (?, 0, 'user', ?, ?)
  `).run(rollout, JSON.stringify([{ type: 'text', text: 'fixture search token' }]), at);

  const turn = db.prepare("INSERT INTO session_turns (session_id, agent_type, source_turn_id, created_at) VALUES (?, 'codex', ?, ?)");
  const item = db.prepare('INSERT INTO session_items (session_id, turn_id, kind, payload_json) VALUES (?, ?, ?, ?)');
  const danglingId = turn.run('storage-fixture', 'codex-event:999999', at).lastInsertRowid;
  item.run('storage-fixture', danglingId, 'tool_result', '{"text":"dangling fixture"}');
  turn.run('storage-fixture', 'empty-turn', at);
  const orphanId = turn.run('storage-orphan', 'orphan-turn', at).lastInsertRowid;
  item.run('storage-orphan', orphanId, 'tool_result', '{"text":"orphan fixture"}');
  item.run(rollout, null, 'user_message', '{"text":"fixture search token"}');

  const event = db.prepare("INSERT INTO events (session_id, agent_type, event_type, source, metadata) VALUES (?, 'codex', ?, ?, ?)");
  event.run(twin, 'llm_response', 'import', '{}');
  const otelMetadata = { otel_event_name: 'codex.tool_result', output: '📁'.repeat(2_000), content_preview: '📁'.repeat(250) };
  event.run('storage-fixture', 'tool_use', 'otel', JSON.stringify(otelMetadata));
  event.run('storage-fixture', 'tool_use', 'otel', '{"otel_event_name":"codex.tool_result",');

  db.exec(`
    CREATE TABLE storage_detail_fixture (value TEXT);
    CREATE INDEX storage_detail_index ON storage_detail_fixture(value);
    INSERT INTO storage_detail_fixture VALUES (hex(zeroblob(100000)));
    CREATE TABLE storage_free_fixture (value TEXT);
    INSERT INTO storage_free_fixture VALUES (hex(zeroblob(100000)));
    DROP TABLE storage_free_fixture;
  `);
  const dbPath = process.env.AGENTMONITOR_DB_PATH!;
  assert.equal(fs.realpathSync.native(db.name), fs.realpathSync.native(dbPath));
  const read = new SqliteDatabase(dbPath, { readonly: true, fileMustExist: true });
  try {
    const base = storage.readStorageReport(read);
    const physical = read.prepare("SELECT SUM(pgsize) AS bytes, COUNT(*) AS pages FROM dbstat").get() as {
      bytes: number;
      pages: number;
    };
    assert.ok(base.free_pages > 0);
    assert.deepEqual(Object.keys(base), [
      'database_bytes', 'wal_bytes', 'page_size', 'free_pages', 'free_bytes', 'search_index_bytes',
    ]);

    db.exec('BEGIN IMMEDIATE');
    const uncommitted = turn.run('storage-fixture', 'uncommitted-empty-turn', at);
    const report = detailedStorage.readDetailedStorageReport(read);
    const { table_pages, table_bytes, index_pages, index_bytes, top_tables, top_indexes, bloat, next_commands, ...defaultFields } = report;
    assert.deepEqual(defaultFields, base);
    assert.equal(table_pages + index_pages, physical.pages);
    assert.equal(table_bytes + index_bytes, physical.bytes);
    assert.equal(table_pages * base.page_size, table_bytes);
    assert.equal(index_pages * base.page_size, index_bytes);
    assert.ok(top_tables.length > 1);
    assert.ok(top_indexes.length > 1);
    for (const [objects, type] of [[top_tables, 'table'], [top_indexes, 'index']] as const) {
      assert.ok(objects.every(row => row.type === type && row.pages * base.page_size === row.bytes));
      assert.deepEqual(objects, [...objects].sort((a, b) => b.bytes - a.bytes || (a.name < b.name ? -1 : 1)));
    }
    assert.ok(top_tables.some(row => row.name === 'storage_detail_fixture' && row.tbl_name === 'storage_detail_fixture'));
    assert.ok(top_indexes.some(row => row.name === 'storage_detail_index' && row.tbl_name === 'storage_detail_fixture'));
    assert.deepEqual(Object.fromEntries(Object.entries(bloat).map(([name, value]) => [name, value.rows])), {
      dangling_codex_turns: 1,
      empty_turns: 1,
      orphaned_live: 2,
      codex_import_twins: 1,
      oversized_otel_tool_results: 1,
    });
    assert.equal(bloat.dangling_codex_turns.bytes_reclaimable,
      8 + Buffer.byteLength(`storage-fixturecodexcodex-event:999999${at}`)
      + 24 + Buffer.byteLength('storage-fixturetool_result{"text":"dangling fixture"}'));
    assert.equal(bloat.empty_turns.bytes_reclaimable, 8 + Buffer.byteLength(`storage-fixturecodexempty-turn${at}`));
    assert.equal(bloat.orphaned_live.bytes_reclaimable,
      8 + Buffer.byteLength(`storage-orphancodexorphan-turn${at}`)
      + 24 + Buffer.byteLength('storage-orphantool_result{"text":"orphan fixture"}'));
    assert.equal(bloat.codex_import_twins.bytes_reclaimable, 40 + Buffer.byteLength(`${twin}codexcodex-importsummary`));
    assert.equal(bloat.oversized_otel_tool_results.bytes_reclaimable,
      Buffer.byteLength(JSON.stringify(otelMetadata))
      - Buffer.byteLength(JSON.stringify({ otel_event_name: 'codex.tool_result', output: '📁'.repeat(256) })));
    assert.deepEqual(bloat.oversized_otel_tool_results.skipped,
      { invalid_metadata: 1, skill_evidence: 0, structured_metadata: 0 });
    assert.deepEqual(next_commands, [
      'amon database prune-live-bloat',
      'amon database prune-live-bloat --category codex-import-twins',
      'amon database scrub-otel-metadata',
      'amon database compact --backup <path>',
    ]);
    assert.deepEqual(detailedStorage.readDetailedStorageReport(read), report);
    assert.ok(db.prepare('SELECT id FROM session_turns WHERE id = ?').get(uncommitted.lastInsertRowid));
  } finally {
    if (db.inTransaction) db.exec('ROLLBACK');
    read.close();
  }
});
