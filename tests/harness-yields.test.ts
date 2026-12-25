import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, beforeEach } from 'node:test';
import SqliteDatabase, { type Database } from 'better-sqlite3';
import type * as FindingsModule from '../src/drift/findings.js';
import type * as SourcesModule from '../src/drift/sources.js';
import type * as StoreModule from '../src/drift/store.js';
import type * as SweepModule from '../src/drift/sweep.js';
import type * as TallyModule from '../src/drift/tally.js';
import type * as YieldsModule from '../src/drift/yields.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-harness-yields-'));
const dbPath = path.join(dir, 'test.db');
process.env.AGENTMONITOR_DB_PATH = dbPath;

let db: Database;
let closeDb: (() => void) | undefined;
let findings: typeof FindingsModule;
let sources: typeof SourcesModule;
let store: typeof StoreModule;
let sweep: typeof SweepModule;
let tally: typeof TallyModule;
let yields: typeof YieldsModule;

const FIELD_RULE = { margin: 0.1, minOpportunities: 50 };
const LONG_AGO = new Date('2026-01-01T00:00:00Z');
const jsonl = (lines: unknown[]) => lines.map(line => JSON.stringify(line)).join('\n') + '\n';
const points = (rows: Array<[string, number, number]>): YieldsModule.YieldPoint[] => (
  rows.map(([version, opportunities, hits]) => ({ version, opportunities, hits }))
);

function counts(rows: TallyModule.ObservationRow[]): Record<string, [number, number]> {
  const out: Record<string, [number, number]> = {};
  for (const row of rows) {
    const hit = row.kind.startsWith(yields.YIELD_HIT_KIND_PREFIX);
    if (!hit && !row.kind.startsWith(yields.YIELD_KIND_PREFIX)) continue;
    const id = row.kind.slice((hit ? yields.YIELD_HIT_KIND_PREFIX : yields.YIELD_KIND_PREFIX).length);
    const entry = out[`${row.harnessVersion} ${id}`] ??= [0, 0];
    entry[hit ? 1 : 0] += row.count;
  }
  return out;
}

function tallied(add: (source: TallyModule.SourceTally, raw: string) => void, lines: unknown[]): TallyModule.SourceTally {
  const source = new tally.SourceTally();
  for (const line of lines) add(source, JSON.stringify(line));
  return source;
}

let corpus = 0;
interface Corpus {
  claude(name: string, lines: unknown[]): void;
  claudeFile(relativePath: string, lines: unknown[]): void;
  codex(name: string, lines: unknown[]): void;
  antigravity(name: string, lines: unknown[]): void;
  report(): Promise<StoreModule.HarnessDriftReport>;
}

function makeCorpus(): Corpus {
  const root = path.join(dir, `corpus-${corpus++}`);
  const claudeDir = path.join(root, 'claude');
  const codexHome = path.join(root, 'codex');
  const antigravityDir = path.join(root, 'antigravity');
  const write = (file: string, lines: unknown[]) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, jsonl(lines));
    fs.utimesSync(file, LONG_AGO, LONG_AGO);
  };
  return {
    claude: (name, lines) => write(path.join(claudeDir, 'projects', 'p', `${name}.jsonl`), lines),
    claudeFile: (relativePath, lines) => write(path.join(claudeDir, 'projects', 'p', relativePath), lines),
    codex: (name, lines) => write(path.join(codexHome, 'sessions', '2026', '12', '01', `rollout-2026-12-01T10-00-00-${name}.jsonl`), lines),
    antigravity: (name, lines) => {
      const store = path.join(antigravityDir, 'conversations', `${name}.db`);
      fs.mkdirSync(path.dirname(store), { recursive: true });
      const conversation = new SqliteDatabase(store);
      conversation.exec('CREATE TABLE steps(idx integer, step_type integer, status integer, step_payload blob, metadata blob, PRIMARY KEY (idx))');
      conversation.close();
      fs.utimesSync(store, LONG_AGO, LONG_AGO);
      write(path.join(antigravityDir, 'brain', name, '.system_generated', 'logs', 'transcript_full.jsonl'), lines);
    },
    report: async () => {
      await sweep.runObservationSweep(db, sources.discoverDriftSources({ claudeDir, codexHome, antigravityDir, excludePatterns: [] }));
      return store.readHarnessDrift(db);
    },
  };
}

const uuid = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;

function yieldOf(report: StoreModule.HarnessDriftReport, harness: string, id: string): StoreModule.HarnessYield {
  const found = report.harnesses.find(entry => entry.harness === harness)?.yields.find(entry => entry.id === id);
  assert.ok(found, `${harness} ${id} is reported`);
  return found;
}

function dropped(report: StoreModule.HarnessDriftReport): string[] {
  return findings.harnessDriftFindings(report)
    .flatMap(finding => (finding.signal === 'yield_drop' ? [`${finding.harness} ${finding.yield} since ${finding.first_seen_version}`] : []))
    .sort();
}

const claudeTurn = (version: string, at: string, extra: Record<string, unknown> = {}, usage: Record<string, unknown> | null = { input_tokens: 3, output_tokens: 5 }) => ({
  type: 'assistant', version, timestamp: at, cwd: '/work', sessionId: 's',
  message: { id: `msg-${at}`, model: 'claude-test', role: 'assistant', content: [{ type: 'text', text: 'ok' }], ...(usage ? { usage } : {}) },
  ...extra,
});
const stamps = (day: string, n: number) => Array.from({ length: n }, (_, i) => `${day}T10:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`);

