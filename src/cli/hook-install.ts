import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CliError, invalidUsage } from './errors.js';

const CLAUDE_HOOK_MARKER = '/hooks/claude-code/';
const STATUSLINE_BRIDGE_MARKER = '/hooks/claude-code/statusline_bridge.sh';
const ANTIGRAVITY_STATUSLINE_BRIDGE_MARKER = '/hooks/antigravity/statusline_bridge.sh';
const CODEX_BLOCK_START = '# >>> agentmonitor otel >>>';
const CODEX_BLOCK_END = '# <<< agentmonitor otel <<<';

const CLAUDE_SHELL_SCRIPTS = [
  'send_event.sh',
  'session_start.sh',
  'session_end.sh',
  'post_tool_use.sh',
  'pre_tool_use.sh',
  'user_prompt_submit.sh',
  'instructions_loaded.sh',
  'statusline_bridge.sh',
] as const;

const CLAUDE_PYTHON_SCRIPTS = [
  'send_event.py',
  'session_start.py',
  'session_end.py',
  'post_tool_use.py',
  'pre_tool_use.py',
  'instructions_loaded.py',
] as const;

interface HookHandler {
  type?: string;
  command?: string;
  timeout?: number;
  async?: boolean;
  statusMessage?: string;
  [key: string]: unknown;
}

interface HookMatcher {
  matcher?: string;
  hooks?: HookHandler[];
  [key: string]: unknown;
}

interface ClaudeSettings extends Record<string, unknown> {
  hooks?: Record<string, HookMatcher[]>;
  statusLine?: {
    command?: string;
    [key: string]: unknown;
  };
}

