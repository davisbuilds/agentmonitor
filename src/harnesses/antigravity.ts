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
import {
  isWinningAntigravityDbPath,
  resolveAntigravityRootDirs,
} from '../import/antigravity/roots.js';
import { readAntigravityConversationSnapshot } from '../import/antigravity/snapshot.js';
import {
  isRetryableSqliteError,
  LIVE_SQLITE_READ_OPTIONS,
  type SqliteReadRetryOptions,
} from '../import/antigravity/sqlite.js';
import {
  createAntigravitySummaryLoader,
  readAntigravityConversationSummaries,
  readAntigravitySummaryDbStamp,
  type AntigravitySummaryLoader,
} from '../import/antigravity/summary.js';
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

function resolveAntigravityRoots(overrides?: HarnessRootOverrides): string[] {
  return resolveAntigravityRootDirs(overrides?.antigravityDir, {
    antigravityDirs: overrides?.antigravityDirs,
  });
}

function resolveAntigravityRoot(overrides?: HarnessRootOverrides): string {
  return resolveAntigravityRoots(overrides)[0] ?? resolveAntigravityDir();
}

function isWithinDirectory(rootDir: string, candidatePath: string): boolean {
  const rel = path.relative(rootDir, candidatePath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function resolveAntigravityDbPath(filePath: string, conversationsDir: string): string | null {
  if (!isWithinDirectory(conversationsDir, filePath)) return null;
  if (filePath.endsWith('.db')) return filePath;
  if (filePath.endsWith('.db-wal')) return filePath.slice(0, -'-wal'.length);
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
  summaryLoader: AntigravitySummaryLoader,
  sqliteReadOptions?: SqliteReadRetryOptions,
): ImportFileResult {
  try {
    const checkOptions = { ...options, parserVersion: expectedParserVersion };
    const parserUpgrade = hasImportParserUpgrade(getImportState(filePath, db), expectedParserVersion);
    // WHY: Antigravity can write changes only to the WAL sidecar, leaving the main database's size and
    // mtime unchanged.
    const currentHash = hashAntigravityFile(filePath, {
      summaryLoader,
      retryDelaysMs: sqliteReadOptions?.retryDelaysMs,
      busyTimeoutMs: sqliteReadOptions?.busyTimeoutMs,
    });
    if (isUnchanged(filePath, currentHash, null, checkOptions, db)) return unchangedResult(filePath, 'antigravity');

    const snapshot = readAntigravityConversationSnapshot(filePath, {
      includeTranscript: false,
      includeSummary: true,
      retryDelaysMs: sqliteReadOptions?.retryDelaysMs,
      busyTimeoutMs: sqliteReadOptions?.busyTimeoutMs,
      throwOnError: true,
      summaryLoader,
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

interface SingleRootAntigravityWatchHandle {
  watchedTarget(): string | null;
  waitForReady(signal: AbortSignal): Promise<void>;
  ensureAttached(options?: { syncExisting?: boolean }): boolean;
  close(): Promise<void>;
}

function createSingleRootAntigravityWatchers(
  rootDir: string,
  ctx: HarnessWatchContext,
  emitChange: (dbPath: string) => void,
): SingleRootAntigravityWatchHandle {
  const conversationsDir = path.join(rootDir, 'conversations');
  const brainDir = path.join(rootDir, 'brain');
  const summaryDbPath = path.join(rootDir, 'conversation_summaries.db');
  const summaryWalPath = `${summaryDbPath}-wal`;
  let conversationsWatcher: FSWatcher | undefined;
  let brainWatcher: FSWatcher | undefined;
  let rootWatcher: FSWatcher | undefined;
  let summaryWatcher: FSWatcher | undefined;
  let lastSummarySignatures = new Map<string, string>();
  let lastSummaryStamp: string | null = null;
  let summaryRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let summaryRetryAttempts = 0;
  let closed = false;
  const detachedClosures = new Set<Promise<void>>();

  const readSummaryStamp = () => readAntigravitySummaryDbStamp(summaryDbPath);

  const clearSummaryRetry = () => {
    if (summaryRetryTimer) {
      clearTimeout(summaryRetryTimer);
      summaryRetryTimer = undefined;
    }
  };

  const scheduleSummaryRetry = () => {
    if (closed || !ctx.isActive() || summaryRetryTimer || summaryRetryAttempts >= 8) return;
    const delayMs = Math.min(100 * (2 ** summaryRetryAttempts), 5_000);
    summaryRetryAttempts += 1;
    summaryRetryTimer = setTimeout(() => {
      summaryRetryTimer = undefined;
      handleSummaryChange();
    }, delayMs);
  };

  const seedSummaryBaseline = () => {
    lastSummarySignatures = new Map<string, string>();
    if (!fs.existsSync(summaryDbPath)) {
      lastSummaryStamp = readSummaryStamp();
      return;
    }
    const stampBefore = readSummaryStamp();
    try {
      const summaries = readAntigravityConversationSummaries(summaryDbPath, {
        ...LIVE_SQLITE_READ_OPTIONS,
        throwOnError: true,
      });
      for (const [id, meta] of summaries) {
        lastSummarySignatures.set(id, meta.rawSignature);
      }
      lastSummaryStamp = stampBefore;
    } catch (err) {
      lastSummaryStamp = null;
      if (isRetryableSqliteError(err)) {
        scheduleSummaryRetry();
      }
    }
  };

  const handleSummaryChange = () => {
    if (closed || !ctx.isActive()) return;
    const nextStamp = readSummaryStamp();
    if (nextStamp === lastSummaryStamp) return;

    let nextSummaries: Map<string, { rawSignature: string }>;
    if (!fs.existsSync(summaryDbPath)) {
      nextSummaries = new Map();
    } else {
      try {
        nextSummaries = readAntigravityConversationSummaries(summaryDbPath, {
          ...LIVE_SQLITE_READ_OPTIONS,
          throwOnError: true,
        });
      } catch (err) {
        if (isRetryableSqliteError(err)) {
          scheduleSummaryRetry();
        }
        return;
      }
    }
    clearSummaryRetry();
    summaryRetryAttempts = 0;

    const changedIds = new Set<string>();
    for (const [id, meta] of nextSummaries) {
      if (lastSummarySignatures.get(id) !== meta.rawSignature) {
        changedIds.add(id);
      }
    }
    for (const id of lastSummarySignatures.keys()) {
      if (!nextSummaries.has(id)) {
        changedIds.add(id);
      }
    }

    const updatedSignatures = new Map<string, string>();
    for (const [id, meta] of nextSummaries) {
      updatedSignatures.set(id, meta.rawSignature);
    }
    lastSummarySignatures = updatedSignatures;
    lastSummaryStamp = nextStamp;

    for (const id of changedIds) {
      const dbPath = path.join(conversationsDir, `${id}.db`);
      if (
        !isWithinDirectory(conversationsDir, dbPath)
        || path.basename(dbPath) !== `${id}.db`
        || !fs.existsSync(dbPath)
        || shouldExcludePath(conversationsDir, dbPath, ctx.excludePatterns)
      ) {
        continue;
      }
      emitChange(dbPath);
    }
  };

  const closeDetached = (target: FSWatcher) => {
    const closure = target.close().catch(error => {
      console.error('[watcher] Antigravity root close failed:', error);
    }).finally(() => detachedClosures.delete(closure));
    detachedClosures.add(closure);
  };

  const maybeCloseRootWatcher = () => {
    if (rootWatcher && conversationsWatcher && brainWatcher) {
      const stale = rootWatcher;
      rootWatcher = undefined;
      closeDetached(stale);
    }
  };

  const attachSummaryWatcher = (): boolean => {
    if (closed || !ctx.isActive() || summaryWatcher || !fs.existsSync(rootDir)) return false;

    seedSummaryBaseline();
    // WHY: Summary updates land in conversation_summaries.db-wal on already-open descriptors,
    // which macOS directory watchers miss; shallow polling catches live summary metadata updates.
    const nextSummaryWatcher = watch(rootDir, {
      persistent: true,
      ignoreInitial: true,
      depth: 0,
      backend: 'polling',
      pollingInterval: 500,
      pollingBinaryInterval: 500,
      ignored: candidatePath => (
        candidatePath !== rootDir
        && candidatePath !== summaryDbPath
        && candidatePath !== summaryWalPath
      ),
    });
    const onSummaryFsEvent = (changedPath: string) => {
      if (changedPath === summaryDbPath || changedPath === summaryWalPath) {
        if (!summaryRetryTimer && summaryRetryAttempts >= 8) {
          summaryRetryAttempts = 0;
        }
        handleSummaryChange();
      }
    };
    nextSummaryWatcher.on('add', onSummaryFsEvent);
    nextSummaryWatcher.on('change', onSummaryFsEvent);
    nextSummaryWatcher.on('unlink', onSummaryFsEvent);
    nextSummaryWatcher.on('error', err => {
      console.error('[watcher] Antigravity summary error:', err);
    });
    summaryWatcher = nextSummaryWatcher;
    return true;
  };

  const attachBrainWatcher = (options: { emitInitial?: boolean } = {}): boolean => {
    if (closed || !ctx.isActive() || brainWatcher || !fs.existsSync(brainDir)) return false;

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
        emitChange(agrDb);
      }
    };
    nextBrainWatcher.on('add', onBrainFsEvent);
    nextBrainWatcher.on('change', onBrainFsEvent);
    nextBrainWatcher.on('error', err => {
      console.error('[watcher] Antigravity transcript error:', err);
    });
    brainWatcher = nextBrainWatcher;
    maybeCloseRootWatcher();
    return true;
  };

  const attachConversationsWatcher = (options: { syncExisting?: boolean } = {}): boolean => {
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
        emitChange(agrDb);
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
    maybeCloseRootWatcher();
    return true;
  };

  const attachRootWatcher = (): void => {
    if (closed || !ctx.isActive() || rootWatcher || !fs.existsSync(rootDir)) return;
    if (conversationsWatcher && brainWatcher) return;

    // WHY: Only watch top-level root creation so late conversations/ or brain/ setup attaches without traversing artifacts.
    const nextRootWatcher = watch(rootDir, {
      persistent: true,
      ignoreInitial: true,
      depth: 0,
      ignored: candidatePath => (
        candidatePath !== rootDir
        && candidatePath !== brainDir
        && candidatePath !== conversationsDir
      ),
    });
    nextRootWatcher.on('addDir', dirPath => {
      if (rootWatcher !== nextRootWatcher) return;
      if (dirPath === brainDir) {
        attachBrainWatcher({ emitInitial: true });
      } else if (dirPath === conversationsDir) {
        attachConversationsWatcher({ syncExisting: true });
      }
    });
    nextRootWatcher.on('error', err => {
      console.error('[watcher] Antigravity root error:', err);
    });
    rootWatcher = nextRootWatcher;
  };

  const ensureAttached = (options: { syncExisting?: boolean } = {}): boolean => {
    attachSummaryWatcher();
    attachBrainWatcher({ emitInitial: options.syncExisting });
    const attached = attachConversationsWatcher(options);
    attachRootWatcher();
    return attached;
  };

  ensureAttached({ syncExisting: false });

  return {
    watchedTarget: () => (conversationsWatcher ? conversationsDir : null),
    waitForReady: async signal => {
      await Promise.all([
        waitForChokidarReady(conversationsWatcher, signal),
        waitForChokidarReady(brainWatcher, signal),
        waitForChokidarReady(summaryWatcher, signal),
        waitForChokidarReady(rootWatcher, signal),
      ]);
    },
    ensureAttached,
    close: async () => {
      closed = true;
      clearSummaryRetry();
      const targets = [conversationsWatcher, brainWatcher, rootWatcher, summaryWatcher];
      conversationsWatcher = undefined;
      brainWatcher = undefined;
      rootWatcher = undefined;
      summaryWatcher = undefined;
      const results = await Promise.allSettled([
        ...targets.map(target => target?.close()),
        ...detachedClosures,
      ]);
      const failure = results.find(result => result.status === 'rejected');
      if (failure && failure.status === 'rejected') throw failure.reason;
    },
  };
}

function createAntigravityWatchers(ctx: HarnessWatchContext): HarnessWatcherHandle {
  const rootDirs = ctx.rootDirs && ctx.rootDirs.length > 0 ? [...new Set(ctx.rootDirs)] : [ctx.rootDir];
  let closed = false;

  const emitChange = (candidateDbPath: string) => {
    if (closed || !ctx.isActive()) return;
    if (
      rootDirs.length > 0
      && !isWinningAntigravityDbPath(candidateDbPath, rootDirs, {
        excludePatterns: ctx.excludePatterns,
        sqliteReadOptions: LIVE_SQLITE_READ_OPTIONS,
      })
    ) {
      return;
    }
    ctx.onFileChange(candidateDbPath);
  };

  const rootHandles = rootDirs.map(rootDir => createSingleRootAntigravityWatchers(rootDir, ctx, emitChange));

  return {
    watchedTargets: () => rootHandles
      .map(handle => handle.watchedTarget())
      .filter((target): target is string => target !== null),
    waitForReady: async signal => {
      await Promise.all(rootHandles.map(handle => handle.waitForReady(signal)));
    },
    ensureAttached: (options?: { syncExisting?: boolean }) => {
      let attachedAny = false;
      for (const handle of rootHandles) {
        if (handle.ensureAttached(options)) attachedAny = true;
      }
      return attachedAny;
    },
    close: async () => {
      closed = true;
      const results = await Promise.allSettled(rootHandles.map(handle => handle.close()));
      const failure = results.find(result => result.status === 'rejected');
      if (failure && failure.status === 'rejected') throw failure.reason;
    },
  };
}

export const antigravityHarnessAdapter: HarnessAdapter = {
  id: 'antigravity',
  eventAgentType: 'antigravity',
  importSource: 'antigravity',
  importParserVersion: 2,
  watcherParserVersion: 2,
  watcherImportsEvents: true,
  defaultIntegrationMode: 'antigravity-sqlite',
  defaultFidelity: 'summary',

  resolveRootDir(overrides?: HarnessRootOverrides): string {
    return resolveAntigravityRoot(overrides);
  },

  resolveRootDirs(overrides?: HarnessRootOverrides): string[] {
    return resolveAntigravityRoots(overrides);
  },

  discoverImportFiles(options: HarnessDiscoveryOptions = {}): string[] {
    return discoverAntigravityLogs(options.antigravityDir ?? options.antigravityDirs, {
      excludePatterns: options.excludePatterns,
    });
  },

  discoverSessionFiles(options: HarnessDiscoveryOptions = {}): string[] {
    return discoverAntigravitySessionFiles(options.antigravityDir ?? options.antigravityDirs, {
      excludePatterns: options.excludePatterns,
    });
  },

  importAll(db: Database.Database, options: HarnessImportOptions = {}): ImportFileResult[] {
    const files = this.discoverImportFiles(options);
    const parserVersion = options.parserVersion ?? this.importParserVersion;
    const summaryLoader = createAntigravitySummaryLoader();
    return files.map(filePath => processAntigravityFile(filePath, options, db, parserVersion, summaryLoader));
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
    const summaryLoader = createAntigravitySummaryLoader(LIVE_SQLITE_READ_OPTIONS);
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
        ? syncCoordinator.withFileSync(
            this.id,
            filePath,
            () => processAntigravityFile(filePath, options, db, parserVersion, summaryLoader, LIVE_SQLITE_READ_OPTIONS),
          )
        : processAntigravityFile(filePath, options, db, parserVersion, summaryLoader, LIVE_SQLITE_READ_OPTIONS);
      results.push(next);
    }
    return results;
  },

  syncFile(
    db: Database.Database,
    filePath: string,
    options?: {
      force?: boolean;
      parserVersion?: number;
      importParserVersion?: number;
      excludePatterns?: string[];
      sqliteReadOptions?: SqliteReadRetryOptions;
    },
  ) {
    if (!fs.existsSync(filePath)) return { result: 'skipped' };
    return syncAntigravitySessionFileDetailed(db, filePath, {
      force: options?.force,
      parserVersion: options?.parserVersion ?? this.watcherParserVersion,
      importParserVersion: options?.importParserVersion,
      excludePatterns: options?.excludePatterns,
      sqliteReadOptions: options?.sqliteReadOptions,
    });
  },

  syncAll(db: Database.Database, options: HarnessSyncOptions = {}) {
    return syncAllAntigravitySessions(db, options.antigravityDir ?? options.antigravityDirs, {
      force: options.force,
      excludePatterns: options.excludePatterns,
      parserVersion: options.parserVersion ?? this.watcherParserVersion,
      importParserVersion: options.importParserVersion,
      sqliteReadOptions: options.sqliteReadOptions,
      onOutcome: options.onOutcome,
    });
  },

  syncAllAsync(db: Database.Database, options: HarnessAsyncSyncOptions = {}) {
    return syncAllAntigravityFilesAsync(db, options.antigravityDir ?? options.antigravityDirs, {
      force: options.force,
      excludePatterns: options.excludePatterns,
      parserVersion: options.parserVersion ?? this.watcherParserVersion,
      importParserVersion: options.importParserVersion,
      sqliteReadOptions: options.sqliteReadOptions,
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
