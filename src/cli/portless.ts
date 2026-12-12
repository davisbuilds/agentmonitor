import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CliError } from './errors.js';

const PORTLESS_APP_NAME = 'agentmonitor';
const FORWARDED_SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM'];

function resolvePortlessCli(): string {
  const override = process.env.AGENTMONITOR_PORTLESS_CLI?.trim();
  if (override) return override;

  try {
    const packageEntry = import.meta.resolve('portless');
    return fileURLToPath(new URL('./cli.js', packageEntry));
  } catch {
    throw new CliError(
      'Portless is not installed (optional dependency). Run `amon serve` without --portless for direct HTTP, or install `portless` on Node >= 24.',
    );
  }
}

function currentCliCommand(): string[] {
  const entrypoint = process.argv[1];
  if (!entrypoint) throw new CliError('Cannot locate the AgentMonitor CLI entrypoint');
  return [process.execPath, ...process.execArgv, entrypoint];
}

export async function runPortlessServe(port: number, serveArgs: string[]): Promise<void> {
  const portlessCli = resolvePortlessCli();
  const childArgs = serveArgs.filter(arg => arg !== '--portless' && arg !== '--no-portless');
  const child = spawn(process.execPath, [
    portlessCli,
    '--name',
    PORTLESS_APP_NAME,
    '--app-port',
    String(port),
    ...currentCliCommand(),
    'serve',
    ...childArgs,
    '--no-portless',
  ], {
    cwd: process.cwd(),
    env: process.env,
    stdio: 'inherit',
  });

  let forwardedSignal: NodeJS.Signals | null = null;
  const forwardSignal = (signal: NodeJS.Signals) => {
    forwardedSignal ??= signal;
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
  };
  const signalHandlers = FORWARDED_SIGNALS.map(signal => {
    const handler = () => forwardSignal(signal);
    process.once(signal, handler);
    return { signal, handler };
  });
  const removeSignalHandlers = () => {
    for (const { signal, handler } of signalHandlers) process.removeListener(signal, handler);
  };

  try {
    const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });

    if (forwardedSignal) {
      // WHY: A handled termination is a clean shutdown for both direct and Portless launches.
      return;
    }
    if (result.signal) {
      removeSignalHandlers();
      process.kill(process.pid, result.signal);
      await new Promise<void>(() => undefined);
      return;
    }
    if (result.code !== 0) {
      throw new CliError(`Portless exited with code ${result.code ?? 1}`);
    }
  } finally {
    removeSignalHandlers();
  }
}
