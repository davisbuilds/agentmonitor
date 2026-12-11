import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import { config } from '../config.js';
import { resolveDbPath } from '../db-path.js';
import { assertSchemaVersionSupported } from './schema-version.js';

let db: Database.Database | undefined;
let readOnlyProcess = false;
const READER_CACHE_KIB = 32_000;

/** Make this thread's getDb() a query-only reader, as the analytics read workers need. */
export function useReadOnlyDatabase(): void {
  readOnlyProcess = true;
}
const SQLITE_BUSY_TIMEOUT_MS = 30_000;
const WAL_SIZE_LIMIT_BYTES = 64 * 1024 * 1024;

/**
 * Under the test runner, refuse to open the install database.
 *
 * Tests point AGENTMONITOR_DB_PATH at a temp file, but config.ts snapshots the
 * environment when it is imported. A test that pulls it in too early — or that
 * forgets the variable entirely — silently falls back to the install default and
 * reads and writes the developer's real data while still reporting green. That
 * has already happened once. There is no case where a test should open the real
 * database, so make it an immediate, legible failure rather than a quiet one.
 */
export function assertTestDbIsIsolated(dbPath: string, env: NodeJS.ProcessEnv = process.env): void {
  if (!env.NODE_TEST_CONTEXT) return;
  if (path.resolve(dbPath) !== path.resolve(resolveDbPath({}))) return;

  throw new Error(
    `Refusing to open the install database from a test: ${dbPath}\n`
    + 'Set AGENTMONITOR_DB_PATH to a temp file before importing any module that reads config.',
  );
}

export function openReadOnlyDb(dbPath = config.dbPath): Database.Database {
  assertTestDbIsIsolated(dbPath);
  const reader = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: SQLITE_BUSY_TIMEOUT_MS });
  try {
    reader.pragma('query_only = ON');
    assertSchemaVersionSupported(reader);
    return reader;
  } catch (error) {
    reader.close();
    throw error;
  }
}

export function getDb({ fileMustExist = false, readonly = false } = {}): Database.Database {
  if (readOnlyProcess) {
    if (!db) {
      db = openReadOnlyDb();
      db.pragma(`cache_size = -${READER_CACHE_KIB}`);
    }
    return db;
  }
  if (db && db.readonly !== readonly) {
    throw new Error('Database singleton is already open in a different read-only/write mode');
  }
  if (readonly) {
    db ??= openReadOnlyDb();
    return db;
  }
  if (!db) {
    assertTestDbIsIsolated(config.dbPath);
    const dbDir = path.dirname(config.dbPath);
    if (!fileMustExist && !fs.existsSync(dbDir)) {
      fs.mkdirSync(dbDir, { recursive: true });
    }

    const writer = new Database(config.dbPath, { timeout: SQLITE_BUSY_TIMEOUT_MS, fileMustExist });
    try {
      // WHY: A short-lived CLI can encounter an existing writer even while setting pragmas; install
      // the busy handler first.
      writer.pragma(`busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
      assertSchemaVersionSupported(writer);
    } catch (error) {
      writer.close();
      throw error;
    }
    db = writer;
    const journalMode = db.pragma('journal_mode', { simple: true });
    if (journalMode !== 'wal') db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('foreign_keys = ON');
    db.pragma('cache_size = -64000');
    // WHY: SQLite retains a reset WAL at its high-water mark unless a size limit is set.
    db.pragma(`journal_size_limit = ${WAL_SIZE_LIMIT_BYTES}`);
  }
  return db;
}

export function closeDb(): void {
  if (db) {
    db.close();
    db = undefined;
  }
}
