import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type Database from 'better-sqlite3';
import {
  insertParsedSession,
  parseSessionChunk,
  type ClaudeParseState,
  type ParsedChunk,
} from '../parser/claude-code.js';
import { parseCodexSessionChunk, type CodexParseState } from '../parser/codex-sessions.js';
import { antigravitySnapshotToParsedSession } from '../parser/antigravity-sessions.js';
import { syncClaudeLiveSession, type ClaudeLiveSyncResult } from '../live/claude-adapter.js';
import { syncCodexLiveSession } from '../live/codex-adapter.js';
import { syncAntigravityLiveSession } from '../live/antigravity-adapter.js';
import { clearProjectedSessionStream, type ProjectionFidelity } from '../live/projector.js';
import { discoverAntigravityLogs, ingestAntigravitySnapshot, upsertAntigravityImportState } from '../import/antigravity.js';
import {
  computeAntigravityHashes,
  hashAntigravityWatcher,
  readAntigravityConversationSnapshot,
  type AntigravityHashOptions,
} from '../import/antigravity/snapshot.js';
import { isRetryableSqliteError, type SqliteReadRetryOptions } from '../import/antigravity/sqlite.js';
import { createAntigravitySummaryLoader, type AntigravitySummaryLoader } from '../import/antigravity/summary.js';
import {
  diskStamp,
  getImportState,
  hasImportParserUpgrade,
  isUnchanged,
  isUnchangedOnDisk,
  type DiskStamp,
} from '../import/shared.js';
import { CODEX_LINEAGE_VERSION, type CodexRolloutRead } from '../import/codex-rollout.js';
import { decodeCodexSessionId, isCodexPaginatedFamily } from '../parser/shared-decoders.js';
import { discoverCodexRolloutFilesRecursive, discoverClaudeTranscriptFiles } from '../util/file-discovery.js';
import { COMPRESSED_ROLLOUT_SUFFIX, readTranscriptFile } from '../util/transcript-file.js';
import { safelyMaintainTraceSummaryForSession } from '../trace-quality/service.js';
import { setSessionMode, type EventRow } from '../db/queries.js';
import { reparseRequested } from '../db/reparse-marker.js';
import {
  assertBackupIntegrity,
  inspectRollbackCopy,
  rollbackCopyPath,
  writeRollbackCopy,
  type DatabaseBackupResult,
} from '../db/backup.js';
import { hasCurrentCodexContextEvidence } from '../skills/codex-evidence-version.js';
import {
  codexRolloutDependencyStamp,
  createCodexRolloutInventory,
  createCodexRolloutInventoryAsync,
  currentCodexRollout,
  resolveCodexRolloutHistory,
  type CodexRolloutEntry,
  type CodexRolloutInventory,
} from '../util/codex-rollout-history.js';

function hashBytes(bytes: Buffer): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

/**
 * Where the last parse of a transcript stopped. Transcripts grow by appending,
 * and parsing the whole file again on every append grew with the session; a
 * checkpoint lets the next sync parse only the bytes after it. Kept in memory:
 * after a restart each file's first sync parses it whole.
 */
interface ParseCheckpoint<State> {
  /** Bytes parsed, ending at a newline. */
  bytes: number;
  /** sha256 of those bytes: the file_hash the parse stored. */
  fileHash: string;
  messageCount: number;
  turnCount: number;
  state: State;
}

const MAX_CHECKPOINTS = 64;
const checkpoints = new Map<string, ParseCheckpoint<unknown>>();

function rememberCheckpoint(filePath: string, checkpoint: ParseCheckpoint<unknown>): void {
  checkpoints.delete(filePath);
  checkpoints.set(filePath, checkpoint);
  if (checkpoints.size > MAX_CHECKPOINTS) checkpoints.delete(checkpoints.keys().next().value!);
}

/** Forget every checkpoint, so the next sync of each file parses it whole. */
export function clearParseCheckpoints(): void {
  checkpoints.clear();
}

/**
 * Hash the file, and return the checkpoint only if the file still starts with
 * exactly the bytes it covers and the store still holds what that parse wrote.
 * Anything else (a rewritten or truncated file, rows changed by another sync or
 * a repair) parses the file whole.
 */
function readCheckpoint<State>(
  db: Database.Database,
  filePath: string,
  sessionId: string,
  bytes: Buffer,
): { fileHash: string; checkpoint?: ParseCheckpoint<State> } {
  const checkpoint = checkpoints.get(filePath) as ParseCheckpoint<State> | undefined;
  if (!checkpoint || bytes.length < checkpoint.bytes) return { fileHash: hashBytes(bytes) };
  const hash = crypto.createHash('sha256').update(bytes.subarray(0, checkpoint.bytes));
  const prefixHash = hash.copy().digest('hex');
  const fileHash = hash.update(bytes.subarray(checkpoint.bytes)).digest('hex');
  if (prefixHash !== checkpoint.fileHash) return { fileHash };

  const stored = db.prepare(`
    SELECT bs.message_count, bs.file_hash, wf.file_hash AS watched_hash, wf.status,
      (SELECT COUNT(*) FROM messages WHERE session_id = bs.id) AS messages,
      (SELECT COUNT(*) FROM session_turns WHERE session_id = bs.id) AS turns
    FROM browsing_sessions bs
    JOIN watched_files wf ON wf.file_path = bs.file_path
    WHERE bs.id = ? AND bs.file_path = ?
  `).get(sessionId, filePath) as {
    message_count: number; file_hash: string; watched_hash: string; status: string; messages: number; turns: number;
  } | undefined;
  const intact = stored
    && stored.status === 'parsed'
    && stored.file_hash === checkpoint.fileHash
    && stored.watched_hash === checkpoint.fileHash
    && stored.message_count === checkpoint.messageCount
    && stored.messages === checkpoint.messageCount
    && stored.turns === checkpoint.turnCount;
  return intact ? { fileHash, checkpoint } : { fileHash };
}

type ChunkParser<State> = (
  content: string,
  sessionId: string,
  filePath: string,
  state?: State,
) => ParsedChunk<State>;

/** Parse the whole file, or only the bytes after a checkpoint that still applies. */
function parseTranscript<State>(
  bytes: Buffer,
  sessionId: string,
  filePath: string,
  parse: ChunkParser<State>,
  checkpoint: ParseCheckpoint<State> | undefined,
): ParsedChunk<State> {
  return checkpoint
    ? parse(bytes.subarray(checkpoint.bytes).toString('utf-8'), sessionId, filePath, checkpoint.state)
    : parse(bytes.toString('utf-8'), sessionId, filePath);
}

