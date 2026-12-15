import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, beforeEach, type TestContext } from 'node:test';
import type { HarnessAdapter, HarnessId } from '../src/harnesses/types.js';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-import-vanished-'));
process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'agentmonitor.db');

const { initSchema } = await import('../src/db/schema.js');
const { closeDb, getDb } = await import('../src/db/connection.js');
const { runImportAsync } = await import('../src/import/index.js');
const { claudeHarnessAdapter } = await import('../src/harnesses/claude.js');
const { codexHarnessAdapter } = await import('../src/harnesses/codex.js');
const { syncCoordinator } = await import('../src/watcher/sync-coordinator.js');

initSchema();

const claudeDir = path.join(tempDir, 'claude');
const claudeProject = path.join(claudeDir, 'projects', 'demo');
const codexDir = path.join(tempDir, 'codex');
const codexDay = path.join(codexDir, 'sessions', '2026', '07', '07');
const antigravityDir = path.join(tempDir, 'antigravity');

const CLAUDE_SESSIONS = ['vanish-claude-a', 'vanish-claude-b', 'vanish-claude-c'];
const CODEX_SESSIONS = [
  'aaaaaaaa-bbbb-4ccc-8ddd-000000000001',
  'aaaaaaaa-bbbb-4ccc-8ddd-000000000002',
  'aaaaaaaa-bbbb-4ccc-8ddd-000000000003',
];

const claudeFile = (sessionId: string) => path.join(claudeProject, `${sessionId}.jsonl`);
const codexFile = (sessionId: string) => path.join(codexDay, `rollout-2026-07-07T10-00-00-${sessionId}.jsonl`);

function writeClaude(sessionId: string): void {
  fs.writeFileSync(claudeFile(sessionId), [1, 2].map(turn => JSON.stringify({
    type: 'assistant',
    sessionId,
    uuid: `${sessionId}-u${turn}`,
    timestamp: `2026-07-07T10:0${turn}:00Z`,
    message: {
      id: `${sessionId}-m${turn}`,
      role: 'assistant',
      model: 'claude-haiku-4-5-20251001',
      content: [{ type: 'text', text: `reply ${turn}` }],
      usage: { input_tokens: 100 * turn, output_tokens: 10 * turn },
    },
  })).join('\n') + '\n');
}

function writeCodex(sessionId: string): void {
  fs.writeFileSync(codexFile(sessionId), [
    { timestamp: '2026-07-07T10:00:00Z', type: 'session_meta', payload: { id: sessionId, cwd: '/work/demo', timestamp: '2026-07-07T10:00:00Z', source: 'cli' } },
    { timestamp: '2026-07-07T10:00:01Z', type: 'turn_context', payload: { model: 'gpt-5.6-sol' } },
    { timestamp: '2026-07-07T10:00:02Z', type: 'response_item', payload: { role: 'user', content: [{ type: 'input_text', text: 'hello' }] } },
    { timestamp: '2026-07-07T10:00:03Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 50 } } } },
  ].map(line => JSON.stringify(line)).join('\n') + '\n');
}

function writeFixture(): void {
  fs.rmSync(claudeDir, { recursive: true, force: true });
  fs.rmSync(codexDir, { recursive: true, force: true });
  fs.mkdirSync(claudeProject, { recursive: true });
  fs.mkdirSync(codexDay, { recursive: true });
  fs.mkdirSync(antigravityDir, { recursive: true });
  CLAUDE_SESSIONS.forEach(writeClaude);
  CODEX_SESSIONS.forEach(writeCodex);
}

function importedRows(excludeSession: string): unknown[] {
  return getDb().prepare(`
    SELECT event_id, session_id, agent_type, event_type, model, tokens_in, tokens_out, cache_read_tokens, cache_write_tokens, cost_usd
    FROM events WHERE source = 'import' AND session_id != ? ORDER BY event_id
  `).all(excludeSession);
}

function vanishDuringRun(t: TestContext, harnessId: HarnessId, victim: string): void {
  const original = syncCoordinator.withFileSync.bind(syncCoordinator);
  let removed = false;
  t.mock.method(syncCoordinator, 'withFileSync', <T>(id: HarnessId, filePath: string, fn: () => T): T => {
    const result = original(id, filePath, fn);
    if (!removed && id === harnessId && filePath !== victim) {
      fs.rmSync(victim);
      removed = true;
    }
    return result;
  });
}

const runAll = () => runImportAsync({ source: 'all', claudeDir, codexDir, antigravityDir, coordinateWithWatcher: true });

beforeEach(() => {
  syncCoordinator.resetForTests();
  const db = getDb();
  assert.equal(fs.realpathSync(db.name), fs.realpathSync(process.env.AGENTMONITOR_DB_PATH!));
  db.exec(`
    DELETE FROM events; DELETE FROM sessions; DELETE FROM browsing_sessions; DELETE FROM messages;
    DELETE FROM session_turns; DELETE FROM session_items; DELETE FROM import_state;
    DELETE FROM watched_files; DELETE FROM session_trace_summary;
  `);
  writeFixture();
});

after(() => {
  syncCoordinator.resetForTests();
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

for (const [label, harnessId, victimSession, victimPath] of [
  ['Claude transcript', 'claude', CLAUDE_SESSIONS[2], claudeFile(CLAUDE_SESSIONS[2])],
  ['Codex rollout', 'codex', CODEX_SESSIONS[2], codexFile(CODEX_SESSIONS[2])],
] as const) {
  test(`a ${label} that vanishes mid-run is recorded and every other file still imports the same rows`, async t => {
    fs.rmSync(victimPath);
    await runAll();
    const baseline = importedRows(victimSession);
    assert.ok(baseline.length > 0, 'the baseline run must import rows');

    getDb().exec('DELETE FROM events; DELETE FROM sessions; DELETE FROM import_state; DELETE FROM watched_files;');
    writeFixture();
    vanishDuringRun(t, harnessId, victimPath);
    const result = await runAll();

    const vanished = result.files.find(file => file.path === path.resolve(victimPath));
    assert.ok(vanished, 'the vanished file must have been discovered by the run');
    assert.match(vanished.error ?? '', /ENOENT/);
    assert.equal(vanished.skippedUnchanged, false);
    assert.equal(vanished.eventsImported, 0);
    assert.deepEqual(importedRows(victimSession), baseline);
    assert.equal(
      getDb().prepare('SELECT COUNT(*) FROM import_state WHERE file_path = ?').pluck().get(path.resolve(victimPath)),
      0,
    );
  });
}

for (const [label, adapter, victim] of [
  ['Claude', claudeHarnessAdapter, claudeFile('vanish-claude-ghost')],
  ['Codex', codexHarnessAdapter, codexFile('aaaaaaaa-bbbb-4ccc-8ddd-00000000dead')],
] as const) {
  test(`the synchronous ${label} import records a discovered file that is gone and imports the rest`, () => {
    const discovering: HarnessAdapter = Object.create(adapter, {
      discoverImportFiles: {
        value: (options: Parameters<HarnessAdapter['discoverImportFiles']>[0]) => [
          victim,
          ...adapter.discoverImportFiles(options),
        ],
      },
    });
    const results = discovering.importAll(getDb(), { claudeDir, codexDir });
    const vanished = results.find(file => file.path === victim);
    assert.ok(vanished);
    assert.match(vanished.error ?? '', /ENOENT/);
    assert.equal(results.filter(file => file.path !== victim && file.eventsImported > 0).length, 3);
  });
}
