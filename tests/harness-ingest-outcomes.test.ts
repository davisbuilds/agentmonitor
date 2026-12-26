import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, beforeEach } from 'node:test';
import BetterSqlite3, { type Database } from 'better-sqlite3';
import type * as OutcomesModule from '../src/drift/ingest-outcomes.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-ingest-outcomes-'));
const dbPath = path.join(dir, 'test.db');
process.env.AGENTMONITOR_DB_PATH = dbPath;

let db: Database;
let closeDb: (() => void) | undefined;
let outcomes: typeof OutcomesModule;

const NOW = Date.UTC(2026, 11, 25, 12);
const DAY = 24 * 60 * 60_000;
type Entry = OutcomesModule.IngestOutcomeEntry;

const REVISION = 'rev-a';
function record(entries: Entry[], nowMs = NOW, into: Database = db, revision = REVISION): void {
  const batch = new outcomes.IngestOutcomeBatch();
  for (const entry of entries) batch.add(entry);
  outcomes.recordIngestOutcomes(into, batch, revision, nowMs);
}
const stored = (into: Database = db) => into.prepare(`
  SELECT day, harness, harness_version AS version, channel, name, outcome, count
  FROM harness_ingest_outcomes ORDER BY day, harness, harness_version, channel, name, outcome
`).all() as Array<{ day: string; harness: string; version: string; channel: string; name: string; outcome: string; count: number }>;
const log = (name: string | undefined, outcome: OutcomesModule.IngestOutcome, count = 1, version = '0.179.0'): Entry => ({
  agentType: 'codex', version, channel: 'otel_log', name, outcome, count,
});

before(async () => {
  const connection = await import('../src/db/connection.js');
  closeDb = connection.closeDb;
  const { initSchema } = await import('../src/db/schema.js');
  outcomes = await import('../src/drift/ingest-outcomes.js');
  db = connection.getDb();
  initSchema();
  assert.equal(fs.realpathSync(db.name), fs.realpathSync(dbPath));
});

beforeEach(() => {
  assert.equal(fs.realpathSync(db.name), fs.realpathSync(dbPath));
  outcomes.flushIngestOutcomes(NOW, db);
  db.exec('DELETE FROM harness_ingest_outcomes');
});

