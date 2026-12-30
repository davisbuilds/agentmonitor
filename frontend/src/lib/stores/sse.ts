import { applyBroadcastStats, setServerBuild, setUnpricedModels, setHarnessDrift, applyLiveEvent, handleSessionUpdate, setConnectionStatus, setQuotaMonitor, signalReconnect } from './monitor.svelte';
import type { AgentEvent, Stats } from '../api/client';
import { reconcileStartupReadiness, refreshHealthOnReconnect, signalStartupReady } from './startup';

let source: EventSource | null = null;
let reconnectDelay = 1000;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
// WHY: Record a real disconnect so initial mount does not replay the reconnect reload.
let droppedSinceOpen = false;

export function connectSSE(): void {
  if (source) source.close();

  setConnectionStatus('connecting');
  source = new EventSource('/api/stream');

  source.onopen = () => {
    reconnectDelay = 1000;
    setConnectionStatus('connected');
    if (droppedSinceOpen) {
      droppedSinceOpen = false;
      refreshHealthOnReconnect();
      signalReconnect();
    } else {
      reconcileStartupReadiness();
    }
  };

  source.onmessage = (e) => {
    let msg: { type: string; payload: unknown };
    try {
      msg = JSON.parse(e.data);
    } catch {
      return;
    }
    try {
      dispatch(msg);
    } catch (err) {
      console.error('[SSE] Dispatch error:', err);
    }
  };

  source.onerror = () => {
    source?.close();
    droppedSinceOpen = true;
    setConnectionStatus('disconnected');
    scheduleReconnect();
  };
}

function scheduleReconnect(): void {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    reconnectDelay = Math.min(reconnectDelay * 2, 30000);
    connectSSE();
  }, reconnectDelay);
}

function dispatch(msg: { type: string; payload: unknown }): void {
  switch (msg.type) {
    case 'event': {
      const event = msg.payload as AgentEvent;
      applyLiveEvent(event);
      break;
    }
    case 'stats': {
      const statsPayload = msg.payload as Stats & { quota_monitor?: unknown[]; usage_monitor?: unknown[] };
      setServerBuild(statsPayload.server_build);
      setUnpricedModels(statsPayload.unpriced_models);
      setHarnessDrift(statsPayload.harness_drift);
      applyBroadcastStats(statsPayload);
      if (statsPayload.quota_monitor || statsPayload.usage_monitor) {
        setQuotaMonitor((statsPayload.quota_monitor || statsPayload.usage_monitor) as ReturnType<typeof import('./monitor.svelte').getQuotaMonitor>);
      }
      break;
    }
    case 'session_update':
      handleSessionUpdate(msg.payload as Record<string, unknown>);
      break;
    case 'startup_ready':
      if ((msg.payload as { ready?: unknown } | null)?.ready === true) signalStartupReady();
      break;
  }
}

export function disconnectSSE(): void {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  if (source) source.close();
}
