// @vitest-environment node
// WHY: Drive EventSource synchronously under Node because happy-dom tears down an unrelated pending
// task with AbortError.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  url: string;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }
  close() {
    this.closed = true;
  }
  static get latest(): FakeEventSource {
    return FakeEventSource.instances[FakeEventSource.instances.length - 1];
  }
}

let sse: typeof import('./sse');
let monitor: typeof import('./monitor.svelte');
const realEventSource = globalThis.EventSource;

beforeEach(async () => {
  FakeEventSource.instances = [];
  (globalThis as { EventSource: unknown }).EventSource = FakeEventSource;
  vi.useFakeTimers();
  // WHY: Import the listener and store after the same module reset so they share one signal instance.
  vi.resetModules();
  sse = await import('./sse');
  monitor = await import('./monitor.svelte');
});

afterEach(() => {
  sse.disconnectSSE();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  (globalThis as { EventSource: unknown }).EventSource = realEventSource;
});

describe('SSE reconnect signalling', () => {
  it('does not signal a reconnect on the initial connect', () => {
    sse.connectSSE();
    FakeEventSource.latest.onopen?.();
    expect(monitor.getConnectionStatus()).toBe('connected');
    expect(monitor.getReconnectSignal()).toBe(0);
  });

  it('signals exactly one reconnect on the open that follows a drop', () => {
    sse.connectSSE();
    FakeEventSource.latest.onopen?.();
    expect(monitor.getReconnectSignal()).toBe(0);

    FakeEventSource.latest.onerror?.();
    expect(monitor.getConnectionStatus()).toBe('disconnected');

    vi.advanceTimersByTime(1000);
    expect(FakeEventSource.instances).toHaveLength(2);

    FakeEventSource.latest.onopen?.();
    expect(monitor.getConnectionStatus()).toBe('connected');
    expect(monitor.getReconnectSignal()).toBe(1);
  });

  it('does not re-signal on a subsequent clean open with no drop in between', () => {
    sse.connectSSE();
    FakeEventSource.latest.onerror?.();
    vi.advanceTimersByTime(1000);
    FakeEventSource.latest.onopen?.();
    expect(monitor.getReconnectSignal()).toBe(1);

    FakeEventSource.latest.onopen?.();
    expect(monitor.getReconnectSignal()).toBe(1);
  });

  it('dispatches an event frame into the store', () => {
    sse.connectSSE();
    FakeEventSource.latest.onopen?.();
    FakeEventSource.latest.onmessage?.({
      data: JSON.stringify({ type: 'event', payload: { id: 42 } }),
    });
    expect(monitor.getEvents().map((e) => e.id)).toContain(42);
  });
});

