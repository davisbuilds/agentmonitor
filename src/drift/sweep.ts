import type { Database } from 'better-sqlite3';
import { isDriftSourceKey, type DriftSource, type TallySlices } from './sources.js';
import { forgetSources, loadSourceStates, replaceSourceObservations } from './store.js';

/** Raise to tally every source again after a change to what a tally holds or how it attributes. */
export const TALLY_VERSION = 3;

export interface ObservationSweepOptions {
  now?: () => number;
  /** A changed source is tallied once it has been unchanged this long. */
  idleMs?: number;
  /** A changed source that never goes idle is tallied once its last tally is this old. */
  maxWaitMs?: number;
  /** The longest a tally runs before returning to the event loop. */
  sliceMs?: number;
  shouldStop?: () => boolean;
  tallyVersion?: number;
}

export interface ObservationSweepResult {
  tallied: number;
  /** Sources whose read returned no records; their stored counts were kept. */
  empty: number;
  /** Sources that could not be read; they are tried again on the next sweep. */
  failed: number;
  /** Changed sources still being written, left for a later sweep. */
  waiting: number;
  unchanged: number;
  /** The longest stretch the sweep held the event loop, in milliseconds. */
  longest_slice_ms: number;
}

const DEFAULT_IDLE_MS = 15 * 60_000;
const DEFAULT_MAX_WAIT_MS = 6 * 60 * 60_000;
const DEFAULT_SLICE_MS = 20;

const yieldToEventLoop = () => new Promise<void>(resolve => setImmediate(resolve));

/**
 * Tally the sources that changed since their last tally and have gone idle,
 * replacing what is stored for each. Reading is sliced so requests and file
 * events are served between slices.
 */
export async function runObservationSweep(
  db: Database,
  sources: readonly DriftSource[],
  options: ObservationSweepOptions = {},
): Promise<ObservationSweepResult> {
  const now = options.now ?? Date.now;
  const idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
  const maxWaitMs = options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
  const sliceMs = options.sliceMs ?? DEFAULT_SLICE_MS;
  const tallyVersion = options.tallyVersion ?? TALLY_VERSION;
  const result: ObservationSweepResult = { tallied: 0, empty: 0, failed: 0, waiting: 0, unchanged: 0, longest_slice_ms: 0 };
  const states = loadSourceStates(db);
  // WHY: A source that is no longer discovered is never tallied again, so what was stored for a
  // file that turned out not to be a transcript would be reported for good.
  const mistaken = [...states].filter(([key, state]) => !isDriftSourceKey(state.harness, key)).map(([key]) => key);
  forgetSources(db, mistaken);

  let sliceStart = performance.now();
  const endSlice = () => {
    result.longest_slice_ms = Math.max(result.longest_slice_ms, Math.round(performance.now() - sliceStart));
  };
  const pause = async () => {
    endSlice();
    await yieldToEventLoop();
    sliceStart = performance.now();
  };
  const slices: TallySlices = {
    boundary: () => (performance.now() - sliceStart >= sliceMs ? pause() : undefined),
    async outside(work) {
      endSlice();
      try {
        return await work;
      } finally {
        sliceStart = performance.now();
      }
    },
  };

  for (const source of sources) {
    if (options.shouldStop?.()) break;
    const state = states.get(source.key);
    if (state && state.fingerprint === source.fingerprint && state.tallyVersion === tallyVersion) {
      result.unchanged++;
      continue;
    }
    const idle = now() - source.changedAtMs >= idleMs;
    const overdue = state === undefined || state.tallyVersion !== tallyVersion
      || now() - Date.parse(state.talliedAt) >= maxWaitMs;
    if (!idle && !overdue) {
      result.waiting++;
      continue;
    }
    try {
      const tally = await source.tally(slices);
      if (options.shouldStop?.()) break;
      const rows = tally.rows();
      replaceSourceObservations(db, {
        key: source.key, harness: source.harness, fingerprint: source.fingerprint,
        tallyVersion, talliedAt: new Date(now()).toISOString(),
      }, rows);
      if (rows.length > 0) result.tallied++;
      else result.empty++;
    } catch {
      result.failed++;
    }
    await pause();
  }
  endSlice();
  return result;
}

export interface ObservationSweepSchedule {
  db: () => Database;
  discover: () => DriftSource[];
  initialDelayMs: number;
  intervalMs: number;
  log?: (message: string) => void;
}

export interface ObservationSweep {
  /** Cancel future sweeps and end the one in progress after its current source. */
  stop(): Promise<void>;
}

/** Keep the stored observations current from inside the server. */
export function startObservationSweep(schedule: ObservationSweepSchedule): ObservationSweep {
  const log = schedule.log ?? (message => console.log(message));
  let stopped = false;
  let running: Promise<void> | undefined;

  function run(): void {
    if (running || stopped) return;
    running = (async () => {
      try {
        const result = await runObservationSweep(schedule.db(), schedule.discover(), { shouldStop: () => stopped });
        if (result.tallied > 0 || result.failed > 0) {
          log(`[drift] tallied ${result.tallied} transcript source(s), ${result.failed} unreadable, ${result.waiting} still being written`);
        }
      } catch (error) {
        log(`[drift] observation sweep failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    })().finally(() => {
      running = undefined;
    });
  }

  const delay = setTimeout(run, schedule.initialDelayMs);
  const interval = setInterval(run, schedule.intervalMs);
  delay.unref();
  interval.unref();

  return {
    async stop() {
      stopped = true;
      clearTimeout(delay);
      clearInterval(interval);
      await running;
    },
  };
}
