import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { defaultDbPath } from '../db-path.js';
import { readRuntimeOwner } from '../runtime-ownership.js';
import { CliError, notFound, unavailable } from './errors.js';
import type { LaunchdHost, ServiceStatus } from './launchd.js';
import { buildServiceBase } from './service-env.js';

export const SYSTEMD_UNIT_NAME = 'agentmonitor.service';

export interface SystemdServiceSpec {
  label: string;
  unitPath: string;
  programArguments: string[];
  workingDirectory: string;
  environment: Record<string, string>;
  skippedSecrets: string[];
  dbPath: string;
}

interface SystemdState {
  active: boolean;
  state: string | null;
  pid: number | null;
  lastExitCode: string | null;
}

interface ParsedSystemdUnit {
  programArguments: string[] | null;
  workingDirectory: string | null;
  environment: Record<string, string>;
}

function resolveUnitPath(host: LaunchdHost, env?: NodeJS.ProcessEnv): string {
  const xdgConfig = (env?.XDG_CONFIG_HOME ?? host.xdgConfigHome)?.trim();
  const configRoot = xdgConfig && path.isAbsolute(xdgConfig)
    ? xdgConfig
    : path.join(host.home, '.config');
  return path.join(configRoot, 'systemd', 'user', SYSTEMD_UNIT_NAME);
}

function escapeSystemdArg(value: string): string {
  if (/[\r\n]/.test(value)) {
    throw new CliError('Systemd unit values cannot contain newlines.');
  }
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/%/g, '%%');
  return `"${escaped}"`;
}

function escapeSystemdPercent(value: string): string {
  if (/[\r\n]/.test(value)) {
    throw new CliError('Systemd unit values cannot contain newlines.');
  }
  return value.replace(/%/g, '%%');
}

function unescapeSystemdToken(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i] as string;
    if (ch === '\\' && i + 1 < value.length) {
      out += value[i + 1] as string;
      i += 1;
      continue;
    }
    if (ch === '%' && value[i + 1] === '%') {
      out += '%';
      i += 1;
      continue;
    }
    out += ch;
  }
  return out;
}

function parseSystemdArgs(raw: string): string[] {
  const args: string[] = [];
  let current = '';
  let inQuotes = false;
  let tokenStarted = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i] as string;
    if (inQuotes) {
      if (ch === '\\' && i + 1 < raw.length) {
        current += raw[i + 1] as string;
        i += 1;
      } else if (ch === '%' && raw[i + 1] === '%') {
        current += '%';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        current += ch;
      }
      continue;
    }
    if (/\s/.test(ch)) {
      if (tokenStarted) {
        args.push(current);
        current = '';
        tokenStarted = false;
      }
      continue;
    }
    tokenStarted = true;
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === '\\' && i + 1 < raw.length) {
      current += raw[i + 1] as string;
      i += 1;
    } else if (ch === '%' && raw[i + 1] === '%') {
      current += '%';
      i += 1;
    } else {
      current += ch;
    }
  }
  if (tokenStarted) args.push(current);
  return args;
}

export function buildSystemdSpec(input: {
  host: LaunchdHost;
  nodePath: string;
  entryScript: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
}): SystemdServiceSpec {
  const base = buildServiceBase({
    home: input.host.home,
    nodePath: input.nodePath,
    entryScript: input.entryScript,
    env: input.env,
    cwd: input.cwd,
  });
  return {
    label: SYSTEMD_UNIT_NAME,
    unitPath: resolveUnitPath(input.host, input.env),
    programArguments: base.programArguments,
    workingDirectory: base.workingDirectory,
    environment: base.environment,
    skippedSecrets: base.skippedSecrets,
    dbPath: base.dbPath,
  };
}

