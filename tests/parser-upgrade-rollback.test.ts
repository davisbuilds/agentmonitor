import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import Database from 'better-sqlite3';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-parser-rollback-'));
process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'unused.db');

const { initSchema } = await import('../src/db/schema.js');
const { writeRollbackCopy } = await import('../src/db/backup.js');
const { ensureParserUpgradeRollback } = await import('../src/watcher/index.js');

const handles: Database.Database[] = [];
after(() => {
  for (const handle of handles) if (handle.open) handle.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

let stores = 0;
function store(rows: Array<[file: string, version: number, status?: string]>): { db: Database.Database; rollback: string } {
  const dir = path.join(tempDir, `store-${++stores}`);
  fs.mkdirSync(dir);
  const db = new Database(path.join(dir, 'agentmonitor.db'));
  handles.push(db);
  initSchema(db);
  const insert = db.prepare("INSERT INTO watched_files (file_path, file_hash, status, parser_version) VALUES (?, 'hash', ?, ?)");
  for (const [file, version, status] of rows) insert.run(file, status ?? 'parsed', version);
  db.prepare("INSERT INTO pinned_messages (session_id, message_id, message_ordinal) VALUES ('pinned', 1, 0)").run();
  return { db, rollback: path.join(dir, 'backups', 'rollback.db') };
}

const codex = (files: string[]) => ({ files, parserVersion: 4 });
const claude = (files: string[]) => ({ files, parserVersion: 2 });

test('the first sweep under a new parser version writes a rollback copy of the store as it was', () => {
  const { db, rollback } = store([['/r/a.jsonl', 3], ['/r/b.jsonl', 3], ['/c/x.jsonl', 2]]);
  const backup = ensureParserUpgradeRollback(db, [codex(['/r/a.jsonl', '/r/b.jsonl']), claude(['/c/x.jsonl'])]);
  assert.equal(backup?.output, fs.realpathSync(rollback));
  const copy = new Database(rollback, { readonly: true });
  handles.push(copy);
  assert.equal(copy.prepare('SELECT COUNT(*) FROM pinned_messages').pluck().get(), 1, 'pins are in the copy');
  assert.deepEqual(copy.prepare('SELECT parser_version FROM watched_files ORDER BY file_path').pluck().all(), [2, 3, 3]);
});

test('a fresh parser-only upgrade replaces a retained copy at the same schema version', () => {
  const { db, rollback } = store([['/r/a.jsonl', 3]]);
  writeRollbackCopy(db);
  db.prepare("INSERT INTO pinned_messages (session_id, message_id, message_ordinal) VALUES ('new-pin', 2, 0)").run();

  const backup = ensureParserUpgradeRollback(db, [codex(['/r/a.jsonl'])]);
  assert.equal(backup?.replaced, true);
  const copy = new Database(rollback, { readonly: true, fileMustExist: true });
  handles.push(copy);
  assert.deepEqual(copy.prepare('SELECT session_id FROM pinned_messages ORDER BY session_id').pluck().all(), ['new-pin', 'pinned']);
});

test('a fresh parser upgrade stops and preserves an older copy that fails validation', () => {
  const { db, rollback } = store([['/r/a.jsonl', 3]]);
  writeRollbackCopy(db);
  const damaged = new Database(rollback, { fileMustExist: true });
  handles.push(damaged);
  damaged.exec(`
    PRAGMA user_version = 38;
    PRAGMA foreign_keys = OFF;
    CREATE TABLE parent (id INTEGER PRIMARY KEY);
    CREATE TABLE child (parent_id INTEGER REFERENCES parent(id));
    INSERT INTO child VALUES (1);
  `);
  assert.equal(damaged.pragma('foreign_key_check').length, 1);
  damaged.close();

  const before = fs.readFileSync(rollback);
  assert.throws(
    () => ensureParserUpgradeRollback(db, [codex(['/r/a.jsonl'])]),
    /Cannot verify the existing rollback copy.*foreign_key_check/,
  );
  assert.deepEqual(fs.readFileSync(rollback), before);
});

test('checking a rollback in WAL mode stops the parser upgrade without creating sidecars', () => {
  const { db, rollback } = store([['/r/a.jsonl', 3]]);
  writeRollbackCopy(db);
  const copy = new Database(rollback, { fileMustExist: true });
  handles.push(copy);
  assert.equal(copy.pragma('journal_mode = WAL', { simple: true }), 'wal');
  copy.pragma('user_version = 38');
  copy.close();

  assert.deepEqual(fs.readdirSync(path.dirname(rollback)), ['rollback.db']);
  assert.throws(
    () => ensureParserUpgradeRollback(db, [codex(['/r/a.jsonl'])]),
    /Cannot verify the existing rollback copy.*DELETE journal mode/,
  );
  assert.deepEqual(fs.readdirSync(path.dirname(rollback)), ['rollback.db']);
});

test('a sweep that already started under the new version keeps the rollback copy from its first run', () => {
  const { db, rollback } = store([['/r/a.jsonl', 3], ['/r/b.jsonl', 3]]);
  writeRollbackCopy(db);
  db.prepare("UPDATE watched_files SET parser_version = 4 WHERE file_path = '/r/a.jsonl'").run();
  const firstRun = fs.readFileSync(rollback);
  assert.equal(ensureParserUpgradeRollback(db, [codex(['/r/a.jsonl', '/r/b.jsonl'])]), null);
  assert.deepEqual(fs.readFileSync(rollback), firstRun);
});

test('files that reappear after a finished upgrade get a copy when none is left from it', () => {
  const { db, rollback } = store([['/r/a.jsonl', 4], ['/r/returned.jsonl', 3]]);
  assert.ok(ensureParserUpgradeRollback(db, [codex(['/r/a.jsonl', '/r/returned.jsonl'])]));
  assert.ok(fs.existsSync(rollback));
});

test('no copy when nothing is stale, or stale rows belong to files that are gone or failed to parse', () => {
  const current = store([['/r/a.jsonl', 4], ['/c/x.jsonl', 2]]);
  assert.equal(ensureParserUpgradeRollback(current.db, [codex(['/r/a.jsonl']), claude(['/c/x.jsonl'])]), null);
  const gone = store([['/r/a.jsonl', 4], ['/r/deleted.jsonl', 3]]);
  assert.equal(ensureParserUpgradeRollback(gone.db, [codex(['/r/a.jsonl'])]), null);
  assert.equal(fs.existsSync(current.rollback) || fs.existsSync(gone.rollback), false);
});

test('a file that keeps failing in one harness does not block the copy for another harness\'s upgrade', () => {
  const { db, rollback } = store([['/c/x.jsonl', 2], ['/c/broken.jsonl', 1, 'error'], ['/r/a.jsonl', 3]]);
  assert.ok(ensureParserUpgradeRollback(db, [claude(['/c/x.jsonl', '/c/broken.jsonl']), codex(['/r/a.jsonl'])]));
  assert.ok(fs.existsSync(rollback));
});

test('an in-memory store gets no copy', () => {
  const db = new Database(':memory:');
  handles.push(db);
  initSchema(db);
  db.prepare("INSERT INTO watched_files (file_path, file_hash, parser_version) VALUES ('/r/a.jsonl', 'h', 3)").run();
  assert.equal(ensureParserUpgradeRollback(db, [codex(['/r/a.jsonl'])]), null);
});

test('an import_state parser-version bump writes a rollback copy even when watched_files is current, and preserves it while resuming', () => {
  const { db, rollback } = store([['/r/a.jsonl', 5], ['/r/b.jsonl', 5]]);
  db.prepare("INSERT INTO import_state (file_path, file_hash, file_size, source, events_imported, parser_version) VALUES (?, 'h', 100, 'codex', 1, 1)").run('/r/a.jsonl');
  db.prepare("INSERT INTO import_state (file_path, file_hash, file_size, source, events_imported, parser_version) VALUES (?, 'h', 100, 'codex', 1, 1)").run('/r/b.jsonl');

  const backup = ensureParserUpgradeRollback(db, [{
    files: ['/r/a.jsonl', '/r/b.jsonl'],
    parserVersion: 5,
    importFiles: ['/r/a.jsonl', '/r/b.jsonl'],
    importParserVersion: 2,
  }]);
  assert.equal(backup?.output, fs.realpathSync(rollback));

  db.prepare("UPDATE import_state SET parser_version = 2 WHERE file_path = '/r/a.jsonl'").run();
  const firstImportRun = fs.readFileSync(rollback);
  assert.equal(ensureParserUpgradeRollback(db, [{
    files: ['/r/a.jsonl', '/r/b.jsonl'],
    parserVersion: 5,
    importFiles: ['/r/a.jsonl', '/r/b.jsonl'],
    importParserVersion: 2,
  }]), null);
  assert.deepEqual(fs.readFileSync(rollback), firstImportRun);
});

test('preserves rollback copy when watcher upgrade finished all files before queued import upgrade began', () => {
  const { db, rollback } = store([['/r/a.jsonl', 4]]);
  db.prepare("INSERT INTO import_state (file_path, file_hash, file_size, source, events_imported, parser_version) VALUES (?, 'h', 100, 'codex', 1, 1)").run('/r/a.jsonl');
  writeRollbackCopy(db);
  db.prepare("UPDATE watched_files SET parser_version = 5 WHERE file_path = '/r/a.jsonl'").run();
  const preUpgrade = fs.readFileSync(rollback);

  assert.equal(ensureParserUpgradeRollback(db, [{
    files: ['/r/a.jsonl'],
    parserVersion: 5,
    importFiles: ['/r/a.jsonl'],
    importParserVersion: 2,
  }]), null);
  assert.deepEqual(fs.readFileSync(rollback), preUpgrade);
});

test('inactive phase progress preserves rollback copy without triggering a backup when only the inactive phase is stale', () => {
  const { db, rollback } = store([['/r/a.jsonl', 4]]);
  db.prepare("INSERT INTO import_state (file_path, file_hash, file_size, source, events_imported, parser_version) VALUES (?, 'h', 100, 'codex', 1, 1)").run('/r/a.jsonl');
  writeRollbackCopy(db);
  db.prepare("UPDATE watched_files SET parser_version = 5 WHERE file_path = '/r/a.jsonl'").run();
  const preUpgrade = fs.readFileSync(rollback);

  assert.equal(ensureParserUpgradeRollback(db, [{
    files: ['/r/a.jsonl'],
    parserVersion: 5,
    watchUpgradeActive: false,
    importFiles: ['/r/a.jsonl'],
    importParserVersion: 2,
    importUpgradeActive: true,
  }]), null);
  assert.deepEqual(fs.readFileSync(rollback), preUpgrade);

  const noOpStore = store([['/r/b.jsonl', 4]]);
  noOpStore.db.prepare("INSERT INTO import_state (file_path, file_hash, file_size, source, events_imported, parser_version) VALUES (?, 'h', 100, 'codex', 1, 2)").run('/r/b.jsonl');
  assert.equal(ensureParserUpgradeRollback(noOpStore.db, [{
    files: ['/r/b.jsonl'],
    parserVersion: 5,
    watchUpgradeActive: false,
    importFiles: ['/r/b.jsonl'],
    importParserVersion: 2,
    importUpgradeActive: true,
  }]), null);
  assert.equal(fs.existsSync(noOpStore.rollback), false);
});