export interface ClaudeHookInstallOptions {
  packageRoot: string;
  url: string;
  usePython?: boolean;
  uninstall?: boolean;
  dryRun?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface ClaudeHookInstallResult {
  action: 'install' | 'uninstall';
  dry_run: boolean;
  mode: 'shell' | 'python';
  url: string;
  settings_path: string;
  hooks_dir: string;
  backup_path: string | null;
}

export interface ClaudeStatuslineInstallOptions {
  packageRoot: string;
  url: string;
  uninstall?: boolean;
  dryRun?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface ClaudeStatuslineInstallResult {
  action: 'install' | 'update' | 'noop' | 'uninstall';
  dry_run: boolean;
  url: string;
  settings_path: string;
  bridge_path: string;
  forward_path: string;
  backup_path: string | null;
}

export interface AntigravityStatuslineInstallOptions {
  packageRoot: string;
  url: string;
  uninstall?: boolean;
  dryRun?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface AntigravityStatuslineInstallResult {
  action: 'install' | 'update' | 'noop' | 'uninstall';
  dry_run: boolean;
  url: string;
  settings_path: string;
  bridge_path: string;
  forward_path: string | null;
  backup_path: string | null;
}

export interface AntigravityStatuslineDetection {
  settings_path: string;
  configured: boolean;
  error: string | null;
}

export interface CodexOtelInstallOptions {
  url: string;
  uninstall?: boolean;
  dryRun?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface CodexOtelInstallResult {
  action: 'install' | 'update' | 'uninstall' | 'noop';
  dry_run: boolean;
  url: string;
  config_path: string;
  backup_path: string | null;
  block: string;
}

function validateUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (/[\s"'`$;|&<>\\]/.test(trimmed)) {
    throw invalidUsage(`Invalid AgentMonitor URL: ${raw}`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw invalidUsage(`Invalid AgentMonitor URL: ${raw}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw invalidUsage(`AgentMonitor URL must use http or https: ${raw}`);
  }
  return trimmed;
}

function userHome(env: NodeJS.ProcessEnv): string {
  return env.HOME?.trim() || os.homedir();
}

export function resolveStagedClaudeHooksDir(env: NodeJS.ProcessEnv = process.env): string {
  const xdgState = env.XDG_STATE_HOME?.trim();
  const stateRoot = xdgState && path.isAbsolute(xdgState)
    ? xdgState
    : path.join(userHome(env), '.local', 'state');
  return path.join(stateRoot, 'agentmonitor', 'hooks', 'claude-code');
}

function resolveClaudeConfigDir(env: NodeJS.ProcessEnv): string {
  const override = env.CLAUDE_CONFIG_DIR?.trim();
  if (override) return override;
  return path.join(userHome(env), '.claude');
}

function resolveAntigravityConfigDir(env: NodeJS.ProcessEnv): string {
  return path.join(userHome(env), '.gemini', 'antigravity-cli');
}

function resolveCodexConfigPath(env: NodeJS.ProcessEnv): string {
  const override = env.CODEX_HOME?.trim();
  const root = override || path.join(userHome(env), '.codex');
  return path.join(root, 'config.toml');
}

function shellQuoteIfNeeded(value: string): string {
  if (/^[a-zA-Z0-9_./:-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function timestampSuffix(now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join('');
}

const MAX_SYMLINK_HOPS = 40;

function isSymlink(filePath: string): boolean {
  try {
    return fs.lstatSync(filePath).isSymbolicLink();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
}

function symlinkLoopError(filePath: string): CliError {
  return new CliError(`Too many levels of symbolic links at ${filePath}`);
}

function resolveSymlinkTarget(filePath: string): string {
  if (!isSymlink(filePath)) return filePath;
  try {
    return fs.realpathSync.native(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ELOOP') throw symlinkLoopError(filePath);
    if (code !== 'ENOENT') throw error;
  }
  let current = filePath;
  for (let hops = 0; isSymlink(current); hops += 1) {
    if (hops >= MAX_SYMLINK_HOPS) throw symlinkLoopError(filePath);
    const target = fs.readlinkSync(current);
    current = path.isAbsolute(target)
      ? target
      : `${fs.realpathSync.native(path.dirname(current))}${path.sep}${target}`;
  }
  try {
    return path.join(fs.realpathSync.native(path.dirname(current)), path.basename(current));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return path.resolve(current);
  }
}

function backupFile(linkOrFilePath: string): string {
  const filePath = resolveSymlinkTarget(linkOrFilePath);
  const sourceMode = fs.statSync(filePath).mode & 0o777;
  const content = fs.readFileSync(filePath);
  const base = `${filePath}.bak.${timestampSuffix()}`;
  let candidate = base;
  let suffix = 1;
  // WHY: Back-to-back installs in the same second must not overwrite the original backup, and
  // creating with 0o600 avoids briefly exposing private config files under a permissive umask.
  while (true) {
    try {
      const fd = fs.openSync(candidate, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, content);
      } finally {
        fs.closeSync(fd);
      }
      fs.chmodSync(candidate, sourceMode);
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      candidate = `${base}.${suffix}`;
      suffix += 1;
    }
  }
}

function atomicWrite(linkOrFilePath: string, content: string): void {
  const filePath = resolveSymlinkTarget(linkOrFilePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const targetMode = fs.existsSync(filePath) ? (fs.statSync(filePath).mode & 0o777) : 0o600;
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  // WHY: Create temporary config files with 0o600 so private credentials are never briefly exposed.
  fs.writeFileSync(tempPath, content, { encoding: 'utf8', mode: 0o600 });
  fs.chmodSync(tempPath, targetMode);
  fs.renameSync(tempPath, filePath);
}

function readClaudeSettings(settingsPath: string): ClaudeSettings {
  if (!fs.existsSync(settingsPath)) return {};
  const raw = fs.readFileSync(settingsPath, 'utf8').trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new CliError(
      `Cannot parse ${settingsPath} as JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CliError(`Expected a JSON object in ${settingsPath}`);
  }
  return parsed as ClaudeSettings;
}

function stageClaudeHookScripts(packageRoot: string, targetDir: string): void {
  const sourceDir = path.join(packageRoot, 'hooks', 'claude-code');
  if (!fs.existsSync(sourceDir)) {
    throw new CliError(`Bundled Claude hooks directory not found at ${sourceDir}`);
  }
  fs.mkdirSync(path.join(targetDir, 'python'), { recursive: true });
  for (const script of CLAUDE_SHELL_SCRIPTS) {
    const src = path.join(sourceDir, script);
    if (!fs.existsSync(src)) continue;
    const dest = path.join(targetDir, script);
    fs.copyFileSync(src, dest);
    fs.chmodSync(dest, 0o755);
  }
  for (const script of CLAUDE_PYTHON_SCRIPTS) {
    const src = path.join(sourceDir, 'python', script);
    if (!fs.existsSync(src)) continue;
    const dest = path.join(targetDir, 'python', script);
    fs.copyFileSync(src, dest);
    fs.chmodSync(dest, script === 'send_event.py' ? 0o644 : 0o755);
  }
}

function isAgentMonitorHook(hook: HookHandler | undefined): boolean {
  return typeof hook?.command === 'string' && hook.command.includes(CLAUDE_HOOK_MARKER);
}

export interface ClaudeHookDetection {
  settings_path: string;
  events: string[];
  error: string | null;
}

export function detectClaudeHooks(env: NodeJS.ProcessEnv = process.env): ClaudeHookDetection {
  const settingsPath = path.join(resolveClaudeConfigDir(env), 'settings.json');
  let settings: ClaudeSettings;
  try {
    settings = readClaudeSettings(settingsPath);
  } catch (error) {
    return { settings_path: settingsPath, events: [], error: error instanceof Error ? error.message : String(error) };
  }
  const hooks = settings.hooks && typeof settings.hooks === 'object' ? settings.hooks : {};
  const events = Object.entries(hooks).filter(([, matchers]) => Array.isArray(matchers) && matchers.some(
    matcher => Array.isArray(matcher?.hooks) && matcher.hooks.some(isAgentMonitorHook),
  )).map(([eventName]) => eventName);
  return { settings_path: settingsPath, events, error: null };
}

function withoutAgentMonitorMatchers(matchers: unknown): HookMatcher[] {
  if (!Array.isArray(matchers)) return [];
  const filtered: HookMatcher[] = [];
  for (const rawMatcher of matchers) {
    if (!rawMatcher || typeof rawMatcher !== 'object') continue;
    const matcher = rawMatcher as HookMatcher;
    const hooks = Array.isArray(matcher.hooks)
      ? matcher.hooks.filter(hook => !isAgentMonitorHook(hook))
      : [];
    if (hooks.length > 0) {
      filtered.push({ ...matcher, hooks });
    }
  }
  return filtered;
}

export function installClaudeHooks(options: ClaudeHookInstallOptions): ClaudeHookInstallResult {
  const env = options.env ?? process.env;
  const url = validateUrl(options.url);
  const usePython = Boolean(options.usePython);
  const uninstall = Boolean(options.uninstall);
  const dryRun = Boolean(options.dryRun);
  const claudeDir = resolveClaudeConfigDir(env);
  const settingsPath = path.join(claudeDir, 'settings.json');
  const hooksDir = resolveStagedClaudeHooksDir(env);
  const action = uninstall ? 'uninstall' : 'install';

  if (dryRun) {
    if (fs.existsSync(settingsPath)) readClaudeSettings(settingsPath);
    return {
      action,
      dry_run: true,
      mode: usePython ? 'python' : 'shell',
      url,
      settings_path: settingsPath,
      hooks_dir: hooksDir,
      backup_path: null,
    };
  }

  fs.mkdirSync(claudeDir, { recursive: true });
  const settings = readClaudeSettings(settingsPath);
  if (!fs.existsSync(settingsPath)) {
    atomicWrite(settingsPath, '{}\n');
  }
  const backupPath = backupFile(settingsPath);

  if (uninstall) {
    if (settings.hooks && typeof settings.hooks === 'object') {
      const nextHooks: Record<string, HookMatcher[]> = {};
      for (const [eventName, matchers] of Object.entries(settings.hooks)) {
        const remaining = withoutAgentMonitorMatchers(matchers);
        if (remaining.length > 0) nextHooks[eventName] = remaining;
      }
      if (Object.keys(nextHooks).length > 0) {
        settings.hooks = nextHooks;
      } else {
        delete settings.hooks;
      }
    }
    atomicWrite(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
    return {
      action: 'uninstall',
      dry_run: false,
      mode: usePython ? 'python' : 'shell',
      url,
      settings_path: settingsPath,
      hooks_dir: hooksDir,
      backup_path: backupPath,
    };
  }

  stageClaudeHookScripts(options.packageRoot, hooksDir);

  const scriptCmd = (relativePath: string, python = false) => {
    const full = shellQuoteIfNeeded(path.join(hooksDir, relativePath));
    return python ? `python3 ${full}` : full;
  };
  const sessionStart = usePython ? scriptCmd('python/session_start.py', true) : scriptCmd('session_start.sh');
  const sessionEnd = usePython ? scriptCmd('python/session_end.py', true) : scriptCmd('session_end.sh');
  const postTool = usePython ? scriptCmd('python/post_tool_use.py', true) : scriptCmd('post_tool_use.sh');
  const preTool = usePython ? scriptCmd('python/pre_tool_use.py', true) : scriptCmd('pre_tool_use.sh');
  const instructionsLoaded = usePython
    ? scriptCmd('python/instructions_loaded.py', true)
    : scriptCmd('instructions_loaded.sh');
  const userPrompt = scriptCmd('user_prompt_submit.sh');

  const currentHooks = settings.hooks && typeof settings.hooks === 'object' ? { ...settings.hooks } : {};
  const appendHook = (eventName: string, entry: HookMatcher) => {
    currentHooks[eventName] = [...withoutAgentMonitorMatchers(currentHooks[eventName]), entry];
  };

  appendHook('SessionStart', {
    matcher: '',
    hooks: [{
      type: 'command',
      command: `AGENTMONITOR_URL=${url} AGENTMONITOR_INSTRUCTION_LOAD_INSTRUMENTED=1 ${sessionStart}`,
      timeout: 10,
      async: true,
    }],
  });
  appendHook('Stop', {
    hooks: [{
      type: 'command',
      command: `AGENTMONITOR_URL=${url} ${sessionEnd}`,
      timeout: 10,
      async: true,
    }],
  });
  appendHook('SessionEnd', {
    hooks: [{
      type: 'command',
      command: `AGENTMONITOR_URL=${url} ${sessionEnd}`,
      timeout: 10,
      async: true,
    }],
  });
  appendHook('PostToolUse', {
    matcher: '',
    hooks: [{
      type: 'command',
      command: `AGENTMONITOR_URL=${url} ${postTool}`,
      timeout: 10,
      async: true,
    }],
  });
  appendHook('PreToolUse', {
    matcher: 'Bash',
    hooks: [{
      type: 'command',
      command: `AGENTMONITOR_URL=${url} ${preTool}`,
      timeout: 10,
      async: false,
      statusMessage: 'AgentMonitor: checking safety...',
    }],
  });
  appendHook('UserPromptSubmit', {
    matcher: '',
    hooks: [{
      type: 'command',
      command: `AGENTMONITOR_URL=${url} ${userPrompt}`,
      timeout: 10,
      async: true,
    }],
  });
  appendHook('InstructionsLoaded', {
    matcher: '',
    hooks: [{
      type: 'command',
      command: `AGENTMONITOR_URL=${url} ${instructionsLoaded}`,
      timeout: 10,
      async: true,
    }],
  });

  settings.hooks = currentHooks;
  atomicWrite(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
  return {
    action: 'install',
    dry_run: false,
    mode: usePython ? 'python' : 'shell',
    url,
    settings_path: settingsPath,
    hooks_dir: hooksDir,
    backup_path: backupPath,
  };
}

export function installClaudeStatuslineBridge(
  options: ClaudeStatuslineInstallOptions,
): ClaudeStatuslineInstallResult {
  const env = options.env ?? process.env;
  const url = validateUrl(options.url);
  const uninstall = Boolean(options.uninstall);
  const dryRun = Boolean(options.dryRun);
  const claudeDir = resolveClaudeConfigDir(env);
  const settingsPath = path.join(claudeDir, 'settings.json');
  const forwardPath = path.join(claudeDir, 'agentmonitor-statusline-forward.txt');
  const hooksDir = resolveStagedClaudeHooksDir(env);
  const bridgePath = path.join(hooksDir, 'statusline_bridge.sh');
  const bridgeCommand = `AGENTMONITOR_URL="${url}" "${bridgePath}"`;

  const settings = readClaudeSettings(settingsPath);
  const currentCommand = typeof settings.statusLine?.command === 'string'
    ? settings.statusLine.command.trim()
    : '';
  const alreadyBridge = currentCommand.includes(STATUSLINE_BRIDGE_MARKER);

  if (uninstall) {
    if (!fs.existsSync(forwardPath)) {
      throw new CliError(`No saved original statusline command found at ${forwardPath}`);
    }
    const originalCommand = fs.readFileSync(forwardPath, 'utf8');
    if (!alreadyBridge) {
      if (!dryRun) fs.rmSync(forwardPath, { force: true });
      return {
        action: 'noop',
        dry_run: dryRun,
        url,
        settings_path: settingsPath,
        bridge_path: bridgePath,
        forward_path: forwardPath,
        backup_path: null,
      };
    }
    if (dryRun) {
      return {
        action: 'uninstall',
        dry_run: true,
        url,
        settings_path: settingsPath,
        bridge_path: bridgePath,
        forward_path: forwardPath,
        backup_path: null,
      };
    }
    const backupPath = fs.existsSync(settingsPath) ? backupFile(settingsPath) : null;
    settings.statusLine = { ...(settings.statusLine ?? {}), command: originalCommand };
    atomicWrite(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
    fs.rmSync(forwardPath, { force: true });
    return {
      action: 'uninstall',
      dry_run: false,
      url,
      settings_path: settingsPath,
      bridge_path: bridgePath,
      forward_path: forwardPath,
      backup_path: backupPath,
    };
  }

  if (!currentCommand) {
    throw new CliError(`No existing Claude Code statusLine.command found in ${settingsPath}`);
  }
  if (alreadyBridge && !fs.existsSync(forwardPath)) {
    throw new CliError(
      `Claude statusline bridge is already installed, but the saved original command is missing at ${forwardPath}`,
    );
  }
  const action: 'install' | 'update' | 'noop' = currentCommand === bridgeCommand
    ? 'noop'
    : alreadyBridge
      ? 'update'
      : 'install';

  if (dryRun) {
    return {
      action,
      dry_run: true,
      url,
      settings_path: settingsPath,
      bridge_path: bridgePath,
      forward_path: forwardPath,
      backup_path: null,
    };
  }

  stageClaudeHookScripts(options.packageRoot, hooksDir);
  if (action === 'noop') {
    return {
      action: 'noop',
      dry_run: false,
      url,
      settings_path: settingsPath,
      bridge_path: bridgePath,
      forward_path: forwardPath,
      backup_path: null,
    };
  }

  fs.mkdirSync(claudeDir, { recursive: true });
  const backupPath = fs.existsSync(settingsPath) ? backupFile(settingsPath) : null;
  if (!alreadyBridge) {
    atomicWrite(forwardPath, currentCommand);
  }
  settings.statusLine = { ...(settings.statusLine ?? {}), command: bridgeCommand };
  atomicWrite(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
  return {
    action,
    dry_run: false,
    url,
    settings_path: settingsPath,
    bridge_path: bridgePath,
    forward_path: forwardPath,
    backup_path: backupPath,
  };
}

function stageAntigravityStatuslineScript(packageRoot: string, targetDir: string): void {
  const src = path.join(packageRoot, 'hooks', 'antigravity', 'statusline_bridge.sh');
  if (!fs.existsSync(src)) {
    throw new CliError(`Bundled Antigravity statusline bridge script not found at ${src}`);
  }
  fs.mkdirSync(targetDir, { recursive: true });
  const dest = path.join(targetDir, 'statusline_bridge.sh');
  fs.copyFileSync(src, dest);
  fs.chmodSync(dest, 0o755);
}

export function resolveStagedAntigravityHooksDir(env: NodeJS.ProcessEnv = process.env): string {
  const xdgState = env.XDG_STATE_HOME?.trim();
  const stateRoot = xdgState && path.isAbsolute(xdgState)
    ? xdgState
    : path.join(userHome(env), '.local', 'state');
  return path.join(stateRoot, 'agentmonitor', 'hooks', 'antigravity');
}

export function detectAntigravityStatusline(
  env: NodeJS.ProcessEnv = process.env,
): AntigravityStatuslineDetection {
  const settingsPath = path.join(resolveAntigravityConfigDir(env), 'settings.json');
  let settings: ClaudeSettings;
  try {
    settings = readClaudeSettings(settingsPath);
  } catch (error) {
    return {
      settings_path: settingsPath,
      configured: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  const command = typeof settings.statusLine?.command === 'string'
    ? settings.statusLine.command.trim()
    : '';
  return {
    settings_path: settingsPath,
    configured: command.includes(ANTIGRAVITY_STATUSLINE_BRIDGE_MARKER),
    error: null,
  };
}

export function installAntigravityStatuslineBridge(
  options: AntigravityStatuslineInstallOptions,
): AntigravityStatuslineInstallResult {
  const env = options.env ?? process.env;
  const url = validateUrl(options.url);
  const uninstall = Boolean(options.uninstall);
  const dryRun = Boolean(options.dryRun);
  const antigravityDir = resolveAntigravityConfigDir(env);
  const settingsPath = path.join(antigravityDir, 'settings.json');
  const forwardPath = path.join(antigravityDir, 'agentmonitor-statusline-forward.txt');
  const hooksDir = resolveStagedAntigravityHooksDir(env);
  const bridgePath = path.join(hooksDir, 'statusline_bridge.sh');
  const bridgeCommand = `AGENTMONITOR_URL="${url}" "${bridgePath}"`;

  const settings = readClaudeSettings(settingsPath);
  const currentCommand = typeof settings.statusLine?.command === 'string'
    ? settings.statusLine.command.trim()
    : '';
  const alreadyBridge = currentCommand.includes(ANTIGRAVITY_STATUSLINE_BRIDGE_MARKER);
  const hasSavedForward = fs.existsSync(forwardPath);

  if (uninstall) {
    if (!alreadyBridge) {
      if (!dryRun && hasSavedForward) fs.rmSync(forwardPath, { force: true });
      return {
        action: 'noop',
        dry_run: dryRun,
        url,
        settings_path: settingsPath,
        bridge_path: bridgePath,
        forward_path: hasSavedForward ? forwardPath : null,
        backup_path: null,
      };
    }
    if (dryRun) {
      return {
        action: 'uninstall',
        dry_run: true,
        url,
        settings_path: settingsPath,
        bridge_path: bridgePath,
        forward_path: hasSavedForward ? forwardPath : null,
        backup_path: null,
      };
    }
    const backupPath = fs.existsSync(settingsPath) ? backupFile(settingsPath) : null;
    if (hasSavedForward) {
      const originalCommand = fs.readFileSync(forwardPath, 'utf8');
      settings.statusLine = { ...(settings.statusLine ?? {}), command: originalCommand };
      atomicWrite(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
      fs.rmSync(forwardPath, { force: true });
    } else {
      delete settings.statusLine;
      atomicWrite(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
    }
    return {
      action: 'uninstall',
      dry_run: false,
      url,
      settings_path: settingsPath,
      bridge_path: bridgePath,
      forward_path: hasSavedForward ? forwardPath : null,
      backup_path: backupPath,
    };
  }

  const action: 'install' | 'update' | 'noop' = currentCommand === bridgeCommand
    ? 'noop'
    : alreadyBridge
      ? 'update'
      : 'install';
  const willWrapExisting = !alreadyBridge && currentCommand.length > 0;
  const reportedForwardPath = willWrapExisting || (alreadyBridge && hasSavedForward)
    ? forwardPath
    : null;

  if (dryRun) {
    return {
      action,
      dry_run: true,
      url,
      settings_path: settingsPath,
      bridge_path: bridgePath,
      forward_path: reportedForwardPath,
      backup_path: null,
    };
  }

  stageAntigravityStatuslineScript(options.packageRoot, hooksDir);
  if (action === 'noop') {
    return {
      action: 'noop',
      dry_run: false,
      url,
      settings_path: settingsPath,
      bridge_path: bridgePath,
      forward_path: reportedForwardPath,
      backup_path: null,
    };
  }

  fs.mkdirSync(antigravityDir, { recursive: true });
  const backupPath = fs.existsSync(settingsPath) ? backupFile(settingsPath) : null;
  if (willWrapExisting) {
    atomicWrite(forwardPath, currentCommand);
  }
  settings.statusLine = {
    ...(settings.statusLine ?? {}),
    type: typeof settings.statusLine?.type === 'string' && settings.statusLine.type.trim()
      ? settings.statusLine.type
      : 'command',
    command: bridgeCommand,
  };
  atomicWrite(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
  return {
    action,
    dry_run: false,
    url,
    settings_path: settingsPath,
    bridge_path: bridgePath,
    forward_path: reportedForwardPath,
    backup_path: backupPath,
  };
}

export function renderCodexOtelConfig(url: string): string {
  const validUrl = validateUrl(url);
  return `[otel]
log_user_prompt = true

[otel.exporter.otlp-http]
endpoint = "${validUrl}/api/otel/v1/logs"
protocol = "json"

[otel.metrics_exporter.otlp-http]
endpoint = "${validUrl}/api/otel/v1/metrics"
protocol = "json"`;
}

function renderManagedCodexBlock(url: string): string {
  return `${CODEX_BLOCK_START}\n${renderCodexOtelConfig(url)}\n${CODEX_BLOCK_END}`;
}

function findManagedBlockRange(content: string): { start: number; end: number } | null {
  const start = content.indexOf(CODEX_BLOCK_START);
  if (start === -1) return null;
  const endMarker = content.indexOf(CODEX_BLOCK_END, start + CODEX_BLOCK_START.length);
  if (endMarker === -1) {
    throw new CliError('Found an unclosed `# >>> agentmonitor otel >>>` marker in Codex config.toml.');
  }
  return { start, end: endMarker + CODEX_BLOCK_END.length };
}

function parseFirstTomlKey(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('"')) {
    let key = '';
    for (let i = 1; i < trimmed.length; i += 1) {
      const ch = trimmed[i] as string;
      if (ch === '\\' && i + 1 < trimmed.length) {
        key += trimmed[i + 1] as string;
        i += 1;
        continue;
      }
      if (ch === '"') return key;
      key += ch;
    }
    return null;
  }
  if (trimmed.startsWith("'")) {
    const close = trimmed.indexOf("'", 1);
    return close === -1 ? null : trimmed.slice(1, close);
  }
  const match = trimmed.match(/^([A-Za-z0-9_-]+)/);
  return match?.[1] ?? null;
}

function stripTomlLineComment(line: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i] as string;
    if (quote === '"') {
      if (ch === '\\') {
        i += 1;
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function stripMultilineTomlStrings(content: string): string {
  let out = '';
  let i = 0;
  let multiline: '"""' | "'''" | null = null;
  let singleLine: '"' | "'" | null = null;
  while (i < content.length) {
    if (multiline) {
      if (multiline === '"""' && content[i] === '\\') {
        i += 2;
        continue;
      }
      if (content.startsWith(multiline, i)) {
        multiline = null;
        i += 3;
        continue;
      }
      if (content[i] === '\n') out += '\n';
      i += 1;
      continue;
    }
    const ch = content[i] as string;
    if (singleLine) {
      out += ch;
      if (singleLine === '"' && ch === '\\' && i + 1 < content.length) {
        out += content[i + 1] as string;
        i += 2;
        continue;
      }
      if (ch === singleLine || ch === '\n') singleLine = null;
      i += 1;
      continue;
    }
    if (ch === '#') {
      const nl = content.indexOf('\n', i);
      if (nl === -1) break;
      out += '\n';
      i = nl + 1;
      continue;
    }
    if (content.startsWith('"""', i)) {
      multiline = '"""';
      out += '""';
      i += 3;
      continue;
    }
    if (content.startsWith("'''", i)) {
      multiline = "'''";
      out += "''";
      i += 3;
      continue;
    }
    if (ch === '"' || ch === "'") singleLine = ch;
    out += ch;
    i += 1;
  }
  return out;
}

function hasUnmanagedOtelTable(contentWithoutManagedBlock: string): boolean {
  const cleaned = stripMultilineTomlStrings(contentWithoutManagedBlock);
  let inRootTable = true;
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = stripTomlLineComment(rawLine).trim();
    if (!line) continue;
    if (line.startsWith('[')) {
      inRootTable = false;
      const inner = line.startsWith('[[') && line.endsWith(']]')
        ? line.slice(2, -2)
        : line.endsWith(']')
          ? line.slice(1, -1)
          : '';
      if (parseFirstTomlKey(inner) === 'otel') return true;
      continue;
    }
    if (inRootTable) {
      const eq = line.indexOf('=');
      if (eq > 0 && parseFirstTomlKey(line.slice(0, eq)) === 'otel') return true;
    }
  }
  return false;
}

export function installCodexOtelConfig(options: CodexOtelInstallOptions): CodexOtelInstallResult {
  const env = options.env ?? process.env;
  const url = validateUrl(options.url);
  const uninstall = Boolean(options.uninstall);
  const dryRun = Boolean(options.dryRun);
  const configPath = resolveCodexConfigPath(env);
  const block = renderManagedCodexBlock(url);

  const existed = fs.existsSync(configPath);
  const current = existed ? fs.readFileSync(configPath, 'utf8') : '';
  const range = findManagedBlockRange(current);

  if (uninstall) {
    if (!range) {
      return {
        action: 'noop',
        dry_run: dryRun,
        url,
        config_path: configPath,
        backup_path: null,
        block,
      };
    }
    const before = current.slice(0, range.start).replace(/\s+$/, '');
    const after = current.slice(range.end).replace(/^\s+/, '');
    const next = before && after
      ? `${before}\n\n${after}\n`
      : before
        ? `${before}\n`
        : after
          ? `${after}\n`
          : '';
    if (dryRun) {
      return {
        action: 'uninstall',
        dry_run: true,
        url,
        config_path: configPath,
        backup_path: null,
        block,
      };
    }
    const backupPath = backupFile(configPath);
    atomicWrite(configPath, next);
    return {
      action: 'uninstall',
      dry_run: false,
      url,
      config_path: configPath,
      backup_path: backupPath,
      block,
    };
  }

  const outsideManaged = range
    ? `${current.slice(0, range.start)}\n${current.slice(range.end)}`
    : current;
  if (hasUnmanagedOtelTable(outsideManaged)) {
    throw new CliError(
      `Existing [otel] configuration found in ${configPath}. `
      + 'Merge manually using `amon hooks print-codex-config` to avoid duplicate TOML tables.',
    );
  }

  let next: string;
  let action: 'install' | 'update' | 'noop';
  if (range) {
    const existingBlock = current.slice(range.start, range.end);
    action = existingBlock === block ? 'noop' : 'update';
    next = `${current.slice(0, range.start)}${block}${current.slice(range.end)}`;
    if (!next.endsWith('\n')) next += '\n';
  } else {
    action = 'install';
    const trimmed = current.replace(/\s+$/, '');
    next = trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`;
  }

  if (dryRun || action === 'noop') {
    return {
      action,
      dry_run: dryRun,
      url,
      config_path: configPath,
      backup_path: null,
      block,
    };
  }

  const backupPath = existed ? backupFile(configPath) : null;
  atomicWrite(configPath, next);
  return {
    action,
    dry_run: false,
    url,
    config_path: configPath,
    backup_path: backupPath,
    block,
  };
}
