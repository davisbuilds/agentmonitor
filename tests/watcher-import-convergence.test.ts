import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { zstdCompressSync } from 'node:zlib';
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
const { insertEvent } = await import('../src/db/queries.js');
const { broadcaster } = await import('../src/sse/emitter.js');
const { claudeHarnessAdapter, importClaudeBytes } = await import('../src/harnesses/claude.js');
const { codexHarnessAdapter, processCodexFile } = await import('../src/harnesses/codex.js');
const { CODEX_LINEAGE_VERSION } = await import('../src/import/codex-rollout.js');
const { clearParseCheckpoints, syncCodexSessionFileDetailed, syncSessionFileDetailed } = await import('../src/watcher/index.js');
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

function sha256Hex(bytes: Buffer): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function jsonlLines(records: unknown[]): string {
  return records.map(record => JSON.stringify(record)).join('\n') + '\n';
}

function codexHeaderAndTurn(sessionId: string, model = 'gpt-5.6-terra'): unknown[] {
  return [
    {
      type: 'session_meta',
      timestamp: '2026-11-01T10:00:00Z',
      payload: {
        id: sessionId,
        cwd: '/synthetic/codex-project',
        source: 'cli',
        timestamp: '2026-11-01T10:00:00Z',
      },
    },
    {
      type: 'turn_context',
      timestamp: '2026-11-01T10:00:01Z',
      payload: { model },
    },
  ];
}

function codexTurnRecords(turn: number, inputTokens: number, cachedTokens: number, outputTokens: number): unknown[] {
  const minute = String(turn).padStart(2, '0');
  return [
    {
      type: 'response_item',
      timestamp: `2026-11-01T10:${minute}:00Z`,
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: `codex prompt ${turn}` }],
      },
    },
    {
      type: 'response_item',
      timestamp: `2026-11-01T10:${minute}:02Z`,
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: `codex reply ${turn}` }],
      },
    },
    {
      type: 'event_msg',
      timestamp: `2026-11-01T10:${minute}:05Z`,
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: inputTokens,
            cached_input_tokens: cachedTokens,
            output_tokens: outputTokens,
          },
        },
      },
    },
  ];
}

function makeCodexFile(
  caseName: string,
  sessionId: string,
  content: string | Buffer,
  options: { mtimeMs?: number; fileName?: string; subDir?: string } = {},
): { codexHome: string; filePath: string } {
  const codexHome = path.join(tempDir, caseName, 'codex');
  const subDir = options.subDir ?? path.join('2026', '11', '01');
  const fileName = options.fileName ?? `rollout-2026-11-01T10-00-00-${sessionId}.jsonl`;
  const filePath = path.join(codexHome, 'sessions', subDir, fileName);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  if (options.mtimeMs !== undefined) {
    const sec = options.mtimeMs / 1000;
    fs.utimesSync(filePath, sec, sec);
  }
  return { codexHome, filePath: path.resolve(filePath) };
}

function makePaginatedCodexFamily(
  caseName: string,
  sessionId: string,
  pageId: string,
  abandonedId: string,
  mtimeMs = 1_700_001_000_000,
): { codexHome: string; root: string; page: string; abandoned: string } {
  const codexHome = path.join(tempDir, caseName, 'codex');
  const model = 'gpt-5.6-terra';
  const oldDay = '2026-11-01';
  const suffixDay = '2026-11-02';
  const today = '2026-11-11';
  const meta = (ordinal: number, day: string, extra: Record<string, unknown> = {}) => ({
    ordinal,
    type: 'session_meta',
    timestamp: `${day}T10:00:00Z`,
    payload: {
      id: sessionId,
      cwd: '/synthetic/codex-paginated',
      source: 'cli',
      timestamp: `${oldDay}T10:00:00Z`,
      history_mode: 'paginated',
      ...extra,
    },
  });
  const turn = (ordinal: number, day: string) => ({
    ordinal,
    type: 'turn_context',
    timestamp: `${day}T10:00:01Z`,
    payload: { model },
  });
  const message = (ordinal: number, day: string, role: 'user' | 'assistant', text: string) => ({
    ordinal,
    type: 'response_item',
    timestamp: `${day}T10:00:02Z`,
    payload: {
      type: 'message',
      role,
      content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }],
    },
  });
  const counter = (ordinal: number, day: string, minute: number, input: number, cached: number, output: number) => ({
    ordinal,
    type: 'event_msg',
    timestamp: `${day}T10:${String(minute).padStart(2, '0')}:00Z`,
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: {
          input_tokens: input,
          cached_input_tokens: cached,
          output_tokens: output,
        },
      },
    },
  });

  const prefix = [
    meta(0, oldDay),
    turn(1, oldDay),
    message(2, oldDay, 'user', 'root question'),
    message(3, oldDay, 'assistant', 'root answer'),
    counter(4, oldDay, 1, 200_000, 100_000, 2_000),
  ];
  const prefixBytes = Buffer.byteLength(jsonlLines(prefix), 'utf8');
  const rootLines = [
    ...prefix,
    turn(5, suffixDay),
    counter(6, suffixDay, 1, 205_000, 102_000, 2_050),
  ];
  const pageLines = [
    meta(5, today, {
      history_base: {
        thread_id: sessionId,
        end_byte_offset: prefixBytes,
        end_ordinal_exclusive: 5,
      },
    }),
    turn(6, today),
    message(7, today, 'user', 'page follow-up'),
    message(8, today, 'assistant', 'page reply'),
    counter(9, today, 1, 200_000, 100_000, 2_000),
    counter(10, today, 2, 201_000, 100_400, 2_010),
  ];
  const abandonedLines = [
    meta(5, '2026-11-05', {
      history_base: {
        thread_id: sessionId,
        end_byte_offset: prefixBytes,
        end_ordinal_exclusive: 5,
      },
    }),
    turn(6, '2026-11-05'),
    counter(7, '2026-11-05', 1, 200_000, 100_000, 2_000),
    counter(8, '2026-11-05', 2, 202_000, 100_500, 2_030),
  ];

  const root = path.resolve(path.join(codexHome, 'sessions', 'a-root', `rollout-2026-11-01T10-00-00-${sessionId}.jsonl`));
  const abandoned = path.resolve(path.join(codexHome, 'sessions', 'b-abandoned', `rollout-2026-11-05T10-00-00-${abandonedId}.jsonl`));
  const page = path.resolve(path.join(codexHome, 'sessions', 'c-page', `rollout-2026-11-11T10-00-00-${pageId}.jsonl`));
  const sec = mtimeMs / 1000;
  for (const [file, lines] of [[root, rootLines], [abandoned, abandonedLines], [page, pageLines]] as const) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, jsonlLines(lines));
    fs.utimesSync(file, sec, sec);
  }
  return { codexHome, root, page, abandoned };
}

