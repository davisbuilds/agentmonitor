import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test, { after, before, beforeEach } from 'node:test';
import SqliteDatabase, { type Database } from 'better-sqlite3';
import type * as SchemaModule from '../src/db/schema.js';
import type * as SchemaVersionModule from '../src/db/schema-version.js';
import type * as SourcesModule from '../src/drift/sources.js';
import type * as StoreModule from '../src/drift/store.js';
import type * as SweepModule from '../src/drift/sweep.js';
import type * as TallyModule from '../src/drift/tally.js';
import type * as RecordTypesModule from '../src/parser/record-types.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-harness-observations-'));
const dbPath = path.join(dir, 'test.db');
process.env.AGENTMONITOR_DB_PATH = dbPath;

let db: Database;
let closeDb: (() => void) | undefined;
let schema: typeof SchemaModule;
let schemaVersion: typeof SchemaVersionModule;
let sources: typeof SourcesModule;
let store: typeof StoreModule;
let sweep: typeof SweepModule;
let tally: typeof TallyModule;
let recordTypes: typeof RecordTypesModule;

const jsonl = (lines: unknown[]) => lines.map(line => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n') + '\n';
const USER_INPUT_STEP = Buffer.from('080e20032a0208019a01020801', 'hex');
const LONG_AGO = Date.parse('2026-01-01T00:00:00Z');

let corpus = 0;
interface Corpus {
  root: string;
  claudeFile: string;
  codexFile: string;
  antigravityDb: string;
  antigravityTranscript: string;
  discover(): SourcesModule.DriftSource[];
}

function makeCorpus(): Corpus {
  const root = path.join(dir, `corpus-${corpus++}`);
  const claudeDir = path.join(root, 'claude');
  const codexHome = path.join(root, 'codex');
  const antigravityDir = path.join(root, 'antigravity');
  const claudeFile = path.join(claudeDir, 'projects', 'p', '11111111-1111-4111-8111-111111111111.jsonl');
  const codexFile = path.join(codexHome, 'sessions', '2026', '12', '01', 'rollout-2026-12-01T10-00-00-22222222-2222-4222-8222-222222222222.jsonl');
  const antigravityDb = path.join(antigravityDir, 'conversations', '33333333-3333-4333-8333-333333333333.db');
  const antigravityTranscript = path.join(
    antigravityDir, 'brain', '33333333-3333-4333-8333-333333333333', '.system_generated', 'logs', 'transcript_full.jsonl',
  );
  for (const file of [claudeFile, codexFile, antigravityDb, antigravityTranscript]) fs.mkdirSync(path.dirname(file), { recursive: true });

  fs.writeFileSync(claudeFile, jsonl([
    { type: 'mode', mode: 'default' },
    { type: 'user', version: '2.1.300', timestamp: '2026-10-23T10:00:00.000Z' },
    { type: 'assistant', version: '2.1.300', timestamp: '2026-10-23T10:00:05.000Z' },
    { type: 'pr-link' },
    { type: 'user', version: '2.1.349', timestamp: '2026-12-16T09:00:00.000Z' },
    { type: 'brand-new-record' },
    '{not json',
  ]));
  fs.writeFileSync(codexFile, jsonl([
    { type: 'session_meta', timestamp: '2026-12-01T10:00:00.000Z', payload: { id: 'own', cli_version: '0.180.0' } },
    { type: 'session_meta', timestamp: '2026-12-01T10:00:00.100Z', payload: { id: 'copied-parent', cli_version: '0.150.0' } },
    { type: 'response_item', timestamp: '2026-12-01T10:00:01.000Z', payload: { type: 'message', role: 'user' } },
    { type: 'response_item', timestamp: '2026-12-01T10:00:02.000Z', payload: { type: 'brand_new_item' } },
    { type: 'event_msg', timestamp: '2026-12-01T10:00:03.000Z', payload: { type: 'token_count' } },
  ]));
  const conversation = new SqliteDatabase(antigravityDb);
  conversation.exec('CREATE TABLE steps(idx integer, step_type integer, status integer, step_payload blob, metadata blob, PRIMARY KEY (idx))');
  conversation.prepare('INSERT INTO steps VALUES (0, 14, 3, ?, NULL)').run(USER_INPUT_STEP);
  conversation.prepare('INSERT INTO steps VALUES (1, 0, 3, ?, NULL)').run(Buffer.alloc(0));
  conversation.close();
  fs.writeFileSync(antigravityTranscript, jsonl([
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-11-26T04:00:00Z', content: 'hello' },
    { step_index: 1, type: 'FUTURE_STEP_TYPE', future_drift_field: true },
  ]));
  const compactTranscript = path.join(path.dirname(antigravityTranscript), 'transcript.jsonl');
  fs.writeFileSync(compactTranscript, jsonl([{ step_index: 0, type: 'USER_INPUT', created_at: '2026-11-26T04:00:00Z' }]));
  for (const file of [claudeFile, codexFile, antigravityDb, antigravityTranscript, compactTranscript]) {
    fs.utimesSync(file, new Date(LONG_AGO), new Date(LONG_AGO));
  }
  return {
    root, claudeFile, codexFile, antigravityDb, antigravityTranscript,
    discover: () => sources.discoverDriftSources({ claudeDir, codexHome, antigravityDir, excludePatterns: [] }),
  };
}

function storedRows(): Array<{ source_key: string; harness: string; harness_version: string; kind: string; count: number; first_at: string | null; last_at: string | null }> {
  return db.prepare(`
    SELECT source_key, o.harness, harness_version, kind, count, first_at, last_at
    FROM harness_observations o JOIN harness_observation_sources s ON s.id = o.source_id
    ORDER BY source_key, harness_version, kind
  `).all() as ReturnType<typeof storedRows>;
}

const isYieldKind = (name: string) => name.startsWith('yield/') || name.startsWith('yield_hit/');
const recordRows = (source: TallyModule.SourceTally) => source.rows().filter(row => !isYieldKind(row.kind));
const recordCount = (rows: ReturnType<typeof storedRows>, harness: string) => (
  rows.filter(row => row.harness === harness && !isYieldKind(row.kind)).reduce((sum, row) => sum + row.count, 0)
);

function kind(report: StoreModule.HarnessDriftReport, harness: string, name: string): StoreModule.HarnessRecordKind {
  const found = report.harnesses.find(entry => entry.harness === harness)?.record_kinds.find(entry => entry.kind === name);
  assert.ok(found, `${harness} ${name} is reported`);
  return found;
}

function asProbeTally(drift: StoreModule.HarnessDrift): RecordTypesModule.RecordTypeTally {
  const out = recordTypes.emptyRecordTypeTally();
  for (const entry of drift.record_kinds) {
    if (!entry.field) out.lines += entry.records;
    if (entry.class === 'untyped') out.untyped += entry.records;
    else if (entry.class !== 'overflow') out[entry.class][entry.kind] = entry.records;
  }
  return out;
}

before(async () => {
  const connection = await import('../src/db/connection.js');
  closeDb = connection.closeDb;
  schema = await import('../src/db/schema.js');
  schemaVersion = await import('../src/db/schema-version.js');
  await import('../src/watcher/index.js');
  sources = await import('../src/drift/sources.js');
  store = await import('../src/drift/store.js');
  sweep = await import('../src/drift/sweep.js');
  tally = await import('../src/drift/tally.js');
  recordTypes = await import('../src/parser/record-types.js');
  db = connection.getDb();
  assert.equal(path.resolve(db.name), path.resolve(dbPath));
  schema.initSchema(db);
});

beforeEach(() => {
  assert.equal(path.resolve(db.name), path.resolve(dbPath));
  db.exec('DELETE FROM harness_observations; DELETE FROM harness_observation_sources;');
});

after(() => {
  closeDb?.();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a Claude record with no version or time of its own takes them from the nearest line', () => {
  const source = new tally.SourceTally();
  for (const raw of jsonl([
    { type: 'mode' },
    { type: 'user', version: '2.1.300', timestamp: '2026-10-23T10:00:00.000Z' },
    { type: 'user', version: '2.1.349', timestamp: '2026-12-16T09:00:00.000Z' },
    { type: 'brand-new-record' },
    '{not json',
  ]).split('\n')) tally.addClaudeLine(source, raw);

  assert.equal(source.records, 5);
  assert.deepEqual(recordRows(source).sort((a, b) => `${a.harnessVersion}${a.kind}`.localeCompare(`${b.harnessVersion}${b.kind}`)), [
    { harnessVersion: '2.1.300', kind: 'mode', count: 1, firstAt: '2026-10-23T10:00:00.000Z', lastAt: '2026-10-23T10:00:00.000Z' },
    { harnessVersion: '2.1.300', kind: 'user', count: 1, firstAt: '2026-10-23T10:00:00.000Z', lastAt: '2026-10-23T10:00:00.000Z' },
    { harnessVersion: '2.1.349', kind: '(untyped)', count: 1, firstAt: '2026-12-16T09:00:00.000Z', lastAt: '2026-12-16T09:00:00.000Z' },
    { harnessVersion: '2.1.349', kind: 'brand-new-record', count: 1, firstAt: '2026-12-16T09:00:00.000Z', lastAt: '2026-12-16T09:00:00.000Z' },
    { harnessVersion: '2.1.349', kind: 'user', count: 1, firstAt: '2026-12-16T09:00:00.000Z', lastAt: '2026-12-16T09:00:00.000Z' },
  ]);
});

test('version and time are carried separately, each from the nearest line that has one', () => {
  const source = new tally.SourceTally();
  for (const raw of jsonl([
    { type: 'mode' },
    { type: 'summary', version: '2.1.300' },
    { type: 'pr-link', timestamp: '2026-10-23T10:00:00.000Z' },
    { type: 'user', version: '2.1.349', timestamp: '2026-12-16T09:00:00.000Z' },
    { type: 'mode' },
  ]).split('\n')) tally.addClaudeLine(source, raw);

  const first = { firstAt: '2026-10-23T10:00:00.000Z', lastAt: '2026-10-23T10:00:00.000Z' };
  const second = { firstAt: '2026-12-16T09:00:00.000Z', lastAt: '2026-12-16T09:00:00.000Z' };
  assert.deepEqual(recordRows(source).sort((a, b) => `${a.harnessVersion}${a.kind}`.localeCompare(`${b.harnessVersion}${b.kind}`)), [
    { harnessVersion: '2.1.300', kind: 'mode', count: 1, ...first },
    { harnessVersion: '2.1.300', kind: 'pr-link', count: 1, ...first },
    { harnessVersion: '2.1.300', kind: 'summary', count: 1, ...first },
    { harnessVersion: '2.1.349', kind: 'mode', count: 1, ...second },
    { harnessVersion: '2.1.349', kind: 'user', count: 1, ...second },
  ]);
});

test('a source with no version or time at all is counted unattributed and undated', () => {
  const source = new tally.SourceTally();
  for (const raw of jsonl([{ type: 'mode' }, { type: 'mode' }, { type: 'pr-link' }]).split('\n')) tally.addClaudeLine(source, raw);

  assert.deepEqual(recordRows(source), [
    { harnessVersion: '', kind: 'mode', count: 2, firstAt: null, lastAt: null },
    { harnessVersion: '', kind: 'pr-link', count: 1, firstAt: null, lastAt: null },
  ]);
});

test('a Codex rollout is attributed to its own header, not to a copied one', () => {
  const source = new tally.SourceTally();
  for (const raw of jsonl([
    { type: 'session_meta', timestamp: '2026-12-01T10:00:00.000Z', payload: { id: 'own', cli_version: '0.180.0' } },
    { type: 'session_meta', timestamp: '2026-12-01T10:00:00.100Z', payload: { id: 'copied-parent', cli_version: '0.150.0' } },
    { type: 'response_item', timestamp: '2026-12-01T10:00:02.000Z', payload: { type: 'brand_new_item' } },
  ]).split('\n')) tally.addCodexLine(source, raw);

  const rows = recordRows(source);
  assert.deepEqual([...new Set(rows.map(row => row.harnessVersion))], ['0.180.0']);
  assert.deepEqual(rows.find(row => row.kind === 'response_item/brand_new_item'), {
    harnessVersion: '0.180.0', kind: 'response_item/brand_new_item', count: 1,
    firstAt: '2026-12-01T10:00:02.000Z', lastAt: '2026-12-01T10:00:02.000Z',
  });
});

test('kinds and versions are bounded: oversized or unbounded input lands in one overflow kind', () => {
  const source = new tally.SourceTally();
  tally.addClaudeLine(source, JSON.stringify({ type: 'x'.repeat(200), version: 'v'.repeat(80) }));
  tally.addClaudeLine(source, JSON.stringify({ type: 'has spaces and "quotes"' }));
  for (let i = 0; i < 400; i++) tally.addClaudeLine(source, JSON.stringify({ type: `kind-${i}` }));

  const rows = recordRows(source);
  assert.ok(rows.length <= 256, `a source holds a bounded number of kinds, got ${rows.length}`);
  assert.ok(rows.every(row => row.kind.length <= 96 && row.harnessVersion === ''));
  assert.equal(rows.reduce((sum, row) => sum + row.count, 0), 402);
  const overflow = rows.find(row => row.kind === '(other)');
  assert.ok(overflow && overflow.count >= 2 + 400 - 256);

  const upgraded = new tally.SourceTally();
  for (let i = 0; i < 40; i++) tally.addClaudeLine(upgraded, JSON.stringify({ type: 'user', version: `2.1.${i}` }));
  const versions = new Set(upgraded.rows().map(row => row.harnessVersion));
  assert.equal(versions.size, 17, 'sixteen versions and one unattributed remainder');
  assert.equal(upgraded.rows().find(row => row.harnessVersion === '')?.count, 24);
});

test('an oversized or surplus field kind stays a field and is not counted as a record', async () => {
  const source = new tally.SourceTally();
  tally.addAntigravityTranscriptLine(source, JSON.stringify({ type: 'USER_INPUT', created_at: '2026-11-26T04:00:00Z', ['k'.repeat(100)]: 1 }));
  assert.deepEqual(recordRows(source).map(row => [row.kind, row.count]).sort(), [
    ['transcript/USER_INPUT', 1], ['transcript_field/(other)', 1], ['transcript_field/created_at', 1], ['transcript_field/type', 1],
  ]);

  const crowded = new tally.SourceTally();
  const keys = Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`key_${i}`, 1]));
  tally.addAntigravityTranscriptLine(crowded, JSON.stringify({ type: 'USER_INPUT', ...keys }));
  const rows = crowded.rows().filter(row => !isYieldKind(row.kind));
  assert.ok(rows.length <= 256);
  assert.equal(rows.find(row => row.kind === '(other)'), undefined);
  assert.ok((rows.find(row => row.kind === 'transcript_field/(other)')?.count ?? 0) > 100);

  store.replaceSourceObservations(db, {
    key: 'crowded', harness: 'antigravity', fingerprint: 'f', tallyVersion: 1, talliedAt: '2026-12-24T00:00:00.000Z',
  }, rows);
  const report = store.readHarnessDrift(db);
  assert.deepEqual(report.harnesses[0].versions.map(entry => entry.records), [1]);
  assert.deepEqual(
    { ...kind(report, 'antigravity', 'transcript_field/(other)'), records: 0, sources: 0 },
    { kind: 'transcript_field/(other)', class: 'overflow', note: null, field: true, records: 0, sources: 0, first_seen_at: null, first_seen_version: null, last_seen_at: null },
  );
  assert.deepEqual(report.harnesses[0].unknown_kinds, []);
});

