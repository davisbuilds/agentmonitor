import assert from 'node:assert/strict';
import { execFile, fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { after, test } from 'node:test';
import Database from 'better-sqlite3';
import { probeServiceHealth } from '../src/cli/service-health.js';
import type { StartupMessage } from './helpers/startup-readiness-child.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'amon-startup-readiness-'));
const dbPath = path.join(root, 'startup.db');
const claudeDir = path.join(root, 'claude');
process.env.AGENTMONITOR_DB_PATH = dbPath;

const { getDb, closeDb } = await import('../src/db/connection.js');
const { initSchema } = await import('../src/db/schema.js');
const {
  ensureSessionTraceSummaryBackfill,
  ensureSessionTraceSummaryBackfillChunked,
  hasPendingSessionTraceSummaryBackfill,
  maintainSessionTraceSummary,
} = await import('../src/trace-quality/summary.js');

after(() => {
  closeDb();
  fs.rmSync(root, { recursive: true, force: true });
});

const EVENT_SESSIONS = 250;
const BROWSING_SESSIONS = 2;
const EVENTS_PER_SESSION = 80;

function seedHistory(): void {
  initSchema();
  const db = getDb();
  assert.equal(fs.realpathSync(db.name), fs.realpathSync(dbPath));
  const addEvent = db.prepare(`
    INSERT INTO events
      (session_id, agent_type, event_type, model, tokens_in, cost_usd, cost_source)
    VALUES (?, 'codex', 'llm_response', 'gpt-5', 1, ?, ?)
  `);
  const addBrowsingSession = db.prepare("INSERT INTO browsing_sessions (id, agent) VALUES (?, 'claude')");
  db.transaction(() => {
    for (let session = 0; session < EVENT_SESSIONS; session += 1) {
      const id = `event-${String(session).padStart(3, '0')}`;
      for (let event = 0; event < EVENTS_PER_SESSION; event += 1) {
        const pending = session === EVENT_SESSIONS - 1 && event === 0;
        addEvent.run(id, pending ? null : 0.01, pending ? null : 'reported');
      }
    }
    for (let session = 0; session < BROWSING_SESSIONS; session += 1) {
      addBrowsingSession.run(`transcript-${session}`);
    }
  })();
  assert.equal(summaryCount(db), 0);
  closeDb();
}

function summaryCount(db: Database.Database): number {
  return db.prepare('SELECT count(*) FROM session_trace_summary').pluck().get() as number;
}

async function reservePort(): Promise<number> {
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = (probe.address() as net.AddressInfo).port;
  await new Promise<void>((resolve, reject) => probe.close(err => err ? reject(err) : resolve()));
  return port;
}

async function waitFor(predicate: () => boolean, description: string): Promise<void> {
  const deadline = performance.now() + 5_000;
  while (!predicate()) {
    assert.ok(performance.now() < deadline, `Timed out waiting for ${description}`);
    await delay(10);
  }
}

async function startChild(mode: '--pause-backfill' | '--pause-watcher' | '--fail-watcher', fixture = root) {
  const port = await reservePort();
  const child = fork(
    fileURLToPath(new URL('./helpers/startup-readiness-child.ts', import.meta.url)),
    [mode],
    {
      execArgv: ['--import', 'tsx'],
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: {
        ...process.env,
        AGENTMONITOR_DB_PATH: path.join(fixture, 'startup.db'),
        AGENTMONITOR_PORT: String(port),
        AGENTMONITOR_HOST: '127.0.0.1',
        AGENTMONITOR_AUTO_IMPORT_MINUTES: '10',
        AGENTMONITOR_GIT_POLL_INTERVAL_MS: '0',
        AGENTMONITOR_CLAUDE_DIR: path.join(fixture, 'claude'),
        AGENTMONITOR_PROJECTS_DIR: fixture,
        AGENTMONITOR_ANTIGRAVITY_DIR: path.join(fixture, 'antigravity'),
        AGENTMONITOR_HOOK_SPOOL_DIR: path.join(fixture, 'hook-spool'),
        AGENTMONITOR_EXECUTIONS_DIR: path.join(fixture, 'executions'),
        AGENTMONITOR_SKILL_CATALOG_DIRS: path.join(fixture, 'skills'),
        AGENTMONITOR_SYNC_EXCLUDE_PATTERNS: '',
        CODEX_HOME: path.join(fixture, 'codex'),
      },
    },
  );
  const messages: StartupMessage[] = [];
  let logs = '';
  child.on('message', (message: StartupMessage) => { messages.push(message); });
  child.stdout?.on('data', chunk => { logs += String(chunk); });
  child.stderr?.on('data', chunk => { logs += String(chunk); });

  async function waitForMessage<T extends StartupMessage['type']>(type: T) {
    const find = () => messages.find(message => message.type === type) as Extract<StartupMessage, { type: T }> | undefined;
    await waitFor(() => {
      assert.equal(child.exitCode, null, logs);
      return find() !== undefined;
    }, type);
    return find()!;
  }

  return { child, messages, waitForMessage, logs: () => logs };
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, 'close');
  child.kill('SIGTERM');
  const killTimer = setTimeout(() => child.kill('SIGKILL'), 5_000);
  try {
    await closed;
  } finally {
    clearTimeout(killTimer);
  }
}

