import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import Database from 'better-sqlite3';
import type { ParsedSession } from '../src/parser/claude-code.js';
import type { LivePrivacyPolicy } from '../src/live/normalize.js';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-ref-writers-'));
const dbPath = path.join(tempDir, 'test.db');
process.env.AGENTMONITOR_DB_PATH = dbPath;

const { getDb, closeDb } = await import('../src/db/connection.js');
const { initSchema } = await import('../src/db/schema.js');
const { DATA_SCHEMA_VERSION } = await import('../src/db/schema-version.js');
const { parseSessionMessages, insertParsedSession } = await import('../src/parser/claude-code.js');
const { syncClaudeLiveSession, syncClaudeHookLiveEvent } = await import('../src/live/claude-adapter.js');
const { getSessionItems } = await import('../src/db/v2-queries.js');
const { ITEM_REFERENCE_SELECT, resolveItemRows } = await import('../src/db/item-references.js');

before(() => initSchema());
after(() => {
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const long = (label: string) => `${label}: ${'detail '.repeat(40)}`;

function transcript(sessionId: string, turns: number, label = 'base'): string {
  const lines: object[] = [];
  for (let turn = 0; turn < turns; turn++) {
    const at = (seconds: number) => new Date(Date.UTC(2026, 10, 20, 10, turn, seconds)).toISOString();
    lines.push(
      { type: 'user', message: { role: 'user', content: [{ type: 'text', text: long(`${label} request ${turn}`) }] }, timestamp: at(0) },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: long(`${label} reasoning ${turn}`) },
            { type: 'tool_use', id: `call-${turn}`, name: 'Bash', input: { command: long(`${label} command ${turn}`) } },
          ],
        },
        timestamp: at(5),
      },
      {
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `call-${turn}`, content: long(`${label} output ${turn}`), is_error: false }] },
        timestamp: at(9),
      },
    );
  }
  return lines.map(line => JSON.stringify({ sessionId, cwd: '/Users/dev/project', ...line })).join('\n') + '\n';
}

function sync(sessionId: string, jsonl: string, options: { appendFrom?: number; forceResetLive?: boolean; privacyPolicy?: LivePrivacyPolicy } = {}): ParsedSession {
  const db = getDb();
  const parsed = parseSessionMessages(jsonl, sessionId, `/tmp/${sessionId}.jsonl`);
  db.transaction(() => {
    const { messagesKept } = insertParsedSession(db, parsed, `/tmp/${sessionId}.jsonl`, jsonl.length, `hash-${jsonl.length}`, {
      appendFrom: options.appendFrom, forceResetLive: options.forceResetLive,
    });
    syncClaudeLiveSession(db, parsed, { keptMessages: messagesKept, forceResetLive: options.forceResetLive, privacyPolicy: options.privacyPolicy });
  })();
  return parsed;
}

function integrity(db: Database.Database = getDb()) {
  const rows = db.prepare(`SELECT id, session_id, payload_json, ${ITEM_REFERENCE_SELECT} FROM session_items WHERE ref_message_id IS NOT NULL`)
    .all() as Array<{ id: number; session_id: string; payload_json: string }>;
  const unresolved = resolveItemRows(db, rows).filter(row => row.payload_json.startsWith('{"unavailable":true'));
  return { references: rows.length, unresolved: unresolved.length };
}

const visible = (sessionId: string) => getSessionItems(sessionId, { limit: 500 }).data.map(item => ({
  kind: item.kind, status: item.status, ordinal: item.ordinal, source_item_id: item.source_item_id, payload_json: item.payload_json,
}));

function asInlineWriter<T>(fn: () => T): T {
  const db = getDb();
  db.pragma('user_version = 34');
  try { return fn(); } finally { db.pragma(`user_version = ${DATA_SCHEMA_VERSION}`); }
}

