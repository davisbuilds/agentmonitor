import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test, { after, describe } from 'node:test';
import { parseCli } from '../src/cli/args.js';
import { dispatchCommand } from '../src/cli/commands.js';
import { registerServiceCommands } from '../src/cli/commands/service.js';
import { CliError } from '../src/cli/errors.js';
import type { CommandResult, LaunchdHost } from '../src/cli/launchd.js';
import {
  buildSystemdSpec,
  installSystemdService,
  renderSystemdUnit,
  restartSystemdService,
  startSystemdService,
  stopSystemdService,
  SYSTEMD_UNIT_NAME,
  systemdServiceStatus,
  uninstallSystemdService,
} from '../src/cli/systemd.js';
import { acquireRuntimeOwnership } from '../src/runtime-ownership.js';

const fixtureRoots: string[] = [];
after(() => {
  for (const root of fixtureRoots) fs.rmSync(root, { recursive: true, force: true });
});

function fixture(options: { platform?: NodeJS.Platform; servicePid?: number; xdgConfigHome?: string } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'amon-systemd-'));
  fixtureRoots.push(root);
  const home = path.join(root, 'home');
  const install = path.join(root, 'install 100% dir');
  fs.mkdirSync(path.join(install, 'dist'), { recursive: true });
  fs.mkdirSync(home);
  const entryScript = path.join(install, 'dist', 'cli.js');
  fs.writeFileSync(entryScript, '');
  const dbPath = path.join(root, 'data', 'agentmonitor.db');
  fs.mkdirSync(path.dirname(dbPath));

  const calls: string[][] = [];
  const service = {
    active: false,
    enabled: false,
    alive: false,
    pid: options.servicePid ?? 5151,
    stopDelayMs: 0,
    onStopped: () => {},
    aliveAtStart: [] as boolean[],
  };

  const run = (command: string, args: string[]): CommandResult => {
    calls.push([command, ...args]);
    assert.equal(command, 'systemctl');
    assert.equal(args[0], '--user');
    const verb = args[1];
    if (verb === 'show') {
      return {
        status: 0,
        stdout: [
          `LoadState=${service.active || service.enabled ? 'loaded' : 'not-found'}`,
          `ActiveState=${service.active ? 'active' : 'inactive'}`,
          `SubState=${service.active ? 'running' : 'dead'}`,
          `MainPID=${service.active && service.alive ? service.pid : 0}`,
          'ExecMainStatus=0',
        ].join('\n'),
        stderr: '',
      };
    }
    if (verb === 'stop') {
      service.active = false;
      const stop = () => {
        service.alive = false;
        service.onStopped();
      };
      if (service.stopDelayMs > 0) setTimeout(stop, service.stopDelayMs).unref();
      else stop();
      return { status: 0, stdout: '', stderr: '' };
    }
    if (verb === 'enable') {
      service.enabled = true;
      if (args.includes('--now')) {
        service.aliveAtStart.push(service.alive);
        service.active = true;
        service.alive = true;
      }
      return { status: 0, stdout: '', stderr: '' };
    }
    if (verb === 'disable') {
      service.enabled = false;
      if (args.includes('--now')) {
        service.active = false;
        service.alive = false;
      }
      return { status: 0, stdout: '', stderr: '' };
    }
    if (verb === 'start' || verb === 'restart') {
      service.aliveAtStart.push(service.alive);
      service.active = true;
      service.alive = true;
      return { status: 0, stdout: '', stderr: '' };
    }
    return { status: 0, stdout: '', stderr: '' };
  };

  const host: LaunchdHost = {
    platform: options.platform ?? 'linux',
    uid: 1000,
    home,
    xdgConfigHome: options.xdgConfigHome,
    run,
    isAlive: pid => pid === service.pid && service.alive,
    stopTimeoutMs: 2_000,
  };

  const env: NodeJS.ProcessEnv = {
    PATH: '/usr/local/bin:/usr/bin',
    HOME: home,
    CODEX_HOME: '/somewhere/.codex',
    AGENTMONITOR_DB_PATH: dbPath,
    AGENTMONITOR_OPENAI_API_KEY: 'sk-secret',
    AGENTMONITOR_WAREHOUSE_DSN: 'postgres://user:pw@host/db',
  };

  const spec = (envOverride: NodeJS.ProcessEnv = env) =>
    buildSystemdSpec({ host, nodePath: '/usr/bin/node', entryScript, env: envOverride, cwd: root });

  return { root, home, install, entryScript, dbPath, calls, service, host, env, spec };
}

