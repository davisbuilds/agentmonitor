import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import test, { after, beforeEach, mock } from 'node:test';
import type { SchedulerImmediateHandle, SchedulerTimerHandle } from '../src/watcher/import-scheduler.js';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-watcher-import-'));
const dbPath = path.join(tempDir, 'agentmonitor.db');
process.env.AGENTMONITOR_DB_PATH = dbPath;
process.env.AGENTMONITOR_PROJECTS_DIR = path.join(tempDir, 'empty-projects');
process.env.AGENTMONITOR_TIMEZONE = 'UTC';

const { createConfig } = await import('../src/config.js');
const { initSchema } = await import('../src/db/schema.js');
const { closeDb, getDb } = await import('../src/db/connection.js');
const { broadcaster } = await import('../src/sse/emitter.js');
const { claudeHarnessAdapter, importClaudeBytes } = await import('../src/harnesses/claude.js');
const { clearParseCheckpoints, syncSessionFileDetailed } = await import('../src/watcher/index.js');
const { syncCoordinator } = await import('../src/watcher/sync-coordinator.js');
const { ImportScheduler } = await import('../src/watcher/import-scheduler.js');
const { startWatcher, stopWatcher, syncWatchedFileNow } = await import('../src/watcher/service.js');
const { main: cliMain } = await import('../src/cli.js');

initSchema();

interface FakeTimerTask {
  id: number;
  dueAt: number;
  fn: () => void;
  cleared: boolean;
}

interface FakeImmediateTask {
  id: number;
  fn: () => void;
  cleared: boolean;
}

class FakeClock {
  nowMs = 1_000_000;
  private nextId = 1;
  private timers = new Map<number, FakeTimerTask>();
  private immediates = new Map<number, FakeImmediateTask>();

  now = (): number => this.nowMs;

  setTimeout = (fn: () => void, delayMs: number): SchedulerTimerHandle => {
    const id = this.nextId++;
    this.timers.set(id, { id, dueAt: this.nowMs + Math.max(0, delayMs), fn, cleared: false });
    return id as unknown as SchedulerTimerHandle;
  };

  clearTimeout = (handle: SchedulerTimerHandle): void => {
    const task = this.timers.get(handle as unknown as number);
    if (task) {
      task.cleared = true;
      this.timers.delete(task.id);
    }
  };

  setImmediate = (fn: () => void): SchedulerImmediateHandle => {
    const id = this.nextId++;
    this.immediates.set(id, { id, fn, cleared: false });
    return id as unknown as SchedulerImmediateHandle;
  };

  clearImmediate = (handle: SchedulerImmediateHandle): void => {
    const task = this.immediates.get(handle as unknown as number);
    if (task) {
      task.cleared = true;
      this.immediates.delete(task.id);
    }
  };

  get pendingTimerCount(): number {
    return this.timers.size;
  }

  get pendingImmediateCount(): number {
    return this.immediates.size;
  }

  runOneImmediate(): boolean {
    const first = this.immediates.values().next().value as FakeImmediateTask | undefined;
    if (!first) return false;
    this.immediates.delete(first.id);
    if (!first.cleared) first.fn();
    return true;
  }

  flushImmediates(limit = 100): number {
    let ran = 0;
    while (ran < limit && this.runOneImmediate()) {
      ran++;
    }
    return ran;
  }

  advanceBy(ms: number): void {
    const target = this.nowMs + ms;
    while (true) {
      let nextTask: FakeTimerTask | undefined;
      for (const task of this.timers.values()) {
        if (task.dueAt <= target && (!nextTask || task.dueAt < nextTask.dueAt || (task.dueAt === nextTask.dueAt && task.id < nextTask.id))) {
          nextTask = task;
        }
      }
      if (!nextTask) break;
      this.timers.delete(nextTask.id);
      this.nowMs = nextTask.dueAt;
      if (!nextTask.cleared) {
        nextTask.fn();
        this.flushImmediates();
      }
    }
    this.nowMs = target;
    this.flushImmediates();
  }
}

class CaptureStream extends Writable {
  output = '';

  override _write(chunk: Buffer | string, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.output += chunk.toString();
    callback();
  }
}

function attachFakeSseClient(): { chunks: string[]; close: () => void } {
  const chunks: string[] = [];
  const fakeRes = {
    writableEnded: false,
    destroyed: false,
    writeHead: () => fakeRes,
    write: (chunk: string) => {
      chunks.push(chunk);
      return true;
    },
    on: () => fakeRes,
    off: () => fakeRes,
    once: () => fakeRes,
    end: () => {},
  };
  broadcaster.addClient(fakeRes as unknown as Parameters<typeof broadcaster.addClient>[0]);
  return {
    chunks,
    close: () => broadcaster.closeAllClients(),
  };
}