test('Codex non-paginated watcher pass imports immediately from pre-read bytes with zero duplicate reads and broadcasts SSE', () => {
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
  const sessionId = '01c10000-0000-7000-8000-000000000001';
  const content = jsonlLines([
    ...codexHeaderAndTurn(sessionId),
    ...codexTurnRecords(1, 20_000, 8_000, 500),
  ]);
  const { filePath } = makeCodexFile('codex-shared-read', sessionId, content, { mtimeMs: 1_700_001_000_000 });
  const db = getDb();

  const readPaths: string[] = [];
  const originalRead = fs.readFileSync;
  mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
    readPaths.push(path.resolve(String(args[0])));
    return originalRead.apply(fs, args);
  });

  const outcome = syncWatchedFileNow(codexHarnessAdapter, filePath, db, { importScheduler: scheduler });
  assert.equal(outcome.result, 'parsed');

  const rolloutReads = readPaths.filter(p => p === filePath);
  assert.equal(rolloutReads.length, 1, `expected 1 readFileSync for shared Codex browse+import pass, got ${rolloutReads.length}`);

  const eventCount = db.prepare("SELECT COUNT(*) FROM events WHERE session_id = ? AND source = 'import'").pluck().get(sessionId) as number;
  assert.ok(eventCount >= 3, `expected imported Codex events, got ${eventCount}`);
  const stateRow = db.prepare('SELECT file_hash, parser_version FROM import_state WHERE file_path = ?').get(filePath) as
    | { file_hash: string; parser_version: number }
    | undefined;
  assert.equal(stateRow?.file_hash, sha256Hex(Buffer.from(content, 'utf8')));
  assert.equal(stateRow?.parser_version, codexHarnessAdapter.importParserVersion);
  assert.ok(
    sse.chunks.some(chunk => chunk.includes('"type":"session_update"') && chunk.includes('"type":"auto_import"')),
    `expected session_update auto_import SSE broadcast, got ${JSON.stringify(sse.chunks)}`,
  );

  scheduler.stop();
  sse.close();
});

test('Codex rapid appends throttle within window and fire one trailing import with SSE broadcast', () => {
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
  const sessionId = '01c20000-0000-7000-8000-000000000001';
  const { filePath } = makeCodexFile(
    'codex-rapid-appends',
    sessionId,
    jsonlLines([...codexHeaderAndTurn(sessionId), ...codexTurnRecords(1, 20_000, 8_000, 500)]),
    { mtimeMs: 1_700_001_100_000 },
  );

  syncWatchedFileNow(codexHarnessAdapter, filePath, db, { importScheduler: scheduler });
  const initialEvents = db.prepare("SELECT COUNT(*) FROM events WHERE session_id = ? AND event_type = 'llm_response'").pluck().get(sessionId) as number;
  assert.equal(initialEvents, 1);

  sse.chunks.length = 0;

  clock.advanceBy(5_000);
  fs.appendFileSync(filePath, jsonlLines(codexTurnRecords(2, 35_000, 12_000, 900)));
  fs.utimesSync(filePath, 1_700_001_105, 1_700_001_105);
  syncWatchedFileNow(codexHarnessAdapter, filePath, db, { importScheduler: scheduler });

  clock.advanceBy(10_000);
  fs.appendFileSync(filePath, jsonlLines(codexTurnRecords(3, 50_000, 18_000, 1_400)));
  fs.utimesSync(filePath, 1_700_001_115, 1_700_001_115);
  syncWatchedFileNow(codexHarnessAdapter, filePath, db, { importScheduler: scheduler });

  assert.equal(clock.pendingTimerCount, 1);
  assert.equal(db.prepare("SELECT COUNT(*) FROM events WHERE session_id = ? AND event_type = 'llm_response'").pluck().get(sessionId), 1);

  clock.advanceBy(14_999);
  assert.equal(db.prepare("SELECT COUNT(*) FROM events WHERE session_id = ? AND event_type = 'llm_response'").pluck().get(sessionId), 1);

  const readPaths: string[] = [];
  const originalRead = fs.readFileSync;
  mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
    readPaths.push(path.resolve(String(args[0])));
    return originalRead.apply(fs, args);
  });

  clock.advanceBy(1);
  assert.equal(db.prepare("SELECT COUNT(*) FROM events WHERE session_id = ? AND event_type = 'llm_response'").pluck().get(sessionId), 3);
  assert.equal(readPaths.filter(p => p === filePath).length, 1, 'trailing Codex attempt reads file once');
  assert.equal(clock.pendingTimerCount, 0);
  assert.ok(
    sse.chunks.some(chunk => chunk.includes('"type":"session_update"') && chunk.includes('"type":"auto_import"')),
    'trailing Codex import must broadcast session_update auto_import',
  );

  scheduler.stop();
  sse.close();
});

