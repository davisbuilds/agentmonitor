import assert from 'node:assert/strict';
import { execSync, execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  statSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after, describe } from 'node:test';
import { normalizeIngestEvent } from '../src/contracts/event-contract.js';

const HOOKS_DIR = path.resolve(import.meta.dirname, '..', 'hooks', 'claude-code');
const PYTHON_DIR = path.join(HOOKS_DIR, 'python');

// WHY: Use an isolated spool because unreachable delivery writes to disk and a running service could
// drain the real one.
const HOOK_SPOOL_DIR = path.join(mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-hook-spool-')), 'spool');
process.env.AGENTMONITOR_HOOK_SPOOL_DIR = HOOK_SPOOL_DIR;
after(() => rmSync(path.dirname(HOOK_SPOOL_DIR), { recursive: true, force: true }));

const ENV = {
  ...process.env,
  AGENTMONITOR_URL: 'http://127.0.0.1:0',
  AGENTMONITOR_SAFETY: '1',
};

function makeSessionStartInput(): string {
  return JSON.stringify({
    session_id: 'test-session-001',
    transcript_path: '/tmp/transcript.jsonl',
    cwd: '/home/user/my-project',
    permission_mode: 'default',
    hook_event_name: 'SessionStart',
    source: 'startup',
    model: 'claude-sonnet-4-5-20250929',
  });
}

function makeStopInput(): string {
  return JSON.stringify({
    session_id: 'test-session-001',
    transcript_path: '/tmp/transcript.jsonl',
    cwd: '/home/user/my-project',
    permission_mode: 'default',
    hook_event_name: 'Stop',
    stop_hook_active: false,
    last_assistant_message: 'Done.',
  });
}

function makePostToolUseInput(toolName: string, toolInput: Record<string, unknown>): string {
  return JSON.stringify({
    session_id: 'test-session-001',
    transcript_path: '/tmp/transcript.jsonl',
    cwd: '/home/user/my-project',
    permission_mode: 'default',
    hook_event_name: 'PostToolUse',
    tool_name: toolName,
    tool_use_id: 'toolu_01ABC123',
    tool_input: toolInput,
    tool_response: { success: true },
  });
}

function makePreToolUseInput(toolName: string, toolInput: Record<string, unknown>): string {
  return JSON.stringify({
    session_id: 'test-session-001',
    transcript_path: '/tmp/transcript.jsonl',
    cwd: '/home/user/my-project',
    permission_mode: 'default',
    hook_event_name: 'PreToolUse',
    tool_name: toolName,
    tool_use_id: 'toolu_01DEF456',
    tool_input: toolInput,
  });
}

function makeInstructionsLoadedInput(
  overrides: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    session_id: 'test-session-001',
    transcript_path: '/tmp/transcript.jsonl',
    cwd: '/home/user/my-project',
    permission_mode: 'default',
    hook_event_name: 'InstructionsLoaded',
    file_path: '/home/user/my-project/CLAUDE.md',
    memory_type: 'Project',
    load_reason: 'session_start',
    content: 'must never be emitted',
    ...overrides,
  });
}

interface CapturedHookPayload {
  event_id?: string;
  session_id: string;
  agent_type: string;
  event_type: string;
  project?: string;
  cwd?: string;
  branch?: string;
  metadata?: Record<string, unknown>;
}

function runHookProcess(
  executable: string,
  args: string[],
  stdin: string,
  url: string,
  envOverrides: Record<string, string> = {},
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      env: { ...ENV, ...envOverrides, AGENTMONITOR_URL: url },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('exit', code => {
      if (code === 0) resolve();
      else reject(new Error(`${executable} exited with ${code}: ${stderr}`));
    });
    child.stdin.end(stdin);
  });
}