function claudeTurnLines(sessionId: string, turn: number): string {
  const minute = String(turn).padStart(2, '0');
  return [
    JSON.stringify({
      type: 'user',
      sessionId,
      uuid: `${sessionId}-user-${turn}`,
      timestamp: `2026-10-01T10:${minute}:00Z`,
      cwd: '/synthetic/demo-project',
      gitBranch: 'main',
      entrypoint: 'cli',
      message: { role: 'user', content: [{ type: 'text', text: `prompt ${turn}` }] },
    }),
    JSON.stringify({
      type: 'assistant',
      sessionId,
      uuid: `${sessionId}-asst-${turn}`,
      timestamp: `2026-10-01T10:${minute}:05Z`,
      cwd: '/synthetic/demo-project',
      gitBranch: 'main',
      entrypoint: 'cli',
      message: {
        id: `${sessionId}-msg-${turn}`,
        role: 'assistant',
        model: 'claude-sonnet-4-5-20250929',
        content: [{ type: 'text', text: `reply ${turn}` }],
        usage: {
          input_tokens: 1000 * turn,
          output_tokens: 200 * turn,
          cache_read_input_tokens: 500,
          cache_creation_input_tokens: 100,
        },
      },
    }),
  ].join('\n') + '\n';
}

function makeClaudeFile(caseName: string, sessionId: string, content: string, mtimeMs?: number): {
  claudeDir: string;
  filePath: string;
} {
  const claudeDir = path.join(tempDir, caseName, 'claude');
  const filePath = path.join(claudeDir, 'projects', 'demo-project', `${sessionId}.jsonl`);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  if (mtimeMs !== undefined) {
    const sec = mtimeMs / 1000;
    fs.utimesSync(filePath, sec, sec);
  }
  return { claudeDir, filePath };
}

function resetDb(): void {
  const db = getDb();
  assert.equal(fs.realpathSync(db.name), fs.realpathSync(dbPath));
  db.exec(`
    DELETE FROM events;
    DELETE FROM sessions;
    DELETE FROM agents;
    DELETE FROM import_state;
    DELETE FROM browsing_sessions;
    DELETE FROM messages;
    DELETE FROM tool_calls;
    DELETE FROM session_turns;
    DELETE FROM session_items;
    DELETE FROM session_context_observations;
    DELETE FROM watched_files;
    DELETE FROM session_trace_summary;
  `);
}

beforeEach(async () => {
  mock.restoreAll();
  broadcaster.closeAllClients();
  await stopWatcher();
  syncCoordinator.resetForTests();
  clearParseCheckpoints();
  resetDb();
});

after(async () => {
  mock.restoreAll();
  broadcaster.closeAllClients();
  await stopWatcher();
  syncCoordinator.resetForTests();
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('createConfig parses AGENTMONITOR_IMPORT_THROTTLE_SECONDS with default 30 and positive integer validation', () => {
  const defaults = createConfig({}, tempDir) as Record<string, unknown>;
  assert.equal(defaults.importThrottleSeconds, 30);

  const custom = createConfig({ AGENTMONITOR_IMPORT_THROTTLE_SECONDS: '15' }, tempDir) as Record<string, unknown>;
  assert.equal(custom.importThrottleSeconds, 15);

  const zero = createConfig({ AGENTMONITOR_IMPORT_THROTTLE_SECONDS: '0' }, tempDir) as Record<string, unknown>;
  assert.equal(zero.importThrottleSeconds, 30);

  const negative = createConfig({ AGENTMONITOR_IMPORT_THROTTLE_SECONDS: '-10' }, tempDir) as Record<string, unknown>;
  assert.equal(negative.importThrottleSeconds, 30);

  const invalid = createConfig({ AGENTMONITOR_IMPORT_THROTTLE_SECONDS: 'nope' }, tempDir) as Record<string, unknown>;
  assert.equal(invalid.importThrottleSeconds, 30);
});

test('watcher pass imports immediately from pre-read bytes with zero second fs.readFileSync and broadcasts SSE session_update', () => {
  const clock = new FakeClock();
  const scheduler = new ImportScheduler({
    windowMs: 30_000,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setImmediate: clock.setImmediate,
    clearImmediate: clock.clearImmediate,
  });
  const sse = attachFakeSseClient();
  const { filePath } = makeClaudeFile('shared-read', 'cc-shared-1', claudeTurnLines('cc-shared-1', 1));
  const db = getDb();

  const readPaths: string[] = [];
  const originalRead = fs.readFileSync;
  mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
    readPaths.push(path.resolve(String(args[0])));
    return originalRead.apply(fs, args);
  });

  const outcome = syncWatchedFileNow(claudeHarnessAdapter, filePath, db, { importScheduler: scheduler });
  assert.equal(outcome.result, 'parsed');

  const transcriptReads = readPaths.filter(p => p === path.resolve(filePath));
  assert.equal(transcriptReads.length, 1, `expected exactly 1 readFileSync for shared browse+import pass, got ${transcriptReads.length}`);

  const eventCount = db.prepare("SELECT COUNT(*) FROM events WHERE session_id = 'cc-shared-1' AND source = 'import'").pluck().get() as number;
  assert.equal(eventCount, 2);
  const stateRow = db.prepare('SELECT file_hash, parser_version FROM import_state WHERE file_path = ?').get(filePath) as
    | { file_hash: string; parser_version: number }
    | undefined;
  assert.ok(stateRow?.file_hash);
  assert.equal(stateRow?.parser_version, claudeHarnessAdapter.importParserVersion);
  assert.ok(
    sse.chunks.some(chunk => chunk.includes('"type":"session_update"') && chunk.includes('"type":"auto_import"')),
    `expected session_update auto_import SSE broadcast, got ${JSON.stringify(sse.chunks)}`,
  );

  scheduler.stop();
  sse.close();
});

