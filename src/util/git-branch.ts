import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { config } from '../config.js';

const branchCache = new Map<string, { branch: string | null; ts: number }>();
const CACHE_TTL_MS = 60_000;
const MAX_BRANCH_CACHE_ENTRIES = 512;

export interface ResolveGitBranchOptions {
  projectsDir?: string;
  runGit?: (cwd: string) => string | null;
}

function isValidProjectSegment(project: string): boolean {
  if (!project || project === '.' || project === '..') return false;
  return !/[/\\\0]/.test(project);
}

function setBoundedBranchCache(key: string, branch: string | null, now: number): void {
  branchCache.delete(key);
  if (branchCache.size >= MAX_BRANCH_CACHE_ENTRIES) {
    for (const [existingKey, entry] of branchCache) {
      if (now - entry.ts >= CACHE_TTL_MS) {
        branchCache.delete(existingKey);
      }
    }
    while (branchCache.size >= MAX_BRANCH_CACHE_ENTRIES) {
      const oldestKey = branchCache.keys().next().value;
      if (oldestKey === undefined) break;
      branchCache.delete(oldestKey);
    }
  }
  branchCache.set(key, { branch, ts: now });
}

function defaultRunGit(dir: string): string | null {
  return execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
    cwd: dir,
    timeout: 2000,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim() || null;
}

export function clearBranchCacheForTests(): void {
  branchCache.clear();
}

export function getBranchCacheSizeForTests(): number {
  return branchCache.size;
}

/**
 * Resolve the current git branch for a project directory.
 * Returns null if the project can't be found or isn't a git repo.
 */
export function resolveGitBranch(project: string, options: ResolveGitBranchOptions = {}): string | null {
  const baseDir = options.projectsDir ?? config.projectsDir;
  if (!baseDir || !isValidProjectSegment(project)) return null;

  const root = path.resolve(baseDir);
  const dir = path.resolve(root, project);
  if (path.dirname(dir) !== root) return null;

  const cacheKey = `${root}\0${project}`;
  const now = Date.now();
  const cached = branchCache.get(cacheKey);
  if (cached && now - cached.ts < CACHE_TTL_MS) return cached.branch;

  try {
    const branch = (options.runGit ?? defaultRunGit)(dir);
    setBoundedBranchCache(cacheKey, branch, now);
    return branch;
  } catch {
    setBoundedBranchCache(cacheKey, null, now);
    return null;
  }
}
