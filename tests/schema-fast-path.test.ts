import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, beforeEach } from 'node:test';
import Database from 'better-sqlite3';
import { DATA_SCHEMA_VERSION } from '../src/db/schema-version.js';
import { cpuMs } from './helpers/cpu-time.js';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-schema-fast-path-'));
const dbPath = path.join(tempDir, 'fixture.db');
process.env.AGENTMONITOR_DB_PATH = dbPath;

const { initSchema } = await import('../src/db/schema.js');
const { getDb, closeDb } = await import('../src/db/connection.js');
const { recalculateEventCosts } = await import('../src/pricing/recalc.js');
const { listRecentUnpricedModels } = await import('../src/db/v2-queries.js');

beforeEach(() => {
  closeDb();
  fs.rmSync(dbPath, { force: true });
});

after(() => {
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const legacyIndexes = ['idx_events_usage_ts', 'idx_events_created_at', 'idx_events_session_cost'];

test('v30 upgrade atomically repairs events, retains usage, and replaces Tier 1 indexes', () => {
  initSchema();
  const db = getDb();
  db.exec(`
    DROP INDEX IF EXISTS idx_bs_file_path;
    CREATE INDEX IF NOT EXISTS idx_events_usage_ts ON events(datetime(COALESCE(client_timestamp, created_at)));
    CREATE INDEX IF NOT EXISTS idx_events_created_at ON events(created_at);
    CREATE INDEX IF NOT EXISTS idx_events_session_cost ON events(session_id, tokens_in, tokens_out, cost_usd);
    CREATE TEMP TRIGGER fail_repair BEFORE UPDATE OF metadata ON events
      BEGIN SELECT RAISE(ABORT, 'repair failure'); END;
    INSERT INTO events (event_id, session_id, agent_type, event_type, metadata, tokens_in, cost_usd)
      VALUES ('legacy', 'session', 'codex', 'llm_response', 'legacy text', 42, 0.5);
    PRAGMA user_version = 30;
  `);
  if (db.prepare("SELECT 1 FROM pragma_table_info('watched_files') WHERE name = 'file_size'").get()) {
    db.exec('ALTER TABLE watched_files DROP COLUMN file_size');
  }
  assert.throws(initSchema, /repair failure/);
  assert.equal(db.pragma('user_version', { simple: true }), 30);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'idx_bs_file_path'").get(), undefined);

  db.exec('DROP TRIGGER fail_repair');
  initSchema();
  assert.equal(db.pragma('user_version', { simple: true }), DATA_SCHEMA_VERSION);
  assert.deepEqual(db.prepare('SELECT metadata, tokens_in, cost_usd FROM events').get(), {
    metadata: '"legacy text"', tokens_in: 42, cost_usd: 0.5,
  });
  const names = new Set(db.prepare('SELECT name FROM sqlite_master').pluck().all());
  for (const name of legacyIndexes) assert.ok(!names.has(name), name);
  assert.ok(names.has('idx_events_session_reconcile'));
  assert.ok(names.has('idx_bs_file_path'));
  assert.ok(!names.has('sqlite_stat1'));
  assert.equal(db.prepare("SELECT type FROM pragma_table_info('watched_files') WHERE name = 'file_size'").pluck().get(), 'INTEGER');
});

test('pre-rebuild event rows with NULL truncation flags survive the migration', () => {
  const db = getDb();
  db.exec(`
    CREATE TABLE events (
      id INTEGER PRIMARY KEY, event_id TEXT UNIQUE, schema_version INTEGER DEFAULT 1,
      session_id TEXT NOT NULL, agent_type TEXT NOT NULL, event_type TEXT CHECK (event_type IN ('llm_response')),
      tool_name TEXT, status TEXT DEFAULT 'success', tokens_in INTEGER, tokens_out INTEGER,
      branch TEXT, project TEXT, duration_ms INTEGER, created_at TEXT DEFAULT (datetime('now')),
      metadata TEXT, payload_truncated INTEGER
    );
    INSERT INTO events (event_id, session_id, agent_type, event_type, metadata, payload_truncated, tokens_in)
    VALUES ('legacy', 'session', 'codex', 'llm_response', 'legacy text', NULL, 42);
    PRAGMA user_version = 30;
  `);
  initSchema();
  assert.equal(db.pragma('user_version', { simple: true }), DATA_SCHEMA_VERSION);
  assert.deepEqual(db.prepare('SELECT payload_truncated, metadata, tokens_in FROM events').get(), {
    payload_truncated: 0, metadata: '"legacy text"', tokens_in: 42,
  });
  assert.doesNotMatch(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'events'").pluck().get() as string, /CHECK \(event_type IN/);
});

test('very old databases normalize malformed metadata before earlier repairs read it as JSON', () => {
  initSchema();
  const db = getDb();
  db.exec(`
    INSERT INTO events (session_id, agent_type, event_type, source, metadata, tokens_in, cost_usd)
      VALUES ('legacy', 'claude_code', 'llm_response', 'otel', 'legacy text', 42, 0.5);
    PRAGMA user_version = 9;
  `);
  initSchema();
  assert.equal(db.prepare('SELECT metadata FROM events').pluck().get(), '"legacy text"');
  assert.equal(db.pragma('user_version', { simple: true }), DATA_SCHEMA_VERSION);
});

test('the current schema takes the fast path even while a second handle owns the write slot', () => {
  initSchema();
  const db = getDb();
  db.exec(`
    CREATE TEMP TRIGGER forbid_sweeps BEFORE UPDATE ON events
      BEGIN SELECT RAISE(ABORT, 'event sweep'); END;
    INSERT INTO events (session_id, agent_type, event_type, metadata)
      VALUES ('s', 'codex', 'llm_response', 'off-spec metadata');
  `);
  db.pragma('busy_timeout = 0');
  const writer = new Database(dbPath);
  try {
    writer.exec('BEGIN IMMEDIATE');
    assert.ok(cpuMs(() => initSchema()) < 50, 'current schema should return within 50ms of CPU time');
    assert.equal(db.prepare('SELECT metadata FROM events').pluck().get(), 'off-spec metadata');
  } finally {
    writer.close();
  }
});

test('current version repairs missing core tables, FTS objects and critical indexes', () => {
  initSchema();
  const db = getDb();
  db.exec(`
    DROP TABLE import_state;
    DROP TABLE messages_fts;
    DROP INDEX IF EXISTS idx_bs_file_path;
    DROP INDEX idx_events_cost_pending;
  `);
  initSchema();
  const present = db.prepare(`SELECT name FROM sqlite_master
    WHERE name IN ('import_state', 'messages_fts', 'messages_search', 'idx_bs_file_path', 'idx_events_cost_pending')
    ORDER BY name`).pluck().all();
  assert.deepEqual(present, ['idx_bs_file_path', 'idx_events_cost_pending', 'import_state', 'messages_fts', 'messages_search']);
  db.exec('DROP TRIGGER messages_fts_insert');
  initSchema();
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'messages_fts_insert'").get());
});

test('a current-version store gains the Codex tool-result index', () => {
  initSchema();
  const db = getDb();
  db.exec('DROP INDEX idx_events_codex_tool_results');
  initSchema();
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'idx_events_codex_tool_results'").get());
});

test('a v42 or current-version store missing context_window_source gains the column on initSchema', () => {
  initSchema();
  const db = getDb();
  db.exec('ALTER TABLE browsing_sessions DROP COLUMN context_window_source');
  initSchema();
  assert.equal(
    db.prepare("SELECT type FROM pragma_table_info('browsing_sessions') WHERE name = 'context_window_source'").pluck().get(),
    'TEXT',
  );
  assert.equal(db.pragma('user_version', { simple: true }), DATA_SCHEMA_VERSION);

  db.exec('ALTER TABLE browsing_sessions DROP COLUMN context_window_source; PRAGMA user_version = 42;');
  initSchema();
  assert.equal(
    db.prepare("SELECT type FROM pragma_table_info('browsing_sessions') WHERE name = 'context_window_source'").pluck().get(),
    'TEXT',
  );
  assert.equal(db.pragma('user_version', { simple: true }), DATA_SCHEMA_VERSION);
});

test('pre-index databases support pending-cost reads on a separate read-only handle', () => {
  initSchema();
  const db = getDb();
  db.exec(`
    INSERT INTO events (session_id, agent_type, event_type, model, tokens_in)
      VALUES ('known', 'codex', 'llm_response', 'gpt-6-sol', 42),
             ('unknown', 'codex', 'llm_response', 'synthetic-unknown', 42);
    DROP INDEX idx_events_cost_pending;
    PRAGMA user_version = 30;
  `);
  const reader = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 0 });
  try {
    assert.equal(recalculateEventCosts(reader, { missingOnly: true, apply: false }).scanned, 2);
    assert.deepEqual(listRecentUnpricedModels('2020-01-01', reader).map(row => row.model), ['synthetic-unknown']);
    assert.equal(reader.pragma('user_version', { simple: true }), 30);
    assert.equal(reader.prepare('SELECT count(*) FROM events WHERE cost_usd IS NULL').pluck().get(), 2);
  } finally {
    reader.close();
  }
});