before(async () => {
  const connection = await import('../src/db/connection.js');
  closeDb = connection.closeDb;
  const { initSchema } = await import('../src/db/schema.js');
  await import('../src/watcher/index.js');
  findings = await import('../src/drift/findings.js');
  sources = await import('../src/drift/sources.js');
  store = await import('../src/drift/store.js');
  sweep = await import('../src/drift/sweep.js');
  tally = await import('../src/drift/tally.js');
  yields = await import('../src/drift/yields.js');
  db = connection.getDb();
  assert.equal(path.resolve(db.name), path.resolve(dbPath));
  initSchema(db);
});

beforeEach(() => {
  assert.equal(path.resolve(db.name), path.resolve(dbPath));
  db.exec('DELETE FROM harness_observations; DELETE FROM harness_observation_sources;');
});

after(() => {
  closeDb?.();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a version that stops carrying a field is flagged there, and stays flagged while later versions omit it too', () => {
  const result = yields.evaluateYield(points([
    ['2.1.300', 100, 100], ['2.1.301', 100, 99], ['2.1.302', 100, 100], ['2.1.303', 100, 0], ['2.1.304', 100, 0],
  ]), FIELD_RULE);

  assert.equal(result.status, 'dropped');
  assert.equal(result.dropped_since_version, '2.1.303');
  assert.deepEqual(result.pools.map(pool => [pool.from_version, pool.rate, pool.dropped]), [
    ['2.1.300', 1, false], ['2.1.301', 0.99, false], ['2.1.302', 1, false], ['2.1.303', 0, true], ['2.1.304', 0, true],
  ]);
  assert.equal(result.pools[4].baseline_rate, 299 / 300);
});

test('a yield that recovers is no longer flagged', () => {
  const result = yields.evaluateYield(points([['1.0.0', 100, 100], ['1.0.1', 100, 0], ['1.0.2', 100, 100]]), FIELD_RULE);

  assert.equal(result.status, 'ok');
  assert.equal(result.dropped_since_version, null);
  assert.deepEqual(result.pools.map(pool => pool.dropped), [false, true, false]);
});

test('a fall within the margin is not flagged, and one past it is', () => {
  const judge = (hits: number) => yields.evaluateYield(points([['1.0.0', 100, 100], ['1.0.1', 100, hits]]), FIELD_RULE).status;

  assert.equal(judge(95), 'ok');
  assert.equal(judge(90), 'ok');
  assert.equal(judge(89), 'dropped');
});

test('versions with too few opportunities are pooled until there are enough', () => {
  const result = yields.evaluateYield(points([
    ['1.0.0', 100, 100], ['1.0.1', 20, 0], ['1.0.2', 20, 0], ['1.0.3', 20, 0], ['1.0.4', 10, 10],
  ]), FIELD_RULE);

  assert.deepEqual(result.pools.map(pool => [pool.from_version, pool.to_version, pool.opportunities, pool.rate]), [
    ['1.0.0', '1.0.0', 100, 1], ['1.0.1', '1.0.3', 60, 0],
  ]);
  assert.equal(result.status, 'dropped');
  assert.equal(result.dropped_since_version, '1.0.1');
  assert.equal(result.pending_opportunities, 10);
});

test('a yield with no full pool reports insufficient data instead of a verdict', () => {
  const result = yields.evaluateYield(points([['1.0.0', 30, 0], ['1.0.1', 10, 0]]), FIELD_RULE);

  assert.deepEqual(result, {
    status: 'insufficient_data', pools: [], dropped_since_version: null, pending_opportunities: 40, accepted: [], baseline_versions: [], accept_at_version: null,
  });
});

test('the baseline is the three most recent pools that were not flagged', () => {
  const old = yields.evaluateYield(points([
    ['1.0.0', 100, 50], ['1.0.1', 100, 100], ['1.0.2', 100, 100], ['1.0.3', 100, 100], ['1.0.4', 100, 85],
  ]), FIELD_RULE);
  assert.equal(old.pools[4].baseline_rate, 1);
  assert.equal(old.status, 'dropped');

  const afterDrop = yields.evaluateYield(points([['1.0.0', 100, 100], ['1.0.1', 100, 0], ['1.0.2', 100, 50]]), FIELD_RULE);
  assert.equal(afterDrop.pools[2].baseline_rate, 1);
  assert.equal(afterDrop.dropped_since_version, '1.0.1');
});

test('the first pool has nothing to compare with and is not flagged', () => {
  const result = yields.evaluateYield(points([['1.0.0', 100, 0]]), FIELD_RULE);

  assert.equal(result.status, 'ok');
  assert.deepEqual(result.pools, [{ from_version: '1.0.0', to_version: '1.0.0', opportunities: 100, rate: 0, baseline_rate: null, dropped: false, accepted: false }]);
});

