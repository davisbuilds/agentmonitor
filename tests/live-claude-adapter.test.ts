import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import type { EventRow } from '../src/db/queries.js';
import type { ParsedSession } from '../src/parser/claude-code.js';

let tempDir = '';
/* eslint-disable @typescript-eslint/consistent-type-imports */
let getDb: typeof import('../src/db/connection.js').getDb;
let closeDb: typeof import('../src/db/connection.js').closeDb;
let initSchema: typeof import('../src/db/schema.js').initSchema;
let parseSessionMessages: typeof import('../src/parser/claude-code.js').parseSessionMessages;
let insertParsedSession: typeof import('../src/parser/claude-code.js').insertParsedSession;
let syncClaudeLiveSession: typeof import('../src/live/claude-adapter.js').syncClaudeLiveSession;
let syncClaudeHookLiveEvent: typeof import('../src/live/claude-adapter.js').syncClaudeHookLiveEvent;
/* eslint-enable @typescript-eslint/consistent-type-imports */

before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-live-claude-'));
  process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'test.db');

  const dbModule = await import('../src/db/connection.js');
  getDb = dbModule.getDb;
  closeDb = dbModule.closeDb;
  ({ initSchema } = await import('../src/db/schema.js'));
  ({ parseSessionMessages, insertParsedSession } = await import('../src/parser/claude-code.js'));
  ({ syncClaudeLiveSession, syncClaudeHookLiveEvent } = await import('../src/live/claude-adapter.js'));

  initSchema();
});

after(() => {
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function sampleJsonl(lines: object[]): string {
  return lines.map(line => JSON.stringify(line)).join('\n') + '\n';
}

function makeSession(sessionId: string, lines: object[]): string {
  return sampleJsonl(lines.map((line) => ({ sessionId, cwd: '/Users/dev/agentmonitor', ...line })));
}

test('syncClaudeLiveSession inserts one turn per new message and normalized items', () => {
  const db = getDb();
  const jsonl = makeSession('live-claude-001', [
    {
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: 'Inspect the repo' }] },
      timestamp: '2026-03-24T10:00:00.000Z',
    },
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'Looking through files first' },
          { type: 'text', text: 'I am checking the parser now.' },
          { type: 'tool_use', id: 'toolu_live_001', name: 'Read', input: { file_path: '/Users/dev/agentmonitor/src/parser/claude-code.ts' } },
        ],
      },
      timestamp: '2026-03-24T10:00:05.000Z',
    },
  ]);

  const parsed = parseSessionMessages(jsonl, 'live-claude-001', '/tmp/live-claude-001.jsonl');
  insertParsedSession(db, parsed, '/tmp/live-claude-001.jsonl', 512, 'hash-live-1');
  const result = syncClaudeLiveSession(db, parsed);

  assert.equal(result.inserted_turns, 2);
  assert.equal(result.inserted_items, 4);

  const turns = db.prepare('SELECT * FROM session_turns WHERE session_id = ? ORDER BY id').all('live-claude-001') as Array<{ source_turn_id: string }>;
  const items = db.prepare('SELECT kind FROM session_items WHERE session_id = ? ORDER BY id').all('live-claude-001') as Array<{ kind: string }>;
  const session = db.prepare('SELECT integration_mode, fidelity, capabilities_json FROM browsing_sessions WHERE id = ?').get('live-claude-001') as {
    integration_mode: string | null;
    fidelity: string | null;
    capabilities_json: string | null;
  };
  const capabilities = JSON.parse(session.capabilities_json ?? '{}') as {
    history?: string;
    search?: string;
    tool_analytics?: string;
    live_items?: string;
  };

  assert.deepEqual(turns.map(turn => turn.source_turn_id), ['claude-message:0', 'claude-message:1']);
  assert.deepEqual(items.map(item => item.kind), ['user_message', 'reasoning', 'assistant_message', 'tool_call']);
  assert.equal(session.integration_mode, 'claude-jsonl');
  assert.equal(session.fidelity, 'full');
  assert.equal(capabilities.history, 'full');
  assert.equal(capabilities.search, 'full');
  assert.equal(capabilities.tool_analytics, 'full');
  assert.equal(capabilities.live_items, 'full');
});

