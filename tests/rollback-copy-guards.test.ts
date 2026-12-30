import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import test, { after } from 'node:test';
import Database from 'better-sqlite3';

const tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-rollback-guards-')));
const dbPath = path.join(tempDir, 'agentmonitor.db');
const roots = {
  claudeDir: path.join(tempDir, 'claude'),
  codexHome: path.join(tempDir, 'codex'),
  antigravityDir: path.join(tempDir, 'antigravity'),
};
process.env.AGENTMONITOR_DB_PATH = dbPath;
process.env.AGENTMONITOR_CLAUDE_DIR = roots.claudeDir;
process.env.CODEX_HOME = roots.codexHome;
process.env.AGENTMONITOR_ANTIGRAVITY_DIR = roots.antigravityDir;
process.env.AGENTMONITOR_PROJECTS_DIR = path.join(tempDir, 'projects');
for (const root of Object.values(roots)) fs.mkdirSync(root, { recursive: true });

const { initSchema } = await import('../src/db/schema.js');
const { writeRollbackCopy } = await import('../src/db/backup.js');
const { closeDb, getDb } = await import('../src/db/connection.js');
const { DATA_SCHEMA_VERSION } = await import('../src/db/schema-version.js');
const { claudeHarnessAdapter } = await import('../src/harnesses/claude.js');
const { antigravityHarnessAdapter } = await import('../src/harnesses/antigravity.js');
const { ensureParserUpgradeRollback } = await import('../src/watcher/index.js');
const { keepUnfinishedParserUpgradeRollback } = await import('../src/watcher/rollback-keeper.js');
const { startWatcher, stopWatcher } = await import('../src/watcher/service.js');
const { main: cliMain } = await import('../src/cli.js');