test('versions order by their numbers, a prerelease before its release', () => {
  const order = (list: string[]) => [...list].sort(yields.compareHarnessVersions);

  assert.deepEqual(order(['2.1.100', '2.1.9', '2.1.10']), ['2.1.9', '2.1.10', '2.1.100']);
  assert.deepEqual(order(['0.143.0', '0.143.0-alpha.3', '0.142.5', '0.143.0-alpha.12']), ['0.142.5', '0.143.0-alpha.3', '0.143.0-alpha.12', '0.143.0']);
  assert.deepEqual(order(['1.0', 'nightly', '1.0.1', 'canary']), order(['canary', '1.0.1', 'nightly', '1.0']));
});

test('a Claude source counts what its assistant turns and tool calls carry', () => {
  const v = '2.1.300';
  const at = '2026-10-23T10:00:00.000Z';
  const source = tallied(tally.addClaudeLine, [
    { type: 'user', version: v, timestamp: at, cwd: '/work', message: { role: 'user', content: 'go' } },
    claudeTurn(v, at, {}, { input_tokens: 3, output_tokens: 5, cache_creation_input_tokens: 10, cache_creation: { ephemeral_1h_input_tokens: 10 } }),
    {
      type: 'assistant', version: v, timestamp: at, cwd: '/work',
      message: { id: 'm2', model: 'claude-test', usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 4 }, content: [
        { type: 'tool_use', id: 't1', name: 'Read' }, { type: 'tool_use', id: 't2', name: 'Bash' },
      ] },
    },
    { type: 'user', version: v, timestamp: at, cwd: '/work', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } },
    { type: 'assistant', version: v, message: { content: [{ type: 'text', text: 'no usage, id, model, time or directory' }] } },
    { type: 'assistant', version: v, timestamp: at, cwd: '/work', message: { model: '<synthetic>', content: [{ type: 'text', text: 'API error' }] } },
    { type: 'system', version: v, timestamp: at },
  ]);

  assert.equal(source.records, 7);
  assert.deepEqual(counts(source.rows()), {
    [`${v} assistant.usage`]: [3, 2],
    [`${v} assistant.message_id`]: [3, 2],
    [`${v} assistant.model`]: [3, 2],
    [`${v} cache_write.split`]: [2, 1],
    [`${v} tool_use.result`]: [2, 1],
    [`${v} record.timestamp`]: [6, 5],
    [`${v} record.cwd`]: [6, 5],
  });
});

test('a Claude spawn is counted once its result arrives: named child or not, and never for a failed or missing result', () => {
  const v = '2.1.300';
  const spawn = (id: string, name = 'Agent') => ({ type: 'assistant', version: v, message: { model: '<synthetic>', content: [{ type: 'tool_use', id, name }] } });
  const result = (id: string, block: Record<string, unknown>, toolUseResult?: unknown) => ({
    type: 'user', version: v, toolUseResult, message: { content: [{ type: 'tool_result', tool_use_id: id, ...block }] },
  });
  const source = tallied(tally.addClaudeLine, [
    spawn('recorded'), result('recorded', { content: 'done' }, { agentId: 'a1b2c3' }),
    spawn('trailer', 'Task'), result('trailer', { content: [{ type: 'text', text: 'done\nagentId: d4e5f6' }] }),
    spawn('reshaped'), result('reshaped', { content: 'done' }, { agent: { id: 'a1b2c3' } }),
    spawn('failed'), result('failed', { content: 'boom', is_error: true }),
    spawn('unanswered'),
  ]);

  assert.deepEqual(counts(source.rows())[`${v} spawn.child`], [3, 2]);
  assert.deepEqual(counts(source.rows())[`${v} tool_use.result`], [5, 4]);
});

test('a paired yield is counted at the version of the record that opened it', () => {
  const call = (version?: string) => ({ type: 'assistant', version, message: { model: '<synthetic>', content: [{ type: 'tool_use', id: 't1', name: 'Read' }] } });
  const answer = (version: string) => ({ type: 'user', version, message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } });

  const acrossUpgrade = tallied(tally.addClaudeLine, [call('2.1.300'), answer('2.1.349')]);
  assert.deepEqual(counts(acrossUpgrade.rows())['2.1.300 tool_use.result'], [1, 1]);
  assert.equal(counts(acrossUpgrade.rows())['2.1.349 tool_use.result'], undefined);

  const beforeAnyVersion = tallied(tally.addClaudeLine, [call(), answer('2.1.349')]);
  assert.deepEqual(counts(beforeAnyVersion.rows()), {
    '2.1.349 tool_use.result': [1, 1], '2.1.349 record.timestamp': [2, 0], '2.1.349 record.cwd': [2, 0],
  });
});

test('yield counts are not records, are read the same twice, and are not crowded out by many kinds', () => {
  const source = tallied(tally.addClaudeLine, [
    ...Array.from({ length: 300 }, (_, i) => ({ type: `junk-${i}`, version: '2.1.300' })),
    claudeTurn('2.1.300', '2026-10-23T10:00:00.000Z'),
    { type: 'assistant', version: '2.1.300', message: { model: '<synthetic>', content: [{ type: 'tool_use', id: 'open', name: 'Read' }] } },
  ]);

  assert.equal(source.records, 302);
  const first = counts(source.rows());
  assert.deepEqual(first['2.1.300 assistant.usage'], [1, 1]);
  assert.deepEqual(first['2.1.300 tool_use.result'], [1, 0]);
  assert.deepEqual(counts(source.rows()), first);
});