test('rapid appends run at most one import per throttle window and fire one trailing attempt with SSE broadcast at window edge', () => {
  const clock = new FakeClock();
  const scheduler = new ImportScheduler({
    windowMs: 30_000,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setImmediate: clock.setImmediate,
    clearImmediate: clock.clearImmediate,
  });
  const sse = attachFakeSseClient();
  const db = getDb();
  const { filePath } = makeClaudeFile('rapid-appends', 'cc-rapid-1', claudeTurnLines('cc-rapid-1', 1), 1_700_000_000_000);

  syncWatchedFileNow(claudeHarnessAdapter, filePath, db, { importScheduler: scheduler });
  assert.equal(db.prepare("SELECT COUNT(*) FROM events WHERE session_id = 'cc-rapid-1'").pluck().get(), 2);

  sse.chunks.length = 0;

  clock.advanceBy(5_000);
  fs.appendFileSync(filePath, claudeTurnLines('cc-rapid-1', 2));
  fs.utimesSync(filePath, 1_700_000_005, 1_700_000_005);
  syncWatchedFileNow(claudeHarnessAdapter, filePath, db, { importScheduler: scheduler });

  clock.advanceBy(7_000);
  fs.appendFileSync(filePath, claudeTurnLines('cc-rapid-1', 3));
  fs.utimesSync(filePath, 1_700_000_012, 1_700_000_012);
  syncWatchedFileNow(claudeHarnessAdapter, filePath, db, { importScheduler: scheduler });

  clock.advanceBy(8_000);
  fs.appendFileSync(filePath, claudeTurnLines('cc-rapid-1', 4));
  fs.utimesSync(filePath, 1_700_000_020, 1_700_000_020);
  syncWatchedFileNow(claudeHarnessAdapter, filePath, db, { importScheduler: scheduler });

  assert.equal(clock.pendingTimerCount, 1, 'rapid appends should schedule at most one trailing timer');
  assert.equal(db.prepare("SELECT COUNT(*) FROM events WHERE session_id = 'cc-rapid-1'").pluck().get(), 2);

  clock.advanceBy(9_999);
  assert.equal(db.prepare("SELECT COUNT(*) FROM events WHERE session_id = 'cc-rapid-1'").pluck().get(), 2);

  const readPaths: string[] = [];
  const originalRead = fs.readFileSync;
  mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
    readPaths.push(path.resolve(String(args[0])));
    return originalRead.apply(fs, args);
  });

  clock.advanceBy(1);
  assert.equal(db.prepare("SELECT COUNT(*) FROM events WHERE session_id = 'cc-rapid-1'").pluck().get(), 8);
  assert.equal(readPaths.filter(p => p === path.resolve(filePath)).length, 1, 'trailing attempt reads transcript once');
  assert.equal(clock.pendingTimerCount, 0);
  assert.ok(
    sse.chunks.some(chunk => chunk.includes('"type":"session_update"') && chunk.includes('"type":"auto_import"')),
    'trailing import must broadcast session_update auto_import',
  );

  scheduler.stop();
  sse.close();
});

test('partial final line defers import for exactly one window then imports via insert-only path, or runs immediately when completed', () => {
  const clock = new FakeClock();
  const loggedErrors: string[] = [];
  const scheduler = new ImportScheduler({
    windowMs: 30_000,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setImmediate: clock.setImmediate,
    clearImmediate: clock.clearImmediate,
    logError: msg => loggedErrors.push(msg),
  });
  const db = getDb();

  const partialText = `${claudeTurnLines('cc-partial-hold', 1)}{"type":"assistant","sessionId":"cc-partial-hold"`;
  const { filePath: holdFile } = makeClaudeFile('partial-hold', 'cc-partial-hold', partialText, 1_700_000_100_000);

  syncWatchedFileNow(claudeHarnessAdapter, holdFile, db, { importScheduler: scheduler });
  assert.equal(db.prepare("SELECT COUNT(*) FROM events WHERE session_id = 'cc-partial-hold'").pluck().get(), 0);
  assert.equal(clock.pendingTimerCount, 1);

  clock.advanceBy(29_999);
  assert.equal(db.prepare("SELECT COUNT(*) FROM events WHERE session_id = 'cc-partial-hold'").pluck().get(), 0);

  clock.advanceBy(1);
  assert.equal(db.prepare("SELECT COUNT(*) FROM events WHERE session_id = 'cc-partial-hold'").pluck().get(), 2);
  assert.equal(db.prepare('SELECT COUNT(*) FROM import_state WHERE file_path = ?').pluck().get(holdFile), 0);
  assert.ok(loggedErrors.length >= 1, 'insert-only partial-tail import should be logged as unwritten import_state');

  const partialCompleteText = `${claudeTurnLines('cc-partial-complete', 1)}{"type":"user","sessionId":"cc-partial-complete"`;
  const { filePath: completeFile } = makeClaudeFile('partial-complete', 'cc-partial-complete', partialCompleteText, 1_700_000_200_000);

  syncWatchedFileNow(claudeHarnessAdapter, completeFile, db, { importScheduler: scheduler });
  assert.equal(db.prepare("SELECT COUNT(*) FROM events WHERE session_id = 'cc-partial-complete'").pluck().get(), 0);

  clock.advanceBy(5_000);
  fs.writeFileSync(completeFile, `${claudeTurnLines('cc-partial-complete', 1)}${claudeTurnLines('cc-partial-complete', 2)}`);
  fs.utimesSync(completeFile, 1_700_000_205, 1_700_000_205);
  syncWatchedFileNow(claudeHarnessAdapter, completeFile, db, { importScheduler: scheduler });

  assert.equal(db.prepare("SELECT COUNT(*) FROM events WHERE session_id = 'cc-partial-complete'").pluck().get(), 4);
  assert.equal(db.prepare('SELECT COUNT(*) FROM import_state WHERE file_path = ?').pluck().get(completeFile), 1);

  scheduler.stop();
});

