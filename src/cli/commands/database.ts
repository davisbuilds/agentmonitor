import type { DetailedStorageReport } from '../../db/detailed-storage.js';
import type { StorageReport } from '../../db/storage.js';
import { parseOptionSet, rejectExtraPositionals } from '../args.js';
import { registerCommand } from '../commands.js';
import { requireExistingStore } from '../db.js';
import { CliError, invalidUsage, messageForError } from '../errors.js';
import { DatabaseSchemaTooNewError } from '../../db/schema-version.js';
import { writeHuman, writeJson } from '../output.js';

export function registerDatabaseCommands(): void {
  registerCommand({
    name: 'database backup',
    group: 'Data Commands',
    summary: 'Create and validate a closed SQLite backup',
    usage: 'database backup --output <absolute-path> [--replace] [--json]',
    examples: [
      'database backup --output /private/path/agentmonitor.db',
      'database backup --output /private/path/agentmonitor.db --replace --json',
    ],
    async handler(ctx, args) {
      const parsed = parseOptionSet(args, new Set(['--output']), new Set(['--replace']));
      rejectExtraPositionals(parsed.positionals, 'amon database backup --output <absolute-path> [--replace]');
      const output = parsed.values.get('--output');
      if (!output) throw invalidUsage('Missing required --output path.');

      const { resolveDbPath } = await import('../../db-path.js');
      const { createValidatedDatabaseBackup, DatabaseBackupPolicyError } = await import('../../db/backup.js');
      try {
        const result = await createValidatedDatabaseBackup({
          source: resolveDbPath(process.env),
          output,
          replace: parsed.flags.has('--replace'),
        });
        if (ctx.global.json) {
          writeJson(ctx, result);
          return;
        }
        writeHuman(
          ctx,
          [
            'Database backup created',
            `  output: ${result.output}`,
            `  bytes: ${result.bytes}`,
            `  journal_mode: ${result.journal_mode}`,
            `  integrity_check: ${result.integrity_check}`,
            `  foreign_key_violations: ${result.foreign_key_violations}`,
            `  replaced: ${result.replaced}`,
          ].join('\n'),
        );
      } catch (error) {
        if (error instanceof DatabaseBackupPolicyError) throw invalidUsage(error.message);
        throw new CliError(`Database backup failed: ${messageForError(error)}`);
      }
    },
  });

  registerCommand({
    name: 'database storage',
    group: 'Data Commands',
    summary: 'Report storage sizes and optionally inventory maintenance candidates',
    usage: 'database storage [--detailed] [--json]',
    examples: ['database storage', 'database storage --detailed --json'],
    async handler(ctx, args) {
      const parsed = parseOptionSet(args, new Set(), new Set(['--detailed']));
      rejectExtraPositionals(parsed.positionals, 'amon database storage [--detailed]');
      const { resolveDbPath } = await import('../../db-path.js');
      const dbPath = requireExistingStore(resolveDbPath(process.env));
      const { openReadOnlyDb } = await import('../../db/connection.js');
      const { readStorageReport } = await import('../../db/storage.js');
      let db: ReturnType<typeof openReadOnlyDb>;
      try {
        db = openReadOnlyDb(dbPath);
      } catch (error) {
        if (error instanceof DatabaseSchemaTooNewError) throw error;
        throw new CliError(`Cannot open the database: ${messageForError(error)}`);
      }
      try {
        if (parsed.flags.has('--detailed')) {
          const { readDetailedStorageReport } = await import('../../db/detailed-storage.js');
          const report = readDetailedStorageReport(db);
          if (ctx.global.json) writeJson(ctx, report);
          else writeHuman(ctx, formatDetailedStorageReport(report) + '\n');
          return;
        }
        const report = readStorageReport(db);
        if (ctx.global.json) {
          writeJson(ctx, report);
          return;
        }
        writeHuman(ctx, `${formatStorageReport(report)}\n`);
      } finally {
        db.close();
      }
    },
  });

  registerCommand({
    name: 'database prune-codex-fragments',
    group: 'Data Commands',
    summary: 'Remove stored Codex OTEL stream fragments and their projected turns',
    usage: 'database prune-codex-fragments [--apply --expect-digest <sha256>] [--json]',
    examples: [
      'database prune-codex-fragments --json',
      'database prune-codex-fragments --apply --expect-digest <sha256-from-preview>',
    ],
    async handler(ctx, args) {
      const expectDigest = parsePruneArgs(args, 'prune-codex-fragments');
      const { config } = await import('../../config.js');
      const { closeDb } = await import('../../db/connection.js');
      const { pruneCodexStreamFragments } = await import('../../db/prune-codex-fragments.js');
      const { RuntimeOwnershipError } = await import('../../runtime-ownership.js');
      try {
        const result = pruneCodexStreamFragments({ dbPath: config.dbPath, expectDigest });
        if (ctx.global.json) {
          writeJson(ctx, result);
          return;
        }
        writeHuman(
          ctx,
          [
            result.applied ? 'Codex stream fragments removed' : 'Codex stream fragment prune preview',
            `  rows: ${result.rows}`,
            `  sessions: ${result.sessions}`,
            `  turns: ${result.turns}`,
            `  items: ${result.items}`,
            `  digest: ${result.digest}`,
          ].join('\n') + '\n',
        );
      } catch (error) {
        if (error instanceof DatabaseSchemaTooNewError) throw error;
        if (error instanceof RuntimeOwnershipError) {
          throw new CliError(`${error.message}\nStop the server before pruning: the prune needs the database to itself.`);
        }
        throw new CliError(`Codex fragment prune failed: ${messageForError(error)}`);
      } finally {
        closeDb();
      }
    },
  });

  registerCommand({
    name: 'database prune-git-cache',
    group: 'Data Commands',
    summary: 'Preview or remove cached local Git history for excluded repositories',
    usage: 'database prune-git-cache [--apply --expect-digest <sha256>] [--json]',
    examples: [
      'database prune-git-cache --json',
      'database prune-git-cache --apply --expect-digest <sha256-from-preview>',
    ],
    async handler(ctx, args) {
      const expectDigest = parsePruneArgs(args, 'prune-git-cache');
      const { config } = await import('../../config.js');
      if (config.git.excludedDirs.length === 0) {
        throw invalidUsage('Set AGENTMONITOR_GIT_EXCLUDE_DIRS to the directories whose Git cache you want to prune.');
      }
      const { pruneGitCache } = await import('../../db/prune-git-cache.js');
      const { RuntimeOwnershipError } = await import('../../runtime-ownership.js');
      try {
        const result = pruneGitCache({ dbPath: config.dbPath, excludedDirs: config.git.excludedDirs, expectDigest });
        if (ctx.global.json) {
          writeJson(ctx, result);
          return;
        }
        writeHuman(ctx, [
          result.applied ? 'Excluded Git cache pruned' : 'Git cache prune preview',
          `  commits: ${result.commits}`,
          `  repositories: ${result.repositories.length}`,
          ...result.repositories.map(repo => `    ${JSON.stringify(repo.root)} (${repo.commits} commits)`),
          `  digest: ${result.digest}`,
        ].join('\n') + '\n');
      } catch (error) {
        if (error instanceof DatabaseSchemaTooNewError) throw error;
        if (error instanceof RuntimeOwnershipError) {
          throw new CliError(`${error.message}\nStop the server before pruning its Git cache.`);
        }
        throw new CliError(`Git cache prune failed: ${messageForError(error)}`);
      }
    },
  });

  registerCommand({
    name: 'database prune-live-bloat',
    group: 'Data Commands',
    summary: 'Preview or prune redundant live projection rows',
    usage: 'database prune-live-bloat [--category <list>] [--apply --expect-digest <sha256>] [--json]',
    examples: [
      'database prune-live-bloat --json',
      'database prune-live-bloat --category codex-import-twins --json',
      'database prune-live-bloat --apply --expect-digest <sha256-from-preview>',
    ],
    async handler(ctx, args) {
      const parsed = parseOptionSet(args, new Set(['--category', '--expect-digest']), new Set(['--apply']));
      rejectExtraPositionals(parsed.positionals, 'amon database prune-live-bloat [--category <list>] [--apply --expect-digest <sha256>]');
      const expectDigest = parseApplyDigest(parsed.flags.has('--apply'), parsed.values.get('--expect-digest'));
      const { LIVE_BLOAT_CATEGORIES, pruneLiveBloat } = await import('../../db/prune-live-bloat.js');
      const categories = parsed.values.get('--category')?.split(',').map(value => {
        const name = value.trim();
        const category = LIVE_BLOAT_CATEGORIES.find(choice => choice === name);
        if (!category) throw invalidUsage(`Unknown live-bloat category ${JSON.stringify(name)}. Choose from ${LIVE_BLOAT_CATEGORIES.join(', ')}.`);
        return category;
      });
      const { resolveDbPath } = await import('../../db-path.js');
      const { RuntimeOwnershipError } = await import('../../runtime-ownership.js');
      try {
        const result = pruneLiveBloat({ dbPath: resolveDbPath(process.env), categories, expectDigest });
        if (ctx.global.json) {
          writeJson(ctx, result);
          return;
        }
        const exclusions = result.excluded.codex_import_twins;
        writeHuman(ctx, [
          result.applied ? 'Live projection bloat pruned' : 'Live projection prune preview',
          `  rows: ${result.rows}`,
          `  estimated payload reduction: ${formatBytes(result.bytes_reclaimable)}`,
          ...formatBloatCounts(result.counts),
          ...(result.categories.includes('codex-import-twins') ? [
            `  Codex import twins excluded without a verified rollout: ${exclusions.no_rollout_twin}`,
            `  Codex import twins excluded by coverage checks: ${exclusions.parity}`,
            `  Codex import twins excluded with references: ${exclusions.referenced}`,
          ] : []),
          `  digest: ${result.digest}`,
          ...result.next_commands.map(command => `  next: ${command}`),
        ].join('\n') + '\n');
      } catch (error) {
        if (error instanceof DatabaseSchemaTooNewError) throw error;
        if (error instanceof RuntimeOwnershipError) {
          throw new CliError(`${error.message}\nStop the server before applying the live projection prune.`);
        }
        throw new CliError(`Live projection prune failed: ${messageForError(error)}`);
      }
    },
  });

  registerCommand({
    name: 'database scrub-otel-metadata',
    group: 'Data Commands',
    summary: 'Preview or bound stored Codex OTEL tool-result metadata',
    usage: 'database scrub-otel-metadata [--apply --expect-digest <sha256>] [--json]',
    examples: [
      'database scrub-otel-metadata --json',
      'database scrub-otel-metadata --apply --expect-digest <sha256-from-preview>',
    ],
    async handler(ctx, args) {
      const expectDigest = parsePruneArgs(args, 'scrub-otel-metadata');
      const { resolveDbPath } = await import('../../db-path.js');
      const { scrubOtelMetadata } = await import('../../db/scrub-otel-metadata.js');
      const { RuntimeOwnershipError } = await import('../../runtime-ownership.js');
      try {
        const result = scrubOtelMetadata({ dbPath: resolveDbPath(process.env), expectDigest });
        if (ctx.global.json) {
          writeJson(ctx, result);
          return;
        }
        writeHuman(ctx, [
          result.applied ? 'Codex OTEL metadata scrubbed' : 'Codex OTEL metadata scrub preview',
          `  rows: ${result.rows}`,
          `  metadata: ${formatBytes(result.bytes_before)} to ${formatBytes(result.bytes_after)}`,
          `  payload reduction: ${formatBytes(result.bytes_reclaimable)}`,
          ...Object.entries(result.skipped).filter(([, rows]) => rows > 0).map(([reason, rows]) => `  skipped ${reason}: ${rows}`),
          `  digest: ${result.digest}`,
          ...result.next_commands.map(command => `  next: ${command}`),
        ].join('\n') + '\n');
      } catch (error) {
        if (error instanceof DatabaseSchemaTooNewError) throw error;
        if (error instanceof RuntimeOwnershipError) {
          throw new CliError(`${error.message}\nStop the server before applying the OTEL metadata scrub.`);
        }
        throw new CliError(`OTEL metadata scrub failed: ${messageForError(error)}`);
      }
    },
  });

  registerCommand({
    name: 'database compact',
    group: 'Data Commands',
    summary: 'Back up, then reclaim free pages and dead search-index entries',
    usage: 'database compact --backup <absolute-path> [--json]',
    examples: ['database compact --backup /private/path/before-compact.db'],
    async handler(ctx, args) {
      const parsed = parseOptionSet(args, new Set(['--backup']), new Set());
      rejectExtraPositionals(parsed.positionals, 'amon database compact --backup <absolute-path>');
      const backup = parsed.values.get('--backup');
      if (!backup) throw invalidUsage('Missing required --backup path: compact rewrites the whole database, so it backs it up first.');

      const { resolveDbPath } = await import('../../db-path.js');
      const { compactDatabase, DatabaseCompactPolicyError } = await import('../../db/compact.js');
      const { DatabaseBackupPolicyError } = await import('../../db/backup.js');
      const { RuntimeOwnershipError } = await import('../../runtime-ownership.js');
      try {
        const result = await compactDatabase({ source: resolveDbPath(process.env), backup });
        if (ctx.global.json) {
          writeJson(ctx, result);
          return;
        }
        writeHuman(
          ctx,
          [
            'Database compacted',
            `  backup: ${result.backup}`,
            `  quick_check: ${result.quick_check}`,
            'Before',
            formatStorageReport(result.before, '  '),
            'After',
            formatStorageReport(result.after, '  '),
          ].join('\n') + '\n',
        );
      } catch (error) {
        if (error instanceof DatabaseSchemaTooNewError) throw error;
        if (error instanceof DatabaseCompactPolicyError || error instanceof DatabaseBackupPolicyError) {
          throw invalidUsage(error.message);
        }
        if (error instanceof RuntimeOwnershipError) {
          throw new CliError(`${error.message}\nStop the server before compacting: VACUUM needs the database to itself.`);
        }
        throw new CliError(`Database compact failed: ${messageForError(error)}`);
      }
    },
  });
}

