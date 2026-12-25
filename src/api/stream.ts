import { Router, type Request, type Response } from 'express';
import { broadcaster } from '../sse/emitter.js';
import { getStatsForBroadcast, getProviderQuotas, onSessionSweep } from '../db/queries.js';
import { config } from '../config.js';
import { serverBuildStatus } from '../build-fingerprint.js';
import { getRecentUnpricedModels } from '../db/v2-queries.js';
import { getHarnessDriftSummary } from '../drift/findings.js';

export const streamRouter = Router();

let statsInterval: ReturnType<typeof setInterval> | null = null;

export function startStatsBroadcast(): void {
  if (statsInterval) return;
  let staleBuildLogged = false;
  let unpricedLogged = '';
  let driftLogged = '';
  statsInterval = setInterval(() => {
    const build = serverBuildStatus();
    if (build.stale && !staleBuildLogged) {
      staleBuildLogged = true;
      console.warn(`[build] the build on disk changed since this server started (${build.started} -> ${build.current}). Restart to load it; until then this server keeps running the old code.`);
    }
    const unpriced = getRecentUnpricedModels().map(entry => entry.model).join(', ');
    if (unpriced && unpriced !== unpricedLogged) {
      console.warn(`[pricing] recent usage from models with no rate card bills as $0: ${unpriced}. Update AgentMonitor when pricing for these models is available, then restart; startup then prices the stored rows.`);
    }
    unpricedLogged = unpriced;
    const drift = getHarnessDriftSummary().findings.map(finding => `${finding.harness} ${finding.record_kind}`).join(', ');
    if (drift && drift !== driftLogged) {
      console.warn(`[drift] transcripts hold record kinds no parser knows: ${drift}. Check what each holds, then list it in src/parser/record-types.ts as read or known unused.`);
    }
    driftLogged = drift;
    if (broadcaster.clientCount === 0) return;
    broadcaster.broadcast('stats', statsBroadcastPayload());
  }, config.statsIntervalMs);
}

/** The periodic `stats` SSE snapshot, with the server-state flags that ride it. */
export function statsBroadcastPayload(): Record<string, unknown> {
  const build = serverBuildStatus();
  const stats = getStatsForBroadcast();
  const quota_monitor = getProviderQuotas();
  const server_build = { tracked: build.tracked, stale: build.stale };
  const unpriced_models = getRecentUnpricedModels();
  const harness_drift = getHarnessDriftSummary();
  return { ...stats, quota_monitor, usage_monitor: quota_monitor, server_build, unpriced_models, harness_drift } as unknown as Record<string, unknown>;
}

export function stopStatsBroadcast(): void {
  if (statsInterval) {
    clearInterval(statsInterval);
    statsInterval = null;
  }
}

let stopSweepListener: (() => void) | null = null;

/**
 * Send each session-sweep result as a `session_update` of type `idle_check`.
 * Reads run the sweep too, so this listens to the sweep itself: whichever
 * caller in this process moved a session, the Monitor hears the status it now
 * has. A sweep in another process (an `amon` command) is not heard; the
 * timeout rides along so the Monitor can still idle what that sweep moved.
 */
export function startSessionSweepBroadcast(): void {
  if (stopSweepListener) return;
  stopSweepListener = onSessionSweep((sweep) => {
    if (broadcaster.clientCount === 0) return;
    broadcaster.broadcast('session_update', {
      type: 'idle_check',
      idled: sweep.idled,
      ended: sweep.ended,
      transitions: sweep.transitions,
      timeout_minutes: config.sessionTimeoutMinutes,
    });
  });
}

export function stopSessionSweepBroadcast(): void {
  stopSweepListener?.();
  stopSweepListener = null;
}

streamRouter.get('/', (req: Request, res: Response) => {
  const accepted = broadcaster.addClient(res, {
    agentType: req.query.agent_type as string | undefined,
    eventType: req.query.event_type as string | undefined,
  });

  if (!accepted) {
    res.status(503).json({
      error: 'SSE client limit reached',
      max_clients: config.maxSseClients,
    });
  }
});
