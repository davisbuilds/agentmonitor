import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import test from 'node:test';
import Database from 'better-sqlite3';
import { main } from '../src/cli.js';
import { createValidatedDatabaseBackup } from '../src/db/backup.js';

class CaptureStream extends Writable {
  output = '';

  override _write(chunk: Buffer | string, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.output += chunk.toString();
    callback();
  }
}

async function runCli(args: string[]) {
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const result = await main(['/usr/local/bin/node', '/repo/dist/cli.js', ...args], { stdout, stderr });
  return { ...result, stdout: stdout.output, stderr: stderr.output };
}

interface Fixture {
  root: string;
  source: string;
  outputDir: string;
  output: string;
  writer: Database.Database;
}

function newFixture(name: string): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `agentmonitor-database-backup-${name}-`));
  const source = path.join(root, 'live.db');
  const outputDir = path.join(root, 'private-export');
  const output = path.join(outputDir, 'agentmonitor.db');
  fs.mkdirSync(outputDir, { mode: 0o700 });
  fs.chmodSync(outputDir, 0o700);

  const writer = new Database(source);
  writer.pragma('journal_mode = WAL');
  writer.exec(`
    CREATE TABLE backup_canary (
      id INTEGER PRIMARY KEY,
      value TEXT NOT NULL
    );
    INSERT INTO backup_canary (value) VALUES ('captured-before-backup');
  `);

  return { root, source, outputDir, output, writer };
}

function cleanupFixture(fixture: Fixture): void {
  fixture.writer.close();
  fs.rmSync(fixture.root, { recursive: true, force: true });
}

test('database backup creates a private validated copy while the source remains writable', async () => {
  const fixture = newFixture('success');
  try {
    const beforeCount = (fixture.writer.prepare('SELECT COUNT(*) AS count FROM backup_canary').get() as { count: number }).count;
    const backupRun = runCli([
      '--db-path',
      fixture.source,
      'database',
      'backup',
      '--output',
      fixture.output,
      '--json',
    ]);
    fixture.writer.prepare('INSERT INTO backup_canary (value) VALUES (?)').run('written-during-backup');
    const result = await backupRun;

    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stderr, '');
    const payload = JSON.parse(result.stdout) as {
      status: string;
      output: string;
      bytes: number;
      total_pages: number;
      journal_mode: string;
      integrity_check: string;
      foreign_key_violations: number;
      replaced: boolean;
    };
    assert.deepEqual(
      {
        status: payload.status,
        output: payload.output,
        journal_mode: payload.journal_mode,
        integrity_check: payload.integrity_check,
        foreign_key_violations: payload.foreign_key_violations,
        replaced: payload.replaced,
      },
      {
        status: 'ok',
        output: path.join(fs.realpathSync(fixture.outputDir), path.basename(fixture.output)),
        journal_mode: 'delete',
        integrity_check: 'ok',
        foreign_key_violations: 0,
        replaced: false,
      },
    );
    assert.ok(payload.bytes > 0);
    assert.ok(payload.total_pages > 0);
    assert.equal(fs.statSync(fixture.output).mode & 0o777, 0o600);
    assert.equal(fs.existsSync(`${fixture.output}-wal`), false);
    assert.equal(fs.existsSync(`${fixture.output}-shm`), false);

    const exported = new Database(fixture.output, { readonly: true, fileMustExist: true });
    try {
      assert.equal(exported.pragma('integrity_check', { simple: true }), 'ok');
      const exportedCount = (
        exported.prepare('SELECT COUNT(*) AS count FROM backup_canary').get() as { count: number }
      ).count;
      assert.ok(exportedCount === beforeCount || exportedCount === beforeCount + 1);
    } finally {
      exported.close();
    }
    assert.equal(fs.existsSync(`${fixture.output}-wal`), false);
    assert.equal(fs.existsSync(`${fixture.output}-shm`), false);

    assert.equal(
      (fixture.writer.prepare('SELECT COUNT(*) AS count FROM backup_canary').get() as { count: number }).count,
      beforeCount + 1,
    );
    fixture.writer.prepare('INSERT INTO backup_canary (value) VALUES (?)').run('written-after-backup');
    assert.equal(
      (fixture.writer.prepare('SELECT COUNT(*) AS count FROM backup_canary').get() as { count: number }).count,
      beforeCount + 2,
    );
  } finally {
    cleanupFixture(fixture);
  }
});

