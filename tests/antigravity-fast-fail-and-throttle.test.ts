import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test, { after, before, beforeEach, describe } from 'node:test';
import Database from 'better-sqlite3';

import type { closeDb as closeDbFn, getDb as getDbFn } from '../src/db/connection.js';
import type { antigravityHarnessAdapter as adapterVal } from '../src/harnesses/antigravity.js';
import type { resetAntigravityHashCache as resetHashCacheFn } from '../src/import/antigravity/snapshot.js';
import type {
  LIVE_SQLITE_READ_OPTIONS as liveSqliteReadOptionsVal,
  openReadOnlySqliteWithRetry as openSqliteFn,
} from '../src/import/antigravity/sqlite.js';
import type {
  AntigravitySyncScheduler as AntigravitySyncSchedulerClass,
  inspectPartialAntigravityTranscript as inspectPartialFn,
} from '../src/watcher/antigravity-sync-scheduler.js';
import type { SchedulerTimerHandle } from '../src/watcher/import-scheduler.js';
import type {
  SyncSessionOutcome,
  syncAntigravitySessionFileDetailed as syncDetailedFn,
} from '../src/watcher/index.js';
import type {
  startWatcher as startWatcherFn,
  stopWatcher as stopWatcherFn,
  syncWatchedFileNow as syncWatchedFileNowFn,
} from '../src/watcher/service.js';
import type { syncCoordinator as syncCoordinatorVal } from '../src/watcher/sync-coordinator.js';

interface FakeTimerTask {
  id: number;
  dueAt: number;
  fn: () => void;
  cleared: boolean;
}

class FakeClock {
  nowMs = 1_000_000;
  private nextId = 1;
  private timers = new Map<number, FakeTimerTask>();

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

  get pendingTimerCount(): number {
    return this.timers.size;
  }

  advanceBy(ms: number): void {
    const target = this.nowMs + ms;
    while (true) {
      let nextTask: FakeTimerTask | undefined;
      for (const task of this.timers.values()) {
        if (
          task.dueAt <= target
          && (!nextTask || task.dueAt < nextTask.dueAt || (task.dueAt === nextTask.dueAt && task.id < nextTask.id))
        ) {
          nextTask = task;
        }
      }
      if (!nextTask) break;
      this.timers.delete(nextTask.id);
      this.nowMs = nextTask.dueAt;
      if (!nextTask.cleared) {
        nextTask.fn();
      }
    }
    this.nowMs = target;
  }
}

function varint(n: number): number[] {
  const out: number[] = [];
  let big = n;
  do {
    let b = big & 0x7f;
    big = Math.floor(big / 128);
    if (big > 0) b |= 0x80;
    out.push(b);
  } while (big > 0);
  return out;
}
const tag = (f: number, w: number) => varint((f << 3) | w);
const vField = (f: number, n: number) => [...tag(f, 0), ...varint(n)];
const lField = (f: number, b: number[]) => [...tag(f, 2), ...varint(b.length), ...b];
const sField = (f: number, s: string) => lField(f, [...Buffer.from(s, 'utf8')]);
const buf = (a: number[]) => Buffer.from(a);

const stepBlob = (type: number, oneof: number) =>
  buf([...vField(1, type), ...vField(4, 3), ...lField(5, [...vField(1, 1)]), ...lField(oneof, [...vField(1, 1)])]);
const metaBlob = (secs: number) => buf(lField(1, [...vField(1, secs)]));
const genBlob = (model: string, input: number, output: number, secs: number, messageId: string) => {
  const usage = [...vField(1, 1), ...vField(2, input), ...vField(3, output)];
  const chatMeta = [
    ...lField(1, [...vField(1, secs)]),
    ...lField(3, usage),
    ...sField(6, model),
    ...sField(14, messageId),
  ];
  return buf(lField(1, chatMeta));
};

