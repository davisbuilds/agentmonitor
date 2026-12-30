import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test, { after, describe } from 'node:test';
import { parseCli } from '../src/cli/args.js';
import { dispatchCommand } from '../src/cli/commands.js';
import { registerServiceCommands } from '../src/cli/commands/service.js';
import {
  buildServiceSpec,
  installService,
  PATH_LIST_SETTINGS,
  PATH_SETTINGS,
  restartService,
  serviceStatus,
  startService,
  stopService,
  uninstallService,
  type CommandResult,
  type LaunchdHost,
} from '../src/cli/launchd.js';
import { CliError } from '../src/cli/errors.js';
import { SERVICE_LABEL } from '../src/util/service-context.js';
import { acquireRuntimeOwnership } from '../src/runtime-ownership.js';

const onMac = process.platform === 'darwin';

const fixtureRoots: string[] = [];
after(() => {
  for (const root of fixtureRoots) fs.rmSync(root, { recursive: true, force: true });
});

/** A temp home, a built-looking install, and a launchctl that keeps its state in memory. */
function fixture(options: { platform?: NodeJS.Platform; servicePid?: number } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'amon-launchd-'));
  fixtureRoots.push(root);
  const home = path.join(root, 'home');
  const install = path.join(root, 'install & co');
  fs.mkdirSync(path.join(install, 'dist'), { recursive: true });
  fs.mkdirSync(home);
  const entryScript = path.join(install, 'dist', 'cli.js');
  fs.writeFileSync(entryScript, '');
  const dbPath = path.join(root, 'data', 'agentmonitor.db');
  fs.mkdirSync(path.dirname(dbPath));

  const calls: string[][] = [];
  const service = {
    loaded: false, alive: false, pid: options.servicePid ?? 4242, stopDelayMs: 0,
    plistReadable: true,
    onStopped: () => {}, aliveAtBootstrap: [] as boolean[],
  };
  const run = (command: string, args: string[]): CommandResult => {
    if (command === 'plutil') {
      if (!service.plistReadable) return { status: 1, stdout: '', stderr: 'Cannot read plist' };
      assert.deepEqual(args.slice(0, 4), ['-convert', 'json', '-o', '-']);
      const result = spawnSync('python3', ['-c', 'import json, plistlib, sys; print(json.dumps(plistlib.loads(sys.stdin.buffer.read())))'], {
        input: fs.readFileSync(args[4]!), encoding: 'utf8',
      });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      return { status: result.status, stdout: result.stdout, stderr: result.stderr };
    }
    calls.push([command, ...args]);
    const [verb] = args;
    if (verb === 'print') {
      return service.loaded
        ? { status: 0, stdout: [
          `${SERVICE_LABEL} = {`,
          service.alive ? `\tstate = running\n\tpid = ${service.pid}` : '\tstate = not running',
          '\tlast exit code = 0',
          '}',
        ].join('\n'), stderr: '' }
        : { status: 113, stdout: '', stderr: 'Could not find service' };
    }
    if (verb === 'bootout') {
      service.loaded = false;
      const stop = () => {
        service.alive = false;
        service.onStopped();
      };
      if (service.stopDelayMs > 0) setTimeout(stop, service.stopDelayMs).unref();
      else stop();
    }
    if (verb === 'bootstrap') {
      service.loaded = true;
      service.aliveAtBootstrap.push(service.alive);
      service.alive = true;
    }
    if (verb === 'kickstart') service.alive = true;
    return { status: 0, stdout: '', stderr: '' };
  };
  const host: LaunchdHost = {
    platform: options.platform ?? 'darwin', uid: 501, home, run,
    isAlive: pid => pid === service.pid && service.alive,
    stopTimeoutMs: 2_000,
  };
  const env = {
    PATH: '/opt/homebrew/bin:/usr/bin',
    HOME: home,
    CODEX_HOME: '/somewhere/.codex',
    AGENTMONITOR_DB_PATH: dbPath,
    AGENTMONITOR_EXECUTIONS_DIR: '/state/executions',
    AGENTMONITOR_OPENAI_API_KEY: 'sk-not-recorded',
    AGENTMONITOR_WAREHOUSE_DSN: 'postgres://user:pw@host/db',
    AGENTMONITOR_PORTLESS_CLI: '/test/seam',
    AGENTMONITOR_TEST_CLI_ENTRYPOINT: 'dist/cli.js',
    OPENAI_API_KEY: 'sk-not-recorded-either',
  };
  const spec = () => buildServiceSpec({ host, nodePath: '/usr/local/bin/node', entryScript, env, cwd: root });
  const plistJson = (file: string) => JSON.parse(
    spawnSync('plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8' }).stdout,
  ) as Record<string, unknown>;
  return { root, home, install, entryScript, dbPath, calls, service, host, env, spec, plistJson };
}

