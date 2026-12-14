import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { Worker } from 'node:worker_threads';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-read-pool-'));
process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'test.db');
process.env.AGENTMONITOR_TIMEZONE = 'UTC';

const { getDb, closeDb } = await import('../src/db/connection.js');
const { initSchema } = await import('../src/db/schema.js');
const { insertEvent } = await import('../src/db/queries.js');
const { READ_TASKS, executeReadTask } = await import('../src/analytics/read-tasks.js');
const Database = (await import('better-sqlite3')).default;
const { ReadPool, runRead, startReadPool, stopReadPool, readPoolStats } = await import('../src/analytics/read-pool.js');

initSchema();
const db = getDb();
assert.equal(db.name, process.env.AGENTMONITOR_DB_PATH);

const day = (d: number, hour: number) => new Date(Date.UTC(2026, 4, d, hour)).toISOString();
for (let i = 0; i < 12; i++) {
  insertEvent({
    event_id: `evt-${i}`,
    session_id: `session-${i % 3}`,
    agent_type: i % 2 ? 'codex' : 'claude_code',
    event_type: 'llm_response',
    status: 'success',
    project: i % 2 ? 'alpha' : 'beta',
    model: i % 2 ? 'gpt-5.1-codex' : 'claude-sonnet-4-5-20250929',
    tokens_in: 1000 + i,
    tokens_out: 100 + i,
    cost_usd: 0.25 + i / 100,
    source: 'api',
    client_timestamp: day(1 + (i % 5), 9 + i),
    metadata: null,
  });
}

const range = { date_from: '2026-05-01', date_to: '2026-05-07' };

