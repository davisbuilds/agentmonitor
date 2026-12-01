import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { listImportedCodexRows, type EventRow } from '../db/queries.js';
import type { ParsedImportEvent } from '../import/claude-code.js';
import { discoverCodexLogs } from '../import/codex.js';
import { isCounterUsageRow, isRequestUsageRow } from '../import/codex-reconcile.js';
import {
  CODEX_LINEAGE_VERSION,
  readCodexRollout,
  reconcileCodexRollout,
  type CodexRolloutRead,
} from '../import/codex-rollout.js';
import { parseCodexSessionRollouts } from '../import/codex-session.js';
import {
  diskStamp,
  getImportState,
  importEvents,
  isUnchanged,
  isUnchangedOnDisk,
  recordImportState,
  unchangedResult,
  type ImportFileResult,
} from '../import/shared.js';
import { syncCodexSummaryLiveEvent } from '../live/codex-adapter.js';
import {
  codexRolloutDependencyStamp,
  createCodexRolloutInventory,
  type CodexRolloutInventory,
} from '../util/codex-rollout-history.js';
import { COMPRESSED_ROLLOUT_SUFFIX, transcriptBaseName } from '../util/transcript-file.js';
import {
  discoverCodexSessionFiles,
  syncAllCodexFiles,
  syncAllCodexFilesAsync,
  syncCodexSessionFileDetailed,
} from '../watcher/index.js';
import type {
  HarnessAdapter,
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

function appendCodexEvents(
  filePath: string,
  events: ParsedImportEvent[],
  read: CodexRolloutRead,
  options: HarnessImportOptions,
  result: ImportFileResult,
  inventory: CodexRolloutInventory | undefined,
  db: Database.Database,
): ImportFileResult {
  // WHY: An insert-only import cannot remove the old instrument's rows and would bill both.
  const end = events.find(event => event.event_type === 'session_end');
  const instrument = (end?.metadata as Record<string, unknown> | undefined)?._usage_instrument;
  const stored = end ? listImportedCodexRows(end.session_id, db) : [];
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
      const fallback = parseCodexSessionRollouts(filePath, { ...options, codexDir, inventory, read, usageInstrument: 'counter' }).events;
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
  const { imported, duplicates } = importEvents(events, options.dryRun ?? false);
  result.eventsImported = imported;
  result.skippedDuplicate = duplicates;
  recordImportState(filePath, read.hash, read.size, read.mtime, 'codex', imported, options, db);
  return result;
}

function processCodexFile(
  filePath: string,
  options: HarnessImportOptions,
  db: Database.Database,
  inventory?: CodexRolloutInventory,
): ImportFileResult {
  const entry = inventory?.entries.find(item => item.filePath === filePath);
  const members = entry ? inventory?.bySessionId.get(entry.sessionId) ?? [entry] : [];
  const paginated = members.length > 1 || !!entry?.historyBase || (entry !== undefined && entry.rolloutId !== entry.sessionId);
  if (paginated) {
    const stamp = codexRolloutDependencyStamp(members, inventory!);
    if (members.every(member => isUnchangedOnDisk(member.filePath, diskStamp(member.filePath), options, db)
      && getImportState(member.filePath, db)?.file_hash.startsWith(CODEX_LINEAGE_VERSION)
      && getImportState(member.filePath, db)?.file_hash.endsWith(`:${stamp}`))) return unchangedResult(filePath, 'codex');
  } else if (isUnchangedOnDisk(filePath, diskStamp(filePath), options, db)) return unchangedResult(filePath, 'codex');
  const read = readCodexRollout(filePath);
  if (!paginated && isUnchanged(filePath, read.hash, read, options, db)) return unchangedResult(filePath, 'codex');
  const result: ImportFileResult = {
    path: filePath,
    source: 'codex',
    eventsFound: 0,
    eventsImported: 0,
    eventsRefreshed: 0,
    eventsRemoved: 0,
    skippedDuplicate: 0,
    skippedUnchanged: false,
  };

  // WHY: A date-scoped import can add evidence but cannot prove that any row outside its window is
  // stale.
  const isDateScoped = options.from !== undefined || options.to !== undefined;
  const codexDir = options.codexDir ?? options.codexHome;
  if (!options.dryRun && !isDateScoped) {
    const { events, counts } = reconcileCodexRollout(filePath, { apply: true, codexDir, inventory }, read);
    result.eventsFound = events.length;
    if (counts.reconciled) {
      result.eventsImported = counts.inserted;
      result.eventsRefreshed = counts.updated;
      result.eventsRemoved = counts.deleted;
      result.skippedDuplicate = counts.unchanged;
      return result;
    }
    return appendCodexEvents(filePath, events, read, options, result, inventory, db);
  }

  const { events } = parseCodexSessionRollouts(filePath, { ...options, codexDir, inventory, read });
  result.eventsFound = events.length;
  // WHY: One physical file cannot certify completeness for a family with missing segments.
  return appendCodexEvents(
    filePath,
    events,
    read,
    paginated ? { ...options, from: options.from ?? new Date(0) } : options,
    result,
    inventory,
    db,
  );
}

export const codexHarnessAdapter: HarnessAdapter = {
  id: 'codex',
  eventAgentType: 'codex',
  importSource: 'codex',
  importParserVersion: 1,
  watcherParserVersion: 1,
  defaultIntegrationMode: 'codex-jsonl',
  defaultFidelity: 'summary',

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
        results.push(processCodexFile(filePath, options, db, inventory));
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        if (!detail.startsWith('Invalid Codex rollout history:')) throw error;
        console.warn(`[import] Codex history left unchanged: ${detail}`);
        results.push({ ...unchangedResult(filePath, 'codex'), skippedUnchanged: false, error: detail });
      }
    }
    return results;
  },

  syncFile(db: Database.Database, filePath: string, options?: { force?: boolean }) {
    return syncCodexSessionFileDetailed(db, filePath, options);
  },

  syncAll(db: Database.Database, options: HarnessSyncOptions = {}) {
    return syncAllCodexFiles(db, resolveCodexRoot(options), {
      force: options.force,
      excludePatterns: options.excludePatterns,
    });
  },

  syncAllAsync(db: Database.Database, options: HarnessAsyncSyncOptions = {}) {
    codexSweepInProgress = true;
    return syncAllCodexFilesAsync(db, resolveCodexRoot(options), {
      force: options.force,
      excludePatterns: options.excludePatterns,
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
    return transcriptBaseName(filePath);
  },

  onEventIngested(db: Database.Database, row: EventRow): void {
    syncCodexSummaryLiveEvent(db, row);
  },
};
