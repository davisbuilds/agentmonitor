import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import Database from 'better-sqlite3';
import type { ParsedSession } from '../src/parser/claude-code.js';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-claude-user-count-'));
process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'agentmonitor.db');
const { insertParsedSession, parseSessionMessages } = await import('../src/parser/claude-code.js');
const { parseCodexSessionMessages } = await import('../src/parser/codex-sessions.js');
const { parseAntigravityTranscript } = await import('../src/parser/antigravity-transcript.js');
const { syncClaudeHookLiveEvent } = await import('../src/live/claude-adapter.js');
const { syncAntigravityLiveSession } = await import('../src/live/antigravity-adapter.js');
const { syncCodexSummaryLiveEvent } = await import('../src/live/codex-adapter.js');
const { recountProjectedSummaryMessages } = await import('../src/live/projector.js');
const { initSchema, runDataMigrations } = await import('../src/db/schema.js');
const { closeDb, getDb } = await import('../src/db/connection.js');
const { getAnalyticsHourOfWeek, getSessionActivity } = await import('../src/db/v2-queries.js');

initSchema();
const db = getDb();
assert.equal(fs.realpathSync(db.name), fs.realpathSync(process.env.AGENTMONITOR_DB_PATH!));

after(() => {
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function line(role: 'user' | 'assistant', content: unknown, second: number): string {
  return JSON.stringify({
    type: role,
    sessionId: 's1',
    timestamp: `2026-07-07T10:00:0${second}.000Z`,
    message: { role, content },
  });
}

const transcript = [
  line('user', 'Fix the build', 0),
  line('assistant', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'pnpm lint' } }], 1),
  line('user', [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }], 2),
  line('assistant', [{ type: 'tool_use', id: 't2', name: 'Read', input: { file_path: 'a.ts' } }], 3),
  line('user', [{ type: 'tool_result', tool_use_id: 't2', content: '...' }], 4),
  line('assistant', [{ type: 'text', text: 'Fixed.' }], 5),
  line('user', [{ type: 'text', text: 'Thanks, now run the tests' }], 6),
].join('\n');

test('a Claude user message is a prompt, not a tool result returned to the model', () => {
  const parsed = parseSessionMessages(transcript, 's1');
  assert.equal(parsed.metadata.message_count, 7);
  assert.equal(parsed.metadata.user_message_count, 2);
});

interface Sent { content: unknown; fields?: Record<string, unknown>; counts: boolean }

const text = (value: string) => [{ type: 'text', text: value }];
const human = { origin: { kind: 'human' }, promptSource: 'typed' };

const recorded: Sent[] = [
  { content: 'Fix the build', fields: human, counts: true },
  { content: text('Queued while it worked'), fields: { origin: { kind: 'human' }, promptSource: 'queued' }, counts: true },
  { content: 'Asked by an SDK client', fields: { promptSource: 'sdk' }, counts: true },
  { content: [{ type: 'image', source: { type: 'url', url: 'https://example.test/a.png' } }], fields: human, counts: true },
  { content: '[Image: original 10x10, displayed at 5x5.]', fields: { isMeta: true }, counts: false },
  { content: '<task-notification><task-id>b1</task-id></task-notification>', fields: { origin: { kind: 'task-notification' }, promptSource: 'system' }, counts: false },
  { content: 'A build finished in the background.', fields: { origin: { kind: 'task-notification' } }, counts: false },
  { content: 'A teammate has a question for you.', fields: { origin: { kind: 'peer' }, isMeta: true }, counts: false },
  { content: 'Sent by something newer than this parser.', fields: { origin: { kind: 'some-new-kind' } }, counts: false },
  { content: 'A summary of the work so far.', fields: { isCompactSummary: true }, counts: false },
  { content: '<command-message>local-review</command-message>\n<command-name>/local-review</command-name>', counts: true },
  { content: text('Review the diff. Steps follow.'), fields: { isMeta: true }, counts: false },
];