test('Codex partial final line defers for one window on plain .jsonl, while compressed .jsonl.zst never defers', () => {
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

  const holdId = '01c30000-0000-7000-8000-000000000001';
  const baseBody = jsonlLines([...codexHeaderAndTurn(holdId), ...codexTurnRecords(1, 20_000, 8_000, 500)]);
  const { filePath: holdFile } = makeCodexFile('codex-partial-hold', holdId, `${baseBody}{"type":"event_msg"`, {
    mtimeMs: 1_700_001_200_000,
  });

  syncWatchedFileNow(codexHarnessAdapter, holdFile, db, { importScheduler: scheduler });
  assert.equal(db.prepare('SELECT COUNT(*) FROM events WHERE session_id = ?').pluck().get(holdId), 0);
  assert.equal(clock.pendingTimerCount, 1);

  clock.advanceBy(29_999);
  assert.equal(db.prepare('SELECT COUNT(*) FROM events WHERE session_id = ?').pluck().get(holdId), 0);

  clock.advanceBy(1);
  assert.ok((db.prepare('SELECT COUNT(*) FROM events WHERE session_id = ?').pluck().get(holdId) as number) >= 3);
  assert.equal(db.prepare('SELECT COUNT(*) FROM import_state WHERE file_path = ?').pluck().get(holdFile), 0);
  assert.ok(loggedErrors.length >= 1);

  const zstId = '01c30000-0000-7000-8000-000000000002';
  const noTrailingNewline = jsonlLines([...codexHeaderAndTurn(zstId), ...codexTurnRecords(1, 20_000, 8_000, 500)]).trimEnd();
  const compressed = zstdCompressSync(Buffer.from(noTrailingNewline, 'utf8'));
  const { filePath: zstFile } = makeCodexFile('codex-compressed-no-defer', zstId, compressed, {
    fileName: `rollout-2026-11-01T10-00-00-${zstId}.jsonl.zst`,
    mtimeMs: 1_700_001_250_000,
  });

  syncWatchedFileNow(codexHarnessAdapter, zstFile, db, { importScheduler: scheduler });
  assert.ok((db.prepare('SELECT COUNT(*) FROM events WHERE session_id = ?').pluck().get(zstId) as number) >= 3);
  assert.equal(db.prepare('SELECT COUNT(*) FROM import_state WHERE file_path = ?').pluck().get(zstFile), 1);

  scheduler.stop();
});

test('Codex malformed line backs off and resets on stamp change; deleting transcript before trailing attempt retains events', () => {
  const clock = new FakeClock();
  const loggedErrors: string[] = [];
  let importAttempts = 0;
  const db = getDb();

  const malId = '01c40000-0000-7000-8000-000000000001';
  const baseBody = jsonlLines([...codexHeaderAndTurn(malId), ...codexTurnRecords(1, 20_000, 8_000, 500)]);
  const { codexHome: malHome, filePath: malFile } = makeCodexFile('codex-malformed-backoff', malId, `${baseBody}{broken-json\n`, {
    mtimeMs: 1_700_001_300_000,
  });

  const scheduler = new ImportScheduler({
    windowMs: 10_000,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setImmediate: clock.setImmediate,
    clearImmediate: clock.clearImmediate,
    logError: msg => loggedErrors.push(msg),
    importBytes: (_harnessId, targetDb, targetPath, _preRead, version, readCache) => {
      importAttempts++;
      return processCodexFile(targetPath, { codexDir: malHome }, targetDb, version, undefined, readCache);
    },
  });

  syncWatchedFileNow(codexHarnessAdapter, malFile, db, { importScheduler: scheduler });
  assert.equal(importAttempts, 1);
  assert.equal(db.prepare('SELECT COUNT(*) FROM browsing_sessions WHERE id = ?').pluck().get(malId), 1);
  assert.equal(db.prepare('SELECT COUNT(*) FROM import_state WHERE file_path = ?').pluck().get(malFile), 0);
  assert.equal(loggedErrors.length, 1);

  for (const windows of [1, 2, 4]) {
    const before = importAttempts;
    syncWatchedFileNow(codexHarnessAdapter, malFile, db, { importScheduler: scheduler });
    clock.advanceBy(windows * 10_000 - 1);
    assert.equal(importAttempts, before);
    clock.advanceBy(1);
    assert.equal(importAttempts, before + 1);
  }

  clock.advanceBy(10_000);
  fs.writeFileSync(malFile, `${baseBody}${jsonlLines(codexTurnRecords(2, 30_000, 10_000, 800))}`);
  fs.utimesSync(malFile, 1_700_001_400, 1_700_001_400);
  const beforeReset = importAttempts;
  syncWatchedFileNow(codexHarnessAdapter, malFile, db, { importScheduler: scheduler });
  assert.equal(importAttempts, beforeReset + 1);
  assert.equal(db.prepare('SELECT COUNT(*) FROM import_state WHERE file_path = ?').pluck().get(malFile), 1);

  scheduler.stop();

  const delClock = new FakeClock();
  const delErrors: string[] = [];
  const delScheduler = new ImportScheduler({
    windowMs: 30_000,
    now: delClock.now,
    setTimeout: delClock.setTimeout,
    clearTimeout: delClock.clearTimeout,
    setImmediate: delClock.setImmediate,
    clearImmediate: delClock.clearImmediate,
    logError: msg => delErrors.push(msg),
  });
  const delId = '01c40000-0000-7000-8000-000000000002';
  const { filePath: delFile } = makeCodexFile(
    'codex-delete-retain',
    delId,
    jsonlLines([...codexHeaderAndTurn(delId), ...codexTurnRecords(1, 20_000, 8_000, 500)]),
    { mtimeMs: 1_700_001_500_000 },
  );

  syncWatchedFileNow(codexHarnessAdapter, delFile, db, { importScheduler: delScheduler });
  const initialEvents = db.prepare('SELECT COUNT(*) FROM events WHERE session_id = ?').pluck().get(delId) as number;
  assert.ok(initialEvents >= 3);
  assert.equal(db.prepare('SELECT COUNT(*) FROM sessions WHERE id = ?').pluck().get(delId), 1);

  delClock.advanceBy(5_000);
  fs.appendFileSync(delFile, jsonlLines(codexTurnRecords(2, 30_000, 10_000, 800)));
  fs.utimesSync(delFile, 1_700_001_505, 1_700_001_505);
  syncWatchedFileNow(codexHarnessAdapter, delFile, db, { importScheduler: delScheduler });
  assert.equal(delClock.pendingTimerCount, 1);

  delClock.advanceBy(5_000);
  fs.unlinkSync(delFile);

  delClock.advanceBy(25_000);
  assert.equal(delErrors.length, 0);
  assert.equal(db.prepare('SELECT COUNT(*) FROM events WHERE session_id = ?').pluck().get(delId), initialEvents);
  assert.equal(db.prepare('SELECT COUNT(*) FROM sessions WHERE id = ?').pluck().get(delId), 1);
  assert.equal(db.prepare('SELECT COUNT(*) FROM import_state WHERE file_path = ?').pluck().get(delFile), 1);

  delScheduler.stop();
});

