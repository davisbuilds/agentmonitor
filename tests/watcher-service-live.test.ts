import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises';
import test, { after, before, describe } from 'node:test';
import Database from 'better-sqlite3';

import type { closeDb as closeDbFn, getDb as getDbFn } from '../src/db/connection.js';
import type { startWatcher as startWatcherFn, stopWatcher as stopWatcherFn } from '../src/watcher/service.js';
import type { broadcaster as broadcasterType } from '../src/sse/emitter.js';
import type { createApp as createAppFn } from '../src/app.js';
import type { syncCodexSessionFileDetailed, syncSessionFileDetailed } from '../src/watcher/index.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-watcher-live-'));
process.env.AGENTMONITOR_DB_PATH = path.join(root, 'test.db');
process.env.AGENTMONITOR_EXECUTIONS_DIR = path.join(root, 'executions');
// WHY: macOS FSEvents drops events under filesystem load, such as the parallel test suite, and
// while a newly added recursive watcher restarts the shared event stream; polling makes delivery
// deterministic so these tests measure the service's ordering rather than the OS backend.
process.env.CHOKIDAR_USEPOLLING = '1';

const claudeDir = path.join(root, 'claude');
const codexHome = path.join(root, 'codex');
const antigravityDir = path.join(root, 'antigravity');
const antigravityConversationsDir = path.join(antigravityDir, 'conversations');
const projectDir = path.join(claudeDir, 'projects', '-proj');

let getDb: typeof getDbFn;
let closeDb: typeof closeDbFn;
let startWatcher: typeof startWatcherFn;
let stopWatcher: typeof stopWatcherFn;
let broadcaster: typeof broadcasterType;
let createApp: typeof createAppFn;
let syncClaudeFile: typeof syncSessionFileDetailed;
let syncCodexFile: typeof syncCodexSessionFileDetailed;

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

function seedRow(id: string): void {
  getDb().prepare(`
    INSERT INTO sessions (id, agent_id, agent_type, project, branch, status, started_at, last_event_at, metadata)
    VALUES (?, 'claude_code-default', 'claude_code', 'proj', 'main', 'active', datetime('now'), datetime('now'), '{}')
  `).run(id);
}

function modeOf(id: string): string | null {
  const row = getDb().prepare("SELECT json_extract(metadata, '$.mode') AS mode FROM sessions WHERE id = ?").get(id) as { mode: string | null } | undefined;
  return row?.mode ?? null;
}

function claudeTranscript(id: string, content: string): string {
  return JSON.stringify({ type: 'user', sessionId: id, cwd: '/work/proj', timestamp: '2026-07-07T10:00:00Z',
    message: { role: 'user', content: [{ type: 'text', text: content }] } }) + '\n';
}

function codexTranscript(id: string, content: string): string {
  const timestamp = '2026-07-07T10:00:00Z';
  return [
    JSON.stringify({ type: 'session_meta', timestamp, payload: { id, cwd: '/work/proj', source: 'cli' } }),
    JSON.stringify({ type: 'response_item', timestamp, payload: { role: 'user', content: [{ type: 'input_text', text: content }] } }),
  ].join('\n') + '\n';
}

before(async () => {
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(path.join(codexHome, 'sessions'), { recursive: true });
  fs.mkdirSync(antigravityConversationsDir, { recursive: true });

  const dbModule = await import('../src/db/connection.js');
  getDb = dbModule.getDb;
  closeDb = dbModule.closeDb;
  const svc = await import('../src/watcher/service.js');
  startWatcher = svc.startWatcher;
  stopWatcher = svc.stopWatcher;
  ({ broadcaster } = await import('../src/sse/emitter.js'));
  ({ createApp } = await import('../src/app.js'));
  ({ syncCodexSessionFileDetailed: syncCodexFile, syncSessionFileDetailed: syncClaudeFile } = await import('../src/watcher/index.js'));
  const { initSchema } = await import('../src/db/schema.js');
  initSchema();
  assert.equal(fs.realpathSync(getDb().name), fs.realpathSync(path.join(root, 'test.db')));
});

