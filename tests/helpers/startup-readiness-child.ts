import path from 'node:path';
import { mock } from 'node:test';
import { FSWatcher } from 'chokidar';
import { config } from '../../src/config.js';
import { getDb } from '../../src/db/connection.js';
import { installRuntimeSignalHandlers, startAgentMonitorRuntime } from '../../src/runtime.js';

export type StartupMessage =
  | { type: 'listening'; url: string; startedAt: number }
  | { type: 'backfill-paused' }
  | { type: 'watcher-paused' }
  | { type: 'auto-import-scheduled' };

function report(message: StartupMessage): void {
  process.send?.(message);
}

if (process.argv.includes('--pause-backfill')) {
  const db = getDb();
  let pauseOnYield = false;
  db.function('pause_after_chunk', () => { pauseOnYield = true; });
  db.exec(`
    CREATE TEMP TRIGGER pause_first_chunk AFTER INSERT ON main.session_trace_summary
    WHEN NEW.session_id = 'event-074'
    BEGIN
      SELECT pause_after_chunk();
    END;
  `);
  const immediate = globalThis.setImmediate;
  mock.method(globalThis, 'setImmediate', (callback: (...args: unknown[]) => void, ...args: unknown[]) => {
    if (!pauseOnYield) return immediate(callback, ...args);
    pauseOnYield = false;
    report({ type: 'backfill-paused' });
    return immediate(() => undefined);
  });
}

if (process.argv.includes('--pause-watcher')) {
  const emit = FSWatcher.prototype.emit;
  const projectsDir = path.join(config.claudeDir, 'projects');
  mock.method(FSWatcher.prototype, 'emit', function (this: FSWatcher, name: string | symbol, ...args: unknown[]) {
    if (name !== 'ready' || !Object.hasOwn(this.getWatched(), projectsDir)) {
      return emit.call(this, name, ...args);
    }
    process.once('message', () => { emit.call(this, name, ...args); });
    report({ type: 'watcher-paused' });
    return true;
  });
}

if (process.argv.includes('--fail-watcher')) {
  mock.method(FSWatcher.prototype, 'add', () => { throw new Error('fixture watcher failure'); });
}

const timeout = globalThis.setTimeout;
mock.method(globalThis, 'setTimeout', (callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
  if (delay !== 5_000 || callback.name !== 'autoImportAll') return timeout(callback, delay, ...args);
  report({ type: 'auto-import-scheduled' });
  return timeout(callback, 0, ...args);
});

const startedAt = Date.now();
const runtime = startAgentMonitorRuntime({ noQuotaPolling: true });
installRuntimeSignalHandlers(runtime);
const { url } = await runtime;
report({ type: 'listening', url, startedAt });