test('at v35 the writers store transcript items as references that read exactly as inline items', () => {
  const db = getDb();
  sync('writer-refs', transcript('writer-refs', 2));
  asInlineWriter(() => sync('writer-inline', transcript('writer-inline', 2)));
  const stored = db.prepare("SELECT COUNT(*) FROM session_items WHERE session_id = 'writer-refs' AND ref_message_id IS NOT NULL").pluck().get() as number;
  assert.equal(stored, 8, 'every large transcript item becomes a reference');
  assert.equal(db.prepare("SELECT COUNT(*) FROM session_items WHERE session_id = 'writer-inline' AND ref_message_id IS NOT NULL").pluck().get(), 0);
  assert.deepEqual(visible('writer-refs'), visible('writer-inline'));
  const bytes = (id: string) => db.prepare('SELECT SUM(length(payload_json)) FROM session_items WHERE session_id = ?').pluck().get(id) as number;
  assert.ok(bytes('writer-refs') < bytes('writer-inline') / 5, 'reference rows store a small residue');
  assert.deepEqual(integrity(), { references: stored, unresolved: 0 });
});

test('writing and reading a message with many blocks reads and parses that message once, not once per item', () => {
  const lookups: string[] = [];
  const traced = new Database(path.join(tempDir, 'traced.db'), {
    verbose: sql => { if (/^SELECT id, content FROM messages WHERE session_id = /.test(String(sql))) lookups.push(String(sql)); },
  });
  try {
    initSchema(traced);
    const blocks = Array.from({ length: 40 }, (_, index) => ({ type: 'tool_use', id: `wide-${index}`, name: 'Bash', input: { command: long(`wide ${index}`) } }));
    const jsonl = [
      { type: 'user', message: { role: 'user', content: [{ type: 'text', text: long('wide request') }] }, timestamp: '2026-11-20T10:00:00.000Z' },
      { type: 'assistant', message: { role: 'assistant', content: blocks }, timestamp: '2026-11-20T10:00:05.000Z' },
    ].map(line => JSON.stringify({ sessionId: 'writer-wide', cwd: '/Users/dev/project', ...line })).join('\n') + '\n';
    const parsed = parseSessionMessages(jsonl, 'writer-wide', '/tmp/writer-wide.jsonl');
    traced.transaction(() => {
      insertParsedSession(traced, parsed, '/tmp/writer-wide.jsonl', jsonl.length, 'hash-wide');
      lookups.length = 0;
      syncClaudeLiveSession(traced, parsed);
    })();
    assert.equal(traced.prepare("SELECT COUNT(*) FROM session_items WHERE session_id = 'writer-wide' AND ref_message_id IS NOT NULL").pluck().get(), 41);
    assert.equal(lookups.length, 2, 'one lookup per projected message');

    const content = traced.prepare("SELECT content FROM messages WHERE session_id = 'writer-wide' AND ordinal = 1").pluck().get() as string;
    const rows = traced.prepare(`SELECT id, session_id, payload_json, ${ITEM_REFERENCE_SELECT} FROM session_items WHERE session_id = 'writer-wide' ORDER BY id`)
      .all() as Array<{ id: number; session_id: string; payload_json: string }>;
    const parse = JSON.parse;
    let parses = 0;
    JSON.parse = ((text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
      if (text === content) parses++;
      return parse(text, reviver);
    }) as typeof JSON.parse;
    let resolved: Array<{ payload_json: string }>;
    try { resolved = resolveItemRows(traced, rows); } finally { JSON.parse = parse; }
    assert.equal(resolved.length, 41);
    assert.equal(resolved.filter(row => row.payload_json.startsWith('{"unavailable":true')).length, 0);
    assert.equal(parses, 1, 'reading the items parses their source message once, not once per item');
  } finally {
    traced.close();
  }
});

test('items written while a capture setting redacts them stay inline and stay redacted', () => {
  const db = getDb();
  const off = { capturePrompts: false, captureReasoning: false, captureToolArguments: false, diffPayloadMaxBytes: 0 };
  sync('writer-redacted', transcript('writer-redacted', 1), { privacyPolicy: off });
  const rows = db.prepare("SELECT kind, payload_json, ref_message_id FROM session_items WHERE session_id = 'writer-redacted' ORDER BY id").all() as
    Array<{ kind: string; payload_json: string; ref_message_id: number | null }>;
  for (const row of rows.filter(row => ['user_message', 'reasoning', 'tool_call'].includes(row.kind))) {
    assert.equal(row.ref_message_id, null, `${row.kind} stays inline`);
    assert.match(row.payload_json, /redacted/);
  }
  const before = visible('writer-redacted');
  sync('writer-redacted', transcript('writer-redacted', 1));
  assert.deepEqual(visible('writer-redacted'), before, 'enabling capture later does not reveal what was redacted');
});

