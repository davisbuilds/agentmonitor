import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { defaultDbPath, resolveDbPath } from '../db-path.js';
import { readRuntimeOwner } from '../runtime-ownership.js';
import { CliError, notFound, unavailable } from './errors.js';

import { SERVICE_LABEL } from '../util/service-context.js';

export interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** The machine the service is installed on. Tests substitute every part of it. */
export interface LaunchdHost {
  platform: NodeJS.Platform;
  uid: number;
  home: string;
  run: (command: string, args: string[]) => CommandResult;
  isAlive: (pid: number) => boolean;
  /** How long to wait for a stopped server to exit. */
  stopTimeoutMs: number;
}

export function currentLaunchdHost(): LaunchdHost {
  return {
    platform: process.platform,
    uid: process.getuid?.() ?? -1,
    home: os.homedir(),
    run: (command, args) => {
      const result = spawnSync(command, args, { encoding: 'utf8' });
      if (result.error) return { status: null, stdout: '', stderr: result.error.message };
      return { status: result.status, stdout: result.stdout, stderr: result.stderr };
    },
    isAlive: pid => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM';
      }
    },
    stopTimeoutMs: 30_000,
  };
}

export interface ServiceSpec {
  label: string;
  plistPath: string;
  logPath: string;
  programArguments: string[];
  workingDirectory: string;
  environment: Record<string, string>;
  /** AGENTMONITOR_* settings left out of the plist because their names mark a secret. */
  skippedSecrets: string[];
  dbPath: string;
}

// WHY: launchd stores this plist in plaintext. A warehouse DSN may contain a password.
const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|DSN/;
const TEST_ONLY = new Set(['AGENTMONITOR_PORTLESS_CLI']);

// WHY: launchd starts in the install directory; relative paths from the invoking checkout would
// resolve differently.
export const PATH_SETTINGS = new Set([
  'AGENTMONITOR_DB_PATH',
  'AGENTMONITOR_PROJECTS_DIR',
  'AGENTMONITOR_CLAUDE_DIR',
  'AGENTMONITOR_EXECUTIONS_DIR',
  'AGENTMONITOR_HOOK_SPOOL_DIR',
  'AGENTMONITOR_USAGE_BUDGETS_PATH',
  'AGENTMONITOR_TRACE_QUALITY_FINDINGS_PATH',
  'CODEX_HOME',
]);
export const PATH_LIST_SETTINGS = new Set(['AGENTMONITOR_SKILL_CATALOG_DIRS', 'AGENTMONITOR_GIT_EXCLUDE_DIRS']);

function absolutePath(value: string, cwd: string, home: string): string {
  const expanded = value === '~' ? home : value.startsWith('~/') ? path.join(home, value.slice(2)) : value;
  return path.resolve(cwd, expanded);
}

function recordedName(name: string): boolean {
  if (name === 'PATH' || name === 'CODEX_HOME' || name === 'XDG_STATE_HOME') return true;
  return name.startsWith('AGENTMONITOR_') && !name.startsWith('AGENTMONITOR_TEST_') && !TEST_ONLY.has(name);
}

/**
 * What `amon service install` would write, from the CLI that runs it.
 *
 * launchd starts the server without a login shell, so it gets none of the
 * shell's environment. The install records PATH (the Codex quota reader runs
 * `codex app-server`) and the AGENTMONITOR_* settings in effect, except those
 * whose names mark a secret. The server runs the build this CLI belongs to,
 * direct on its port: Portless is a separate, machine-wide proxy.
 */
