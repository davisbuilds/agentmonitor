import fs from 'node:fs';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type Database from 'better-sqlite3';
import { config } from '../config.js';
import type { EventRow } from '../db/queries.js';
import { syncClaudeHookLiveEvent } from '../live/claude-adapter.js';
import {
  discoverClaudeCodeLogs,
  hashContent as hashClaudeContent,
  parseClaudeCodeFile,
} from '../import/claude-code.js';
import { reconcileClaudeImportFile } from '../import/claude-reconcile.js';
import {
  diskStamp,
  getImportState,
  hasImportParserUpgrade,
  importEvents,
  isUnchanged,
  isUnchangedOnDisk,
  skipIfMissing,
  unchangedResult,
  type DiskStamp,
  type ImportFileResult,
} from '../import/shared.js';
import { isClaudeTranscriptFile } from '../util/file-discovery.js';
import { transcriptBaseName } from '../util/transcript-file.js';
import {
  discoverSessionFiles,
  syncAllFiles,
  syncAllFilesAsync,
  syncSessionFileDetailed,
} from '../watcher/index.js';
import { syncCoordinator } from '../watcher/sync-coordinator.js';
import type {
  HarnessAdapter,
  HarnessAsyncImportOptions,
  HarnessAsyncSyncOptions,
  HarnessDiscoveryOptions,
  HarnessImportOptions,
  HarnessRootOverrides,
  HarnessRuntimeConfig,
  HarnessSyncOptions,
  HarnessWatchContext,
  HarnessWatcherHandle,
} from './types.js';
import { createJsonlDirectoryWatcher } from './watch-helpers.js';

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*m/g;

function cleanText(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, '').replace(/\s+/g, ' ').trim();
}

function derivePreviewFromText(text: string | null | undefined): string | null {
  if (!text) return null;
  if (text.includes('<local-command-caveat>')) return null;
  if (text.includes('<command-name>')) return null;
  if (text.includes('<local-command-stdout>')) return null;
  if (text.includes('<local-command-stderr>')) return null;
  return cleanText(text).slice(0, 200) || null;
}

function backfillStaleSessionTitles(db: Database.Database): { updated: number; fallbackOnly: number } {
  const sessions = db.prepare(`
    SELECT id
    FROM browsing_sessions
    WHERE first_message LIKE '%<local-command-caveat>%'
       OR first_message LIKE '%<command-name>%'
       OR first_message LIKE '%<local-command-stdout>%'
       OR first_message LIKE '%<local-command-stderr>%'
  `).all() as Array<{ id: string }>;

  const listMessages = db.prepare(`
    SELECT content
    FROM messages
    WHERE session_id = ?
    ORDER BY ordinal
  `);
  const updateSession = db.prepare('UPDATE browsing_sessions SET first_message = ? WHERE id = ?');

  let updated = 0;
  let fallbackOnly = 0;

  const txn = db.transaction(() => {
    for (const session of sessions) {
      const messages = listMessages.all(session.id) as Array<{ content: string }>;
      let preview: string | null = null;

      for (const message of messages) {
        try {
          const blocks = JSON.parse(message.content) as Array<{ type?: string; text?: string }>;
          const textBlock = blocks.find(block => block?.type === 'text' && typeof block.text === 'string' && block.text.trim());
          preview = derivePreviewFromText(textBlock?.text);
        } catch {
          preview = derivePreviewFromText(message.content);
        }

        if (preview) break;
      }

      if (!preview) {
        preview = 'Local command activity';
        fallbackOnly++;
      }

      updateSession.run(preview, session.id);
      updated++;
    }
  });

  txn();
  return { updated, fallbackOnly };
}

function resolveClaudeRoot(overrides?: HarnessRootOverrides, runtimeConfig?: HarnessRuntimeConfig): string {
  return overrides?.claudeDir ?? runtimeConfig?.claudeDir ?? config.claudeDir;
}

