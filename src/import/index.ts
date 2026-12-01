import { createConfig } from '../config.js';
import { getDb } from '../db/connection.js';
import { selectHarnessAdapters } from '../harnesses/registry.js';
import type { ImportFileResult, ImportOptions, ImportResult } from './shared.js';

export type { ImportFileResult, ImportOptions, ImportResult, ImportSource } from './shared.js';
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
      excludePatterns,
      runtimeConfig,
    }));
  }

  let totalEventsFound = 0;
  let totalEventsImported = 0;
  let totalEventsRefreshed = 0;
  let totalEventsRemoved = 0;
  let totalDuplicates = 0;
  let skippedFiles = 0;

  for (const f of files) {
    totalEventsFound += f.eventsFound;
    totalEventsImported += f.eventsImported;
    totalEventsRefreshed += f.eventsRefreshed;
    totalEventsRemoved += f.eventsRemoved;
    totalDuplicates += f.skippedDuplicate;
    if (f.skippedUnchanged) skippedFiles++;
  }

  return {
    files,
    totalFiles: files.length,
    totalEventsFound,
    totalEventsImported,
    totalEventsRefreshed,
    totalEventsRemoved,
    totalDuplicates,
    skippedFiles,
  };
}