test('a kind seen more than once spans its first and last record time', () => {
  const source = new tally.SourceTally();
  for (const timestamp of ['2026-12-16T09:00:05.000Z', '2026-12-16T09:00:00.000Z', '2026-12-16T09:00:09.000Z']) {
    tally.addClaudeLine(source, JSON.stringify({ type: 'user', version: '2.1.349', timestamp }));
  }

  assert.deepEqual(recordRows(source), [
    { harnessVersion: '2.1.349', kind: 'user', count: 3, firstAt: '2026-12-16T09:00:00.000Z', lastAt: '2026-12-16T09:00:09.000Z' },
  ]);
});

test('sweeping a corpus twice stores what sweeping it once does, and appended lines count once', async () => {
  const fixture = makeCorpus();
  const first = await sweep.runObservationSweep(db, fixture.discover());
  assert.deepEqual({ tallied: first.tallied, failed: first.failed, waiting: first.waiting }, { tallied: 3, failed: 0, waiting: 0 });
  const once = storedRows();
  assert.equal(recordCount(once, 'claude'), 7);

  const second = await sweep.runObservationSweep(db, fixture.discover());
  assert.deepEqual({ tallied: second.tallied, unchanged: second.unchanged }, { tallied: 0, unchanged: 3 });
  assert.deepEqual(storedRows(), once);

  fs.appendFileSync(fixture.claudeFile, jsonl([{ type: 'assistant', version: '2.1.349', timestamp: '2026-12-16T09:00:07.000Z' }]));
  fs.utimesSync(fixture.claudeFile, new Date(LONG_AGO + 1000), new Date(LONG_AGO + 1000));
  const third = await sweep.runObservationSweep(db, fixture.discover());
  assert.deepEqual({ tallied: third.tallied, unchanged: third.unchanged }, { tallied: 1, unchanged: 2 });
  assert.equal(recordCount(storedRows(), 'claude'), 8);
});

