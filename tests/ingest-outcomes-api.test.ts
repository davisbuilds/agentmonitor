import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, beforeEach } from 'node:test';
import type { Database } from 'better-sqlite3';
import type * as OutcomesModule from '../src/drift/ingest-outcomes.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-ingest-outcomes-api-'));
const dbPath = path.join(dir, 'test.db');
process.env.AGENTMONITOR_DB_PATH = dbPath;

let db: Database;
let closeDb: (() => void) | undefined;
let outcomes: typeof OutcomesModule;
let drainHookSpool: (directory: string) => unknown;
let resetCumulativeState: () => void;
let server: Server;
let baseUrl = '';

type Attrs = Record<string, string>;
const attributes = (attrs: Attrs) => Object.entries(attrs).map(([key, stringValue]) => ({ key, value: { stringValue } }));
const CODEX = { 'service.name': 'codex_exec', 'service.version': '0.179.0' };
let stamp = 0;
const logs = (resource: Attrs, records: Attrs[]) => ({
  resourceLogs: [{
    resource: { attributes: attributes(resource) },
    scopeLogs: [{ logRecords: records.map(attrs => ({ timeUnixNano: String(1798000000000000000n + BigInt(stamp++)), attributes: attributes(attrs) })) }],
  }],
});
const repeated = (count: number, attrs: Attrs) => Array.from({ length: count }, () => attrs);
const post = (route: string, body: unknown, contentType = 'application/json') => fetch(`${baseUrl}${route}`, {
  method: 'POST', headers: { 'content-type': contentType }, body: typeof body === 'string' ? body : JSON.stringify(body),
});
const stored = () => {
  outcomes.flushIngestOutcomes();
  return db.prepare(`
    SELECT harness, harness_version AS version, channel, name, outcome, SUM(count) AS count
    FROM harness_ingest_outcomes GROUP BY harness, harness_version, channel, name, outcome ORDER BY harness, channel, name, outcome
  `).all() as Array<{ harness: string; version: string; channel: string; name: string; outcome: string; count: number }>;
};
const rows = () => stored().map(row => [row.harness, row.channel, row.name, row.outcome, row.count]);
const events = () => db.prepare('SELECT COUNT(*) FROM events').pluck().get() as number;

before(async () => {
  const connection = await import('../src/db/connection.js');
  closeDb = connection.closeDb;
  const { initSchema } = await import('../src/db/schema.js');
  outcomes = await import('../src/drift/ingest-outcomes.js');
  ({ drainHookSpool } = await import('../src/import/hook-spool.js'));
  ({ resetCumulativeState } = await import('../src/otel/parser.js'));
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
  outcomes.flushIngestOutcomes();
  db.exec('DELETE FROM harness_ingest_outcomes; DELETE FROM events;');
  resetCumulativeState();
});