test('EV-NEG-02: malformed lines leave import_state unwritten, keep browse projection intact, back off up to 10 windows, and reset on stamp change', () => {
  const clock = new FakeClock();
  const loggedErrors: string[] = [];
  let importAttempts = 0;
  const db = getDb();

  const malformedContent = `${claudeTurnLines('cc-malformed-1', 1)}{not-valid-json\n`;
  const { filePath } = makeClaudeFile('malformed-backoff', 'cc-malformed-1', malformedContent, 1_700_000_300_000);

  const scheduler = new ImportScheduler({
    windowMs: 10_000,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setImmediate: clock.setImmediate,
    clearImmediate: clock.clearImmediate,
    logError: msg => loggedErrors.push(msg),
    importBytes: (_harnessId, targetDb, targetPath, preRead, version) => {
      importAttempts++;
      return importClaudeBytes(targetDb, targetPath, preRead, {}, version);
    },
  });

  syncWatchedFileNow(claudeHarnessAdapter, filePath, db, { importScheduler: scheduler });
  assert.equal(importAttempts, 1);
  assert.equal(db.prepare("SELECT COUNT(*) FROM browsing_sessions WHERE id = 'cc-malformed-1'").pluck().get(), 1);
  assert.equal(db.prepare('SELECT COUNT(*) FROM import_state WHERE file_path = ?').pluck().get(filePath), 0);
  assert.equal(loggedErrors.length, 1);

  const expectedBackoffWindows = [1, 2, 4, 8, 10, 10];
  for (const [index, windows] of expectedBackoffWindows.entries()) {
    const beforeAttempts = importAttempts;
    syncWatchedFileNow(claudeHarnessAdapter, filePath, db, { importScheduler: scheduler });
    assert.equal(importAttempts, beforeAttempts, `attempt should be held in backoff #${index + 1}`);

    clock.advanceBy(windows * 10_000 - 1);
    assert.equal(importAttempts, beforeAttempts, `attempt must not fire before ${windows} window(s)`);

    clock.advanceBy(1);
    assert.equal(importAttempts, beforeAttempts + 1, `attempt should fire at ${windows} window(s)`);
  }

  syncWatchedFileNow(claudeHarnessAdapter, filePath, db, { importScheduler: scheduler });
  assert.equal(clock.pendingTimerCount, 1);

  clock.advanceBy(10_000);
  fs.writeFileSync(filePath, `${claudeTurnLines('cc-malformed-1', 1)}${claudeTurnLines('cc-malformed-1', 2)}`);
  fs.utimesSync(filePath, 1_700_000_500, 1_700_000_500);

  const attemptsBeforeGrow = importAttempts;
  syncWatchedFileNow(claudeHarnessAdapter, filePath, db, { importScheduler: scheduler });
  assert.equal(
    importAttempts,
    attemptsBeforeGrow + 1,
    'stamp change must reset 10-window backoff and allow import once 1 window has elapsed',
  );
  assert.equal(db.prepare('SELECT COUNT(*) FROM import_state WHERE file_path = ?').pluck().get(filePath), 1);

  scheduler.stop();
});

test('EV-NEG-02: thrown import error is logged, keeps browse projection intact, and backs off', () => {
  const clock = new FakeClock();
  const loggedErrors: Array<{ msg: string; err: unknown }> = [];
  let calls = 0;
  const db = getDb();
  const { filePath } = makeClaudeFile('throw-backoff', 'cc-throw-1', claudeTurnLines('cc-throw-1', 1), 1_700_000_600_000);

  const scheduler = new ImportScheduler({
    windowMs: 10_000,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setImmediate: clock.setImmediate,
    clearImmediate: clock.clearImmediate,
    logError: (msg, err) => loggedErrors.push({ msg, err }),
    importBytes: () => {
      calls++;
      throw new Error('simulated import failure');
    },
  });

  const outcome = syncWatchedFileNow(claudeHarnessAdapter, filePath, db, { importScheduler: scheduler });
  assert.equal(outcome.result, 'parsed');
  assert.equal(calls, 1);
  assert.equal(loggedErrors.length, 1);
  assert.equal(db.prepare("SELECT COUNT(*) FROM browsing_sessions WHERE id = 'cc-throw-1'").pluck().get(), 1);
  assert.equal(db.prepare('SELECT COUNT(*) FROM import_state WHERE file_path = ?').pluck().get(filePath), 0);

  syncWatchedFileNow(claudeHarnessAdapter, filePath, db, { importScheduler: scheduler });
  clock.advanceBy(9_999);
  assert.equal(calls, 1);
  clock.advanceBy(1);
  assert.equal(calls, 2);

  syncWatchedFileNow(claudeHarnessAdapter, filePath, db, { importScheduler: scheduler });
  clock.advanceBy(19_999);
  assert.equal(calls, 2);
  clock.advanceBy(1);
  assert.equal(calls, 3);

  scheduler.stop();
});

