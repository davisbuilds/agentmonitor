import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import test, { after, before } from 'node:test';
import type { AddressInfo } from 'node:net';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-item-refs-'));
const dbPath = path.join(tempDir, 'test.db');
process.env.AGENTMONITOR_DB_PATH = dbPath;

const { getDb, closeDb } = await import('../src/db/connection.js');
const { initSchema } = await import('../src/db/schema.js');
const { parseSessionMessages, insertParsedSession } = await import('../src/parser/claude-code.js');
const { syncClaudeLiveSession } = await import('../src/live/claude-adapter.js');
const { getSessionItems, getTraceQualitySessionSourceRows } = await import('../src/db/v2-queries.js');
const { convertItemsToReferences, INLINE_PAYLOAD_KEYS, resolveItemRows, ITEM_REFERENCE_SELECT } = await import('../src/db/item-references.js');
const { createApp } = await import('../src/app.js');

before(() => initSchema());
after(() => {
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const long = (label: string) => `${label}: ${'detail '.repeat(40)}`;

function buildSession(sessionId: string): void {
  const db = getDb();
  const lines = [
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: long(`Please inspect the parser for ${sessionId}`) }] }, timestamp: '2026-11-20T10:00:00.000Z' },
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: long('Reasoning about the files') },
          { type: 'text', text: 'ok' },
          { type: 'tool_use', id: `${sessionId}-call`, name: 'Bash', input: { command: `git commit -m "${long('message')}"` } },
        ],
      },
      timestamp: '2026-11-20T10:00:05.000Z',
    },
    {
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `${sessionId}-call`, content: long('[main abc1234] committed'), is_error: false }] },
      timestamp: '2026-11-20T10:00:09.000Z',
    },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: long('Done; the commit landed') }] }, timestamp: '2026-11-20T10:00:12.000Z' },
  ];
  const jsonl = lines.map(line => JSON.stringify({ sessionId, cwd: '/Users/dev/project', ...line })).join('\n') + '\n';
  const parsed = parseSessionMessages(jsonl, sessionId, `/tmp/${sessionId}.jsonl`);
  const version = db.pragma('user_version', { simple: true }) as number;
  db.pragma('user_version = 34');
  try {
    insertParsedSession(db, parsed, `/tmp/${sessionId}.jsonl`, jsonl.length, `hash-${sessionId}`);
    syncClaudeLiveSession(db, parsed);
  } finally {
    db.pragma(`user_version = ${version}`);
  }
}

function itemsSnapshot(sessionId: string) {
  const pages: string[] = [];
  let cursor: string | undefined;
  do {
    const page = getSessionItems(sessionId, { limit: 2, cursor });
    pages.push(JSON.stringify(page));
    cursor = page.cursor;
  } while (cursor);
  let page = getSessionItems(sessionId, { tail: true, limit: 2 });
  pages.push(JSON.stringify(page));
  while (page.before_cursor) {
    page = getSessionItems(sessionId, { before: page.before_cursor, limit: 2 });
    pages.push(JSON.stringify(page));
  }
  for (const kind of ['user_message', 'assistant_message', 'reasoning', 'tool_call', 'tool_result']) {
    pages.push(JSON.stringify(getSessionItems(sessionId, { kinds: [kind], limit: 500 })));
  }
  return { pages, trace: JSON.stringify(getTraceQualitySessionSourceRows(sessionId).sessionItems) };
}

test('readers return identical bytes after a session\'s items become references', () => {
  const db = getDb();
  buildSession('refs-equal');
  const before = itemsSnapshot('refs-equal');
  const storedBefore = db.prepare("SELECT SUM(length(payload_json)) FROM session_items WHERE session_id = 'refs-equal'").pluck().get() as number;

  const conversion = convertItemsToReferences(db, { sessionId: 'refs-equal' });
  assert.ok(conversion.converted >= 5, JSON.stringify(conversion));
  assert.equal(conversion.inline.too_small, 1, 'the two-letter reply stays inline');
  const referenced = db.prepare("SELECT COUNT(*) FROM session_items WHERE session_id = 'refs-equal' AND ref_message_id IS NOT NULL").pluck().get();
  assert.equal(referenced, conversion.converted);
  const storedAfter = db.prepare("SELECT SUM(length(payload_json)) FROM session_items WHERE session_id = 'refs-equal'").pluck().get() as number;
  assert.ok(storedAfter < storedBefore / 4, `stored payload bytes fall from ${storedBefore} to ${storedAfter}`);

  assert.deepEqual(itemsSnapshot('refs-equal'), before);
  assert.equal(convertItemsToReferences(db, { sessionId: 'refs-equal' }).converted, 0, 'converting again changes nothing');
  assert.deepEqual(itemsSnapshot('refs-equal'), before);
});

