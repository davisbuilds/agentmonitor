import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import {
  otelMappingSignature, parseOtelLogRecords, parseOtelLogs, parseOtelMetrics, resetCumulativeState,
  type OtelLogsPayload, type OtelMetricsPayload,
} from '../src/otel/parser.js';

type Attrs = Record<string, string>;
const attributes = (attrs: Attrs) => Object.entries(attrs).map(([key, stringValue]) => ({ key, value: { stringValue } }));
const CODEX = { 'service.name': 'codex_exec', 'service.version': '0.179.0' };
const CLAUDE = { 'service.name': 'claude-code', 'service.version': '2.1.350' };

function logs(resource: Attrs, records: Array<{ attrs: Attrs; severityText?: string; eventName?: string }>, scope?: string): OtelLogsPayload {
  return {
    resourceLogs: [{
      resource: { attributes: attributes(resource) },
      scopeLogs: [{
        ...(scope === undefined ? {} : { scope: { name: scope } }),
        logRecords: records.map(record => ({
          timeUnixNano: '1798000000000000000', severityText: record.severityText, eventName: record.eventName, attributes: attributes(record.attrs),
        })),
      }],
    }],
  };
}
const counted = (payload: OtelLogsPayload) => parseOtelLogRecords(payload).map(record => [record.name, record.outcome, record.event?.event_type ?? null]);

beforeEach(() => resetCumulativeState());

test('each log record is given one outcome: mapped with its event, skipped on purpose, unmapped, or without a session', () => {
  const payload = logs(CODEX, [
    { attrs: { 'event.name': 'codex.tool_result', 'conversation.id': 'c1', tool_name: 'shell' } },
    { attrs: { 'event.name': 'codex.startup_phase', 'conversation.id': 'c1' } },
    { attrs: { 'event.name': 'codex.sse_event', 'event.kind': 'response.output_text.delta', 'conversation.id': 'c1' } },
    { attrs: { 'event.name': 'codex.api_request', endpoint: '/models' } },
    { attrs: { 'event.name': 'codex.guardian_probe_comparison', thread_id: 't1' } },
    { attrs: { operation: 'load' }, severityText: 'WARN' },
  ]);

  assert.deepEqual(counted(payload), [
    ['codex.tool_result', 'mapped', 'tool_use'],
    ['codex.startup_phase', 'unmapped', null],
    ['codex.sse_event', 'skipped', null],
    ['codex.api_request:models', 'no_session', null],
    ['codex.guardian_probe_comparison', 'unmapped', null],
    [undefined, 'unmapped', null],
  ]);
  assert.deepEqual(parseOtelLogRecords(payload).map(record => [record.agentType, record.version, record.count]), Array(6).fill(['codex', '0.179.0', 1]));
  assert.deepEqual(parseOtelLogs(payload), parseOtelLogRecords(payload).flatMap(record => (record.event ? [record.event] : [])));
  assert.equal(parseOtelLogs(payload).length, 1);
});

test('a mapped name in a form nothing maps is counted under the name and the form, so a new form is not hidden by a known one', () => {
  const payload = logs(CODEX, [
    { attrs: { 'event.name': 'codex.websocket_event', 'event.kind': 'codex.rate_limits', 'conversation.id': 'c1' } },
    { attrs: { 'event.name': 'codex.sse_event', 'event.kind': 'keepalive', 'conversation.id': 'c1' } },
    { attrs: { 'event.name': 'codex.sse_event', 'event.kind': 'a kind with spaces / and a path', 'conversation.id': 'c1' } },
    { attrs: { 'event.name': 'codex.websocket_event', 'conversation.id': 'c1' } },
    { attrs: { 'event.name': 'codex.sse_event', 'event.kind': 'response.completed', 'conversation.id': 'c1' } },
    { attrs: { 'event.name': 'codex.sse_event', 'event.kind': 'response.brand_new', 'conversation.id': 'c1' } },
  ]);

  assert.deepEqual(counted(payload), [
    ['codex.websocket_event:codex.rate_limits', 'unmapped', null],
    ['codex.sse_event:keepalive', 'unmapped', null],
    ['codex.sse_event:other', 'unmapped', null],
    ['codex.websocket_event', 'unmapped', null],
    ['codex.sse_event', 'mapped', 'llm_response'],
    ['codex.sse_event', 'mapped', 'response'],
  ]);
});