test('the report gives each kind its class, and the version and time it first appeared', async () => {
  const fixture = makeCorpus();
  await sweep.runObservationSweep(db, fixture.discover());
  const report = store.readHarnessDrift(db);

  assert.equal(report.collected, true);
  assert.deepEqual(report.harnesses.map(entry => entry.harness), ['claude', 'codex', 'antigravity']);
  const claude = report.harnesses[0];
  assert.deepEqual(claude.versions, [
    { version: '2.1.300', first_seen_at: '2026-10-23T10:00:00.000Z', last_seen_at: '2026-10-23T10:00:05.000Z', sources: 1, records: 4 },
    { version: '2.1.349', first_seen_at: '2026-12-16T09:00:00.000Z', last_seen_at: '2026-12-16T09:00:00.000Z', sources: 1, records: 3 },
  ]);
  assert.deepEqual(kind(report, 'claude', 'brand-new-record'), {
    kind: 'brand-new-record', class: 'unknown', note: null, field: false, records: 1, sources: 1,
    first_seen_at: '2026-12-16T09:00:00.000Z', first_seen_version: '2.1.349', last_seen_at: '2026-12-16T09:00:00.000Z',
  });
  assert.equal(kind(report, 'claude', 'mode').first_seen_version, '2.1.300');
  assert.equal(kind(report, 'claude', 'user').class, 'read');
  assert.equal(kind(report, 'claude', 'user').first_seen_version, '2.1.300');
  assert.equal(kind(report, 'claude', 'pr-link').class, 'known_unused');
  assert.equal(kind(report, 'claude', '(untyped)').class, 'untyped');
  assert.deepEqual(claude.unknown_kinds, ['brand-new-record']);

  assert.deepEqual(report.harnesses[1].unknown_kinds, ['response_item/brand_new_item']);
  assert.equal(kind(report, 'codex', 'response_item/brand_new_item').first_seen_version, '0.180.0');

  const antigravity = report.harnesses[2];
  assert.deepEqual(antigravity.versions.map(entry => [entry.version, entry.records]), [[null, 4]]);
  assert.equal(kind(report, 'antigravity', 'transcript_field/future_drift_field').class, 'unknown');
  assert.equal(kind(report, 'antigravity', 'transcript_field/future_drift_field').field, true);
  assert.deepEqual(antigravity.unknown_kinds, ['transcript/FUTURE_STEP_TYPE']);
  assert.equal(kind(report, 'antigravity', 'sqlite/user_input').first_seen_at, '2026-11-26T04:00:00.000Z');
});

