import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, beforeEach } from 'node:test';
import type { Database } from 'better-sqlite3';
import type * as FindingsModule from '../src/drift/findings.js';
import type * as StoreModule from '../src/drift/store.js';
import type * as TallyModule from '../src/drift/tally.js';
import type { RecordTypeCatalog } from '../src/parser/record-types.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-harness-drift-findings-'));
const dbPath = path.join(dir, 'test.db');
process.env.AGENTMONITOR_DB_PATH = dbPath;

let db: Database;
let closeDb: (() => void) | undefined;
let findings: typeof FindingsModule;
let store: typeof StoreModule;
let tally: typeof TallyModule;
let server: Server;
let baseUrl = '';
let statsBroadcastPayload: () => Record<string, unknown>;
let catalogs: Record<'claude' | 'codex' | 'antigravity', RecordTypeCatalog>;

let stamped = 0;
function store_(harness: 'claude' | 'codex' | 'antigravity', key: string, rows: TallyModule.ObservationRow[]): void {
  store.replaceSourceObservations(db, {
    key, harness, fingerprint: 'f', tallyVersion: 1, talliedAt: new Date(Date.UTC(2026, 11, 24, 0, 0, stamped++)).toISOString(),
  }, rows);
}
const row = (kind: string, harnessVersion: string, at: string | null, count = 1): TallyModule.ObservationRow => ({
  kind, harnessVersion, count, firstAt: at, lastAt: at,
});