test('database backup copies one snapshot in a single pass while another connection keeps committing', async () => {
  const fixture = newFixture('concurrent-writes');
  const writeLimit = 500;
  let writes = 0;
  let copying = true;
  let writing: Promise<void> | undefined;
  try {
    fixture.writer.exec('CREATE TABLE padding (value BLOB NOT NULL)');
    const pad = fixture.writer.prepare('INSERT INTO padding (value) VALUES (randomblob(1000000))');
    for (let i = 0; i < 4; i += 1) pad.run();
    const insert = fixture.writer.prepare('INSERT INTO backup_canary (value) VALUES (?)');

    const backup = createValidatedDatabaseBackup({
      source: fixture.source,
      output: fixture.output,
      replace: false,
    }).finally(() => { copying = false; });
    writing = (async () => {
      while (copying && writes < writeLimit) {
        insert.run(`written-during-copy-${writes}`);
        writes += 1;
        await new Promise(resolve => setImmediate(resolve));
      }
    })();
    const result = await backup;
    await writing;

    assert.ok(result.total_pages > 900, 'the copy needs several steps, so commits land between them');
    assert.ok(writes > 5, 'the source accepted commits during the copy');
    const exported = new Database(fixture.output, { readonly: true, fileMustExist: true });
    try {
      assert.deepEqual(
        exported.prepare('SELECT value FROM backup_canary').pluck().all(),
        ['captured-before-backup'],
        'a copy that restarts on each commit also picks up the later rows',
      );
    } finally {
      exported.close();
    }
  } finally {
    copying = false;
    await writing;
    cleanupFixture(fixture);
  }
});

test('database backup refuses an existing export unless replacement is explicit and atomic', async () => {
  const fixture = newFixture('replace');
  const previous = new Database(fixture.output);
  try {
    previous.exec(`
      CREATE TABLE previous_export (value TEXT NOT NULL);
      INSERT INTO previous_export (value) VALUES ('keep-until-replaced');
    `);

    const refused = await runCli([
      '--db-path', fixture.source,
      'database', 'backup',
      '--output', fixture.output,
    ]);
    assert.equal(refused.exitCode, 2);
    assert.equal(refused.stdout, '');
    assert.match(refused.stderr, /already exists.*--replace/);
    assert.equal(
      (previous.prepare('SELECT value FROM previous_export').get() as { value: string }).value,
      'keep-until-replaced',
    );

    const replaced = await runCli([
      '--db-path', fixture.source,
      'database', 'backup',
      '--output', fixture.output,
      '--replace',
      '--json',
    ]);
    assert.equal(replaced.exitCode, 0, replaced.stderr);
    assert.equal((JSON.parse(replaced.stdout) as { replaced: boolean }).replaced, true);

    assert.equal(
      (previous.prepare('SELECT value FROM previous_export').get() as { value: string }).value,
      'keep-until-replaced',
    );
    const current = new Database(fixture.output, { readonly: true, fileMustExist: true });
    try {
      assert.equal(
        (current.prepare('SELECT value FROM backup_canary').get() as { value: string }).value,
        'captured-before-backup',
      );
      assert.equal(current.pragma('integrity_check', { simple: true }), 'ok');
    } finally {
      current.close();
    }
    assert.deepEqual(fs.readdirSync(fixture.outputDir), ['agentmonitor.db']);
  } finally {
    previous.close();
    cleanupFixture(fixture);
  }
});

test('database backup refuses an existing destination with the source file identity', async () => {
  const fixture = newFixture('source-identity');
  const alias = path.join(fixture.outputDir, 'source-hard-link.db');
  try {
    fs.linkSync(fixture.source, alias);
    const sourceBefore = fs.statSync(fixture.source);

    const result = await runCli([
      '--db-path', fixture.source,
      'database', 'backup',
      '--output', alias,
      '--replace',
    ]);

    assert.equal(result.exitCode, 2);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /source database or its sidecars/);
    assert.equal(fs.statSync(fixture.source).ino, sourceBefore.ino);
    assert.equal(fs.statSync(alias).ino, sourceBefore.ino);
    assert.equal(
      (fixture.writer.prepare('SELECT value FROM backup_canary').get() as { value: string }).value,
      'captured-before-backup',
    );
  } finally {
    cleanupFixture(fixture);
  }
});

