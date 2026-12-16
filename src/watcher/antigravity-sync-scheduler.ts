import fs from 'node:fs';
import path from 'node:path';
import { isRetryableSqliteError } from '../import/antigravity/sqlite.js';
import { resolveAntigravityTranscriptPaths } from '../parser/antigravity-transcript.js';
import type { SchedulerTimerHandle } from './import-scheduler.js';
import type { SyncSessionOutcome } from './index.js';

export const DEFAULT_ANTIGRAVITY_THROTTLE_MS = 1_500;
const DEFAULT_ANTIGRAVITY_INITIAL_BACKOFF_MS = 100;
const DEFAULT_ANTIGRAVITY_MAX_BACKOFF_MS = 10_000;
const DEFAULT_ANTIGRAVITY_MAX_RETRY_ATTEMPTS = 8;
const DEFAULT_ANTIGRAVITY_BUSY_RETRY_MS = 250;

const MAX_TIMER_DELAY_MS = 2_147_483_647;

export interface PartialTranscriptCheck {
  partial: boolean;
  stamp?: string;
}

export interface AntigravitySyncSchedulerOptions {
  throttleMs?: number;
  partialDeferralMs?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  maxRetryAttempts?: number;
  busyRetryMs?: number;
  signal?: AbortSignal;
  now?: () => number;
  setTimeout?: (fn: () => void, delayMs: number) => SchedulerTimerHandle;
  clearTimeout?: (handle: SchedulerTimerHandle) => void;
  isSweepBusy?: () => boolean;
  isFileSyncing?: (filePath: string) => boolean;
  markFilePending?: (filePath: string) => void;
  clearFilePending?: (filePath: string) => void;
  inspectPartialTranscript?: (filePath: string) => PartialTranscriptCheck;
  syncFile: (filePath: string) => SyncSessionOutcome;
  logError?: (message: string, error?: unknown) => void;
}

export type AntigravitySyncDecision = 'stopped' | 'ran' | 'throttled' | 'deferred' | 'backoff' | 'busy';

interface AntigravityFileState {
  key: string;
  filePath: string;
  lastSyncAt: number | null;
  retryableFailures: number;
  backoffUntil: number | null;
  partialTailSince: number | null;
  partialTailStamp: string | null;
  timer: SchedulerTimerHandle | null;
  timerDueAt: number | null;
  deferredForBusy: boolean;
  dirty: boolean;
}

function readTranscriptTailState(filePath: string): { exists: boolean; partial: boolean; stamp?: string } {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.size === 0n) {
      return { exists: false, partial: false };
    }
    const lastByte = Buffer.allocUnsafe(1);
    const bytesRead = fs.readSync(fd, lastByte, 0, 1, Number(stat.size - 1n));
    if (bytesRead === 0) {
      return { exists: false, partial: false };
    }
    return {
      exists: true,
      partial: lastByte[0] !== 0x0a,
      stamp: `${filePath}:${stat.ino}:${stat.mtimeNs}:${stat.size}`,
    };
  } catch {
    return { exists: false, partial: false };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // WHY: Ignore secondary errors closing a read-only transcript probe descriptor.
      }
    }
  }
}

export function inspectPartialAntigravityTranscript(dbPath: string): PartialTranscriptCheck {
  const sessionId = path.basename(dbPath, '.db');
  const { fullPath, compactPath } = resolveAntigravityTranscriptPaths(dbPath, sessionId);
  const full = readTranscriptTailState(fullPath);
  if (full.exists) {
    return full.partial ? { partial: true, stamp: full.stamp } : { partial: false };
  }
  const compact = readTranscriptTailState(compactPath);
  if (compact.exists) {
    return compact.partial ? { partial: true, stamp: compact.stamp } : { partial: false };
  }
  return { partial: false };
}

function computeBackoffDelay(failures: number, initialMs: number, maxMs: number): number {
  const exponent = Math.min(Math.max(0, failures - 1), 16);
  return Math.min(initialMs * (2 ** exponent), maxMs);
}

export class AntigravitySyncScheduler {
  private readonly throttleMs: number;
  private readonly partialDeferralMs: number;
  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly maxRetryAttempts: number;
  private readonly busyRetryMs: number;
  private readonly signal?: AbortSignal;
  private readonly now: () => number;
  private readonly setTimeoutFn: (fn: () => void, delayMs: number) => SchedulerTimerHandle;
  private readonly clearTimeoutFn: (handle: SchedulerTimerHandle) => void;
  private readonly isSweepBusyFn: () => boolean;
  private readonly isFileSyncingFn: (filePath: string) => boolean;
  private readonly markFilePendingFn: (filePath: string) => void;
  private readonly clearFilePendingFn: (filePath: string) => void;
  private readonly inspectPartialTranscriptFn: (filePath: string) => PartialTranscriptCheck;
  private readonly syncFileFn: (filePath: string) => SyncSessionOutcome;
  private readonly logErrorFn: (message: string, error?: unknown) => void;