before(async () => {
  const connection = await import('../src/db/connection.js');
  closeDb = connection.closeDb;
  const { initSchema } = await import('../src/db/schema.js');
  findings = await import('../src/drift/findings.js');
  store = await import('../src/drift/store.js');
  tally = await import('../src/drift/tally.js');
  ({ statsBroadcastPayload } = await import('../src/api/stream.js'));
  const recordTypes = await import('../src/parser/record-types.js');
  catalogs = { claude: recordTypes.CLAUDE_RECORD_TYPES, codex: recordTypes.CODEX_RECORD_TYPES, antigravity: recordTypes.ANTIGRAVITY_RECORD_TYPES };
  const { createApp } = await import('../src/app.js');
  db = connection.getDb();
  assert.equal(path.resolve(db.name), path.resolve(dbPath));
  initSchema(db);
  server = createApp().listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(() => {
  assert.equal(path.resolve(db.name), path.resolve(dbPath));
  db.exec('DELETE FROM harness_observations; DELETE FROM harness_observation_sources;');
});

after(async () => {
  server.close();
  await once(server, 'close');
  closeDb?.();
  fs.rmSync(dir, { recursive: true, force: true });
});

function seedOneOfEachClass(): void {
  store_('claude', 'c1', [
    row('user', '2.1.300', '2026-10-23T10:00:00.000Z', 5),
    row('pr-link', '2.1.300', '2026-10-23T10:00:00.000Z'),
    row(tally.UNTYPED_KIND, '2.1.300', '2026-10-23T10:00:00.000Z'),
    row(tally.OVERFLOW_KIND, '2.1.300', '2026-10-23T10:00:00.000Z'),
    row('brand-new-record', '2.1.349', '2026-12-16T09:00:00.000Z', 2),
  ]);
  store_('claude', 'c2', [row('brand-new-record', '2.1.350', '2026-12-18T09:00:00.000Z', 3)]);
  store_('codex', 'x1', [row('response_item/brand_new_item', '0.180.0', '2026-12-01T10:00:02.000Z')]);
  store_('antigravity', 'a1', [
    row('transcript/FUTURE_STEP_TYPE', '', '2026-11-26T04:00:00.000Z'),
    row(`${tally.FIELD_KIND_PREFIX}future_drift_field`, '', '2026-11-26T04:00:00.000Z'),
  ]);
}

test('an unknown record kind is a finding that names its harness, first version and time', () => {
  seedOneOfEachClass();

  assert.deepEqual(findings.getHarnessDriftSummary(), {
    collected: true,
    total: 3,
    findings: [
      { harness: 'claude', signal: 'unknown_record_kind', record_kind: 'brand-new-record', first_seen_version: '2.1.349', first_seen_at: '2026-12-16T09:00:00.000Z', records: 5, sources: 2 },
      { harness: 'codex', signal: 'unknown_record_kind', record_kind: 'response_item/brand_new_item', first_seen_version: '0.180.0', first_seen_at: '2026-12-01T10:00:02.000Z', records: 1, sources: 1 },
      { harness: 'antigravity', signal: 'unknown_record_kind', record_kind: 'transcript/FUTURE_STEP_TYPE', first_seen_version: null, first_seen_at: '2026-11-26T04:00:00.000Z', records: 1, sources: 1 },
    ],
  });
});

test('known, untyped and overflow kinds and new keys on known records raise nothing', () => {
  store_('claude', 'c1', [
    row('user', '2.1.300', '2026-10-23T10:00:00.000Z'),
    row('pr-link', '2.1.300', '2026-10-23T10:00:00.000Z'),
    row(tally.UNTYPED_KIND, '2.1.300', '2026-10-23T10:00:00.000Z'),
    row(tally.OVERFLOW_KIND, '2.1.300', '2026-10-23T10:00:00.000Z'),
  ]);
  store_('antigravity', 'a1', [
    row('transcript/USER_INPUT', '', '2026-11-26T04:00:00.000Z'),
    row(`${tally.FIELD_KIND_PREFIX}future_drift_field`, '', '2026-11-26T04:00:00.000Z'),
  ]);

  assert.deepEqual(findings.getHarnessDriftSummary(), { collected: true, total: 0, findings: [] });
});

test('a store nothing has tallied reports that, not a clean result', () => {
  assert.deepEqual(findings.getHarnessDriftSummary(), { collected: false, total: 0, findings: [] });
});

test('a finding clears once its kind is catalogued, with no new tally', () => {
  seedOneOfEachClass();
  const catalogued = {
    ...catalogs,
    claude: { ...catalogs.claude, knownUnused: { ...catalogs.claude.knownUnused, 'brand-new-record': 'looked at; nothing the product uses' } },
  };

  const open = findings.harnessDriftFindings(store.readHarnessDrift(db, catalogued));

  assert.deepEqual(open.map(finding => finding.record_kind), ['response_item/brand_new_item', 'transcript/FUTURE_STEP_TYPE']);
});

test('a long list is cut to the newest findings and still counted whole', () => {
  store_('claude', 'c1', Array.from({ length: 30 }, (_, i) => row(`new-kind-${String(i).padStart(2, '0')}`, '2.1.349', `2026-12-${String(i + 1).padStart(2, '0')}T00:00:00.000Z`)));
  store_('claude', 'c2', [row('undated-kind', '', null)]);

  const summary = findings.getHarnessDriftSummary();

  assert.equal(summary.total, 31);
  assert.equal(summary.findings.length, findings.MAX_LISTED_FINDINGS);
  assert.equal(summary.findings[0].record_kind, 'new-kind-29');
  assert.equal(summary.findings.at(-1)?.record_kind, 'new-kind-10');
});

test('/api/health and the stats snapshot carry the summary, and a new tally shows at once', async () => {
  const health = async () => (await (await fetch(`${baseUrl}/api/health`)).json() as { harness_drift?: unknown }).harness_drift;
  assert.deepEqual(await health(), { collected: false, total: 0, findings: [] });
  assert.deepEqual(statsBroadcastPayload().harness_drift, { collected: false, total: 0, findings: [] });

  seedOneOfEachClass();

  const expected = findings.getHarnessDriftSummary();
  assert.equal(expected.total, 3);
  assert.deepEqual(await health(), expected);
  assert.deepEqual(statsBroadcastPayload().harness_drift, expected);
});

test('amon doctor warns when the server reports a finding, and names how many', async () => {
  const { runDoctor } = await import('../src/cli/doctor.js');
  let harnessDrift: unknown = { collected: true, total: 2, findings: [] };
  const fake = createServer((_request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ status: 'ok', startup: { ready: true, error: null }, build: { stale: false }, pricing: { unpriced_models: [] }, harness_drift: harnessDrift }));
  }).listen(0, '127.0.0.1');
  await once(fake, 'listening');
  try {
    const options = { url: `http://127.0.0.1:${(fake.address() as AddressInfo).port}`, env: { HOME: dir }, cwd: dir, packageRoot: dir };
    const withFindings = (await runDoctor(options)).checks.find(check => check.id === 'server');
    assert.ok(withFindings);
    assert.equal(withFindings.status, 'warn');
    assert.match(withFindings.summary, /2 harness drift finding\(s\)/);
    assert.equal((withFindings.details as { harness_drift_findings?: number }).harness_drift_findings, 2);

    harnessDrift = { collected: true, total: 0, findings: [] };
    const clean = (await runDoctor(options)).checks.find(check => check.id === 'server');
    assert.ok(clean);
    assert.equal(clean.status, 'pass');
    assert.equal((clean.details as { harness_drift_findings?: number }).harness_drift_findings, 0);
  } finally {
    fake.close();
    await once(fake, 'close');
  }
});