test('stored totals equal the ingestion probe tally over the same corpus, untyped lines included', async () => {
  const fixture = makeCorpus();
  await sweep.runObservationSweep(db, fixture.discover());
  const report = store.readHarnessDrift(db);

  const claude = recordTypes.tallyRecordTypes(
    fs.readFileSync(fixture.claudeFile, 'utf8'), recordTypes.claudeRecordKind, recordTypes.CLAUDE_RECORD_TYPES, recordTypes.emptyRecordTypeTally(),
  );
  const codex = recordTypes.tallyRecordTypes(
    fs.readFileSync(fixture.codexFile, 'utf8'), recordTypes.codexRecordKind, recordTypes.CODEX_RECORD_TYPES, recordTypes.emptyRecordTypeTally(),
  );
  const antigravity = recordTypes.emptyRecordTypeTally();
  recordTypes.tallyAntigravitySqliteSteps([{ step_payload: USER_INPUT_STEP, step_type: 14 }, { step_payload: Buffer.alloc(0), step_type: 0 }], antigravity);
  recordTypes.tallyAntigravityTranscript(fs.readFileSync(fixture.antigravityTranscript, 'utf8'), antigravity);

  assert.ok(claude.lines === 7 && claude.untyped === 1 && codex.lines === 5 && antigravity.lines === 4 && antigravity.untyped === 1);
  assert.deepEqual(asProbeTally(report.harnesses[0]), claude);
  assert.deepEqual(asProbeTally(report.harnesses[1]), codex);
  assert.deepEqual(asProbeTally(report.harnesses[2]), antigravity);
});

