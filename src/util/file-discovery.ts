import fs from 'fs';
import path from 'path';
import { normalizeExcludePatterns, shouldExcludePath } from './path-excludes.js';
import { COMPRESSED_ROLLOUT_SUFFIX } from './transcript-file.js';

interface DiscoveryOptions {
  excludePatterns?: string[];
}

function discoverFilesRecursive(
  rootDir: string,
  predicate: (entry: fs.Dirent, fullPath: string) => boolean,
  options: DiscoveryOptions = {},
): string[] {
  const files: string[] = [];
  const excludePatterns = normalizeExcludePatterns(options.excludePatterns);

  if (!fs.existsSync(rootDir)) return files;

  const stack = [rootDir];
  while (stack.length > 0) {
    const currentDir = stack.pop();
    if (!currentDir) continue;

    for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        if (shouldExcludePath(rootDir, fullPath, excludePatterns)) {
          continue;
        }
        stack.push(fullPath);
        continue;
      }

      if (!shouldExcludePath(rootDir, fullPath, excludePatterns) && predicate(entry, fullPath)) {
        files.push(fullPath);
      }
    }
  }

  return files.sort();
}

const WORKFLOW_JOURNAL = /[\\/]subagents[\\/]workflows[\\/](?:.*[\\/])?journal\.jsonl$/;
const CONNECTOR_DOWNLOAD = /[\\/]connector-downloads[\\/]/;

/**
 * Whether a file under Claude Code's projects directory is a conversation
 * transcript. A workflow run's journal sits beside its subagents' transcripts
 * and records the run, not a conversation. A file a connector offered is saved
 * there too, and can hold anything.
 */
export function isClaudeTranscriptFile(filePath: string): boolean {
  return filePath.endsWith('.jsonl') && !WORKFLOW_JOURNAL.test(filePath) && !CONNECTOR_DOWNLOAD.test(filePath);
}

/** Every transcript under Claude Code's projects directory. */
export function discoverClaudeTranscriptFiles(projectsDir: string, options: DiscoveryOptions = {}): string[] {
  return discoverFilesRecursive(projectsDir, (entry, fullPath) => entry.isFile() && isClaudeTranscriptFile(fullPath), options);
}

/**
 * Codex rollouts, plain or compressed. A rollout seen in both forms, as while
 * Codex compresses it, is listed once, as the plain file a live session appends to.
 */
export function discoverCodexRolloutFilesRecursive(rootDir: string, options: DiscoveryOptions = {}): string[] {
  const files = discoverFilesRecursive(
    rootDir,
    entry => entry.isFile() && (entry.name.endsWith('.jsonl') || entry.name.endsWith(COMPRESSED_ROLLOUT_SUFFIX)),
    options,
  );
  const plain = new Set(files.filter(file => file.endsWith('.jsonl')));
  return files.filter(file => !file.endsWith(COMPRESSED_ROLLOUT_SUFFIX) || !plain.has(file.slice(0, -'.zst'.length)));
}

export function discoverDbFilesRecursive(rootDir: string, options: DiscoveryOptions = {}): string[] {
  return discoverFilesRecursive(rootDir, entry => entry.isFile() && entry.name.endsWith('.db'), options);
}