test('a Codex rollout counts what its token counts, turn contexts and tool calls carry', () => {
  const v = '0.180.0';
  const at = '2026-12-01T10:00:00.000Z';
  const item = (payload: Record<string, unknown>) => ({ type: 'response_item', timestamp: at, payload });
  const source = tallied(tally.addCodexLine, [
    { type: 'session_meta', timestamp: at, payload: { id: 'own', cli_version: v, cwd: '/work' } },
    { type: 'turn_context', timestamp: at, payload: { model: 'gpt-test' } },
    { type: 'turn_context', timestamp: at, payload: {} },
    { type: 'event_msg', timestamp: at, payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 9 } } } },
    { type: 'event_msg', timestamp: at, payload: { type: 'token_count', info: null } },
    item({ type: 'function_call', name: 'shell', call_id: 'c1' }),
    item({ type: 'function_call_output', call_id: 'c1', output: 'ok' }),
    item({ type: 'custom_tool_call', name: 'apply_patch', call_id: 'c2' }),
    item({ type: 'function_call', name: 'spawn_agent', call_id: 'c3' }),
    item({ type: 'function_call_output', call_id: 'c3', output: '{"task_name":"/root/research"}' }),
    item({ type: 'function_call', name: 'spawn_agent', call_id: 'c4' }),
    { type: 'response_item', payload: { type: 'function_call_output', call_id: 'c4', output: '{"agent":{"path":"/root/research"}}' } },
    { payload: { type: 'a line that names no type is not a record to time' } },
  ]);

  assert.deepEqual(counts(source.rows()), {
    [`${v} session_meta.cwd`]: [1, 1],
    [`${v} turn_context.model`]: [2, 1],
    [`${v} token_count.usage`]: [2, 1],
    [`${v} tool_call.output`]: [4, 3],
    [`${v} spawn.child`]: [2, 1],
    [`${v} record.timestamp`]: [12, 11],
    [`${v} ${TOKEN_COUNT_PRESENCE}`]: [1, 1],
    [`${v} ${TURN_CONTEXT_PRESENCE}`]: [1, 1],
  });
});

const TOKEN_COUNT_PRESENCE = 'presence.event_msg/token_count';
const TURN_CONTEXT_PRESENCE = 'presence.turn_context';
const codexHeader = (version: string, id: string, at: string) => ({ type: 'session_meta', timestamp: at, payload: { id, cli_version: version, cwd: '/work' } });
const codexAnswer = (at: string) => ({ type: 'response_item', timestamp: at, payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] } });
const codexTurn = (at: string) => [
  { type: 'turn_context', timestamp: at, payload: { model: 'gpt-test' } },
  codexAnswer(at),
  { type: 'event_msg', timestamp: at, payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 9 } } } },
];
const codexStub = (at: string) => [
  { type: 'response_item', timestamp: at, payload: { type: 'compaction', encrypted_content: 'x' } },
  { type: 'event_msg', timestamp: at, payload: { type: 'thread_settings_applied' } },
];
const codexReview = (at: string) => [
  { type: 'event_msg', timestamp: at, payload: { type: 'task_started', turn_id: 't' } },
  { type: 'event_msg', timestamp: at, payload: { type: 'item_completed', item: { type: 'EnteredReviewMode', id: 'r' } } },
  { type: 'response_item', timestamp: at, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'review' }] } },
  codexAnswer(at),
  { type: 'event_msg', timestamp: at, payload: { type: 'item_completed', item: { type: 'ExitedReviewMode', id: 'r' } } },
  { type: 'event_msg', timestamp: at, payload: { type: 'task_complete', turn_id: 't' } },
];

test('a Codex rollout is expected to hold a token count and a turn context once the model has answered in it, and only then', () => {
  const v = '0.180.0';
  const at = '2026-12-01T10:00:00.000Z';
  const item = (payload: Record<string, unknown>) => ({ type: 'response_item', timestamp: at, payload });
  const presence = (lines: unknown[]) => {
    const found = counts(tallied(tally.addCodexLine, [codexHeader(v, 'own', at), ...lines]).rows());
    return [found[`${v} ${TOKEN_COUNT_PRESENCE}`], found[`${v} ${TURN_CONTEXT_PRESENCE}`]];
  };
  const userOnly = [{ type: 'turn_context', timestamp: at, payload: { model: 'gpt-test' } }, item({ type: 'message', role: 'user', content: [] })];

  assert.deepEqual(presence(codexStub(at)), [undefined, undefined], 'a stub holds no answer');
  assert.deepEqual(presence(userOnly), [undefined, undefined], 'neither does a prompt the model never answered');
  assert.deepEqual(presence(codexTurn(at)), [[1, 1], [1, 1]]);
  assert.deepEqual(presence([...codexTurn(at), ...codexTurn(at), ...codexTurn(at)]), [[1, 1], [1, 1]], 'a rollout is counted once, however many turns it holds');
  assert.deepEqual(presence([codexAnswer(at)]), [[1, 0], [1, 0]]);
  assert.deepEqual(presence([item({ type: 'reasoning', summary: [] })]), [[1, 0], [1, 0]]);
  assert.deepEqual(presence([item({ type: 'function_call', name: 'shell', call_id: 'c1' })]), [[1, 0], [1, 0]]);
  assert.deepEqual(presence([item({ type: 'function_call_output', call_id: 'c1', output: 'ok' })]), [undefined, undefined], 'a tool output is not the model answering');
  assert.deepEqual(presence([codexAnswer(at), { type: 'turn_context', timestamp: at, payload: {} }]), [[1, 0], [1, 1]], 'each is looked for on its own');
  assert.deepEqual(presence(codexReview(at)), [undefined, undefined], 'a review runs its turns elsewhere');
  assert.deepEqual(presence([codexAnswer(at), ...codexReview(at)]), [undefined, undefined], 'wherever in the rollout the review is');
  const read = tallied(tally.addCodexLine, [codexHeader(v, 'own', at), ...codexTurn(at)]);
  assert.deepEqual(counts(read.rows()), counts(read.rows()), 'reading the rows twice counts the rollout once');
});

