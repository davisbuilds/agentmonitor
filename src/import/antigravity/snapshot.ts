import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../../config.js';
import {
  hasUsableAntigravityTranscriptContent,
  parseAntigravityTranscript,
  resolveAntigravityTranscriptPaths,
  type AntigravityStepToolEvidence,
  type AntigravityTranscriptResult,
} from '../../parser/antigravity-transcript.js';
import {
  decodeExecutorLoadedCustomizations,
  decodeGeneratorMetadata,
  decodeStepEnvelope,
  decodeStepTimestampMs,
  decodeStepToolCall,
  extractAntigravityStartupContext,
  hasTrajectoryMemorySnapshot,
  type AntigravityChatToolCall,
  type AntigravityStartupContextEvidence,
  type GeneratorMetadata,
  type LoadedCustomization,
  type StepEnvelope,
} from './proto.js';
import { mtimeSettled } from '../../util/settled-mtime.js';
import { openReadOnlySqliteWithRetry, type SqliteReadRetryOptions } from './sqlite.js';
import {
  findAntigravitySummaryDbPath,
  readAntigravityConversationSummary,
  readAntigravityConversationSummaryDetailed,
  readAntigravitySummaryDbStampDetail,
  type AntigravitySummaryLoader,
  type AntigravitySummaryMetadata,
  type AntigravitySummaryReadResult,
} from './summary.js';

export type AntigravityTimestampSource =
  | 'generation_created_at'
  | 'planner_message_id'
  | 'planner_provider_message_id'
  | 'unavailable';

type AntigravityHashScope = 'import' | 'watcher';

export interface AntigravityPreReadTranscript {
  path: string;
  bytes: Buffer;
}

export interface AntigravityHashOptions extends SqliteReadRetryOptions {
  preloadedSummary?: AntigravitySummaryMetadata | null;
  summaryLoader?: AntigravitySummaryLoader;
}

export interface AntigravityComputedHashes {
  watcherHash: string;
  importHash: string;
  summaryLoaded: boolean;
  summary?: AntigravitySummaryMetadata | null;
  preReadTranscript?: AntigravityPreReadTranscript;
}

export interface AntigravitySnapshotOptions extends SqliteReadRetryOptions {
  includeTranscript?: boolean;
  includeSummary?: boolean;
  includeGenerations?: boolean;
  includeStartupContext?: boolean;
  preloadedSummary?: AntigravitySummaryMetadata | null;
  summaryLoader?: AntigravitySummaryLoader;
  preReadTranscript?: AntigravityPreReadTranscript;
  captureToolOutput?: boolean;
}

export interface AntigravityStepRecord {
  idx: number;
  step_type: number;
  status: number;
  step_payload: Buffer;
  metadata: Buffer | null;
  timestampMs: number | undefined;
  envelope: StepEnvelope;
  toolCall?: AntigravityChatToolCall;
}

export interface AntigravityGenRecord {
  idx: number;
  data: Buffer;
  decoded: GeneratorMetadata;
  timestampMs: number | undefined;
  timestampSource: AntigravityTimestampSource;
}

export interface AntigravityConversationSnapshot {
  sessionId: string;
  filePath: string;
  dbPresent: boolean;
  hasStepsTable: boolean;
  hasGenMetadataTable: boolean;
  steps: AntigravityStepRecord[];
  generations: AntigravityGenRecord[];
  startupContext: AntigravityStartupContextEvidence | null;
  summary: AntigravitySummaryMetadata | null;
  transcript: AntigravityTranscriptResult | null;
  startedAtIso: string | null;
  latestActivityIso: string | null;
}

interface RawStepRow {
  idx: number;
  step_type: number;
  status: number;
  step_payload: Buffer;
  metadata: Buffer | null;
}

interface RawGenRow {
  idx: number;
  data: Buffer;
}

function addPlannerMatch(
  index: Map<string, Array<number | undefined>>,
  id: string | undefined,
  tsMs: number | undefined,
): void {
  if (!id) return;
  const list = index.get(id);
  if (list) list.push(tsMs);
  else index.set(id, [tsMs]);
}

