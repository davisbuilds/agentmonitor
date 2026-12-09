import assert from 'node:assert/strict';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { planItemReference } from '../src/db/item-references.js';
import {
  createToolCallResultLookup,
  loadSuccessfulToolCallResults,
  type ToolResultItem,
  type ToolResultMessage,
} from '../src/db/tool-call-results.js';

const call = { session_id: 'session', tool_use_id: 'call', message_id: 2 };

function item(payload: unknown, status = 'success', sessionId = call.session_id): ToolResultItem {
  return {
    session_id: sessionId,
    source_item_id: call.tool_use_id,
    kind: 'tool_result',
    status,
    payload_json: JSON.stringify(payload),
  };
}

function message(id: number, role: string, payload: Record<string, unknown>, sessionId = call.session_id): ToolResultMessage {
  return {
    id,
    session_id: sessionId,
    role,
    content: JSON.stringify([{ type: 'tool_result', tool_use_id: call.tool_use_id, ...payload }]),
  };
}

test('uses the hydrated item for a recorded result and preserves structured text and errors', () => {
  const payload = {
    content: [{ type: 'text', text: 'first' }, { type: 'image' }, { type: 'text', text: 'second' }],
    is_error: true,
  };
  const lookup = createToolCallResultLookup([item(payload, 'error')], [message(1, 'user', { content: 'fallback' })]);

  assert.deepEqual(lookup(call), { text: 'first\nsecond', isError: true, outcome: null, payload });
});

test('prefers a recorded user result over a running receipt and keeps empty outputs', () => {
  const lookup = createToolCallResultLookup([item({ content: 'running', outcome: 'unrecorded' }, 'completed')], [
    message(1, 'user', { content: 'running', outcome: 'unrecorded' }),
    message(3, 'user', { content: '', is_error: false }),
  ]);

  assert.equal(lookup(call)?.text, '');
  assert.equal(lookup(call)?.isError, false);
  assert.equal(lookup(call)?.outcome, null);
});

test('finds a native Codex receipt only in its originating assistant message and session', () => {
  const lookup = createToolCallResultLookup([item({ content: 'wrong session' }, 'success', 'other')], [
    message(1, 'assistant', { content: 'wrong assistant' }),
    message(2, 'assistant', { content: 'native failure', is_error: true }),
    message(3, 'user', { content: 'wrong session' }, 'other'),
  ]);

  assert.equal(lookup(call)?.text, 'native failure');
  assert.equal(lookup(call)?.isError, true);
  assert.equal(lookup({ ...call, message_id: 3 }), null);
  assert.equal(lookup({ ...call, tool_use_id: null }), null);
});

test('keeps Antigravity eligibility and falls back to user result text for structured item content', () => {
  const lookup = createToolCallResultLookup([
    item({ content: 'failed item', is_error: true }, 'error'),
    item({ content: [{ type: 'text', text: 'structured item' }] }),
  ], [
    message(1, 'user', { content: 'failed message', is_error: true }),
    message(2, 'assistant', { content: 'assistant' }),
    message(3, 'user', { content: 'running', outcome: 'unrecorded' }),
    message(4, 'user', { content: 'legacy user result' }),
  ], { successfulOnly: true, userMessagesOnly: true });

  assert.equal(lookup(call)?.text, 'legacy user result');

  const unsuccessful = createToolCallResultLookup([item({ content: 'failed' }, 'error')], [
    message(2, 'assistant', { content: 'assistant' }),
    message(3, 'user', { content: 'running', outcome: 'unrecorded' }),
  ], { successfulOnly: true, userMessagesOnly: true });
  assert.equal(unsuccessful(call), null);
});

test('falls back to message text when a recorded item has no content', () => {
  const lookup = createToolCallResultLookup([item({ is_error: true }, 'error')], [
    message(1, 'user', { content: 'Failure details', is_error: true }),
  ]);
  assert.equal(lookup(call)?.text, 'Failure details');
  assert.equal(lookup(call)?.isError, true);
});

test('the ledger hydrates matching results before falling back to eligible user messages', t => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, content TEXT, role TEXT);
    CREATE TABLE session_items (
      id INTEGER PRIMARY KEY, session_id TEXT, source_item_id TEXT, kind TEXT, status TEXT, payload_json TEXT,
      ref_message_id INTEGER, ref_block_index INTEGER, ref_resolver INTEGER, ref_payload_sha256 TEXT, ref_payload_bytes INTEGER
    );
  `);
  const text = 'reference result '.repeat(20);
  const referenceMessage = message(5, 'user', { content: text, is_error: false });
  const storedItem = item({ content: text, is_error: false });
  const plan = planItemReference({ ...storedItem, ordinal: 0, turn_source_id: 'antigravity-message:5' }, () => referenceMessage);
  assert.equal(plan.kind, 'reference');
  if (plan.kind !== 'reference') return;

  const insertMessage = db.prepare('INSERT INTO messages (id, session_id, content, role) VALUES (@id, @session_id, @content, @role)');
  insertMessage.run(message(1, 'user', { content: 'wrong session' }, 'other'));
  insertMessage.run(message(2, 'assistant', { content: 'wrong role' }));
  insertMessage.run(message(3, 'user', { content: 'running', outcome: 'unrecorded' }));
  insertMessage.run(message(4, 'user', { content: 'matching user result' }));
  insertMessage.run(referenceMessage);
  db.prepare(`
    INSERT INTO session_items (
      session_id, source_item_id, kind, status, payload_json,
      ref_message_id, ref_block_index, ref_resolver, ref_payload_sha256, ref_payload_bytes
    ) VALUES (
      @session_id, @source_item_id, @kind, @status, @residue,
      @ref_message_id, @ref_block_index, @ref_resolver, @ref_payload_sha256, @ref_payload_bytes
    )
  `).run({ ...storedItem, ...plan.reference, residue: plan.residue });

  assert.equal(loadSuccessfulToolCallResults(db, [call])(call)?.text, text);
  db.prepare('DELETE FROM messages WHERE id = ?').run(referenceMessage.id);
  assert.equal(loadSuccessfulToolCallResults(db, [call])(call)?.text, 'matching user result');
});
