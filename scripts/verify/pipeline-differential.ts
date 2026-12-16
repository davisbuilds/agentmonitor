import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type { HarnessAdapter } from '../../src/harnesses/types.js';
import type { SyncSessionOutcome } from '../../src/watcher/index.js';

export const PIPELINES_DIR = 'pipelines';
export const PIPELINES_COPY_DIR = 'pipelines-copy';
export const PIPELINES_COPY = `${PIPELINES_COPY_DIR}/agentmonitor.db`;
export const PIPELINES_TABLES = [
  'events',
  'sessions',
  'import_state',
  'browsing_sessions',
  'messages',
  'tool_calls',
  'session_turns',
  'session_items',
  'watched_files',
  'session_trace_summary',
] as const;
export const PIPELINES_MODES = ['clean', 'incremental', 'steady'] as const;

export type PipelineTable = typeof PIPELINES_TABLES[number];
export type PipelineMode = typeof PIPELINES_MODES[number];

export const FIXED_EPOCH_MS = Date.UTC(2035, 0, 1);
export const FIXED_FILE_MTIME_SEC = Math.floor(FIXED_EPOCH_MS / 1000) - 3600;

const CHUNK_CLOCK_STEP_MS = 35_000;
const SQL_BATCH_SIZE = 400;
const MISMATCH_LIMIT = 200;

export interface PipelineRowEntry {
  key: string;
  sha: string;
  fields: Record<string, string>;
}

export interface PipelineCoverage {
  corpus_sessions: number;
  claude_sessions: number;
  codex_sessions: number;
  antigravity_sessions: number;
  claude_files: number;
  codex_files: number;
  codex_archived_files: number;
  antigravity_files: number;
  incremental_chunks: number;
  incremental_split_lines: number;
  steady_writes: number;
}

export interface PipelineTableCounts {
  clean: Record<PipelineTable, number>;
  incremental: Record<PipelineTable, number>;
  steady: Record<PipelineTable, number>;
}

export interface RecordPipelinesDeps {
  initSchema: () => void;
  getDb: () => Database.Database;
  closeDb: () => void;
  clearParseCheckpoints: () => void;
  resetAntigravityHashCache?: () => void;
  claudeAdapter: HarnessAdapter;
  codexAdapter: HarnessAdapter;
  antigravityAdapter?: HarnessAdapter;
  syncWatchedFileNow: (
    adapter: HarnessAdapter,
    filePath: string,
    db?: Database.Database,
    options?: { importScheduler?: { stop(): void } | null },
  ) => SyncSessionOutcome;
  createImportScheduler?: (now: () => number) => { stop(): void };
  fileSourceKey: (filePath: string) => string;
  readTranscriptFile: (filePath: string) => Buffer;
  transcriptBaseName: (filePath: string) => string;
  extractCanonicalCodexSessionId: (baseName: string) => string;
  normalizeCodexSessionId: (id: string) => string;
}

export interface RecordPipelinesOptions {
  snapshotCopyPath: string;
  copyDir: string;
  corpusDir: string;
  outputDir: string;
  deps: RecordPipelinesDeps;
}

interface CorpusFile {
  provider: 'claude' | 'codex';
  srcPath: string;
  workPath: string;
  relPath: string;
  compressed: boolean;
  archived: boolean;
}

interface AntigravityCorpusFile {
  provider: 'antigravity';
  sessionId: string;
  srcDbPath: string;
  workDbPath: string;
  relPath: string;
  srcTranscriptPath: string | null;
  workTranscriptPath: string | null;
  srcCompactTranscriptPath: string | null;
  workCompactTranscriptPath: string | null;
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const fieldDigest = (value: unknown) => sha256(JSON.stringify(value ?? null)).slice(0, 16);

function cloneDbFile(src: string, dst: string): void {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    fs.rmSync(dst + suffix, { force: true });
  }
  try {
    fs.copyFileSync(src, dst, fs.constants.COPYFILE_FICLONE);
  } catch {
    fs.copyFileSync(src, dst);
  }
  fs.chmodSync(dst, 0o600);
}

function listFilesRecursive(root: string, accept: (name: string) => boolean): string[] {
  if (!fs.existsSync(root)) return [];
  const results: string[] = [];
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && accept(entry.name)) results.push(full);
    }
  }
  return results.sort();
}

function toPosixRel(root: string, target: string): string {
  return path.relative(root, target).split(path.sep).join('/');
}