export interface PreReadClaudeFile {
  bytes: Buffer;
  hash: string;
  stamp: DiskStamp;
}

export function importClaudeBytes(
  db: Database.Database,
  filePath: string,
  preRead: PreReadClaudeFile,
  options: HarnessImportOptions = {},
  expectedParserVersion: number = claudeHarnessAdapter.importParserVersion,
): ImportFileResult {
  const checkOptions = { ...options, parserVersion: expectedParserVersion };
  const existingState = getImportState(filePath, db);
  const parserUpgrade = hasImportParserUpgrade(existingState, expectedParserVersion);
  if (isUnchanged(filePath, preRead.hash, preRead.stamp, checkOptions, db)) {
    return unchangedResult(filePath, 'claude-code');
  }

  const diagnostics = { malformedLines: 0 };
  const events = parseClaudeCodeFile(filePath, {
    from: options.from,
    to: options.to,
    diagnostics,
    content: preRead.bytes,
  });
  const isDateScoped = options.from !== undefined || options.to !== undefined;
  const ownsLegacyIdentity = events.length > 0 && path.basename(filePath, '.jsonl') === events[0].session_id;

  if (!isDateScoped && diagnostics.malformedLines === 0) {
    const { imported, refreshed, removed, duplicates } = reconcileClaudeImportFile(db, filePath, events, {
      fileHash: preRead.hash,
      fileSize: preRead.stamp.size,
      fileMtime: preRead.stamp.mtime,
      parserVersion: expectedParserVersion,
      dryRun: options.dryRun,
      ownsLegacyIdentity,
      excludePatterns: options.excludePatterns,
    });
    return {
      path: filePath,
      source: 'claude-code',
      eventsFound: events.length,
      eventsImported: imported,
      eventsRefreshed: refreshed,
      eventsRemoved: removed,
      skippedDuplicate: duplicates,
      skippedUnchanged: false,
      parserUpgrade,
    };
  }

  const { imported, duplicates, refreshed } = importEvents(
    events,
    options.dryRun ?? false,
    ownsLegacyIdentity,
    true,
    db,
  );

  return {
    path: filePath,
    source: 'claude-code',
    eventsFound: events.length,
    eventsImported: imported,
    eventsRefreshed: refreshed,
    eventsRemoved: 0,
    skippedDuplicate: duplicates,
    skippedUnchanged: false,
    parserUpgrade,
  };
}

export function processClaudeFile(
  filePath: string,
  options: HarnessImportOptions,
  db: Database.Database,
  expectedParserVersion: number = claudeHarnessAdapter.importParserVersion,
): ImportFileResult {
  const checkOptions = { ...options, parserVersion: expectedParserVersion };
  const stamp = diskStamp(filePath);
  if (stamp && isUnchangedOnDisk(filePath, stamp, checkOptions, db)) return unchangedResult(filePath, 'claude-code');
  const bytes = fs.readFileSync(filePath);
  const hash = hashClaudeContent(bytes);
  return importClaudeBytes(db, filePath, { bytes, hash, stamp }, options, expectedParserVersion);
}

