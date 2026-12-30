import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-claude-mid-turn-'));
process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'agentmonitor.db');
const { parseSessionMessages } = await import('../src/parser/claude-code.js');
const { getHarnessAdapter } = await import('../src/harnesses/registry.js');
const { initSchema } = await import('../src/db/schema.js');
const { closeDb, getDb } = await import('../src/db/connection.js');
const { pendingUserMessageRecounts } = await import('../src/db/user-messages.js');
const {
  getAnalyticsHourOfWeek, getSessionActivity, getSessionMessages, listPinnedMessages, pinMessage, searchMessages,
} = await import('../src/db/v2-queries.js');

const claude = getHarnessAdapter('claude')!;
initSchema();
const db = getDb();
assert.equal(fs.realpathSync(db.name), fs.realpathSync(process.env.AGENTMONITOR_DB_PATH!));

after(() => {
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const at = (second: number) => `2026-07-07T10:00:${String(second).padStart(2, '0')}.000Z`;
const line = (role: 'user' | 'assistant', content: unknown, second: number) => ({ type: role, timestamp: at(second), message: { role, content } });
const queued = (origin: string | undefined, prompt: unknown, second: number, fields: Record<string, unknown> = {}) => ({
  type: 'attachment', timestamp: at(second), isSidechain: false,
  attachment: { type: 'queued_command', prompt, commandMode: 'prompt', ...(origin ? { origin: { kind: origin } } : {}), timestamp: at(second), ...fields },
});
const jsonl = (id: string, lines: object[]) => lines.map(entry => `${JSON.stringify({ sessionId: id, ...entry })}\n`).join('');

const before = [
  line('user', 'Fix the build', 0),
  line('assistant', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'pnpm lint' } }], 1),
  line('user', [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }], 4),
];
const typed = queued('human', 'Also check the walrus fixtures', 2);
const afterwards = [
  line('assistant', [{ type: 'tool_use', id: 't2', name: 'Read', input: { file_path: 'walrus.ts' } }], 5),
  line('user', [{ type: 'tool_result', tool_use_id: 't2', content: '...' }], 6),
  line('assistant', [{ type: 'text', text: 'Both are fixed.' }], 7),
];

test('a message typed while Claude works is a user message at its place in the transcript', () => {
  const parsed = parseSessionMessages(jsonl('s1', [...before, typed, ...afterwards]), 's1');
  assert.deepEqual(parsed.messages.map(message => [message.ordinal, message.role]), [
    [0, 'user'], [1, 'assistant'], [2, 'user'], [3, 'user'], [4, 'assistant'], [5, 'user'], [6, 'assistant'],
  ]);
  assert.deepEqual(JSON.parse(parsed.messages[3].content), [{ type: 'text', text: 'Also check the walrus fixtures' }]);
  assert.equal(parsed.messages[3].timestamp, at(2));
  assert.equal(parsed.metadata.message_count, 7);
  assert.equal(parsed.metadata.user_message_count, 2);
  assert.deepEqual(parsed.toolCalls.map(call => call.message_ordinal), [1, 4]);
});

test('a pasted image arrives with the text typed beside it', () => {
  const prompt = [{ type: 'text', text: 'Like this' }, { type: 'image', source: { type: 'url', url: 'https://example.test/a.png' } }];
  const parsed = parseSessionMessages(jsonl('s1', [...before, queued('human', prompt, 2)]), 's1');
  assert.deepEqual(JSON.parse(parsed.messages[3].content), prompt);
  assert.equal(parsed.metadata.user_message_count, 2);
});

test('what the harness or another agent queues is not stored, nor is any other attachment', () => {
  const notice = '<task-notification><task-id>b1</task-id></task-notification>';
  const others = [
    queued('task-notification', notice, 2, { commandMode: 'task-notification' }),
    queued(undefined, notice, 2, { commandMode: 'task-notification' }),
    queued('peer', 'A question from another session', 2, { isMeta: true }),
    queued('coordinator', 'Stop and report', 2, { isMeta: true }),
    queued('some-new-kind', 'Sent by something newer than this parser', 2),
    { type: 'attachment', timestamp: at(2), attachment: { type: 'hook_success', origin: { kind: 'human' }, prompt: 'Not a message' } },
    { type: 'attachment', timestamp: at(2) },
  ];
  for (const other of others) {
    const parsed = parseSessionMessages(jsonl('s1', [...before, other, ...afterwards]), 's1');
    assert.equal(parsed.metadata.message_count, 6, JSON.stringify(other));
    assert.equal(parsed.metadata.user_message_count, 1, JSON.stringify(other));
  }
});