after(async () => {
  await stopReadPool();
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('reads on the pool answer exactly as the same reads inline', async () => {
  const pool = new ReadPool(2);
  try {
    for (const name of ['analytics.summary', 'analytics.headlines', 'usage.summary', 'usage.daily', 'usage.overview'] as const) {
      const inline = (READ_TASKS[name] as (params: typeof range) => unknown)(range);
      assert.deepEqual(await pool.run(name, [range]), inline, name);
    }
    assert.equal(pool.stats().completed, 5);
  } finally {
    await pool.close();
  }
});

test('reads issued together run on several workers at once', async () => {
  const pool = new ReadPool(3);
  try {
    const runs = Array.from({ length: 6 }, () => pool.run('analytics.headlines', [range]));
    assert.equal(pool.stats().workers, 3, 'each queued read beyond a busy worker gets its own worker, up to the size');
    assert.equal(pool.stats().busy, 3);
    assert.equal(pool.stats().queued, 3);
    await Promise.all(runs);
    assert.equal(pool.stats().completed, 6);
    assert.equal(pool.stats().busy, 0);
  } finally {
    await pool.close();
  }
});

test('bulk reads leave one worker free, so a quick read starts while they run', async () => {
  const pool = new ReadPool(2, { bulkAfterMs: 0 });
  try {
    await pool.run('analytics.headlines', [range]);
    const reads = [
      pool.run('analytics.headlines', [range]),
      pool.run('analytics.headlines', [range]),
      pool.run('analytics.summary', [range]),
    ];
    assert.deepEqual(
      { busy: pool.stats().busy, bulk_busy: pool.stats().bulk_busy, queued: pool.stats().queued },
      { busy: 2, bulk_busy: 1, queued: 1 },
      'the second bulk read waits; the quick read takes the free worker',
    );
    await Promise.all(reads);
  } finally {
    await pool.close();
  }
});

test('a free worker takes the oldest quick read before queued bulk reads', async () => {
  const pool = new ReadPool(1, { bulkAfterMs: 0 });
  try {
    await pool.run('analytics.headlines', [range]);
    const finished: string[] = [];
    const track = (label: string, read: Promise<unknown>) => read.then(() => { finished.push(label); });
    await Promise.all([
      track('bulk 1', pool.run('analytics.headlines', [range])),
      track('bulk 2', pool.run('analytics.headlines', [range])),
      track('quick', pool.run('analytics.summary', [range])),
    ]);
    assert.deepEqual(finished, ['bulk 1', 'quick', 'bulk 2']);
  } finally {
    await pool.close();
  }
});

test('a failing read rejects its caller and leaves the pool serving', async () => {
  const pool = new ReadPool(1);
  try {
    await assert.rejects(pool.run('no.such.task' as never, []), /Unknown read task: no\.such\.task/);
    await assert.rejects(pool.run('analytics.summary', [{ date_from: () => undefined }]), /could not be cloned/);
    assert.deepEqual(await pool.run('analytics.summary', [range]), READ_TASKS['analytics.summary'](range));
    assert.equal(pool.stats().failed, 2);
  } finally {
    await pool.close();
  }
});

test('closing the pool rejects queued reads and later reads fall back inline', async () => {
  startReadPool(1);
  const first = runRead('analytics.headlines', range);
  const queued = runRead('analytics.headlines', range);
  assert.equal(readPoolStats()?.queued, 1);
  const rejections = [assert.rejects(first, /Read pool is closed/), assert.rejects(queued, /Read pool is closed/)];
  await stopReadPool();
  await Promise.all(rejections);
  assert.equal(readPoolStats(), null);
  assert.deepEqual(await runRead('usage.summary', range), READ_TASKS['usage.summary'](range));
});

test('a read worker connection cannot write', async () => {
  const connectionModule = new URL('../src/db/connection.ts', import.meta.url).href;
  const worker = new Worker(
    `(async () => {
       const { tsImport } = await import('tsx/esm/api');
       const { useReadOnlyDatabase, getDb } = await tsImport(${JSON.stringify(connectionModule)}, ${JSON.stringify(import.meta.url)});
       const { parentPort } = await import('node:worker_threads');
       useReadOnlyDatabase();
       const conn = getDb({ readonly: false });
       let wrote = null;
       try { conn.prepare("INSERT INTO events (session_id, agent_type, event_type, status) VALUES ('w', 'codex', 'llm_response', 'success')").run(); wrote = 'wrote'; }
       catch (error) { wrote = error.message; }
       parentPort.postMessage({ readonly: conn.readonly, wrote });
     })();`,
    { eval: true },
  );
  const [message] = await new Promise<[{ readonly: boolean; wrote: string }]>((resolve, reject) => {
    worker.once('message', value => resolve([value]));
    worker.once('error', reject);
  });
  await worker.terminate();
  assert.equal(message.readonly, true);
  assert.match(message.wrote, /readonly|read-only/i);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM events WHERE session_id = 'w'").get() as { n: number }).n, 0);
});

test('a read task sees one snapshot even when ingestion commits while it runs', () => {
  const tasks = READ_TASKS as unknown as Record<string, (...args: unknown[]) => unknown>;
  const count = () => (getDb().prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n;
  tasks['test.countAroundCommit'] = () => {
    const before = count();
    const ingest = new Database(process.env.AGENTMONITOR_DB_PATH!);
    try {
      ingest.prepare("INSERT INTO events (session_id, agent_type, event_type, status) VALUES ('mid-read', 'codex', 'llm_response', 'success')").run();
    } finally {
      ingest.close();
    }
    return { before, after: count() };
  };
  try {
    const seen = executeReadTask('test.countAroundCommit' as never, []) as { before: number; after: number };
    assert.equal(seen.after, seen.before, 'a commit landing mid-task must not change what the task reads');
    assert.equal(count(), seen.before + 1, 'the commit itself landed');
  } finally {
    delete tasks['test.countAroundCommit'];
    getDb().prepare("DELETE FROM events WHERE session_id = 'mid-read'").run();
  }
});

test('an idle worker exits to return its memory, and the next read spawns a fresh one', async () => {
  const pool = new ReadPool(2, { idleMs: 40 });
  try {
    const reads = [pool.run('analytics.summary', [range]), pool.run('analytics.summary', [range])];
    assert.equal(pool.stats().workers, 2);
    await Promise.all(reads);
    const deadline = Date.now() + 5_000;
    while (pool.stats().workers > 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(pool.stats().workers, 0, 'idle workers exit');
    assert.equal(pool.stats().restarts, 0, 'an idle exit is not a crash');
    assert.deepEqual(await pool.run('analytics.summary', [range]), READ_TASKS['analytics.summary'](range));
    assert.equal(pool.stats().workers, 1);
    assert.equal(pool.stats().failed, 0);
  } finally {
    await pool.close();
  }
});
