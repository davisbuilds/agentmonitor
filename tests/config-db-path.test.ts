import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, describe } from 'node:test';
import { pathToFileURL } from 'node:url';

import { createConfig } from '../src/config.js';
import { findPackageRoot } from '../src/cli/package.js';
import { assertTestDbIsIsolated } from '../src/db/connection.js';
import { defaultDbPath, resolveDbPath } from '../src/db-path.js';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-db-path-'));
after(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('config: default database path', () => {
  test('does not depend on the working directory', () => {
    const fromRepo = createConfig({}, '/Users/dev/agentmonitor');
    const fromElsewhere = createConfig({}, '/Users/dev');
    const fromRoot = createConfig({}, '/');

    assert.equal(fromRepo.dbPath, fromElsewhere.dbPath);
    assert.equal(fromRepo.dbPath, fromRoot.dbPath);
  });

  test('resolves to an absolute path inside a git checkout or worktree', () => {
    const { dbPath } = createConfig({}, '/somewhere/else');
    assert.ok(path.isAbsolute(dbPath), `expected an absolute path, got ${dbPath}`);
    assert.equal(path.basename(dbPath), 'agentmonitor.db');
    assert.equal(path.basename(path.dirname(dbPath)), 'data');

    const worktreeRoot = path.join(tempDir, 'wt');
    fs.mkdirSync(worktreeRoot, { recursive: true });
    fs.writeFileSync(path.join(worktreeRoot, '.git'), 'gitdir: /tmp/example\n');
    assert.equal(defaultDbPath(worktreeRoot, {}), path.join(worktreeRoot, 'data', 'agentmonitor.db'));
  });

  test('preserves an existing install-local database even without .git', () => {
    const legacyInstall = path.join(tempDir, 'legacy-install');
    fs.mkdirSync(path.join(legacyInstall, 'data'), { recursive: true });
    const legacyDb = path.join(legacyInstall, 'data', 'agentmonitor.db');
    fs.writeFileSync(legacyDb, '');
    assert.equal(defaultDbPath(legacyInstall, { HOME: path.join(tempDir, 'home') }), legacyDb);
  });

  test('defaults packaged non-git installs to user state directory instead of node_modules', () => {
    const packagedRoot = path.join(tempDir, 'prefix', 'lib', 'node_modules', '@davisbuilds', 'agentmonitor');
    fs.mkdirSync(packagedRoot, { recursive: true });
    const xdgState = path.join(tempDir, 'xdg-state');
    const fakeHome = path.join(tempDir, 'fake-home');

    assert.equal(
      defaultDbPath(packagedRoot, { XDG_STATE_HOME: xdgState, HOME: fakeHome }),
      path.join(xdgState, 'agentmonitor', 'agentmonitor.db'),
    );
    assert.equal(
      defaultDbPath(packagedRoot, { HOME: fakeHome }),
      path.join(fakeHome, '.local', 'state', 'agentmonitor', 'agentmonitor.db'),
    );
    assert.equal(
      resolveDbPath({ XDG_STATE_HOME: xdgState }, packagedRoot),
      path.join(xdgState, 'agentmonitor', 'agentmonitor.db'),
    );
    assert.equal(
      defaultDbPath(packagedRoot, { XDG_STATE_HOME: 'relative/state', HOME: fakeHome }),
      path.join(fakeHome, '.local', 'state', 'agentmonitor', 'agentmonitor.db'),
    );
  });

  test('an explicit AGENTMONITOR_DB_PATH still wins', () => {
    const { dbPath } = createConfig({ AGENTMONITOR_DB_PATH: '/tmp/custom.db' }, '/anywhere');
    assert.equal(dbPath, '/tmp/custom.db');
  });

  // WHY: A status command launched outside the repo must resolve the same database as the service or
  // it can contradict a healthy server.
  test('the server and `amon status` resolve the same default', () => {
    assert.equal(resolveDbPath({}), createConfig({}, '/anywhere').dbPath);
  });

  test('the server and `amon status` agree on an explicit path', () => {
    const env = { AGENTMONITOR_DB_PATH: '/tmp/custom.db' };
    assert.equal(resolveDbPath(env), createConfig(env, '/anywhere').dbPath);
  });

  test('hookSpoolDir stays aligned with hook writers even when XDG_STATE_HOME is set', () => {
    const xdgState = path.join(tempDir, 'spool-xdg');
    const cfg = createConfig({ XDG_STATE_HOME: xdgState }, '/anywhere');
    assert.equal(cfg.hookSpoolDir, path.join(os.homedir(), '.local', 'state', 'agentmonitor', 'hook-spool'));
  });
});

describe('package root and projectsDir detection', () => {
  test('findPackageRoot resolves scoped @davisbuilds/agentmonitor and bin.amon manifests', () => {
    const scopedRoot = path.join(tempDir, 'scoped', 'node_modules', '@davisbuilds', 'agentmonitor');
    fs.mkdirSync(path.join(scopedRoot, 'dist', 'cli'), { recursive: true });
    fs.writeFileSync(path.join(scopedRoot, 'package.json'), JSON.stringify({
      name: '@davisbuilds/agentmonitor',
      version: '0.5.0',
      bin: { amon: './dist/cli.js' },
    }));
    const entryUrl = pathToFileURL(path.join(scopedRoot, 'dist', 'cli', 'package.js')).href;
    assert.equal(findPackageRoot(entryUrl), scopedRoot);
  });

  test('createConfig does not treat a packaged node_modules parent as projectsDir', () => {
    const packagedRoot = path.join(tempDir, 'pkg-cwd', 'node_modules', '@davisbuilds', 'agentmonitor');
    fs.mkdirSync(packagedRoot, { recursive: true });
    fs.writeFileSync(path.join(packagedRoot, 'package.json'), JSON.stringify({
      name: '@davisbuilds/agentmonitor',
      bin: { amon: './dist/cli.js' },
    }));
    const cfg = createConfig({}, packagedRoot);
    assert.notEqual(cfg.projectsDir, path.dirname(packagedRoot));
    assert.equal(cfg.projectsDir, packagedRoot);

    const checkoutRoot = path.join(tempDir, 'workspace', 'agentmonitor');
    fs.mkdirSync(path.join(checkoutRoot, '.git'), { recursive: true });
    fs.writeFileSync(path.join(checkoutRoot, 'package.json'), JSON.stringify({
      name: '@davisbuilds/agentmonitor',
      bin: { amon: './dist/cli.js' },
    }));
    assert.equal(createConfig({}, checkoutRoot).projectsDir, path.dirname(checkoutRoot));
  });
});

describe('db: tests cannot open the install database', () => {
  const underTest = { NODE_TEST_CONTEXT: 'child-v8' } satisfies NodeJS.ProcessEnv;
  const installDb = resolveDbPath({});

  test('opening the install database from a test throws', () => {
    assert.throws(
      () => assertTestDbIsIsolated(installDb, underTest),
      /Refusing to open the install database/,
    );
  });

  test('an isolated temp database is allowed', () => {
    assert.doesNotThrow(() => assertTestDbIsIsolated('/tmp/scratch/agentmonitor.db', underTest));
  });

  test('the server may open the install database', () => {
    assert.doesNotThrow(() => assertTestDbIsIsolated(installDb, {}));
  });
});
