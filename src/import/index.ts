import fs from 'fs';
import path from 'path';
import type { Database } from 'better-sqlite3';
import { readTranscriptFile } from '../util/transcript-file.js';
import { getDb } from '../db/connection.js';
import { eventIdExists, insertEvent, listImportedCodexRows, refreshImportedUsage, resolveEventGitBranch, setSessionMode } from '../db/queries.js';
import { discoverClaudeCodeLogs, parseClaudeCodeFile, hashFile as hashClaudeFile } from './claude-code.js';
import type { ParsedImportEvent } from './claude-code.js';
import { discoverCodexLogs, hashContent as hashCodexContent } from './codex.js';
import { isCounterUsageRow, isRequestUsageRow, reconcileCodexImport, type CodexReconcileCounts } from './codex-reconcile.js';
import {
  discoverAntigravityLogs,
  hashFile as hashAntigravityFile,
  ingestAntigravitySnapshot,
} from './antigravity.js';
import { readAntigravityConversationSnapshot } from './antigravity/snapshot.js';
import { createConfig } from '../config.js';
import { safelyMaintainTraceSummaryForEvent, safelyMaintainTraceSummaryForSession } from '../trace-quality/service.js';
import { reparseRequested } from '../db/reparse-marker.js';
import { codexRolloutDependencyStamp, createCodexRolloutInventory, type CodexRolloutInventory } from '../util/codex-rollout-history.js';
import { parseCodexSessionRollouts } from './codex-session.js';

const CODEX_LINEAGE_VERSION = 'lineage-v2:';

export type ImportSource = 'claude-code' | 'codex' | 'antigravity' | 'all';

export interface ImportOptions {
  source: ImportSource;
  from?: Date;
  to?: Date;
  dryRun?: boolean;
  force?: boolean;
  claudeDir?: string;
  codexDir?: string;
  antigravityDir?: string;
  excludePatterns?: string[];
}

export interface ImportFileResult {
  path: string;
  source: string;
  eventsFound: number;
  eventsImported: number;
  eventsRefreshed: number;
  /** Stored Codex rows removed because the rollout no longer produces them. */
  eventsRemoved: number;
  skippedDuplicate: number;
  skippedUnchanged: boolean;
  /** An incomplete history was left untouched; other independent sessions can still import. */
  error?: string;
}

export interface ImportResult {
  files: ImportFileResult[];
  totalFiles: number;
  totalEventsFound: number;
  totalEventsImported: number;
  totalEventsRefreshed: number;
  totalEventsRemoved: number;
  totalDuplicates: number;
  skippedFiles: number;
}

interface ImportStateRow {
  file_path: string;
  file_hash: string;
  file_size: number;
  source: string;
  events_imported: number;
  imported_at: string;
  file_mtime: string | null;
}

function getImportState(filePath: string, db: Database): ImportStateRow | undefined {
  return db.prepare('SELECT * FROM import_state WHERE file_path = ?').get(filePath) as ImportStateRow | undefined;
}

function setImportState(
  filePath: string,
  hash: string,
  size: number,
  mtime: string | null,
  source: string,
  eventsImported: number,
): void {
  const db = getDb();
  db.prepare(`
    INSERT INTO import_state (file_path, file_hash, file_size, file_mtime, source, events_imported, imported_at)
    VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(file_path) DO UPDATE SET
      file_hash = excluded.file_hash,
      file_size = excluded.file_size,
      file_mtime = excluded.file_mtime,
      events_imported = excluded.events_imported,
      imported_at = datetime('now')
  `).run(filePath, hash, size, mtime, source, eventsImported);
}

interface DiskStamp {
  size: number;
  mtime: string;
}

/**
 * Size and nanosecond mtime, taken before the file is read: if the file changes
 * during the read, the recorded stamp is older than the file and the next run
 * reads it again.
 */
function diskStamp(filePath: string): DiskStamp {
  const stat = fs.statSync(filePath, { bigint: true });
  return { size: Number(stat.size), mtime: stat.mtimeNs.toString() };
}

/**
 * Auto-import runs every few minutes over every transcript, and reading and
 * hashing them all is most of its cost. A file whose size and mtime match the
 * state recorded with its hash is skipped without a read. A cleared hash (how
 * migrations force a re-import) or a missing stamp falls through to the hash.
 */
function isUnchangedOnDisk(filePath: string, stamp: DiskStamp, options: ImportOptions, db: Database): boolean {
  if (options.force) return false;
  const state = getImportState(filePath, db);
  return state !== undefined
    && !reparseRequested(state)
    && state.file_mtime === stamp.mtime
    && state.file_size === stamp.size;
}

