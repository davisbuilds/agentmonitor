import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import Database from 'better-sqlite3';

const tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-project-repair-lock-')));
const dbPath = path.join(tempDir, 'agentmonitor.db');
process.env.AGENTMONITOR_DB_PATH = dbPath;

const { initSchema } = await import('../src/db/schema.js');
const { closeDb, getDb } = await import('../src/db/connection.js');
const { renameStoredProjects, repairProjectNames } = await import('../src/import/project-repair.js');
const { maintainSessionTraceSummary } = await import('../src/trace-quality/summary.js');

const CLAUDE_ID = 'c0ffee00-0000-4000-8000-0000000000aa';
const repo = path.join(tempDir, 'Dev', 'app');
const outerRepo = path.join(tempDir, 'Dev', 'outer');
const claudeDir = path.join(tempDir, 'claude');

before(() => {
  initSchema();
  const db = getDb();
  assert.equal(fs.realpathSync(db.name), dbPath);
  assert.equal(db.pragma('journal_mode', { simple: true }), 'wal');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  fs.mkdirSync(path.join(outerRepo, '.git'), { recursive: true });
  const transcript = [path.join(repo, 'src'), path.join(outerRepo, 'app')].map(cwd => JSON.stringify({
    type: 'user', sessionId: CLAUDE_ID, cwd, message: { role: 'user', content: 'hi' },
  })).join('\n');
  for (const folder of ['-Dev-app', '-Dev-app-copy']) {
    const file = path.join(claudeDir, 'projects', folder, `${CLAUDE_ID}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, transcript);
  }
  const browser = db.prepare("INSERT INTO browsing_sessions (id, agent, project) VALUES (?, 'claude', ?)");
  browser.run(CLAUDE_ID, 'Dev-app');
  browser.run('job', 'old-name');
  const session = db.prepare("INSERT INTO sessions (id, agent_id, agent_type, project) VALUES (?, 'a', 'claude_code', ?)");
  session.run(CLAUDE_ID, 'src');
  session.run('job', 'new-name');
  const event = db.prepare(`INSERT INTO events (session_id, agent_type, event_type, project, source, created_at)
    VALUES (?, 'claude_code', 'response', ?, 'import', '2026-05-18 10:00:00')`);
  event.run(CLAUDE_ID, 'src');
  event.run(CLAUDE_ID, 'src');
  event.run('job', 'old-name');
  event.run('job', 'new-name');
  event.run('other-job', 'new-name');
  maintainSessionTraceSummary(CLAUDE_ID, db);
  maintainSessionTraceSummary('job', db);
});

after(() => {
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function snapshot(db: Database.Database) {
  return ['events', 'sessions', 'browsing_sessions', 'session_trace_summary']
    .map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
}

function previewBesideWriter<T>(run: (db: Database.Database) => T): T {
  const writer = getDb();
  const reader = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 0 });
  try {
    const before = snapshot(reader);
    writer.exec('BEGIN IMMEDIATE');
    const event = writer.prepare(`INSERT INTO events (session_id, agent_type, event_type, project, source)
      VALUES (?, 'claude_code', 'response', ?, 'import')`);
    event.run(CLAUDE_ID, 'src');
    event.run('job', 'old-name');
    const totalChanges = writer.prepare('SELECT total_changes()').pluck();
    const writes = totalChanges.get();
    const report = run(reader);
    assert.deepEqual(snapshot(reader), before);
    assert.equal(totalChanges.get(), writes);
    assert.equal(reader.inTransaction, false);
    return report;
  } finally {
    if (writer.inTransaction) writer.exec('ROLLBACK');
    reader.close();
  }
}

test('a listed rename previews chained names beside a writer with exact apply counts', () => {
  const names: Array<[string, string | null]> = [['old-name', 'new-name'], ['new-name', null]];
  const report = previewBesideWriter(db => renameStoredProjects(db, { names, apply: false }));
  assert.deepEqual(report, {
    apply: false,
    transcripts_scanned: 0,
    sessions_changed: 2,
    rows: { events: 4, sessions: 1, browsing_sessions: 2 },
    renames: [
      { from: 'old-name', to: 'new-name', sessions: 1 },
      { from: 'new-name', to: null, sessions: 2 },
    ],
  });
  assert.deepEqual(renameStoredProjects(getDb(), { names, apply: true }), { ...report, apply: true });
  assert.equal(getDb().prepare("SELECT project FROM session_trace_summary WHERE session_id = 'job'").pluck().get(), null);
});

test('transcript repair previews overlapping transcripts beside a writer with exact apply counts', () => {
  const options = {
    claudeDir,
    codexDir: path.join(tempDir, 'codex'),
    antigravityDir: path.join(tempDir, 'antigravity'),
  };
  const report = previewBesideWriter(db => repairProjectNames(db, { ...options, apply: false }));
  assert.deepEqual(report, {
    apply: false,
    transcripts_scanned: 2,
    sessions_changed: 1,
    rows: { events: 4, sessions: 2, browsing_sessions: 1 },
    renames: [
      { from: 'src', to: 'app', sessions: 1 },
      { from: 'Dev-app', to: 'app', sessions: 1 },
      { from: 'app', to: 'outer', sessions: 1 },
    ],
  });
  assert.deepEqual(repairProjectNames(getDb(), { ...options, apply: true }), { ...report, apply: true });
  assert.equal(getDb().prepare('SELECT project FROM session_trace_summary WHERE session_id = ?').pluck().get(CLAUDE_ID), 'app');
});
