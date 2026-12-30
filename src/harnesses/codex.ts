import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type Database from 'better-sqlite3';
import {
  deleteImportedCodexRows,
  eventIdExists,
  listImportedCodexRows,
  updateImportedCodexRow,
  type EventRow,
  type ImportedCodexRow,
} from '../db/queries.js';
import type { ParsedImportEvent } from '../import/claude-code.js';
import { discoverCodexLogs } from '../import/codex.js';
import {
  findClaimableGuardianPlaceholder,
  isCounterUsageRow,
  isRequestUsageRow,
  reconciledEvent,
} from '../import/codex-reconcile.js';
import { maintainSessionTraceSummary } from '../trace-quality/summary.js';
import {
  CODEX_LINEAGE_VERSION,
  readCodexRollout,
  reconcileCodexRollout,
  type CodexRolloutRead,
} from '../import/codex-rollout.js';
import { codexInventoryForImport, isCodexImportPaginated, parseCodexSessionRollouts } from '../import/codex-session.js';
import {
  diskStamp,
  getImportState,
  hasImportParserUpgrade,
  importEvents,
  isUnchanged,
  isUnchangedOnDisk,
  recordImportState,
  skipIfMissing,
  unchangedResult,
  type ImportFileResult,
} from '../import/shared.js';
import { syncCodexSummaryLiveEvent } from '../live/codex-adapter.js';
import {
  codexRolloutDependencyStamp,
  createCodexRolloutInventory,
  createCodexRolloutInventoryAsync,
  type CodexRolloutInventory,
} from '../util/codex-rollout-history.js';
import { COMPRESSED_ROLLOUT_SUFFIX } from '../util/transcript-file.js';
import { decodeCodexSessionId } from '../parser/shared-decoders.js';
import {
  discoverCodexSessionFiles,
  syncAllCodexFiles,
  syncAllCodexFilesAsync,
  syncCodexSessionFileDetailed,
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
import { createJsonlDirectoryWatcher } from './watch-helpers.js';

let codexSweepInProgress = false;

function resolveCodexRoot(overrides?: HarnessRootOverrides): string {
  return overrides?.codexHome ?? overrides?.codexDir ?? process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex');
}

function normalizeReadCache(
  readCache?: ReadonlyMap<string, CodexRolloutRead>,
): Map<string, CodexRolloutRead> | undefined {
  if (!readCache) return undefined;
  const normalized = new Map<string, CodexRolloutRead>();
  for (const [key, value] of readCache) {
    normalized.set(path.resolve(key), value);
  }
  return normalized;
}

function legacyCodexResponseEventId(event: ParsedImportEvent): string | null {
  if (event.event_type !== 'llm_response') return null;
  const responseId = (event.metadata as Record<string, unknown> | undefined)?._response_id;
  if (typeof responseId !== 'string' || responseId === '') return null;
  return `import-cdx-${crypto.createHash('sha256').update(`codex:${event.session_id}:response:${responseId}`).digest('hex').slice(0, 32)}`;
}

function migrateAppendCodexEvents(
  events: ParsedImportEvent[],
  stored: readonly ImportedCodexRow[],
  dryRun: boolean,
  db: Database.Database,
): { remaining: ParsedImportEvent[]; refreshed: number; duplicates: number } {
  const storedById = new Map(stored.map(row => [row.event_id, row]));
  const storedBySourceRef = new Map<string, ImportedCodexRow>();
  for (const row of stored) {
    if (row.source_ref) storedBySourceRef.set(row.source_ref, row);
  }
  const claimed = new Set<number>();
  const remaining: ParsedImportEvent[] = [];
  const refreshedSessions = new Set<string>();
  let refreshed = 0;
  let duplicates = 0;

  const applyStep = () => {
    for (const event of events) {
      if (!event.event_id || storedById.has(event.event_id)) {
        remaining.push(event);
        continue;
      }
      let hit: ImportedCodexRow | undefined;
      if (event.source_ref) {
        const candidate = storedBySourceRef.get(event.source_ref);
        if (
          candidate
          && !claimed.has(candidate.id)
          && candidate.event_type === event.event_type
          && (event.event_type !== 'tool_use' || candidate.tool_name === (event.tool_name ?? null))
        ) {
          hit = candidate;
        }
      }
      if (!hit) {
        const legacyId = legacyCodexResponseEventId(event);
        if (legacyId && legacyId !== event.event_id) {
          const candidate = storedById.get(legacyId);
          if (candidate && !claimed.has(candidate.id) && candidate.event_type === event.event_type) {
            hit = candidate;
          }
        }
      }
      if (!hit) {
        const placeholder = findClaimableGuardianPlaceholder(db, event);
        if (placeholder && !dryRun) {
          deleteImportedCodexRows([placeholder.id], db);
          refreshedSessions.add(placeholder.session_id);
        }
        remaining.push(event);
        continue;
      }

      if (event.event_id !== hit.event_id && eventIdExists(event.event_id, db)) {
        const placeholder = findClaimableGuardianPlaceholder(db, event);
        if (!placeholder) {
          claimed.add(hit.id);
          duplicates++;
          continue;
        }
        if (!dryRun) {
          deleteImportedCodexRows([placeholder.id], db);
          refreshedSessions.add(placeholder.session_id);
        }
      }

      claimed.add(hit.id);
      if (!dryRun) {
        const updated = updateImportedCodexRow(hit.id, reconciledEvent(hit, event), db);
        if (updated) {
          refreshed++;
          refreshedSessions.add(event.session_id);
        }
      } else {
        refreshed++;
      }
    }
    for (const sessionId of refreshedSessions) {
      maintainSessionTraceSummary(sessionId, db);
    }
  };

  if (dryRun) applyStep();
  else db.transaction(applyStep)();

  return { remaining, refreshed, duplicates };
}

function appendCodexEvents(
  filePath: string,
  events: ParsedImportEvent[],
  read: CodexRolloutRead,
  options: HarnessImportOptions,
  result: ImportFileResult,
  inventory: CodexRolloutInventory | undefined,
  db: Database.Database,
  recordState = true,
  readCache?: ReadonlyMap<string, CodexRolloutRead>,
): ImportFileResult {
  // WHY: An insert-only import cannot remove the old instrument's rows and would bill both.
  const end = events.find(event => event.event_type === 'session_end');
  const instrument = (end?.metadata as Record<string, unknown> | undefined)?._usage_instrument;
  const sessionId = end?.session_id ?? events[0]?.session_id;
  const stored = sessionId ? listImportedCodexRows(sessionId, db) : [];
  const history = (end?.metadata as Record<string, unknown> | undefined)?._rollout_history === true;
  const codexDir = options.codexDir ?? options.codexHome;
  if (history) {
    const rollout = (event: { session_id?: string; metadata?: unknown }): string => {
      const metadata = typeof event.metadata === 'string'
        ? JSON.parse(event.metadata) as Record<string, unknown>
        : event.metadata as Record<string, unknown> | undefined;
      return typeof metadata?._rollout_id === 'string' ? metadata._rollout_id : event.session_id ?? end!.session_id;
    };
    const counters = new Set(stored.filter(isCounterUsageRow).map(rollout));
    const requests = new Set(stored.filter(isRequestUsageRow).map(rollout));
    const keepCounters = new Set(
      events
        .filter(event => (event.metadata as Record<string, unknown> | undefined)?._usage_source === 'request' && counters.has(rollout(event)))
        .map(rollout),
    );
    if (keepCounters.size > 0) {
      const fallback = parseCodexSessionRollouts(filePath, {
        ...options,
        codexDir,
        inventory,
        read,
        readCache,
        usageInstrument: 'counter',
      }).events;
      events = [
        ...events.filter(event => !keepCounters.has(rollout(event))),
        ...fallback.filter(event => keepCounters.has(rollout(event))),
      ];
    }
    events = events.filter(
      event => !isCounterUsageRow({ event_type: event.event_type, metadata: JSON.stringify(event.metadata ?? {}) })
        || !requests.has(rollout(event)),
    );
    result.eventsFound = events.length;
  } else if (instrument === 'request' && stored.some(isCounterUsageRow)) {
    events = parseCodexSessionRollouts(filePath, {
      from: options.from,
      to: options.to,
      codexDir,
      inventory,
      read,
      readCache,
      usageInstrument: 'counter',
    }).events;
    result.eventsFound = events.length;
  } else if (instrument === 'counter' && stored.some(isRequestUsageRow)) {
    // WHY: A partial fallback to the counter could duplicate previously stored native requests.
    events = events.filter(
      event => !isCounterUsageRow({ event_type: event.event_type, metadata: JSON.stringify(event.metadata ?? {}) }),
    );
    result.eventsFound = events.length;
  }
  const dryRun = options.dryRun ?? false;
  const { remaining, refreshed, duplicates: migratedDuplicates } = migrateAppendCodexEvents(events, stored, dryRun, db);
  const { imported, duplicates } = importEvents(remaining, dryRun, false, false, db);
  result.eventsImported = imported;
  result.eventsRefreshed = refreshed;
  result.skippedDuplicate = duplicates + migratedDuplicates;
  if (recordState) {
    recordImportState(filePath, read.hash, read.size, read.mtime, 'codex', imported, options, db);
  }
  return result;
}

export function processCodexFile(
  filePath: string,
  options: HarnessImportOptions,
  db: Database.Database,
  expectedParserVersion: number = codexHarnessAdapter.importParserVersion,
  inventory?: CodexRolloutInventory,
  readCache?: ReadonlyMap<string, CodexRolloutRead>,
): ImportFileResult {
  filePath = path.resolve(filePath);
  const normalizedReadCache = normalizeReadCache(readCache);
  const codexDir = options.codexDir ?? options.codexHome;
  const resolvedInventory = codexInventoryForImport(filePath, {
    codexDir,
    excludePatterns: options.excludePatterns,
    inventory,
    readCache: normalizedReadCache,
  });
  const checkOptions = { ...options, parserVersion: expectedParserVersion };
  const entry = resolvedInventory.byFilePath.get(filePath);
  const members = entry ? resolvedInventory.bySessionId.get(entry.sessionId) ?? [entry] : [];
  const paginated = isCodexImportPaginated(entry, members);
  const parserUpgrade = paginated
    ? members.some(member => hasImportParserUpgrade(getImportState(member.filePath, db), expectedParserVersion))
    : hasImportParserUpgrade(getImportState(filePath, db), expectedParserVersion);
  if (paginated) {
    const stamp = codexRolloutDependencyStamp(members, resolvedInventory);
    if (members.every(member => {
      const state = getImportState(member.filePath, db);
      const memberStamp = normalizedReadCache?.get(member.filePath) ?? diskStamp(member.filePath);
      return isUnchangedOnDisk(member.filePath, memberStamp, checkOptions, db)
        && state?.file_hash.startsWith(CODEX_LINEAGE_VERSION)
        && state?.file_hash.endsWith(`:${stamp}`);
    })) return unchangedResult(filePath, 'codex');
  } else {
    const stamp = normalizedReadCache?.get(filePath) ?? diskStamp(filePath);
    if (isUnchangedOnDisk(filePath, stamp, checkOptions, db)) return unchangedResult(filePath, 'codex');
  }
  const read = normalizedReadCache?.get(filePath) ?? readCodexRollout(filePath);
  if (!paginated && isUnchanged(filePath, read.hash, read, checkOptions, db)) return unchangedResult(filePath, 'codex');
  const result: ImportFileResult = {
    path: filePath,
    source: 'codex',
    eventsFound: 0,
    eventsImported: 0,
    eventsRefreshed: 0,
    eventsRemoved: 0,
    skippedDuplicate: 0,
    skippedUnchanged: false,
    parserUpgrade,
  };

  // WHY: A date-scoped import can add evidence but cannot prove that any row outside its window is
  // stale.
  const isDateScoped = options.from !== undefined || options.to !== undefined;
  if (!isDateScoped) {
    const { events, counts, malformedLines } = reconcileCodexRollout(
      filePath,
      {
        apply: !options.dryRun,
        codexDir,
        excludePatterns: options.excludePatterns,
        inventory: resolvedInventory,
        previewDb: options.dryRun ? db : undefined,
        db,
        parserVersion: expectedParserVersion,
        readCache: normalizedReadCache,
      },
      read,
    );
    result.eventsFound = events.length;
    if (counts.reconciled) {
      result.eventsImported = counts.inserted;
      result.eventsRefreshed = counts.updated;
      result.eventsRemoved = counts.deleted;
      result.skippedDuplicate = counts.unchanged;
      return result;
    }
    return appendCodexEvents(
      filePath,
      events,
      read,
      checkOptions,
      result,
      resolvedInventory,
      db,
      malformedLines === 0 && !parserUpgrade,
      normalizedReadCache,
    );
  }

  const { events } = parseCodexSessionRollouts(filePath, {
    ...options,
    codexDir,
    inventory: resolvedInventory,
    read,
    readCache: normalizedReadCache,
  });
  result.eventsFound = events.length;
  // WHY: One physical file cannot certify completeness for a family with missing segments.
  return appendCodexEvents(
    filePath,
    events,
    read,
    paginated ? { ...checkOptions, from: options.from ?? new Date(0) } : checkOptions,
    result,
    resolvedInventory,
    db,
    true,
    normalizedReadCache,
  );
}

export const codexHarnessAdapter: HarnessAdapter = {
  id: 'codex',
  eventAgentType: 'codex',
  importSource: 'codex',
  importParserVersion: 4,
  watcherParserVersion: 5,
  watcherImportsEvents: false,
  defaultIntegrationMode: 'codex-jsonl',
  defaultFidelity: 'full',

  resolveRootDir(overrides?: HarnessRootOverrides): string {
    return resolveCodexRoot(overrides);
  },

  discoverImportFiles(options: HarnessDiscoveryOptions = {}): string[] {
    return discoverCodexLogs(options.codexDir ?? options.codexHome, {
      excludePatterns: options.excludePatterns,
    }).map(file => path.resolve(file));
  },

  discoverSessionFiles(options: HarnessDiscoveryOptions = {}): string[] {
    return discoverCodexSessionFiles(resolveCodexRoot(options), {
      excludePatterns: options.excludePatterns,
    });
  },

  importAll(db: Database.Database, options: HarnessImportOptions = {}): ImportFileResult[] {
    const codexFiles = this.discoverImportFiles(options);
    const inventory = createCodexRolloutInventory(codexFiles);
    const parserVersion = options.parserVersion ?? this.importParserVersion;
    const handled = new Set<string>();
    const results: ImportFileResult[] = [];
    for (const filePath of codexFiles) {
      if (filePath.endsWith(COMPRESSED_ROLLOUT_SUFFIX) && fs.existsSync(filePath.slice(0, -'.zst'.length))) {
        results.push(unchangedResult(filePath, 'codex'));
        continue;
      }
      const entry = inventory.entries.find(item => item.filePath === filePath);
      if (entry && handled.has(entry.sessionId)) {
        results.push(unchangedResult(filePath, 'codex'));
        continue;
      }
      if (entry) handled.add(entry.sessionId);
      try {
        results.push(skipIfMissing(filePath, 'codex', () => processCodexFile(filePath, options, db, parserVersion, inventory)));
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        if (!detail.startsWith('Invalid Codex rollout history:')) throw error;
        console.warn(`[import] Codex history left unchanged: ${detail}`);
        results.push({ ...unchangedResult(filePath, 'codex'), skippedUnchanged: false, error: detail });
      }
    }
    return results;
  },

  async importAllAsync(db: Database.Database, options: HarnessAsyncImportOptions = {}): Promise<ImportFileResult[]> {
    const signal = options.signal;
    if (signal?.aborted) return [];
    const codexFiles = this.discoverImportFiles(options);
    const inventory = await createCodexRolloutInventoryAsync(codexFiles, signal);
    if (signal?.aborted) return [];
    const parserVersion = options.parserVersion ?? this.importParserVersion;
    const handled = new Set<string>();
    const results: ImportFileResult[] = [];
    for (const [index, filePath] of codexFiles.entries()) {
      if (index > 0 && !signal?.aborted) {
        try {
          await nextTurn(undefined, { signal });
        } catch (error) {
          if (!signal?.aborted) throw error;
        }
      }
      if (signal?.aborted) break;
      if (filePath.endsWith(COMPRESSED_ROLLOUT_SUFFIX) && fs.existsSync(filePath.slice(0, -'.zst'.length))) {
        results.push(unchangedResult(filePath, 'codex'));
        continue;
      }
      const entry = inventory.entries.find(item => item.filePath === filePath);
      if (entry && handled.has(entry.sessionId)) {
        results.push(unchangedResult(filePath, 'codex'));
        continue;
      }
      if (entry) handled.add(entry.sessionId);
      if (options.coordinateWithWatcher) {
        const family = entry ? inventory.bySessionId.get(entry.sessionId) ?? [entry] : [];
        const busy = syncCoordinator.isFileBusyForImport(this.id, filePath)
          || family.some(member => syncCoordinator.isFileActive(member.filePath));
        if (busy) {
          results.push(unchangedResult(filePath, 'codex'));
          continue;
        }
      }
      try {
        const importFile = () => skipIfMissing(filePath, 'codex', () => processCodexFile(filePath, options, db, parserVersion, inventory));
        results.push(options.coordinateWithWatcher ? syncCoordinator.withFileSync(this.id, filePath, importFile) : importFile());
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        if (!detail.startsWith('Invalid Codex rollout history:')) throw error;
        console.warn(`[import] Codex history left unchanged: ${detail}`);
        results.push({ ...unchangedResult(filePath, 'codex'), skippedUnchanged: false, error: detail });
      }
    }
    return results;
  },

  syncFile(
    db: Database.Database,
    filePath: string,
    options?: { force?: boolean; parserVersion?: number; importParserVersion?: number; excludePatterns?: string[] },
  ) {
    return syncCodexSessionFileDetailed(db, filePath, {
      force: options?.force,
      parserVersion: options?.parserVersion ?? this.watcherParserVersion,
      importParserVersion: options?.importParserVersion,
      excludePatterns: options?.excludePatterns,
    });
  },

  syncAll(db: Database.Database, options: HarnessSyncOptions = {}) {
    return syncAllCodexFiles(db, resolveCodexRoot(options), {
      force: options.force,
      excludePatterns: options.excludePatterns,
      parserVersion: options.parserVersion ?? this.watcherParserVersion,
      importParserVersion: options.importParserVersion,
      onOutcome: options.onOutcome,
    });
  },

  syncAllAsync(db: Database.Database, options: HarnessAsyncSyncOptions = {}) {
    codexSweepInProgress = true;
    return syncAllCodexFilesAsync(db, resolveCodexRoot(options), {
      force: options.force,
      excludePatterns: options.excludePatterns,
      parserVersion: options.parserVersion ?? this.watcherParserVersion,
      importParserVersion: options.importParserVersion,
      onOutcome: options.onOutcome,
      signal: options.signal,
    }).finally(() => {
      codexSweepInProgress = false;
    });
  },

  createWatchers(ctx: HarnessWatchContext): HarnessWatcherHandle {
    const sessionsDir = path.join(ctx.rootDir, 'sessions');
    return createJsonlDirectoryWatcher({
      watchDir: sessionsDir,
      label: 'Codex',
      excludePatterns: ctx.excludePatterns,
      acceptFile: filePath => filePath.endsWith('.jsonl') || filePath.endsWith(COMPRESSED_ROLLOUT_SUFFIX),
      onFileChange: ctx.onFileChange,
    });
  },

  isSweepBusy(): boolean {
    return codexSweepInProgress;
  },

  sessionIdFromFilePath(filePath: string): string {
    return decodeCodexSessionId(filePath);
  },

  onEventIngested(db: Database.Database, row: EventRow) {
    const result = syncCodexSummaryLiveEvent(db, row);
    return {
      session_id: row.session_id,
      integration_mode: result.integration_mode,
      fidelity: result.fidelity,
      live_status: result.live_status,
      last_item_at: result.last_item_at,
      inserted_turns: result.inserted_turns,
      inserted_items: result.inserted_items,
      reset: false,
    };
  },
};