test('the inline fields SQL readers extract are the same on the stored row and the resolved payload', () => {
  const db = getDb();
  buildSession('refs-inline-keys');
  convertItemsToReferences(db, { sessionId: 'refs-inline-keys' });
  const rows = db.prepare(`SELECT id, session_id, payload_json, ${ITEM_REFERENCE_SELECT} FROM session_items
    WHERE session_id = 'refs-inline-keys' AND ref_message_id IS NOT NULL`).all() as Array<{ id: number; session_id: string; payload_json: string }>;
  const resolved = new Map(resolveItemRows(db, rows).map(row => [row.id, JSON.parse(row.payload_json) as Record<string, unknown>]));
  let compared = 0;
  for (const row of rows) {
    for (const key of INLINE_PAYLOAD_KEYS) {
      const stored = db.prepare(`SELECT json_extract(payload_json, '$.${key}') FROM session_items WHERE id = ?`).pluck().get(row.id);
      const full = resolved.get(row.id)![key];
      const expected = typeof full === 'boolean' ? Number(full) : full ?? null;
      assert.equal(stored, expected, `${key} on item ${row.id}`);
      if (full !== undefined) compared++;
    }
  }
  assert.ok(compared >= 2, 'tool_name and is_error are among the compared keys');
});

test('a reference that cannot be resolved reads as an explicit unavailable payload, never as other content', async () => {
  const db = getDb();
  buildSession('refs-broken');
  buildSession('refs-other');
  convertItemsToReferences(db, { sessionId: 'refs-broken' });
  convertItemsToReferences(db, { sessionId: 'refs-other' });
  const refs = db.prepare("SELECT id, ref_message_id FROM session_items WHERE session_id = 'refs-broken' AND ref_message_id IS NOT NULL ORDER BY id")
    .all() as Array<{ id: number; ref_message_id: number }>;
  assert.ok(refs.length >= 4);
  const otherMessage = db.prepare("SELECT ref_message_id FROM session_items WHERE session_id = 'refs-other' AND ref_message_id IS NOT NULL ORDER BY id LIMIT 1").pluck().get();
  db.prepare('UPDATE session_items SET ref_message_id = ? WHERE id = ?').run(otherMessage, refs[0].id);
  db.prepare('UPDATE session_items SET ref_resolver = 2 WHERE id = ?').run(refs[1].id);
  db.prepare("UPDATE session_items SET ref_payload_sha256 = '0000000000000000' WHERE id = ?").run(refs[2].id);
  db.prepare('UPDATE session_items SET ref_message_id = -1 WHERE id = ?').run(refs[3].id);

  const byId = new Map(getSessionItems('refs-broken', { limit: 500 }).data.map(item => [item.id, item.payload_json]));
  assert.equal(byId.get(refs[0].id), '{"unavailable":true,"reason":"source_message_missing"}', 'another session\'s message is never served');
  assert.equal(byId.get(refs[1].id), '{"unavailable":true,"reason":"unknown_resolver"}');
  assert.equal(byId.get(refs[2].id), '{"unavailable":true,"reason":"payload_mismatch"}');
  assert.equal(byId.get(refs[3].id), '{"unavailable":true,"reason":"source_message_missing"}');

  const server = createApp().listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v2/live/sessions/refs-broken/items?limit=500`);
    assert.equal(response.status, 200);
    const body = await response.json() as { data: Array<{ id: number; payload_json: string }> };
    assert.equal(body.data.find(item => item.id === refs[3].id)?.payload_json, '{"unavailable":true,"reason":"source_message_missing"}');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('items without a reproducible transcript block stay inline, with the reason counted', () => {
  const db = getDb();
  buildSession('refs-inline');
  db.prepare(`INSERT INTO session_items (session_id, turn_id, ordinal, source_item_id, kind, status, payload_json)
    VALUES ('refs-inline', NULL, 0, 'hook-1', 'tool_call', 'success', ?)`).run(JSON.stringify({ tool_name: 'Bash', input: long('hook input') }));
  const changed = db.prepare("SELECT id FROM session_items WHERE session_id = 'refs-inline' AND kind = 'tool_result'").pluck().get() as number;
  db.prepare("UPDATE session_items SET payload_json = json_set(payload_json, '$.content', 'rewritten by an older projector') WHERE id = ?").run(changed);

  const conversion = convertItemsToReferences(db, { sessionId: 'refs-inline' });
  assert.equal(conversion.inline.not_transcript, 1);
  assert.equal(conversion.inline.mismatch, 1);
  const kept = db.prepare('SELECT payload_json, ref_message_id FROM session_items WHERE id = ?').get(changed) as { payload_json: string; ref_message_id: number | null };
  assert.equal(kept.ref_message_id, null);
  assert.match(kept.payload_json, /rewritten by an older projector/);
});
