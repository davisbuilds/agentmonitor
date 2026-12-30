import { Router, type Request, type Response } from 'express';
import fs from 'fs';
import { config } from '../config.js';
import { packageVersion } from '../cli/package.js';
import { broadcaster } from '../sse/emitter.js';
import { serverBuildStatus } from '../build-fingerprint.js';
import { getRecentUnpricedModels } from '../db/v2-queries.js';
import { getHarnessDriftSummary } from '../drift/findings.js';
import { hookSpoolStatus } from '../import/hook-spool.js';

export const healthRouter = Router();

const startTime = Date.now();
type StartupStatus = {
  ready: boolean;
  watcher_synced: boolean;
  trace_backfill_pending: boolean;
  error: string | null;
};

const initialStartupStatus: StartupStatus = {
  ready: false,
  watcher_synced: false,
  trace_backfill_pending: true,
  error: null,
};
let startupStatus = { ...initialStartupStatus };

export function updateStartupStatus(status: Partial<StartupStatus>): StartupStatus {
  startupStatus = { ...startupStatus, ...status };
  return startupStatus;
}

export function resetStartupStatus(watcherSynced = false): void {
  startupStatus = { ...initialStartupStatus, watcher_synced: watcherSynced };
}

healthRouter.get('/', (_req: Request, res: Response) => {
  let dbSizeBytes = 0;
  try {
    const stat = fs.statSync(config.dbPath);
    dbSizeBytes = stat.size;
  } catch {
    // WHY: A newly initialized server may not have a database file yet.
  }

  res.json({
    status: 'ok',
    version: packageVersion(),
    uptime: Math.floor((Date.now() - startTime) / 1000),
    db_size_bytes: dbSizeBytes,
    sse_clients: broadcaster.clientCount,
    build: serverBuildStatus(),
    startup: startupStatus,
    pricing: { unpriced_models: getRecentUnpricedModels() },
    harness_drift: getHarnessDriftSummary(),
    hook_spool: hookSpoolStatus(),
  });
});