function uniquePlannerTimestamp(
  index: Map<string, Array<number | undefined>>,
  id: string | undefined,
): number | undefined {
  if (!id) return undefined;
  const matches = index.get(id);
  if (!matches || matches.length !== 1) return undefined;
  return matches[0];
}

function resolveGenerationTimestamp(
  gm: GeneratorMetadata,
  plannerByMessageId: Map<string, Array<number | undefined>>,
  plannerByProviderId: Map<string, Array<number | undefined>>,
): { timestampMs?: number; timestampSource: AntigravityTimestampSource } {
  if (gm.timestampMs !== undefined) {
    return { timestampMs: gm.timestampMs, timestampSource: 'generation_created_at' };
  }
  const byMessageId = uniquePlannerTimestamp(plannerByMessageId, gm.messageId);
  if (byMessageId !== undefined) {
    return { timestampMs: byMessageId, timestampSource: 'planner_message_id' };
  }
  const byProviderId = uniquePlannerTimestamp(plannerByProviderId, gm.providerAssignedMessageId);
  if (byProviderId !== undefined) {
    return { timestampMs: byProviderId, timestampSource: 'planner_provider_message_id' };
  }
  return { timestampSource: 'unavailable' };
}

function buildStepCorrelation(steps: readonly AntigravityStepRecord[]): Map<number, AntigravityStepToolEvidence> {
  const correlation = new Map<number, AntigravityStepToolEvidence>();
  for (const step of steps) {
    if (step.envelope.plannerToolCalls?.length || step.toolCall) {
      correlation.set(step.idx, {
        ...(step.envelope.plannerToolCalls?.length ? { plannerToolCalls: step.envelope.plannerToolCalls } : {}),
        ...(step.toolCall ? { stepToolCall: step.toolCall } : {}),
      });
    }
  }
  return correlation;
}

function loadPreferredTranscript(
  filePath: string,
  sessionId: string,
  options: {
    stepCorrelation: ReadonlyMap<number, AntigravityStepToolEvidence>;
    cwd: string | null;
    preReadTranscript?: AntigravityPreReadTranscript;
    captureToolOutput?: boolean;
  },
): AntigravityTranscriptResult | null {
  const { fullPath, compactPath } = resolveAntigravityTranscriptPaths(filePath, sessionId);
  const parseOptions = {
    stepCorrelation: options.stepCorrelation,
    cwd: options.cwd,
    extraSkillRoots: config.skillCatalogDirs,
    ...(options.captureToolOutput !== undefined ? { captureToolOutput: options.captureToolOutput } : {}),
  };
  if (options.preReadTranscript) {
    if (options.preReadTranscript.path === fullPath) {
      return parseAntigravityTranscript(fullPath, sessionId, {
        ...parseOptions,
        rawContent: options.preReadTranscript.bytes.toString('utf8'),
      }) ?? parseAntigravityTranscript(compactPath, sessionId, parseOptions);
    }
    if (options.preReadTranscript.path === compactPath) {
      return parseAntigravityTranscript(compactPath, sessionId, {
        ...parseOptions,
        rawContent: options.preReadTranscript.bytes.toString('utf8'),
      });
    }
  }
  return parseAntigravityTranscript(fullPath, sessionId, parseOptions)
    ?? parseAntigravityTranscript(compactPath, sessionId, parseOptions);
}

type TranscriptStampMode = 'full' | 'fallback';

interface StatStampCacheEntry {
  stamp: string;
  hash: string;
  transcriptMode?: TranscriptStampMode;
}

const MAX_HASH_CACHE_ENTRIES = 4_096;
const hashStampCache = new Map<string, StatStampCacheEntry>();

export function resetAntigravityHashCache(): void {
  hashStampCache.clear();
}

function safeBigIntStat(targetPath: string): fs.BigIntStats | null {
  try {
    return fs.statSync(targetPath, { bigint: true });
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? (err as { code?: unknown }).code : undefined;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw err;
  }
}

