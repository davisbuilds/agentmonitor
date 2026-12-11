import { rejectExtraPositionals } from '../args.js';
import { registerCommand } from '../commands.js';
import { CliError, unavailable } from '../errors.js';
import {
  buildServiceSpec,
  currentLaunchdHost,
  installService,
  restartService,
  serviceStatus,
  startService,
  stopService,
  uninstallService,
  type LaunchdHost,
  type ServiceStatus,
} from '../launchd.js';
import {
  buildSystemdSpec,
  installSystemdService,
  restartSystemdService,
  startSystemdService,
  stopSystemdService,
  systemdServiceStatus,
  uninstallSystemdService,
} from '../systemd.js';
import { writeHuman, writeJson, writeStdout } from '../output.js';
import { probeServiceHealth, type ServiceHealth } from '../service-health.js';

const GROUP = 'Runtime Commands';

function assertServicePlatform(host: LaunchdHost): 'darwin' | 'linux' {
  if (host.platform === 'darwin' || host.platform === 'linux') return host.platform;
  throw unavailable('`amon service` supports macOS (launchd) and Linux (systemd --user).');
}

export function registerServiceCommands(getHost: () => LaunchdHost = currentLaunchdHost): void {
  registerCommand({
    name: 'service install',
    group: GROUP,
    summary: 'Run `amon serve` as a user login service (macOS launchd or Linux systemd --user)',
    usage: 'service install [--json]',
    examples: ['service install', 'service install --json'],
    async handler(ctx, args) {
      rejectExtraPositionals(args, 'amon service install');
      const entryScript = process.argv[1];
      if (!entryScript) throw new CliError('Cannot locate the AgentMonitor CLI entrypoint');
      const host = getHost();
      const platform = assertServicePlatform(host);
      if (platform === 'linux') {
        const spec = buildSystemdSpec({ host, nodePath: process.execPath, entryScript, env: process.env, cwd: process.cwd() });
        await installSystemdService(host, spec);
        const summary = {
          manager: 'systemd',
          label: spec.label,
          unit_path: spec.unitPath,
          program_arguments: spec.programArguments,
          environment: Object.keys(spec.environment),
          skipped_secrets: spec.skippedSecrets,
        };
        if (ctx.global.json) {
          writeJson(ctx, summary);
          return;
        }
        writeHuman(ctx, [
          `Installed ${spec.label}: ${spec.unitPath}`,
          `Runs: ${spec.programArguments.join(' ')}`,
          `Logs: journalctl --user -u ${spec.label}`,
          `Environment: ${summary.environment.join(', ')}`,
          ...(spec.skippedSecrets.length > 0
            ? [`Not recorded (secret): ${spec.skippedSecrets.join(', ')}`]
            : []),
          'After updating AgentMonitor, run `amon service restart`.',
        ].join('\n'));
        return;
      }

      const spec = buildServiceSpec({ host, nodePath: process.execPath, entryScript, env: process.env, cwd: process.cwd() });
      await installService(host, spec);
      const summary = {
        label: spec.label,
        plist_path: spec.plistPath,
        log_path: spec.logPath,
        program_arguments: spec.programArguments,
        environment: Object.keys(spec.environment),
        skipped_secrets: spec.skippedSecrets,
      };
      if (ctx.global.json) {
        writeJson(ctx, summary);
        return;
      }
      writeHuman(ctx, [
        `Installed ${spec.label}: ${spec.plistPath}`,
        `Runs: ${spec.programArguments.join(' ')}`,
        `Logs: ${spec.logPath}`,
        `Environment: ${summary.environment.join(', ')}`,
        ...(spec.skippedSecrets.length > 0
          ? [`Not recorded (secret): ${spec.skippedSecrets.join(', ')}`]
          : []),
        'After updating AgentMonitor, run `amon service restart`.',
      ].join('\n'));
    },
  });

  registerCommand({
    name: 'service start',
    group: GROUP,
    summary: 'Start the installed service and leave it running if it has already started',
    usage: 'service start [--json]',
    examples: ['service start', 'service start --json'],
    handler(ctx, args) {
      rejectExtraPositionals(args, 'amon service start');
      const host = getHost();
      const platform = assertServicePlatform(host);
      const outcome = platform === 'linux' ? startSystemdService(host) : startService(host);
      if (ctx.global.json) {
        writeJson(ctx, { outcome });
        return;
      }
      writeHuman(ctx, outcome === 'started' ? 'Started the AgentMonitor service.' : 'The AgentMonitor service is already running.');
    },
  });

  registerCommand({
    name: 'service restart',
    group: GROUP,
    summary: 'Restart the service so it loads the build on disk, or start a stopped one',
    usage: 'service restart',
    examples: ['service restart'],
    handler(ctx, args) {
      rejectExtraPositionals(args, 'amon service restart');
      const host = getHost();
      const platform = assertServicePlatform(host);
      const outcome = platform === 'linux' ? restartSystemdService(host) : restartService(host);
      writeHuman(ctx, outcome === 'started' ? 'Started the AgentMonitor service.' : 'Restarted the AgentMonitor service.');
    },
  });

  registerCommand({
    name: 'service stop',
    group: GROUP,
    summary: 'Stop the service, keeping it installed, until `amon service start` or the next login',
    usage: 'service stop',
    examples: ['service stop'],
    async handler(ctx, args) {
      rejectExtraPositionals(args, 'amon service stop');
      const host = getHost();
      const platform = assertServicePlatform(host);
      const outcome = platform === 'linux' ? await stopSystemdService(host) : await stopService(host);
      writeHuman(ctx, outcome === 'stopped'
        ? 'Stopped the AgentMonitor service. `amon service start` starts it again.'
        : 'The AgentMonitor service is already stopped.');
    },
  });

  registerCommand({
    name: 'service status',
    group: GROUP,
    summary: 'Show whether the login service is installed and running',
    usage: 'service status [--json]',
    examples: ['service status', 'service status --json'],
    async handler(ctx, args) {
      rejectExtraPositionals(args, 'amon service status');
      const host = getHost();
      const platform = assertServicePlatform(host);
      const status = platform === 'linux' ? systemdServiceStatus(host) : serviceStatus(host);
      // WHY: launchd and systemd can confirm process liveness even when the server cannot answer requests.
      const health = status.loaded && status.pid !== null && status.address
        ? await probeServiceHealth(status.address.host, status.address.port)
        : null;
      if (ctx.global.json) {
        writeJson(ctx, { ...status, responding: health?.responding ?? null, health_detail: health?.detail ?? null });
        return;
      }
      writeStdout(ctx, formatServiceStatus(status, health));
    },
  });

  registerCommand({
    name: 'service uninstall',
    group: GROUP,
    summary: 'Stop the login service and remove it',
    usage: 'service uninstall',
    examples: ['service uninstall'],
    handler(ctx, args) {
      rejectExtraPositionals(args, 'amon service uninstall');
      const host = getHost();
      const platform = assertServicePlatform(host);
      const removed = platform === 'linux' ? uninstallSystemdService(host) : uninstallService(host);
      writeHuman(ctx, removed ? 'Removed the AgentMonitor service.' : 'The AgentMonitor service was not installed.');
    },
  });
}