export function buildServiceSpec(input: {
  host: LaunchdHost;
  nodePath: string;
  entryScript: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
}): ServiceSpec {
  const entry = fs.realpathSync(input.entryScript);
  if (path.basename(path.dirname(entry)) !== 'dist') {
    throw new CliError(
      `The service runs the built CLI, but this command is running ${entry}. `
      + 'Run `pnpm build`, then `amon service install` (or `node dist/cli.js service install`).',
    );
  }

  const environment: Record<string, string> = {};
  const skippedSecrets: string[] = [];
  for (const name of Object.keys(input.env).sort()) {
    const value = input.env[name];
    if (value === undefined || value === '' || !recordedName(name)) continue;
    if (SECRET_NAME.test(name)) {
      skippedSecrets.push(name);
      continue;
    }
    if (name === 'XDG_STATE_HOME') {
      const trimmed = value.trim();
      if (path.isAbsolute(trimmed)) environment[name] = trimmed;
      continue;
    }
    if (PATH_SETTINGS.has(name)) {
      environment[name] = absolutePath(value.trim(), input.cwd, input.host.home);
    } else if (PATH_LIST_SETTINGS.has(name)) {
      environment[name] = value.split(path.delimiter).map(item => item.trim()).filter(Boolean)
        .map(item => absolutePath(item, input.cwd, input.host.home)).join(path.delimiter);
    } else {
      environment[name] = value;
    }
  }

  // WHY: Service operations must use the database belonging to the installed build, even when
  // invoked from another checkout.
  const workingDirectory = path.dirname(path.dirname(entry));
  const resolvedEnv: NodeJS.ProcessEnv = { HOME: input.host.home, ...input.env };
  return {
    label: SERVICE_LABEL,
    plistPath: plistPath(input.host),
    logPath: path.join(input.host.home, 'Library', 'Logs', 'agentmonitor', 'serve.log'),
    programArguments: [input.nodePath, entry, 'serve', '--no-portless'],
    workingDirectory,
    environment,
    skippedSecrets,
    dbPath: path.resolve(input.cwd, resolveDbPath(resolvedEnv, workingDirectory)),
  };
}

function plistPath(host: LaunchdHost): string {
  return path.join(host.home, 'Library', 'LaunchAgents', `${SERVICE_LABEL}.plist`);
}

function xml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderPlist(spec: ServiceSpec): string {
  const strings = (values: string[]) => values.map(value => `    <string>${xml(value)}</string>`).join('\n');
  const environment = Object.entries(spec.environment)
    .map(([name, value]) => `    <key>${xml(name)}</key>\n    <string>${xml(value)}</string>`)
    .join('\n');
  // WHY: launchd must restart a crashed server while leaving an intentional SIGTERM stopped.
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(spec.label)}</string>
  <key>ProgramArguments</key>
  <array>
