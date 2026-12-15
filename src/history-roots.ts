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
  const override = env.AGENTMONITOR_CLAUDE_DIR?.trim();
  if (override) return resolveOverride(override, env, cwd);
  return path.join(userHome(env), '.claude');
}

export function resolveAntigravityDir(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string {
  const override = env.AGENTMONITOR_ANTIGRAVITY_DIR?.trim();
  if (override) return resolveOverride(override, env, cwd);
  return path.join(userHome(env), '.gemini', 'antigravity-cli');
}