const byTextAlone: Sent[] = [
  { content: 'Fix the build', counts: true },
  { content: '<local-command-caveat>Caveat: generated while running local commands.</local-command-caveat>', fields: { isMeta: true }, counts: false },
  { content: '<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args></command-args>', counts: true },
  { content: '<local-command-stdout>Set model to Opus</local-command-stdout>', counts: false },
  { content: '<bash-input>git status</bash-input>', counts: true },
  { content: '<bash-stdout>clean</bash-stdout><bash-stderr></bash-stderr>', counts: false },
  { content: '<task-notification><task-id>b1</task-id></task-notification>', counts: false },
  { content: 'This session is being continued from a previous conversation that ran out of context.', counts: false },
  { content: text('[Request interrupted by user for tool use]'), counts: false },
  { content: text('Base directory for this skill: /skills/demo\n\nDo the thing.'), counts: false },
  { content: '<system-reminder>Be brief.</system-reminder>\nNow run the tests', counts: true },
];

function claudeTranscript(sent: Sent[]): string {
  return sent.map(({ content, fields }, index) => JSON.stringify({
    type: 'user',
    sessionId: 's1',
    timestamp: `2026-07-07T10:00:${String(index).padStart(2, '0')}.000Z`,
    ...fields,
    message: { role: 'user', content },
  })).join('\n');
}

const expected = (sent: Sent[]): number => sent.filter(message => message.counts).length;

test('a Claude line counts by what the transcript records about who sent it', () => {
  for (const message of [...recorded, ...byTextAlone]) {
    const parsed = parseSessionMessages(claudeTranscript([message]), 's1');
    assert.equal(parsed.metadata.message_count, 1);
    assert.equal(parsed.metadata.user_message_count, message.counts ? 1 : 0, JSON.stringify(message));
  }
});

test('a message nobody sent keeps its place and its text', () => {
  const parsed = parseSessionMessages(claudeTranscript(recorded), 's1');
  assert.deepEqual(parsed.messages.map(message => message.ordinal), recorded.map((_, index) => index));
  const [notice] = JSON.parse(parsed.messages[6].content) as Array<{ type: string; text: string }>;
  assert.equal(notice.type, 'text');
  assert.equal(notice.text, 'A build finished in the background.');
});

test('nobody sends the messages of a subagent, whose parent writes its brief', () => {
  const brief = JSON.stringify({
    type: 'user', isSidechain: true, agentId: 'a1', sessionId: 's1',
    timestamp: '2026-07-07T10:00:00.000Z', message: { role: 'user', content: 'Search the docs' },
  });
  const child = parseSessionMessages(brief, 'agent-a1');
  assert.equal(child.metadata.relationship_type, 'subagent');
  assert.equal(child.metadata.user_message_count, 0);
  const inline = parseSessionMessages(`${claudeTranscript([recorded[0]])}\n${brief}`, 's1');
  assert.equal(inline.metadata.user_message_count, 1);
});

function codexTranscript(meta: Record<string, unknown>, prompts: string[][]): string {
  return [
    { type: 'session_meta', timestamp: '2026-07-08T10:00:00.000Z', payload: { id: 'c1', cwd: '/work/demo', ...meta } },
    ...prompts.map((texts, index) => ({
      type: 'response_item',
      timestamp: `2026-07-08T10:00:${String(index + 1).padStart(2, '0')}.000Z`,
      payload: { type: 'message', role: 'user', content: texts.map(value => ({ type: 'input_text', text: value })) },
    })),
  ].map(entry => JSON.stringify(entry)).join('\n');
}

const codexPrompts = [
  ['# AGENTS.md instructions for /work/demo\n\n<INSTRUCTIONS>Be brief.</INSTRUCTIONS>', '<environment_context><cwd>/work/demo</cwd></environment_context>'],
  ['Fix the build'],
  ['<image name=[Image #1]>', '</image>'],
  ['<turn_aborted>The user interrupted the previous turn.</turn_aborted>'],
  ['<skill><name>demo</name>Do the thing.</skill>'],
  ['<send_user_message_question_reply>Yes</send_user_message_question_reply>'],
];

test('Codex instructions, context and interruptions are not messages the user sent', () => {
  const conversation = parseCodexSessionMessages(codexTranscript({ source: 'cli' }, codexPrompts), 'c1');
  assert.equal(conversation.metadata.message_count, 6);
  assert.equal(conversation.metadata.user_message_count, 3);
});

