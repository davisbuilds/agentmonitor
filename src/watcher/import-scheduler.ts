import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { importClaudeBytes, type PreReadClaudeFile } from '../harnesses/claude.js';
import { processCodexFile } from '../harnesses/codex.js';
import { getHarnessAdapter } from '../harnesses/registry.js';
import type { HarnessId } from '../harnesses/types.js';
import { hashContent as hashClaudeContent } from '../import/claude-code.js';
import { hashContent as hashCodexContent } from '../import/codex.js';
import { CODEX_LINEAGE_VERSION, type CodexRolloutRead } from '../import/codex-rollout.js';
import { codexInventoryForImport, isCodexImportPaginated } from '../import/codex-session.js';
import {
  diskStamp,
  getImportState,
  isUnchangedOnDisk,
  unchangedResult,
  type DiskStamp,
  type ImportFileResult,
} from '../import/shared.js';
import { broadcaster } from '../sse/emitter.js';
import { codexRolloutDependencyStamp, type CodexRolloutInventory } from '../util/codex-rollout-history.js';
import { COMPRESSED_ROLLOUT_SUFFIX, readTranscriptFile } from '../util/transcript-file.js';
import { syncCoordinator } from './sync-coordinator.js';

export type SchedulerTimerHandle = ReturnType<typeof setTimeout>;
export type SchedulerImmediateHandle = ReturnType<typeof setImmediate>;

export type DiskReadResult =
  | { status: 'missing' }
  | { status: 'unchanged'; stamp: DiskStamp; familyStamp?: string }
  | {
      status: 'read';
      preRead: PreReadClaudeFile;
      codexReadCache?: ReadonlyMap<string, CodexRolloutRead>;
      codexInventory?: CodexRolloutInventory;
      familyStamp?: string;
    };

export interface ImportSchedulerOptions {
  windowMs: number;
  enabled?: boolean;
  excludePatterns?: string[];
  signal?: AbortSignal;
  now?: () => number;
  setTimeout?: (fn: () => void, delayMs: number) => SchedulerTimerHandle;
  clearTimeout?: (handle: SchedulerTimerHandle) => void;
  setImmediate?: (fn: () => void) => SchedulerImmediateHandle;
  clearImmediate?: (handle: SchedulerImmediateHandle) => void;
  isSweepBusy?: (harnessId: HarnessId) => boolean;
  isFileSyncing?: (filePath: string) => boolean;
  withFileSync?: <T>(harnessId: HarnessId, filePath: string, fn: () => T) => T;
  onBroadcast?: (result: ImportFileResult) => void;
  logError?: (message: string, error?: unknown) => void;
  readFromDisk?: (
    harnessId: HarnessId,
    filePath: string,
    db: Database.Database,
    importParserVersion: number,
    options?: { excludePatterns?: string[]; codexInventory?: CodexRolloutInventory },
  ) => DiskReadResult;
  importBytes?: (
    harnessId: HarnessId,
    db: Database.Database,
    filePath: string,
    preRead: PreReadClaudeFile,
    importParserVersion: number,
    codexReadCache?: ReadonlyMap<string, CodexRolloutRead>,
    options?: { excludePatterns?: string[]; codexInventory?: CodexRolloutInventory },
  ) => ImportFileResult;
  isStateCommitted?: (
    harnessId: HarnessId,
    db: Database.Database,
    filePath: string,
    preRead: PreReadClaudeFile,
    importParserVersion: number,
    codexReadCache?: ReadonlyMap<string, CodexRolloutRead>,
    options?: { excludePatterns?: string[]; codexInventory?: CodexRolloutInventory },
  ) => boolean;
}

export interface ImportRequest {
  harnessId: HarnessId;
  filePath: string;
  db: Database.Database;
  stamp: DiskStamp;
  familyStamp?: string;
  importParserVersion: number;
  preRead?: PreReadClaudeFile;
  codexReadCache?: ReadonlyMap<string, CodexRolloutRead>;
  codexInventory?: CodexRolloutInventory;
  excludePatterns?: string[];
  inFileSync?: boolean;
}