export const claudeHarnessAdapter: HarnessAdapter = {
  id: 'claude',
  eventAgentType: 'claude_code',
  importSource: 'claude-code',
  importParserVersion: 3,
  watcherParserVersion: 2,
  watcherImportsEvents: false,
  defaultIntegrationMode: 'claude-jsonl',
  defaultFidelity: 'full',

  resolveRootDir(overrides?: HarnessRootOverrides, runtimeConfig?: HarnessRuntimeConfig): string {
    return resolveClaudeRoot(overrides, runtimeConfig);
  },

  discoverImportFiles(options: HarnessDiscoveryOptions = {}): string[] {
    return discoverClaudeCodeLogs(resolveClaudeRoot(options, options.runtimeConfig), {
      excludePatterns: options.excludePatterns,
    });
  },

  discoverSessionFiles(options: HarnessDiscoveryOptions = {}): string[] {
    return discoverSessionFiles(resolveClaudeRoot(options, options.runtimeConfig), {
      excludePatterns: options.excludePatterns,
    });
  },

  importAll(db: Database.Database, options: HarnessImportOptions = {}): ImportFileResult[] {
    const files = this.discoverImportFiles(options);
    const parserVersion = options.parserVersion ?? this.importParserVersion;
    return files.map(filePath => skipIfMissing(filePath, 'claude-code', () => processClaudeFile(filePath, options, db, parserVersion)));
  },

  async importAllAsync(db: Database.Database, options: HarnessAsyncImportOptions = {}): Promise<ImportFileResult[]> {
    const signal = options.signal;
    if (signal?.aborted) return [];
    const files = this.discoverImportFiles(options);
    const parserVersion = options.parserVersion ?? this.importParserVersion;
    const results: ImportFileResult[] = [];
    for (const [index, filePath] of files.entries()) {
      if (index > 0 && !signal?.aborted) {
        try {
          await nextTurn(undefined, { signal });
        } catch (error) {
          if (!signal?.aborted) throw error;
        }
      }
      if (signal?.aborted) break;
      if (options.coordinateWithWatcher && syncCoordinator.isFileBusyForImport(this.id, filePath)) {
        results.push(unchangedResult(filePath, 'claude-code'));
        continue;
      }
      const importFile = () => skipIfMissing(filePath, 'claude-code', () => processClaudeFile(filePath, options, db, parserVersion));
      results.push(options.coordinateWithWatcher ? syncCoordinator.withFileSync(this.id, filePath, importFile) : importFile());
    }
    return results;
  },

  syncFile(
    db: Database.Database,
    filePath: string,
    options?: { force?: boolean; parserVersion?: number; importParserVersion?: number },
  ) {
    return syncSessionFileDetailed(db, filePath, {
      force: options?.force,
      parserVersion: options?.parserVersion ?? this.watcherParserVersion,
      importParserVersion: options?.importParserVersion,
    });
  },

  syncAll(db: Database.Database, options: HarnessSyncOptions = {}) {
    return syncAllFiles(db, resolveClaudeRoot(options, options.runtimeConfig), {
      force: options.force,
      excludePatterns: options.excludePatterns,
      parserVersion: options.parserVersion ?? this.watcherParserVersion,
      importParserVersion: options.importParserVersion,
      onOutcome: options.onOutcome,
    });
  },

  syncAllAsync(db: Database.Database, options: HarnessAsyncSyncOptions = {}) {
    return syncAllFilesAsync(db, resolveClaudeRoot(options, options.runtimeConfig), {
      force: options.force,
      excludePatterns: options.excludePatterns,
      parserVersion: options.parserVersion ?? this.watcherParserVersion,
      importParserVersion: options.importParserVersion,
      onOutcome: options.onOutcome,
      signal: options.signal,
    });
  },

  afterManualSync(db: Database.Database): Record<string, unknown> {
    return backfillStaleSessionTitles(db);
  },

  createWatchers(ctx: HarnessWatchContext): HarnessWatcherHandle {
    const projectsDir = path.join(ctx.rootDir, 'projects');
    return createJsonlDirectoryWatcher({
      watchDir: projectsDir,
      label: 'Claude',
      excludePatterns: ctx.excludePatterns,
      acceptFile: isClaudeTranscriptFile,
      onFileChange: ctx.onFileChange,
    });
  },

  sessionIdFromFilePath(filePath: string): string {
    return transcriptBaseName(filePath);
  },

  onEventIngested(db: Database.Database, row: EventRow) {
    if (row.source !== 'hook') return null;
    const result = syncClaudeHookLiveEvent(db, row);
    return {
      session_id: row.session_id,
      integration_mode: result.integration_mode,
      fidelity: result.fidelity,
      live_status: result.live_status,
      last_item_at: result.last_item_at,
      inserted_turns: result.inserted_turns,
      inserted_items: result.inserted_items,
      reset: false,
    };
  },
};