test('a Codex rollout that names no version still counts its answer, under no version', () => {
  const at = '2026-12-01T10:00:00.000Z';

  const found = counts(tallied(tally.addCodexLine, [codexAnswer(at)]).rows());

  assert.deepEqual(found[` ${TOKEN_COUNT_PRESENCE}`], [1, 0]);
});

test('an Antigravity transcript counts entry times and planner models, with no version to compare by', async () => {
  const fixture = makeCorpus();
  fixture.antigravity(uuid(1), [
    ...stamps('2026-11-26', 60).map((at, i) => ({ step_index: i, type: 'PLANNER_RESPONSE', created_at: at, model: 'gemini-test' })),
    ...Array.from({ length: 60 }, (_, i) => ({ step_index: 60 + i, type: 'PLANNER_RESPONSE' })),
    { step_index: 120, type: 'USER_INPUT', created_at: '2026-11-26T11:00:00.000Z' },
  ]);

  const report = await fixture.report();

  assert.deepEqual(
    ['transcript.created_at', 'planner.model'].map(id => {
      const entry = yieldOf(report, 'antigravity', id);
      return [entry.status, entry.rate, entry.opportunities];
    }),
    [['unversioned', 61 / 121, 121], ['unversioned', 0.5, 120]],
  );
  assert.deepEqual(dropped(report), []);
});

test('a Claude version whose turns stop carrying usage raises a finding; one that only adds keys does not', async () => {
  const before = stamps('2026-10-23', 60).map(at => claudeTurn('2.1.300', at));
  const lossy = makeCorpus();
  lossy.claude(uuid(1), before);
  lossy.claude(uuid(2), stamps('2026-12-16', 60).map(at => claudeTurn('2.1.349', at, {}, null)));
  lossy.claude(uuid(3), stamps('2026-12-18', 60).map(at => claudeTurn('2.1.350', at, {}, null)));

  const report = await lossy.report();

  const usage = yieldOf(report, 'claude', 'assistant.usage');
  assert.deepEqual(
    [usage.status, usage.rate, usage.baseline_rate, usage.opportunities, usage.dropped_since_version, usage.dropped_since_at],
    ['dropped', 0, 1, 60, '2.1.349', '2026-12-16T10:00:00.000Z'],
  );
  assert.deepEqual(findings.harnessDriftFindings(report), [{
    harness: 'claude', signal: 'yield_drop', yield: 'assistant.usage', label: 'assistant turns that carry token usage',
    first_seen_version: '2.1.349', first_seen_at: '2026-12-16T10:00:00.000Z', rate: 0, baseline_rate: 1, opportunities: 60,
  }]);
  const claude = report.harnesses[0];
  assert.deepEqual(claude.versions.map(entry => [entry.version, entry.records]), [['2.1.300', 60], ['2.1.349', 60], ['2.1.350', 60]]);
  assert.deepEqual(claude.record_kinds.map(entry => entry.kind), ['assistant']);

  db.exec('DELETE FROM harness_observations; DELETE FROM harness_observation_sources;');
  const additive = makeCorpus();
  additive.claude(uuid(1), before);
  additive.claude(uuid(2), stamps('2026-12-16', 60).map(at => claudeTurn('2.1.349', at, { newTopLevelKey: { nested: true }, anotherNewKey: 1 })));

  const clean = await additive.report();

  assert.equal(yieldOf(clean, 'claude', 'assistant.usage').status, 'ok');
  assert.deepEqual(dropped(clean), []);
});

test('a Codex version whose token counts stop carrying totals raises a finding; one that only adds keys does not', async () => {
  const rollout = (version: string, day: string, info: unknown, extra: Record<string, unknown> = {}) => [
    { type: 'session_meta', timestamp: `${day}T09:59:59.000Z`, payload: { id: version, cli_version: version, cwd: '/work' } },
    ...stamps(day, 60).map(at => ({ type: 'event_msg', timestamp: at, payload: { type: 'token_count', info, ...extra } })),
  ];
  const totals = { total_token_usage: { input_tokens: 9 }, last_token_usage: { input_tokens: 9 } };
  const lossy = makeCorpus();
  lossy.codex(uuid(1), rollout('0.180.0', '2026-12-01', totals));
  lossy.codex(uuid(2), rollout('0.181.0', '2026-12-08', { usage: { input: 9 } }));

  assert.deepEqual(dropped(await lossy.report()), ['codex token_count.usage since 0.181.0']);

  db.exec('DELETE FROM harness_observations; DELETE FROM harness_observation_sources;');
  const additive = makeCorpus();
  additive.codex(uuid(1), rollout('0.180.0', '2026-12-01', totals));
  additive.codex(uuid(2), rollout('0.181.0', '2026-12-08', { ...totals, new_rate_limit_block: {} }, { new_payload_key: true }));

  assert.deepEqual(dropped(await additive.report()), []);
});