test('EV-REC-01: startup sweep recovers stale import_state when watched_files is already current without interval import', async () => {
  const caseDir = path.join(tempDir, 'crash-recovery');
  const claudeDir = path.join(caseDir, 'claude');
  const codexHome = path.join(caseDir, 'codex');
  const antigravityDir = path.join(caseDir, 'antigravity');
  fs.mkdirSync(path.join(codexHome, 'sessions'), { recursive: true });
  fs.mkdirSync(antigravityDir, { recursive: true });

  const filePath = path.join(claudeDir, 'projects', 'demo-project', 'cc-crash-rec.jsonl');
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, claudeTurnLines('cc-crash-rec', 1));

  const db = getDb();
  const preCrash = syncSessionFileDetailed(db, filePath, { parserVersion: claudeHarnessAdapter.watcherParserVersion });
  assert.equal(preCrash.result, 'parsed');
  assert.equal(db.prepare("SELECT COUNT(*) FROM events WHERE session_id = 'cc-crash-rec'").pluck().get(), 0);
  assert.equal(db.prepare('SELECT COUNT(*) FROM import_state WHERE file_path = ?').pluck().get(filePath), 0);

  const sse = attachFakeSseClient();
  const scheduler = new ImportScheduler({ windowMs: 30_000, enabled: true });
  await startWatcher({ claudeDir, codexHome, antigravityDir }, { importScheduler: scheduler });

  let imported = 0;
  for (let i = 0; i < 40; i++) {
    imported = db.prepare("SELECT COUNT(*) FROM events WHERE session_id = 'cc-crash-rec' AND source = 'import'").pluck().get() as number;
    if (imported === 2) break;
    await delay(25);
  }
  assert.equal(imported, 2, 'startup sweep should recover missing import_state via drain queue');
  assert.equal(db.prepare('SELECT COUNT(*) FROM import_state WHERE file_path = ?').pluck().get(filePath), 1);
  assert.ok(
    sse.chunks.some(chunk => chunk.includes('"type":"session_update"') && chunk.includes('"type":"auto_import"')),
    'crash recovery import should broadcast session_update',
  );

  await stopWatcher();
  sse.close();
});

test('message_count === 0 file with valid non-message import events still triggers shared-read import', () => {
  const clock = new FakeClock();
  const scheduler = new ImportScheduler({
    windowMs: 30_000,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setImmediate: clock.setImmediate,
    clearImmediate: clock.clearImmediate,
  });
  const db = getDb();
  const toolOnlyLine = JSON.stringify({
    type: 'tool_use',
    sessionId: 'cc-zero-msg',
    uuid: 'cc-zero-msg-u1',
    timestamp: '2026-10-01T10:00:00Z',
    cwd: '/synthetic/demo-project',
    name: 'Bash',
    input: { command: 'echo ok' },
  }) + '\n';
  const { filePath } = makeClaudeFile('zero-msg', 'cc-zero-msg', toolOnlyLine);

  const readPaths: string[] = [];
  const originalRead = fs.readFileSync;
  mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
    readPaths.push(path.resolve(String(args[0])));
    return originalRead.apply(fs, args);
  });

  const outcome = syncWatchedFileNow(claudeHarnessAdapter, filePath, db, { importScheduler: scheduler });
  assert.equal(outcome.result, 'skipped');
  assert.ok(outcome.importDue?.preRead, 'message_count === 0 outcome should still carry preRead importDue');
  assert.equal(readPaths.filter(p => p === path.resolve(filePath)).length, 1);
  assert.equal(db.prepare("SELECT COUNT(*) FROM browsing_sessions WHERE id = 'cc-zero-msg'").pluck().get(), 0);
  assert.equal(db.prepare("SELECT COUNT(*) FROM events WHERE session_id = 'cc-zero-msg' AND source = 'import'").pluck().get(), 1);
  assert.equal(db.prepare('SELECT COUNT(*) FROM import_state WHERE file_path = ?').pluck().get(filePath), 1);

  scheduler.stop();
});