after(() => {
  closeDb?.();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a request\'s outcomes are stored by day, harness, version, channel, name and outcome, and add up across requests', () => {
  record([log('codex.tool_result', 'mapped', 2), log('codex.startup_phase', 'unmapped'), log('codex.tool_result', 'mapped')]);
  record([log('codex.startup_phase', 'unmapped', 3), { agentType: 'claude_code', version: '2.1.350', channel: 'otel_metric', name: 'claude_code.token.usage', outcome: 'mapped' }]);
  record([log('codex.startup_phase', 'unmapped')], NOW + DAY);

  assert.deepEqual(stored(), [
    { day: '2026-12-25', harness: 'claude', version: '2.1.350', channel: 'otel_metric', name: 'claude_code.token.usage', outcome: 'mapped', count: 1 },
    { day: '2026-12-25', harness: 'codex', version: '0.179.0', channel: 'otel_log', name: 'codex.startup_phase', outcome: 'unmapped', count: 4 },
    { day: '2026-12-25', harness: 'codex', version: '0.179.0', channel: 'otel_log', name: 'codex.tool_result', outcome: 'mapped', count: 3 },
    { day: '2026-12-26', harness: 'codex', version: '0.179.0', channel: 'otel_log', name: 'codex.startup_phase', outcome: 'unmapped', count: 1 },
  ]);
});

test('only a name that reads as a name is stored: anything else is counted as other, and a missing one as unnamed', () => {
  record([
    log('user@example.com said hello', 'unmapped'),
    log('codex.' + 'x'.repeat(96), 'unmapped'),
    log('/Users/someone/project', 'unmapped'),
    log(undefined, 'unmapped'),
    log('', 'unmapped'),
    log('codex.sse_event', 'skipped', 7),
    log('codex.websocket_event', 'skipped', 2),
    log('gen_ai.client.token.usage:cacheRead5m', 'untyped'),
  ]);

  assert.deepEqual(stored().map(row => [row.name, row.outcome, row.count]), [
    ['', 'skipped', 9],
    ['(other)', 'unmapped', 3],
    ['(unnamed)', 'unmapped', 2],
    ['gen_ai.client.token.usage:cacheRead5m', 'untyped', 1],
  ]);
});

test('a version that does not read as one is stored as no version, and a sender no harness matches as other', () => {
  record([
    log('codex.tool_result', 'mapped', 1, '0.179.0 (build for someone@example.com)'),
    { agentType: 'codex', channel: 'event_post', name: 'tool_use', outcome: 'mapped' },
    { agentType: 'my-internal-agent', version: '1.0', channel: 'event_post', name: 'tool_use', outcome: 'mapped' },
    { agentType: undefined, channel: 'event_post', name: 'agent_type', outcome: 'refused' },
    { agentType: 'antigravity', channel: 'event_post', name: 'tool_use', outcome: 'mapped' },
  ]);

  assert.deepEqual(stored().map(row => [row.harness, row.version, row.channel, row.name, row.outcome]), [
    ['antigravity', '', 'event_post', 'tool_use', 'mapped'],
    ['codex', '', 'event_post', 'tool_use', 'mapped'],
    ['codex', '', 'otel_log', 'codex.tool_result', 'mapped'],
    ['other', '', 'event_post', 'agent_type', 'refused'],
    ['other', '1.0', 'event_post', '(other)', 'mapped'],
  ]);
});

test('a name, version or count that is not what it should be is stored safely and never blocks the write', () => {
  const odd = (name: unknown, version: unknown, count?: unknown) => ({ agentType: 'codex', channel: 'otel_log', outcome: 'unmapped', name, version, count }) as unknown as Entry;
  record([odd(null, null), odd(true, true), odd(42, 7), odd({ a: 1 }, ['0.1.0']), odd('codex.kept', '0.179.0', Number.NaN), odd('codex.kept', '0.179.0', 1.5), odd('codex.kept', '0.179.0', -3), odd('codex.kept', '0.179.0', 2)]);

  assert.deepEqual(stored().map(row => [row.version, row.name, row.count]), [
    ['', '(other)', 3], ['', '(unnamed)', 1], ['0.179.0', 'codex.kept', 2],
  ]);
});

test('a harness adds at most 512 names to a channel in a day, also across a restart; the rest are counted as other', () => {
  record(Array.from({ length: 506 }, (_, index) => log(`codex.metric_${index}`, 'unmapped')));
  record([log(undefined, 'unmapped'), log('codex.sse_event', 'skipped')]);

  const restarted = new BetterSqlite3(dbPath);
  try {
    record(Array.from({ length: 10 }, (_, index) => log(`codex.late_${index}`, 'unmapped', 2)), NOW, restarted);
    record([log('codex.metric_3', 'unmapped', 5), log('codex.late_9', 'mapped')], NOW, restarted);
    record([{ agentType: 'codex', version: '0.179.0', channel: 'otel_metric', name: 'codex.late_9', outcome: 'unmapped' }], NOW, restarted);
    record([log('codex.late_9', 'unmapped')], NOW + DAY, restarted);
    record([log(undefined, 'unmapped'), log(outcomes.PROTOBUF_NAME, 'refused')], NOW, restarted);
  } finally {
    restarted.close();
  }

  const today = stored().filter(row => row.day === '2026-12-25' && row.channel === 'otel_log');
  assert.equal(new Set(today.map(row => row.name)).size, 512 + 4);
  assert.deepEqual(today.filter(row => row.name.startsWith('(') && row.name !== '(other)').map(row => [row.name, row.count]), [['(protobuf)', 1], ['(unnamed)', 2]]);
  assert.deepEqual(today.filter(row => row.name === '(other)').map(row => [row.outcome, row.count]), [['mapped', 1], ['unmapped', 8]]);
  assert.equal(today.find(row => row.name === 'codex.late_5')?.count, 2);
  assert.equal(today.find(row => row.name === 'codex.metric_3')?.count, 6);
  assert.deepEqual(stored().filter(row => row.name === 'codex.late_9').map(row => [row.day, row.channel]), [
    ['2026-12-25', 'otel_metric'], ['2026-12-26', 'otel_log'],
  ]);
});

test('a harness adds at most 16 versions in a day; the rest are counted under no version', () => {
  record(Array.from({ length: 18 }, (_, index) => log('codex.tool_result', 'mapped', 1, `0.${100 + index}.0`)));
  record([log('codex.tool_result', 'mapped', 1, '0.101.0'), { agentType: 'claude_code', version: '2.1.1', channel: 'otel_log', name: 'claude_code.tool_result', outcome: 'mapped' }]);

  const codex = stored().filter(row => row.harness === 'codex');
  assert.equal(codex.length, 17);
  assert.deepEqual(codex.filter(row => row.version === '').map(row => row.count), [2]);
  assert.equal(codex.find(row => row.version === '0.101.0')?.count, 2);
  assert.deepEqual(stored().filter(row => row.harness === 'claude').map(row => row.version), ['2.1.1']);

  const restarted = new BetterSqlite3(dbPath);
  try {
    record([log('codex.tool_result', 'mapped', 4, '0.999.0'), log('codex.tool_result', 'mapped', 1, '0.115.0')], NOW, restarted);
  } finally {
    restarted.close();
  }
  const after = stored().filter(row => row.harness === 'codex');
  assert.equal(after.length, 17);
  assert.deepEqual(after.filter(row => row.version === '').map(row => row.count), [6]);
  assert.equal(after.find(row => row.version === '0.115.0')?.count, 2);
});

test('a name is stored up to 96 characters and no longer', () => {
  record([log('a'.repeat(96), 'unmapped'), log('b'.repeat(97), 'unmapped')]);

  assert.deepEqual(stored().map(row => row.name), ['(other)', 'a'.repeat(96)]);
});

test('counts older than 90 days are deleted when a new day is first written', () => {
  record([log('codex.old', 'unmapped')], NOW - 91 * DAY);
  record([log('codex.kept', 'unmapped')], NOW - 90 * DAY);

  record([log('codex.today', 'unmapped')]);

  assert.deepEqual(stored().map(row => row.name), ['codex.kept', 'codex.today']);
});

test('an empty batch writes nothing, and a count of zero is not a row', () => {
  record([]);
  record([log('codex.tool_result', 'mapped', 0)]);

  assert.deepEqual(stored(), []);
});

const KNOWN: OutcomesModule.IngestCatalogs = {
  codex: {
    reviewed: '2026-12-25',
    entries: [
      { channel: 'otel_log', outcome: 'unmapped', names: ['codex.startup_phase', 'codex.turn_ttft'], note: 'A timing.' },
      { channel: 'otel_metric', outcome: 'unmapped', prefix: 'codex.internal.', note: 'Internal counters.' },
      { channel: 'otel_log', outcome: 'unmapped', names: ['(unnamed):codex_otel::auth_storage'], note: 'A warning.' },
    ],
  },
};
const discards = (nowMs = NOW, revision = REVISION) => outcomes.readIngestDiscards(db, KNOWN, nowMs, revision);
const names = (report: OutcomesModule.HarnessDiscards[]) => report.flatMap(entry => entry.discards.map(name => [entry.harness, entry.channel, name.name, name.outcome, name.material]));

test('a dropped name is material when it is not known, at least 50 records carry it and they are at least 5% of what was not skipped', () => {
  record([
    log('codex.tool_result', 'mapped', 700), log('codex.sse_event', 'skipped', 5000),
    log('codex.tool_outcome', 'unmapped', 50),
    log('codex.startup_phase', 'unmapped', 200),
    log('codex.rare', 'unmapped', 49),
    log('codex.api_request', 'no_session', 1),
  ]);

  const [report] = discards();

  assert.deepEqual([report.harness, report.channel, report.window_days, report.records, report.mapped, report.skipped, report.discarded, report.unlisted_discards], [
    'codex', 'otel_log', 14, 6000, 700, 5000, 300, 0,
  ]);
  assert.equal(report.known_discarded, 200);
  assert.deepEqual(report.discards, [
    { name: 'codex.tool_outcome', outcome: 'unmapped', records: 50, share: 0.05, first_seen_day: '2026-12-25', first_seen_version: '0.179.0', last_seen_day: '2026-12-25', known: false, note: null, material: true },
    { name: 'codex.rare', outcome: 'unmapped', records: 49, share: 0.049, first_seen_day: '2026-12-25', first_seen_version: '0.179.0', last_seen_day: '2026-12-25', known: false, note: null, material: false },
    { name: 'codex.api_request', outcome: 'no_session', records: 1, share: 0.001, first_seen_day: '2026-12-25', first_seen_version: '0.179.0', last_seen_day: '2026-12-25', known: false, note: null, material: false },
    { name: 'codex.startup_phase', outcome: 'unmapped', records: 200, share: 0.2, first_seen_day: '2026-12-25', first_seen_version: '0.179.0', last_seen_day: '2026-12-25', known: true, note: 'A timing.', material: false },
  ]);
});

test('a name under 5% of what was not skipped is not material, however many records carry it', () => {
  record([log('codex.tool_result', 'mapped', 2000), log('codex.tool_outcome', 'unmapped', 100)]);

  assert.deepEqual(names(discards()), [['codex', 'otel_log', 'codex.tool_outcome', 'unmapped', false]]);
  record([log('codex.tool_outcome', 'unmapped', 6)]);
  assert.deepEqual(names(discards()), [['codex', 'otel_log', 'codex.tool_outcome', 'unmapped', true]]);
});

test('each dropped outcome can be material, a known entry covers only its own outcome and channel, and mapped names never are', () => {
  record([
    log('codex.api_request', 'no_session', 60), log('codex.startup_phase', 'no_session', 60), log('codex.tool_result', 'mapped', 400),
    { agentType: 'codex', version: '0.179.0', channel: 'otel_metric', name: 'codex.startup_phase', outcome: 'unmapped', count: 60 },
    { agentType: 'codex', version: '0.179.0', channel: 'otel_metric', name: 'codex.internal.sqlite.init', outcome: 'unmapped', count: 600 },
    { agentType: 'codex', version: '0.179.0', channel: 'otel_metric', name: 'codex.internal.sqlite.init', outcome: 'no_session', count: 60 },
    { agentType: 'codex', version: '0.179.0', channel: 'otel_metric', name: 'app.codex.internal.count', outcome: 'unmapped', count: 60 },
    { agentType: 'codex', version: '0.179.0', channel: 'otel_metric', name: 'codex.internal.retry:histogram', outcome: 'unmapped', count: 60 },
    { agentType: 'codex', version: '0.179.0', channel: 'otel_metric', name: 'gen_ai.client.token.usage:reasoning', outcome: 'untyped', count: 60 },
  ]);

  assert.deepEqual(names(discards()), [
    ['codex', 'otel_log', 'codex.api_request', 'no_session', true],
    ['codex', 'otel_log', 'codex.startup_phase', 'no_session', true],
    ['codex', 'otel_metric', 'app.codex.internal.count', 'unmapped', true],
    ['codex', 'otel_metric', 'codex.internal.sqlite.init', 'no_session', true],
    ['codex', 'otel_metric', 'codex.startup_phase', 'unmapped', true],
    ['codex', 'otel_metric', 'gen_ai.client.token.usage:reasoning', 'untyped', true],
    ['codex', 'otel_metric', 'codex.internal.sqlite.init', 'unmapped', false],
    ['codex', 'otel_metric', 'codex.internal.retry:histogram', 'unmapped', false],
  ]);
});

test('a prefix covers a histogram of a name that was never stored as a counter, and not of one that was', () => {
  const metric = (name: string, outcome: OutcomesModule.IngestOutcome, count: number): Entry => ({ agentType: 'codex', version: '0.179.0', channel: 'otel_metric', name, outcome, count });
  record([metric('codex.internal.retry', 'mapped', 5)], NOW - 40 * DAY, db, 'an-earlier-build');
  record([
    metric('codex.internal.retry:histogram', 'unmapped', 60), metric('codex.internal.request.error.duration:histogram', 'unmapped', 60),
    metric('codex.internal.retry:other_form', 'unmapped', 60), metric('codex.internal.count', 'mapped', 300),
    metric('codex.internal.request.error.duration', 'no_session', 3), log('codex.internal.request.error.duration', 'mapped', 300),
  ]);

  assert.deepEqual(names(discards()).filter(entry => entry[1] === 'otel_metric'), [
    ['codex', 'otel_metric', 'codex.internal.retry:histogram', 'unmapped', true],
    ['codex', 'otel_metric', 'codex.internal.retry:other_form', 'unmapped', true],
    ['codex', 'otel_metric', 'codex.internal.request.error.duration', 'no_session', false],
    ['codex', 'otel_metric', 'codex.internal.request.error.duration:histogram', 'unmapped', false],
  ]);
  assert.deepEqual(discards().flatMap(group => group.discards.filter(entry => entry.name.endsWith(':histogram')).map(entry => [entry.name, entry.known])), [
    ['codex.internal.retry:histogram', false], ['codex.internal.request.error.duration:histogram', true],
  ]);
});

test('a record with no name is counted under the event name field only when that reads as a name', () => {
  const unnamed = (nameField: string | undefined, name?: string): Entry => ({ agentType: 'codex', channel: 'otel_log', name, nameField, outcome: 'unmapped' });
  record([
    unnamed('codex.moved_here'), unnamed('event core/src/auth_storage.rs:214'), unnamed('event core/src/client.rs:88'), unnamed(undefined),
    unnamed('codex.ignored', 'codex.named'), unnamed(7 as unknown as string),
  ]);

  assert.deepEqual(stored().map(row => [row.name, row.count]), [['(unnamed)', 4], ['codex.moved_here', 1], ['codex.named', 1]]);
});

test('a name just under 5% of its channel is not material however many records carry it', () => {
  record([log('codex.tool_result', 'mapped', 970), log('codex.tool_outcome', 'unmapped', 50)]);
  assert.deepEqual(names(discards()), [['codex', 'otel_log', 'codex.tool_outcome', 'unmapped', false]]);

  record([log('codex.tool_outcome', 'unmapped', 2)]);
  assert.deepEqual(names(discards()), [['codex', 'otel_log', 'codex.tool_outcome', 'unmapped', true]]);
});

test('a refused name is material on its count alone, since a working sender is never refused', () => {
  record([
    { agentType: 'claude_code', channel: 'event_post', name: 'tool_use', outcome: 'mapped', count: 100_000 },
    { agentType: 'claude_code', channel: 'event_post', name: 'tool_use:tokens_in', outcome: 'refused', count: 50 },
    { agentType: 'claude_code', channel: 'event_post', name: 'session_end:duration_ms', outcome: 'refused', count: 49 },
  ]);

  assert.deepEqual(names(discards()), [
    ['claude', 'event_post', 'tool_use:tokens_in', 'refused', true],
    ['claude', 'event_post', 'session_end:duration_ms', 'refused', false],
  ]);
});

test('a refused name stays a finding only while it is still being refused: today or yesterday', () => {
  const refused = (count: number): Entry => ({ agentType: 'claude_code', channel: 'event_post', name: 'tool_use:tokens_in', outcome: 'refused', count });
  record([refused(60)], NOW - 2 * DAY);
  assert.deepEqual(names(discards()), [['claude', 'event_post', 'tool_use:tokens_in', 'refused', false]]);
  assert.equal(discards()[0].discards[0].last_seen_day, '2026-12-23');

  record([refused(1)], NOW - DAY);
  assert.deepEqual(names(discards()), [['claude', 'event_post', 'tool_use:tokens_in', 'refused', true]]);
  assert.deepEqual([discards()[0].discards[0].first_seen_day, discards()[0].discards[0].last_seen_day], ['2026-12-23', '2026-12-24']);
  assert.deepEqual(names(discards(NOW + DAY)), [['claude', 'event_post', 'tool_use:tokens_in', 'refused', false]]);

  record([log('codex.tool_outcome', 'unmapped', 60)], NOW - 9 * DAY);
  assert.deepEqual(names(discards()).filter(row => row[0] === 'codex'), [['codex', 'otel_log', 'codex.tool_outcome', 'unmapped', true]]);
});

test('a record with no name is counted under the component that sent it, so one component can be known and another raised', () => {
  const from = (scope: unknown, count: number, extra: Partial<Entry> = {}): Entry => ({ agentType: 'codex', channel: 'otel_log', scope: scope as string, outcome: 'unmapped', count, ...extra });
  record([
    from('codex_otel::auth_storage', 60), from('codex_otel.log_only', 60), from(undefined, 2), from('a scope/with a path', 3), from(7, 1), from('x'.repeat(81), 1), from('y'.repeat(80), 6),
    from('codex_otel::auth_storage', 4, { nameField: 'codex.moved_here' }), from('codex_otel::auth_storage', 5, { name: 'codex.named' }),
    { agentType: 'some-other-app', channel: 'otel_log', scope: 'their.scope', outcome: 'unmapped', count: 9 },
  ]);

  assert.deepEqual(stored().map(row => [row.harness, row.name, row.count]), [
    ['codex', '(unnamed)', 7], ['codex', '(unnamed):codex_otel.log_only', 60], ['codex', '(unnamed):codex_otel::auth_storage', 60],
    ['codex', `(unnamed):${'y'.repeat(80)}`, 6],
    ['codex', 'codex.moved_here', 4], ['codex', 'codex.named', 5], ['other', '(other)', 9],
  ]);
  assert.deepEqual(names(discards()).filter(entry => entry[4]), [['codex', 'otel_log', '(unnamed):codex_otel.log_only', 'unmapped', true]]);
  assert.deepEqual(discards()[0].discards.filter(entry => entry.known).map(entry => entry.name), ['(unnamed):codex_otel::auth_storage']);
});

test('a sender no harness matches raises only what was refused, and names that could not be stored are raised for a harness', () => {
  record([
    { agentType: 'some-other-app', channel: 'otel_log', name: 'app.request', outcome: 'unmapped', count: 5000 },
    { agentType: undefined, channel: 'otel_log', name: outcomes.PROTOBUF_NAME, outcome: 'refused', count: 80 },
    { agentType: undefined, channel: 'event_post', name: 'agent_type', outcome: 'refused', count: 80 },
    { agentType: 'some-other-app', channel: 'otel_log', name: 'jane.doe', outcome: 'refused', count: 80 },
    log('not a name', 'unmapped', 900), log('codex.tool_result', 'mapped', 100),
  ]);

  assert.deepEqual(names(discards()), [
    ['codex', 'otel_log', '(other)', 'unmapped', true],
    ['other', 'event_post', 'agent_type', 'refused', true],
    ['other', 'otel_log', '(other)', 'refused', true],
    ['other', 'otel_log', '(protobuf)', 'refused', true],
    ['other', 'otel_log', '(other)', 'unmapped', false],
  ]);
  assert.deepEqual(stored().filter(row => row.harness === 'other').map(row => row.name).sort(), ['(other)', '(other)', '(protobuf)', 'agent_type']);
});

test('counts made under another mapping are not judged, so a finding closes when the build that maps its name starts', () => {
  record([log('codex.tool_outcome', 'unmapped', 400, '0.178.0'), log('codex.tool_result', 'mapped', 100)], NOW - 2 * DAY);
  assert.deepEqual(names(discards()), [['codex', 'otel_log', 'codex.tool_outcome', 'unmapped', true]]);

  record([log('codex.tool_outcome', 'mapped', 30), log('codex.new_thing', 'unmapped', 60)], NOW, db, 'rev-b');

  assert.deepEqual(names(discards(NOW, 'rev-b')), [['codex', 'otel_log', 'codex.new_thing', 'unmapped', true]]);
  assert.deepEqual(discards(NOW, 'rev-b').map(report => [report.records, report.mapped]), [[90, 30]]);
  assert.deepEqual(names(discards()), [['codex', 'otel_log', 'codex.tool_outcome', 'unmapped', true]]);
  assert.deepEqual([outcomes.countUnjudgedIngestRecords(db, NOW, 'rev-b'), outcomes.countUnjudgedIngestRecords(db, NOW, REVISION)], [500, 90]);
  assert.equal(outcomes.countUnjudgedIngestRecords(db, NOW + 13 * DAY, 'rev-b'), 0);
  assert.deepEqual(outcomes.explainDiscard(db, 'codex', 'otel_log', 'codex.tool_outcome', 'unmapped', NOW, 'rev-b').versions, []);
  assert.deepEqual(outcomes.explainDiscard(db, 'codex', 'otel_log', 'codex.new_thing', 'unmapped', NOW, 'rev-b'), {
    versions: [{ version: '0.179.0', records: 60 }],
    beside: [{ name: 'codex.tool_outcome', outcome: 'mapped', records: 30, share: 30 / 90, first_seen_day: '2026-12-25' }],
  });
});

test('a name that outlived a mapping change keeps the day it was first counted', () => {
  record([log('codex.tool_outcome', 'unmapped', 5, '0.170.0')], NOW - 40 * DAY);
  record([log('codex.tool_outcome', 'unmapped', 60)], NOW, db, 'rev-b');

  assert.deepEqual(discards(NOW, 'rev-b')[0].discards.map(name => [name.first_seen_day, name.first_seen_version, name.records]), [['2026-11-15', '0.170.0', 60]]);
});

test('the rule reads the last 14 days, and a name is dated from the first day and lowest version that carried it', () => {
  record([log('codex.tool_outcome', 'unmapped', 500, '0.170.0'), log('codex.tool_outcome', 'unmapped', 1, '0.169.0'), log('codex.tool_outcome', 'unmapped', 1, '')], NOW - 30 * DAY);
  record([log('codex.tool_result', 'mapped', 500)], NOW - 14 * DAY);
  record([log('codex.tool_outcome', 'unmapped', 30, '0.178.0'), log('codex.tool_result', 'mapped', 300)], NOW - 13 * DAY);
  record([log('codex.tool_outcome', 'unmapped', 30)]);
  record([log('codex.tool_outcome', 'unmapped', 900)], NOW + DAY);

  const [report] = discards();

  assert.deepEqual([report.records, report.mapped], [360, 300]);
  assert.deepEqual(report.discards.map(name => [name.records, name.first_seen_day, name.first_seen_version, name.material]), [
    [60, '2026-11-25', '0.169.0', true],
  ]);
});

test('every material name is listed, and beyond the first 50 the rest are only counted', () => {
  record([
    ...Array.from({ length: 60 }, (_, index) => log(`codex.small_${String(index).padStart(2, '0')}`, 'unmapped', 2)),
    log('codex.tool_outcome', 'unmapped', 80),
  ]);

  const [report] = discards();

  assert.equal(report.discards.length, 50);
  assert.equal(report.unlisted_discards, 11);
  assert.deepEqual([report.discards[0].name, report.discards[0].material, report.discards[1].name], ['codex.tool_outcome', true, 'codex.small_00']);
});

test('known names do not push an unlisted one out of the list, and their total is not cut with it', () => {
  record([
    ...Array.from({ length: 120 }, (_, index): Entry => ({ agentType: 'codex', version: '0.179.0', channel: 'otel_metric', name: `codex.internal.n${index}`, outcome: 'unmapped', count: 10 })),
    { agentType: 'codex', version: '0.179.0', channel: 'otel_metric', name: 'process.heap', outcome: 'unmapped', count: 9 },
  ]);

  const [report] = discards();

  assert.deepEqual([report.discarded, report.known_discarded, report.discards.length, report.unlisted_discards], [1209, 1200, 50, 71]);
  assert.deepEqual([report.discards[0].name, report.discards[0].known, report.discards[1].known], ['process.heap', false, true]);
});

test('a store that already holds the current schema gains the table without a version change', async () => {
  const { initSchema } = await import('../src/db/schema.js');
  const version = db.pragma('user_version', { simple: true });
  db.exec('DROP TABLE harness_ingest_outcomes');
  assert.equal(outcomes.hasIngestOutcomeTable(db), false);

  initSchema(db);

  assert.equal(outcomes.hasIngestOutcomeTable(db), true);
  assert.equal(db.pragma('user_version', { simple: true }), version);
  record([log('codex.tool_result', 'mapped')]);
  assert.equal(stored().length, 1);
});

test('a store with no outcomes table has no discards to report', () => {
  const bare = new BetterSqlite3(':memory:');
  try {
    assert.equal(outcomes.hasIngestOutcomeTable(bare), false);
    assert.deepEqual(outcomes.readIngestDiscards(bare, KNOWN, NOW, REVISION), []);
    assert.equal(outcomes.countUnjudgedIngestRecords(bare, NOW, REVISION), 0);
  } finally {
    bare.close();
  }
  assert.equal(outcomes.hasIngestOutcomeTable(db), true);
  assert.deepEqual(discards(), []);
});

test('a dropped name is explained by the versions that sent it and the names that arrive beside it', () => {
  record([log('codex.tool_result', 'mapped', 400, '0.178.0')], NOW - 20 * DAY);
  record([log('codex.tool_result', 'mapped', 40, '0.178.0'), log('codex.sse_event', 'skipped', 500, '0.178.0')], NOW - 3 * DAY);
  record([
    log('codex.tool_outcome', 'unmapped', 70, '0.180.0'), log('codex.tool_outcome', 'unmapped', 20, '0.179.0'), log('codex.tool_outcome', 'unmapped', 10, ''),
    log('codex.tool_outcome', 'no_session', 4, '0.180.0'), log('codex.user_prompt', 'mapped', 6, '0.180.0'),
    { agentType: 'codex', version: '0.180.0', channel: 'otel_metric', name: 'codex.sqlite.init.count', outcome: 'unmapped', count: 900 },
    { agentType: 'claude_code', version: '2.1.350', channel: 'otel_log', name: 'claude_code.tool_result', outcome: 'mapped', count: 900 },
  ]);

  const explained = outcomes.explainDiscard(db, 'codex', 'otel_log', 'codex.tool_outcome', 'unmapped', NOW, REVISION);

  assert.deepEqual(explained.versions, [{ version: null, records: 10 }, { version: '0.179.0', records: 20 }, { version: '0.180.0', records: 70 }]);
  assert.deepEqual(explained.beside, [
    { name: 'codex.tool_result', outcome: 'mapped', records: 40, share: 40 / 150, first_seen_day: '2026-12-05' },
    { name: 'codex.user_prompt', outcome: 'mapped', records: 6, share: 6 / 150, first_seen_day: '2026-12-25' },
    { name: 'codex.tool_outcome', outcome: 'no_session', records: 4, share: 4 / 150, first_seen_day: '2026-12-25' },
  ]);
});

test('an event post counts as its event type when taken, else as the type and the first field it failed on', () => {
  const failed = (field: string) => [{ field }, { field: 'later' }];

  assert.deepEqual([
    outcomes.eventPostOutcome({ agent_type: 'claude_code', event_type: 'tool_use' }, null),
    outcomes.eventPostOutcome({ agent_type: 'codex', event_type: 'tool_use', tokens_in: -1 }, failed('tokens_in')),
    outcomes.eventPostOutcome({ agent_type: 'codex', event_type: 'Not An Event' }, failed('event_type')),
    outcomes.eventPostOutcome({ agent_type: 'codex', event_type: 'made_up_type' }, failed('event_type')),
    outcomes.eventPostOutcome({ agent_type: 7, event_type: 'x'.repeat(40) }, failed('agent_type')),
    outcomes.eventPostOutcome({ agent_type: 'jane', event_type: 'jane_doe' }, failed('event_type')),
    outcomes.eventPostOutcome({ agent_type: 'jane', event_type: 'tool_use', tokens_in: -1 }, failed('tokens_in')),
    outcomes.eventPostOutcome({ agent_type: 'claude', event_type: 'tool_use', tokens_in: -1 }, failed('tokens_in')),
    outcomes.eventPostOutcome('not an object', failed('body')),
    outcomes.eventPostOutcome(null, failed('body')),
    outcomes.eventPostOutcome([{ agent_type: 'codex' }], failed('body')),
  ], [
    { agentType: 'claude_code', channel: 'event_post', name: 'tool_use', outcome: 'mapped' },
    { agentType: 'codex', channel: 'event_post', name: 'tool_use:tokens_in', outcome: 'refused' },
    { agentType: 'codex', channel: 'event_post', name: 'event_type', outcome: 'refused' },
    { agentType: 'codex', channel: 'event_post', name: 'made_up_type:event_type', outcome: 'refused' },
    { agentType: undefined, channel: 'event_post', name: 'agent_type', outcome: 'refused' },
    { agentType: 'jane', channel: 'event_post', name: 'event_type', outcome: 'refused' },
    { agentType: 'jane', channel: 'event_post', name: 'tokens_in', outcome: 'refused' },
    { agentType: 'claude', channel: 'event_post', name: 'tool_use:tokens_in', outcome: 'refused' },
    { agentType: undefined, channel: 'event_post', name: '(unreadable)', outcome: 'refused' },
    { agentType: undefined, channel: 'event_post', name: '(unreadable)', outcome: 'refused' },
    { agentType: undefined, channel: 'event_post', name: '(unreadable)', outcome: 'refused' },
  ]);
});

test('counts are held in memory until flushed, and are stored under the mapping the build runs', async () => {
  const { INGEST_MAPPING_REVISION } = await import('../src/drift/ingest-revision.js');

  outcomes.countIngestOutcomes([log('codex.tool_result', 'mapped', 2), log('codex.startup_phase', 'unmapped')]);
  outcomes.countIngestOutcomes([log('codex.tool_result', 'mapped')]);
  assert.deepEqual(stored(), []);

  outcomes.flushIngestOutcomes(NOW, db);
  outcomes.flushIngestOutcomes(NOW, db);

  assert.deepEqual(stored().map(row => [row.day, row.name, row.outcome, row.count]), [
    ['2026-12-25', 'codex.startup_phase', 'unmapped', 1], ['2026-12-25', 'codex.tool_result', 'mapped', 3],
  ]);
  assert.deepEqual(db.prepare('SELECT DISTINCT revision FROM harness_ingest_outcomes').pluck().all(), [INGEST_MAPPING_REVISION]);
  assert.match(INGEST_MAPPING_REVISION, /^[0-9a-f]{12}$/);
});

test('a flush that fails keeps its counts for the next one, and neither counting nor flushing throws', (t) => {
  const warned = t.mock.method(console, 'warn', () => {});
  const closed = new BetterSqlite3(':memory:');
  closed.close();

  outcomes.countIngestOutcomes([
    log('codex.tool_result', 'mapped', 4),
    { agentType: 'codex', version: '0.179.0', channel: 'otel_log', scope: 'codex_otel::auth_storage', outcome: 'unmapped', count: 3 },
    log(undefined, 'unmapped', 2), log('a name/with a path', 'unmapped', 6), log(undefined, 'skipped', 7),
    { agentType: 'some-other-app', channel: 'event_post', name: 'tokens_in', outcome: 'refused', count: 8 },
  ]);
  outcomes.flushIngestOutcomes(NOW, closed);
  outcomes.flushIngestOutcomes(NOW, closed);
  outcomes.countIngestOutcomes([log('codex.tool_result', 'mapped')]);
  outcomes.countIngestOutcomes([null as unknown as Entry]);
  assert.deepEqual(stored(), []);

  outcomes.flushIngestOutcomes(NOW, db);

  assert.deepEqual(stored().map(row => [row.harness, row.version, row.name, row.count]), [
    ['codex', '0.179.0', '', 7], ['codex', '0.179.0', '(other)', 6], ['codex', '0.179.0', '(unnamed)', 2],
    ['codex', '0.179.0', '(unnamed):codex_otel::auth_storage', 3], ['codex', '0.179.0', 'codex.tool_result', 5], ['other', '', 'tokens_in', 8],
  ]);
  assert.equal(warned.mock.callCount(), 1);
  assert.match(String(warned.mock.calls[0].arguments[0]), /could not count ingest outcomes/);
});

test('what is held in memory is bounded: past 4096 rows a new name is counted as other with no version', () => {
  const batch = new outcomes.IngestOutcomeBatch();
  for (let index = 0; index < 4096; index++) batch.add(log(`codex.n${index}`, 'unmapped', 1, `0.${index % 7}.0`));
  batch.add(log('codex.one_more', 'unmapped', 3, '0.9.0'));
  batch.add(log('codex.and_another', 'unmapped', 2, '0.8.0'));
  batch.add(log('codex.n5', 'unmapped', 1, '0.5.0'));
  batch.add(log('codex.sse_event', 'skipped', 6, '0.8.0'));

  assert.equal(batch.size, 4098);
  assert.deepEqual(batch.rows().filter(row => row.name === '(other)' || row.name === ''), [
    { harness: 'codex', version: '', channel: 'otel_log', name: '(other)', outcome: 'unmapped', count: 5 },
    { harness: 'codex', version: '', channel: 'otel_log', name: '', outcome: 'skipped', count: 6 },
  ]);
  assert.equal(batch.rows().find(row => row.name === 'codex.n5')?.count, 2);
});

