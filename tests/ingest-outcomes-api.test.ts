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
const logs = (resource: Attrs, records: Attrs[], scope?: string, eventName?: string) => ({
  resourceLogs: [{
    resource: { attributes: attributes(resource) },
    scopeLogs: [{
      ...(scope === undefined ? {} : { scope: { name: scope } }),
      logRecords: records.map(attrs => ({ timeUnixNano: String(1798000000000000000n + BigInt(stamp++)), eventName, attributes: attributes(attrs) })),
    }],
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
    { harness: 'codex', version: '0.179.0', channel: 'otel_log', name: 'codex.api_request', outcome: 'refused', count: 1 },
    { harness: 'codex', version: '0.179.0', channel: 'otel_log', name: 'codex.api_request:models', outcome: 'no_session', count: 1 },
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
            point(2.5, { ...session, type: 'reasoning' }),
          ] } },
          { name: 'claude_code.session.count', sum: { aggregationTemporality: 1, dataPoints: [point(1, session), point(1, session)] } },
          { name: 'claude_code.request.latency', histogram: { dataPoints: [{}, {}, {}] } },
          { name: 'claude_code.api.duration_ms', histogram: { dataPoints: [{}] } },
        ],
      }],
    }],
  });

  const body = await response.json() as { partialSuccess?: { rejectedDataPoints: number } };
  assert.deepEqual([response.status, body.partialSuccess?.rejectedDataPoints], [200, 3]);
  assert.equal(events(), 2);
  assert.deepEqual(rows(), [
    ['claude', 'otel_metric', '', 'skipped', 1],
    ['claude', 'otel_metric', 'claude_code.request.latency', 'unmapped', 3],
    ['claude', 'otel_metric', 'claude_code.session.count', 'unmapped', 2],
    ['claude', 'otel_metric', 'claude_code.token.usage', 'mapped', 1],
    ['claude', 'otel_metric', 'claude_code.token.usage', 'refused', 3],
    ['claude', 'otel_metric', 'claude_code.token.usage:reasoning', 'untyped', 1],
  ]);
});

test('a request nothing could be read from is counted: protobuf, a body that is not JSON, JSON without the list the route reads, and one over the size limit', async () => {
  const responses = [
    await post('/api/otel/v1/logs', 'binary', 'application/x-protobuf'),
    await post('/api/otel/v1/metrics', 'binary', 'application/x-protobuf'),
    await post('/api/otel/v1/logs', 'not json at all'),
    await post('/api/otel/v1/metrics', 'not json at all'),
    await post('/api/otel/v1/traces', 'binary', 'application/x-protobuf'),
    await post('/api/events/batch', { events: 'not a list' }),
    await post('/api/events', 'not json at all'),
    await post('/api/events', [event()]),
    await post('/api/otel/v1/logs', { resource_logs: [] }),
    await post('/api/otel/v1/logs', [{ resourceLogs: [] }]),
    await post('/api/otel/v1/metrics', { resourceMetric: [] }),
    await post('/api/otel/v1/logs', { resourceLogs: null }),
    await post('/api/otel/v1/logs', {}),
    await post('/api/otel/v1/logs', { resourceLogs: [] }),
    await post('/api/otel/v1/metrics', {}),
    await post('/api/events', JSON.stringify({ ...event(), padding: 'x'.repeat(1024 * 1024) })),
    await post('/api/events/batch/', JSON.stringify({ events: [], padding: 'x'.repeat(1024 * 1024) })),
    await post('/api/otel/v1/logs', JSON.stringify({ resourceLogs: [], padding: 'x'.repeat(5 * 1024 * 1024) })),
    await post('/api/otel/v1/metrics', JSON.stringify({ resourceMetrics: [], padding: 'x'.repeat(5 * 1024 * 1024) })),
    await post('/api/otel/v1/traces', JSON.stringify({ resourceSpans: [], padding: 'x'.repeat(5 * 1024 * 1024) })),
  ];

  assert.deepEqual(responses.map(response => response.status), [415, 415, 400, 400, 415, 400, 400, 400, 200, 200, 200, 200, 200, 200, 200, 413, 413, 413, 413, 413]);
  assert.deepEqual(rows(), [
    ['other', 'event_post', '(too_large)', 'refused', 2],
    ['other', 'event_post', '(unreadable)', 'refused', 3],
    ['other', 'otel_log', '(protobuf)', 'refused', 1],
    ['other', 'otel_log', '(too_large)', 'refused', 1],
    ['other', 'otel_log', '(unreadable)', 'refused', 4],
    ['other', 'otel_metric', '(protobuf)', 'refused', 1],
    ['other', 'otel_metric', '(too_large)', 'refused', 1],
    ['other', 'otel_metric', '(unreadable)', 'refused', 2],
  ]);
});