function prepareCorpusManifest(sourceCorpusDir: string, workCorpusDir: string): {
  claudeDir: string;
  codexDir: string;
  antigravityDir: string;
  claudeFiles: CorpusFile[];
  codexFiles: CorpusFile[];
  codexArchivedFiles: CorpusFile[];
  antigravityFiles: AntigravityCorpusFile[];
  antigravitySummarySrc: string | null;
  configSrc: string | null;
} {
  const claudeDir = path.join(workCorpusDir, 'claude');
  const codexDir = path.join(workCorpusDir, 'codex');
  const antigravityDir = path.join(workCorpusDir, 'antigravity');
  fs.mkdirSync(path.join(claudeDir, 'projects'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(codexDir, 'sessions'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(antigravityDir, 'conversations'), { recursive: true, mode: 0o700 });

  const claudeFiles: CorpusFile[] = [];
  const srcClaude = path.join(sourceCorpusDir, 'claude');
  if (fs.existsSync(srcClaude)) {
    const srcProjects = path.join(srcClaude, 'projects');
    for (const srcPath of listFilesRecursive(srcProjects, name => name.endsWith('.jsonl'))) {
      const relUnderProjects = path.relative(srcProjects, srcPath);
      const workPath = path.join(claudeDir, 'projects', relUnderProjects);
      claudeFiles.push({
        provider: 'claude',
        srcPath,
        workPath,
        relPath: toPosixRel(workCorpusDir, workPath),
        compressed: false,
        archived: false,
      });
    }
    for (const entry of fs.readdirSync(srcClaude, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      const srcPath = path.join(srcClaude, entry.name);
      const workPath = path.join(claudeDir, 'projects', 'corpus', entry.name);
      claudeFiles.push({
        provider: 'claude',
        srcPath,
        workPath,
        relPath: toPosixRel(workCorpusDir, workPath),
        compressed: false,
        archived: false,
      });
    }
  }
  claudeFiles.sort((a, b) => a.relPath.localeCompare(b.relPath));

  const isCodexTranscript = (name: string) => name.endsWith('.jsonl') || name.endsWith('.jsonl.zst');
  const codexFiles: CorpusFile[] = [];
  const codexArchivedFiles: CorpusFile[] = [];
  const srcCodex = path.join(sourceCorpusDir, 'codex');
  if (fs.existsSync(srcCodex)) {
    const srcSessions = path.join(srcCodex, 'sessions');
    for (const srcPath of listFilesRecursive(srcSessions, isCodexTranscript)) {
      const relUnderSessions = path.relative(srcSessions, srcPath);
      const workPath = path.join(codexDir, 'sessions', relUnderSessions);
      codexFiles.push({
        provider: 'codex',
        srcPath,
        workPath,
        relPath: toPosixRel(workCorpusDir, workPath),
        compressed: srcPath.endsWith('.jsonl.zst'),
        archived: false,
      });
    }
    const srcArchived = path.join(srcCodex, 'archived_sessions');
    for (const srcPath of listFilesRecursive(srcArchived, isCodexTranscript)) {
      const relUnderArchived = path.relative(srcArchived, srcPath);
      const workPath = path.join(codexDir, 'archived_sessions', relUnderArchived);
      codexArchivedFiles.push({
        provider: 'codex',
        srcPath,
        workPath,
        relPath: toPosixRel(workCorpusDir, workPath),
        compressed: srcPath.endsWith('.jsonl.zst'),
        archived: true,
      });
    }
  }
  codexFiles.sort((a, b) => a.relPath.localeCompare(b.relPath));
  codexArchivedFiles.sort((a, b) => a.relPath.localeCompare(b.relPath));

  const candidateConfig = path.join(srcCodex, 'config.toml');
  const configSrc = fs.existsSync(candidateConfig) && fs.statSync(candidateConfig).isFile()
    ? candidateConfig
    : null;

  const antigravityFiles: AntigravityCorpusFile[] = [];
  const srcAntigravity = path.join(sourceCorpusDir, 'antigravity');
  if (fs.existsSync(srcAntigravity)) {
    const srcConversations = path.join(srcAntigravity, 'conversations');
    for (const srcDbPath of listFilesRecursive(srcConversations, name => name.endsWith('.db'))) {
      const relUnderConversations = path.relative(srcConversations, srcDbPath);
      const workDbPath = path.join(antigravityDir, 'conversations', relUnderConversations);
      const sessionId = path.basename(srcDbPath, '.db');
      const srcLogsDir = path.join(srcAntigravity, 'brain', sessionId, '.system_generated', 'logs');
      const workLogsDir = path.join(antigravityDir, 'brain', sessionId, '.system_generated', 'logs');
      const fullCandidate = path.join(srcLogsDir, 'transcript_full.jsonl');
      const compactCandidate = path.join(srcLogsDir, 'transcript.jsonl');
      const hasFull = fs.existsSync(fullCandidate) && fs.statSync(fullCandidate).isFile();
      const hasCompact = fs.existsSync(compactCandidate) && fs.statSync(compactCandidate).isFile();
      antigravityFiles.push({
        provider: 'antigravity',
        sessionId,
        srcDbPath,
        workDbPath,
        relPath: toPosixRel(workCorpusDir, workDbPath),
        srcTranscriptPath: hasFull ? fullCandidate : null,
        workTranscriptPath: hasFull ? path.join(workLogsDir, 'transcript_full.jsonl') : null,
        srcCompactTranscriptPath: hasCompact ? compactCandidate : null,
        workCompactTranscriptPath: hasCompact ? path.join(workLogsDir, 'transcript.jsonl') : null,
      });
    }
  }
  antigravityFiles.sort((a, b) => a.relPath.localeCompare(b.relPath));

  const candidateSummary = path.join(srcAntigravity, 'conversation_summaries.db');
  const antigravitySummarySrc = fs.existsSync(candidateSummary) && fs.statSync(candidateSummary).isFile()
    ? candidateSummary
    : null;

  return {
    claudeDir,
    codexDir,
    antigravityDir,
    claudeFiles,
    codexFiles,
    codexArchivedFiles,
    antigravityFiles,
    antigravitySummarySrc,
    configSrc,
  };
}

function copyFilePinned(srcPath: string, dstPath: string, mtimeSec: number): void {
  fs.mkdirSync(path.dirname(dstPath), { recursive: true, mode: 0o700 });
  fs.copyFileSync(srcPath, dstPath);
  fs.utimesSync(dstPath, mtimeSec, mtimeSec);
}

function copySqliteWithOptionalWal(srcDbPath: string, dstDbPath: string, mtimeSec: number): void {
  copyFilePinned(srcDbPath, dstDbPath, mtimeSec);
  const srcWal = `${srcDbPath}-wal`;
  if (fs.existsSync(srcWal) && fs.statSync(srcWal).size > 0) {
    copyFilePinned(srcWal, `${dstDbPath}-wal`, mtimeSec);
  }
}

function populateAntigravitySummary(antigravityDir: string, summarySrc: string | null, mtimeSec: number): void {
  if (!summarySrc) return;
  copySqliteWithOptionalWal(summarySrc, path.join(antigravityDir, 'conversation_summaries.db'), mtimeSec);
}

function populateAntigravityFiles(files: readonly AntigravityCorpusFile[], mtimeSec: number): void {
  for (const file of files) {
    copySqliteWithOptionalWal(file.srcDbPath, file.workDbPath, mtimeSec);
    if (file.srcTranscriptPath && file.workTranscriptPath) {
      copyFilePinned(file.srcTranscriptPath, file.workTranscriptPath, mtimeSec);
    }
    if (file.srcCompactTranscriptPath && file.workCompactTranscriptPath) {
      copyFilePinned(file.srcCompactTranscriptPath, file.workCompactTranscriptPath, mtimeSec);
    }
  }
}

function writeCodexConfig(codexDir: string, configSrc: string | null): void {
  const dst = path.join(codexDir, 'config.toml');
  if (configSrc) fs.copyFileSync(configSrc, dst);
  else fs.writeFileSync(dst, '');
  fs.utimesSync(dst, FIXED_FILE_MTIME_SEC, FIXED_FILE_MTIME_SEC);
}

function populateFiles(files: readonly CorpusFile[], mtimeSec: number): void {
  for (const file of files) {
    fs.mkdirSync(path.dirname(file.workPath), { recursive: true, mode: 0o700 });
    fs.copyFileSync(file.srcPath, file.workPath);
    fs.utimesSync(file.workPath, mtimeSec, mtimeSec);
  }
}

function collectCorpusSessions(
  files: readonly CorpusFile[],
  antigravityFiles: readonly AntigravityCorpusFile[],
  deps: RecordPipelinesDeps,
): { all: Set<string>; claude: Set<string>; codex: Set<string>; antigravity: Set<string> } {
  const all = new Set<string>();
  const claude = new Set<string>();
  const codex = new Set<string>();
  const antigravity = new Set<string>();
  for (const file of antigravityFiles) {
    all.add(file.sessionId);
    antigravity.add(file.sessionId);
  }
  for (const file of files) {
    const base = deps.transcriptBaseName(file.workPath);
    const content = deps.readTranscriptFile(file.srcPath).toString('utf8');
    if (file.provider === 'claude') {
      all.add(base);
      claude.add(base);
      for (const line of content.split('\n')) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as { sessionId?: unknown };
          if (typeof parsed.sessionId === 'string' && parsed.sessionId.trim()) {
            const id = parsed.sessionId.trim();
            all.add(id);
            claude.add(id);
          }
        } catch {
          // WHY: Malformed fixture lines are valid inputs for the pipeline and are skipped during ID discovery.
        }
      }
    } else {
      const canonicalFromName = deps.extractCanonicalCodexSessionId(base);
      all.add(base);
      all.add(canonicalFromName);
      if (!file.archived) codex.add(canonicalFromName);
      for (const line of content.split('\n')) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as { type?: unknown; payload?: { id?: unknown } };
          if (parsed.type === 'session_meta' && typeof parsed.payload?.id === 'string' && parsed.payload.id.trim()) {
            const raw = parsed.payload.id.trim();
            const normalized = deps.normalizeCodexSessionId(raw);
            all.add(raw);
            all.add(normalized);
            if (!file.archived) codex.add(normalized);
          }
        } catch {
          // WHY: Malformed fixture lines are valid inputs for the pipeline and are skipped during ID discovery.
        }
      }
    }
  }
  return { all, claude, codex, antigravity };
}