test('a conversation store longer than one read page is counted whole', async () => {
  const fixture = makeCorpus();
  const conversation = new SqliteDatabase(fixture.antigravityDb);
  const insert = conversation.prepare('INSERT INTO steps VALUES (?, 14, 3, ?, NULL)');
  for (let idx = 2; idx < 700; idx++) insert.run(idx, USER_INPUT_STEP);
  conversation.close();
  fs.utimesSync(fixture.antigravityDb, new Date(LONG_AGO), new Date(LONG_AGO));

  await sweep.runObservationSweep(db, fixture.discover());

  assert.equal(kind(store.readHarnessDrift(db), 'antigravity', 'sqlite/user_input').records, 699);
});

test('a rollout that Codex compresses keeps one set of counts', async () => {
  const fixture = makeCorpus();
  await sweep.runObservationSweep(db, fixture.discover());
  const plain = storedRows().filter(row => row.harness === 'codex');
  assert.equal(recordCount(plain, 'codex'), 5);

  fs.writeFileSync(`${fixture.codexFile}.zst`, zstdCompressSync(fs.readFileSync(fixture.codexFile)));
  fs.rmSync(fixture.codexFile);
  fs.utimesSync(`${fixture.codexFile}.zst`, new Date(LONG_AGO + 5000), new Date(LONG_AGO + 5000));
  const result = await sweep.runObservationSweep(db, fixture.discover());

  assert.equal(result.tallied, 1);
  assert.deepEqual(storedRows().filter(row => row.harness === 'codex'), plain);
  assert.equal(db.prepare("SELECT COUNT(*) FROM harness_observation_sources WHERE harness = 'codex'").pluck().get(), 1);
});

