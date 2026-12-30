import fs from 'node:fs';
import path from 'node:path';
import { resolveDbPath } from '../db-path.js';
import { CliError } from './errors.js';

// WHY: launchd and systemd unit files store environment values in plaintext; a warehouse DSN may
// contain a password.
const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|DSN/;
const TEST_ONLY = new Set(['AGENTMONITOR_PORTLESS_CLI']);

// WHY: Services start in the install directory; relative paths from the invoking shell would
// resolve differently.
export const PATH_SETTINGS = new Set([
  'AGENTMONITOR_DB_PATH',
  'AGENTMONITOR_PROJECTS_DIR',
  'AGENTMONITOR_CLAUDE_DIR',
  'AGENTMONITOR_ANTIGRAVITY_DIR',
  'AGENTMONITOR_EXECUTIONS_DIR',
  'AGENTMONITOR_HOOK_SPOOL_DIR',
  'AGENTMONITOR_USAGE_BUDGETS_PATH',
  'AGENTMONITOR_PLAN_PRICES_PATH',
  'AGENTMONITOR_TRACE_QUALITY_FINDINGS_PATH',
  'AGENTMONITOR_CLAUDE_SIGNIN_FILE',
  'CODEX_HOME',
  'CLAUDE_CONFIG_DIR',
]);
export const PATH_LIST_SETTINGS = new Set(['AGENTMONITOR_SKILL_CATALOG_DIRS', 'AGENTMONITOR_GIT_EXCLUDE_DIRS']);

function absolutePath(value: string, cwd: string, home: string): string {
  const expanded = value === '~' ? home : value.startsWith('~/') ? path.join(home, value.slice(2)) : value;
  // WHY: Claude Code names its Keychain entry after the exact CLAUDE_CONFIG_DIR text, so an absolute
  // path is recorded as written.
  return path.isAbsolute(expanded) ? expanded : path.resolve(cwd, expanded);
}

function recordedName(name: string): boolean {
  if (name === 'PATH' || name === 'CODEX_HOME' || name === 'CLAUDE_CONFIG_DIR' || name === 'XDG_STATE_HOME') return true;
  return name.startsWith('AGENTMONITOR_') && !name.startsWith('AGENTMONITOR_TEST_') && !TEST_ONLY.has(name);
}

export interface BuiltServiceBase {
  entry: string;
  programArguments: string[];
  workingDirectory: string;
  environment: Record<string, string>;
  skippedSecrets: string[];
  dbPath: string;
}

export function buildServiceBase(input: {
  home: string;
  nodePath: string;
  entryScript: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
}): BuiltServiceBase {
  const entry = fs.realpathSync(input.entryScript);
  if (path.basename(path.dirname(entry)) !== 'dist') {
    throw new CliError(
      `The service runs the built CLI, but this command is running ${entry}. `
      + 'Build the CLI (or run the installed `amon` binary), then run `amon service install`.',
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
      environment[name] = absolutePath(value.trim(), input.cwd, input.home);
    } else if (PATH_LIST_SETTINGS.has(name)) {
      environment[name] = value.split(path.delimiter).map(item => item.trim()).filter(Boolean)
        .map(item => absolutePath(item, input.cwd, input.home)).join(path.delimiter);
    } else {
      environment[name] = value;
    }
  }

  // WHY: Service operations must use the database belonging to the installed build, even when
  // invoked from another checkout.
  const workingDirectory = path.dirname(path.dirname(entry));
  const resolvedEnv: NodeJS.ProcessEnv = { HOME: input.home, ...input.env };
  return {
    entry,
    programArguments: [input.nodePath, entry, 'serve', '--no-portless'],
    workingDirectory,
    environment,
    skippedSecrets,
    dbPath: path.resolve(input.cwd, resolveDbPath(resolvedEnv, workingDirectory)),
  };
}
