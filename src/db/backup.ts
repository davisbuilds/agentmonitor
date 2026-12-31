import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

export class DatabaseBackupPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DatabaseBackupPolicyError';
  }
}

export interface DatabaseBackupResult {
  status: 'ok';
  output: string;
  bytes: number;
  total_pages: number;
  journal_mode: 'delete';
  integrity_check: 'ok';
  foreign_key_violations: number;
  replaced: boolean;
}

interface DatabaseBackupOptions {
  source: string;
  output: string;
  replace: boolean;
}

function policyFailure(message: string): never {
  throw new DatabaseBackupPolicyError(message);
}

function assertPrivateOwnedDirectory(directory: string): string {
  let info: fs.Stats;
  try {
    info = fs.lstatSync(directory);
  } catch {
    policyFailure('Backup output parent directory does not exist.');
  }
  if (info.isSymbolicLink()) policyFailure('Backup output parent directory must not be a symbolic link.');
  if (!info.isDirectory()) policyFailure('Backup output parent must be a directory.');
  if ((info.mode & 0o077) !== 0) policyFailure('Backup output parent directory must be private (mode 0700 or stricter).');
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) {
    policyFailure('Backup output parent directory must be owned by the current user.');
  }
  return fs.realpathSync(directory);
}

function inspectExistingOutput(output: string, replace: boolean): boolean {
  let info: fs.Stats;
  try {
    info = fs.lstatSync(output);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  if (info.isSymbolicLink()) policyFailure('Backup output must not be a symbolic link.');
  if (!info.isFile()) policyFailure('Backup output must be a regular file.');
  if (!replace) policyFailure('Backup output already exists; pass --replace to publish a new copy atomically.');
  return true;
}

function assertNoSidecars(output: string): void {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (fs.existsSync(`${output}${suffix}`)) {
      policyFailure('Backup output has an adjacent SQLite sidecar; close and review it before replacement.');
    }
  }
}

function resolveSource(source: string): string {
  const absolute = path.resolve(source);
  let info: fs.Stats;
  try {
    info = fs.statSync(absolute);
  } catch {
    throw new Error('Source database is unavailable.');
  }
  if (!info.isFile()) throw new Error('Source database is not a regular file.');
  return fs.realpathSync(absolute);
}

