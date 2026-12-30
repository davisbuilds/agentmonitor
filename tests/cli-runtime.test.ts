import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import Database from 'better-sqlite3';

interface CliRun {
  status: number | null;
  stdout: string;
  stderr: string;
}

interface ChildExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

process.env.AGENTMONITOR_CLAUDE_QUOTA_POLL_ENABLED = 'false';
process.env.AGENTMONITOR_ANTIGRAVITY_QUOTA_POLL_ENABLED = 'false';

const CLI_ENTRYPOINT = process.env.AGENTMONITOR_TEST_CLI_ENTRYPOINT?.trim() || 'src/cli.ts';
// WHY: Lifecycle tests wait on the child's own events. This deadline only stops a hung child; on a
// loaded runner a refusal or shutdown that normally takes 200 ms has taken over 3 s.
const HANG_GUARD_MS = 30_000;

function cliInvocation(args: string[]): string[] {
  const loader = CLI_ENTRYPOINT.endsWith('.ts') ? ['--import', 'tsx'] : [];
  return [...loader, CLI_ENTRYPOINT, ...args];
}

function runCli(args: string[], env: NodeJS.ProcessEnv = process.env): CliRun {
  const result = spawnSync(process.execPath, cliInvocation(args), {
    cwd: process.cwd(),
    env,
    encoding: 'utf8',
    timeout: 10_000,
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

// WHY: Other test files reserve ephemeral ports. Choose outside that range so they cannot claim this
// port between allocation and server startup.
async function allocatePort(): Promise<number> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const port = 20_000 + Math.floor(Math.random() * 12_000);
    const server = net.createServer();
    const free = await new Promise<boolean>((resolve) => {
      server.once('error', () => resolve(false));
      server.listen(port, '127.0.0.1', () => resolve(true));
    });
    if (!free) continue;
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    return port;
  }
  throw new Error('Failed to allocate a test port below the ephemeral range');
}

async function waitForHealth(baseUrl: string, child: ChildProcessWithoutNullStreams, ready = false): Promise<void> {
  const deadline = performance.now() + HANG_GUARD_MS;
  let lastError: unknown;

  for (;;) {
    if (child.exitCode !== null) {
      throw new Error(`serve exited early with ${child.exitCode}`);
    }
    try {
      const res = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(1_000) });
      if (res.ok) {
        if (!ready) return;
        const health = await res.json() as { startup?: { ready?: boolean } };
        if (health.startup?.ready === true) return;
      }
    } catch (error) {
      lastError = error;
    }
    if (performance.now() >= deadline) break;
    await delay(100);
  }

  throw new Error(`Timed out waiting for ${baseUrl}/api/health: ${String(lastError)}`);
}

async function stopChild(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  await waitForChildExit(child).catch(() => undefined);
}

