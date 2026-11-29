import fs from 'fs';
import path from 'path';
import { COMPRESSED_ROLLOUT_SUFFIX, transcriptBaseName } from '../util/transcript-file.js';
import os from 'os';
import { watch, type FSWatcher } from 'chokidar';
import { getDb } from '../db/connection.js';
import {
  discoverCodexSessionFiles,
  discoverSessionFiles,
  findMissingSessionProjections,
  syncSessionFileDetailed,
  syncCodexSessionFileDetailed,
  syncAntigravitySessionFileDetailed,
  syncAllFilesAsync,
  syncAllCodexFilesAsync,
  syncAllAntigravityFilesAsync,
} from './index.js';
import { broadcaster } from '../sse/emitter.js';
import { liveBroadcaster } from '../api/v2/live-stream.js';
import { config } from '../config.js';
import { shouldExcludePath } from '../util/path-excludes.js';
import { syncExecutionReceipts } from '../import/executions.js';

/** A Claude transcript, or a Codex rollout, plain or as Codex compresses it once finished. */
function isWatchedTranscript(filePath: string, codexSessionsDir: string): boolean {
  return filePath.endsWith('.jsonl')
    || (filePath.startsWith(codexSessionsDir) && filePath.endsWith(COMPRESSED_ROLLOUT_SUFFIX));
}

