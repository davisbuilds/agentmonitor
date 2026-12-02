import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import Database from 'better-sqlite3';
import type { EventRow } from '../src/db/queries.js';
import type { ParsedSession } from '../src/parser/claude-code.js';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-wave-b2-guards-'));
process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'test.db');

const { getDb, closeDb } = await import('../src/db/connection.js');
const { initSchema } = await import('../src/db/schema.js');
const { syncCodexLiveSession, syncCodexSummaryLiveEvent } = await import('../src/live/codex-adapter.js');
const { recountProjectedSummaryMessages, restoreProjectedSessionBounds, upsertAntigravityStatuslineContext } = await import('../src/live/projector.js');
const { insertParsedSession } = await import('../src/parser/claude-code.js');
const { reconcileCodexImport } = await import('../src/import/codex-reconcile.js');
const { syncAntigravitySessionFileDetailed, syncSessionFileDetailed } = await import('../src/watcher/index.js');

after(() => {
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

initSchema();
const db = getDb();
assert.equal(fs.realpathSync(db.name), fs.realpathSync(process.env.AGENTMONITOR_DB_PATH!));

function makeEventRow(overrides: Partial<EventRow> = {}): EventRow {
  return {
    id: 1,
    event_id: 'evt-default',
    session_id: 'sess-default',
    agent_type: 'codex',
    event_type: 'tool_use',
    tool_name: 'exec_command',
    status: 'success',
    tokens_in: 0,
    tokens_out: 0,
    branch: null,
    project: 'other-project',
    duration_ms: null,
    created_at: '2026-08-01 10:00:00',
    client_timestamp: '2026-08-01T10:00:00.000Z',
    metadata: '{}',
    payload_truncated: 0,
    model: null,
    cost_usd: null,
    cost_source: null,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    cache_write_1h_tokens: 0,
    source: 'otel',
    ...overrides,
  };
}

function makeCodexParsed(sessionId: string, messages: Array<{ ordinal: number; role: 'user' | 'assistant'; text: string; timestamp: string }>): ParsedSession {
  return {
    metadata: {
      session_id: sessionId,
      project: 'proj-alpha',
      agent: 'codex',
      first_message: messages[0]?.text ?? null,
      title: 'Transcript title',
      cwd: '/work/proj-alpha',
      started_at: messages[0]?.timestamp ?? null,
      ended_at: messages.at(-1)?.timestamp ?? null,
      message_count: messages.length,
      user_message_count: messages.filter(m => m.role === 'user').length,
      parent_session_id: null,
      relationship_type: null,
    },
    messages: messages.map(m => ({
      session_id: sessionId,
      ordinal: m.ordinal,
      role: m.role,
      content: JSON.stringify([{ type: 'text', text: m.text }]),
      timestamp: m.timestamp,
      has_thinking: 0,
      has_tool_use: 0,
      content_length: m.text.length,
    })),
    toolCalls: [],
  };
}

test('syncCodexSummaryLiveEvent preserves codex-jsonl browsing row and skips OTEL turns/items', () => {
  const sessionId = '019b0000-0000-7000-8000-000000000001';
  const t1 = '2026-08-01T10:00:00.000Z';
  const t2 = '2026-08-01T10:05:00.000Z';
  const nowIso = new Date().toISOString();
  const laterEnd = new Date(Date.now() + 1000).toISOString();
  const parsed = makeCodexParsed(sessionId, [
    { ordinal: 0, role: 'user', text: 'Transcript prompt', timestamp: t1 },
    { ordinal: 1, role: 'assistant', text: 'Transcript reply', timestamp: t2 },
  ]);

  insertParsedSession(db, parsed, `/sessions/${sessionId}.jsonl`, 512, 'hash-1');
  syncCodexLiveSession(db, parsed);

  const beforeTurns = (db.prepare('SELECT COUNT(*) FROM session_turns WHERE session_id = ?').pluck().get(sessionId) as number);
  const beforeItems = (db.prepare('SELECT COUNT(*) FROM session_items WHERE session_id = ?').pluck().get(sessionId) as number);
  const beforeCaps = (db.prepare('SELECT capabilities_json FROM browsing_sessions WHERE id = ?').pluck().get(sessionId) as string);

  const liveResult = syncCodexSummaryLiveEvent(db, makeEventRow({
    id: 101,
    event_id: 'otel-prompt-1',
    session_id: sessionId,
    event_type: 'user_prompt',
    project: 'clobber-project',
    client_timestamp: nowIso,
    metadata: JSON.stringify({ message: 'Clobber prompt' }),
  }));

  assert.equal(liveResult.inserted_turns, 0);
  assert.equal(liveResult.inserted_items, 0);
  assert.equal(liveResult.integration_mode, 'codex-jsonl');

  const afterLive = db.prepare(`
    SELECT integration_mode, fidelity, capabilities_json, message_count, user_message_count,
           first_message, title, project, ended_at, live_status, last_item_at
    FROM browsing_sessions WHERE id = ?
  `).get(sessionId) as Record<string, unknown>;
  assert.equal(afterLive.integration_mode, 'codex-jsonl');
  assert.equal(afterLive.fidelity, 'summary');
  assert.equal(afterLive.capabilities_json, beforeCaps);
  assert.equal(afterLive.message_count, 2);
  assert.equal(afterLive.user_message_count, 1);
  assert.equal(afterLive.first_message, 'Transcript prompt');
  assert.equal(afterLive.title, 'Transcript title');
  assert.equal(afterLive.project, 'proj-alpha');
  assert.equal(afterLive.ended_at, null);
  assert.equal(afterLive.live_status, 'live');
  assert.equal(afterLive.last_item_at, nowIso);

  assert.equal(db.prepare('SELECT COUNT(*) FROM session_turns WHERE session_id = ?').pluck().get(sessionId), beforeTurns);
  assert.equal(db.prepare('SELECT COUNT(*) FROM session_items WHERE session_id = ?').pluck().get(sessionId), beforeItems);

  syncCodexSummaryLiveEvent(db, makeEventRow({
    id: 102,
    event_id: 'otel-older-1',
    session_id: sessionId,
    event_type: 'tool_use',
    client_timestamp: t1,
    metadata: JSON.stringify({ otel_event_name: 'codex.tool_result', call_id: 'c-old', success: true }),
  }));
  const afterOlder = db.prepare('SELECT last_item_at, live_status FROM browsing_sessions WHERE id = ?').get(sessionId) as {
    last_item_at: string; live_status: string;
  };
  assert.equal(afterOlder.last_item_at, nowIso);
  assert.equal(afterOlder.live_status, 'live');

  syncCodexSummaryLiveEvent(db, makeEventRow({
    id: 103,
    event_id: 'otel-end-1',
    session_id: sessionId,
    event_type: 'session_end',
    client_timestamp: laterEnd,
  }));
  const afterEnd = db.prepare('SELECT ended_at, live_status, last_item_at FROM browsing_sessions WHERE id = ?').get(sessionId) as {
    ended_at: string | null; live_status: string; last_item_at: string;
  };
  assert.equal(afterEnd.ended_at, laterEnd);
  assert.equal(afterEnd.live_status, 'ended');
  assert.equal(afterEnd.last_item_at, laterEnd);
});

test('syncCodexLiveSession resets stale codex-otel turns when upgrading a session to codex-jsonl', () => {
  const sessionId = '019b0000-0000-7000-8000-000000000002';
  syncCodexSummaryLiveEvent(db, makeEventRow({
    id: 201,
    event_id: 'otel-pre-1',
    session_id: sessionId,
    event_type: 'user_prompt',
    client_timestamp: '2026-08-01T11:00:00.000Z',
    metadata: JSON.stringify({ message: 'OTEL prompt' }),
  }));
  syncCodexSummaryLiveEvent(db, makeEventRow({
    id: 202,
    event_id: 'otel-pre-2',
    session_id: sessionId,
    event_type: 'tool_use',
    client_timestamp: '2026-08-01T11:00:05.000Z',
    metadata: JSON.stringify({ otel_event_name: 'codex.tool_result', call_id: 'c-pre', success: true }),
  }));
  assert.equal(db.prepare('SELECT COUNT(*) FROM session_turns WHERE session_id = ?').pluck().get(sessionId), 2);

  const parsed = makeCodexParsed(sessionId, [
    { ordinal: 0, role: 'user', text: 'OTEL prompt', timestamp: '2026-08-01T11:00:00.000Z' },
    { ordinal: 1, role: 'assistant', text: 'Rollout reply', timestamp: '2026-08-01T11:00:10.000Z' },
  ]);
  insertParsedSession(db, parsed, `/sessions/${sessionId}.jsonl`, 400, 'hash-upgrade');
  const upgraded = syncCodexLiveSession(db, parsed);
  assert.equal(upgraded.reset, true);
  assert.equal(upgraded.inserted_turns, 2);

  const turnIds = (db.prepare('SELECT source_turn_id FROM session_turns WHERE session_id = ? ORDER BY id').pluck().all(sessionId) as string[]);
  assert.deepEqual(turnIds, ['codex-message:0', 'codex-message:1']);
  assert.equal(db.prepare('SELECT integration_mode FROM browsing_sessions WHERE id = ?').pluck().get(sessionId), 'codex-jsonl');

  const parsedNext = makeCodexParsed(sessionId, [
    { ordinal: 0, role: 'user', text: 'OTEL prompt', timestamp: '2026-08-01T11:00:00.000Z' },
    { ordinal: 1, role: 'assistant', text: 'Rollout reply', timestamp: '2026-08-01T11:00:10.000Z' },
    { ordinal: 2, role: 'user', text: 'Follow up', timestamp: '2026-08-01T11:01:00.000Z' },
  ]);
  const appended = syncCodexLiveSession(db, parsedNext, { keptMessages: 2 });
  assert.equal(appended.reset, false);
  assert.equal(appended.inserted_turns, 1);
});

test('reconcileCodexImport reconciles events on codex-jsonl without touching browsing counters or turns, and projector helpers skip codex-jsonl', () => {
  const sessionId = '019b0000-0000-7000-8000-000000000003';
  const parsed = makeCodexParsed(sessionId, [
    { ordinal: 0, role: 'user', text: 'Hello', timestamp: '2026-08-01T12:00:00.000Z' },
    { ordinal: 1, role: 'assistant', text: 'Hi', timestamp: '2026-08-01T12:05:00.000Z' },
  ]);
  insertParsedSession(db, parsed, `/sessions/${sessionId}.jsonl`, 300, 'hash-rec');
  syncCodexLiveSession(db, parsed);
  db.prepare('UPDATE browsing_sessions SET message_count = 9, user_message_count = 4, last_item_at = ? WHERE id = ?')
    .run('2026-08-01T12:10:00.000Z', sessionId);

  recountProjectedSummaryMessages(db, sessionId);
  restoreProjectedSessionBounds(db, sessionId);
  const afterHelpers = db.prepare('SELECT message_count, user_message_count, last_item_at FROM browsing_sessions WHERE id = ?').get(sessionId) as {
    message_count: number; user_message_count: number; last_item_at: string;
  };
  assert.deepEqual(afterHelpers, { message_count: 9, user_message_count: 4, last_item_at: '2026-08-01T12:10:00.000Z' });

  const initialEvents = [
    {
      event_id: 'import-cdx-001',
      session_id: sessionId,
      agent_type: 'codex',
      event_type: 'session_start',
      status: 'success',
      tokens_in: 0,
      tokens_out: 0,
      source: 'import',
      client_timestamp: '2026-08-01T12:00:00.000Z',
    },
    {
      event_id: 'import-cdx-002',
      session_id: sessionId,
      agent_type: 'codex',
      event_type: 'llm_response',
      model: 'gpt-5.4',
      status: 'success',
      tokens_in: 1000,
      tokens_out: 200,
      cost_usd: 0.01,
      cost_source: 'estimated' as const,
      source: 'import',
      client_timestamp: '2026-08-01T12:01:00.000Z',
    },
  ];
  const preview = reconcileCodexImport(initialEvents, { apply: false });
  assert.equal(preview.reconciled, true);
  assert.equal(preview.inserted, 2);

  const applied = reconcileCodexImport(initialEvents, { apply: true });
  assert.equal(applied.reconciled, true);
  assert.equal(applied.inserted, 2);

  const browsingAfter = db.prepare('SELECT integration_mode, message_count, user_message_count, last_item_at FROM browsing_sessions WHERE id = ?').get(sessionId);
  assert.deepEqual(browsingAfter, {
    integration_mode: 'codex-jsonl',
    message_count: 9,
    user_message_count: 4,
    last_item_at: '2026-08-01T12:10:00.000Z',
  });
  assert.equal(db.prepare('SELECT COUNT(*) FROM session_turns WHERE session_id = ?').pluck().get(sessionId), 2);
  assert.equal(db.prepare('SELECT tokens_in FROM session_trace_summary WHERE session_id = ?').pluck().get(sessionId), 1000);

  const foreignId = '019b0000-0000-7000-8000-000000000004';
  db.prepare(`INSERT INTO browsing_sessions (id, agent, integration_mode) VALUES (?, 'claude', 'claude-jsonl')`).run(foreignId);
  const foreignResult = reconcileCodexImport(initialEvents.map(e => ({ ...e, event_id: `${e.event_id}-f`, session_id: foreignId })), { apply: true });
  assert.equal(foreignResult.reconciled, false);
});

test('insertParsedSession preserves existing non-null metadata on conflict', () => {
  const sessionId = 'coalesce-meta-001';
  db.prepare(`
    INSERT INTO browsing_sessions (
      id, project, agent, first_message, title, cwd, started_at, ended_at,
      message_count, user_message_count, parent_session_id, relationship_type,
      context_used_tokens, context_window_tokens, project_identity, skill_context_capabilities_json
    ) VALUES (?, 'existing-proj', 'claude', 'Existing prompt', 'Existing title', '/work/existing', '2026-08-01T09:00:00.000Z', '2026-08-01T09:05:00.000Z',
              1, 1, 'parent-001', 'subagent', 50000, 1000000, 'proj-id-1', '{"compactionVisibility":{"observable":true}}')
  `).run(sessionId);

  const sparseParsed: ParsedSession = {
    metadata: {
      session_id: sessionId,
      project: null,
      agent: 'claude',
      first_message: null,
      title: null,
      cwd: null,
      started_at: '2026-08-01T09:00:00.000Z',
      ended_at: '2026-08-01T09:10:00.000Z',
      message_count: 2,
      user_message_count: 1,
      parent_session_id: null,
      relationship_type: null,
    },
    messages: [
      {
        session_id: sessionId,
        ordinal: 0,
        role: 'user',
        content: JSON.stringify([{ type: 'text', text: 'hi' }]),
        timestamp: '2026-08-01T09:00:00.000Z',
        has_thinking: 0,
        has_tool_use: 0,
        content_length: 2,
      },
      {
        session_id: sessionId,
        ordinal: 1,
        role: 'assistant',
        content: JSON.stringify([{ type: 'text', text: 'hello' }]),
        timestamp: '2026-08-01T09:10:00.000Z',
        has_thinking: 0,
        has_tool_use: 0,
        content_length: 5,
      },
    ],
    toolCalls: [],
  };

  insertParsedSession(db, sparseParsed, '/sessions/coalesce-meta-001.jsonl', 200, 'hash-sparse');
  const row = db.prepare(`
    SELECT project, first_message, title, cwd, parent_session_id, relationship_type,
           context_used_tokens, context_window_tokens, project_identity, skill_context_capabilities_json,
           message_count, file_hash
    FROM browsing_sessions WHERE id = ?
  `).get(sessionId) as Record<string, unknown>;

  assert.deepEqual(row, {
    project: 'existing-proj',
    first_message: 'Existing prompt',
    title: 'Existing title',
    cwd: '/work/existing',
    parent_session_id: 'parent-001',
    relationship_type: 'subagent',
    context_used_tokens: 50000,
    context_window_tokens: 1000000,
    project_identity: 'proj-id-1',
    skill_context_capabilities_json: '{"compactionVisibility":{"observable":true}}',
    message_count: 2,
    file_hash: 'hash-sparse',
  });
});

test('Claude and Antigravity watcher syncs roll back atomically if watched_files write fails', () => {
  const claudeDir = path.join(tempDir, 'claude-atomic');
  fs.mkdirSync(claudeDir, { recursive: true });
  const claudeId = 'claude-atomic-001';
  const claudeFile = path.join(claudeDir, `${claudeId}.jsonl`);
  fs.writeFileSync(claudeFile, [
    JSON.stringify({ type: 'user', timestamp: '2026-08-01T14:00:00.000Z', message: { role: 'user', content: 'Atomic test' } }),
    JSON.stringify({ type: 'assistant', timestamp: '2026-08-01T14:00:05.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Done' }] } }),
  ].join('\n') + '\n');

  const agrDir = path.join(tempDir, 'agr-atomic', 'conversations');
  fs.mkdirSync(agrDir, { recursive: true });
  const agrId = 'agr-atomic-001';
  const agrFile = path.join(agrDir, `${agrId}.db`);
  const agrDb = new Database(agrFile);
  agrDb.exec('CREATE TABLE steps(idx INTEGER, step_type INTEGER, status INTEGER, step_payload BLOB, metadata BLOB);');
  agrDb.exec('CREATE TABLE gen_metadata(idx INTEGER, data BLOB);');
  agrDb.prepare('INSERT INTO steps(idx, step_type, status, step_payload, metadata) VALUES (0, 14, 3, ?, ?)')
    .run(Buffer.from([0x08, 0x0e, 0x20, 0x03, 0x2a, 0x02, 0x08, 0x01, 0x9a, 0x01, 0x02, 0x08, 0x01]), Buffer.from([0x0a, 0x06, 0x08, 0x80, 0xb0, 0xd8, 0xd1, 0x06]));
  agrDb.close();

  db.exec(`
    CREATE TRIGGER fail_parsed_watched_files
    BEFORE INSERT ON watched_files
    WHEN NEW.status = 'parsed'
    BEGIN
      SELECT RAISE(ABORT, 'injected watched_files failure');
    END;
  `);
  try {
    const claudeOutcome = syncSessionFileDetailed(db, claudeFile);
    assert.equal(claudeOutcome.result, 'error');
    assert.equal(db.prepare('SELECT COUNT(*) FROM browsing_sessions WHERE id = ?').pluck().get(claudeId), 0);
    assert.equal(db.prepare('SELECT COUNT(*) FROM messages WHERE session_id = ?').pluck().get(claudeId), 0);
    assert.equal(db.prepare('SELECT COUNT(*) FROM session_turns WHERE session_id = ?').pluck().get(claudeId), 0);

    const agrOutcome = syncAntigravitySessionFileDetailed(db, agrFile);
    assert.equal(agrOutcome.result, 'error');
    assert.equal(db.prepare('SELECT COUNT(*) FROM browsing_sessions WHERE id = ?').pluck().get(agrId), 0);
    assert.equal(db.prepare('SELECT COUNT(*) FROM messages WHERE session_id = ?').pluck().get(agrId), 0);
    assert.equal(db.prepare('SELECT COUNT(*) FROM session_turns WHERE session_id = ?').pluck().get(agrId), 0);
  } finally {
    db.exec('DROP TRIGGER IF EXISTS fail_parsed_watched_files;');
  }
});