function forEachBatch<T>(items: readonly T[], fn: (batch: readonly T[]) => void): void {
  for (let i = 0; i < items.length; i += SQL_BATCH_SIZE) {
    const batch = items.slice(i, i + SQL_BATCH_SIZE);
    if (batch.length > 0) fn(batch);
  }
}

function queryInBatches<Row>(
  db: Database.Database,
  buildSql: (placeholders: string) => string,
  values: readonly string[],
): Row[] {
  const rows: Row[] = [];
  forEachBatch(values, batch => {
    const placeholders = batch.map(() => '?').join(', ');
    rows.push(...(db.prepare(buildSql(placeholders)).all(...batch) as Row[]));
  });
  return rows;
}

function clearCorpusState(
  db: Database.Database,
  expectedDbPath: string,
  sessionIds: readonly string[],
  workFilePaths: readonly string[],
): void {
  assert.equal(fs.realpathSync(db.name), fs.realpathSync(expectedDbPath), 'pipelines probe must write only its working snapshot copy');
  const existingPaths = sessionIds.length > 0
    ? queryInBatches<{ file_path: string }>(
        db,
        ph => `SELECT DISTINCT file_path FROM browsing_sessions WHERE id IN (${ph}) AND file_path IS NOT NULL`,
        sessionIds,
      ).map(row => row.file_path)
    : [];
  const allFilePaths = [...new Set([...workFilePaths, ...existingPaths])];

  db.transaction(() => {
    forEachBatch(sessionIds, batch => {
      const ph = batch.map(() => '?').join(', ');
      db.prepare(`DELETE FROM events WHERE session_id IN (${ph}) AND source = 'import'`).run(...batch);
      db.prepare(`DELETE FROM sessions WHERE id IN (${ph}) AND NOT EXISTS (SELECT 1 FROM events e WHERE e.session_id = sessions.id)`).run(...batch);
      db.prepare(`DELETE FROM browsing_sessions WHERE id IN (${ph})`).run(...batch);
      db.prepare(`DELETE FROM messages WHERE session_id IN (${ph})`).run(...batch);
      db.prepare(`DELETE FROM tool_calls WHERE session_id IN (${ph})`).run(...batch);
      db.prepare(`DELETE FROM session_items WHERE session_id IN (${ph})`).run(...batch);
      db.prepare(`DELETE FROM session_turns WHERE session_id IN (${ph})`).run(...batch);
      db.prepare(`DELETE FROM session_trace_summary WHERE session_id IN (${ph})`).run(...batch);
      db.prepare(`DELETE FROM session_context_observations WHERE session_id IN (${ph})`).run(...batch);
    });
    forEachBatch(allFilePaths, batch => {
      const ph = batch.map(() => '?').join(', ');
      db.prepare(`DELETE FROM import_state WHERE file_path IN (${ph})`).run(...batch);
      db.prepare(`DELETE FROM watched_files WHERE file_path IN (${ph})`).run(...batch);
    });
  })();
}

function findUtf8SafeMidpoint(buf: Buffer, start: number, contentEnd: number): number {
  let mid = start + Math.max(1, Math.floor((contentEnd - start) / 2));
  while (mid > start + 1 && (buf[mid] & 0xc0) === 0x80) mid--;
  if ((buf[mid] & 0xc0) === 0x80) {
    while (mid < contentEnd - 1 && (buf[mid] & 0xc0) === 0x80) mid++;
  }
  return mid;
}

