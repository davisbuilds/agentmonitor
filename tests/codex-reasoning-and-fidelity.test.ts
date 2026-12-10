import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, beforeEach } from 'node:test';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-codex-reasoning-'));
const dbPath = path.join(tempDir, 'test.db');
process.env.AGENTMONITOR_DB_PATH = dbPath;

const { initSchema } = await import('../src/db/schema.js');
const { closeDb, getDb } = await import('../src/db/connection.js');
const { parseCodexSessionChunk, parseCodexSessionMessages } = await import('../src/parser/codex-sessions.js');
const { insertParsedSession } = await import('../src/parser/claude-code.js');
const { syncCodexLiveSession } = await import('../src/live/codex-adapter.js');
const { normalizeClaudeBlock } = await import('../src/live/normalize.js');
const { codexHarnessAdapter } = await import('../src/harnesses/codex.js');
const { syncCodexSessionFileDetailed, clearParseCheckpoints } = await import('../src/watcher/index.js');
const { thinkingText, hasThinkingText } = await import('../frontend/src/lib/transcript-blocks.js');

initSchema();

beforeEach(() => {
  clearParseCheckpoints();
  const db = getDb();
  assert.equal(fs.realpathSync(db.name), fs.realpathSync(dbPath));
  db.exec(`
    DELETE FROM browsing_sessions;
    DELETE FROM messages;
    DELETE FROM tool_calls;
    DELETE FROM session_turns;
    DELETE FROM session_items;
    DELETE FROM watched_files;
    DELETE FROM session_trace_summary;
  `);
});