/** Call once the parse is stored: a partial last line is parsed again next time. */
function settleCheckpoint<State>(
  db: Database.Database,
  filePath: string,
  bytes: Buffer,
  fileHash: string,
  chunk: ParsedChunk<State>,
): void {
  if (chunk.resumable && bytes.length > 0 && bytes[bytes.length - 1] === 0x0a) {
    const { turns } = db.prepare('SELECT COUNT(*) AS turns FROM session_turns WHERE session_id = ?')
      .get(chunk.parsed.metadata.session_id) as { turns: number };
    rememberCheckpoint(filePath, {
      bytes: bytes.length,
      fileHash,
      messageCount: chunk.parsed.metadata.message_count,
      turnCount: turns,
      state: chunk.state,
    });
  } else {
    checkpoints.delete(filePath);
  }
}

export function discoverSessionFiles(claudeDir: string, options: SyncOptions = {}): string[] {
  const projectsDir = path.join(claudeDir, 'projects');
  return discoverClaudeTranscriptFiles(projectsDir, { excludePatterns: options.excludePatterns });
}

export type SyncResult = 'parsed' | 'skipped' | 'error';

interface SyncOptions {
  force?: boolean;
  excludePatterns?: string[];
  /** Reuse one stat-cached header inventory during a Codex sweep. */
  codexInventory?: CodexRolloutInventory;
  /** Reuse one batched summary table read during an Antigravity sweep. */
  antigravitySummaryLoader?: AntigravitySummaryLoader;
  sqliteReadOptions?: SqliteReadRetryOptions;
  parserVersion?: number;
  importParserVersion?: number;
  onOutcome?: (filePath: string, outcome: SyncSessionOutcome) => void;
}

interface AsyncSyncOptions extends SyncOptions {
  signal?: AbortSignal;
}

export interface WatcherImportDue {
  filePath: string;
  stamp: DiskStamp;
  familyStamp?: string;
  preRead?: {
    bytes: Buffer;
    hash: string;
    stamp: DiskStamp;
  };
  codexReadCache?: ReadonlyMap<string, CodexRolloutRead>;
  codexInventory?: CodexRolloutInventory;
}

export interface SyncSessionOutcome {
  result: SyncResult;
  retryable?: boolean;
  live?: ClaudeLiveSyncResult;
  session_id?: string;
  /** Whether the parse read the whole file or continued from a checkpoint. */
  parse?: 'full' | 'resumed';
  integration_mode?: string;
  fidelity?: ProjectionFidelity;
  ingestedEvents?: EventRow[];
  sessionStatus?: 'active' | 'idle' | 'ended';
  parserUpgrade?: boolean;
  importDue?: WatcherImportDue;
}

interface WatchedFileState {
  file_hash: string;
  file_mtime: string | null;
  file_size: number | null;
  status: SyncResult;
  parser_version?: number;
}

interface FileStamp {
  mtime: string;
  size: number;
}

function readFileStamp(filePath: string): FileStamp {
  const stat = fs.statSync(filePath, { bigint: true });
  return { mtime: stat.mtimeNs.toString(), size: Number(stat.size) };
}

function hasSameStamp(existing: WatchedFileState, stamp: FileStamp): boolean {
  return existing.file_mtime === stamp.mtime && existing.file_size === stamp.size;
}

function hasWatcherParserUpgrade(
  existing: WatchedFileState | undefined,
  expectedParserVersion: number,
): boolean {
  return existing !== undefined && (existing.parser_version ?? 1) !== expectedParserVersion;
}

function canSkipFileRead(
  existing: WatchedFileState | undefined,
  stamp: FileStamp,
  expectedParserVersion: number,
): boolean {
  return Boolean(
    existing
    && existing.status !== 'error'
    && !reparseRequested(existing)
    && !hasWatcherParserUpgrade(existing, expectedParserVersion)
    && hasSameStamp(existing, stamp),
  );
}

interface MissingProjectionRow {
  file_path: string;
}

function getWatchedFileState(db: Database.Database, filePath: string): WatchedFileState | undefined {
  return db.prepare(
    'SELECT * FROM watched_files WHERE file_path = ?',
  ).get(filePath) as WatchedFileState | undefined;
}

export function countPendingWatcherUpgrades(
  db: Database.Database,
  filePaths: readonly string[],
  expectedParserVersion: number,
): number {
  if (filePaths.length === 0) return 0;
  const hasTable = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'watched_files'",
  ).get() !== undefined;
  if (!hasTable) return 0;
  const hasParserVersion = db.prepare(
    "SELECT 1 FROM pragma_table_info('watched_files') WHERE name = 'parser_version'",
  ).get() !== undefined;
  const lookup = db.prepare(
    hasParserVersion
      ? 'SELECT parser_version FROM watched_files WHERE file_path = ?'
      : 'SELECT 1 AS parser_version FROM watched_files WHERE file_path = ?',
  );
  let upgrades = 0;
  for (const filePath of filePaths) {
    let row = lookup.get(filePath) as { parser_version?: number } | undefined;
    if (!row) {
      const resolved = path.resolve(filePath);
      if (resolved !== filePath) {
        row = lookup.get(resolved) as { parser_version?: number } | undefined;
      }
    }
    if (row && (row.parser_version ?? 1) !== expectedParserVersion) {
      upgrades++;
    }
  }
  return upgrades;
}

export interface HarnessUpgradeScope {
  files: readonly string[];
  parserVersion: number;
  watchUpgradeActive?: boolean;
  importFiles?: readonly string[];
  importParserVersion?: number;
  importUpgradeActive?: boolean;
}

interface PendingParse {
  table: 'watched_files' | 'import_state';
  filePath: string;
  parsedAt: string;
}

interface ParserUpgradeAssessment {
  stale: boolean;
  resuming: boolean;
  pending: PendingParse[];
}

interface ParseStateRow {
  file_path: string;
  parser_version: number | null;
  parsed_at: string;
}

function lookupParseState(statement: Database.Statement, filePath: string): ParseStateRow | undefined {
  const row = statement.get(filePath) as ParseStateRow | undefined;
  if (row) return row;
  const resolved = path.resolve(filePath);
  return resolved === filePath ? undefined : statement.get(resolved) as ParseStateRow | undefined;
}

function hasColumns(db: Database.Database, table: string, columns: readonly string[]): boolean {
  const present = new Set(db.prepare(`SELECT name FROM pragma_table_info('${table}')`).pluck().all() as string[]);
  return columns.every(column => present.has(column));
}

function tracksParserVersions(db: Database.Database): boolean {
  return hasColumns(db, 'watched_files', ['file_path', 'status', 'parser_version', 'last_parsed_at'])
    && hasColumns(db, 'import_state', ['file_path', 'parser_version', 'imported_at']);
}