function formatStatToken(stat: fs.BigIntStats | null, skipEmpty = false): string {
  if (!stat || !stat.isFile()) return 'absent';
  if (skipEmpty && stat.size === 0n) return 'absent';
  return `${stat.ino}:${stat.mtimeNs}:${stat.size}`;
}

interface CompositeStatSnapshot {
  resolvedPath: string;
  sessionId: string;
  walPresent: boolean;
  summaryDbPath: string | null;
  summaryStamp: string;
  importStamp: string;
  importSettled: boolean;
  transcriptSettled: boolean;
  fullTranscriptPath: string;
  fullTranscriptToken: string;
  compactTranscriptPath: string;
  compactTranscriptToken: string;
}

function presentMtimeNs(stat: fs.BigIntStats | null, token: string): bigint {
  return token === 'absent' || !stat ? 0n : stat.mtimeNs;
}

function readCompositeStatSnapshot(filePath: string, includeTranscript: boolean): CompositeStatSnapshot {
  const observedAtMs = Date.now();
  const resolvedPath = path.resolve(filePath);
  const sessionId = path.basename(resolvedPath, '.db');
  const dbStat = fs.statSync(resolvedPath, { bigint: true });
  const walStat = safeBigIntStat(`${resolvedPath}-wal`);
  const walToken = formatStatToken(walStat, true);
  const walPresent = walToken !== 'absent';

  const summaryDbPath = findAntigravitySummaryDbPath(resolvedPath);
  const summary = summaryDbPath ? readAntigravitySummaryDbStampDetail(summaryDbPath) : { stamp: 'absent|absent', newestMtimeNs: 0n };
  const summaryStamp = summary.stamp;
  const importStamp = `${formatStatToken(dbStat)}|${walToken}|${summaryStamp}`;
  const importSettled = [dbStat.mtimeNs, presentMtimeNs(walStat, walToken), summary.newestMtimeNs]
    .every(mtime => mtimeSettled(mtime, observedAtMs));

  let fullTranscriptPath = '';
  let fullTranscriptToken = 'absent';
  let compactTranscriptPath = '';
  let compactTranscriptToken = 'absent';
  let transcriptSettled = true;
  if (includeTranscript) {
    const resolved = resolveAntigravityTranscriptPaths(resolvedPath, sessionId);
    fullTranscriptPath = resolved.fullPath;
    compactTranscriptPath = resolved.compactPath;
    const fullStat = safeBigIntStat(fullTranscriptPath);
    const compactStat = safeBigIntStat(compactTranscriptPath);
    fullTranscriptToken = formatStatToken(fullStat, true);
    compactTranscriptToken = formatStatToken(compactStat, true);
    transcriptSettled = [presentMtimeNs(fullStat, fullTranscriptToken), presentMtimeNs(compactStat, compactTranscriptToken)]
      .every(mtime => mtimeSettled(mtime, observedAtMs));
  }

  return {
    resolvedPath,
    sessionId,
    walPresent,
    summaryDbPath,
    summaryStamp,
    importStamp,
    importSettled,
    transcriptSettled,
    fullTranscriptPath,
    fullTranscriptToken,
    compactTranscriptPath,
    compactTranscriptToken,
  };
}

function watcherStampForMode(composite: CompositeStatSnapshot, mode: TranscriptStampMode): string {
  return mode === 'full'
    ? `${composite.importStamp}|full:${composite.fullTranscriptToken}`
    : `${composite.importStamp}|fallback:${composite.fullTranscriptToken}|${composite.compactTranscriptToken}`;
}

function getCachedImportHash(composite: CompositeStatSnapshot): string | null {
  const key = `import:${composite.resolvedPath}`;
  const hit = hashStampCache.get(key);
  if (!hit || hit.stamp !== composite.importStamp) return null;
  hashStampCache.delete(key);
  hashStampCache.set(key, hit);
  return hit.hash;
}