test('Paginated Codex family imports once with resolved ancestors, reuses cached bytes, reads abandoned sibling once, and preserves lineage-v2 hashes', () => {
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
  const sessionId = '01c50000-0000-7000-8000-000000000001';
  const pageId = '01c50000-0000-7000-8000-000000000002';
  const abandonedId = '01c50000-0000-7000-8000-000000000003';
  const { root, page, abandoned } = makePaginatedCodexFamily('codex-paginated-shared', sessionId, pageId, abandonedId);

  const readCounts = new Map<string, number>();
  const originalRead = fs.readFileSync;
  mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
    const resolved = path.resolve(String(args[0]));
    readCounts.set(resolved, (readCounts.get(resolved) ?? 0) + 1);
    return originalRead.apply(fs, args);
  });

  const outcome = syncWatchedFileNow(codexHarnessAdapter, page, db, { importScheduler: scheduler });
  assert.equal(outcome.result, 'parsed');

  assert.equal(readCounts.get(page) ?? 0, 1, 'active leaf must be read once (reused from watcher readCache)');
  assert.equal(readCounts.get(root) ?? 0, 1, 'ancestor must be read once (reused from watcher readCache)');
  assert.equal(readCounts.get(abandoned) ?? 0, 1, 'uncached abandoned sibling must be read once by import');

  const watchedHash = db.prepare('SELECT file_hash FROM watched_files WHERE file_path = ?').pluck().get(page) as string;
  assert.ok(watchedHash);

  const importStates = db.prepare(
    'SELECT file_path, file_hash, parser_version FROM import_state WHERE file_path IN (?, ?, ?) ORDER BY file_path',
  ).all(root, abandoned, page) as Array<{ file_path: string; file_hash: string; parser_version: number }>;
  assert.equal(importStates.length, 3);
  for (const row of importStates) {
    const physicalHash = sha256Hex(originalRead(row.file_path));
    assert.ok(
      row.file_hash.startsWith(`${CODEX_LINEAGE_VERSION}${physicalHash}:`),
      `expected lineage-v2 hash for ${row.file_path}, got ${row.file_hash}`,
    );
    assert.notEqual(row.file_hash, watchedHash, 'watcher synthetic history hash must never be written to import_state');
    assert.equal(row.parser_version, codexHarnessAdapter.importParserVersion);
  }

  const llmCount = db.prepare("SELECT COUNT(*) FROM events WHERE session_id = ? AND event_type = 'llm_response'").pluck().get(sessionId) as number;
  assert.ok(llmCount >= 4, `expected merged events across root, page, and abandoned branch, got ${llmCount}`);

  const resyncSibling = syncCodexSessionFileDetailed(db, root, {
    parserVersion: codexHarnessAdapter.watcherParserVersion,
    importParserVersion: codexHarnessAdapter.importParserVersion,
  });
  assert.equal(resyncSibling.result, 'skipped');
  assert.equal(resyncSibling.importDue, undefined, 'unchanged sibling sync must not report importDue');

  scheduler.stop();
});