function assessParserUpgrade(db: Database.Database, scopes: readonly HarnessUpgradeScope[]): ParserUpgradeAssessment {
  const watcherLookup = db.prepare(
    "SELECT file_path, parser_version, last_parsed_at AS parsed_at FROM watched_files WHERE file_path = ? AND status != 'error'",
  );
  const importLookup = db.prepare('SELECT file_path, parser_version, imported_at AS parsed_at FROM import_state WHERE file_path = ?');
  const assessment: ParserUpgradeAssessment = { stale: false, resuming: false, pending: [] };
  for (const scope of scopes) {
    let stale = 0;
    let current = 0;
    const watchActive = scope.watchUpgradeActive ?? scope.files.length > 0;
    for (const filePath of scope.files) {
      const row = lookupParseState(watcherLookup, filePath);
      if (!row) continue;
      if (row.parser_version === scope.parserVersion) {
        current++;
        continue;
      }
      assessment.pending.push({ table: 'watched_files', filePath: row.file_path, parsedAt: row.parsed_at });
      if (watchActive) stale++;
    }

    if (scope.importParserVersion !== undefined) {
      const importActive = scope.importUpgradeActive ?? true;
      for (const filePath of scope.importFiles ?? scope.files) {
        const row = lookupParseState(importLookup, filePath);
        if (!row) continue;
        if ((row.parser_version ?? 1) === scope.importParserVersion) {
          current++;
          continue;
        }
        assessment.pending.push({ table: 'import_state', filePath: row.file_path, parsedAt: row.parsed_at });
        if (importActive) stale++;
      }
    }
    if (stale > 0) {
      assessment.stale = true;
      if (current > 0) assessment.resuming = true;
    }
  }
  return assessment;
}

function copyPredatesPendingParses(copy: Database.Database, pending: readonly PendingParse[]): boolean {
  const lookup = (table: PendingParse['table'], column: string) => (
    hasColumns(copy, table, ['file_path', column])
      ? copy.prepare(`SELECT ${column} FROM ${table} WHERE file_path = ?`).pluck()
      : null
  );
  const lookups = {
    watched_files: lookup('watched_files', 'last_parsed_at'),
    import_state: lookup('import_state', 'imported_at'),
  };
  return pending.every(row => lookups[row.table]?.get(row.filePath) === row.parsedAt);
}

export function parserUpgradeHoldsRollbackCopy(
  db: Database.Database,
  scopes: readonly HarnessUpgradeScope[],
): boolean {
  if (!db.name || db.name === ':memory:' || !tracksParserVersions(db)) return false;
  const assessment = assessParserUpgrade(db, scopes);
  if (!assessment.resuming) return false;
  return inspectRollbackCopy(db, copy => {
    if (!copyPredatesPendingParses(copy, assessment.pending)) return false;
    assertBackupIntegrity(copy);
    return true;
  }) ?? false;
}

export function ensureParserUpgradeRollback(
  db: Database.Database,
  scopes: readonly HarnessUpgradeScope[],
): DatabaseBackupResult | null {
  if (!db.name || db.name === ':memory:') return null;
  const assessment = assessParserUpgrade(db, scopes);
  if (!assessment.stale) return null;
  const liveVersion = Number(db.pragma('user_version', { simple: true }));
  const existing = inspectRollbackCopy(db, copy => {
    // WHY: A sweep interrupted under the new version resumes with some files already rewritten;
    // replacing rollback.db then would discard the copy its first run made of the original store.
    if (!assessment.resuming && Number(copy.pragma('user_version', { simple: true })) >= liveVersion) return 'superseded';
    // WHY: A file still waiting for this upgrade that was parsed after the copy shows an older parser
    // kept writing after it, so the copy belongs to an earlier upgrade.
    if (!copyPredatesPendingParses(copy, assessment.pending)) return 'outdated';
    assertBackupIntegrity(copy);
    return 'kept';
  });
  if (existing === 'kept') return null;
  if (existing === 'outdated') {
    console.error(
      `[watcher] replacing the rollback copy at ${rollbackCopyPath(db)}: sessions were parsed after it was taken, `
      + 'so it does not hold the store as it was before this parser upgrade',
    );
  }
  const backup = writeRollbackCopy(db);
  console.error(
    `[watcher] created validated rollback backup at ${backup.output} (${backup.bytes} bytes) before re-parsing `
    + 'sessions under a new parser version; remove it after verifying service health and the re-parsed sessions',
  );
  return backup;
}

function updateVerifiedStamp(db: Database.Database, filePath: string, existing: WatchedFileState, stamp: FileStamp): void {
  if (!hasSameStamp(existing, stamp)) {
    db.prepare('UPDATE watched_files SET file_mtime = ?, file_size = ? WHERE file_path = ?')
      .run(stamp.mtime, stamp.size, filePath);
  }
}

function upsertWatchedFile(
  db: Database.Database,
  filePath: string,
  fileHash: string,
  stamp: FileStamp | undefined,
  status: SyncResult,
  parserVersion = 1,
): void {
  db.prepare(`
    INSERT INTO watched_files (file_path, file_hash, file_mtime, file_size, status, last_parsed_at, parser_version)
    VALUES (?, ?, ?, ?, ?, datetime('now'), ?)
    ON CONFLICT(file_path) DO UPDATE SET
      file_hash = excluded.file_hash,
      file_mtime = excluded.file_mtime,
      file_size = excluded.file_size,
      status = excluded.status,
      last_parsed_at = datetime('now'),
      parser_version = excluded.parser_version
  `).run(filePath, fileHash, stamp?.mtime ?? null, stamp?.size ?? null, status, parserVersion);
}

/**
 * Return currently discoverable transcript files whose cache says parsing
 * succeeded but whose browser projection is absent. Stale cache rows for files
 * no longer on disk and intentionally skipped files are excluded by design.
 */
export function findMissingSessionProjections(
  db: Database.Database,
  currentFilePaths: Iterable<string>,
): string[] {
  const currentFiles = new Set(currentFilePaths);
  if (currentFiles.size === 0) return [];

  const missingRows = db.prepare(`
    SELECT wf.file_path
    FROM watched_files wf
    WHERE wf.status = 'parsed'
      AND NOT EXISTS (
        SELECT 1 FROM browsing_sessions bs WHERE bs.file_path = wf.file_path
      )
  `).all() as MissingProjectionRow[];

  return missingRows
    .map(row => row.file_path)
    .filter(filePath => currentFiles.has(filePath))
    .sort();
}

/**
 * A Claude subagent's task description: Claude Code writes it, with the
 * spawning tool call, to `<agent>.meta.json` beside the subagent's transcript.
 */
function readSubagentDescription(filePath: string): string | null {
  try {
    const meta = JSON.parse(fs.readFileSync(filePath.replace(/\.jsonl$/, '.meta.json'), 'utf-8')) as {
      description?: unknown;
    };
    if (typeof meta.description !== 'string') return null;
    return meta.description.replace(/\s+/g, ' ').trim().slice(0, 200) || null;
  } catch {
    return null;
  }
}

