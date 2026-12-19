import fs from 'node:fs';
import type { ProviderName } from '../../src/db/queries.js';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { provenance, repoRoot, writeJson } from './session.js';
import { READERS_COPY, READERS_COPY_DIR } from './reader-differential.js';
import { PIPELINES_COPY, PIPELINES_COPY_DIR } from './pipeline-differential.js';
import { defaultDbPath } from '../../src/db-path.js';
import { resolveAntigravityDirs, resolveClaudeDir } from '../../src/history-roots.js';
import { DEFAULT_PLAN_PRICES_PATH, PLAN_PRICES_PATH_ENV } from '../../src/usage/plan-prices.js';

export const snapshotPrefix = 'agentmonitor-snapshot-';
/** The reclaim probe's working copy, inside its evidence directory. */
export const RECLAIM_COPY = 'reclaim-copy.db';
/** The temp directory index-audit gives the test suite it records, inside its evidence directory. */
export const SUITE_TMP = 'suite-tmp';
/** The database file inside a snapshot directory. */
export const SNAPSHOT_FILE = 'agentmonitor.db';

export const probes = [
  {
    id: 'quota-forecast',
    target: 'installed',
    description: 'Per-pool quota coverage and continuity-aware persistence versus pace backtests, with explicit forecast blockers',
    limits: [
      'Read-only per-pool history; legacy samples provide separate coverage only, with no credentials, provider requests, or database changes',
      'Never joins across collection breaks, context changes or reset changes; unknown source blocks models, and unknown accounts require explicit selected-provider assumptions without conflicting observed identities',
      'Uses only recorded endpoints at or before each cutoff; held intervals are never interpolated using future observations',
      'Scores persistence, recent-hour and whole-window pace on the same eligible segments; a near-reset observation is a proxy outcome, not an independent completed cycle',
      'Constant-pace scenarios are not calibrated predictions; usage may change, and exhaustion times are unvalidated',
    ],
    deadline_ms: 60_000,
  },
  {
    id: 'plan-yield',
    target: 'installed',
    description: 'What a subscription plan yields, per provider, quota pool and plan: for each quota cycle, the observed used-percent movement joined with this store\'s usage inside the observed span (API-rate dollars, tokens by bucket, model mix), how much movement no local usage explains, API-rate dollars per 100% of the movement local usage explains (the headline) and of all movement (the floor), how the window ended and the fraction of its span observed; a count, median and range across included cycles, with windows mostly used elsewhere counted apart; and a multiple of the plan price for 7-day windows when a plan price file is configured',
    limits: [
      'Read-only: quota history and usage events through a read-only connection, plus the optional plan price file; no credentials, provider requests or database changes',
      'Uses quota-forecast\'s segments, blockers and account assumptions (--assume-single-account). Each reading is classified once: blocked, stale, outside its window, or fresh and assigned to exactly one window. A run joins fresh readings of one window across collector handoffs, version changes and reset jitter within 60 seconds, each in the same history segment as the previous one or starting within 15 minutes of it, never across a longer stretch of dropped readings; movement is never inferred across gaps, failures, unavailability, or account, plan or window changes, including those carried by dropped readings. Readings up to 60 seconds before a window starts belong to it, movement and usage stop at the window\'s end, and only usage inside that span explains movement',
      'Quota is account-wide and the store is one machine\'s: movement from other machines, cloud tasks or chat apps is unattributed. Unexplained movement is a lower bound on it. A cycle more than half of whose movement is unexplained counts as used elsewhere and has no headline yield; the headline yield of the rest is still a lower estimate when other sources used the account during steps with local usage, and the floor divides by all movement',
      'Quota is not denominated in API dollars: model mix and cache reads move the ratio. Per-model yield is not estimated; each cycle reports its model mix only',
      'Usage joins only the pool that meters its model: Antigravity gemini-* pools take Gemini models and 3p-* pools the rest; an unrecognized Antigravity pool gets no usage, yield or unexplained movement, and is never counted as used elsewhere',
      'Used percent is read in whole points from most collectors: a cycle with less than 5 points of movement, or of explained movement, has no headline yield, and smaller movements carry up to a point of error',
      'At most one cycle per pool and account is open: the current window. The first fresh reading of another window before a window\'s reset closes it as superseded or plan_changed, dated to that reading. A reading that reports an ended window, the current window after its reset, or a reset earlier than the current window\'s is stale; one taken before its own window started is outside it. Both are counted per pool and dropped for every purpose: movement, observed span, plan evidence, the idle test, and starting or ending windows',
      'A plan comes from the history\'s plan_type, else from a declared period in the plan price file; a cycle that straddles a plan change or is only partly declared is listed but not summarized. Declared periods are matched against the nominal window, or for a window that ended early against the span its readings cover. Prices are declared, never observed; only 7-day windows are priced, at monthly x 12 / 52',
      'API-rate dollars are the stored event costs: an unpriced model counts as $0. An event is unpriced when its stored cost is missing (a cost reported as zero is a price); a cycle where unpriced events carry 5% of its tokens or make up a quarter of its token-bearing calls is flagged (unpriced_usage) and left out of its summary',
      'Status line readings can repeat a stale value from an idle session; stale lower values add no movement, but they split history into more segments and count as decreases',
    ],
    deadline_ms: 120_000,
  },
  {
    id: 'health',
    target: 'installed',
    description: 'Running server build/staleness, the process listening on its port, and database file sizes',
    limits: ['Reads /api/health and file metadata only; does not open the database'],
    deadline_ms: 15_000,
  },
  {
    id: 'ingestion',
    target: 'installed',
    description: 'Import state, watcher state, and missing browser projections for discoverable Claude and Codex transcripts and Antigravity SQLite conversations',
    limits: [
      'Counts and resolved discovery scope only; no transcript content or individual file paths',
      'Claude, Codex, and Antigravity record types are tallied against src/parser/record-types.ts: read, known but unused, and unknown',
      'Antigravity compares the importer fingerprint: the database, its non-empty WAL, the conversation summary row, and its transcripts, not the SHM file; live inputs can change during the scan',
      'Missing browser projections count files the watcher marked parsed; Antigravity can parse a conversation with no browsable messages',
    ],
    deadline_ms: 60_000,
  },
  {
    id: 'monitor-stats',
    target: 'installed',
    description: 'Per-statement timing and query plan for the reads a Monitor stats request runs (optionally filtered by --agent/--since)',
    limits: [
      'Times the product statements on a separate read-only connection, not through the HTTP server',
      'Omits the idle-session update the endpoint performs before reading',
      'Row counts only; result values are not recorded',
    ],
    deadline_ms: 120_000,
  },
  {
    id: 'outcome-comparison',
    target: 'installed',
    description: 'Controlled cost-per-outcome comparison across agents within (project, size_bucket) cells, reporting mix-weighted vs uncontrolled medians, overlap coverage, mixed-agent PRs, unknown-size PRs, and cells too small to compare',
    limits: [
      'Read-only connection; no session IDs, pull request numbers, commit SHAs, or transcript content are recorded',
      'Uses getAnalyticsOutcomes attribution and SIZE_BUCKETS over merged pull requests; mixed-agent and unknown-size PRs are separated rather than forced into single-agent cells',
      'Controlled differences cover only (project, size_bucket) cells where both agents meet --min-cell-prs (default 3); non-overlapping cells are reported separately',
    ],
    deadline_ms: 120_000,
  },
  {
    id: 'subagent-links',
    target: 'installed',
    description: 'Subagent link coverage per agent: subagent sessions a spawn call links to, and why the rest are unlinked (parent session absent, spawn named in stored rows but not linked, or no stored record of the spawn), with spawn-call handle and link rates',
    limits: [
      'Counts from a read-only connection; no session ids, handles or content',
      'Store only: a spawn the store never received (a deleted or truncated parent transcript, a slash-command fork) counts as unnamed, not as a linking defect',
      'Claude spawns are named by a stored spawn call\'s handle or an `agentId:` line in a stored result of the parent or a sibling; other agents by a stored spawn call\'s handle',
    ],
    deadline_ms: 300_000,
  },
  {
    id: 'snapshot',
    target: 'installed',
    description: 'Disposable copy of the database (SQLite online backup) for probes that must write',
    limits: ['Needs free disk of at least twice the database size; the copy stays until you remove it'],
    deadline_ms: 900_000,
  },
  {
    id: 'resync',
    target: 'scratch',
    description: 'Watcher re-sync of a Claude, Codex, or Antigravity transcript or conversation database copy: end-to-end time for a prefix and then an append, plus read/parse/write/live/trace phases',
    limits: [
      'Writes only to a fresh scratch database or a snapshot made by this CLI; never the installed database',
      'Runs the compiled watcher functions directly, not chokidar or its debounce',
    ],
    deadline_ms: 300_000,
  },
  {
    id: 'plans',
    target: 'snapshot',
    description: 'Index impact: run the compiled app on a snapshot, record the statements its read routes run, and compare their plans and timings with and without one index (--index NAME or a candidate --index-sql)',
    limits: [
      'Writes only to a snapshot made by this CLI: the app runs its startup migrations there, and --index-sql creates the candidate index',
      '--index-sql accepts one CREATE [UNIQUE] INDEX statement creating a new index; use --index for an existing index',
      'Covers the built-in route list; statements reached only by other routes or by writes are not compared',
      'Reports SQL text (truncated) and plans, not results; sql-corpus/routes.jsonl in the evidence directory keeps each statement with its parameters (identifiers such as session ids) for index-audit',
    ],
    deadline_ms: 900_000,
  },
  {
    id: 'hotspots',
    target: 'snapshot',
    description: 'Where reads spend their time: run the compiled app on a snapshot, then time and explain every statement its read routes ran, slowest first, with plan hints (an aggregate that looks up each match, a temporary sort, a full scan)',
    limits: [
      'Writes only to a snapshot made by this CLI: the app runs its startup migrations there',
      'Covers the built-in route list; statements reached only by other routes or by writes are not timed',
      'Reports SQL text (truncated) and plans, not results; sql-corpus/routes.jsonl in the evidence directory keeps each statement with its parameters (identifiers such as session ids) for index-audit',
    ],
    deadline_ms: 900_000,
  },
  {
    id: 'layout',
    target: 'snapshot',
    description: 'Column balance: run the compiled app on a snapshot, open every page in a browser at desktop widths, and compare the heights of each layout marked `data-balanced-columns`. A layout whose shortest column is under four fifths of its tallest is listed as uneven. The CLI exits 1 on an uneven layout, a page that failed to load or had a read fail, or no measured layout at all',
    limits: [
      'Writes only to a snapshot made by this CLI: the app runs its startup migrations there',
      'Measures only layouts that carry `data-balanced-columns`, with the store\'s data in the default or given date range; another range, project or agent filter can change a panel\'s height',
      'A layout whose columns stack at the measured width is reported but not judged',
      'Does not open Insights, which the app shows only with a provider key, or a single session, trace or benchmark',
    ],
    deadline_ms: 300_000,
  },
  {
    id: 'readers',
    target: 'snapshot',
    description: 'Reader differential: copy a read-only snapshot (--db), run the compiled app of this checkout on the copy, and record a digest of every item the live items API serves, every page walk, trace-quality reads, trace summaries before and after a rebuild, analytics over the snapshot\'s full date range, per-session Git and friction, CLI formatter samples, and maintenance previews. Compare two runs with `verify readers-compare`',
    limits: [
      'Never writes the --db file: it is copied first, the copy is deleted when the probe ends, and the probe fails if the source changed',
      'Records digests and byte counts, not content; latency is measured on the largest session only',
      'Runs this checkout\'s dist/; to compare builds, run the probe from each build\'s checkout on the same --db',
    ],
    deadline_ms: 3_600_000,
  },
  {
    id: 'pipelines',
    target: 'snapshot',
    description: 'Pipeline differential: copy a read-only snapshot (--db) and frozen corpus (--corpus), run clean, incremental (chunked with split lines), and steady-state replays of this checkout\'s Claude, Codex, and Antigravity watcher + import pipelines with a pinned clock, and dump content-free row/field digests across all 10 Contract tables. Compare two runs with `verify pipelines-compare`',
    limits: [
      'Never writes the --db file or --corpus directory: both are copied into the working directory and deleted when the probe ends, even on SIGKILL',
      'Records content-free field digests and natural keys, not raw transcript content; pins Date.now, file mtimes, empty projects dir, and Codex config.toml',
      'Runs this checkout\'s dist/; to compare builds, run the probe from each build\'s checkout on the same --db and --corpus',
    ],
    deadline_ms: 3_600_000,
  },
  {
    id: 'item-integrity',
    target: 'installed',
    description: 'Reference-row integrity: on a read-only connection, count the transcript-backed live items resolver v1 would turn into references (and why the rest stay inline), the payload and table bytes that would free, and the state of existing references (dangling, mismatched, unknown resolver). With --convert-copy DIR, first copy --db into DIR, upgrade the copy with this checkout, convert its items, and analyze the copy',
    limits: [
      'Reads the target through a read-only connection; only --convert-copy writes, and only to its own copy',
      'The removable share is computed from payload bytes; table pages after compaction are measured separately',
    ],
    deadline_ms: 3_600_000,
  },
  {
    id: 'reclaim',
    target: 'installed',
    description: 'What `amon database compact` would reclaim: copy the database with the online backup API, run compact\'s search-index optimize and VACUUM on the copy, and report current against projected sizes',
    limits: [
      'Reads the database only, through the online backup API; the copy is deleted when the probe ends, even if it fails',
      'Needs free temporary space of about twice the database size, like a snapshot',
      'Projects the file size, not how long compact takes on the installed database',
    ],
    deadline_ms: 900_000,
  },
  {
    id: 'index-audit',
    target: 'installed',
    description: 'Which indexes on selected tables (repeatable --table, default events) the app\'s statements still need: record every statement the unit test suite runs, writers included (or reuse --corpus DIR), compare their plans with each index dropped on an empty copy of the schema, and propose a drop set that leaves no plan worse',
    limits: [
      'Reads the schema and index sizes through a read-only connection; plans are compared on an empty copy of the schema in the evidence directory, checked against the real database\'s plans',
      'Covers the statements the unit test suite runs, including the statements its plan tests explain; a variant no test reaches is not compared. Add the reads plans or hotspots recorded on a snapshot with --corpus <evidence>/sql-corpus',
      'Compares plans, not timings: confirm a drop with plans or hotspots on a snapshot',
      'Never proposes dropping a UNIQUE index',
    ],
    deadline_ms: 900_000,
  },
] as const;