test('a malformed attribute or a version that is not text neither fails the request nor blocks the counts behind it', async () => {
  const record = (attrs: unknown[]) => ({ timeUnixNano: String(1798000000000000000n + BigInt(stamp++)), attributes: attrs });
  const text = (key: string, stringValue: unknown) => ({ key, value: { stringValue } });
  const send = (resource: unknown[], records: unknown[]) => post('/api/otel/v1/logs', { resourceLogs: [{ resource: { attributes: resource }, scopeLogs: [{ logRecords: records }] }] });
  const responses = [
    await send([text('service.name', 'codex_exec'), { key: 'service.version' }], [
      record([text('event.name', 'codex.tool_result'), text('conversation.id', 'c1'), text('tool_name', 'shell'), { key: 'app.version', value: null }]),
      record([text('event.name', 'codex.event_msg'), { key: 'type' }]),
    ]),
    await send([text('service.name', 'codex_exec'), text('service.version', true)], [record([text('event.name', 'codex.startup_phase')])]),
    await send([text('service.name', 'codex_exec'), text('service.version', null)], [record([text('name', null), text('app.version', null)])]),
    await send([text('service.name', 'codex_exec'), text('service.version', '0.179.0')], [record([text('event.name', 'codex.startup_phase')])]),
  ];

  assert.deepEqual(responses.map(response => response.status), [200, 200, 200, 200]);
  assert.equal(events(), 1);
  assert.deepEqual(stored().map(row => [row.version, row.name, row.outcome, row.count]), [
    ['', '(unnamed)', 'unmapped', 1],
    ['', 'codex.event_msg', 'unmapped', 1],
    ['', 'codex.startup_phase', 'unmapped', 1],
    ['0.179.0', 'codex.startup_phase', 'unmapped', 1],
    ['', 'codex.tool_result', 'mapped', 1],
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
    ['other', 'event_post', 'agent_type', 'refused', 1],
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

test('a spooled post that cannot be set aside is counted once it is handled, not on every drain that meets it', () => {
  const spool = path.join(dir, 'spool-stuck');
  fs.mkdirSync(spool, { mode: 0o700 });
  fs.writeFileSync(path.join(spool, '1762839000-a.json'), JSON.stringify(event({ duration_ms: 'soon' })), { mode: 0o600 });
  fs.writeFileSync(path.join(spool, 'rejected'), 'a file where the directory goes');

  assert.deepEqual(drainHookSpool(spool), { ingested: 0, duplicates: 0, rejected: 0, errors: 1 });
  assert.deepEqual(drainHookSpool(spool), { ingested: 0, duplicates: 0, rejected: 0, errors: 1 });
  assert.deepEqual(rows(), []);

  fs.rmSync(path.join(spool, 'rejected'));
  assert.deepEqual(drainHookSpool(spool), { ingested: 0, duplicates: 0, rejected: 1, errors: 0 });
  assert.deepEqual(rows(), [['claude', 'event_post', 'tool_use:duration_ms', 'refused', 1]]);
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
  assert.equal(triage.discards_unjudged, 0);
  db.prepare("UPDATE harness_ingest_outcomes SET revision = 'an-older-build' WHERE name = 'codex.tool_result'").run();
  assert.equal(readDriftTriage(db, { nowMs: NOW, ingest: {} }).discards_unjudged, 10);
  db.prepare("UPDATE harness_ingest_outcomes SET revision = ? WHERE name = 'codex.tool_result'").run(INGEST_MAPPING_REVISION);

  const listed = readDriftTriage(db, {
    nowMs: NOW,
    ingest: {
      codex: { reviewed: '2026-06-15', entries: [{ channel: 'otel_log', outcome: 'unmapped', names: ['codex.tool_outcome'], note: 'Listed.' }] },
      claude: { reviewed: '2026-06-15', entries: [{ channel: 'event_post', outcome: 'refused', names: ['tool_use:tokens_in'], note: 'Listed.' }] },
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
    'input a harness sends is being dropped or misread: claude event post tool_use:tokens_in (refused, 70 in 14 days), codex OTEL log event codex.tool_outcome (not mapped, 90 in 14 days). `amon drift report` shows what arrives beside each and says what to change.',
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
    ['otel_log', '(unnamed)', 'unmapped', true],
    ['otel_log', 'codex.api_request:responses', 'no_session', true],
    ['otel_log', 'codex.sse_event:keepalive', 'unmapped', true],
    ['otel_metric', 'process.runtime.heap', 'unmapped', true],
  ]);

  await post('/api/otel/v1/metrics', {
    resourceMetrics: [{
      resource: { attributes: attributes(CODEX) },
      scopeMetrics: [{
        metrics: [
          { name: 'codex.memory.startup', sum: { aggregationTemporality: 1, dataPoints: [point()] } },
          { name: 'codex.memory.startup', histogram: { dataPoints: Array.from({ length: 60 }, () => ({})) } },
          { name: 'codex.api_request.error.duration', histogram: { dataPoints: Array.from({ length: 60 }, () => ({})) } },
        ],
      }],
    }],
  });
  outcomes.flushIngestOutcomes();
  const raised = readIngestDiscards(db, KNOWN_UNUSED_INGEST).flatMap(group => group.discards.filter(entry => entry.material).map(entry => entry.name));
  assert.deepEqual(raised.filter(name => name.endsWith(':histogram')), ['codex.memory.startup:histogram']);
  assert.deepEqual(judged.filter(entry => !entry[3]).map(entry => entry[1]).sort(), [
    'codex.auth_storage.duration', 'codex.guardian_probe_comparison', 'codex.sqlite.init.count',
    'codex.startup_phase', 'codex.turn_ttft', 'codex.websocket_connect', 'exec_server_requests',
  ]);
});

test('Codex diagnostics are known only by the exact log name and outcome observed', async () => {
  const { KNOWN_UNUSED_INGEST } = await import('../src/otel/known-unused.js');
  await post('/api/otel/v1/logs', logs(CODEX, [
    { 'event.name': 'codex.agent_communication', state: 'receive' },
    { 'event.name': 'codex.plugins.archive_verification', outcome: 'verified' },
    { 'event.name': 'codex.sandbox_outcome', 'conversation.id': 'c1', call_id: 'call', outcome: 'allowed' },
    { 'event.name': 'codex.skill_invocation', 'conversation.id': 'c1', 'skill.invocation_type': 'explicit' },
    { 'event.name': 'codex.plugins.future_event' },
  ]));
  await post('/api/otel/v1/logs', logs(CODEX, [{}], 'codex_otel::provider'));
  outcomes.flushIngestOutcomes();
  const entries = outcomes.readIngestDiscards(db, KNOWN_UNUSED_INGEST).flatMap(group => group.discards);
  assert.deepEqual(entries.filter(entry => entry.known).map(entry => entry.name).sort(), [
    '(unnamed):codex_otel::provider', 'codex.agent_communication', 'codex.plugins.archive_verification',
    'codex.sandbox_outcome', 'codex.skill_invocation',
  ]);
  assert.deepEqual(entries.filter(entry => !entry.known).map(entry => entry.name), ['codex.plugins.future_event']);
  assert.equal(events(), 0);
});

test('what Codex sends when it is only launched raises nothing, and the same records from the component its events come from do', async () => {
  const { readIngestDiscards } = outcomes;
  const { KNOWN_UNUSED_INGEST } = await import('../src/otel/known-unused.js');
  const judged = () => {
    outcomes.flushIngestOutcomes();
    return readIngestDiscards(db, KNOWN_UNUSED_INGEST).flatMap(group => group.discards.map(entry => [entry.name, entry.outcome, entry.known, entry.material]));
  };
  const lookup = { 'event.name': 'codex.api_request', endpoint: '/models', attempt: '0' };
  await post('/api/otel/v1/logs', logs(CODEX, repeated(60, lookup), 'codex_otel.log_only'));
  await post('/api/otel/v1/logs', logs(CODEX, repeated(60, {}), 'codex_otel::metrics::client', 'event otel/src/metrics/client.rs:214'));
  await post('/api/otel/v1/logs', logs(CODEX, repeated(60, { operation: 'load' }), 'codex_otel::auth_storage', 'event core/src/auth_storage.rs:88'));

  const failed = (scope: string) => ({
    resourceLogs: [{
      resource: { attributes: attributes(CODEX) },
      scopeLogs: [{ scope: { name: scope }, logRecords: repeated(60, {}).map(() => ({ timeUnixNano: String(1798000000000000000n + BigInt(stamp++)), severityText: 'ERROR', attributes: attributes({ operation: 'load' }) })) }],
    }],
  });
  await post('/api/otel/v1/logs', failed('codex_otel::auth_storage'));
  await post('/api/otel/v1/logs', failed('codex_otel::metrics::client'));

  assert.equal(events(), 0);
  assert.deepEqual(judged(), [
    ['(unnamed):codex_otel::auth_storage', 'no_session', true, false],
    ['(unnamed):codex_otel::auth_storage', 'unmapped', true, false],
    ['(unnamed):codex_otel::metrics::client', 'no_session', true, false],
    ['(unnamed):codex_otel::metrics::client', 'unmapped', true, false],
    ['codex.api_request:models', 'no_session', true, false],
  ]);

  await post('/api/otel/v1/logs', failed('codex_otel.log_only'));

  await post('/api/otel/v1/logs', logs(CODEX, repeated(60, { tool_name: 'shell' }), 'codex_otel.log_only', 'event otel/src/events.rs:40'));
  await post('/api/otel/v1/logs', logs(CODEX, repeated(60, { 'event.name': 'codex.api_request', endpoint: '/responses/resp_0a1b2c3d' }), 'codex_otel.log_only'));
  await post('/api/otel/v1/logs', logs(CODEX, repeated(60, { 'event.name': 'codex.api_request' }), 'codex_otel.log_only'));
  assert.deepEqual(judged().filter(entry => entry[3]), [
    ['(unnamed):codex_otel.log_only', 'no_session', false, true],
    ['(unnamed):codex_otel.log_only', 'unmapped', false, true],
    ['codex.api_request', 'no_session', false, true],
    ['codex.api_request:other', 'no_session', false, true],
  ]);
});

test('a request whose endpoint is not text is answered as before and its other records are stored', async () => {
  const before = events();
  const response = await post('/api/otel/v1/logs', {
    resourceLogs: [{
      resource: { attributes: attributes(CODEX) },
      scopeLogs: [{
        logRecords: [
          { timeUnixNano: String(1798000000000000000n + BigInt(stamp++)), attributes: [{ key: 'event.name', value: { stringValue: 'codex.api_request' } }, { key: 'endpoint', value: { stringValue: 5 } }] },
          { timeUnixNano: String(1798000000000000000n + BigInt(stamp++)), attributes: [{ key: 'event.name', value: { stringValue: 'codex.api_request' } }, { key: 'endpoint', value: { stringValue: null } }] },
          { timeUnixNano: String(1798000000000000000n + BigInt(stamp++)), attributes: attributes({ 'event.name': 'codex.tool_result', 'conversation.id': 'endpoint-c1', tool_name: 'shell' }) },
        ],
      }],
    }],
  });

  assert.equal(response.status, 200);
  assert.equal(events(), before + 1);
});