function clearWatchedSessionProjection(db: Database.Database, sessionId: string): boolean {
  const hadRow = db.prepare('SELECT 1 FROM browsing_sessions WHERE id = ?').get(sessionId) !== undefined
    || db.prepare('SELECT 1 FROM messages WHERE session_id = ? LIMIT 1').get(sessionId) !== undefined
    || db.prepare('SELECT 1 FROM session_turns WHERE session_id = ? LIMIT 1').get(sessionId) !== undefined
    || db.prepare('SELECT 1 FROM session_items WHERE session_id = ? LIMIT 1').get(sessionId) !== undefined;
  if (!hadRow) return false;
  clearProjectedSessionStream(db, sessionId);
  db.prepare('DELETE FROM tool_calls WHERE session_id = ?').run(sessionId);
  db.prepare('DELETE FROM messages WHERE session_id = ?').run(sessionId);
  db.prepare('DELETE FROM session_context_observations WHERE session_id = ?').run(sessionId);
  db.prepare('DELETE FROM browsing_sessions WHERE id = ?').run(sessionId);
  return true;
}

function checkClaudeImportDue(
  db: Database.Database,
  filePath: string,
  stamp: DiskStamp,
  importParserVersion: number | undefined,
  preRead?: WatcherImportDue['preRead'],
): WatcherImportDue | undefined {
  if (importParserVersion === undefined) return undefined;
  const checkOptions = { parserVersion: importParserVersion };
  const unchanged = preRead
    ? isUnchanged(filePath, preRead.hash, stamp, checkOptions, db)
    : isUnchangedOnDisk(filePath, stamp, checkOptions, db);
  if (unchanged) return undefined;
  return preRead ? { filePath, stamp, preRead } : { filePath, stamp };
}

export function syncSessionFileDetailed(
  db: Database.Database,
  filePath: string,
  options: SyncOptions = {},
): SyncSessionOutcome {
  let fileHash = 'error';
  let stamp: FileStamp | undefined;
  let existing: WatchedFileState | undefined;
  const expectedParserVersion = options.parserVersion ?? 1;
  try {
    stamp = readFileStamp(filePath);
    existing = getWatchedFileState(db, filePath);
    const versionMismatch = hasWatcherParserUpgrade(existing, expectedParserVersion);
    const replay = Boolean(options.force || versionMismatch);
    if (!replay && canSkipFileRead(existing, stamp, expectedParserVersion)) {
      const importDue = checkClaudeImportDue(db, filePath, stamp, options.importParserVersion);
      return importDue ? { result: 'skipped', importDue } : { result: 'skipped' };
    }

    const bytes = fs.readFileSync(filePath);
    const sessionId = path.basename(filePath, '.jsonl');
    const read = replay
      ? { fileHash: hashBytes(bytes), checkpoint: undefined }
      : readCheckpoint<ClaudeParseState>(db, filePath, sessionId, bytes);
    fileHash = read.fileHash;

    if (!replay && existing?.file_hash === fileHash && existing.status !== 'error') {
      updateVerifiedStamp(db, filePath, existing, stamp);
      const importDue = checkClaudeImportDue(db, filePath, stamp, options.importParserVersion, {
        bytes,
        hash: fileHash,
        stamp,
      });
      return importDue ? { result: 'skipped', importDue } : { result: 'skipped' };
    }

    const chunk = parseTranscript(bytes, sessionId, filePath, parseSessionChunk, read.checkpoint);
    const appendFrom = read.checkpoint?.messageCount;
    const parsed = chunk.parsed;
    if (parsed.metadata.relationship_type === 'subagent' && !parsed.metadata.title) {
      parsed.metadata.title = readSubagentDescription(filePath);
    }

    if (parsed.metadata.message_count === 0) {
      checkpoints.delete(filePath);
      const cleared = db.transaction(() => {
        const didClear = (versionMismatch || existing?.status === 'parsed')
          ? clearWatchedSessionProjection(db, sessionId)
          : false;
        upsertWatchedFile(db, filePath, fileHash, stamp, 'skipped', expectedParserVersion);
        return didClear;
      })();
      if (cleared) safelyMaintainTraceSummaryForSession(sessionId, 'claude session sync', db);
      const importDue = checkClaudeImportDue(db, filePath, stamp, options.importParserVersion, {
        bytes,
        hash: fileHash,
        stamp,
      });
      return {
        result: 'skipped',
        session_id: sessionId,
        parserUpgrade: versionMismatch,
        ...(importDue ? { importDue } : {}),
      };
    }

    const currentStamp = stamp;
    const live = db.transaction(() => {
      if (parsed.metadata.context_window_reported == null) {
        const existingWindow = db.prepare(
          'SELECT context_window_tokens, context_window_source FROM browsing_sessions WHERE id = ?',
        ).get(sessionId) as { context_window_tokens: number | null; context_window_source: string | null } | undefined;
        if (
          existingWindow?.context_window_source === 'reported'
          && existingWindow.context_window_tokens != null
          && existingWindow.context_window_tokens > 0
        ) {
          parsed.metadata.context_window_reported = existingWindow.context_window_tokens;
        }
      }
      const { messagesKept } = insertParsedSession(db, parsed, filePath, currentStamp.size, fileHash, {
        appendFrom,
        forceResetLive: versionMismatch,
      });
      const projection = syncClaudeLiveSession(db, parsed, {
        keptMessages: messagesKept,
        forceResetLive: versionMismatch,
      });
      if (parsed.metadata.mode) setSessionMode(parsed.metadata.session_id, parsed.metadata.mode, db);
      upsertWatchedFile(db, filePath, fileHash, currentStamp, 'parsed', expectedParserVersion);
      return projection;
    })();
    safelyMaintainTraceSummaryForSession(sessionId, 'claude session sync', db);
    settleCheckpoint(db, filePath, bytes, fileHash, chunk);
    const importDue = checkClaudeImportDue(db, filePath, currentStamp, options.importParserVersion, {
      bytes,
      hash: fileHash,
      stamp: currentStamp,
    });

    return {
      result: 'parsed',
      live,
      session_id: sessionId,
      parse: appendFrom === undefined ? 'full' : 'resumed',
      parserUpgrade: versionMismatch,
      ...(importDue ? { importDue } : {}),
    };
  } catch (err) {
    checkpoints.delete(filePath);
    console.error(`[watcher] Failed to sync ${filePath}:`, err);
    try {
      upsertWatchedFile(db, filePath, fileHash, stamp, 'error', existing?.parser_version ?? 1);
    } catch (dbErr) {
      console.error(`[watcher] Failed to record error state for ${filePath}:`, dbErr);
    }
    return { result: 'error' };
  }
}

export function syncSessionFile(db: Database.Database, filePath: string, options: SyncOptions = {}): SyncResult {
  return syncSessionFileDetailed(db, filePath, options).result;
}