test('Changing a sibling in a paginated Codex family does not double-import within throttle window and catches up at window edge', () => {
  const clock = new FakeClock();
  let importCalls = 0;
  const db = getDb();
  const sessionId = '01c60000-0000-7000-8000-000000000001';
  const pageId = '01c60000-0000-7000-8000-000000000002';
  const abandonedId = '01c60000-0000-7000-8000-000000000003';
  const { codexHome, root, page, abandoned } = makePaginatedCodexFamily('codex-paginated-sibling', sessionId, pageId, abandonedId);

  const scheduler = new ImportScheduler({
    windowMs: 30_000,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setImmediate: clock.setImmediate,
    clearImmediate: clock.clearImmediate,
    importBytes: (_harnessId, targetDb, targetPath, _preRead, version, readCache) => {
      importCalls++;
      return processCodexFile(targetPath, { codexDir: codexHome }, targetDb, version, undefined, readCache);
    },
  });

  syncWatchedFileNow(codexHarnessAdapter, page, db, { importScheduler: scheduler });
  assert.equal(importCalls, 1);
  const beforeEvents = db.prepare("SELECT COUNT(*) FROM events WHERE session_id = ? AND event_type = 'llm_response'").pluck().get(sessionId) as number;

  clock.advanceBy(5_000);
  fs.appendFileSync(abandoned, jsonlLines([
    {
      ordinal: 9,
      type: 'event_msg',
      timestamp: '2026-11-05T10:03:00Z',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: 204_000,
            cached_input_tokens: 101_000,
            output_tokens: 2_080,
          },
        },
      },
    },
  ]));
  fs.utimesSync(abandoned, 1_700_001_005, 1_700_001_005);

  syncWatchedFileNow(codexHarnessAdapter, abandoned, db, { importScheduler: scheduler });
  assert.equal(importCalls, 1, 'sibling change within throttle window must not double-import');
  assert.equal(clock.pendingTimerCount, 1);

  clock.advanceBy(24_999);
  assert.equal(importCalls, 1);

  clock.advanceBy(1);
  assert.equal(importCalls, 2);
  const afterEvents = db.prepare("SELECT COUNT(*) FROM events WHERE session_id = ? AND event_type = 'llm_response'").pluck().get(sessionId) as number;
  assert.equal(afterEvents, beforeEvents + 1);
  for (const memberPath of [root, page, abandoned]) {
    const hash = db.prepare('SELECT file_hash FROM import_state WHERE file_path = ?').pluck().get(memberPath) as string;
    assert.ok(hash.startsWith(CODEX_LINEAGE_VERSION), `expected lineage-v2 hash for ${memberPath}, got ${hash}`);
  }

  scheduler.stop();
});

test('Multi-member non-UUID Codex family uses importer family predicate for staleness and preserves lineage-v2 hashes', () => {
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
  const sessionId = 'custom-non-uuid-session';

  const alphaLines = [
    {
      type: 'session_meta',
      timestamp: '2026-11-01T10:00:00Z',
      payload: { id: sessionId, cwd: '/synthetic/custom', source: 'cli', timestamp: '2026-11-01T10:00:00Z' },
    },
    { type: 'turn_context', timestamp: '2026-11-01T10:00:01Z', payload: { model: 'gpt-5.6-terra' } },
    ...codexTurnRecords(1, 10_000, 2_000, 300),
  ];
  const betaLines = [
    {
      type: 'session_meta',
      timestamp: '2026-11-01T11:00:00Z',
      payload: { id: sessionId, cwd: '/synthetic/custom', source: 'cli', timestamp: '2026-11-01T10:00:00Z' },
    },
    { type: 'turn_context', timestamp: '2026-11-01T11:00:01Z', payload: { model: 'gpt-5.6-terra' } },
    ...codexTurnRecords(1, 10_000, 2_000, 300),
    ...codexTurnRecords(2, 22_000, 5_000, 700),
    ...codexTurnRecords(4, 34_000, 8_000, 900),
  ];

  const { filePath: alpha } = makeCodexFile('codex-non-uuid', sessionId, jsonlLines(alphaLines), {
    fileName: 'rollout-custom-alpha.jsonl',
    mtimeMs: 1_700_001_600_000,
  });
  const { filePath: beta } = makeCodexFile('codex-non-uuid', sessionId, jsonlLines(betaLines), {
    fileName: 'rollout-custom-beta.jsonl',
    mtimeMs: 1_700_001_600_000,
  });

  const readCounts = new Map<string, number>();
  const originalRead = fs.readFileSync;
  mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
    const resolved = path.resolve(String(args[0]));
    readCounts.set(resolved, (readCounts.get(resolved) ?? 0) + 1);
    return originalRead.apply(fs, args);
  });

  const first = syncWatchedFileNow(codexHarnessAdapter, beta, db, { importScheduler: scheduler });
  assert.equal(first.result, 'parsed');
  assert.equal(readCounts.get(beta) ?? 0, 1, 'active non-UUID file must be read once');
  assert.equal(readCounts.get(alpha) ?? 0, 1, 'sibling non-UUID file must be read once');

  const states = db.prepare('SELECT file_path, file_hash FROM import_state WHERE file_path IN (?, ?) ORDER BY file_path')
    .all(alpha, beta) as Array<{ file_path: string; file_hash: string }>;
  assert.equal(states.length, 2);
  for (const row of states) {
    assert.ok(row.file_hash.startsWith(CODEX_LINEAGE_VERSION), `expected lineage-v2 hash for ${row.file_path}, got ${row.file_hash}`);
  }

  const unchanged = syncCodexSessionFileDetailed(db, beta, {
    parserVersion: codexHarnessAdapter.watcherParserVersion,
    importParserVersion: codexHarnessAdapter.importParserVersion,
  });
  assert.equal(unchanged.result, 'skipped');
  assert.equal(unchanged.importDue, undefined, 'unchanged non-UUID family must stay fresh on stamp-skip');

  clock.advanceBy(35_000);
  fs.appendFileSync(alpha, jsonlLines(codexTurnRecords(3, 18_000, 4_000, 500)));
  fs.utimesSync(alpha, 1_700_001_635, 1_700_001_635);
  const beforeCount = db.prepare("SELECT COUNT(*) FROM events WHERE session_id = ? AND event_type = 'llm_response'").pluck().get(sessionId) as number;
  const afterSiblingChange = syncWatchedFileNow(codexHarnessAdapter, alpha, db, { importScheduler: scheduler });
  assert.equal(afterSiblingChange.result, 'skipped');
  assert.ok(afterSiblingChange.importDue, 'sibling change in non-UUID family must be detected even on stamp-skip');
  const afterCount = db.prepare("SELECT COUNT(*) FROM events WHERE session_id = ? AND event_type = 'llm_response'").pluck().get(sessionId) as number;
  assert.equal(afterCount, beforeCount + 1);

  scheduler.stop();
});