export function splitTranscriptIntoChunks(raw: Buffer, compressed: boolean): { chunks: Buffer[]; hasSplitLine: boolean } {
  if (compressed || raw.length === 0) return { chunks: [raw], hasSplitLine: false };
  const spans: Array<{ start: number; contentEnd: number; end: number }> = [];
  let lineStart = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === 0x0a) {
      const contentEnd = i > lineStart && raw[i - 1] === 0x0d ? i - 1 : i;
      spans.push({ start: lineStart, contentEnd, end: i + 1 });
      lineStart = i + 1;
    }
  }
  if (lineStart < raw.length) {
    spans.push({ start: lineStart, contentEnd: raw.length, end: raw.length });
  }

  if (spans.length >= 3) {
    const split1 = Math.max(1, Math.floor(spans.length / 3));
    const split2 = Math.max(split1 + 1, Math.floor((spans.length * 2) / 3));
    const target = spans[split1];
    const hasSplitLine = target.contentEnd - target.start >= 2;
    const cut1 = hasSplitLine ? findUtf8SafeMidpoint(raw, target.start, target.contentEnd) : target.end;
    const cut2 = spans[split2 - 1].end;
    if (cut1 < cut2 && cut2 < raw.length) {
      return {
        chunks: [raw.subarray(0, cut1), raw.subarray(cut1, cut2), raw.subarray(cut2)],
        hasSplitLine,
      };
    }
  }

  if (spans.length >= 2) {
    const target = spans[1];
    if (target.contentEnd - target.start >= 2) {
      const cut = findUtf8SafeMidpoint(raw, target.start, target.contentEnd);
      return { chunks: [raw.subarray(0, cut), raw.subarray(cut)], hasSplitLine: true };
    }
    const cut = spans[0].end;
    return { chunks: [raw.subarray(0, cut), raw.subarray(cut)], hasSplitLine: false };
  }

  if (spans.length === 1 && spans[0].contentEnd - spans[0].start >= 2) {
    const cut = findUtf8SafeMidpoint(raw, spans[0].start, spans[0].contentEnd);
    return { chunks: [raw.subarray(0, cut), raw.subarray(cut)], hasSplitLine: true };
  }

  return { chunks: [raw], hasSplitLine: false };
}

function makeRowEntry(key: string, fields: Record<string, unknown>): PipelineRowEntry {
  const hashed: Record<string, string> = {};
  for (const name of Object.keys(fields).sort()) {
    hashed[name] = fieldDigest(fields[name]);
  }
  return { key, sha: sha256(JSON.stringify(hashed)), fields: hashed };
}

function writeEntries(filePath: string, entries: PipelineRowEntry[]): number {
  entries.sort((a, b) => a.key.localeCompare(b.key));
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const content = entries.map(entry => JSON.stringify(entry)).join('\n') + (entries.length > 0 ? '\n' : '');
  fs.writeFileSync(filePath, content, { mode: 0o600 });
  return entries.length;
}

