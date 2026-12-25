import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, beforeEach } from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import SqliteDatabase, { type Database } from 'better-sqlite3';
import type * as QueriesModule from '../src/db/queries.js';
import type * as DispositionsModule from '../src/drift/dispositions.js';
import type * as FindingsModule from '../src/drift/findings.js';
import type * as ShapeModule from '../src/drift/record-shape.js';
import type * as SourceRecordsModule from '../src/drift/source-records.js';
import type * as SourcesModule from '../src/drift/sources.js';
import type * as StoreModule from '../src/drift/store.js';
import type * as SweepModule from '../src/drift/sweep.js';
import type * as TriageModule from '../src/drift/triage.js';
import type * as YieldsModule from '../src/drift/yields.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-harness-triage-'));
const dbPath = path.join(dir, 'test.db');
process.env.AGENTMONITOR_DB_PATH = dbPath;

let db: Database;
let closeDb: (() => void) | undefined;
let queries: typeof QueriesModule;
let dispositions: typeof DispositionsModule;
let findings: typeof FindingsModule;
let shape: typeof ShapeModule;
let sourceRecords: typeof SourceRecordsModule;
let sources: typeof SourcesModule;
let store: typeof StoreModule;
let sweep: typeof SweepModule;
let triage: typeof TriageModule;
let yields: typeof YieldsModule;

const NOW = Date.parse('2027-03-01T12:00:00.000Z');
const LONG_AGO = new Date('2026-01-01T00:00:00Z');
const nothingHidden = () => new Set<string>();
const jsonl = (lines: unknown[]) => lines.map(line => JSON.stringify(line)).join('\n') + '\n';

