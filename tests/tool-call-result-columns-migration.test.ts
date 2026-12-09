import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import Database from 'better-sqlite3';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-tool-call-columns-'));
process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'unused.db');

const { initSchema, ensureSchemaForRead } = await import('../src/db/schema.js');
const { DATA_SCHEMA_VERSION } = await import('../src/db/schema-version.js');
const { readRuntimeOwner } = await import('../src/runtime-ownership.js');

after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

function withV35Store(name: string, verify: (db: Database.Database, backupPath: string) => void): void {
  const dir = path.join(tempDir, name);
  fs.mkdirSync(dir);
  const db = new Database(path.join(dir, 'agentmonitor.db'));
  try {
    db.exec(`
      CREATE TABLE tool_calls (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id INTEGER NOT NULL,
        session_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        category TEXT,
        tool_use_id TEXT,
        input_json TEXT,
        result_content TEXT,
        result_content_length INTEGER,
        subagent_session_id TEXT
      );
    `);
    initSchema(db, { targetVersion: 35 });
    db.exec(`
      INSERT INTO messages (id, session_id, ordinal, role, content, content_length)
      VALUES (7, 'session', 0, 'assistant', '[]', 2);
      INSERT INTO messages (session_id, ordinal, role, content)
      VALUES ('session', 1, 'user', '[{"type":"tool_result","tool_use_id":"call","content":"original output"}]');
      INSERT INTO session_items (session_id, ordinal, kind, payload_json)
      VALUES ('session', 1, 'tool_result', '{"tool_use_id":"call","content":"original output"}');
      INSERT INTO tool_calls (id, message_id, session_id, tool_name, category, tool_use_id, input_json,
                             result_content, result_content_length, subagent_session_id)
      VALUES (41, 7, 'session', 'Task', 'Agent', 'call', '{"prompt":"check"}', 'old output', 10, 'child');
    `);
    assert.equal(db.pragma('user_version', { simple: true }), 35);
    assert.equal(db.prepare('SELECT result_content FROM tool_calls').pluck().get(), 'old output');
    verify(db, path.join(dir, 'backups', 'rollback.db'));
  } finally {
    db.close();
  }
}

const resultColumnNames = (db: Database.Database) => db.prepare(
  "SELECT name FROM pragma_table_info('tool_calls') WHERE name IN ('result_content', 'result_content_length') ORDER BY name",
).pluck().all();

test('v35 upgrade removes the result columns and keeps a validated pre-upgrade backup', () => {
  withV35Store('upgrade', (db, backupPath) => {
    const selectIdentity = `SELECT id, message_id, session_id, tool_name, category, tool_use_id,
                                   input_json, subagent_session_id FROM tool_calls ORDER BY id`;
    const before = db.prepare(selectIdentity).all();
    const messages = db.prepare('SELECT * FROM messages ORDER BY id').all();
    const items = db.prepare('SELECT * FROM session_items ORDER BY id').all();
    const indexes = db.prepare("SELECT name FROM pragma_index_list('tool_calls') ORDER BY name").pluck().all();

    ensureSchemaForRead(db);
    assert.deepEqual(resultColumnNames(db), ['result_content', 'result_content_length']);
    assert.equal(fs.existsSync(backupPath), false);

    initSchema(db);

    assert.deepEqual(resultColumnNames(db), [], 'initialization removes both duplicate result columns');
    assert.equal(db.pragma('user_version', { simple: true }), DATA_SCHEMA_VERSION);
    assert.deepEqual(db.prepare(selectIdentity).all(), before);
    assert.deepEqual(db.prepare('SELECT * FROM messages ORDER BY id').all(), messages);
    assert.deepEqual(db.prepare('SELECT * FROM session_items ORDER BY id').all(), items);
    assert.deepEqual(db.prepare("SELECT name FROM pragma_index_list('tool_calls') ORDER BY name").pluck().all(), indexes);
    assert.equal(fs.statSync(backupPath).mode & 0o777, 0o600);
    assert.equal(readRuntimeOwner(db.name), null);

    initSchema(db);
    const backup = new Database(backupPath, { readonly: true, fileMustExist: true });
    try {
      assert.equal(backup.pragma('user_version', { simple: true }), 35);
      assert.equal(backup.pragma('integrity_check', { simple: true }), 'ok');
      assert.deepEqual(backup.pragma('foreign_key_check'), []);
      assert.deepEqual(backup.prepare('SELECT result_content, result_content_length FROM tool_calls').get(), {
        result_content: 'old output', result_content_length: 10,
      });
      assert.deepEqual(backup.prepare(selectIdentity).all(), before);
      assert.deepEqual(backup.prepare('SELECT * FROM messages ORDER BY id').all(), messages);
      assert.deepEqual(backup.prepare('SELECT * FROM session_items ORDER BY id').all(), items);
    } finally {
      backup.close();
    }
  });
});

test('a running service prevents another process from taking a backup or migrating the store', () => {
  withV35Store('owned', (db, backupPath) => {
    const dbPath = fs.realpathSync(db.name);
    fs.writeFileSync(`${dbPath}.runtime.lock`, JSON.stringify({
      pid: process.ppid, startedAt: new Date().toISOString(), token: 'owned', dbPath,
    }));
    const before = db.prepare('SELECT * FROM tool_calls').all();

    assert.throws(() => initSchema(db), /result columns.*amon service restart/);

    assert.equal(db.pragma('user_version', { simple: true }), 35);
    assert.deepEqual(db.prepare('SELECT * FROM tool_calls').all(), before);
    assert.equal(fs.existsSync(backupPath), false);
  });
});

test('a failed rollback backup leaves the v35 schema and rows intact', () => {
  withV35Store('backup-failure', (db, backupPath) => {
    fs.writeFileSync(path.dirname(backupPath), 'blocked');
    const before = db.prepare('SELECT * FROM tool_calls').all();

    assert.throws(() => initSchema(db), /Backup output parent must be a directory/);

    assert.equal(db.pragma('user_version', { simple: true }), 35);
    assert.deepEqual(db.prepare('SELECT * FROM tool_calls').all(), before);
  });
});

test('a failed second column drop rolls back the first drop and the schema version', () => {
  withV35Store('drop-failure', (db, backupPath) => {
    db.exec('CREATE INDEX idx_old_result_length ON tool_calls(result_content_length)');
    const before = db.prepare('SELECT * FROM tool_calls').all();

    assert.throws(() => initSchema(db), /idx_old_result_length/);

    assert.equal(db.pragma('user_version', { simple: true }), 35);
    assert.deepEqual(db.prepare('SELECT * FROM tool_calls').all(), before);
    assert.equal(fs.existsSync(backupPath), true);
  });
});