after(async () => {
  server.close();
  await once(server, 'close');
  closeDb?.();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('an OTEL log batch stores its mapped records as before and counts every record by name and outcome', async () => {
  const response = await post('/api/otel/v1/logs', logs(CODEX, [
    { 'event.name': 'codex.tool_result', 'conversation.id': 'c1', tool_name: 'shell' },
    { 'event.name': 'codex.user_prompt', 'conversation.id': 'c1' },
    { 'event.name': 'codex.startup_phase', 'conversation.id': 'c1' },
    { 'event.name': 'codex.startup_phase', 'conversation.id': 'c1' },
    { 'event.name': 'codex.sse_event', 'event.kind': 'response.output_text.delta', 'conversation.id': 'c1' },
    { 'event.name': 'codex.api_request', endpoint: '/models' },
    { operation: 'load' },
    { 'event.name': 'codex.api_request', 'conversation.id': 'c1', input_token_count: '-5' },
  ]));

  const body = await response.json() as { partialSuccess?: { rejectedLogRecords: number } };
  assert.deepEqual([response.status, body.partialSuccess?.rejectedLogRecords], [200, 1]);
  assert.equal(events(), 2);
  assert.deepEqual(stored(), [
    { harness: 'codex', version: '0.179.0', channel: 'otel_log', name: '', outcome: 'skipped', count: 1 },
    { harness: 'codex', version: '0.179.0', channel: 'otel_log', name: '(unnamed)', outcome: 'unmapped', count: 1 },
    { harness: 'codex', version: '0.179.0', channel: 'otel_log', name: 'codex.api_request', outcome: 'no_session', count: 1 },
    { harness: 'codex', version: '0.179.0', channel: 'otel_log', name: 'codex.api_request', outcome: 'refused', count: 1 },
    { harness: 'codex', version: '0.179.0', channel: 'otel_log', name: 'codex.startup_phase', outcome: 'unmapped', count: 2 },
    { harness: 'codex', version: '0.179.0', channel: 'otel_log', name: 'codex.tool_result', outcome: 'mapped', count: 1 },
    { harness: 'codex', version: '0.179.0', channel: 'otel_log', name: 'codex.user_prompt', outcome: 'mapped', count: 1 },
  ]);
});

test('an OTEL metric batch counts each point, and a point the ingest contract refuses is counted as refused, not mapped', async () => {
  const point = (value: number, attrs: Attrs) => ({ asDouble: value, attributes: attributes(attrs), timeUnixNano: String(1798000000000000000n + BigInt(stamp++)) });
  const session = { 'session.id': 's1' };
  const response = await post('/api/otel/v1/metrics', {
    resourceMetrics: [{
      resource: { attributes: attributes({ 'service.name': 'claude-code', 'service.version': '2.1.350' }) },
      scopeMetrics: [{
        metrics: [
          { name: 'claude_code.token.usage', sum: { aggregationTemporality: 1, dataPoints: [
            point(10, { ...session, type: 'input' }), point(12.5, { ...session, type: 'output' }), point(7, { ...session, type: 'reasoning' }), point(-3, { ...session, type: 'input' }),
          ] } },
          { name: 'claude_code.session.count', sum: { aggregationTemporality: 1, dataPoints: [point(1, session), point(1, session)] } },
          { name: 'claude_code.request.latency', histogram: { dataPoints: [{}, {}, {}] } },
          { name: 'claude_code.api.duration_ms', histogram: { dataPoints: [{}] } },
        ],
      }],
    }],
  });

  const body = await response.json() as { partialSuccess?: { rejectedDataPoints: number } };
  assert.deepEqual([response.status, body.partialSuccess?.rejectedDataPoints], [200, 2]);
  assert.equal(events(), 2);
  assert.deepEqual(rows(), [
    ['claude', 'otel_metric', '', 'skipped', 1],
    ['claude', 'otel_metric', 'claude_code.request.latency', 'unmapped', 3],
    ['claude', 'otel_metric', 'claude_code.session.count', 'unmapped', 2],
    ['claude', 'otel_metric', 'claude_code.token.usage', 'mapped', 1],
    ['claude', 'otel_metric', 'claude_code.token.usage', 'refused', 2],
    ['claude', 'otel_metric', 'claude_code.token.usage:reasoning', 'untyped', 1],
  ]);
});

test('a request refused whole is counted: protobuf, and a body that is not the JSON the route reads', async () => {
  const responses = [
    await post('/api/otel/v1/logs', 'binary', 'application/x-protobuf'),
    await post('/api/otel/v1/metrics', 'binary', 'application/x-protobuf'),
    await post('/api/otel/v1/logs', 'not json at all'),
    await post('/api/otel/v1/metrics', 'not json at all'),
    await post('/api/otel/v1/traces', 'binary', 'application/x-protobuf'),
    await post('/api/events/batch', { events: 'not a list' }),
  ];

  assert.deepEqual(responses.map(response => response.status), [415, 415, 400, 400, 415, 400]);
  assert.deepEqual(rows(), [
    ['other', 'event_post', '(unreadable)', 'refused', 1],
    ['other', 'otel_log', '(protobuf)', 'refused', 1],
    ['other', 'otel_log', '(unreadable)', 'refused', 1],
    ['other', 'otel_metric', '(protobuf)', 'refused', 1],
    ['other', 'otel_metric', '(unreadable)', 'refused', 1],
  ]);
});

const event = (overrides: Record<string, unknown> = {}) => ({
  session_id: 'hook-session', agent_type: 'claude_code', event_type: 'tool_use', tool_name: 'Bash', source: 'hook', ...overrides,
});

test('an event post is counted as its event type when taken and as the type and field when refused, alone or in a batch', async () => {
  const taken = await post('/api/events', event({ event_id: 'e1' }));
  const again = await post('/api/events', event({ event_id: 'e1' }));
  const refused = await post('/api/events', event({ tokens_in: -4 }));
  const nameless = await post('/api/events', { session_id: 's', event_type: 'tool_use' });
  const batch = await post('/api/events/batch', { events: [event({ agent_type: 'codex' }), event({ agent_type: 'codex', session_id: 7 }), event({ event_type: 'session_end' })] });

  assert.deepEqual([taken.status, again.status, refused.status, nameless.status, batch.status], [201, 200, 400, 400, 201]);
  assert.deepEqual(((await batch.json()) as { rejected: unknown[] }).rejected.length, 1);
  assert.deepEqual(rows(), [
    ['claude', 'event_post', 'session_end', 'mapped', 1],
    ['claude', 'event_post', 'tool_use', 'mapped', 2],
    ['claude', 'event_post', 'tool_use:tokens_in', 'refused', 1],
    ['codex', 'event_post', 'tool_use', 'mapped', 1],
    ['codex', 'event_post', 'tool_use:session_id', 'refused', 1],
    ['other', 'event_post', 'tool_use:agent_type', 'refused', 1],
  ]);
});

test('a spooled event post is counted when it is drained, as a post is', () => {
  const spool = path.join(dir, 'spool');
  fs.mkdirSync(spool, { mode: 0o700 });
  const write = (name: string, body: string) => fs.writeFileSync(path.join(spool, name), body, { mode: 0o600 });
  write('1762839000-a.json', JSON.stringify(event({ event_id: 'spooled-1' })));
  write('1762839001-b.json', JSON.stringify(event({ duration_ms: 'soon' })));
  write('1762839002-c.json', '{ not json');

  assert.deepEqual(drainHookSpool(spool), { ingested: 1, duplicates: 0, rejected: 2, errors: 0 });
  assert.deepEqual(rows(), [
    ['claude', 'event_post', 'tool_use', 'mapped', 1],
    ['claude', 'event_post', 'tool_use:duration_ms', 'refused', 1],
    ['other', 'event_post', '(unreadable)', 'refused', 1],
  ]);
});

test('a material dropped name reaches /api/health and the drift read on a store with no transcript tallied, and a listed one does not', async () => {
  await post('/api/otel/v1/logs', logs(CODEX, [
    ...repeated(60, { 'event.name': 'codex.tool_outcome', 'conversation.id': 'c1' }),
    ...repeated(300, { 'event.name': 'codex.startup_phase', 'conversation.id': 'c1' }),
    ...repeated(40, { 'event.name': 'codex.tool_result', 'conversation.id': 'c1', tool_name: 'shell' }),
  ]));
  outcomes.flushIngestOutcomes();
  const today = new Date().toISOString().slice(0, 10);

  const health = await (await fetch(`${baseUrl}/api/health`)).json() as { harness_drift: unknown };
  const drift = await (await fetch(`${baseUrl}/api/v2/harness-drift`)).json() as { collected: boolean; discards: OutcomesModule.HarnessDiscards[] };

  assert.deepEqual(health.harness_drift, {
    collected: false,
    total: 1,
    findings: [{
      harness: 'codex', signal: 'discarded_input', channel: 'otel_log', name: 'codex.tool_outcome', outcome: 'unmapped',
      first_seen_version: '0.179.0', first_seen_at: today, records: 60, share: 0.15, window_days: 14,
    }],
  });
  assert.equal(drift.collected, false);
  assert.deepEqual(drift.discards.map(group => [group.harness, group.channel, group.records, group.mapped, group.discarded]), [['codex', 'otel_log', 400, 40, 360]]);
  assert.deepEqual(drift.discards[0].discards.map(entry => [entry.name, entry.known, entry.material]), [
    ['codex.tool_outcome', false, true], ['codex.startup_phase', true, false],
  ]);
});

test('the triage report explains a dropped name, and its finding keeps one identity as its first day ages out', async () => {
  const { INGEST_MAPPING_REVISION } = await import('../src/drift/ingest-revision.js');
  const { readDriftTriage } = await import('../src/drift/triage.js');
  const { findingKey, findingLogLines, harnessDriftFindings } = await import('../src/drift/findings.js');
  const { readHarnessDrift } = await import('../src/drift/store.js');
  const NOW = Date.UTC(2026, 5, 15, 12);
  const DAY = 24 * 60 * 60_000;
  const seed = (nowMs: number, entries: OutcomesModule.IngestOutcomeEntry[]) => {
    const batch = new outcomes.IngestOutcomeBatch();
    for (const entry of entries) batch.add(entry);
    outcomes.recordIngestOutcomes(db, batch, INGEST_MAPPING_REVISION, nowMs);
  };
  const codexLog = (name: string, outcome: OutcomesModule.IngestOutcome, count: number, version = '0.180.0'): OutcomesModule.IngestOutcomeEntry => ({
    agentType: 'codex', version, channel: 'otel_log', name, outcome, count,
  });
  seed(NOW - 20 * DAY, [codexLog('codex.tool_outcome', 'unmapped', 3, '0.178.0')]);
  seed(NOW, [
    codexLog('codex.tool_outcome', 'unmapped', 90), codexLog('codex.tool_result', 'mapped', 10),
    { agentType: 'claude_code', channel: 'event_post', name: 'tool_use:tokens_in', outcome: 'refused', count: 70 },
  ]);

  const triage = readDriftTriage(db, { nowMs: NOW, ingest: {} });

  assert.deepEqual(triage.findings, [{
    harness: 'claude', signal: 'discarded_input', channel: 'event_post', name: 'tool_use:tokens_in', outcome: 'refused',
    first_seen_version: null, first_seen_at: '2026-06-15', records: 70, share: 1, window_days: 14,
    explanation: { versions: [{ version: null, records: 70 }], beside: [] },
  }, {
    harness: 'codex', signal: 'discarded_input', channel: 'otel_log', name: 'codex.tool_outcome', outcome: 'unmapped',
    first_seen_version: '0.178.0', first_seen_at: '2026-05-26', records: 90, share: 0.9, window_days: 14,
    explanation: {
      versions: [{ version: '0.180.0', records: 90 }],
      beside: [{ name: 'codex.tool_result', outcome: 'mapped', records: 10, share: 0.1, first_seen_day: '2026-06-15' }],
    },
  }]);
  assert.deepEqual(triage.discards.map(group => [group.harness, group.channel, group.records]), [['claude', 'event_post', 70], ['codex', 'otel_log', 100]]);

  const listed = readDriftTriage(db, {
    nowMs: NOW,
    ingest: {
      codex: { reviewed: '2026-06-15', entries: [{ channel: 'otel_log', outcome: 'unmapped', names: ['codex.tool_outcome'], note: 'Listed.' }] },
      claude: { reviewed: '2026-06-15', entries: [{ channel: 'event_post', outcome: 'refused', prefix: 'tool_use:', note: 'Listed.' }] },
    },
  });
  assert.deepEqual(listed.findings, []);

  const open = harnessDriftFindings(readHarnessDrift(db, undefined, { nowMs: NOW }, undefined, {}));
  db.prepare("DELETE FROM harness_ingest_outcomes WHERE day < '2026-06-10'").run();
  const later = harnessDriftFindings(readHarnessDrift(db, undefined, { nowMs: NOW }, undefined, {}));
  assert.deepEqual(later.map(finding => finding.first_seen_version), [null, '0.180.0']);
  assert.deepEqual(later.map(findingKey), open.map(findingKey));
  assert.deepEqual(open.map(findingKey), ['claude discarded_input event_post/refused/tool_use:tokens_in', 'codex discarded_input otel_log/unmapped/codex.tool_outcome']);
  assert.deepEqual(findingLogLines(open), [
    'input a harness sends is being dropped: claude event post tool_use:tokens_in (refused by the ingest contract, 70 in 14 days), codex OTEL log event codex.tool_outcome (no parser maps it, 90 in 14 days). `amon drift report` shows what arrives beside each; map the name in src/otel/parser.ts or the hook that posts it, or list it in src/otel/known-unused.ts.',
  ]);
});

test('the list shipped covers what a Codex run drops, and not a mapped name that arrives with no session', async () => {
  const point = () => ({ asInt: '1', timeUnixNano: String(1798000000000000000n + BigInt(stamp++)) });
  await post('/api/otel/v1/metrics', {
    resourceMetrics: [{
      resource: { attributes: attributes(CODEX) },
      scopeMetrics: [{
        metrics: [
          { name: 'codex.sqlite.init.count', sum: { aggregationTemporality: 1, dataPoints: Array.from({ length: 60 }, point) } },
          { name: 'exec_server_requests', sum: { aggregationTemporality: 1, dataPoints: Array.from({ length: 60 }, point) } },
          { name: 'codex.auth_storage.duration', histogram: { dataPoints: Array.from({ length: 60 }, () => ({})) } },
          { name: 'process.runtime.heap', sum: { aggregationTemporality: 1, dataPoints: Array.from({ length: 60 }, point) } },
        ],
      }],
    }],
  });
  await post('/api/otel/v1/logs', logs(CODEX, [
    ...repeated(60, { 'event.name': 'codex.startup_phase' }),
    ...repeated(60, { 'event.name': 'codex.turn_ttft' }),
    ...repeated(60, { 'event.name': 'codex.websocket_connect' }),
    ...repeated(60, { 'event.name': 'codex.guardian_probe_comparison', thread_id: 't1' }),
    ...repeated(60, { operation: 'load' }),
    ...repeated(60, { 'event.name': 'codex.api_request', endpoint: '/responses' }),
    ...repeated(60, { 'event.name': 'codex.sse_event', 'event.kind': 'keepalive', 'conversation.id': 'c1' }),
  ]));
  outcomes.flushIngestOutcomes();
  const { readIngestDiscards } = outcomes;
  const { KNOWN_UNUSED_INGEST } = await import('../src/otel/known-unused.js');

  const judged = readIngestDiscards(db, KNOWN_UNUSED_INGEST).flatMap(group => group.discards.map(entry => [group.channel, entry.name, entry.outcome, entry.material]));

  assert.deepEqual(judged.filter(entry => entry[3]), [
    ['otel_log', 'codex.api_request', 'no_session', true],
    ['otel_log', 'codex.sse_event:keepalive', 'unmapped', true],
    ['otel_metric', 'process.runtime.heap', 'unmapped', true],
  ]);
  assert.deepEqual(judged.filter(entry => !entry[3]).map(entry => entry[1]).sort(), [
    '(unnamed)', 'codex.auth_storage.duration', 'codex.guardian_probe_comparison', 'codex.sqlite.init.count',
    'codex.startup_phase', 'codex.turn_ttft', 'codex.websocket_connect', 'exec_server_requests',
  ]);
});
