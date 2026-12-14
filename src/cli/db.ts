import { statSync } from 'node:fs';
import { resolveDbPath } from '../db-path.js';
import { notFound } from './errors.js';

export function requireExistingStore(dbPath = resolveDbPath()): string {
  if (dbPath === ':memory:' || statSync(dbPath, { throwIfNoEntry: false })) return dbPath;
  throw notFound(`Database not found: ${dbPath}`);
}

/**
 * Open the local database for a CLI read after global --db-path handling has
 * run. Keep these imports dynamic: config snapshots process.env on import.
 */
export async function initReadDb(): Promise<{ closeDb: () => void }> {
  const configuredPath = process.env.AGENTMONITOR_DB_PATH?.trim();
  if (configuredPath) requireExistingStore(configuredPath);
  const { ensureSchemaForRead } = await import('../db/schema.js');
  const { closeDb, getDb } = await import('../db/connection.js');
  ensureSchemaForRead(getDb({ fileMustExist: Boolean(configuredPath) }));
  return { closeDb };
}

export async function initReadOnlyDb() {
  const dbPath = requireExistingStore();
  const { openReadOnlyDb } = await import('../db/connection.js');
  const db = openReadOnlyDb(dbPath);
  return { db, closeDb: () => db.close() };
}

export async function initWriteDb({ create = true } = {}) {
  const fileMustExist = !create && requireExistingStore() !== ':memory:';
  const { closeDb, getDb } = await import('../db/connection.js');
  const { initSchema } = await import('../db/schema.js');
  try {
    const db = getDb({ fileMustExist });
    initSchema(db);
    return { db, closeDb };
  } catch (error) {
    closeDb();
    throw error;
  }
}