export interface SweepImportRequest {
  harnessId: HarnessId;
  filePath: string;
  db: Database.Database;
  stamp: DiskStamp;
  familyStamp?: string;
  codexInventory?: CodexRolloutInventory;
  excludePatterns?: string[];
  importParserVersion: number;
}

export type RequestImportDecision = 'disabled' | 'ran' | 'scheduled' | 'deferred';

interface FileImportState {
  key: string;
  harnessId: HarnessId;
  filePath: string;
  db: Database.Database;
  importParserVersion: number;
  excludePatterns?: string[];
  codexInventory?: CodexRolloutInventory;
  lastAttemptAt: number | null;
  failures: number;
  backoffUntil: number | null;
  lastStamp: DiskStamp | null;
  lastFamilyStamp: string | null;
  partialTailSince: number | null;
  partialTailStamp: DiskStamp | null;
  timer: SchedulerTimerHandle | null;
  timerDueAt: number | null;
  queued: boolean;
  pending: boolean;
}

const SUPPORTED_HARNESSES = new Set<HarnessId>(['claude', 'codex']);
const MAX_BACKOFF_WINDOWS = 10;
const SWEEP_RETRY_MS = 500;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

function sameStamp(a: DiskStamp | null, b: DiskStamp | null): boolean {
  return a !== null && b !== null && a.mtime === b.mtime && a.size === b.size;
}

function hasPartialFinalLine(filePath: string, bytes: Buffer): boolean {
  if (filePath.endsWith(COMPRESSED_ROLLOUT_SUFFIX)) return false;
  return bytes.length > 0 && bytes[bytes.length - 1] !== 0x0a;
}

function backoffDelayMs(failures: number, windowMs: number): number {
  const multiplier = Math.min(2 ** Math.min(Math.max(0, failures - 1), 4), MAX_BACKOFF_WINDOWS);
  return windowMs * multiplier;
}

function inferCodexDir(filePath: string): string | undefined {
  let directory = path.dirname(path.resolve(filePath));
  while (path.dirname(directory) !== directory) {
    const base = path.basename(directory);
    if (base === 'sessions' || base === 'archived_sessions') {
      return path.dirname(directory);
    }
    directory = path.dirname(directory);
  }
  return undefined;
}

function resolvePreRead(
  filePath: string,
  preRead?: PreReadClaudeFile,
  codexReadCache?: ReadonlyMap<string, CodexRolloutRead>,
): PreReadClaudeFile | undefined {
  if (preRead) return preRead;
  const active = codexReadCache?.get(path.resolve(filePath));
  if (!active) return undefined;
  return {
    bytes: active.bytes,
    hash: active.hash,
    stamp: { size: active.size, mtime: active.mtime },
  };
}

function buildCodexReadCache(
  resolvedPath: string,
  preRead: PreReadClaudeFile,
  codexReadCache?: ReadonlyMap<string, CodexRolloutRead>,
): ReadonlyMap<string, CodexRolloutRead> {
  if (codexReadCache && codexReadCache.size > 0) return codexReadCache;
  return new Map<string, CodexRolloutRead>([[
    resolvedPath,
    {
      bytes: preRead.bytes,
      hash: preRead.hash,
      size: preRead.stamp.size,
      mtime: preRead.stamp.mtime,
    },
  ]]);
}