test('Codex message_count === 0 rollout still triggers shared-read import and broadcasts SSE', () => {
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
  const sessionId = '01c70000-0000-7000-8000-000000000001';
  const tokenOnly = jsonlLines([
    ...codexHeaderAndTurn(sessionId),
    {
      type: 'event_msg',
      timestamp: '2026-11-01T10:01:00Z',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: 15_000, cached_input_tokens: 5_000, output_tokens: 300 },
        },
      },
    },
  ]);
  const { filePath } = makeCodexFile('codex-zero-msg', sessionId, tokenOnly);

  const readPaths: string[] = [];
  const originalRead = fs.readFileSync;
  mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
    readPaths.push(path.resolve(String(args[0])));
    return originalRead.apply(fs, args);
  });

  const outcome = syncWatchedFileNow(codexHarnessAdapter, filePath, db, { importScheduler: scheduler });
  assert.equal(outcome.result, 'skipped');
  assert.ok(outcome.importDue, 'message_count === 0 Codex rollout must attach importDue');
  assert.equal(readPaths.filter(p => p === filePath).length, 1);
  assert.equal(db.prepare('SELECT COUNT(*) FROM browsing_sessions WHERE id = ?').pluck().get(sessionId), 0);
  assert.ok((db.prepare("SELECT COUNT(*) FROM events WHERE session_id = ? AND source = 'import'").pluck().get(sessionId) as number) >= 3);
  assert.equal(db.prepare('SELECT COUNT(*) FROM import_state WHERE file_path = ?').pluck().get(filePath), 1);
  assert.ok(
    sse.chunks.some(chunk => chunk.includes('"type":"session_update"') && chunk.includes('"type":"auto_import"')),
  );

  scheduler.stop();
  sse.close();
});

test('Existing Codex OTEL rows remain untouched across watcher-triggered Codex import reconciles', () => {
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
  const sessionId = '01c80000-0000-7000-8000-000000000001';

  insertEvent({
    event_id: 'codex-otel-keep-1',
    session_id: sessionId,
    agent_type: 'codex',
    event_type: 'llm_response',
    status: 'success',
    tokens_in: 77,
    tokens_out: 33,
    source: 'otel',
    metadata: { origin: 'live-otel' },
  }, { db });

  const { filePath } = makeCodexFile(
    'codex-otel-preserve',
    sessionId,
    jsonlLines([...codexHeaderAndTurn(sessionId), ...codexTurnRecords(1, 20_000, 8_000, 500)]),
    { mtimeMs: 1_700_001_700_000 },
  );

  syncWatchedFileNow(codexHarnessAdapter, filePath, db, { importScheduler: scheduler });

  clock.advanceBy(35_000);
  fs.appendFileSync(filePath, jsonlLines(codexTurnRecords(2, 32_000, 11_000, 900)));
  fs.utimesSync(filePath, 1_700_001_735, 1_700_001_735);
  syncWatchedFileNow(codexHarnessAdapter, filePath, db, { importScheduler: scheduler });

  const otelRow = db.prepare("SELECT event_id, tokens_in, tokens_out, source, metadata FROM events WHERE event_id = 'codex-otel-keep-1'").get() as
    | { event_id: string; tokens_in: number; tokens_out: number; source: string; metadata: string }
    | undefined;
  assert.deepEqual(otelRow, {
    event_id: 'codex-otel-keep-1',
    tokens_in: 77,
    tokens_out: 33,
    source: 'otel',
    metadata: JSON.stringify({ origin: 'live-otel' }),
  });
  assert.equal(db.prepare("SELECT COUNT(*) FROM events WHERE session_id = ? AND source = 'import' AND event_type = 'llm_response'").pluck().get(sessionId), 2);

  scheduler.stop();
});

test('SC-05: amon sync sessions --source codex (with and without --force) writes zero events and zero import_state', async () => {
  const sessionId = '01c90000-0000-7000-8000-000000000001';
  const { codexHome, filePath } = makeCodexFile(
    'cli-sync-codex-browse-only',
    sessionId,
    jsonlLines([...codexHeaderAndTurn(sessionId), ...codexTurnRecords(1, 20_000, 8_000, 500)]),
  );

  const runSync = async (extraArgs: string[]) => {
    const stdout = new CaptureStream();
    const stderr = new CaptureStream();
    const res = await cliMain(
      ['node', 'cli.js', 'sync', 'sessions', '--source', 'codex', '--codex-home', codexHome, '--json', ...extraArgs],
      { stdout, stderr },
    );
    assert.equal(res.exitCode, 0, `codex sync sessions failed: ${stderr.output}`);
  };

  await runSync([]);
  let db = getDb();
  assert.equal(db.prepare('SELECT COUNT(*) FROM browsing_sessions WHERE id = ?').pluck().get(sessionId), 1);
  assert.equal(db.prepare('SELECT COUNT(*) FROM watched_files WHERE file_path = ?').pluck().get(filePath), 1);
  assert.equal(db.prepare('SELECT COUNT(*) FROM events').pluck().get(), 0);
  assert.equal(db.prepare('SELECT COUNT(*) FROM import_state').pluck().get(), 0);

  await runSync(['--force']);
  db = getDb();
  assert.equal(db.prepare('SELECT COUNT(*) FROM browsing_sessions WHERE id = ?').pluck().get(sessionId), 1);
  assert.equal(db.prepare('SELECT COUNT(*) FROM events').pluck().get(), 0);
  assert.equal(db.prepare('SELECT COUNT(*) FROM import_state').pluck().get(), 0);
});

