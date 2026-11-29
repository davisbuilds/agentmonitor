import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import Database from 'better-sqlite3';

const rowCount = 100_000;
const pendingCount = 5;
const since = '2026-11-01T00:00:00Z';
const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-storage-stop-gates-'));
const dbPath = path.join(fixture, 'stop-gates.sqlite');
process.env.AGENTMONITOR_DB_PATH = dbPath;

const { getDb, closeDb } = await import('../src/db/connection.js');
const { initSchema } = await import('../src/db/schema.js');
const { recentUnpricedUsageStatement } = await import('../src/db/v2-queries.js');

const candidateSql = `
  SELECT id, session_id, source, model, tokens_in, tokens_out, cache_read_tokens, cache_write_tokens,
         cache_write_1h_tokens, cost_usd, created_at, client_timestamp
  FROM events
  WHERE cost_usd IS NULL AND model IS NOT NULL
    AND (tokens_in > 0 OR tokens_out > 0 OR cache_read_tokens > 0 OR cache_write_tokens > 0)
`;

after(() => {
  closeDb();
  fs.rmSync(fixture, { recursive: true, force: true });
});

before(() => {
  initSchema();
  getDb().prepare(`
    WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ?)
    INSERT INTO events (event_id, session_id, agent_type, event_type, model, tokens_in, cost_usd, created_at)
    SELECT 'synthetic-' || n, 'session-' || (n % 500), 'codex', 'usage', 'synthetic-model', 42,
           CASE WHEN n > ? THEN NULL ELSE 1 END, ?
    FROM seq
  `).run(rowCount, rowCount - pendingCount, since);
});

function plan(db: Database.Database, sql: string, values: unknown[] = []): string {
  return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...values) as Array<{ detail: string }>)
    .map(row => row.detail)
    .join(' | ');
}

function assertNoStatistics(db: Database.Database): void {
  const count = db.prepare("SELECT count(*) FROM sqlite_master WHERE name = 'sqlite_stat1'").pluck();
  assert.equal(count.get(), 0);
  const control = new Database(':memory:');
  try {
    control.exec('CREATE TABLE sample(id INTEGER PRIMARY KEY); INSERT INTO sample VALUES (1); ANALYZE;');
    assert.equal(control.prepare(count.source).pluck().get(), 1);
  } finally {
    control.close();
  }
}

test('installed SQLite supports read-only WAL snapshots and dbstat beside an active writer', t => {
  const writer = getDb();
  const version = writer.prepare('SELECT sqlite_version()').pluck().get();
  const flags = (writer.pragma('compile_options') as Array<{ compile_options: string }>).map(row => row.compile_options);
  assert.match(String(version), /^\d+\.\d+\.\d+$/);
  assert.ok(flags.includes('ENABLE_DBSTAT_VTAB'));
  assert.ok(flags.includes('ENABLE_FTS5'));
  assert.equal(writer.pragma('journal_mode', { simple: true }), 'wal');
  assertNoStatistics(writer);

  writer.exec('BEGIN IMMEDIATE');
  try {
    writer.prepare(`
      INSERT INTO events (event_id, session_id, agent_type, event_type, created_at)
      VALUES ('uncommitted', 'uncommitted', 'codex', 'usage', ?)
    `).run(since);
    const reader = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 0 });
    try {
      assert.notEqual(reader, writer);
      assert.equal(writer.prepare('SELECT count(*) FROM events').pluck().get(), rowCount + 1);
      assert.equal(reader.prepare('SELECT count(*) FROM events').pluck().get(), rowCount);
      const pages = reader.prepare("SELECT count(*) FROM dbstat WHERE name = 'events'").pluck().get() as number;
      assert.ok(pages > 0);
      assert.match(plan(reader, "SELECT * FROM events WHERE event_id = 'uncommitted'"), /SEARCH events/);
      assert.throws(() => reader.exec('CREATE TABLE must_not_write(id INTEGER)'), { code: 'SQLITE_READONLY' });
      assertNoStatistics(reader);
      t.diagnostic(JSON.stringify({ node: process.version, sqlite_version: version, compile_options: flags, dbstat_event_pages: pages, sqlite_stat1: 0 }));
    } finally {
      reader.close();
    }
  } finally {
    writer.exec('ROLLBACK');
  }
});

test('sparse pending-cost plans beat full scans and aligned time/path lookups use indexes', t => {
  const db = getDb();
  const recent = recentUnpricedUsageStatement(since);
  const pendingPlans = [
    { name: 'cost recalculation', sql: candidateSql, values: [], expectedRows: pendingCount },
    { name: 'recent unpriced usage', ...recent, expectedRows: 1 },
  ];

  const observedPendingPlans: string[] = [];
  for (const { name, sql, values, expectedRows } of pendingPlans) {
    const indexedSql = sql.replace(/FROM events(?: INDEXED BY idx_events_cost_pending)?/, 'FROM events INDEXED BY idx_events_cost_pending');
    const scanSql = indexedSql.replace('INDEXED BY idx_events_cost_pending', 'NOT INDEXED');
    const indexedPlan = plan(db, indexedSql, values);
    const scanPlan = plan(db, scanSql, values);
    observedPendingPlans.push(indexedPlan);
    assert.match(scanPlan, /SCAN events/);
    assert.doesNotMatch(scanPlan, /USING/);

    const indexed = db.prepare(indexedSql);
    const scan = db.prepare(scanSql);
    const indexedRows = indexed.all(...values);
    assert.equal(indexedRows.length, expectedRows);
    assert.deepEqual(scan.all(...values), indexedRows);

    function medianMicroseconds(statement: Database.Statement, iterations: number): number {
      const samples = Array.from({ length: 5 }, () => {
        const start = performance.now();
        for (let i = 0; i < iterations; i++) statement.all(...values);
        return (performance.now() - start) * 1000 / iterations;
      });
      return samples.sort((a, b) => a - b)[2];
    }

    const indexedUs = medianMicroseconds(indexed, 500);
    const scanUs = medianMicroseconds(scan, 10);
    const speedup = scanUs / indexedUs;
    t.diagnostic(JSON.stringify({ workload: name, events: rowCount, pending: pendingCount, indexed_us: indexedUs, scan_us: scanUs, speedup, indexed_plan: indexedPlan, scan_plan: scanPlan }));
    assert.ok(speedup >= 100, `${name}: expected at least 100x, measured ${speedup}x`);
  }

  const timePlan = plan(db, `
    SELECT * FROM events WHERE datetime(created_at) >= datetime(?)
    ORDER BY datetime(created_at) DESC, id DESC LIMIT 100
  `, [since]);
  assert.match(timePlan, /SEARCH events USING INDEX idx_events_created_at_order/);
  assert.doesNotMatch(timePlan, /TEMP B-TREE/);

  db.exec('CREATE INDEX IF NOT EXISTS idx_bs_file_path ON browsing_sessions(file_path) WHERE file_path IS NOT NULL');
  const projectionPlan = plan(db, `
    SELECT wf.file_path FROM watched_files wf WHERE wf.status = 'parsed'
      AND NOT EXISTS (SELECT 1 FROM browsing_sessions bs WHERE bs.file_path = wf.file_path)
  `);
  assert.match(projectionPlan, /SEARCH bs USING COVERING INDEX idx_bs_file_path/);
  assertNoStatistics(db);
  t.diagnostic(JSON.stringify({ time_plan: timePlan, projection_plan: projectionPlan, sqlite_stat1: 0 }));
  for (const observed of observedPendingPlans) {
    assert.match(observed, /\bUSING INDEX idx_events_cost_pending\b/);
  }
});