let corpus = 0;
function makeCorpus() {
  const root = path.join(dir, `corpus-${corpus++}`);
  const claudeDir = path.join(root, 'claude');
  const codexHome = path.join(root, 'codex');
  const antigravityDir = path.join(root, 'antigravity');
  const write = (file: string, content: Buffer | string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    fs.utimesSync(file, LONG_AGO, LONG_AGO);
    return file;
  };
  const rollout = (name: string) => path.join(codexHome, 'sessions', '2026', '12', '01', `rollout-2026-12-01T10-00-00-${name}.jsonl`);
  return {
    claude: (name: string, lines: unknown[]) => write(path.join(claudeDir, 'projects', 'p', `${name}.jsonl`), jsonl(lines)),
    claudeText: (name: string, text: string) => write(path.join(claudeDir, 'projects', 'p', `${name}.jsonl`), text),
    codex: (name: string, lines: unknown[]) => write(rollout(name), jsonl(lines)),
    codexCompressed: (name: string, lines: unknown[]) => write(`${rollout(name)}.zst`, zstdCompressSync(Buffer.from(jsonl(lines)))),
    rolloutKey: rollout,
    antigravity: (name: string, steps: Buffer[]) => {
      const file = path.join(antigravityDir, 'conversations', `${name}.db`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const conversation = new SqliteDatabase(file);
      conversation.exec('CREATE TABLE steps(idx integer, step_type integer, status integer, step_payload blob, metadata blob, PRIMARY KEY (idx))');
      steps.forEach((payload, idx) => conversation.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, 0, 0, ?)').run(idx, payload));
      conversation.close();
      fs.utimesSync(file, LONG_AGO, LONG_AGO);
      return file;
    },
    triage: async (options: TriageModule.DriftTriageOptions = {}) => {
      await sweep.runObservationSweep(db, sources.discoverDriftSources({ claudeDir, codexHome, antigravityDir, excludePatterns: [] }));
      return triage.readDriftTriage(db, { arrival: { nowMs: NOW, hidden: nothingHidden }, nowMs: NOW, ...options });
    },
  };
}

const stamps = (day: string, n: number, hour = 10) => Array.from({ length: n }, (_, i) => (
  `${day}T${String(hour + Math.floor(i / 3600)).padStart(2, '0')}:${String(Math.floor(i / 60) % 60).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`
));
const turn = (version: string, at: string, message: Record<string, unknown> = { usage: { input_tokens: 3, output_tokens: 5 } }) => ({
  type: 'assistant', version, timestamp: at, cwd: '/work', sessionId: 's',
  message: { id: `msg-${at}`, model: 'claude-test', role: 'assistant', content: [{ type: 'text', text: 'ok' }], ...message },
});
const prompt = (version: string, at: string) => ({ type: 'user', version, timestamp: at, cwd: '/work', sessionId: 's', message: { role: 'user', content: 'go' } });
const other = (type: string, version: string, at: string) => ({ type, version, timestamp: at });
const turns = (version: string, day: string, n: number, message?: Record<string, unknown>) => stamps(day, n).map(at => turn(version, at, message));
const RENAMED = { token_usage: { input_tokens: 3, output_tokens: 5 } };

const readNow = (options: TriageModule.DriftTriageOptions = {}) => triage.readDriftTriage(db, { arrival: { nowMs: NOW, hidden: nothingHidden }, nowMs: NOW, ...options });
let planted = 0;
function plant(harness: string, version: string, at: string, counts: Record<string, number>) {
  const source = db.prepare("INSERT INTO harness_observation_sources (source_key, harness, fingerprint, tally_version, tallied_at) VALUES (?, ?, 'f', 3, ?)")
    .run(`/planted/${planted++}`, harness, at).lastInsertRowid;
  const row = db.prepare('INSERT INTO harness_observations (source_id, harness, harness_version, kind, count, first_at, last_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  for (const [kind, count] of Object.entries(counts)) row.run(source, harness, version, kind, count, at, at);
}

function only<S extends TriageModule.TriagedFinding['signal']>(
  report: TriageModule.DriftTriageReport, signal: S,
): Extract<TriageModule.TriagedFinding, { signal: S }> {
  const found = report.findings.filter(finding => finding.signal === signal);
  assert.equal(found.length, 1, `one ${signal} finding, of ${JSON.stringify(report.findings.map(finding => finding.signal))}`);
  return found[0] as Extract<TriageModule.TriagedFinding, { signal: S }>;
}
const objectAt = (record: ShapeModule.RecordShape | null, at: string) => record?.objects.find(object => object.at === at);
const keyNames = (record: ShapeModule.RecordShape | null, at: string) => objectAt(record, at)?.keys.map(key => key.key);

before(async () => {
  const connection = await import('../src/db/connection.js');
  closeDb = connection.closeDb;
  const { initSchema } = await import('../src/db/schema.js');
  await import('../src/watcher/index.js');
  queries = await import('../src/db/queries.js');
  dispositions = await import('../src/drift/dispositions.js');
  findings = await import('../src/drift/findings.js');
  shape = await import('../src/drift/record-shape.js');
  sourceRecords = await import('../src/drift/source-records.js');
  sources = await import('../src/drift/sources.js');
  store = await import('../src/drift/store.js');
  sweep = await import('../src/drift/sweep.js');
  triage = await import('../src/drift/triage.js');
  yields = await import('../src/drift/yields.js');
  db = connection.getDb();
  assert.equal(path.resolve(db.name), path.resolve(dbPath));
  initSchema(db);
});

beforeEach(() => {
  assert.equal(path.resolve(db.name), path.resolve(dbPath));
  db.exec('DELETE FROM harness_observations; DELETE FROM harness_observation_sources; DELETE FROM events; DELETE FROM browsing_sessions;');
});

after(() => {
  closeDb?.();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a record is shown as key names and value types, with keys that are not plain identifiers only counted', () => {
  const record = {
    type: 'x', n: 1, on: true, none: null, list: [{ deep: 'SECRET' }], 'odd key!': 1,
    state: { mode: 'SECRET', inner: { deeper: 1 } },
    files: { '/Users/someone/plan.md': 1, 'a sentence as a key': 2 },
    mixed: { README: 1, 'src/secret.ts': 2 },
  };

  assert.deepEqual(shape.shapeOfRecord(record), [
    { at: '', keys: [
      { key: 'type', type: 'string' }, { key: 'n', type: 'number' }, { key: 'on', type: 'boolean' }, { key: 'none', type: 'null' },
      { key: 'list', type: 'array' }, { key: 'state', type: 'object' }, { key: 'files', type: 'object' }, { key: 'mixed', type: 'object' },
    ], unlisted: 1 },
    { at: 'state', keys: [{ key: 'mode', type: 'string' }, { key: 'inner', type: 'object' }], unlisted: 0 },
    { at: 'files', keys: [], unlisted: 2 },
    { at: 'mixed', keys: [], unlisted: 2 },
  ]);
  assert.deepEqual(shape.shapeOfRecord('a line that is not an object'), []);
  assert.deepEqual(shape.shapeOfRecord([1, 2]), []);
});

test('a key that reads as an id or a digest is not a field name, so the object it keys is counted, not listed', () => {
  const objects = shape.shapeOfRecord({
    type: 'x',
    byCall: { toolu_01AbCdEf9912: { ok: true } },
    digests: { a3f5c2d9e1b70a3f5c2d9e1b70a3f5c2d9e1b70a: 1 },
    sizes: { sha256: 1, ephemeral_5m_input_tokens: 2, utf8: 3 },
    c0ffee1234: 1,
  });

  assert.deepEqual(objects, [
    { at: '', keys: [{ key: 'type', type: 'string' }, { key: 'byCall', type: 'object' }, { key: 'digests', type: 'object' }, { key: 'sizes', type: 'object' }], unlisted: 1 },
    { at: 'byCall', keys: [], unlisted: 1 },
    { at: 'digests', keys: [], unlisted: 1 },
    { at: 'sizes', keys: [{ key: 'sha256', type: 'number' }, { key: 'ephemeral_5m_input_tokens', type: 'number' }, { key: 'utf8', type: 'number' }], unlisted: 0 },
  ]);
  assert.deepEqual(shape.shapeOfRecord({ message: { usage: { tok_20261201: 1, input_tokens: 2 } } }, ['message', 'usage', 'input_tokens']).at(-1), {
    at: 'message.usage', keys: [{ key: 'input_tokens', type: 'number' }], unlisted: 1,
  });
});

test('a large object one level down is counted, not listed, and a record lists at most forty keys', () => {
  const many = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, i]));

  const shown = shape.shapeOfRecord({ small: many(16), large: many(17), ...many(45) });

  assert.deepEqual([shown[0].keys.length, shown[0].unlisted], [40, 7]);
  assert.deepEqual(shown.slice(1).map(object => [object.at, object.keys.length, object.unlisted]), [['small', 16, 0], ['large', 0, 17]]);
});

