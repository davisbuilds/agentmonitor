import fs from 'node:fs';
import path from 'node:path';
import { isPrivacyProtectedPath } from './privacy-protected.js';
import {
  deriveProjectNameFromPath,
  getEffectiveScratchRoots,
  isInsideScratchRoot,
  isWorktreeContainerName,
  setScratchRootsOverrideForTests,
} from './project-path.js';

/**
 * Canonical project identity: the git repository a working directory belongs
 * to, named after the repository root. A linked worktree in a worktree area
 * (`.worktrees/`, `*-worktrees/`, `.claude/worktrees/`, `.codex/worktrees/`)
 * folds into its main repository; a worktree elsewhere, or a submodule, keeps
 * its own name. A directory outside any repository is named after itself.
 *
 * Transcripts outlive their directories, so a removed path is still resolved
 * where its shape allows: an agent worktree folds into the repository above
 * it, a run directory in a worktree area folds into the longest sibling
 * repository name it starts with, and a removed directory inside a repository
 * that still exists belongs to that repository. Scratch work (see isScratch)
 * has no project; anything else keeps its own name.
 */

// WHY: Expiring the cache lets a running server observe filesystem changes without resolving every
// path on every import.
const CACHE_TTL_MS = 30_000;
const MAX_CACHE_ENTRIES = 2048;
const resolved = new Map<string, { name: string | null; at: number }>();
const reposByParent = new Map<string, { repos: string[]; at: number }>();

function fresh<T extends { at: number }>(entry: T | undefined): T | undefined {
  return entry && Date.now() - entry.at < CACHE_TTL_MS ? entry : undefined;
}

function setBoundedCache<T extends { at: number }>(map: Map<string, T>, key: string, entry: T): void {
  map.delete(key);
  if (map.size >= MAX_CACHE_ENTRIES) {
    const now = Date.now();
    for (const [existingKey, existingValue] of map) {
      if (now - existingValue.at >= CACHE_TTL_MS) {
        map.delete(existingKey);
      }
    }
    while (map.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
  }
  map.set(key, entry);
}

function isWorktreeContainer(dir: string): boolean {
  return isWorktreeContainerName(path.basename(dir));
}

function inWorktreeArea(dir: string): boolean {
  return isWorktreeContainer(path.dirname(dir))
    || /\/\.(claude|codex)\/worktrees\//.test(`${dir}/`);
}

function statOrNull(target: string): fs.Stats | null {
  if (isPrivacyProtectedPath(target)) return null;
  try {
    return fs.statSync(target);
  } catch {
    return null;
  }
}

/** The main repository root a gitfile's worktree belongs to, or null. */
function worktreeMainRoot(gitfile: string): string | null {
  if (isPrivacyProtectedPath(gitfile)) return null;
  let gitdir: string;
  try {
    const match = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(gitfile, 'utf8'));
    if (!match) return null;
    gitdir = path.resolve(path.dirname(gitfile), match[1].trim());
  } catch {
    return null;
  }
  if (isPrivacyProtectedPath(gitdir)) return null;
  let commondir: string;
  try {
    commondir = path.resolve(gitdir, fs.readFileSync(path.join(gitdir, 'commondir'), 'utf8').trim());
  } catch {
    return null; // WHY: Submodules can omit commondir.
  }
  return path.basename(commondir) === '.git' ? path.dirname(commondir) : null;
}

/** The repository root containing an existing directory, or null. */
function gitRoot(dir: string): string | null {
  for (let current = dir; ; current = path.dirname(current)) {
    if (isPrivacyProtectedPath(current)) return null;
    const marker = statOrNull(path.join(current, '.git'));
    if (marker?.isDirectory()) return current;
    if (marker?.isFile()) {
      const main = inWorktreeArea(current) ? worktreeMainRoot(path.join(current, '.git')) : null;
      return main ?? current;
    }
    if (path.dirname(current) === current) return null;
  }
}

/** Repository directories directly under `parent`, longest name first. */
function siblingRepos(parent: string): string[] {
  if (isPrivacyProtectedPath(parent)) return [];
  let repos = fresh(reposByParent.get(parent))?.repos;
  if (!repos) {
    try {
      repos = fs.readdirSync(parent, { withFileTypes: true })
        .filter(entry => {
          if (!entry.isDirectory()) return false;
          const childDir = path.join(parent, entry.name);
          if (isPrivacyProtectedPath(childDir)) return false;
          return statOrNull(path.join(childDir, '.git')) !== null;
        })
        .map(entry => entry.name)
        .sort((a, b) => b.length - a.length);
    } catch {
      repos = [];
    }
    setBoundedCache(reposByParent, parent, { repos, at: Date.now() });
  }
  return repos;
}

function resolveRoot(dir: string): string {
  if (statOrNull(dir)?.isDirectory()) return gitRoot(dir) ?? dir;

  const agentWorktree = /^(.*?)\/\.(claude|codex)\/worktrees\/[^/]+/.exec(dir);
  if (agentWorktree?.[1]) return resolveRoot(agentWorktree[1]);

  for (let current = dir; path.dirname(current) !== current; current = path.dirname(current)) {
    const container = path.dirname(current);
    if (!isWorktreeContainer(container)) continue;
    const run = path.basename(current);
    const parent = path.dirname(container);
    const repo = siblingRepos(parent).find(name => run === name || run.startsWith(`${name}-`));
    if (repo) return path.join(parent, repo);
    break;
  }

  for (let current = path.dirname(dir); path.dirname(current) !== current; current = path.dirname(current)) {
    if (!statOrNull(current)?.isDirectory()) continue;
    return gitRoot(current) ?? dir;
  }
  return dir;
}

/**
 * Scratch work names no project: a directory no repository holds that is a
 * worktree container itself, or sits in a temp root or an app-support folder.
 * Named after themselves, such directories filled project lists with `tmp`,
 * `T`, and mkdtemp names. A repository there is still a project.
 */
function isScratch(root: string): boolean {
  if (statOrNull(path.join(root, '.git'))) return false;
  if (isWorktreeContainer(root)) return true;
  return isInsideScratchRoot(root, getEffectiveScratchRoots());
}

/** Replace the scratch roots for a test; null restores the defaults. */
export function setScratchRootsForTests(roots: string[] | null): void {
  setScratchRootsOverrideForTests(roots);
  resolved.clear();
}

export function getProjectIdentityCacheSizesForTests(): { resolved: number; reposByParent: number } {
  return {
    resolved: resolved.size,
    reposByParent: reposByParent.size,
  };
}

/** The project a working directory belongs to, or null without one. */
export function projectNameFromCwd(cwd: string | null | undefined): string | null {
  const trimmed = cwd?.trim();
  if (!trimmed) return null;
  const dir = path.resolve(trimmed);
  const cached = fresh(resolved.get(dir));
  if (cached) return cached.name;
  if (isPrivacyProtectedPath(dir)) {
    const name = deriveProjectNameFromPath(dir);
    setBoundedCache(resolved, dir, { name, at: Date.now() });
    return name;
  }
  const root = resolveRoot(dir);
  const name = isScratch(root) ? null : path.basename(root) || null;
  setBoundedCache(resolved, dir, { name, at: Date.now() });
  return name;
}