async function captureHookPayloads(
  runs: Array<{
    executable: string;
    args: string[];
    stdin: string;
    env?: Record<string, string>;
  }>,
): Promise<CapturedHookPayload[]> {
  const payloads: CapturedHookPayload[] = [];
  let resolveReceived: (() => void) | undefined;
  const received = new Promise<void>(resolve => {
    resolveReceived = resolve;
  });
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', chunk => chunks.push(Buffer.from(chunk)));
    request.on('end', () => {
      payloads.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as CapturedHookPayload);
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end('{}');
      if (payloads.length === runs.length) resolveReceived?.();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${address.port}`;
  try {
    for (const run of runs) {
      await runHookProcess(run.executable, run.args, run.stdin, url, run.env);
    }
    await Promise.race([
      received,
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error(
          `Expected ${runs.length} hook payloads, received ${payloads.length}`,
        )), 1_000);
      }),
    ]);
    return payloads;
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

function runShellHook(script: string, stdin: string): { exitCode: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync('bash', [path.join(HOOKS_DIR, script)], {
      input: stdin,
      env: ENV,
      timeout: 10000,
      encoding: 'utf-8',
    });
    return { exitCode: 0, stdout, stderr: '' };
  } catch (err: unknown) {
    const e = err as { status: number; stdout: string; stderr: string };
    return { exitCode: e.status, stdout: e.stdout || '', stderr: e.stderr || '' };
  }
}

function runPythonHook(script: string, stdin: string): { exitCode: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync('python3', [path.join(PYTHON_DIR, script)], {
      input: stdin,
      env: ENV,
      timeout: 10000,
      encoding: 'utf-8',
    });
    return { exitCode: 0, stdout, stderr: '' };
  } catch (err: unknown) {
    const e = err as { status: number; stdout: string; stderr: string };
    return { exitCode: e.status, stdout: e.stdout || '', stderr: e.stderr || '' };
  }
}

function runStatuslineInstaller(args: string[], envOverrides: Record<string, string> = {}) {
  return execFileSync('bash', [path.join(HOOKS_DIR, 'install-statusline-bridge.sh'), ...args], {
    env: { ...process.env, ...envOverrides },
    timeout: 10000,
    encoding: 'utf-8',
  });
}

function validatePayloadShape(eventType: string, fields: Record<string, unknown>) {
  const result = normalizeIngestEvent({
    session_id: 'test-session-001',
    agent_type: 'claude_code',
    event_type: eventType,
    source: 'hook',
    ...fields,
  });
  assert.equal(result.ok, true, `Contract validation failed for ${eventType}: ${JSON.stringify(result)}`);
}

describe('Shell hook scripts', () => {
  test('hooks report events from a repository with no commits yet', async () => {
    const repo = mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-unborn-'));
    try {
      execFileSync('git', ['init', '-q', '-b', 'trunk', repo]);
      const inRepo = (payload: string) => JSON.stringify({ ...JSON.parse(payload), cwd: repo });
      const payloads = await captureHookPayloads([
        { executable: 'bash', args: [path.join(HOOKS_DIR, 'session_start.sh')], stdin: inRepo(makeSessionStartInput()) },
        {
          executable: 'bash',
          args: [path.join(HOOKS_DIR, 'post_tool_use.sh')],
          stdin: inRepo(makePostToolUseInput('Bash', { command: 'npm test' })),
        },
        { executable: 'bash', args: [path.join(HOOKS_DIR, 'session_end.sh')], stdin: inRepo(makeStopInput()) },
      ]);
      assert.deepEqual(payloads.map(payload => payload.branch), ['trunk', 'trunk', 'trunk']);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('session_start.sh exits 0', () => {
    const result = runShellHook('session_start.sh', makeSessionStartInput());
    assert.equal(result.exitCode, 0, `stderr: ${result.stderr}`);
  });

  test('session_end.sh exits 0', () => {
    const result = runShellHook('session_end.sh', makeStopInput());
    assert.equal(result.exitCode, 0, `stderr: ${result.stderr}`);
  });

  test('session_end.sh emits turn_end for Stop or missing hook_event_name and session_end for SessionEnd', async () => {
    const script = path.join(HOOKS_DIR, 'session_end.sh');
    const stop = JSON.stringify({ ...JSON.parse(makeStopInput()), session_id: 'stop' });
    const missingName = JSON.stringify({ session_id: 'missing-name', cwd: '/home/user/my-project' });
    const sessionEnd = JSON.stringify({
      session_id: 'session-end',
      cwd: '/home/user/my-project',
      hook_event_name: 'SessionEnd',
    });
    const payloads = await captureHookPayloads([
      { executable: 'bash', args: [script], stdin: stop },
      { executable: 'bash', args: [script], stdin: missingName },
      { executable: 'bash', args: [script], stdin: sessionEnd },
    ]);
    const bySession = Object.fromEntries(payloads.map(payload => [payload.session_id, payload.event_type]));
    assert.deepEqual(bySession, { stop: 'turn_end', 'missing-name': 'turn_end', 'session-end': 'session_end' });
    assert.equal(payloads.length, 3);
  });

  test('post_tool_use.sh exits 0 for Bash tool', () => {
    const result = runShellHook(
      'post_tool_use.sh',
      makePostToolUseInput('Bash', { command: 'npm test' })
    );
    assert.equal(result.exitCode, 0, `stderr: ${result.stderr}`);
  });

  test('post_tool_use.sh exits 0 for Read tool', () => {
    const result = runShellHook(
      'post_tool_use.sh',
      makePostToolUseInput('Read', { file_path: '/src/index.ts' })
    );
    assert.equal(result.exitCode, 0, `stderr: ${result.stderr}`);
  });

  test('pre_tool_use.sh exits 0 for safe Bash command', () => {
    const result = runShellHook(
      'pre_tool_use.sh',
      makePreToolUseInput('Bash', { command: 'npm test' })
    );
    assert.equal(result.exitCode, 0, `stderr: ${result.stderr}`);
  });

  test('pre_tool_use.sh exits 2 for rm -rf /', () => {
    const result = runShellHook(
      'pre_tool_use.sh',
      makePreToolUseInput('Bash', { command: 'rm -rf /' })
    );
    assert.equal(result.exitCode, 2, 'Expected exit code 2 for destructive command');
    assert.ok(result.stderr.includes('Blocked'), `stderr should contain block message: ${result.stderr}`);
  });

  test('pre_tool_use.sh exits 2 for rm -rf ~', () => {
    const result = runShellHook(
      'pre_tool_use.sh',
      makePreToolUseInput('Bash', { command: 'rm -rf ~' })
    );
    assert.equal(result.exitCode, 2, 'Expected exit code 2 for destructive command');
  });

  test('pre_tool_use.sh exits 0 for non-Bash tools', () => {
    const result = runShellHook(
      'pre_tool_use.sh',
      makePreToolUseInput('Read', { file_path: '/etc/passwd' })
    );
    assert.equal(result.exitCode, 0, `stderr: ${result.stderr}`);
  });

  test('pre_tool_use.sh exits 0 when safety is disabled', () => {
    try {
      execFileSync('bash', [path.join(HOOKS_DIR, 'pre_tool_use.sh')], {
        input: makePreToolUseInput('Bash', { command: 'rm -rf /' }),
        env: { ...ENV, AGENTMONITOR_SAFETY: '0' },
        timeout: 10000,
        encoding: 'utf-8',
      });
    } catch (err: unknown) {
      const e = err as { status: number };
      assert.fail(`Expected exit 0 with safety disabled, got ${e.status}`);
    }
  });
});

describe('Python hook scripts', () => {
  let hasPython = false;
  try {
    execSync('python3 --version', { encoding: 'utf-8', timeout: 5000 });
    hasPython = true;
  } catch {
    // WHY: These tests run real Python subprocesses, so the suite skips when the interpreter is
    // unavailable.
  }

  if (!hasPython) {
    test('python3 not available, skipping Python hook tests', { skip: 'python3 not found' }, () => {});
    return;
  }

  test('session_start.py exits 0', () => {
    const result = runPythonHook('session_start.py', makeSessionStartInput());
    assert.equal(result.exitCode, 0, `stderr: ${result.stderr}`);
  });

  test('session_end.py exits 0', () => {
    const result = runPythonHook('session_end.py', makeStopInput());
    assert.equal(result.exitCode, 0, `stderr: ${result.stderr}`);
  });

  test('session_end.py emits turn_end for Stop or missing hook_event_name and session_end for SessionEnd', async () => {
    const script = path.join(PYTHON_DIR, 'session_end.py');
    const stop = JSON.stringify({ ...JSON.parse(makeStopInput()), session_id: 'stop' });
    const missingName = JSON.stringify({ session_id: 'missing-name', cwd: '/home/user/my-project' });
    const sessionEnd = JSON.stringify({
      session_id: 'session-end',
      cwd: '/home/user/my-project',
      hook_event_name: 'SessionEnd',
    });
    const payloads = await captureHookPayloads([
      { executable: 'python3', args: [script], stdin: stop },
      { executable: 'python3', args: [script], stdin: missingName },
      { executable: 'python3', args: [script], stdin: sessionEnd },
    ]);
    const bySession = Object.fromEntries(payloads.map(payload => [payload.session_id, payload.event_type]));
    assert.deepEqual(bySession, { stop: 'turn_end', 'missing-name': 'turn_end', 'session-end': 'session_end' });
    assert.equal(payloads.length, 3);
  });

  test('post_tool_use.py exits 0 for Bash tool', () => {
    const result = runPythonHook(
      'post_tool_use.py',
      makePostToolUseInput('Bash', { command: 'npm test' })
    );
    assert.equal(result.exitCode, 0, `stderr: ${result.stderr}`);
  });

  test('pre_tool_use.py exits 0 for safe command', () => {
    const result = runPythonHook(
      'pre_tool_use.py',
      makePreToolUseInput('Bash', { command: 'npm test' })
    );
    assert.equal(result.exitCode, 0, `stderr: ${result.stderr}`);
  });

  test('pre_tool_use.py exits 2 for rm -rf /', () => {
    const result = runPythonHook(
      'pre_tool_use.py',
      makePreToolUseInput('Bash', { command: 'rm -rf /' })
    );
    assert.equal(result.exitCode, 2, 'Expected exit code 2 for destructive command');
    assert.ok(result.stderr.includes('Blocked'), `stderr should contain block message: ${result.stderr}`);
  });

  test('pre_tool_use.py exits 2 for rm -rf ~', () => {
    const result = runPythonHook(
      'pre_tool_use.py',
      makePreToolUseInput('Bash', { command: 'rm -rf ~' })
    );
    assert.equal(result.exitCode, 2, 'Expected exit code 2 for destructive command');
  });

  test('pre_tool_use.py exits 0 for non-Bash tools', () => {
    const result = runPythonHook(
      'pre_tool_use.py',
      makePreToolUseInput('Read', { file_path: '/etc/passwd' })
    );
    assert.equal(result.exitCode, 0, `stderr: ${result.stderr}`);
  });
});

describe('Claude statusline bridge installer', () => {
  let hasJq = false;
  try {
    execSync('jq --version', { encoding: 'utf-8', timeout: 5000 });
    hasJq = true;
  } catch {
    // WHY: The statusline installer uses real jq, so the suite skips when it cannot run locally.
  }

  if (!hasJq) {
    test('jq not available, skipping statusline bridge installer tests', { skip: 'jq not found' }, () => {});
    return;
  }

  test('preserves the original statusline command across reinstalls', () => {
    const claudeDir = mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-statusline-bridge-'));

    try {
      const settingsPath = path.join(claudeDir, 'settings.json');
      const forwardPath = path.join(claudeDir, 'agentmonitor-statusline-forward.txt');
      const originalCommand = 'original-statusline --flag';

      writeFileSync(
        settingsPath,
        JSON.stringify({ statusLine: { command: originalCommand } }, null, 2)
      );

      runStatuslineInstaller([], { CLAUDE_CONFIG_DIR: claudeDir });
      assert.equal(readFileSync(forwardPath, 'utf8'), originalCommand);

      runStatuslineInstaller(['--url', 'http://127.0.0.1:9999'], { CLAUDE_CONFIG_DIR: claudeDir });
      assert.equal(readFileSync(forwardPath, 'utf8'), originalCommand);

      runStatuslineInstaller(['--uninstall'], { CLAUDE_CONFIG_DIR: claudeDir });

      const restoredSettings = JSON.parse(readFileSync(settingsPath, 'utf8')) as {
        statusLine?: { command?: string };
      };
      assert.equal(restoredSettings.statusLine?.command, originalCommand);
    } finally {
      rmSync(claudeDir, { recursive: true, force: true });
    }
  });

  test('uninstall keeps a statusline command the user set after the bridge', () => {
    const claudeDir = mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-statusline-replaced-'));

    try {
      const settingsPath = path.join(claudeDir, 'settings.json');
      const forwardPath = path.join(claudeDir, 'agentmonitor-statusline-forward.txt');
      writeFileSync(settingsPath, JSON.stringify({ statusLine: { command: 'original-statusline' } }, null, 2));

      runStatuslineInstaller([], { CLAUDE_CONFIG_DIR: claudeDir });
      writeFileSync(settingsPath, JSON.stringify({ statusLine: { command: 'hand-picked-statusline' } }, null, 2));

      runStatuslineInstaller(['--uninstall'], { CLAUDE_CONFIG_DIR: claudeDir });

      const settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as { statusLine?: { command?: string } };
      assert.equal(settings.statusLine?.command, 'hand-picked-statusline');
      assert.equal(existsSync(forwardPath), false);
    } finally {
      rmSync(claudeDir, { recursive: true, force: true });
    }
  });

  test('keeps a symlinked settings.json and edits its target', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-statusline-link-'));

    try {
      const claudeDir = path.join(root, 'claude');
      const dotfiles = path.join(root, 'dotfiles');
      mkdirSync(claudeDir, { recursive: true });
      mkdirSync(dotfiles, { recursive: true });
      const settingsPath = path.join(claudeDir, 'settings.json');
      const targetPath = path.join(dotfiles, 'settings.json');
      writeFileSync(targetPath, JSON.stringify({ statusLine: { command: 'original-statusline' } }, null, 2));
      symlinkSync(path.relative(claudeDir, targetPath), settingsPath);

      runStatuslineInstaller([], { CLAUDE_CONFIG_DIR: claudeDir });
      assert.equal(lstatSync(settingsPath).isSymbolicLink(), true);
      assert.match(readFileSync(targetPath, 'utf8'), /statusline_bridge\.sh/);

      runStatuslineInstaller(['--uninstall'], { CLAUDE_CONFIG_DIR: claudeDir });
      assert.equal(lstatSync(settingsPath).isSymbolicLink(), true);
      const settings = JSON.parse(readFileSync(targetPath, 'utf8')) as { statusLine?: { command?: string } };
      assert.equal(settings.statusLine?.command, 'original-statusline');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('Hook payload contract validation', () => {
  test('session_start payload passes contract', () => {
    validatePayloadShape('session_start', {
      project: 'my-project',
      model: 'claude-sonnet-4-5-20250929',
    });
  });

  test('turn_end payload passes contract', () => {
    validatePayloadShape('turn_end', { project: 'my-project' });
  });

  test('session_end payload passes contract', () => {
    validatePayloadShape('session_end', { project: 'my-project' });
  });

  test('tool_use payload passes contract', () => {
    validatePayloadShape('tool_use', {
      tool_name: 'Bash',
      project: 'my-project',
      metadata: { command: 'npm test', tool_use_id: 'toolu_01ABC123' },
    });
  });

  test('response payload passes contract', () => {
    validatePayloadShape('response', {
      project: 'my-project',
      metadata: { notification_type: 'idle_prompt', message: 'Done' },
    });
  });

  test('error payload passes contract (blocked command)', () => {
    validatePayloadShape('error', {
      tool_name: 'Bash',
      status: 'error',
      project: 'my-project',
      metadata: { blocked: true, reason: 'destructive_command', command: 'rm -rf /' },
    });
  });

  test('instruction_load payload passes contract', () => {
    validatePayloadShape('instruction_load', {
      project: 'my-project',
      metadata: {
        file_path: '/home/user/my-project/CLAUDE.md',
        memory_type: 'Project',
        load_reason: 'session_start',
      },
    });
  });
});

describe('Hook working directory', () => {
  // WHY: A worktree’s folder is not its project identity, so hooks send both the locally resolved
  // canonical project and the working directory.
  test('every hook payload carries the session cwd', async () => {
    const prompt = JSON.stringify({ session_id: 'test-session-001', cwd: '/home/user/my-project', prompt: 'hello' });
    const warned = makePreToolUseInput('Read', { file_path: '/home/user/my-project/.env' });
    const runs = [
      ...['session_start.sh', 'session_end.sh', 'post_tool_use.sh', 'instructions_loaded.sh', 'user_prompt_submit.sh', 'pre_tool_use.sh']
        .map(script => ({ executable: 'bash', args: [path.join(HOOKS_DIR, script)] , script })),
      ...['session_start.py', 'session_end.py', 'post_tool_use.py', 'instructions_loaded.py', 'pre_tool_use.py']
        .map(script => ({ executable: 'python3', args: [path.join(PYTHON_DIR, script)], script })),
    ].map(({ executable, args, script }) => ({
      executable,
      args,
      stdin: script.startsWith('session_start') ? makeSessionStartInput()
        : script.startsWith('session_end') ? makeStopInput()
          : script.startsWith('post_tool_use') ? makePostToolUseInput('Bash', { command: 'npm test' })
            : script.startsWith('instructions_loaded') ? makeInstructionsLoadedInput()
              : script.startsWith('pre_tool_use') ? warned
                : prompt,
    }));
    const payloads = await captureHookPayloads(runs);
    assert.equal(payloads.length, runs.length);
    assert.deepEqual(payloads.map(payload => payload.cwd), runs.map(() => '/home/user/my-project'));
  });

  test('shell and Python hooks resolve linked worktrees and repo subdirectories to the main repository name', async () => {
    const tmpRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-hook-project-')));
    const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
    try {
      const repoDir = path.join(tmpRoot, 'Dev', 'canonical-repo');
      const subDir = path.join(repoDir, 'packages', 'sub');
      const linkedWt = path.join(tmpRoot, 'Dev', '.worktrees', 'canonical-repo-feature');
      const linkedWtSub = path.join(linkedWt, 'src');
      execFileSync('git', ['init', '-q', '-b', 'main', repoDir], { env: gitEnv });
      execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com'], { env: gitEnv });
      execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test User'], { env: gitEnv });
      writeFileSync(path.join(repoDir, 'README.md'), 'hello\n');
      execFileSync('git', ['-C', repoDir, 'add', 'README.md'], { env: gitEnv });
      execFileSync('git', ['-C', repoDir, 'commit', '-q', '-m', 'init'], { env: gitEnv });
      execFileSync('git', ['-C', repoDir, 'worktree', 'add', '-q', '-b', 'feat/hook-wt', linkedWt], { env: gitEnv });
      execFileSync('mkdir', ['-p', subDir, linkedWtSub]);

      const forCwd = (dir: string) => JSON.stringify({ ...JSON.parse(makeSessionStartInput()), cwd: dir });
      const payloads = await captureHookPayloads([
        { executable: 'bash', args: [path.join(HOOKS_DIR, 'session_start.sh')], stdin: forCwd(linkedWt), env: { GIT_CONFIG_GLOBAL: '/dev/null' } },
        { executable: 'bash', args: [path.join(HOOKS_DIR, 'session_start.sh')], stdin: forCwd(linkedWtSub), env: { GIT_CONFIG_GLOBAL: '/dev/null' } },
        { executable: 'bash', args: [path.join(HOOKS_DIR, 'session_start.sh')], stdin: forCwd(subDir), env: { GIT_CONFIG_GLOBAL: '/dev/null' } },
        { executable: 'python3', args: [path.join(PYTHON_DIR, 'session_start.py')], stdin: forCwd(linkedWt), env: { GIT_CONFIG_GLOBAL: '/dev/null' } },
        { executable: 'python3', args: [path.join(PYTHON_DIR, 'session_start.py')], stdin: forCwd(linkedWtSub), env: { GIT_CONFIG_GLOBAL: '/dev/null' } },
        { executable: 'python3', args: [path.join(PYTHON_DIR, 'session_start.py')], stdin: forCwd(subDir), env: { GIT_CONFIG_GLOBAL: '/dev/null' } },
      ]);
      assert.deepEqual(
        payloads.map(payload => payload.project),
        ['canonical-repo', 'canonical-repo', 'canonical-repo', 'canonical-repo', 'canonical-repo', 'canonical-repo'],
      );
      assert.equal(payloads[0]?.branch, 'feat/hook-wt');
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('Instruction-load telemetry hooks', () => {
  test('shell hook emits each received load without instruction contents', async () => {
    const script = path.join(HOOKS_DIR, 'instructions_loaded.sh');
    const payloads = await captureHookPayloads([
      {
        executable: 'bash',
        args: [script],
        stdin: makeInstructionsLoadedInput(),
      },
      {
        executable: 'bash',
        args: [script],
        stdin: makeInstructionsLoadedInput({ load_reason: 'compact' }),
      },
    ]);

    assert.deepEqual(payloads.map(payload => payload.event_type), [
      'instruction_load',
      'instruction_load',
    ]);
    assert.deepEqual(payloads.map(payload => payload.metadata?.['load_reason']), [
      'session_start',
      'compact',
    ]);
    // WHY: Separate loads of the same file are distinct observations. Deriving an ID from the
    // filename would deduplicate them.
    const ids = payloads.map(payload => payload.event_id);
    assert.equal(ids.every(id => typeof id === 'string' && id.length > 0), true);
    assert.equal(new Set(ids).size, ids.length);
    assert.equal(JSON.stringify(payloads).includes('must never be emitted'), false);
  });

  test('shell hook tolerates absent optional fields without jq', async () => {
    const binDir = mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-no-jq-'));
    const sourcePath = ENV.PATH ?? '';
    try {
      for (const command of ['basename', 'cat', 'curl', 'dirname', 'grep', 'head', 'sed']) {
        const executable = sourcePath
          .split(path.delimiter)
          .map(directory => path.join(directory, command))
          .find(candidate => existsSync(candidate));
        assert.ok(executable, `expected ${command} on the test runner PATH`);
        symlinkSync(realpathSync(executable), path.join(binDir, command));
      }

      const payloads = await captureHookPayloads([{
        executable: '/bin/bash',
        args: [path.join(HOOKS_DIR, 'instructions_loaded.sh')],
        stdin: makeInstructionsLoadedInput(),
        env: { PATH: binDir },
      }]);

      assert.deepEqual(payloads[0]?.metadata, {
        file_path: '/home/user/my-project/CLAUDE.md',
        memory_type: 'Project',
        load_reason: 'session_start',
      });
    } finally {
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  test('Python hook preserves optional load metadata without instruction contents', async () => {
    const payloads = await captureHookPayloads([{
      executable: 'python3',
      args: [path.join(PYTHON_DIR, 'instructions_loaded.py')],
      stdin: makeInstructionsLoadedInput({
        load_reason: 'path_glob_match',
        globs: ['src/**/*.ts'],
        trigger_file_path: '/home/user/my-project/src/index.ts',
        parent_file_path: '/home/user/my-project/CLAUDE.md',
      }),
    }]);

    assert.deepEqual(payloads[0]?.metadata, {
      file_path: '/home/user/my-project/CLAUDE.md',
      memory_type: 'Project',
      load_reason: 'path_glob_match',
      globs: ['src/**/*.ts'],
      trigger_file_path: '/home/user/my-project/src/index.ts',
      parent_file_path: '/home/user/my-project/CLAUDE.md',
    });
    assert.equal(JSON.stringify(payloads).includes('must never be emitted'), false);
  });

  test('SessionStart hooks preserve the instruction-load instrumentation marker', async () => {
    const payloads = await captureHookPayloads([
      {
        executable: 'bash',
        args: [path.join(HOOKS_DIR, 'session_start.sh')],
        stdin: makeSessionStartInput(),
        env: { AGENTMONITOR_INSTRUCTION_LOAD_INSTRUMENTED: '1' },
      },
      {
        executable: 'python3',
        args: [path.join(PYTHON_DIR, 'session_start.py')],
        stdin: makeSessionStartInput(),
        env: { AGENTMONITOR_INSTRUCTION_LOAD_INSTRUMENTED: '1' },
      },
    ]);

    assert.equal(
      payloads.every(
        payload => payload.metadata?.['instruction_load_instrumented'] === true,
      ),
      true,
    );
  });
});

// WHY: A refused connection returns quickly. A peer that accepts and stays silent exercises the
// actual request deadline.
async function withStalledServer<T>(fn: (server: StalledServer) => Promise<T>): Promise<T> {
  const bodies: string[] = [];
  const held: Array<{ destroy: () => void }> = [];
  let abandoned = 0;
  const server = createServer((request) => {
    const chunks: Buffer[] = [];
    request.on('data', chunk => chunks.push(Buffer.from(chunk)));
    request.on('end', () => bodies.push(Buffer.concat(chunks).toString('utf8')));
    request.socket.once('end', () => { abandoned += 1; });
    held.push(request.socket);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    return await fn({ url, bodies, abandoned: () => abandoned });
  } finally {
    for (const socket of held) socket.destroy();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

interface StalledServer {
  url: string;
  bodies: string[];
  abandoned: () => number;
}

function runUntilOutputCloses(
  executable: string,
  args: string[],
  stdin: string,
  env: Record<string, string>,
  server: StalledServer,
): Promise<{ ms: number; stdout: string; abandonedAtClose: number; killed: boolean }> {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const child = spawn(executable, args, { env: { ...ENV, ...env }, stdio: ['pipe', 'pipe', 'ignore'], detached: true });
    let stdout = '';
    let killed = false;
    const guard = setTimeout(() => {
      killed = true;
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }, 10_000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.on('error', reject);
    child.on('close', () => {
      clearTimeout(guard);
      resolve({ ms: performance.now() - started, stdout, abandonedAtClose: server.abandoned(), killed });
    });
    child.stdin.end(stdin);
  });
}

function assertClosedBeforePostEnded(label: string, run: { ms: number; abandonedAtClose: number; killed: boolean }) {
  assert.equal(run.killed, false, `${label} was still running after ${Math.round(run.ms)}ms`);
  assert.equal(run.abandonedAtClose, 0, `${label} closed only after its POST gave up (${Math.round(run.ms)}ms)`);
}

async function waitFor(condition: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!condition()) {
    if (performance.now() > deadline) throw new Error('condition not met in time');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

// WHY: The agent waits for a hook's output to close. A hook coupled to its POST closes only after
// the POST ends, and against a silent server that happens only when the client gives up and drops
// the connection. Asserting the connection is still open at close tests the coupling itself; the
// wall-clock budget this replaced mostly measured shell startup and runner load.
describe('Hooks never make the agent wait on a slow server', () => {
  test('the statusline bridge renders without waiting for its POST', async () => {
    const claudeDir = mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-statusline-hot-'));
    try {
      writeFileSync(path.join(claudeDir, 'agentmonitor-statusline-forward.txt'), 'cat');
      await withStalledServer(async (server) => {
        const payload = JSON.stringify({ session_id: 'statusline-hot', rate_limits: {} });
        const run = await runUntilOutputCloses('bash', [path.join(HOOKS_DIR, 'statusline_bridge.sh')], payload, {
          AGENTMONITOR_URL: server.url,
          CLAUDE_CONFIG_DIR: claudeDir,
          // WHY: The bridge forwards through a login shell. A CI runner's own profile took up to half
          // of curl's one-second deadline under load, and this test must close before that deadline.
          HOME: claudeDir,
        }, server);
        assertClosedBeforePostEnded('the statusline', run);
        assert.equal(run.stdout, payload, 'the forwarded statusline still renders');
        await waitFor(() => server.bodies.length === 1);
        assert.equal(server.bodies[0], payload, 'the quota snapshot is still delivered');
      });
    } finally {
      rmSync(claudeDir, { recursive: true, force: true });
    }
  });

  test('a Python hook returns without waiting for its POST, and the event still arrives', async (t) => {
    try {
      execSync('python3 --version', { timeout: 5000 });
    } catch {
      t.skip('python3 not found');
      return;
    }
    await withStalledServer(async (server) => {
      const run = await runUntilOutputCloses('python3', [path.join(PYTHON_DIR, 'post_tool_use.py')],
        makePostToolUseInput('Bash', { command: 'ls' }), { AGENTMONITOR_URL: server.url }, server);
      assertClosedBeforePostEnded('post_tool_use.py', run);
      await waitFor(() => server.bodies.length === 1);
      assert.equal(JSON.parse(server.bodies[0]).event_type, 'tool_use');
    });
  });
});

const DESTRUCTIVE_COMMANDS = [
  'rm -rf /',
  'rm -rf ~',
  'rm -rf "/"',
  "rm -rf '/'",
  'rm -rf ${HOME}',
  'rm -rf "$HOME"',
  'rm -rf $HOME/',
  'rm -rf /*',
  'rm -rf ~/',
  'rm -rf ~/*',
  'rm --recursive --force /',
  'rm -r -f /',
  'rm -Rf /',
  'rm -rf --no-preserve-root /',
  'rm -rf -- /',
  'sudo rm -rf /',
  '/bin/rm -rf /',
  'cd /tmp && rm -rf ~',
  'rm -rf / tmp/build',
  'echo $(rm -rf ~)',
  'echo "$(rm -rf ~)"',
  'sudo -n rm -rf /',
  'sudo -u root rm -rf /',
  'nice -n 5 rm -rf ~',
  'FOO=1 rm -rf /',
  'env FOO=1 rm -rf ~',
  'FOO="a b" rm -rf /',
  "env FOO='a b' rm -rf ~",
  'echo "x $(rm -rf /) y"',
  'echo "`rm -rf ~`"',
  'echo "$(cd /tmp; rm -rf ~)"',
  `rm -rf / && echo ${'x'.repeat(100_000)}`,
];

const SAFE_COMMANDS = [
  'npm test',
  'rm -rf node_modules',
  'rm -rf ./dist /tmp/scratch',
  'rm -rf ~/.cache/foo',
  'rm -rf "$HOME/.cache/foo"',
  'rm -rf ~/{a,b}',
  'rm -f /tmp/x.lock',
  'git commit -m "guard against rm -rf / in hooks"',
  'git commit -m "document this; rm -rf /"',
  "echo 'a | rm -rf ~'",
  'git commit -m "first line\nrm -rf /"',
  'git commit -m "document (rm -rf /)"',
  'echo "$(date) (rm -rf ~)"',
  'echo farm /',
];

const SENSITIVE_PATHS = [
  '/p/.env',
  '/p/.env.local',
  '/p/.ENV.production',
  '/p/certs/server.PEM',
  '/p/tls.key',
  '/p/credentials.json',
  '/home/user/.aws/credentials',
  '/p/config/secrets.yaml',
  '/home/user/.ssh/id_ed25519',
  '/p/app.secret',
  '/home/user/.netrc',
];

const ORDINARY_PATHS = [
  '/p/README.md',
  '/p/.env.example',
  '/p/src/env.ts',
  '/home/user/.ssh/id_ed25519.pub',
  '/p/keyboard.ts',
  '/p/environment.json',
  '/p/src/secrets.ts',
  '/p/docs/credentials-guide.md',
];

/** File paths a pre_tool_use hook reported as sensitive, out of `filePaths`. */
async function warnedPaths(executable: string, script: string, filePaths: string[], expected: number): Promise<string[]> {
  const warned: string[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', chunk => chunks.push(Buffer.from(chunk)));
    request.on('end', () => {
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as CapturedHookPayload;
      if (payload.metadata?.security_warning) warned.push(String(payload.metadata.file_path));
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end('{}');
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    for (const filePath of filePaths) {
      await runHookProcess(executable, [script], makePreToolUseInput('Read', { file_path: filePath }), url);
    }
    await waitFor(() => warned.length >= expected).catch(() => undefined);
    await new Promise(resolve => setTimeout(resolve, 300));
    return warned.sort();
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

describe('Hook safety heuristics', () => {
  let hasPython = true;
  try {
    execSync('python3 --version', { timeout: 5000 });
  } catch {
    hasPython = false;
  }
  const implementations = [
    { name: 'pre_tool_use.sh', run: (stdin: string) => runShellHook('pre_tool_use.sh', stdin), executable: 'bash', script: path.join(HOOKS_DIR, 'pre_tool_use.sh') },
    { name: 'pre_tool_use.py', run: (stdin: string) => runPythonHook('pre_tool_use.py', stdin), executable: 'python3', script: path.join(PYTHON_DIR, 'pre_tool_use.py') },
  ].filter(implementation => hasPython || implementation.executable !== 'python3');

  for (const implementation of implementations) {
    test(`${implementation.name} blocks destructive rm forms and allows ordinary ones`, () => {
      const exitCodes = (commands: string[]) => commands.map(command => [
        command,
        implementation.run(makePreToolUseInput('Bash', { command })).exitCode,
      ]);
      assert.deepEqual(exitCodes(DESTRUCTIVE_COMMANDS), DESTRUCTIVE_COMMANDS.map(command => [command, 2]));
      assert.deepEqual(exitCodes(SAFE_COMMANDS), SAFE_COMMANDS.map(command => [command, 0]));
    });

    test(`${implementation.name} reports secret files by name, ignoring case`, async () => {
      const warned = await warnedPaths(
        implementation.executable,
        implementation.script,
        [...SENSITIVE_PATHS, ...ORDINARY_PATHS],
        SENSITIVE_PATHS.length,
      );
      assert.deepEqual(warned, [...SENSITIVE_PATHS].sort());
    });
  }
});

describe('A hook that cannot reach the server spools its event', () => {
  const spooledFiles = () => (existsSync(HOOK_SPOOL_DIR) ? readdirSync(HOOK_SPOOL_DIR).filter(name => name.endsWith('.json')) : []);
  const clearSpool = () => rmSync(HOOK_SPOOL_DIR, { recursive: true, force: true });

  for (const [label, run] of [
    ['shell', () => runShellHook('post_tool_use.sh', makePostToolUseInput('Bash', { command: 'ls -la' }))],
    ['Python', () => runPythonHook('post_tool_use.py', makePostToolUseInput('Bash', { command: 'ls -la' }))],
  ] as const) {
    test(`${label}: the event is written, privately, as one valid event with its own id and time`, async () => {
      clearSpool();
      assert.equal(run().exitCode, 0);
      await waitFor(() => spooledFiles().length === 1);
      const [name] = spooledFiles();
      assert.match(name!, /^\d{16,20}-[A-Za-z0-9._-]+\.json$/);
      assert.equal(statSync(HOOK_SPOOL_DIR).mode & 0o777, 0o700);
      assert.equal(statSync(path.join(HOOK_SPOOL_DIR, name!)).mode & 0o777, 0o600);

      const body = readFileSync(path.join(HOOK_SPOOL_DIR, name!), 'utf8');
      assert.equal(body.trimEnd().includes('\n'), false, 'one line');
      const event = JSON.parse(body) as Record<string, unknown>;
      assert.equal(name!.endsWith(`-${String(event.event_id)}.json`), true, 'named after its event');
      assert.match(String(event.client_timestamp), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/);
      assert.equal(event.tool_name, 'Bash');
      assert.equal(normalizeIngestEvent(event).ok, true, 'the server will accept it');
      clearSpool();
    });
  }

  test('a delivered event carries its id and time, and nothing is spooled', async () => {
    clearSpool();
    const [payload] = await captureHookPayloads([{
      executable: 'bash',
      args: [path.join(HOOKS_DIR, 'post_tool_use.sh')],
      stdin: makePostToolUseInput('Read', { file_path: '/tmp/x' }),
    }]);
    assert.equal(typeof payload?.event_id, 'string');
    assert.equal(typeof payload?.client_timestamp, 'string');
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.deepEqual(spooledFiles(), []);
  });
});