test('toward a field, each object on the way is listed as far as the path exists', () => {
  const path_ = ['message', 'usage', 'input_tokens'];

  assert.deepEqual(shape.shapeOfRecord({ type: 'assistant', other: { a: 1 }, message: { id: 'SECRET', usage: { input_tokens: 3 } } }, path_), [
    { at: '', keys: [{ key: 'type', type: 'string' }, { key: 'other', type: 'object' }, { key: 'message', type: 'object' }], unlisted: 0 },
    { at: 'message', keys: [{ key: 'id', type: 'string' }, { key: 'usage', type: 'object' }], unlisted: 0 },
    { at: 'message.usage', keys: [{ key: 'input_tokens', type: 'number' }], unlisted: 0 },
  ]);
  assert.deepEqual(shape.shapeOfRecord({ message: { token_usage: { input_tokens: 3 } } }, path_).map(object => [object.at, object.keys.map(key => key.key)]), [
    ['', ['message']], ['message', ['token_usage']],
  ]);
  assert.deepEqual(shape.shapeOfRecord({ message: 'text', usage: { moved: 1 }, input_tokens: { odd: 1 } }, path_).map(object => object.at), ['']);
});

test('an unknown kind is explained by where it is, what sits beside it and how one record is built, with no value from it', async () => {
  const files = makeCorpus();
  const held = files.claude('held', [
    turn('2.1.400', '2026-12-01T10:00:00.000Z'),
    prompt('2.1.400', '2026-12-01T10:00:01.000Z'),
    {
      type: 'brand-new', version: '2.1.400', timestamp: '2026-12-01T10:00:02.000Z', detail: 'SECRET-VALUE', state: { mode: 'SECRET-MODE', count: 2 },
      files: { '/Users/someone/private/plan.md': { v: 1 }, 'a sentence used as a key': 1 }, 'odd key!': 1,
    },
  ]);
  const earlier = files.claude('earlier', [
    turn('2.1.399', '2026-11-30T10:00:00.000Z'), other('brand-new', '2.1.399', '2026-11-30T10:00:01.000Z'), other('brand-new', '2.1.400', '2026-11-30T10:00:02.000Z'),
  ]);
  files.claude('without', [turn('2.1.400', '2026-12-01T11:00:00.000Z'), other('system', '2.1.400', '2026-12-01T11:00:01.000Z')]);

  const finding = only(await files.triage(), 'unknown_record_kind');

  assert.deepEqual([finding.record_kind, finding.records, finding.sources], ['brand-new', 3, 2]);
  assert.deepEqual(finding.explanation.recent_sources, [
    { path: held, records: 1, last_seen_at: '2026-12-01T10:00:02.000Z', versions: ['2.1.400'] },
    { path: earlier, records: 2, last_seen_at: '2026-11-30T10:00:02.000Z', versions: ['2.1.399', '2.1.400'] },
  ]);
  assert.deepEqual(finding.explanation.beside, [{ kind: 'assistant', sources: 2 }, { kind: 'user', sources: 1 }]);
  assert.deepEqual(finding.explanation.record, { path: held, objects: [
    { at: '', keys: [
      { key: 'type', type: 'string' }, { key: 'version', type: 'string' }, { key: 'timestamp', type: 'string' }, { key: 'detail', type: 'string' },
      { key: 'state', type: 'object' }, { key: 'files', type: 'object' },
    ], unlisted: 1 },
    { at: 'state', keys: [{ key: 'mode', type: 'string' }, { key: 'count', type: 'number' }], unlisted: 0 },
    { at: 'files', keys: [], unlisted: 2 },
  ] });
  const printed = JSON.stringify(finding.explanation.record);
  for (const secret of ['SECRET', 'someone', 'sentence', 'odd key']) assert.ok(!printed.includes(secret), `${secret} is not printed`);
});

test('the record of an unknown kind is read from a compressed rollout, and its absence is said when the source is gone', async () => {
  const files = makeCorpus();
  const lines = [
    { type: 'session_meta', timestamp: '2026-12-01T10:00:00.000Z', payload: { id: 'r', cli_version: '0.150.0', cwd: '/work' } },
    { type: 'event_msg', timestamp: '2026-12-01T10:00:01.000Z', payload: { type: 'novel_thing', level: 'SECRET' } },
  ];
  const compressed = files.codexCompressed('zipped', lines);

  const finding = only(await files.triage(), 'unknown_record_kind');

  assert.equal(finding.record_kind, 'event_msg/novel_thing');
  assert.equal(finding.explanation.recent_sources[0].path, files.rolloutKey('zipped'));
  assert.equal(finding.explanation.record?.path, compressed);
  assert.deepEqual(keyNames(finding.explanation.record, 'payload'), ['type', 'level']);
  assert.equal(finding.explanation.record_note, null);

  files.codexCompressed('zipped', lines.slice(0, 1));
  const rewritten = only(triage.readDriftTriage(db, { arrival: { nowMs: NOW, hidden: nothingHidden }, nowMs: NOW }), 'unknown_record_kind');

  assert.equal(rewritten.explanation.record, null);
  assert.match(rewritten.explanation.record_note ?? '', /no record of the kind could be read/);

  fs.rmSync(compressed);
  const gone = only(await files.triage(), 'unknown_record_kind');

  assert.equal(gone.explanation.record, null);
  assert.match(gone.explanation.record_note ?? '', /no longer on disk/);
  assert.equal(gone.explanation.recent_sources[0].path, files.rolloutKey('zipped'));
});

