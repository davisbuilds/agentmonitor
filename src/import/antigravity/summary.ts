import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { projectNameFromCwd } from '../../util/project-identity.js';
import { isRetryableSqliteError, openReadOnlySqliteWithRetry, type SqliteReadRetryOptions } from './sqlite.js';

interface SummaryRow {
  conversation_id?: string | null;
  title: string | null;
  preview: string | null;
  workspace_uris: string | null;
  parent_conversation_id: string | null;
  nesting_depth?: number | null;
  agent_name?: string | null;
  status?: string | number | null;
  not_fully_idle?: number | boolean | string | null;
  killed?: number | boolean | string | null;
}

export interface AntigravitySummaryMetadata {
  project: string | null;
  cwd: string | null;
  title: string | null;
  firstMessage: string | null;
  parentSessionId: string | null;
  relationshipType: 'subagent' | null;
  nestingDepth: number | null;
  agentName: string | null;
  status: string | null;
  notFullyIdle: boolean | null;
  killed: boolean | null;
  rawSignature: string;
}

export type AntigravitySummaryReadResult =
  | { status: 'ok'; summary: AntigravitySummaryMetadata | null }
  | { status: 'failed'; error: unknown };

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

/** The summary database's stat stamp plus the newest mtime it covers, 0n when both files are absent. */
export function readAntigravitySummaryDbStampDetail(summaryDbPath: string): { stamp: string; newestMtimeNs: bigint } {
  const resolved = path.resolve(summaryDbPath);
  const dbStat = safeBigIntStat(resolved);
  const walStat = safeBigIntStat(`${resolved}-wal`);
  const walToken = formatStatToken(walStat, true);
  const dbMtimeNs = dbStat?.isFile() ? dbStat.mtimeNs : 0n;
  const walMtimeNs = walStat && walToken !== 'absent' ? walStat.mtimeNs : 0n;
  return {
    stamp: `${resolved}:${formatStatToken(dbStat)}|${walToken}`,
    newestMtimeNs: dbMtimeNs > walMtimeNs ? dbMtimeNs : walMtimeNs,
  };
}

export function readAntigravitySummaryDbStamp(summaryDbPath: string): string {
  return readAntigravitySummaryDbStampDetail(summaryDbPath).stamp;
}

function cleanSummaryText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/\s+/g, ' ').trim();
  return cleaned ? cleaned.slice(0, 200) : null;
}

function parseOptionalBoolean(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value !== 0;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === '1' || normalized === 'true') return true;
    if (normalized === '0' || normalized === 'false') return false;
  }
  return null;
}

function parseOptionalStatus(value: unknown): string | null {
  if (typeof value === 'string') return cleanSummaryText(value);
  if (typeof value === 'number' && Number.isFinite(value)) return String(Math.trunc(value));
  return null;
}

function workspacePathFromUris(raw: string | null): string | null {
  if (!raw) return null;
  let uris: unknown;
  try {
    uris = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(uris)) return null;
  for (const item of uris) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('file://')) {
      try {
        return fileURLToPath(trimmed);
      } catch {
        const stripped = trimmed.slice('file://'.length);
        return stripped || null;
      }
    }
    return trimmed;
  }
  return null;
}

export function findAntigravitySummaryDbPath(conversationDbPath: string): string | null {
  const direct = path.join(path.dirname(path.dirname(conversationDbPath)), 'conversation_summaries.db');
  if (fs.existsSync(direct)) return direct;

  let current = path.dirname(conversationDbPath);
  while (path.dirname(current) !== current) {
    if (path.basename(current) === 'conversations') {
      const candidate = path.join(path.dirname(current), 'conversation_summaries.db');
      if (fs.existsSync(candidate)) return candidate;
      break;
    }
    current = path.dirname(current);
  }
  return null;
}

function buildSummarySelectColumns(columns: ReadonlySet<string>): string[] {
  return [
    'title',
    'preview',
    'workspace_uris',
    'parent_conversation_id',
    columns.has('nesting_depth') ? 'nesting_depth' : 'NULL AS nesting_depth',
    columns.has('agent_name') ? 'agent_name' : 'NULL AS agent_name',
    columns.has('status') ? 'status' : 'NULL AS status',
    columns.has('not_fully_idle') ? 'not_fully_idle' : 'NULL AS not_fully_idle',
    columns.has('killed') ? 'killed' : 'NULL AS killed',
  ];
}

