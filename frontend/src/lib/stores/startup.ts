import { setServerVersion } from './monitor.svelte';

let ready: boolean | undefined;
let initialCheck: Promise<void> | undefined;
let healthCheckSeq = 0;
const listeners = new Set<() => void>();

export function signalStartupReady(): void {
  if (ready === true) return;
  ready = true;
  for (const listener of listeners) listener();
}

async function checkStartupReadiness(notifyOnReady = false): Promise<void> {
  const seq = ++healthCheckSeq;
  try {
    const response = await fetch('/api/health', { cache: 'no-store', signal: AbortSignal.timeout(1_000) });
    if (!response.ok) return;
    const health = await response.json() as { version?: unknown; startup?: { ready?: boolean } } | null;
    if (seq === healthCheckSeq && typeof health?.version === 'string') setServerVersion(health.version);
    if (ready === true) return;
    if (health?.startup?.ready === true) {
      if (notifyOnReady) signalStartupReady();
      else ready = true;
    } else if (health?.startup?.ready === false) {
      ready = false;
    }
  } catch {
    // WHY: A missing health response must not prevent the view from loading.
  }
}

export function reconcileStartupReadiness(): void {
  void initialCheck?.then(() => {
    if (ready !== true) return checkStartupReadiness(true);
  });
}

export function refreshHealthOnReconnect(): void {
  void (initialCheck ?? Promise.resolve()).then(() => checkStartupReadiness(true));
}

export function ensureHealthChecked(): Promise<void> {
  return (initialCheck ??= checkStartupReadiness());
}

export function loadWithStartupRefresh(
  load: () => void | Promise<void>,
  refresh: () => void = load,
): { loaded: Promise<void>; dispose: () => void } {
  let started = false;
  const listener = () => {
    if (started) refresh();
  };
  listeners.add(listener);
  // WHY: Read the baseline before the first snapshot so a late SSE connection can distinguish
  // a missed transition from a server that was already ready.
  const loaded = ensureHealthChecked().then(() => {
    if (!listeners.has(listener)) return;
    started = true;
    return load();
  });
  return { loaded, dispose: () => { listeners.delete(listener); } };
}