function importEvents(
  events: ParsedImportEvent[],
  dryRun: boolean,
  bridgeLegacyIds = false,
  refreshUsage = false,
): { imported: number; duplicates: number; refreshed: number } {
  let imported = 0;
  let duplicates = 0;
  let refreshed = 0;
  const refreshedSessions = new Set<string>();

  if (dryRun) {
    return { imported: events.length, duplicates: 0, refreshed: 0 };
  }

  for (const event of events) {
    if (bridgeLegacyIds && event.legacy_event_id && eventIdExists(event.legacy_event_id)) {
      duplicates++;
      continue;
    }
    const gitBranch = event.branch ? null : resolveEventGitBranch(event);
    const row = insertEvent(event, { gitBranch });
    if (row) {
      imported++;
      safelyMaintainTraceSummaryForEvent(row.id, 'historical import');
      continue;
    }
    const refreshedId = refreshUsage && event.event_id ? refreshImportedUsage({ ...event, event_id: event.event_id }) : null;
    if (refreshedId !== null) {
      refreshed++;
      refreshedSessions.add(event.session_id);
    } else {
      duplicates++;
    }
  }

  // WHY: The summary already includes the earlier row, so adding its final usage would count the
  // turn twice.
  for (const sessionId of refreshedSessions) safelyMaintainTraceSummaryForSession(sessionId, 'import refresh');

  applySessionModes(events);
  return { imported, duplicates, refreshed };
}

function applySessionModes(events: ParsedImportEvent[]): void {
  const sessionModes = new Map<string, 'interactive' | 'headless'>();
  for (const event of events) {
    if (event.mode) sessionModes.set(event.session_id, event.mode);
  }
  for (const [sessionId, mode] of sessionModes) {
    setSessionMode(sessionId, mode);
  }
}

function processFile(
  filePath: string,
  source: 'claude-code' | 'codex' | 'antigravity',
  options: ImportOptions,
  db: Database,
): ImportFileResult {
  if (source === 'codex') return processCodexFile(filePath, options, db);
  if (source === 'antigravity') return processAntigravityFile(filePath, options, db);

  const stamp = diskStamp(filePath);
  if (stamp && isUnchangedOnDisk(filePath, stamp, options, db)) return unchangedResult(filePath, source);
  const currentHash = hashClaudeFile(filePath);
  if (isUnchanged(filePath, currentHash, stamp, options, db)) return unchangedResult(filePath, source);

  const events = parseClaudeCodeFile(filePath, { from: options.from, to: options.to });
  const ownsLegacyIdentity = events.length > 0 && path.basename(filePath, '.jsonl') === events[0].session_id;
  const { imported, duplicates, refreshed } = importEvents(
    events,
    options.dryRun ?? false,
    ownsLegacyIdentity,
    true,
  );
  recordImportState(filePath, currentHash, stamp.size, stamp.mtime, source, imported, options);

  return {
    path: filePath,
    source,
    eventsFound: events.length,
    eventsImported: imported,
    eventsRefreshed: refreshed,
    eventsRemoved: 0,
    skippedDuplicate: duplicates,
    skippedUnchanged: false,
  };
}