test('a live reasoning item carries the thinking text the transcript recorded', () => {
  const db = getDb();
  const jsonl = makeSession('live-claude-thinking-text', [
    {
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: 'Why is the build red?' }] },
      timestamp: '2026-03-24T10:20:00.000Z',
    },
    {
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'The lint step fails first', signature: 'sig' }] },
      timestamp: '2026-03-24T10:20:03.000Z',
    },
  ]);

  const parsed = parseSessionMessages(jsonl, 'live-claude-thinking-text', '/tmp/live-claude-thinking-text.jsonl');
  insertParsedSession(db, parsed, '/tmp/live-claude-thinking-text.jsonl', 256, 'hash-thinking-text');
  syncClaudeLiveSession(db, parsed);

  const reasoning = db.prepare(
    "SELECT payload_json FROM session_items WHERE session_id = ? AND kind = 'reasoning'",
  ).all('live-claude-thinking-text') as Array<{ payload_json: string }>;
  assert.equal(reasoning.length, 1);
  assert.deepEqual(JSON.parse(reasoning[0].payload_json), { text: 'The lint step fails first' });
});

test('an empty thinking block produces neither a live item nor a turn', () => {
  const db = getDb();
  const lines = [
    {
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: 'Rename the helper' }] },
      timestamp: '2026-03-24T10:30:00.000Z',
    },
    {
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 'sig' }] },
      timestamp: '2026-03-24T10:30:02.000Z',
    },
    {
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'thinking', thinking: '  \n', signature: 'sig' }, { type: 'text', text: 'Renamed.' }] },
      timestamp: '2026-03-24T10:30:04.000Z',
    },
  ];
  const jsonl = makeSession('live-claude-empty-thinking', lines);
  const parsed = parseSessionMessages(jsonl, 'live-claude-empty-thinking', '/tmp/live-claude-empty-thinking.jsonl');
  insertParsedSession(db, parsed, '/tmp/live-claude-empty-thinking.jsonl', 256, 'hash-empty-thinking-1');
  const result = syncClaudeLiveSession(db, parsed);

  assert.equal(result.inserted_turns, 2);
  assert.equal(result.inserted_items, 2);
  const kinds = (db.prepare('SELECT kind FROM session_items WHERE session_id = ? ORDER BY id').all('live-claude-empty-thinking') as Array<{ kind: string }>)
    .map(item => item.kind);
  assert.deepEqual(kinds, ['user_message', 'assistant_message']);

  const jsonl2 = makeSession('live-claude-empty-thinking', [
    ...lines,
    {
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: 'Thanks' }] },
      timestamp: '2026-03-24T10:31:00.000Z',
    },
  ]);
  const parsed2 = parseSessionMessages(jsonl2, 'live-claude-empty-thinking', '/tmp/live-claude-empty-thinking.jsonl');
  insertParsedSession(db, parsed2, '/tmp/live-claude-empty-thinking.jsonl', 320, 'hash-empty-thinking-2');
  const appended = syncClaudeLiveSession(db, parsed2);
  assert.equal(appended.reset, false);
  assert.equal(appended.inserted_turns, 1);
  assert.equal(appended.inserted_items, 1);
});

test('syncClaudeLiveSession appends only new messages on re-sync', () => {
  const db = getDb();
  const jsonl1 = makeSession('live-claude-append', [
    {
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: 'First prompt' }] },
      timestamp: '2026-03-24T10:10:00.000Z',
    },
    {
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'First response' }] },
      timestamp: '2026-03-24T10:10:05.000Z',
    },
  ]);
  const parsed1 = parseSessionMessages(jsonl1, 'live-claude-append', '/tmp/live-claude-append.jsonl');
  insertParsedSession(db, parsed1, '/tmp/live-claude-append.jsonl', 256, 'hash-append-1');
  const initial = syncClaudeLiveSession(db, parsed1);
  assert.equal(initial.inserted_turns, 2);

  const jsonl2 = makeSession('live-claude-append', [
    {
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: 'First prompt' }] },
      timestamp: '2026-03-24T10:10:00.000Z',
    },
    {
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'First response' }] },
      timestamp: '2026-03-24T10:10:05.000Z',
    },
    {
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: 'Second prompt' }] },
      timestamp: '2026-03-24T10:11:00.000Z',
    },
  ]);
  const parsed2 = parseSessionMessages(jsonl2, 'live-claude-append', '/tmp/live-claude-append.jsonl');
  insertParsedSession(db, parsed2, '/tmp/live-claude-append.jsonl', 384, 'hash-append-2');
  const appended = syncClaudeLiveSession(db, parsed2);

  assert.equal(appended.inserted_turns, 1);
  assert.equal(appended.inserted_items, 1);

  const turnCount = (db.prepare('SELECT COUNT(*) as c FROM session_turns WHERE session_id = ?').get('live-claude-append') as { c: number }).c;
  const itemCount = (db.prepare('SELECT COUNT(*) as c FROM session_items WHERE session_id = ?').get('live-claude-append') as { c: number }).c;
  assert.equal(turnCount, 3);
  assert.equal(itemCount, 3);
});