test('a renamed usage record kind is flagged by how few rollouts still hold it', async () => {
  const fixture = makeCorpus();
  for (let i = 0; i < 40; i++) {
    const renamed = i >= 20;
    const day = renamed ? '2026-12-08' : '2026-12-01';
    fixture.codex(uuid(i), [
      { type: 'session_meta', timestamp: `${day}T10:00:00.000Z`, payload: { id: uuid(i), cli_version: renamed ? '0.181.0' : '0.180.0', cwd: '/work' } },
      codexAnswer(`${day}T10:00:00.000Z`),
      ...['01', '02', '03'].map(second => (
        { type: 'event_msg', timestamp: `${day}T10:00:${second}.000Z`, payload: { type: renamed ? 'token_usage' : 'token_count', info: { total_token_usage: { input_tokens: 9 } } } }
      )),
    ]);
  }

  const report = await fixture.report();

  const presence = yieldOf(report, 'codex', 'presence.event_msg/token_count');
  assert.deepEqual([presence.status, presence.rate, presence.baseline_rate, presence.opportunities, presence.dropped_since_version], ['dropped', 0, 1, 20, '0.181.0']);
  assert.equal(yieldOf(report, 'codex', 'presence.session_meta').status, 'ok');
  assert.deepEqual(dropped(report), ['codex presence.event_msg/token_count since 0.181.0']);
});

test('a version whose rollouts are mostly stubs or reviews is not flagged, and one whose answers lose their token counts still is', async () => {
  const fixture = makeCorpus();
  let n = 0;
  const rollout = (version: string, day: string, lines: (at: string) => unknown[]) => {
    const at = `${day}T10:00:00.000Z`;
    fixture.codex(uuid(n), [codexHeader(version, uuid(n), at), ...lines(at)]);
    n++;
  };
  for (let i = 0; i < 20; i++) rollout('0.180.0', '2026-12-01', codexTurn);
  for (let i = 0; i < 20; i++) rollout('0.181.0', '2026-12-08', codexTurn);
  for (let i = 0; i < 80; i++) rollout('0.181.0', '2026-12-08', codexStub);
  for (let i = 0; i < 20; i++) rollout('0.182.0', '2026-12-15', codexTurn);
  for (let i = 0; i < 60; i++) rollout('0.182.0', '2026-12-15', codexReview);

  const mixed = await fixture.report();

  for (const id of [TOKEN_COUNT_PRESENCE, TURN_CONTEXT_PRESENCE]) {
    const presence = yieldOf(mixed, 'codex', id);
    assert.deepEqual([presence.status, presence.rate, presence.opportunities], ['ok', 1, 20], id);
    assert.deepEqual(presence.pools.map(pool => [pool.from_version, pool.opportunities, pool.rate]), [['0.180.0', 20, 1], ['0.181.0', 20, 1], ['0.182.0', 20, 1]], id);
  }
  assert.deepEqual(dropped(mixed), []);

  for (let i = 0; i < 20; i++) rollout('0.183.0', '2026-12-22', at => [{ type: 'turn_context', timestamp: at, payload: { model: 'gpt-test' } }, codexAnswer(at)]);

  assert.deepEqual(dropped(await fixture.report()), ['codex presence.event_msg/token_count since 0.183.0']);
});

test('a workflow run journal under a Claude session is not tallied as a transcript', async () => {
  const fixture = makeCorpus();
  fixture.claude(uuid(1), stamps('2026-12-01', 3).map(at => claudeTurn('2.1.300', at)));
  fixture.claudeFile(path.join(uuid(1), 'subagents', 'agent-a1.jsonl'), stamps('2026-12-01', 2).map(at => claudeTurn('2.1.300', at)));
  fixture.claudeFile(path.join(uuid(1), 'subagents', 'workflows', 'wf_1', 'journal.jsonl'), [{ type: 'launched' }]);

  const claude = (await fixture.report()).harnesses.find(entry => entry.harness === 'claude');

  assert.deepEqual([claude?.sources, claude?.unknown_kinds], [2, []]);
});

test('counts stored for a workflow run journal are dropped at the next sweep; a deleted transcript keeps its counts', async () => {
  const fixture = makeCorpus();
  fixture.claude(uuid(1), stamps('2026-12-01', 3).map(at => claudeTurn('2.1.300', at)));
  const projects = path.join(dir, `corpus-${corpus - 1}`, 'claude', 'projects', 'p');
  const stored = (key: string, kind: string) => store.replaceSourceObservations(
    db,
    { key, harness: 'claude', fingerprint: 'earlier', tallyVersion: 2, talliedAt: '2026-12-01T00:00:00.000Z' },
    [{ harnessVersion: '2.1.300', kind, count: 1, firstAt: null, lastAt: null }],
  );
  stored(path.join(projects, uuid(1), 'subagents', 'workflows', 'wf_1', 'journal.jsonl'), 'launched');
  stored(path.join(projects, `${uuid(2)}.jsonl`), 'kind_of_a_deleted_transcript');
  const claudeOf = (report: StoreModule.HarnessDriftReport) => report.harnesses.find(entry => entry.harness === 'claude');
  assert.deepEqual(claudeOf(store.readHarnessDrift(db))?.unknown_kinds, ['kind_of_a_deleted_transcript', 'launched']);
  const stamp = store.harnessObservationStamp(db);

  const claude = claudeOf(await fixture.report());

  assert.deepEqual([claude?.sources, claude?.unknown_kinds], [2, ['kind_of_a_deleted_transcript']]);
  assert.equal(db.prepare("SELECT COUNT(*) FROM harness_observations WHERE kind = 'launched'").pluck().get(), 0);
  assert.notEqual(store.harnessObservationStamp(db), stamp);
});