export type ProbeId = typeof probes[number]['id'];

/** Probes that run the compiled app, and so its startup migrations, on a snapshot. */
const drivesApp = (id: ProbeId) => id === 'plans' || id === 'hotspots' || id === 'layout';

export function probeById(id: string) {
  const probe = probes.find(entry => entry.id === id);
  if (!probe) throw new Error(`Unknown probe: ${id}. Use list.`);
  return probe;
}

export interface ProbeOptions {
  assumeSingleAccount?: ProviderName[];
  planPrices?: string | null;
  planPricesSource?: 'flag' | 'env' | 'installed_default' | 'none';
  db?: string;
  url?: string;
  agent?: string;
  since?: string;
  from?: string;
  to?: string;
  project?: string;
  minCellPrs?: number;
  pair?: [string, string];
  runs?: number;
  appendLines?: number;
  transcript?: string;
  index?: string;
  indexSql?: string;
  corpus?: string[];
  table?: string | string[];
  timeoutMs?: number;
  retainTranscripts?: boolean;
  claudeDir?: string;
  codexHome?: string;
  antigravityDir?: string;
  antigravityDirs?: string[];
  excludePatterns?: string[];
  convertCopy?: string;
  signal?: AbortSignal;
}

export interface DatabaseTarget {
  kind: 'installed' | 'snapshot' | 'explicit' | 'scratch';
  path: string;
  resolved_by: string;
}