test('the field OTLP gives events is passed on beside the name, and a record named only there stays unmapped as before', () => {
  const payload = logs(CODEX, [
    { attrs: { 'conversation.id': 'c1' }, eventName: 'codex.api_request' },
    { attrs: { 'event.name': 'codex.tool_result', 'conversation.id': 'c1' }, eventName: 'something.else' },
    { attrs: { operation: 'load' } },
  ]);

  assert.deepEqual(parseOtelLogRecords(payload).map(record => [record.name, record.nameField, record.outcome, record.event?.event_type ?? null]), [
    [undefined, 'codex.api_request', 'unmapped', null],
    ['codex.tool_result', 'something.else', 'mapped', 'tool_use'],
    [undefined, undefined, 'unmapped', null],
  ]);
});

test('a mapped record with no session is counted under the endpoint it names when that is a listed route, and every record carries the component that sent it', () => {
  const request = (endpoint?: string, session = false, name = 'codex.api_request') => ({
    attrs: { 'event.name': name, ...(endpoint === undefined ? {} : { endpoint }), ...(session ? { 'conversation.id': 'c1' } : {}) },
  });
  const payload = logs(CODEX, [
    request('/models'), request('/responses'), request(), request('/models', true),
    request('/responses/compact'), request('/responses/resp_0a1b2c3d'), request('/home/someone/taxes'), request('/users/jane_doe'), request('/deadbeefcafe'),
    request('models'), request('/Models'), request('/models/'), request('/'), request(''),
    { attrs: { operation: 'load' } }, { attrs: { operation: 'load' }, severityText: 'ERROR' },
  ], 'codex_otel.log_only');

  assert.deepEqual(parseOtelLogRecords(payload).map(record => [record.name, record.outcome, record.scope]), [
    ['codex.api_request:models', 'no_session', 'codex_otel.log_only'],
    ['codex.api_request:responses', 'no_session', 'codex_otel.log_only'],
    ['codex.api_request', 'no_session', 'codex_otel.log_only'],
    ['codex.api_request', 'mapped', 'codex_otel.log_only'],
    ...Array.from({ length: 10 }, () => ['codex.api_request:other', 'no_session', 'codex_otel.log_only']),
    [undefined, 'unmapped', 'codex_otel.log_only'],
    [undefined, 'no_session', 'codex_otel.log_only'],
  ]);
  assert.equal(parseOtelLogRecords(logs(CODEX, [request('/models')]))[0].scope, undefined);
  assert.deepEqual(
    parseOtelLogRecords(logs({ 'service.name': 'claude-code' }, [request('/models', false, 'claude_code.api_request')])).map(record => [record.name, record.outcome]),
    [['claude_code.api_request:models', 'no_session']],
  );
});

test('an endpoint that is not text is counted as other and loses nothing beside it', () => {
  const valued = (value: unknown) => ({ attributes: [{ key: 'event.name', value: { stringValue: 'codex.api_request' } }, { key: 'endpoint', value }] });
  const payload = {
    resourceLogs: [{
      resource: { attributes: attributes(CODEX) },
      scopeLogs: [{
        logRecords: [
          valued({ stringValue: 5 }), valued({ stringValue: null }), valued({ intValue: '7' }), valued({ arrayValue: { values: [] } }), valued({}), valued(undefined),
          { attributes: attributes({ 'event.name': 'codex.tool_result', 'conversation.id': 'c1', tool_name: 'shell' }) },
        ],
      }],
    }],
  } as unknown as OtelLogsPayload;

  assert.deepEqual(parseOtelLogRecords(payload).map(record => [record.name, record.outcome]), [
    ['codex.api_request:other', 'no_session'], ['codex.api_request', 'no_session'], ['codex.api_request:other', 'no_session'],
    ['codex.api_request', 'no_session'], ['codex.api_request', 'no_session'], ['codex.api_request', 'no_session'],
    ['codex.tool_result', 'mapped'],
  ]);
});

