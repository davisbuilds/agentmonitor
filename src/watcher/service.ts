import type Database from 'better-sqlite3';
import { getDb } from '../db/connection.js';
import {
  ensureParserUpgradeRollback,
  findMissingSessionProjections,
  type SyncSessionOutcome,
  type SyncStats,
} from './index.js';
import { syncCoordinator } from './sync-coordinator.js';
import { ImportScheduler } from './import-scheduler.js';
import {
  AntigravitySyncScheduler,
  DEFAULT_ANTIGRAVITY_THROTTLE_MS,
} from './antigravity-sync-scheduler.js';
import { isWinningAntigravityDbPath } from '../import/antigravity/roots.js';
import { LIVE_SQLITE_READ_OPTIONS, type SqliteReadRetryOptions } from '../import/antigravity/sqlite.js';
import { broadcaster } from '../sse/emitter.js';
import { broadcastLiveProjection } from '../api/v2/live-stream.js';
import { config } from '../config.js';
import { syncExecutionReceipts } from '../import/executions.js';
import { getHarnessAdapter, HARNESS_ADAPTERS } from '../harnesses/registry.js';
import type {
  HarnessAdapter,
  HarnessId,
  HarnessRootOverrides,
  HarnessWatcherHandle,
} from '../harnesses/types.js';

const watcherHandles = new Map<HarnessId, HarnessWatcherHandle>();
const pendingSweeps = new Set<HarnessId>();
let activeOverrides: HarnessRootOverrides | undefined;
let activeAntigravityRootDirs: string[] = [];
let resyncTimer: ReturnType<typeof setInterval> | undefined;
let sweepController: AbortController | undefined;
let activeSweep: Promise<void> | undefined;
let activeImportScheduler: ImportScheduler | undefined;
let activeAntigravityScheduler: AntigravitySyncScheduler | undefined;
let stopping: Promise<void> | undefined;

const debounceMap = new Map<string, ReturnType<typeof setTimeout>>();
const DEBOUNCE_MS = 500;

export interface SyncWatchedFileOptions {
  importScheduler?: ImportScheduler | null;
  excludePatterns?: string[];
  sqliteReadOptions?: SqliteReadRetryOptions;
}

export interface StartWatcherOptions {
  noImport?: boolean;
  importScheduler?: ImportScheduler;
  antigravityThrottleMs?: number;
  antigravityScheduler?: AntigravitySyncScheduler;
}

function sweepImportOptions(adapter: HarnessAdapter, db: Database.Database) {
  const scheduler = activeImportScheduler;
  if (adapter.watcherImportsEvents) {
    const sqliteReadOptions = adapter.id === 'antigravity' ? LIVE_SQLITE_READ_OPTIONS : undefined;
    const onOutcome = adapter.id === 'antigravity'
      ? (filePath: string, outcome: SyncSessionOutcome) => {
          if (outcome.result === 'error' && outcome.retryable) {
            activeAntigravityScheduler?.scheduleRetryableFailure(filePath);
          }
        }
      : undefined;
    return {
      ...(scheduler?.isEnabled() ? { importParserVersion: adapter.importParserVersion } : {}),
      ...(sqliteReadOptions ? { sqliteReadOptions } : {}),
      ...(onOutcome ? { onOutcome } : {}),
    };
  }
  if (!scheduler?.isEnabledFor(adapter.id)) return {};
  return {
    importParserVersion: adapter.importParserVersion,
    onOutcome: (_filePath: string, outcome: SyncSessionOutcome) => {
      if (!outcome.importDue) return;
      scheduler.enqueueSweepImport({
        harnessId: adapter.id,
        filePath: outcome.importDue.filePath,
        db,
        stamp: outcome.importDue.stamp,
        familyStamp: outcome.importDue.familyStamp,
        codexInventory: outcome.importDue.codexInventory,
        excludePatterns: config.sync.excludePatterns,
        importParserVersion: adapter.importParserVersion,
      });
    },
  };
}