test('EV-REC-01: Codex startup sweep recovers stale import_state for both single and paginated sessions without interval import', async () => {
  const caseDir = path.join(tempDir, 'codex-crash-recovery');
  const claudeDir = path.join(caseDir, 'claude');
  const antigravityDir = path.join(caseDir, 'antigravity');
  fs.mkdirSync(path.join(claudeDir, 'projects'), { recursive: true });
  fs.mkdirSync(antigravityDir, { recursive: true });

  const singleId = '01ca0000-0000-7000-8000-000000000001';
  const pagId = '01ca0000-0000-7000-8000-000000000002';
  const pageId = '01ca0000-0000-7000-8000-000000000003';
  const abanId = '01ca0000-0000-7000-8000-000000000004';
  const { codexHome, root, page, abandoned } = makePaginatedCodexFamily('codex-crash-recovery', pagId, pageId, abanId);
  const singleFile = path.resolve(path.join(codexHome, 'sessions', '2026', '11', '01', `rollout-2026-11-01T10-00-00-${singleId}.jsonl`));
  fs.mkdirSync(path.dirname(singleFile), { recursive: true });
  fs.writeFileSync(singleFile, jsonlLines([...codexHeaderAndTurn(singleId), ...codexTurnRecords(1, 20_000, 8_000, 500)]));

  const db = getDb();
  assert.equal(syncCodexSessionFileDetailed(db, singleFile, { parserVersion: codexHarnessAdapter.watcherParserVersion }).result, 'parsed');
  assert.equal(syncCodexSessionFileDetailed(db, page, { parserVersion: codexHarnessAdapter.watcherParserVersion }).result, 'parsed');
  assert.equal(db.prepare('SELECT COUNT(*) FROM events').pluck().get(), 0);
  assert.equal(db.prepare('SELECT COUNT(*) FROM import_state').pluck().get(), 0);

  const sse = attachFakeSseClient();
  const scheduler = new ImportScheduler({ windowMs: 30_000, enabled: true });
  await startWatcher({ claudeDir, codexHome, antigravityDir }, { importScheduler: scheduler });

  let importStateCount = 0;
  for (let i = 0; i < 40; i++) {
    importStateCount = db.prepare('SELECT COUNT(*) FROM import_state').pluck().get() as number;
    if (importStateCount === 4) break;
    await delay(25);
  }
  assert.equal(importStateCount, 4, 'startup sweep must recover single rollout + all 3 paginated family members');
  assert.ok((db.prepare("SELECT COUNT(*) FROM events WHERE session_id = ? AND source = 'import'").pluck().get(singleId) as number) >= 3);
  assert.ok((db.prepare("SELECT COUNT(*) FROM events WHERE session_id = ? AND source = 'import'").pluck().get(pagId) as number) >= 4);
  for (const memberPath of [root, page, abandoned]) {
    const hash = db.prepare('SELECT file_hash FROM import_state WHERE file_path = ?').pluck().get(memberPath) as string;
    assert.ok(hash.startsWith(CODEX_LINEAGE_VERSION));
  }
  assert.ok(
    sse.chunks.some(chunk => chunk.includes('"type":"session_update"') && chunk.includes('"type":"auto_import"')),
  );

  await stopWatcher();
  sse.close();
});

test('SC-05: Codex version independence — raising importParserVersion re-imports without re-projecting, raising watcherParserVersion re-projects without re-importing', () => {
  const db = getDb();
  const sessionId = '01cb0000-0000-7000-8000-000000000001';
  const { filePath } = makeCodexFile(
    'codex-version-indep',
    sessionId,
    jsonlLines([...codexHeaderAndTurn(sessionId), ...codexTurnRecords(1, 20_000, 8_000, 500)]),
  );
  const clock = new FakeClock();
  const scheduler = new ImportScheduler({
    windowMs: 30_000,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setImmediate: clock.setImmediate,
    clearImmediate: clock.clearImmediate,
  });

  syncWatchedFileNow(codexHarnessAdapter, filePath, db, { importScheduler: scheduler });
  assert.equal(db.prepare('SELECT parser_version FROM watched_files WHERE file_path = ?').pluck().get(filePath), codexHarnessAdapter.watcherParserVersion);
  assert.equal(db.prepare('SELECT parser_version FROM import_state WHERE file_path = ?').pluck().get(filePath), codexHarnessAdapter.importParserVersion);

  const importBumpOutcome = syncCodexSessionFileDetailed(db, filePath, {
    parserVersion: codexHarnessAdapter.watcherParserVersion,
    importParserVersion: codexHarnessAdapter.importParserVersion + 1,
  });
  assert.equal(importBumpOutcome.result, 'skipped');
  assert.ok(importBumpOutcome.importDue, 'bumped Codex importParserVersion should trigger importDue even when browse is skipped');

  clock.advanceBy(30_000);
  scheduler.requestImport({
    harnessId: 'codex',
    filePath: importBumpOutcome.importDue.filePath,
    db,
    stamp: importBumpOutcome.importDue.stamp,
    importParserVersion: codexHarnessAdapter.importParserVersion + 1,
  });
  assert.equal(db.prepare('SELECT parser_version FROM import_state WHERE file_path = ?').pluck().get(filePath), codexHarnessAdapter.importParserVersion + 1);
  assert.equal(db.prepare('SELECT parser_version FROM watched_files WHERE file_path = ?').pluck().get(filePath), codexHarnessAdapter.watcherParserVersion);

  const watcherBumpOutcome = syncCodexSessionFileDetailed(db, filePath, {
    parserVersion: codexHarnessAdapter.watcherParserVersion + 1,
    importParserVersion: codexHarnessAdapter.importParserVersion + 1,
  });
  assert.equal(watcherBumpOutcome.result, 'parsed');
  assert.equal(watcherBumpOutcome.parserUpgrade, true);
  assert.equal(watcherBumpOutcome.importDue, undefined, 'bumped Codex watcherParserVersion must not trigger re-import when import_state is current');

  scheduler.stop();
});