test('the report lists the versions a store has seen above the one whose release notes were read', async () => {
  const { readDriftTriage } = await import('../src/drift/triage.js');
  const { RELEASE_NOTES_READ } = await import('../src/drift/dispositions.js');
  store_('claude', 'c1', [row('user', '2.1.99', '2026-10-01T10:00:00.000Z'), row('user', '2.1.100', '2026-10-02T10:00:00.000Z')]);
  store_('claude', 'c2', [row('user', '2.1.350', '2026-09-01T10:00:00.000Z'), row('user', '2.1.101', '2026-12-20T10:00:00.000Z'), row('user', '', '2026-12-20T10:00:00.000Z')]);
  store_('codex', 'x1', [row('session_meta', '0.179.0', '2026-12-01T10:00:00.000Z')]);
  store_('antigravity', 'a1', [row('transcript/USER_INPUT', '', '2026-11-26T04:00:00.000Z')]);

  assert.deepEqual(readDriftTriage(db, { releaseNotesRead: { claude: '2.1.100', codex: '0.179.0' } }).new_versions, [
    { harness: 'claude', read_through: '2.1.100', versions: ['2.1.101', '2.1.350'] },
    { harness: 'codex', read_through: '0.179.0', versions: [] },
  ]);
  assert.deepEqual(readDriftTriage(db, { releaseNotesRead: {} }).new_versions, [
    { harness: 'claude', read_through: null, versions: ['2.1.99', '2.1.100', '2.1.101', '2.1.350'] },
    { harness: 'codex', read_through: null, versions: ['0.179.0'] },
  ]);

  const recorded = RELEASE_NOTES_READ.codex;
  RELEASE_NOTES_READ.codex = '0.178.0';
  try {
    assert.deepEqual(readDriftTriage(db).new_versions[1], { harness: 'codex', read_through: '0.178.0', versions: ['0.179.0'] });
  } finally {
    if (recorded === undefined) delete RELEASE_NOTES_READ.codex;
    else RELEASE_NOTES_READ.codex = recorded;
  }
});

test('the report takes Antigravity versions from the quota readings, since its transcripts name none', async () => {
  const { readDriftTriage } = await import('../src/drift/triage.js');
  const reading = db.prepare(`
    INSERT INTO provider_quota_bucket_history
      (provider, bucket_id, source, source_version, reset_raw, disabled, sampled_at, observed_until, start_reason)
    VALUES (?, 'gemini-5h', ?, ?, 'null', 0, ?, ?, 'initial')
  `);
  const at = '2026-12-20T10:00:00.000Z';
  store_('claude', 'c1', [row('user', '2.1.100', at)]);
  store_('antigravity', 'a1', [row('transcript/USER_INPUT', '', at)]);
  try {
    reading.run('antigravity', 'antigravity-cli-usage', '1.6.10', at, at);
    reading.run('antigravity', 'antigravity-statusline', '1.6.9', at, at);
    reading.run('antigravity', 'antigravity-statusline', '1.6.10', at, at);
    reading.run('antigravity', 'antigravity-cli-usage', '1.5.32', at, at);
    reading.run('antigravity', 'antigravity-cli-usage', null, at, at);
    reading.run('claude', 'claude-statusline', '9.9.9', at, at);

    assert.deepEqual(readDriftTriage(db, { releaseNotesRead: { claude: '2.1.100', antigravity: '1.6.6' } }).new_versions, [
      { harness: 'claude', read_through: '2.1.100', versions: [] },
      { harness: 'antigravity', read_through: '1.6.6', versions: ['1.6.9', '1.6.10'] },
    ]);

    db.exec('DELETE FROM harness_observations; DELETE FROM harness_observation_sources;');
    assert.deepEqual(readDriftTriage(db, { releaseNotesRead: { antigravity: '1.6.6' } }).new_versions, [
      { harness: 'antigravity', read_through: '1.6.6', versions: ['1.6.9', '1.6.10'] },
    ], 'an installed version is listed before any conversation is tallied');
  } finally {
    db.exec('DELETE FROM provider_quota_bucket_history');
  }
});