test('a renamed type key is flagged by the share of lines that name no type', async () => {
  const fixture = makeCorpus();
  fixture.claude(uuid(1), stamps('2026-10-23', 60).map(at => claudeTurn('2.1.300', at)));
  fixture.claude(uuid(2), stamps('2026-12-16', 60).map(at => ({ ...claudeTurn('2.1.349', at), type: undefined, kind: 'assistant' })));

  const report = await fixture.report();

  const typed = yieldOf(report, 'claude', 'typed');
  assert.deepEqual([typed.status, typed.rate, typed.baseline_rate, typed.dropped_since_version], ['dropped', 0, 1, '2.1.349']);
  assert.deepEqual(dropped(report), ['claude typed since 2.1.349']);
});

test('three past incidents are each flagged: no cache-write split, a reshaped spawn result, a time that stopped arriving', async () => {
  const cacheWrite = (version: string, at: string, split: boolean) => claudeTurn(version, at, {}, {
    input_tokens: 3, output_tokens: 5, cache_creation_input_tokens: 100, ...(split ? { cache_creation: { ephemeral_5m_input_tokens: 100 } } : {}),
  });
  const spawn = (version: string, at: string, i: number, toolUseResult: unknown) => [
    { type: 'assistant', version, timestamp: at, cwd: '/work', message: { id: `m${i}`, model: 'claude-test', usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'tool_use', id: `t${i}`, name: 'Agent' }] } },
    { type: 'user', version, timestamp: at, cwd: '/work', toolUseResult, message: { content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: 'done' }] } },
  ];
  const fixture = makeCorpus();
  fixture.claude(uuid(1), stamps('2026-10-23', 60).map(at => cacheWrite('2.1.300', at, true)));
  fixture.claude(uuid(2), stamps('2026-12-16', 60).map(at => cacheWrite('2.1.349', at, false)));
  fixture.claude(uuid(3), stamps('2026-10-24', 60).flatMap((at, i) => spawn('2.1.300', at, i, { agentId: `agent${i}` })));
  fixture.claude(uuid(4), stamps('2026-12-17', 60).flatMap((at, i) => spawn('2.1.349', at, i, { agent: { id: `agent${i}` } })));
  const turn = (version: string, at: string | undefined) => [
    { type: 'session_meta', timestamp: at, payload: { id: version, cli_version: version, cwd: '/work' } },
    ...Array.from({ length: 60 }, () => ({ type: 'turn_context', timestamp: at, payload: { model: 'gpt-test' } })),
  ];
  fixture.codex(uuid(5), turn('0.180.0', '2026-12-01T10:00:00.000Z'));
  fixture.codex(uuid(6), turn('0.181.0', undefined));

  assert.deepEqual(dropped(await fixture.report()), [
    'claude cache_write.split since 2.1.349',
    'claude spawn.child since 2.1.349',
    'codex record.timestamp since 0.181.0',
  ]);
});

test('a version first seen later sorts as newer in the list of findings, and unknown kinds keep their place', async () => {
  const fixture = makeCorpus();
  fixture.claude(uuid(1), stamps('2026-10-23', 60).map(at => claudeTurn('2.1.300', at)));
  fixture.claude(uuid(2), [
    ...stamps('2026-12-16', 60).map(at => claudeTurn('2.1.349', at, {}, null)),
    { type: 'brand-new-record', version: '2.1.349', timestamp: '2026-12-20T00:00:00.000Z' },
  ]);

  const open = findings.harnessDriftFindings(await fixture.report());

  assert.deepEqual(open.map(finding => [finding.signal, finding.first_seen_at]), [
    ['unknown_record_kind', '2026-12-20T00:00:00.000Z'], ['yield_drop', '2026-12-16T10:00:00.000Z'],
  ]);
});

test('a kind several versions first show at the same instant is credited to the oldest version that is named', () => {
  const at = '2026-12-01T10:00:00.000Z';
  const stamp = (key: string, version: string) => store.replaceSourceObservations(db, {
    key, harness: 'codex', fingerprint: 'f', tallyVersion: 2, talliedAt: at,
  }, [{ kind: 'response_item/brand_new_item', harnessVersion: version, count: 1, firstAt: at, lastAt: at }]);
  stamp('copied-into-newer', '0.181.0');
  stamp('original', '0.180.0');
  stamp('copied-into-newest', '0.182.0');
  stamp('no-header', '');

  const report = store.readHarnessDrift(db);

  assert.equal(report.harnesses[0].record_kinds[0].first_seen_version, '0.180.0');
});