test('Codex watcher-triggered import preserves excludePatterns for excluded siblings on immediate and trailing runs', () => {
  const db = getDb();
  const clock = new FakeClock();
  const excludePatterns = ['excluded-sub'];
  const scheduler = new ImportScheduler({
    windowMs: 30_000,
    excludePatterns,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setImmediate: clock.setImmediate,
    clearImmediate: clock.clearImmediate,
  });

  const sessionId = '01c90000-0000-7000-8000-000000000001';
  const siblingId = '01c90000-0000-7000-8000-000000000002';
  const codexRoot = path.join(tempDir, 'codex-excluded-sibling');
  const includedDir = path.join(codexRoot, 'sessions', '2026', '11', '01');
  const excludedDir = path.join(codexRoot, 'sessions', '2026', '11', '01', 'excluded-sub');
  fs.mkdirSync(includedDir, { recursive: true });
  fs.mkdirSync(excludedDir, { recursive: true });

  const includedFile = path.join(includedDir, `rollout-2026-11-01T10-00-00-${sessionId}.jsonl`);
  const excludedFile = path.join(excludedDir, `rollout-2026-11-01T10-05-00-${siblingId}.jsonl`);
  fs.writeFileSync(
    includedFile,
    jsonlLines([...codexHeaderAndTurn(sessionId), ...codexTurnRecords(1, 20_000, 8_000, 500)]),
  );
  fs.writeFileSync(
    excludedFile,
    jsonlLines([
      {
        timestamp: '2026-11-01T10:05:00.000Z',
        type: 'session_meta',
        payload: { id: sessionId, timestamp: '2026-11-01T10:05:00.000Z', cwd: '/tmp/codex-project', originator: 'codex_cli_rs' },
      },
      { timestamp: '2026-11-01T10:05:01.000Z', type: 'turn_context', payload: { model: 'gpt-5.2' } },
      ...codexTurnRecords(2, 99_000, 12_000, 900),
    ]),
  );
  fs.utimesSync(includedFile, 1_700_002_000, 1_700_002_000);
  fs.utimesSync(excludedFile, 1_700_002_000, 1_700_002_000);

  syncWatchedFileNow(codexHarnessAdapter, includedFile, db, {
    importScheduler: scheduler,
    excludePatterns,
  });

  assert.equal(db.prepare('SELECT COUNT(*) FROM import_state WHERE file_path = ?').pluck().get(includedFile), 1);
  assert.equal(
    db.prepare('SELECT COUNT(*) FROM import_state WHERE file_path = ?').pluck().get(excludedFile),
    0,
    'excluded sibling must not be imported on immediate watcher pass',
  );

  clock.advanceBy(5_000);
  fs.appendFileSync(includedFile, jsonlLines(codexTurnRecords(3, 35_000, 10_000, 700)));
  fs.utimesSync(includedFile, 1_700_002_005, 1_700_002_005);
  syncWatchedFileNow(codexHarnessAdapter, includedFile, db, {
    importScheduler: scheduler,
    excludePatterns,
  });
  clock.advanceBy(25_000);

  assert.equal(
    db.prepare('SELECT COUNT(*) FROM import_state WHERE file_path = ?').pluck().get(excludedFile),
    0,
    'excluded sibling must not be imported on trailing timer rebuild',
  );

  scheduler.stop();
});

test('Codex sweep import drain reuses sweep inventory without rescanning the sessions directory per file', () => {
  const db = getDb();
  const clock = new FakeClock();
  const scheduler = new ImportScheduler({
    windowMs: 30_000,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setImmediate: clock.setImmediate,
    clearImmediate: clock.clearImmediate,
  });

  const codexRoot = path.join(tempDir, 'codex-sweep-reuse');
  const sessionsDir = path.join(codexRoot, 'sessions', '2026', '11', '01');
  fs.mkdirSync(sessionsDir, { recursive: true });
  const files: string[] = [];
  for (let i = 1; i <= 4; i++) {
    const sid = `01ca0000-0000-7000-8000-00000000000${i}`;
    const file = path.join(sessionsDir, `rollout-2026-11-01T10-0${i}-00-${sid}.jsonl`);
    fs.writeFileSync(file, jsonlLines([...codexHeaderAndTurn(sid), ...codexTurnRecords(1, 10_000 * i, 4_000, 200)]));
    fs.utimesSync(file, 1_700_003_000 + i, 1_700_003_000 + i);
    files.push(file);
  }

  codexHarnessAdapter.syncAll(db, {
    codexHome: codexRoot,
    importParserVersion: codexHarnessAdapter.importParserVersion,
    onOutcome: (_filePath, outcome) => {
      if (!outcome.importDue) return;
      scheduler.enqueueSweepImport({
        harnessId: 'codex',
        filePath: outcome.importDue.filePath,
        db,
        stamp: outcome.importDue.stamp,
        familyStamp: outcome.importDue.familyStamp,
        codexInventory: outcome.importDue.codexInventory,
        importParserVersion: codexHarnessAdapter.importParserVersion,
      });
    },
  });

  let dirScans = 0;
  const originalReaddir = fs.readdirSync;
  mock.method(fs, 'readdirSync', (...args: Parameters<typeof fs.readdirSync>) => {
    const target = String(args[0]);
    if (target.startsWith(codexRoot)) dirScans += 1;
    return originalReaddir.apply(fs, args);
  });

  clock.flushImmediates();

  for (const file of files) {
    assert.equal(db.prepare('SELECT COUNT(*) FROM import_state WHERE file_path = ?').pluck().get(file), 1);
  }
  assert.equal(dirScans, 0, `draining sweep imports should reuse sweep inventory with 0 dir scans, got ${dirScans}`);

  scheduler.stop();
});
