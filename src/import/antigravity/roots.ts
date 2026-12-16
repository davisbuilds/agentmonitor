import fs from 'node:fs';
import path from 'node:path';
import { resolveAntigravityDirs } from '../../history-roots.js';
import { discoverDbFilesRecursive } from '../../util/file-discovery.js';
import { normalizeExcludePatterns, shouldExcludePath } from '../../util/path-excludes.js';
import { openReadOnlySqliteWithRetry, type SqliteReadRetryOptions } from './sqlite.js';

interface AntigravityDbCandidate {
  filePath: string;
  rootIndex: number;
}

interface AntigravityRootResolutionOptions {
  antigravityDirs?: readonly string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

export interface AntigravityDiscoveryOptions {
  excludePatterns?: string[];
  antigravityDirs?: readonly string[];
  sqliteReadOptions?: SqliteReadRetryOptions;
}

export function resolveAntigravityRootDirs(
  dirOrDirs?: string | readonly string[],
  options?: AntigravityRootResolutionOptions,
): string[] {
  if (dirOrDirs !== undefined) {
    if (typeof dirOrDirs === 'string') return [dirOrDirs];
    return [...new Set(dirOrDirs)];
  }
  if (options?.antigravityDirs !== undefined) {
    return [...new Set(options.antigravityDirs)];
  }
  return resolveAntigravityDirs(options?.env, options?.cwd);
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

function effectiveDbMtimeNs(filePath: string): bigint | null {
  const dbStat = safeBigIntStat(filePath);
  if (!dbStat || !dbStat.isFile()) return null;
  const walStat = safeBigIntStat(`${filePath}-wal`);
  const walMtimeNs = walStat && walStat.isFile() && walStat.size > 0n ? walStat.mtimeNs : 0n;
  return dbStat.mtimeNs > walMtimeNs ? dbStat.mtimeNs : walMtimeNs;
}

function countAntigravitySteps(filePath: string, sqliteReadOptions?: SqliteReadRetryOptions): number {
  const dbStat = safeBigIntStat(filePath);
  if (!dbStat || !dbStat.isFile()) return -1;
  if (dbStat.size === 0n) return 0;
  try {
    return openReadOnlySqliteWithRetry(filePath, (db) => {
      const hasSteps = db.prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'",
      ).get() !== undefined;
      if (!hasSteps) return 0;
      const row = db.prepare('SELECT COUNT(*) AS count FROM steps').get() as { count?: number } | undefined;
      return Number(row?.count ?? 0);
    }, sqliteReadOptions) ?? -1;
  } catch {
    return -1;
  }
}

function selectWinningAntigravityDbPath(
  candidates: readonly AntigravityDbCandidate[],
  sqliteReadOptions?: SqliteReadRetryOptions,
): string | null {
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0]!.filePath;

  const scored: Array<AntigravityDbCandidate & { mtimeNs: bigint }> = [];
  let maxMtimeNs: bigint | null = null;
  for (const candidate of candidates) {
    const mtimeNs = effectiveDbMtimeNs(candidate.filePath);
    if (mtimeNs === null) continue;
    scored.push({ ...candidate, mtimeNs });
    if (maxMtimeNs === null || mtimeNs > maxMtimeNs) {
      maxMtimeNs = mtimeNs;
    }
  }
  if (scored.length === 0 || maxMtimeNs === null) return null;

  const topByMtime = scored.filter(candidate => candidate.mtimeNs === maxMtimeNs);
  if (topByMtime.length === 1) return topByMtime[0]!.filePath;

  // WHY: Only open SQLite to count steps when a duplicate conversation ID ties on mtime.
  const withSteps = topByMtime.map(candidate => ({
    ...candidate,
    stepCount: countAntigravitySteps(candidate.filePath, sqliteReadOptions),
  }));
  withSteps.sort((a, b) => (
    (b.stepCount - a.stepCount)
    || (a.rootIndex - b.rootIndex)
    || a.filePath.localeCompare(b.filePath)
  ));
  return withSteps[0]!.filePath;
}