export interface SyncStats {
  parsed: number;
  skipped: number;
  errors: number;
  total: number;
  parserUpgrades: number;
}

function syncFiles(
  files: string[],
  syncFile: (filePath: string) => SyncSessionOutcome,
  onOutcome?: (filePath: string, outcome: SyncSessionOutcome) => void,
): SyncStats {
  const stats: SyncStats = { parsed: 0, skipped: 0, errors: 0, total: files.length, parserUpgrades: 0 };
  for (const filePath of files) {
    const outcome = syncFile(filePath);
    stats[outcome.result === 'error' ? 'errors' : outcome.result]++;
    if (outcome.parserUpgrade) stats.parserUpgrades++;
    onOutcome?.(filePath, outcome);
  }
  return stats;
}

async function syncFilesAsync(
  files: string[],
  syncFile: (filePath: string) => SyncSessionOutcome,
  signal?: AbortSignal,
  onOutcome?: (filePath: string, outcome: SyncSessionOutcome) => void,
): Promise<SyncStats> {
  const stats: SyncStats = { parsed: 0, skipped: 0, errors: 0, total: files.length, parserUpgrades: 0 };
  for (const [index, filePath] of files.entries()) {
    if (index > 0 && !signal?.aborted) {
      try {
        await nextTurn(undefined, { signal });
      } catch (error) {
        if (!signal?.aborted) throw error;
      }
    }
    if (signal?.aborted) break;
    const outcome = syncFile(filePath);
    stats[outcome.result === 'error' ? 'errors' : outcome.result]++;
    if (outcome.parserUpgrade) stats.parserUpgrades++;
    onOutcome?.(filePath, outcome);
  }
  return stats;
}

export function syncAllFiles(db: Database.Database, claudeDir: string, options: SyncOptions = {}): SyncStats {
  return syncFiles(
    discoverSessionFiles(claudeDir, options),
    filePath => syncSessionFileDetailed(db, filePath, options),
    options.onOutcome,
  );
}

export function syncAllFilesAsync(db: Database.Database, claudeDir: string, options: AsyncSyncOptions = {}): Promise<SyncStats> {
  const files = options.signal?.aborted ? [] : discoverSessionFiles(claudeDir, options);
  return syncFilesAsync(
    files,
    filePath => syncSessionFileDetailed(db, filePath, options),
    options.signal,
    options.onOutcome,
  );
}

export function discoverCodexSessionFiles(codexHome?: string, options: SyncOptions = {}): string[] {
  const base = codexHome ?? process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex');
  const sessionsDir = path.join(base, 'sessions');
  return discoverCodexRolloutFilesRecursive(sessionsDir, { excludePatterns: options.excludePatterns });
}

/** Single-file live notifications still need the current leaf, including notifications
 * for an ancestor after a new segment was created. Header reads are stat-cached by
 * the shared inventory; a sweep supplies one inventory for all of its files. */
function codexInventoryForFile(filePath: string, options: SyncOptions): CodexRolloutInventory {
  if (options.codexInventory) return options.codexInventory;
  let root = path.dirname(filePath);
  for (let directory = root; path.dirname(directory) !== directory; directory = path.dirname(directory)) {
    if (path.basename(directory) === 'sessions') { root = directory; break; }
  }
  return createCodexRolloutInventory(discoverCodexRolloutFilesRecursive(root, { excludePatterns: options.excludePatterns }));
}

function checkCodexImportDue(
  db: Database.Database,
  filePath: string,
  stamp: DiskStamp,
  inventory: CodexRolloutInventory,
  active: CodexRolloutEntry | undefined,
  members: readonly CodexRolloutEntry[],
  importParserVersion: number | undefined,
  readCache?: ReadonlyMap<string, CodexRolloutRead>,
): WatcherImportDue | undefined {
  if (importParserVersion === undefined) return undefined;
  const checkOptions = { parserVersion: importParserVersion };
  if (isCodexPaginatedFamily(active, members)) {
    let depStamp: string | undefined;
    let fresh: boolean;
    try {
      depStamp = codexRolloutDependencyStamp(members, inventory);
      fresh = members.length > 0 && members.every(member => {
        const state = getImportState(member.filePath, db);
        const memberStamp = readCache?.get(member.filePath) ?? diskStamp(member.filePath);
        return isUnchangedOnDisk(member.filePath, memberStamp, checkOptions, db)
          && state?.file_hash.startsWith(CODEX_LINEAGE_VERSION)
          && state?.file_hash.endsWith(`:${depStamp}`);
      });
    } catch {
      fresh = false;
    }
    if (fresh) return undefined;
    return {
      filePath,
      stamp,
      ...(depStamp ? { familyStamp: depStamp } : {}),
      ...(readCache && readCache.size > 0 ? { codexReadCache: readCache } : {}),
      codexInventory: inventory,
    };
  }

  const cached = readCache?.get(filePath);
  const unchanged = cached
    ? isUnchanged(filePath, cached.hash, stamp, checkOptions, db)
    : isUnchangedOnDisk(filePath, stamp, checkOptions, db);
  if (unchanged) return undefined;
  return {
    filePath,
    stamp,
    ...(readCache && readCache.size > 0 ? { codexReadCache: readCache } : {}),
    codexInventory: inventory,
  };
}