describe('amon service (systemd --user)', () => {
  test('renders an escaped systemd user unit without leaking secrets', () => {
    const { spec } = fixture();
    const built = spec();
    assert.deepEqual(built.skippedSecrets, ['AGENTMONITOR_OPENAI_API_KEY', 'AGENTMONITOR_WAREHOUSE_DSN']);
    const unit = renderSystemdUnit(built);
    assert.match(unit, /WorkingDirectory=.*100%% dir/);
    assert.match(unit, /ExecStart="\/usr\/bin\/node" ".*100%% dir\/dist\/cli\.js" "serve" "--no-portless"/);
    assert.match(unit, /Restart=on-failure/);
    assert.match(unit, /RestartSec=10/);
    assert.doesNotMatch(unit, /sk-secret|user:pw/);
  });

  test('installs, reports status, stops, starts, restarts, and uninstalls cleanly', async () => {
    const { host, spec, calls, service, entryScript } = fixture();
    const built = spec();
    await installSystemdService(host, built);

    assert.equal(fs.existsSync(built.unitPath), true);
    assert.deepEqual(calls.slice(-2), [
      ['systemctl', '--user', 'daemon-reload'],
      ['systemctl', '--user', 'enable', '--now', SYSTEMD_UNIT_NAME],
    ]);

    const running = systemdServiceStatus(host);
    assert.equal(running.manager, 'systemd');
    assert.equal(running.installed, true);
    assert.equal(running.loaded, true);
    assert.equal(running.pid, 5151);
    assert.equal(running.entry_exists, true);
    assert.deepEqual(running.program_arguments, built.programArguments);

    assert.equal(startSystemdService(host), 'already-running');
    assert.equal(restartSystemdService(host), 'restarted');
    assert.deepEqual(calls.at(-1), ['systemctl', '--user', 'restart', SYSTEMD_UNIT_NAME]);

    service.stopDelayMs = 100;
    assert.equal(await stopSystemdService(host), 'stopped');
    assert.equal(service.alive, false);
    assert.equal(await stopSystemdService(host), 'already-stopped');

    const stopped = systemdServiceStatus(host);
    assert.equal(stopped.installed, true);
    assert.equal(stopped.loaded, false);
    assert.equal(stopped.pid, null);

    assert.equal(startSystemdService(host), 'started');
    assert.equal(service.active, true);

    fs.rmSync(entryScript);
    assert.equal(systemdServiceStatus(host).entry_exists, false);

    assert.equal(uninstallSystemdService(host), true);
    assert.equal(fs.existsSync(built.unitPath), false);
    assert.equal(uninstallSystemdService(host), false);
  });

  test('refuses install and start while another process owns the database', async () => {
    const { host, spec, dbPath } = fixture();
    const built = spec();
    const owner = acquireRuntimeOwnership(dbPath);
    try {
      await assert.rejects(installSystemdService(host, built), /already serves/);
      assert.equal(fs.existsSync(built.unitPath), false);
    } finally {
      owner.release();
    }

    await installSystemdService(host, built);
    await stopSystemdService(host);
    const secondOwner = acquireRuntimeOwnership(dbPath);
    try {
      assert.throws(() => startSystemdService(host), /already serves .*`amon service start`/);
      assert.throws(() => restartSystemdService(host), /already serves .*`amon service restart`/);
    } finally {
      secondOwner.release();
    }
  });

  test('reinstall stops the existing systemd service and waits for exit before reloading', async () => {
    const { host, spec, dbPath, service } = fixture({ servicePid: process.pid });
    const built = spec();
    await installSystemdService(host, built);
    const owner = acquireRuntimeOwnership(dbPath);
    service.stopDelayMs = 150;
    service.onStopped = () => owner.release();

    await installSystemdService(host, built);
    assert.deepEqual(service.aliveAtStart, [false, false]);
  });

  test('CLI dispatches Linux service commands and formats systemd status cleanly', async () => {
    const { host, spec } = fixture();
    await installSystemdService(host, spec());
    await stopSystemdService(host);
    registerServiceCommands(() => host);

    async function invoke(...args: string[]) {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const parsed = parseCli(['node', 'amon', 'service', ...args]);
      await dispatchCommand({ ...parsed, io: { stdout, stderr } }, parsed.args);
      assert.equal(stderr.read(), null);
      return stdout.read()?.toString() ?? '';
    }

    const statusOut = await invoke('status');
    assert.match(statusOut, /Unit: .*agentmonitor\.service/);
    assert.match(statusOut, /Start it with `amon service start`/);
    assert.equal(await invoke('start'), 'Started the AgentMonitor service.\n');
    assert.equal(await invoke('stop'), 'Stopped the AgentMonitor service. `amon service start` starts it again.\n');
    assert.equal(await invoke('uninstall'), 'Removed the AgentMonitor service.\n');
  });

  test('honors absolute XDG_CONFIG_HOME and refuses non-Linux or real home in tests', () => {
    const custom = fixture({ xdgConfigHome: '/tmp/custom-xdg-config' });
    const built = custom.spec({ ...custom.env, XDG_CONFIG_HOME: '/tmp/custom-xdg-config' });
    assert.equal(built.unitPath, '/tmp/custom-xdg-config/systemd/user/agentmonitor.service');

    const macHost = fixture({ platform: 'darwin' }).host;
    assert.throws(() => systemdServiceStatus(macHost), (err: unknown) => err instanceof CliError && err.exitCode === 3);

    const realHost: LaunchdHost = { ...fixture().host, home: os.homedir() };
    assert.throws(() => systemdServiceStatus(realHost), /real systemd user service/);
  });
});