test('Codex writes the prompts of its own reviews and of subagents', () => {
  const guardian = parseCodexSessionMessages(codexTranscript({ source: { subagent: { other: 'guardian' } } }, [['Review this action']]), 'g1');
  assert.equal(guardian.metadata.relationship_type, 'internal');
  assert.equal(guardian.metadata.user_message_count, 0);
  const child = parseCodexSessionMessages(codexTranscript({ source: { subagent: { thread_spawn: { parent_thread_id: 'c1' } } } }, [['Search the docs']]), 'k1');
  assert.equal(child.metadata.relationship_type, 'subagent');
  assert.equal(child.metadata.user_message_count, 0);
});

test('Antigravity text wrapped in its own system tags is not a message the user sent', () => {
  const file = path.join(tempDir, 'antigravity.jsonl');
  fs.writeFileSync(file, ['<USER_REQUEST>Fix the build</USER_REQUEST>', '<EPHEMERAL_MESSAGE>Stay brief.</EPHEMERAL_MESSAGE>']
    .map((content, index) => JSON.stringify({
      step_index: index, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: `2026-07-10T10:00:0${index}Z`, content,
    })).join('\n'));
  const parsed = parseAntigravityTranscript(file, 'ag1');
  assert.equal(parsed?.messages.length, 2);
  assert.equal(parsed?.userMessageCount, 1);
});

const heatmapTotal = (day: string): number => getAnalyticsHourOfWeek({ date_from: day, date_to: day })
  .reduce((sum, cell) => sum + cell.user_message_count, 0);
const minimapTotal = (id: string): number => getSessionActivity(id).data
  .reduce((sum, bucket) => sum + bucket.user_message_count, 0);
const storedCount = (id: string): number =>
  db.prepare('SELECT user_message_count FROM browsing_sessions WHERE id = ?').pluck().get(id) as number;

test('the session minimap and the hour heatmap agree with the stored count', () => {
  const store = (parsed: ReturnType<typeof parseSessionMessages>, name: string) =>
    insertParsedSession(db, parsed, path.join(tempDir, name), 1, name);
  store(parseSessionMessages(`${claudeTranscript(recorded)}\n${transcript}`, 's1'), 's1.jsonl');
  store(parseCodexSessionMessages(codexTranscript({ source: 'cli' }, codexPrompts), 'c1'), 'c1.jsonl');
  store(parseCodexSessionMessages(codexTranscript({ source: { subagent: { other: 'guardian' } } }, [['Review this action']]), 'g1'), 'g1.jsonl');

  assert.equal(storedCount('s1'), expected(recorded) + 2);
  assert.equal(minimapTotal('s1'), storedCount('s1'));
  assert.equal(heatmapTotal('2026-07-07'), storedCount('s1'));
  assert.equal(minimapTotal('c1'), 3);
  assert.equal(minimapTotal('g1'), 0);
  assert.equal(heatmapTotal('2026-07-08'), 3);
});

function liveRow(id: number, overrides: Record<string, unknown>) {
  return {
    id, event_id: `live-${id}`, schema_version: 1, session_id: 'live', agent_type: 'codex', event_type: 'user_prompt',
    tool_name: null, status: 'success', tokens_in: 0, tokens_out: 0, branch: null, project: 'demo', duration_ms: null,
    created_at: '2026-07-09T10:00:00.000Z', client_timestamp: '2026-07-09T10:00:00.000Z', metadata: '{}',
    payload_truncated: 0, model: null, cost_usd: null, cache_read_tokens: 0, cache_write_tokens: 0, source: 'hook',
    ...overrides,
  } as Parameters<typeof syncClaudeHookLiveEvent>[1];
}

