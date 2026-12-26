import { flushIngestOutcomes } from './drift/ingest-outcomes.js';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { config } from './config.js';
import { closeDb, getDb } from './db/connection.js';
import { initSchema } from './db/schema.js';
import { getStatsForBroadcast, updateIdleSessions } from './db/queries.js';
import { SERVICE_WATCHDOG, startEventLoopWatchdog } from './event-loop-watchdog.js';
import { startHookSpoolDrain, stopHookSpoolDrain } from './import/hook-spool.js';
import { runningAsLaunchdService } from './util/service-context.js';
import { resetStartupStatus, updateStartupStatus } from './api/health.js';
import {
  startSessionSweepBroadcast,
  startStatsBroadcast,
  stopSessionSweepBroadcast,
  stopStatsBroadcast,
} from './api/stream.js';
import { liveBroadcaster } from './api/v2/live-stream.js';
import { broadcaster } from './sse/emitter.js';
import { createApp } from './app.js';
import { runImportAsync } from './import/index.js';
import { startProviderQuotaPolling, stopProviderQuotaPolling } from './provider-quotas/service.js';
import { startGitActivityPolling, stopGitActivityPolling } from './git/service.js';
import { acquireRuntimeOwnership } from './runtime-ownership.js';
import { startServerBuildWatch } from './build-fingerprint.js';
import { HARNESS_ADAPTERS } from './harnesses/registry.js';
import { ensureParserUpgradeRollback } from './watcher/index.js';
import { startWatcher, stopWatcher } from './watcher/service.js';
import { keepUnfinishedParserUpgradeRollback } from './watcher/rollback-keeper.js';
import {
  ensureSessionTraceSummaryBackfillChunked,
  hasPendingSessionTraceSummaryBackfill,
} from './trace-quality/summary.js';
import { recalculateEventCosts } from './pricing/recalc.js';
import { startSearchIndexMaintenance, type SearchIndexMaintenance } from './db/storage.js';
import { discoverDriftSources } from './drift/sources.js';
import { startObservationSweep, type ObservationSweep } from './drift/sweep.js';
import { advanceModelUseRollup } from './db/model-use-rollup.js';
import { coalesceRuns } from './util/coalesce-runs.js';
import { startReadPool, stopReadPool } from './analytics/read-pool.js';

export interface RuntimeOptions {
  noWatch?: boolean;
  noImport?: boolean;
  noQuotaPolling?: boolean;
}

export interface RuntimeHandle {
  url: string;
  close: () => Promise<void>;
}

