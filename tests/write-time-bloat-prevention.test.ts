import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import type * as Connection from '../src/db/connection.js';
import type * as ClaudeParser from '../src/parser/claude-code.js';
import type { syncAntigravityLiveSession } from '../src/live/antigravity-adapter.js';
import type { syncClaudeLiveSession } from '../src/live/claude-adapter.js';
import type { syncCodexLiveSession } from '../src/live/codex-adapter.js';

let tempDir = '';
let getDb: typeof Connection.getDb;
let closeDb: typeof Connection.closeDb;
let insertParsedSession: typeof ClaudeParser.insertParsedSession;
let adapters: {
  claude: typeof syncClaudeLiveSession;
  codex: typeof syncCodexLiveSession;
  antigravity: typeof syncAntigravityLiveSession;
};

before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-write-bloat-'));
  const dbPath = path.join(tempDir, 'test.db');
  process.env.AGENTMONITOR_DB_PATH = dbPath;
  ({ getDb, closeDb } = await import('../src/db/connection.js'));
  assert.equal(getDb().name, dbPath);
  const { initSchema } = await import('../src/db/schema.js');
  initSchema();
  ({ insertParsedSession } = await import('../src/parser/claude-code.js'));
  adapters = {
    claude: (await import('../src/live/claude-adapter.js')).syncClaudeLiveSession,
    codex: (await import('../src/live/codex-adapter.js')).syncCodexLiveSession,
    antigravity: (await import('../src/live/antigravity-adapter.js')).syncAntigravityLiveSession,
  };
});

after(() => {
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const timestamp = '2026-04-02T12:00:00.000Z';

function parsedSession(
  agent: keyof typeof adapters,
  id: string,
  texts: (string | null)[],
): ClaudeParser.ParsedSession {
  return {
    messages: texts.map((text, ordinal) => {
      const content = JSON.stringify(text === null
        ? [{ type: 'thinking', thinking: '  ' }, { type: 'unrecognized' }]
        : [{ type: 'text', text }]);
      return {
        session_id: id,
        ordinal,
        role: 'assistant',
        content,
        timestamp,
        has_thinking: text === null ? 1 : 0,
        has_tool_use: 0,
        content_length: content.length,
      };
    }),
    toolCalls: [],
    metadata: {
      session_id: id,
      project: 'fixture',
      agent,
      first_message: null,
      started_at: timestamp,
      ended_at: timestamp,
      message_count: texts.length,
      user_message_count: 0,
      parent_session_id: null,
      relationship_type: null,
    },
  };
}

function store(parsed: ClaudeParser.ParsedSession, hash: string): ClaudeParser.InsertParsedSessionResult {
  const filePath = path.join(tempDir, `${parsed.metadata.session_id}.jsonl`);
  return insertParsedSession(getDb(), parsed, filePath, hash.length, hash);
}

function projectedTurns(id: string) {
  return getDb().prepare(`
    SELECT t.id, t.source_turn_id, t.title, COUNT(i.id) AS items
    FROM session_turns t LEFT JOIN session_items i ON i.turn_id = t.id
    WHERE t.session_id = ?
    GROUP BY t.id ORDER BY t.id
  `).all(id) as { id: number; source_turn_id: string; title: string; items: number }[];
}

for (const agent of ['claude', 'codex', 'antigravity'] as const) {
  test(`${agent}: only messages with live items create turns`, () => {
    const id = `empty-turns-${agent}`;
    const db = getDb();
    const parsed = parsedSession(agent, id, [null, 'response', null, 'follow-up', null]);
    store(parsed, 'empty-turns');

    const result = adapters[agent](db, parsed);
    assert.equal(result.inserted_turns, 2);
    assert.equal(result.inserted_items, 2);
    assert.deepEqual(projectedTurns(id).map(({ source_turn_id, items }) => [source_turn_id, items]), [
      [`${agent}-message:1`, 1],
      [`${agent}-message:3`, 1],
    ]);
    assert.deepEqual(db.prepare('SELECT ordinal FROM messages WHERE session_id = ? ORDER BY ordinal').all(id), [
      { ordinal: 0 }, { ordinal: 1 }, { ordinal: 2 }, { ordinal: 3 }, { ordinal: 4 },
    ]);
  });

  test(`${agent}: resumes past a pruned turn and rebuilds when the retained prefix shrinks`, () => {
    const id = `sparse-turns-${agent}`;
    const db = getDb();
    const sync = adapters[agent];
    const initial = parsedSession(agent, id, ['first', 'second', 'third']);
    store(initial, 'sparse-first');
    sync(db, initial);
    const [first, second, third] = projectedTurns(id);
    db.prepare('DELETE FROM session_items WHERE turn_id = ?').run(second.id);
    db.prepare('DELETE FROM session_turns WHERE id = ?').run(second.id);

    const appended = parsedSession(agent, id, ['first', 'second', 'third', 'fourth']);
    const { messagesKept } = store(appended, 'sparse-appended');
    const result = sync(db, appended, { keptMessages: messagesKept });
    assert.equal(result.reset, false);
    assert.equal(result.inserted_turns, 1);
    const turns = projectedTurns(id);
    assert.deepEqual(turns.slice(0, 2), [first, third]);
    assert.equal(turns[2].source_turn_id, `${agent}-message:3`);

    const rewritten = parsedSession(agent, id, ['first', 'second', 'third', 'replacement']);
    const retained = store(rewritten, 'sparse-rewritten');
    assert.equal(retained.messagesKept, 3);
    const reset = sync(db, rewritten, { keptMessages: retained.messagesKept });
    assert.equal(reset.reset, true);
    assert.deepEqual(projectedTurns(id).map(({ source_turn_id, title }) => [source_turn_id, title]), [
      [`${agent}-message:0`, 'first'],
      [`${agent}-message:1`, 'second'],
      [`${agent}-message:2`, 'third'],
      [`${agent}-message:3`, 'replacement'],
    ]);
  });
}

test('parsed persistence updates the browser row in place and retains live metadata', () => {
  const db = getDb();
  const id = 'stable-browser-row';
  const first = parsedSession('claude', id, ['initial']);
  store(first, 'original');
  adapters.claude(db, first);
  db.exec(`
    CREATE TABLE browsing_session_dependents (
      session_id TEXT PRIMARY KEY REFERENCES browsing_sessions(id) ON DELETE CASCADE
    )
  `);
  db.prepare('INSERT INTO browsing_session_dependents (session_id) VALUES (?)').run(id);

  const browser = db.prepare(`
    SELECT rowid, message_count, file_hash, live_status, last_item_at, integration_mode, fidelity, capabilities_json
    FROM browsing_sessions WHERE id = ?
  `);
  const original = browser.get(id) as {
    rowid: number; message_count: number; file_hash: string; live_status: string; last_item_at: string;
    integration_mode: string; fidelity: string; capabilities_json: string;
  };
  const [turn] = projectedTurns(id);
  assert.equal(original.integration_mode, 'claude-jsonl');
  assert.equal(original.last_item_at, timestamp);
  assert.ok(original.capabilities_json);

  const next = parsedSession('claude', id, ['initial', 'follow-up']);
  assert.equal(store(next, 'updated').messagesKept, 1);

  assert.deepEqual(db.prepare('SELECT session_id FROM browsing_session_dependents').all(), [{ session_id: id }]);
  assert.deepEqual(browser.get(id), { ...original, message_count: 2, file_hash: 'updated' });
  assert.deepEqual(projectedTurns(id), [turn]);
});