async function readHealth(url: string) {
  const response = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(5_000) });
  assert.equal(response.status, 200);
  return await response.json() as {
    status: string;
    startup: { ready: boolean; watcher_synced: boolean; trace_backfill_pending: boolean; error: string | null };
  };
}

async function* readStream(response: Response) {
  assert.ok(response.body);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        if (!frame.startsWith(':')) {
          assert.ok(frame.startsWith('data: '), `Expected a default SSE message, got ${frame}`);
          yield JSON.parse(frame.slice('data: '.length)) as { type: string; payload?: Record<string, unknown> };
        }
        boundary = buffer.indexOf('\n\n');
      }
    }
  } finally {
    reader.releaseLock();
  }
}

test('HTTP answers during backfill; SIGTERM preserves committed work and restart reaches readiness', async t => {
  seedHistory();
  const projectsDir = path.join(claudeDir, 'projects', 'example');
  fs.mkdirSync(projectsDir, { recursive: true });
  fs.writeFileSync(path.join(projectsDir, 'auto-import.jsonl'), JSON.stringify({
    type: 'assistant', sessionId: 'auto-import', timestamp: new Date().toISOString(),
    message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }], model: 'claude-haiku-4-5-20251001' },
  }) + '\n');

  const first = await startChild('--pause-backfill');
  t.after(() => stopChild(first.child));
  const { url, startedAt } = await first.waitForMessage('listening');
  const liveness = await readHealth(url);
  const elapsed = Date.now() - startedAt;
  assert.equal(liveness.status, 'ok');
  assert.ok(elapsed < 5_000, `HTTP liveness took ${elapsed} ms`);
  t.diagnostic(`HTTP liveness took ${elapsed} ms`);
  assert.deepEqual(liveness.startup, { ready: false, watcher_synced: false, trace_backfill_pending: true, error: null });
  await first.waitForMessage('backfill-paused');
  assert.equal(first.messages.some(message => message.type === 'auto-import-scheduled'), false);

  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  t.after(() => db.close());
  assert.equal(summaryCount(db), 76);
  assert.equal(db.prepare("SELECT count(*) FROM events WHERE session_id = 'auto-import'").pluck().get(), 0);
  const [, , ingest, preview] = await Promise.all([
    readHealth(url).then(health => assert.equal(health.startup.trace_backfill_pending, true)),
    readHealth(url).then(health => assert.equal(health.startup.ready, false)),
    fetch(`${url}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: 'event-248', agent_type: 'codex', event_type: 'tool_use', tool_name: 'exec_command' }),
      signal: AbortSignal.timeout(5_000),
    }),
    promisify(execFile)(process.execPath, [
      '--import', 'tsx', 'src/cli.ts', '--db-path', dbPath, 'warehouse', 'publish', '--dry-run', '--json',
    ], { timeout: 10_000 }),
  ]);
  assert.equal(ingest.status, 201);
  await ingest.text();
  assert.match(preview.stderr, /trace summary backfill is pending/i);
  const { rows_planned: rowsPlanned } = JSON.parse(preview.stdout) as { rows_planned: number };
  assert.ok(rowsPlanned === 76 || rowsPlanned === 77);
  assert.equal(summaryCount(db), 77);
  assert.equal((await readHealth(url)).startup.trace_backfill_pending, true);
  await stopChild(first.child);
  assert.equal(first.child.exitCode, 0, first.logs());
  assert.equal(fs.existsSync(`${fs.realpathSync(dbPath)}.runtime.lock`), false);
  assert.equal(summaryCount(db), 77);

  const second = await startChild('--pause-watcher');
  t.after(() => stopChild(second.child));
  const restarted = await second.waitForMessage('listening');
  await second.waitForMessage('watcher-paused');
  const syncing = await readHealth(restarted.url);
  assert.deepEqual(syncing.startup, { ready: false, watcher_synced: false, trace_backfill_pending: false, error: null });
  assert.equal(second.messages.some(message => message.type === 'auto-import-scheduled'), false);

  const streamAbort = new AbortController();
  t.after(() => streamAbort.abort());
  const stream = await fetch(`${restarted.url}/api/stream`, {
    signal: AbortSignal.any([streamAbort.signal, AbortSignal.timeout(10_000)]),
  });
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get('content-type') ?? '', /^text\/event-stream\b/);
  const frames = readStream(stream);
  assert.equal((await frames.next()).value?.type, 'connected');
  const marker = await fetch(`${restarted.url}/api/events`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session_id: 'event-249', agent_type: 'codex', event_type: 'tool_use', tool_name: 'startup-marker' }),
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(marker.status, 201);
  await marker.text();
  while (true) {
    const { value: frame, done } = await frames.next();
    assert.ok(!done, 'SSE must deliver the marker before watcher sync resumes');
    assert.notEqual(frame.type, 'startup_ready', 'readiness was broadcast while watcher sync was paused');
    if (frame.type === 'event' && frame.payload?.tool_name === 'startup-marker') break;
  }
  second.child.send('resume');

  let health = await readHealth(restarted.url);
  const deadline = performance.now() + 5_000;
  while (!health.startup.ready && performance.now() < deadline) {
    await delay(10);
    health = await readHealth(restarted.url);
  }
  assert.deepEqual(health.startup, { ready: true, watcher_synced: true, trace_backfill_pending: false, error: null });
  await second.waitForMessage('auto-import-scheduled');
  const imported = db.prepare("SELECT COUNT(*) FROM events WHERE session_id = 'auto-import'").pluck();
  await waitFor(() => imported.get() === 1, 'scheduled import to store the transcript event');
  assert.equal(summaryCount(db), EVENT_SESSIONS + BROWSING_SESSIONS + 1);
  const observed = db.prepare("SELECT observation_count FROM session_trace_summary WHERE session_id = 'event-248'").pluck();
  assert.equal(observed.get(), EVENTS_PER_SESSION + 1);
  assert.equal(db.prepare("SELECT count(*) FROM events WHERE cost_usd IS NULL AND model = 'gpt-5'").pluck().get(), 0);
  await stopChild(second.child);
  assert.equal(second.child.exitCode, 0, second.logs());
  const startupAndImport = [];
  for await (const frame of frames) {
    if (frame.type === 'startup_ready') startupAndImport.push(frame);
    if (frame.type === 'session_update' && frame.payload?.type === 'auto_import') startupAndImport.push(frame.type);
  }
  assert.deepEqual(startupAndImport, [{ type: 'startup_ready', payload: health.startup }, 'session_update']);
});

test('synchronous backfill repairs missing and stale summaries alongside current rows', () => {
  initSchema();
  const db = getDb();
  assert.equal(fs.realpathSync(db.name), fs.realpathSync(dbPath));
  const insertBrowsing = db.prepare("INSERT INTO browsing_sessions (id, agent) VALUES (?, 'claude')");
  insertBrowsing.run('sync-current');
  maintainSessionTraceSummary('sync-current', db);
  insertBrowsing.run('sync-missing');
  assert.equal(ensureSessionTraceSummaryBackfill(), 1);
  db.prepare("UPDATE session_trace_summary SET projection_version = 'stale' WHERE session_id = 'sync-current'").run();
  db.prepare("UPDATE session_trace_summary SET trace_id = NULL WHERE session_id = 'sync-missing'").run();
  insertBrowsing.run('sync-missing-after-stale');
  assert.equal(ensureSessionTraceSummaryBackfill(), 3);
  assert.equal(ensureSessionTraceSummaryBackfill(), 0);
});

test('chunked backfill reads transcript-only sessions from its supplied handle', async () => {
  initSchema();
  const primary = getDb();
  const copyPath = path.join(root, 'backfill-copy.db');
  await primary.backup(copyPath);
  const copy = new Database(copyPath, { fileMustExist: true });
  try {
    assert.equal(fs.realpathSync(copy.name), fs.realpathSync(copyPath));
    const id = 'copy-only-transcript';
    copy.prepare("INSERT INTO browsing_sessions (id, agent, project) VALUES (?, 'codex', 'copy-project')").run(id);
    assert.equal(hasPendingSessionTraceSummaryBackfill(copy), true);
    await ensureSessionTraceSummaryBackfillChunked({ db: copy });
    assert.equal(hasPendingSessionTraceSummaryBackfill(copy), false);
    const query = 'SELECT agent_type, project FROM session_trace_summary WHERE session_id = ?';
    assert.deepEqual(copy.prepare(query).get(id), { agent_type: 'codex', project: 'copy-project' });
    assert.equal(primary.prepare(query).get(id), undefined);
  } finally {
    copy.close();
  }
});

for (const scenario of ['cost repair', 'trace backfill', 'watcher'] as const) {
  test(`a failed ${scenario} is visible and unaffected capture still runs`, async t => {
    const fixture = path.join(root, scenario.replaceAll(' ', '-'));
    const fixtureDbPath = path.join(fixture, 'startup.db');
    const projectsDir = path.join(fixture, 'claude', 'projects', 'example');
    const spool = path.join(fixture, 'hook-spool');
    fs.mkdirSync(projectsDir, { recursive: true });
    fs.mkdirSync(spool, { mode: 0o700 });
    fs.writeFileSync(path.join(spool, '1-spooled.json'), JSON.stringify({
      event_id: 'spooled', session_id: 'spool-fixture', agent_type: 'claude_code', event_type: 'user_prompt',
    }), { mode: 0o600 });
    fs.writeFileSync(path.join(projectsDir, 'import-fixture.jsonl'), JSON.stringify({
      type: 'assistant', sessionId: 'import-fixture', timestamp: new Date().toISOString(),
      message: { role: 'assistant', content: [{ type: 'text', text: 'Capture stays active' }], model: 'claude-haiku-4-5-20251001' },
    }) + '\n');

    const seed = new Database(fixtureDbPath);
    try {
      initSchema(seed);
      seed.exec(`
        INSERT INTO events (session_id, agent_type, event_type, model, tokens_in)
        VALUES ('warmup-fixture', 'codex', 'llm_response', 'gpt-5', 42);
      `);
      if (scenario === 'cost repair') {
        seed.exec(`
          CREATE TRIGGER fail_cost_repair BEFORE UPDATE OF cost_usd ON events
          WHEN NEW.session_id = 'warmup-fixture'
          BEGIN SELECT RAISE(ABORT, 'fixture cost repair failure'); END;
        `);
      }
      if (scenario === 'trace backfill') {
        seed.exec(`
          UPDATE events SET cost_usd = 0.01, cost_source = 'reported' WHERE session_id = 'warmup-fixture';
          CREATE TRIGGER fail_trace_backfill BEFORE INSERT ON session_trace_summary
          WHEN NEW.session_id = 'warmup-fixture'
          BEGIN SELECT RAISE(ABORT, 'fixture trace backfill failure'); END;
        `);
      }
    } finally {
      seed.close();
    }

    const runtime = await startChild(scenario === 'watcher' ? '--fail-watcher' : '--pause-watcher', fixture);
    t.after(() => stopChild(runtime.child));
    const { url } = await runtime.waitForMessage('listening');
    const reason = `fixture ${scenario} failure`;
    await waitFor(() => runtime.logs().includes(reason), 'the injected warmup error');
    assert.match(runtime.logs(), /\[startup\] Warmup failed:/);
    const health = await readHealth(url);
    assert.equal(health.status, 'ok');
    assert.equal(health.startup.ready, false);
    assert.match(health.startup.error ?? '', new RegExp(reason));

    const address = new URL(url);
    const serviceHealth = await probeServiceHealth(address.hostname, Number(address.port), 5_000);
    assert.equal(serviceHealth.responding, true);
    assert.match(serviceHealth.detail, /warmup failed:/);
    assert.match(serviceHealth.detail, new RegExp(reason));

    let frames: ReturnType<typeof readStream> | undefined;
    if (scenario !== 'watcher') {
      await runtime.waitForMessage('watcher-paused');
      const streamAbort = new AbortController();
      t.after(() => streamAbort.abort());
      const stream = await fetch(`${url}/api/stream`, {
        signal: AbortSignal.any([streamAbort.signal, AbortSignal.timeout(10_000)]),
      });
      assert.equal(stream.status, 200);
      frames = readStream(stream);
      assert.equal((await frames.next()).value?.type, 'connected');
      runtime.child.send('resume');
    }

    await runtime.waitForMessage('auto-import-scheduled');
    const reader = new Database(fixtureDbPath, { readonly: true, fileMustExist: true });
    try {
      const imported = reader.prepare("SELECT count(*) FROM events WHERE session_id = 'import-fixture'").pluck();
      await waitFor(() => imported.get() === 1, 'auto-import after the failed phase');
      assert.equal(reader.prepare("SELECT count(*) FROM events WHERE event_id = 'spooled'").pluck().get(), 1);
      if (scenario !== 'watcher') {
        assert.equal(reader.prepare("SELECT count(*) FROM browsing_sessions WHERE id = 'import-fixture'").pluck().get(), 1);
      }
    } finally {
      reader.close();
    }
    assert.deepEqual((await readHealth(url)).startup, {
      ready: false,
      watcher_synced: scenario !== 'watcher',
      trace_backfill_pending: scenario === 'trace backfill',
      error: health.startup.error,
    });

    await stopChild(runtime.child);
    assert.equal(runtime.child.exitCode, 0, runtime.logs());
    if (frames) {
      let imported = false;
      for await (const frame of frames) {
        assert.notEqual(frame.type, 'startup_ready', 'failed warmup should not announce readiness');
        if (frame.type === 'session_update' && frame.payload?.type === 'auto_import') imported = true;
      }
      assert.ok(imported, 'stream should carry auto-import updates after failed warmup');
    }
  });
}