  private readonly fileStates = new Map<string, AntigravityFileState>();
  private stopped = false;
  private onAbort?: () => void;

  constructor(options: AntigravitySyncSchedulerOptions) {
    this.throttleMs = Math.max(0, options.throttleMs ?? DEFAULT_ANTIGRAVITY_THROTTLE_MS);
    this.partialDeferralMs = Math.max(0, options.partialDeferralMs ?? this.throttleMs);
    this.initialBackoffMs = Math.max(1, options.initialBackoffMs ?? DEFAULT_ANTIGRAVITY_INITIAL_BACKOFF_MS);
    this.maxBackoffMs = Math.max(this.initialBackoffMs, options.maxBackoffMs ?? DEFAULT_ANTIGRAVITY_MAX_BACKOFF_MS);
    this.maxRetryAttempts = Math.max(1, options.maxRetryAttempts ?? DEFAULT_ANTIGRAVITY_MAX_RETRY_ATTEMPTS);
    this.busyRetryMs = Math.max(1, options.busyRetryMs ?? DEFAULT_ANTIGRAVITY_BUSY_RETRY_MS);
    this.signal = options.signal;
    this.now = options.now ?? (() => Date.now());
    this.setTimeoutFn = options.setTimeout ?? ((fn, delayMs) => globalThis.setTimeout(fn, delayMs));
    this.clearTimeoutFn = options.clearTimeout ?? (handle => globalThis.clearTimeout(handle));
    this.isSweepBusyFn = options.isSweepBusy ?? (() => false);
    this.isFileSyncingFn = options.isFileSyncing ?? (() => false);
    this.markFilePendingFn = options.markFilePending ?? (() => {});
    this.clearFilePendingFn = options.clearFilePending ?? (() => {});
    this.inspectPartialTranscriptFn = options.inspectPartialTranscript ?? inspectPartialAntigravityTranscript;
    this.syncFileFn = options.syncFile;
    this.logErrorFn = options.logError ?? ((message, error) => (
      error !== undefined ? console.error(message, error) : console.error(message)
    ));

    if (this.signal) {
      if (this.signal.aborted) {
        this.stopped = true;
      } else {
        this.onAbort = () => this.stop();
        this.signal.addEventListener('abort', this.onAbort, { once: true });
      }
    }
  }

  private isStopped(): boolean {
    return this.stopped || Boolean(this.signal?.aborted);
  }

  private getOrCreateState(filePath: string): AntigravityFileState {
    const key = path.resolve(filePath);
    let state = this.fileStates.get(key);
    if (!state) {
      state = {
        key,
        filePath,
        lastSyncAt: null,
        retryableFailures: 0,
        backoffUntil: null,
        partialTailSince: null,
        partialTailStamp: null,
        timer: null,
        timerDueAt: null,
        deferredForBusy: false,
        dirty: false,
      };
      this.fileStates.set(key, state);
    } else {
      state.filePath = filePath;
    }
    return state;
  }

  private clearTimer(state: AntigravityFileState): void {
    if (state.timer !== null) {
      this.clearTimeoutFn(state.timer);
      state.timer = null;
      state.timerDueAt = null;
    }
  }

  private scheduleTimer(state: AntigravityFileState, dueAt: number, now: number): void {
    if (this.isStopped()) return;
    if (state.timer !== null && state.timerDueAt === dueAt) return;
    this.clearTimer(state);
    this.markFilePendingFn(state.filePath);
    const delayMs = Math.min(Math.max(0, dueAt - now), MAX_TIMER_DELAY_MS);
    state.timerDueAt = dueAt;
    state.timer = this.setTimeoutFn(() => {
      state.timer = null;
      state.timerDueAt = null;
      state.deferredForBusy = false;
      this.clearFilePendingFn(state.filePath);
      if (this.isStopped()) return;
      this.evaluateAndRun(state);
    }, delayMs);
  }

