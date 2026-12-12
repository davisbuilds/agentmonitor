import { parentPort } from 'node:worker_threads';
import { useReadOnlyDatabase } from '../db/connection.js';
import { executeReadTask, type ReadTaskName } from './read-tasks.js';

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
    reply = { id: request.id, ok: true, result: executeReadTask(request.name, request.args) };
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    reply = { id: request.id, ok: false, error: { name: err.name, message: err.message, stack: err.stack } };
  }
  parentPort?.postMessage(reply);
});