function dumpModeTables(
  db: Database.Database,
  modeDir: string,
  corpusSessionIds: ReadonlySet<string>,
  workCorpusDir: string,
  workFilePaths: readonly string[],
  workPathToRel: ReadonlyMap<string, string>,
  fileKeyToRel: ReadonlyMap<string, string>,
): Record<PipelineTable, number> {
  const extraSessions = workFilePaths.length > 0
    ? queryInBatches<{ id: string }>(
        db,
        ph => `SELECT id FROM browsing_sessions WHERE file_path IN (${ph})`,
        workFilePaths,
      ).map(row => row.id)
    : [];
  const sessionIds = [...new Set([...corpusSessionIds, ...extraSessions])].sort();

  const normalizePath = (raw: unknown): string | null => {
    if (typeof raw !== 'string') return null;
    const resolved = path.resolve(raw);
    const mapped = workPathToRel.get(resolved);
    if (mapped) return mapped;
    const rel = path.relative(workCorpusDir, resolved);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel.split(path.sep).join('/');
    return raw;
  };

  const normalizeSourceRef = (raw: unknown): string | null => {
    if (typeof raw !== 'string') return null;
    const match = /^(cc|cdx):([0-9a-f]{12}):(.*)$/.exec(raw);
    if (match && fileKeyToRel.has(match[2])) {
      return `${match[1]}:${fileKeyToRel.get(match[2])}:${match[3]}`;
    }
    return raw;
  };

  const normalizeImportHash = (raw: unknown): string | null => {
    if (typeof raw !== 'string') return null;
    if (raw.startsWith('lineage-v2:')) {
      return raw.replace(/^(lineage-v2:[^:]+):[^:]+$/, '$1');
    }
    return raw;
  };

  const counts = {} as Record<PipelineTable, number>;
  const writeTable = (table: PipelineTable, entries: PipelineRowEntry[]) => {
    counts[table] = writeEntries(path.join(modeDir, `${table}.jsonl`), entries);
  };

  const eventRows = queryInBatches<Record<string, unknown>>(
    db,
    ph => `SELECT * FROM events WHERE session_id IN (${ph})`,
    sessionIds,
  );
  const eventFallbackOcc = new Map<string, number>();
  const eventEntries: PipelineRowEntry[] = [];
  for (const row of eventRows) {
    const normalized: Record<string, unknown> = {};
    for (const [col, value] of Object.entries(row)) {
      if (col === 'id') continue;
      if (col === 'created_at' && row.source === 'import') continue;
      normalized[col] = col === 'source_ref' ? normalizeSourceRef(value) : value;
    }
    let key: string;
    if (typeof row.event_id === 'string' && row.event_id.length > 0) {
      key = row.event_id;
    } else {
      const digest = sha256(JSON.stringify(normalized)).slice(0, 12);
      const base = `${String(row.session_id)}:${String(row.source ?? '')}:${String(row.event_type)}:${digest}`;
      const occ = eventFallbackOcc.get(base) ?? 0;
      eventFallbackOcc.set(base, occ + 1);
      key = occ === 0 ? base : `${base}#${occ}`;
    }
    eventEntries.push(makeRowEntry(key, normalized));
  }
  writeTable('events', eventEntries);

  const sessionRows = queryInBatches<Record<string, unknown>>(
    db,
    ph => `SELECT * FROM sessions WHERE id IN (${ph})`,
    sessionIds,
  );
  writeTable('sessions', sessionRows.map(row => {
    const normalized: Record<string, unknown> = {};
    for (const [col, value] of Object.entries(row)) {
      if (col === 'started_at' || col === 'last_event_at' || col === 'ended_at') continue;
      normalized[col] = value;
    }
    return makeRowEntry(String(row.id), normalized);
  }));

  const importStateRows = queryInBatches<Record<string, unknown>>(
    db,
    ph => `SELECT * FROM import_state WHERE file_path IN (${ph})`,
    workFilePaths,
  );
  writeTable('import_state', importStateRows.map(row => {
    const relPath = normalizePath(row.file_path) ?? String(row.file_path);
    const normalized: Record<string, unknown> = {};
    for (const [col, value] of Object.entries(row)) {
      if (col === 'imported_at' || col === 'file_mtime' || col === 'events_imported') continue;
      if (col === 'file_path') normalized[col] = relPath;
      else if (col === 'file_hash') normalized[col] = normalizeImportHash(value);
      else normalized[col] = value;
    }
    return makeRowEntry(relPath, normalized);
  }));

  const browsingRows = queryInBatches<Record<string, unknown>>(
    db,
    ph => `SELECT * FROM browsing_sessions WHERE id IN (${ph})`,
    sessionIds,
  );
  writeTable('browsing_sessions', browsingRows.map(row => {
    const normalized: Record<string, unknown> = {};
    for (const [col, value] of Object.entries(row)) {
      normalized[col] = col === 'file_path' ? normalizePath(value) : value;
    }
    return makeRowEntry(String(row.id), normalized);
  }));

  const messageRows = queryInBatches<Record<string, unknown>>(
    db,
    ph => `SELECT * FROM messages WHERE session_id IN (${ph})`,
    sessionIds,
  );
  writeTable('messages', messageRows.map(row => {
    const normalized: Record<string, unknown> = {};
    for (const [col, value] of Object.entries(row)) {
      if (col === 'id') continue;
      normalized[col] = value;
    }
    return makeRowEntry(`${String(row.session_id)}#${String(row.ordinal)}`, normalized);
  }));

  const toolCallRows = queryInBatches<Record<string, unknown>>(
    db,
    ph => `
      SELECT tc.*, m.ordinal AS message_ordinal
      FROM tool_calls tc
      LEFT JOIN messages m ON m.id = tc.message_id
      WHERE tc.session_id IN (${ph})
    `,
    sessionIds,
  );
  const preparedToolCalls = toolCallRows.map(row => {
    const contentDigest = sha256(JSON.stringify([
      row.tool_name ?? null,
      row.category ?? null,
      row.input_json ?? null,
      row.subagent_session_id ?? null,
      row.subagent_handle ?? null,
    ])).slice(0, 12);
    const baseKey = `${String(row.session_id)}#${row.message_ordinal ?? 'none'}#${row.tool_use_id ?? 'none'}#${contentDigest}`;
    return { row, baseKey };
  }).sort((a, b) => a.baseKey.localeCompare(b.baseKey) || Number(a.row.id) - Number(b.row.id));
  const toolCallOcc = new Map<string, number>();
  writeTable('tool_calls', preparedToolCalls.map(({ row, baseKey }) => {
    const occ = toolCallOcc.get(baseKey) ?? 0;
    toolCallOcc.set(baseKey, occ + 1);
    const normalized: Record<string, unknown> = {};
    for (const [col, value] of Object.entries(row)) {
      if (col === 'id' || col === 'message_id') continue;
      normalized[col] = value;
    }
    return makeRowEntry(`${baseKey}#${occ}`, normalized);
  }));

  const turnRows = queryInBatches<Record<string, unknown>>(
    db,
    ph => `SELECT * FROM session_turns WHERE session_id IN (${ph})`,
    sessionIds,
  ).sort((a, b) =>
    String(a.session_id).localeCompare(String(b.session_id))
    || String(a.source_turn_id ?? '').localeCompare(String(b.source_turn_id ?? ''))
    || Number(a.id) - Number(b.id));
  const turnOcc = new Map<string, number>();
  writeTable('session_turns', turnRows.map(row => {
    const baseKey = `${String(row.session_id)}#${row.source_turn_id ?? 'none'}`;
    const occ = turnOcc.get(baseKey) ?? 0;
    turnOcc.set(baseKey, occ + 1);
    const normalized: Record<string, unknown> = {};
    for (const [col, value] of Object.entries(row)) {
      if (col === 'id' || col === 'created_at') continue;
      normalized[col] = value;
    }
    return makeRowEntry(`${baseKey}#${occ}`, normalized);
  }));

  const itemRows = queryInBatches<Record<string, unknown>>(
    db,
    ph => `
      SELECT i.*, t.source_turn_id AS turn_source_id, m.ordinal AS ref_message_ordinal
      FROM session_items i
      LEFT JOIN session_turns t ON t.id = i.turn_id
      LEFT JOIN messages m ON m.id = i.ref_message_id
      WHERE i.session_id IN (${ph})
    `,
    sessionIds,
  ).sort((a, b) =>
    String(a.session_id).localeCompare(String(b.session_id))
    || String(a.turn_source_id ?? '').localeCompare(String(b.turn_source_id ?? ''))
    || Number(a.ordinal) - Number(b.ordinal)
    || String(a.source_item_id ?? '').localeCompare(String(b.source_item_id ?? ''))
    || Number(a.id) - Number(b.id));
  const itemOcc = new Map<string, number>();
  writeTable('session_items', itemRows.map(row => {
    const baseKey = `${String(row.session_id)}#${row.turn_source_id ?? 'noturn'}#${String(row.ordinal)}#${row.source_item_id ?? 'none'}`;
    const occ = itemOcc.get(baseKey) ?? 0;
    itemOcc.set(baseKey, occ + 1);
    const normalized: Record<string, unknown> = {};
    for (const [col, value] of Object.entries(row)) {
      if (col === 'id' || col === 'turn_id' || col === 'ref_message_id') continue;
      normalized[col] = value;
    }
    return makeRowEntry(`${baseKey}#${occ}`, normalized);
  }));

  const watchedRows = queryInBatches<Record<string, unknown>>(
    db,
    ph => `SELECT * FROM watched_files WHERE file_path IN (${ph})`,
    workFilePaths,
  );
  writeTable('watched_files', watchedRows.map(row => {
    const relPath = normalizePath(row.file_path) ?? String(row.file_path);
    const normalized: Record<string, unknown> = {};
    for (const [col, value] of Object.entries(row)) {
      if (col === 'last_parsed_at' || col === 'file_mtime') continue;
      normalized[col] = col === 'file_path' ? relPath : value;
    }
    return makeRowEntry(relPath, normalized);
  }));

  const importWallClockBySession = new Map<string, Set<string>>();
  for (const row of eventRows) {
    if (row.source === 'import' && row.client_timestamp == null && typeof row.created_at === 'string') {
      const sid = String(row.session_id ?? '');
      let set = importWallClockBySession.get(sid);
      if (!set) {
        set = new Set<string>();
        importWallClockBySession.set(sid, set);
      }
      set.add(row.created_at);
    }
  }
  const summaryRows = queryInBatches<Record<string, unknown>>(
    db,
    ph => `SELECT * FROM session_trace_summary WHERE session_id IN (${ph})`,
    sessionIds,
  );
  writeTable('session_trace_summary', summaryRows.map(row => {
    const sid = String(row.session_id);
    const wallClocks = importWallClockBySession.get(sid);
    const normalized: Record<string, unknown> = {};
    for (const [col, value] of Object.entries(row)) {
      if (col === 'updated_at') continue;
      if ((col === 'started_at' || col === 'ended_at') && typeof value === 'string' && wallClocks?.has(value)) {
        normalized[col] = '<import_created_at>';
      } else {
        normalized[col] = value;
      }
    }
    return makeRowEntry(sid, normalized);
  }));

  return counts;
}

