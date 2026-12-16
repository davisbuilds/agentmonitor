import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import test, { after, before, beforeEach } from 'node:test';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';

const tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-project-repair-agy-')));
const dbPath = path.join(tempDir, 'agentmonitor.db');
process.env.AGENTMONITOR_DB_PATH = dbPath;

const { initSchema } = await import('../src/db/schema.js');
const { closeDb, getDb } = await import('../src/db/connection.js');
const { repairProjectNames } = await import('../src/import/project-repair.js');
const { maintainSessionTraceSummary } = await import('../src/trace-quality/summary.js');
const { setScratchRootsForTests } = await import('../src/util/project-identity.js');
const { main } = await import('../src/cli.js');

const scratchRoot = path.join(tempDir, 'scratch');
const dev = path.join(tempDir, 'Dev');
const appRepo = path.join(dev, 'app');
const desktopRepo = path.join(dev, 'desktop-app');
const goneWorktree = path.join(dev, '.worktrees', 'app-task');
const desktopWorktree = path.join(dev, '.worktrees', 'desktop-app-fix');
const scratchWorkspace = path.join(scratchRoot, 'tmp-run');

const claudeDir = path.join(tempDir, 'empty-claude');
const codexDir = path.join(tempDir, 'empty-codex');
const fakeHome = path.join(tempDir, 'home');
const cliRoot = path.join(fakeHome, '.gemini', 'antigravity-cli');
const desktopRoot = path.join(fakeHome, '.gemini', 'antigravity');

const CLI_ID = 'agy-cli-session-1';
const DESKTOP_ID = 'agy-desktop-session-1';
const SCRATCH_ID = 'agy-scratch-session-1';
const FALLBACK_DB_ID = 'agy-fallback-db-1';
const DUP_ID = 'agy-dup-session-1';

class CaptureStream extends Writable {
  output = '';

  override _write(chunk: Buffer | string, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.output += chunk.toString();
    callback();
  }
}

