import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';

import { projectTraceQuality } from '../src/trace-quality/projection.js';
import type { TraceQualityProjectionInput } from '../src/trace-quality/projection.js';
import type { closeDb as closeDbType, getDb as getDbType } from '../src/db/connection.js';
import type { initSchema as initSchemaType } from '../src/db/schema.js';

let tempDir = '';
let initSchema: typeof initSchemaType;
let closeDb: typeof closeDbType;
let getDb: typeof getDbType;

before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-trace-quality-projection-'));
  process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'trace-quality.db');

  const schema = await import('../src/db/schema.js');
  const dbModule = await import('../src/db/connection.js');
  initSchema = schema.initSchema;
  closeDb = dbModule.closeDb;
  getDb = dbModule.getDb;

  initSchema();
});

after(() => {
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function toolResultFixture(result?: Record<string, unknown>): TraceQualityProjectionInput {
  return {
    sessionId: 'tool-result-session',
    agentType: 'claude_code',
    toolCalls: [{
      id: 201, message_id: 101, session_id: 'tool-result-session', tool_name: 'Read',
      category: 'Read', tool_use_id: 'tool-result-1', input_json: '{}',
      subagent_session_id: null,
    }],
    messages: result ? [{
      id: 102, session_id: 'tool-result-session', ordinal: 2, role: 'user',
      content: JSON.stringify([{ type: 'tool_result', tool_use_id: 'tool-result-1', ...result }]),
      timestamp: '2026-12-01T12:00:00.000Z', has_thinking: 0, has_tool_use: 0, content_length: 100,
    }] : [],
  };
}

test('failed tool result blocks give tool calls error severity and stable output hashes', () => {
  const input = toolResultFixture({ content: 'Permission denied\n  for file', is_error: true });
  const first = projectTraceQuality(input);
  const tool = first.observations.find(observation => observation.source_kind === 'tool_call');
  assert.equal(tool?.status, 'error');
  assert.equal(tool?.severity, 'error');
  assert.equal(tool?.output_hash, createHash('sha256').update(JSON.stringify('Permission denied\n  for file')).digest('hex'));
  assert.equal(tool?.output_summary, 'Permission denied for file');
  assert.deepEqual(first, projectTraceQuality(input));
  assert.equal(JSON.parse(first.traces[0].coverage_json).has_raw_output, true);
});

test('successful and empty recorded tool results have hashes while missing results have no status', () => {
  for (const content of ['Read complete', '']) {
    const projection = projectTraceQuality(toolResultFixture({ content, is_error: false }));
    const tool = projection.observations.find(observation => observation.source_kind === 'tool_call');
    assert.equal(tool?.status, 'success');
    assert.equal(tool?.severity, 'info');
    assert.equal(tool?.output_hash, createHash('sha256').update(JSON.stringify(content)).digest('hex'));
    assert.equal(tool?.output_summary, content || null);
    assert.equal(JSON.parse(projection.traces[0].coverage_json).has_raw_output, true);
  }
  const projection = projectTraceQuality(toolResultFixture());
  const tool = projection.observations[0];
  assert.equal(tool.status, null);
  assert.equal(tool.severity, 'info');
  assert.equal(tool.output_hash, null);
  assert.equal(tool.output_summary, null);
  assert.equal(JSON.parse(projection.traces[0].coverage_json).has_raw_output, false);
});

test('a message tool result with an unrecorded outcome leaves the call status unknown, as the item path does', () => {
  const messageInput = toolResultFixture({ content: 'Exit code: 1', outcome: 'unrecorded' });
  messageInput.agentType = 'codex';
  messageInput.messages = messageInput.messages?.map(message => ({ ...message, id: 101, role: 'assistant' }));
  const messageProjection = projectTraceQuality(messageInput);
  const messageTool = messageProjection.observations.find(observation => observation.source_kind === 'tool_call');
  assert.equal(JSON.parse(messageProjection.traces[0].coverage_json).tool_outcome_coverage, 'unrecorded');
  assert.equal(messageTool?.status, null);
  assert.equal(messageTool?.severity, 'info');
  assert.equal(messageTool?.output_summary, 'Exit code: 1');

  for (const [callStatus, expected] of [[null, null], ['success', null], ['in_progress', 'in_progress']] as const) {
    const itemProjection = projectTraceQuality({
      sessionId: 'item-session',
      agentType: 'codex',
      sessionItems: [
        { id: 501, session_id: 'item-session', turn_id: null, ordinal: 0, source_item_id: 'call-1',
          kind: 'tool_call', status: callStatus, payload_json: '{"tool_name":"exec_command"}', created_at: null },
        { id: 502, session_id: 'item-session', turn_id: null, ordinal: 1, source_item_id: 'call-1',
          kind: 'tool_result', status: 'completed', payload_json: '{"content":"Exit code: 1","outcome":"unrecorded"}', created_at: null },
      ],
    });
    const itemTool = itemProjection.observations.find(observation => observation.source_id === '501');
    assert.equal(JSON.parse(itemProjection.traces[0].coverage_json).tool_outcome_coverage, 'unrecorded');
    assert.equal(itemTool?.status, expected, `item status ${callStatus}`);
    assert.equal(itemTool?.severity, 'info');
  }
});

test('item tool results take precedence over message results for tool call observations', () => {
  const input = toolResultFixture({ content: 'Message success', is_error: false });
  input.sessionItems = [
    { id: 301, session_id: input.sessionId, turn_id: null, ordinal: 0, source_item_id: 'tool-result-1',
      kind: 'tool_call', status: 'success', payload_json: '{"tool_name":"Read","input":{}}', created_at: null },
    { id: 302, session_id: input.sessionId, turn_id: null, ordinal: 1, source_item_id: 'tool-result-1',
      kind: 'tool_result', status: 'error', payload_json: '{"content":"Item failure","is_error":true}', created_at: null },
  ];
  const projection = projectTraceQuality(input);
  const tool = projection.observations.find(observation => observation.source_id === '301');
  assert.equal(tool?.status, 'error');
  assert.equal(tool?.severity, 'error');
  assert.equal(tool?.output_summary, 'Item failure');
  assert.equal(tool?.output_hash, createHash('sha256').update(JSON.stringify('Item failure')).digest('hex'));
});

test('item-backed calls count a message fallback as recorded output coverage', () => {
  const input = toolResultFixture({ content: 'Message result', is_error: false });
  input.sessionItems = [{
    id: 303, session_id: input.sessionId, turn_id: null, ordinal: 0, source_item_id: 'tool-result-1',
    kind: 'tool_call', status: 'success', payload_json: '{"tool_name":"Read","input":{}}', created_at: null,
  }];
  const projection = projectTraceQuality(input);
  assert.equal(projection.observations[0].output_summary, 'Message result');
  assert.equal(JSON.parse(projection.traces[0].coverage_json).has_raw_output, true);
});

test('native Codex tool results in the owning assistant message are projected', () => {
  const input = toolResultFixture({ content: 'Native result', is_error: true });
  input.agentType = 'codex';
  input.messages = input.messages?.map(message => ({ ...message, id: 101, role: 'assistant' }));
  const tool = projectTraceQuality(input).observations.find(observation => observation.source_kind === 'tool_call');
  assert.equal(tool?.status, 'error');
  assert.equal(tool?.output_summary, 'Native result');
});

test('tool output summaries honor result redaction and do not bypass redacted items', () => {
  const input = toolResultFixture({ content: 'retained private text', is_error: true, redacted: true });
  const messageProjection = projectTraceQuality(input);
  const messageTool = messageProjection.observations.find(observation => observation.source_kind === 'tool_call');
  assert.equal(messageTool?.output_summary, null);
  assert.equal(messageTool?.payload_policy, 'hash_only');
  assert.equal(JSON.parse(messageProjection.traces[0].coverage_json).has_raw_output, false);

  input.sessionItems = [
    { id: 401, session_id: input.sessionId, turn_id: null, ordinal: 0, source_item_id: 'tool-result-1',
      kind: 'tool_call', status: 'success', payload_json: '{"tool_name":"Read","input":{}}', created_at: null },
    { id: 402, session_id: input.sessionId, turn_id: null, ordinal: 1, source_item_id: 'tool-result-1',
      kind: 'tool_result', status: 'error', payload_json: '{"redacted":true,"is_error":true}', created_at: null },
  ];
  const itemProjection = projectTraceQuality(input);
  const itemTool = itemProjection.observations.find(observation => observation.source_id === '401');
  assert.equal(itemTool?.output_summary, null);
  assert.equal(itemTool?.output_hash, null);
  assert.equal(itemTool?.payload_policy, 'hash_only');
  assert.equal(JSON.parse(itemProjection.traces[0].coverage_json).has_raw_output, false);
});

test('events project into stable generation observations with honest summary-only coverage', () => {
  const input = {
    sessionId: 'event-session',
    agentType: 'codex',
    project: 'agentmonitor',
    branch: 'main',
    events: [
      {
        id: 42,
        event_id: 'evt-response-42',
        session_id: 'event-session',
        agent_type: 'codex',
        event_type: 'llm_response',
        tool_name: null,
        status: 'success',
        tokens_in: 123,
        tokens_out: 456,
        branch: 'main',
        project: 'agentmonitor',
        duration_ms: 1500,
        created_at: '2026-06-07T10:00:00.000Z',
        client_timestamp: '2026-06-07T09:59:59.000Z',
        metadata: JSON.stringify({ content_preview: 'Completed implementation plan.' }),
        payload_truncated: 0,
        model: 'gpt-5',
        cost_usd: 0.123,
        cache_read_tokens: 12,
        cache_write_tokens: 34,
        source: 'otel',
      },
    ],
  } as const;

  const first = projectTraceQuality(input);
  const second = projectTraceQuality(input);

  assert.deepEqual(first, second);
  assert.equal(first.traces.length, 1);
  assert.equal(first.observations.length, 1);

  const trace = first.traces[0];
  const observation = first.observations[0];
  const coverage = JSON.parse(trace.coverage_json) as Record<string, unknown>;

  assert.equal(trace.session_id, 'event-session');
  assert.equal(trace.source_trace_id, 'evt-response-42');
  assert.equal(trace.started_at, '2026-06-07T09:59:59.000Z');
  assert.equal(trace.duration_ms, 1500);
  assert.equal(coverage.projection_source, 'events');
  assert.equal(coverage.projection_confidence, 'medium');
  assert.equal(coverage.has_token_usage, true);
  assert.equal(coverage.has_cost, true);
  assert.equal(coverage.has_raw_input, false);
  assert.equal(coverage.has_raw_output, false);

  assert.equal(observation.trace_id, trace.id);
  assert.equal(observation.source_kind, 'event');
  assert.equal(observation.source_id, '42');
  assert.equal(observation.observation_type, 'generation');
  assert.equal(observation.model, 'gpt-5');
  assert.equal(observation.tokens_in, 123);
  assert.equal(observation.tokens_out, 456);
  assert.equal(observation.cache_read_tokens, 12);
  assert.equal(observation.cache_write_tokens, 34);
  assert.equal(observation.cost_usd, 0.123);
  assert.equal(observation.payload_policy, 'summary_only');
  assert.equal(observation.output_summary, 'Completed implementation plan.');
  assert.ok(observation.input_hash);
});

test('session turns and items project into trace trees with parent-child tool links', () => {
  const projection = projectTraceQuality({
    sessionId: 'live-session',
    agentType: 'claude_code',
    browsingSession: {
      id: 'live-session',
      project: 'agentmonitor',
      agent: 'claude_code',
      first_message: 'Fix the failing test',
      started_at: '2026-06-07T10:00:00.000Z',
      ended_at: '2026-06-07T10:00:05.000Z',
      message_count: 4,
      user_message_count: 1,
      parent_session_id: null,
      relationship_type: null,
      live_status: 'idle',
      last_item_at: '2026-06-07T10:00:05.000Z',
      integration_mode: 'claude-jsonl',
      fidelity: 'full',
      capabilities_json: JSON.stringify({
        history: 'full',
        search: 'full',
        tool_analytics: 'full',
        live_items: 'full',
      }),
      file_path: null,
      file_size: null,
      file_hash: null,
    },
    turns: [
      {
        id: 7,
        session_id: 'live-session',
        agent_type: 'claude_code',
        source_turn_id: 'turn-7',
        status: 'success',
        title: 'Fix failing test',
        started_at: '2026-06-07T10:00:00.000Z',
        ended_at: '2026-06-07T10:00:05.000Z',
        created_at: '2026-06-07T10:00:00.000Z',
      },
    ],
    sessionItems: [
      {
        id: 10,
        session_id: 'live-session',
        turn_id: 7,
        ordinal: 0,
        source_item_id: 'user-1',
        kind: 'user_message',
        status: 'success',
        payload_json: JSON.stringify({ text: 'Fix the failing test' }),
        created_at: '2026-06-07T10:00:00.000Z',
      },
      {
        id: 11,
        session_id: 'live-session',
        turn_id: 7,
        ordinal: 1,
        source_item_id: 'reasoning-1',
        kind: 'reasoning',
        status: 'success',
        payload_json: JSON.stringify({ text: 'I should inspect the failure first.' }),
        created_at: '2026-06-07T10:00:01.000Z',
      },
      {
        id: 12,
        session_id: 'live-session',
        turn_id: 7,
        ordinal: 2,
        source_item_id: 'toolu-1',
        kind: 'tool_call',
        status: 'success',
        payload_json: JSON.stringify({ tool_name: 'Read', input: { file_path: 'src/app.ts' } }),
        created_at: '2026-06-07T10:00:02.000Z',
      },
      {
        id: 13,
        session_id: 'live-session',
        turn_id: 7,
        ordinal: 3,
        source_item_id: 'toolu-1',
        kind: 'tool_result',
        status: 'success',
        payload_json: JSON.stringify({ content: 'File contents omitted.' }),
        created_at: '2026-06-07T10:00:03.000Z',
      },
    ],
  });

  assert.equal(projection.traces.length, 1);
  assert.equal(projection.observations.length, 4);

  const trace = projection.traces[0];
  const coverage = JSON.parse(trace.coverage_json) as Record<string, unknown>;
  assert.equal(trace.source_trace_id, 'turn-7');
  assert.equal(coverage.projection_source, 'session_turns');
  assert.equal(coverage.projection_confidence, 'high');
  assert.equal(coverage.has_full_transcript, true);
  assert.equal(coverage.has_tool_details, true);
  assert.equal(coverage.has_parent_child_structure, true);
  assert.equal(coverage.has_raw_input, true);
  assert.equal(coverage.has_raw_output, true);
  assert.equal(coverage.has_reasoning, true);

  const toolCall = projection.observations.find(observation => observation.source_id === '12');
  const toolResult = projection.observations.find(observation => observation.source_id === '13');
  assert.equal(toolCall?.observation_type, 'tool');
  assert.equal(toolCall?.tool_name, 'Read');
  assert.equal(toolCall?.payload_policy, 'source_ref');
  assert.equal(toolResult?.parent_observation_id, toolCall?.id);
  assert.equal(toolResult?.observation_type, 'tool');
});

test('injected instructions project as model input', () => {
  const projection = projectTraceQuality({
    sessionId: 'instructions-session',
    agentType: 'codex',
    turns: [{
      id: 21, session_id: 'instructions-session', agent_type: 'codex', source_turn_id: 'codex-message:0',
      status: 'completed', title: 'Instructions', started_at: '2026-10-15T10:00:00.000Z',
      ended_at: '2026-10-15T10:00:00.000Z', created_at: '2026-10-15T10:00:00.000Z',
    }],
    sessionItems: [{
      id: 30, session_id: 'instructions-session', turn_id: 21, ordinal: 0,
      source_item_id: 'codex-message:0:item:0', kind: 'instructions', status: 'success',
      payload_json: JSON.stringify({ text: '<permissions instructions>sandboxed</permissions instructions>' }),
      created_at: '2026-10-15T10:00:00.000Z',
    }],
  });

  const observation = projection.observations.find(o => o.source_id === '30');
  assert.equal(observation?.name, 'Instructions');
  assert.ok(observation?.input_summary, 'instructions carry an input summary');
  assert.ok(observation?.input_hash, 'and an input hash');
  const coverage = JSON.parse(projection.traces[0].coverage_json) as Record<string, unknown>;
  assert.equal(coverage.has_raw_input, true);
});

test('messages and tool calls project into one low-risk browsing-session trace when live turns are absent', () => {
  const projection = projectTraceQuality({
    sessionId: 'imported-session',
    agentType: 'claude_code',
    browsingSession: {
      id: 'imported-session',
      project: 'agentmonitor',
      agent: 'claude_code',
      first_message: 'Review this code',
      started_at: '2026-06-07T11:00:00.000Z',
      ended_at: '2026-06-07T11:00:02.000Z',
      message_count: 2,
      user_message_count: 1,
      parent_session_id: null,
      relationship_type: null,
      live_status: null,
      last_item_at: null,
      integration_mode: 'claude-jsonl',
      fidelity: 'full',
      capabilities_json: null,
      file_path: null,
      file_size: null,
      file_hash: null,
    },
    messages: [
      {
        id: 100,
        session_id: 'imported-session',
        ordinal: 0,
        role: 'user',
        content: JSON.stringify([{ type: 'text', text: 'Review this code' }]),
        timestamp: '2026-06-07T11:00:00.000Z',
        has_thinking: 0,
        has_tool_use: 0,
        content_length: 42,
      },
      {
        id: 101,
        session_id: 'imported-session',
        ordinal: 1,
        role: 'assistant',
        content: JSON.stringify([{ type: 'text', text: 'I found one issue.' }]),
        timestamp: '2026-06-07T11:00:01.000Z',
        has_thinking: 0,
        has_tool_use: 1,
        content_length: 44,
      },
    ],
    toolCalls: [
      {
        id: 200,
        message_id: 101,
        session_id: 'imported-session',
        tool_name: 'Read',
        category: 'Read',
        tool_use_id: 'toolu-read-1',
        input_json: JSON.stringify({ file_path: 'src/app.ts' }),
        subagent_session_id: null,
      },
    ],
  });

  assert.equal(projection.traces.length, 1);
  assert.equal(projection.observations.length, 3);

  const coverage = JSON.parse(projection.traces[0].coverage_json) as Record<string, unknown>;
  assert.equal(coverage.projection_source, 'browsing_session');
  assert.equal(coverage.projection_confidence, 'high');
  assert.equal(coverage.has_full_transcript, true);
  assert.equal(coverage.has_tool_details, true);
  assert.equal(coverage.has_parent_child_structure, false);

  const assistant = projection.observations.find(observation => observation.source_kind === 'message' && observation.source_id === '101');
  const tool = projection.observations.find(observation => observation.source_kind === 'tool_call');
  assert.equal(assistant?.observation_type, 'generation');
  assert.equal(assistant?.output_summary, 'I found one issue.');
  assert.equal(tool?.observation_type, 'tool');
  assert.equal(tool?.input_summary, 'file_path: src/app.ts');
});

test('source readers return ordered database rows for projection without mutating sources', async () => {
  const db = getDb();
  assert.equal(path.resolve(db.name), path.join(tempDir, 'trace-quality.db'));
  db.exec(`
    DELETE FROM trace_quality_export_state;
    DELETE FROM session_items;
    DELETE FROM session_turns;
    DELETE FROM tool_calls;
    DELETE FROM messages;
    DELETE FROM browsing_sessions;
    DELETE FROM events;
    DELETE FROM sessions;
    DELETE FROM agents;
  `);

  db.prepare(`
    INSERT INTO browsing_sessions (
      id, project, agent, first_message, started_at, ended_at, message_count, user_message_count,
      integration_mode, fidelity
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'reader-session',
    'agentmonitor',
    'codex',
    'Reader test',
    '2026-06-07T12:00:00.000Z',
    '2026-06-07T12:00:03.000Z',
    1,
    1,
    'codex-otel',
    'summary',
  );

  db.prepare(`
    INSERT INTO events (
      event_id, session_id, agent_type, event_type, status, tokens_in, tokens_out,
      created_at, client_timestamp, metadata, model, source
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'evt-reader-1',
    'reader-session',
    'codex',
    'response',
    'success',
    1,
    2,
    '2026-06-07T12:00:02.000Z',
    '2026-06-07T12:00:01.000Z',
    '{"content_preview":"Reader output"}',
    'gpt-5',
    'otel',
  );

  db.prepare(`
    INSERT INTO session_turns (
      session_id, agent_type, source_turn_id, status, title, started_at, ended_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run('reader-session', 'codex', 'reader-turn', 'success', 'Reader turn', '2026-06-07T12:00:00.000Z', '2026-06-07T12:00:02.000Z');

  db.prepare(`
    INSERT INTO session_items (
      session_id, turn_id, ordinal, source_item_id, kind, status, payload_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run('reader-session', 1, 0, 'item-reader-1', 'assistant_message', 'success', '{"text":"Reader output"}', '2026-06-07T12:00:01.000Z');

  const { readTraceQualityProjectionInputForSession } = await import('../src/trace-quality/source-readers.js');
  const input = readTraceQualityProjectionInputForSession('reader-session');

  assert.equal(input.sessionId, 'reader-session');
  assert.equal(input.agentType, 'codex');
  assert.equal(input.browsingSession?.id, 'reader-session');
  assert.equal(input.events.length, 1);
  assert.equal(input.turns.length, 1);
  assert.equal(input.sessionItems.length, 1);

  const projected = projectTraceQuality(input);
  assert.equal(projected.traces.length, 1);
  assert.equal(projected.observations.length, 1);
});
