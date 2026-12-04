import fs from 'node:fs';
import Database from 'better-sqlite3';
import { assertTestDbIsIsolated, openReadOnlyDb } from './connection.js';
import { acquireRuntimeOwnership } from '../runtime-ownership.js';
import { assertSchemaVersionSupported } from './schema-version.js';

interface MaintenanceOptions {
  dbPath: string;
  expectDigest?: string;
}

function assertLocalSidecars(dbPath: string): void {
  for (const suffix of ['-wal', '-shm']) {
    const path = dbPath + suffix;
    const info = fs.lstatSync(path, { throwIfNoEntry: false });
    if (info?.isSymbolicLink()) throw new Error(`SQLite sidecar is a symbolic link: ${path}`);
  }
}

function openMaintenanceWriter(dbPath: string): Database.Database {
  const before = fs.statSync(dbPath, { bigint: true });
  if (!before.isFile()) throw new Error(`Expected a regular SQLite database file: ${dbPath}`);
  assertLocalSidecars(dbPath);
  const db = new Database(dbPath, { fileMustExist: true, readonly: false, timeout: 30_000 });
  try {
    const after = fs.statSync(dbPath, { bigint: true });
    if (before.dev !== after.dev || before.ino !== after.ino || fs.realpathSync.native(db.name) !== dbPath) {
      throw new Error('Database file identity changed while opening for maintenance. Preview again.');
    }
    assertLocalSidecars(dbPath);
    assertSchemaVersionSupported(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function runDatabaseMaintenance<T extends { digest: string }>(
  options: MaintenanceOptions,
  inventory: (db: Database.Database, canonicalPath: string) => T,
  apply: (db: Database.Database, plan: T) => void,
): T & { applied: boolean } {
  const canonicalPath = fs.realpathSync.native(options.dbPath);
  assertTestDbIsIsolated(canonicalPath);
  const applied = options.expectDigest !== undefined;
  const ownership = applied ? acquireRuntimeOwnership(canonicalPath) : undefined;
  try {
    if (ownership && ownership.dbPath !== canonicalPath) {
      throw new Error('Database file identity changed while acquiring runtime ownership. Preview again.');
    }
    const db = applied ? openMaintenanceWriter(canonicalPath) : openReadOnlyDb(canonicalPath);
    try {
      const transaction = db.transaction(() => {
        const plan = inventory(db, canonicalPath);
        if (applied) {
          if (plan.digest !== options.expectDigest) throw new Error('Database maintenance inventory changed; preview again.');
          apply(db, plan);
        }
        return { ...plan, applied };
      });
      return applied ? transaction.immediate() : transaction();
    } finally {
      db.close();
    }
  } finally {
    ownership?.release();
  }
}