function createConversationDb(home: string, id: string, inputTokens = 1500): string {
  const convDir = path.join(home, 'conversations');
  fs.mkdirSync(convDir, { recursive: true });
  const dbPath = path.join(convDir, `${id}.db`);
  const ts = 1796200000;
  const db = new Database(dbPath);
  db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB, metadata BLOB);');
  db.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB);');
  db.prepare('INSERT INTO steps(idx, step_type, status, step_payload, metadata) VALUES (?, ?, ?, ?, ?)')
    .run(0, 14, 3, stepBlob(14, 19), metaBlob(ts));
  db.prepare('INSERT INTO steps(idx, step_type, status, step_payload, metadata) VALUES (?, ?, ?, ?, ?)')
    .run(1, 15, 3, stepBlob(15, 20), metaBlob(ts + 5));
  db.prepare('INSERT INTO gen_metadata(idx, data) VALUES (?, ?)')
    .run(0, genBlob('gemini-4-neon', inputTokens, 100, ts + 5, `msg-${id}-0`));
  db.close();
  return dbPath;
}

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-agr-fast-fail-'));
const dbPath = path.join(tempDir, 'agentmonitor.db');
process.env.AGENTMONITOR_DB_PATH = dbPath;
process.env.AGENTMONITOR_EXECUTIONS_DIR = path.join(tempDir, 'executions');

let getDb: typeof getDbFn;
let closeDb: typeof closeDbFn;
let antigravityHarnessAdapter: typeof adapterVal;
let LIVE_SQLITE_READ_OPTIONS: typeof liveSqliteReadOptionsVal;
let openReadOnlySqliteWithRetry: typeof openSqliteFn;
let resetAntigravityHashCache: typeof resetHashCacheFn;
let syncAntigravitySessionFileDetailed: typeof syncDetailedFn;
let AntigravitySyncScheduler: typeof AntigravitySyncSchedulerClass;
let inspectPartialAntigravityTranscript: typeof inspectPartialFn;
let startWatcher: typeof startWatcherFn;
let stopWatcher: typeof stopWatcherFn;
let syncWatchedFileNow: typeof syncWatchedFileNowFn;
let syncCoordinator: typeof syncCoordinatorVal;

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

before(async () => {
  const dbModule = await import('../src/db/connection.js');
  getDb = dbModule.getDb;
  closeDb = dbModule.closeDb;
  const { initSchema } = await import('../src/db/schema.js');
  initSchema();

  ({ antigravityHarnessAdapter } = await import('../src/harnesses/antigravity.js'));
  ({ LIVE_SQLITE_READ_OPTIONS, openReadOnlySqliteWithRetry } = await import('../src/import/antigravity/sqlite.js'));
  ({ resetAntigravityHashCache } = await import('../src/import/antigravity/snapshot.js'));
  ({ syncAntigravitySessionFileDetailed } = await import('../src/watcher/index.js'));
  ({ AntigravitySyncScheduler, inspectPartialAntigravityTranscript } = await import('../src/watcher/antigravity-sync-scheduler.js'));
  ({ startWatcher, stopWatcher, syncWatchedFileNow } = await import('../src/watcher/service.js'));
  ({ syncCoordinator } = await import('../src/watcher/sync-coordinator.js'));
});

beforeEach(async () => {
  await stopWatcher();
  syncCoordinator.resetForTests();
  resetAntigravityHashCache();
  resetDb();
});