describe('startup readiness and mounted trace snapshots', () => {
  const readyStatus = { ready: true, watcher_synced: true, trace_backfill_pending: false, error: null };
  const traceEndpoint = '/api/v2/trace-quality/traces';

  function startupFixture(initiallyReady: boolean) {
    let ready = initiallyReady;
    const fetch = vi.fn(async (url: string) => {
      if (url === '/api/health') return Response.json({ startup: { ready } });
      if (url.startsWith(traceEndpoint)) {
        return Response.json({ data: ready ? [{ id: 'completed-trace' }] : [], coverage: { matching_traces: Number(ready) } });
      }
      return Response.json({ data: [] });
    });
    vi.stubGlobal('fetch', fetch);
    return {
      finishWarmup: () => { ready = true; },
      rejectInitialHealth: () => { fetch.mockRejectedValueOnce(new TypeError('Health request failed')); },
      reads: () => fetch.mock.calls.filter(([url]) => url.startsWith(traceEndpoint)).length,
      checks: () => fetch.mock.calls.filter(([url]) => url === '/api/health').length,
    };
  }

  function sendReady() {
    FakeEventSource.latest.onmessage?.({
      data: JSON.stringify({ type: 'startup_ready', payload: readyStatus }),
    });
  }

  it('refreshes a warmup snapshot once when the completion frame arrives', async () => {
    const fixture = startupFixture(false);
    const { traceQuality } = await import('./trace-quality.svelte');
    sse.connectSSE();
    FakeEventSource.latest.onopen?.();
    await traceQuality.initialize();

    expect(traceQuality.traces).toHaveLength(0);
    expect(fixture.reads()).toBe(1);
    fixture.finishWarmup();
    sendReady();
    sendReady();
    await vi.waitFor(() => expect(traceQuality.traces.map(trace => trace.id)).toEqual(['completed-trace']));
    expect(fixture.reads()).toBe(2);
    traceQuality.dispose();
  });

  it('catches completion that occurred before the event stream opened', async () => {
    const fixture = startupFixture(false);
    const { traceQuality } = await import('./trace-quality.svelte');
    await traceQuality.initialize();

    fixture.finishWarmup();
    sse.connectSSE();
    FakeEventSource.latest.onopen?.();
    await vi.waitFor(() => expect(traceQuality.traces.map(trace => trace.id)).toEqual(['completed-trace']));
    sendReady();
    expect(fixture.reads()).toBe(2);
    traceQuality.dispose();
  });

  it('refreshes once on stream open after the initial health request fails', async () => {
    const fixture = startupFixture(false);
    fixture.rejectInitialHealth();
    const { traceQuality } = await import('./trace-quality.svelte');
    await traceQuality.initialize();

    expect(traceQuality.traces).toHaveLength(0);
    expect(fixture.reads()).toBe(1);
    expect(fixture.checks()).toBe(1);
    fixture.finishWarmup();
    sse.connectSSE();
    FakeEventSource.latest.onopen?.();

    await vi.waitFor(() => expect(traceQuality.traces.map(trace => trace.id)).toEqual(['completed-trace']));
    sendReady();
    FakeEventSource.latest.onopen?.();
    await Promise.resolve();
    expect(fixture.reads()).toBe(2);
    expect(fixture.checks()).toBe(2);
    traceQuality.dispose();
  });

  it('keeps the initial snapshot when startup was already ready', async () => {
    const fixture = startupFixture(true);
    const { traceQuality } = await import('./trace-quality.svelte');
    await traceQuality.initialize();

    sse.connectSSE();
    FakeEventSource.latest.onopen?.();
    sendReady();
    await Promise.resolve();
    expect(fixture.reads()).toBe(1);
    expect(fixture.checks()).toBe(1);
    traceQuality.dispose();
  });

  it('does not refresh a trace view that was unmounted during warmup', async () => {
    const fixture = startupFixture(false);
    const { traceQuality } = await import('./trace-quality.svelte');
    await traceQuality.initialize();
    traceQuality.dispose();

    fixture.finishWarmup();
    sse.connectSSE();
    FakeEventSource.latest.onopen?.();
    sendReady();
    await Promise.resolve();
    expect(fixture.reads()).toBe(1);
  });

  it('populates the running server version from /api/health without duplicating the check', async () => {
    const fetch = vi.fn(async (url: string) => {
      if (url === '/api/health') return Response.json({ version: '0.6.0', startup: { ready: true } });
      return Response.json({ data: [] });
    });
    vi.stubGlobal('fetch', fetch);

    const { ensureHealthChecked, loadWithStartupRefresh } = await import('./startup');
    await ensureHealthChecked();
    expect(monitor.getServerVersion()).toBe('0.6.0');

    const loaded = loadWithStartupRefresh(() => {});
    await loaded.loaded;
    loaded.dispose();
    expect(fetch.mock.calls.filter(([url]) => url === '/api/health')).toHaveLength(1);
  });

  it('refreshes the running server version after an SSE disconnect and reconnect', async () => {
    let version = '0.5.0';
    const fetch = vi.fn(async (url: string) => {
      if (url === '/api/health') return Response.json({ version, startup: { ready: true } });
      return Response.json({ data: [] });
    });
    vi.stubGlobal('fetch', fetch);

    const { ensureHealthChecked } = await import('./startup');
    await ensureHealthChecked();
    expect(monitor.getServerVersion()).toBe('0.5.0');

    sse.connectSSE();
    FakeEventSource.latest.onopen?.();

    version = '0.6.0';
    FakeEventSource.latest.onerror?.();
    vi.advanceTimersByTime(1000);
    FakeEventSource.latest.onopen?.();

    await vi.waitFor(() => expect(monitor.getServerVersion()).toBe('0.6.0'));
  });
});