function transcript(id: string, lines: object[]): string {
  const file = path.join(tempDir, `${id}.jsonl`);
  fs.writeFileSync(file, jsonl(id, lines));
  return file;
}

const liveItems = (id: string) => db.prepare(`
  SELECT t.source_turn_id AS turn, i.kind FROM session_items i JOIN session_turns t ON t.id = i.turn_id WHERE i.session_id = ? ORDER BY i.id
`).all(id) as Array<{ turn: string; kind: string }>;
const storedCount = (id: string) => db.prepare('SELECT user_message_count FROM browsing_sessions WHERE id = ?').pluck().get(id);

test('the counts, search, activity map, heatmap and live items all include it', () => {
  claude.syncFile(db, transcript('surfaces', [...before, typed, ...afterwards]));

  assert.equal(storedCount('surfaces'), 2);
  assert.equal(getSessionActivity('surfaces').data.reduce((sum, bucket) => sum + bucket.user_message_count, 0), 2);
  assert.equal(getAnalyticsHourOfWeek({ date_from: '2026-07-07', date_to: '2026-07-07' })
    .reduce((sum, cell) => sum + cell.user_message_count, 0), 2);
  assert.deepEqual(searchMessages({ q: 'walrus fixtures' }).data.map(row => [row.session_id, row.message_ordinal]), [['surfaces', 3]]);
  assert.deepEqual(liveItems('surfaces').filter(item => item.kind === 'user_message'), [
    { turn: 'claude-message:0', kind: 'user_message' }, { turn: 'claude-message:3', kind: 'user_message' },
  ]);
  assert.deepEqual(pendingUserMessageRecounts(db), []);
});

test('a session read as it grows ends the same as one read whole', () => {
  const file = transcript('growing', before);
  claude.syncFile(db, file);
  fs.appendFileSync(file, jsonl('growing', [typed]));
  const resumed = claude.syncFile(db, file) as { parse?: string };
  assert.equal(resumed.parse, 'resumed');
  assert.equal(storedCount('growing'), 2);
  fs.appendFileSync(file, jsonl('growing', afterwards));
  claude.syncFile(db, file);

  const stored = (id: string) => getSessionMessages(id).data.map(({ ordinal, role, content, timestamp }) => ({ ordinal, role, content, timestamp }));
  assert.deepEqual(stored('growing'), stored('surfaces'));
  assert.deepEqual(liveItems('growing'), liveItems('surfaces'));
});

test('a session stored before this gains the message on upgrade, and its pins stay on their messages', () => {
  const file = transcript('upgraded', [...before, ...afterwards]);
  claude.syncFile(db, file, { parserVersion: 2 });
  const pinned = [2, 5].map(ordinal => getSessionMessages('upgraded').data[ordinal]);
  for (const message of pinned) pinMessage('upgraded', message.id);

  const whole = jsonl('upgraded', [...before, typed, ...afterwards]);
  fs.writeFileSync(file, whole);
  db.prepare('UPDATE watched_files SET file_hash = ? WHERE file_path = ?').run(crypto.createHash('sha256').update(whole).digest('hex'), file);
  assert.equal(claude.syncFile(db, file, { parserVersion: 2 }).result, 'skipped', 'control: the old parser has read this file');
  assert.equal(claude.syncFile(db, file).result, 'parsed');

  assert.equal(storedCount('upgraded'), 2);
  const pins = listPinnedMessages({ session_id: 'upgraded' }).sort((a, b) => a.message_ordinal - b.message_ordinal);
  assert.deepEqual(pins.map(pin => [pin.message_ordinal, pin.content]), [[2, pinned[0].content], [6, pinned[1].content]]);
});