function summaryRowToMetadata(sessionId: string, row: SummaryRow): AntigravitySummaryMetadata {
  const cwd = workspacePathFromUris(row.workspace_uris);
  const project = projectNameFromCwd(cwd);
  const title = cleanSummaryText(row.title);
  const preview = cleanSummaryText(row.preview);
  const firstMessage = title ?? preview ?? null;
  const parentRaw = typeof row.parent_conversation_id === 'string' ? row.parent_conversation_id.trim() : '';
  const parentSessionId = parentRaw && parentRaw !== sessionId ? parentRaw : null;
  const nestingDepth = typeof row.nesting_depth === 'number' && Number.isFinite(row.nesting_depth) && row.nesting_depth > 0
    ? Math.floor(row.nesting_depth)
    : null;
  const agentName = cleanSummaryText(row.agent_name);
  const relationshipType = parentSessionId || nestingDepth !== null ? 'subagent' : null;
  const status = parseOptionalStatus(row.status);
  const notFullyIdle = parseOptionalBoolean(row.not_fully_idle);
  const killed = parseOptionalBoolean(row.killed);

  return {
    project,
    cwd,
    title,
    firstMessage,
    parentSessionId,
    relationshipType,
    nestingDepth,
    agentName,
    status,
    notFullyIdle,
    killed,
    rawSignature: JSON.stringify([
      row.title ?? '',
      row.preview ?? '',
      row.workspace_uris ?? '',
      row.parent_conversation_id ?? '',
      row.nesting_depth ?? 0,
      row.agent_name ?? '',
      row.status ?? '',
      row.not_fully_idle ?? '',
      row.killed ?? '',
    ]),
  };
}

type SummaryBatchReadResult =
  | { status: 'ok'; summaries: Map<string, AntigravitySummaryMetadata> }
  | { status: 'failed'; error: unknown };

function readAntigravityConversationSummariesDetailed(
  summaryDbPath: string,
  options?: SqliteReadRetryOptions,
): SummaryBatchReadResult {
  const summaries = new Map<string, AntigravitySummaryMetadata>();
  if (!fs.existsSync(summaryDbPath)) return { status: 'ok', summaries };

  try {
    openReadOnlySqliteWithRetry(summaryDbPath, (summaryDb) => {
      const table = summaryDb.prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conversation_summaries'",
      ).get();
      if (!table) return;

      const columns = new Set(
        (summaryDb.prepare('PRAGMA table_info(conversation_summaries)').all() as Array<{ name: string }>)
          .map(col => col.name),
      );
      if (!columns.has('conversation_id')) return;

      const selectCols = ['conversation_id', ...buildSummarySelectColumns(columns)];
      const rows = summaryDb.prepare(`
        SELECT ${selectCols.join(', ')}
        FROM conversation_summaries
        WHERE conversation_id IS NOT NULL
      `).all() as SummaryRow[];

      for (const row of rows) {
        if (typeof row.conversation_id !== 'string' || !row.conversation_id) continue;
        summaries.set(row.conversation_id, summaryRowToMetadata(row.conversation_id, row));
      }
    }, options);
    return { status: 'ok', summaries };
  } catch (err) {
    if (options?.throwOnError && isRetryableSqliteError(err)) throw err;
    return { status: 'failed', error: err };
  }
}

export function readAntigravityConversationSummaries(
  summaryDbPath: string,
  options?: SqliteReadRetryOptions,
): Map<string, AntigravitySummaryMetadata> {
  const result = readAntigravityConversationSummariesDetailed(summaryDbPath, options);
  return result.status === 'ok' ? result.summaries : new Map<string, AntigravitySummaryMetadata>();
}

export interface AntigravitySummaryLoader {
  get(
    conversationDbPath: string,
    sessionId: string,
    options?: SqliteReadRetryOptions & { summaryDbPath?: string | null; summaryDbStamp?: string },
  ): AntigravitySummaryMetadata | null;
  getDetailed(
    conversationDbPath: string,
    sessionId: string,
    options?: SqliteReadRetryOptions & { summaryDbPath?: string | null; summaryDbStamp?: string },
  ): AntigravitySummaryReadResult;
}

