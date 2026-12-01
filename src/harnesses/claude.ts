import path from 'node:path';
import type Database from 'better-sqlite3';
import { config } from '../config.js';
import {
  discoverClaudeCodeLogs,
  hashFile as hashClaudeFile,
  parseClaudeCodeFile,
} from '../import/claude-code.js';
import {
  diskStamp,
  importEvents,
  isUnchanged,
  isUnchangedOnDisk,
  recordImportState,
  unchangedResult,
  type ImportFileResult,
} from '../import/shared.js';
import { transcriptBaseName } from '../util/transcript-file.js';
import {
  discoverSessionFiles,
  syncAllFiles,
  syncAllFilesAsync,
  syncSessionFileDetailed,
} from '../watcher/index.js';
import type {
  HarnessAdapter,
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

function processClaudeFile(
  filePath: string,
  options: HarnessImportOptions,
  db: Database.Database,
): ImportFileResult {
  const stamp = diskStamp(filePath);
  if (stamp && isUnchangedOnDisk(filePath, stamp, options, db)) return unchangedResult(filePath, 'claude-code');
  const currentHash = hashClaudeFile(filePath);
  if (isUnchanged(filePath, currentHash, stamp, options, db)) return unchangedResult(filePath, 'claude-code');

  const events = parseClaudeCodeFile(filePath, { from: options.from, to: options.to });
  const ownsLegacyIdentity = events.length > 0 && path.basename(filePath, '.jsonl') === events[0].session_id;
  const { imported, duplicates, refreshed } = importEvents(
    events,
    options.dryRun ?? false,
    ownsLegacyIdentity,
    true,
  );
  recordImportState(filePath, currentHash, stamp.size, stamp.mtime, 'claude-code', imported, options, db);

  return {
    path: filePath,
    source: 'claude-code',
    eventsFound: events.length,
    eventsImported: imported,
    eventsRefreshed: refreshed,
    eventsRemoved: 0,
    skippedDuplicate: duplicates,
    skippedUnchanged: false,
  };
}

export const claudeHarnessAdapter: HarnessAdapter = {
  id: 'claude',
  eventAgentType: 'claude_code',
  importSource: 'claude-code',
  importParserVersion: 1,
  watcherParserVersion: 1,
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
    return files.map(filePath => processClaudeFile(filePath, options, db));
  },

  syncFile(db: Database.Database, filePath: string, options?: { force?: boolean }) {
    return syncSessionFileDetailed(db, filePath, options);
  },

  syncAll(db: Database.Database, options: HarnessSyncOptions = {}) {
    return syncAllFiles(db, resolveClaudeRoot(options, options.runtimeConfig), {
      force: options.force,
      excludePatterns: options.excludePatterns,
    });
  },

  syncAllAsync(db: Database.Database, options: HarnessAsyncSyncOptions = {}) {
    return syncAllFilesAsync(db, resolveClaudeRoot(options, options.runtimeConfig), {
      force: options.force,
      excludePatterns: options.excludePatterns,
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
      acceptFile: filePath => filePath.endsWith('.jsonl'),
      onFileChange: ctx.onFileChange,
    });
  },

  sessionIdFromFilePath(filePath: string): string {
    return transcriptBaseName(filePath);
  },
};
