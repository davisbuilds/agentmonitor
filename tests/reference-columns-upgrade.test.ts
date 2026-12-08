import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { DATA_SCHEMA_VERSION, READ_COMPATIBLE_SCHEMA_VERSION } from '../src/db/schema-version.js';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-ref-columns-'));
const dbPath = path.join(tempDir, 'test.db');
process.env.AGENTMONITOR_DB_PATH = dbPath;

const { getDb, closeDb } = await import('../src/db/connection.js');
const { initSchema, ensureSchemaForRead } = await import('../src/db/schema.js');
const { ITEM_REFERENCE_COLUMNS } = await import('../src/db/item-references.js');

after(() => {
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const columns = () => new Set((getDb().prepare('PRAGMA table_info(session_items)').all() as Array<{ name: string }>).map(col => col.name));

function asV33Store(): void {
  initSchema();
  const db = getDb();
  assert.equal(fs.realpathSync(db.name), fs.realpathSync(dbPath));
  db.prepare("INSERT INTO session_items (session_id, ordinal, kind, payload_json) VALUES ('kept', 0, 'user_message', '{\"text\":\"hi\"}')").run();
  for (const column of ITEM_REFERENCE_COLUMNS) db.exec(`ALTER TABLE session_items DROP COLUMN ${column}`);
  db.pragma('user_version = 33');
}

test('a read on a v33 store adds the reference columns without touching rows', () => {
  asV33Store();
  ensureSchemaForRead(getDb());
  assert.equal(getDb().pragma('user_version', { simple: true }), READ_COMPATIBLE_SCHEMA_VERSION);
  for (const column of ITEM_REFERENCE_COLUMNS) assert.ok(columns().has(column), column);
  assert.deepEqual(getDb().prepare('SELECT session_id, payload_json, ref_message_id FROM session_items').all(), [
    { session_id: 'kept', payload_json: '{"text":"hi"}', ref_message_id: null },
  ]);
  getDb().exec('DELETE FROM session_items');
});

test('a store marked current but missing a reference column is repaired by initialization', () => {
  initSchema();
  getDb().exec('ALTER TABLE session_items DROP COLUMN ref_payload_bytes');
  assert.equal(getDb().pragma('user_version', { simple: true }), DATA_SCHEMA_VERSION);
  initSchema();
  assert.ok(columns().has('ref_payload_bytes'));
});