test('an attribute with no value reads as absent, so one malformed attribute does not lose the batch', () => {
  const bare = (keys: string[]) => keys.map(key => ({ key })) as unknown as ReturnType<typeof attributes>;
  const payload: OtelLogsPayload = {
    resourceLogs: [{
      resource: { attributes: [...attributes({ 'service.name': 'codex_exec' }), ...bare(['service.version'])] },
      scopeLogs: [{
        logRecords: [
          { timeUnixNano: '1798000000000000000', attributes: [...attributes({ 'event.name': 'codex.tool_result', 'conversation.id': 'c1' }), ...bare(['app.version', 'tool_name'])] },
          { timeUnixNano: '1798000000000000001', attributes: [...attributes({ 'event.name': 'codex.event_msg' }), ...bare(['type', 'conversation.id'])] },
          { timeUnixNano: '1798000000000000002', attributes: bare(['event.name', 'name']) },
        ],
      }],
    }],
  };

  assert.deepEqual(parseOtelLogRecords(payload).map(record => [record.name, record.outcome, record.version]), [
    ['codex.tool_result', 'mapped', undefined], ['codex.event_msg', 'unmapped', undefined], [undefined, 'unmapped', undefined],
  ]);
  const metricPayload = metrics({ 'service.name': 'claude-code' }, [{ name: 'claude_code.token.usage', points: [{ value: 5, attrs: { 'session.id': 's1', type: 'input' } }] }]);
  const operational = metrics(CODEX, [{ name: 'codex.memory.startup', points: [{ value: 1, attrs: { state: 'succeeded' } }] }]);
  (operational.resourceMetrics![0].scopeMetrics![0].metrics![0].sum!.dataPoints[0].attributes as unknown[]).push(...bare(['extra']));
  assert.deepEqual(tally(operational).outcomes, [['codex.memory.startup', 'mapped', 1]]);
  const withBody = logs(CODEX, [{ attrs: { 'event.name': 'codex.tool_result', 'conversation.id': 'c1' } }]);
  (withBody.resourceLogs![0].scopeLogs![0].logRecords![0] as { body?: unknown }).body = {
    kvlistValue: { values: [{ key: 'empty' }, { key: 'nested', value: { kvlistValue: { values: [{ key: 'empty' }] } } }, { key: 'list', value: { arrayValue: { values: [undefined, { stringValue: 'kept' }] } } }] },
  };
  assert.deepEqual(parseOtelLogRecords(withBody).map(record => [record.name, record.outcome]), [['codex.tool_result', 'mapped']]);
  metricPayload.resourceMetrics![0].resource!.attributes!.push(...bare(['service.version', 'session.id']));
  (metricPayload.resourceMetrics![0].scopeMetrics![0].metrics![0].sum!.dataPoints[0].attributes as unknown[]).push(...bare(['model']));
  assert.deepEqual(tally(metricPayload).usage, [['claude_code.token.usage', 'mapped', 1]]);
});

test('Claude Code log records are counted the same way, with the version the record names when the resource names none', () => {
  const payload = logs({ 'service.name': 'claude-code' }, [
    { attrs: { 'event.name': 'claude_code.api_request', 'session.id': 's1', 'app.version': '2.1.349' } },
    { attrs: { 'event.name': 'claude_code.response', 'session.id': 's1' } },
    { attrs: { 'event.name': 'claude_code.tool_decision', 'session.id': 's1' } },
    { attrs: { 'event.name': 'claude_code.user_prompt' } },
  ]);

  assert.deepEqual(parseOtelLogRecords(payload).map(record => [record.agentType, record.version, record.name, record.outcome]), [
    ['claude_code', '2.1.349', 'claude_code.api_request', 'mapped'],
    ['claude_code', undefined, 'claude_code.response', 'skipped'],
    ['claude_code', undefined, 'claude_code.tool_decision', 'unmapped'],
    ['claude_code', undefined, 'claude_code.user_prompt', 'no_session'],
  ]);
});