function isWithinDirectory(rootDir: string, candidatePath: string): boolean {
  const rel = path.relative(rootDir, candidatePath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function discoverAntigravityDbFiles(
  dirOrDirs?: string | readonly string[],
  options?: AntigravityDiscoveryOptions,
): string[] {
  const roots = resolveAntigravityRootDirs(dirOrDirs, { antigravityDirs: options?.antigravityDirs });
  const bySessionId = new Map<string, AntigravityDbCandidate[]>();
  const seenResolvedPaths = new Set<string>();

  for (const [rootIndex, rootDir] of roots.entries()) {
    const conversationsDir = path.join(rootDir, 'conversations');
    const files = discoverDbFilesRecursive(conversationsDir, { excludePatterns: options?.excludePatterns });
    for (const filePath of files) {
      const resolved = path.resolve(filePath);
      if (seenResolvedPaths.has(resolved)) continue;
      seenResolvedPaths.add(resolved);
      const sessionId = path.basename(filePath, '.db');
      const existing = bySessionId.get(sessionId);
      if (existing) existing.push({ filePath, rootIndex });
      else bySessionId.set(sessionId, [{ filePath, rootIndex }]);
    }
  }

  const winners: string[] = [];
  for (const candidates of bySessionId.values()) {
    const winner = selectWinningAntigravityDbPath(candidates, options?.sqliteReadOptions);
    if (winner) winners.push(winner);
  }
  return winners.sort();
}

export function resolveWinningAntigravityDbForSession(
  sessionId: string,
  rootDirs: readonly string[],
  options?: {
    excludePatterns?: string[];
    sqliteReadOptions?: SqliteReadRetryOptions;
    extraCandidatePath?: string;
  },
): string | null {
  if (!sessionId || sessionId.includes('/') || sessionId.includes('\\') || sessionId.includes('..') || sessionId.includes('\0')) {
    return null;
  }
  const excludePatterns = normalizeExcludePatterns(options?.excludePatterns);
  const candidates: AntigravityDbCandidate[] = [];
  const seenResolved = new Set<string>();
  const expectedFileName = `${sessionId}.db`;
  const extraResolved = options?.extraCandidatePath ? path.resolve(options.extraCandidatePath) : null;

  const addCandidate = (filePath: string, conversationsDir: string, rootIndex: number) => {
    if (!isWithinDirectory(conversationsDir, filePath) || path.basename(filePath) !== expectedFileName) {
      return;
    }
    const resolved = path.resolve(filePath);
    if (seenResolved.has(resolved)) return;
    if (shouldExcludePath(conversationsDir, filePath, excludePatterns)) return;
    const stat = safeBigIntStat(filePath);
    if (!stat || !stat.isFile()) return;
    seenResolved.add(resolved);
    candidates.push({ filePath, rootIndex });
  };

  for (const [rootIndex, rootDir] of rootDirs.entries()) {
    const conversationsDir = path.join(rootDir, 'conversations');
    for (const filePath of discoverDbFilesRecursive(conversationsDir, { excludePatterns })) {
      if (path.basename(filePath) === expectedFileName) {
        addCandidate(filePath, conversationsDir, rootIndex);
      }
    }
    if (extraResolved && options?.extraCandidatePath && isWithinDirectory(conversationsDir, options.extraCandidatePath)) {
      addCandidate(options.extraCandidatePath, conversationsDir, rootIndex);
    }
  }

  return selectWinningAntigravityDbPath(candidates, options?.sqliteReadOptions);
}

export function isWinningAntigravityDbPath(
  candidateDbPath: string,
  rootDirs: readonly string[],
  options?: {
    excludePatterns?: string[];
    sqliteReadOptions?: SqliteReadRetryOptions;
  },
): boolean {
  if (rootDirs.length === 0) return true;
  const sessionId = path.basename(candidateDbPath, '.db');
  const winner = resolveWinningAntigravityDbForSession(sessionId, rootDirs, {
    excludePatterns: options?.excludePatterns,
    sqliteReadOptions: options?.sqliteReadOptions,
    extraCandidatePath: candidateDbPath,
  });
  return winner !== null && path.resolve(winner) === path.resolve(candidateDbPath);
}