describe('amon service (launchd)', () => {
  test('records PATH and the AGENTMONITOR_* settings in effect, but no secret and no test seam', () => {
    const { spec, install, entryScript } = fixture();
    const built = spec();
    assert.deepEqual(built.environment, {
      AGENTMONITOR_DB_PATH: built.dbPath,
      AGENTMONITOR_EXECUTIONS_DIR: '/state/executions',
      CODEX_HOME: '/somewhere/.codex',
      PATH: '/opt/homebrew/bin:/usr/bin',
    });
    assert.deepEqual(built.skippedSecrets, ['AGENTMONITOR_OPENAI_API_KEY', 'AGENTMONITOR_WAREHOUSE_DSN']);
    assert.deepEqual(built.programArguments, ['/usr/local/bin/node', fs.realpathSync(entryScript), 'serve', '--no-portless']);
    assert.equal(built.workingDirectory, fs.realpathSync(install));
  });

  test('resolves a relative database path against the shell that installs, not the install root', () => {
    const { host, entryScript, root, env } = fixture();
    const built = buildServiceSpec({
      host, nodePath: 'node', entryScript, env: { ...env, AGENTMONITOR_DB_PATH: 'elsewhere/my.db' }, cwd: root,
    });
    assert.equal(built.environment.AGENTMONITOR_DB_PATH, path.join(root, 'elsewhere', 'my.db'));
    assert.equal(built.dbPath, path.join(root, 'elsewhere', 'my.db'));
  });

  test('pins every relative or ~ path setting to what it meant in the installing shell', () => {
    const { host, entryScript, root, env, home } = fixture();
    const built = buildServiceSpec({
      host, nodePath: 'node', entryScript, cwd: root, env: {
        ...env,
        AGENTMONITOR_PROJECTS_DIR: 'projects',
        AGENTMONITOR_CLAUDE_DIR: '~/claude',
        AGENTMONITOR_ANTIGRAVITY_DIR: 'agy-history',
        AGENTMONITOR_EXECUTIONS_DIR: '/abs/executions',
        AGENTMONITOR_USAGE_BUDGETS_PATH: './config/budgets.json',
        AGENTMONITOR_SKILL_CATALOG_DIRS: ['skills', '~/more-skills', '/abs/skills'].join(path.delimiter),
        AGENTMONITOR_GIT_EXCLUDE_DIRS: ['reference', '~/mirrors'].join(path.delimiter),
        CODEX_HOME: 'codex-home',
        CLAUDE_CONFIG_DIR: '~/claude-home',
      },
    });
    assert.equal(built.environment.AGENTMONITOR_PROJECTS_DIR, path.join(root, 'projects'));
    assert.equal(built.environment.AGENTMONITOR_CLAUDE_DIR, path.join(home, 'claude'));
    assert.equal(built.environment.AGENTMONITOR_ANTIGRAVITY_DIR, path.join(root, 'agy-history'));
    assert.equal(built.environment.AGENTMONITOR_EXECUTIONS_DIR, '/abs/executions');
    assert.equal(built.environment.AGENTMONITOR_USAGE_BUDGETS_PATH, path.join(root, 'config', 'budgets.json'));
    assert.equal(
      built.environment.AGENTMONITOR_SKILL_CATALOG_DIRS,
      [path.join(root, 'skills'), path.join(home, 'more-skills'), '/abs/skills'].join(path.delimiter),
    );
    assert.equal(built.environment.CODEX_HOME, path.join(root, 'codex-home'));
    assert.equal(built.environment.CLAUDE_CONFIG_DIR, path.join(home, 'claude-home'));
    assert.equal(built.environment.AGENTMONITOR_GIT_EXCLUDE_DIRS, [path.join(root, 'reference'), path.join(home, 'mirrors')].join(path.delimiter));
  });

  test('records an absolute CLAUDE_CONFIG_DIR exactly as written', () => {
    const { host, entryScript, root, env } = fixture();
    const built = buildServiceSpec({
      host, nodePath: 'node', entryScript, cwd: root, env: { ...env, CLAUDE_CONFIG_DIR: '/abs/claude-home/' },
    });
    assert.equal(built.environment.CLAUDE_CONFIG_DIR, '/abs/claude-home/');
  });

  test('records the Claude sign-in file path in the installed plist, pinned like other paths', { skip: !onMac }, async () => {
    const { host, entryScript, root, env, home, plistJson } = fixture();
    const built = buildServiceSpec({
      host, nodePath: 'node', entryScript, cwd: root, env: { ...env, AGENTMONITOR_CLAUDE_SIGNIN_FILE: '~/private/claude-token.env' },
    });
    assert.equal(built.environment.AGENTMONITOR_CLAUDE_SIGNIN_FILE, path.join(home, 'private', 'claude-token.env'));
    assert.deepEqual(built.skippedSecrets, ['AGENTMONITOR_OPENAI_API_KEY', 'AGENTMONITOR_WAREHOUSE_DSN']);
    await installService(host, built);
    assert.equal((plistJson(built.plistPath).EnvironmentVariables as Record<string, string>).AGENTMONITOR_CLAUDE_SIGNIN_FILE,
      path.join(home, 'private', 'claude-token.env'));
  });

  test('knows every path setting the server reads', () => {
    const configSource = ['config.ts', 'history-roots.ts']
      .map(file => fs.readFileSync(path.join(import.meta.dirname, '..', 'src', file), 'utf8')).join('\n');
    const names = new Set([...configSource.matchAll(/env\.((?:AGENTMONITOR_[A-Z0-9_]+)|CODEX_HOME)\b/g)].map(m => m[1]!));
    const pathNames = [...names].filter(name => /(_DIRS?|_PATH|_FILE)$/.test(name) || name === 'CODEX_HOME');
    assert.ok(pathNames.length >= 5, `detector found ${pathNames.join(', ')}`);
    for (const name of pathNames) {
      assert.ok(PATH_SETTINGS.has(name) || PATH_LIST_SETTINGS.has(name), `${name} is a path the service would not pin`);
    }
  });

  test('refuses to install from source or from a script outside dist/', () => {
    const { host, install, env, root } = fixture();
    for (const name of ['src/cli.ts', 'scripts/cli.js']) {
      const script = path.join(install, name);
      fs.mkdirSync(path.dirname(script), { recursive: true });
      fs.writeFileSync(script, '');
      assert.throws(
        () => buildServiceSpec({ host, nodePath: 'node', entryScript: script, env, cwd: root }),
        /runs the built CLI/,
        name,
      );
    }
  });

  test('writes a valid plist that restarts a crashed server but not a stopped one', { skip: !onMac }, async () => {
    const { host, spec, plistJson, calls } = fixture();
    const built = spec();
    await installService(host, built);

    const lint = spawnSync('plutil', ['-lint', built.plistPath], { encoding: 'utf8' });
    assert.equal(lint.status, 0, lint.stdout + lint.stderr);
    const plist = plistJson(built.plistPath);
    assert.equal(plist.Label, SERVICE_LABEL);
    assert.deepEqual(plist.ProgramArguments, built.programArguments, 'paths with & survive escaping');
    assert.deepEqual(plist.EnvironmentVariables, built.environment);
    assert.deepEqual(plist.KeepAlive, { SuccessfulExit: false });
    assert.equal(plist.RunAtLoad, true);
    assert.equal(plist.StandardErrorPath, built.logPath);
    assert.ok(fs.statSync(path.dirname(built.logPath)).isDirectory());
    assert.doesNotMatch(fs.readFileSync(built.plistPath, 'utf8'), /sk-not-recorded|user:pw/);
    assert.deepEqual(calls.at(-1), ['launchctl', 'bootstrap', 'gui/501', built.plistPath]);
  });

  test('refuses while a server the service does not run owns the database', async () => {
    const { host, spec, dbPath, calls } = fixture();
    const built = spec();
    const owner = acquireRuntimeOwnership(dbPath);
    try {
      await assert.rejects(installService(host, built), /already serves/);
      assert.equal(fs.existsSync(built.plistPath), false);
      assert.ok(!calls.some(call => call[1] === 'bootstrap'));
    } finally {
      owner.release();
    }
  });

  test('a reinstall stops the service and waits for its server to exit before starting the new one', async () => {
    const { host, spec, dbPath, calls, service } = fixture({ servicePid: process.pid });
    const built = spec();
    await installService(host, built);
    const owner = acquireRuntimeOwnership(dbPath);
    service.stopDelayMs = 200;
    service.onStopped = () => owner.release();
    calls.length = 0;

    await installService(host, built);
    assert.deepEqual(calls.map(call => call[1]), ['print', 'bootout', 'bootstrap']);
    assert.deepEqual(service.aliveAtBootstrap, [false, false], 'the new server never starts beside the old one');
  });

  test('a reinstall onto another database still waits for the old server, which holds the port', async () => {
    const { host, spec, entryScript, env, root, service } = fixture();
    await installService(host, spec());
    service.stopDelayMs = 200;
    const moved = buildServiceSpec({
      host, nodePath: 'node', entryScript, cwd: root, env: { ...env, AGENTMONITOR_DB_PATH: path.join(root, 'other.db') },
    });
    await installService(host, moved);
    assert.deepEqual(service.aliveAtBootstrap, [false, false]);
  });

  test('gives up, without starting a second server, when the old one does not exit', async () => {
    const { host, spec, service, calls } = fixture();
    await installService(host, spec());
    service.stopDelayMs = 60_000;
    host.stopTimeoutMs = 300;
    calls.length = 0;
    await assert.rejects(installService(host, spec()), /did not exit/);
    assert.ok(!calls.some(call => call[1] === 'bootstrap'));
  });

  test('restart kicks a loaded service and reports a missing one as not found', async () => {
    const { host, spec, calls } = fixture();
    assert.throws(() => restartService(host), (error: unknown) => error instanceof CliError && error.exitCode === 4);
    await installService(host, spec());
    assert.equal(restartService(host), 'restarted');
    assert.deepEqual(calls.at(-1), ['launchctl', 'kickstart', '-k', `gui/501/${SERVICE_LABEL}`]);
  });

  test('stop unloads the service, keeps its plist, and waits for its server to exit', async () => {
    const { host, spec, service, calls } = fixture();
    const built = spec();
    await installService(host, built);
    service.stopDelayMs = 200;
    calls.length = 0;

    assert.equal(await stopService(host), 'stopped');
    assert.deepEqual(calls.map(call => call.slice(1)), [
      ['print', `gui/501/${SERVICE_LABEL}`],
      ['bootout', `gui/501/${SERVICE_LABEL}`],
    ]);
    assert.equal(service.alive, false, 'returns only once the server has exited');
    assert.equal(fs.existsSync(built.plistPath), true);
    const status = serviceStatus(host);
    assert.equal(status.installed, true);
    assert.equal(status.loaded, false);
  });

  test('stop says when the service is already stopped, and reports a missing one as not found', async () => {
    const { host, spec, calls } = fixture();
    await assert.rejects(stopService(host), (error: unknown) => error instanceof CliError && error.exitCode === 4);
    await installService(host, spec());
    await stopService(host);
    calls.length = 0;
    assert.equal(await stopService(host), 'already-stopped');
    assert.ok(!calls.some(call => call[1] === 'bootout'));
  });

  test('stop gives up when the server does not exit', async () => {
    const { host, spec, service } = fixture();
    await installService(host, spec());
    service.stopDelayMs = 60_000;
    host.stopTimeoutMs = 300;
    await assert.rejects(stopService(host), /did not exit/);
  });

  test('restart starts a stopped service from its plist', async () => {
    const { host, spec, calls } = fixture();
    const built = spec();
    await installService(host, built);
    await stopService(host);
    calls.length = 0;

    assert.equal(restartService(host), 'started');
    assert.deepEqual(calls.at(-1), ['launchctl', 'bootstrap', 'gui/501', built.plistPath]);
    assert.equal(serviceStatus(host).loaded, true);
  });

  test('start bootstraps an installed stopped service and leaves a repeat invocation running', async () => {
    const { host, spec, calls, service } = fixture();
    const built = spec();
    await installService(host, built);
    await stopService(host);
    calls.length = 0;

    assert.equal(startService(host), 'started');
    assert.equal(service.alive, true);
    assert.deepEqual(calls, [
      ['launchctl', 'print', `gui/501/${SERVICE_LABEL}`],
      ['launchctl', 'bootstrap', 'gui/501', built.plistPath],
    ]);

    calls.length = 0;
    const owner = acquireRuntimeOwnership(built.dbPath);
    try {
      assert.equal(startService(host), 'already-running');
      assert.deepEqual(calls, [['launchctl', 'print', `gui/501/${SERVICE_LABEL}`]]);
    } finally {
      owner.release();
    }
  });

  test('start kicks a loaded service without a PID without replacing any process', async () => {
    const { host, spec, calls, service } = fixture();
    await installService(host, spec());
    service.alive = false;
    calls.length = 0;

    assert.equal(startService(host), 'started');
    assert.deepEqual(calls, [
      ['launchctl', 'print', `gui/501/${SERVICE_LABEL}`],
      ['launchctl', 'kickstart', `gui/501/${SERVICE_LABEL}`],
    ]);
    assert.equal(service.alive, true);
  });

  for (const loaded of [false, true]) {
    test(`start refuses a conflicting database owner when the service is ${loaded ? 'loaded without a PID' : 'unloaded'}`, async () => {
      const { host, spec, dbPath, calls, service } = fixture();
      await installService(host, spec());
      service.loaded = loaded;
      service.alive = false;
      const owner = acquireRuntimeOwnership(dbPath);
      try {
        calls.length = 0;
        assert.throws(() => startService(host), /already serves .*`amon service start`/);
        assert.deepEqual(calls, [['launchctl', 'print', `gui/501/${SERVICE_LABEL}`]]);
      } finally {
        owner.release();
      }
    });
  }

  test('start reports a missing installation without asking launchd to start it', () => {
    const { host, calls } = fixture();
    assert.throws(() => startService(host), (error: unknown) => error instanceof CliError && error.exitCode === 4);
    assert.deepEqual(calls, [['launchctl', 'print', `gui/501/${SERVICE_LABEL}`]]);
  });

  test('start refuses to bootstrap without a readable installed database path', async () => {
    const { host, spec, service, calls } = fixture();
    await installService(host, spec());
    await stopService(host);
    service.plistReadable = false;
    calls.length = 0;

    assert.throws(() => startService(host), /Cannot determine the installed service's database path/);
    assert.deepEqual(calls, [['launchctl', 'print', `gui/501/${SERVICE_LABEL}`]]);
  });

  test('the service CLI returns start outcomes and tells operators how to start the stopped service', async () => {
    const { host, spec, service, dbPath } = fixture();
    await installService(host, spec());
    await stopService(host);
    registerServiceCommands(() => host);

    async function invoke(...args: string[]) {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const parsed = parseCli(['node', 'amon', '--db-path', path.join(path.dirname(dbPath), 'elsewhere.db'), 'service', ...args]);
      await dispatchCommand({ ...parsed, io: { stdout, stderr } }, parsed.args);
      assert.equal(stderr.read(), null);
      return stdout.read()?.toString();
    }

    assert.match(await invoke('status') ?? '', /Start it with `amon service start`/);
    assert.equal(await invoke('start'), 'Started the AgentMonitor service.\n');
    assert.deepEqual(JSON.parse((await invoke('start', '--json'))!), { outcome: 'already-running' });
    assert.equal(await invoke('start'), 'The AgentMonitor service is already running.\n');
    service.alive = false;
    assert.match(await invoke('status') ?? '', /Start it with `amon service start`/);
    assert.deepEqual(JSON.parse((await invoke('start', '--json'))!), { outcome: 'started' });
    assert.match(await invoke('stop') ?? '', /`amon service start` starts it again/);
  });

  test('restart of a stopped service refuses while another server owns its database', async () => {
    const { host, spec, dbPath, calls } = fixture();
    await installService(host, spec());
    await stopService(host);
    const owner = acquireRuntimeOwnership(dbPath);
    try {
      calls.length = 0;
      assert.throws(() => restartService(host), /already serves/);
      assert.ok(!calls.some(call => call[1] === 'bootstrap'));
    } finally {
      owner.release();
    }
  });

  test('with no database configured, a git checkout names the default under the install while a packaged install names user state', () => {
    const { host, entryScript, env, root, install } = fixture();
    const { AGENTMONITOR_DB_PATH: _recorded, ...withoutDb } = env;
    const packaged = buildServiceSpec({ host, nodePath: 'node', entryScript, cwd: root, env: withoutDb });
    assert.equal(packaged.dbPath, path.join(host.home, '.local', 'state', 'agentmonitor', 'agentmonitor.db'));

    const withRelativeXdg = buildServiceSpec({
      host,
      nodePath: 'node',
      entryScript,
      cwd: root,
      env: { ...withoutDb, XDG_STATE_HOME: 'relative/state' },
    });
    assert.equal(withRelativeXdg.environment.XDG_STATE_HOME, undefined);
    assert.equal(withRelativeXdg.dbPath, path.join(host.home, '.local', 'state', 'agentmonitor', 'agentmonitor.db'));

    const absXdg = path.join(root, 'custom-xdg');
    const withAbsXdg = buildServiceSpec({
      host,
      nodePath: 'node',
      entryScript,
      cwd: root,
      env: { ...withoutDb, XDG_STATE_HOME: absXdg },
    });
    assert.equal(withAbsXdg.environment.XDG_STATE_HOME, absXdg);
    assert.equal(withAbsXdg.dbPath, path.join(absXdg, 'agentmonitor', 'agentmonitor.db'));

    fs.mkdirSync(path.join(install, '.git'));
    const checkout = buildServiceSpec({ host, nodePath: 'node', entryScript, cwd: root, env: withoutDb });
    assert.equal(checkout.dbPath, path.join(fs.realpathSync(install), 'data', 'agentmonitor.db'));
  });

  test('restart of a stopped service checks the default database under the install or user state when none is recorded', async () => {
    const { host, entryScript, env, root, install, calls } = fixture();
    const { AGENTMONITOR_DB_PATH: _recorded, ...withoutDb } = env;
    await installService(host, buildServiceSpec({ host, nodePath: 'node', entryScript, cwd: root, env: withoutDb }));
    await stopService(host);
    const packagedDb = path.join(host.home, '.local', 'state', 'agentmonitor', 'agentmonitor.db');
    fs.mkdirSync(path.dirname(packagedDb), { recursive: true });
    const packagedOwner = acquireRuntimeOwnership(packagedDb);
    try {
      calls.length = 0;
      assert.throws(() => restartService(host), /already serves/);
      assert.ok(!calls.some(call => call[1] === 'bootstrap'));
    } finally {
      packagedOwner.release();
    }

    fs.mkdirSync(path.join(install, '.git'));
    fs.mkdirSync(path.join(install, 'data'));
    const checkoutOwner = acquireRuntimeOwnership(path.join(install, 'data', 'agentmonitor.db'));
    try {
      calls.length = 0;
      assert.throws(() => restartService(host), /already serves/);
      assert.ok(!calls.some(call => call[1] === 'bootstrap'));
    } finally {
      checkoutOwner.release();
    }
  });

  test('uninstall stops the service and removes its plist, and says when there was none', async () => {
    const { host, spec } = fixture();
    const built = spec();
    assert.equal(uninstallService(host), false);
    await installService(host, built);
    assert.equal(uninstallService(host), true);
    assert.equal(fs.existsSync(built.plistPath), false);
    assert.equal(serviceStatus(host).loaded, false);
  });

  test('status reads the pid and notices when the recorded CLI is gone', async () => {
    const { host, spec, entryScript } = fixture();
    await installService(host, spec());
    const status = serviceStatus(host);
    assert.equal(status.state, 'running');
    assert.equal(status.pid, 4242);
    assert.equal(status.entry_exists, true);
    fs.rmSync(entryScript);
    assert.equal(serviceStatus(host).entry_exists, false);
  });

  test('refuses off macOS, and refuses to touch the real home from a test', () => {
    const { host } = fixture({ platform: 'linux' });
    assert.throws(() => serviceStatus(host), /not macOS/);
    const real: LaunchdHost = { ...fixture().host, home: os.homedir() };
    assert.throws(() => serviceStatus(real), /real launchd agent/);
  });
});