after(async () => {
  await stopWatcher();
  syncCoordinator.resetForTests();
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('Wave 3.2: Antigravity fast-fail SQLite reads and live sync throttling', () => {
  test('LIVE_SQLITE_READ_OPTIONS throws SQLITE_BUSY immediately without calling Atomics.wait and surfaces retryable=true', () => {
    const home = path.join(tempDir, 'fast-fail-sqlite');
    const id = 'a0000000-0000-4000-8000-000000000001';
    const convDbPath = createConversationDb(home, id);

    assert.deepEqual(LIVE_SQLITE_READ_OPTIONS.retryDelaysMs, []);
    assert.ok((LIVE_SQLITE_READ_OPTIONS.busyTimeoutMs ?? 999) <= 10);

    let atomicsWaitCalls = 0;
    const origAtomicsWait = Atomics.wait;
    Atomics.wait = ((...args: Parameters<typeof Atomics.wait>) => {
      atomicsWaitCalls += 1;
      return origAtomicsWait(...args);
    }) as typeof Atomics.wait;

    const locker = new Database(convDbPath);
    try {
      locker.exec('BEGIN EXCLUSIVE');

      const readStart = performance.now();
      assert.throws(() => {
        openReadOnlySqliteWithRetry(
          convDbPath,
          (db) => db.prepare('SELECT COUNT(*) FROM steps').get(),
          LIVE_SQLITE_READ_OPTIONS,
        );
      }, { code: 'SQLITE_BUSY' });
      const readElapsed = performance.now() - readStart;
      assert.equal(atomicsWaitCalls, 0, 'fast-fail read must never call Atomics.wait');
      assert.ok(readElapsed < 500, `expected fast-fail < 500ms, got ${readElapsed.toFixed(1)}ms`);

      const syncStart = performance.now();
      const outcome = syncAntigravitySessionFileDetailed(getDb(), convDbPath, {
        parserVersion: antigravityHarnessAdapter.watcherParserVersion,
        importParserVersion: antigravityHarnessAdapter.importParserVersion,
        sqliteReadOptions: LIVE_SQLITE_READ_OPTIONS,
      });
      const syncElapsed = performance.now() - syncStart;
      assert.equal(outcome.result, 'error');
      assert.equal(outcome.retryable, true);
      assert.equal(atomicsWaitCalls, 0, 'live Antigravity sync must never call Atomics.wait');
      assert.ok(syncElapsed < 500, `expected live sync fast-fail < 500ms, got ${syncElapsed.toFixed(1)}ms`);

      const watchedOutcome = syncWatchedFileNow(antigravityHarnessAdapter, convDbPath, getDb());
      assert.equal(watchedOutcome.result, 'error');
      assert.equal(watchedOutcome.retryable, true);
      assert.equal(atomicsWaitCalls, 0, 'syncWatchedFileNow must use fast-fail options without Atomics.wait');
    } finally {
      Atomics.wait = origAtomicsWait;
      locker.exec('ROLLBACK');
      locker.close();
    }
  });

  test('per-file trailing throttle fires immediately on first event and coalesces rapid bursts into one trailing sync', () => {
    const clock = new FakeClock();
    const syncTimes: number[] = [];
    const fileA = path.join(tempDir, 'throttle', 'conversations', 'a.db');
    const fileB = path.join(tempDir, 'throttle', 'conversations', 'b.db');
    const syncedPaths: string[] = [];

    const scheduler = new AntigravitySyncScheduler({
      throttleMs: 1500,
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      inspectPartialTranscript: () => ({ partial: false }),
      syncFile: (filePath) => {
        syncTimes.push(clock.now());
        syncedPaths.push(filePath);
        return { result: 'parsed' };
      },
    });

    assert.equal(scheduler.notifyChange(fileA), 'ran');
    assert.deepEqual(syncTimes, [1_000_000]);

    clock.advanceBy(200);
    assert.equal(scheduler.notifyChange(fileA), 'throttled');
    clock.advanceBy(300);
    assert.equal(scheduler.notifyChange(fileA), 'throttled');
    clock.advanceBy(400);
    assert.equal(scheduler.notifyChange(fileA), 'throttled');
    assert.equal(syncTimes.length, 1, 'burst within window must not trigger extra syncs');

    assert.equal(scheduler.notifyChange(fileB), 'ran', 'throttling is per-file');
    assert.equal(syncedPaths.filter(p => p === fileB).length, 1);

    clock.advanceBy(599);
    assert.equal(syncedPaths.filter(p => p === fileA).length, 1, 'trailing sync must not fire before window elapses');

    clock.advanceBy(1);
    assert.equal(syncedPaths.filter(p => p === fileA).length, 2, 'coalesced trailing sync fires at exact window edge');
    assert.equal(syncTimes[syncTimes.length - 1], 1_001_500);
    assert.equal(clock.pendingTimerCount, 0);

    clock.advanceBy(2000);
    assert.equal(scheduler.notifyChange(fileA), 'ran', 'idle session after window fires immediately again');
    assert.equal(syncedPaths.filter(p => p === fileA).length, 3);
  });

  test('exponential backoff retries retryable SQLITE_BUSY errors, recovers on unlock, and resets backoff after success', () => {
    const clock = new FakeClock();
    const attemptTimes: number[] = [];
    let locked = true;
    const filePath = path.join(tempDir, 'backoff', 'conversations', 'busy.db');

    const scheduler = new AntigravitySyncScheduler({
      throttleMs: 1500,
      initialBackoffMs: 100,
      maxBackoffMs: 1000,
      maxRetryAttempts: 6,
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      inspectPartialTranscript: () => ({ partial: false }),
      syncFile: (): SyncSessionOutcome => {
        attemptTimes.push(clock.now());
        return locked ? { result: 'error', retryable: true } : { result: 'parsed' };
      },
    });

    scheduler.notifyChange(filePath);
    assert.deepEqual(attemptTimes, [1_000_000]);

    clock.advanceBy(50);
    assert.equal(scheduler.notifyChange(filePath), 'backoff', 'events during active backoff respect backoff timer');
    assert.equal(attemptTimes.length, 1);

    clock.advanceBy(50);
    assert.deepEqual(attemptTimes, [1_000_000, 1_000_100]);

    clock.advanceBy(199);
    assert.equal(attemptTimes.length, 2);
    clock.advanceBy(1);
    assert.deepEqual(attemptTimes, [1_000_000, 1_000_100, 1_000_300]);

    locked = false;
    clock.advanceBy(400);
    assert.deepEqual(attemptTimes, [1_000_000, 1_000_100, 1_000_300, 1_000_700]);
    assert.equal(clock.pendingTimerCount, 0, 'no further retries after successful recovery');

    clock.advanceBy(2000);
    locked = true;
    scheduler.notifyChange(filePath);
    assert.equal(attemptTimes.length, 5);
    const resetBase = clock.now();
    clock.advanceBy(100);
    assert.equal(attemptTimes.length, 6, 'backoff resets to initialBackoffMs after prior success');
    assert.equal(attemptTimes[5], resetBase + 100);
    scheduler.stop();
  });

  test('partial final JSONL line defers once, syncs immediately on newline, and never stalls forever on abandoned partial file', () => {
    const clock = new FakeClock();
    const home = path.join(tempDir, 'partial-jsonl');
    const id = 'b0000000-0000-4000-8000-000000000001';
    const convDbPath = createConversationDb(home, id);
    const fullPath = path.join(home, 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl');
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, '{"step_index":0,"type":"USER_INPUT","content":"incomplete');

    assert.equal(inspectPartialAntigravityTranscript(convDbPath).partial, true);

    const syncTimes: number[] = [];
    const scheduler = new AntigravitySyncScheduler({
      throttleMs: 1500,
      partialDeferralMs: 1000,
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      syncFile: () => {
        syncTimes.push(clock.now());
        return { result: 'parsed' };
      },
    });

    assert.equal(scheduler.notifyChange(convDbPath), 'deferred');
    assert.equal(syncTimes.length, 0);

    clock.advanceBy(300);
    fs.appendFileSync(fullPath, '"}\n');
    assert.equal(inspectPartialAntigravityTranscript(convDbPath).partial, false);
    assert.equal(scheduler.notifyChange(convDbPath), 'ran', 'completing trailing newline syncs immediately');
    assert.deepEqual(syncTimes, [1_000_300]);
    assert.equal(clock.pendingTimerCount, 0);

    clock.advanceBy(2000);
    const idAbandoned = 'b0000000-0000-4000-8000-000000000002';
    const abandonedDb = createConversationDb(home, idAbandoned);
    const compactPath = path.join(home, 'brain', idAbandoned, '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(compactPath), { recursive: true });
    fs.writeFileSync(compactPath, '{"step_index":0,"type":"USER_INPUT","content":"abandoned-no-newline"');

    assert.equal(inspectPartialAntigravityTranscript(abandonedDb).partial, true);
    assert.equal(scheduler.notifyChange(abandonedDb), 'deferred');
    const deferredAt = clock.now();

    clock.advanceBy(999);
    assert.equal(syncTimes.length, 1, 'still deferred before partialDeferralMs cap');
    clock.advanceBy(1);
    assert.equal(syncTimes.length, 2, 'abandoned partial file syncs once deferral cap expires');
    assert.equal(syncTimes[1], deferredAt + 1000);

    clock.advanceBy(2000);
    assert.equal(scheduler.notifyChange(abandonedDb), 'ran', 'unchanged abandoned partial file does not re-defer');
    assert.equal(syncTimes.length, 3);
  });

  test('stopWatcher cleanly cancels pending Antigravity timers with zero post-stop syncs', async () => {
    const clock = new FakeClock();
    const syncCalls: string[] = [];
    const filePath = path.join(tempDir, 'stop-cleanup', 'conversations', 'stop.db');

    const scheduler = new AntigravitySyncScheduler({
      throttleMs: 1500,
      initialBackoffMs: 100,
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      inspectPartialTranscript: () => ({ partial: false }),
      syncFile: (target) => {
        syncCalls.push(target);
        return { result: 'error', retryable: true };
      },
    });

    scheduler.notifyChange(filePath);
    assert.equal(syncCalls.length, 1);
    assert.equal(clock.pendingTimerCount, 1);
    assert.equal(scheduler.hasPendingWork(), true);

    scheduler.stop();
    assert.equal(clock.pendingTimerCount, 0, 'stop() must cancel all pending timers');
    assert.equal(scheduler.hasPendingWork(), false);

    clock.advanceBy(60_000);
    assert.equal(syncCalls.length, 1, 'no post-stop syncs after clock advances');
    assert.equal(scheduler.notifyChange(filePath), 'stopped');
    assert.equal(syncCalls.length, 1);

    const claudeDir = path.join(tempDir, 'stop-service-claude');
    const codexHome = path.join(tempDir, 'stop-service-codex');
    const agrHome = path.join(tempDir, 'stop-service-agr');
    fs.mkdirSync(path.join(claudeDir, 'projects'), { recursive: true });
    fs.mkdirSync(path.join(codexHome, 'sessions'), { recursive: true });
    fs.mkdirSync(path.join(agrHome, 'conversations'), { recursive: true });

    const serviceClock = new FakeClock();
    const serviceSyncCalls: string[] = [];
    const serviceScheduler = new AntigravitySyncScheduler({
      throttleMs: 1500,
      initialBackoffMs: 100,
      now: serviceClock.now,
      setTimeout: serviceClock.setTimeout,
      clearTimeout: serviceClock.clearTimeout,
      inspectPartialTranscript: () => ({ partial: false }),
      syncFile: (target) => {
        serviceSyncCalls.push(target);
        return { result: 'error', retryable: true };
      },
    });

    await startWatcher(
      { claudeDir, codexHome, antigravityDir: agrHome },
      { antigravityScheduler: serviceScheduler },
    );
    serviceScheduler.scheduleRetryableFailure(filePath);
    assert.equal(serviceClock.pendingTimerCount, 1);
    assert.equal(serviceScheduler.hasPendingWork(), true);

    await stopWatcher();
    assert.equal(serviceClock.pendingTimerCount, 0, 'stopWatcher() must cancel active Antigravity scheduler timers');
    assert.equal(serviceScheduler.hasPendingWork(), false);
    serviceClock.advanceBy(60_000);
    assert.equal(serviceSyncCalls.length, 0, 'no post-stop syncs after stopWatcher()');
  });

  test('backoff caps retries, logs once on exhaustion, resets on new change, and ignores non-retryable errors', () => {
    const clock = new FakeClock();
    const logged: string[] = [];
    let attempts = 0;
    let mode: 'retryable' | 'non-retryable' | 'ok' = 'retryable';
    const filePath = path.join(tempDir, 'cap', 'conversations', 'cap.db');

    const scheduler = new AntigravitySyncScheduler({
      throttleMs: 1500,
      initialBackoffMs: 100,
      maxBackoffMs: 250,
      maxRetryAttempts: 3,
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      inspectPartialTranscript: () => ({ partial: false }),
      logError: (msg) => logged.push(msg),
      syncFile: () => {
        attempts += 1;
        if (mode === 'retryable') return { result: 'error', retryable: true };
        if (mode === 'non-retryable') return { result: 'error' };
        return { result: 'parsed' };
      },
    });

    scheduler.notifyChange(filePath);
    assert.equal(attempts, 1);
    clock.advanceBy(100);
    assert.equal(attempts, 2);
    clock.advanceBy(200);
    assert.equal(attempts, 3);
    clock.advanceBy(250);
    assert.equal(attempts, 4);
    assert.equal(clock.pendingTimerCount, 0, 'retry loop stops after maxRetryAttempts');
    assert.equal(logged.length, 1, 'logs once when retries are exhausted');

    clock.advanceBy(10_000);
    assert.equal(attempts, 4);

    mode = 'ok';
    assert.equal(scheduler.notifyChange(filePath), 'ran', 'fresh notifyChange recovers after retry exhaustion');
    assert.equal(attempts, 5);

    clock.advanceBy(2000);
    mode = 'non-retryable';
    assert.equal(scheduler.notifyChange(filePath), 'ran');
    assert.equal(attempts, 6);
    assert.equal(clock.pendingTimerCount, 0, 'non-retryable error must not schedule backoff retries');

    const home = path.join(tempDir, 'corrupt-db');
    const corruptPath = path.join(home, 'conversations', 'corrupt-id.db');
    fs.mkdirSync(path.dirname(corruptPath), { recursive: true });
    fs.writeFileSync(corruptPath, 'not-a-valid-sqlite-database');
    const corruptOutcome = syncAntigravitySessionFileDetailed(getDb(), corruptPath, {
      parserVersion: antigravityHarnessAdapter.watcherParserVersion,
      sqliteReadOptions: LIVE_SQLITE_READ_OPTIONS,
    });
    assert.equal(corruptOutcome.result, 'error');
    assert.equal(corruptOutcome.retryable, undefined, 'corrupt DB error must not be marked retryable');
    assert.equal(
      getDb().prepare('SELECT status FROM watched_files WHERE file_path = ?').pluck().get(corruptPath),
      'error',
      'non-retryable error still records error status in watched_files',
    );
  });

  test('sustained 1s writes throttle without starvation and sweep-busy deferral flushes on notifySweepComplete', () => {
    const clock = new FakeClock();
    const syncTimes: number[] = [];
    let sweepBusy = false;
    const filePath = path.join(tempDir, 'sustained', 'conversations', 'active.db');

    const scheduler = new AntigravitySyncScheduler({
      throttleMs: 2000,
      busyRetryMs: 250,
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      isSweepBusy: () => sweepBusy,
      inspectPartialTranscript: () => ({ partial: false }),
      syncFile: () => {
        syncTimes.push(clock.now());
        return { result: 'parsed' };
      },
    });

    for (let i = 0; i < 10; i++) {
      scheduler.notifyChange(filePath);
      clock.advanceBy(1000);
    }
    clock.advanceBy(2000);
    assert.equal(syncTimes.length, 6, '10 writes over 9s with 2s window coalesce to 6 periodic syncs without starvation');
    assert.equal(syncTimes[0], 1_000_000);
    assert.equal(syncTimes[syncTimes.length - 1], 1_010_000);

    clock.advanceBy(5000);
    sweepBusy = true;
    assert.equal(scheduler.notifyChange(filePath), 'busy');
    assert.equal(syncTimes.length, 6);
    sweepBusy = false;
    scheduler.notifySweepComplete();
    assert.equal(syncTimes.length, 7, 'notifySweepComplete immediately runs sweep-deferred file');
    assert.equal(clock.pendingTimerCount, 0);
  });

  test('live startWatcher recovers asynchronously when Antigravity DB is exclusively locked during initial sweep', async () => {
    const claudeDir = path.join(tempDir, 'live-recover-claude');
    const codexHome = path.join(tempDir, 'live-recover-codex');
    const agrHome = path.join(tempDir, 'live-recover-agr');
    fs.mkdirSync(path.join(claudeDir, 'projects'), { recursive: true });
    fs.mkdirSync(path.join(codexHome, 'sessions'), { recursive: true });
    const id = 'c0000000-0000-4000-8000-000000000001';
    const convDbPath = createConversationDb(agrHome, id, 7777);

    const locker = new Database(convDbPath);
    locker.exec('BEGIN EXCLUSIVE');
    let locked = true;
    try {
      const startBegin = performance.now();
      await startWatcher(
        { claudeDir, codexHome, antigravityDir: agrHome },
        { antigravityThrottleMs: 100 },
      );
      const startElapsed = performance.now() - startBegin;
      assert.ok(startElapsed < 2000, `startWatcher should fast-fail locked DB instead of stalling (took ${startElapsed.toFixed(1)}ms)`);

      locker.exec('ROLLBACK');
      locker.close();
      locked = false;

      let synced = 0;
      for (let i = 0; i < 40; i++) {
        const row = getDb().prepare('SELECT COUNT(*) AS c FROM browsing_sessions WHERE id = ?').get(id) as { c: number };
        synced = row.c;
        if (synced === 1) break;
        await delay(50);
      }
      assert.equal(synced, 1, 'async backoff retry should sync locked Antigravity DB once lock releases');
    } finally {
      if (locked) {
        locker.exec('ROLLBACK');
        locker.close();
      }
      await stopWatcher();
    }
  });
});