test('versions are compared in the order of their numbers, not of the oldest record each holds', async () => {
  const rollout = (version: string, day: string, info: unknown) => [
    { type: 'session_meta', timestamp: `${day}T09:59:59.000Z`, payload: { id: version, cli_version: version, cwd: '/work' } },
    ...stamps(day, 60).map(at => ({ type: 'event_msg', timestamp: at, payload: { type: 'token_count', info } })),
  ];
  const fixture = makeCorpus();
  fixture.codex(uuid(1), rollout('0.180.0', '2026-12-05', { total_token_usage: { input_tokens: 9 } }));
  fixture.codex(uuid(2), rollout('0.181.0', '2026-12-01', { usage: { input: 9 } }));

  assert.deepEqual(dropped(await fixture.report()), ['codex token_count.usage since 0.181.0']);
});

test('the report lists a yield\'s twelve most recent pools', async () => {
  const fixture = makeCorpus();
  for (let i = 0; i < 14; i++) {
    fixture.claude(uuid(i), stamps(`2026-11-${String(i + 1).padStart(2, '0')}`, 60).map(at => claudeTurn(`2.1.${300 + i}`, at)));
  }

  const usage = yieldOf(await fixture.report(), 'claude', 'assistant.usage');

  assert.deepEqual(usage.pools.map(pool => pool.from_version), Array.from({ length: 12 }, (_, i) => `2.1.${302 + i}`));
  assert.equal(usage.status, 'ok');
});

test('a store tallied before yields were counted, or before they were counted this way, is tallied again', async () => {
  for (const earlier of [1, 2]) {
    db.exec('DELETE FROM harness_observations; DELETE FROM harness_observation_sources;');
    const fixture = makeCorpus();
    fixture.claude(uuid(1), stamps('2026-10-23', 3).map(at => claudeTurn('2.1.300', at)));
    const discover = () => sources.discoverDriftSources({ claudeDir: path.join(dir, `corpus-${corpus - 1}`, 'claude'), codexHome: path.join(dir, 'none'), antigravityDir: path.join(dir, 'none'), excludePatterns: [] });
    const old = await sweep.runObservationSweep(db, discover(), { tallyVersion: earlier });
    assert.deepEqual([old.tallied, old.unchanged], [1, 0]);

    const current = await sweep.runObservationSweep(db, discover());

    assert.deepEqual([current.tallied, current.unchanged], [1, 0], `tally version ${earlier}`);
  }
});

test('a Codex spawn that reports failure is left out of the child yield, like a failed Claude spawn', () => {
  const v = '0.180.0';
  const spawn = (id: string) => ({ type: 'response_item', payload: { type: 'function_call', name: 'spawn_agent', call_id: id } });
  const output = (id: string, extra: Record<string, unknown>) => ({ type: 'response_item', payload: { type: 'function_call_output', call_id: id, ...extra } });
  const source = tallied(tally.addCodexLine, [
    { type: 'session_meta', payload: { id: 'own', cli_version: v } },
    spawn('ok'), output('ok', { output: '{"task_name":"/root/research"}' }),
    spawn('refused'), output('refused', { output: 'agent limit reached', success: false }),
    spawn('errored'), output('errored', { output: [{ type: 'text', text: 'collab spawn failed' }], is_error: true }),
    spawn('reshaped'), output('reshaped', { output: '{"agent":{"path":"/root/research"}}' }),
  ]);

  assert.deepEqual(counts(source.rows())[`${v} spawn.child`], [2, 1]);
  assert.deepEqual(counts(source.rows())[`${v} tool_call.output`], [4, 4]);
});

test('the log says what to do for each kind of finding, and never sends a falling share to the record catalog', () => {
  const unknownKind: FindingsModule.HarnessDriftFinding = {
    harness: 'claude', signal: 'unknown_record_kind', record_kind: 'brand-new-record', first_seen_version: '2.1.349', first_seen_at: null, records: 2, sources: 1,
  };
  const drop: FindingsModule.HarnessDriftFinding = {
    harness: 'codex', signal: 'yield_drop', yield: 'token_count.usage', label: 'token counts that carry totals',
    first_seen_version: '0.181.0', first_seen_at: null, rate: 0.124, baseline_rate: 0.998, opportunities: 640,
  };

  assert.deepEqual(findings.findingLogLines([]), []);
  const [kinds, shares, ...rest] = findings.findingLogLines([drop, unknownKind]);
  assert.deepEqual(rest, []);
  assert.match(kinds, /record kinds no parser knows: claude brand-new-record\./);
  assert.match(kinds, /src\/parser\/record-types\.ts/);
  assert.match(shares, /codex token counts that carry totals \(12%, was 100%, since 0\.181\.0\)/);
  assert.match(shares, /src\/drift\/yields\.ts/);
  assert.doesNotMatch(shares, /record-types/);
  for (const line of [kinds, shares]) assert.match(line, /`amon drift report` shows/);
  assert.match(shares, /accept the fall in src\/drift\/dispositions\.ts/);
  assert.deepEqual(findings.findingLogLines([drop]).length, 1);

  assert.equal(findings.findingKey(drop), findings.findingKey({ ...drop, rate: 0.05, opportunities: 900 }));
  assert.notEqual(findings.findingKey(drop), findings.findingKey({ ...drop, first_seen_version: '0.182.0' }));
  assert.notEqual(findings.findingKey(unknownKind), findings.findingKey({ ...unknownKind, harness: 'codex' }));
});
