import fs from 'node:fs';
import type { Database } from 'better-sqlite3';
import { getDb } from '../db/connection.js';
import { eventIdExists, insertEvent, refreshImportedUsage, resolveEventGitBranch, setSessionMode } from '../db/queries.js';
import { reparseRequested } from '../db/reparse-marker.js';
import { safelyMaintainTraceSummaryForEvent, safelyMaintainTraceSummaryForSession } from '../trace-quality/service.js';
import type { ParsedImportEvent } from './claude-code.js';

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
  antigravityDirs?: readonly string[];
  excludePatterns?: string[];
  parserVersion?: number;
}

export interface AsyncImportOptions extends ImportOptions {
  signal?: AbortSignal;
  coordinateWithWatcher?: boolean;
}

export interface ImportFileResult {
  path: string;
  source: string;
  eventsFound: number;
  eventsImported: number;
  eventsRefreshed: number;
  eventsRemoved: number;
  skippedDuplicate: number;
  skippedUnchanged: boolean;
  parserUpgrade?: boolean;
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
  parserUpgrades?: number;
}

export interface ImportStateRow {
  file_path: string;
  file_hash: string;
  file_size: number;
  source: string;
  events_imported: number;
  imported_at: string;
  file_mtime: string | null;
  parser_version?: number;
}

export interface DiskStamp {
  size: number;
  mtime: string;
}

export interface ImportStateCheckOptions {
  from?: Date;
  to?: Date;
  dryRun?: boolean;
  force?: boolean;
  parserVersion?: number;
}

export function getImportState(filePath: string, db: Database): ImportStateRow | undefined {
  return db.prepare('SELECT * FROM import_state WHERE file_path = ?').get(filePath) as ImportStateRow | undefined;
}

export function setImportState(
  filePath: string,
  hash: string,
  size: number,
  mtime: string | null,
  source: string,
  eventsImported: number,
  db: Database = getDb(),
  parserVersion = 1,
): void {
  db.prepare(`
    INSERT INTO import_state (file_path, file_hash, file_size, file_mtime, source, events_imported, imported_at, parser_version)
    VALUES (?, ?, ?, ?, ?, ?, datetime('now'), ?)
    ON CONFLICT(file_path) DO UPDATE SET
      file_hash = excluded.file_hash,
      file_size = excluded.file_size,
      file_mtime = excluded.file_mtime,
      events_imported = excluded.events_imported,
      imported_at = datetime('now'),
      parser_version = excluded.parser_version
  `).run(filePath, hash, size, mtime, source, eventsImported, parserVersion);
}

export function diskStamp(filePath: string): DiskStamp {
  const stat = fs.statSync(filePath, { bigint: true });
  return { size: Number(stat.size), mtime: stat.mtimeNs.toString() };
}

export function hasImportParserUpgrade(
  state: ImportStateRow | undefined,
  expectedParserVersion = 1,
): boolean {
  return state !== undefined && (state.parser_version ?? 1) !== expectedParserVersion;
}

export function isUnchangedOnDisk(
  filePath: string,
  stamp: DiskStamp,
  options: ImportStateCheckOptions,
  db: Database,
): boolean {
  if (options.force) return false;
  const state = getImportState(filePath, db);
  return state !== undefined
    && !reparseRequested(state)
    && !hasImportParserUpgrade(state, options.parserVersion ?? 1)
    && state.file_mtime === stamp.mtime
    && state.file_size === stamp.size;
}

export function isUnchanged(
  filePath: string,
  currentHash: string,
  stamp: DiskStamp | null,
  options: ImportStateCheckOptions,
  db: Database,
): boolean {
  if (options.force) return false;
  const state = getImportState(filePath, db);
  const unchanged = state !== undefined
    && !hasImportParserUpgrade(state, options.parserVersion ?? 1)
    && state.file_hash === currentHash;
  if (
    unchanged && stamp && !options.dryRun
    && (state.file_mtime !== stamp.mtime || state.file_size !== stamp.size)
  ) {
    db.prepare('UPDATE import_state SET file_mtime = ?, file_size = ? WHERE file_path = ?')
      .run(stamp.mtime, stamp.size, filePath);
  }
  return unchanged;
}