test('SC-05: version independence — raising importParserVersion re-imports without re-projecting, raising watcherParserVersion re-projects without re-importing', () => {
  const db = getDb();
  const { filePath } = makeClaudeFile('version-indep', 'cc-ver-1', claudeTurnLines('cc-ver-1', 1));
  const clock = new FakeClock();
  const scheduler = new ImportScheduler({
    windowMs: 30_000,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setImmediate: clock.setImmediate,
    clearImmediate: clock.clearImmediate,
  });

  syncWatchedFileNow(claudeHarnessAdapter, filePath, db, { importScheduler: scheduler });
  assert.equal(db.prepare('SELECT parser_version FROM watched_files WHERE file_path = ?').pluck().get(filePath), claudeHarnessAdapter.watcherParserVersion);
  assert.equal(db.prepare('SELECT parser_version FROM import_state WHERE file_path = ?').pluck().get(filePath), claudeHarnessAdapter.importParserVersion);

  const importBumpOutcome = syncSessionFileDetailed(db, filePath, {
    parserVersion: claudeHarnessAdapter.watcherParserVersion,
    importParserVersion: claudeHarnessAdapter.importParserVersion + 1,
  });
  assert.equal(importBumpOutcome.result, 'skipped');
  assert.ok(importBumpOutcome.importDue, 'bumped importParserVersion should trigger importDue even when browse is skipped');

  clock.advanceBy(30_000);
  scheduler.requestImport({
    harnessId: 'claude',
    filePath: importBumpOutcome.importDue.filePath,
    db,
    stamp: importBumpOutcome.importDue.stamp,
    importParserVersion: claudeHarnessAdapter.importParserVersion + 1,
    preRead: importBumpOutcome.importDue.preRead,
  });
  assert.equal(db.prepare('SELECT parser_version FROM import_state WHERE file_path = ?').pluck().get(filePath), claudeHarnessAdapter.importParserVersion + 1);
  assert.equal(db.prepare('SELECT parser_version FROM watched_files WHERE file_path = ?').pluck().get(filePath), claudeHarnessAdapter.watcherParserVersion);

  const watcherBumpOutcome = syncSessionFileDetailed(db, filePath, {
    parserVersion: claudeHarnessAdapter.watcherParserVersion + 1,
    importParserVersion: claudeHarnessAdapter.importParserVersion + 1,
  });
  assert.equal(watcherBumpOutcome.result, 'parsed');
  assert.equal(watcherBumpOutcome.parserUpgrade, true);
  assert.equal(watcherBumpOutcome.importDue, undefined, 'bumped watcherParserVersion must not trigger re-import when import_state is current');

  scheduler.stop();
});

test('EV-NEG-01 / SC-06: deleting transcript before trailing attempt skips silently and preserves all events and sessions, while empty existing file reconciles as today', () => {
  const clock = new FakeClock();
  const loggedErrors: string[] = [];
  const scheduler = new ImportScheduler({
    windowMs: 30_000,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setImmediate: clock.setImmediate,
    clearImmediate: clock.clearImmediate,
    logError: msg => loggedErrors.push(msg),
  });
  const db = getDb();
  const { filePath } = makeClaudeFile('deleted-retention', 'cc-del-1', claudeTurnLines('cc-del-1', 1), 1_700_000_700_000);

  syncWatchedFileNow(claudeHarnessAdapter, filePath, db, { importScheduler: scheduler });
  assert.equal(db.prepare("SELECT COUNT(*) FROM events WHERE session_id = 'cc-del-1'").pluck().get(), 2);
  assert.equal(db.prepare("SELECT COUNT(*) FROM sessions WHERE id = 'cc-del-1'").pluck().get(), 1);

  clock.advanceBy(5_000);
  fs.appendFileSync(filePath, claudeTurnLines('cc-del-1', 2));
  fs.utimesSync(filePath, 1_700_000_705, 1_700_000_705);
  syncWatchedFileNow(claudeHarnessAdapter, filePath, db, { importScheduler: scheduler });
  assert.equal(clock.pendingTimerCount, 1);

  clock.advanceBy(5_000);
  fs.unlinkSync(filePath);

  clock.advanceBy(25_000);
  assert.equal(loggedErrors.length, 0, 'missing file on trailing attempt must skip silently without error');
  assert.equal(db.prepare("SELECT COUNT(*) FROM events WHERE session_id = 'cc-del-1'").pluck().get(), 2);
  assert.equal(db.prepare("SELECT COUNT(*) FROM sessions WHERE id = 'cc-del-1'").pluck().get(), 1);
  assert.equal(db.prepare('SELECT COUNT(*) FROM import_state WHERE file_path = ?').pluck().get(filePath), 1);

  const { filePath: truncFile } = makeClaudeFile('truncated-reconcile', 'cc-trunc-1', claudeTurnLines('cc-trunc-1', 1), 1_700_000_750_000);
  syncWatchedFileNow(claudeHarnessAdapter, truncFile, db, { importScheduler: scheduler });
  assert.equal(db.prepare("SELECT COUNT(*) FROM events WHERE session_id = 'cc-trunc-1'").pluck().get(), 2);

  clock.advanceBy(30_000);
  fs.writeFileSync(truncFile, '');
  fs.utimesSync(truncFile, 1_700_000_780, 1_700_000_780);
  syncWatchedFileNow(claudeHarnessAdapter, truncFile, db, { importScheduler: scheduler });
  assert.equal(db.prepare("SELECT COUNT(*) FROM events WHERE session_id = 'cc-trunc-1' AND source = 'import'").pluck().get(), 0);
  assert.equal(db.prepare('SELECT COUNT(*) FROM import_state WHERE file_path = ?').pluck().get(truncFile), 1);

  scheduler.stop();
});