const varint = (value: number): number[] => (value < 0x80 ? [value] : [(value & 0x7f) | 0x80, ...varint(Math.floor(value / 0x80))]);
const protoField = (number: number, wire: 0 | 2, body: number[]) => [...varint(number * 8 + wire), ...(wire === 2 ? [body.length, ...body] : body)];

test('an unknown Antigravity step is shown as its field numbers and wire types', async () => {
  const files = makeCorpus();
  const step = Buffer.from([...protoField(9999, 0, [1]), ...protoField(9998, 2, [...Buffer.from('SECRET')])]);
  const store_ = files.antigravity('conversation', [step]);

  const finding = only(await files.triage(), 'unknown_record_kind');

  assert.equal(finding.record_kind, 'sqlite/field:9998');
  assert.deepEqual(finding.explanation.record, { path: store_, objects: [{ at: '', keys: [{ key: '9998', type: 'bytes' }, { key: '9999', type: 'varint' }], unlisted: 0 }] });

  fs.rmSync(store_);
  assert.match(only(await files.triage(), 'unknown_record_kind').explanation.record_note ?? '', /no longer on disk/);
});

test('a signal a later record decides shows the record that decided it, or the one left waiting', () => {
  const call = (id: string, at: string) => turn('2.1.400', at, { content: [{ type: 'tool_use', id, name: 'Bash', input: {} }] });
  const result = (id: string, at: string) => ({
    type: 'user', version: '2.1.400', timestamp: at, cwd: '/work', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] },
  });
  const lines = [call('t1', '2026-12-01T10:00:00.000Z'), result('t1', '2026-12-01T10:00:01.000Z'), call('t2', '2026-12-01T10:00:02.000Z'), prompt('2.1.400', '2026-12-01T10:00:03.000Z')]
    .map(line => JSON.stringify(line));

  assert.deepEqual(sourceRecords.findYieldLines('claude', lines, 'tool_use.result'), { missed: 2, carried: 1 });
  assert.deepEqual(sourceRecords.findYieldLines('claude', lines, 'assistant.usage'), { missed: 2, carried: null });
  assert.deepEqual(sourceRecords.findYieldLines('claude', lines, 'record.cwd'), { missed: null, carried: 0 });
});

test('lines that stopped naming a type are shown beside one that names it', async () => {
  const files = makeCorpus();
  files.claude('typed', turns('2.1.300', '2026-11-01', 60));
  const untyped = files.claude('untyped', stamps('2026-12-01', 60).map(at => ({ kind: 'assistant', version: '2.1.301', timestamp: at })));

  const report = await files.triage();
  const finding = report.findings.find(entry => entry.signal === 'yield_drop' && entry.yield === 'typed');

  assert.ok(finding?.signal === 'yield_drop', 'the typed share is flagged');
  assert.deepEqual([finding.explanation.sources, finding.explanation.compared_with], [{ judged: 1, short: 1 }, 'baseline_versions']);
  assert.deepEqual([finding.explanation.records?.missed?.path, keyNames(finding.explanation.records?.missed ?? null, '')], [untyped, ['kind', 'version', 'timestamp']]);
  assert.ok(keyNames(finding.explanation.records?.carried ?? null, '')?.includes('type'));
});

function renamedUsageCorpus(withHealthyNewSource: boolean) {
  const files = makeCorpus();
  const old = ['old-1', 'old-2'].map((name, i) => files.claude(name, [
    ...turns('2.1.300', `2026-11-0${i + 1}`, 30), other('ai-title', '2.1.300', `2026-11-0${i + 1}T12:00:00.000Z`),
  ]));
  const short = ['new-1', 'new-2', 'new-3'].map((name, i) => files.claude(name, [
    ...turns('2.1.301', `2026-12-0${i + 1}`, 20, RENAMED), other('system', '2.1.301', `2026-12-0${i + 1}T12:00:00.000Z`),
  ]));
  const healthy = withHealthyNewSource
    ? files.claude('new-ok', [...turns('2.1.301', '2026-12-04', 9), turn('2.1.301', '2026-12-04T12:00:00.000Z', RENAMED)])
    : null;
  return { files, old, short, healthy };
}