export function skipIfMissing(filePath: string, source: string, importFile: () => ImportFileResult): ImportFileResult {
  try {
    return importFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw error;
    const detail = error instanceof Error ? error.message : String(error);
    console.warn(`[import] ${source} file disappeared before it was read; skipped: ${detail}`);
    return { ...unchangedResult(filePath, source), skippedUnchanged: false, error: detail };
  }
}

export function unchangedResult(filePath: string, source: string): ImportFileResult {
  return {
    path: filePath,
    source,
    eventsFound: 0,
    eventsImported: 0,
    eventsRefreshed: 0,
    eventsRemoved: 0,
    skippedDuplicate: 0,
    skippedUnchanged: true,
    parserUpgrade: false,
  };
}

export function summarizeImportResults(files: ImportFileResult[]): ImportResult {
  let totalEventsFound = 0;
  let totalEventsImported = 0;
  let totalEventsRefreshed = 0;
  let totalEventsRemoved = 0;
  let totalDuplicates = 0;
  let skippedFiles = 0;
  let parserUpgrades = 0;

  for (const f of files) {
    totalEventsFound += f.eventsFound;
    totalEventsImported += f.eventsImported;
    totalEventsRefreshed += f.eventsRefreshed;
    totalEventsRemoved += f.eventsRemoved;
    totalDuplicates += f.skippedDuplicate;
    if (f.skippedUnchanged) skippedFiles++;
    if (f.parserUpgrade) parserUpgrades++;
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
    parserUpgrades,
  };
}

// WHY: Caching the hash of a date-limited import would suppress a later complete import of the same
// file.
export function recordImportState(
  filePath: string,
  hash: string,
  size: number,
  mtime: string | null,
  source: string,
  imported: number,
  options: ImportStateCheckOptions,
  db: Database = getDb(),
): void {
  const isDateScoped = options.from !== undefined || options.to !== undefined;
  if (!options.dryRun && !isDateScoped) {
    setImportState(filePath, hash, size, mtime, source, imported, db, options.parserVersion ?? 1);
  }
}

export function applySessionModes(events: ParsedImportEvent[], db: Database = getDb()): void {
  const sessionModes = new Map<string, 'interactive' | 'headless'>();
  for (const event of events) {
    if (event.mode) sessionModes.set(event.session_id, event.mode);
  }
  for (const [sessionId, mode] of sessionModes) {
    setSessionMode(sessionId, mode, db);
  }
}

export function importEvents(
  events: ParsedImportEvent[],
  dryRun: boolean,
  bridgeLegacyIds = false,
  refreshUsage = false,
  db: Database = getDb(),
): { imported: number; duplicates: number; refreshed: number } {
  let imported = 0;
  let duplicates = 0;
  let refreshed = 0;
  const refreshedSessions = new Set<string>();

  if (dryRun) {
    return { imported: events.length, duplicates: 0, refreshed: 0 };
  }

  for (const event of events) {
    if (bridgeLegacyIds && event.legacy_event_id && eventIdExists(event.legacy_event_id, db)) {
      duplicates++;
      continue;
    }
    const gitBranch = event.branch ? null : resolveEventGitBranch(event);
    const row = insertEvent(event, { gitBranch, db });
    if (row) {
      imported++;
      safelyMaintainTraceSummaryForEvent(row.id, 'historical import', db);
      continue;
    }
    const refreshedId = refreshUsage && event.event_id
      ? refreshImportedUsage({ ...event, event_id: event.event_id }, db)
      : null;
    if (refreshedId !== null) {
      refreshed++;
      refreshedSessions.add(event.session_id);
    } else {
      duplicates++;
    }
  }

  // WHY: The summary already includes the earlier row, so adding its final usage would count the
  // turn twice.
  for (const sessionId of refreshedSessions) safelyMaintainTraceSummaryForSession(sessionId, 'import refresh', db);

  applySessionModes(events, db);
  return { imported, duplicates, refreshed };
}
