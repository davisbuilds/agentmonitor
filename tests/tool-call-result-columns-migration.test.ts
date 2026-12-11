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
const { ensureParserUpgradeRollback } = await import('../src/watcher/index.js');

after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

function withV38Store(name: string, verify: (db: Database.Database, backupPath: string) => void): void {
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
    initSchema(db, { targetVersion: 38 });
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
    assert.equal(db.pragma('user_version', { simple: true }), 38);
    assert.equal(db.prepare('SELECT result_content FROM tool_calls').pluck().get(), 'old output');
    verify(db, path.join(dir, 'backups', 'rollback.db'));
  } finally {
    if (db.open) db.close();
  }
}

const resultColumnNames = (db: Database.Database) => db.prepare(
  "SELECT name FROM pragma_table_info('tool_calls') WHERE name IN ('result_content', 'result_content_length') ORDER BY name",
).pluck().all();

test('v38 upgrade removes the result columns and keeps a validated pre-upgrade backup', () => {
  withV38Store('upgrade', (db, backupPath) => {
    const selectIdentity = `SELECT id, message_id, session_id, tool_name, category, tool_use_id,
                                   input_json, subagent_session_id, subagent_handle FROM tool_calls ORDER BY id`;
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
      assert.equal(backup.pragma('user_version', { simple: true }), 38);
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

for (const restart of [false, true]) {
  test(`a parser upgrade ${restart ? 'after reopening the store' : 'during the same start'} retains the pre-v39 rollback`, () => {
    withV38Store(restart ? 'parser-restart' : 'parser-same-start', (db, backupPath) => {
      const file = '/rollouts/session.jsonl';
      db.prepare("INSERT INTO watched_files (file_path, file_hash, parser_version) VALUES (?, 'hash', 1)").run(file);
      db.prepare(`
        INSERT INTO import_state (file_path, file_hash, file_size, source, events_imported, parser_version)
        VALUES (?, 'hash', 100, 'codex', 1, 1)
      `).run(file);
      initSchema(db);
      assert.equal(db.pragma('user_version', { simple: true }), DATA_SCHEMA_VERSION);
      assert.deepEqual(resultColumnNames(db), []);

      if (restart) db.close();
      const active = restart ? new Database(db.name, { fileMustExist: true }) : db;
      try {
        initSchema(active);
        const scope = {
          files: [file],
          parserVersion: 2,
          importFiles: [file],
          importParserVersion: 2,
        };
        ensureParserUpgradeRollback(active, [{ ...scope, importUpgradeActive: false }]);
        ensureParserUpgradeRollback(active, [{ ...scope, watchUpgradeActive: false }]);

        const backup = new Database(backupPath, { readonly: true, fileMustExist: true });
        try {
          assert.equal(backup.pragma('user_version', { simple: true }), 38);
          assert.equal(backup.pragma('integrity_check', { simple: true }), 'ok');
          assert.equal(backup.prepare('SELECT result_content FROM tool_calls').pluck().get(), 'old output');
          assert.equal(backup.prepare('SELECT parser_version FROM watched_files').pluck().get(), 1);
          assert.equal(backup.prepare('SELECT parser_version FROM import_state').pluck().get(), 1);
        } finally {
          backup.close();
        }
      } finally {
        if (restart) active.close();
      }
    });
  });
}

test('a running service prevents another process from taking a backup or migrating the store', () => {
  withV38Store('owned', (db, backupPath) => {
    const dbPath = fs.realpathSync(db.name);
    fs.writeFileSync(`${dbPath}.runtime.lock`, JSON.stringify({
      pid: process.ppid, startedAt: new Date().toISOString(), token: 'owned', dbPath,
    }));
    const before = db.prepare('SELECT * FROM tool_calls').all();

    assert.throws(() => initSchema(db), /result columns.*amon service restart/);

    assert.equal(db.pragma('user_version', { simple: true }), 38);
    assert.deepEqual(db.prepare('SELECT * FROM tool_calls').all(), before);
    assert.equal(fs.existsSync(backupPath), false);
  });
});

test('a failed rollback backup leaves the v38 schema and rows intact', () => {
  withV38Store('backup-failure', (db, backupPath) => {
    fs.writeFileSync(path.dirname(backupPath), 'blocked');
    const before = db.prepare('SELECT * FROM tool_calls').all();

    assert.throws(() => initSchema(db), /Backup output parent must be a directory/);

    assert.equal(db.pragma('user_version', { simple: true }), 38);
    assert.deepEqual(db.prepare('SELECT * FROM tool_calls').all(), before);
  });
});

test('a failed second column drop rolls back the first drop and the schema version', () => {
  withV38Store('drop-failure', (db, backupPath) => {
    db.exec('CREATE INDEX idx_old_result_length ON tool_calls(result_content_length)');
    const before = db.prepare('SELECT * FROM tool_calls').all();

    assert.throws(() => initSchema(db), /idx_old_result_length/);

    assert.equal(db.pragma('user_version', { simple: true }), 38);
    assert.deepEqual(db.prepare('SELECT * FROM tool_calls').all(), before);
    assert.equal(fs.existsSync(backupPath), true);
  });
});

const spawnedAgentId = 'a1234567890abcdef';

function makeSpawnRepairPending(db: Database.Database): void {
  db.prepare("INSERT INTO browsing_sessions (id, agent) VALUES ('session', 'claude')").run();
  db.prepare("UPDATE messages SET content = ? WHERE role = 'user'").run(JSON.stringify([{
    type: 'tool_result',
    tool_use_id: 'call',
    content: [{ type: 'text', text: `Async agent launched successfully.\nagentId: ${spawnedAgentId} (internal ID)` }],
  }]));
  db.pragma('user_version = 37');
}

const spawnLink = (db: Database.Database) => db.prepare(
  'SELECT subagent_session_id, subagent_handle FROM tool_calls WHERE id = 41',
).get();

test('a v37 upgrade runs the v38 link repair and the column drop behind one pre-v38 rollback copy', () => {
  withV38Store('v37-combined', (db, backupPath) => {
    makeSpawnRepairPending(db);

    initSchema(db);

    assert.equal(db.pragma('user_version', { simple: true }), DATA_SCHEMA_VERSION);
    assert.deepEqual(resultColumnNames(db), []);
    assert.deepEqual(spawnLink(db), { subagent_session_id: `agent-${spawnedAgentId}`, subagent_handle: spawnedAgentId });
    const backup = new Database(backupPath, { readonly: true, fileMustExist: true });
    try {
      assert.equal(backup.pragma('user_version', { simple: true }), 37);
      assert.equal(backup.pragma('integrity_check', { simple: true }), 'ok');
      assert.deepEqual(resultColumnNames(backup), ['result_content', 'result_content_length']);
      assert.deepEqual(spawnLink(backup), { subagent_session_id: 'child', subagent_handle: null });
    } finally {
      backup.close();
    }
  });
});

test('a failed column drop also rolls back the v38 link repair that ran before it', () => {
  withV38Store('v37-drop-failure', (db, backupPath) => {
    makeSpawnRepairPending(db);
    db.exec('CREATE INDEX idx_old_result_length ON tool_calls(result_content_length)');
    const before = db.prepare('SELECT * FROM tool_calls').all();

    assert.throws(() => initSchema(db), /idx_old_result_length/);

    assert.equal(db.pragma('user_version', { simple: true }), 37);
    assert.deepEqual(db.prepare('SELECT * FROM tool_calls').all(), before);
    assert.deepEqual(spawnLink(db), { subagent_session_id: 'child', subagent_handle: null });
    assert.equal(fs.existsSync(backupPath), true);
  });
});
