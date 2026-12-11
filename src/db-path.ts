import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The default database path, resolved the same way for every entry point.
 *
 * This lives outside config.ts on purpose. config.ts evaluates
 * `export const config = createConfig()` on import, which snapshots process.env;
 * importing it from the CLI would freeze that snapshot before a command (or a
 * test's `before()` hook) has set AGENTMONITOR_DB_PATH. This module has no
 * side effects, so both the server config and `amon status` can share one
 * resolver without either inheriting the other's import timing.
 */

const packageRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

function userStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME?.trim() || os.homedir();
  const xdgState = env.XDG_STATE_HOME?.trim();
  const stateRoot = xdgState && path.isAbsolute(xdgState)
    ? xdgState
    : path.join(home, '.local', 'state');
  return path.join(stateRoot, 'agentmonitor');
}

function isCheckoutInstall(installRoot: string): boolean {
  return fs.existsSync(path.join(installRoot, '.git'));
}

/**
 * The default database lives with the checkout when run from git, or in user
 * state when installed as a package — never relative to the shell's working
 * directory. An explicit AGENTMONITOR_DB_PATH is always honored as given.
 */
export function resolveDbPath(env: NodeJS.ProcessEnv = process.env, installRoot: string = packageRoot): string {
  const configured = env.AGENTMONITOR_DB_PATH?.trim();
  if (configured) return configured;
  return defaultDbPath(installRoot, env);
}

/** The database an install opens when none is configured. */
export function defaultDbPath(installRoot: string, env: NodeJS.ProcessEnv = process.env): string {
  const checkoutDb = path.join(installRoot, 'data', 'agentmonitor.db');
  if (isCheckoutInstall(installRoot) || fs.existsSync(checkoutDb)) return checkoutDb;
  return path.join(userStateDir(env), 'agentmonitor.db');
}