test('a live prompt counts only when someone sent it, and a recount says the same', () => {
  const claude = (id: number, message: string) => syncClaudeHookLiveEvent(db, liveRow(id, {
    session_id: 'live-claude', agent_type: 'claude_code', metadata: JSON.stringify({ message }),
  }));
  claude(1, 'Fix the build');
  claude(2, '<task-notification><task-id>b1</task-id></task-notification>');
  assert.equal(storedCount('live-claude'), 1);

  const codex = (id: number, session: string, message: string | null, model: string | null = null) => syncCodexSummaryLiveEvent(db, liveRow(id, {
    session_id: session, source: 'otel', model, metadata: JSON.stringify(message === null ? {} : { message }),
  }));
  codex(3, 'live-codex', 'Fix the build');
  codex(4, 'live-codex', '<environment_context><cwd>/work</cwd></environment_context>');
  codex(5, 'live-review', null, 'codex-auto-review');
  codex(6, 'live-review', 'Review this action');
  codex(7, 'live-review-late', 'Review this action');
  codex(8, 'live-review-late', null, 'codex-auto-review');
  assert.equal(storedCount('live-codex'), 1);
  assert.equal(storedCount('live-review'), 0);
  assert.equal(storedCount('live-review-late'), 0);
  for (const id of ['live-codex', 'live-review', 'live-review-late']) {
    const before = storedCount(id);
    recountProjectedSummaryMessages(db, id);
    assert.equal(storedCount(id), before);
  }
});

test('a recount agrees when prompt capture is off and the text was not kept', () => {
  const privacyPolicy = { capturePrompts: false, captureReasoning: false, captureToolArguments: false, diffPayloadMaxBytes: 1_000 };
  const send = (id: number, message: string) => syncCodexSummaryLiveEvent(db, liveRow(id, {
    session_id: 'live-private', source: 'otel', metadata: JSON.stringify({ message }),
  }), { privacyPolicy });
  send(20, 'Fix the build');
  send(21, '<environment_context><cwd>/work/private</cwd></environment_context>');
  assert.equal(storedCount('live-private'), 1);
  recountProjectedSummaryMessages(db, 'live-private');
  assert.equal(storedCount('live-private'), 1);
  const payloads = db.prepare("SELECT payload_json FROM session_items WHERE session_id = 'live-private' ORDER BY id").pluck().all() as string[];
  assert.deepEqual(payloads.map(payload => JSON.parse(payload)), [
    { redacted: true, reason: 'prompt_capture_disabled' },
    { redacted: true, reason: 'prompt_capture_disabled', injected: true },
  ]);
});

for (const order of ['parent first', 'child first']) {
  test(`a subagent only its parent names counts no user messages after every sync, ${order}`, () => {
    const key = order.replace(' ', '-');
    const [parentId, childId] = [`ag-parent-${key}`, `ag-child-${key}`];
    const session = (id: string, prompt: string): ParsedSession => {
      const file = path.join(tempDir, `${id}.jsonl`);
      fs.writeFileSync(file, JSON.stringify({ type: 'USER_INPUT', content: `<USER_REQUEST>${prompt}</USER_REQUEST>`, created_at: '2026-07-07T10:00:00Z' }) + '\n');
      const { messages, userMessageCount } = parseAntigravityTranscript(file, id);
      return { messages, toolCalls: [], metadata: {
        session_id: id, project: null, agent: 'antigravity', first_message: prompt, started_at: null, ended_at: null,
        message_count: messages.length, user_message_count: userMessageCount, parent_session_id: null, relationship_type: null,
        integration_mode: 'antigravity-transcript', fidelity: 'full',
      } };
    };
    const parent = session(parentId, 'Check the docs');
    parent.toolCalls.push({ session_id: parentId, tool_name: 'invoke_subagent', category: 'Agent', tool_use_id: 'call-1',
      input_json: '{}', subagent_session_id: childId, message_ordinal: 0 });
    const child = session(childId, 'Search the docs');
    assert.equal(child.metadata.user_message_count, 1, 'control: the child file alone looks like a conversation');
    const insert = (parsed: ParsedSession) => insertParsedSession(db, parsed, path.join(tempDir, parsed.metadata.session_id), 1, 'hash');
    const steps = order === 'parent first' ? [parent, child] : [child, parent];
    steps.forEach(insert);
    assert.equal(storedCount(childId), 0, 'after the first sync');
    insert(child);
    assert.equal(storedCount(childId), 0, 'after the child is read again');
    syncAntigravityLiveSession(db, child);
    assert.equal(storedCount(childId), 0, 'after the live projection');
    assert.equal(storedCount(parentId), 1);
  });
}