test('reading a write-ahead-log conversation store does not make it look changed', async () => {
  const fixture = makeCorpus();
  const conversation = new SqliteDatabase(fixture.antigravityDb);
  conversation.pragma('journal_mode = WAL');
  conversation.close();
  for (const suffix of ['-wal', '-shm']) fs.rmSync(`${fixture.antigravityDb}${suffix}`, { force: true });
  fs.utimesSync(fixture.antigravityDb, new Date(LONG_AGO), new Date(LONG_AGO));

  const now = () => Date.now();
  assert.equal((await sweep.runObservationSweep(db, fixture.discover(), { now })).tallied, 3);
  assert.ok(fs.existsSync(`${fixture.antigravityDb}-wal`), 'the read left an empty write-ahead log behind');
  const again = await sweep.runObservationSweep(db, fixture.discover(), { now });
  assert.deepEqual({ unchanged: again.unchanged, waiting: again.waiting, tallied: again.tallied }, { unchanged: 3, waiting: 0, tallied: 0 });
});

test('an emptied, unreadable or deleted source keeps its counts', async () => {
  const fixture = makeCorpus();
  await sweep.runObservationSweep(db, fixture.discover());
  const before = storedRows();
  assert.ok(before.length > 0);

  fs.writeFileSync(fixture.claudeFile, '');
  fs.utimesSync(fixture.claudeFile, new Date(LONG_AGO + 1000), new Date(LONG_AGO + 1000));
  const emptied = await sweep.runObservationSweep(db, fixture.discover());
  assert.deepEqual({ tallied: emptied.tallied, empty: emptied.empty }, { tallied: 0, empty: 1 });
  assert.deepEqual(storedRows(), before);
  assert.equal((await sweep.runObservationSweep(db, fixture.discover())).unchanged, 3);

  const unreadable = fixture.discover().map(source => (source.harness === 'codex'
    ? { ...source, fingerprint: 'changed', tally: async () => { throw new Error('unreadable'); } }
    : source));
  const failed = await sweep.runObservationSweep(db, unreadable);
  assert.equal(failed.failed, 1);
  assert.deepEqual(storedRows(), before);
  assert.equal((await sweep.runObservationSweep(db, unreadable)).failed, 1, 'an unreadable source is tried again');

  fs.rmSync(fixture.root, { recursive: true, force: true });
  assert.deepEqual(fixture.discover(), []);
  await sweep.runObservationSweep(db, fixture.discover());
  assert.deepEqual(storedRows(), before);
  assert.deepEqual(store.readHarnessDrift(db).harnesses[0].unknown_kinds, ['brand-new-record']);
});