test('syncClaudeLiveSession redacts prompt, reasoning, and tool arguments when capture is disabled', () => {
  const db = getDb();
  const jsonl = makeSession('live-claude-redacted', [
    {
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: 'Secret prompt' }] },
      timestamp: '2026-03-24T11:00:00.000Z',
    },
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'Sensitive reasoning' },
          { type: 'tool_use', id: 'toolu_live_redacted', name: 'Bash', input: { command: 'cat ~/.ssh/config' } },
        ],
      },
      timestamp: '2026-03-24T11:00:04.000Z',
    },
  ]);

  const parsed = parseSessionMessages(jsonl, 'live-claude-redacted', '/tmp/live-claude-redacted.jsonl');
  insertParsedSession(db, parsed, '/tmp/live-claude-redacted.jsonl', 512, 'hash-redacted-1');
  syncClaudeLiveSession(db, parsed, {
    privacyPolicy: {
      capturePrompts: false,
      captureReasoning: false,
      captureToolArguments: false,
      diffPayloadMaxBytes: 1024,
    },
  });

  const items = db.prepare('SELECT kind, payload_json FROM session_items WHERE session_id = ? ORDER BY id').all('live-claude-redacted') as Array<{ kind: string; payload_json: string }>;

  assert.equal(items.length, 3);

  const promptPayload = JSON.parse(items[0].payload_json) as { redacted?: boolean; reason?: string };
  const reasoningPayload = JSON.parse(items[1].payload_json) as { redacted?: boolean; reason?: string };
  const toolPayload = JSON.parse(items[2].payload_json) as { input?: unknown; input_redacted?: boolean };

  assert.equal(items[0].kind, 'user_message');
  assert.equal(promptPayload.redacted, true);
  assert.equal(promptPayload.reason, 'prompt_capture_disabled');

  assert.equal(items[1].kind, 'reasoning');
  assert.equal(reasoningPayload.redacted, true);
  assert.equal(reasoningPayload.reason, 'reasoning_capture_disabled');

  assert.equal(items[2].kind, 'tool_call');
  assert.deepEqual(toolPayload.input, { redacted: true });
  assert.equal(toolPayload.input_redacted, true);
});