function getCachedWatcherHash(composite: CompositeStatSnapshot): string | null {
  const key = `watcher:${composite.resolvedPath}`;
  const hit = hashStampCache.get(key);
  if (!hit) return null;
  const expectedStamp = watcherStampForMode(composite, hit.transcriptMode ?? 'fallback');
  if (hit.stamp !== expectedStamp) return null;
  hashStampCache.delete(key);
  hashStampCache.set(key, hit);
  return hit.hash;
}

function setCachedHash(
  scope: AntigravityHashScope,
  composite: CompositeStatSnapshot,
  entry: StatStampCacheEntry,
): void {
  const key = `${scope}:${composite.resolvedPath}`;
  if (!composite.importSettled || (scope === 'watcher' && !composite.transcriptSettled)) {
    hashStampCache.delete(key);
    return;
  }
  if (hashStampCache.has(key)) {
    hashStampCache.delete(key);
  } else if (hashStampCache.size >= MAX_HASH_CACHE_ENTRIES) {
    const oldest = hashStampCache.keys().next().value;
    if (oldest !== undefined) hashStampCache.delete(oldest);
  }
  hashStampCache.set(key, entry);
}

function readOptionalFileBytes(candidatePath: string): Buffer | null {
  try {
    return fs.readFileSync(candidatePath);
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? (err as { code?: unknown }).code : undefined;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw err;
  }
}

function hashOptionalBytes(hash: crypto.Hash, label: string, candidatePath: string, skipEmpty = false): void {
  const bytes = readOptionalFileBytes(candidatePath);
  if (!bytes) return;
  if (skipEmpty && bytes.length === 0) return;
  hash.update(label);
  hash.update(bytes);
}

function loadSummaryForHash(
  filePath: string,
  composite: CompositeStatSnapshot,
  options?: AntigravityHashOptions,
): AntigravitySummaryReadResult {
  if (options?.preloadedSummary !== undefined) {
    return { status: 'ok', summary: options.preloadedSummary };
  }
  if (!composite.summaryDbPath) {
    return { status: 'ok', summary: null };
  }
  const throwOnError = options?.throwOnError ?? false;
  if (options?.summaryLoader) {
    return options.summaryLoader.getDetailed(filePath, composite.sessionId, {
      retryDelaysMs: options.retryDelaysMs,
      busyTimeoutMs: options.busyTimeoutMs,
      throwOnError,
      summaryDbPath: composite.summaryDbPath,
      summaryDbStamp: composite.summaryStamp,
    });
  }
  return readAntigravityConversationSummaryDetailed(filePath, composite.sessionId, {
    retryDelaysMs: options?.retryDelaysMs,
    busyTimeoutMs: options?.busyTimeoutMs,
    throwOnError,
  });
}

function hashImportPrefix(
  filePath: string,
  composite: CompositeStatSnapshot,
  options?: AntigravityHashOptions,
): { hash: crypto.Hash; summaryResult: AntigravitySummaryReadResult } {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  // WHY: Any reader of a WAL-mode database, this one included, leaves an empty -wal and a -shm whose
  // read marks change per connection; hashing them made every read look like a change. Committed
  // WAL frames are content.
  if (composite.walPresent) {
    hashOptionalBytes(hash, '-wal', `${filePath}-wal`, true);
  }

  const summaryResult = loadSummaryForHash(filePath, composite, options);
  if (summaryResult.status === 'ok' && summaryResult.summary) {
    hash.update('summary:');
    hash.update(summaryResult.summary.rawSignature);
  }
  return { hash, summaryResult };
}

