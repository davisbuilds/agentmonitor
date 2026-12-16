import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';

/* eslint-disable @typescript-eslint/consistent-type-imports */
let getDb: typeof import('../src/db/connection.js').getDb;
let closeDb: typeof import('../src/db/connection.js').closeDb;
let initSchema: typeof import('../src/db/schema.js').initSchema;
let searchMessages: typeof import('../src/db/v2-queries.js').searchMessages;
/* eslint-enable @typescript-eslint/consistent-type-imports */

let tempDir = '';

const TEXTS = [
  'Bump the pnpm-lock.yaml after the upgrade',
  'Rebased fix/search-input onto main',
  'The config reads key: value pairs',
  'She said "ship it" and left',
  'Refactor the fibonacci helper',
  'All suites passed',
];

before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-search-input-'));
  process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'test.db');
  ({ getDb, closeDb } = await import('../src/db/connection.js'));
  ({ initSchema } = await import('../src/db/schema.js'));
  ({ searchMessages } = await import('../src/db/v2-queries.js'));
  initSchema();
  const db = getDb();
  assert.equal(db.name, path.join(tempDir, 'test.db'));
  db.prepare(`INSERT INTO browsing_sessions (id, agent, project, started_at, message_count) VALUES ('tolerance', 'claude', 'demo', '2026-10-16T09:00:00Z', ?)`)
    .run(TEXTS.length);
  const insert = db.prepare(`INSERT INTO messages (session_id, ordinal, role, content, timestamp, has_thinking, has_tool_use, content_length)
    VALUES ('tolerance', ?, 'user', ?, '2026-10-16T09:00:00Z', 0, 0, ?)`);
  TEXTS.forEach((text, ordinal) => {
    const content = JSON.stringify([{ type: 'text', text }]);
    insert.run(ordinal, content, content.length);
  });
});

after(() => {
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const ordinals = (q: string, sort: 'recent' | 'relevance' = 'recent') =>
  searchMessages({ q, sort, limit: 50 }).data.map(row => row.message_ordinal).sort();

test('text that is not valid search syntax matches its words literally', () => {
  assert.deepEqual(ordinals('pnpm-lock.yaml'), [0], 'a hyphenated file name');
  assert.deepEqual(ordinals('fix/search-input'), [1], 'a branch name');
  assert.deepEqual(ordinals('key: value'), [2], 'a colon that is not a column filter');
  assert.deepEqual(ordinals('"ship it'), [3], 'an unmatched quote');
  assert.deepEqual(ordinals('fibonacci AND'), [], 'a dangling operator is a word, which no message has twice here');
  assert.deepEqual(ordinals('pnpm-lock.yaml', 'relevance'), [0], 'relevance order takes the same fallback');
  assert.equal(searchMessages({ q: 'pnpm-lock.yaml', limit: 50 }).total, 1, 'the total counts the literal matches');
});

test('valid search syntax keeps its meaning', () => {
  assert.deepEqual(ordinals('fibonacci OR suites'), [4, 5]);
  assert.deepEqual(ordinals('fibo*'), [4]);
  assert.deepEqual(ordinals('"ship it"'), [3]);
  assert.deepEqual(ordinals('ship NOT it'), []);
});

test('a query with no words left finds nothing instead of failing', () => {
  assert.deepEqual(ordinals('"'), []);
  assert.deepEqual(ordinals('-'), []);
});