function createSummaryDb(rootDir: string, rows: Array<{ id: string; workspacePath: string }>): void {
  fs.mkdirSync(rootDir, { recursive: true });
  const summaryPath = path.join(rootDir, 'conversation_summaries.db');
  const conn = new Database(summaryPath);
  try {
    conn.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        preview TEXT,
        workspace_uris TEXT,
        parent_conversation_id TEXT
      );
    `);
    const insert = conn.prepare(
      'INSERT INTO conversation_summaries (conversation_id, title, preview, workspace_uris, parent_conversation_id) VALUES (?, ?, ?, ?, NULL)',
    );
    for (const row of rows) {
      insert.run(row.id, `Title ${row.id}`, 'preview', JSON.stringify([pathToFileURL(row.workspacePath).href]));
    }
  } finally {
    conn.close();
  }
}

function touchConversationDb(rootDir: string, sessionId: string, mtimeMs?: number): string {
  const convPath = path.join(rootDir, 'conversations', `${sessionId}.db`);
  fs.mkdirSync(path.dirname(convPath), { recursive: true });
  const conn = new Database(convPath);
  try {
    conn.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB, metadata BLOB);');
  } finally {
    conn.close();
  }
  if (mtimeMs !== undefined) {
    const at = new Date(mtimeMs);
    fs.utimesSync(convPath, at, at);
  }
  return convPath;
}

function seedAgentMonitorDb(): void {
  const db = getDb();
  assert.equal(fs.realpathSync(db.name), fs.realpathSync(dbPath));
  db.exec(`
    DELETE FROM session_trace_summary;
    DELETE FROM browsing_sessions;
    DELETE FROM sessions;
    DELETE FROM events;
  `);

  const insertEvent = db.prepare(`
    INSERT INTO events (session_id, agent_type, event_type, status, project, source, created_at)
    VALUES (?, 'antigravity', 'llm_response', 'success', ?, 'import', '2026-12-10 10:00:00')
  `);
  const insertSession = db.prepare(`
    INSERT INTO sessions (id, agent_id, agent_type, project, status, last_event_at)
    VALUES (?, 'agr', 'antigravity', ?, 'ended', '2026-12-10 10:00:00')
  `);
  const insertBrowser = db.prepare(`
    INSERT INTO browsing_sessions (id, agent, project, cwd)
    VALUES (?, 'antigravity', ?, ?)
  `);

  insertEvent.run(CLI_ID, null);
  insertEvent.run(CLI_ID, 'app-task');
  insertSession.run(CLI_ID, null);
  insertBrowser.run(CLI_ID, 'app-task', goneWorktree);

  insertEvent.run(DESKTOP_ID, 'desktop-app-fix');
  insertSession.run(DESKTOP_ID, 'desktop-app-fix');
  insertBrowser.run(DESKTOP_ID, null, null);

  insertEvent.run(SCRATCH_ID, 'tmp-run');
  insertSession.run(SCRATCH_ID, 'tmp-run');
  insertBrowser.run(SCRATCH_ID, 'tmp-run', scratchWorkspace);

  insertEvent.run(FALLBACK_DB_ID, 'app-task');
  insertSession.run(FALLBACK_DB_ID, 'app-task');
  insertBrowser.run(FALLBACK_DB_ID, 'app-task', goneWorktree);

  insertEvent.run(DUP_ID, 'stale-dup');
  insertSession.run(DUP_ID, 'stale-dup');
  insertBrowser.run(DUP_ID, 'stale-dup', null);

  for (const id of [CLI_ID, DESKTOP_ID, SCRATCH_ID, FALLBACK_DB_ID, DUP_ID]) {
    maintainSessionTraceSummary(id, db);
  }
}

before(() => {
  setScratchRootsForTests([scratchRoot]);
  fs.mkdirSync(path.join(appRepo, '.git'), { recursive: true });
  fs.mkdirSync(path.join(desktopRepo, '.git'), { recursive: true });
  fs.mkdirSync(scratchWorkspace, { recursive: true });

  createSummaryDb(cliRoot, [
    { id: CLI_ID, workspacePath: goneWorktree },
    { id: SCRATCH_ID, workspacePath: scratchWorkspace },
    { id: DUP_ID, workspacePath: goneWorktree },
  ]);
  createSummaryDb(desktopRoot, [
    { id: DESKTOP_ID, workspacePath: desktopWorktree },
    { id: DUP_ID, workspacePath: desktopWorktree },
  ]);

  touchConversationDb(cliRoot, CLI_ID);
  touchConversationDb(cliRoot, FALLBACK_DB_ID);
  touchConversationDb(cliRoot, DUP_ID, 1_700_000_001_000);
  touchConversationDb(desktopRoot, DESKTOP_ID);
  touchConversationDb(desktopRoot, DUP_ID, 1_700_000_009_000);

  initSchema();
});

beforeEach(() => {
  seedAgentMonitorDb();
});

after(() => {
  setScratchRootsForTests(null);
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function sessionProject(table: 'sessions' | 'browsing_sessions' | 'session_trace_summary', id: string): string | null {
  const column = table === 'session_trace_summary' ? 'session_id' : 'id';
  const row = getDb().prepare(`SELECT project FROM ${table} WHERE ${column} = ?`).get(id) as { project: string | null };
  return row.project;
}

function eventProjects(id: string): Array<string | null> {
  return (getDb().prepare('SELECT project FROM events WHERE session_id = ? ORDER BY rowid').all(id) as Array<{ project: string | null }>)
    .map(row => row.project);
}

test('multi-root repairProjectNames recovers missing, stale, scratch, fallback-db, and winning-duplicate Antigravity projects', () => {
  const env = { HOME: fakeHome };
  const preview = repairProjectNames(getDb(), { claudeDir, codexDir, env, apply: false });
  assert.equal(preview.apply, false);
  assert.equal(preview.transcripts_scanned, 5);
  assert.equal(preview.sessions_changed, 5);
  assert.deepEqual(preview.rows, { events: 6, sessions: 5, browsing_sessions: 5 });
  assert.deepEqual(eventProjects(CLI_ID), [null, 'app-task']);

  const applied = repairProjectNames(getDb(), { claudeDir, codexDir, env, apply: true });
  assert.deepEqual(applied, { ...preview, apply: true });

  assert.deepEqual(eventProjects(CLI_ID), ['app', 'app']);
  assert.equal(sessionProject('sessions', CLI_ID), 'app');
  assert.equal(sessionProject('browsing_sessions', CLI_ID), 'app');
  assert.equal(sessionProject('session_trace_summary', CLI_ID), 'app');

  assert.deepEqual(eventProjects(DESKTOP_ID), ['desktop-app']);
  assert.equal(sessionProject('sessions', DESKTOP_ID), 'desktop-app');
  assert.equal(sessionProject('browsing_sessions', DESKTOP_ID), 'desktop-app');
  assert.equal(sessionProject('session_trace_summary', DESKTOP_ID), 'desktop-app');

  assert.deepEqual(eventProjects(SCRATCH_ID), [null]);
  assert.equal(sessionProject('sessions', SCRATCH_ID), null);
  assert.equal(sessionProject('browsing_sessions', SCRATCH_ID), null);
  assert.equal(sessionProject('session_trace_summary', SCRATCH_ID), null);

  assert.deepEqual(eventProjects(FALLBACK_DB_ID), ['app']);
  assert.equal(sessionProject('sessions', FALLBACK_DB_ID), 'app');
  assert.equal(sessionProject('browsing_sessions', FALLBACK_DB_ID), 'app');

  assert.deepEqual(eventProjects(DUP_ID), ['desktop-app']);
  assert.equal(sessionProject('sessions', DUP_ID), 'desktop-app');
  assert.equal(sessionProject('browsing_sessions', DUP_ID), 'desktop-app');

  const repeat = repairProjectNames(getDb(), { claudeDir, codexDir, env, apply: true });
  assert.equal(repeat.sessions_changed, 0);
  assert.deepEqual(repeat.rows, { events: 0, sessions: 0, browsing_sessions: 0 });
});

test('explicit antigravityDir override stays strictly single-root and skips other roots', () => {
  const report = repairProjectNames(getDb(), {
    claudeDir,
    codexDir,
    antigravityDir: cliRoot,
    env: { HOME: fakeHome },
    apply: true,
  });

  assert.equal(report.transcripts_scanned, 4);
  assert.equal(report.sessions_changed, 4);
  assert.equal(sessionProject('browsing_sessions', CLI_ID), 'app');
  assert.equal(sessionProject('browsing_sessions', SCRATCH_ID), null);
  assert.equal(sessionProject('browsing_sessions', FALLBACK_DB_ID), 'app');
  assert.equal(sessionProject('browsing_sessions', DUP_ID), 'app');
  assert.equal(sessionProject('browsing_sessions', DESKTOP_ID), null);
  assert.deepEqual(eventProjects(DESKTOP_ID), ['desktop-app-fix']);
});

test('CLI sessions repair-projects supports --antigravity-dir and rejects combining it with --names', async () => {
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const run = await main(
    [
      '/usr/local/bin/node',
      '/repo/dist/cli.js',
      '--db-path',
      dbPath,
      'sessions',
      'repair-projects',
      '--claude-dir',
      claudeDir,
      '--codex-dir',
      codexDir,
      '--antigravity-dir',
      desktopRoot,
      '--apply',
      '--json',
    ],
    { stdout, stderr },
  );
  assert.equal(run.exitCode, 0, stderr.output);
  const parsed = JSON.parse(stdout.output) as { sessions_changed: number; rows: { browsing_sessions: number } };
  assert.equal(parsed.sessions_changed, 2);
  assert.equal(parsed.rows.browsing_sessions, 2);
  assert.equal(sessionProject('browsing_sessions', DESKTOP_ID), 'desktop-app');
  assert.equal(sessionProject('browsing_sessions', DUP_ID), 'desktop-app');
  assert.equal(sessionProject('browsing_sessions', CLI_ID), 'app-task');

  const namesFile = path.join(tempDir, 'names.json');
  fs.writeFileSync(namesFile, JSON.stringify({ old: 'new' }));
  const conflictOut = new CaptureStream();
  const conflictErr = new CaptureStream();
  const conflict = await main(
    [
      '/usr/local/bin/node',
      '/repo/dist/cli.js',
      '--db-path',
      dbPath,
      'sessions',
      'repair-projects',
      '--names',
      namesFile,
      '--antigravity-dir',
      desktopRoot,
    ],
    { stdout: conflictOut, stderr: conflictErr },
  );
  assert.equal(conflict.exitCode, 2);
  assert.match(conflictErr.output, /--antigravity-dir/);
});

test('repairProjectNames keeps excluded Antigravity conversations out of summary-only candidates', () => {
  const report = repairProjectNames(getDb(), {
    claudeDir,
    codexDir,
    antigravityDir: cliRoot,
    env: { HOME: fakeHome },
    excludePatterns: [`${CLI_ID}.db`],
    apply: true,
  });

  assert.equal(report.sessions_changed, 3);
  assert.equal(sessionProject('browsing_sessions', CLI_ID), 'app-task');
  assert.deepEqual(eventProjects(CLI_ID), [null, 'app-task']);
  assert.equal(sessionProject('browsing_sessions', SCRATCH_ID), null);
  assert.equal(sessionProject('browsing_sessions', FALLBACK_DB_ID), 'app');
  assert.equal(sessionProject('browsing_sessions', DUP_ID), 'app');
});

test('repairProjectNames keeps winning DB browsing_sessions.cwd fallback instead of pulling losing root summary cwd', () => {
  const winId = 'agr-win-null-summary';
  const losingPath = path.join(cliRoot, 'conversations', `${winId}.db`);
  const winningPath = path.join(desktopRoot, 'conversations', `${winId}.db`);
  fs.writeFileSync(losingPath, 'db');
  fs.writeFileSync(winningPath, 'db');
  const older = new Date('2026-12-10T00:00:00Z');
  const newer = new Date('2026-12-15T00:00:00Z');
  fs.utimesSync(losingPath, older, older);
  fs.utimesSync(winningPath, newer, newer);

  const cliSummaryDb = new Database(path.join(cliRoot, 'conversation_summaries.db'));
  try {
    cliSummaryDb.prepare(
      'INSERT OR REPLACE INTO conversation_summaries (conversation_id, workspace_uris) VALUES (?, ?)',
    ).run(winId, JSON.stringify([`file://${desktopRepo}`]));
  } finally {
    cliSummaryDb.close();
  }
  const desktopSummaryDb = new Database(path.join(desktopRoot, 'conversation_summaries.db'));
  try {
    desktopSummaryDb.prepare(
      'INSERT OR REPLACE INTO conversation_summaries (conversation_id, workspace_uris) VALUES (?, ?)',
    ).run(winId, '[]');
  } finally {
    desktopSummaryDb.close();
  }

  const db = getDb();
  db.prepare(`
    INSERT INTO browsing_sessions (id, agent, project, cwd, started_at, message_count, user_message_count)
    VALUES (?, 'antigravity', 'stale-proj', ?, '2026-12-15T10:00:00Z', 1, 1)
  `).run(winId, goneWorktree);
  db.prepare(`
    INSERT INTO events (session_id, agent_type, event_type, project, created_at)
    VALUES (?, 'antigravity', 'session_start', 'stale-proj', '2026-12-15T10:00:00Z')
  `).run(winId);

  const report = repairProjectNames(db, {
    claudeDir,
    codexDir,
    env: { HOME: fakeHome },
    apply: true,
  });

  assert.equal(sessionProject('browsing_sessions', winId), 'app');
  assert.deepEqual(eventProjects(winId), ['app']);
  assert.ok(report.sessions_changed >= 1);
});
