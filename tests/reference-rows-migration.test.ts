import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import Database from 'better-sqlite3';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-ref-migration-'));
process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'unused.db');

const { initSchema, ensureSchemaForRead } = await import('../src/db/schema.js');
const { DATA_SCHEMA_VERSION, READ_COMPATIBLE_SCHEMA_VERSION, ReferenceConversionPendingError } = await import('../src/db/schema-version.js');
const { parseSessionMessages, insertParsedSession } = await import('../src/parser/claude-code.js');
const { syncClaudeLiveSession } = await import('../src/live/claude-adapter.js');
const { acquireRuntimeOwnership, readRuntimeOwner } = await import('../src/runtime-ownership.js');
const { ITEM_REFERENCE_SELECT, resolveItemRows, convertItemsToReferences } = await import('../src/db/item-references.js');

const handles: Database.Database[] = [];
after(() => {
  for (const handle of handles) if (handle.open) handle.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const long = (label: string) => `${label}: ${'detail '.repeat(40)}`;
let storeCount = 0;

function v34Store(): { db: Database.Database; file: string; dir: string } {
  const dir = path.join(tempDir, `store-${++storeCount}`);
  fs.mkdirSync(dir);
  const file = path.join(dir, 'agentmonitor.db');
  const db = new Database(file);
  handles.push(db);
  initSchema(db, { targetVersion: READ_COMPATIBLE_SCHEMA_VERSION });
  assert.equal(db.pragma('user_version', { simple: true }), READ_COMPATIBLE_SCHEMA_VERSION);
  const lines = [
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: long('Inspect the parser') }] }, timestamp: '2026-11-20T10:00:00.000Z' },
    { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'thinking', thinking: long('Reasoning') },
      { type: 'tool_use', id: 'call-1', name: 'Bash', input: { command: long('git status') } },
    ] }, timestamp: '2026-11-20T10:00:05.000Z' },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-1', content: long('clean'), is_error: false }] }, timestamp: '2026-11-20T10:00:09.000Z' },
  ];
  const jsonl = lines.map(line => JSON.stringify({ sessionId: 'migrating', cwd: '/Users/dev/project', ...line })).join('\n') + '\n';
  const parsed = parseSessionMessages(jsonl, 'migrating', '/tmp/migrating.jsonl');
  db.transaction(() => {
    insertParsedSession(db, parsed, '/tmp/migrating.jsonl', jsonl.length, 'hash');
    syncClaudeLiveSession(db, parsed);
  })();
  assert.equal(db.prepare('SELECT COUNT(*) FROM session_items WHERE ref_message_id IS NOT NULL').pluck().get(), 0, 'v34 writers stay inline');
  return { db, file, dir };
}

const payloads = (db: Database.Database) => {
  const rows = db.prepare(`SELECT id, session_id, payload_json, ${ITEM_REFERENCE_SELECT} FROM session_items ORDER BY id`)
    .all() as Array<{ id: number; session_id: string; payload_json: string }>;
  return resolveItemRows(db, rows).map(row => [row.id, row.payload_json]);
};
const stored = (db: Database.Database) => db.prepare('SELECT id, payload_json, ref_message_id FROM session_items ORDER BY id').all();
const references = (db: Database.Database) => db.prepare('SELECT COUNT(*) FROM session_items WHERE ref_message_id IS NOT NULL').pluck().get() as number;

test('initialization converts a v34 store after a validated rollback backup, and reads are unchanged', () => {
  const { db, dir } = v34Store();
  const before = payloads(db);
  initSchema(db);
  assert.equal(db.pragma('user_version', { simple: true }), DATA_SCHEMA_VERSION);
  assert.equal(references(db), 4);
  assert.deepEqual(payloads(db), before);
  const backup = new Database(path.join(dir, 'backups', 'rollback.db'), { readonly: true });
  try {
    assert.equal(backup.pragma('user_version', { simple: true }), READ_COMPATIBLE_SCHEMA_VERSION, 'the backup is the pre-conversion store');
    assert.equal(backup.prepare('SELECT COUNT(*) FROM session_items WHERE ref_message_id IS NOT NULL').pluck().get(), 0);
  } finally { backup.close(); }
  assert.equal(readRuntimeOwner(db.name), null, 'the conversion releases the ownership it took');

  const after = stored(db);
  initSchema(db);
  assert.equal(convertItemsToReferences(db).converted, 0);
  assert.deepEqual(stored(db), after, 'running again changes nothing');
});

