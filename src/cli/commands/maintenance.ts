import fs from 'node:fs';
import { parseDateOption, parseOptionSet, rejectExtraPositionals } from '../args.js';
import { registerCommand } from '../commands.js';
import { initReadOnlyDb, initWriteDb } from '../db.js';
import { CliError, invalidUsage, partialSuccess } from '../errors.js';
import { writeJson, writeStdout } from '../output.js';
import type { CliContext } from '../output.js';
import type { HarnessId } from '../../harnesses/types.js';
import type { ImportSource } from '../../import/shared.js';
import type { SyncStats } from '../../watcher/index.js';

type SyncSource = HarnessId | 'all';

async function parseImportSource(value: string | undefined): Promise<ImportSource> {
  const source = value ?? 'all';
  if (source === 'all') return 'all';
  const { getHarnessAdapter, HARNESS_ADAPTERS } = await import('../../harnesses/registry.js');
  const adapter = getHarnessAdapter(source);
  if (!adapter) {
    const valid = [...HARNESS_ADAPTERS.map(item => item.importSource), 'all'].join(', ');
    throw invalidUsage(`Invalid --source: ${source}. Expected ${valid}.`);
  }
  return adapter.importSource as ImportSource;
}

async function parseSyncSource(value: string | undefined): Promise<SyncSource> {
  const source = value ?? 'all';
  if (source === 'all') return 'all';
  const { getHarnessAdapter, HARNESS_ADAPTERS } = await import('../../harnesses/registry.js');
  const adapter = getHarnessAdapter(source);
  if (!adapter) {
    const valid = [...HARNESS_ADAPTERS.map(item => item.id), 'all'].join(', ');
    throw invalidUsage(`Invalid --source: ${source}. Expected ${valid}.`);
  }
  return adapter.id;
}

function printSummary(ctx: CliContext, title: string, rows: Record<string, unknown>): void {
  if (ctx.global.json) {
    writeJson(ctx, rows);
    return;
  }
  const render = (value: unknown) => (typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value));
  const lines = [title, ...Object.entries(rows).map(([key, value]) => `  ${key}: ${render(value)}`)];
  writeStdout(ctx, lines.join('\n'));
}

/**
 * A `--names` file: a JSON object from each stored project name to its new
 * name, or to null to clear it. It is the only evidence for sessions whose
 * transcripts are gone, so anything else is refused rather than guessed at.
 */