function assertDistinctFileIdentity(output: string, protectedPaths: string[]): void {
  let outputInfo: fs.Stats;
  try {
    outputInfo = fs.lstatSync(output);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (outputInfo.isSymbolicLink()) return;

  for (const protectedPath of protectedPaths) {
    let protectedInfo: fs.Stats;
    try {
      protectedInfo = fs.statSync(protectedPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    if (outputInfo.dev === protectedInfo.dev && outputInfo.ino === protectedInfo.ino) {
      policyFailure('Backup output must not overlap the source database or its sidecars.');
    }
  }
}

function resolveOutput(source: string, requested: string): string {
  if (!path.isAbsolute(requested)) policyFailure('Backup output path must be absolute.');
  const parent = assertPrivateOwnedDirectory(path.dirname(requested));
  const output = path.join(parent, path.basename(requested));
  const protectedPaths = [
    source,
    `${source}-wal`,
    `${source}-shm`,
    `${source}-journal`,
    `${source}.runtime.lock`,
  ];
  if (protectedPaths.includes(output)) {
    policyFailure('Backup output must not overlap the source database or its sidecars.');
  }
  assertDistinctFileIdentity(output, protectedPaths);
  return output;
}

export function assertBackupIntegrity(backup: Database.Database): void {
  const integrity = backup.pragma('integrity_check', { simple: true });
  if (integrity !== 'ok') throw new Error('Exported database failed PRAGMA integrity_check.');
  const foreignKeyViolations = (backup.pragma('foreign_key_check') as unknown[]).length;
  if (foreignKeyViolations > 0) throw new Error('Exported database failed PRAGMA foreign_key_check.');
}

function validateClosedBackup(
  filename: string,
): Pick<DatabaseBackupResult, 'journal_mode' | 'integrity_check' | 'foreign_key_violations'> {
  const backup = new Database(filename, { fileMustExist: true });
  try {
    const journalMode = backup.pragma('journal_mode = DELETE', { simple: true });
    if (journalMode !== 'delete') throw new Error('Exported database could not enter closed journal mode.');
    assertBackupIntegrity(backup);
    return {
      journal_mode: 'delete',
      integrity_check: 'ok',
      foreign_key_violations: 0,
    };
  } finally {
    backup.close();
  }
}

export async function copyDatabase(source: Database.Database, destination: string): Promise<Database.BackupMetadata> {
  // WHY: SQLite restarts an online backup when another connection commits between its steps, so a
  // busy store can be recopied indefinitely. An open read transaction holds one snapshot for every
  // step.
  source.exec('BEGIN');
  try {
    source.prepare('SELECT COUNT(*) FROM sqlite_schema').get();
    return await source.backup(destination);
  } finally {
    if (source.inTransaction) source.exec('ROLLBACK');
  }
}

export async function createValidatedDatabaseBackup(options: DatabaseBackupOptions): Promise<DatabaseBackupResult> {
  const source = resolveSource(options.source);
  const output = resolveOutput(source, options.output);
  const replaced = inspectExistingOutput(output, options.replace);
  assertNoSidecars(output);

  const tempDirectory = fs.mkdtempSync(path.join(path.dirname(output), `.${path.basename(output)}.backup-`));
  fs.chmodSync(tempDirectory, 0o700);
  const tempOutput = path.join(tempDirectory, path.basename(output));
  const descriptor = fs.openSync(tempOutput, 'wx', 0o600);
  fs.closeSync(descriptor);

  try {
    const sourceDb = new Database(source, { readonly: true, fileMustExist: true });
    let metadata: Database.BackupMetadata;
    try {
      metadata = await copyDatabase(sourceDb, tempOutput);
    } finally {
      sourceDb.close();
    }

    fs.chmodSync(tempOutput, 0o600);
    const validation = validateClosedBackup(tempOutput);
    assertNoSidecars(tempOutput);
    if (options.replace) {
      fs.renameSync(tempOutput, output);
    } else {
      fs.linkSync(tempOutput, output);
      fs.unlinkSync(tempOutput);
    }
    fs.chmodSync(output, 0o600);

    return {
      status: 'ok',
      output,
      bytes: fs.statSync(output).size,
      total_pages: metadata.totalPages,
      ...validation,
      replaced,
    };
  } finally {
    fs.rmSync(tempDirectory, { recursive: true, force: true });
  }
}

function createValidatedDatabaseBackupSync(
  sourceDb: Database.Database,
  options: { output: string; replace: boolean },
): DatabaseBackupResult {
  const source = resolveSource(sourceDb.name);
  const output = resolveOutput(source, options.output);
  const replaced = inspectExistingOutput(output, options.replace);
  assertNoSidecars(output);

  const tempDirectory = fs.mkdtempSync(path.join(path.dirname(output), `.${path.basename(output)}.backup-`));
  fs.chmodSync(tempDirectory, 0o700);
  const tempOutput = path.join(tempDirectory, path.basename(output));

  try {
    sourceDb.prepare('VACUUM INTO ?').run(tempOutput);
    fs.chmodSync(tempOutput, 0o600);
    const validation = validateClosedBackup(tempOutput);
    assertNoSidecars(tempOutput);
    const backupConn = new Database(tempOutput, { readonly: true, fileMustExist: true });
    let totalPages: number;
    try {
      totalPages = Number(backupConn.pragma('page_count', { simple: true }));
    } finally {
      backupConn.close();
    }
    if (options.replace) {
      fs.renameSync(tempOutput, output);
    } else {
      fs.linkSync(tempOutput, output);
      fs.unlinkSync(tempOutput);
    }
    fs.chmodSync(output, 0o600);

    return {
      status: 'ok',
      output,
      bytes: fs.statSync(output).size,
      total_pages: totalPages,
      ...validation,
      replaced,
    };
  } finally {
    fs.rmSync(tempDirectory, { recursive: true, force: true });
  }
}

export function rollbackCopyPath(sourceDb: Database.Database): string {
  return path.join(path.dirname(fs.realpathSync(sourceDb.name)), 'backups', 'rollback.db');
}

function assertClosedRollbackFormat(output: string): void {
  const descriptor = fs.openSync(output, 'r');
  try {
    // WHY: Even a read-only SQLite connection can create WAL sidecars. Check the file's
    // read and write format bytes before opening it.
    const format = Buffer.alloc(2);
    if (fs.readSync(descriptor, format, 0, format.length, 18) !== format.length || format[0] !== 1 || format[1] !== 1) {
      policyFailure('Expected a closed SQLite rollback copy in DELETE journal mode.');
    }
  } finally {
    fs.closeSync(descriptor);
  }
}

export function inspectRollbackCopy<T>(
  sourceDb: Database.Database,
  inspect: (copy: Database.Database) => T,
): T | undefined {
  const candidate = rollbackCopyPath(sourceDb);
  if (!fs.existsSync(candidate)) return undefined;
  try {
    const output = resolveOutput(resolveSource(sourceDb.name), candidate);
    if (!inspectExistingOutput(output, true)) return undefined;
    assertNoSidecars(output);
    assertClosedRollbackFormat(output);
    const copy = new Database(output, { readonly: true, fileMustExist: true, timeout: 0 });
    try {
      return inspect(copy);
    } finally {
      copy.close();
    }
  } catch (error) {
    throw new Error(
      `Cannot verify the existing rollback copy at ${candidate}. Preserve it and review it before retrying the upgrade. ${String(error)}`,
      { cause: error },
    );
  }
}

export function writeRollbackCopy(sourceDb: Database.Database): DatabaseBackupResult {
  const output = rollbackCopyPath(sourceDb);
  if (!fs.existsSync(path.dirname(output))) fs.mkdirSync(path.dirname(output), { mode: 0o700 });
  return createValidatedDatabaseBackupSync(sourceDb, { output, replace: true });
}
