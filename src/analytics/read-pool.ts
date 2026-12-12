import { Worker } from 'node:worker_threads';
import { executeReadTask, type ReadTaskName, type ReadTasks } from './read-tasks.js';
import type { ReadReply, ReadRequest } from './read-worker.js';

interface Job {
  id: number;
  name: ReadTaskName;
  args: unknown[];
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

interface Slot {
  worker: Worker;
  job: Job | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

export interface ReadPoolStats {
  workers: number;
  busy: number;
  queued: number;
  completed: number;
  failed: number;
  restarts: number;
}

// WHY: Under tsx (tests, `pnpm dev`) the worker entry is the .ts source; the built server runs the .js
// output. Workers inherit execArgv, so the tsx loader comes along.
const WORKER_ENTRY = new URL(import.meta.url.endsWith('.ts') ? './read-worker.ts' : './read-worker.js', import.meta.url);
// WHY: Three warm workers held about 1.4 GB more than idle ones (their heaps after large reads), but
// a respawned worker's first reads are up to about 0.8 s slower while its caches refill. Ten minutes
// keeps a working session warm and gives the memory back once Analytics is left alone.
const READ_WORKER_IDLE_MS = 10 * 60_000;

function replyError(error: { name: string; message: string; stack?: string }): Error {
  const err = new Error(error.message);
  err.name = error.name;
  if (error.stack) err.stack = error.stack;
  return err;
}

/**
 * Worker threads that run READ_TASKS on their own query-only connections, so
 * analytics reads run side by side and leave the main thread free for ingest.
 * A crashed worker fails only its own job and is replaced on the next dispatch;
 * an idle worker exits after `idleMs`, and the next read spawns another.
 */
export class ReadPool {
  private readonly slots: Slot[] = [];
  private readonly queue: Job[] = [];
  private nextId = 1;
  private closed = false;
  private completed = 0;
  private failed = 0;
  private restarts = 0;
  private readonly idleMs: number;

  constructor(private readonly size: number, options: { idleMs?: number } = {}) {
    if (!Number.isInteger(size) || size < 1) throw new Error(`Read pool size must be a positive integer, got ${size}`);
    this.idleMs = options.idleMs ?? READ_WORKER_IDLE_MS;
  }

  run(name: ReadTaskName, args: unknown[]): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('Read pool is closed'));
    return new Promise((resolve, reject) => {
      this.queue.push({ id: this.nextId++, name, args, resolve, reject });
      this.dispatch();
    });
  }

  stats(): ReadPoolStats {
    return {
      workers: this.slots.length,
      busy: this.slots.filter(slot => slot.job).length,
      queued: this.queue.length,
      completed: this.completed,
      failed: this.failed,
      restarts: this.restarts,
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const stopped = new Error('Read pool is closed');
    for (const job of this.queue.splice(0)) job.reject(stopped);
    const slots = this.slots.splice(0);
    for (const slot of slots) {
      this.clearIdle(slot);
      slot.job?.reject(stopped);
      slot.job = null;
    }
    await Promise.all(slots.map(slot => slot.worker.terminate()));
  }

  private dispatch(): void {
    while (this.queue.length > 0) {
      let slot = this.slots.find(candidate => !candidate.job);
      if (!slot) {
        if (this.slots.length >= this.size) return;
        slot = this.spawn();
      }
      const job = this.queue.shift()!;
      this.clearIdle(slot);
      slot.job = job;
      const request: ReadRequest = { id: job.id, name: job.name, args: job.args };
      try {
        slot.worker.postMessage(request);
      } catch (error) {
        slot.job = null;
        this.failed += 1;
        job.reject(error instanceof Error ? error : new Error(String(error)));
        this.scheduleIdle(slot);
      }
    }
  }

  private clearIdle(slot: Slot): void {
    if (slot.idleTimer) clearTimeout(slot.idleTimer);
    slot.idleTimer = null;
  }

  private scheduleIdle(slot: Slot): void {
    this.clearIdle(slot);
    if (this.closed || slot.job) return;
    slot.idleTimer = setTimeout(() => {
      slot.idleTimer = null;
      const index = this.slots.indexOf(slot);
      if (slot.job || index === -1) return;
      this.slots.splice(index, 1);
      void slot.worker.terminate();
    }, this.idleMs);
    slot.idleTimer.unref();
  }

  private spawn(): Slot {
    const worker = new Worker(WORKER_ENTRY);
    const slot: Slot = { worker, job: null, idleTimer: null };
    worker.on('message', (reply: ReadReply) => {
      const job = slot.job;
      if (!job || job.id !== reply.id) return;
      slot.job = null;
      if (reply.ok) {
        this.completed += 1;
        job.resolve(reply.result);
      } else {
        this.failed += 1;
        job.reject(replyError(reply.error));
      }
      this.dispatch();
      if (!slot.job) this.scheduleIdle(slot);
    });
    const retire = (error: Error) => {
      const index = this.slots.indexOf(slot);
      if (index === -1) return;
      this.slots.splice(index, 1);
      this.clearIdle(slot);
      const job = slot.job;
      slot.job = null;
      if (job) {
        this.failed += 1;
        job.reject(error);
      }
      if (this.closed) return;
      this.restarts += 1;
      this.dispatch();
    };
    worker.on('error', (error: unknown) => retire(error instanceof Error ? error : new Error(String(error))));
    worker.on('exit', code => retire(new Error(`Read worker exited with code ${code}`)));
    worker.unref();
    this.slots.push(slot);
    return slot;
  }
}

let pool: ReadPool | null = null;

/** Start the read workers; a size of 0 keeps every read inline on the main thread. */
export function startReadPool(size: number): void {
  if (pool || size < 1) return;
  pool = new ReadPool(size);
}

export async function stopReadPool(): Promise<void> {
  const current = pool;
  pool = null;
  await current?.close();
}

export function readPoolStats(): ReadPoolStats | null {
  return pool?.stats() ?? null;
}

/** Run a read on the pool, or inline when no pool runs (tests, CLI). */
export function runRead<K extends ReadTaskName>(
  name: K,
  ...args: Parameters<ReadTasks[K]>
): Promise<ReturnType<ReadTasks[K]>> {
  if (pool) return pool.run(name, args) as Promise<ReturnType<ReadTasks[K]>>;
  return new Promise(resolve => resolve(executeReadTask(name, args) as ReturnType<ReadTasks[K]>));
}