test('hash-skip early return attaches preRead importDue, performs zero second read, and broadcasts SSE session_update', () => {
  const clock = new FakeClock();
  const scheduler = new ImportScheduler({
    windowMs: 30_000,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setImmediate: clock.setImmediate,
    clearImmediate: clock.clearImmediate,
  });
  const sse = attachFakeSseClient();
  const db = getDb();
  const { filePath } = makeClaudeFile('hash-skip', 'cc-hash-skip-1', claudeTurnLines('cc-hash-skip-1', 1), 1_700_000_900_000);

  const browseOnly = syncSessionFileDetailed(db, filePath, { parserVersion: claudeHarnessAdapter.watcherParserVersion });
  assert.equal(browseOnly.result, 'parsed');
  assert.equal(db.prepare('SELECT COUNT(*) FROM import_state WHERE file_path = ?').pluck().get(filePath), 0);

  fs.utimesSync(filePath, 1_700_000_905, 1_700_000_905);
  const readPaths: string[] = [];
  const originalRead = fs.readFileSync;
  mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
    readPaths.push(path.resolve(String(args[0])));
    return originalRead.apply(fs, args);
  });

  const outcome = syncWatchedFileNow(claudeHarnessAdapter, filePath, db, { importScheduler: scheduler });
  assert.equal(outcome.result, 'skipped');
  assert.ok(outcome.importDue?.preRead, 'hash-skip path should attach preRead importDue');
  assert.equal(readPaths.filter(p => p === path.resolve(filePath)).length, 1);
  assert.equal(db.prepare("SELECT COUNT(*) FROM events WHERE session_id = 'cc-hash-skip-1' AND source = 'import'").pluck().get(), 2);
  assert.ok(
    sse.chunks.some(chunk => chunk.includes('"type":"session_update"') && chunk.includes('"type":"auto_import"')),
    'import after browse hash-skip must still broadcast session_update',
  );

  scheduler.stop();
  sse.close();
});

test('SC-04: drain queue waits while sweep is busy and yields via setImmediate between files in FIFO order', () => {
  const clock = new FakeClock();
  let sweepBusy = true;
  const importedOrder: string[] = [];
  const db = getDb();

  const f1 = makeClaudeFile('drain-fifo', 'cc-fifo-1', claudeTurnLines('cc-fifo-1', 1)).filePath;
  const f2 = makeClaudeFile('drain-fifo', 'cc-fifo-2', claudeTurnLines('cc-fifo-2', 1)).filePath;
  const f3 = makeClaudeFile('drain-fifo', 'cc-fifo-3', claudeTurnLines('cc-fifo-3', 1)).filePath;

  const scheduler = new ImportScheduler({
    windowMs: 30_000,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setImmediate: clock.setImmediate,
    clearImmediate: clock.clearImmediate,
    isSweepBusy: harnessId => harnessId === 'claude' && sweepBusy,
    importBytes: (_harnessId, targetDb, targetPath, preRead, version) => {
      importedOrder.push(path.basename(targetPath, '.jsonl'));
      return importClaudeBytes(targetDb, targetPath, preRead, {}, version);
    },
  });

  for (const filePath of [f1, f2, f3]) {
    const stat = fs.statSync(filePath, { bigint: true });
    scheduler.enqueueSweepImport({
      harnessId: 'claude',
      filePath,
      db,
      stamp: { size: Number(stat.size), mtime: stat.mtimeNs.toString() },
      importParserVersion: claudeHarnessAdapter.importParserVersion,
    });
  }

  clock.flushImmediates();
  assert.deepEqual(importedOrder, [], 'drain queue must wait while sweep is busy');

  sweepBusy = false;
  scheduler.notifySweepComplete('claude');

  assert.equal(clock.runOneImmediate(), true);
  assert.deepEqual(importedOrder, ['cc-fifo-1']);
  assert.equal(clock.pendingImmediateCount, 1, 'drain queue should yield via setImmediate before next file');

  assert.equal(clock.runOneImmediate(), true);
  assert.deepEqual(importedOrder, ['cc-fifo-1', 'cc-fifo-2']);
  assert.equal(clock.pendingImmediateCount, 1);

  assert.equal(clock.runOneImmediate(), true);
  assert.deepEqual(importedOrder, ['cc-fifo-1', 'cc-fifo-2', 'cc-fifo-3']);
  assert.equal(clock.pendingImmediateCount, 0);

  scheduler.stop();
});