/**
 * The installed database is the one the globally linked `amon` uses: its
 * package root's data/agentmonitor.db. Ambient AGENTMONITOR_DB_PATH is ignored,
 * as in the fixture host; pass --db to probe another file.
 */
export function installedDatabase(): DatabaseTarget {
  const { root, cli } = installedCheckout();
  const file = defaultDbPath(root);
  if (!fs.existsSync(file)) throw new Error(`Installed amon at ${root} has no database at ${file}`);
  return { kind: 'installed', path: fs.realpathSync(file), resolved_by: `which amon -> ${cli}` };
}

function installedCheckout(): { root: string; cli: string } {
  let binary: string;
  try {
    binary = execFileSync('/usr/bin/which', ['amon'], { encoding: 'utf8' }).trim();
  } catch {
    throw new Error('No installed amon on PATH; pass --db <path> to name a database');
  }
  // WHY: npm installs a symlink while pnpm installs a shell shim; both can identify the same built
  // CLI.
  let cli = fs.realpathSync(binary);
  if (!cli.endsWith(`${path.sep}dist${path.sep}cli.js`)) {
    const shim = fs.readFileSync(cli, 'utf8');
    const absolute = shim.match(/^# cmd-shim-target=(\/.+\/dist\/cli\.js)$/m)?.[1];
    const relative = shim.match(/"\$basedir\/([^"]+\/dist\/cli\.js)"/)?.[1];
    if (!absolute && !relative) throw new Error(`Cannot tell which checkout ${binary} runs; pass --db <path>`);
    cli = fs.realpathSync(absolute ?? path.join(path.dirname(binary), relative!));
  }
  return { root: path.dirname(path.dirname(cli)), cli };
}