test('Antigravity SQLite sync preserves a non-default statusline context window when gen_metadata reports usage', () => {
  const agrDir = path.join(tempDir, 'agr-window', 'conversations');
  fs.mkdirSync(agrDir, { recursive: true });
  const agrId = 'agr-window-200k';
  const agrFile = path.join(agrDir, `${agrId}.db`);

  const varint = (n: number): number[] => {
    const out: number[] = [];
    let v = n;
    do {
      let b = v & 0x7f;
      v = Math.floor(v / 128);
      if (v > 0) b |= 0x80;
      out.push(b);
    } while (v > 0);
    return out;
  };
  const vField = (f: number, n: number) => [...varint((f << 3) | 0), ...varint(n)];
  const lField = (f: number, bytes: number[]) => [...varint((f << 3) | 2), ...varint(bytes.length), ...bytes];
  const sField = (f: number, s: string) => lField(f, [...Buffer.from(s, 'utf8')]);

  const agrDb = new Database(agrFile);
  agrDb.exec('CREATE TABLE steps(idx INTEGER, step_type INTEGER, status INTEGER, step_payload BLOB, metadata BLOB);');
  agrDb.exec('CREATE TABLE gen_metadata(idx INTEGER, data BLOB);');
  agrDb.prepare('INSERT INTO steps(idx, step_type, status, step_payload, metadata) VALUES (0, 14, 3, ?, ?)')
    .run(Buffer.from([0x08, 0x0e, 0x20, 0x03, 0x2a, 0x02, 0x08, 0x01, 0x9a, 0x01, 0x02, 0x08, 0x01]), Buffer.from([0x0a, 0x06, 0x08, 0x80, 0xb0, 0xd8, 0xd1, 0x06]));
  const usageBytes = [...vField(1, 1531), ...vField(2, 50_000), ...vField(3, 1_000)];
  const gmBytes = [...sField(19, 'gemini-4-neon'), ...lField(4, usageBytes)];
  agrDb.prepare('INSERT INTO gen_metadata(idx, data) VALUES (0, ?)').run(Buffer.from(lField(1, gmBytes)));
  agrDb.close();

  upsertAntigravityStatuslineContext(db, {
    sessionId: agrId,
    project: 'custom-window-proj',
    firstMessage: 'Custom window',
    title: 'Custom window',
    usedTokens: 50_000,
    windowTokens: 200_000,
    observedAt: '2026-11-26T10:00:00.000Z',
  });

  const outcome = syncAntigravitySessionFileDetailed(db, agrFile);
  assert.equal(outcome.result, 'parsed');

  const row = db.prepare(`
    SELECT context_used_tokens, context_window_tokens
    FROM browsing_sessions
    WHERE id = ?
  `).get(agrId) as { context_used_tokens: number; context_window_tokens: number };
  assert.equal(row.context_used_tokens, 50_000);
  assert.equal(row.context_window_tokens, 200_000);
});