interface Point { value?: number; attrs?: Attrs; time?: string }
type Shape = 'sum' | 'gauge' | 'histogram' | 'exponentialHistogram' | 'summary';
function metrics(resource: Attrs, entries: Array<{ name: string; shape?: Shape; cumulative?: boolean; points: Point[] }>): OtelMetricsPayload {
  return {
    resourceMetrics: [{
      resource: { attributes: attributes(resource) },
      scopeMetrics: [{
        metrics: entries.map(entry => {
          const dataPoints = entry.points.map((point, index) => ({
            asDouble: point.value ?? 1, attributes: attributes(point.attrs ?? {}),
            timeUnixNano: point.time ?? String(1798000000000000000n + BigInt(index)), startTimeUnixNano: '1797000000000000000',
          }));
          const shape = entry.shape ?? 'sum';
          return { name: entry.name, [shape]: shape === 'sum' ? { dataPoints, aggregationTemporality: entry.cumulative ? 2 : 1 } : { dataPoints } };
        }),
      }],
    }],
  } as OtelMetricsPayload;
}
const tally = (payload: OtelMetricsPayload) => {
  const parsed = parseOtelMetrics(payload);
  return {
    parsed,
    outcomes: parsed.outcomes.map(entry => [entry.name, entry.outcome, entry.count]).sort(),
    usage: parsed.usage.map(delta => [delta.counted.name, delta.counted.outcome, delta.counted.count]),
  };
};

test('each metric data point is given one outcome, and a histogram is counted once for each point it holds', () => {
  const { outcomes, usage, parsed } = tally(metrics(CODEX, [
    { name: 'codex.sqlite.init.count', points: [{}, {}, {}] },
    { name: 'codex.turn.e2e_duration_ms', points: [{}] },
    { name: 'codex.usage.total', points: [{}, {}] },
    { name: 'codex.memory.startup', points: [{ attrs: { state: 'succeeded' } }] },
    { name: 'codex.auth_storage.duration', shape: 'histogram', points: [{}, {}, {}, {}] },
    { name: 'codex.tools.registered', shape: 'exponentialHistogram', points: [{}, {}] },
    { name: 'codex.thread.started', shape: 'summary', points: [{}] },
    { name: 'codex.startup.phase.duration_ms', shape: 'histogram', points: [{}, {}, {}] },
    { name: 'codex.turn.token_usage', shape: 'histogram', points: [{}] },
    { name: 'codex.retry.count', shape: 'histogram', points: [{}, {}] },
    { name: 'codex.memory.startup', shape: 'exponentialHistogram', points: [{}, {}, {}] },
    { name: 'codex.empty', points: [] },
  ]));

  assert.deepEqual(outcomes, [
    ['codex.auth_storage.duration', 'unmapped', 4],
    ['codex.memory.startup', 'mapped', 1],
    ['codex.memory.startup:histogram', 'unmapped', 3],
    ['codex.retry.count:histogram', 'unmapped', 2],
    ['codex.sqlite.init.count', 'unmapped', 3],
    ['codex.startup.phase.duration_ms', 'skipped', 3],
    ['codex.thread.started', 'unmapped', 1],
    ['codex.tools.registered', 'unmapped', 2],
    ['codex.turn.e2e_duration_ms', 'skipped', 1],
    ['codex.turn.token_usage', 'skipped', 1],
    ['codex.usage.total', 'skipped', 2],
  ]);
  assert.deepEqual(usage, []);
  assert.deepEqual(parsed.outcomes.map(entry => [entry.agentType, entry.version]), Array(11).fill(['codex', '0.179.0']));
  assert.deepEqual(parsed.dropped, { 'codex.sqlite.init.count': 3, 'codex.turn.e2e_duration_ms': 1 });
  assert.equal(parsed.operational.length, 1);
});

