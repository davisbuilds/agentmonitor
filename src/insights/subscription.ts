import { spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export type SubscriptionProvider = 'openai' | 'anthropic';

interface SubscriptionRequest {
  system: string;
  prompt: string;
  model: string;
}

interface CliRun {
  code: number | null;
  stdout: string;
  stderr: string;
}

interface ProviderCli {
  command: string;
  label: string;
  homeVariable: string;
  env: string[];
  containment: Record<string, string>;
  statusArgs: string[];
  statusProblem(run: CliRun): string | null;
  helpArgs: string[];
  hiddenFlags: string[];
  buildArgs(request: SubscriptionRequest, directory: string): Promise<string[]>;
  formatPrompt(prompt: string): string;
  readReply(run: CliRun): string;
}

const STATUS_TIMEOUT_MS = 10_000;
const STATUS_TTL_MS = 60_000;
const REPLY_TIMEOUT_MS = 5 * 60_000;
const KILL_GRACE_MS = 5_000;
const BASE_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR'];
const CODEX_FEATURES_OFF = [
  'shell_tool', 'unified_exec', 'apps', 'hooks', 'memories', 'plugins', 'multi_agent',
  'image_generation', 'view_image', 'browser_use', 'computer_use', 'goals',
].flatMap(feature => ['--disable', feature]);

// WHY: The call ignores user config, so it reads credentials from Codex's default file store. The
// sign-in check must read the same store. `auto` is unsafe here: saving a refreshed login to the
// keyring deletes the file the user's own Codex reads.
const CODEX_CREDENTIALS = ['-c', 'cli_auth_credentials_store="file"'];

// WHY: Codex loads the full instructions of any installed skill a prompt names as `$skill`, and has
// no switch for it. An invisible joiner after the `$` keeps the text readable and unmatched.
const JOINER = '\u2060';

const codexCli: ProviderCli = {
  command: 'codex',
  label: 'Codex CLI',
  homeVariable: 'CODEX_HOME',
  env: [],
  containment: {},
  statusArgs: ['login', 'status', ...CODEX_CREDENTIALS, ...CODEX_FEATURES_OFF],
  statusProblem(run) {
    if (/not logged in/i.test(run.stdout + run.stderr)) return 'Codex CLI is not signed in';
    if (run.code !== 0) return `Codex CLI could not report its sign-in: ${run.stderr.trim() || `status ${run.code}`}`;
    return /logged in using chatgpt/i.test(run.stdout + run.stderr) ? null : 'Codex CLI is signed in, but not with ChatGPT';
  },
  helpArgs: ['exec', '--help'],
  hiddenFlags: [],
  async buildArgs({ system, model }, directory) {
    const instructions = path.join(directory, 'instructions.md');
    await fs.writeFile(instructions, system, { mode: 0o600 });
    const settings = [
      `model_instructions_file=${JSON.stringify(instructions)}`,
      'project_doc_max_bytes=0',
      'skills.include_instructions=false',
      'history.persistence="none"',
      'approval_policy="never"',
    ];
    return [
      'exec', '--json', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check',
      '--sandbox', 'read-only', '--web-search', 'disabled', '--no-subagents', '--color', 'never', '-C', directory, '-m', model,
      ...settings.flatMap(setting => ['-c', setting]),
      ...CODEX_CREDENTIALS,
      ...CODEX_FEATURES_OFF,
      '-',
    ];
  },
  formatPrompt: prompt => prompt.replace(/\$(?=[\w:-])/g, `$$${JOINER}`),
  readReply(run) {
    let text = '';
    let failure = '';
    let completed = false;
    for (const line of run.stdout.split('\n')) {
      const event = parseObject(line);
      const item = event?.item as { type?: unknown; text?: unknown } | undefined;
      if (event?.type === 'item.completed' && item?.type === 'agent_message' && typeof item.text === 'string') {
        text = item.text;
      } else if (event?.type === 'turn.completed') {
        completed = true;
      } else if (event?.type === 'turn.failed') {
        failure = String((event.error as { message?: unknown } | undefined)?.message ?? 'turn failed');
      } else if (event?.type === 'error' && typeof event.message === 'string') {
        failure = event.message;
      }
    }
    if (run.code !== 0) throw new Error(`Codex CLI failed: ${failure || `exited with status ${run.code}`}`);
    if (!completed && failure) throw new Error(`Codex CLI failed: ${failure}`);
    return completed ? text.replaceAll(JOINER, '').trim() : '';
  },
};

const claudeCli: ProviderCli = {
  command: 'claude',
  label: 'Claude Code',
  homeVariable: 'CLAUDE_CONFIG_DIR',
  env: ['CLAUDE_CODE_OAUTH_TOKEN'],
  containment: {
    CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    CLAUDE_CODE_SKIP_PROMPT_HISTORY: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
  },
  statusArgs: ['--setting-sources', '', 'auth', 'status'],
  statusProblem(run) {
    const status = parseObject(run.stdout);
    if (!status?.loggedIn || run.code !== 0) return 'Claude Code is not signed in';
    return status.authMethod === 'claude.ai' || status.authMethod === 'oauth_token'
      ? null
      : 'Claude Code is signed in, but not with a Claude plan';
  },
  helpArgs: ['--help'],
  hiddenFlags: ['--max-turns'],
  async buildArgs({ system, model }) {
    return [
      '-p', '--output-format', 'json', '--model', model, '--system-prompt', system,
      '--tools', '', '--disallowedTools', '*', '--strict-mcp-config', '--setting-sources', '',
      '--settings', JSON.stringify({ disableAllHooks: true }), '--disable-slash-commands',
      '--no-session-persistence', '--restricted', '--permission-mode', 'dontAsk',
      '--permission-prompts', 'none', '--max-turns', '1',
    ];
  },
  formatPrompt: prompt => prompt,
  readReply(run) {
    const result = parseObject(run.stdout);
    const text = typeof result?.result === 'string' ? result.result.trim() : '';
    if (run.code !== 0 || result?.is_error || (result && result.subtype !== 'success')) {
      throw new Error(`Claude Code failed: ${text || result?.subtype || `exited with status ${run.code}`}`);
    }
    if (result?.stop_reason === 'refusal') throw new Error('Claude Code refused the request.');
    if (result?.stop_reason && result.stop_reason !== 'end_turn') {
      throw new Error(`Claude Code stopped early (${result.stop_reason}).`);
    }
    return text;
  },
};

const PROVIDER_CLIS: Record<SubscriptionProvider, ProviderCli> = { openai: codexCli, anthropic: claudeCli };

const statusChecks = new Map<SubscriptionProvider, { checkedAt: number; problem: Promise<string | null> }>();

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

async function withPrivateDirectory<T>(use: (directory: string) => Promise<T>): Promise<T> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'agentmonitor-insight-'));
  try {
    return await use(directory);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

const STOP_SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'];

/** Run `cleanUp` if this process is stopped before the returned function is called. */
function onStop(cleanUp: () => void): () => void {
  const release = (): void => {
    process.off('exit', cleanUp);
    for (const signal of STOP_SIGNALS) process.off(signal, onSignal);
  };
  const onSignal = (signal: NodeJS.Signals): void => {
    release();
    cleanUp();
    // WHY: a listener replaces Node's default of exiting, so do that unless the server handles the signal.
    if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
  };
  process.once('exit', cleanUp);
  for (const signal of STOP_SIGNALS) process.on(signal, onSignal);
  return release;
}

function runCli(cli: ProviderCli, args: string[], cwd: string, input: string, timeoutMs: number): Promise<CliRun> {
  const env: NodeJS.ProcessEnv = { ...cli.containment };
  for (const name of [...BASE_ENV, ...cli.env]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  const home = process.env[cli.homeVariable];
  // WHY: Claude Code names its Keychain entry after the exact CLAUDE_CONFIG_DIR text, so even a dropped
  // trailing slash looks signed out.
  if (home) env[cli.homeVariable] = path.isAbsolute(home) ? home : path.resolve(home);
  return new Promise((resolve, reject) => {
    const child = spawn(cli.command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    // WHY: `codex` or `claude` can be a launcher script. Its own process group lets a timeout stop the
    // CLI it started, which would otherwise keep running and hold the output open. The group no longer
    // gets the signals that stop AgentMonitor, so onStop passes them on.
    const stop = (signal: NodeJS.Signals): void => {
      try {
        if (child.pid) process.kill(-child.pid, signal);
      } catch (error) {
        // WHY: macOS reports EPERM instead of ESRCH for a group whose last process has just exited.
        if (!['ESRCH', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      }
    };
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let forceKill: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      stop('SIGTERM');
      forceKill = setTimeout(() => {
        stop('SIGKILL');
        child.stdout.destroy();
        child.stderr.destroy();
      }, KILL_GRACE_MS);
    }, timeoutMs);
    const release = onStop(() => {
      stop('SIGKILL');
      rmSync(cwd, { recursive: true, force: true });
    });
    const settle = (finish: () => void): void => {
      clearTimeout(timer);
      clearTimeout(forceKill);
      release();
      finish();
    };
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    child.stdin.on('error', () => {});
    child.on('error', (error: NodeJS.ErrnoException) => settle(() => reject(new Error(
      error.code === 'ENOENT' ? `${cli.label} is not installed or not on PATH` : `could not start ${cli.label}: ${error.message}`,
    ))));
    child.on('close', code => settle(() => {
      if (timedOut) reject(new Error(`${cli.label} timed out after ${timeoutMs / 1000}s`));
      else resolve({ code, stdout, stderr });
    }));
    child.stdin.end(input);
  });
}

async function checkStatus(cli: ProviderCli): Promise<string | null> {
  try {
    return await withPrivateDirectory(async directory => {
      const [status, help] = await Promise.all([cli.statusArgs, cli.helpArgs].map(
        args => runCli(cli, args, directory, '', STATUS_TIMEOUT_MS),
      ));
      const callArgs = await cli.buildArgs({ system: '', prompt: '', model: '' }, directory);
      const supported = new Set([...cli.hiddenFlags, ...help!.stdout.match(/--[\w-]+/g) ?? []]);
      const missing = [...new Set(callArgs)].filter(arg => (
        arg.startsWith('--') && !supported.has(arg)
      ));
      return cli.statusProblem(status!)
        ?? (missing.length > 0 ? `This ${cli.label} version does not support ${missing.join(', ')}` : null);
    });
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/**
 * Why the provider's signed-in CLI cannot be used, or null when it can. Sends no
 * content. `fresh` skips the shared recent answer.
 */
export function subscriptionProblem(provider: SubscriptionProvider, fresh = false): Promise<string | null> {
  const cached = statusChecks.get(provider);
  if (!fresh && cached && Date.now() - cached.checkedAt < STATUS_TTL_MS) return cached.problem;
  const problem = checkStatus(PROVIDER_CLIS[provider]);
  statusChecks.set(provider, { checkedAt: Date.now(), problem });
  return problem;
}

/** Forget cached sign-in checks. */
export function resetSubscriptionStatusForTests(): void {
  statusChecks.clear();
}

/**
 * Ask the provider's official CLI for one reply on the user's own plan.
 *
 * AgentMonitor never reads the CLI's credentials. The call runs in an empty private
 * directory with machine access, subagents, skills, hooks, user settings and session
 * history off, so it cannot act on the prompt or appear as a session, and API keys are left
 * out of its environment. Codex still adds the global `AGENTS.md` from its home directory;
 * it has no switch for that.
 */
export function completeOnSubscription(
  provider: SubscriptionProvider,
  request: SubscriptionRequest,
  timeoutMs = REPLY_TIMEOUT_MS,
): Promise<string> {
  const cli = PROVIDER_CLIS[provider];
  return withPrivateDirectory(async directory => cli.readReply(
    await runCli(cli, await cli.buildArgs(request, directory), directory, cli.formatPrompt(request.prompt), timeoutMs),
  ));
}