async function waitForChildExit(
  child: ChildProcessWithoutNullStreams,
  timeoutMs = HANG_GUARD_MS,
): Promise<ChildExit> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return { code: child.exitCode, signal: child.signalCode };
  }

  const result = await new Promise<ChildExit | null>((resolve) => {
    // WHY: After the host sleeps, timers run before pending I/O. Waiting one more turn lets an exit
    // that happened during the pause be read before the deadline counts as a hang.
    const timeout = setTimeout(() => setImmediate(() => {
      child.off('close', onClose);
      const exited = child.exitCode !== null || child.signalCode !== null;
      resolve(exited ? { code: child.exitCode, signal: child.signalCode } : null);
    }), timeoutMs);
    const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(timeout);
      resolve({ code, signal });
    };
    child.once('close', onClose);
    if (child.exitCode !== null || child.signalCode !== null) {
      child.off('close', onClose);
      clearTimeout(timeout);
      resolve({ code: child.exitCode, signal: child.signalCode });
    }
  });
  if (result) return result;

  try {
    process.kill(-(child.pid ?? 0), 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
  if (child.exitCode === null && child.signalCode === null) {
    // WHY: A surviving grandchild that inherited stdio keeps `close` pending forever.
    await new Promise<void>((resolve) => child.once('exit', () => resolve()));
  }
  throw new Error(`Child did not exit within ${timeoutMs}ms and required SIGKILL`);
}

function spawnDirectServe(env: NodeJS.ProcessEnv, port: number): ChildProcessWithoutNullStreams {
  return spawn(process.execPath, cliInvocation([
    'serve',
    '--no-portless',
    '--host',
    '127.0.0.1',
    '--port',
    String(port),
    '--no-import',
    '--no-watch',
  ]), {
    cwd: process.cwd(),
    env,
    stdio: 'pipe',
  });
}

function writeFakePortless(dir: string): string {
  const scriptPath = path.join(dir, 'fake-portless.mjs');
  fs.writeFileSync(scriptPath, `
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const args = process.argv.slice(2);
const markerPath = process.env.AGENTMONITOR_PORTLESS_MARKER;
if (!markerPath) throw new Error('Missing AGENTMONITOR_PORTLESS_MARKER');
fs.writeFileSync(markerPath, JSON.stringify(args));

const commandIndex = args.indexOf(process.execPath);
if (commandIndex === -1) throw new Error('Missing child Node command');
const appPortIndex = args.indexOf('--app-port');
const appPort = appPortIndex === -1 ? '' : args[appPortIndex + 1];
const child = spawn(args[commandIndex], args.slice(commandIndex + 1), {
  env: {
    ...process.env,
    PORT: appPort,
    PORTLESS_URL: 'https://agentmonitor.localhost',
  },
  stdio: 'inherit',
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => child.kill(signal));
}

child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 1);
});
`);
  return scriptPath;
}

function writeSlowCodex(dir: string): string {
  const scriptPath = path.join(dir, 'codex');
  fs.writeFileSync(scriptPath, `#!/usr/bin/env node
process.stdin.resume();
setTimeout(() => {
  process.stdout.write(JSON.stringify({ id: 2, result: { account: null } }) + '\\n');
  process.stdout.write(JSON.stringify({
    id: 3,
    result: {
      rateLimits: {
        limitId: 'codex',
        primary: null,
        secondary: null,
      },
    },
  }) + '\\n');
}, 1000);
`);
  fs.chmodSync(scriptPath, 0o755);
  return scriptPath;
}

async function waitForResponseEnd(response: Response): Promise<void> {
  assert.ok(response.body);
  const reader = response.body.getReader();
  while (!(await reader.read()).done) {
    // WHY: Observe an actual shutdown closing the stream, regardless of which messages it sends.
  }
}

async function canOpenTcpConnection(port: number): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const finish = (connected: boolean) => {
      socket.destroy();
      resolve(connected);
    };
    socket.setTimeout(500, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

test('serve starts a runtime that health and status can inspect', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-cli-runtime-'));
  const dbPath = path.join(tempDir, 'runtime.db');
  const port = await allocatePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    AGENTMONITOR_DB_PATH: dbPath,
    AGENTMONITOR_AUTO_IMPORT_MINUTES: '0',
    AGENTMONITOR_PORTLESS_CLI: path.join(tempDir, 'missing-portless-cli.js'),
    PATH: '/usr/bin:/bin',
  };
  const child = spawn(process.execPath, cliInvocation([
    'serve',
    '--no-portless',
    '--host',
    '127.0.0.1',
    '--port',
    String(port),
    '--no-import',
    '--no-watch',
  ]), {
    cwd: process.cwd(),
    env,
    stdio: 'pipe',
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk.toString(); });
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });

  try {
    await waitForHealth(baseUrl, child);

    const health = runCli(['--url', baseUrl, 'health', '--json'], env);
    assert.equal(health.status, 0, health.stderr);
    const healthJson = JSON.parse(health.stdout) as { status?: string; version?: string };
    assert.equal(healthJson.status, 'ok');
    assert.match(healthJson.version ?? '', /^\d+\.\d+\.\d+/);

    const healthHuman = runCli(['--url', baseUrl, 'health'], env);
    assert.equal(healthHuman.status, 0, healthHuman.stderr);
    assert.match(healthHuman.stdout, new RegExp(`v${(healthJson.version ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));

    const status = runCli(['--db-path', dbPath, '--url', baseUrl, 'status', '--json'], env);
    assert.equal(status.status, 0, status.stderr);
    const statusJson = JSON.parse(status.stdout) as {
      url?: string;
      db_path?: string;
      db_exists?: boolean;
      server_reachable?: boolean;
    };
    assert.equal(statusJson.url, baseUrl);
    assert.equal(statusJson.db_path, dbPath);
    assert.equal(statusJson.db_exists, true);
    assert.equal(statusJson.server_reachable, true);
  } finally {
    await stopChild(child);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }

  assert.match(stdout, new RegExp(`AgentMonitor listening on http://127\\.0\\.0\\.1:${port}`));
  assert.equal(stderr, '');
});

test('serve prices usage rows that have no cost yet and labels older costs before readiness', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-runtime-costs-'));
  const dbPath = path.join(tempDir, 'runtime.db');
  const env = { ...process.env, AGENTMONITOR_DB_PATH: dbPath, AGENTMONITOR_AUTO_IMPORT_MINUTES: '0', PATH: '/usr/bin:/bin' };
  try {
    const port = await allocatePort();
    const first = spawnDirectServe(env, port);
    try {
      await waitForHealth(`http://127.0.0.1:${port}`, first);
    } finally {
      await stopChild(first);
    }

    const seed = new Database(dbPath);
    const insert = seed.prepare(`
      INSERT INTO events (event_id, session_id, agent_type, event_type, status, tokens_in, tokens_out,
        model, cost_usd, source, client_timestamp)
      VALUES (?, 's-startup', 'claude_code', 'llm_response', 'success', 1000000, 0, 'claude-sonnet-5', ?, 'import', '2026-09-20T10:00:00Z')
    `);
    insert.run('unpriced', null);
    insert.run('unlabelled', 2);
    seed.close();

    const secondPort = await allocatePort();
    const second = spawnDirectServe(env, secondPort);
    try {
      await waitForHealth(`http://127.0.0.1:${secondPort}`, second, true);
      const check = new Database(dbPath, { readonly: true });
      const rows = check.prepare('SELECT event_id, cost_usd, cost_source FROM events ORDER BY event_id').all();
      check.close();
      assert.deepEqual(rows, [
        { event_id: 'unlabelled', cost_usd: 2, cost_source: 'estimated' },
        { event_id: 'unpriced', cost_usd: 2, cost_source: 'estimated' },
      ]);
    } finally {
      await stopChild(second);
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('serve rejects a second live runtime targeting the same database', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-runtime-owner-cli-'));
  const dbPath = path.join(tempDir, 'runtime.db');
  const firstPort = await allocatePort();
  const secondPort = await allocatePort();
  const env = {
    ...process.env,
    AGENTMONITOR_DB_PATH: dbPath,
    AGENTMONITOR_AUTO_IMPORT_MINUTES: '0',
    PATH: '/usr/bin:/bin',
  };
  const first = spawnDirectServe(env, firstPort);
  let second: ChildProcessWithoutNullStreams | undefined;
  let secondStdout = '';
  let secondStderr = '';

  try {
    await waitForHealth(`http://127.0.0.1:${firstPort}`, first);
    second = spawnDirectServe(env, secondPort);
    const started = new Promise<never>((_resolve, reject) => {
      second?.stdout.on('data', chunk => {
        secondStdout += chunk.toString();
        if (secondStdout.includes('AgentMonitor listening')) {
          reject(new Error(`second runtime started instead of being refused: ${secondStdout}`));
        }
      });
    });
    second.stderr.on('data', chunk => { secondStderr += chunk.toString(); });

    const result = await Promise.race([waitForChildExit(second), started]);
    assert.equal(result.code, 1);
    assert.equal(result.signal, null);
    assert.equal(secondStdout, '');
    assert.match(secondStderr, /Database is already owned by AgentMonitor runtime PID/);
    assert.match(secondStderr, new RegExp(dbPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  } finally {
    if (second) await stopChild(second);
    await stopChild(first);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('SIGTERM stops accepting SSE reconnects and permits immediate same-DB restart', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-runtime-sse-shutdown-'));
  const dbPath = path.join(tempDir, 'runtime.db');
  const port = await allocatePort();
  const env = {
    ...process.env,
    AGENTMONITOR_DB_PATH: dbPath,
    AGENTMONITOR_AUTO_IMPORT_MINUTES: '0',
    PATH: `${tempDir}:${process.env.PATH ?? ''}`,
  };
  writeSlowCodex(tempDir);
  const first = spawnDirectServe(env, port);
  const controller = new AbortController();
  let replacement: ChildProcessWithoutNullStreams | undefined;

  try {
    await waitForHealth(`http://127.0.0.1:${port}`, first);
    const stream = await fetch(`http://127.0.0.1:${port}/api/stream`, {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(HANG_GUARD_MS)]),
    });
    assert.equal(stream.status, 200);

    first.kill('SIGTERM');
    await waitForResponseEnd(stream);
    assert.equal(
      await canOpenTcpConnection(port),
      false,
      'runtime accepted a reconnect after beginning shutdown',
    );
    const stopped = await waitForChildExit(first);
    assert.equal(stopped.code, 0);
    assert.equal(stopped.signal, null);

    replacement = spawnDirectServe(env, port);
    await waitForHealth(`http://127.0.0.1:${port}`, replacement);
  } finally {
    controller.abort();
    if (replacement) await stopChild(replacement);
    await stopChild(first);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('serve stores the ingest outcomes it holds in memory when it stops', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-runtime-outcomes-'));
  const dbPath = path.join(tempDir, 'runtime.db');
  const port = await allocatePort();
  const child = spawnDirectServe({ ...process.env, AGENTMONITOR_DB_PATH: dbPath, AGENTMONITOR_AUTO_IMPORT_MINUTES: '0' }, port);

  try {
    await waitForHealth(`http://127.0.0.1:${port}`, child);
    const posted = await fetch(`http://127.0.0.1:${port}/api/otel/v1/logs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        resourceLogs: [{
          resource: { attributes: [{ key: 'service.name', value: { stringValue: 'codex_exec' } }] },
          scopeLogs: [{ logRecords: [{ timeUnixNano: '1798000000000000000', attributes: [{ key: 'event.name', value: { stringValue: 'codex.startup_phase' } }] }] }],
        }],
      }),
      signal: AbortSignal.timeout(HANG_GUARD_MS),
    });
    assert.equal(posted.status, 200);

    child.kill('SIGTERM');
    assert.equal((await waitForChildExit(child)).code, 0);

    const db = new Database(dbPath, { readonly: true });
    try {
      assert.deepEqual(db.prepare('SELECT harness, channel, name, outcome, count FROM harness_ingest_outcomes').all(), [
        { harness: 'codex', channel: 'otel_log', name: 'codex.startup_phase', outcome: 'unmapped', count: 1 },
      ]);
    } finally {
      db.close();
    }
  } finally {
    await stopChild(child);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('different databases can run concurrently', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-runtime-independent-db-'));
  const firstPort = await allocatePort();
  const secondPort = await allocatePort();
  const baseEnv = {
    ...process.env,
    AGENTMONITOR_AUTO_IMPORT_MINUTES: '0',
    PATH: '/usr/bin:/bin',
  };
  const first = spawnDirectServe({
    ...baseEnv,
    AGENTMONITOR_DB_PATH: path.join(tempDir, 'first.db'),
  }, firstPort);
  const second = spawnDirectServe({
    ...baseEnv,
    AGENTMONITOR_DB_PATH: path.join(tempDir, 'second.db'),
  }, secondPort);

  try {
    await Promise.all([
      waitForHealth(`http://127.0.0.1:${firstPort}`, first),
      waitForHealth(`http://127.0.0.1:${secondPort}`, second),
    ]);
  } finally {
    await Promise.all([stopChild(first), stopChild(second)]);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('a failed HTTP bind releases database ownership for a later startup', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-runtime-bind-failure-'));
  const dbPath = path.join(tempDir, 'runtime.db');
  const port = await allocatePort();
  const blocker = net.createServer();
  await new Promise<void>((resolve) => blocker.listen(port, '127.0.0.1', resolve));
  const env = {
    ...process.env,
    AGENTMONITOR_DB_PATH: dbPath,
    AGENTMONITOR_AUTO_IMPORT_MINUTES: '0',
    PATH: '/usr/bin:/bin',
  };
  const failed = spawnDirectServe(env, port);
  let replacement: ChildProcessWithoutNullStreams | undefined;

  try {
    const result = await waitForChildExit(failed);
    assert.equal(result.code, 1);
    assert.equal(result.signal, null);

    await new Promise<void>((resolve, reject) => blocker.close(error => error ? reject(error) : resolve()));
    replacement = spawnDirectServe(env, port);
    await waitForHealth(`http://127.0.0.1:${port}`, replacement);
  } finally {
    if (blocker.listening) {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
    if (replacement) await stopChild(replacement);
    await stopChild(failed);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('serve runs direct HTTP by default without invoking Portless, and opts in via --portless', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-portless-runtime-'));
  const dbPath = path.join(tempDir, 'runtime.db');
  const markerPath = path.join(tempDir, 'portless-args.json');
  const portlessCli = writeFakePortless(tempDir);
  const directPort = await allocatePort();
  const portlessPort = await allocatePort();
  const env = {
    ...process.env,
    AGENTMONITOR_DB_PATH: dbPath,
    AGENTMONITOR_AUTO_IMPORT_MINUTES: '0',
    AGENTMONITOR_PORTLESS_CLI: portlessCli,
    AGENTMONITOR_PORTLESS_MARKER: markerPath,
    // WHY: Installed quota providers can start background RPCs that change shutdown behavior on the
    // developer’s host.
    PATH: '/usr/bin:/bin',
  };

  const directChild = spawn(process.execPath, cliInvocation([
    'serve',
    '--host',
    '127.0.0.1',
    '--port',
    String(directPort),
    '--no-import',
    '--no-watch',
  ]), {
    cwd: process.cwd(),
    env,
    stdio: 'pipe',
  });
  try {
    await waitForHealth(`http://127.0.0.1:${directPort}`, directChild);
    assert.equal(fs.existsSync(markerPath), false, 'bare serve must not invoke Portless by default');
  } finally {
    await stopChild(directChild);
  }

  const conflicting = runCli(['serve', '--portless', '--no-portless']);
  assert.equal(conflicting.status, 2);
  assert.match(conflicting.stderr, /Cannot pass both --portless and --no-portless/);

  const child = spawn(process.execPath, cliInvocation([
    'serve',
    '--portless',
    '--host',
    '127.0.0.1',
    '--port',
    String(portlessPort),
    '--no-import',
    '--no-watch',
  ]), {
    cwd: process.cwd(),
    env,
    stdio: 'pipe',
    // WHY: A hung shutdown leaves Portless and the runtime behind it; their own process group lets
    // the hang guard kill all three.
    detached: true,
  });
  let stdout = '';
  child.stdout.on('data', chunk => { stdout += chunk.toString(); });

  try {
    await waitForHealth(`http://127.0.0.1:${portlessPort}`, child);
    assert.equal(fs.existsSync(markerPath), true, 'Portless wrapper was not invoked');
    const portlessArgs = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as string[];
    assert.deepEqual(portlessArgs.slice(0, 4), [
      '--name',
      'agentmonitor',
      '--app-port',
      String(portlessPort),
    ]);
    assert.equal(portlessArgs.includes('--no-portless'), true);
    assert.equal(portlessArgs.includes('--portless'), false);

    child.kill('SIGTERM');
    const stopped = await waitForChildExit(child);
    assert.deepEqual(stopped, { code: 0, signal: null }, 'Portless-backed serve should shut down cleanly');
  } finally {
    await stopChild(child);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }

  assert.match(stdout, /Dashboard: https:\/\/agentmonitor\.localhost\/app\//);
});

test('health exits 3 when the server is unavailable', () => {
  const result = runCli(['--url', 'http://127.0.0.1:1', 'health']);

  assert.equal(result.status, 3);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /Cannot reach http:\/\/127\.0\.0\.1:1\/api\/health/);
});

test('status reports unavailable servers without failing the command', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-cli-status-'));
  const dbPath = path.join(tempDir, 'status.db');

  try {
    const result = runCli(['--db-path', dbPath, '--url', 'http://127.0.0.1:1', 'status', '--json']);

    assert.equal(result.status, 0, result.stderr);
    const parsed = JSON.parse(result.stdout) as { db_exists?: boolean; server_reachable?: boolean };
    assert.equal(parsed.db_exists, false);
    assert.equal(parsed.server_reachable, false);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('serve --no-watch with auto-import writes a rollback copy before upgrading stale import_state rows', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-cli-nowatch-rollback-'));
  const dbPath = path.join(tempDir, 'agentmonitor.db');
  const codexHome = path.join(tempDir, 'codex');
  const claudeDir = path.join(tempDir, 'claude');
  const antigravityDir = path.join(tempDir, 'antigravity');
  const codexSessions = path.join(codexHome, 'sessions', '2026', '11', '01');
  fs.mkdirSync(codexSessions, { recursive: true });
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.mkdirSync(antigravityDir, { recursive: true });
  const codexId = '019f5555-0000-7000-8000-000000000001';
  const codexFile = path.join(codexSessions, `rollout-2026-11-01T10-00-00-${codexId}.jsonl`);
  fs.writeFileSync(
    codexFile,
    `${JSON.stringify({
      type: 'session_meta',
      timestamp: '2026-11-01T10:00:00.000Z',
      payload: { id: codexId, cwd: '/tmp/nowatch', source: 'cli' },
    })}\n`,
  );

  const seed = runCli(['--db-path', dbPath, 'import', '--source', 'codex', '--codex-dir', codexHome, '--json'], {
    ...process.env,
    AGENTMONITOR_CLAUDE_DIR: claudeDir,
    CODEX_HOME: codexHome,
    AGENTMONITOR_ANTIGRAVITY_DIR: antigravityDir,
  });
  assert.equal(seed.status, 0, seed.stderr);
  const db = new Database(dbPath);
  try {
    db.prepare('UPDATE import_state SET parser_version = 1 WHERE file_path = ?').run(path.resolve(codexFile));
  } finally {
    db.close();
  }

  const port = await allocatePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, cliInvocation([
    'serve',
    '--host',
    '127.0.0.1',
    '--port',
    String(port),
    '--no-watch',
    '--no-portless',
  ]), {
    cwd: process.cwd(),
    env: {
      ...process.env,
      AGENTMONITOR_DB_PATH: dbPath,
      AGENTMONITOR_AUTO_IMPORT_MINUTES: '1',
      AGENTMONITOR_CLAUDE_DIR: claudeDir,
      CODEX_HOME: codexHome,
      AGENTMONITOR_ANTIGRAVITY_DIR: antigravityDir,
      PATH: '/usr/bin:/bin',
    },
    stdio: 'pipe',
  });

  try {
    await waitForHealth(baseUrl, child, true);
    const rollbackPath = path.join(tempDir, 'backups', 'rollback.db');
    assert.equal(fs.existsSync(rollbackPath), true, 'expected rollback.db before auto-import upgrade under --no-watch');
  } finally {
    await stopChild(child);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('watched serve blocks auto-import scheduling when parser-upgrade rollback backup fails', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-cli-watch-backup-fail-'));
  const dbPath = path.join(tempDir, 'agentmonitor.db');
  const codexHome = path.join(tempDir, 'codex');
  const claudeDir = path.join(tempDir, 'claude');
  const antigravityDir = path.join(tempDir, 'antigravity');
  const codexSessions = path.join(codexHome, 'sessions', '2026', '11', '01');
  fs.mkdirSync(codexSessions, { recursive: true });
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.mkdirSync(antigravityDir, { recursive: true });
  const codexId = '019f5555-0000-7000-8000-000000000002';
  const codexFile = path.join(codexSessions, `rollout-2026-11-01T10-00-00-${codexId}.jsonl`);
  fs.writeFileSync(
    codexFile,
    `${JSON.stringify({
      type: 'session_meta',
      timestamp: '2026-11-01T10:00:00.000Z',
      payload: { id: codexId, cwd: '/tmp/watchfail', source: 'cli' },
    })}\n`,
  );

  const seed = runCli(['--db-path', dbPath, 'import', '--source', 'codex', '--codex-dir', codexHome, '--json'], {
    ...process.env,
    AGENTMONITOR_CLAUDE_DIR: claudeDir,
    CODEX_HOME: codexHome,
    AGENTMONITOR_ANTIGRAVITY_DIR: antigravityDir,
  });
  assert.equal(seed.status, 0, seed.stderr);
  const db = new Database(dbPath);
  try {
    db.prepare('UPDATE import_state SET parser_version = 1 WHERE file_path = ?').run(path.resolve(codexFile));
  } finally {
    db.close();
  }

  fs.writeFileSync(path.join(tempDir, 'backups'), 'block-backup-dir');

  const port = await allocatePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let stdout = '';
  let stderr = '';
  const child = spawn(process.execPath, cliInvocation([
    'serve',
    '--host',
    '127.0.0.1',
    '--port',
    String(port),
    '--no-portless',
  ]), {
    cwd: process.cwd(),
    env: {
      ...process.env,
      AGENTMONITOR_DB_PATH: dbPath,
      AGENTMONITOR_AUTO_IMPORT_MINUTES: '1',
      AGENTMONITOR_CLAUDE_DIR: claudeDir,
      CODEX_HOME: codexHome,
      AGENTMONITOR_ANTIGRAVITY_DIR: antigravityDir,
      PATH: '/usr/bin:/bin',
    },
    stdio: 'pipe',
  });
  child.stdout.on('data', chunk => { stdout += chunk.toString(); });
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });

  try {
    await waitForHealth(baseUrl, child, false);
    const deadline = performance.now() + 5_000;
    let healthError: string | null = null;
    while (performance.now() < deadline) {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) {
        const body = await res.json() as { startup?: { error?: string | null } };
        if (body.startup?.error) {
          healthError = body.startup.error;
          break;
        }
      }
      await delay(50);
    }
    assert.ok(healthError, `expected warmup error when backups dir is blocked; stderr=${stderr}`);
    assert.doesNotMatch(stdout, /Auto-import: every/, 'auto-import timer must not be scheduled when backup fails');
  } finally {
    await stopChild(child);
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
