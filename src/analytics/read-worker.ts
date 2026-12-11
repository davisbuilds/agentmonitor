import { parentPort } from 'node:worker_threads';
import { useReadOnlyDatabase } from '../db/connection.js';
import { READ_TASKS, type ReadTaskName } from './read-tasks.js';

export interface ReadRequest {
  id: number;
  name: ReadTaskName;
  args: unknown[];
}

export type ReadReply =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: { name: string; message: string; stack?: string } };

useReadOnlyDatabase();

parentPort?.on('message', (request: ReadRequest) => {
  let reply: ReadReply;
  try {
    const task = READ_TASKS[request.name] as (...args: unknown[]) => unknown;
    if (typeof task !== 'function') throw new Error(`Unknown read task: ${String(request.name)}`);
    reply = { id: request.id, ok: true, result: task(...request.args) };
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    reply = { id: request.id, ok: false, error: { name: err.name, message: err.message, stack: err.stack } };
  }
  parentPort?.postMessage(reply);
});