function readProjectNames(file: string): Array<[string, string | null]> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw invalidUsage(`Cannot read --names ${file}: ${(err as Error).message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw invalidUsage(`--names ${file} must be a JSON object from stored name to new name or null`);
  }
  const names = Object.entries(parsed).map(([from, to]): [string, string | null] => {
    if (!from.trim() || from === to || (to !== null && (typeof to !== 'string' || !to.trim()))) {
      throw invalidUsage(`--names ${file}: ${JSON.stringify(from)} must map to another non-empty name or null`);
    }
    return [from, to];
  });
  // WHY: Sequential remaps would rename a destination twice when it is also a source.
  const sources = new Set(names.map(([from]) => from));
  const chained = names.find(([, to]) => to !== null && sources.has(to));
  if (chained) {
    throw invalidUsage(`--names ${file}: ${JSON.stringify(chained[1])} is both a new name and a stored name to rename; split the list into separate runs`);
  }
  return names;
}

export function registerMaintenanceCommands(): void {
  registerCommand({
    name: 'import',
    group: 'Data Commands',
    summary: 'Import historical Claude Code, Codex, and Antigravity events',
    usage: 'import [--source claude-code|codex|antigravity|all] [--from <date>] [--to <date>] [--dry-run] [--force]',
    examples: ['import --source codex --dry-run', 'import --source antigravity --dry-run', 'import --source all --from 2026-06-01 --json'],
    async handler(ctx, args) {
      const parsed = parseOptionSet(
        args,
        new Set(['--source', '--from', '--to', '--claude-dir', '--codex-dir', '--antigravity-dir']),
        new Set(['--dry-run', '--force']),
      );
      rejectExtraPositionals(parsed.positionals, 'amon import [options]');
      const source = await parseImportSource(parsed.values.get('--source'));
      const from = parseDateOption(parsed.values.get('--from'), '--from');
      const to = parseDateOption(parsed.values.get('--to'), '--to');

      const { runImport } = await import('../../import/index.js');
      const { resolveDbPath } = await import('../../db-path.js');
      const { acquireRuntimeOwnership, RuntimeOwnershipError } = await import('../../runtime-ownership.js');
      const dryRun = parsed.flags.has('--dry-run');
      let ownership: ReturnType<typeof acquireRuntimeOwnership> | undefined;
      if (!dryRun) {
        const dbPath = resolveDbPath();
        if (dbPath !== ':memory:') {
          try {
            ownership = acquireRuntimeOwnership(dbPath);
          } catch (error) {
            if (error instanceof RuntimeOwnershipError) {
              throw new CliError(
                `${error.message}\nThe running AgentMonitor server already imports transcripts; stop the server or pass --dry-run.`,
              );
            }
            throw error;
          }
        }
      }
      try {
        const { db, closeDb } = await (dryRun ? initReadOnlyDb() : initWriteDb({
          claudeDir: parsed.values.get('--claude-dir'),
          codexDir: parsed.values.get('--codex-dir'),
          antigravityDir: parsed.values.get('--antigravity-dir'),
        }));
        try {
          if (!dryRun) {
            const { createConfig } = await import('../../config.js');
            const { selectHarnessAdapters } = await import('../../harnesses/registry.js');
            const { ensureParserUpgradeRollback } = await import('../../watcher/index.js');
            const runtimeConfig = createConfig();
            const adapters = selectHarnessAdapters(source);
            const discoveryOptions = {
              claudeDir: parsed.values.get('--claude-dir'),
              codexDir: parsed.values.get('--codex-dir'),
              antigravityDir: parsed.values.get('--antigravity-dir'),
              excludePatterns: runtimeConfig.sync.excludePatterns,
              runtimeConfig,
            };
            ensureParserUpgradeRollback(db, adapters.map(adapter => ({
              files: adapter.discoverSessionFiles(discoveryOptions),
              parserVersion: adapter.watcherParserVersion,
              watchUpgradeActive: false,
              importFiles: adapter.discoverImportFiles(discoveryOptions),
              importParserVersion: adapter.importParserVersion,
              importUpgradeActive: true,
            })));
          }
          const result = runImport({
            source,
            from: from ? new Date(from) : undefined,
            to: to ? new Date(to) : undefined,
            dryRun,
            force: parsed.flags.has('--force'),
            claudeDir: parsed.values.get('--claude-dir'),
            codexDir: parsed.values.get('--codex-dir'),
            antigravityDir: parsed.values.get('--antigravity-dir'),
          }, db);
          const payload = {
            dry_run: dryRun,
            source,
            total_files: result.totalFiles,
            skipped_files: result.skippedFiles,
            parser_upgrades: result.parserUpgrades ?? 0,
            events_found: result.totalEventsFound,
            events_imported: result.totalEventsImported,
            events_refreshed: result.totalEventsRefreshed,
            events_removed: result.totalEventsRemoved,
            duplicates: result.totalDuplicates,
            files: result.files,
          };
          printSummary(ctx, 'Import results', payload);
        } finally {
          closeDb();
        }
      } finally {
        ownership?.release();
      }
    },
  });

  registerCommand({
    name: 'import benchmark',
    group: 'Data Commands',
    summary: 'Import an openbench results.jsonl as segregated benchmark events',
    usage: 'import benchmark <path/to/results.jsonl> [--study <label>] [--dry-run]',
    examples: [
      'import benchmark data/run-2026-08-29/results.jsonl',
      'import benchmark results.jsonl --dry-run --json',
    ],
    async handler(ctx, args) {
      const parsed = parseOptionSet(args, new Set(['--study']), new Set(['--dry-run']));
      const [file, ...extra] = parsed.positionals;
      if (!file) {
        throw invalidUsage('Missing results.jsonl path. Usage: amon import benchmark <path> [--study <label>] [--dry-run]');
      }
      rejectExtraPositionals(extra, 'amon import benchmark <path> [--study <label>] [--dry-run]');

      const { importBenchmarkResults } = await import('../../import/benchmark.js');
      const dryRun = parsed.flags.has('--dry-run');
      const opened = dryRun ? undefined : await initWriteDb();
      try {
        const result = importBenchmarkResults(file, {
          dryRun,
          study: parsed.values.get('--study'),
        });
        printSummary(ctx, 'Benchmark import results', {
          dry_run: dryRun,
          file: result.file,
          rows_read: result.rowsRead,
          events_imported: result.eventsImported,
          duplicates: result.duplicates,
          costs_backfilled: result.costsBackfilled,
          skipped: result.skipped,
          legacy_rows_replaced: result.legacyRowsReplaced,
          unpriced_models: result.unpricedModels.join(', ') || '(none)',
        });
        if (result.unpricedModels.length > 0) {
          throw partialSuccess(
            `Imported with ${result.unpricedModels.length} unpriced model(s) billed as null: `
            + `${result.unpricedModels.join(', ')}. Add rates to src/pricing/data/openrouter.json.`,
          );
        }
      } finally {
        opened?.closeDb();
      }
    },
  });

  registerCommand({
    name: 'sync sessions',
    group: 'Data Commands',
    summary: 'Sync Claude, Codex, and Antigravity session-browser files',
    usage: 'sync sessions [--source claude|codex|antigravity|all] [--claude-dir <path>] [--codex-home <path>] [--antigravity-dir <path>] [--dry-run] [--force]',
    examples: [
      'sync sessions --source all --dry-run',
      'sync sessions --source codex --force --json',
      'sync sessions --source antigravity --dry-run --json',
    ],
    async handler(ctx, args) {
      const parsed = parseOptionSet(
        args,
        new Set(['--source', '--claude-dir', '--codex-home', '--antigravity-dir']),
        new Set(['--dry-run', '--force']),
      );
      rejectExtraPositionals(parsed.positionals, 'amon sync sessions [options]');
      const source = await parseSyncSource(parsed.values.get('--source'));
      const dryRun = parsed.flags.has('--dry-run');
      const { createConfig } = await import('../../config.js');
      const { HARNESS_ADAPTERS, selectHarnessAdapters } = await import('../../harnesses/registry.js');
      const runtimeConfig = createConfig();
      const overrides = {
        claudeDir: parsed.values.get('--claude-dir'),
        codexHome: parsed.values.get('--codex-home'),
        antigravityDir: parsed.values.get('--antigravity-dir'),
      };
      const excludePatterns = runtimeConfig.sync.excludePatterns;
      const selectedAdapters = selectHarnessAdapters(source);

      if (dryRun) {
        const fileCounts: Record<string, number> = {};
        for (const adapter of HARNESS_ADAPTERS) {
          fileCounts[`${adapter.id}_files`] = 0;
        }
        const discoveredByAdapter = new Map<string, string[]>();
        let totalFiles = 0;
        for (const adapter of selectedAdapters) {
          const files = adapter.discoverSessionFiles({ ...overrides, excludePatterns, runtimeConfig });
          discoveredByAdapter.set(adapter.id, files);
          fileCounts[`${adapter.id}_files`] = files.length;
          totalFiles += files.length;
        }
        let parserUpgrades = 0;
        const { resolveDbPath } = await import('../../db-path.js');
        const configuredDbPath = resolveDbPath();
        if (configuredDbPath !== ':memory:' && fs.existsSync(configuredDbPath)) {
          const { countPendingWatcherUpgrades } = await import('../../watcher/index.js');
          const { db, closeDb } = await initReadOnlyDb();
          try {
            for (const adapter of selectedAdapters) {
              parserUpgrades += countPendingWatcherUpgrades(
                db,
                discoveredByAdapter.get(adapter.id) ?? [],
                adapter.watcherParserVersion,
              );
            }
          } finally {
            closeDb();
          }
        }
        printSummary(ctx, 'Session sync preview', {
          dry_run: true,
          source,
          ...fileCounts,
          total_files: totalFiles,
          parser_upgrades: parserUpgrades,
        });
        return;
      }

      const { db, closeDb } = await initWriteDb(overrides);
      try {
        const { ensureParserUpgradeRollback } = await import('../../watcher/index.js');
        ensureParserUpgradeRollback(db, selectedAdapters.map(adapter => ({
          files: adapter.discoverSessionFiles({ ...overrides, excludePatterns, runtimeConfig }),
          parserVersion: adapter.watcherParserVersion,
          watchUpgradeActive: true,
          importFiles: adapter.discoverImportFiles({ ...overrides, excludePatterns, runtimeConfig }),
          importParserVersion: adapter.importParserVersion,
          importUpgradeActive: false,
        })));
        const statsById: Record<string, SyncStats> = {};
        for (const adapter of HARNESS_ADAPTERS) {
          statsById[adapter.id] = { parsed: 0, skipped: 0, errors: 0, total: 0, parserUpgrades: 0 };
        }
        let staleTitleBackfill: Record<string, unknown> = { updated: 0, fallbackOnly: 0 };
        let totalFiles = 0;
        let parsedCount = 0;
        let skippedCount = 0;
        let errorCount = 0;
        let parserUpgradesCount = 0;
        for (const adapter of selectedAdapters) {
          const stats = adapter.syncAll(db, {
            ...overrides,
            force: parsed.flags.has('--force'),
            excludePatterns,
            runtimeConfig,
          });
          statsById[adapter.id] = stats;
          totalFiles += stats.total;
          parsedCount += stats.parsed;
          skippedCount += stats.skipped;
          errorCount += stats.errors;
          parserUpgradesCount += stats.parserUpgrades;
          const backfill = adapter.afterManualSync?.(db);
          if (backfill) staleTitleBackfill = backfill;
        }
        const payload = {
          dry_run: false,
          source,
          ...statsById,
          total_files: totalFiles,
          parsed: parsedCount,
          skipped: skippedCount,
          errors: errorCount,
          parser_upgrades: parserUpgradesCount,
          stale_title_backfill: staleTitleBackfill,
        };
        printSummary(ctx, 'Session sync results', payload);
        if (payload.errors > 0) throw partialSuccess(`Session sync completed with ${payload.errors} error(s).`);
      } finally {
        closeDb();
      }
    },
  });

  registerCommand({
    name: 'sync git',
    group: 'Data Commands',
    summary: 'Read commits from the repositories sessions ran in and whether each landed on a main branch (and, with AGENTMONITOR_GITHUB_LOOKUPS=1, read your merged pull requests and which of the sessions\' pull requests merged from GitHub)',
    usage: 'sync git',
    examples: ['sync git', 'sync git --json'],
    async handler(ctx, args) {
      const parsed = parseOptionSet(args, new Set(), new Set());
      rejectExtraPositionals(parsed.positionals, 'amon sync git');
      const { syncGitActivity } = await import('../../git/activity.js');
      const { syncAuthoredPullRequests, syncSessionPullRequests } = await import('../../git/github.js');
      const { config } = await import('../../config.js');
      const { db, closeDb } = await initWriteDb();
      try {
        const report = await syncGitActivity(db, { excludedDirs: config.git.excludedDirs });
        const authored = config.git.githubLookups ? await syncAuthoredPullRequests(db) : null;
        const pulls = config.git.githubLookups ? await syncSessionPullRequests(db) : null;
        printSummary(ctx, 'Git activity sync results', {
          ...report,
          ...(authored ? { merged_months_read: authored.windows, merged_pull_requests_read: authored.pull_requests, merged_months_unanswered: authored.unanswered } : {}),
          ...(pulls ? { pull_requests_checked: pulls.checked, pull_requests_merged: pulls.merged, pull_requests_unanswered: pulls.unanswered } : {}),
        });
        if (report.errors > 0) throw partialSuccess(`Git activity sync could not fully read ${report.errors} repositor${report.errors === 1 ? 'y' : 'ies'}.`);
        const unanswered = (pulls?.unanswered ?? 0) + (authored?.unanswered ?? 0);
        if (unanswered > 0) throw partialSuccess(`GitHub did not answer for ${pulls?.unanswered ?? 0} pull request(s) and ${authored?.unanswered ?? 0} month(s) of merged pull requests; is \`gh\` signed in?`);
      } finally {
        closeDb();
      }
    },
  });

  registerCommand({
    name: 'costs repair-claude-usage',
    group: 'Data Commands',
    summary: 'Correct imported Claude events from their transcripts (per-turn usage, 1-hour cache writes)',
    usage: 'costs repair-claude-usage [--apply] [--claude-dir <path>]',
    examples: [
      'costs repair-claude-usage --json',
      'costs repair-claude-usage --apply',
    ],
    async handler(ctx, args) {
      const parsed = parseOptionSet(args, new Set(['--claude-dir']), new Set(['--apply']));
      rejectExtraPositionals(parsed.positionals, 'amon costs repair-claude-usage [--apply]');
      const { createConfig } = await import('../../config.js');
      const runtimeConfig = createConfig();
      const claudeDir = parsed.values.get('--claude-dir') ?? runtimeConfig.claudeDir;
      const { repairClaudeImportUsage } = await import('../../import/claude-usage-repair.js');
      const apply = parsed.flags.has('--apply');
      const { db, closeDb } = await (apply ? initWriteDb({ create: false }) : initReadOnlyDb());
      try {
        const report = repairClaudeImportUsage(db, {
          claudeDir,
          apply,
          excludePatterns: runtimeConfig.sync.excludePatterns,
        });
        printSummary(
          ctx,
          report.apply ? 'Claude import usage repair' : 'Claude import usage repair preview',
          report,
        );
      } finally {
        closeDb();
      }
    },
  });

  registerCommand({
    name: 'costs repair-antigravity-usage',
    group: 'Data Commands',
    summary: 'Rebuild imported Antigravity usage from conversation DBs and migrate ordinal generation IDs',
    usage: 'costs repair-antigravity-usage [--apply] [--dry-run] [--antigravity-dir <path>]',
    examples: [
      'costs repair-antigravity-usage --json',
      'costs repair-antigravity-usage --dry-run --json',
      'costs repair-antigravity-usage --apply',
    ],
    async handler(ctx, args) {
      const parsed = parseOptionSet(args, new Set(['--antigravity-dir']), new Set(['--apply', '--dry-run']));
      rejectExtraPositionals(parsed.positionals, 'amon costs repair-antigravity-usage [--apply] [--dry-run]');
      if (parsed.flags.has('--apply') && parsed.flags.has('--dry-run')) {
        throw invalidUsage('Cannot combine --apply and --dry-run.');
      }
      const { createConfig } = await import('../../config.js');
      const runtimeConfig = createConfig();
      const { repairAntigravityImportUsage } = await import('../../import/antigravity-usage-repair.js');
      const { RuntimeOwnershipError } = await import('../../runtime-ownership.js');
      const apply = parsed.flags.has('--apply');
      const { db, closeDb } = await (apply ? initWriteDb({ create: false }) : initReadOnlyDb());
      try {
        const report = repairAntigravityImportUsage(db, {
          antigravityDir: parsed.values.get('--antigravity-dir'),
          apply,
          excludePatterns: runtimeConfig.sync.excludePatterns,
        });
        printSummary(
          ctx,
          report.apply ? 'Antigravity import usage repair' : 'Antigravity import usage repair preview',
          report,
        );
        if (report.apply && report.sessions_changed > 0) {
          console.error('Restart the AgentMonitor server so the Monitor shows the repaired totals.');
        }
        if (report.sessions_failed.length > 0) {
          throw partialSuccess(
            `Antigravity usage repair: ${report.sessions_failed.length} session(s) failed and were left unchanged; rerun to retry them.`,
          );
        }
      } catch (error) {
        if (error instanceof RuntimeOwnershipError) {
          throw new CliError(`${error.message}\nStop the server before applying: the repair needs the database to itself.`);
        }
        throw error;
      } finally {
        closeDb();
      }
    },
  });

  registerCommand({
    name: 'costs check-sessions',
    group: 'Data Commands',
    summary: "Compare amon's imported totals with each harness's own, per recent session",
    usage: 'costs check-sessions [--source claude-code|codex|antigravity|all] [--limit <n>]',
    examples: [
      'costs check-sessions',
      'costs check-sessions --source codex --limit 50',
      'costs check-sessions --json',
    ],
    async handler(ctx, args) {
      const parsed = parseOptionSet(args, new Set(['--source', '--limit']), new Set());
      rejectExtraPositionals(parsed.positionals, 'amon costs check-sessions [--source claude-code|codex|antigravity|all] [--limit <n>]');
      const source = await parseImportSource(parsed.values.get('--source'));
      const limitValue = parsed.values.get('--limit');
      const limit = limitValue === undefined ? 20 : Number(limitValue);
      if (!Number.isInteger(limit) || limit < 1) throw invalidUsage('--limit must be a positive integer');
      const { createConfig } = await import('../../config.js');
      const { checkSessionTotals } = await import('../../import/session-total-check.js');
      const runtimeConfig = createConfig();
      const { db, closeDb } = await initReadOnlyDb();
      try {
        const report = checkSessionTotals({
          source,
          claudeDir: runtimeConfig.claudeDir,
          limit,
          excludePatterns: runtimeConfig.sync.excludePatterns,
        }, db);
        if (ctx.global.json) {
          writeJson(ctx, report);
          return;
        }
        const describe = {
          'claude-code': "Claude Code's cost-state checkpoint, in dollars (expect a little under 1)",
          codex: "Codex's thread total, in tokens (expect 1)",
          antigravity: 'nothing: Antigravity records no total of its own',
        } as const;
        const amount = (unit: 'usd' | 'tokens' | null, value: number | null) =>
          (value === null ? 'n/a' : unit === 'usd' ? `$${value.toFixed(2)}` : value.toLocaleString('en-US'));
        const share = (value: number | null) => (value === null ? 'n/a' : value.toFixed(3));
        const lines: string[] = [];
        for (const [name, summary] of Object.entries(report.sources) as Array<[keyof typeof describe, NonNullable<typeof report.sources[keyof typeof describe]>]>) {
          lines.push(`${name}: checked against ${describe[name]}`);
          if (summary.instrument === null) continue;
          lines.push(`  ${summary.checked} of ${summary.sessions} recent sessions checked; ratio median ${share(summary.ratio_median)} (min ${share(summary.ratio_min)}, max ${share(summary.ratio_max)})`);
          if (summary.coverage_median !== undefined) {
            lines.push(`  coverage median ${share(summary.coverage_median)} (min ${share(summary.coverage_min ?? null)}, max ${share(summary.coverage_max ?? null)}): amon's cost over the harness's own tokens at amon's rates`);
          }
          for (const row of report.sessions.filter(check => check.source === name)) {
            const coverage = row.detail && 'coverage' in row.detail
              ? `  coverage ${share(row.detail.coverage as number | null)}  rate ${share(row.detail.rate_ratio as number | null)}` : '';
            lines.push(row.status === 'checked'
              ? `  ${row.session_id.slice(0, 8)}  harness ${amount(summary.unit, row.harness)}  amon ${amount(summary.unit, row.amon)}  ratio ${share(row.ratio)}${coverage}`
              : `  ${row.session_id.slice(0, 8)}  ${row.status.replaceAll('_', ' ')}`);
          }
        }
        writeStdout(ctx, `${lines.join('\n')}\n`);
      } finally {
        closeDb();
      }
    },
  });

  registerCommand({
    name: 'costs check-claude-sessions',
    group: 'Data Commands',
    summary: "Compare imported Claude cost with Claude Code's own running cost per session (every source: costs check-sessions)",
    usage: 'costs check-claude-sessions [--transcripts] [--limit <n>]',
    examples: [
      'costs check-claude-sessions',
      'costs check-claude-sessions --limit 5 --json',
      'costs check-claude-sessions --transcripts',
    ],
    async handler(ctx, args) {
      const parsed = parseOptionSet(args, new Set(['--limit']), new Set(['--transcripts']));
      rejectExtraPositionals(parsed.positionals, 'amon costs check-claude-sessions [--transcripts] [--limit <n>]');
      const limitValue = parsed.values.get('--limit');
      const limit = limitValue === undefined ? 20 : Number(limitValue);
      if (!Number.isInteger(limit) || limit < 1) throw invalidUsage('--limit must be a positive integer');
      const { checkClaudeSessionCosts } = await import('../../db/queries.js');
      const { db, closeDb } = await initReadOnlyDb();
      try {
        if (parsed.flags.has('--transcripts')) {
          const { config } = await import('../../config.js');
          const { checkClaudeTranscriptCosts } = await import('../../import/claude-cost-state.js');
          const checks = checkClaudeTranscriptCosts({ claudeDir: config.claudeDir, limit }, db);
          if (ctx.global.json) {
            writeJson(ctx, checks);
            return;
          }
          const money = (value: number | null) => (value === null ? 'n/a' : `$${value.toFixed(2)}`);
          const share = (value: number | null) => (value === null ? 'n/a' : value.toFixed(2));
          const lines = checks.flatMap(check => (check.status !== 'checked'
            ? [`${check.session_id.slice(0, 8)}  ${check.status === 'no_checkpoint' ? 'no cost-state checkpoint' : 'checkpoint has no time'}`]
            : [
                [
                  check.session_id.slice(0, 8),
                  `${check.since!.slice(0, 16).replace('T', ' ')} to ${check.cut!.slice(0, 16).replace('T', ' ')}`,
                  `harness ${money(check.harness_cost_usd)}`,
                  `amon ${money(check.amon_cost_usd)}`,
                  check.unpriced_rows > 0 ? `ratio n/a (${check.unpriced_rows} unpriced)` : `ratio ${share(check.ratio)}`,
                  `coverage ${share(check.coverage)}`,
                  `rate ${share(check.rate_ratio)}`,
                ].join('  '),
                ...check.models.map(model => `    ${model.model}  harness ${money(model.harness_cost_usd)}  amon ${money(model.amon_cost_usd)}  ratio ${share(model.ratio)}  coverage ${share(model.coverage)}  rate ${share(model.rate_ratio)}${
                  check.missing_models.includes(model.model) ? '  (not in the transcripts)'
                    : check.unimported_models.includes(model.model) ? '  (in the transcripts, not imported)' : ''}`),
              ]));
          writeStdout(ctx, [
            'Imported Claude cost vs Claude Code\'s cost-state checkpoint, per model. Coverage prices the harness\'s own tokens at amon\'s rates, so it is usage amon holds; rate below 1 means the harness bills more per token. "Not in the transcripts" is usage no transcript recorded; "not imported" is an import gap:',
            ...lines,
            '',
          ].join('\n'));
          return;
        }
        const checks = checkClaudeSessionCosts(limit, db);
        if (ctx.global.json) {
          writeJson(ctx, checks);
          return;
        }
        if (checks.length === 0) {
          writeStdout(ctx, 'No Claude sessions recorded yet. The statusline bridge reports each session\'s running cost.\n');
          return;
        }
        const lines = checks.map(check => [
          check.session_id.slice(0, 8),
          `since ${check.process_started_at.slice(0, 16).replace('T', ' ')}`,
          `harness $${check.cost_usd.toFixed(2)}`,
          `amon $${check.amon_cost_usd.toFixed(2)}`,
          check.unpriced_rows > 0
            ? `ratio n/a (${check.unpriced_rows} unpriced row${check.unpriced_rows === 1 ? '' : 's'})`
            : check.ratio === null ? 'ratio n/a' : `ratio ${check.ratio.toFixed(2)}`,
        ].join('  '));
        writeStdout(ctx, [
          'Imported Claude cost vs Claude Code\'s running cost (both per API response; expect a ratio a little under 1):',
          ...lines,
          '',
        ].join('\n'));
      } finally {
        closeDb();
      }
    },
  });

  registerCommand({
    name: 'costs repair-codex-usage',
    group: 'Data Commands',
    summary: 'Rebuild imported Codex usage from rollouts, dropping copied subagent history and stale rows',
    usage: 'costs repair-codex-usage [--apply] [--codex-dir <path>]',
    examples: [
      'costs repair-codex-usage --json',
      'costs repair-codex-usage --apply',
    ],
    async handler(ctx, args) {
      const parsed = parseOptionSet(args, new Set(['--codex-dir']), new Set(['--apply']));
      rejectExtraPositionals(parsed.positionals, 'amon costs repair-codex-usage [--apply]');
      const { createConfig } = await import('../../config.js');
      const runtimeConfig = createConfig();
      const { repairCodexImportUsage } = await import('../../import/codex-usage-repair.js');
      const { RuntimeOwnershipError } = await import('../../runtime-ownership.js');
      const apply = parsed.flags.has('--apply');
      const { db, closeDb } = await (apply ? initWriteDb({ create: false }) : initReadOnlyDb());
      try {
        const report = repairCodexImportUsage(db, {
          codexDir: parsed.values.get('--codex-dir'),
          apply,
          excludePatterns: runtimeConfig.sync.excludePatterns,
        });
        printSummary(
          ctx,
          report.apply ? 'Codex import usage repair' : 'Codex import usage repair preview',
          report,
        );
        // WHY: The running server's in-process Monitor cache cannot observe writes from this
        // separate CLI.
        if (report.apply && report.sessions_changed > 0) {
          console.error('Restart the AgentMonitor server so the Monitor shows the repaired totals.');
        }
        if (report.sessions_failed.length > 0) {
          throw partialSuccess(
            `Codex usage repair: ${report.sessions_failed.length} session(s) failed and were left unchanged; rerun to retry them.`,
          );
        }
      } catch (error) {
        if (error instanceof RuntimeOwnershipError) {
          throw new CliError(`${error.message}\nStop the server before applying: the repair needs the database to itself.`);
        }
        throw error;
      } finally {
        closeDb();
      }
    },
  });

  registerCommand({
    name: 'sessions repair-projects',
    group: 'Data Commands',
    summary: 'Rename stored projects to their repository, re-derived from each session transcript or conversation summary',
    usage: 'sessions repair-projects [--apply] [--claude-dir <path>] [--codex-dir <path>] [--antigravity-dir <path>] [--names <file>]',
    examples: [
      'sessions repair-projects --json',
      'sessions repair-projects --apply',
      'sessions repair-projects --names names.json --json',
    ],
    async handler(ctx, args) {
      const parsed = parseOptionSet(args, new Set(['--claude-dir', '--codex-dir', '--antigravity-dir', '--names']), new Set(['--apply']));
      rejectExtraPositionals(parsed.positionals, 'amon sessions repair-projects [--apply]');
      const namesPath = parsed.values.get('--names');
      if (namesPath !== undefined && (parsed.values.has('--claude-dir') || parsed.values.has('--codex-dir') || parsed.values.has('--antigravity-dir'))) {
        throw invalidUsage('--names renames by its list and reads no transcripts; drop --claude-dir, --codex-dir, and --antigravity-dir');
      }
      const names = namesPath === undefined ? null : readProjectNames(namesPath);
      const { createConfig } = await import('../../config.js');
      const runtimeConfig = createConfig();
      const { renameStoredProjects, repairProjectNames } = await import('../../import/project-repair.js');
      const apply = parsed.flags.has('--apply');
      const { db, closeDb } = await (apply ? initWriteDb({ create: false }) : initReadOnlyDb());
      try {
        const report = names
          ? renameStoredProjects(db, { names, apply })
          : repairProjectNames(db, {
            claudeDir: parsed.values.get('--claude-dir') ?? runtimeConfig.claudeDir,
            codexDir: parsed.values.get('--codex-dir'),
            antigravityDir: parsed.values.get('--antigravity-dir'),
            apply,
            excludePatterns: runtimeConfig.sync.excludePatterns,
          });
        printSummary(ctx, report.apply ? 'Project name repair' : 'Project name repair preview', report);
        // WHY: The running server's cached totals need invalidating after this process rewrites
        // history.
        if (report.apply && report.sessions_changed > 0) {
          console.error('Restart the AgentMonitor server so the Monitor shows the repaired names.');
        }
      } finally {
        closeDb();
      }
    },
  });

  registerCommand({
    name: 'costs recalc',
    group: 'Data Commands',
    summary: 'Recalculate event costs from pricing metadata',
    usage: 'costs recalc [--dry-run] [--missing-only]',
    examples: ['costs recalc --missing-only --dry-run --json', 'costs recalc --dry-run --json'],
    async handler(ctx, args) {
      const parsed = parseOptionSet(args, new Set(), new Set(['--dry-run', '--missing-only']));
      rejectExtraPositionals(parsed.positionals, 'amon costs recalc [--dry-run] [--missing-only]');
      const { recalculateEventCosts } = await import('../../pricing/recalc.js');
      const apply = !parsed.flags.has('--dry-run');
      const { db, closeDb } = await (apply ? initWriteDb({ create: false }) : initReadOnlyDb());
      try {
        const report = recalculateEventCosts(db, {
          apply,
          missingOnly: parsed.flags.has('--missing-only'),
        });
        printSummary(ctx, 'Cost recalculation results', report);
      } finally {
        closeDb();
      }
    },
  });

}