${strings(spec.programArguments)}
  </array>
  <key>WorkingDirectory</key>
  <string>${xml(spec.workingDirectory)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${environment}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${xml(spec.logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(spec.logPath)}</string>
</dict>
</plist>
`;
}

interface ServiceState {
  loaded: boolean;
  state: string | null;
  pid: number | null;
  lastExitCode: string | null;
}

function assertSupported(host: LaunchdHost): void {
  if (host.platform !== 'darwin') throw unavailable('`amon service` manages a macOS launchd agent; this is not macOS.');
  // WHY: A test using the real host implementation could otherwise install a login service.
  if (process.env.NODE_TEST_CONTEXT && path.resolve(host.home) === path.resolve(os.homedir())) {
    throw new Error('Refusing to manage the real launchd agent from a test; pass a temporary home.');
  }
}

function domain(host: LaunchdHost): string {
  return `gui/${host.uid}`;
}

function readServiceState(host: LaunchdHost): ServiceState {
  assertSupported(host);
  const result = host.run('launchctl', ['print', `${domain(host)}/${SERVICE_LABEL}`]);
  if (result.status !== 0) return { loaded: false, state: null, pid: null, lastExitCode: null };
  const field = (name: string) => result.stdout.match(new RegExp(`^\\s*${name} = (.+)$`, 'm'))?.[1]?.trim() ?? null;
  const pid = field('pid');
  return {
    loaded: true,
    state: field('state'),
    pid: pid && /^\d+$/.test(pid) ? Number(pid) : null,
    lastExitCode: field('last exit code'),
  };
}

function launchctl(host: LaunchdHost, args: string[]): void {
  const result = host.run('launchctl', args);
  if (result.status !== 0) {
    throw new CliError(`launchctl ${args.join(' ')} failed: ${(result.stderr || result.stdout).trim()}`);
  }
}

// WHY: bootout may return before the old process releases its port and database.
async function waitForExit(host: LaunchdHost, pid: number): Promise<void> {
  const deadline = performance.now() + host.stopTimeoutMs;
  while (host.isAlive(pid)) {
    if (performance.now() >= deadline) {
      throw new CliError(`The previous server (PID ${pid}) did not exit within ${host.stopTimeoutMs} ms.`);
    }
    await delay(100);
  }
}

/**
 * Write the agent and start it. Refuses while a server the service does not
 * run owns the database: launchd would retry it every ten seconds until that
 * server stopped. Reinstalling stops the service's own server, and waits for
 * it to exit, first.
 */
export async function installService(host: LaunchdHost, spec: ServiceSpec): Promise<void> {
  assertSupported(host);
  const current = readServiceState(host);
  const owner = readRuntimeOwner(spec.dbPath);
  if (owner && owner.pid !== current.pid) {
    throw new CliError(
      `AgentMonitor PID ${owner.pid} already serves ${spec.dbPath}. Stop it, then rerun \`amon service install\`.`,
    );
  }

  if (current.loaded) {
    launchctl(host, ['bootout', `${domain(host)}/${SERVICE_LABEL}`]);
    if (current.pid !== null) await waitForExit(host, current.pid);
  }
  fs.mkdirSync(path.dirname(spec.plistPath), { recursive: true });
  fs.mkdirSync(path.dirname(spec.logPath), { recursive: true });
  const staged = `${spec.plistPath}.${process.pid}.tmp`;
  fs.writeFileSync(staged, renderPlist(spec), { mode: 0o644 });
  fs.renameSync(staged, spec.plistPath);
  launchctl(host, ['bootstrap', domain(host), spec.plistPath]);
}

/** Stop the service and remove its agent. Returns whether there was one. Logs are kept. */
export function uninstallService(host: LaunchdHost): boolean {
  assertSupported(host);
  const state = readServiceState(host);
  if (state.loaded) launchctl(host, ['bootout', `${domain(host)}/${SERVICE_LABEL}`]);
  const file = plistPath(host);
  const existed = fs.existsSync(file);
  fs.rmSync(file, { force: true });
  return state.loaded || existed;
}

export async function stopService(host: LaunchdHost): Promise<'stopped' | 'already-stopped'> {
  assertSupported(host);
  const state = readServiceState(host);
  if (!state.loaded) {
    if (!fs.existsSync(plistPath(host))) throw notInstalled();
    return 'already-stopped';
  }
  launchctl(host, ['bootout', `${domain(host)}/${SERVICE_LABEL}`]);
  if (state.pid !== null) await waitForExit(host, state.pid);
  return 'stopped';
}

export function startService(host: LaunchdHost): 'started' | 'already-running' {
  const state = readServiceState(host);
  if (!state.loaded) return bootstrapStoppedService(host, 'amon service start');
  if (state.pid !== null) return 'already-running';

  ensureNoConflictingOwner(host, plistPath(host), 'amon service start');
  launchctl(host, ['kickstart', `${domain(host)}/${SERVICE_LABEL}`]);
  return 'started';
}

/**
 * Restart the service's server so it loads the build now on disk, or start a
 * stopped service from its plist. A stopped service is not started while
 * another server owns its database, for the reason installService gives.
 */
export function restartService(host: LaunchdHost): 'restarted' | 'started' {
  if (readServiceState(host).loaded) {
    launchctl(host, ['kickstart', '-k', `${domain(host)}/${SERVICE_LABEL}`]);
    return 'restarted';
  }
  return bootstrapStoppedService(host, 'amon service restart');
}

type StartCommand = 'amon service start' | 'amon service restart';