/** The human reading of `amon service status`. */
export function formatServiceStatus(status: ServiceStatus, health: ServiceHealth | null): string {
  if (!status.installed && !status.loaded) return 'The AgentMonitor service is not installed.';
  const hung = health !== null && !health.responding;
  const isSystemd = status.manager === 'systemd';
  const fileLabel = isSystemd ? 'Unit' : 'Plist';
  const filePath = status.unit_path ?? status.plist_path;
  const logHint = isSystemd
    ? `journalctl --user -u ${status.label}`
    : '~/Library/Logs/agentmonitor/serve.log';
  return [
    `Service: ${status.label} (${!status.loaded ? 'stopped' : hung ? 'not responding' : status.state ?? 'loaded'})`,
    `PID: ${status.pid ?? '-'}`,
    ...(health ? [`Responding: ${health.responding ? 'yes' : 'no'}, ${health.detail}`] : []),
    `Last exit: ${status.last_exit_code ?? '-'}`,
    `${fileLabel}: ${filePath}${status.installed ? '' : ' (missing)'}`,
    ...(status.program_arguments ? [`Runs: ${status.program_arguments.join(' ')}`] : []),
    ...(status.installed && status.pid === null ? ['Start it with `amon service start`.'] : []),
    ...(hung ? [`The process is alive but does not serve. Restart it with \`amon service restart\`; its log is ${logHint}.`] : []),
    ...(status.entry_exists === false ? ['Warning: the recorded CLI no longer exists; rerun `amon service install`.'] : []),
  ].join('\n');
}