test('a fallen signal is explained by the sources that fall short, the kinds they hold, and a record that missed beside one that carried it', async () => {
  const { files, short, healthy } = renamedUsageCorpus(true);

  const finding = only(await files.triage(), 'yield_drop');

  assert.deepEqual([finding.yield, finding.first_seen_version], ['assistant.usage', '2.1.301']);
  const explained = finding.explanation;
  assert.deepEqual(explained.versions, [{ version: '2.1.301', opportunities: 70, hits: 9, rate: 9 / 70 }]);
  assert.deepEqual([explained.margin, explained.sources, explained.compared_with], [0.1, { judged: 4, short: 3 }, 'same_versions']);
  assert.deepEqual(explained.kinds, [{ kind: 'system', short_share: 1, other_share: 0 }]);
  assert.deepEqual(explained.recent_short_sources.map(source => [source.path, source.opportunities, source.hits]), [...short].reverse().map(file => [file, 20, 0]));
  assert.deepEqual([explained.records?.missed?.path, explained.records?.carried?.path, explained.records?.note], [short[2], healthy, null]);
  assert.deepEqual(keyNames(explained.records?.missed ?? null, 'message'), ['id', 'model', 'role', 'content', 'token_usage']);
  assert.equal(objectAt(explained.records?.missed ?? null, 'message.usage'), undefined);
  assert.deepEqual(keyNames(explained.records?.carried ?? null, 'message.usage'), ['input_tokens', 'output_tokens']);
  assert.ok(!JSON.stringify(explained.records).includes('claude-test'), 'no value from a record is printed');
});

test('when every source falls short, they are compared with the sources of the versions the baseline came from', async () => {
  const { files, old } = renamedUsageCorpus(false);

  const explained = only(await files.triage(), 'yield_drop').explanation;

  assert.deepEqual([explained.sources, explained.compared_with], [{ judged: 3, short: 3 }, 'baseline_versions']);
  assert.deepEqual(explained.kinds, [{ kind: 'ai-title', short_share: 0, other_share: 1 }, { kind: 'system', short_share: 1, other_share: 0 }]);
  assert.ok(old.includes(explained.records?.carried?.path ?? ''), 'the carrying record comes from a baseline source');
  assert.deepEqual(keyNames(explained.records?.carried ?? null, 'message.usage'), ['input_tokens', 'output_tokens']);
});

test('the record that carried a field is said to be gone when no source that held one is left on disk', async () => {
  const { files, old } = renamedUsageCorpus(false);
  await files.triage();
  for (const file of old) fs.rmSync(file);

  const explained = only(await files.triage(), 'yield_drop').explanation;

  assert.equal(explained.records?.carried, null);
  assert.equal(explained.records?.note, 'no record that carried it is shown: of the 5 sources tried, 2 are no longer on disk, 3 hold no whole record of the kind now');
  assert.deepEqual(keyNames(explained.records?.missed ?? null, 'message'), ['id', 'model', 'role', 'content', 'token_usage']);
});

function fewerAnswersCorpus() {
  const files = makeCorpus();
  for (let i = 0; i < 20; i++) files.claude(`old-${i}`, [turn('2.1.300', `2026-11-01T10:00:${String(i).padStart(2, '0')}.000Z`)]);
  for (let i = 0; i < 20; i++) {
    const at = `2026-12-01T10:00:${String(i).padStart(2, '0')}.000Z`;
    files.claude(`new-${i}`, [i < 8 ? turn('2.1.301', at) : prompt('2.1.301', at)]);
  }
  return files;
}

test('a signal counted per source is explained by its sources alone', async () => {
  const explained = only(await fewerAnswersCorpus().triage(), 'yield_drop').explanation;

  assert.deepEqual([explained.sources, explained.compared_with, explained.records], [{ judged: 20, short: 12 }, 'same_versions', null]);
  assert.deepEqual(explained.kinds, [{ kind: 'assistant', short_share: 0, other_share: 1 }, { kind: 'user', short_share: 1, other_share: 0 }]);
  assert.equal(explained.recent_short_sources.length, 5);
});

const accept = (yieldId: string, since_version: string): DispositionsModule.AcceptedDrop => ({
  harness: 'claude', yield: yieldId, since_version, reason: 'the harness stopped writing it', accepted_on: '2026-12-25',
});

test('an accepted fall leaves the findings and reads as in effect; other entries say why they do nothing', async () => {
  const { files } = renamedUsageCorpus(true);
  const accepted = [
    accept('assistant.usage', '2.1.301'), accept('assistant.usage', '9.9.9'), accept('assistant.model', '2.1.301'), accept('record.cwd', '9.9.9'),
    accept('not.a.signal', '2.1.301'),
  ];

  const report = await files.triage({ accepted });

  assert.deepEqual(report.findings, []);
  assert.deepEqual([report.accepted[0].rate, report.accepted[0].through_version, report.accepted[1].rate, report.accepted[2].through_version], [9 / 70, '2.1.301', null, null]);
  assert.deepEqual(report.accepted.map(entry => [entry.yield, entry.state, entry.at_version, entry.can_fall_again, entry.label]), [
    ['assistant.usage', 'in_effect', '2.1.301', true, 'assistant turns that carry token usage'],
    ['assistant.usage', 'not_judged', null, null, 'assistant turns that carry token usage'],
    ['assistant.model', 'no_fall', '2.1.301', null, 'assistant turns that name their model'],
    ['record.cwd', 'not_judged', null, null, 'conversation records that name their working directory'],
    ['not.a.signal', 'not_judged', null, null, null],
  ]);
  assert.equal(report.accepted[0].reason, 'the harness stopped writing it');
  const drift = store.readHarnessDrift(db, undefined, { nowMs: NOW, hidden: nothingHidden }, accepted);
  assert.deepEqual(findings.harnessDriftFindings(drift), []);
  const usage = drift.harnesses.find(entry => entry.harness === 'claude')?.yields.find(entry => entry.id === 'assistant.usage');
  assert.deepEqual([usage?.status, usage?.accepted[0]], ['ok', { version: '2.1.301', at_version: '2.1.301', state: 'in_effect', through_version: '2.1.301', rate: 9 / 70 }]);
  assert.equal(findings.harnessDriftFindings(store.readHarnessDrift(db, undefined, { nowMs: NOW, hidden: nothingHidden }, [])).length, 1);
});