test('a file created after the initial sweep begins is picked up live', async () => {
  const seedId = 'sweep-seed';
  const liveId = 'sweep-new-file';
  const seedPath = path.join(projectDir, `${seedId}.jsonl`);
  const livePath = path.join(projectDir, `${liveId}.jsonl`);
  const db = getDb();
  fs.writeFileSync(seedPath, claudeTranscript(seedId, 'Initial fixture'));
  db.function('write_during_sweep', () => fs.writeFileSync(livePath, claudeTranscript(liveId, 'Live fixture')));
  db.exec(`CREATE TEMP TRIGGER write_during_sweep AFTER INSERT ON watched_files
    WHEN NEW.file_path LIKE '%/sweep-seed.jsonl' BEGIN SELECT write_during_sweep(); END`);
  try {
    await startWatcher({ claudeDir, codexHome, antigravityDir });
    const sessionExists = db.prepare('SELECT 1 FROM browsing_sessions WHERE id = ?').pluck();
    assert.equal(sessionExists.get(seedId), 1);
    for (let tries = 0; tries < 35 && !sessionExists.get(liveId); tries++) await delay(100);
    assert.equal(sessionExists.get(liveId), 1, 'watcher should see the file omitted from the sweep snapshot');
  } finally {
    await stopWatcher();
    db.exec('DROP TRIGGER write_during_sweep');
    fs.rmSync(seedPath, { force: true });
    fs.rmSync(livePath, { force: true });
  }
});

test('stopping during an initial sweep drains the current file and cancels the next', async () => {
  const firstId = 'sweep-stop-a';
  const secondId = 'sweep-stop-b';
  const firstPath = path.join(projectDir, `${firstId}.jsonl`);
  const secondPath = path.join(projectDir, `${secondId}.jsonl`);
  const db = getDb();
  fs.writeFileSync(firstPath, claudeTranscript(firstId, 'First fixture'));
  fs.writeFileSync(secondPath, claudeTranscript(secondId, 'Second fixture'));
  let stopped: Promise<void> | undefined;
  db.function('stop_during_sweep', () => {
    setImmediate(() => { stopped = stopWatcher(); });
  });
  db.exec(`CREATE TEMP TRIGGER stop_during_sweep AFTER INSERT ON browsing_sessions
    WHEN NEW.id = 'sweep-stop-a' BEGIN SELECT stop_during_sweep(); END`);
  try {
    await startWatcher({ claudeDir, codexHome, antigravityDir });
    await nextTurn();
    assert.ok(stopped);
    await stopped;
    assert.deepEqual(db.prepare('SELECT id FROM browsing_sessions WHERE id IN (?, ?) ORDER BY id')
      .pluck().all(firstId, secondId), [firstId]);
    assert.equal(db.prepare('SELECT status FROM watched_files WHERE file_path = ?').pluck().get(firstPath), 'parsed');
  } finally {
    await stopWatcher();
    db.exec('DROP TRIGGER stop_during_sweep');
    fs.rmSync(firstPath, { force: true });
    fs.rmSync(secondPath, { force: true });
  }
});

test('stopping while watchers are attaching cancels the initial sweep', { timeout: 5_000 }, async () => {
  const id = 'sweep-stop-before-ready';
  const filePath = path.join(projectDir, `${id}.jsonl`);
  fs.writeFileSync(filePath, claudeTranscript(id, 'Still pending'));
  try {
    const starting = startWatcher({ claudeDir, codexHome: path.join(root, 'missing-codex'), antigravityDir });
    await Promise.all([starting, stopWatcher()]);
    assert.equal(getDb().prepare('SELECT 1 FROM browsing_sessions WHERE id = ?').pluck().get(id), undefined);
  } finally {
    await stopWatcher();
    fs.rmSync(filePath, { force: true });
  }
});

