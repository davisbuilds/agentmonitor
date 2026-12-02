import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, beforeEach } from 'node:test';
import Database from 'better-sqlite3';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-sync-coord-'));
const dbPath = path.join(tempDir, 'test.db');
process.env.AGENTMONITOR_DB_PATH = dbPath;

const { initSchema } = await import('../src/db/schema.js');
const { closeDb, getDb } = await import('../src/db/connection.js');
const { runImport, runImportAsync } = await import('../src/import/index.js');
const { syncCoordinator } = await import('../src/watcher/sync-coordinator.js');
const { startWatcher, stopWatcher } = await import('../src/watcher/service.js');

initSchema();

function varint(n: number): number[] {
  const out: number[] = [];
  let big = n;
  do {
    let b = big & 0x7f;
    big = Math.floor(big / 128);
    if (big > 0) b |= 0x80;
    out.push(b);
  } while (big > 0);
  return out;
}
const tag = (f: number, w: number) => varint((f << 3) | w);
const vField = (f: number, n: number) => [...tag(f, 0), ...varint(n)];
const lField = (f: number, b: number[]) => [...tag(f, 2), ...varint(b.length), ...b];
const sField = (f: number, s: string) => lField(f, [...Buffer.from(s, 'utf-8')]);
const stepBlob = (type: number, oneof: number) =>
  Buffer.from([...vField(1, type), ...vField(4, 3), ...lField(5, [...vField(1, 1)]), ...lField(oneof, [...vField(1, 1)])]);
const metaBlob = (secs: number) => Buffer.from(lField(1, [...vField(1, secs)]));
const genBlob = (model: string, prompt: number) =>
  Buffer.from(lField(1, [
    ...sField(19, model),
    ...lField(4, [...vField(1, 0), ...vField(2, prompt), ...vField(3, 10), ...vField(5, 0), ...vField(9, 0), ...vField(10, 10)]),
  ]));

function createAntigravityFixtureDb(filePath: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const agrDb = new Database(filePath);
  try {
    agrDb.exec('CREATE TABLE steps(idx INTEGER, step_type INTEGER, status INTEGER, step_payload BLOB, metadata BLOB);');
    agrDb.exec('CREATE TABLE gen_metadata(idx INTEGER, data BLOB);');
    agrDb.prepare('INSERT INTO steps(idx, step_type, status, step_payload, metadata) VALUES (?, ?, ?, ?, ?)')
      .run(0, 14, 3, stepBlob(14, 19), metaBlob(1782000000));
    agrDb.prepare('INSERT INTO gen_metadata(idx, data) VALUES (?, ?)')
      .run(0, genBlob('gemini-4-neon', 12000));
  } finally {
    agrDb.close();
  }
}

beforeEach(() => {
  syncCoordinator.resetForTests();
  const db = getDb();
  assert.equal(fs.realpathSync(db.name), fs.realpathSync(dbPath));
  db.exec(`
    DELETE FROM events;
    DELETE FROM sessions;
    DELETE FROM browsing_sessions;
    DELETE FROM messages;
    DELETE FROM session_turns;
    DELETE FROM session_items;
    DELETE FROM import_state;
    DELETE FROM watched_files;
    DELETE FROM session_trace_summary;
  `);
});