function isWithinDirectory(rootDir: string, candidatePath: string): boolean {
  const rel = path.relative(rootDir, candidatePath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function resolveAntigravityDbPath(filePath: string, antigravityConversationsDir: string): string | null {
  if (!isWithinDirectory(antigravityConversationsDir, filePath)) return null;
  if (filePath.endsWith('.db')) return filePath;
  if (filePath.endsWith('.db-wal')) return filePath.slice(0, -'-wal'.length);
  if (filePath.endsWith('.db-shm')) return filePath.slice(0, -'-shm'.length);
  return null;
}

function shouldIgnoreAntigravityBrainPath(
  filePath: string,
  antigravityBrainDir: string,
  stats?: fs.Stats,
): boolean {
  const rel = path.relative(antigravityBrainDir, filePath);
  if (rel === '') return false;
  if (rel.startsWith('..') || path.isAbsolute(rel)) return true;
  if (shouldExcludePath(antigravityBrainDir, filePath, config.sync.excludePatterns)) return true;

  const parts = rel.split(path.sep);
  if (parts.length === 1) return Boolean(stats?.isFile());
  if (parts.length === 2) return parts[1] !== '.system_generated' || Boolean(stats?.isFile());
  if (parts.length === 3) return parts[2] !== 'logs' || Boolean(stats?.isFile());
  if (parts.length === 4) {
    return (parts[3] !== 'transcript_full.jsonl' && parts[3] !== 'transcript.jsonl')
      || Boolean(stats?.isDirectory());
  }
  return true;
}

function resolveAntigravityDbFromTranscriptPath(
  filePath: string,
  antigravityBrainDir: string,
  antigravityConversationsDir: string,
): string | null {
  const rel = path.relative(antigravityBrainDir, filePath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const parts = rel.split(path.sep);
  if (parts.length !== 4 || !parts[0] || parts[0].includes('..')) return null;
  if (parts[1] !== '.system_generated' || parts[2] !== 'logs') return null;
  if (parts[3] !== 'transcript_full.jsonl' && parts[3] !== 'transcript.jsonl') return null;
  return path.join(antigravityConversationsDir, `${parts[0]}.db`);
}

let watcher: FSWatcher | undefined;
let antigravityWatcher: FSWatcher | undefined;
let antigravityBrainWatcher: FSWatcher | undefined;
let antigravityRootWatcher: FSWatcher | undefined;
let resyncTimer: ReturnType<typeof setInterval> | undefined;
let activeAntigravityDir: string | undefined;
let activeAntigravityRootDir: string | undefined;
let activeAntigravityConversationsDir: string | undefined;
let activeAntigravityBrainDir: string | undefined;
let activeProjectsDir: string | undefined;
let activeCodexSessionsDir: string | undefined;
let sweepController: AbortController | undefined;
let activeSweep: Promise<void> | undefined;
let stopping: Promise<void> | undefined;
let pendingAntigravitySweep = false;
let codexSweepInProgress = false;

const debounceMap = new Map<string, ReturnType<typeof setTimeout>>();
const detachedWatcherClosures = new Set<Promise<void>>();
const DEBOUNCE_MS = 500;
type WatchedSource = 'claude' | 'codex' | 'antigravity';

function getClaudeDir(): string {
  return config.claudeDir;
}

function getCodexHome(): string {
  return process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex');
}

function getAntigravityDir(): string {
  return process.env.AGENTMONITOR_ANTIGRAVITY_DIR?.trim() || path.join(os.homedir(), '.gemini', 'antigravity-cli');
}

function shouldIgnoreWatchedPath(
  filePath: string,
  source: WatchedSource,
  claudeProjectsDir: string,
  codexSessionsDir: string,
  antigravityConversationsDir: string,
): boolean {
  const rootDir = source === 'codex'
    ? codexSessionsDir
    : source === 'antigravity'
      ? antigravityConversationsDir
      : claudeProjectsDir;
  return shouldExcludePath(rootDir, filePath, config.sync.excludePatterns);
}

function handleFileChange(
  filePath: string,
  source: WatchedSource,
  claudeProjectsDir: string,
  codexSessionsDir: string,
  antigravityConversationsDir: string,
): void {
  const signal = sweepController?.signal;
  if (!signal || signal.aborted) return;

  if (shouldIgnoreWatchedPath(filePath, source, claudeProjectsDir, codexSessionsDir, antigravityConversationsDir)) {
    return;
  }

  const debounceKey = `${source}:${filePath}`;
  const existing = debounceMap.get(debounceKey);
  if (existing) clearTimeout(existing);

  const sync = () => {
    debounceMap.delete(debounceKey);
    if (signal.aborted) return;

    // WHY: Live Codex events resolve against fresh ancestry after the sweep's fixed inventory.
    if (source === 'codex' && codexSweepInProgress) {
      debounceMap.set(debounceKey, setTimeout(sync, DEBOUNCE_MS));
      return;
    }

    if (source === 'antigravity' && !fs.existsSync(filePath)) return;

    const db = getDb();
    const outcome = source === 'codex'
      ? syncCodexSessionFileDetailed(db, filePath)
      : source === 'antigravity'
        ? syncAntigravitySessionFileDetailed(db, filePath)
        : syncSessionFileDetailed(db, filePath);

    if (outcome.result === 'parsed') {
      const sessionId = source === 'antigravity'
        ? path.basename(filePath, '.db')
        : transcriptBaseName(filePath);
      const integrationMode = outcome.integration_mode ?? (
        source === 'codex'
          ? 'codex-jsonl'
          : source === 'antigravity'
            ? 'antigravity-sqlite'
            : 'claude-jsonl'
      );
      const fidelity = outcome.fidelity ?? (source === 'claude' ? 'full' : 'summary');
      console.log(`[watcher] Parsed ${source} session: ${sessionId}`);
      if (outcome.live) {
        liveBroadcaster.broadcast('session_presence', {
          session_id: sessionId,
          live_status: outcome.live.live_status,
          integration_mode: integrationMode,
          fidelity,
          last_item_at: outcome.live.last_item_at,
        });
        liveBroadcaster.broadcast('turn_update', {
          session_id: sessionId,
          inserted_turns: outcome.live.inserted_turns,
          reset: outcome.live.reset,
        });
        liveBroadcaster.broadcast('item_delta', {
          session_id: sessionId,
          inserted_items: outcome.live.inserted_items,
          last_item_at: outcome.live.last_item_at,
        });
      }

      if (broadcaster.clientCount > 0) {
        if (outcome.sessionStatus === 'active' && outcome.ingestedEvents?.length) {
          for (const eventRow of outcome.ingestedEvents) {
            broadcaster.broadcast('event', eventRow as unknown as Record<string, unknown>);
          }
        }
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
  };
  debounceMap.set(debounceKey, setTimeout(sync, DEBOUNCE_MS));
}

function waitForWatcherReady(target: FSWatcher | undefined, signal: AbortSignal): Promise<void> | undefined {
  if (!target || target.readyEmitted || signal.aborted) return;
  return new Promise(resolve => {
    const finish = () => {
      target.off('ready', finish);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    target.once('ready', finish);
    signal.addEventListener('abort', finish, { once: true });
  });
}

function trackSweep(sweep: Promise<void>): Promise<void> {
  activeSweep = sweep.finally(() => {
    activeSweep = undefined;
    if (pendingAntigravitySweep) {
      pendingAntigravitySweep = false;
      requestAntigravitySweep();
    }
  });
  return activeSweep;
}

async function syncAntigravityOnReady(signal: AbortSignal): Promise<void> {
  const synced = await syncAllAntigravityFilesAsync(getDb(), activeAntigravityDir, {
    excludePatterns: config.sync.excludePatterns, signal,
  });
  if (!signal.aborted && synced.parsed > 0 && broadcaster.clientCount > 0) {
    broadcaster.broadcast('session_update', { type: 'resync', parsed: synced.parsed });
  }
}

function requestAntigravitySweep(): void {
  const signal = sweepController?.signal;
  if (!signal || signal.aborted) return;
  if (activeSweep) {
    pendingAntigravitySweep = true;
    return;
  }
  void trackSweep(syncAntigravityOnReady(signal)).catch(error => {
    console.error('[watcher] Antigravity resync failed:', error);
  });
}

function closeDetachedWatcher(target: FSWatcher): void {
  const closed = target.close().catch(error => {
    console.error('[watcher] Antigravity root close failed:', error);
  }).finally(() => detachedWatcherClosures.delete(closed));
  detachedWatcherClosures.add(closed);
}

function attachAntigravityBrainWatcher(options: { emitInitial?: boolean } = {}): boolean {
  if (
    !watcher
    || antigravityBrainWatcher
    || !activeAntigravityBrainDir
    || !activeAntigravityConversationsDir
    || !activeProjectsDir
    || !activeCodexSessionsDir
  ) {
    return false;
  }

  const antigravityBrainDir = activeAntigravityBrainDir;
  const antigravityConversationsDir = activeAntigravityConversationsDir;
  const antigravityRootDir = activeAntigravityRootDir;
  const projectsDir = activeProjectsDir;
  const codexSessionsDir = activeCodexSessionsDir;

  if (!fs.existsSync(antigravityBrainDir)) {
    if (antigravityRootDir && !antigravityRootWatcher && fs.existsSync(antigravityRootDir)) {
      // WHY: Only watch top-level root creation so late brain/ setup attaches without traversing artifacts.
      const nextRootWatcher = watch(antigravityRootDir, {
        persistent: true,
        ignoreInitial: true,
        depth: 0,
        ignored: (candidatePath) => candidatePath !== antigravityRootDir && candidatePath !== antigravityBrainDir,
      });
      nextRootWatcher.on('addDir', (dirPath) => {
        if (dirPath !== antigravityBrainDir || antigravityRootWatcher !== nextRootWatcher) return;
        antigravityRootWatcher = undefined;
        closeDetachedWatcher(nextRootWatcher);
        attachAntigravityBrainWatcher({ emitInitial: true });
      });
      nextRootWatcher.on('error', (err) => {
        console.error('[watcher] Antigravity root error:', err);
      });
      antigravityRootWatcher = nextRootWatcher;
    }
    return false;
  }

  if (antigravityRootWatcher) {
    const staleRootWatcher = antigravityRootWatcher;
    antigravityRootWatcher = undefined;
    closeDetachedWatcher(staleRootWatcher);
  }

  const nextBrainWatcher = watch(antigravityBrainDir, {
    persistent: true,
    ignoreInitial: !options.emitInitial,
    ignored: (filePath, stats) => shouldIgnoreAntigravityBrainPath(filePath, antigravityBrainDir, stats),
    awaitWriteFinish: {
      stabilityThreshold: 200,
      pollInterval: 100,
    },
  });
  const onBrainFsEvent = (filePath: string) => {
    const agrDb = resolveAntigravityDbFromTranscriptPath(filePath, antigravityBrainDir, antigravityConversationsDir);
    if (agrDb) {
      handleFileChange(agrDb, 'antigravity', projectsDir, codexSessionsDir, antigravityConversationsDir);
    }
  };
  nextBrainWatcher.on('add', onBrainFsEvent);
  nextBrainWatcher.on('change', onBrainFsEvent);
  nextBrainWatcher.on('error', (err) => {
    console.error('[watcher] Antigravity transcript error:', err);
  });
  antigravityBrainWatcher = nextBrainWatcher;
  return true;
}

function ensureAntigravityWatcher(options: { syncExisting?: boolean } = {}): boolean {
  attachAntigravityBrainWatcher({ emitInitial: options.syncExisting });

  if (
    !watcher
    || antigravityWatcher
    || !activeAntigravityConversationsDir
    || !activeProjectsDir
    || !activeCodexSessionsDir
  ) {
    return false;
  }
  const antigravityConversationsDir = activeAntigravityConversationsDir;
  if (!fs.existsSync(antigravityConversationsDir)) {
    return false;
  }
  const projectsDir = activeProjectsDir;
  const codexSessionsDir = activeCodexSessionsDir;

  // WHY: SQLite writes WAL frames to already-open .db-wal descriptors without closing them,
  // which macOS directory watchers miss; stat polling catches live Antigravity WAL writes.
  const nextWatcher = watch(antigravityConversationsDir, {
    persistent: true,
    ignoreInitial: true,
    backend: 'polling',
    pollingInterval: 500,
    pollingBinaryInterval: 500,
    ignored: (filePath, stats) => {
      if (!stats?.isFile()) return false;
      const agrDb = resolveAntigravityDbPath(filePath, antigravityConversationsDir);
      return !agrDb || shouldExcludePath(antigravityConversationsDir, filePath, config.sync.excludePatterns);
    },
  });
  const onAntigravityFsEvent = (filePath: string) => {
    const agrDb = resolveAntigravityDbPath(filePath, antigravityConversationsDir);
    if (agrDb) {
      handleFileChange(agrDb, 'antigravity', projectsDir, codexSessionsDir, antigravityConversationsDir);
    }
  };
  nextWatcher.on('add', onAntigravityFsEvent);
  nextWatcher.on('change', onAntigravityFsEvent);
  nextWatcher.on('error', (err) => {
    console.error('[watcher] Antigravity error:', err);
  });
  if (options.syncExisting) {
    nextWatcher.once('ready', () => {
      // WHY: Files created while polling initializes can be treated as initial under
      // ignoreInitial: true; sweep once on ready to close that startup window.
      if (antigravityWatcher !== nextWatcher) return;
      requestAntigravitySweep();
    });
  }
  antigravityWatcher = nextWatcher;
  return true;
}

export function notifyAntigravityActivity(): boolean {
  const attached = ensureAntigravityWatcher({ syncExisting: true });
  if (attached && activeAntigravityConversationsDir) {
    console.log(`[watcher] Watching ${activeAntigravityConversationsDir} for changes`);
  }
  return attached;
}

export async function startWatcher(overrides?: { claudeDir?: string; codexHome?: string; antigravityDir?: string }): Promise<void> {
  if (stopping) await stopping;
  if (sweepController) return activeSweep;
  sweepController = new AbortController();
  const { signal } = sweepController;
  const claudeDir = overrides?.claudeDir ?? getClaudeDir();
  const projectsDir = path.join(claudeDir, 'projects');
  const codexHome = overrides?.codexHome ?? getCodexHome();
  const codexSessionsDir = path.join(codexHome, 'sessions');
  const antigravityDir = overrides?.antigravityDir ?? getAntigravityDir();
  const antigravityConversationsDir = path.join(antigravityDir, 'conversations');
  const antigravityBrainDir = path.join(antigravityDir, 'brain');
  activeAntigravityDir = overrides?.antigravityDir;
  activeAntigravityRootDir = antigravityDir;
  activeAntigravityConversationsDir = antigravityConversationsDir;
  activeAntigravityBrainDir = antigravityBrainDir;
  activeProjectsDir = projectsDir;
  activeCodexSessionsDir = codexSessionsDir;
  const db = getDb();
  const syncExecutions = () => {
    const result = syncExecutionReceipts(db, config.executionSpoolDir);
    if (result.imported || result.errors) {
      console.log(`[watcher] Execution receipts: ${result.imported} imported, ${result.errors} errors`);
    }
  };

  const watchTargets = [projectsDir, codexSessionsDir];

  // WHY: Chokidar removed glob support in v4, so watching glob expressions can silently miss every
  // event.
  watcher = watch(watchTargets, {
    persistent: true,
    ignoreInitial: true,
    ignored: (filePath, stats) => {
      // WHY: Rejecting directories by file extension would prevent chokidar from reaching their
      // descendants.
      if (!stats?.isFile()) return false;
      return (
        !isWatchedTranscript(filePath, codexSessionsDir)
        || shouldExcludePath(projectsDir, filePath, config.sync.excludePatterns)
        || shouldExcludePath(codexSessionsDir, filePath, config.sync.excludePatterns)
      );
    },
    awaitWriteFinish: {
      stabilityThreshold: 300,
      pollInterval: 100,
    },
  });

  const onFsEvent = (filePath: string) => {
    if (!isWatchedTranscript(filePath, codexSessionsDir)) return;
    const source = filePath.startsWith(codexSessionsDir) ? 'codex' : 'claude';
    handleFileChange(filePath, source, projectsDir, codexSessionsDir, antigravityConversationsDir);
  };
  watcher.on('add', onFsEvent);
  watcher.on('change', onFsEvent);

  watcher.on('error', (err) => {
    console.error('[watcher] Error:', err);
  });

  const watchAntigravity = ensureAntigravityWatcher({ syncExisting: false });
  const loggedTargets = watchAntigravity ? [...watchTargets, antigravityConversationsDir] : watchTargets;
  console.log(`[watcher] Watching ${loggedTargets.join(' and ')} for changes`);

  async function resync(initial: boolean): Promise<void> {
    if (ensureAntigravityWatcher({ syncExisting: false })) {
      console.log(`[watcher] Watching ${antigravityConversationsDir} for changes`);
    }
    // WHY: With ignoreInitial, a change before chokidar's ready event can be counted as an initial file.
    await Promise.all([
      waitForWatcherReady(watcher, signal),
      waitForWatcherReady(antigravityWatcher, signal),
      waitForWatcherReady(antigravityBrainWatcher, signal),
    ]);
    if (signal.aborted) return;

    syncExecutions();
    const options = { excludePatterns: config.sync.excludePatterns, signal };
    if (initial) console.log('[watcher] Starting initial sync...');
    const claudeStats = await syncAllFilesAsync(db, claudeDir, options);
    if (signal.aborted) return;
    if (initial) {
      console.log(`[watcher] Initial sync complete: ${claudeStats.parsed} parsed, ${claudeStats.skipped} skipped, ${claudeStats.errors} errors (${claudeStats.total} total files)`);
    }

    codexSweepInProgress = true;
    const codexStats = await syncAllCodexFilesAsync(db, codexHome, options).finally(() => { codexSweepInProgress = false; });
    if (signal.aborted) return;

    if (initial) {
      if (codexStats.total > 0) {
        console.log(`[watcher] Codex sync: ${codexStats.parsed} parsed, ${codexStats.skipped} skipped, ${codexStats.errors} errors (${codexStats.total} total files)`);
      }
      const missingProjections = findMissingSessionProjections(db, [
        ...discoverSessionFiles(claudeDir, options),
        ...discoverCodexSessionFiles(codexHome, options),
      ]);
      if (missingProjections.length > 0) {
        console.warn(
          `[watcher] WARNING: ${missingProjections.length} cached Claude/Codex session file(s) `
          + 'have no browsing projection. Preserve the database, then run '
          + '`amon sync sessions --source all --force` to rebuild session analytics.',
        );
      }
    }

    const antigravityStats = await syncAllAntigravityFilesAsync(db, overrides?.antigravityDir, options);
    if (signal.aborted) return;
    if (initial) {
      if (antigravityStats.total > 0) {
        console.log(`[watcher] Antigravity sync: ${antigravityStats.parsed} parsed, ${antigravityStats.skipped} skipped, ${antigravityStats.errors} errors (${antigravityStats.total} total files)`);
      }
      return;
    }

    const parsed = claudeStats.parsed + codexStats.parsed + antigravityStats.parsed;

    if (parsed > 0) {
      console.log(
        `[watcher] Periodic resync: ${parsed} new/updated sessions `
        + `(claude=${claudeStats.parsed}, codex=${codexStats.parsed}, antigravity=${antigravityStats.parsed})`,
      );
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
  const drain = activeSweep;
  const watchers = [watcher, antigravityWatcher, antigravityBrainWatcher, antigravityRootWatcher];
  watcher = undefined;
  antigravityWatcher = undefined;
  antigravityBrainWatcher = undefined;
  antigravityRootWatcher = undefined;
  activeAntigravityDir = undefined;
  activeAntigravityRootDir = undefined;
  activeAntigravityConversationsDir = undefined;
  activeAntigravityBrainDir = undefined;
  activeProjectsDir = undefined;
  activeCodexSessionsDir = undefined;
  pendingAntigravitySweep = false;
  if (resyncTimer) {
    clearInterval(resyncTimer);
    resyncTimer = undefined;
  }
  for (const timeout of debounceMap.values()) {
    clearTimeout(timeout);
  }
  debounceMap.clear();
  stopping = Promise.allSettled([
    drain,
    ...watchers.map(target => target?.close()),
    ...detachedWatcherClosures,
  ]).then(([, ...closures]) => {
    const failure = closures.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  }).finally(() => {
    sweepController = undefined;
    stopping = undefined;
  });
  return stopping;
}
