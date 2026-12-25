import fs from 'node:fs';
import type { ProviderName } from '../../src/db/queries.js';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { scenarios, scenarioById } from './contracts.js';
import { control, readSession, startSession, stopSession } from './session.js';
import { runScenario } from './run.js';
import { probes, runProbe } from './probe.js';
import { layoutProblems } from './layout-balance.js';
import { compareReaders } from './reader-differential.js';
import { comparePipelines } from './pipeline-differential.js';
import { browserAgentName } from '../../src/util/agent-identity.js';

const help = `AgentMonitor development verification (run pnpm build first)
  pnpm --silent verify list [--json]
  pnpm --silent verify start [--json]
  pnpm --silent verify run <live-session|usage|antigravity-live|harness-drift> [--session DIR] [--json]
       [--max-api-ms N] [--max-ui-ms N]  (usage only; UI filter timing)
  pnpm --silent verify inspect <session-or-evidence-DIR> [--json]
  pnpm --silent verify advance <session-DIR> [--json]
  pnpm --silent verify stop <session-DIR> [--json]
  pnpm --silent verify probe <health|ingestion|monitor-stats|outcome-comparison|quota-forecast|plan-yield|snapshot|reclaim|subagent-links> [--db PATH] [--json]
       [--agent A] [--since ISO] [--runs N] [--url URL] [--timeout-ms N]
       [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--project NAME] [--min-cell-prs N] [--pair A,B] (outcome-comparison only)
       [--assume-single-account claude|codex|antigravity ...] (quota-forecast and plan-yield; repeatable)
       [--plan-prices PATH] (plan-yield only; default AGENTMONITOR_PLAN_PRICES_PATH, else the installed checkout's config/plan-prices.json)
  Ingestion scope: [--claude-dir DIR] [--codex-home DIR] [--antigravity-dir DIR] [--exclude PATTERN ...]
  pnpm --silent verify probe resync <transcript.jsonl|conversation.db> [--db SNAPSHOT] [--append-lines N] [--retain-transcripts] [--json]
  pnpm --silent verify probe plans --db SNAPSHOT (--index NAME | --index-sql 'CREATE INDEX ...') [--json]
  pnpm --silent verify probe hotspots --db SNAPSHOT [--json]
  pnpm --silent verify probe layout --db SNAPSHOT [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--json]
  pnpm --silent verify probe index-audit [--table NAME ...] [--corpus DIR ...] [--db PATH] [--json]
  pnpm --silent verify probe readers --db SNAPSHOT [--json]
  pnpm --silent verify probe pipelines --db SNAPSHOT --corpus DIR [--json]
  pnpm --silent verify probe item-integrity [--db PATH] [--convert-copy NEW-DIR] [--json]
  pnpm --silent verify readers-compare <baseline-evidence-DIR> <candidate-evidence-DIR> [--json]
  pnpm --silent verify pipelines-compare <baseline-evidence-DIR> <candidate-evidence-DIR> [--json]

start keeps a disposable compiled app running for up to one hour.
run owns and stops its app unless --session is given. Evidence and fixtures
remain in the OS temp directory until you or the OS remove them.
Exit: 0 success; 1 verification/cleanup failed; 2 invalid request or blocked.
Scenarios use no real transcripts, installed database, credentials, or paid
model calls. Probes read the installed database (the globally linked amon's
data/agentmonitor.db, or --db) through a read-only connection in a child process
killed at its deadline. Resync deletes its transcript copies by default;
--retain-transcripts keeps them for debugging and lists their location.
Snapshots contain the full database and remain until you remove them. Plans runs
the compiled app on a snapshot (its startup migrations and any --index-sql write
there) and compares each recorded read's plan with and without the index.
--index-sql accepts one CREATE [UNIQUE] INDEX statement creating a new index;
use --index for an existing index. SQL scripts and other operations are rejected.
Hotspots runs the same routes on a snapshot and ranks every read they ran by time.
Both report complete/partial coverage of their route sample and individual failures.
Layout opens every page of the compiled app on a snapshot at 1440 and 1920 px and
measures each layout marked data-balanced-columns: it exits 1 when a layout's
shortest column is under four fifths of its tallest (listed under uneven), when
a page failed to load or one of its reads failed, or when no layout was
measured, and says which under errors.
Index-audit records every statement the unit test suite runs (a few minutes),
checks an empty copy of the schema plans them as the database does, then
reports a joint drop set that leaves no plan worse. Repeat --table to audit
multiple tables together. The default table is events. Repeat --corpus to read
sql-corpus directories from earlier index-audit, plans or hotspots runs.
Readers copies the --db file (never writing it), runs this checkout's compiled
app on the copy, and records digests of what every payload reader serves. Run it
from two checkouts on the same snapshot, then readers-compare the two evidence
directories: it exits 0 when every digest matches and 1 on any mismatch. Stored
byte counts in maintenance previews are reported, not compared.
Pipelines copies the --db snapshot and frozen --corpus directory (never writing
either), runs clean, incremental (chunked with split lines), and steady-state
replays of the Claude, Codex, and Antigravity watcher + import pipelines with a pinned clock,
and records content-free per-field digests for all 10 Contract tables. Run it
from two checkouts on the same snapshot and corpus, then pipelines-compare the
two evidence directories: it exits 0 when every table matches with zero steady
writes and 1 on any mismatch or incomplete run.
sum_statement_medians_ms is a sum of separate timings, not endpoint latency.
Ingestion scope comes from options, then the caller's environment, then defaults;
it is recorded but is not asserted to match the running service's configuration.
`;
const abort = new AbortController();
process.once('SIGINT', () => abort.abort(new Error('Interrupted (SIGINT)')));
process.once('SIGTERM', () => abort.abort(new Error('Interrupted (SIGTERM)')));
let json = process.argv.includes('--json');
try {
  const { values, positionals } = parseArgs({ options: {
    json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    session: { type: 'string' }, 'max-api-ms': { type: 'string' }, 'max-ui-ms': { type: 'string' },
    'retain-transcripts': { type: 'boolean' }, 'assume-single-account': { type: 'string', multiple: true }, 'plan-prices': { type: 'string' },
    'claude-dir': { type: 'string' }, 'codex-home': { type: 'string' }, 'antigravity-dir': { type: 'string' },
    exclude: { type: 'string', multiple: true },
    db: { type: 'string' }, url: { type: 'string' }, agent: { type: 'string' }, since: { type: 'string' },
    from: { type: 'string' }, to: { type: 'string' }, project: { type: 'string' }, 'min-cell-prs': { type: 'string' }, pair: { type: 'string' },
    runs: { type: 'string' }, 'append-lines': { type: 'string' }, 'timeout-ms': { type: 'string' },
    index: { type: 'string' }, 'index-sql': { type: 'string' }, 'convert-copy': { type: 'string' },
    corpus: { type: 'string', multiple: true }, table: { type: 'string', multiple: true },
  }, allowPositionals: true, strict: true });
  json = values.json ?? false;
  if (values.help || positionals.length === 0) { process.stdout.write(help); }
  else {
    const [command, target] = positionals;
    if (!['list', 'start', 'run', 'inspect', 'advance', 'stop', 'probe', 'readers-compare', 'pipelines-compare'].includes(command)) throw new Error(`Unknown command: ${command}`);
    const needsTarget = !['list', 'start'].includes(command);
    const expected = (command === 'probe' && target === 'resync') || command === 'readers-compare' || command === 'pipelines-compare' ? 3 : needsTarget ? 2 : 1;
    if (positionals.length !== expected) throw new Error(`Invalid arguments for ${command}; use --help`);
    if (command !== 'run' && (values.session || values['max-api-ms'] || values['max-ui-ms'])) throw new Error('Run options require run');
    const discoveryOptions = ['claude-dir', 'codex-home', 'antigravity-dir', 'exclude'] as const;
    const probeOptions = ['assume-single-account', 'plan-prices', 'retain-transcripts', ...discoveryOptions, 'db', 'url', 'agent', 'since', 'from', 'to', 'project', 'min-cell-prs', 'pair', 'runs', 'append-lines', 'timeout-ms', 'index', 'index-sql', 'corpus', 'table', 'convert-copy'] as const;
    if (command !== 'probe' && probeOptions.some(name => values[name] !== undefined)) throw new Error('Probe options require probe');
    if ((values.from !== undefined || values.to !== undefined) && (command !== 'probe' || (target !== 'outcome-comparison' && target !== 'layout'))) {
      throw new Error('--from and --to require probe outcome-comparison or probe layout');
    }
    if ((values.project !== undefined || values['min-cell-prs'] !== undefined || values.pair !== undefined)
      && (command !== 'probe' || target !== 'outcome-comparison')) {
      throw new Error('--project, --min-cell-prs, and --pair require probe outcome-comparison');
    }
    if (values['assume-single-account'] !== undefined && (command !== 'probe' || (target !== 'quota-forecast' && target !== 'plan-yield'))) throw new Error('--assume-single-account requires probe quota-forecast or probe plan-yield');
    if (values['plan-prices'] !== undefined && (command !== 'probe' || target !== 'plan-yield')) throw new Error('--plan-prices requires probe plan-yield');
    if (values['assume-single-account']?.some(provider => !['claude', 'codex', 'antigravity'].includes(provider))) throw new Error('--assume-single-account requires claude, codex, or antigravity');
    if (values['retain-transcripts'] && (command !== 'probe' || target !== 'resync')) throw new Error('--retain-transcripts requires probe resync');
    if (discoveryOptions.some(name => values[name] !== undefined)
      && (command !== 'probe' || target !== 'ingestion')) throw new Error('Discovery options require probe ingestion');
    if ((values.index !== undefined || values['index-sql'] !== undefined) && (command !== 'probe' || target !== 'plans')) {
      throw new Error('--index and --index-sql require probe plans');
    }
    if (values.table !== undefined && (command !== 'probe' || target !== 'index-audit')) {
      throw new Error('--table requires probe index-audit');
    }
    if (values.corpus !== undefined && (command !== 'probe' || (target !== 'index-audit' && target !== 'pipelines'))) {
      throw new Error('--corpus requires probe index-audit or probe pipelines');
    }
    if (values['convert-copy'] !== undefined && (command !== 'probe' || target !== 'item-integrity')) {
      throw new Error('--convert-copy requires probe item-integrity');
    }
    if (command === 'probe' && target === 'plans' && (values.index === undefined) === (values['index-sql'] === undefined)) {
      throw new Error('probe plans needs exactly one of --index or --index-sql');
    }
    if (command === 'probe' && target === 'pipelines') {
      if (!values.db) throw new Error('probe pipelines requires --db SNAPSHOT');
      if (!values.corpus || values.corpus.length !== 1) throw new Error('probe pipelines requires exactly one --corpus DIR');
    }
    const calendarDay = (value: string | undefined, name: string) => {
      if (value === undefined) return undefined;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error(`${name} must be YYYY-MM-DD`);
      const parsed = new Date(`${value}T00:00:00Z`);
      if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
        throw new Error(`${name} must be a valid calendar date`);
      }
      return value;
    };
    const agentPair = (value: string | undefined): [string, string] | undefined => {
      if (value === undefined) return undefined;
      const parts = value.split(',').map(part => part.trim()).filter(Boolean);
      if (parts.length !== 2) {
        throw new Error('--pair must name two distinct agents as baseline,comparison');
      }
      const normalized: [string, string] = [browserAgentName(parts[0]), browserAgentName(parts[1])];
      if (normalized[0] === normalized[1]) {
        throw new Error('--pair must name two distinct agents as baseline,comparison');
      }
      return normalized;
    };
    const fromDay = calendarDay(values.from, '--from');
    const toDay = calendarDay(values.to, '--to');
    if (fromDay && toDay && fromDay > toDay) throw new Error('--from must not be after --to');
    const count = (value: string | undefined, name: string) => {
      if (value === undefined) return undefined;
      if (!/^\d+$/.test(value) || Number(value) < 1) throw new Error(`${name} must be a positive integer`);
      return Number(value);
    };
    const threshold = (value: string | undefined) => {
      if (value === undefined) return undefined;
      const number = Number(value);
      if (!Number.isFinite(number) || number <= 0) throw new Error('Timing thresholds must be positive finite milliseconds');
      return number;
    };
    let output: unknown;
    switch (command) {
      case 'list': output = { schema_version: 1, prerequisites: ['pnpm install', 'pnpm build', 'patched Google Chrome (>= 159.0.8154.58)'], scenarios, probes }; break;
      case 'probe': {
        const result = await runProbe(target, {
          assumeSingleAccount: values['assume-single-account'] as ProviderName[] | undefined, planPrices: values['plan-prices'], retainTranscripts: values['retain-transcripts'],
          claudeDir: values['claude-dir'], codexHome: values['codex-home'], antigravityDir: values['antigravity-dir'], excludePatterns: values.exclude,
          db: values.db, url: values.url, agent: values.agent, since: values.since,
          from: fromDay, to: toDay, project: values.project,
          minCellPrs: count(values['min-cell-prs'], '--min-cell-prs'),
          pair: agentPair(values.pair),
          runs: count(values.runs, '--runs'), appendLines: count(values['append-lines'], '--append-lines'),
          timeoutMs: count(values['timeout-ms'], '--timeout-ms'), transcript: positionals[2], signal: abort.signal,
          index: values.index, indexSql: values['index-sql'], corpus: values.corpus,
          table: values.table?.length === 1 ? values.table[0] : values.table,
          convertCopy: values['convert-copy'] ? path.resolve(values['convert-copy']) : undefined,
        });
        output = result;
        const problems = result.probe === 'layout' && result.status === 'observed' ? layoutProblems(result.measurements) : [];
        if (problems.length > 0) result.errors.push(...problems);
        process.exitCode = result.status !== 'observed' ? 2 : problems.length > 0 ? 1 : 0;
        break;
      }
      case 'start': output = await startSession(abort.signal); break;
      case 'run': {
        const scenario = scenarioById(target);
        if (scenario.id !== 'usage' && (values['max-api-ms'] || values['max-ui-ms'])) throw new Error('Timing thresholds apply to usage only');
        const result = await runScenario(scenario.id, { session: values.session, maxApiMs: threshold(values['max-api-ms']), maxUiMs: threshold(values['max-ui-ms']), signal: abort.signal });
        output = result;
        process.exitCode = result.status === 'passed' ? 0 : result.status === 'failed' ? 1 : 2;
        break;
      }
      case 'inspect': {
        const file = path.join(target, fs.existsSync(path.join(target, 'failure.json')) ? 'failure.json' : 'result.json');
        if (fs.existsSync(file)) output = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
        else {
          const session = readSession(target);
          output = session.status === 'running' ? await control(session, 'status') : session;
        }
        break;
      }
      case 'readers-compare': {
        const comparison = compareReaders(target, positionals[2]);
        output = comparison;
        process.exitCode = comparison.equal ? 0 : 1;
        break;
      }
      case 'pipelines-compare': {
        const comparison = comparePipelines(target, positionals[2]);
        output = comparison;
        process.exitCode = comparison.equal ? 0 : 1;
        break;
      }
      case 'advance': output = await control(readSession(target), 'advance'); break;
      case 'stop': output = await stopSession(readSession(target)); break;
    }
    if (json) process.stdout.write(JSON.stringify(output, null, 2) + '\n');
    else if (command === 'run') {
      const result = output as Awaited<ReturnType<typeof runScenario>>;
      process.stdout.write(`${result.status}: ${result.scenario}\nEvidence: ${result.directory}/result.json\nCleanup: ${result.cleanup}\n`);
      for (const error of result.errors) process.stderr.write(error + '\n');
    } else process.stdout.write(JSON.stringify(output, null, 2) + '\n');
  }
} catch (error) {
  if (json) process.stdout.write(JSON.stringify({ schema_version: 1, status: 'blocked', error: String(error) }) + '\n');
  else process.stderr.write(`${String(error)}\nUse pnpm verify --help\n`);
  process.exitCode = 2;
}