/**
 * The plan price file plan-yield reads: --plan-prices, else the caller's
 * AGENTMONITOR_PLAN_PRICES_PATH, else the installed checkout's default path when
 * probing the installed database, else none.
 */
export function planPricesFor(target: DatabaseTarget | null, options: ProbeOptions, absolute: (value: string) => string): Pick<ProbeOptions, 'planPrices' | 'planPricesSource'> {
  if (options.planPrices) return { planPrices: absolute(options.planPrices), planPricesSource: 'flag' };
  const fromEnv = process.env[PLAN_PRICES_PATH_ENV]?.trim();
  if (fromEnv) return { planPrices: absolute(fromEnv), planPricesSource: 'env' };
  if (target?.kind === 'installed') return { planPrices: path.resolve(installedCheckout().root, DEFAULT_PLAN_PRICES_PATH), planPricesSource: 'installed_default' };
  return { planPrices: null, planPricesSource: 'none' };
}

function isSnapshot(file: string): boolean {
  const resolved = fs.realpathSync(file);
  const dir = path.dirname(resolved);
  return path.basename(dir).startsWith(snapshotPrefix) && path.dirname(dir) === fs.realpathSync(os.tmpdir());
}

export function resolveTarget(probe: ReturnType<typeof probeById>, options: ProbeOptions, evidence: string): DatabaseTarget | null {
  if (probe.id === 'item-integrity' && options.convertCopy) {
    if (!options.db || !fs.existsSync(options.db) || !fs.statSync(options.db).isFile()) {
      throw new Error('--convert-copy needs --db naming the snapshot file to copy');
    }
    if ((fs.statSync(options.db + '-wal', { throwIfNoEntry: false })?.size ?? 0) > 0) {
      throw new Error(`${options.db} has an uncheckpointed WAL; copy a snapshot made by \`verify probe snapshot\``);
    }
    const existing = fs.existsSync(options.convertCopy) ? fs.readdirSync(options.convertCopy) : [];
    if (existing.length > 0) throw new Error(`--convert-copy ${options.convertCopy} must be a new or empty directory`);
    return { kind: isSnapshot(options.db) ? 'snapshot' : 'explicit', path: fs.realpathSync(options.db), resolved_by: '--db (read-only source, copied)' };
  }
  if (probe.id === 'readers') {
    if (!options.db || !fs.existsSync(options.db) || !fs.statSync(options.db).isFile()) {
      throw new Error('readers needs --db naming a snapshot file to copy');
    }
    if ((fs.statSync(options.db + '-wal', { throwIfNoEntry: false })?.size ?? 0) > 0) {
      throw new Error(`${options.db} has an uncheckpointed WAL; copy a snapshot made by \`verify probe snapshot\``);
    }
    return { kind: isSnapshot(options.db) ? 'snapshot' : 'explicit', path: fs.realpathSync(options.db), resolved_by: '--db (read-only source, copied)' };
  }
  if (probe.id === 'pipelines') {
    if (!options.db || !fs.existsSync(options.db) || !fs.statSync(options.db).isFile()) {
      throw new Error('pipelines needs --db naming a snapshot file to copy');
    }
    if ((fs.statSync(options.db + '-wal', { throwIfNoEntry: false })?.size ?? 0) > 0) {
      throw new Error(`${options.db} has an uncheckpointed WAL; copy a snapshot made by \`verify probe snapshot\``);
    }
    if (!options.corpus || options.corpus.length !== 1 || !fs.existsSync(options.corpus[0]) || !fs.statSync(options.corpus[0]).isDirectory()) {
      throw new Error('pipelines needs exactly one --corpus naming an existing directory');
    }
    return { kind: isSnapshot(options.db) ? 'snapshot' : 'explicit', path: fs.realpathSync(options.db), resolved_by: '--db (read-only source, copied)' };
  }
  if (probe.id === 'resync' || drivesApp(probe.id)) {
    if (!options.db && probe.id === 'resync') return { kind: 'scratch', path: path.join(evidence, 'scratch.db'), resolved_by: 'fresh scratch database' };
    if (!options.db || !fs.existsSync(options.db) || !isSnapshot(options.db)) {
      throw new Error(`${probe.id} writes; --db must be a snapshot created by \`verify probe snapshot\``);
    }
    return { kind: 'snapshot', path: fs.realpathSync(options.db), resolved_by: '--db (snapshot)' };
  }
  if (options.db) {
    if (!fs.existsSync(options.db)) throw new Error(`--db ${options.db} does not exist`);
    return { kind: isSnapshot(options.db) ? 'snapshot' : 'explicit', path: fs.realpathSync(options.db), resolved_by: '--db' };
  }
  if (probe.id === 'health') {
    try { return installedDatabase(); } catch { return null; }
  }
  return installedDatabase();
}