after(async () => {
  await stopWatcher();
  syncCoordinator.resetForTests();
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('coordinated auto-import skips files actively pending or syncing in the watcher while CLI import still reads them', async () => {
  const claudeDir = path.join(tempDir, 'claude-coord');
  const projectDir = path.join(claudeDir, 'projects', 'demo');
  fs.mkdirSync(projectDir, { recursive: true });

  const busyFile = path.join(projectDir, 'busy-session.jsonl');
  const idleFile = path.join(projectDir, 'idle-session.jsonl');
  const writeClaude = (file: string, id: string) => {
    fs.writeFileSync(file, JSON.stringify({
      type: 'assistant',
      sessionId: id,
      timestamp: '2026-07-07T10:00:00Z',
      message: {
        role: 'assistant',
        model: 'claude-haiku-4-5-20251001',
        content: [{ type: 'text', text: `reply ${id}` }],
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    }) + '\n');
  };
  writeClaude(busyFile, 'busy-session');
  writeClaude(idleFile, 'idle-session');

  syncCoordinator.markFilePending('claude', busyFile);
  const coordinated = await runImportAsync({
    source: 'claude-code',
    claudeDir,
    coordinateWithWatcher: true,
  });
  assert.equal(coordinated.skippedFiles, 1);
  assert.equal(coordinated.totalEventsImported, 1);
  assert.equal(
    getDb().prepare("SELECT COUNT(*) FROM events WHERE session_id = 'busy-session'").pluck().get(),
    0,
  );
  assert.equal(
    getDb().prepare("SELECT COUNT(*) FROM events WHERE session_id = 'idle-session'").pluck().get(),
    1,
  );

  const cliDryRun = runImport({ source: 'claude-code', claudeDir, dryRun: true });
  const busyDry = cliDryRun.files.find(f => f.path === busyFile);
  assert.ok(busyDry);
  assert.equal(busyDry.skippedUnchanged, false);
  assert.equal(busyDry.eventsFound, 1);

  const cliRun = runImport({ source: 'claude-code', claudeDir });
  assert.equal(cliRun.totalEventsImported, 1);
  assert.equal(
    getDb().prepare("SELECT COUNT(*) FROM events WHERE session_id = 'busy-session'").pluck().get(),
    1,
  );
});

test('coordinated auto-import skips Codex files during an active Codex sweep', async () => {
  const codexDir = path.join(tempDir, 'codex-coord');
  const rolloutFile = path.join(codexDir, 'sessions', '2026', '07', '07', 'rollout-2026-07-07T10-00-00-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.jsonl');
  fs.mkdirSync(path.dirname(rolloutFile), { recursive: true });
  fs.writeFileSync(rolloutFile, [
    JSON.stringify({
      timestamp: '2026-07-07T10:00:00Z',
      type: 'session_meta',
      payload: { id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', cwd: '/work/demo', source: 'cli' },
    }),
    JSON.stringify({
      timestamp: '2026-07-07T10:00:01Z',
      type: 'response_item',
      payload: { role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
    }),
  ].join('\n') + '\n');

  const releaseSweep = syncCoordinator.beginHarnessSweep('codex');
  try {
    const skipped = await runImportAsync({
      source: 'codex',
      codexDir,
      coordinateWithWatcher: true,
    });
    assert.equal(skipped.skippedFiles, 1);
    assert.equal(skipped.totalEventsImported, 0);
  } finally {
    releaseSweep();
  }

  const imported = await runImportAsync({
    source: 'codex',
    codexDir,
    coordinateWithWatcher: true,
  });
  assert.equal(imported.skippedFiles, 0);
  assert.ok(imported.totalEventsImported > 0);
});

test('coordinated auto-import skips Antigravity when watcher is actively watching it, while CLI import still works', async () => {
  const root = path.join(tempDir, 'agr-watch-coord');
  const claudeDir = path.join(root, 'claude');
  const codexHome = path.join(root, 'codex');
  const antigravityDir = path.join(root, 'antigravity');
  fs.mkdirSync(path.join(claudeDir, 'projects'), { recursive: true });
  fs.mkdirSync(path.join(codexHome, 'sessions'), { recursive: true });
  const agrFile = path.join(antigravityDir, 'conversations', 'coord-agr-001.db');
  createAntigravityFixtureDb(agrFile);

  await startWatcher({ claudeDir, codexHome, antigravityDir });
  try {
    assert.equal(syncCoordinator.isHarnessWatched('antigravity'), true);

    getDb().prepare('DELETE FROM import_state').run();
    const autoResult = await runImportAsync({
      source: 'antigravity',
      antigravityDir,
      coordinateWithWatcher: true,
    });
    assert.equal(autoResult.totalFiles, 0);

    const cliDryRun = runImport({
      source: 'antigravity',
      antigravityDir,
      dryRun: true,
    });
    assert.equal(cliDryRun.totalFiles, 1);
    assert.equal(cliDryRun.files[0].skippedUnchanged, false);
  } finally {
    await stopWatcher();
  }
  assert.equal(syncCoordinator.isHarnessWatched('antigravity'), false);
});