export function syncWatchedFileNow(
  adapter: HarnessAdapter,
  filePath: string,
  db: Database.Database = getDb(),
  options?: SyncWatchedFileOptions,
): SyncSessionOutcome {
  const scheduler = options?.importScheduler !== undefined ? options.importScheduler : activeImportScheduler;
  const useScheduler = Boolean(scheduler?.isEnabledFor(adapter.id));
  const importInWatcher = Boolean(adapter.watcherImportsEvents && scheduler?.isEnabled());
  const excludePatterns = options?.excludePatterns ?? config.sync.excludePatterns;
  const sqliteReadOptions = options?.sqliteReadOptions
    ?? (adapter.id === 'antigravity' ? LIVE_SQLITE_READ_OPTIONS : undefined);
  const outcome = syncCoordinator.withFileSync(adapter.id, filePath, () => {
    const synced = adapter.syncFile(
      db,
      filePath,
      {
        ...(useScheduler || importInWatcher ? { importParserVersion: adapter.importParserVersion } : {}),
        excludePatterns,
        ...(sqliteReadOptions ? { sqliteReadOptions } : {}),
      },
    );
    if (synced.importDue && useScheduler && scheduler) {
      scheduler.requestImport({
        harnessId: adapter.id,
        filePath: synced.importDue.filePath,
        db,
        stamp: synced.importDue.stamp,
        familyStamp: synced.importDue.familyStamp,
        importParserVersion: adapter.importParserVersion,
        preRead: synced.importDue.preRead,
        codexReadCache: synced.importDue.codexReadCache,
        codexInventory: synced.importDue.codexInventory,
        excludePatterns,
        inFileSync: true,
      });
    }
    return synced;
  });

  if (outcome.result === 'parsed') {
    const sessionId = outcome.session_id ?? adapter.sessionIdFromFilePath(filePath);
    const integrationMode = outcome.integration_mode ?? adapter.defaultIntegrationMode;
    const fidelity = outcome.fidelity ?? adapter.defaultFidelity;
    console.log(`[watcher] Parsed ${adapter.id} session: ${sessionId}`);
    if (outcome.live) {
      broadcastLiveProjection({
        session_id: sessionId,
        live_status: outcome.live.live_status,
        integration_mode: integrationMode,
        fidelity,
        last_item_at: outcome.live.last_item_at,
        inserted_turns: outcome.live.inserted_turns,
        inserted_items: outcome.live.inserted_items,
        reset: outcome.live.reset,
      });
    }
  }

  if (broadcaster.clientCount > 0) {
    if (outcome.sessionStatus === 'active' && outcome.ingestedEvents?.length) {
      for (const eventRow of outcome.ingestedEvents) {
        broadcaster.broadcast('event', eventRow as unknown as Record<string, unknown>);
      }
    }
    if (outcome.result === 'parsed') {
      const sessionId = outcome.session_id ?? adapter.sessionIdFromFilePath(filePath);
      const integrationMode = outcome.integration_mode ?? adapter.defaultIntegrationMode;
      const fidelity = outcome.fidelity ?? adapter.defaultFidelity;
      broadcaster.broadcast('session_update', {
        type: 'session_parsed',
        session_id: sessionId,
      });
      if (outcome.live) {
        broadcaster.broadcast('session_update', {
          type: 'session_presence',
          session_id: sessionId,
          live_status: outcome.live.live_status,
          integration_mode: integrationMode,
          fidelity,
        });
        broadcaster.broadcast('session_update', {
          type: 'turn_update',
          session_id: sessionId,
          inserted_turns: outcome.live.inserted_turns,
          reset: outcome.live.reset,
        });
        broadcaster.broadcast('session_update', {
          type: 'item_delta',
          session_id: sessionId,
          inserted_items: outcome.live.inserted_items,
          last_item_at: outcome.live.last_item_at,
        });
      }
    }
  }
  return outcome;
}