test('a process that does not own the store refuses to convert it, writes nothing, and can still read it', () => {
  const { db, file, dir } = v34Store();
  const canonical = fs.realpathSync(file);
  fs.writeFileSync(`${canonical}.runtime.lock`, JSON.stringify({
    pid: process.ppid, startedAt: new Date().toISOString(), token: crypto.randomUUID(), dbPath: canonical, build: null,
  }));
  try {
    const before = stored(db);
    assert.throws(() => initSchema(db), (error: unknown) => error instanceof ReferenceConversionPendingError && error.ownerPid === process.ppid);
    assert.equal(db.pragma('user_version', { simple: true }), READ_COMPATIBLE_SCHEMA_VERSION);
    assert.deepEqual(stored(db), before);
    assert.equal(fs.existsSync(path.join(dir, 'backups')), false, 'a refused process never writes rollback.db');
    ensureSchemaForRead(db);
    assert.equal(db.pragma('user_version', { simple: true }), READ_COMPATIBLE_SCHEMA_VERSION, 'reads do not convert');
    assert.deepEqual(stored(db), before);
  } finally {
    fs.rmSync(`${canonical}.runtime.lock`, { force: true });
  }
});

test('the owning process converts without claiming again, and keeps its ownership', () => {
  const { db, file } = v34Store();
  const ownership = acquireRuntimeOwnership(file);
  try {
    initSchema(db);
    assert.equal(references(db), 4);
    assert.equal(readRuntimeOwner(file)?.pid, process.pid);
  } finally {
    ownership.release();
  }
  const again = acquireRuntimeOwnership(file);
  again.release();
});

test('a failed rollback backup stops initialization before any row changes', () => {
  const { db, dir } = v34Store();
  fs.writeFileSync(path.join(dir, 'backups'), 'not a directory');
  const before = stored(db);
  assert.throws(() => initSchema(db));
  assert.equal(db.pragma('user_version', { simple: true }), READ_COMPATIBLE_SCHEMA_VERSION);
  assert.deepEqual(stored(db), before);
  assert.equal(readRuntimeOwner(db.name), null, 'ownership is released after the failure');
});

test('an in-memory store and a store without transcript items take no ownership and no backup', () => {
  const memory = new Database(':memory:');
  handles.push(memory);
  initSchema(memory);
  assert.equal(memory.pragma('user_version', { simple: true }), DATA_SCHEMA_VERSION);
  assert.equal(fs.existsSync(path.join(process.cwd(), ':memory:.runtime.lock')), false);

  const dir = path.join(tempDir, 'empty-store');
  fs.mkdirSync(dir);
  const empty = new Database(path.join(dir, 'agentmonitor.db'));
  handles.push(empty);
  initSchema(empty);
  assert.deepEqual(fs.readdirSync(dir).filter(name => name === 'backups' || name.endsWith('.runtime.lock')), []);
});

test('a process killed in the middle of the conversion leaves the store on v34 with every payload intact', () => {
  const { db, file } = v34Store();
  const before = stored(db);
  db.close();
  const child = spawnSync(process.execPath, ['--import', 'tsx', 'tests/helpers/reference-migration-kill-child.ts', file, '2'], {
    env: { ...process.env, AGENTMONITOR_DB_PATH: file }, encoding: 'utf8', timeout: 60_000,
  });
  assert.equal(child.signal, 'SIGKILL', `the child was killed mid-conversion: ${child.stdout}${child.stderr}`);
  assert.doesNotMatch(child.stdout, /finished without being killed/);
  const reopened = new Database(file);
  handles.push(reopened);
  assert.equal(reopened.pragma('user_version', { simple: true }), READ_COMPATIBLE_SCHEMA_VERSION);
  assert.deepEqual(stored(reopened), before);
  for (const lock of fs.readdirSync(path.dirname(file)).filter(name => name.endsWith('.runtime.lock'))) {
    fs.rmSync(path.join(path.dirname(file), lock));
  }
  initSchema(reopened);
  assert.equal(reopened.pragma('user_version', { simple: true }), DATA_SCHEMA_VERSION, 'the next start completes the conversion');
  assert.equal(references(reopened), 4);
});
