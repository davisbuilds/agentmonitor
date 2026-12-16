import { createConfig } from '../config.js';
import { getDb } from '../db/connection.js';
import { selectHarnessAdapters } from '../harnesses/registry.js';
import {
  summarizeImportResults,
  type AsyncImportOptions,
  type ImportFileResult,
  type ImportOptions,
  type ImportResult,
} from './shared.js';

export type { AsyncImportOptions, ImportFileResult, ImportOptions, ImportResult, ImportSource } from './shared.js';
export { readCodexRollout, reconcileCodexRollout, type CodexRolloutRead } from './codex-rollout.js';

export function runImport(options: ImportOptions, db = getDb()): ImportResult {
  const runtimeConfig = createConfig();
  const excludePatterns = options.excludePatterns ?? runtimeConfig.sync.excludePatterns;
  const adapters = selectHarnessAdapters(options.source);
  const files: ImportFileResult[] = [];

  for (const adapter of adapters) {
    files.push(...adapter.importAll(db, {
      from: options.from,
      to: options.to,
      dryRun: options.dryRun,
      force: options.force,
      claudeDir: options.claudeDir,
      codexDir: options.codexDir,
      antigravityDir: options.antigravityDir,
      antigravityDirs: options.antigravityDirs,
      excludePatterns,
      runtimeConfig,
      parserVersion: options.parserVersion,
    }));
  }

  return summarizeImportResults(files);
}

export async function runImportAsync(options: AsyncImportOptions, db = getDb()): Promise<ImportResult> {
  const runtimeConfig = createConfig();
  const excludePatterns = options.excludePatterns ?? runtimeConfig.sync.excludePatterns;
  const adapters = selectHarnessAdapters(options.source);
  const files: ImportFileResult[] = [];

  for (const adapter of adapters) {
    if (options.signal?.aborted) break;
    files.push(...await adapter.importAllAsync(db, {
      from: options.from,
      to: options.to,
      dryRun: options.dryRun,
      force: options.force,
      claudeDir: options.claudeDir,
      codexDir: options.codexDir,
      antigravityDir: options.antigravityDir,
      antigravityDirs: options.antigravityDirs,
      excludePatterns,
      runtimeConfig,
      parserVersion: options.parserVersion,
      signal: options.signal,
      coordinateWithWatcher: options.coordinateWithWatcher,
    }));
  }

  return summarizeImportResults(files);
}