export function syncCodexSessionFileDetailed(
  db: Database.Database,
  filePath: string,
  options: SyncOptions = {},
): SyncSessionOutcome {
  let fileHash = 'error';
  let stamp: FileStamp | undefined;
  let existing: WatchedFileState | undefined;
  const expectedParserVersion = options.parserVersion ?? 1;
  try {
    filePath = path.resolve(filePath);
    const inventory = codexInventoryForFile(filePath, options);
    const entry = inventory.byFilePath.get(filePath)
      ?? (filePath.endsWith(COMPRESSED_ROLLOUT_SUFFIX)
        ? inventory.byFilePath.get(filePath.slice(0, -4))
        : undefined);
    const active = entry ? currentCodexRollout(entry, inventory) : undefined;
    if (active) filePath = active.filePath;
    const members = active ? inventory.bySessionId.get(active.sessionId) ?? [active] : [];
    // WHY: Complete compressed roots have immutable bytes; a history-mode label alone does not imply
    // external dependencies.
    const paginated = isCodexPaginatedFamily(active, members);
    const codexReadCache = new Map<string, CodexRolloutRead>();
    // WHY: Missing ancestry cannot justify replacing a complete stored transcript with a partial
    // parse.
    const history = paginated
      ? resolveCodexRolloutHistory(filePath, {
          inventory,
          readFile: options.importParserVersion !== undefined
            ? target => {
                const resolved = path.resolve(target);
                let cached = codexReadCache.get(resolved);
                if (!cached) {
                  const memberStamp = readFileStamp(resolved);
                  const memberBytes = readTranscriptFile(resolved);
                  cached = {
                    bytes: memberBytes,
                    hash: hashBytes(memberBytes),
                    mtime: memberStamp.mtime,
                    size: memberStamp.size,
                  };
                  codexReadCache.set(resolved, cached);
                }
                return cached.bytes;
              }
            : undefined,
        })
      : undefined;
    const cachedLeaf = codexReadCache.get(filePath);
    const currentStamp = cachedLeaf ? { mtime: cachedLeaf.mtime, size: cachedLeaf.size } : readFileStamp(filePath);
    stamp = currentStamp;
    const rawSessionId = active?.sessionId ?? history?.sessionId;
    const sessionId = decodeCodexSessionId(filePath, rawSessionId);
    existing = getWatchedFileState(db, filePath);
    const storedCapabilities = existing?.status === 'parsed' ? db.prepare(`
      SELECT skill_context_capabilities_json FROM browsing_sessions WHERE id = ?
    `).pluck().get(sessionId) : undefined;
    const refreshContext = existing?.status === 'parsed' && !hasCurrentCodexContextEvidence(storedCapabilities);
    const versionMismatch = hasWatcherParserUpgrade(existing, expectedParserVersion);
    const replay = Boolean(options.force || refreshContext || versionMismatch);
    if (!replay && !paginated && canSkipFileRead(existing, stamp, expectedParserVersion)) {
      const importDue = checkCodexImportDue(
        db,
        filePath,
        currentStamp,
        inventory,
        active,
        members,
        options.importParserVersion,
      );
      return importDue ? { result: 'skipped', importDue } : { result: 'skipped' };
    }
    const bytes = history?.bytes ?? readTranscriptFile(filePath);
    const read = replay
      ? { fileHash: hashBytes(bytes), checkpoint: undefined }
      : readCheckpoint<CodexParseState>(db, filePath, sessionId, bytes);
    fileHash = read.fileHash;
    if (options.importParserVersion !== undefined && !paginated) {
      codexReadCache.set(filePath, {
        bytes,
        hash: fileHash,
        mtime: currentStamp.mtime,
        size: currentStamp.size,
      });
    }

    if (!replay && existing?.file_hash === fileHash && existing.status !== 'error') {
      updateVerifiedStamp(db, filePath, existing, stamp);
      const importDue = checkCodexImportDue(
        db,
        filePath,
        currentStamp,
        inventory,
        active,
        members,
        options.importParserVersion,
        codexReadCache.size > 0 ? codexReadCache : undefined,
      );
      return importDue ? { result: 'skipped', importDue } : { result: 'skipped' };
    }

    const parse: ChunkParser<CodexParseState> = history?.prefixLineCount
      ? (content, id, source, state) => parseCodexSessionChunk(content, id, source, state, {
          inheritedThroughOrdinal: history.ownFromLine - 1,
        })
      : parseCodexSessionChunk;
    const chunk = parseTranscript(bytes, sessionId, filePath, parse, read.checkpoint);
    const appendFrom = read.checkpoint?.messageCount;
    const parsed = chunk.parsed;

    const siblings = members.filter(member => member.filePath !== filePath);
    if (parsed.metadata.message_count === 0) {
      checkpoints.delete(filePath);
      const cleared = db.transaction(() => {
        const didClear = (versionMismatch || existing?.status === 'parsed')
          ? clearWatchedSessionProjection(db, sessionId)
          : false;
        upsertWatchedFile(db, filePath, fileHash, stamp, 'skipped', expectedParserVersion);
        for (const sibling of siblings) {
          upsertWatchedFile(db, sibling.filePath, fileHash, undefined, 'skipped', expectedParserVersion);
        }
        return didClear;
      })();
      for (const sibling of siblings) checkpoints.delete(sibling.filePath);
      if (cleared) safelyMaintainTraceSummaryForSession(sessionId, 'codex session sync', db);
      const importDue = checkCodexImportDue(
        db,
        filePath,
        currentStamp,
        inventory,
        active,
        members,
        options.importParserVersion,
        codexReadCache.size > 0 ? codexReadCache : undefined,
      );
      return {
        result: 'skipped',
        session_id: sessionId,
        parserUpgrade: versionMismatch,
        ...(importDue ? { importDue } : {}),
      };
    }

    const live = db.transaction(() => {
      const staleRows = db.prepare(`
        SELECT id FROM browsing_sessions
        WHERE agent = 'codex' AND file_path = ? AND id != ?
      `).all(filePath, sessionId) as Array<{ id: string }>;
      for (const stale of staleRows) {
        db.prepare('UPDATE OR IGNORE pinned_messages SET session_id = ? WHERE session_id = ?').run(sessionId, stale.id);
        db.prepare('DELETE FROM pinned_messages WHERE session_id = ?').run(stale.id);
        db.prepare('UPDATE OR IGNORE session_expected_skill_realizations SET session_id = ? WHERE session_id = ?')
          .run(sessionId, stale.id);
        db.prepare('DELETE FROM session_expected_skill_realizations WHERE session_id = ?').run(stale.id);
        db.prepare('UPDATE browsing_sessions SET parent_session_id = ? WHERE parent_session_id = ?').run(sessionId, stale.id);
        db.prepare('UPDATE tool_calls SET subagent_session_id = ? WHERE subagent_session_id = ?').run(sessionId, stale.id);
        db.prepare('DELETE FROM session_trace_summary WHERE session_id = ?').run(stale.id);
        db.prepare('INSERT OR IGNORE INTO retired_session_aliases (legacy_session_id, canonical_session_id) VALUES (?, ?)')
          .run(stale.id, sessionId);
        clearWatchedSessionProjection(db, stale.id);
      }
      const { messagesKept } = insertParsedSession(db, parsed, filePath, currentStamp.size, fileHash, {
        appendFrom,
        forceResetLive: versionMismatch,
      });
      const projection = syncCodexLiveSession(db, parsed, {
        keptMessages: messagesKept,
        forceResetLive: versionMismatch,
      });
      if (parsed.metadata.mode) {
        setSessionMode(sessionId, parsed.metadata.mode, db);
      }
      upsertWatchedFile(db, filePath, fileHash, currentStamp, 'parsed', expectedParserVersion);
      for (const sibling of siblings) {
        // WHY: The stored hash covers the active history, not this sibling's own file bytes.
        upsertWatchedFile(db, sibling.filePath, fileHash, undefined, 'skipped', expectedParserVersion);
      }
      return projection;
    })();
    for (const sibling of siblings) checkpoints.delete(sibling.filePath);
    safelyMaintainTraceSummaryForSession(sessionId, 'codex session sync', db);
    settleCheckpoint(db, filePath, bytes, fileHash, chunk);
    const importDue = checkCodexImportDue(
      db,
      filePath,
      currentStamp,
      inventory,
      active,
      members,
      options.importParserVersion,
      codexReadCache.size > 0 ? codexReadCache : undefined,
    );

    return {
      result: 'parsed',
      live,
      session_id: sessionId,
      parse: appendFrom === undefined ? 'full' : 'resumed',
      parserUpgrade: versionMismatch,
      ...(importDue ? { importDue } : {}),
    };
  } catch (err) {
    checkpoints.delete(filePath);
    console.error(`[watcher] Failed to sync Codex ${filePath}:`, err);
    try {
      upsertWatchedFile(db, filePath, fileHash, stamp, 'error', existing?.parser_version ?? 1);
    } catch (dbErr) {
      console.error(`[watcher] Failed to record error state for ${filePath}:`, dbErr);
    }
    return { result: 'error' };
  }
}