function handleFileChange(adapter: HarnessAdapter, filePath: string): void {
  const signal = sweepController?.signal;
  if (!signal || signal.aborted) return;

  if (adapter.id === 'antigravity' && activeAntigravityScheduler) {
    activeAntigravityScheduler.notifyChange(filePath);
    return;
  }

  const debounceKey = `${adapter.id}:${filePath}`;
  const existing = debounceMap.get(debounceKey);
  if (existing) clearTimeout(existing);
  syncCoordinator.markFilePending(adapter.id, filePath);

  const sync = () => {
    debounceMap.delete(debounceKey);
    syncCoordinator.clearFilePending(adapter.id, filePath);
    if (signal.aborted) return;

    // WHY: Live events for a harness with a fixed sweep inventory must wait until the sweep finishes.
    if (
      adapter.isSweepBusy?.()
      || syncCoordinator.isHarnessSweepActive(adapter.id)
      || syncCoordinator.isFileSyncing(filePath)
    ) {
      syncCoordinator.markFilePending(adapter.id, filePath);
      debounceMap.set(debounceKey, setTimeout(sync, DEBOUNCE_MS));
      return;
    }

    syncWatchedFileNow(adapter, filePath);
  };
  debounceMap.set(debounceKey, setTimeout(sync, DEBOUNCE_MS));
}

function trackSweep(sweep: Promise<void>): Promise<void> {
  activeSweep = sweep.finally(() => {
    activeSweep = undefined;
    if (pendingSweeps.size > 0) {
      const nextIds = [...pendingSweeps];
      pendingSweeps.clear();
      for (const id of nextIds) {
        requestHarnessSweep(id);
      }
    }
  });
  return activeSweep;
}

async function syncHarnessOnReady(adapter: HarnessAdapter, signal: AbortSignal): Promise<void> {
  const releaseSweep = syncCoordinator.beginHarnessSweep(adapter.id);
  const db = getDb();
  try {
    const synced = await adapter.syncAllAsync(db, {
      ...activeOverrides,
      excludePatterns: config.sync.excludePatterns,
      runtimeConfig: config,
      signal,
      ...sweepImportOptions(adapter, db),
    });
    if (!signal.aborted && synced.parsed > 0 && broadcaster.clientCount > 0) {
      broadcaster.broadcast('session_update', { type: 'resync', parsed: synced.parsed });
    }
  } finally {
    releaseSweep();
    activeImportScheduler?.notifySweepComplete(adapter.id);
    if (adapter.id === 'antigravity') {
      activeAntigravityScheduler?.notifySweepComplete();
    }
  }
}

function requestHarnessSweep(id: HarnessId): void {
  const signal = sweepController?.signal;
  if (!signal || signal.aborted) return;
  const adapter = getHarnessAdapter(id);
  if (!adapter) return;
  if (activeSweep) {
    pendingSweeps.add(id);
    return;
  }
  void trackSweep(syncHarnessOnReady(adapter, signal)).catch(error => {
    console.error(`[watcher] ${adapter.id} resync failed:`, error);
  });
}

export function notifyHarnessActivity(id: HarnessId): boolean {
  const handle = watcherHandles.get(id);
  if (!handle?.ensureAttached) return false;
  const attached = handle.ensureAttached({ syncExisting: true });
  if (attached) {
    const targets = handle.watchedTargets();
    syncCoordinator.setHarnessWatched(id, targets.length > 0);
    if (targets.length > 0) {
      console.log(`[watcher] Watching ${targets.join(' and ')} for changes`);
    }
  }
  return attached;
}