export function recordPipelines(options: RecordPipelinesOptions): {
  measurements: {
    steady_writes: number;
    mode_ms: Record<PipelineMode, number>;
    rows: PipelineTableCounts;
  };
  observations: {
    coverage: PipelineCoverage;
    fixed_epoch_iso: string;
    codex_config_source: 'corpus' | 'pinned_empty';
  };
} {
  const { deps } = options;
  const realCopyDir = fs.realpathSync(options.copyDir);
  const activeDbPath = path.join(realCopyDir, path.basename(options.snapshotCopyPath));
  const baselineDbPath = path.join(realCopyDir, 'snapshot-baseline.db');
  cloneDbFile(activeDbPath, baselineDbPath);

  const workCorpusDir = path.join(realCopyDir, 'corpus');
  fs.mkdirSync(workCorpusDir, { recursive: true, mode: 0o700 });
  const manifest = prepareCorpusManifest(options.corpusDir, workCorpusDir);
  const activeFiles = [...manifest.claudeFiles, ...manifest.codexFiles];
  const allFiles = [...activeFiles, ...manifest.codexArchivedFiles];
  if (activeFiles.length === 0 && manifest.antigravityFiles.length === 0) {
    throw new Error(`Corpus ${options.corpusDir} has no Claude, Codex, or Antigravity sessions under claude/, codex/sessions/, or antigravity/conversations/`);
  }
  if (manifest.antigravityFiles.length > 0 && !deps.antigravityAdapter) {
    throw new Error('Corpus includes Antigravity sessions, but antigravityAdapter was not provided');
  }

  const sessions = collectCorpusSessions(allFiles, manifest.antigravityFiles, deps);
  const sessionIdList = [...sessions.all].sort();
  const workFilePaths = [
    ...allFiles.map(file => path.resolve(file.workPath)),
    ...manifest.antigravityFiles.map(file => path.resolve(file.workDbPath)),
  ];
  const workPathToRel = new Map<string, string>([
    ...allFiles.map(file => [path.resolve(file.workPath), file.relPath] as const),
    ...manifest.antigravityFiles.map(file => [path.resolve(file.workDbPath), file.relPath] as const),
  ]);
  const fileKeyToRel = new Map(allFiles.map(file => [deps.fileSourceKey(file.workPath), file.relPath]));

  const previousCodexHome = process.env.CODEX_HOME;
  const previousAntigravityDir = process.env.AGENTMONITOR_ANTIGRAVITY_DIR;
  const originalDateNow = Date.now;
  let fakeNow = FIXED_EPOCH_MS;
  Date.now = () => fakeNow;
  process.env.CODEX_HOME = manifest.codexDir;
  process.env.AGENTMONITOR_ANTIGRAVITY_DIR = manifest.antigravityDir;

  const modeMs = { clean: 0, incremental: 0, steady: 0 } as Record<PipelineMode, number>;
  const rows = {} as PipelineTableCounts;
  let incrementalChunks = 0;
  let incrementalSplitLines = 0;

  const elapsed = (start: number) => Math.round((performance.now() - start) * 100) / 100;

  try {
    writeCodexConfig(manifest.codexDir, manifest.configSrc);
    populateFiles(allFiles, FIXED_FILE_MTIME_SEC);
    populateAntigravitySummary(manifest.antigravityDir, manifest.antigravitySummarySrc, FIXED_FILE_MTIME_SEC);
    populateAntigravityFiles(manifest.antigravityFiles, FIXED_FILE_MTIME_SEC);

    let start = performance.now();
    cloneDbFile(baselineDbPath, activeDbPath);
    deps.clearParseCheckpoints();
    deps.resetAntigravityHashCache?.();
    deps.initSchema();
    let db = deps.getDb();
    clearCorpusState(db, activeDbPath, sessionIdList, workFilePaths);

    deps.claudeAdapter.syncAll(db, { claudeDir: manifest.claudeDir, excludePatterns: [] });
    deps.codexAdapter.syncAll(db, { codexHome: manifest.codexDir, excludePatterns: [] });
    if (manifest.antigravityFiles.length > 0 && deps.antigravityAdapter) {
      deps.antigravityAdapter.syncAll(db, { antigravityDir: manifest.antigravityDir, excludePatterns: [] });
    }
    deps.claudeAdapter.importAll(db, { claudeDir: manifest.claudeDir, excludePatterns: [] });
    deps.codexAdapter.importAll(db, { codexHome: manifest.codexDir, codexDir: manifest.codexDir, excludePatterns: [] });
    if (manifest.antigravityFiles.length > 0 && deps.antigravityAdapter) {
      deps.antigravityAdapter.importAll(db, { antigravityDir: manifest.antigravityDir, excludePatterns: [] });
    }

    rows.clean = dumpModeTables(
      db,
      path.join(options.outputDir, 'clean'),
      sessions.all,
      workCorpusDir,
      workFilePaths,
      workPathToRel,
      fileKeyToRel,
    );
    modeMs.clean = elapsed(start);

    start = performance.now();
    const beforeChanges = db.prepare('SELECT total_changes()').pluck().get() as number;
    deps.claudeAdapter.syncAll(db, { claudeDir: manifest.claudeDir, excludePatterns: [] });
    deps.codexAdapter.syncAll(db, { codexHome: manifest.codexDir, excludePatterns: [] });
    if (manifest.antigravityFiles.length > 0 && deps.antigravityAdapter) {
      deps.antigravityAdapter.syncAll(db, { antigravityDir: manifest.antigravityDir, excludePatterns: [] });
    }
    deps.claudeAdapter.importAll(db, { claudeDir: manifest.claudeDir, excludePatterns: [] });
    deps.codexAdapter.importAll(db, { codexHome: manifest.codexDir, codexDir: manifest.codexDir, excludePatterns: [] });
    if (manifest.antigravityFiles.length > 0 && deps.antigravityAdapter) {
      deps.antigravityAdapter.importAll(db, { antigravityDir: manifest.antigravityDir, excludePatterns: [] });
    }
    const afterChanges = db.prepare('SELECT total_changes()').pluck().get() as number;
    const steadyWrites = afterChanges - beforeChanges;

    rows.steady = dumpModeTables(
      db,
      path.join(options.outputDir, 'steady'),
      sessions.all,
      workCorpusDir,
      workFilePaths,
      workPathToRel,
      fileKeyToRel,
    );
    modeMs.steady = elapsed(start);
    assert.equal(steadyWrites, 0, `Steady state pass wrote ${steadyWrites} row(s); expected 0`);

    deps.closeDb();

    start = performance.now();
    cloneDbFile(baselineDbPath, activeDbPath);
    deps.clearParseCheckpoints();
    deps.resetAntigravityHashCache?.();
    deps.initSchema();
    db = deps.getDb();
    clearCorpusState(db, activeDbPath, sessionIdList, workFilePaths);

    fs.rmSync(path.join(manifest.claudeDir, 'projects'), { recursive: true, force: true });
    fs.rmSync(path.join(manifest.codexDir, 'sessions'), { recursive: true, force: true });
    fs.rmSync(path.join(manifest.antigravityDir, 'conversations'), { recursive: true, force: true });
    fs.rmSync(path.join(manifest.antigravityDir, 'brain'), { recursive: true, force: true });
    fs.mkdirSync(path.join(manifest.claudeDir, 'projects'), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(manifest.codexDir, 'sessions'), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(manifest.antigravityDir, 'conversations'), { recursive: true, mode: 0o700 });
    writeCodexConfig(manifest.codexDir, manifest.configSrc);
    populateFiles(manifest.codexArchivedFiles, FIXED_FILE_MTIME_SEC);
    populateAntigravitySummary(manifest.antigravityDir, manifest.antigravitySummarySrc, FIXED_FILE_MTIME_SEC);

    fakeNow = FIXED_EPOCH_MS;
    const importScheduler = deps.createImportScheduler?.(() => fakeNow);
    try {
      for (const file of activeFiles) {
        const adapter = file.provider === 'claude' ? deps.claudeAdapter : deps.codexAdapter;
        const raw = fs.readFileSync(file.srcPath);
        const { chunks, hasSplitLine } = splitTranscriptIntoChunks(raw, file.compressed);
        if (hasSplitLine) incrementalSplitLines++;
        fs.mkdirSync(path.dirname(file.workPath), { recursive: true, mode: 0o700 });
        for (const [chunkIndex, chunk] of chunks.entries()) {
          if (chunkIndex === 0) fs.writeFileSync(file.workPath, chunk);
          else fs.appendFileSync(file.workPath, chunk);
          const mtimeSec = FIXED_FILE_MTIME_SEC + 10 + chunkIndex;
          fs.utimesSync(file.workPath, mtimeSec, mtimeSec);
          fakeNow += CHUNK_CLOCK_STEP_MS;
          deps.syncWatchedFileNow(
            adapter,
            file.workPath,
            db,
            importScheduler ? { importScheduler } : undefined,
          );
          incrementalChunks++;
        }
      }

      if (manifest.antigravityFiles.length > 0 && deps.antigravityAdapter) {
        for (const file of manifest.antigravityFiles) {
          copySqliteWithOptionalWal(file.srcDbPath, file.workDbPath, FIXED_FILE_MTIME_SEC);
          const targetTranscriptSrc = file.srcTranscriptPath ?? file.srcCompactTranscriptPath;
          const targetTranscriptWork = file.srcTranscriptPath ? file.workTranscriptPath : file.workCompactTranscriptPath;
          if (file.srcTranscriptPath && file.srcCompactTranscriptPath && file.workCompactTranscriptPath) {
            copyFilePinned(file.srcCompactTranscriptPath, file.workCompactTranscriptPath, FIXED_FILE_MTIME_SEC);
          }
          if (targetTranscriptSrc && targetTranscriptWork) {
            const raw = fs.readFileSync(targetTranscriptSrc);
            const { chunks, hasSplitLine } = splitTranscriptIntoChunks(raw, false);
            if (hasSplitLine) incrementalSplitLines++;
            fs.mkdirSync(path.dirname(targetTranscriptWork), { recursive: true, mode: 0o700 });
            for (const [chunkIndex, chunk] of chunks.entries()) {
              if (chunkIndex === 0) fs.writeFileSync(targetTranscriptWork, chunk);
              else fs.appendFileSync(targetTranscriptWork, chunk);
              const mtimeSec = FIXED_FILE_MTIME_SEC + 10 + chunkIndex;
              fs.utimesSync(targetTranscriptWork, mtimeSec, mtimeSec);
              fakeNow += CHUNK_CLOCK_STEP_MS;
              deps.syncWatchedFileNow(
                deps.antigravityAdapter,
                file.workDbPath,
                db,
                importScheduler ? { importScheduler } : undefined,
              );
              incrementalChunks++;
            }
          } else {
            fakeNow += CHUNK_CLOCK_STEP_MS;
            deps.syncWatchedFileNow(
              deps.antigravityAdapter,
              file.workDbPath,
              db,
              importScheduler ? { importScheduler } : undefined,
            );
            incrementalChunks++;
          }
        }
      }
    } finally {
      importScheduler?.stop();
    }

    deps.claudeAdapter.importAll(db, { claudeDir: manifest.claudeDir, excludePatterns: [] });
    deps.codexAdapter.importAll(db, { codexHome: manifest.codexDir, codexDir: manifest.codexDir, excludePatterns: [] });
    if (manifest.antigravityFiles.length > 0 && deps.antigravityAdapter) {
      deps.antigravityAdapter.importAll(db, { antigravityDir: manifest.antigravityDir, excludePatterns: [] });
    }

    rows.incremental = dumpModeTables(
      db,
      path.join(options.outputDir, 'incremental'),
      sessions.all,
      workCorpusDir,
      workFilePaths,
      workPathToRel,
      fileKeyToRel,
    );
    modeMs.incremental = elapsed(start);

    return {
      measurements: {
        steady_writes: steadyWrites,
        mode_ms: modeMs,
        rows,
      },
      observations: {
        coverage: {
          corpus_sessions: sessions.all.size,
          claude_sessions: sessions.claude.size,
          codex_sessions: sessions.codex.size,
          antigravity_sessions: sessions.antigravity.size,
          claude_files: manifest.claudeFiles.length,
          codex_files: manifest.codexFiles.length,
          codex_archived_files: manifest.codexArchivedFiles.length,
          antigravity_files: manifest.antigravityFiles.length,
          incremental_chunks: incrementalChunks,
          incremental_split_lines: incrementalSplitLines,
          steady_writes: steadyWrites,
        },
        fixed_epoch_iso: new Date(FIXED_EPOCH_MS).toISOString(),
        codex_config_source: manifest.configSrc ? 'corpus' : 'pinned_empty',
      },
    };
  } finally {
    deps.closeDb();
    Date.now = originalDateNow;
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
    if (previousAntigravityDir === undefined) delete process.env.AGENTMONITOR_ANTIGRAVITY_DIR;
    else process.env.AGENTMONITOR_ANTIGRAVITY_DIR = previousAntigravityDir;
  }
}

