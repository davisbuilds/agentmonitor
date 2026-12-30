import fs from 'node:fs';
import path from 'node:path';

export interface StubReply {
  stdout?: string;
  stderr?: string;
  code?: number;
  sleepMs?: number;
  /** Leave the waiting to a child that keeps this process's output open, like a launcher script. */
  inChild?: boolean;
  /** Put that child in its own process group and exit at once, leaving the output open. */
  childOutlives?: boolean;
}

export interface StubCall {
  kind: 'status' | 'help' | 'run';
  argv: string[];
  cwd: string;
  listing: string[];
  env: Record<string, string>;
  stdin: string;
  instructions: string | null;
}

const SCRIPT = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const argv = process.argv.slice(2);
const kind = argv.includes('--help') ? 'help' : /(^| )(login|auth) status( |$)/.test(argv.join(' ')) ? 'status' : 'run';
const reply = JSON.parse(fs.readFileSync(path.join(__dirname, path.basename(__filename) + '.json'), 'utf8'))[kind];
const setting = argv.find(arg => arg.startsWith('model_instructions_file='));
const call = {
  argv,
  cwd: process.cwd(),
  listing: fs.readdirSync('.'),
  env: process.env,
  kind,
  stdin: kind === 'run' ? fs.readFileSync(0, 'utf8') : '',
  instructions: setting ? fs.readFileSync(JSON.parse(setting.slice(setting.indexOf('=') + 1)), 'utf8') : null,
};
fs.appendFileSync(path.join(__dirname, path.basename(__filename) + '.calls'), JSON.stringify(call) + '\\n');
if (reply.inChild) {
  const worker = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, ' + reply.sleepMs + ')'], { stdio: 'inherit', detached: Boolean(reply.childOutlives) });
  fs.writeFileSync(path.join(__dirname, path.basename(__filename) + '.worker'), String(worker.pid));
}
setTimeout(() => {
  process.stdout.write(reply.stdout ?? '');
  process.stderr.write(reply.stderr ?? '');
  process.exitCode = reply.code ?? 0;
  if (reply.childOutlives) process.exit();
}, reply.childOutlives ? 0 : reply.sleepMs ?? 0);
`;

const CURRENT_HELP = [
  '--json', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check', '--sandbox <MODE>',
  '--web-search <MODE>', '--no-subagents', '--color <COLOR>', '--disable <FEATURE>',
  '--output-format <format>', '--model <model>', '--system-prompt <prompt>', '--tools <tools...>',
  '--disallowedTools <tools...>', '--strict-mcp-config', '--setting-sources <sources>', '--settings <file-or-json>',
  '--disable-slash-commands', '--no-session-persistence', '--restricted', '--permission-mode <mode>',
  '--permission-prompts <target>',
].join('\n');

export function helpWithout(...flags: string[]): StubReply {
  return { stdout: CURRENT_HELP.split('\n').filter(line => !flags.includes(line.split(' ')[0]!)).join('\n') };
}

/** A stand-in provider CLI that records each call and prints a scripted reply. */
export class ProviderCliStub {
  readonly file: string;

  constructor(directory: string, name: 'codex' | 'claude') {
    fs.mkdirSync(directory, { recursive: true });
    this.file = path.join(directory, name);
    fs.writeFileSync(this.file, SCRIPT, { mode: 0o755 });
  }

  script(replies: { status?: StubReply; help?: StubReply; run?: StubReply }): void {
    fs.writeFileSync(`${this.file}.json`, JSON.stringify({ status: {}, help: { stdout: CURRENT_HELP }, run: {}, ...replies }));
    for (const record of ['calls', 'worker']) fs.rmSync(`${this.file}.${record}`, { force: true });
  }

  hasWorker(): boolean {
    return fs.existsSync(`${this.file}.worker`) && fs.readFileSync(`${this.file}.worker`, 'utf8') !== '';
  }

  workerPid(): number {
    return Number(fs.readFileSync(`${this.file}.worker`, 'utf8'));
  }

  calls(kind: StubCall['kind']): StubCall[] {
    if (!fs.existsSync(`${this.file}.calls`)) return [];
    return fs.readFileSync(`${this.file}.calls`, 'utf8').trim().split('\n')
      .map(line => JSON.parse(line) as StubCall)
      .filter(call => call.kind === kind);
  }
}

export const CODEX_SIGNED_IN: StubReply = { stderr: 'Logged in using ChatGPT\n' };
export const CODEX_SIGNED_OUT: StubReply = { stderr: 'Not logged in\n', code: 1 };
export const CLAUDE_SIGNED_IN: StubReply = { stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }) };
export const CLAUDE_SIGNED_OUT: StubReply = { stdout: JSON.stringify({ loggedIn: false, authMethod: 'none' }), code: 1 };

export function codexEvents(...events: Array<Record<string, unknown>>): string {
  return events.map(event => `${JSON.stringify(event)}\n`).join('');
}

export function codexReply(text: string): StubReply {
  return {
    stdout: codexEvents(
      { type: 'thread.started', thread_id: 't' },
      { type: 'item.completed', item: { type: 'agent_message', text } },
      { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } },
    ),
  };
}

export function claudeReply(overrides: Record<string, unknown> = {}): StubReply {
  return {
    stdout: JSON.stringify({
      type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', result: '# Claude\n\nReply.',
      ...overrides,
    }),
  };
}