for (const source of ['claude', 'codex']) {
  test(`${source} files backfill legacy size, then skip hashing at an identical stamp until forced`, () => {
    const id = `${source}-file-stamp`;
    const db = getDb();
    const filePath = source === 'claude'
      ? path.join(projectDir, `${id}.jsonl`)
      : path.join(codexHome, 'sessions', `${id}.jsonl`);
    const sync = source === 'claude' ? syncClaudeFile : syncCodexFile;
    const transcript = source === 'claude' ? claudeTranscript : codexTranscript;
    const stampTime = new Date('2026-07-07T12:00:00Z');
    const fileStamp = db.prepare('SELECT file_mtime, file_size FROM watched_files WHERE file_path = ?');
    const message = db.prepare("SELECT json_extract(content, '$[0].text') FROM messages WHERE session_id = ?").pluck();

    try {
      fs.writeFileSync(filePath, transcript(id, 'old text'));
      fs.utimesSync(filePath, stampTime, stampTime);
      assert.equal(sync(db, filePath).result, 'parsed');
      db.prepare('UPDATE watched_files SET file_mtime = ?, file_size = NULL WHERE file_path = ?')
        .run(stampTime.toISOString(), filePath);
      assert.equal(sync(db, filePath).result, 'skipped');
      const stat = fs.statSync(filePath, { bigint: true });
      assert.deepEqual(fileStamp.get(filePath), { file_mtime: stat.mtimeNs.toString(), file_size: Number(stat.size) });

      fs.writeFileSync(filePath, transcript(id, 'new text'));
      fs.utimesSync(filePath, stampTime, stampTime);
      assert.equal(sync(db, filePath).result, 'skipped');
      assert.equal(message.get(id), 'old text');
      assert.equal(sync(db, filePath, { force: true }).result, 'parsed');
      assert.equal(message.get(id), 'new text');

      if (source === 'codex') {
        db.prepare('UPDATE browsing_sessions SET skill_context_capabilities_json = NULL WHERE id = ?').run(id);
        assert.equal(sync(db, filePath).result, 'parsed', 'stale context evidence still triggers a reparse');
      }

      fs.writeFileSync(filePath, transcript(id, 'next try'));
      fs.utimesSync(filePath, stampTime, stampTime);
      db.prepare("UPDATE watched_files SET file_hash = '' WHERE file_path = ?").run(filePath);
      assert.equal(sync(db, filePath).result, 'parsed');
      assert.equal(message.get(id), 'next try');

      fs.writeFileSync(filePath, transcript(id, 'different length'));
      fs.utimesSync(filePath, stampTime, stampTime);
      assert.equal(sync(db, filePath).result, 'parsed');
      assert.equal(message.get(id), 'different length');
    } finally {
      fs.rmSync(filePath, { force: true });
    }
  });
}