test('a source still being written waits until it is idle or overdue', async () => {
  const fixture = makeCorpus();
  const now = LONG_AGO + 24 * 60 * 60_000;
  const options = { now: () => now, idleMs: 15 * 60_000, maxWaitMs: 6 * 60 * 60_000 };
  const touch = (msBeforeNow: number) => fs.utimesSync(fixture.claudeFile, new Date(now - msBeforeNow), new Date(now - msBeforeNow));

  touch(60_000);
  const firstSight = await sweep.runObservationSweep(db, fixture.discover(), options);
  assert.equal(firstSight.tallied, 3, 'a source never tallied is tallied even while it is being written');

  fs.appendFileSync(fixture.claudeFile, jsonl([{ type: 'assistant' }]));
  touch(60_000);
  const active = await sweep.runObservationSweep(db, fixture.discover(), options);
  assert.deepEqual({ tallied: active.tallied, waiting: active.waiting, unchanged: active.unchanged }, { tallied: 0, waiting: 1, unchanged: 2 });

  touch(16 * 60_000);
  assert.equal((await sweep.runObservationSweep(db, fixture.discover(), options)).tallied, 1, 'idle long enough');

  fs.appendFileSync(fixture.claudeFile, jsonl([{ type: 'assistant' }]));
  touch(60_000);
  const later = { ...options, now: () => now + 7 * 60 * 60_000 };
  fs.utimesSync(fixture.claudeFile, new Date(later.now() - 60_000), new Date(later.now() - 60_000));
  assert.equal((await sweep.runObservationSweep(db, fixture.discover(), later)).tallied, 1, 'overdue although still active');
});

test('raising the tally version tallies unchanged sources again', async () => {
  const fixture = makeCorpus();
  await sweep.runObservationSweep(db, fixture.discover());
  assert.equal((await sweep.runObservationSweep(db, fixture.discover())).tallied, 0);
  const raised = await sweep.runObservationSweep(db, fixture.discover(), { tallyVersion: sweep.TALLY_VERSION + 1 });
  assert.equal(raised.tallied, 3);
  assert.equal(db.prepare('SELECT MIN(tally_version) FROM harness_observation_sources').pluck().get(), sweep.TALLY_VERSION + 1);
});