function computeAntigravityHashesFromComposite(
  filePath: string,
  composite: CompositeStatSnapshot,
  options?: AntigravityHashOptions,
): AntigravityComputedHashes {
  const useCache = options?.preloadedSummary === undefined;
  const cachedWatcher = useCache ? getCachedWatcherHash(composite) : null;
  const cachedImport = useCache ? getCachedImportHash(composite) : null;

  if (cachedWatcher && cachedImport) {
    return { watcherHash: cachedWatcher, importHash: cachedImport, summaryLoaded: false };
  }

  const { hash, summaryResult } = hashImportPrefix(filePath, composite, options);
  const summaryOk = summaryResult.status === 'ok';
  const summary = summaryOk ? summaryResult.summary : undefined;
  const importHash = cachedImport ?? hash.copy().digest('hex');
  if (useCache && summaryOk && !cachedImport) {
    setCachedHash('import', composite, { stamp: composite.importStamp, hash: importHash });
  }

  if (cachedWatcher) {
    return summaryOk
      ? { watcherHash: cachedWatcher, importHash, summaryLoaded: true, summary }
      : { watcherHash: cachedWatcher, importHash, summaryLoaded: false };
  }

  let preReadTranscript: AntigravityPreReadTranscript | undefined;
  let transcriptMode: TranscriptStampMode = 'fallback';
  if (composite.fullTranscriptToken !== 'absent') {
    const fullBytes = readOptionalFileBytes(composite.fullTranscriptPath);
    if (fullBytes && fullBytes.length > 0) {
      hash.update('transcript_full:');
      hash.update(fullBytes);
      if (hasUsableAntigravityTranscriptContent(fullBytes.toString('utf8'))) {
        transcriptMode = 'full';
        preReadTranscript = { path: composite.fullTranscriptPath, bytes: fullBytes };
      }
    }
  }
  if (transcriptMode === 'fallback' && composite.compactTranscriptToken !== 'absent') {
    const compactBytes = readOptionalFileBytes(composite.compactTranscriptPath);
    if (compactBytes && compactBytes.length > 0) {
      hash.update('transcript:');
      hash.update(compactBytes);
      preReadTranscript = { path: composite.compactTranscriptPath, bytes: compactBytes };
    }
  }

  const watcherHash = hash.digest('hex');
  if (useCache && summaryOk) {
    setCachedHash('watcher', composite, {
      stamp: watcherStampForMode(composite, transcriptMode),
      hash: watcherHash,
      transcriptMode,
    });
  }
  return {
    watcherHash,
    importHash,
    summaryLoaded: summaryOk,
    ...(summaryOk ? { summary } : {}),
    ...(preReadTranscript ? { preReadTranscript } : {}),
  };
}

export function computeAntigravityHashes(
  filePath: string,
  options?: AntigravityHashOptions,
): AntigravityComputedHashes {
  return computeAntigravityHashesFromComposite(filePath, readCompositeStatSnapshot(filePath, true), options);
}

export function hashAntigravityImport(
  filePath: string,
  options?: AntigravityHashOptions,
): string {
  const composite = readCompositeStatSnapshot(filePath, false);
  const useCache = options?.preloadedSummary === undefined;
  if (useCache) {
    const cached = getCachedImportHash(composite);
    if (cached) return cached;
  }

  const { hash, summaryResult } = hashImportPrefix(filePath, composite, options);
  const digest = hash.digest('hex');
  if (useCache && summaryResult.status === 'ok') {
    setCachedHash('import', composite, { stamp: composite.importStamp, hash: digest });
  }
  return digest;
}

export function hashAntigravityWatcher(
  filePath: string,
  options?: AntigravityHashOptions,
): string {
  const composite = readCompositeStatSnapshot(filePath, true);
  const useCache = options?.preloadedSummary === undefined;
  if (useCache) {
    const cached = getCachedWatcherHash(composite);
    if (cached) return cached;
  }
  return computeAntigravityHashesFromComposite(filePath, composite, options).watcherHash;
}

