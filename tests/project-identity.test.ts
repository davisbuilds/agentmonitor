import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, mock } from 'node:test';

import { projectNameFromCwd, setScratchRootsForTests } from '../src/util/project-identity.js';

// WHY: Clear the scratch-root override so temp fixtures can exercise normal project discovery.
setScratchRootsForTests([]);
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-project-identity-')));
after(() => {
  setScratchRootsForTests(null);
  fs.rmSync(root, { recursive: true, force: true });
});

function repo(dir: string): string {
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  return dir;
}
function worktree(repoDir: string, dir: string, name = path.basename(dir)): string {
  const admin = path.join(repoDir, '.git', 'worktrees', name);
  fs.mkdirSync(admin, { recursive: true });
  fs.writeFileSync(path.join(admin, 'commondir'), '../..\n');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.git'), `gitdir: ${admin}\n`);
  return dir;
}

const dev = path.join(root, 'Dev');
const app = repo(path.join(dev, 'app'));
const appIos = repo(path.join(dev, 'app-ios'));
fs.mkdirSync(path.join(app, 'src', 'deep'), { recursive: true });
fs.mkdirSync(path.join(dev, 'plain'), { recursive: true });

test('a directory inside a repo belongs to the repo', () => {
  assert.equal(projectNameFromCwd(app), 'app');
  assert.equal(projectNameFromCwd(path.join(app, 'src', 'deep')), 'app');
});

test('worktrees in a worktree area fold into their repo', () => {
  assert.equal(projectNameFromCwd(worktree(app, path.join(dev, '.worktrees', 'app-feature'))), 'app');
  assert.equal(projectNameFromCwd(worktree(app, path.join(app, '.claude', 'worktrees', 'agent-1'))), 'app');
  assert.equal(projectNameFromCwd(worktree(appIos, path.join(dev, '.tool-worktrees', 'app-ios-run-2026'))), 'app-ios');
});

test('a worktree outside a worktree area keeps its own name', () => {
  assert.equal(projectNameFromCwd(worktree(app, path.join(root, 'Vault', 'notes'))), 'notes');
});

test('a submodule is its own project', () => {
  const mod = path.join(app, 'vendor', 'lib');
  const admin = path.join(app, '.git', 'modules', 'lib');
  fs.mkdirSync(admin, { recursive: true });
  fs.mkdirSync(mod, { recursive: true });
  fs.writeFileSync(path.join(mod, '.git'), `gitdir: ${admin}\n`);
  assert.equal(projectNameFromCwd(mod), 'lib');
});

test('a directory outside any repo is named after itself', () => {
  assert.equal(projectNameFromCwd(dev), 'Dev');
  assert.equal(projectNameFromCwd(path.join(dev, 'plain')), 'plain');
});

test('removed worktrees still fold into their repo', () => {
  assert.equal(projectNameFromCwd(path.join(app, '.claude', 'worktrees', 'agent-gone')), 'app');
  assert.equal(projectNameFromCwd(path.join(root, 'moved-repo', '.claude', 'worktrees', 'agent-9')), 'moved-repo');
  assert.equal(projectNameFromCwd(path.join(dev, '.worktrees', 'app-old-task')), 'app');
  assert.equal(projectNameFromCwd(path.join(dev, '.tool-worktrees', 'app-ios-code-coverage-app-ios-2026-05-13')), 'app-ios');
  assert.equal(projectNameFromCwd(path.join(dev, '.tool-worktrees', 'app-code-ci-app-2026-05-13', 'sub')), 'app');
});

test('a removed directory inside a repo that still exists belongs to it', () => {
  assert.equal(projectNameFromCwd(path.join(app, 'runs', 'gone', 'codex')), 'app');
});

test('anything else falls back to its own name', () => {
  assert.equal(projectNameFromCwd(path.join(root, 'gone', 'scratch')), 'scratch');
  assert.equal(projectNameFromCwd(path.join(dev, '.worktrees', 'unknown-task')), 'unknown-task');
  assert.equal(projectNameFromCwd(''), null);
  assert.equal(projectNameFromCwd(null), null);
});

test('a long-running process sees a worktree repointed to another repo', () => {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-05T12:00:00Z') });
  try {
    const api = repo(path.join(dev, 'api'));
    const reused = worktree(app, path.join(dev, '.worktrees', 'reused-slot'));
    assert.equal(projectNameFromCwd(reused), 'app');
    fs.rmSync(reused, { recursive: true });
    worktree(api, reused);
    mock.timers.tick(60_000);
    assert.equal(projectNameFromCwd(reused), 'api');
  } finally {
    mock.timers.reset();
  }
});

test('a scratch directory outside any repo has no project', () => {
  const scratch = path.join(root, 'scratch');
  const loose = path.join(scratch, 'tm-terra.g35Rbg');
  fs.mkdirSync(loose, { recursive: true });
  const cloned = repo(path.join(scratch, 'vetting-clone'));
  fs.mkdirSync(path.join(cloned, 'src'), { recursive: true });
  setScratchRootsForTests([scratch]);
  try {
    assert.equal(projectNameFromCwd(loose), null);
    assert.equal(projectNameFromCwd(path.join(scratch, 'removed-run', 'deep')), null, 'a removed scratch directory');
    assert.equal(projectNameFromCwd(path.join(cloned, 'src')), 'vetting-clone', 'a repository in scratch space is a project');
    assert.equal(projectNameFromCwd(path.join(dev, 'plain')), 'plain', 'a plain folder elsewhere keeps its name');
  } finally {
    setScratchRootsForTests([]);
  }
});

test('a worktree container itself has no project', () => {
  fs.mkdirSync(path.join(dev, '.worktrees'), { recursive: true });
  assert.equal(projectNameFromCwd(path.join(dev, '.worktrees')), null);
});

test('privacy-protected paths never trigger filesystem probing and fall back to pure path derivation', (t) => {
  const statSpy = t.mock.method(fs, 'statSync', () => {
    throw new Error('must not stat privacy-protected paths');
  });
  const desktopProject = path.join(os.homedir(), 'Desktop', 'design-deck');
  const desktopWorktree = path.join(os.homedir(), 'Desktop', 'design-deck', '.claude', 'worktrees', 'agent-2');
  const cloudStorageProject = path.join(os.homedir(), 'Library', 'CloudStorage', 'Drive', 'notes');

  assert.equal(projectNameFromCwd(desktopProject), 'design-deck');
  assert.equal(projectNameFromCwd(desktopWorktree), 'design-deck');
  assert.equal(projectNameFromCwd(cloudStorageProject), 'notes');
  assert.equal(statSpy.mock.callCount(), 0);
});

test('project-identity caches stay bounded under high cardinality paths', async () => {
  const { getProjectIdentityCacheSizesForTests } = await import('../src/util/project-identity.js');
  for (let i = 0; i < 2300; i += 1) {
    assert.equal(projectNameFromCwd(path.join(dev, `synthetic-dir-${i}`)), `synthetic-dir-${i}`);
  }
  const sizes = getProjectIdentityCacheSizesForTests();
  assert.ok(sizes.resolved <= 2048, `resolved cache exceeded bound: ${sizes.resolved}`);
  assert.ok(sizes.reposByParent <= 2048, `reposByParent cache exceeded bound: ${sizes.reposByParent}`);
});