after(() => {
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function toJsonl(lines: object[]): string {
  return lines.map(line => JSON.stringify(line)).join('\n') + '\n';
}

test('Codex parser extracts response_item reasoning and legacy agent_reasoning, ignores encrypted-only, and deduplicates pairs', () => {
  const sessionId = '11111111-2222-4333-8444-555555555555';
  const jsonl = toJsonl([
    {
      timestamp: '2026-07-07T10:00:00Z',
      type: 'session_meta',
      payload: { id: sessionId, cwd: '/work/demo', source: 'cli' },
    },
    {
      timestamp: '2026-07-07T10:00:01Z',
      type: 'response_item',
      payload: { role: 'user', content: [{ type: 'input_text', text: 'Inspect the parser' }] },
    },
    {
      timestamp: '2026-07-07T10:00:02Z',
      type: 'event_msg',
      payload: { type: 'agent_reasoning', text: '**Checking files**\n\nInspecting parser entry point.' },
    },
    {
      timestamp: '2026-07-07T10:00:02Z',
      type: 'response_item',
      payload: {
        type: 'reasoning',
        summary: [{ type: 'summary_text', text: '**Checking files**\n\nInspecting parser entry point.' }],
        content: null,
        encrypted_content: 'gAAAAABencrypted',
      },
    },
    {
      timestamp: '2026-07-07T10:00:03Z',
      type: 'response_item',
      payload: {
        type: 'reasoning',
        summary: [],
        content: null,
        encrypted_content: 'gAAAAABencrypted_only',
      },
    },
    {
      timestamp: '2026-07-07T10:00:04Z',
      type: 'response_item',
      payload: {
        type: 'function_call',
        name: 'exec_command',
        call_id: 'call_1',
        arguments: '{"cmd":"ls"}',
      },
    },
    {
      timestamp: '2026-07-07T10:00:05Z',
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        call_id: 'call_1',
        output: 'ok',
      },
    },
    {
      timestamp: '2026-07-07T10:00:06Z',
      type: 'response_item',
      payload: {
        type: 'reasoning',
        summary: [{ type: 'summary_text', text: 'Synthesizing final answer.' }],
        content: [{ type: 'reasoning_text', text: 'Double checking edge cases.' }],
      },
    },
    {
      timestamp: '2026-07-07T10:00:06Z',
      type: 'event_msg',
      payload: { type: 'agent_reasoning', text: 'Synthesizing final answer.\n\nDouble checking edge cases.' },
    },
    {
      timestamp: '2026-07-07T10:00:07Z',
      type: 'response_item',
      payload: { role: 'assistant', content: [{ type: 'output_text', text: 'Parser looks clean.' }] },
    },
  ]);

  const parsed = parseCodexSessionMessages(jsonl, sessionId);
  assert.equal(parsed.messages.length, 5);
  assert.deepEqual(parsed.messages.map(m => m.ordinal), [0, 1, 2, 3, 4]);
  assert.deepEqual(parsed.messages.map(m => m.has_thinking), [0, 1, 0, 1, 0]);
  assert.deepEqual(parsed.messages.map(m => m.role), ['user', 'assistant', 'assistant', 'assistant', 'assistant']);

  const firstThought = JSON.parse(parsed.messages[1].content) as Array<{ type: string; text?: string }>;
  assert.deepEqual(firstThought, [
    { type: 'thinking', text: '**Checking files**\n\nInspecting parser entry point.' },
  ]);

  const secondThought = JSON.parse(parsed.messages[3].content) as Array<{ type: string; text?: string }>;
  assert.deepEqual(secondThought, [
    { type: 'thinking', text: 'Synthesizing final answer.\n\nDouble checking edge cases.' },
  ]);
});

test('Codex resume-parse checkpoints keep identical reasoning deduplication and ordinals across chunk boundaries', () => {
  const sessionId = '22222222-2222-4333-8444-555555555555';
  const lines = [
    {
      timestamp: '2026-07-07T10:00:00Z',
      type: 'session_meta',
      payload: { id: sessionId, cwd: '/work/demo', source: 'cli' },
    },
    {
      timestamp: '2026-07-07T10:00:01Z',
      type: 'response_item',
      payload: { role: 'user', content: [{ type: 'input_text', text: 'First question' }] },
    },
    {
      timestamp: '2026-07-07T10:00:02Z',
      type: 'event_msg',
      payload: { type: 'agent_reasoning', text: 'Planning step one.' },
    },
    {
      timestamp: '2026-07-07T10:00:02Z',
      type: 'response_item',
      payload: {
        type: 'reasoning',
        summary: [{ type: 'summary_text', text: 'Planning step one.' }],
      },
    },
    {
      timestamp: '2026-07-07T10:00:03Z',
      type: 'response_item',
      payload: { role: 'assistant', content: [{ type: 'output_text', text: 'Done with step one.' }] },
    },
  ];

  const whole = parseCodexSessionMessages(toJsonl(lines), sessionId);
  assert.equal(whole.messages.length, 3);
  const chunk1 = parseCodexSessionChunk(toJsonl(lines.slice(0, 3)), sessionId);
  assert.equal(chunk1.resumable, true);
  const chunk2 = parseCodexSessionChunk(toJsonl(lines.slice(3)), sessionId, undefined, chunk1.state);

  const resumedMessages = [...chunk1.parsed.messages, ...chunk2.parsed.messages];
  assert.deepEqual(resumedMessages, whole.messages);
  assert.equal(chunk2.parsed.metadata.message_count, whole.metadata.message_count);
});

test('codex-jsonl promotes to full fidelity, projects reasoning to live items, and auto-upgrades parser_version 1 to the current version', () => {
  const db = getDb();
  assert.equal(codexHarnessAdapter.defaultFidelity, 'full');
  assert.ok(codexHarnessAdapter.watcherParserVersion >= 2);

  const codexHome = path.join(tempDir, 'codex-upgrade');
  const sessionId = '33333333-2222-4333-8444-555555555555';
  const filePath = path.join(codexHome, 'sessions', '2026', '07', '07', `rollout-2026-07-07T10-00-00-${sessionId}.jsonl`);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, toJsonl([
    {
      timestamp: '2026-07-07T10:00:00Z',
      type: 'session_meta',
      payload: { id: sessionId, cwd: '/work/demo', source: 'cli' },
    },
    {
      timestamp: '2026-07-07T10:00:01Z',
      type: 'response_item',
      payload: { role: 'user', content: [{ type: 'input_text', text: 'Audit reasoning' }] },
    },
    {
      timestamp: '2026-07-07T10:00:02Z',
      type: 'response_item',
      payload: {
        type: 'reasoning',
        summary: [{ type: 'summary_text', text: 'Reviewing codex-adapter capabilities.' }],
      },
    },
    {
      timestamp: '2026-07-07T10:00:03Z',
      type: 'response_item',
      payload: { role: 'assistant', content: [{ type: 'output_text', text: 'Promoted to full.' }] },
    },
  ]));

  const initial = syncCodexSessionFileDetailed(db, filePath, { parserVersion: 1 });
  assert.equal(initial.result, 'parsed');
  db.prepare(`
    UPDATE browsing_sessions
    SET fidelity = 'summary',
        capabilities_json = '{"history":"summary","search":"summary","tool_analytics":"summary","live_items":"summary"}'
    WHERE id = ?
  `).run(sessionId);

  const stats = codexHarnessAdapter.syncAll(db, { codexHome });
  assert.equal(stats.parsed, 1);
  assert.equal(stats.parserUpgrades, 1);

  const row = db.prepare(`
    SELECT integration_mode, fidelity, capabilities_json FROM browsing_sessions WHERE id = ?
  `).get(sessionId) as { integration_mode: string; fidelity: string; capabilities_json: string };
  assert.equal(row.integration_mode, 'codex-jsonl');
  assert.equal(row.fidelity, 'full');
  assert.deepEqual(JSON.parse(row.capabilities_json), {
    history: 'full',
    search: 'full',
    tool_analytics: 'full',
    live_items: 'full',
  });

  const watchedVersion = db.prepare('SELECT parser_version FROM watched_files WHERE file_path = ?').pluck().get(path.resolve(filePath));
  assert.equal(watchedVersion, codexHarnessAdapter.watcherParserVersion);

  const reasoningItems = db.prepare(`
    SELECT payload_json FROM session_items WHERE session_id = ? AND kind = 'reasoning'
  `).all(sessionId) as Array<{ payload_json: string }>;
  assert.equal(reasoningItems.length, 1);
  assert.deepEqual(JSON.parse(reasoningItems[0].payload_json), { text: 'Reviewing codex-adapter capabilities.' });

  const parsed = parseCodexSessionMessages(fs.readFileSync(filePath, 'utf8'), sessionId, filePath);
  insertParsedSession(db, parsed, filePath, 100, 'hash-redacted');
  syncCodexLiveSession(db, parsed, {
    forceResetLive: true,
    privacyPolicy: {
      capturePrompts: true,
      captureReasoning: false,
      captureToolArguments: true,
      diffPayloadMaxBytes: 1024,
    },
  });
  const redactedItem = db.prepare(`
    SELECT payload_json FROM session_items WHERE session_id = ? AND kind = 'reasoning'
  `).get(sessionId) as { payload_json: string };
  assert.deepEqual(JSON.parse(redactedItem.payload_json), {
    redacted: true,
    reason: 'reasoning_capture_disabled',
  });
});

test('thinking blocks from Claude, Codex, and Antigravity normalize identically for Live and Sessions', () => {
  const claudeBlock = { type: 'thinking', text: 'Claude thought' };
  const codexBlock = { type: 'thinking', text: 'Codex thought' };
  const antigravityBlock = { type: 'thinking', thinking: 'Antigravity thought' };

  for (const [block, expected] of [
    [claudeBlock, 'Claude thought'],
    [codexBlock, 'Codex thought'],
    [antigravityBlock, 'Antigravity thought'],
  ] as const) {
    assert.equal(thinkingText(block), expected);
    assert.equal(hasThinkingText({ content: JSON.stringify([block]) }), true);
    const liveItem = normalizeClaudeBlock('assistant', block, '2026-07-07T10:00:00Z');
    assert.deepEqual(liveItem, {
      kind: 'reasoning',
      created_at: '2026-07-07T10:00:00Z',
      payload: { text: expected },
    });
  }
});
