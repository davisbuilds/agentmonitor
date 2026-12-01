import os from 'node:os';
import path from 'node:path';

export type ProjectPathKind = 'invalid' | 'scratch' | 'agent-worktree' | 'path';

export interface ProjectPathClassification {
  kind: ProjectPathKind;
  project: string | null;
}

export interface ProjectPathOptions {
  scratchRoots?: readonly string[];
}

let scratchRootsOverride: readonly string[] | null = null;

function isWindowsDrivePrefix(segment: string): boolean {
  if (segment.length !== 2 || segment[1] !== ':') return false;
  const code = segment.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

export function isWorktreeContainerName(name: string): boolean {
  return name === '.worktrees' || name.endsWith('-worktrees');
}

function stripTrailingSeparators(value: string): string {
  let end = value.length;
  while (end > 0 && (value[end - 1] === '/' || value[end - 1] === '\\')) {
    end -= 1;
  }
  return value.slice(0, end);
}

function lastPathSegment(normalized: string): string {
  const lastSep = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'));
  return normalized.slice(lastSep + 1);
}

function canonicalizeSeparators(value: string): string {
  let out = '';
  let prevSlash = false;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i] === '\\' ? '/' : value[i]!;
    if (ch === '/') {
      if (!prevSlash) out += '/';
      prevSlash = true;
    } else {
      out += ch;
      prevSlash = false;
    }
  }
  return stripTrailingSeparators(out);
}

export function normalizeProjectPath(rawPath: string | null | undefined): string | null {
  if (!rawPath) return null;
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  const stripped = stripTrailingSeparators(trimmed);
  if (!stripped || stripped === '.' || stripped === '..' || isWindowsDrivePrefix(stripped)) {
    return null;
  }
  return stripped;
}

function getDefaultScratchRoots(): string[] {
  return [...new Set([
    '/tmp',
    '/private/tmp',
    '/var/folders',
    '/private/var/folders',
    os.tmpdir(),
    path.join(os.homedir(), 'Library'),
  ])];
}

export function setScratchRootsOverrideForTests(roots: readonly string[] | null): void {
  scratchRootsOverride = roots;
}

export function getEffectiveScratchRoots(override?: readonly string[]): readonly string[] {
  if (override !== undefined) return override;
  if (scratchRootsOverride !== null) return scratchRootsOverride;
  return getDefaultScratchRoots();
}

export function isInsideScratchRoot(normalizedPath: string, scratchRoots: readonly string[]): boolean {
  if (scratchRoots.length === 0) return false;
  const candidate = canonicalizeSeparators(normalizedPath);
  if (!candidate) return false;
  for (const root of scratchRoots) {
    const normalizedRoot = canonicalizeSeparators(root.trim());
    if (!normalizedRoot) continue;
    if (candidate === normalizedRoot || candidate.startsWith(`${normalizedRoot}/`)) {
      return true;
    }
  }
  return false;
}

function extractAgentWorktreeRepoPrefix(normalized: string): string | null {
  const slash = normalized.replaceAll('\\', '/');
  const parts = slash.split('/');
  for (let i = 0; i <= parts.length - 3; i += 1) {
    if (
      (parts[i] === '.claude' || parts[i] === '.codex')
      && parts[i + 1] === 'worktrees'
      && parts[i + 2] !== ''
      && parts[i + 2] !== '.'
      && parts[i + 2] !== '..'
    ) {
      return parts.slice(0, i).join('/');
    }
  }
  return null;
}

export function classifyProjectPath(
  rawPath: string | null | undefined,
  options?: ProjectPathOptions,
): ProjectPathClassification {
  const normalized = normalizeProjectPath(rawPath);
  if (!normalized) return { kind: 'invalid', project: null };

  const effectiveScratchRoots = getEffectiveScratchRoots(options?.scratchRoots);
  const agentRepoPrefix = extractAgentWorktreeRepoPrefix(normalized);
  if (agentRepoPrefix !== null) {
    const repoNormalized = normalizeProjectPath(agentRepoPrefix);
    if (!repoNormalized) return { kind: 'invalid', project: null };
    const repoName = lastPathSegment(repoNormalized);
    if (!repoName || repoName === '.' || repoName === '..' || isWindowsDrivePrefix(repoName)) {
      return { kind: 'invalid', project: null };
    }
    if (isWorktreeContainerName(repoName) || isInsideScratchRoot(repoNormalized, effectiveScratchRoots)) {
      return { kind: 'scratch', project: null };
    }
    return { kind: 'agent-worktree', project: repoName };
  }

  const last = lastPathSegment(normalized);
  if (!last || last === '.' || last === '..' || isWindowsDrivePrefix(last)) {
    return { kind: 'invalid', project: null };
  }

  if (isWorktreeContainerName(last) || isInsideScratchRoot(normalized, effectiveScratchRoots)) {
    return { kind: 'scratch', project: null };
  }

  return { kind: 'path', project: last };
}

export function deriveProjectNameFromPath(
  rawPath: string | null | undefined,
  options?: ProjectPathOptions,
): string | null {
  return classifyProjectPath(rawPath, options).project;
}