test('a source tally offers a pause after every record and waits for the ones it is given', async () => {
  const fixture = makeCorpus();
  let offered = 0;
  let pending = false;
  let overlapped = false;
  let outside = 0;
  const slices: SourcesModule.TallySlices = {
    boundary() {
      if (pending) overlapped = true;
      if (++offered % 2 === 1) return undefined;
      pending = true;
      return new Promise<void>(resolve => setImmediate(() => { pending = false; resolve(); }));
    },
    outside(work) { outside++; return work; },
  };

  const records = [];
  for (const source of fixture.discover()) records.push((await source.tally(slices)).records);

  assert.deepEqual(records, [7, 5, 4]);
  assert.equal(offered, 7 + 5 + 1 + 2, 'one offer per transcript line and one per page of steps');
  assert.equal(overlapped, false, 'no record was read while a pause was pending');
  assert.equal(outside, 3, 'each file read is waited for outside a slice');
});

test('the sweep pauses a tally that has held the event loop past the slice limit', async () => {
  const fixture = makeCorpus();
  const seen: Array<'pause' | 'none'> = [];
  let ranDuringPause = false;
  const [real] = fixture.discover();
  const slow: SourcesModule.DriftSource = {
    ...real,
    async tally(slices) {
      seen.push(slices.boundary() ? 'pause' : 'none');
      const until = performance.now() + 15;
      while (performance.now() < until);
      setImmediate(() => { ranDuringPause = true; });
      const pause = slices.boundary();
      seen.push(pause ? 'pause' : 'none');
      await pause;
      assert.equal(ranDuringPause, true, 'other work ran while the tally was paused');
      seen.push(slices.boundary() ? 'pause' : 'none');
      return real.tally(slices);
    },
  };

  const result = await sweep.runObservationSweep(db, [slow], { sliceMs: 5 });

  assert.deepEqual(seen, ['none', 'pause', 'none']);
  assert.equal(result.tallied, 1);
  assert.ok(result.longest_slice_ms >= 14, `the long slice is reported (${result.longest_slice_ms} ms)`);
});

const NO_LIVE_SESSIONS = [
  { harness: 'claude', live_source: 'hook', status: 'insufficient_data', sessions: 0, with_transcript: 0, missing_since_at: null },
  { harness: 'codex', live_source: 'otel', status: 'not_judged', sessions: 0, with_transcript: 0, missing_since_at: null },
];

test('GET /api/v2/harness-drift serves the report, and says when nothing has been collected', async () => {
  const { createApp } = await import('../src/app.js');
  const server = createApp().listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v2/harness-drift`;
    assert.deepEqual(await (await fetch(url)).json(), { collected: false, harnesses: [], arrivals: NO_LIVE_SESSIONS, discards: [] });

    const fixture = makeCorpus();
    await sweep.runObservationSweep(db, fixture.discover());
    const response = await fetch(url);
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.deepEqual(JSON.parse(text), JSON.parse(JSON.stringify(store.readHarnessDrift(db))));
    assert.deepEqual((JSON.parse(text) as StoreModule.HarnessDriftReport).harnesses.map(entry => entry.unknown_kinds), [
      ['brand-new-record'], ['response_item/brand_new_item'], ['transcript/FUTURE_STEP_TYPE'],
    ]);
    assert.ok(!text.includes(fixture.root), 'no transcript path leaves the server');
  } finally {
    server.close();
    await once(server, 'close');
  }
});

test('a store that has not been tallied reads as not collected', () => {
  assert.deepEqual(store.readHarnessDrift(db), { collected: false, harnesses: [], arrivals: NO_LIVE_SESSIONS, discards: [] });
  const bare = new SqliteDatabase(':memory:');
  try {
    assert.deepEqual(store.readHarnessDrift(bare), { collected: false, harnesses: [], arrivals: [], discards: [] });
  } finally {
    bare.close();
  }
});

test('a store at the current schema version gains the tables without a version change', () => {
  const version = db.pragma('user_version', { simple: true });
  assert.equal(version, schemaVersion.DATA_SCHEMA_VERSION);
  db.exec('DROP TABLE harness_observations; DROP TABLE harness_observation_sources;');
  assert.equal(store.hasHarnessObservationTables(db), false);

  schema.initSchema(db);

  assert.equal(store.hasHarnessObservationTables(db), true);
  assert.equal(db.pragma('user_version', { simple: true }), version);
});