export async function startWatcher(
  overrides?: { claudeDir?: string; codexHome?: string; antigravityDir?: string; antigravityDirs?: readonly string[] },
  options?: StartWatcherOptions,
): Promise<void> {
  if (stopping) await stopping;
  if (sweepController) return activeSweep;
  const schedulerEnabled = !options?.noImport && config.autoImportIntervalMinutes > 0;
  const importEnabled = options?.importScheduler ? options.importScheduler.isEnabled() : schedulerEnabled;
  ensureParserUpgradeRollback(getDb(), HARNESS_ADAPTERS.map(adapter => ({
    files: adapter.discoverSessionFiles({ ...overrides, excludePatterns: config.sync.excludePatterns, runtimeConfig: config }),
    parserVersion: adapter.watcherParserVersion,
    watchUpgradeActive: true,
    importFiles: adapter.discoverImportFiles({ ...overrides, excludePatterns: config.sync.excludePatterns, runtimeConfig: config }),
    importParserVersion: adapter.importParserVersion,
    importUpgradeActive: importEnabled,
  })));
  sweepController = new AbortController();
  const { signal } = sweepController;
  activeOverrides = overrides;
  activeImportScheduler = options?.importScheduler ?? (
    schedulerEnabled
      ? new ImportScheduler({
          windowMs: config.importThrottleSeconds * 1000,
          enabled: true,
          excludePatterns: config.sync.excludePatterns,
          signal,
        })
      : undefined
  );
  const antigravityAdapter = getHarnessAdapter('antigravity');
  activeAntigravityRootDirs = antigravityAdapter
    ? (antigravityAdapter.resolveRootDirs
        ? antigravityAdapter.resolveRootDirs(overrides, config)
        : [antigravityAdapter.resolveRootDir(overrides, config)])
    : [];
  activeAntigravityScheduler = options?.antigravityScheduler ?? (
    antigravityAdapter
      ? new AntigravitySyncScheduler({
          throttleMs: options?.antigravityThrottleMs ?? DEFAULT_ANTIGRAVITY_THROTTLE_MS,
          signal,
          isSweepBusy: () => Boolean(
            antigravityAdapter.isSweepBusy?.() || syncCoordinator.isHarnessSweepActive('antigravity'),
          ),
          isFileSyncing: filePath => syncCoordinator.isFileSyncing(filePath),
          markFilePending: filePath => syncCoordinator.markFilePending('antigravity', filePath),
          clearFilePending: filePath => syncCoordinator.clearFilePending('antigravity', filePath),
          syncFile: filePath => {
            if (
              activeAntigravityRootDirs.length > 1
              && !isWinningAntigravityDbPath(filePath, activeAntigravityRootDirs, {
                excludePatterns: config.sync.excludePatterns,
                sqliteReadOptions: LIVE_SQLITE_READ_OPTIONS,
              })
            ) {
              return { result: 'skipped' };
            }
            return syncWatchedFileNow(antigravityAdapter, filePath);
          },
        })
      : undefined
  );
  const db = getDb();
  const syncExecutions = () => {
    const result = syncExecutionReceipts(db, config.executionSpoolDir);
    if (result.imported || result.errors) {
      console.log(`[watcher] Execution receipts: ${result.imported} imported, ${result.errors} errors`);
    }
  };

  const loggedTargets: string[] = [];
  for (const adapter of HARNESS_ADAPTERS) {
    const rootDirs = adapter.resolveRootDirs
      ? adapter.resolveRootDirs(overrides, config)
      : [adapter.resolveRootDir(overrides, config)];
    const rootDir = rootDirs[0] ?? adapter.resolveRootDir(overrides, config);
    const handle = adapter.createWatchers({
      rootDir,
      rootDirs,
      excludePatterns: config.sync.excludePatterns,
      onFileChange: filePath => handleFileChange(adapter, filePath),
      onLateAttachSweep: () => requestHarnessSweep(adapter.id),
      isActive: () => Boolean(sweepController && !sweepController.signal.aborted),
    });
    watcherHandles.set(adapter.id, handle);
    const targets = handle.watchedTargets();
    syncCoordinator.setHarnessWatched(adapter.id, targets.length > 0);
    loggedTargets.push(...targets);
  }
  console.log(`[watcher] Watching ${loggedTargets.join(' and ')} for changes`);

  async function resync(initial: boolean): Promise<void> {
    for (const [id, handle] of watcherHandles.entries()) {
      if (handle.ensureAttached?.({ syncExisting: false })) {
        const targets = handle.watchedTargets();
        syncCoordinator.setHarnessWatched(id, targets.length > 0);
        if (targets.length > 0) {
          console.log(`[watcher] Watching ${targets.join(' and ')} for changes`);
        }
      }
    }
    // WHY: With ignoreInitial, a change before chokidar's ready event can be counted as an initial file.
    await Promise.all([...watcherHandles.values()].map(handle => handle.waitForReady(signal)));
    if (signal.aborted) return;

    syncExecutions();
    const syncOptions = {
      ...overrides,
      excludePatterns: config.sync.excludePatterns,
      runtimeConfig: config,
      signal,
    };
    if (initial) console.log('[watcher] Starting initial sync...');

    const statsById = new Map<HarnessId, SyncStats>();
    for (const adapter of HARNESS_ADAPTERS) {
      const releaseSweep = syncCoordinator.beginHarnessSweep(adapter.id);
      let stats: SyncStats;
      try {
        stats = await adapter.syncAllAsync(db, {
          ...syncOptions,
          ...sweepImportOptions(adapter, db),
        });
      } finally {
        releaseSweep();
        activeImportScheduler?.notifySweepComplete(adapter.id);
        if (adapter.id === 'antigravity') {
          activeAntigravityScheduler?.notifySweepComplete();
        }
      }
      if (signal.aborted) return;
      statsById.set(adapter.id, stats);
      if (initial) {
        if (adapter.id === 'claude') {
          console.log(
            `[watcher] Initial sync complete: ${stats.parsed} parsed, ${stats.skipped} skipped, `
            + `${stats.errors} errors (${stats.total} total files)`,
          );
        } else if (stats.total > 0) {
          console.log(
            `[watcher] ${adapter.id} sync: ${stats.parsed} parsed, ${stats.skipped} skipped, `
            + `${stats.errors} errors (${stats.total} total files)`,
          );
        }
      }
    }

    if (initial) {
      const discoveredFiles = HARNESS_ADAPTERS.flatMap(adapter => adapter.discoverSessionFiles({
        ...overrides,
        excludePatterns: config.sync.excludePatterns,
        runtimeConfig: config,
      }));
      const missingProjections = findMissingSessionProjections(db, discoveredFiles);
      if (missingProjections.length > 0) {
        console.warn(
          `[watcher] WARNING: ${missingProjections.length} cached session file(s) `
          + 'have no browsing projection. Preserve the database, then run '
          + '`amon sync sessions --source all --force` to rebuild session analytics.',
        );
      }
      return;
    }

    let parsed = 0;
    const summaryParts: string[] = [];
    for (const adapter of HARNESS_ADAPTERS) {
      const count = statsById.get(adapter.id)?.parsed ?? 0;
      parsed += count;
      summaryParts.push(`${adapter.id}=${count}`);
    }

    if (parsed > 0) {
      console.log(`[watcher] Periodic resync: ${parsed} new/updated sessions (${summaryParts.join(', ')})`);
      if (broadcaster.clientCount > 0) {
        broadcaster.broadcast('session_update', {
          type: 'resync',
          parsed,
        });
      }
    }
  }

  await trackSweep(resync(true));
  if (signal.aborted) return;
  const RESYNC_INTERVAL_MS = 15 * 60_000;
  resyncTimer = setInterval(() => {
    if (activeSweep) return;
    void trackSweep(resync(false)).catch(error => {
      console.error('[watcher] Periodic resync failed:', error);
    });
  }, RESYNC_INTERVAL_MS);
}

export function stopWatcher(): Promise<void> {
  if (stopping) return stopping;
  sweepController?.abort();
  activeImportScheduler?.stop();
  activeImportScheduler = undefined;
  activeAntigravityScheduler?.stop();
  activeAntigravityScheduler = undefined;
  const drain = activeSweep;
  const handles = [...watcherHandles.values()];
  watcherHandles.clear();
  pendingSweeps.clear();
  activeOverrides = undefined;
  activeAntigravityRootDirs = [];
  if (resyncTimer) {
    clearInterval(resyncTimer);
    resyncTimer = undefined;
  }
  for (const timeout of debounceMap.values()) {
    clearTimeout(timeout);
  }
  debounceMap.clear();
  syncCoordinator.clearAllPending();
  syncCoordinator.clearWatchedHarnesses();
  stopping = Promise.allSettled([
    drain,
    ...handles.map(handle => handle.close()),
  ]).then(([, ...closures]) => {
    const failure = closures.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  }).finally(() => {
    sweepController = undefined;
    stopping = undefined;
  });
  return stopping;
}