test('each live adapter projects again when an earlier message changed', async () => {
  const db = getDb();
  const { syncCodexLiveSession } = await import('../src/live/codex-adapter.js');
  const { syncAntigravityLiveSession } = await import('../src/live/antigravity-adapter.js');
  const adapters = [
    { agent: 'claude', sync: syncClaudeLiveSession },
    { agent: 'codex', sync: syncCodexLiveSession },
    { agent: 'antigravity', sync: syncAntigravityLiveSession },
  ];
  for (const { agent, sync } of adapters) {
    const sessionId = `live-rewrite-${agent}`;
    const session = (texts: string[]): ParsedSession => ({
      messages: texts.map((text, ordinal) => {
        const content = JSON.stringify([{ type: 'text', text }]);
        return {
          session_id: sessionId, ordinal, role: 'user', content, timestamp: `2026-03-24T10:00:0${ordinal}.000Z`,
          has_thinking: 0, has_tool_use: 0, content_length: content.length,
        };
      }),
      toolCalls: [],
      metadata: {
        session_id: sessionId, project: 'agentmonitor', agent, first_message: texts[0],
        started_at: '2026-03-24T10:00:00.000Z', ended_at: `2026-03-24T10:00:0${texts.length - 1}.000Z`,
        message_count: texts.length, user_message_count: texts.length, parent_session_id: null, relationship_type: null,
      },
    });
    const store = (parsed: ParsedSession) => {
      const { messagesKept } = insertParsedSession(db, parsed, `/tmp/${sessionId}`, 1, parsed.messages.map(m => m.content).join());
      return sync(db, parsed, { keptMessages: messagesKept });
    };

    store(session(['alpha', 'bravo', 'charlie']));
    const result = store(session(['alpha', 'bravo rewritten', 'charlie']));

    const titles = (db.prepare('SELECT title FROM session_turns WHERE session_id = ? ORDER BY id')
      .all(sessionId) as Array<{ title: string }>).map(row => row.title);
    assert.deepEqual(titles, ['alpha', 'bravo rewritten', 'charlie'], agent);
    assert.equal(result.reset, true, agent);
  }
});

test('Claude hooks project a claude-hook summary row, upgrade cleanly to claude-jsonl, and never regress transcript rows', async () => {
  const db = getDb();
  const { insertEvent } = await import('../src/db/queries.js');
  const sessionId = 'live-claude-hook-upgrade';
  const t1 = new Date(Date.now() - 20_000).toISOString();
  const t2 = new Date(Date.now() - 10_000).toISOString();
  const t3 = new Date().toISOString();

  insertEvent({
    event_id: 'claude-hook-evt-1',
    session_id: sessionId,
    agent_type: 'claude_code',
    event_type: 'user_prompt',
    status: 'success',
    tokens_in: 0,
    tokens_out: 0,
    project: 'demo-app',
    source: 'hook',
    client_timestamp: t1,
    metadata: { prompt: 'Check failing lint rule' },
  });
  insertEvent({
    event_id: 'claude-hook-evt-2',
    session_id: sessionId,
    agent_type: 'claude_code',
    event_type: 'tool_use',
    tool_name: 'Read',
    status: 'success',
    tokens_in: 0,
    tokens_out: 0,
    project: 'demo-app',
    source: 'hook',
    client_timestamp: t2,
    metadata: { tool_input: { file_path: 'src/index.ts' } },
  });

  const beforeUpgrade = db.prepare(`
    SELECT agent, project, first_message, integration_mode, fidelity, capabilities_json,
           live_status, message_count, user_message_count, file_path
    FROM browsing_sessions WHERE id = ?
  `).get(sessionId) as {
    agent: string;
    project: string | null;
    first_message: string | null;
    integration_mode: string | null;
    fidelity: string | null;
    capabilities_json: string | null;
    live_status: string | null;
    message_count: number;
    user_message_count: number;
    file_path: string | null;
  } | undefined;
  assert.ok(beforeUpgrade);
  assert.equal(beforeUpgrade.agent, 'claude');
  assert.equal(beforeUpgrade.project, 'demo-app');
  assert.equal(beforeUpgrade.first_message, 'Check failing lint rule');
  assert.equal(beforeUpgrade.integration_mode, 'claude-hook');
  assert.equal(beforeUpgrade.fidelity, 'summary');
  assert.deepEqual(JSON.parse(beforeUpgrade.capabilities_json ?? '{}'), {
    history: 'none',
    search: 'none',
    tool_analytics: 'none',
    live_items: 'summary',
  });
  assert.equal(beforeUpgrade.live_status, 'live');
  assert.equal(beforeUpgrade.message_count, 1);
  assert.equal(beforeUpgrade.user_message_count, 1);
  assert.equal(beforeUpgrade.file_path, null);

  const hookTurns = db.prepare('SELECT source_turn_id FROM session_turns WHERE session_id = ? ORDER BY id')
    .pluck().all(sessionId) as string[];
  assert.equal(hookTurns.length, 2);
  assert.ok(hookTurns.every(id => id.startsWith('claude-hook:')));

  const jsonl = makeSession(sessionId, [
    {
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: 'Check failing lint rule' }] },
      timestamp: t1,
    },
    {
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Inspecting now.' }] },
      timestamp: t2,
    },
  ]);
  const parsed = parseSessionMessages(jsonl, sessionId, `/tmp/${sessionId}.jsonl`);
  insertParsedSession(db, parsed, `/tmp/${sessionId}.jsonl`, 512, 'hash-upgrade-1');
  const upgraded = syncClaudeLiveSession(db, parsed);
  assert.equal(upgraded.reset, true);
  assert.equal(upgraded.inserted_turns, 2);
  assert.equal(upgraded.inserted_items, 2);

  const upgradedTurns = db.prepare('SELECT source_turn_id FROM session_turns WHERE session_id = ? ORDER BY id')
    .pluck().all(sessionId) as string[];
  assert.deepEqual(upgradedTurns, ['claude-message:0', 'claude-message:1']);

  insertEvent({
    event_id: 'claude-hook-evt-3',
    session_id: sessionId,
    agent_type: 'claude_code',
    event_type: 'session_end',
    status: 'success',
    tokens_in: 0,
    tokens_out: 0,
    project: 'other-project',
    source: 'hook',
    client_timestamp: t3,
    metadata: {},
  });

  const afterHook = db.prepare(`
    SELECT project, integration_mode, fidelity, capabilities_json, live_status,
           last_item_at, ended_at, message_count, user_message_count
    FROM browsing_sessions WHERE id = ?
  `).get(sessionId) as {
    project: string | null;
    integration_mode: string | null;
    fidelity: string | null;
    capabilities_json: string | null;
    live_status: string | null;
    last_item_at: string | null;
    ended_at: string | null;
    message_count: number;
    user_message_count: number;
  };
  assert.equal(afterHook.project, 'agentmonitor');
  assert.equal(afterHook.integration_mode, 'claude-jsonl');
  assert.equal(afterHook.fidelity, 'full');
  assert.deepEqual(JSON.parse(afterHook.capabilities_json ?? '{}'), {
    history: 'full',
    search: 'full',
    tool_analytics: 'full',
    live_items: 'full',
  });
  assert.equal(afterHook.live_status, 'ended');
  assert.equal(afterHook.last_item_at, t3);
  assert.equal(afterHook.ended_at, t3);
  assert.equal(afterHook.message_count, 2);
  assert.equal(afterHook.user_message_count, 1);

  const turnsAfterHook = db.prepare('SELECT COUNT(*) FROM session_turns WHERE session_id = ?').pluck().get(sessionId);
  const itemsAfterHook = db.prepare('SELECT COUNT(*) FROM session_items WHERE session_id = ?').pluck().get(sessionId);
  assert.equal(turnsAfterHook, 2);
  assert.equal(itemsAfterHook, 2);
});

