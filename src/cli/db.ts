import { statSync } from 'node:fs';
import { resolveDbPath } from '../db-path.js';
import { notFound } from './errors.js';
import type { HarnessRootOverrides } from '../harnesses/types.js';

/**
 * Open the local database for a CLI read after global --db-path handling has
 * run. Keep these imports dynamic: config snapshots process.env on import.
 */
export async function initReadDb({ requireConfiguredStore = false } = {}): Promise<{ closeDb: () => void }> {
  const { ensureSchemaForRead } = await import('../db/schema.js');
  const { closeDb, getDb } = await import('../db/connection.js');
  const configuredPath = requireConfiguredStore && process.env.AGENTMONITOR_DB_PATH?.trim();
  if (configuredPath && configuredPath !== ':memory:' && !statSync(configuredPath, { throwIfNoEntry: false })) {
    throw notFound(`Database not found: ${configuredPath}`);
  }
  ensureSchemaForRead(getDb({ fileMustExist: Boolean(configuredPath) }));
  return { closeDb };
}

export async function initReadOnlyDb() {
  const { openReadOnlyDb } = await import('../db/connection.js');
  const db = openReadOnlyDb(resolveDbPath());
  return { db, closeDb: () => db.close() };
}

export async function initWriteDb(roots: HarnessRootOverrides = {}) {
  const { closeDb, getDb } = await import('../db/connection.js');
  const { initSchema } = await import('../db/schema.js');
  const { createConfig } = await import('../config.js');
  const { keepUnfinishedParserUpgradeRollback } = await import('../watcher/rollback-keeper.js');
  try {
    const db = getDb();
    const runtimeConfig = createConfig();
    initSchema(db, {
      keepRollbackCopy: keepUnfinishedParserUpgradeRollback({
        ...roots,
        excludePatterns: runtimeConfig.sync.excludePatterns,
        runtimeConfig,
      }),
    });
    return { db, closeDb };
  } catch (error) {
    closeDb();
    throw error;
  }
}