function readRawSqliteRows(
  filePath: string,
  options?: AntigravitySnapshotOptions,
): {
  dbPresent: boolean;
  hasStepsTable: boolean;
  hasGenMetadataTable: boolean;
  steps: RawStepRow[];
  genRows: RawGenRow[];
  loadedCustomizations?: LoadedCustomization[];
  hasMemorySnapshot: boolean;
} {
  const empty = {
    dbPresent: false,
    hasStepsTable: false,
    hasGenMetadataTable: false,
    steps: [] as RawStepRow[],
    genRows: [] as RawGenRow[],
    hasMemorySnapshot: false,
  };
  if (!fs.existsSync(filePath)) return empty;

  try {
    const stat = fs.statSync(filePath);
    if (stat.size === 0) return { ...empty, dbPresent: true };
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? (err as { code?: unknown }).code : undefined;
    if (code === 'ENOENT') return empty;
    throw err;
  }

  try {
    const rows = openReadOnlySqliteWithRetry(filePath, (db) => {
      const tableRows = db.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('steps', 'gen_metadata', 'executor_metadata', 'trajectory_metadata_blob')",
      ).all() as Array<{ name: string }>;
      const tables = new Set(tableRows.map((row) => row.name));
      const hasStepsTable = tables.has('steps');
      const hasGenMetadataTable = tables.has('gen_metadata');
      const steps = hasStepsTable
        ? db.prepare('SELECT idx, step_type, status, step_payload, metadata FROM steps ORDER BY idx').all() as RawStepRow[]
        : [];
      const genRows = hasGenMetadataTable && options?.includeGenerations !== false
        ? db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx').all() as RawGenRow[]
        : [];

      let loadedCustomizations: LoadedCustomization[] | undefined;
      let hasMemorySnapshot = false;
      if (options?.includeStartupContext) {
        if (tables.has('executor_metadata')) {
          try {
            const cols = db.prepare('PRAGMA table_info(executor_metadata)').all() as Array<{ name: string }>;
            const colNames = new Set(cols.map(col => col.name));
            if (colNames.has('data')) {
              const orderExpr = colNames.has('idx') ? 'idx DESC' : 'rowid DESC';
              const row = db.prepare(`SELECT data FROM executor_metadata ORDER BY ${orderExpr} LIMIT 1`).get() as
                | { data: Buffer | null }
                | undefined;
              if (row?.data && Buffer.isBuffer(row.data)) {
                loadedCustomizations = decodeExecutorLoadedCustomizations(row.data);
              }
            }
          } catch {
            loadedCustomizations = undefined;
          }
        }
        if (tables.has('trajectory_metadata_blob')) {
          try {
            const cols = db.prepare('PRAGMA table_info(trajectory_metadata_blob)').all() as Array<{ name: string }>;
            if (cols.some(col => col.name === 'data')) {
              const row = db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get() as
                | { data: Buffer | null }
                | undefined;
              if (row?.data && Buffer.isBuffer(row.data)) {
                hasMemorySnapshot = hasTrajectoryMemorySnapshot(row.data);
              }
            }
          } catch {
            hasMemorySnapshot = false;
          }
        }
      }

      return { hasStepsTable, hasGenMetadataTable, steps, genRows, loadedCustomizations, hasMemorySnapshot };
    }, options);

    if (!rows) return empty;
    return {
      dbPresent: true,
      hasStepsTable: rows.hasStepsTable,
      hasGenMetadataTable: rows.hasGenMetadataTable,
      steps: rows.steps,
      genRows: rows.genRows,
      ...(rows.loadedCustomizations !== undefined ? { loadedCustomizations: rows.loadedCustomizations } : {}),
      hasMemorySnapshot: rows.hasMemorySnapshot,
    };
  } catch (err) {
    if (options?.throwOnError === false) return empty;
    throw err;
  }
}