function makeHookRow(overrides: Partial<EventRow> & Pick<EventRow, 'id' | 'session_id' | 'event_type'>): EventRow {
  return {
    event_id: `claude-hook-row-${overrides.id}`,
    schema_version: 1,
    agent_type: 'claude_code',
    tool_name: null,
    status: 'success',
    tokens_in: 0,
    tokens_out: 0,
    branch: null,
    project: 'demo-app',
    duration_ms: null,
    created_at: '2026-03-24 12:00:00',
    client_timestamp: new Date().toISOString(),
    metadata: '{}',
    payload_truncated: 0,
    model: null,
    cost_usd: null,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    source: 'hook',
    ...overrides,
  };
}

const ARGUMENTS_OFF = {
  capturePrompts: true,
  captureReasoning: true,
  captureToolArguments: false,
  diffPayloadMaxBytes: 1024,
};

test('Claude hook tool calls keep no copy of their arguments when argument capture is off', () => {
  const db = getDb();
  const sessionId = 'live-claude-hook-args-off';
  syncClaudeHookLiveEvent(db, makeHookRow({
    id: 9001,
    session_id: sessionId,
    event_type: 'tool_use',
    tool_name: 'Bash',
    metadata: JSON.stringify({
      tool_use_id: 'toolu_args_off',
      command: 'cat secret-command-marker',
      file_path: 'secret-path-marker',
      pattern: 'secret-pattern-marker',
      query: 'secret-query-marker',
      url: 'https://secret-url-marker.example',
      tool_input: { command: 'secret-tool-input-marker' },
      lines_added: 3,
    }),
  }), { privacyPolicy: ARGUMENTS_OFF });

  const payloadJson = db.prepare('SELECT payload_json FROM session_items WHERE session_id = ?')
    .pluck().get(sessionId) as string;
  assert.doesNotMatch(payloadJson, /secret-/);
  const payload = JSON.parse(payloadJson) as Record<string, unknown>;
  assert.deepEqual(payload.input, { redacted: true });
  assert.equal(payload.input_redacted, true);
  assert.equal(payload.tool_name, 'Bash');
  assert.equal(payload.tool_use_id, 'toolu_args_off');
  assert.equal(payload.lines_added, 3);
});

