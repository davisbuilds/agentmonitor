import fs from 'node:fs';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type Database from 'better-sqlite3';
import { watch, type FSWatcher } from 'chokidar';
import {
  discoverAntigravityLogs,
  hashFile as hashAntigravityFile,
  ingestAntigravitySnapshot,
} from '../import/antigravity.js';
import { resolveAntigravityDir } from '../history-roots.js';
import { readAntigravityConversationSnapshot } from '../import/antigravity/snapshot.js';
import {
  getImportState,
  hasImportParserUpgrade,
  isUnchanged,
  unchangedResult,
  type ImportFileResult,
} from '../import/shared.js';
import { shouldExcludePath } from '../util/path-excludes.js';
import {
  discoverAntigravitySessionFiles,
  syncAllAntigravityFilesAsync,
  syncAllAntigravitySessions,
  syncAntigravitySessionFileDetailed,
} from '../watcher/index.js';
import { syncCoordinator } from '../watcher/sync-coordinator.js';
import type {
  HarnessAdapter,
  HarnessAsyncImportOptions,
  HarnessAsyncSyncOptions,
  HarnessDiscoveryOptions,
  HarnessImportOptions,
  HarnessRootOverrides,
  HarnessSyncOptions,
  HarnessWatchContext,
  HarnessWatcherHandle,
} from './types.js';
import { waitForChokidarReady } from './watch-helpers.js';

function resolveAntigravityRoot(overrides?: HarnessRootOverrides): string {
  return overrides?.antigravityDir ?? resolveAntigravityDir();
}

