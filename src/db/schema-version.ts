import type Database from 'better-sqlite3';

export const DATA_SCHEMA_VERSION = 34;

export class DatabaseSchemaTooNewError extends Error {
  constructor(readonly found: number, readonly supported: number) {
    super(
      `Database schema version ${found} is newer than this build supports (${supported}). `
      + 'Install the newer AgentMonitor build that wrote it; this build will not read or write the store.',
    );
    this.name = 'DatabaseSchemaTooNewError';
  }
}

export function assertSchemaVersionSupported(db: Database.Database): void {
  const found = Number(db.pragma('user_version', { simple: true })) || 0;
  if (found > DATA_SCHEMA_VERSION) throw new DatabaseSchemaTooNewError(found, DATA_SCHEMA_VERSION);
}