test('Claude hook tool calls carry the flattened hook arguments as input when capture is on', () => {
  const db = getDb();
  const sessionId = 'live-claude-hook-args-on';
  syncClaudeHookLiveEvent(db, makeHookRow({
    id: 9002,
    session_id: sessionId,
    event_type: 'tool_use',
    tool_name: 'Grep',
    metadata: JSON.stringify({ tool_use_id: 'toolu_args_on', pattern: 'TODO', file_path: 'src' }),
  }), { privacyPolicy: { ...ARGUMENTS_OFF, captureToolArguments: true } });

  const payload = JSON.parse(db.prepare('SELECT payload_json FROM session_items WHERE session_id = ?')
    .pluck().get(sessionId) as string) as Record<string, unknown>;
  assert.deepEqual(payload.input, { pattern: 'TODO', file_path: 'src' });
  assert.equal(payload.pattern, undefined);
  assert.equal(payload.file_path, undefined);
});

function sessionLifecycle(sessionId: string) {
  return getDb().prepare(`
    SELECT live_status, ended_at, last_item_at FROM browsing_sessions WHERE id = ?
  `).get(sessionId) as { live_status: string | null; ended_at: string | null; last_item_at: string | null };
}

test('a spooled session_end older than the session\'s newest hook activity keeps the session open', () => {
  const db = getDb();
  const sessionId = 'live-claude-hook-stale-end';
  const older = new Date(Date.now() - 60_000).toISOString();
  const newer = new Date().toISOString();

  syncClaudeHookLiveEvent(db, makeHookRow({
    id: 9010, session_id: sessionId, event_type: 'user_prompt', client_timestamp: newer,
    metadata: JSON.stringify({ prompt: 'Keep working' }),
  }));
  const result = syncClaudeHookLiveEvent(db, makeHookRow({
    id: 9011, session_id: sessionId, event_type: 'session_end', client_timestamp: older,
  }));

  assert.deepEqual(sessionLifecycle(sessionId), { live_status: 'live', ended_at: null, last_item_at: newer });
  assert.equal(result.live_status, 'live');
  assert.equal(result.last_item_at, newer);
  const statuses = db.prepare(`
    SELECT status FROM session_items WHERE session_id = ? AND kind = 'status_change'
  `).pluck().all(sessionId);
  assert.deepEqual(statuses, ['session_end']);
});

test('a spooled session_end older than a transcript-backed session\'s newest activity keeps it open', () => {
  const db = getDb();
  const sessionId = 'live-claude-transcript-stale-end';
  const older = new Date(Date.now() - 60_000).toISOString();
  const newer = new Date().toISOString();
  const jsonl = makeSession(sessionId, [
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Start' }] }, timestamp: newer },
  ]);
  const parsed = parseSessionMessages(jsonl, sessionId, `/tmp/${sessionId}.jsonl`);
  insertParsedSession(db, parsed, `/tmp/${sessionId}.jsonl`, 128, 'hash-stale-end');
  syncClaudeLiveSession(db, parsed);
  const before = sessionLifecycle(sessionId);

  const result = syncClaudeHookLiveEvent(db, makeHookRow({
    id: 9020, session_id: sessionId, event_type: 'session_end', client_timestamp: older,
  }));

  assert.equal(before.live_status, 'live');
  assert.deepEqual(sessionLifecycle(sessionId), before);
  assert.equal(result.live_status, before.live_status);
});