function parsePruneArgs(args: string[], command: string): string | undefined {
  const parsed = parseOptionSet(args, new Set(['--expect-digest']), new Set(['--apply']));
  rejectExtraPositionals(parsed.positionals, `amon database ${command} [--apply --expect-digest <sha256>]`);
  return parseApplyDigest(parsed.flags.has('--apply'), parsed.values.get('--expect-digest'));
}

function parseApplyDigest(apply: boolean, expectDigest: string | undefined): string | undefined {
  if (apply !== (expectDigest !== undefined)) {
    throw invalidUsage('--apply and --expect-digest go together: preview first, then apply with its digest.');
  }
  if (expectDigest !== undefined && !/^[a-f0-9]{64}$/.test(expectDigest)) {
    throw invalidUsage('--expect-digest must be the 64-character sha256 a preview printed.');
  }
  return expectDigest;
}

function formatBytes(bytes: number): string {
  if (bytes < 1e6) return `${(bytes / 1e3).toFixed(1)} kB`;
  if (bytes < 1e9) return `${(bytes / 1e6).toFixed(1)} MB`;
  return `${(bytes / 1e9).toFixed(2)} GB`;
}

function formatStorageReport(report: StorageReport, indent = ''): string {
  return [
    `${indent}database: ${formatBytes(report.database_bytes)}`,
    `${indent}wal: ${formatBytes(report.wal_bytes)}`,
    `${indent}free pages: ${report.free_pages} (${formatBytes(report.free_bytes)})`,
    `${indent}search index: ${formatBytes(report.search_index_bytes)}`,
  ].join('\n');
}


function formatBloatCounts(counts: Record<string, { rows: number; bytes_reclaimable: number } | undefined>): string[] {
  return Object.entries(counts).flatMap(([name, count]) => count
    ? [`  ${name}: ${count.rows} candidates, ${formatBytes(count.bytes_reclaimable)} estimated`]
    : []);
}

function formatDetailedStorageReport(report: DetailedStorageReport): string {
  return [
    formatStorageReport(report),
    `tables: ${report.table_pages} pages (${formatBytes(report.table_bytes)})`,
    `indexes: ${report.index_pages} pages (${formatBytes(report.index_bytes)})`,
    'Largest tables',
    ...report.top_tables.map(item => `  ${JSON.stringify(item.name)}: ${formatBytes(item.bytes)}`),
    'Largest indexes',
    ...report.top_indexes.map(item => `  ${JSON.stringify(item.name)}: ${formatBytes(item.bytes)}`),
    'Bloat candidates',
    ...formatBloatCounts(report.bloat),
    ...report.next_commands.map(command => `  next: ${command}`),
  ].join('\n');
}