function isWithinDirectory(rootDir: string, candidatePath: string): boolean {
  const rel = path.relative(rootDir, candidatePath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function resolveAntigravityDbPath(filePath: string, conversationsDir: string): string | null {
  if (!isWithinDirectory(conversationsDir, filePath)) return null;
  if (filePath.endsWith('.db')) return filePath;
  if (filePath.endsWith('.db-wal')) return filePath.slice(0, -'-wal'.length);
  if (filePath.endsWith('.db-shm')) return filePath.slice(0, -'-shm'.length);
  return null;
}

function shouldIgnoreAntigravityBrainPath(
  filePath: string,
  brainDir: string,
  excludePatterns: string[],
  stats?: fs.Stats,
): boolean {
  const rel = path.relative(brainDir, filePath);
  if (rel === '') return false;
  if (rel.startsWith('..') || path.isAbsolute(rel)) return true;
  if (shouldExcludePath(brainDir, filePath, excludePatterns)) return true;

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
  brainDir: string,
  conversationsDir: string,
): string | null {
  const rel = path.relative(brainDir, filePath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const parts = rel.split(path.sep);
  if (parts.length !== 4 || !parts[0] || parts[0].includes('..')) return null;
  if (parts[1] !== '.system_generated' || parts[2] !== 'logs') return null;
  if (parts[3] !== 'transcript_full.jsonl' && parts[3] !== 'transcript.jsonl') return null;
  return path.join(conversationsDir, `${parts[0]}.db`);
}

function processAntigravityFile(
  filePath: string,
  options: HarnessImportOptions,
  db: Database.Database,
  expectedParserVersion: number,
): ImportFileResult {
  try {
    const checkOptions = { ...options, parserVersion: expectedParserVersion };
    const parserUpgrade = hasImportParserUpgrade(getImportState(filePath, db), expectedParserVersion);
    // WHY: Antigravity can write changes only to the WAL sidecar, leaving the main database's size and
    // mtime unchanged.
    const currentHash = hashAntigravityFile(filePath);
    if (isUnchanged(filePath, currentHash, null, checkOptions, db)) return unchangedResult(filePath, 'antigravity');

    const snapshot = readAntigravityConversationSnapshot(filePath, {
      includeTranscript: false,
      includeSummary: true,
      throwOnError: true,
    });
    const isDateScoped = options.from !== undefined || options.to !== undefined;
    const result = ingestAntigravitySnapshot(db, snapshot, {
      from: options.from,
      to: options.to,
      dryRun: options.dryRun,
      importStateHash: !options.dryRun && !isDateScoped ? currentHash : undefined,
      parserVersion: expectedParserVersion,
    });

    return {
      path: filePath,
      source: 'antigravity',
      eventsFound: result.eventsFound,
      eventsImported: result.eventsImported,
      eventsRefreshed: result.eventsRefreshed,
      eventsRemoved: result.eventsRemoved,
      skippedDuplicate: result.duplicates,
      skippedUnchanged: false,
      parserUpgrade,
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ...unchangedResult(filePath, 'antigravity'),
      skippedUnchanged: false,
      error: detail,
    };
  }
}

function createAntigravityWatchers(ctx: HarnessWatchContext): HarnessWatcherHandle {
  const rootDir = ctx.rootDir;
  const conversationsDir = path.join(rootDir, 'conversations');
  const brainDir = path.join(rootDir, 'brain');
  let conversationsWatcher: FSWatcher | undefined;
  let brainWatcher: FSWatcher | undefined;
  let rootWatcher: FSWatcher | undefined;
  let closed = false;
  const detachedClosures = new Set<Promise<void>>();

  const closeDetached = (target: FSWatcher) => {
    const closure = target.close().catch(error => {
      console.error('[watcher] Antigravity root close failed:', error);
    }).finally(() => detachedClosures.delete(closure));
    detachedClosures.add(closure);
  };

  const attachBrainWatcher = (options: { emitInitial?: boolean } = {}): boolean => {
    if (closed || !ctx.isActive() || brainWatcher) return false;

    if (!fs.existsSync(brainDir)) {
      if (!rootWatcher && fs.existsSync(rootDir)) {
        // WHY: Only watch top-level root creation so late brain/ setup attaches without traversing artifacts.
        const nextRootWatcher = watch(rootDir, {
          persistent: true,
          ignoreInitial: true,
          depth: 0,
          ignored: candidatePath => candidatePath !== rootDir && candidatePath !== brainDir,
        });
        nextRootWatcher.on('addDir', dirPath => {
          if (dirPath !== brainDir || rootWatcher !== nextRootWatcher) return;
          rootWatcher = undefined;
          closeDetached(nextRootWatcher);
          attachBrainWatcher({ emitInitial: true });
        });
        nextRootWatcher.on('error', err => {
          console.error('[watcher] Antigravity root error:', err);
        });
        rootWatcher = nextRootWatcher;
      }
      return false;
    }

    if (rootWatcher) {
      const stale = rootWatcher;
      rootWatcher = undefined;
      closeDetached(stale);
    }

    const nextBrainWatcher = watch(brainDir, {
      persistent: true,
      ignoreInitial: !options.emitInitial,
      ignored: (filePath, stats) => shouldIgnoreAntigravityBrainPath(filePath, brainDir, ctx.excludePatterns, stats),
      awaitWriteFinish: {
        stabilityThreshold: 200,
        pollInterval: 100,
      },
    });
    const onBrainFsEvent = (filePath: string) => {
      const agrDb = resolveAntigravityDbFromTranscriptPath(filePath, brainDir, conversationsDir);
      if (agrDb && !shouldExcludePath(conversationsDir, agrDb, ctx.excludePatterns)) {
        ctx.onFileChange(agrDb);
      }
    };
    nextBrainWatcher.on('add', onBrainFsEvent);
    nextBrainWatcher.on('change', onBrainFsEvent);
    nextBrainWatcher.on('error', err => {
      console.error('[watcher] Antigravity transcript error:', err);
    });
    brainWatcher = nextBrainWatcher;
    return true;
  };

  const ensureAttached = (options: { syncExisting?: boolean } = {}): boolean => {
    attachBrainWatcher({ emitInitial: options.syncExisting });

    if (closed || !ctx.isActive() || conversationsWatcher || !fs.existsSync(conversationsDir)) {
      return false;
    }

    // WHY: SQLite writes WAL frames to already-open .db-wal descriptors without closing them,
    // which macOS directory watchers miss; stat polling catches live Antigravity WAL writes.
    const nextWatcher = watch(conversationsDir, {
      persistent: true,
      ignoreInitial: true,
      backend: 'polling',
      pollingInterval: 500,
      pollingBinaryInterval: 500,
      ignored: (filePath, stats) => {
        if (!stats?.isFile()) return false;
        const agrDb = resolveAntigravityDbPath(filePath, conversationsDir);
        return !agrDb || shouldExcludePath(conversationsDir, filePath, ctx.excludePatterns);
      },
    });
    const onFsEvent = (filePath: string) => {
      const agrDb = resolveAntigravityDbPath(filePath, conversationsDir);
      if (agrDb && !shouldExcludePath(conversationsDir, agrDb, ctx.excludePatterns)) {
        ctx.onFileChange(agrDb);
      }
    };
    nextWatcher.on('add', onFsEvent);
    nextWatcher.on('change', onFsEvent);
    nextWatcher.on('error', err => {
      console.error('[watcher] Antigravity error:', err);
    });
    if (options.syncExisting) {
      nextWatcher.once('ready', () => {
        // WHY: Files created while polling initializes can be treated as initial under
        // ignoreInitial: true; sweep once on ready to close that startup window.
        if (conversationsWatcher !== nextWatcher || closed) return;
        ctx.onLateAttachSweep?.();
      });
    }
    conversationsWatcher = nextWatcher;
    return true;
  };

  ensureAttached({ syncExisting: false });

  return {
    watchedTargets: () => (conversationsWatcher ? [conversationsDir] : []),
    waitForReady: async signal => {
      await Promise.all([
        waitForChokidarReady(conversationsWatcher, signal),
        waitForChokidarReady(brainWatcher, signal),
      ]);
    },
    ensureAttached,
    close: async () => {
      closed = true;
      const targets = [conversationsWatcher, brainWatcher, rootWatcher];
      conversationsWatcher = undefined;
      brainWatcher = undefined;
      rootWatcher = undefined;
      const results = await Promise.allSettled([
        ...targets.map(target => target?.close()),
        ...detachedClosures,
      ]);
      const failure = results.find(result => result.status === 'rejected');
      if (failure && failure.status === 'rejected') throw failure.reason;
    },
  };
}

export const antigravityHarnessAdapter: HarnessAdapter = {
  id: 'antigravity',
  eventAgentType: 'antigravity',
  importSource: 'antigravity',
  importParserVersion: 1,
  watcherParserVersion: 2,
  watcherImportsEvents: true,
  defaultIntegrationMode: 'antigravity-sqlite',
  defaultFidelity: 'summary',

  resolveRootDir(overrides?: HarnessRootOverrides): string {
    return resolveAntigravityRoot(overrides);
  },

  discoverImportFiles(options: HarnessDiscoveryOptions = {}): string[] {
    return discoverAntigravityLogs(options.antigravityDir, {
      excludePatterns: options.excludePatterns,
    });
  },

  discoverSessionFiles(options: HarnessDiscoveryOptions = {}): string[] {
    return discoverAntigravitySessionFiles(options.antigravityDir, {
      excludePatterns: options.excludePatterns,
    });
  },

  importAll(db: Database.Database, options: HarnessImportOptions = {}): ImportFileResult[] {
    const files = this.discoverImportFiles(options);
    const parserVersion = options.parserVersion ?? this.importParserVersion;
    return files.map(filePath => processAntigravityFile(filePath, options, db, parserVersion));
  },

  async importAllAsync(db: Database.Database, options: HarnessAsyncImportOptions = {}): Promise<ImportFileResult[]> {
    const signal = options.signal;
    if (signal?.aborted) return [];
    // WHY: Antigravity's live watcher already reads each snapshot once and ingests both events and
    // browsing state, so auto-import skips it while watched to avoid duplicate SQLite reads.
    if (options.coordinateWithWatcher && syncCoordinator.isHarnessWatched(this.id)) {
      return [];
    }
    const files = this.discoverImportFiles(options);
    const parserVersion = options.parserVersion ?? this.importParserVersion;
    const results: ImportFileResult[] = [];
    for (const [index, filePath] of files.entries()) {
      if (index > 0 && !signal?.aborted) {
        try {
          await nextTurn(undefined, { signal });
        } catch (error) {
          if (!signal?.aborted) throw error;
        }
      }
      if (signal?.aborted) break;
      if (options.coordinateWithWatcher && syncCoordinator.isFileBusyForImport(this.id, filePath)) {
        results.push(unchangedResult(filePath, 'antigravity'));
        continue;
      }
      const next = options.coordinateWithWatcher
        ? syncCoordinator.withFileSync(this.id, filePath, () => processAntigravityFile(filePath, options, db, parserVersion))
        : processAntigravityFile(filePath, options, db, parserVersion);
      results.push(next);
    }
    return results;
  },

  syncFile(
    db: Database.Database,
    filePath: string,
    options?: { force?: boolean; parserVersion?: number; importParserVersion?: number; excludePatterns?: string[] },
  ) {
    if (!fs.existsSync(filePath)) return { result: 'skipped' };
    return syncAntigravitySessionFileDetailed(db, filePath, {
      force: options?.force,
      parserVersion: options?.parserVersion ?? this.watcherParserVersion,
      importParserVersion: options?.importParserVersion,
      excludePatterns: options?.excludePatterns,
    });
  },

  syncAll(db: Database.Database, options: HarnessSyncOptions = {}) {
    return syncAllAntigravitySessions(db, options.antigravityDir, {
      force: options.force,
      excludePatterns: options.excludePatterns,
      parserVersion: options.parserVersion ?? this.watcherParserVersion,
      importParserVersion: options.importParserVersion,
      onOutcome: options.onOutcome,
    });
  },

  syncAllAsync(db: Database.Database, options: HarnessAsyncSyncOptions = {}) {
    return syncAllAntigravityFilesAsync(db, options.antigravityDir, {
      force: options.force,
      excludePatterns: options.excludePatterns,
      parserVersion: options.parserVersion ?? this.watcherParserVersion,
      importParserVersion: options.importParserVersion,
      onOutcome: options.onOutcome,
      signal: options.signal,
    });
  },

  createWatchers(ctx: HarnessWatchContext): HarnessWatcherHandle {
    return createAntigravityWatchers(ctx);
  },

  sessionIdFromFilePath(filePath: string): string {
    return path.basename(filePath, '.db');
  },
};