test('SC-05: amon sync sessions (with and without --force) stays strictly browse-only and writes zero events or import_state', async () => {
  const { claudeDir, filePath } = makeClaudeFile('cli-sync-browse-only', 'cc-browse-only', claudeTurnLines('cc-browse-only', 1));

  const runSync = async (extraArgs: string[]) => {
    const stdout = new CaptureStream();
    const stderr = new CaptureStream();
    const res = await cliMain(
      ['node', 'cli.js', 'sync', 'sessions', '--source', 'claude', '--claude-dir', claudeDir, '--json', ...extraArgs],
      { stdout, stderr },
    );
    assert.equal(res.exitCode, 0, `sync sessions failed: ${stderr.output}`);
  };

  await runSync([]);
  let db = getDb();
  assert.equal(db.prepare("SELECT COUNT(*) FROM browsing_sessions WHERE id = 'cc-browse-only'").pluck().get(), 1);
  assert.equal(db.prepare('SELECT COUNT(*) FROM watched_files WHERE file_path = ?').pluck().get(filePath), 1);
  assert.equal(db.prepare('SELECT COUNT(*) FROM events').pluck().get(), 0);
  assert.equal(db.prepare('SELECT COUNT(*) FROM import_state').pluck().get(), 0);

  await runSync(['--force']);
  db = getDb();
  assert.equal(db.prepare("SELECT COUNT(*) FROM browsing_sessions WHERE id = 'cc-browse-only'").pluck().get(), 1);
  assert.equal(db.prepare('SELECT COUNT(*) FROM events').pluck().get(), 0);
  assert.equal(db.prepare('SELECT COUNT(*) FROM import_state').pluck().get(), 0);
});

test('SC-07 & stop(): disabled scheduler ignores requests, --no-import disables watcher import, and stop() cancels all pending timers and queued attempts', async () => {
  const clock = new FakeClock();
  const db = getDb();

  const disabledScheduler = new ImportScheduler({
    windowMs: 30_000,
    enabled: false,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setImmediate: clock.setImmediate,
    clearImmediate: clock.clearImmediate,
  });
  const { filePath: disabledFile } = makeClaudeFile('disabled-sched', 'cc-disabled-1', claudeTurnLines('cc-disabled-1', 1));
  syncWatchedFileNow(claudeHarnessAdapter, disabledFile, db, { importScheduler: disabledScheduler });
  assert.equal(db.prepare("SELECT COUNT(*) FROM events WHERE session_id = 'cc-disabled-1'").pluck().get(), 0);
  assert.equal(clock.pendingTimerCount, 0);

  const noImportCase = path.join(tempDir, 'no-import-start-watcher');
  const noImportClaude = path.join(noImportCase, 'claude');
  const noImportCodex = path.join(noImportCase, 'codex');
  const noImportAgr = path.join(noImportCase, 'antigravity');
  fs.mkdirSync(path.join(noImportCodex, 'sessions'), { recursive: true });
  fs.mkdirSync(noImportAgr, { recursive: true });
  const noImportFile = path.join(noImportClaude, 'projects', 'p', 'cc-no-import.jsonl');
  fs.mkdirSync(path.dirname(noImportFile), { recursive: true });
  fs.writeFileSync(noImportFile, claudeTurnLines('cc-no-import', 1));

  await startWatcher({ claudeDir: noImportClaude, codexHome: noImportCodex, antigravityDir: noImportAgr }, { noImport: true });
  await delay(50);
  assert.equal(db.prepare("SELECT COUNT(*) FROM browsing_sessions WHERE id = 'cc-no-import'").pluck().get(), 1);
  assert.equal(db.prepare("SELECT COUNT(*) FROM events WHERE session_id = 'cc-no-import'").pluck().get(), 0);
  await stopWatcher();

  const activeScheduler = new ImportScheduler({
    windowMs: 30_000,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setImmediate: clock.setImmediate,
    clearImmediate: clock.clearImmediate,
  });
  const { filePath: stopFile } = makeClaudeFile('stop-cancel', 'cc-stop-1', claudeTurnLines('cc-stop-1', 1), 1_700_000_800_000);
  syncWatchedFileNow(claudeHarnessAdapter, stopFile, db, { importScheduler: activeScheduler });
  assert.equal(db.prepare("SELECT COUNT(*) FROM events WHERE session_id = 'cc-stop-1'").pluck().get(), 2);

  clock.advanceBy(5_000);
  fs.appendFileSync(stopFile, claudeTurnLines('cc-stop-1', 2));
  fs.utimesSync(stopFile, 1_700_000_805, 1_700_000_805);
  syncWatchedFileNow(claudeHarnessAdapter, stopFile, db, { importScheduler: activeScheduler });
  assert.equal(clock.pendingTimerCount, 1);

  const { filePath: queuedStopFile } = makeClaudeFile('stop-cancel-q', 'cc-stop-2', claudeTurnLines('cc-stop-2', 1));
  const stat = fs.statSync(queuedStopFile, { bigint: true });
  activeScheduler.enqueueSweepImport({
    harnessId: 'claude',
    filePath: queuedStopFile,
    db,
    stamp: { size: Number(stat.size), mtime: stat.mtimeNs.toString() },
    importParserVersion: claudeHarnessAdapter.importParserVersion,
  });
  assert.ok(clock.pendingImmediateCount >= 1);

  activeScheduler.stop();
  assert.equal(clock.pendingTimerCount, 0);
  assert.equal(clock.pendingImmediateCount, 0);
  assert.equal(activeScheduler.hasPendingWork(), false);

  clock.advanceBy(60_000);
  assert.equal(db.prepare("SELECT COUNT(*) FROM events WHERE session_id = 'cc-stop-1'").pluck().get(), 2);
  assert.equal(db.prepare("SELECT COUNT(*) FROM events WHERE session_id = 'cc-stop-2'").pluck().get(), 0);
});