export function syncCodexSessionFile(db: Database.Database, filePath: string, options: SyncOptions = {}): SyncResult {
  return syncCodexSessionFileDetailed(db, filePath, options).result;
}

function createCodexSweep(
  db: Database.Database,
  options: SyncOptions,
  codexInventory: CodexRolloutInventory,
): (filePath: string) => SyncSessionOutcome {
  const syncedLeaves = new Set<string>();
  return filePath => {
    const entry = codexInventory.byFilePath.get(path.resolve(filePath));
    let target = filePath;
    try {
      if (entry) target = currentCodexRollout(entry, codexInventory).filePath;
    } catch {
      // WHY: Detailed sync records this lookup failure for both batch scans and single-file
      // notifications.
    }
    if (syncedLeaves.has(target)) return { result: 'skipped' };
    syncedLeaves.add(target);
    return syncCodexSessionFileDetailed(db, filePath, { ...options, codexInventory });
  };
}

export function syncAllCodexFiles(db: Database.Database, codexHome?: string, options: SyncOptions = {}): SyncStats {
  const files = discoverCodexSessionFiles(codexHome, options);
  return syncFiles(files, createCodexSweep(db, options, createCodexRolloutInventory(files)), options.onOutcome);
}

export async function syncAllCodexFilesAsync(db: Database.Database, codexHome?: string, options: AsyncSyncOptions = {}): Promise<SyncStats> {
  const files = options.signal?.aborted ? [] : discoverCodexSessionFiles(codexHome, options);
  const inventory = await createCodexRolloutInventoryAsync(files, options.signal);
  return syncFilesAsync(files, createCodexSweep(db, options, inventory), options.signal, options.onOutcome);
}

export function hashAntigravityDb(filePath: string, options?: AntigravityHashOptions): string {
  return hashAntigravityWatcher(filePath, options);
}

function deleteStaleAntigravityWatchedFiles(db: Database.Database, filePath: string, sessionId: string): void {
  const suffixPosix = `/${sessionId}.db`;
  const suffixWin = `\\${sessionId}.db`;
  const exactName = `${sessionId}.db`;
  db.prepare(`
    DELETE FROM watched_files
    WHERE file_path != ?
      AND (
        file_path = ?
        OR (length(file_path) >= ? AND substr(file_path, -?) = ?)
        OR (length(file_path) >= ? AND substr(file_path, -?) = ?)
      )
  `).run(
    filePath,
    exactName,
    suffixPosix.length,
    suffixPosix.length,
    suffixPosix,
    suffixWin.length,
    suffixWin.length,
    suffixWin,
  );
}