function loadEntries(filePath: string): { exists: boolean; entries: Map<string, PipelineRowEntry> } {
  const entries = new Map<string, PipelineRowEntry>();
  if (!fs.existsSync(filePath)) return { exists: false, entries };
  for (const line of fs.readFileSync(filePath, 'utf8').split('\n')) {
    if (!line) continue;
    const entry = JSON.parse(line) as PipelineRowEntry;
    entries.set(entry.key, entry);
  }
  return { exists: true, entries };
}

function differingFields(left: PipelineRowEntry | undefined, right: PipelineRowEntry | undefined): string[] {
  if (!left) return ['<missing_in_a>'];
  if (!right) return ['<missing_in_b>'];
  const names = [...new Set([...Object.keys(left.fields), ...Object.keys(right.fields)])].sort();
  return names.filter(name => left.fields[name] !== right.fields[name]);
}

export function comparePipelines(evidenceA: string, evidenceB: string) {
  const dirA = path.join(evidenceA, PIPELINES_DIR);
  const dirB = path.join(evidenceB, PIPELINES_DIR);
  for (const dir of [dirA, dirB]) {
    if (!fs.existsSync(dir)) throw new Error(`${dir} does not exist; pass two pipelines evidence directories`);
  }

  const incomplete: string[] = [];
  const summary = {} as Record<PipelineMode, Record<PipelineTable, { a: number; b: number; mismatched: number }>>;
  const mismatches: Array<{
    mode: PipelineMode;
    table: PipelineTable;
    key: string;
    fields: string[];
    a: string | null;
    b: string | null;
  }> = [];
  let total = 0;

  for (const mode of PIPELINES_MODES) {
    summary[mode] = {} as Record<PipelineTable, { a: number; b: number; mismatched: number }>;
    for (const table of PIPELINES_TABLES) {
      const loadedA = loadEntries(path.join(dirA, mode, `${table}.jsonl`));
      const loadedB = loadEntries(path.join(dirB, mode, `${table}.jsonl`));
      if (!loadedA.exists) incomplete.push(`a: missing table dump ${mode}/${table}.jsonl`);
      if (!loadedB.exists) incomplete.push(`b: missing table dump ${mode}/${table}.jsonl`);
      const a = loadedA.entries;
      const b = loadedB.entries;
      let mismatched = 0;
      for (const key of [...new Set([...a.keys(), ...b.keys()])].sort()) {
        const left = a.get(key);
        const right = b.get(key);
        if (left?.sha === right?.sha) continue;
        mismatched++;
        if (mismatches.length < MISMATCH_LIMIT) {
          mismatches.push({
            mode,
            table,
            key,
            fields: differingFields(left, right),
            a: left?.sha ?? null,
            b: right?.sha ?? null,
          });
        }
      }
      summary[mode][table] = { a: a.size, b: b.size, mismatched };
      total += mismatched;
    }
  }

  type ProbeResult = {
    status?: string;
    measurements?: { steady_writes?: number };
    observations?: { coverage?: PipelineCoverage };
  };
  const readResult = (evidence: string): ProbeResult => {
    try {
      return JSON.parse(fs.readFileSync(path.join(evidence, 'result.json'), 'utf8')) as ProbeResult;
    } catch {
      return {};
    }
  };

  const results = [readResult(evidenceA), readResult(evidenceB)];
  for (const [index, result] of results.entries()) {
    const side = index === 0 ? 'a' : 'b';
    if (result.status !== 'observed') {
      incomplete.push(`${side}: probe status is ${result.status ?? 'missing'}, not observed`);
    }
    const steadyWrites = result.measurements?.steady_writes ?? result.observations?.coverage?.steady_writes;
    if (steadyWrites !== 0) {
      incomplete.push(`${side}: steady_writes is ${steadyWrites ?? 'missing'}, expected 0`);
    }
    const sessionCount = result.observations?.coverage?.corpus_sessions ?? 0;
    if (sessionCount <= 0) {
      incomplete.push(`${side}: corpus_sessions is ${sessionCount}, expected > 0`);
    }
  }

  return {
    equal: total === 0 && incomplete.length === 0,
    incomplete,
    mismatched: total,
    summary,
    mismatches,
    mismatches_truncated: total > mismatches.length,
    coverage: {
      a: results[0].observations?.coverage ?? null,
      b: results[1].observations?.coverage ?? null,
    },
  };
}