function fileSizes(file: string) {
  const size = (suffix: string) => {
    try { return fs.statSync(file + suffix).size; } catch { return null; }
  };
  return { db_bytes: size(''), wal_bytes: size('-wal'), shm_bytes: size('-shm') };
}

/**
 * Run one probe in a child process. SQLite statements cannot be interrupted
 * from JavaScript, so the deadline kills the child; that also releases any
 * read snapshot it held on the installed database's WAL.
 */
export async function runProbe(id: string, options: ProbeOptions = {}) {
  const probe = probeById(id);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-evidence-'));
  fs.chmodSync(directory, 0o700);
  const deadline = options.timeoutMs ?? probe.deadline_ms;
  // WHY: Worker processes start in the repo; relative input paths belong to the caller.
  const absolute = (value: string) => path.resolve(value === '~' ? os.homedir()
    : value.startsWith('~/') ? path.join(os.homedir(), value.slice(2)) : value);
  if ((probe.id === 'index-audit' || probe.id === 'pipelines') && options.corpus) options = { ...options, corpus: options.corpus.map(absolute) };
  if (probe.id === 'ingestion') {
    const antigravityDirs = options.antigravityDir !== undefined
      ? [absolute(options.antigravityDir)]
      : options.antigravityDirs !== undefined
        ? [...new Set(options.antigravityDirs.map(absolute))]
        : resolveAntigravityDirs().map(absolute);
    options = {
      ...options,
      claudeDir: absolute(options.claudeDir ?? resolveClaudeDir()),
      codexHome: absolute(options.codexHome ?? (process.env.CODEX_HOME || path.join(os.homedir(), '.codex'))),
      antigravityDir: antigravityDirs[0],
      ...(antigravityDirs.length > 1 ? { antigravityDirs } : {}),
    };
  }
  const result = {
    schema_version: 1,
    kind: 'probe',
    probe: probe.id,
    status: 'blocked' as 'observed' | 'blocked',
    started_at: new Date().toISOString(),
    finished_at: '',
    directory,
    target: null as (DatabaseTarget & Record<string, unknown>) | null,
    runtime: null as ReturnType<typeof provenance> | null,
    request: { ...options, signal: undefined, timeoutMs: deadline },
    measurements: {} as Record<string, unknown>,
    observations: {} as Record<string, unknown>,
    limits: [...probe.limits] as string[],
    errors: [] as string[],
    content_artifacts: [] as string[],
    cleanup: ['resync', 'reclaim', 'snapshot', 'index-audit', 'readers', 'pipelines'].includes(probe.id) ? 'pending' : 'not_applicable',
  };
  const persist = () => writeJson(path.join(directory, 'result.json'), result);
  persist();
  // WHY: The worker can die mid-backup. The parent needs the directory name to remove the partial
  // copy.
  let snapshotDir: string | null = null;
  const readersCopy = path.join(directory, READERS_COPY);
  const pipelinesCopy = path.join(directory, PIPELINES_COPY);
  let sourceStamp: string | null = null;
  const stampOf = (file: string) => {
    const stat = fs.statSync(file, { bigint: true });
    return `${stat.size}:${stat.mtimeNs}:${stat.ino}`;
  };
  try {
    options.signal?.throwIfAborted();
    result.runtime = provenance();
    const target = resolveTarget(probe, options, directory);
    if (target) result.target = { ...target, ...(target.kind === 'scratch' ? {} : fileSizes(target.path)) };
    if (probe.id === 'plan-yield') {
      options = { ...options, ...planPricesFor(target, options, absolute) };
      Object.assign(result.request, { planPrices: options.planPrices, planPricesSource: options.planPricesSource });
    }
    persist();
    if (probe.id === 'snapshot') {
      snapshotDir = fs.mkdtempSync(path.join(os.tmpdir(), snapshotPrefix));
      fs.chmodSync(snapshotDir, 0o700);
    }
    if (probe.id === 'readers' && target) {
      sourceStamp = stampOf(target.path);
      fs.mkdirSync(path.dirname(readersCopy), { mode: 0o700 });
      fs.copyFileSync(target.path, readersCopy);
      fs.chmodSync(readersCopy, 0o600);
    }
    if (probe.id === 'pipelines' && target) {
      sourceStamp = stampOf(target.path);
      fs.mkdirSync(path.dirname(pipelinesCopy), { mode: 0o700 });
      fs.copyFileSync(target.path, pipelinesCopy);
      fs.chmodSync(pipelinesCopy, 0o600);
    }
    const request = path.join(directory, 'request.json');
    writeJson(request, { probe: probe.id, target, options: result.request, evidence: directory, snapshot_dir: snapshotDir });
    const env: NodeJS.ProcessEnv = {};
    for (const name of ['PATH', 'TMPDIR', 'HOME', 'CODEX_HOME']) if (process.env[name]) env[name] = process.env[name];
    if (probe.id === 'ingestion' && process.env.AGENTMONITOR_SYNC_EXCLUDE_PATTERNS !== undefined) {
      env.AGENTMONITOR_SYNC_EXCLUDE_PATTERNS = process.env.AGENTMONITOR_SYNC_EXCLUDE_PATTERNS;
    }
    // WHY: The layout probe launches a browser, and CI names its pinned Chrome in this variable.
    if (probe.id === 'layout' && process.env.PLAYWRIGHT_CHROME_EXECUTABLE_PATH) env.PLAYWRIGHT_CHROME_EXECUTABLE_PATH = process.env.PLAYWRIGHT_CHROME_EXECUTABLE_PATH;
    if ((probe.id === 'resync' || drivesApp(probe.id)) && target) env.AGENTMONITOR_DB_PATH = target.path;
    if (probe.id === 'readers') env.AGENTMONITOR_DB_PATH = readersCopy;
    if (probe.id === 'pipelines') {
      const realCopyDir = fs.realpathSync(path.dirname(pipelinesCopy));
      env.AGENTMONITOR_DB_PATH = path.join(realCopyDir, path.basename(pipelinesCopy));
      env.AGENTMONITOR_CLAUDE_DIR = path.join(realCopyDir, 'corpus', 'claude');
      env.CODEX_HOME = path.join(realCopyDir, 'corpus', 'codex');
      env.AGENTMONITOR_ANTIGRAVITY_DIR = path.join(realCopyDir, 'corpus', 'antigravity');
    }
    if (probe.id === 'item-integrity' && options.convertCopy) {
      const copyDir = path.resolve(options.convertCopy);
      fs.mkdirSync(copyDir, { recursive: true, mode: 0o700 });
      env.AGENTMONITOR_DB_PATH = path.join(copyDir, SNAPSHOT_FILE);
      result.request.convertCopy = copyDir;
      writeJson(request, { probe: probe.id, target, options: result.request, evidence: directory, snapshot_dir: snapshotDir });
    }
    if (drivesApp(probe.id) || probe.id === 'readers' || probe.id === 'pipelines') {
      // WHY: The compiled app reads these paths at startup; the probe must not open live catalogs.
      const empty = path.join(directory, 'empty');
      fs.mkdirSync(empty);
      Object.assign(env, {
        AGENTMONITOR_AUTO_IMPORT_MINUTES: '0',
        AGENTMONITOR_SKILL_CATALOG_DIRS: empty,
        ...(probe.id === 'pipelines' ? { AGENTMONITOR_PROJECTS_DIR: empty } : {}),
      });
    }
    const log = fs.openSync(path.join(directory, 'worker.log'), 'a', 0o600);
    // WHY: The worker can start another test suite, so a deadline must cover its entire process
    // group.
    const child = spawn(process.execPath, ['--import', 'tsx', path.join(repoRoot, 'scripts/verify/probe-worker.ts'), request], {
      cwd: repoRoot, env, stdio: ['ignore', log, log], detached: true,
    });
    fs.closeSync(log);
    const exited = once(child, 'exit') as Promise<[number | null, NodeJS.Signals | null]>;
    const kill = () => { try { process.kill(-child.pid!, 'SIGKILL'); } catch { child.kill('SIGKILL'); } };
    const timer = setTimeout(kill, deadline);
    const abort = kill;
    options.signal?.addEventListener('abort', abort, { once: true });
    if (options.signal?.aborted) abort();
    let code: number | null;
    let signal: NodeJS.Signals | null;
    try { [code, signal] = await exited; }
    finally { clearTimeout(timer); options.signal?.removeEventListener('abort', abort); }
    const output = path.join(directory, 'worker.json');
    if (signal === 'SIGKILL') throw new Error(options.signal?.aborted ? 'Probe interrupted' : `Probe exceeded its ${deadline} ms deadline and was killed`);
    if (code !== 0 || !fs.existsSync(output)) throw new Error(`Probe worker exited (${code}); see ${directory}/worker.log`);
    const worker = JSON.parse(fs.readFileSync(output, 'utf8')) as { measurements: Record<string, unknown>; observations: Record<string, unknown>; limits?: string[] };
    result.measurements = worker.measurements;
    result.observations = worker.observations;
    result.limits.push(...(worker.limits ?? []));
    if (result.target && result.target.kind !== 'scratch') Object.assign(result.target, { after: fileSizes(result.target.path) });
    result.status = 'observed';
  } catch (error) {
    result.errors.push(String(error));
  } finally {
    if (probe.id === 'resync') {
      // WHY: A killed worker cannot clean up the scratch files it created.
      try {
        const transcripts = path.join(directory, 'transcripts');
        if (options.retainTranscripts) {
          if (fs.existsSync(transcripts)) result.content_artifacts.push(transcripts);
        } else fs.rmSync(transcripts, { recursive: true, force: true });
        for (const suffix of ['', '-wal', '-shm']) fs.rmSync(path.join(directory, 'scratch.db' + suffix), { force: true });
        result.cleanup = 'complete';
      } catch (error) {
        result.cleanup = 'failed';
        result.status = 'blocked';
        result.errors.push(`Content cleanup failed in ${directory}: ${String(error)}`);
      }
      if (result.target?.kind === 'snapshot') result.content_artifacts.push(result.target.path);
    }
    if (snapshotDir && result.status === 'observed') {
      result.content_artifacts.push(path.join(snapshotDir, SNAPSHOT_FILE));
      result.cleanup = 'retained';
    } else if (snapshotDir) {
      try {
        fs.rmSync(snapshotDir, { recursive: true, force: true });
        result.cleanup = 'complete';
      } catch (error) {
        result.cleanup = 'failed';
        result.errors.push(`Snapshot cleanup failed in ${snapshotDir}: ${String(error)}`);
      }
    } else if (probe.id === 'snapshot') result.cleanup = 'complete';
    if (probe.id === 'reclaim') {
      // WHY: A killed worker can leave a full copy of the database behind.
      try {
        for (const suffix of ['', '-wal', '-shm', '-journal']) fs.rmSync(path.join(directory, `${RECLAIM_COPY}${suffix}`), { force: true });
        result.cleanup = 'complete';
      } catch (error) {
        result.cleanup = 'failed';
        result.status = 'blocked';
        result.errors.push(`Content cleanup failed in ${directory}: ${String(error)}`);
      }
    }
    if (probe.id === 'index-audit') {
      // WHY: A timed-out suite cannot remove its own files, and its dying processes can still write one
      // while this removes the folder (ENOTEMPTY), so the removal retries.
      try {
        fs.rmSync(path.join(directory, SUITE_TMP), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        result.cleanup = 'complete';
      } catch (error) {
        result.cleanup = 'failed';
        result.errors.push(`Suite temp cleanup failed in ${directory}: ${String(error)}`);
      }
    }
    if (drivesApp(probe.id) && result.target?.kind === 'snapshot') result.content_artifacts.push(result.target.path);
    if (probe.id === 'item-integrity' && options.convertCopy && result.status === 'observed') {
      result.content_artifacts.push(path.join(path.resolve(options.convertCopy), SNAPSHOT_FILE));
    }
    if (probe.id === 'readers') {
      try {
        // WHY: Startup migrations on the copy can write a rollback backup beside it; the whole folder holds database content.
        fs.rmSync(path.join(directory, READERS_COPY_DIR), { recursive: true, force: true });
        result.cleanup = 'complete';
      } catch (error) {
        result.cleanup = 'failed';
        result.status = 'blocked';
        result.errors.push(`Copy cleanup failed in ${directory}: ${String(error)}`);
      }
      if (sourceStamp && result.target && stampOf(result.target.path) !== sourceStamp) {
        result.status = 'blocked';
        result.errors.push(`The source ${result.target.path} changed while the probe ran`);
      }
    }
    if (probe.id === 'pipelines') {
      try {
        // WHY: Both working DB copies and copied corpus transcripts live inside PIPELINES_COPY_DIR so SIGKILL cleanup removes all content.
        fs.rmSync(path.join(directory, PIPELINES_COPY_DIR), { recursive: true, force: true });
        result.cleanup = 'complete';
      } catch (error) {
        result.cleanup = 'failed';
        result.status = 'blocked';
        result.errors.push(`Copy cleanup failed in ${directory}: ${String(error)}`);
      }
      if (sourceStamp && result.target && stampOf(result.target.path) !== sourceStamp) {
        result.status = 'blocked';
        result.errors.push(`The source ${result.target.path} changed while the probe ran`);
      }
    }
    result.finished_at = new Date().toISOString();
    persist();
  }
  return result;
}
