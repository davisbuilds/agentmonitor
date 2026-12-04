import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after, beforeEach } from 'node:test';
import Database from 'better-sqlite3';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-schema-guard-'));
const dbPath = path.join(tempDir, 'agentmonitor.db');
process.env.AGENTMONITOR_DB_PATH = dbPath;
process.env.AGENTMONITOR_PORT = String(await new Promise<number>((resolve, reject) => {
  const probe = net.createServer().once('error', reject).listen(0, '127.0.0.1', () => {
    const { port } = probe.address() as net.AddressInfo;
    probe.close(() => resolve(port));
  });
}));

const { DATA_SCHEMA_VERSION, DatabaseSchemaTooNewError } = await import('../src/db/schema-version.js');
const { initSchema, ensureSchemaForRead } = await import('../src/db/schema.js');
const { getDb, closeDb, openReadOnlyDb } = await import('../src/db/connection.js');
const { runDatabaseMaintenance } = await import('../src/db/database-maintenance.js');
const { compactDatabase } = await import('../src/db/compact.js');
const { pruneGitCache } = await import('../src/db/prune-git-cache.js');
const { startAgentMonitorRuntime } = await import('../src/runtime.js');

const cliEntrypoint = process.env.AGENTMONITOR_TEST_CLI_ENTRYPOINT?.trim() || 'src/cli.ts';
const newer = DATA_SCHEMA_VERSION + 1;

after(() => {
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function writeStore(version: number): void {
  closeDb();
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(dbPath + suffix, { force: true });
  initSchema(getDb());
  getDb().prepare("INSERT INTO sessions (id, agent_id, agent_type, status) VALUES ('kept', 'agent', 'codex', 'ended')").run();
  getDb().pragma(`user_version = ${version}`);
  getDb().pragma('wal_checkpoint(TRUNCATE)');
  closeDb();
}

function storeState() {
  const files = ['', '-wal'].map(suffix => dbPath + suffix)
    .filter(file => (fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) > 0);
  const digest = createHash('sha256');
  for (const file of files) digest.update(fs.readFileSync(file));
  return { files: files.map(file => path.basename(file)), digest: digest.digest('hex') };
}

function assertRefused(action: () => unknown): void {
  const before = storeState();
  assert.throws(action, (error: unknown) => {
    assert.ok(error instanceof DatabaseSchemaTooNewError, String(error));
    assert.match(error.message, new RegExp(`${newer}.*${DATA_SCHEMA_VERSION}`));
    return true;
  });
  closeDb();
  assert.deepEqual(storeState(), before, 'a refused open writes nothing');
}

async function assertRefusedAsync(action: () => Promise<unknown>): Promise<void> {
  const before = storeState();
  await assert.rejects(action, (error: unknown) => {
    assert.ok(error instanceof DatabaseSchemaTooNewError, String(error));
    return true;
  });
  closeDb();
  assert.deepEqual(storeState(), before, 'a refused open writes nothing');
}

function runCli(args: string[]) {
  const loader = cliEntrypoint.endsWith('.ts') ? ['--import', 'tsx'] : [];
  return spawnSync(process.execPath, [...loader, cliEntrypoint, '--db-path', dbPath, ...args], {
    env: { ...process.env, AGENTMONITOR_GIT_EXCLUDE_DIRS: path.join(tempDir, 'excluded') },
    encoding: 'utf8',
    timeout: 20_000,
  });
}

beforeEach(() => writeStore(newer));

test('the current schema version still opens everywhere', () => {
  writeStore(DATA_SCHEMA_VERSION);
  initSchema(getDb());
  ensureSchemaForRead(getDb());
  closeDb();
  const reader = openReadOnlyDb(dbPath);
  try {
    assert.equal(reader.prepare("SELECT id FROM sessions WHERE id = 'kept'").pluck().get(), 'kept');
  } finally { reader.close(); }
});

test('schema initialization and the read fast path refuse a newer store', () => {
  const withHandle = (use: (db: Database.Database) => void) => () => {
    const handle = new Database(dbPath, { fileMustExist: true });
    try { use(handle); } finally { handle.close(); }
  };
  assertRefused(withHandle(handle => initSchema(handle)));
  assertRefused(withHandle(handle => ensureSchemaForRead(handle)));
  assertRefused(() => getDb());
});

test('read-only openers refuse a newer store', () => {
  assertRefused(() => openReadOnlyDb(dbPath));
  assertRefused(() => getDb({ readonly: true }));
});

test('maintenance openers refuse a newer store in preview and apply', async () => {
  const inventory = () => ({ digest: 'none' });
  const apply = () => assert.fail('apply must not run');
  assertRefused(() => runDatabaseMaintenance({ dbPath }, inventory, apply));
  assertRefused(() => runDatabaseMaintenance({ dbPath, expectDigest: 'none' }, inventory, apply));
  assertRefused(() => pruneGitCache({ dbPath, excludedDirs: [] }));
  assertRefused(() => pruneGitCache({ dbPath, excludedDirs: [], expectDigest: 'none' }));
  const backup = path.join(tempDir, 'backups', 'rollback.db');
  await assertRefusedAsync(() => compactDatabase({ source: dbPath, backup }));
  assert.equal(fs.existsSync(backup), false, 'compact refuses before taking its backup');
});

test('server startup refuses a newer store', async () => {
  await assertRefusedAsync(() => startAgentMonitorRuntime({ noWatch: true, noImport: true, noQuotaPolling: true }));
});

test('CLI reads and maintenance commands report the mismatch and exit as unavailable', () => {
  const maintenance = [
    ['database', 'prune-codex-fragments', '--json'],
    ['database', 'prune-git-cache', '--json'],
    ['database', 'prune-live-bloat', '--json'],
    ['database', 'scrub-otel-metadata', '--json'],
    ['database', 'compact', '--backup', path.join(tempDir, 'compact-backup.db'), '--json'],
  ];
  for (const args of [['usage', 'overview', '--json'], ['database', 'storage', '--json'], ...maintenance]) {
    const before = storeState();
    const result = runCli(args);
    assert.equal(result.status, 3, `${args.join(' ')}: ${result.stderr}`);
    assert.match(result.stderr, new RegExp(`^error: Database schema version ${newer} is newer`, 'm'));
    assert.deepEqual(storeState(), before, `${args.join(' ')} writes nothing`);
  }
});

test('a newer store can still be backed up', () => {
  const output = path.join(tempDir, 'copy.db');
  const result = runCli(['database', 'backup', '--output', output, '--json']);
  assert.equal(result.status, 0, result.stderr);
  const copy = new Database(output, { readonly: true });
  try {
    assert.equal(copy.pragma('user_version', { simple: true }), newer);
  } finally { copy.close(); }
  fs.rmSync(output, { force: true });
});