test('the data migration recounts sessions stored before the rule', () => {
  db.exec("DELETE FROM messages; DELETE FROM browsing_sessions WHERE id NOT LIKE 'live-%'");
  const addSession = db.prepare(`INSERT INTO browsing_sessions (id, agent, integration_mode, relationship_type, message_count, user_message_count)
    VALUES (?, ?, ?, ?, 9, 9)`);
  const message = db.prepare('INSERT INTO messages (session_id, ordinal, role, content) VALUES (?, ?, ?, ?)');
  const store = (id: string, contents: unknown[]) => contents.forEach((content, ordinal) =>
    message.run(id, ordinal, 'user', JSON.stringify(typeof content === 'string' ? text(content) : content)));

  addSession.run('old-claude', 'claude', 'claude-jsonl', null);
  store('old-claude', [...byTextAlone.map(sent => sent.content), [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }]]);
  addSession.run('old-child', 'claude', 'claude-jsonl', 'subagent');
  store('old-child', ['Search the docs']);
  addSession.run('old-codex', 'codex', 'codex-jsonl', 'conversation');
  store('old-codex', codexPrompts.map(texts => texts.flatMap(text)));
  addSession.run('old-review', 'codex', 'codex-jsonl', 'internal');
  store('old-review', ['Review this action']);
  addSession.run('old-antigravity', 'antigravity', 'antigravity-transcript', null);
  store('old-antigravity', ['Fix the build', '<EPHEMERAL_MESSAGE>Stay brief.</EPHEMERAL_MESSAGE>']);
  addSession.run('no-messages', 'claude', 'claude-jsonl', null);
  addSession.run('old-otel-review', 'codex', 'codex-otel', 'internal');
  db.prepare("UPDATE browsing_sessions SET user_message_count = 7 WHERE id = 'live-codex'").run();

  db.pragma('user_version = 43');
  runDataMigrations(db);

  const counts = Object.fromEntries((db.prepare("SELECT id, user_message_count AS count FROM browsing_sessions WHERE id LIKE 'old-%' OR id IN ('no-messages', 'live-codex')")
    .all() as Array<{ id: string; count: number }>).map(row => [row.id, row.count]));
  assert.deepEqual(counts, {
    'old-claude': expected(byTextAlone), 'old-child': 0, 'old-codex': 3, 'old-review': 0, 'old-antigravity': 1,
    'no-messages': 0, 'old-otel-review': 0, 'live-codex': 7,
  });
});

for (const { name, count, copied } of [
  { name: 'a recount that changes a stored count keeps a copy of the store first', count: 9, copied: true },
  { name: 'a recount with nothing to correct writes no rollback copy', count: 1, copied: false },
]) {
  test(name, () => {
    const dir = fs.mkdtempSync(path.join(tempDir, 'v44-'));
    const store = new Database(path.join(dir, 'store.db'));
    try {
      initSchema(store);
      store.prepare(`INSERT INTO browsing_sessions (id, agent, integration_mode, message_count, user_message_count)
        VALUES ('old', 'claude', 'claude-jsonl', 2, ?)`).run(count);
      const message = store.prepare("INSERT INTO messages (session_id, ordinal, role, content) VALUES ('old', ?, 'user', ?)");
      message.run(0, JSON.stringify(text('Fix the build')));
      message.run(1, JSON.stringify(text('<task-notification>done</task-notification>')));
      store.pragma('user_version = 43');
      initSchema(store);
      const stored = 'SELECT user_message_count FROM browsing_sessions';
      assert.equal(store.prepare(stored).pluck().get(), 1);
      const rollback = path.join(dir, 'backups', 'rollback.db');
      assert.equal(fs.existsSync(rollback), copied);
      if (!copied) return;
      const copy = new Database(rollback, { readonly: true, fileMustExist: true });
      try {
        assert.equal(copy.pragma('user_version', { simple: true }), 43);
        assert.equal(copy.prepare(stored).pluck().get(), count);
      } finally { copy.close(); }
    } finally { store.close(); }
  });
}