export function readAntigravityConversationSnapshot(
  filePath: string,
  options?: AntigravitySnapshotOptions,
): AntigravityConversationSnapshot {
  const sessionId = path.basename(filePath, '.db');
  const includeGenerations = options?.includeGenerations !== false;
  const includeStartupContext = options?.includeStartupContext ?? (options?.includeTranscript !== false);
  const {
    dbPresent,
    hasStepsTable,
    hasGenMetadataTable,
    steps: rawSteps,
    genRows: rawGens,
    loadedCustomizations,
    hasMemorySnapshot,
  } = readRawSqliteRows(filePath, {
    includeGenerations,
    includeStartupContext: includeStartupContext && includeGenerations,
    retryDelaysMs: options?.retryDelaysMs,
    busyTimeoutMs: options?.busyTimeoutMs,
    throwOnError: options?.throwOnError ?? true,
  });

  const plannerByMessageId = new Map<string, Array<number | undefined>>();
  const plannerByProviderId = new Map<string, Array<number | undefined>>();

  const steps: AntigravityStepRecord[] = rawSteps.map((row) => {
    const timestampMs = row.metadata ? decodeStepTimestampMs(row.metadata) : undefined;
    const envelope = decodeStepEnvelope(row.step_payload);
    const toolCall = (row.metadata ? decodeStepToolCall(row.metadata) : undefined) ?? envelope.metadataToolCall;
    if (includeGenerations && envelope.kind === 'planner_response' && envelope.plannerIds) {
      addPlannerMatch(plannerByMessageId, envelope.plannerIds.messageId, timestampMs);
      addPlannerMatch(plannerByProviderId, envelope.plannerIds.providerAssignedMessageId, timestampMs);
    }
    return {
      idx: row.idx,
      step_type: row.step_type,
      status: row.status,
      step_payload: row.step_payload,
      metadata: row.metadata,
      timestampMs,
      envelope,
      ...(toolCall ? { toolCall } : {}),
    };
  });

  const generations: AntigravityGenRecord[] = rawGens.map((row) => {
    const decoded = decodeGeneratorMetadata(row.data);
    const { timestampMs, timestampSource } = resolveGenerationTimestamp(
      decoded,
      plannerByMessageId,
      plannerByProviderId,
    );
    return {
      idx: row.idx,
      data: row.data,
      decoded,
      timestampMs,
      timestampSource,
    };
  });

  let startupContext: AntigravityStartupContextEvidence | null = null;
  if (includeStartupContext && includeGenerations) {
    for (let i = generations.length - 1; i >= 0; i--) {
      const gen = generations[i]!;
      const extracted = extractAntigravityStartupContext(gen.data, {
        observedAt: gen.timestampMs !== undefined ? new Date(gen.timestampMs).toISOString() : null,
        model: gen.decoded.model ?? null,
        loadedCustomizations,
        hasMemorySnapshot,
      });
      if (extracted) {
        startupContext = extracted;
        break;
      }
    }
  }

  const summary = options?.includeSummary === false
    ? null
    : options?.preloadedSummary !== undefined
      ? options.preloadedSummary
      : options?.summaryLoader
        ? options.summaryLoader.get(filePath, sessionId, options)
        : readAntigravityConversationSummary(filePath, sessionId, options);
  const transcript = options?.includeTranscript === false
    ? null
    : loadPreferredTranscript(filePath, sessionId, {
        stepCorrelation: buildStepCorrelation(steps),
        cwd: summary?.cwd ?? null,
        preReadTranscript: options?.preReadTranscript,
        captureToolOutput: options?.captureToolOutput,
      });

  let minMs: number | undefined;
  let maxMs: number | undefined;
  const recordMs = (ms: number | undefined) => {
    if (ms === undefined || !Number.isFinite(ms)) return;
    if (minMs === undefined || ms < minMs) minMs = ms;
    if (maxMs === undefined || ms > maxMs) maxMs = ms;
  };
  const recordIso = (isoValue: string | null | undefined) => {
    if (!isoValue) return;
    const parsed = Date.parse(isoValue);
    if (Number.isFinite(parsed)) recordMs(parsed);
  };

  for (const step of steps) recordMs(step.timestampMs);
  for (const gen of generations) recordMs(gen.timestampMs);
  if (transcript) {
    recordIso(transcript.startedAt);
    recordIso(transcript.endedAt);
  }

  return {
    sessionId,
    filePath,
    dbPresent,
    hasStepsTable,
    hasGenMetadataTable,
    steps,
    generations,
    startupContext,
    summary,
    transcript,
    startedAtIso: minMs !== undefined ? new Date(minMs).toISOString() : null,
    latestActivityIso: maxMs !== undefined ? new Date(maxMs).toISOString() : null,
  };
}
