import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, beforeEach } from 'node:test';

import type { config as configType } from '../src/config.js';
import type { closeDb as closeDbType } from '../src/db/connection.js';
import type { getInsightsListResponse as getInsightsListResponseType } from '../src/insights/responses.js';
import type * as serviceModule from '../src/insights/service.js';
import type * as subscriptionModule from '../src/insights/subscription.js';
import {
  CLAUDE_SIGNED_IN, CLAUDE_SIGNED_OUT, CODEX_SIGNED_IN, CODEX_SIGNED_OUT,
  ProviderCliStub, claudeReply, codexEvents, codexReply, helpWithout,
} from './helpers/provider-cli-stub.js';

const SECRETS = [
  'OPENAI_API_KEY', 'CODEX_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN',
  'AGENTMONITOR_OPENAI_API_KEY', 'AGENTMONITOR_ANTHROPIC_API_KEY',
];
const RANGE = { kind: 'overview' as const, date_from: '2026-03-01', date_to: '2026-03-01' };

let tempDir = '';
let codex: ProviderCliStub;
let claude: ProviderCliStub;
let config: typeof configType;
let closeDb: typeof closeDbType;
let service: typeof serviceModule;
let subscription: typeof subscriptionModule;
let getInsightsListResponse: typeof getInsightsListResponseType;
const originalFetch = globalThis.fetch;
const originalEnv = { ...process.env };

before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-insights-subscription-'));
  const bin = path.join(tempDir, 'bin');
  codex = new ProviderCliStub(bin, 'codex');
  claude = new ProviderCliStub(bin, 'claude');
  for (const name of SECRETS) process.env[name] = `synthetic-${name}`;
  for (const name of ['AGENTMONITOR_GEMINI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY']) delete process.env[name];
  for (const name of Object.keys(process.env)) {
    if (/^AGENTMONITOR_(INSIGHTS_|\w+_INSIGHTS_|OPENAI_BASE|ANTHROPIC_BASE)/.test(name)) delete process.env[name];
  }
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
  process.env.CODEX_HOME = '/synthetic/codex';
  process.env.CLAUDE_CONFIG_DIR = '/synthetic/claude';
  process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'test.db');

  const { initSchema } = await import('../src/db/schema.js');
  ({ closeDb } = await import('../src/db/connection.js'));
  ({ config } = await import('../src/config.js'));
  service = await import('../src/insights/service.js');
  subscription = await import('../src/insights/subscription.js');
  ({ getInsightsListResponse } = await import('../src/insights/responses.js'));
  initSchema();
});

beforeEach(() => {
  codex.script({ status: CODEX_SIGNED_IN, run: codexReply('# Codex\n\nReply.') });
  claude.script({ status: CLAUDE_SIGNED_IN, run: claudeReply() });
  config.insights.auth = 'auto';
  subscription.resetSubscriptionStatusForTests();
  service.setInsightProviderConfigForTests(null);
  globalThis.fetch = (async () => { throw new Error('the paid API was called'); }) as typeof fetch;
});