const handles: Database.Database[] = [];
after(async () => {
  await stopWatcher();
  closeDb();
  for (const handle of handles) if (handle.open) handle.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const EARLIER = '2026-01-01 00:00:00';
const LATER = '2026-02-01 00:00:00';

let stores = 0;
function store(): { db: Database.Database; rollback: string } {
  const dir = path.join(tempDir, `store-${++stores}`);
  fs.mkdirSync(dir);
  const db = new Database(path.join(dir, 'agentmonitor.db'));
  handles.push(db);
  initSchema(db);
  return { db, rollback: path.join(dir, 'backups', 'rollback.db') };
}

function watched(db: Database.Database, file: string, version: number, parsedAt = EARLIER): void {
  db.prepare(`
    INSERT INTO watched_files (file_path, file_hash, status, parser_version, last_parsed_at) VALUES (?, 'hash', 'parsed', ?, ?)
    ON CONFLICT(file_path) DO UPDATE SET parser_version = excluded.parser_version, last_parsed_at = excluded.last_parsed_at
  `).run(file, version, parsedAt);
}

function imported(db: Database.Database, file: string, version: number, importedAt = EARLIER, source = 'codex'): void {
  db.prepare(`
    INSERT INTO import_state (file_path, file_hash, file_size, source, events_imported, parser_version, imported_at)
    VALUES (?, 'hash', 100, ?, 1, ?, ?)
    ON CONFLICT(file_path) DO UPDATE SET parser_version = excluded.parser_version, imported_at = excluded.imported_at
  `).run(file, source, version, importedAt);
}

function setCopyVersion(rollback: string, version: number): void {
  const copy = new Database(rollback, { fileMustExist: true });
  try {
    copy.pragma(`user_version = ${version}`);
  } finally {
    copy.close();
  }
}

function readCopy<T>(rollback: string, read: (copy: Database.Database) => T): T {
  const copy = new Database(rollback, { readonly: true, fileMustExist: true });
  try {
    return read(copy);
  } finally {
    copy.close();
  }
}

const copyVersion = (rollback: string) => readCopy(rollback, copy => Number(copy.pragma('user_version', { simple: true })));
const copyWatchedVersion = (rollback: string, file: string) => readCopy(
  rollback,
  copy => copy.prepare('SELECT parser_version FROM watched_files WHERE file_path = ?').pluck().get(file),
);

const codex = (files: string[]) => ({ files, parserVersion: 4 });

test('an older-schema copy left from an earlier upgrade is replaced once sessions were parsed after it', () => {
  const { db, rollback } = store();
  watched(db, '/r/a.jsonl', 3);
  writeRollbackCopy(db);
  setCopyVersion(rollback, DATA_SCHEMA_VERSION - 1);
  watched(db, '/r/a.jsonl', 3, LATER);
  watched(db, '/r/b.jsonl', 3, LATER);

  const backup = ensureParserUpgradeRollback(db, [codex(['/r/a.jsonl', '/r/b.jsonl'])]);
  assert.equal(backup?.replaced, true, 'the copy from before the old parser kept writing is not this upgrade\'s');
  assert.equal(copyVersion(rollback), DATA_SCHEMA_VERSION);
  assert.equal(readCopy(rollback, copy => copy.prepare('SELECT COUNT(*) FROM watched_files').pluck().get()), 2);
});

test('an older-schema copy is still kept when nothing was parsed after it', () => {
  const { db, rollback } = store();
  watched(db, '/r/a.jsonl', 3);
  writeRollbackCopy(db);
  setCopyVersion(rollback, DATA_SCHEMA_VERSION - 1);
  const before = fs.readFileSync(rollback);

  assert.equal(ensureParserUpgradeRollback(db, [codex(['/r/a.jsonl'])]), null);
  assert.deepEqual(fs.readFileSync(rollback), before);
});

test('a copy left from a finished watcher upgrade is replaced when a later import upgrade starts', () => {
  const { db, rollback } = store();
  watched(db, '/r/a.jsonl', 5);
  imported(db, '/r/a.jsonl', 1);
  writeRollbackCopy(db);
  imported(db, '/r/a.jsonl', 1, LATER);

  const backup = ensureParserUpgradeRollback(db, [{
    files: ['/r/a.jsonl'],
    parserVersion: 5,
    importFiles: ['/r/a.jsonl'],
    importParserVersion: 2,
  }]);
  assert.equal(backup?.replaced, true);
  assert.equal(readCopy(rollback, copy => copy.prepare('SELECT imported_at FROM import_state').pluck().get()), LATER);
});

function legacyStore(name: string): Database.Database {
  const dir = path.join(tempDir, name);
  fs.mkdirSync(dir);
  const db = new Database(path.join(dir, 'agentmonitor.db'));
  handles.push(db);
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
    INSERT INTO tool_calls (id, message_id, session_id, tool_name, tool_use_id, input_json, result_content, result_content_length)
    VALUES (41, 7, 'session', 'Bash', 'call', '{}', 'old output', 10);
  `);
  return db;
}

function claudeTranscripts(project: string, names: string[]): string[] {
  const dir = path.join(roots.claudeDir, 'projects', project);
  fs.mkdirSync(dir, { recursive: true });
  for (const name of names) fs.writeFileSync(path.join(dir, `${name}.jsonl`), '{}\n');
  const discovered = claudeHarnessAdapter.discoverSessionFiles({ claudeDir: roots.claudeDir })
    .filter(file => file.startsWith(dir));
  assert.equal(discovered.length, names.length);
  return discovered.sort();
}

const claudeScope = (files: string[]) => [{
  files,
  parserVersion: claudeHarnessAdapter.watcherParserVersion,
}];

test('a schema upgrade keeps the pre-sweep copy of a parser upgrade that was interrupted', () => {
  const db = legacyStore('interrupted-sweep');
  const [done, pending] = claudeTranscripts('interrupted', ['done', 'pending']);
  const older = claudeHarnessAdapter.watcherParserVersion - 1;
  watched(db, done, older);
  watched(db, pending, older);
  const rollback = path.join(path.dirname(db.name), 'backups', 'rollback.db');

  assert.ok(ensureParserUpgradeRollback(db, claudeScope([done, pending])));
  watched(db, done, claudeHarnessAdapter.watcherParserVersion, LATER);

  initSchema(db, { keepRollbackCopy: keepUnfinishedParserUpgradeRollback(roots) });
  assert.equal(db.pragma('user_version', { simple: true }), DATA_SCHEMA_VERSION);
  assert.equal(copyVersion(rollback), 38);
  assert.equal(copyWatchedVersion(rollback, done), older, 'the copy still holds the store from before the sweep');
  assert.equal(readCopy(rollback, copy => copy.prepare('SELECT result_content FROM tool_calls').pluck().get()), 'old output');

  assert.equal(ensureParserUpgradeRollback(db, claudeScope([done, pending])), null);
  assert.equal(copyWatchedVersion(rollback, done), older);
});

test('a schema upgrade replaces the copy of a parser upgrade that already finished', () => {
  const db = legacyStore('finished-sweep');
  const [first, second] = claudeTranscripts('finished', ['first', 'second']);
  const older = claudeHarnessAdapter.watcherParserVersion - 1;
  watched(db, first, older);
  watched(db, second, older);
  const rollback = path.join(path.dirname(db.name), 'backups', 'rollback.db');

  assert.ok(ensureParserUpgradeRollback(db, claudeScope([first, second])));
  watched(db, first, claudeHarnessAdapter.watcherParserVersion, LATER);
  watched(db, second, claudeHarnessAdapter.watcherParserVersion, LATER);

  initSchema(db, { keepRollbackCopy: keepUnfinishedParserUpgradeRollback(roots) });
  assert.equal(copyVersion(rollback), 38);
  assert.equal(copyWatchedVersion(rollback, first), claudeHarnessAdapter.watcherParserVersion);
});

class Capture extends Writable {
  output = '';
  override _write(chunk: Buffer, _encoding: BufferEncoding, done: () => void): void {
    this.output += chunk.toString();
    done();
  }
}

function antigravityConversation(name: string): string {
  const file = path.join(roots.antigravityDir, 'conversations', `${name}.db`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'synthetic conversation');
  assert.ok(antigravityHarnessAdapter.discoverImportFiles({ antigravityDir: roots.antigravityDir }).includes(file));
  return file;
}

function staleAntigravityImport(file: string): Database.Database {
  const db = getDb();
  assert.equal(fs.realpathSync(db.name), dbPath);
  initSchema(db);
  watched(db, file, antigravityHarnessAdapter.watcherParserVersion);
  imported(db, file, antigravityHarnessAdapter.importParserVersion - 1, EARLIER, 'antigravity');
  fs.rmSync(path.join(tempDir, 'backups'), { recursive: true, force: true });
  return db;
}

const liveRollback = path.join(tempDir, 'backups', 'rollback.db');

test('with auto-import off, an Antigravity import upgrade skips rollback copy; with auto-import on, the watcher takes one', async () => {
  const file = antigravityConversation('watched');
  staleAntigravityImport(file);

  await startWatcher(roots, { noImport: true });
  await stopWatcher();
  assert.equal(fs.existsSync(liveRollback), false, 'with auto-import off, the Antigravity watcher is browse-only and does not re-import');

  await startWatcher(roots);
  await stopWatcher();
  assert.ok(fs.existsSync(liveRollback), 'with auto-import on, the Antigravity watcher re-imports and takes a rollback copy first');
  assert.equal(readCopy(liveRollback, copy => copy.prepare('SELECT parser_version FROM import_state WHERE file_path = ?').pluck().get(file)),
    antigravityHarnessAdapter.importParserVersion - 1);
});

test('an empty Antigravity conversation counts as upgraded once read, so the next start takes no copy', async () => {
  const conversations = path.join(roots.antigravityDir, 'conversations');
  fs.rmSync(conversations, { recursive: true, force: true });
  const file = antigravityConversation('empty');
  fs.rmSync(file);
  const conversation = new Database(file);
  conversation.exec(`
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB, metadata BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
  `);
  conversation.close();
  staleAntigravityImport(file);

  await startWatcher(roots);
  await stopWatcher();
  assert.ok(fs.existsSync(liveRollback), 'control: the first start finds the older record');
  assert.equal(getDb().prepare('SELECT status FROM watched_files WHERE file_path = ?').pluck().get(file), 'skipped',
    'control: the conversation was read and is empty');

  fs.rmSync(liveRollback);
  await startWatcher(roots);
  await stopWatcher();
  assert.equal(fs.existsSync(liveRollback), false);
});

test('amon sync sessions is browse-only for Antigravity and leaves import rollback copies to amon import', async () => {
  const file = antigravityConversation('synced');
  staleAntigravityImport(file);
  closeDb();

  const stdout = new Capture();
  const stderr = new Capture();
  await cliMain(['node', 'cli.js', 'sync', 'sessions', '--source', 'antigravity', '--antigravity-dir', roots.antigravityDir, '--json'], { stdout, stderr });
  assert.equal(fs.existsSync(liveRollback), false, 'browse-only sync sessions must not take an import rollback copy');

  await cliMain(['node', 'cli.js', 'import', '--source', 'antigravity', '--antigravity-dir', roots.antigravityDir, '--json'], { stdout, stderr });
  assert.ok(fs.existsSync(liveRollback), `amon import must take a rollback copy before an Antigravity import upgrade; stderr: ${stderr.output}`);
});
