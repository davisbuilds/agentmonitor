import os from 'node:os';
import path from 'node:path';

function userHome(env: NodeJS.ProcessEnv): string {
  return env.HOME?.trim() || os.homedir();
}

function resolveOverride(value: string, env: NodeJS.ProcessEnv, cwd: string): string {
  const home = userHome(env);
  const expanded = value === '~' ? home : value.startsWith('~/') ? path.join(home, value.slice(2)) : value;
  return path.resolve(cwd, expanded);
}

export function resolveClaudeDir(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string {
  const override = env.AGENTMONITOR_CLAUDE_DIR?.trim() || env.CLAUDE_CONFIG_DIR?.trim();
  if (override) return resolveOverride(override, env, cwd);
  return path.join(userHome(env), '.claude');
}

export function resolveAntigravityDirs(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string[] {
  const override = env.AGENTMONITOR_ANTIGRAVITY_DIR?.trim();
  if (override) return [resolveOverride(override, env, cwd)];
  const home = userHome(env);
  return [...new Set([
    path.join(home, '.gemini', 'antigravity-cli'),
    path.join(home, '.gemini', 'antigravity'),
  ])];
}

export function resolveAntigravityDir(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string {
  return resolveAntigravityDirs(env, cwd)[0]!;
}
