import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-codex-paginated-decoder-'));
const dbPath = path.join(tempDir, 'agentmonitor.db');
process.env.AGENTMONITOR_DB_PATH = dbPath;

const { initSchema } = await import('../src/db/schema.js');
const { closeDb, getDb } = await import('../src/db/connection.js');
const { createCodexRolloutInventory } = await import('../src/util/codex-rollout-history.js');
const { isCodexImportPaginated, parseCodexSessionRollouts } = await import('../src/import/codex-session.js');
const { syncCodexSessionFileDetailed } = await import('../src/watcher/index.js');

after(() => {
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('Stage B #3: single non-UUID rollout with a malformed trailing line is non-paginated in both watcher and importer', () => {
  const db = getDb();
  initSchema(db);
  const codexRoot = path.join(tempDir, 'single-non-uuid');
  const dir = path.join(codexRoot, 'sessions', '2026', '11', '01');
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, 'rollout-2026-11-01-custom-session.jsonl');
  fs.writeFileSync(
    filePath,
    [
      JSON.stringify({ type: 'session_meta', timestamp: '2026-11-01T10:00:00.000Z', payload: { id: 'custom-session-1', cwd: '/work', originator: 'codex_cli_rs' } }),
      JSON.stringify({ type: 'turn_context', timestamp: '2026-11-01T10:00:01.000Z', payload: { model: 'gpt-5.2' } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-11-01T10:00:02.000Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-11-01T10:00:03.000Z', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 50 } } } }),
      '{truncated-json',
    ].join('\n'),
  );

  const inventory = createCodexRolloutInventory([filePath]);
  const entry = inventory.byFilePath.get(filePath);
  const members = entry ? inventory.bySessionId.get(entry.sessionId) ?? [entry] : [];
  assert.equal(isCodexImportPaginated(entry, members), false, 'single non-UUID file with no historyBase must not be classified as paginated');

  const watched = syncCodexSessionFileDetailed(db, filePath);
  assert.equal(watched.result, 'parsed');

  const parsed = parseCodexSessionRollouts(filePath, { codexDir: codexRoot, inventory });
  assert.equal(parsed.paginated, false);
  assert.equal(parsed.malformedLines, 1);
  assert.ok(parsed.events.some(e => e.event_type === 'llm_response'));
});

test('Stage B #3: rollout entry with historyError is classified as paginated consistently across watcher and importer', () => {
  const codexRoot = path.join(tempDir, 'history-error');
  const dir = path.join(codexRoot, 'sessions', '2026', '11', '01');
  fs.mkdirSync(dir, { recursive: true });
  const sid = '01e10000-0000-7000-8000-000000000001';
  const filePath = path.join(dir, `rollout-2026-11-01T10-00-00-${sid}.jsonl`);
  fs.writeFileSync(
    filePath,
    `${JSON.stringify({
      type: 'session_meta',
      timestamp: '2026-11-01T10:00:00.000Z',
      payload: { id: sid, cwd: '/work', history_base: 'not-an-object' },
    })}\n`,
  );

  const inventory = createCodexRolloutInventory([filePath]);
  const entry = inventory.byFilePath.get(filePath);
  const members = entry ? inventory.bySessionId.get(entry.sessionId) ?? [entry] : [];
  assert.ok(entry?.historyError);
  assert.equal(isCodexImportPaginated(entry, members), true, 'entry with historyError must be classified as paginated');
});