  private recordRetryableFailure(state: AntigravityFileState, now: number): void {
    state.retryableFailures += 1;
    if (state.retryableFailures > this.maxRetryAttempts) {
      state.backoffUntil = null;
      state.dirty = false;
      this.clearTimer(state);
      this.clearFilePendingFn(state.filePath);
      this.logErrorFn(
        `[watcher] Antigravity ${state.filePath} remained locked after ${this.maxRetryAttempts} retries; awaiting next change`,
      );
      return;
    }
    const delayMs = computeBackoffDelay(state.retryableFailures, this.initialBackoffMs, this.maxBackoffMs);
    state.backoffUntil = now + delayMs;
    state.dirty = true;
    this.scheduleTimer(state, state.backoffUntil, now);
  }

  private evaluateAndRun(state: AntigravityFileState): AntigravitySyncDecision {
    if (this.isStopped()) return 'stopped';
    const now = this.now();

    if (state.backoffUntil !== null && now < state.backoffUntil) {
      this.scheduleTimer(state, state.backoffUntil, now);
      return 'backoff';
    }

    const throttleEdge = state.lastSyncAt !== null ? state.lastSyncAt + this.throttleMs : -Infinity;
    if (now < throttleEdge) {
      this.scheduleTimer(state, throttleEdge, now);
      return 'throttled';
    }

    if (this.isSweepBusyFn() || this.isFileSyncingFn(state.filePath)) {
      state.deferredForBusy = true;
      this.scheduleTimer(state, now + this.busyRetryMs, now);
      return 'busy';
    }

    if (this.partialDeferralMs > 0) {
      const check = this.inspectPartialTranscriptFn(state.filePath);
      if (check.partial) {
        const stamp = check.stamp ?? null;
        if (state.partialTailSince === null) {
          if (stamp === null || state.partialTailStamp !== stamp) {
            state.partialTailSince = now;
            state.partialTailStamp = stamp;
            this.scheduleTimer(state, now + this.partialDeferralMs, now);
            return 'deferred';
          }
        } else {
          state.partialTailStamp = stamp;
          const partialEdge = state.partialTailSince + this.partialDeferralMs;
          if (now < partialEdge) {
            this.scheduleTimer(state, partialEdge, now);
            return 'deferred';
          }
          state.partialTailSince = null;
        }
      } else {
        state.partialTailSince = null;
        state.partialTailStamp = null;
      }
    }

    this.clearTimer(state);
    this.clearFilePendingFn(state.filePath);
    state.deferredForBusy = false;
    state.dirty = false;

    let outcome: SyncSessionOutcome;
    try {
      outcome = this.syncFileFn(state.filePath);
    } catch (error) {
      if (isRetryableSqliteError(error)) {
        outcome = { result: 'error', retryable: true };
      } else {
        this.logErrorFn(`[watcher] Failed to sync Antigravity ${state.filePath}:`, error);
        outcome = { result: 'error' };
      }
    }

    if (this.isStopped()) return 'stopped';
    const finishedAt = this.now();

    if (outcome.result === 'error' && outcome.retryable) {
      this.recordRetryableFailure(state, finishedAt);
      return 'ran';
    }

    state.retryableFailures = 0;
    state.backoffUntil = null;
    state.lastSyncAt = finishedAt;

    if (state.dirty && state.timer === null) {
      this.scheduleTimer(state, finishedAt + this.throttleMs, finishedAt);
    }
    return 'ran';
  }

  notifyChange(filePath: string): AntigravitySyncDecision {
    if (this.isStopped()) return 'stopped';
    const state = this.getOrCreateState(filePath);
    if (state.timer === null && state.retryableFailures > this.maxRetryAttempts) {
      state.retryableFailures = 0;
      state.backoffUntil = null;
    }
    state.dirty = true;
    return this.evaluateAndRun(state);
  }

  scheduleRetryableFailure(filePath: string): void {
    if (this.isStopped()) return;
    const state = this.getOrCreateState(filePath);
    this.recordRetryableFailure(state, this.now());
  }

  notifySweepComplete(): void {
    if (this.isStopped()) return;
    for (const state of this.fileStates.values()) {
      if (!state.deferredForBusy) continue;
      state.deferredForBusy = false;
      this.clearTimer(state);
      this.clearFilePendingFn(state.filePath);
      this.evaluateAndRun(state);
    }
  }

  hasPendingWork(): boolean {
    for (const state of this.fileStates.values()) {
      if (state.timer !== null || state.dirty) return true;
    }
    return false;
  }

  stop(): void {
    this.stopped = true;
    if (this.signal && this.onAbort) {
      this.signal.removeEventListener('abort', this.onAbort);
      this.onAbort = undefined;
    }
    for (const state of this.fileStates.values()) {
      this.clearTimer(state);
      this.clearFilePendingFn(state.filePath);
      state.dirty = false;
      state.deferredForBusy = false;
    }
    this.fileStates.clear();
  }
}
