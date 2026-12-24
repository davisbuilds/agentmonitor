import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { describe } from 'node:test';
import {
  classifyProjectPath,
  deriveProjectNameFromPath,
  normalizeProjectPath,
} from '../src/util/project-path.js';
import { cpuMs } from './helpers/cpu-time.js';

describe('project-path pure normalization and classification', () => {
  test('normalizeProjectPath trims, strips trailing separators in linear time, and rejects bare roots', () => {
    assert.equal(normalizeProjectPath(null), null);
    assert.equal(normalizeProjectPath(undefined), null);
    assert.equal(normalizeProjectPath(''), null);
    assert.equal(normalizeProjectPath('   '), null);
    assert.equal(normalizeProjectPath('/'), null);
    assert.equal(normalizeProjectPath('///'), null);
    assert.equal(normalizeProjectPath('\\'), null);
    assert.equal(normalizeProjectPath('C:\\'), null);
    assert.equal(normalizeProjectPath('c:'), null);
    assert.equal(normalizeProjectPath('.'), null);
    assert.equal(normalizeProjectPath('..'), null);

    assert.equal(normalizeProjectPath('  /workspace/Dev/app///  '), '/workspace/Dev/app');
    assert.equal(normalizeProjectPath('C:\\Work\\bridge-proj\\\\'), 'C:\\Work\\bridge-proj');

    const inner = `/workspace${'/'.repeat(50_000)}trailing-proj`;
    const adversarial = `${inner}${'/'.repeat(50_000)}`;
    let normalized: string | null = null;
    const used = cpuMs(() => { normalized = normalizeProjectPath(adversarial); });
    assert.equal(normalized, inner);
    assert.ok(used < 200, 'trailing-separator stripping must stay linear');
  });

  test('classifyProjectPath handles POSIX and Windows paths, invalid segments, scratch roots, and agent worktrees', () => {
    assert.deepEqual(classifyProjectPath('/workspace/Dev/sample-app'), {
      kind: 'path',
      project: 'sample-app',
    });
    assert.deepEqual(classifyProjectPath('C:\\Work\\bridge-proj\\\\'), {
      kind: 'path',
      project: 'bridge-proj',
    });
    assert.deepEqual(classifyProjectPath('/workspace/Dev/app/..'), {
      kind: 'invalid',
      project: null,
    });
    assert.deepEqual(classifyProjectPath('/workspace/Dev/app/.'), {
      kind: 'invalid',
      project: null,
    });
    assert.deepEqual(classifyProjectPath('C:\\'), {
      kind: 'invalid',
      project: null,
    });

    assert.deepEqual(classifyProjectPath('/workspace/Dev/app/.claude/worktrees/agent-1'), {
      kind: 'agent-worktree',
      project: 'app',
    });
    assert.deepEqual(classifyProjectPath('/workspace/Dev/app/.codex/worktrees/run-42/src/sub'), {
      kind: 'agent-worktree',
      project: 'app',
    });
    assert.deepEqual(classifyProjectPath('C:\\Dev\\win-app\\.claude\\worktrees\\agent-7\\nested'), {
      kind: 'agent-worktree',
      project: 'win-app',
    });
    assert.deepEqual(classifyProjectPath('/tmp/scratch-repo/.claude/worktrees/agent-1'), {
      kind: 'scratch',
      project: null,
    });
    assert.deepEqual(classifyProjectPath('/.claude/worktrees/agent-1'), {
      kind: 'invalid',
      project: null,
    });

    assert.deepEqual(classifyProjectPath('/tmp/agentmonitor-run-123'), {
      kind: 'scratch',
      project: null,
    });
    assert.deepEqual(classifyProjectPath('/private/tmp/run-1'), {
      kind: 'scratch',
      project: null,
    });
    assert.deepEqual(classifyProjectPath('/var/folders/xx/run-1'), {
      kind: 'scratch',
      project: null,
    });
    assert.deepEqual(classifyProjectPath('/private/var/folders/xx/run-1'), {
      kind: 'scratch',
      project: null,
    });
    assert.deepEqual(classifyProjectPath(path.join(os.tmpdir(), 'ephemeral-run')), {
      kind: 'scratch',
      project: null,
    });
    assert.deepEqual(classifyProjectPath(path.join(os.homedir(), 'Library', 'Application Support', 'demo')), {
      kind: 'scratch',
      project: null,
    });
    assert.deepEqual(classifyProjectPath('/workspace/Dev/.worktrees'), {
      kind: 'scratch',
      project: null,
    });
    assert.deepEqual(classifyProjectPath('/workspace/Dev/.tool-worktrees'), {
      kind: 'scratch',
      project: null,
    });

    assert.equal(deriveProjectNameFromPath('/tmp/custom-ok', { scratchRoots: [] }), 'custom-ok');
    assert.equal(deriveProjectNameFromPath('/custom-scratch/run', { scratchRoots: ['/custom-scratch'] }), null);
  });

  test('project-path and event-contract have zero filesystem or child_process imports', () => {
    const repoRoot = path.resolve(import.meta.dirname, '..');
    const projectPathSrc = fs.readFileSync(path.join(repoRoot, 'src', 'util', 'project-path.ts'), 'utf8');
    const eventContractSrc = fs.readFileSync(path.join(repoRoot, 'src', 'contracts', 'event-contract.ts'), 'utf8');

    for (const [label, source] of [
      ['src/util/project-path.ts', projectPathSrc],
      ['src/contracts/event-contract.ts', eventContractSrc],
    ] as const) {
      assert.equal(/from\s+['"](?:node:)?fs['"]/.test(source), false, `${label} must not import fs`);
      assert.equal(/from\s+['"](?:node:)?child_process['"]/.test(source), false, `${label} must not import child_process`);
    }
    assert.equal(
      eventContractSrc.includes('project-identity'),
      false,
      'event-contract.ts must not import project-identity.ts',
    );
  });
});