test('appends, tail rewrites, full resets and a reset from a foreign stream never leave a dangling reference', () => {
  const db = getDb();
  sync('writer-paths', transcript('writer-paths', 1));
  const kept = sync('writer-paths', transcript('writer-paths', 3), { appendFrom: 3 });
  assert.equal(kept.messages.length, 9);
  assert.deepEqual(integrity(), { references: integrity().references, unresolved: 0 });

  sync('writer-paths', transcript('writer-paths', 3, 'rewritten'));
  assert.equal(integrity().unresolved, 0, 'a rewritten tail re-projects its items');
  assert.ok(visible('writer-paths').some(item => item.payload_json.includes('rewritten request 0')));

  sync('writer-paths', transcript('writer-paths', 2, 'reset'), { forceResetLive: true });
  assert.equal(integrity().unresolved, 0, 'a full reset replaces every reference');

  syncClaudeHookLiveEvent(db, {
    id: 9001, event_id: 'hook-1', schema_version: 1, session_id: 'writer-foreign', agent_type: 'claude_code', event_type: 'user_prompt',
    tool_name: null, status: 'success', tokens_in: 0, tokens_out: 0, branch: null, project: 'project', duration_ms: null,
    created_at: '2026-11-20T09:59:00.000Z', client_timestamp: '2026-11-20T09:59:00.000Z',
    metadata: JSON.stringify({ prompt: 'hello from a hook' }),
  } as never);
  sync('writer-foreign', transcript('writer-foreign', 1));
  assert.equal(integrity().unresolved, 0, 'a transcript replacing a hook stream writes valid references');
  assert.ok(db.prepare("SELECT COUNT(*) FROM session_items WHERE session_id = 'writer-foreign' AND ref_message_id IS NOT NULL").pluck().get() as number > 0);
});

test('a sync that fails after writing messages leaves neither messages nor items', () => {
  const db = getDb();
  db.exec(`CREATE TEMP TRIGGER fail_item_insert BEFORE INSERT ON session_items
    WHEN NEW.session_id = 'writer-failed' BEGIN SELECT RAISE(ABORT, 'item insert failed'); END;`);
  try {
    assert.throws(() => sync('writer-failed', transcript('writer-failed', 1)), /item insert failed/);
  } finally {
    db.exec('DROP TRIGGER fail_item_insert');
  }
  assert.equal(db.prepare("SELECT COUNT(*) FROM messages WHERE session_id = 'writer-failed'").pluck().get(), 0);
  assert.equal(db.prepare("SELECT COUNT(*) FROM session_items WHERE session_id = 'writer-failed'").pluck().get(), 0);
  sync('writer-failed', transcript('writer-failed', 1));
  assert.equal(integrity().unresolved, 0, 'the next sync converges');
});

test('a reader on another connection sees a sync\'s messages and references together or not at all', () => {
  const db = getDb();
  const reader = new Database(dbPath, { readonly: true });
  try {
    db.exec('BEGIN IMMEDIATE');
    const parsed = parseSessionMessages(transcript('writer-concurrent', 1), 'writer-concurrent', '/tmp/writer-concurrent.jsonl');
    const { messagesKept } = insertParsedSession(db, parsed, '/tmp/writer-concurrent.jsonl', 1, 'hash-concurrent');
    syncClaudeLiveSession(db, parsed, { keptMessages: messagesKept });
    assert.equal(reader.prepare("SELECT COUNT(*) FROM session_items WHERE session_id = 'writer-concurrent'").pluck().get(), 0);
    assert.equal(integrity(reader).unresolved, 0);
    db.exec('COMMIT');
    assert.ok((reader.prepare("SELECT COUNT(*) FROM session_items WHERE session_id = 'writer-concurrent' AND ref_message_id IS NOT NULL").pluck().get() as number) > 0);
    assert.equal(integrity(reader).unresolved, 0);
  } finally {
    if (db.inTransaction) db.exec('ROLLBACK');
    reader.close();
  }
});
