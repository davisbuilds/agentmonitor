import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import Database from 'better-sqlite3';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-inter-agent-'));
process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'unused.db');

const { initSchema } = await import('../src/db/schema.js');
const { insertParsedSession, parseSessionMessages } = await import('../src/parser/claude-code.js');
const { parseCodexSessionMessages } = await import('../src/parser/codex-sessions.js');
const { syncCodexLiveSession } = await import('../src/live/codex-adapter.js');

const handles: Database.Database[] = [];
after(() => {
  for (const handle of handles) if (handle.open) handle.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

let stores = 0;
function store(): Database.Database {
  const db = new Database(path.join(tempDir, `store-${++stores}.db`));
  handles.push(db);
  initSchema(db);
  return db;
}

const jsonl = (lines: object[]) => lines.map(line => JSON.stringify(line)).join('\n') + '\n';
const at = (second: number) => new Date(Date.UTC(2026, 11, 1, 10, 0, second)).toISOString();
const parentUuid = '019d0000-0000-7000-8000-000000000101';
const ciphertext = `gAAAAAB${'x'.repeat(120)}==`;

function agentMessage(second: number, author: string, recipient: string, type: string, body: string | null): object[] {
  const header = `Message Type: ${type}\nTask name: ${recipient}\nSender: ${author}\nPayload:\n`;
  return [
    { timestamp: at(second), type: 'inter_agent_communication_metadata', payload: { trigger_turn: true } },
    { timestamp: at(second), type: 'response_item', payload: {
      type: 'agent_message', id: `msg-${second}`, author, recipient,
      content: body === null
        ? [{ type: 'input_text', text: header }, { type: 'encrypted_content', encrypted_content: ciphertext }]
        : [{ type: 'input_text', text: `${header}${body}` }],
      internal_chat_message_metadata_passthrough: { turn_id: 't', create_time: 1 },
    } },
  ];
}

const parentRollout = jsonl([
  { timestamp: at(0), type: 'session_meta', payload: { id: parentUuid, cwd: '/work/project', originator: 'codex_cli_rs', timestamp: at(0), source: 'cli' } },
  { timestamp: at(1), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Split the review' }] } },
  { timestamp: at(2), type: 'response_item', payload: { type: 'function_call', name: 'spawn_agent', call_id: 'call_spawn',
    arguments: JSON.stringify({ task_name: 'review', fork_turns: 'none', model: 'gpt-6.1-sol', reasoning_effort: 'high', message: ciphertext }) } },
  { timestamp: at(3), type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_spawn', output: JSON.stringify({ task_name: '/root/review' }) } },
  { timestamp: at(4), type: 'response_item', payload: { type: 'function_call', name: 'send_message', call_id: 'call_send',
    arguments: JSON.stringify({ target: '/root/review', message: ciphertext }) } },
  { timestamp: at(5), type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_send', output: '' } },
  ...agentMessage(6, '/root/review', '/root', 'MESSAGE', null),
  ...agentMessage(7, '/root/review', '/root', 'MESSAGE', null),
  ...agentMessage(8, '/root/review', '/root', 'FINAL_ANSWER', 'Reviewed; two findings.'),
  { timestamp: at(9), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'The review is in.' }] } },
]);

const captureAll = { capturePrompts: true, captureReasoning: true, captureToolArguments: true, diffPayloadMaxBytes: 32768 };

function sync(db: Database.Database, content = parentRollout, privacyPolicy = captureAll) {
  const parsed = parseCodexSessionMessages(content, parentUuid, `/work/rollout-${parentUuid}.jsonl`);
  db.transaction(() => {
    const { messagesKept } = insertParsedSession(db, parsed, `/work/rollout-${parentUuid}.jsonl`, content.length, `hash-${content.length}`);
    syncCodexLiveSession(db, parsed, { keptMessages: messagesKept, privacyPolicy });
  })();
  return parsed;
}

test('inter-agent messages become agent-role transcript turns with author, recipient and type', () => {
  const parsed = parseCodexSessionMessages(parentRollout, parentUuid, '/work/rollout.jsonl');
  const agent = parsed.messages.filter(message => message.role === 'agent').map(message => JSON.parse(message.content));
  assert.deepEqual(agent, [
    [{ type: 'agent_message', author: '/root/review', recipient: '/root', message_type: 'message', encrypted: true }],
    [{ type: 'agent_message', author: '/root/review', recipient: '/root', message_type: 'message', encrypted: true }],
    [{ type: 'agent_message', author: '/root/review', recipient: '/root', message_type: 'final_answer', text: 'Reviewed; two findings.' }],
  ]);
  assert.equal(parsed.metadata.user_message_count, 1, 'agent messages are not prompts');
  assert.equal(parsed.metadata.first_message, 'Split the review');
});

test('encrypted spawn and send arguments are stored as a marker, never as ciphertext', () => {
  const db = store();
  sync(db);
  const stored = db.prepare('SELECT tool_name, input_json FROM tool_calls ORDER BY id').all() as Array<{ tool_name: string; input_json: string }>;
  assert.deepEqual(stored.map(row => [row.tool_name, JSON.parse(row.input_json).message]), [
    ['spawn_agent', { encrypted: true, bytes: ciphertext.length }],
    ['send_message', { encrypted: true, bytes: ciphertext.length }],
  ]);
  assert.equal(JSON.parse(stored[0].input_json).model, 'gpt-6.1-sol', 'the rest of the call is kept');
  for (const table of ['messages', 'tool_calls', 'session_items']) {
    const column = table === 'messages' ? 'content' : table === 'tool_calls' ? 'input_json' : 'payload_json';
    assert.equal(db.prepare(`SELECT COUNT(*) FROM ${table} WHERE ${column} LIKE '%gAAAAA%'`).pluck().get(), 0, `${table} holds no ciphertext`);
  }
});

test('inter-agent messages project to live items of their own kind and stay inline', () => {
  const db = store();
  sync(db);
  const items = db.prepare("SELECT kind, payload_json, ref_message_id FROM session_items WHERE kind = 'inter_agent_message' ORDER BY id").all() as
    Array<{ kind: string; payload_json: string; ref_message_id: number | null }>;
  assert.deepEqual(items.map(item => JSON.parse(item.payload_json)), [
    { author: '/root/review', recipient: '/root', message_type: 'message', encrypted: true },
    { author: '/root/review', recipient: '/root', message_type: 'message', encrypted: true },
    { author: '/root/review', recipient: '/root', message_type: 'final_answer', text: 'Reviewed; two findings.' },
  ]);
  assert.ok(items.every(item => item.ref_message_id === null));
});

test('with prompt capture off, inter-agent live items keep their routing and drop their text, as prompts do', () => {
  const db = store();
  sync(db, parentRollout, { ...captureAll, capturePrompts: false });
  const items = db.prepare(`
    SELECT kind, payload_json, ref_message_id FROM session_items
    WHERE kind IN ('user_message', 'inter_agent_message') ORDER BY id
  `).all() as Array<{ kind: string; payload_json: string; ref_message_id: number | null }>;
  const redacted = { redacted: true, reason: 'prompt_capture_disabled' };
  assert.deepEqual(items.map(item => [item.kind, JSON.parse(item.payload_json)]), [
    ['user_message', redacted],
    ['inter_agent_message', { author: '/root/review', recipient: '/root', message_type: 'message', encrypted: true, ...redacted }],
    ['inter_agent_message', { author: '/root/review', recipient: '/root', message_type: 'message', encrypted: true, ...redacted }],
    ['inter_agent_message', { author: '/root/review', recipient: '/root', message_type: 'final_answer', ...redacted }],
  ]);
  assert.ok(items.every(item => item.ref_message_id === null), 'redacted items are never references to the transcript text');
  assert.equal(db.prepare("SELECT COUNT(*) FROM session_items WHERE payload_json LIKE '%two findings%'").pluck().get(), 0);
  assert.equal(db.prepare("SELECT COUNT(*) FROM session_turns WHERE title LIKE '%two findings%'").pluck().get(), 0);
  assert.deepEqual(
    db.prepare("SELECT title FROM session_turns WHERE title LIKE '%→%' ORDER BY id").pluck().all(),
    ['/root/review → /root', '/root/review → /root', '/root/review → /root'],
  );
});

test('a pinned message keeps its pin when a re-sync inserts turns before it', () => {
  const db = store();
  const line = (second: number, role: string, text: string) => ({
    type: role, sessionId: 'pinned', cwd: '/work/project', timestamp: at(second), message: { role, content: [{ type: 'text', text }] },
  });
  const before = jsonl([line(1, 'user', 'first'), line(3, 'assistant', 'answer'), line(5, 'user', 'keep this')]);
  const afterInsert = jsonl([line(1, 'user', 'first'), line(2, 'assistant', 'inserted'), line(3, 'assistant', 'answer'), line(5, 'user', 'keep this')]);
  const write = (content: string) => insertParsedSession(db, parseSessionMessages(content, 'pinned', '/work/pinned.jsonl'), '/work/pinned.jsonl', content.length, `hash-${content.length}`);
  write(before);
  const pinnedId = db.prepare("SELECT id FROM messages WHERE session_id = 'pinned' AND ordinal = 2").pluck().get() as number;
  db.prepare("INSERT INTO pinned_messages (session_id, message_id, message_ordinal) VALUES ('pinned', ?, 2)").run(pinnedId);
  write(afterInsert);
  const pin = db.prepare(`
    SELECT p.message_ordinal, p.message_id = m.id AS same_row, m.content FROM pinned_messages p
    JOIN messages m ON m.session_id = p.session_id AND m.ordinal = p.message_ordinal
  `).get() as { message_ordinal: number; same_row: number; content: string };
  assert.equal(pin.message_ordinal, 3);
  assert.equal(pin.same_row, 1);
  assert.match(pin.content, /keep this/);
});

test('a moved pin takes the place of a pin whose message is gone, and the sync still succeeds', () => {
  const db = store();
  const line = (second: number, role: string, text: string) => ({
    type: role, sessionId: 'pins', cwd: '/work/project', timestamp: at(second), message: { role, content: [{ type: 'text', text }] },
  });
  const write = (content: string) => insertParsedSession(db, parseSessionMessages(content, 'pins', '/work/pins.jsonl'), '/work/pins.jsonl', content.length, `hash-${content.length}`);
  write(jsonl([line(1, 'user', 'first'), line(3, 'assistant', 'answer'), line(5, 'user', 'keep this'), line(7, 'assistant', 'later removed')]));
  for (const ordinal of [2, 3]) {
    const id = db.prepare("SELECT id FROM messages WHERE session_id = 'pins' AND ordinal = ?").pluck().get(ordinal) as number;
    db.prepare("INSERT INTO pinned_messages (session_id, message_id, message_ordinal) VALUES ('pins', ?, ?)").run(id, ordinal);
  }
  write(jsonl([line(1, 'user', 'first'), line(2, 'assistant', 'inserted'), line(3, 'assistant', 'answer'), line(5, 'user', 'keep this')]));
  const pins = db.prepare(`
    SELECT p.message_ordinal, m.content FROM pinned_messages p
    LEFT JOIN messages m ON m.session_id = p.session_id AND m.ordinal = p.message_ordinal ORDER BY p.message_ordinal
  `).all() as Array<{ message_ordinal: number; content: string }>;
  assert.equal(pins.length, 1);
  assert.equal(pins[0].message_ordinal, 3);
  assert.match(pins[0].content, /keep this/);
});

test('ciphertext quoted inside message text is replaced by a marker with its size', () => {
  const quoted = jsonl([
    { timestamp: at(0), type: 'session_meta', payload: { id: parentUuid, cwd: '/work/project', timestamp: at(0), source: 'cli' } },
    { timestamp: at(1), type: 'response_item', payload: { type: 'message', role: 'user', content: [
      { type: 'input_text', text: `[117] tool send_message call: {"target":"review","message":"${ciphertext}"} then continue` },
    ] } },
  ]);
  const parsed = parseCodexSessionMessages(quoted, parentUuid, '/work/rollout.jsonl');
  const [text] = JSON.parse(parsed.messages[0].content) as Array<{ text: string }>;
  assert.equal(text.text, `[117] tool send_message call: {"target":"review","message":"[encrypted, ${ciphertext.length} bytes]"} then continue`);
});

test('ciphertext quoted inside a readable inter-agent message is stored as a marker', () => {
  const quoting = jsonl([
    { timestamp: at(0), type: 'session_meta', payload: { id: parentUuid, cwd: '/work/project', timestamp: at(0), source: 'cli' } },
    ...agentMessage(1, '/root/review', '/root', 'FINAL_ANSWER', `The call sent {"message":"${ciphertext}"} twice.`),
  ]);
  const parsed = parseCodexSessionMessages(quoting, parentUuid, '/work/rollout.jsonl');
  const [block] = JSON.parse(parsed.messages[0].content) as Array<{ text: string }>;
  assert.equal(block.text, `The call sent {"message":"[encrypted, ${ciphertext.length} bytes]"} twice.`);
});