export function createAntigravitySummaryLoader(
  defaultOptions?: SqliteReadRetryOptions,
): AntigravitySummaryLoader {
  const loadedByDbPath = new Map<string, { stamp: string; summaries: Map<string, AntigravitySummaryMetadata> }>();

  const getDetailed: AntigravitySummaryLoader['getDetailed'] = (conversationDbPath, sessionId, callOptions) => {
    const summaryDbPath = callOptions?.summaryDbPath !== undefined
      ? callOptions.summaryDbPath
      : findAntigravitySummaryDbPath(conversationDbPath);
    if (!summaryDbPath) return { status: 'ok', summary: null };

    const resolved = path.resolve(summaryDbPath);
    const currentStamp = callOptions?.summaryDbStamp ?? readAntigravitySummaryDbStamp(resolved);
    const cached = loadedByDbPath.get(resolved);
    if (cached && cached.stamp === currentStamp) {
      return { status: 'ok', summary: cached.summaries.get(sessionId) ?? null };
    }

    const shouldThrow = callOptions?.throwOnError ?? defaultOptions?.throwOnError ?? false;
    const mergedOptions: SqliteReadRetryOptions = {
      retryDelaysMs: callOptions?.retryDelaysMs ?? defaultOptions?.retryDelaysMs,
      busyTimeoutMs: callOptions?.busyTimeoutMs ?? defaultOptions?.busyTimeoutMs,
      throwOnError: shouldThrow,
    };
    const stampBefore = readAntigravitySummaryDbStamp(resolved);
    const batch = readAntigravityConversationSummariesDetailed(resolved, mergedOptions);
    if (batch.status === 'failed') {
      return { status: 'failed', error: batch.error };
    }
    const stampAfter = readAntigravitySummaryDbStamp(resolved);
    if (stampBefore === stampAfter) {
      loadedByDbPath.set(resolved, { stamp: stampAfter, summaries: batch.summaries });
    } else {
      loadedByDbPath.delete(resolved);
    }
    return { status: 'ok', summary: batch.summaries.get(sessionId) ?? null };
  };

  return {
    get(conversationDbPath, sessionId, callOptions) {
      const result = getDetailed(conversationDbPath, sessionId, callOptions);
      return result.status === 'ok' ? result.summary : null;
    },
    getDetailed,
  };
}

export function readAntigravityConversationSummaryDetailed(
  conversationDbPath: string,
  sessionId: string,
  options?: SqliteReadRetryOptions,
): AntigravitySummaryReadResult {
  const summaryDbPath = findAntigravitySummaryDbPath(conversationDbPath);
  if (!summaryDbPath) return { status: 'ok', summary: null };

  try {
    const summary = openReadOnlySqliteWithRetry(summaryDbPath, (summaryDb) => {
      const table = summaryDb.prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conversation_summaries'",
      ).get();
      if (!table) return null;

      const columns = new Set(
        (summaryDb.prepare('PRAGMA table_info(conversation_summaries)').all() as Array<{ name: string }>)
          .map(col => col.name),
      );
      const selectCols = buildSummarySelectColumns(columns);
      const row = summaryDb.prepare(`
        SELECT ${selectCols.join(', ')}
        FROM conversation_summaries
        WHERE conversation_id = ?
      `).get(sessionId) as SummaryRow | undefined;
      if (!row) return null;

      return summaryRowToMetadata(sessionId, row);
    }, options);
    return { status: 'ok', summary };
  } catch (err) {
    if (options?.throwOnError && isRetryableSqliteError(err)) throw err;
    return { status: 'failed', error: err };
  }
}

export function readAntigravityConversationSummary(
  conversationDbPath: string,
  sessionId: string,
  options?: SqliteReadRetryOptions,
): AntigravitySummaryMetadata | null {
  const result = readAntigravityConversationSummaryDetailed(conversationDbPath, sessionId, options);
  return result.status === 'ok' ? result.summary : null;
}