export function syncAntigravitySessionFileDetailed(
  db: Database.Database,
  filePath: string,
  options: SyncOptions = {},
): SyncSessionOutcome {
  let watcherHash = 'error';
  let stamp: FileStamp | undefined;
  let existing: WatchedFileState | undefined;
  const expectedWatcherVersion = options.parserVersion ?? 1;
  const shouldImport = options.importParserVersion !== undefined;
  const expectedImportVersion = options.importParserVersion;
  try {
    stamp = readFileStamp(filePath);
    const hashes = computeAntigravityHashes(filePath, {
      summaryLoader: options.antigravitySummaryLoader,
      retryDelaysMs: options.sqliteReadOptions?.retryDelaysMs,
      busyTimeoutMs: options.sqliteReadOptions?.busyTimeoutMs,
      throwOnError: true,
    });
    watcherHash = hashes.watcherHash;
    const importHash = hashes.importHash;

    const sessionId = path.basename(filePath, '.db');
    const previousSessionRow = db.prepare(
      'SELECT file_path FROM browsing_sessions WHERE id = ?',
    ).get(sessionId) as { file_path: string | null } | undefined;
    const sessionPointsElsewhere = Boolean(
      previousSessionRow?.file_path && previousSessionRow.file_path !== filePath,
    );

    existing = getWatchedFileState(db, filePath);
    const existingImport = shouldImport ? getImportState(filePath, db) : undefined;
    const watchedVersionMismatch = hasWatcherParserUpgrade(existing, expectedWatcherVersion);
    const importVersionMismatch = shouldImport
      && hasImportParserUpgrade(existingImport, expectedImportVersion!);
    const parserUpgrade = watchedVersionMismatch || importVersionMismatch;
    const watcherUpToDate = !options.force
      && !sessionPointsElsewhere
      && existing !== undefined
      && existing.file_hash === watcherHash
      && existing.status !== 'error'
      && !watchedVersionMismatch;
    const importUpToDate = !shouldImport || (
      !options.force
      && existingImport !== undefined
      && existingImport.file_hash === importHash
      && !importVersionMismatch
    );

    if (watcherUpToDate && importUpToDate) {
      updateVerifiedStamp(db, filePath, existing!, stamp);
      return { result: 'skipped' };
    }

    // WHY: An older import record left as it is reads as an unfinished parser upgrade, so every start
    // would copy or re-check the whole store.
    const refreshEmptyImport = () => {
      if (existingImport && !importUpToDate) {
        upsertAntigravityImportState(db, filePath, importHash, 0, expectedImportVersion);
      }
    };

    const summarySnapshotOption = hashes.summaryLoaded
      ? { preloadedSummary: hashes.summary }
      : { summaryLoader: options.antigravitySummaryLoader };

    if (watcherUpToDate && !importUpToDate) {
      const snapshot = readAntigravityConversationSnapshot(filePath, {
        includeTranscript: false,
        includeSummary: true,
        retryDelaysMs: options.sqliteReadOptions?.retryDelaysMs,
        busyTimeoutMs: options.sqliteReadOptions?.busyTimeoutMs,
        throwOnError: true,
        ...summarySnapshotOption,
      });
      const hasEvents = snapshot.steps.length > 0 || snapshot.generations.length > 0;
      if (!hasEvents && existing!.status === 'skipped') {
        refreshEmptyImport();
        updateVerifiedStamp(db, filePath, existing!, stamp);
        return {
          result: 'skipped',
          session_id: sessionId,
          parserUpgrade: importVersionMismatch,
        };
      }
      const ingested = ingestAntigravitySnapshot(db, snapshot, {
        importStateHash: importHash,
        parserVersion: expectedImportVersion,
      });
      updateVerifiedStamp(db, filePath, existing!, stamp);
      return {
        result: 'skipped',
        session_id: sessionId,
        ingestedEvents: ingested.ingestedEvents,
        sessionStatus: ingested.sessionStatus,
        parserUpgrade: importVersionMismatch,
      };
    }

    const snapshot = readAntigravityConversationSnapshot(filePath, {
      includeTranscript: true,
      includeSummary: true,
      retryDelaysMs: options.sqliteReadOptions?.retryDelaysMs,
      busyTimeoutMs: options.sqliteReadOptions?.busyTimeoutMs,
      throwOnError: true,
      ...summarySnapshotOption,
      ...(hashes.preReadTranscript ? { preReadTranscript: hashes.preReadTranscript } : {}),
    });
    const rawParsed = antigravitySnapshotToParsedSession(snapshot);
    const hasEvents = snapshot.steps.length > 0 || snapshot.generations.length > 0;

    if (rawParsed.messages.length === 0 && (!shouldImport || !hasEvents)) {
      const cleared = db.transaction(() => {
        const didClear = (watchedVersionMismatch || existing?.status === 'parsed' || sessionPointsElsewhere)
          ? clearWatchedSessionProjection(db, sessionId)
          : false;
        refreshEmptyImport();
        upsertWatchedFile(db, filePath, watcherHash, stamp, 'skipped', expectedWatcherVersion);
        deleteStaleAntigravityWatchedFiles(db, filePath, sessionId);
        return didClear;
      })();
      if (cleared) safelyMaintainTraceSummaryForSession(sessionId, 'antigravity session sync', db);
      return { result: 'skipped', session_id: sessionId, parserUpgrade };
    }

    const ingested = !importUpToDate
      ? ingestAntigravitySnapshot(db, snapshot, {
          importStateHash: importHash,
          parserVersion: expectedImportVersion,
        })
      : undefined;

    const currentStamp = stamp;
    const { live, integration_mode, fidelity } = db.transaction(() => {
      let projection: ClaudeLiveSyncResult | undefined;
      let mode = 'antigravity-sqlite';
      let nextFidelity: ProjectionFidelity = 'summary';
      if (rawParsed.messages.length > 0) {
        if (rawParsed.metadata.context_window_reported == null) {
          const existingWindow = db.prepare(
            'SELECT context_window_tokens, context_window_source FROM browsing_sessions WHERE id = ?',
          ).get(sessionId) as { context_window_tokens: number | null; context_window_source: string | null } | undefined;
          if (
            existingWindow?.context_window_source === 'reported'
            && existingWindow.context_window_tokens != null
            && existingWindow.context_window_tokens > 0
          ) {
            rawParsed.metadata.context_window_reported = existingWindow.context_window_tokens;
          }
        }
        const { messagesKept } = insertParsedSession(db, rawParsed, filePath, currentStamp.size, watcherHash, {
          forceResetLive: watchedVersionMismatch,
        });
        projection = syncAntigravityLiveSession(db, rawParsed, {
          keptMessages: messagesKept,
          forceResetLive: watchedVersionMismatch,
        });
        nextFidelity = rawParsed.metadata.fidelity === 'full' ? 'full' : 'summary';
        mode = rawParsed.metadata.integration_mode
          ?? (nextFidelity === 'full' ? 'antigravity-transcript' : 'antigravity-sqlite');
      } else if (watchedVersionMismatch || existing?.status === 'parsed' || sessionPointsElsewhere) {
        clearWatchedSessionProjection(db, sessionId);
      }
      upsertWatchedFile(db, filePath, watcherHash, currentStamp, 'parsed', expectedWatcherVersion);
      deleteStaleAntigravityWatchedFiles(db, filePath, sessionId);
      return { live: projection, integration_mode: mode, fidelity: nextFidelity };
    })();
    safelyMaintainTraceSummaryForSession(sessionId, 'antigravity session sync', db);

    return {
      result: 'parsed',
      live,
      session_id: sessionId,
      integration_mode,
      fidelity,
      ingestedEvents: ingested?.ingestedEvents,
      sessionStatus: ingested?.sessionStatus,
      parserUpgrade,
    };
  } catch (err) {
    const retryable = isRetryableSqliteError(err);
    const fastFail = options.sqliteReadOptions?.retryDelaysMs !== undefined
      && options.sqliteReadOptions.retryDelaysMs.length === 0;
    if (!retryable || !fastFail) {
      console.error(`[watcher] Failed to sync Antigravity ${filePath}:`, err);
      try {
        upsertWatchedFile(db, filePath, watcherHash, stamp, 'error', existing?.parser_version ?? 1);
      } catch (dbErr) {
        console.error(`[watcher] Failed to record error state for ${filePath}:`, dbErr);
      }
    }
    return retryable ? { result: 'error', retryable: true } : { result: 'error' };
  }
}

export function discoverAntigravitySessionFiles(
  dir?: string | readonly string[],
  options: SyncOptions = {},
): string[] {
  return discoverAntigravityLogs(dir, {
    excludePatterns: options.excludePatterns,
    sqliteReadOptions: options.sqliteReadOptions,
  });
}

export function syncAllAntigravityFiles(
  db: Database.Database,
  dir?: string | readonly string[],
  options: SyncOptions = {},
): SyncStats {
  const antigravitySummaryLoader = options.antigravitySummaryLoader ?? createAntigravitySummaryLoader(options.sqliteReadOptions);
  const sweepOptions = { ...options, antigravitySummaryLoader };
  return syncFiles(
    discoverAntigravitySessionFiles(dir, options),
    filePath => syncAntigravitySessionFileDetailed(db, filePath, sweepOptions),
    options.onOutcome,
  );
}

export function syncAllAntigravityFilesAsync(
  db: Database.Database,
  dir?: string | readonly string[],
  options: AsyncSyncOptions = {},
): Promise<SyncStats> {
  const files = options.signal?.aborted ? [] : discoverAntigravitySessionFiles(dir, options);
  const antigravitySummaryLoader = options.antigravitySummaryLoader ?? createAntigravitySummaryLoader(options.sqliteReadOptions);
  const sweepOptions = { ...options, antigravitySummaryLoader };
  return syncFilesAsync(
    files,
    filePath => syncAntigravitySessionFileDetailed(db, filePath, sweepOptions),
    options.signal,
    options.onOutcome,
  );
}

export function syncAllAntigravitySessions(
  db: Database.Database,
  dir?: string | readonly string[],
  options: SyncOptions = {},
): SyncStats {
  return syncAllAntigravityFiles(db, dir, options);
}