test('a usage point counts as mapped, as untyped under its type, as sessionless, or as refused, in that order of precedence', () => {
  const session = { 'session.id': 's1' };
  const { outcomes, usage, parsed } = tally(metrics(CLAUDE, [
    { name: 'claude_code.token.usage', points: [
      { value: 10, attrs: { ...session, type: 'input' } },
      { value: 11, attrs: { ...session, type: 'cacheRead' } },
      { value: 12, attrs: { ...session, type: 'reasoning' } },
      { value: 13, attrs: { ...session } },
      { value: 14, attrs: { ...session, type: 'a type / with a path' } },
      { value: 15, attrs: { type: 'reasoning' } },
      { value: -1, attrs: { ...session, type: 'input' } },
    ] },
    { name: 'claude_code.cost.usage', points: [{ value: 0.5, attrs: { ...session } }] },
    { name: 'gen_ai.client.token.usage', shape: 'histogram', points: [{}, {}] },
  ]));

  assert.deepEqual(usage, [
    ['claude_code.token.usage', 'mapped', 1],
    ['claude_code.token.usage', 'mapped', 1],
    ['claude_code.token.usage:reasoning', 'untyped', 1],
    ['claude_code.token.usage', 'untyped', 1],
    ['claude_code.token.usage:other', 'untyped', 1],
    ['claude_code.token.usage', 'no_session', 1],
    ['claude_code.cost.usage', 'mapped', 1],
  ]);
  assert.deepEqual(outcomes, [['claude_code.token.usage', 'refused', 1], ['gen_ai.client.token.usage:histogram', 'unmapped', 2]]);
  assert.deepEqual([...new Set(parsed.usage.map(delta => delta.metric_name))], ['claude_code.token.usage', 'claude_code.cost.usage']);
  assert.deepEqual(parsed.usage.map(delta => delta.tokens_in_delta), [10, 0, 12, 13, 14, 15, 0]);
  assert.deepEqual(parsed.refused, { count: 1, metrics: ['claude_code.token.usage'] });
});

test('a cumulative point that adds nothing is still counted, so the count does not depend on how busy a counter was', () => {
  const point = { value: 40, attrs: { 'session.id': 's1', type: 'input' } };
  const first = tally(metrics(CLAUDE, [{ name: 'claude_code.token.usage', cumulative: true, points: [point] }]));
  const repeated = tally(metrics(CLAUDE, [
    { name: 'claude_code.token.usage', cumulative: true, points: [point, { value: -2, attrs: point.attrs, time: '1798000000000000009' }] },
    { name: 'codex.memory.startup', cumulative: true, points: [{ value: 0, attrs: { state: 'succeeded' } }] },
  ]));

  assert.deepEqual([first.usage, first.outcomes], [[['claude_code.token.usage', 'mapped', 1]], []]);
  assert.deepEqual([repeated.usage, repeated.outcomes], [[], [
    ['claude_code.token.usage', 'mapped', 1], ['claude_code.token.usage', 'refused', 1], ['codex.memory.startup', 'mapped', 1],
  ]]);
});

test('the mapping revision is a digest of the read revision and everything the parsers decide by', async () => {
  const { createHash } = await import('node:crypto');
  const { INGEST_MAPPING_REVISION } = await import('../src/drift/ingest-revision.js');
  const signature = otelMappingSignature();
  const tables = JSON.parse(signature) as unknown[];
  const holds = (check: (table: unknown) => boolean) => tables.some(check);
  const maps = (key: string, value: string) => holds(table => typeof table === 'object' && table !== null && (table as Record<string, unknown>)[key] === value);
  const lists = (value: string) => holds(table => Array.isArray(table) && table.includes(value));

  assert.equal(INGEST_MAPPING_REVISION, createHash('sha256').update(`2\n${signature}`).digest('hex').slice(0, 12));
  assert.deepEqual([
    maps('codex.tool_result', 'tool_use'), maps('claude_code.api_request', 'llm_request'), maps('user_prompt_submit', 'user_prompt'),
    lists('claude_code.response'), lists('response.output_item.added'), lists('codex.sse_event'), lists('claude_code.token.usage'),
    lists('claude_code.cost.usage'), lists('cacheCreation'), lists('codex.memory.'), maps('/models', 'models'),
  ], Array(11).fill(true));

  for (const part of ['codex.tool_result', 'claude_code.api_request', 'claude_code.response', 'response.output_item.added', 'cacheCreation', '_ms$', 'codex\\\\.usage', 'retry|error|fallback', 'user_prompt_submit']) {
    assert.ok(signature.includes(part), part);
  }
  assert.equal(signature, otelMappingSignature());
});
