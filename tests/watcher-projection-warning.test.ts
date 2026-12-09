import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, beforeEach } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-projection-warning-'));
const dbPath = path.join(root, 'test.db');
process.env.AGENTMONITOR_DB_PATH = dbPath;

const { initSchema } = await import('../src/db/schema.js');
const { closeDb, getDb } = await import('../src/db/connection.js');
const { hashAntigravityDb } = await import('../src/watcher/index.js');
const { startWatcher, stopWatcher } = await import('../src/watcher/service.js');
const { claudeHarnessAdapter } = await import('../src/harnesses/claude.js');
const { antigravityHarnessAdapter } = await import('../src/harnesses/antigravity.js');
initSchema();

beforeEach(() => {
  const db = getDb();
  assert.equal(fs.realpathSync(db.name), fs.realpathSync(dbPath));
  db.exec('DELETE FROM watched_files; DELETE FROM browsing_sessions; DELETE FROM messages; DELETE FROM events; DELETE FROM sessions;');
});

after(async () => {
  await stopWatcher();
  closeDb();
  fs.rmSync(root, { recursive: true, force: true });
});

test('startup warns when a cached parsed Claude transcript has no browsing projection', async () => {
  const caseDir = path.join(root, 'claude-case');
  const claudeDir = path.join(caseDir, 'claude');
  const codexHome = path.join(caseDir, 'codex');
  const antigravityDir = path.join(caseDir, 'antigravity');
  const projectDir = path.join(claudeDir, 'projects', '-proj');
  const filePath = path.join(projectDir, 'missing-projection.jsonl');
  const content = `${JSON.stringify({
    type: 'user',
    sessionId: 'missing-projection',
    cwd: '/tmp/proj',
    message: { role: 'user', content: 'hello' },
    timestamp: '2026-07-14T10:00:00Z',
  })}\n`;

  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(path.join(codexHome, 'sessions'), { recursive: true });
  fs.mkdirSync(antigravityDir, { recursive: true });
  fs.writeFileSync(filePath, content);

  getDb().prepare(`
    INSERT INTO watched_files (file_path, file_hash, file_mtime, status, parser_version)
    VALUES (?, ?, ?, 'parsed', ?)
  `).run(
    filePath,
    crypto.createHash('sha256').update(content).digest('hex'),
    new Date().toISOString(),
    claudeHarnessAdapter.watcherParserVersion,
  );

  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(' '));
  try {
    await startWatcher({ claudeDir, codexHome, antigravityDir });
    assert.ok(warnings.some(message => (
      message.includes('1 cached session file(s)')
      && message.includes('amon sync sessions --source all --force')
    )));
  } finally {
    console.warn = originalWarn;
    await stopWatcher();
  }
});

test('startup warns when a cached parsed Antigravity conversation has no browsing projection', async () => {
  const caseDir = path.join(root, 'agr-case');
  const claudeDir = path.join(caseDir, 'claude');
  const codexHome = path.join(caseDir, 'codex');
  const antigravityDir = path.join(caseDir, 'antigravity');
  const conversationsDir = path.join(antigravityDir, 'conversations');
  const filePath = path.join(conversationsDir, '11111111-2222-3333-4444-555555555555.db');

  fs.mkdirSync(path.join(claudeDir, 'projects'), { recursive: true });
  fs.mkdirSync(path.join(codexHome, 'sessions'), { recursive: true });
  fs.mkdirSync(conversationsDir, { recursive: true });
  fs.writeFileSync(filePath, '');

  getDb().prepare(`
    INSERT INTO watched_files (file_path, file_hash, file_mtime, status, parser_version)
    VALUES (?, ?, ?, 'parsed', ?)
  `).run(
    filePath,
    hashAntigravityDb(filePath),
    new Date().toISOString(),
    antigravityHarnessAdapter.watcherParserVersion,
  );

  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(' '));
  try {
    await startWatcher({ claudeDir, codexHome, antigravityDir });
    assert.ok(warnings.some(message => (
      message.includes('1 cached session file(s)')
      && message.includes('amon sync sessions --source all --force')
    )), `Expected missing-projection warning for Antigravity, got: ${JSON.stringify(warnings)}`);
  } finally {
    console.warn = originalWarn;
    await stopWatcher();
  }
});

test('startup writes a rollback copy before re-parsing sessions recorded under an older parser version', async () => {
  const caseDir = path.join(root, 'upgrade-case');
  const claudeDir = path.join(caseDir, 'claude');
  const codexHome = path.join(caseDir, 'codex');
  const antigravityDir = path.join(caseDir, 'antigravity');
  const projectDir = path.join(claudeDir, 'projects', '-proj');
  const filePath = path.join(projectDir, 'older-parser.jsonl');
  const content = `${JSON.stringify({
    type: 'user', sessionId: 'older-parser', cwd: '/tmp/proj',
    message: { role: 'user', content: 'hello' }, timestamp: '2026-07-14T10:00:00Z',
  })}\n`;
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(path.join(codexHome, 'sessions'), { recursive: true });
  fs.mkdirSync(antigravityDir, { recursive: true });
  fs.writeFileSync(filePath, content);
  getDb().prepare(`
    INSERT INTO watched_files (file_path, file_hash, file_mtime, status, parser_version)
    VALUES (?, 'older', ?, 'parsed', ?)
  `).run(filePath, new Date().toISOString(), claudeHarnessAdapter.watcherParserVersion - 1);

  const rollback = path.join(root, 'backups', 'rollback.db');
  const originalError = console.error;
  console.error = () => {};
  try {
    await startWatcher({ claudeDir, codexHome, antigravityDir });
  } finally {
    console.error = originalError;
    await stopWatcher();
  }
  assert.ok(fs.existsSync(rollback), 'rollback.db is written before the sweep');
  const { default: Database } = await import('better-sqlite3');
  const copy = new Database(rollback, { readonly: true });
  try {
    assert.equal(
      copy.prepare('SELECT parser_version FROM watched_files WHERE file_path = ?').pluck().get(filePath),
      claudeHarnessAdapter.watcherParserVersion - 1,
      'the copy holds the store as it was before the re-parse',
    );
  } finally {
    copy.close();
  }
  assert.equal(
    getDb().prepare('SELECT parser_version FROM watched_files WHERE file_path = ?').pluck().get(filePath),
    claudeHarnessAdapter.watcherParserVersion,
  );
});