function processAntigravityFile(filePath: string, options: ImportOptions, db: Database): ImportFileResult {
  try {
    // WHY: Antigravity can write changes only to the WAL sidecar, leaving the main database's size and
    // mtime unchanged.
    const currentHash = hashAntigravityFile(filePath);
    if (isUnchanged(filePath, currentHash, null, options, db)) return unchangedResult(filePath, 'antigravity');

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
    });
    if (!options.dryRun && (result.eventsImported > 0 || result.eventsRefreshed > 0)) {
      safelyMaintainTraceSummaryForSession(snapshot.sessionId, 'historical antigravity import');
    }

    return {
      path: filePath,
      source: 'antigravity',
      eventsFound: result.eventsFound,
      eventsImported: result.eventsImported,
      eventsRefreshed: result.eventsRefreshed,
      eventsRemoved: 0,
      skippedDuplicate: result.duplicates,
      skippedUnchanged: false,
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

/**
 * A Codex rollout owns its session's import rows, so a changed rollout is
 * reconciled rather than appended to: its ids are positions in the file, and a
 * rewrite re-keys them. The file is read once and the recorded hash is of those
 * exact bytes, so content that changes mid-run is seen as changed next time.
 */
function processCodexFile(filePath: string, options: ImportOptions, db: Database, inventory?: CodexRolloutInventory): ImportFileResult {
  const entry = inventory?.entries.find(entry => entry.filePath === filePath);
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
  if (!options.dryRun && !isDateScoped) {
    const { events, counts } = reconcileCodexRollout(filePath, { apply: true, codexDir: options.codexDir, inventory }, read);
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

  const { events } = parseCodexSessionRollouts(filePath, { ...options, inventory, read });
  result.eventsFound = events.length;
  // WHY: One physical file cannot certify completeness for a family with missing segments.
  return appendCodexEvents(filePath, events, read, paginated ? { ...options, from: options.from ?? new Date(0) } : options, result, inventory, db);
}

/** The insert-only path, for partial parses and sessions a rollout cannot own. */
function appendCodexEvents(
  filePath: string,
  events: ParsedImportEvent[],
  read: CodexRolloutRead,
  options: ImportOptions,
  result: ImportFileResult,
  inventory: CodexRolloutInventory | undefined,
  db: Database,
): ImportFileResult {
  // WHY: An insert-only import cannot remove the old instrument's rows and would bill both.
  const end = events.find(event => event.event_type === 'session_end');
  const instrument = (end?.metadata as Record<string, unknown> | undefined)?._usage_instrument;
  const stored = end ? listImportedCodexRows(end.session_id, db) : [];
  const history = (end?.metadata as Record<string, unknown> | undefined)?._rollout_history === true;
  if (history) {
    const rollout = (event: { session_id?: string; metadata?: unknown }): string => {
      const metadata = typeof event.metadata === 'string' ? JSON.parse(event.metadata) as Record<string, unknown> : event.metadata as Record<string, unknown> | undefined;
      return typeof metadata?._rollout_id === 'string' ? metadata._rollout_id : event.session_id ?? end!.session_id;
    };
    const counters = new Set(stored.filter(isCounterUsageRow).map(rollout));
    const requests = new Set(stored.filter(isRequestUsageRow).map(rollout));
    const keepCounters = new Set(events.filter(event => (event.metadata as Record<string, unknown> | undefined)?._usage_source === 'request' && counters.has(rollout(event))).map(rollout));
    if (keepCounters.size > 0) {
      const fallback = parseCodexSessionRollouts(filePath, { ...options, inventory, read, usageInstrument: 'counter' }).events;
      events = [...events.filter(event => !keepCounters.has(rollout(event))), ...fallback.filter(event => keepCounters.has(rollout(event)))];
    }
    events = events.filter(event => !isCounterUsageRow({ event_type: event.event_type, metadata: JSON.stringify(event.metadata ?? {}) }) || !requests.has(rollout(event)));
    result.eventsFound = events.length;
  } else if (instrument === 'request' && stored.some(isCounterUsageRow)) {
    events = parseCodexSessionRollouts(filePath, {
      from: options.from,
      to: options.to,
      codexDir: options.codexDir,
      inventory,
      read,
      usageInstrument: 'counter',
    }).events;
    result.eventsFound = events.length;
  } else if (instrument === 'counter' && stored.some(isRequestUsageRow)) {
    // WHY: A partial fallback to the counter could duplicate previously stored native requests.
    events = events.filter(event => !isCounterUsageRow({ event_type: event.event_type, metadata: JSON.stringify(event.metadata ?? {}) }));
    result.eventsFound = events.length;
  }
  const { imported, duplicates } = importEvents(events, options.dryRun ?? false);
  result.eventsImported = imported;
  result.skippedDuplicate = duplicates;
  recordImportState(filePath, read.hash, read.size, read.mtime, 'codex', imported, options);
  return result;
}

export interface CodexRolloutRead {
  /** The rollout's lines, decompressed when the file is compressed. */
  bytes: Buffer;
  hash: string;
  /** The file's mtime and size on disk from just before the read: what the unchanged check compares. */
  mtime: string;
  size: number;
}

export function readCodexRollout(filePath: string): CodexRolloutRead {
  const { mtime, size } = diskStamp(filePath);
  const bytes = readTranscriptFile(filePath);
  return { bytes, hash: hashCodexContent(bytes), mtime, size };
}

/**
 * Reconcile the session a rollout owns with one read of the file. When
 * applying, the file's import hash commits in the same transaction as the rows,
 * so it always describes the rows that are stored. Shared by the importer and
 * the usage repair, so the two cannot disagree about what a rollout means.
 */
export function reconcileCodexRollout(
  filePath: string,
  options: { apply: boolean; codexDir?: string; inventory?: CodexRolloutInventory; previewDb?: Database },
  read: CodexRolloutRead = readCodexRollout(filePath),
): { events: ParsedImportEvent[]; counts: CodexReconcileCounts } {
  filePath = path.resolve(filePath);
  const parsed = parseCodexSessionRollouts(filePath, { ...options, read });
  const { events } = parsed;
  // WHY: A partially written line makes the remainder of the file unreliable as evidence for
  // deletion.
  if (parsed.malformedLines > 0) {
    const sessionId = events.find(event => event.event_type === 'session_start')?.session_id ?? null;
    return { events, counts: { reconciled: false, session_id: sessionId, inserted: 0, updated: 0, deleted: 0, unchanged: 0 } };
  }
  // WHY: Recording the hash before a failed backfill would make later runs skip that repair.
  const counts = reconcileCodexImport(events, {
    apply: options.apply,
    previewDb: options.previewDb,
    onCommit: committed => {
      applySessionModes(events);
      for (const [file, snapshot] of parsed.reads) {
        if (!parsed.ownedFiles.has(file)) continue;
        setImportState(file, parsed.paginated ? `${CODEX_LINEAGE_VERSION}${snapshot.hash}:${parsed.dependencyStamp}` : snapshot.hash, snapshot.size, snapshot.mtime, 'codex', committed.inserted);
      }
    },
  });
  return { events, counts };
}

function isUnchanged(
  filePath: string,
  currentHash: string,
  stamp: { mtime: string } | null,
  options: ImportOptions,
  db: Database,
): boolean {
  if (options.force) return false;
  const state = getImportState(filePath, db);
  const unchanged = state !== undefined && state.file_hash === currentHash;
  if (unchanged && stamp && state.file_mtime !== stamp.mtime && !options.dryRun) {
    db.prepare('UPDATE import_state SET file_mtime = ? WHERE file_path = ?').run(stamp.mtime, filePath);
  }
  return unchanged;
}

function unchangedResult(filePath: string, source: string): ImportFileResult {
  return {
    path: filePath,
    source,
    eventsFound: 0,
    eventsImported: 0,
    eventsRefreshed: 0,
    eventsRemoved: 0,
    skippedDuplicate: 0,
    skippedUnchanged: true,
  };
}

// WHY: Caching the hash of a date-limited import would suppress a later complete import of the same
// file.
function recordImportState(
  filePath: string,
  hash: string,
  size: number,
  mtime: string | null,
  source: string,
  imported: number,
  options: ImportOptions,
): void {
  const isDateScoped = options.from !== undefined || options.to !== undefined;
  if (!options.dryRun && !isDateScoped) setImportState(filePath, hash, size, mtime, source, imported);
}

export function runImport(options: ImportOptions, db = getDb()): ImportResult {
  const files: ImportFileResult[] = [];
  const runtimeConfig = createConfig();
  const excludePatterns = options.excludePatterns ?? runtimeConfig.sync.excludePatterns;

  const claudeFiles = (options.source === 'claude-code' || options.source === 'all')
    ? discoverClaudeCodeLogs(options.claudeDir ?? runtimeConfig.claudeDir, { excludePatterns })
    : [];
  const codexFiles = (options.source === 'codex' || options.source === 'all')
    ? discoverCodexLogs(options.codexDir, { excludePatterns }).map(file => path.resolve(file))
    : [];
  const antigravityFiles = (options.source === 'antigravity' || options.source === 'all')
    ? discoverAntigravityLogs(options.antigravityDir, { excludePatterns })
    : [];

  for (const filePath of claudeFiles) {
    files.push(processFile(filePath, 'claude-code', options, db));
  }

  const inventory = createCodexRolloutInventory(codexFiles);
  const handled = new Set<string>();
  for (const filePath of codexFiles) {
    if (filePath.endsWith('.jsonl.zst') && fs.existsSync(filePath.slice(0, -4))) {
      files.push(unchangedResult(filePath, 'codex')); continue;
    }
    const entry = inventory.entries.find(entry => entry.filePath === filePath);
    if (entry && handled.has(entry.sessionId)) { files.push(unchangedResult(filePath, 'codex')); continue; }
    if (entry) handled.add(entry.sessionId);
    try {
      files.push(processCodexFile(filePath, options, db, inventory));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (!detail.startsWith('Invalid Codex rollout history:')) throw error;
      console.warn(`[import] Codex history left unchanged: ${detail}`);
      files.push({ ...unchangedResult(filePath, 'codex'), skippedUnchanged: false, error: detail });
    }
  }

  for (const filePath of antigravityFiles) {
    files.push(processFile(filePath, 'antigravity', options, db));
  }

  let totalEventsFound = 0;
  let totalEventsImported = 0;
  let totalEventsRefreshed = 0;
  let totalEventsRemoved = 0;
  let totalDuplicates = 0;
  let skippedFiles = 0;

  for (const f of files) {
    totalEventsFound += f.eventsFound;
    totalEventsImported += f.eventsImported;
    totalEventsRefreshed += f.eventsRefreshed;
    totalEventsRemoved += f.eventsRemoved;
    totalDuplicates += f.skippedDuplicate;
    if (f.skippedUnchanged) skippedFiles++;
  }

  return {
    files,
    totalFiles: files.length,
    totalEventsFound,
    totalEventsImported,
    totalEventsRefreshed,
    totalEventsRemoved,
    totalDuplicates,
    skippedFiles,
  };
}