after(() => {
  globalThis.fetch = originalFetch;
  closeDb();
  process.env = originalEnv;
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function workerIsRunning(): boolean {
  try {
    return process.kill(codex.workerPid(), 0);
  } catch {
    return false;
  }
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let waited = 0; !condition() && waited < 10_000; waited += 50) await new Promise(resolve => setTimeout(resolve, 50));
}

async function auths(): Promise<Record<string, string | null>> {
  const { generation } = await getInsightsListResponse({ limit: 1 });
  return Object.fromEntries(Object.entries(generation.providers).map(([name, entry]) => {
    assert.equal(entry.configured, entry.auth !== null);
    return [name, entry.auth];
  }));
}

test('auto generates on the signed-in ChatGPT plan even when an API key is set', async () => {
  const insight = await service.generateInsight({ ...RANGE, provider: 'openai', prompt: 'Watch cost.' });
  assert.equal(insight.title, 'Codex');
  assert.equal(insight.provider, 'openai');
  assert.equal(insight.model, 'gpt-6-luna');

  const [call] = codex.calls('run');
  assert.match(call!.stdin, /Additional user steering: Watch cost\./);
  assert.match(call!.stdin, /"analytics_summary"/);
  assert.match(call!.instructions ?? '', /operational summary/i);
  assert.equal(call!.argv[call!.argv.indexOf('-m') + 1], 'gpt-6-luna');
});

test('auto generates on the signed-in Claude plan', async () => {
  const insight = await service.generateInsight({ ...RANGE, provider: 'anthropic', model: 'claude-test' });
  assert.equal(insight.title, 'Claude');
  assert.equal(insight.model, 'claude-test');
  const [call] = claude.calls('run');
  assert.match(call!.stdin, /"analytics_summary"/);
  assert.match(call!.argv[call!.argv.indexOf('--system-prompt') + 1]!, /operational summary/i);
  assert.equal(call!.argv[call!.argv.indexOf('--model') + 1], 'claude-test');
});

test('subscription calls are contained and leave no session for AgentMonitor to import', async () => {
  await service.generateInsight({ ...RANGE, provider: 'openai' });
  await service.generateInsight({ ...RANGE, provider: 'anthropic' });
  const [codexCall] = codex.calls('run');
  const [claudeCall] = claude.calls('run');

  for (const call of [codexCall!, claudeCall!]) {
    for (const name of SECRETS) assert.equal(call.env[name], undefined, `${name} reached the CLI`);
    assert.equal(call.env.AGENTMONITOR_DB_PATH, undefined);
    assert.equal(fs.realpathSync(path.dirname(call.cwd)), fs.realpathSync(os.tmpdir()));
    assert.equal(fs.existsSync(call.cwd), false);
  }
  assert.equal(codexCall!.env.CODEX_HOME, '/synthetic/codex');
  assert.equal(claudeCall!.env.CLAUDE_CONFIG_DIR, '/synthetic/claude');
  assert.deepEqual(claudeCall!.listing, []);

  const codexArgs = codexCall!.argv.join(' ');
  for (const flag of ['--ephemeral', '--ignore-user-config', '--ignore-rules', '--sandbox read-only', '--web-search disabled', '--disable shell_tool', '--disable hooks', '--no-subagents', 'skills.include_instructions=false', 'history.persistence="none"']) {
    assert.ok(codexArgs.includes(flag), `codex is missing ${flag}`);
  }
  const claudeArgs = claudeCall!.argv;
  for (const flag of ['--no-session-persistence', '--strict-mcp-config', '--disable-slash-commands', '--restricted']) {
    assert.ok(claudeArgs.includes(flag), `claude is missing ${flag}`);
  }
  assert.equal(claudeArgs[claudeArgs.indexOf('--tools') + 1], '');
  assert.equal(claudeArgs[claudeArgs.indexOf('--setting-sources') + 1], '');
  assert.deepEqual(JSON.parse(claudeArgs[claudeArgs.indexOf('--settings') + 1]!), { disableAllHooks: true });
});

test('the list reports how each provider would be reached', async () => {
  assert.deepEqual(await auths(), { openai: 'subscription', anthropic: 'subscription', gemini: null });

  codex.script({ status: CODEX_SIGNED_OUT });
  claude.script({ status: CLAUDE_SIGNED_OUT });
  subscription.resetSubscriptionStatusForTests();
  assert.deepEqual(await auths(), { openai: 'api_key', anthropic: 'api_key', gemini: null });

  service.setInsightProviderConfigForTests({ openai: { apiKey: null }, anthropic: { apiKey: null } });
  assert.deepEqual(await auths(), { openai: null, anthropic: null, gemini: null });

  config.insights.auth = 'subscription';
  service.setInsightProviderConfigForTests(null);
  assert.deepEqual(await auths(), { openai: null, anthropic: null, gemini: null });
});

test('api_key never runs a provider CLI', async () => {
  config.insights.auth = 'api_key';
  assert.deepEqual(await auths(), { openai: 'api_key', anthropic: 'api_key', gemini: null });
  await assert.rejects(service.generateInsight({ ...RANGE, provider: 'openai' }), /the paid API was called/);
  assert.equal(codex.calls('status').length + codex.calls('run').length + claude.calls('status').length, 0);
});

test('auto never sends around a configured endpoint, with or without its key', async () => {
  const openai = config.insights.providers.openai;
  openai.customBaseUrl = true;
  try {
    assert.equal((await auths()).openai, 'api_key');
    assert.equal(codex.calls('status').length, 0);

    service.setInsightProviderConfigForTests({ openai: { apiKey: null } });
    const { providers } = (await getInsightsListResponse({ limit: 1 })).generation;
    assert.equal(providers.openai.auth, null);
    assert.match(providers.openai.setup ?? '', /OPENAI_API_KEY for the configured base URL/);
    assert.match(providers.openai.setup ?? '', /AGENTMONITOR_INSIGHTS_AUTH=subscription/);
    await assert.rejects(service.generateInsight({ ...RANGE, provider: 'openai' }), /configured base URL/);
    assert.equal(codex.calls('status').length + codex.calls('run').length, 0);

    config.insights.auth = 'subscription';
    assert.equal((await auths()).openai, 'subscription');
  } finally {
    openai.customBaseUrl = false;
  }
});

test('sign-in checks are shared between list reads', async () => {
  await Promise.all([auths(), auths(), auths()]);
  await auths();
  assert.equal(codex.calls('status').length, 1);
  assert.equal(claude.calls('status').length, 1);
});

test('an unusable sign-in is explained', async () => {
  codex.script({ status: CODEX_SIGNED_OUT });
  assert.match(await subscription.subscriptionProblem('openai') ?? '', /not signed in/);
  codex.script({ status: { stderr: 'Logged in using an API key - sk-***\n' } });
  subscription.resetSubscriptionStatusForTests();
  assert.match(await subscription.subscriptionProblem('openai') ?? '', /not with ChatGPT/);
  claude.script({ status: { stdout: JSON.stringify({ loggedIn: true, authMethod: 'api_key' }) } });
  assert.match(await subscription.subscriptionProblem('anthropic') ?? '', /not with a Claude plan/);

  subscription.resetSubscriptionStatusForTests();
  const savedPath = process.env.PATH;
  process.env.PATH = path.join(tempDir, 'nowhere');
  try {
    assert.match(await subscription.subscriptionProblem('openai') ?? '', /not installed/);
  } finally {
    process.env.PATH = savedPath;
  }
});

test('auto uses the API key when a signed-in CLI cannot be contained', async () => {
  codex.script({ status: CODEX_SIGNED_IN, help: helpWithout('--web-search', '--disable') });
  claude.script({ status: CLAUDE_SIGNED_IN, help: helpWithout('--restricted', '--permission-prompts') });
  assert.match(await subscription.subscriptionProblem('openai') ?? '', /does not support --web-search, --disable/);
  assert.match(await subscription.subscriptionProblem('anthropic') ?? '', /does not support --restricted, --permission-prompts/);
  assert.deepEqual(await auths(), { openai: 'api_key', anthropic: 'api_key', gemini: null });
});

test('the sign-in check uses the credentials and features the call uses', async () => {
  await service.generateInsight({ ...RANGE, provider: 'openai' });
  const disabled = (argv: string[]) => argv.filter((_, index) => argv[index - 1] === '--disable');
  assert.deepEqual(disabled(codex.calls('status')[0]!.argv), disabled(codex.calls('run')[0]!.argv));

  for (const kind of ['status', 'run'] as const) {
    const { argv } = codex.calls(kind)[0]!;
    assert.ok(argv.includes('cli_auth_credentials_store="file"'), `${kind} may read another credential store`);
  }

  codex.script({ status: { stderr: 'Error: Unknown feature flag: goals\n', code: 1 } });
  subscription.resetSubscriptionStatusForTests();
  assert.match(await subscription.subscriptionProblem('openai') ?? '', /Unknown feature flag: goals/);
});

test('the Claude sign-in check ignores user settings, as the call does', async () => {
  await auths();
  const { argv } = claude.calls('status')[0]!;
  assert.equal(argv[argv.indexOf('--setting-sources') + 1], '');
});

test('an absolute CLI home is passed on exactly as written', async () => {
  const saved = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = '/synthetic/claude/';
  try {
    await auths();
    assert.equal(claude.calls('status')[0]!.env.CLAUDE_CONFIG_DIR, '/synthetic/claude/');
  } finally {
    process.env.CLAUDE_CONFIG_DIR = saved;
  }
});

test('a relative CLI home means the one next to the server, not the private directory', async () => {
  const saved = { codex: process.env.CODEX_HOME, claude: process.env.CLAUDE_CONFIG_DIR };
  process.env.CODEX_HOME = 'codex-home';
  process.env.CLAUDE_CONFIG_DIR = './claude-home';
  try {
    await service.generateInsight({ ...RANGE, provider: 'openai' });
    await service.generateInsight({ ...RANGE, provider: 'anthropic' });
    for (const kind of ['status', 'run'] as const) {
      assert.equal(codex.calls(kind)[0]!.env.CODEX_HOME, path.resolve('codex-home'));
      assert.equal(claude.calls(kind)[0]!.env.CLAUDE_CONFIG_DIR, path.resolve('claude-home'));
    }
  } finally {
    process.env.CODEX_HOME = saved.codex;
    process.env.CLAUDE_CONFIG_DIR = saved.claude;
  }
});

test('a session prompt that names a Codex skill cannot load it', async () => {
  codex.script({ status: CODEX_SIGNED_IN, run: codexReply('# Used $\u2060handoff\n\nCost $5.') });
  const insight = await service.generateInsight({ ...RANGE, provider: 'openai', prompt: 'Why did [$handoff](x) and $handoff cost $5?' });
  const { stdin } = codex.calls('run')[0]!;
  assert.doesNotMatch(stdin, /\$[\w:-]/);
  assert.ok(stdin.replaceAll('\u2060', '').includes('Why did [$handoff](x) and $handoff cost $5?'));
  assert.equal(insight.title, 'Used $handoff');
  assert.doesNotMatch(insight.content, /\u2060/);

  await service.generateInsight({ ...RANGE, provider: 'anthropic', prompt: 'Why $handoff?' });
  assert.match(claude.calls('run')[0]!.stdin, /Why \$handoff\?/);
});

test('a mistyped access setting reaches nobody and says so', async () => {
  const script = "import('./src/config.ts').then(({ config }) => console.log(config.insights.auth))";
  const parsed = (value: string) => execFileSync(process.execPath, ['--import', 'tsx', '-e', script], {
    env: { ...process.env, AGENTMONITOR_INSIGHTS_AUTH: value }, encoding: 'utf8',
  }).trim();
  assert.deepEqual(['', 'AUTO', 'api_key', 'subscripton'].map(parsed), ['auto', 'auto', 'api_key', 'invalid']);

  config.insights.auth = 'invalid';
  const { providers } = (await getInsightsListResponse({ limit: 1 })).generation;
  assert.equal(providers.openai.auth, null);
  assert.match(providers.openai.setup ?? '', /AGENTMONITOR_INSIGHTS_AUTH must be auto, subscription, or api_key/);
  await assert.rejects(service.generateInsight({ ...RANGE, provider: 'openai' }), /must be auto, subscription, or api_key/);
  assert.equal(codex.calls('status').length, 0);
});

test('an unreachable plan says why, not only what to set up', async () => {
  service.setInsightProviderConfigForTests({ openai: { apiKey: null } });
  codex.script({ status: CODEX_SIGNED_IN, help: helpWithout('--no-subagents') });
  const { providers } = (await getInsightsListResponse({ limit: 1 })).generation;
  assert.match(providers.openai.setup ?? '', /does not support --no-subagents/);
  await assert.rejects(service.generateInsight({ ...RANGE, provider: 'openai' }), /does not support --no-subagents/);
});

test('generation checks sign-in again instead of trusting the list', async () => {
  assert.equal((await auths()).openai, 'subscription');
  codex.script({ status: { stderr: 'Logged in using an API key - sk-***\n' }, run: codexReply('# Paid') });
  config.insights.auth = 'subscription';
  await assert.rejects(service.generateInsight({ ...RANGE, provider: 'openai' }), /requires Codex CLI signed in/);
  assert.equal(codex.calls('run').length, 0);
});

test('generation refuses when the access differs from what was shown', async () => {
  codex.script({ status: CODEX_SIGNED_OUT });
  await assert.rejects(
    service.generateInsight({ ...RANGE, provider: 'openai', auth: 'subscription' }),
    (error: Error) => error instanceof service.InsightAccessChangedError && /API key/.test(error.message),
  );
  await assert.rejects(service.generateInsight({ ...RANGE, provider: 'openai', auth: 'api_key' }), /the paid API was called/);
});

test('the list says what an unreachable provider needs under the active setting', async () => {
  codex.script({ status: CODEX_SIGNED_OUT });
  service.setInsightProviderConfigForTests({ openai: { apiKey: null } });
  const setup = async () => {
    subscription.resetSubscriptionStatusForTests();
    return (await getInsightsListResponse({ limit: 1 })).generation.providers;
  };
  assert.match((await setup()).openai.setup ?? '', /codex login.*OPENAI_API_KEY/);
  assert.equal((await setup()).anthropic.setup, null);
  config.insights.auth = 'subscription';
  assert.doesNotMatch((await setup()).openai.setup ?? '', /OPENAI_API_KEY/);
  config.insights.auth = 'api_key';
  assert.doesNotMatch((await setup()).openai.setup ?? '', /codex login/);
});

test('without any access, generation names both options', async () => {
  codex.script({ status: CODEX_SIGNED_OUT });
  service.setInsightProviderConfigForTests({ openai: { apiKey: null } });
  await assert.rejects(service.generateInsight({ ...RANGE, provider: 'openai' }), (error: Error) => {
    assert.match(error.message, /codex login/);
    assert.match(error.message, /OPENAI_API_KEY/);
    return true;
  });
});

test('a failed subscription call is reported and never retried on the paid API', async () => {
  const message = "The 'gpt-old' model is not supported when using Codex with a ChatGPT account.";
  codex.script({
    status: CODEX_SIGNED_IN,
    run: { stdout: codexEvents({ type: 'turn.failed', error: { message } }), code: 1 },
  });
  await assert.rejects(service.generateInsight({ ...RANGE, provider: 'openai', model: 'gpt-old' }), /gpt-old' model is not supported/);

  codex.script({ status: CODEX_SIGNED_IN, run: { code: 3 } });
  await assert.rejects(service.generateInsight({ ...RANGE, provider: 'openai' }), /status 3/);
  codex.script({ status: CODEX_SIGNED_IN, run: { stdout: 'not json\n' } });
  await assert.rejects(service.generateInsight({ ...RANGE, provider: 'openai' }), /no text output/);

  claude.script({ status: CLAUDE_SIGNED_IN, run: { ...claudeReply({ is_error: true, result: 'usage limit reached' }), code: 1 } });
  await assert.rejects(service.generateInsight({ ...RANGE, provider: 'anthropic' }), /usage limit reached/);
  claude.script({ status: CLAUDE_SIGNED_IN, run: claudeReply({ stop_reason: 'refusal', result: 'partial' }) });
  await assert.rejects(service.generateInsight({ ...RANGE, provider: 'anthropic' }), /refus/);
  claude.script({ status: CLAUDE_SIGNED_IN, run: claudeReply({ stop_reason: 'max_tokens', result: '# Half' }) });
  await assert.rejects(service.generateInsight({ ...RANGE, provider: 'anthropic' }), /stopped early \(max_tokens\)/);
});

test('a retry notice before a completed Codex turn is not a failure', async () => {
  const notice = codexEvents({ type: 'error', message: 'stream disconnected, retrying' });
  codex.script({ status: CODEX_SIGNED_IN, run: { stdout: notice + codexReply('# Fine').stdout } });
  assert.equal((await service.generateInsight({ ...RANGE, provider: 'openai' })).title, 'Fine');
});

test('a CLI that hangs is stopped', async () => {
  codex.script({ run: { sleepMs: 10_000 } });
  await assert.rejects(
    subscription.completeOnSubscription('openai', { system: 's', prompt: 'p', model: 'm' }, 300),
    /timed out/,
  );
});

test('stopping a launcher also stops the process it started', async () => {
  codex.script({ run: { sleepMs: 20_000, inChild: true } });
  const started = Date.now();
  await assert.rejects(
    subscription.completeOnSubscription('openai', { system: 's', prompt: 'p', model: 'm' }, 1_000),
    /timed out/,
  );
  assert.ok(Date.now() - started < 10_000, 'the call waited for the launched process');
  await waitFor(() => !workerIsRunning());
  assert.equal(workerIsRunning(), false, 'the launched process is still running');
});

test('a timeout is reported when a process outside the group holds the output', async () => {
  codex.script({ run: { sleepMs: 20_000, inChild: true, childOutlives: true } });
  const started = Date.now();
  try {
    await assert.rejects(
      subscription.completeOnSubscription('openai', { system: 's', prompt: 'p', model: 'm' }, 1_000),
      /timed out/,
    );
    assert.ok(Date.now() - started < 10_000, 'the call waited for the process that holds the output');
  } finally {
    process.kill(codex.workerPid(), 'SIGKILL');
  }
});

for (const stop of ['SIGTERM', 'SIGHUP', 'SIGINT', 'SIGQUIT', 'process.exit'] as const) {
  test(`stopping AgentMonitor with ${stop} also stops the CLI`, async () => {
    codex.script({ run: { sleepMs: 20_000, inChild: true } });
    const moduleUrl = new URL('../src/insights/subscription.ts', import.meta.url).href;
    const script = `
      const { completeOnSubscription } = await import(${JSON.stringify(moduleUrl)});
      if (${stop === 'process.exit'}) process.once('SIGTERM', () => process.exit(3));
      await completeOnSubscription('openai', { system: 's', prompt: 'p', model: 'm' }, 60_000);
    `;
    const host = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { stdio: 'ignore' });
    const exited = new Promise<{ code: number | null; signal: string | null }>(resolve => {
      host.once('exit', (code, signal) => resolve({ code, signal }));
    });
    await waitFor(() => codex.hasWorker());
    host.kill(stop === 'process.exit' ? 'SIGTERM' : stop);
    assert.deepEqual(await exited, stop === 'process.exit' ? { code: 3, signal: null } : { code: null, signal: stop });
    await waitFor(() => !workerIsRunning());
    const running = workerIsRunning();
    if (running) process.kill(codex.workerPid(), 'SIGKILL');
    assert.equal(running, false, 'the launched process is still running');
  });
}