test('a share of sources accepted at or under its margin is reported as unable to fall further', async () => {
  const report = await fewerAnswersCorpus().triage({ accepted: [accept('presence.assistant', '2.1.301')] });

  assert.deepEqual(report.findings, []);
  assert.deepEqual(report.accepted.map(entry => [entry.state, entry.can_fall_again]), [['in_effect', false]]);
});

test('the entries in the repository each name a signal this build counts', () => {
  for (const entry of dispositions.ACCEPTED_DROPS) {
    assert.ok(yields.YIELDS.some(definition => definition.harness === entry.harness && definition.id === entry.yield), `${entry.harness} ${entry.yield}`);
    assert.match(entry.accepted_on, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(entry.since_version.trim() && entry.reason.trim());
  }
});

const HOUR = 60 * 60_000;
let sessions = 0;
function live(endedMsAgo: number, transcript: boolean): { id: string; began: string; ended: string } {
  const id = `00000000-0000-4000-8000-${String(sessions++).padStart(12, '0')}`;
  const end = NOW - endedMsAgo;
  const backdate = db.prepare('UPDATE events SET created_at = ? WHERE id = ?');
  const at = (i: number) => new Date(end - (5 - i) * 60_000).toISOString();
  for (let i = 0; i < 6; i++) {
    const row = queries.insertEvent({
      session_id: id, agent_type: 'claude_code', event_type: 'tool_use', tool_name: 'Bash', status: 'success',
      tokens_in: 0, tokens_out: 0, metadata: null, source: 'hook', client_timestamp: at(i),
    });
    assert.ok(row, 'the event was stored');
    backdate.run(at(i), row.id);
  }
  if (transcript) {
    db.prepare(`
      INSERT INTO browsing_sessions (id, agent, integration_mode, fidelity, file_path) VALUES (?, 'claude', 'claude-jsonl', 'full', ?)
      ON CONFLICT(id) DO UPDATE SET file_path = excluded.file_path
    `).run(id, `/transcripts/${id}.jsonl`);
  }
  return { id, began: at(0), ended: at(5) };
}

test('missing transcripts are explained by the judged sessions that have none', async () => {
  const kept = [live(2 * HOUR, true), live(3 * HOUR, true)];
  const lost = [live(4 * HOUR, false), live(5 * HOUR, false), live(6 * HOUR, false), live(7 * HOUR, false)];

  const finding = only(await makeCorpus().triage(), 'transcripts_missing');

  assert.deepEqual([finding.sessions, finding.with_transcript], [6, kept.length]);
  assert.deepEqual(finding.explanation.sessions, lost.map(session => ({ session_id: session.id, began_at: session.began, last_event_at: session.ended })));
});

test('a known-unused kind is listed when its share tripled since its review, not when it grew less, was reviewed later, is new, or is in few sources', async () => {
  const files = makeCorpus();
  const version = '2.1.300';
  const mixed = (day: string, counts: Record<string, number>) => {
    const kinds = Object.entries(counts).flatMap(([kind, n]) => Array.from({ length: n }, () => kind));
    return stamps(day, kinds.length).map((at, i) => (kinds[i] === 'user' ? prompt(version, at) : other(kinds[i], version, at)));
  };
  files.claude('before', mixed('2026-06-01', { user: 400, steady: 40, grown: 20, 'late-review': 20, 'few-sources': 20 }));
  files.claude('just-before', mixed('2026-06-28', { user: 20, 'new-then-steady': 20 }));
  for (let i = 0; i < 5; i++) {
    files.claude(`after-${i}`, mixed(`2026-07-1${i + 1}`, {
      user: 80, steady: i === 0 ? 23 : 22, grown: 24, 'late-review': 20, 'new-then-steady': 30, ...(i < 4 ? { 'few-sources': 30 } : {}),
    }));
  }
  const catalogs: StoreModule.HarnessCatalogs = {
    ...store.HARNESS_CATALOGS,
    claude: {
      read: store.HARNESS_CATALOGS.claude.read,
      knownUnused: {
        steady: 's', grown: 'looked at; nothing the product uses', 'late-review': 'l', 'new-then-steady': 'n', 'few-sources': 'o',
        'transcript_field/extra': 'a key, not a record',
      },
      reviewed: '2026-06-30',
      reviewedKinds: { 'late-review': '2026-09-30' },
    },
  };

  const report = await files.triage({ catalogs });

  assert.deepEqual(report.findings, []);
  assert.deepEqual(report.known_unused.find(entry => entry.harness === 'claude'), {
    harness: 'claude',
    known_unused: 5,
    not_reviewed_in_six_months: 4,
    grown: [{
      kind: 'grown', note: 'looked at; nothing the product uses', reviewed: '2026-06-30',
      share_before: 20 / 540, share_after: 120 / 1001, records_before: 20, records_after: 120, sources_after: 5,
    }],
  });
});

test('the report names the version to accept, past a small healthy version pooled into the fall', async () => {
  const files = makeCorpus();
  files.claude('a', turns('2.1.298', '2026-11-01', 50));
  files.claude('b', turns('2.1.299', '2026-11-02', 50));
  files.claude('c', turns('2.1.300', '2026-11-03', 30));
  files.claude('d', turns('2.1.301', '2026-12-01', 30, RENAMED));
  files.claude('e', turns('2.1.302', '2026-12-02', 60, RENAMED));

  const finding = only(await files.triage(), 'yield_drop');

  assert.deepEqual([finding.first_seen_version, finding.explanation.accept_at_version], ['2.1.300', '2.1.301']);
  assert.equal(readNow({ accepted: [accept('assistant.usage', '2.1.300')] }).findings.length, 1);
  assert.deepEqual(readNow({ accepted: [accept('assistant.usage', '2.1.301')] }).findings, []);
});

test('a fall after an accepted one is compared with sources from the accepted level on, not from before it', async () => {
  const files = makeCorpus();
  files.claude('before', [...turns('2.1.300', '2026-11-01', 50), other('system', '2.1.300', '2026-11-01T12:00:00.000Z')]);
  files.claude('accepted', [...turns('2.1.301', '2026-12-01', 30), ...stamps('2026-12-01', 20, 11).map(at => turn('2.1.301', at, RENAMED))]);
  files.claude('short', turns('2.1.302', '2026-12-02', 50, RENAMED));

  const report = await files.triage({ accepted: [accept('assistant.usage', '2.1.301')] });
  const finding = only(report, 'yield_drop');

  assert.deepEqual([finding.first_seen_version, finding.baseline_rate], ['2.1.302', 0.6]);
  assert.deepEqual([finding.explanation.sources, finding.explanation.compared_with, finding.explanation.kinds], [{ judged: 1, short: 1 }, 'baseline_versions', []]);
  assert.deepEqual(report.accepted.map(entry => [entry.state, entry.through_version, entry.rate, entry.can_fall_again]), [['in_effect', '2.1.301', 0.6, true]]);
});

test('a fall many pools old is still compared with the versions its baseline came from', async () => {
  const files = makeCorpus();
  for (let i = 0; i < 3; i++) files.claude(`ok-${i}`, turns(`2.1.${300 + i}`, `2026-11-0${i + 1}`, 50));
  for (let i = 0; i < 12; i++) files.claude(`short-${i}`, turns(`2.1.${310 + i}`, `2026-12-${String(i + 1).padStart(2, '0')}`, 50, RENAMED));

  const explained = only(await files.triage(), 'yield_drop').explanation;

  assert.deepEqual([explained.sources, explained.compared_with], [{ judged: 12, short: 12 }, 'baseline_versions']);
  assert.deepEqual(keyNames(explained.records?.carried ?? null, 'message.usage'), ['input_tokens', 'output_tokens']);
  assert.equal(explained.records?.note, null);
});

test('the floor of an accepted share is still reported when many pools have followed it', async () => {
  const files = fewerAnswersCorpus();
  for (let v = 0; v < 12; v++) {
    for (let i = 0; i < 20; i++) {
      const at = `2027-01-${String(v + 1).padStart(2, '0')}T10:00:${String(i).padStart(2, '0')}.000Z`;
      files.claude(`later-${v}-${i}`, [i < 8 ? turn(`2.1.${310 + v}`, at) : prompt(`2.1.${310 + v}`, at)]);
    }
  }

  const report = await files.triage({ accepted: [accept('presence.assistant', '2.1.301')] });

  assert.deepEqual(report.findings, []);
  assert.deepEqual(report.accepted.map(entry => [entry.state, entry.rate, entry.can_fall_again]), [['in_effect', 0.4, false]]);
});

test('a record that cannot be shown says why: its source is gone, cannot be read, or no longer holds one', async () => {
  const { files, old, short } = renamedUsageCorpus(false);
  await files.triage();
  fs.rmSync(old[0]);
  fs.chmodSync(old[1], 0o000);
  fs.writeFileSync(short[0], jsonl([prompt('2.1.301', '2026-12-01T10:00:00.000Z')]));
  fs.writeFileSync(short[1], '');

  try {
    const explained = only(readNow(), 'yield_drop').explanation;

    assert.equal(explained.records?.carried, null);
    assert.equal(
      explained.records?.note,
      'no record that carried it is shown: of the 5 sources tried, 1 is no longer on disk, 1 could not be read, 3 hold no whole record of the kind now',
    );
    assert.equal(explained.records?.missed?.path, short[2]);
  } finally {
    fs.chmodSync(old[1], 0o600);
  }
});

test('a source is read for a sample only up to a size, and a file that was emptied reads as holding nothing', () => {
  const files = makeCorpus();
  const file = files.claude('sized', turns('2.1.300', '2026-11-01', 3));

  assert.equal(sourceRecords.readSourceLines('claude', file)?.lines.length, 3);
  assert.throws(() => sourceRecords.readSourceLines('claude', file, 64));
  const large = files.claudeText('large', `${JSON.stringify(prompt('2.1.300', '2026-11-01T10:00:00.000Z'))}\n${' '.repeat(64 * 1024 * 1024)}`);
  assert.throws(() => sourceRecords.readSourceLines('claude', large));
  fs.rmSync(large);
  fs.writeFileSync(file, '');
  assert.deepEqual(sourceRecords.readSourceLines('claude', file), { path: file, lines: [] });
  fs.rmSync(file);
  assert.equal(sourceRecords.readSourceLines('claude', file), null);
});

test('the line shown for one that stopped naming a type is the last whole one, not a half-written line after it', async () => {
  const files = makeCorpus();
  files.claude('typed', turns('2.1.300', '2026-11-01', 60));
  const untyped = files.claudeText('untyped', [
    jsonl([{ sort: 'assistant', version: '2.1.301', timestamp: '2026-12-01T09:00:00.000Z' }]),
    jsonl(stamps('2026-12-01', 60).map(at => ({ kind: 'assistant', version: '2.1.301', timestamp: at }))),
    '{"kind":"assistant","vers',
  ].join(''));

  const report = await files.triage();
  const finding = report.findings.find(entry => entry.signal === 'yield_drop' && entry.yield === 'typed');

  assert.ok(finding?.signal === 'yield_drop', 'the typed share is flagged');
  assert.deepEqual([finding.explanation.records?.missed?.path, keyNames(finding.explanation.records?.missed ?? null, '')], [untyped, ['kind', 'version', 'timestamp']]);
});

test('an entry in the repository list is applied wherever the summary is read, with no list passed', async () => {
  const { files } = renamedUsageCorpus(true);
  await files.triage();
  const listed = dispositions.ACCEPTED_DROPS as DispositionsModule.AcceptedDrop[];
  const read = () => findings.harnessDriftFindings(store.readHarnessDrift(db, undefined, { nowMs: NOW, hidden: nothingHidden })).length;
  const triaged = () => triage.readDriftTriage(db, { arrival: { nowMs: NOW, hidden: nothingHidden }, nowMs: NOW });
  assert.deepEqual([read(), triaged().findings.length], [1, 1]);

  listed.push(accept('assistant.usage', '2.1.301'));
  try {
    assert.deepEqual([read(), triaged().findings.length, triaged().accepted.map(entry => entry.state)], [0, 0, ['in_effect']]);
  } finally {
    listed.pop();
  }
  assert.equal(read(), 1);
});

test('a kind is judged for growth only with twenty records on each side of its review', () => {
  const catalogs: StoreModule.HarnessCatalogs = {
    ...store.HARNESS_CATALOGS,
    claude: { read: { user: 'r' }, knownUnused: { enough: 'e', 'thin-before': 'b', 'thin-after': 'a' }, reviewed: '2026-06-30' },
  };
  plant('claude', '2.1.300', '2026-06-01T10:00:00.000Z', { user: 2000, enough: 20, 'thin-before': 19, 'thin-after': 20 });
  for (let i = 0; i < 5; i++) plant('claude', '2.1.300', `2026-07-0${i + 1}T10:00:00.000Z`, { user: 60, enough: 4, 'thin-before': 20, 'thin-after': i < 4 ? 4 : 3 });

  assert.deepEqual(readNow({ catalogs }).known_unused.find(entry => entry.harness === 'claude')?.grown.map(kind => [kind.kind, kind.records_before, kind.records_after]), [
    ['enough', 20, 20],
  ]);
});

test('keys tallied as fields do not count toward the records a kind is a share of', () => {
  const catalogs: StoreModule.HarnessCatalogs = {
    ...store.HARNESS_CATALOGS,
    antigravity: { read: { 'transcript/USER_INPUT': 'r', 'transcript_field/type': 'r' }, knownUnused: { 'transcript/NOTE': 'n' }, reviewed: '2026-06-30' },
  };
  plant('antigravity', '', '2026-06-01T10:00:00.000Z', { 'transcript/USER_INPUT': 380, 'transcript/NOTE': 20, 'transcript_field/type': 400 });
  for (let i = 0; i < 5; i++) {
    plant('antigravity', '', `2026-07-0${i + 1}T10:00:00.000Z`, { 'transcript/USER_INPUT': 60, 'transcript/NOTE': 20, 'transcript_field/type': 80, 'transcript_field/more': 4000 });
  }

  const [grown] = readNow({ catalogs }).known_unused.find(entry => entry.harness === 'antigravity')?.grown ?? [];

  assert.deepEqual([grown?.kind, grown?.share_before, grown?.share_after], ['transcript/NOTE', 20 / 400, 100 / 400]);
});

test('a store nothing was tallied in reports that, and no finding', () => {
  const report = triage.readDriftTriage(db, { arrival: { nowMs: NOW, hidden: nothingHidden }, nowMs: NOW });

  assert.deepEqual([report.collected, report.findings, report.accepted], [false, [], []]);
});