export async function startAgentMonitorRuntime(options: RuntimeOptions = {}): Promise<RuntimeHandle> {
  const build = startServerBuildWatch();
  const ownership = acquireRuntimeOwnership(config.dbPath, { build });
  // WHY: launchd restarts a process that exits, but a frozen process still looks alive.
  const stopWatchdog = runningAsLaunchdService() ? startEventLoopWatchdog(SERVICE_WATCHDOG) : undefined;
  let server: Server | undefined;
  let sessionChecker: ReturnType<typeof setInterval> | undefined;
  let autoImportTimer: ReturnType<typeof setInterval> | undefined;
  let autoImportDelay: ReturnType<typeof setTimeout> | undefined;
  let autoImportController: AbortController | undefined;
  let activeAutoImport: Promise<void> | undefined;
  let searchIndexMaintenance: SearchIndexMaintenance | undefined;
  let observationSweep: ObservationSweep | undefined;
  let closing = false;
  let warmupError: string | null = null;
  let cancelWarmupYield: (() => void) | undefined;
  let warmupPromise: Promise<void> | undefined;
  let closePromise: Promise<void> | undefined;
  let rollupTimer: ReturnType<typeof setInterval> | undefined;
  resetStartupStatus(options.noWatch);

  const modelUseRollup = coalesceRuns(async () => {
    while (!closing) {
      const progress = advanceModelUseRollup(getDb());
      if (progress.reset) console.log('[analytics] rebuilding the model-use rollup');
      if (progress.done) return;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
  });
  const catchUpModelUseRollup = (): Promise<void> => (closing ? Promise.resolve() : modelUseRollup.run());

  function yieldTurn(): Promise<void> {
    if (closing) return Promise.resolve();
    return new Promise(resolve => {
      const finish = () => {
        cancelWarmupYield = undefined;
        resolve();
      };
      const pending = setImmediate(finish);
      cancelWarmupYield = () => {
        clearImmediate(pending);
        finish();
      };
    });
  }

  function autoImportAll(): void {
    if (closing || activeAutoImport) return;
    const controller = new AbortController();
    autoImportController = controller;
    activeAutoImport = runImportAsync({ source: 'all', signal: controller.signal, coordinateWithWatcher: true })
      .then(result => {
        if (closing || controller.signal.aborted) return;
        if (result.totalEventsImported > 0 || result.totalEventsRefreshed > 0 || result.totalEventsRemoved > 0) {
          console.log(`Auto-import: imported ${result.totalEventsImported}, refreshed ${result.totalEventsRefreshed} and removed ${result.totalEventsRemoved} events from ${result.totalFiles - result.skippedFiles} file(s)`);
          if (broadcaster.clientCount > 0) {
            broadcaster.broadcast('session_update', {
              type: 'auto_import',
              imported: result.totalEventsImported,
              refreshed: result.totalEventsRefreshed,
              removed: result.totalEventsRemoved,
            });
          }
        }
      })
      .catch(err => {
        if (!controller.signal.aborted) console.error('Auto-import error:', err);
      })
      .finally(() => {
        if (autoImportController === controller) autoImportController = undefined;
        activeAutoImport = undefined;
      });
  }

  function recordWarmupFailure(phase: string, error: unknown): void {
    if (closing) return;
    const reason = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
    const message = reason.replace(/\s+/g, ' ').trim().slice(0, 240) || 'Unknown error';
    warmupError ??= `${phase}: ${message}`;
    updateStartupStatus({ ready: false, error: warmupError });
    console.error(`[startup] Warmup failed: ${phase}`, error);
  }

  async function attemptWarmupPhase(phase: string, run: () => void | Promise<void>): Promise<void> {
    if (closing) return;
    try {
      await run();
    } catch (error) {
      recordWarmupFailure(phase, error);
    }
  }

  async function warmup(): Promise<void> {
    await yieldTurn();
    await attemptWarmupPhase('Cost repair', () => {
      const costs = recalculateEventCosts(getDb(), { apply: true, missingOnly: true });
      if (costs.costs_attributed > 0) {
        console.log(`[pricing] labelled the source of ${costs.costs_attributed} existing cost(s)`);
      }
      if (costs.updated > 0) {
        console.log(`[pricing] priced ${costs.updated} usage row(s) that had no cost`);
      }
    });

    await yieldTurn();
    await attemptWarmupPhase('Trace backfill', async () => {
      const db = getDb();
      const rebuilt = await ensureSessionTraceSummaryBackfillChunked({ db, shouldStop: () => closing, yieldTurn });
      if (closing) return;
      if (rebuilt > 0) {
        if (hasPendingSessionTraceSummaryBackfill(db)) {
          throw new Error('Trace summaries remain pending after backfill');
        }
        console.log(`[trace-quality] (re)built ${rebuilt} session trace summaries`);
      }
      updateStartupStatus({ trace_backfill_pending: false });
    });

    await yieldTurn();
    await attemptWarmupPhase('Stats cache', () => { getStatsForBroadcast(); });
    await attemptWarmupPhase('Model use rollup', async () => {
      await catchUpModelUseRollup();
      if (closing) return;
      rollupTimer = setInterval(() => {
        void catchUpModelUseRollup().catch(error => console.error('[analytics] model-use rollup failed:', error));
      }, 60_000);
    });
    await attemptWarmupPhase('Hook spool drain', startHookSpoolDrain);
    if (!options.noWatch) {
      await attemptWarmupPhase('Watcher sync', async () => {
        await startWatcher(undefined, { noImport: options.noImport });
        if (!closing) updateStartupStatus({ watcher_synced: true });
      });
      // WHY: Record kinds are tallied after the first sync so the two do not compete for the same files at startup.
      if (!closing) {
        observationSweep = startObservationSweep({
          db: getDb,
          discover: () => discoverDriftSources({ excludePatterns: config.sync.excludePatterns, runtimeConfig: config }),
          initialDelayMs: 2 * 60_000,
          intervalMs: 15 * 60_000,
        });
      }
    }

    await attemptWarmupPhase('Auto-import scheduling', () => {
      if (options.noImport || config.autoImportIntervalMinutes <= 0) return;
      ensureParserUpgradeRollback(getDb(), HARNESS_ADAPTERS.map(adapter => ({
        files: adapter.discoverSessionFiles({ excludePatterns: config.sync.excludePatterns, runtimeConfig: config }),
        parserVersion: adapter.watcherParserVersion,
        watchUpgradeActive: false,
        importFiles: adapter.discoverImportFiles({ excludePatterns: config.sync.excludePatterns, runtimeConfig: config }),
        importParserVersion: adapter.importParserVersion,
        importUpgradeActive: true,
      })));
      const intervalMs = config.autoImportIntervalMinutes * 60_000;
      autoImportDelay = setTimeout(autoImportAll, 5_000);
      autoImportTimer = setInterval(autoImportAll, intervalMs);
      console.log(`Auto-import: every ${config.autoImportIntervalMinutes}m`);
    });

    if (closing || warmupError !== null) return;
    const startup = updateStartupStatus({ ready: true });
    broadcaster.broadcast('startup_ready', startup);
  }

  async function close(): Promise<void> {
    if (closePromise) return closePromise;
    closing = true;
    cancelWarmupYield?.();
    resetStartupStatus();
    closePromise = (async () => {
      const errors: unknown[] = [];
      const attempt = async (operation: () => void | Promise<void>) => {
        try {
          await operation();
        } catch (error) {
          errors.push(error);
        }
      };

      stopWatchdog?.();
      stopHookSpoolDrain();
      if (sessionChecker) clearInterval(sessionChecker);
      stopSessionSweepBroadcast();
      if (autoImportTimer) clearInterval(autoImportTimer);
      if (rollupTimer) clearInterval(rollupTimer);
      if (autoImportDelay) clearTimeout(autoImportDelay);
      autoImportController?.abort();

      // WHY: EventSource reconnects automatically. Close the listener first so a client cannot
      // reconnect during shutdown.
      const serverClosePromise = server?.listening
        ? new Promise<void>((resolve, reject) => {
            server?.close(error => error ? reject(error) : resolve());
          })
        : undefined;
      // WHY: A close promise can reject before shutdown reaches its later await.
      void serverClosePromise?.catch(() => undefined);

      stopStatsBroadcast();
      broadcaster.closeAllClients();
      liveBroadcaster.closeAllClients();
      server?.closeIdleConnections();

      await attempt(stopWatcher);
      await attempt(() => activeAutoImport);
      await attempt(() => warmupPromise);
      await attempt(() => modelUseRollup.current());
      if (!options.noQuotaPolling) await attempt(stopProviderQuotaPolling);
      await attempt(stopGitActivityPolling);
      await attempt(() => searchIndexMaintenance?.stop());
      await attempt(() => observationSweep?.stop());
      if (serverClosePromise) await attempt(() => serverClosePromise);
      await attempt(stopReadPool);
      await attempt(() => flushIngestOutcomes());
      await attempt(() => closeDb());
      await attempt(() => ownership.release());

      if (errors.length > 0) {
        throw new AggregateError(errors, 'AgentMonitor runtime cleanup failed');
      }
    })();
    return closePromise;
  }

  try {
    initSchema(getDb(), {
      keepRollbackCopy: keepUnfinishedParserUpgradeRollback({ excludePatterns: config.sync.excludePatterns, runtimeConfig: config }),
    });
    startReadPool(config.readWorkers);
    const app = createApp();
    server = app.listen(config.port, config.host);
    await once(server, 'listening');

    const publicUrl = process.env.PORTLESS_URL?.replace(/\/+$/, '');
    console.log(`AgentMonitor listening on http://${config.host}:${config.port}`);
    console.log(`Dashboard: ${publicUrl ? `${publicUrl}/app/` : `http://localhost:${config.port}/app/`}`);

    startStatsBroadcast();
    if (!options.noQuotaPolling) startProviderQuotaPolling();
    startGitActivityPolling();

    startSessionSweepBroadcast();
    sessionChecker = setInterval(() => {
      updateIdleSessions(config.sessionTimeoutMinutes);
    }, 60_000);

    // WHY: Search-index merges reclaim dead entries left by deleted transcripts. Deferring them once
    // grew the index far beyond live size.
    searchIndexMaintenance = startSearchIndexMaintenance({
      db: getDb,
      initialDelayMs: 10 * 60_000,
      intervalMs: 6 * 60 * 60_000,
    });

    warmupPromise = warmup().catch(error => recordWarmupFailure('Startup coordinator', error));
    return {
      url: `http://${config.host}:${config.port}`,
      close,
    };
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        'AgentMonitor startup and cleanup failed',
        { cause: cleanupError },
      );
    }
    throw error;
  }
}

export function installRuntimeSignalHandlers(runtime: RuntimeHandle | Promise<RuntimeHandle>): void {
  const runtimeReady = Promise.resolve(runtime);
  let closing = false;
  async function shutdown() {
    if (closing) return;
    closing = true;
    console.log('\nShutting down AgentMonitor...');
    try {
      const handle = await runtimeReady;
      await handle.close();
      process.exit(0);
    } catch (error) {
      console.error('AgentMonitor shutdown failed:', error);
      process.exit(1);
    }
  }

  process.on('SIGINT', () => {
    void shutdown();
  });
  process.on('SIGTERM', () => {
    void shutdown();
  });
}