export function renderSystemdUnit(spec: SystemdServiceSpec): string {
  const execStart = spec.programArguments.map(escapeSystemdArg).join(' ');
  const envLines = Object.entries(spec.environment)
    .map(([name, value]) => `Environment=${escapeSystemdArg(`${name}=${value}`)}`);
  return [
    '[Unit]',
    'Description=AgentMonitor local dashboard',
    'After=network.target',
    '',
    '[Service]',
    'Type=simple',
    `WorkingDirectory=${escapeSystemdPercent(spec.workingDirectory)}`,
    `ExecStart=${execStart}`,
    'Restart=on-failure',
    'RestartSec=10',
    ...envLines,
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

function parseSystemdUnit(filePath: string): ParsedSystemdUnit | null {
  if (!fs.existsSync(filePath)) return null;
  let content: string;
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch {
    return { programArguments: null, workingDirectory: null, environment: {} };
  }
  let programArguments: string[] | null = null;
  let workingDirectory: string | null = null;
  const environment: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    if (line.startsWith('WorkingDirectory=')) {
      workingDirectory = unescapeSystemdToken(line.slice('WorkingDirectory='.length).trim());
    } else if (line.startsWith('ExecStart=')) {
      programArguments = parseSystemdArgs(line.slice('ExecStart='.length).trim());
    } else if (line.startsWith('Environment=')) {
      const parsed = parseSystemdArgs(line.slice('Environment='.length).trim());
      for (const pair of parsed) {
        const eq = pair.indexOf('=');
        if (eq > 0) {
          environment[pair.slice(0, eq)] = pair.slice(eq + 1);
        }
      }
    }
  }
  return { programArguments, workingDirectory, environment };
}

function assertSupported(host: LaunchdHost): void {
  if (host.platform !== 'linux') {
    throw unavailable('`amon service` systemd backend only runs on Linux.');
  }
  // WHY: A test using the real host implementation could otherwise install a user service.
  if (process.env.NODE_TEST_CONTEXT && path.resolve(host.home) === path.resolve(os.homedir())) {
    throw new Error('Refusing to manage the real systemd user service from a test; pass a temporary home.');
  }
}

function systemctl(host: LaunchdHost, args: string[]): void {
  const result = host.run('systemctl', ['--user', ...args]);
  if (result.status !== 0) {
    throw new CliError(`systemctl --user ${args.join(' ')} failed: ${(result.stderr || result.stdout).trim()}`);
  }
}

function readSystemdState(host: LaunchdHost): SystemdState {
  assertSupported(host);
  const result = host.run('systemctl', [
    '--user',
    'show',
    SYSTEMD_UNIT_NAME,
    '--property=LoadState,ActiveState,SubState,MainPID,ExecMainStatus',
    '--no-pager',
  ]);
  if (result.status !== 0) {
    return { active: false, state: null, pid: null, lastExitCode: null };
  }
  const fields = new Map<string, string>();
  for (const line of result.stdout.split(/\r?\n/)) {
    const eq = line.indexOf('=');
    if (eq > 0) fields.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
  }
  const activeState = fields.get('ActiveState') ?? '';
  const subState = fields.get('SubState') ?? '';
  const mainPid = fields.get('MainPID') ?? '';
  const execStatus = fields.get('ExecMainStatus') ?? '';
  const active = activeState === 'active' || activeState === 'activating' || activeState === 'reloading';
  const pid = /^\d+$/.test(mainPid) && Number(mainPid) > 0 ? Number(mainPid) : null;
  return {
    active,
    state: active ? (subState || activeState) : (activeState || null),
    pid,
    lastExitCode: execStatus !== '' ? execStatus : null,
  };
}

// WHY: systemctl stop may return before the old server releases its port and database lock.
async function waitForExit(host: LaunchdHost, pid: number): Promise<void> {
  const deadline = performance.now() + host.stopTimeoutMs;
  while (host.isAlive(pid)) {
    if (performance.now() >= deadline) {
      throw new CliError(`The previous server (PID ${pid}) did not exit within ${host.stopTimeoutMs} ms.`);
    }
    await delay(100);
  }
}

function notInstalled(): CliError {
  return notFound('The AgentMonitor service is not installed. Run `amon service install`.');
}

function installedDbPath(unit: ParsedSystemdUnit, homeDir: string): string | null {
  const configured = unit.environment.AGENTMONITOR_DB_PATH;
  if (configured?.trim()) return configured.trim();
  const env: NodeJS.ProcessEnv = { HOME: homeDir, ...unit.environment };
  return unit.workingDirectory ? defaultDbPath(unit.workingDirectory, env) : null;
}

function installedAddress(unit: ParsedSystemdUnit): { host: string; port: number } {
  const host = unit.environment.AGENTMONITOR_HOST?.trim() || '127.0.0.1';
  const port = Number(unit.environment.AGENTMONITOR_PORT);
  return { host, port: Number.isInteger(port) && port > 0 && port <= 65535 ? port : 3141 };
}

function ensureNoConflictingOwner(
  host: LaunchdHost,
  file: string,
  commandName: 'amon service start' | 'amon service restart',
): void {
  const unit = parseSystemdUnit(file);
  if (!unit) throw notInstalled();
  const dbPath = installedDbPath(unit, host.home);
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

export async function installSystemdService(host: LaunchdHost, spec: SystemdServiceSpec): Promise<void> {
  assertSupported(host);
  const current = readSystemdState(host);
  const owner = readRuntimeOwner(spec.dbPath);
  if (owner && owner.pid !== current.pid) {
    throw new CliError(
      `AgentMonitor PID ${owner.pid} already serves ${spec.dbPath}. Stop it, then rerun \`amon service install\`.`,
    );
  }

  if (current.active) {
    systemctl(host, ['stop', SYSTEMD_UNIT_NAME]);
    if (current.pid !== null) await waitForExit(host, current.pid);
  }
  fs.mkdirSync(path.dirname(spec.unitPath), { recursive: true });
  const staged = `${spec.unitPath}.${process.pid}.tmp`;
  fs.writeFileSync(staged, renderSystemdUnit(spec), { mode: 0o644 });
  fs.renameSync(staged, spec.unitPath);
  systemctl(host, ['daemon-reload']);
  systemctl(host, ['enable', '--now', SYSTEMD_UNIT_NAME]);
}

export function uninstallSystemdService(host: LaunchdHost): boolean {
  assertSupported(host);
  const state = readSystemdState(host);
  const file = resolveUnitPath(host);
  const existed = fs.existsSync(file);
  if (state.active || existed) {
    const disabled = host.run('systemctl', ['--user', 'disable', '--now', SYSTEMD_UNIT_NAME]);
    if (disabled.status !== 0 && state.active) {
      throw new CliError(`systemctl --user disable --now ${SYSTEMD_UNIT_NAME} failed: ${(disabled.stderr || disabled.stdout).trim()}`);
    }
  }
  fs.rmSync(file, { force: true });
  if (existed || state.active) {
    systemctl(host, ['daemon-reload']);
  }
  return state.active || existed;
}

export async function stopSystemdService(host: LaunchdHost): Promise<'stopped' | 'already-stopped'> {
  assertSupported(host);
  const state = readSystemdState(host);
  const file = resolveUnitPath(host);
  if (!state.active) {
    if (!fs.existsSync(file)) throw notInstalled();
    return 'already-stopped';
  }
  systemctl(host, ['stop', SYSTEMD_UNIT_NAME]);
  if (state.pid !== null) await waitForExit(host, state.pid);
  return 'stopped';
}

export function startSystemdService(host: LaunchdHost): 'started' | 'already-running' {
  const state = readSystemdState(host);
  const file = resolveUnitPath(host);
  if (state.active && state.pid !== null) return 'already-running';
  ensureNoConflictingOwner(host, file, 'amon service start');
  systemctl(host, ['start', SYSTEMD_UNIT_NAME]);
  return 'started';
}

export function restartSystemdService(host: LaunchdHost): 'restarted' | 'started' {
  const state = readSystemdState(host);
  const file = resolveUnitPath(host);
  if (!fs.existsSync(file) && !state.active) throw notInstalled();
  if (state.active) {
    systemctl(host, ['restart', SYSTEMD_UNIT_NAME]);
    return 'restarted';
  }
  ensureNoConflictingOwner(host, file, 'amon service restart');
  systemctl(host, ['start', SYSTEMD_UNIT_NAME]);
  return 'started';
}

export function systemdServiceStatus(host: LaunchdHost): ServiceStatus {
  const state = readSystemdState(host);
  const file = resolveUnitPath(host);
  const unit = parseSystemdUnit(file);
  const installed = unit !== null;
  const programArguments = unit?.programArguments ?? null;
  const entry = programArguments?.[1];
  return {
    label: SYSTEMD_UNIT_NAME,
    plist_path: file,
    unit_path: file,
    manager: 'systemd',
    installed,
    loaded: state.active,
    state: state.state,
    pid: state.pid,
    last_exit_code: state.lastExitCode,
    program_arguments: programArguments,
    entry_exists: entry ? fs.existsSync(entry) : null,
    address: unit ? installedAddress(unit) : null,
  };
}