function bootstrapStoppedService(host: LaunchdHost, commandName: StartCommand): 'started' {
  const file = plistPath(host);
  ensureNoConflictingOwner(host, file, commandName);
  launchctl(host, ['bootstrap', domain(host), file]);
  return 'started';
}

function ensureNoConflictingOwner(host: LaunchdHost, file: string, commandName: StartCommand): void {
  const plist = readPlist(host, file);
  if (!plist) throw notInstalled();
  const dbPath = installedDbPath(plist, host.home);
  if (!dbPath && commandName === 'amon service start') {
    throw new CliError("Cannot determine the installed service's database path. Run `amon service install` to refresh the installation.");
  }
  const owner = dbPath ? readRuntimeOwner(dbPath) : null;
  if (owner) {
    throw new CliError(
      `AgentMonitor PID ${owner.pid} already serves ${dbPath}. Stop it, then rerun \`${commandName}\`.`,
    );
  }
}

function notInstalled(): CliError {
  return notFound('The AgentMonitor service is not installed. Run `amon service install`.');
}

interface InstalledPlist {
  ProgramArguments?: unknown;
  WorkingDirectory?: unknown;
  EnvironmentVariables?: unknown;
}

function readPlist(host: LaunchdHost, file: string): InstalledPlist | null {
  if (!fs.existsSync(file)) return null;
  const converted = host.run('plutil', ['-convert', 'json', '-o', '-', file]);
  if (converted.status !== 0) return {};
  return JSON.parse(converted.stdout) as InstalledPlist;
}

/**
 * The database the agent's server opens: the recorded AGENTMONITOR_DB_PATH (the
 * install pins it absolute), else the default under the install root, which is
 * the agent's working directory.
 */
function installedDbPath(plist: InstalledPlist, homeDir: string): string | null {
  const environment = plist.EnvironmentVariables as Record<string, unknown> | undefined;
  const configured = environment?.AGENTMONITOR_DB_PATH;
  if (typeof configured === 'string' && configured.trim()) return configured.trim();
  const env: NodeJS.ProcessEnv = { HOME: homeDir };
  if (environment) {
    for (const [key, value] of Object.entries(environment)) {
      if (typeof value === 'string') env[key] = value;
    }
  }
  return typeof plist.WorkingDirectory === 'string' ? defaultDbPath(plist.WorkingDirectory, env) : null;
}

export interface ServiceStatus {
  label: string;
  loaded: boolean;
  state: string | null;
  pid: number | null;
  last_exit_code: string | null;
  plist_path: string;
  installed: boolean;
  program_arguments: string[] | null;
  /** False when the recorded CLI is gone, e.g. the checkout moved. */
  entry_exists: boolean | null;
  /** Where the agent's server listens: its recorded AGENTMONITOR_HOST/PORT, else the defaults. */
  address: { host: string; port: number } | null;
}

function installedAddress(plist: InstalledPlist): { host: string; port: number } {
  const environment = (plist.EnvironmentVariables ?? {}) as Record<string, unknown>;
  const host = typeof environment.AGENTMONITOR_HOST === 'string' && environment.AGENTMONITOR_HOST.trim()
    ? environment.AGENTMONITOR_HOST.trim()
    : '127.0.0.1';
  const port = Number(environment.AGENTMONITOR_PORT);
  return { host, port: Number.isInteger(port) && port > 0 && port <= 65535 ? port : 3141 };
}

export function serviceStatus(host: LaunchdHost): ServiceStatus {
  const state = readServiceState(host);
  const file = plistPath(host);
  const plist = readPlist(host, file);
  const installed = plist !== null;
  const programArguments = Array.isArray(plist?.ProgramArguments) ? plist.ProgramArguments.map(String) : null;
  const entry = programArguments?.[1];
  return {
    label: SERVICE_LABEL,
    plist_path: file,
    installed,
    loaded: state.loaded,
    state: state.state,
    pid: state.pid,
    last_exit_code: state.lastExitCode,
    program_arguments: programArguments,
    entry_exists: entry ? fs.existsSync(entry) : null,
    address: plist ? installedAddress(plist) : null,
  };
}
