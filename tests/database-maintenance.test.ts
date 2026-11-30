import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, mock } from 'node:test';
import Database from 'better-sqlite3';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-maintenance-boundary-'));
process.env.AGENTMONITOR_DB_PATH = path.join(temp, 'install-test-fixture.db');

const { acquireRuntimeOwnership, RuntimeOwnershipError } = await import('../src/runtime-ownership.js');
const { runDatabaseMaintenance } = await import('../src/db/database-maintenance.js');

after(() => fs.rmSync(temp, { recursive: true, force: true }));

function createFixture(label: string): string {
  const dir = fs.mkdtempSync(path.join(temp, label));
  const filename = path.join(dir, 'fixture.db');
  const db = new Database(filename);
  try {
    db.exec('CREATE TABLE sample(id INTEGER PRIMARY KEY, value TEXT); INSERT INTO sample VALUES (1, \'keep\')');
  } finally {
    db.close();
  }
  return fs.realpathSync.native(filename);
}

function valueIn(db: Database.Database): string {
  return db.prepare('SELECT value FROM sample WHERE id = 1').pluck().get() as string;
}

function valueAt(filename: string): string {
  const db = new Database(filename, { readonly: true, fileMustExist: true });
  try {
    return valueIn(db);
  } finally {
    db.close();
  }
}

function inventory(db: Database.Database, filename: string) {
  const value = valueIn(db);
  const digest = createHash('sha256').update(JSON.stringify([filename, value])).digest('hex');
  return { digest, value };
}

function apply(db: Database.Database): void {
  assert.equal(db.inTransaction, true);
  db.prepare("UPDATE sample SET value = 'changed' WHERE id = 1").run();
}

test('preview uses a query-only handle beside a writer and apply holds runtime ownership', () => {
  const dbPath = createFixture('allowed-');
  const writer = new Database(dbPath, { fileMustExist: true });
  writer.pragma('journal_mode = WAL');
  const owner = acquireRuntimeOwnership(dbPath);
  try {
    writer.exec('BEGIN IMMEDIATE');
    const preview = runDatabaseMaintenance({ dbPath }, (db, filename) => {
      assert.equal(db.readonly, true);
      assert.equal(db.pragma('query_only', { simple: true }), 1);
      return inventory(db, filename);
    }, apply);
    assert.equal(preview.applied, false);
    assert.equal(preview.value, 'keep');
    const options = { dbPath, expectDigest: preview.digest };
    assert.throws(() => runDatabaseMaintenance(options, inventory, apply), RuntimeOwnershipError);
    writer.exec('ROLLBACK');
    owner.release();

    const receipt = runDatabaseMaintenance(options, inventory, db => {
      assert.throws(() => acquireRuntimeOwnership(dbPath), RuntimeOwnershipError);
      apply(db);
    });
    assert.equal(receipt.applied, true);
    assert.equal(valueIn(writer), 'changed');
    assert.equal(fs.existsSync(owner.lockPath), false);
  } finally {
    owner.release();
    writer.close();
  }
});

test('stale digest and mid-transaction failure leave the row and lock unchanged', () => {
  const dbPath = createFixture('rollback-');
  const preview = runDatabaseMaintenance({ dbPath }, inventory, apply);
  assert.throws(() => runDatabaseMaintenance({ dbPath, expectDigest: 'a'.repeat(64) }, inventory, apply), /preview again/i);
  assert.throws(() => runDatabaseMaintenance({ dbPath, expectDigest: preview.digest }, inventory, db => {
    apply(db);
    throw new Error('injected apply fault');
  }), /injected apply fault/);
  assert.equal(valueAt(dbPath), 'keep');
  assert.equal(fs.existsSync(`${dbPath}.runtime.lock`), false);
});

test('an inode change after opening refuses apply before inventory or writes', () => {
  const dbPath = createFixture('identity-');
  const replacement = createFixture('other-');
  const preview = runDatabaseMaintenance({ dbPath }, inventory, apply);
  const actual = fs.statSync;
  let stats = 0;
  let inventoried = false;
  const displaced = `${dbPath}.displaced`;
  const probe = mock.method(fs, 'statSync', (filename: string, options: { bigint: true }) => {
    if (filename === dbPath && ++stats === 2) {
      fs.renameSync(dbPath, displaced);
      fs.renameSync(replacement, dbPath);
    }
    return actual(filename, options);
  });
  try {
    assert.throws(() => runDatabaseMaintenance({ dbPath, expectDigest: preview.digest }, (db, filename) => {
      inventoried = true;
      return inventory(db, filename);
    }, apply), /database file identity changed/i);
  } finally {
    probe.mock.restore();
  }
  assert.equal(inventoried, false);
  assert.equal(valueAt(dbPath), 'keep');
  assert.equal(valueAt(displaced), 'keep');
  assert.equal(fs.existsSync(`${dbPath}.runtime.lock`), false);
});

test('a linked SQLite sidecar refuses apply and preserves the target', () => {
  const dbPath = createFixture('sidecar-');
  const sibling = createFixture('sentinel-');
  const original = fs.readFileSync(sibling);
  const preview = runDatabaseMaintenance({ dbPath }, inventory, apply);
  for (const suffix of ['-wal', '-shm']) {
    const sidecar = dbPath + suffix;
    fs.symlinkSync(sibling, sidecar, 'file');
    try {
      assert.throws(() => runDatabaseMaintenance({ dbPath, expectDigest: preview.digest }, inventory, apply), /SQLite sidecar.*symbolic link/i);
    } finally {
      fs.unlinkSync(sidecar);
    }
    assert.deepEqual(fs.readFileSync(sibling), original);
    assert.equal(valueAt(dbPath), 'keep');
    assert.equal(fs.existsSync(`${dbPath}.runtime.lock`), false);
  }
});
