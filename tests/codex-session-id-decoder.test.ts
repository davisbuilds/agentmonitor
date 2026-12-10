import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import Database from 'better-sqlite3';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-codex-session-id-decoder-'));
process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'unused.db');

const { initSchema } = await import('../src/db/schema.js');
const { parseCodexFile } = await import('../src/import/codex.js');
const { syncCodexSessionFileDetailed } = await import('../src/watcher/index.js');

const handles: Database.Database[] = [];
after(() => {
  for (const db of handles) if (db.open) db.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('parseCodexFile derives filename fallback sessionId before matching token_usage_record lines', () => {
  const uuid = '019f4444-0000-7000-8000-000000000001';
  const filePath = path.join(tempDir, `rollout-2026-11-01T10-00-00-${uuid}.jsonl`);
  const usage = { input_tokens: 800, cached_input_tokens: 200, output_tokens: 50 };
  const content = [
    { type: 'session_meta', timestamp: '2026-11-01T10:00:00.000Z', payload: { cwd: '/tmp/codex-id-test', source: 'cli' } },
    { type: 'turn_context', timestamp: '2026-11-01T10:00:01.000Z', payload: { model: 'gpt-5.2' } },
    {
      type: 'token_usage_record',
      timestamp: '2026-11-01T10:00:02.000Z',
      payload: { thread_id: uuid, response_id: 'resp-headerless-1', usage, thread_token_usage: usage },
    },
  ].map(line => JSON.stringify(line)).join('\n') + '\n';
  fs.writeFileSync(filePath, content);

  const events = parseCodexFile(filePath, { content });
  const requestEvents = events.filter(e => (e.metadata as Record<string, unknown>)['_usage_source'] === 'request');
  const endEvent = events.find(e => e.event_type === 'session_end');
  assert.equal(requestEvents.length, 1);
  assert.equal(requestEvents[0].session_id, uuid);
  assert.equal(requestEvents[0].tokens_in, 600);
  assert.equal(requestEvents[0].cache_read_tokens, 200);
  assert.equal(requestEvents[0].tokens_out, 50);
  assert.equal((endEvent?.metadata as Record<string, unknown>)['_usage_instrument'], 'request');
});

test('watcher and importer normalize rollout-prefixed session_meta.payload.id identically', () => {
  const uuid = '019f4444-0000-7000-8000-000000000002';
  const prefixed = `rollout-2026-11-01T10-00-00-${uuid.toUpperCase()}`;
  const codexSessionsDir = path.join(tempDir, 'sessions', '2026', '11', '01');
  fs.mkdirSync(codexSessionsDir, { recursive: true });
  const filePath = path.join(codexSessionsDir, `${prefixed}.jsonl`);
  const content = [
    { type: 'session_meta', timestamp: '2026-11-01T10:00:00.000Z', payload: { id: prefixed, cwd: '/tmp/codex-id-test', source: 'cli' } },
    { type: 'turn_context', timestamp: '2026-11-01T10:00:01.000Z', payload: { model: 'gpt-5.2' } },
    { type: 'response_item', timestamp: '2026-11-01T10:00:02.000Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] } },
  ].map(line => JSON.stringify(line)).join('\n') + '\n';
  fs.writeFileSync(filePath, content);

  const imported = parseCodexFile(filePath, { content });
  assert.ok(imported.length > 0);
  assert.equal(imported[0].session_id, uuid);

  const db = new Database(path.join(tempDir, 'watcher.db'));
  handles.push(db);
  initSchema(db);
  const outcome = syncCodexSessionFileDetailed(db, filePath, { force: true });
  assert.equal(outcome.result, 'parsed');
  const row = db.prepare('SELECT id FROM browsing_sessions WHERE id = ?').get(uuid) as { id: string } | undefined;
  assert.equal(row?.id, uuid);
});
