import type Database from 'better-sqlite3';

export const DATA_SCHEMA_VERSION = 36;
export const READ_COMPATIBLE_SCHEMA_VERSION = 34;
export const REFERENCE_ROWS_SCHEMA_VERSION = 35;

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

export class ReferenceConversionPendingError extends Error {
  constructor(readonly ownerPid: number) {
    super(
      `This store's live items are waiting to be converted to reference rows, and AgentMonitor runtime PID ${ownerPid} owns it. `
      + 'Restart that runtime with this build (amon service restart) so it converts the store, then run this command again.',
    );
    this.name = 'ReferenceConversionPendingError';
  }
}