after(async () => {
  broadcaster?.closeAllClients();
  await stopWatcher();
  closeDb();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('watcher picks up live file changes (chokidar directory watch, not globs)', () => {
  test('a newly written headless JSONL is parsed and its session marked', async () => {
    const id = 'live-w-headless';
    seedRow(id);

    await startWatcher({ claudeDir, codexHome, antigravityDir });

    fs.writeFileSync(
      path.join(projectDir, `${id}.jsonl`),
      [
        JSON.stringify({ type: 'user', sessionId: id, entrypoint: 'sdk-cli', promptSource: 'sdk', cwd: '/tmp/proj',
          message: { role: 'user', content: [{ type: 'text', text: 'go' }] }, timestamp: '2026-07-07T10:00:00Z' }),
        JSON.stringify({ type: 'assistant', sessionId: id, entrypoint: 'sdk-cli', cwd: '/tmp/proj',
          message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], model: 'claude-haiku-4-5-20251001' }, timestamp: '2026-07-07T10:00:01Z' }),
      ].join('\n') + '\n',
    );

    let mode: string | null = null;
    for (let i = 0; i < 50; i++) {
      mode = modeOf(id);
      if (mode !== null) break;
      await delay(100);
    }
    assert.equal(mode, 'headless');
  });

  test('Antigravity .db and .db-wal changes sync live and broadcast session_update', async () => {
    const id = 'live-agr-watch-1';
    const dbPath = path.join(antigravityConversationsDir, `${id}.db`);
    const updates: Array<{ event: string; data: string }> = [];
    const fakeRes = {
      writableEnded: false,
      destroyed: false,
      writeHead: () => fakeRes,
      write: (chunk: string) => {
        updates.push({ event: 'chunk', data: chunk });
        return true;
      },
      on: () => fakeRes,
      off: () => fakeRes,
      once: () => fakeRes,
      end: () => {},
    };
    broadcaster.addClient(fakeRes as unknown as Parameters<typeof broadcaster.addClient>[0]);

    const agrDb = new Database(dbPath);
    try {
      agrDb.pragma('journal_mode = WAL');
      agrDb.pragma('wal_autocheckpoint = 0');
      agrDb.exec('CREATE TABLE steps(idx INTEGER, step_type INTEGER, status INTEGER, step_payload BLOB, metadata BLOB);');
      agrDb.exec('CREATE TABLE gen_metadata(idx INTEGER, data BLOB);');
      agrDb.prepare('INSERT INTO steps(idx, step_type, status, step_payload, metadata) VALUES (?, ?, ?, ?, ?)')
        .run(0, 14, 3, stepBlob(14, 19), metaBlob(1782000000));
      agrDb.prepare('INSERT INTO gen_metadata(idx, data) VALUES (?, ?)')
        .run(0, genBlob('gemini-4-neon', 12000));
      agrDb.pragma('wal_checkpoint(TRUNCATE)');

      let synced: { message_count: number; context_used_tokens: number | null } | undefined;
      for (let i = 0; i < 60; i++) {
        synced = getDb().prepare('SELECT message_count, context_used_tokens FROM browsing_sessions WHERE id = ?').get(id) as
          { message_count: number; context_used_tokens: number | null } | undefined;
        if (synced?.message_count === 1) break;
        await delay(100);
      }
      assert.equal(synced?.message_count, 1);
      assert.equal(synced?.context_used_tokens, 12000);
      assert.ok(updates.some(u => u.data.includes('"type":"session_parsed"') && u.data.includes(id)));

      const baseStamp = fs.statSync(dbPath, { bigint: true });
      agrDb.prepare('INSERT INTO steps(idx, step_type, status, step_payload, metadata) VALUES (?, ?, ?, ?, ?)')
        .run(1, 15, 3, stepBlob(15, 20), metaBlob(1782000005));
      agrDb.prepare('INSERT INTO gen_metadata(idx, data) VALUES (?, ?)')
        .run(1, genBlob('gemini-4-neon', 24000));
      const afterWalWrite = fs.statSync(dbPath, { bigint: true });
      assert.equal(afterWalWrite.mtimeNs, baseStamp.mtimeNs);
      assert.equal(afterWalWrite.size, baseStamp.size);

      let updated: { message_count: number; context_used_tokens: number | null } | undefined;
      for (let i = 0; i < 60; i++) {
        updated = getDb().prepare('SELECT message_count, context_used_tokens FROM browsing_sessions WHERE id = ?').get(id) as
          { message_count: number; context_used_tokens: number | null } | undefined;
        if (updated?.message_count === 2) break;
        await delay(100);
      }
      assert.equal(updated?.message_count, 2);
      assert.equal(updated?.context_used_tokens, 24000);

      const transcriptFile = path.join(antigravityDir, 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl');
      fs.mkdirSync(path.dirname(transcriptFile), { recursive: true });
      fs.writeFileSync(transcriptFile, [
        JSON.stringify({
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: '2026-11-26T04:00:00Z',
          content: '<USER_REQUEST>\nLive transcript probe\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-11-26T04:00:02Z',
          thinking: 'Checking live stream update.',
          content: 'Live transcript reply.',
        }),
      ].join('\n') + '\n');
      agrDb.prepare('INSERT INTO steps(idx, step_type, status, step_payload, metadata) VALUES (?, ?, ?, ?, ?)')
        .run(2, 15, 3, stepBlob(15, 20), metaBlob(1782000010));

      let fullSynced: { fidelity: string | null; integration_mode: string | null } | undefined;
      for (let i = 0; i < 60; i++) {
        fullSynced = getDb().prepare('SELECT fidelity, integration_mode FROM browsing_sessions WHERE id = ?').get(id) as
          { fidelity: string | null; integration_mode: string | null } | undefined;
        if (fullSynced?.fidelity === 'full') break;
        await delay(100);
      }
      assert.equal(fullSynced?.fidelity, 'full');
      assert.equal(fullSynced?.integration_mode, 'antigravity-transcript');
      assert.ok(updates.some(u =>
        u.data.includes('"type":"session_presence"')
        && u.data.includes('"integration_mode":"antigravity-transcript"')
        && u.data.includes('"fidelity":"full"')
        && u.data.includes(id)));

      const scratchFile = path.join(antigravityDir, 'brain', id, 'scratch', 'artifact.md');
      fs.mkdirSync(path.dirname(scratchFile), { recursive: true });
      fs.writeFileSync(scratchFile, '# ignored artifact\n');

      fs.appendFileSync(transcriptFile, JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-26T04:00:12Z',
        content: 'Transcript-only post-WAL update.',
      }) + '\n');

      let transcriptOnlyHit = 0;
      for (let i = 0; i < 60; i++) {
        const row = getDb().prepare(
          "SELECT COUNT(*) c FROM messages WHERE session_id = ? AND content LIKE '%Transcript-only post-WAL update%'",
        ).get(id) as { c: number };
        transcriptOnlyHit = row.c;
        if (transcriptOnlyHit > 0) break;
        await delay(100);
      }
      assert.equal(transcriptOnlyHit, 1, 'transcript_full.jsonl append syncs live without any DB/WAL write');
    } finally {
      agrDb.close();
      broadcaster.closeAllClients();
    }
  });

  test('startWatcher skips Antigravity cleanly when conversations directory is absent and attaches when it appears', async () => {
    const missingAgrDir = path.join(root, 'missing-antigravity');
    await stopWatcher();
    await startWatcher({ claudeDir, codexHome, antigravityDir: missingAgrDir });

    const server = createApp().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const lateConversations = path.join(missingAgrDir, 'conversations');
      fs.mkdirSync(lateConversations, { recursive: true });

      const statusRes = await fetch(`${baseUrl}/api/provider-quotas/antigravity/statusline`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          quota: {
            'gemini-5h': { remaining_fraction: 0.9, reset_time: '2026-11-26T02:00:00Z', reset_in_seconds: 3600 },
          },
        }),
      });
      assert.equal(statusRes.status, 202);

      const lateId = 'late-agr-watch-1';
      const lateDbPath = path.join(lateConversations, `${lateId}.db`);
      const agrDb = new Database(lateDbPath);
      try {
        agrDb.exec('CREATE TABLE steps(idx INTEGER, step_type INTEGER, status INTEGER, step_payload BLOB, metadata BLOB);');
        agrDb.exec('CREATE TABLE gen_metadata(idx INTEGER, data BLOB);');
        agrDb.prepare('INSERT INTO steps(idx, step_type, status, step_payload, metadata) VALUES (?, ?, ?, ?, ?)')
          .run(0, 14, 3, stepBlob(14, 19), metaBlob(1782000000));
        agrDb.prepare('INSERT INTO gen_metadata(idx, data) VALUES (?, ?)')
          .run(0, genBlob('gemini-4-neon', 15000));
      } finally {
        agrDb.close();
      }

      let synced: { message_count: number; context_used_tokens: number | null } | undefined;
      for (let i = 0; i < 40; i++) {
        synced = getDb().prepare('SELECT message_count, context_used_tokens FROM browsing_sessions WHERE id = ?').get(lateId) as
          { message_count: number; context_used_tokens: number | null } | undefined;
        if (synced?.message_count === 1) break;
        await delay(100);
      }
      assert.equal(synced?.message_count, 1);
      assert.equal(synced?.context_used_tokens, 15000);

      const agrDb2 = new Database(lateDbPath);
      try {
        agrDb2.prepare('INSERT INTO steps(idx, step_type, status, step_payload, metadata) VALUES (?, ?, ?, ?, ?)')
          .run(1, 15, 3, stepBlob(15, 20), metaBlob(1782000005));
        agrDb2.prepare('INSERT INTO gen_metadata(idx, data) VALUES (?, ?)')
          .run(1, genBlob('gemini-4-neon', 26000));
      } finally {
        agrDb2.close();
      }

      let updated: { message_count: number; context_used_tokens: number | null } | undefined;
      for (let i = 0; i < 40; i++) {
        updated = getDb().prepare('SELECT message_count, context_used_tokens FROM browsing_sessions WHERE id = ?').get(lateId) as
          { message_count: number; context_used_tokens: number | null } | undefined;
        if (updated?.message_count === 2) break;
        await delay(100);
      }
      assert.equal(updated?.message_count, 2);
      assert.equal(updated?.context_used_tokens, 26000);
    } finally {
      await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
      await stopWatcher();
    }
  });
});