function defaultReadFromDisk(
  harnessId: HarnessId,
  filePath: string,
  db: Database.Database,
  importParserVersion: number,
  options?: { excludePatterns?: string[]; codexInventory?: CodexRolloutInventory },
): DiskReadResult {
  if (harnessId === 'claude') {
    let stamp: DiskStamp;
    try {
      stamp = diskStamp(filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { status: 'missing' };
      throw err;
    }
    if (isUnchangedOnDisk(filePath, stamp, { parserVersion: importParserVersion }, db)) {
      return { status: 'unchanged', stamp };
    }
    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { status: 'missing' };
      throw err;
    }
    return {
      status: 'read',
      preRead: {
        bytes,
        hash: hashClaudeContent(bytes),
        stamp,
      },
    };
  }

  if (harnessId === 'codex') {
    const resolvedPath = path.resolve(filePath);
    let stamp: DiskStamp;
    try {
      stamp = diskStamp(resolvedPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { status: 'missing' };
      throw err;
    }
    const codexDir = inferCodexDir(resolvedPath);
    const inventory = options?.codexInventory ?? codexInventoryForImport(resolvedPath, {
      codexDir,
      excludePatterns: options?.excludePatterns,
    });
    const entry = inventory.byFilePath.get(resolvedPath);
    const members = entry ? inventory.bySessionId.get(entry.sessionId) ?? [entry] : [];
    const paginated = isCodexImportPaginated(entry, members);
    const checkOptions = { parserVersion: importParserVersion };
    let familyStamp: string | undefined;
    if (paginated) {
      try {
        familyStamp = codexRolloutDependencyStamp(members, inventory);
        const allFresh = members.length > 0 && members.every(member => {
          const state = getImportState(member.filePath, db);
          const memberStamp = member.filePath === resolvedPath ? stamp : diskStamp(member.filePath);
          return isUnchangedOnDisk(member.filePath, memberStamp, checkOptions, db)
            && state?.file_hash.startsWith(CODEX_LINEAGE_VERSION)
            && state?.file_hash.endsWith(`:${familyStamp}`);
        });
        if (allFresh) return { status: 'unchanged', stamp, familyStamp };
      } catch {
        familyStamp = undefined;
      }
    } else if (isUnchangedOnDisk(resolvedPath, stamp, checkOptions, db)) {
      return { status: 'unchanged', stamp };
    }
    let bytes: Buffer;
    try {
      bytes = readTranscriptFile(resolvedPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { status: 'missing' };
      throw err;
    }
    const hash = hashCodexContent(bytes);
    const read: CodexRolloutRead = {
      bytes,
      hash,
      size: stamp.size,
      mtime: stamp.mtime,
    };
    return {
      status: 'read',
      preRead: { bytes, hash, stamp },
      codexReadCache: new Map([[resolvedPath, read]]),
      codexInventory: inventory,
      ...(familyStamp ? { familyStamp } : {}),
    };
  }

  return { status: 'missing' };
}

function defaultImportBytes(
  harnessId: HarnessId,
  db: Database.Database,
  filePath: string,
  preRead: PreReadClaudeFile,
  importParserVersion: number,
  codexReadCache?: ReadonlyMap<string, CodexRolloutRead>,
  options?: { excludePatterns?: string[]; codexInventory?: CodexRolloutInventory },
): ImportFileResult {
  if (harnessId === 'claude') {
    return importClaudeBytes(
      db,
      filePath,
      preRead,
      options?.excludePatterns ? { excludePatterns: options.excludePatterns } : {},
      importParserVersion,
    );
  }
  if (harnessId === 'codex') {
    const resolvedPath = path.resolve(filePath);
    const codexDir = inferCodexDir(resolvedPath);
    const readCache = buildCodexReadCache(resolvedPath, preRead, codexReadCache);
    return processCodexFile(
      resolvedPath,
      {
        ...(codexDir ? { codexDir } : {}),
        ...(options?.excludePatterns ? { excludePatterns: options.excludePatterns } : {}),
      },
      db,
      importParserVersion,
      options?.codexInventory,
      readCache,
    );
  }
  return unchangedResult(filePath, harnessId);
}

function defaultIsStateCommitted(
  harnessId: HarnessId,
  db: Database.Database,
  filePath: string,
  preRead: PreReadClaudeFile,
  importParserVersion: number,
  codexReadCache?: ReadonlyMap<string, CodexRolloutRead>,
  options?: { excludePatterns?: string[]; codexInventory?: CodexRolloutInventory },
): boolean {
  if (harnessId === 'claude') {
    const state = getImportState(filePath, db);
    return state !== undefined
      && state.file_hash === preRead.hash
      && (state.parser_version ?? 1) === importParserVersion;
  }
  if (harnessId === 'codex') {
    const resolvedPath = path.resolve(filePath);
    const codexDir = inferCodexDir(resolvedPath);
    const readCache = buildCodexReadCache(resolvedPath, preRead, codexReadCache);
    const inventory = options?.codexInventory ?? codexInventoryForImport(resolvedPath, {
      codexDir,
      excludePatterns: options?.excludePatterns,
      readCache,
    });
    const entry = inventory.byFilePath.get(resolvedPath);
    const members = entry ? inventory.bySessionId.get(entry.sessionId) ?? [entry] : [];
    if (isCodexImportPaginated(entry, members)) {
      try {
        const depStamp = codexRolloutDependencyStamp(members, inventory);
        return members.length > 0 && members.every(member => {
          const state = getImportState(member.filePath, db);
          if (!state || (state.parser_version ?? 1) !== importParserVersion) return false;
          const cached = readCache.get(member.filePath);
          if (cached) {
            return state.file_hash === `${CODEX_LINEAGE_VERSION}${cached.hash}:${depStamp}`;
          }
          return state.file_hash.startsWith(CODEX_LINEAGE_VERSION)
            && state.file_hash.endsWith(`:${depStamp}`);
        });
      } catch {
        return false;
      }
    }
    const state = getImportState(resolvedPath, db);
    return state !== undefined
      && state.file_hash === preRead.hash
      && (state.parser_version ?? 1) === importParserVersion;
  }
  return true;
}

function defaultBroadcast(result: ImportFileResult): void {
  if (
    (result.eventsImported > 0 || result.eventsRefreshed > 0 || result.eventsRemoved > 0)
    && broadcaster.clientCount > 0
  ) {
    broadcaster.broadcast('session_update', {
      type: 'auto_import',
      imported: result.eventsImported,
      refreshed: result.eventsRefreshed,
      removed: result.eventsRemoved,
    });
  }
}

export class ImportScheduler {
  private readonly windowMs: number;
  private readonly enabled: boolean;
  private readonly defaultExcludePatterns?: string[];
  private readonly signal?: AbortSignal;
  private readonly now: () => number;
  private readonly setTimeoutFn: (fn: () => void, delayMs: number) => SchedulerTimerHandle;
  private readonly clearTimeoutFn: (handle: SchedulerTimerHandle) => void;
  private readonly setImmediateFn: (fn: () => void) => SchedulerImmediateHandle;
  private readonly clearImmediateFn: (handle: SchedulerImmediateHandle) => void;
  private readonly isSweepBusyFn: (harnessId: HarnessId) => boolean;
  private readonly isFileSyncingFn: (filePath: string) => boolean;
  private readonly withFileSyncFn: <T>(harnessId: HarnessId, filePath: string, fn: () => T) => T;
  private readonly onBroadcastFn: (result: ImportFileResult) => void;
  private readonly logErrorFn: (message: string, error?: unknown) => void;
  private readonly readFromDiskFn: (
    harnessId: HarnessId,
    filePath: string,
    db: Database.Database,
    importParserVersion: number,
    options?: { excludePatterns?: string[]; codexInventory?: CodexRolloutInventory },
  ) => DiskReadResult;
  private readonly importBytesFn: (
    harnessId: HarnessId,
    db: Database.Database,
    filePath: string,
    preRead: PreReadClaudeFile,
    importParserVersion: number,
    codexReadCache?: ReadonlyMap<string, CodexRolloutRead>,
    options?: { excludePatterns?: string[]; codexInventory?: CodexRolloutInventory },
  ) => ImportFileResult;
  private readonly isStateCommittedFn: (
    harnessId: HarnessId,
    db: Database.Database,
    filePath: string,
    preRead: PreReadClaudeFile,
    importParserVersion: number,
    codexReadCache?: ReadonlyMap<string, CodexRolloutRead>,
    options?: { excludePatterns?: string[]; codexInventory?: CodexRolloutInventory },
  ) => boolean;

  private readonly fileStates = new Map<string, FileImportState>();
  private readonly queue: string[] = [];
  private drainImmediate: SchedulerImmediateHandle | null = null;
  private sweepRetryTimer: SchedulerTimerHandle | null = null;
  private stopped = false;
  private onAbort?: () => void;

  constructor(options: ImportSchedulerOptions) {
    this.windowMs = Math.max(1, options.windowMs);
    this.enabled = options.enabled ?? true;
    this.defaultExcludePatterns = options.excludePatterns;
    this.signal = options.signal;
    this.now = options.now ?? (() => Date.now());
    this.setTimeoutFn = options.setTimeout ?? ((fn, delayMs) => globalThis.setTimeout(fn, delayMs));
    this.clearTimeoutFn = options.clearTimeout ?? (handle => globalThis.clearTimeout(handle));
    this.setImmediateFn = options.setImmediate ?? (fn => globalThis.setImmediate(fn));
    this.clearImmediateFn = options.clearImmediate ?? (handle => globalThis.clearImmediate(handle));
    this.isSweepBusyFn = options.isSweepBusy ?? (
      harnessId => syncCoordinator.isHarnessSweepActive(harnessId) || Boolean(getHarnessAdapter(harnessId)?.isSweepBusy?.())
    );
    this.isFileSyncingFn = options.isFileSyncing ?? (filePath => syncCoordinator.isFileSyncing(filePath));
    this.withFileSyncFn = options.withFileSync ?? ((harnessId, filePath, fn) => syncCoordinator.withFileSync(harnessId, filePath, fn));
    this.onBroadcastFn = options.onBroadcast ?? defaultBroadcast;
    this.logErrorFn = options.logError ?? ((message, error) => (
      error !== undefined ? console.error(message, error) : console.error(message)
    ));
    this.readFromDiskFn = options.readFromDisk ?? defaultReadFromDisk;
    this.importBytesFn = options.importBytes ?? defaultImportBytes;
    this.isStateCommittedFn = options.isStateCommitted ?? defaultIsStateCommitted;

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

  isEnabled(): boolean {
    return this.enabled && !this.isStopped();
  }

  isEnabledFor(harnessId: HarnessId): boolean {
    return this.isEnabled() && SUPPORTED_HARNESSES.has(harnessId);
  }

  hasPendingWork(): boolean {
    if (this.queue.length > 0 || this.drainImmediate !== null || this.sweepRetryTimer !== null) return true;
    for (const state of this.fileStates.values()) {
      if (state.timer !== null || state.pending) return true;
    }
    return false;
  }

  private stateKey(harnessId: HarnessId, filePath: string): string {
    return `${harnessId}:${path.resolve(filePath)}`;
  }

  private getOrCreateState(
    harnessId: HarnessId,
    filePath: string,
    db: Database.Database,
    importParserVersion: number,
    excludePatterns?: string[],
  ): FileImportState {
    const key = this.stateKey(harnessId, filePath);
    const resolvedExcludePatterns = excludePatterns ?? this.defaultExcludePatterns;
    let state = this.fileStates.get(key);
    if (!state) {
      state = {
        key,
        harnessId,
        filePath,
        db,
        importParserVersion,
        excludePatterns: resolvedExcludePatterns,
        lastAttemptAt: null,
        failures: 0,
        backoffUntil: null,
        lastStamp: null,
        lastFamilyStamp: null,
        partialTailSince: null,
        partialTailStamp: null,
        timer: null,
        timerDueAt: null,
        queued: false,
        pending: false,
      };
      this.fileStates.set(key, state);
    } else {
      state.filePath = filePath;
      state.db = db;
      state.importParserVersion = importParserVersion;
      if (excludePatterns !== undefined) {
        state.excludePatterns = excludePatterns;
      }
    }
    return state;
  }

  private clearFileTimer(state: FileImportState): void {
    if (state.timer !== null) {
      this.clearTimeoutFn(state.timer);
      state.timer = null;
      state.timerDueAt = null;
    }
  }

  private computeNextEligibleAt(state: FileImportState, partialEdge: number | null): number {
    let eligible = -Infinity;
    if (state.lastAttemptAt !== null) {
      eligible = Math.max(eligible, state.lastAttemptAt + this.windowMs);
    }
    if (state.backoffUntil !== null) {
      eligible = Math.max(eligible, state.backoffUntil);
    }
    if (partialEdge !== null) {
      eligible = Math.max(eligible, partialEdge);
    }
    return eligible;
  }

  private scheduleFileTimer(state: FileImportState, dueAt: number, now: number): void {
    if (this.isStopped()) return;
    if (state.timer !== null && state.timerDueAt === dueAt) return;
    this.clearFileTimer(state);
    const delayMs = Math.min(Math.max(0, dueAt - now), MAX_TIMER_DELAY_MS);
    state.timerDueAt = dueAt;
    state.timer = this.setTimeoutFn(() => {
      state.timer = null;
      state.timerDueAt = null;
      if (this.isStopped()) return;
      this.enqueueForDrain(state);
    }, delayMs);
  }

  private enqueueForDrain(state: FileImportState): void {
    if (this.isStopped()) return;
    state.pending = true;
    if (!state.queued) {
      state.queued = true;
      this.queue.push(state.key);
    }
    this.scheduleDrain();
  }

  private scheduleDrain(): void {
    if (this.isStopped() || this.drainImmediate !== null || this.queue.length === 0) return;
    this.drainImmediate = this.setImmediateFn(() => {
      this.drainTick();
    });
  }

  private scheduleSweepRetry(): void {
    if (this.isStopped() || this.sweepRetryTimer !== null || this.queue.length === 0) return;
    this.sweepRetryTimer = this.setTimeoutFn(() => {
      this.sweepRetryTimer = null;
      if (this.isStopped()) return;
      this.scheduleDrain();
    }, SWEEP_RETRY_MS);
  }

  notifySweepComplete(_harnessId?: HarnessId): void {
    if (this.isStopped() || this.queue.length === 0) return;
    if (this.sweepRetryTimer !== null) {
      this.clearTimeoutFn(this.sweepRetryTimer);
      this.sweepRetryTimer = null;
    }
    this.scheduleDrain();
  }

  private updateStampAndResetBackoff(
    state: FileImportState,
    stamp: DiskStamp,
    familyStamp?: string,
  ): void {
    const stampChanged = (state.lastStamp !== null && !sameStamp(state.lastStamp, stamp))
      || (state.lastFamilyStamp !== null && familyStamp !== undefined && state.lastFamilyStamp !== familyStamp);
    if (stampChanged) {
      state.failures = 0;
      state.backoffUntil = null;
    }
    state.lastStamp = stamp;
    if (familyStamp !== undefined) {
      state.lastFamilyStamp = familyStamp;
    }
  }

  requestImport(request: ImportRequest): RequestImportDecision {
    if (!this.isEnabledFor(request.harnessId)) return 'disabled';
    const state = this.getOrCreateState(
      request.harnessId,
      request.filePath,
      request.db,
      request.importParserVersion,
      request.excludePatterns,
    );
    this.updateStampAndResetBackoff(state, request.stamp, request.familyStamp);

    const now = this.now();
    const preRead = resolvePreRead(request.filePath, request.preRead, request.codexReadCache);
    let partialEdge: number | null = null;
    if (preRead) {
      if (hasPartialFinalLine(request.filePath, preRead.bytes)) {
        if (state.partialTailSince === null || !sameStamp(state.partialTailStamp, request.stamp)) {
          state.partialTailSince = now;
          state.partialTailStamp = request.stamp;
        }
        partialEdge = state.partialTailSince + this.windowMs;
      } else {
        state.partialTailSince = null;
        state.partialTailStamp = null;
      }
    } else if (state.partialTailSince !== null && sameStamp(state.partialTailStamp, request.stamp)) {
      partialEdge = state.partialTailSince + this.windowMs;
    }

    const nextEligibleAt = this.computeNextEligibleAt(state, partialEdge);
    if (now >= nextEligibleAt) {
      this.clearFileTimer(state);
      state.pending = false;
      state.codexInventory = undefined;
      const runNow = () => {
        if (preRead) {
          this.executePreRead(state, preRead, now, request.codexReadCache, request.codexInventory);
          return 'ran' as const;
        }
        const outcome = this.executeFromDisk(state, now, request.codexInventory);
        return outcome === 'deferred' ? 'deferred' as const : 'ran' as const;
      };
      return request.inFileSync
        ? runNow()
        : this.withFileSyncFn(state.harnessId, state.filePath, runNow);
    }

    state.pending = false;
    state.codexInventory = undefined;
    this.scheduleFileTimer(state, nextEligibleAt, now);
    return partialEdge !== null && partialEdge >= nextEligibleAt ? 'deferred' : 'scheduled';
  }

  enqueueSweepImport(request: SweepImportRequest): void {
    if (!this.isEnabledFor(request.harnessId)) return;
    const state = this.getOrCreateState(
      request.harnessId,
      request.filePath,
      request.db,
      request.importParserVersion,
      request.excludePatterns,
    );
    this.updateStampAndResetBackoff(state, request.stamp, request.familyStamp);
    state.codexInventory = request.codexInventory;

    const now = this.now();
    const partialEdge = state.partialTailSince !== null && sameStamp(state.partialTailStamp, request.stamp)
      ? state.partialTailSince + this.windowMs
      : null;
    const nextEligibleAt = this.computeNextEligibleAt(state, partialEdge);
    if (now >= nextEligibleAt) {
      this.clearFileTimer(state);
      this.enqueueForDrain(state);
    } else {
      state.codexInventory = undefined;
      this.scheduleFileTimer(state, nextEligibleAt, now);
    }
  }

  private drainTick(): void {
    this.drainImmediate = null;
    if (this.isStopped()) return;

    let processed = false;
    let index = 0;
    while (index < this.queue.length) {
      const key = this.queue[index]!;
      const state = this.fileStates.get(key);
      if (!state || !state.pending) {
        this.queue.splice(index, 1);
        if (state) state.queued = false;
        continue;
      }
      if (this.isSweepBusyFn(state.harnessId) || this.isFileSyncingFn(state.filePath)) {
        index++;
        continue;
      }
      this.queue.splice(index, 1);
      state.queued = false;
      state.pending = false;
      processed = true;

      const now = this.now();
      const partialEdge = state.partialTailSince !== null && sameStamp(state.partialTailStamp, state.lastStamp)
        ? state.partialTailSince + this.windowMs
        : null;
      const nextEligibleAt = this.computeNextEligibleAt(state, partialEdge);
      if (now < nextEligibleAt) {
        state.codexInventory = undefined;
        this.scheduleFileTimer(state, nextEligibleAt, now);
      } else {
        this.withFileSyncFn(state.harnessId, state.filePath, () => {
          this.executeFromDisk(state, now);
        });
      }
      break;
    }

    if (this.isStopped() || this.queue.length === 0) return;
    if (processed) {
      this.scheduleDrain();
    } else {
      this.scheduleSweepRetry();
    }
  }

  private executeFromDisk(
    state: FileImportState,
    now: number,
    explicitInventory?: CodexRolloutInventory,
  ): 'ran' | 'deferred' | 'missing' | 'unchanged' {
    const codexInventory = explicitInventory ?? state.codexInventory;
    state.codexInventory = undefined;
    let disk: DiskReadResult;
    try {
      disk = this.readFromDiskFn(state.harnessId, state.filePath, state.db, state.importParserVersion, {
        excludePatterns: state.excludePatterns,
        codexInventory,
      });
    } catch (error) {
      this.recordFailure(state, now, `[watcher] Failed to read ${state.harnessId} ${state.filePath} for import:`, error);
      return 'ran';
    }

    if (disk.status === 'missing') {
      this.clearFileTimer(state);
      this.fileStates.delete(state.key);
      return 'missing';
    }

    if (disk.status === 'unchanged') {
      state.lastStamp = disk.stamp;
      if (disk.familyStamp !== undefined) state.lastFamilyStamp = disk.familyStamp;
      state.failures = 0;
      state.backoffUntil = null;
      state.partialTailSince = null;
      state.partialTailStamp = null;
      return 'unchanged';
    }

    const { preRead, codexReadCache, codexInventory: diskInventory, familyStamp } = disk;
    this.updateStampAndResetBackoff(state, preRead.stamp, familyStamp);

    if (hasPartialFinalLine(state.filePath, preRead.bytes)) {
      if (state.partialTailSince === null || !sameStamp(state.partialTailStamp, preRead.stamp)) {
        state.partialTailSince = now;
        state.partialTailStamp = preRead.stamp;
      }
      const partialEdge = state.partialTailSince + this.windowMs;
      if (now < partialEdge) {
        this.scheduleFileTimer(state, partialEdge, now);
        return 'deferred';
      }
    } else {
      state.partialTailSince = null;
      state.partialTailStamp = null;
    }

    this.executePreRead(state, preRead, now, codexReadCache, diskInventory ?? codexInventory);
    return 'ran';
  }

  private executePreRead(
    state: FileImportState,
    preRead: PreReadClaudeFile,
    now: number,
    codexReadCache?: ReadonlyMap<string, CodexRolloutRead>,
    codexInventory?: CodexRolloutInventory,
  ): void {
    state.lastAttemptAt = now;
    state.lastStamp = preRead.stamp;
    const codexOptions = {
      excludePatterns: state.excludePatterns,
      codexInventory,
    };
    try {
      const result = this.importBytesFn(
        state.harnessId,
        state.db,
        state.filePath,
        preRead,
        state.importParserVersion,
        codexReadCache,
        codexOptions,
      );
      if (result.eventsImported > 0 || result.eventsRefreshed > 0 || result.eventsRemoved > 0) {
        this.onBroadcastFn(result);
      }
      const committed = result.skippedUnchanged || (
        !result.error
        && this.isStateCommittedFn(
          state.harnessId,
          state.db,
          state.filePath,
          preRead,
          state.importParserVersion,
          codexReadCache,
          codexOptions,
        )
      );
      if (committed) {
        state.failures = 0;
        state.backoffUntil = null;
        state.partialTailSince = null;
        state.partialTailStamp = null;
      } else {
        this.recordFailure(
          state,
          now,
          `[watcher] Import for ${state.harnessId} ${state.filePath} did not commit import_state; backing off`,
          result.error,
        );
      }
    } catch (error) {
      this.recordFailure(state, now, `[watcher] Failed to import ${state.harnessId} ${state.filePath}:`, error);
    }
  }

  private recordFailure(state: FileImportState, now: number, message: string, error?: unknown): void {
    state.lastAttemptAt = now;
    state.failures += 1;
    state.backoffUntil = now + backoffDelayMs(state.failures, this.windowMs);
    this.logErrorFn(message, error);
  }

  stop(): void {
    this.stopped = true;
    if (this.signal && this.onAbort) {
      this.signal.removeEventListener('abort', this.onAbort);
      this.onAbort = undefined;
    }
    if (this.drainImmediate !== null) {
      this.clearImmediateFn(this.drainImmediate);
      this.drainImmediate = null;
    }
    if (this.sweepRetryTimer !== null) {
      this.clearTimeoutFn(this.sweepRetryTimer);
      this.sweepRetryTimer = null;
    }
    for (const state of this.fileStates.values()) {
      this.clearFileTimer(state);
      state.queued = false;
      state.pending = false;
    }
    this.fileStates.clear();
    this.queue.length = 0;
  }
}
