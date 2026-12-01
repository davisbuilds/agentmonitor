import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, describe } from 'node:test';

const tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-git-branch-')));
const workspaceDir = path.join(tempDir, 'workspace');
fs.mkdirSync(workspaceDir, { recursive: true });
process.env.AGENTMONITOR_PROJECTS_DIR = workspaceDir;
process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'unused.db');

const { resolveGitBranch, getBranchCacheSizeForTests, clearBranchCacheForTests } = await import('../src/util/git-branch.js');

after(() => {
  clearBranchCacheForTests?.();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function initRepo(dir: string, branch: string): void {
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  execFileSync('git', ['init', '-q', '-b', branch, dir], { env: gitEnv });
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com'], { env: gitEnv });
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test User'], { env: gitEnv });
  fs.writeFileSync(path.join(dir, 'README.md'), 'hello\n');
  execFileSync('git', ['-C', dir, 'add', 'README.md'], { env: gitEnv });
  execFileSync('git', ['-C', dir, 'commit', '-q', '-m', 'init'], { env: gitEnv });
}

describe('resolveGitBranch hardening', () => {
  test('rejects path traversal, nested paths, null bytes, and dot segments without spawning git', () => {
    const escapedRepo = path.join(tempDir, 'escaped-repo');
    const nestedRepo = path.join(workspaceDir, 'nested', 'child-repo');
    initRepo(escapedRepo, 'secret-parent-branch');
    initRepo(nestedRepo, 'secret-nested-branch');

    let spawned = 0;
    const runGit = () => {
      spawned += 1;
      return 'should-not-run';
    };

    assert.equal(resolveGitBranch('../escaped-repo', { projectsDir: workspaceDir }), null);
    assert.equal(resolveGitBranch('nested/child-repo', { projectsDir: workspaceDir }), null);

    for (const invalid of ['', '.', '..', '../escaped-repo', '../../etc', 'nested/child-repo', 'foo\\bar', 'repo\0evil', '/abs/path']) {
      assert.equal(
        resolveGitBranch(invalid, { projectsDir: workspaceDir, runGit }),
        null,
        `expected null for invalid project name ${JSON.stringify(invalid)}`,
      );
    }
    assert.equal(spawned, 0, 'invalid project names must never spawn git');
  });

  test('resolves a valid direct child repository branch under projectsDir', () => {
    const repo = path.join(workspaceDir, 'sample-repo');
    initRepo(repo, 'feat/branch-test');

    assert.equal(resolveGitBranch('sample-repo', { projectsDir: workspaceDir }), 'feat/branch-test');
  });

  test('bounds branchCache size under high cardinality project names', () => {
    clearBranchCacheForTests();
    for (let i = 0; i < 650; i += 1) {
      resolveGitBranch(`project-${i}`, {
        projectsDir: workspaceDir,
        runGit: () => `branch-${i}`,
      });
    }
    const size = getBranchCacheSizeForTests();
    assert.ok(size <= 512, `branchCache exceeded 512 entries: ${size}`);
  });

  test('insertEvent preserves explicit event.branch even when options.gitBranch is provided', async () => {
    const { initSchema } = await import('../src/db/schema.js');
    const { closeDb, getDb } = await import('../src/db/connection.js');
    const { insertEvent } = await import('../src/db/queries.js');

    initSchema();
    try {
      const db = getDb();
      assert.equal(fs.realpathSync(db.name), fs.realpathSync(process.env.AGENTMONITOR_DB_PATH!));
      insertEvent({
        session_id: 'sess-explicit-branch',
        agent_type: 'claude_code',
        event_type: 'tool_use',
        status: 'success',
        tokens_in: 0,
        tokens_out: 0,
        project: 'sample-repo',
        branch: 'feat/worktree-own-branch',
        metadata: {},
      }, { gitBranch: 'main' });

      const row = db.prepare('SELECT branch FROM sessions WHERE id = ?').get('sess-explicit-branch') as { branch: string | null };
      assert.equal(row.branch, 'feat/worktree-own-branch');

      insertEvent({
        session_id: 'sess-branch-switch',
        agent_type: 'claude_code',
        event_type: 'tool_use',
        status: 'success',
        tokens_in: 0,
        tokens_out: 0,
        project: 'sample-repo',
        branch: 'old-branch',
        metadata: {},
      });

      const switched = insertEvent({
        session_id: 'sess-branch-switch',
        agent_type: 'claude_code',
        event_type: 'tool_use',
        status: 'success',
        tokens_in: 0,
        tokens_out: 0,
        project: 'sample-repo',
        metadata: {},
      }, { gitBranch: 'new-branch' });

      assert.equal(switched?.branch, 'new-branch');
      const switchedSession = db.prepare('SELECT branch FROM sessions WHERE id = ?').get('sess-branch-switch') as { branch: string | null };
      assert.equal(switchedSession.branch, 'new-branch');

      const inherited = insertEvent({
        session_id: 'sess-branch-switch',
        agent_type: 'claude_code',
        event_type: 'tool_use',
        status: 'success',
        tokens_in: 0,
        tokens_out: 0,
        project: 'sample-repo',
        metadata: {},
      });
      assert.equal(inherited?.branch, 'new-branch');
    } finally {
      closeDb();
    }
  });
});