test('database backup refuses a case-varied alias of the source on case-insensitive filesystems', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-database-backup-case-alias-'));
  const source = path.join(root, 'live.db');
  const caseVariedOutput = path.join(root, 'LIVE.DB');
  try {
    const database = new Database(source);
    database.exec(`
      CREATE TABLE backup_canary (value TEXT NOT NULL);
      INSERT INTO backup_canary (value) VALUES ('must-not-be-replaced');
    `);
    database.close();

    if (!fs.existsSync(caseVariedOutput) || fs.statSync(caseVariedOutput).ino !== fs.statSync(source).ino) {
      t.skip('requires a case-insensitive filesystem');
      return;
    }
    const sourceBefore = fs.statSync(source);

    const result = await runCli([
      '--db-path', source,
      'database', 'backup',
      '--output', caseVariedOutput,
      '--replace',
    ]);

    assert.equal(result.exitCode, 2);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /source database or its sidecars/);
    assert.equal(fs.statSync(source).ino, sourceBefore.ino);
    const unchanged = new Database(source, { readonly: true, fileMustExist: true });
    try {
      assert.equal(
        (unchanged.prepare('SELECT value FROM backup_canary').get() as { value: string }).value,
        'must-not-be-replaced',
      );
    } finally {
      unchanged.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('database backup rejects unsafe destinations without changing their targets', async () => {
  const fixture = newFixture('unsafe');
  try {
    const relative = await runCli([
      '--db-path', fixture.source,
      'database', 'backup',
      '--output', 'relative.db',
    ]);
    assert.equal(relative.exitCode, 2);
    assert.match(relative.stderr, /absolute/);

    const sourceTarget = await runCli([
      '--db-path', fixture.source,
      'database', 'backup',
      '--output', fixture.source,
      '--replace',
    ]);
    assert.equal(sourceTarget.exitCode, 2);
    assert.match(sourceTarget.stderr, /source database/);
    assert.equal(
      (fixture.writer.prepare('SELECT value FROM backup_canary').get() as { value: string }).value,
      'captured-before-backup',
    );

    const sidecarTarget = await runCli([
      '--db-path', fixture.source,
      'database', 'backup',
      '--output', `${fixture.source}-wal`,
      '--replace',
    ]);
    assert.equal(sidecarTarget.exitCode, 2);
    assert.match(sidecarTarget.stderr, /source database or its sidecars/);
    fixture.writer.prepare('INSERT INTO backup_canary (value) VALUES (?)').run('source-still-writable');

    const broadDir = path.join(fixture.root, 'broad-output');
    fs.mkdirSync(broadDir, { mode: 0o755 });
    fs.chmodSync(broadDir, 0o755);
    const broad = await runCli([
      '--db-path', fixture.source,
      'database', 'backup',
      '--output', path.join(broadDir, 'agentmonitor.db'),
    ]);
    assert.equal(broad.exitCode, 2);
    assert.match(broad.stderr, /parent directory.*private/);
    assert.deepEqual(fs.readdirSync(broadDir), []);

    const sentinel = path.join(fixture.root, 'sentinel.txt');
    const symlink = path.join(fixture.outputDir, 'agentmonitor.db');
    fs.writeFileSync(sentinel, 'do-not-replace');
    fs.symlinkSync(sentinel, symlink);
    const linked = await runCli([
      '--db-path', fixture.source,
      'database', 'backup',
      '--output', symlink,
      '--replace',
    ]);
    assert.equal(linked.exitCode, 2);
    assert.match(linked.stderr, /symbolic link/);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'do-not-replace');
    assert.equal(fs.lstatSync(symlink).isSymbolicLink(), true);
  } finally {
    cleanupFixture(fixture);
  }
});
