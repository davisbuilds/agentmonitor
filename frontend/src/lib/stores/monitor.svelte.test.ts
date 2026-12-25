import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { AgentEvent, Session } from '../api/client';

const fetchSessionDetail = vi.fn();
vi.mock('../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api/client')>()),
  fetchSessionDetail: (...args: unknown[]) => fetchSessionDetail(...args),
}));

// WHY: Reset the Svelte singleton so one test’s events, sessions or signals cannot reach the next.
let store: typeof import('./monitor.svelte');
beforeEach(async () => {
  vi.resetModules();
  store = await import('./monitor.svelte');
});

function ev(id: number, extra: Partial<AgentEvent> = {}): AgentEvent {
  return { id, ...extra } as AgentEvent;
}

function session(id: string, extra: Partial<Session> = {}): Session {
  return {
    id,
    agent_id: 'claude_code',
    agent_type: 'claude_code',
    project: 'p',
    branch: 'main',
    status: 'active',
    started_at: '2026-09-11T00:00:00Z',
    last_event_at: '2026-09-11T00:00:00Z',
    event_count: 0,
    tokens_in: 0,
    tokens_out: 0,
    total_cost_usd: 0,
    files_edited: 0,
    lines_added: 0,
    lines_removed: 0,
    ...extra,
  } as Session;
}

describe('setEvents — authoritative snapshot vs. in-flight live prepend', () => {
  it('replaces the feed when nothing newer is live', () => {
    store.setEvents([ev(5), ev(4), ev(3)]);
    expect(store.getEvents().map((e) => e.id)).toEqual([5, 4, 3]);
  });

  it('preserves a live event newer than the snapshot high-water mark', () => {
    // WHY: Deliver a newer live event before applying the older REST snapshot to expose a reload that
    // replaces the whole feed.
    store.addEvent(ev(10));
    store.setEvents([ev(8), ev(7), ev(6)]);
    expect(store.getEvents().map((e) => e.id)).toEqual([10, 8, 7, 6]);
  });

  it('dedups an id present in both the snapshot and the live prepend', () => {
    store.addEvent(ev(9));
    store.setEvents([ev(9), ev(8)]);
    expect(store.getEvents().map((e) => e.id)).toEqual([9, 8]);
  });

  it('sorts merged events by id descending', () => {
    store.addEvent(ev(12));
    store.setEvents([ev(5), ev(11), ev(3)]);
    expect(store.getEvents().map((e) => e.id)).toEqual([12, 11, 5, 3]);
  });

  it('caps the merged feed at 200', () => {
    store.addEvent(ev(10_000));
    store.setEvents(Array.from({ length: 250 }, (_, i) => ev(250 - i)));
    const ids = store.getEvents().map((e) => e.id);
    expect(ids).toHaveLength(200);
    expect(ids[0]).toBe(10_000);
  });
});

describe('reconnect signal', () => {
  it('starts at 0 and increments on each signal', () => {
    expect(store.getReconnectSignal()).toBe(0);
    store.signalReconnect();
    expect(store.getReconnectSignal()).toBe(1);
    store.signalReconnect();
    expect(store.getReconnectSignal()).toBe(2);
  });
});

describe('incrementEvent — optimistic stats totals', () => {
  it('adds the event token and cost deltas to running totals', () => {
    store.setStats({ ...store.getStats(), total_events: 2, total_tokens_in: 100, total_cost_usd: 1 });
    store.incrementEvent(ev(1, { tokens_in: 50, tokens_out: 20, cost_usd: 0.25 }));
    const s = store.getStats();
    expect(s.total_events).toBe(3);
    expect(s.total_tokens_in).toBe(150);
    expect(s.total_tokens_out).toBe(20);
    expect(s.total_cost_usd).toBe(1.25);
  });

  it('adds cache buckets and the per-agent split too', () => {
    store.incrementEvent(ev(1, { agent_type: 'claude_code', tokens_in: 1, tokens_out: 2, cache_read_tokens: 300, cache_write_tokens: 40 }));
    const s = store.getStats();
    expect([s.total_cache_read_tokens, s.total_cache_write_tokens]).toEqual([300, 40]);
    expect(s.usage_by_agent.claude_code?.cache_read_tokens).toBe(300);
  });

  it('treats missing token/cost fields as zero', () => {
    store.incrementEvent(ev(1));
    const s = store.getStats();
    expect(s.total_events).toBe(1);
    expect(s.total_tokens_in).toBe(0);
    expect(s.total_cost_usd).toBe(0);
  });
});

describe('handleSessionUpdate — idle_check', () => {
  it('applies the statuses the server swept to, whatever its timeout, and drops ended cards', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-11T01:00:00Z'));
    store.setSessions([
      // WHY: Use server transitions that disagree with the default client clock to establish which
      // timeout controls the card.
      session('quiet', { last_event_at: '2026-09-11T00:57:00Z' }),
      session('gone', { status: 'idle', last_event_at: '2026-09-11T00:50:00Z' }),
      session('slow', { last_event_at: '2026-09-11T00:50:00Z' }),
    ]);
    store.handleSessionUpdate({
      type: 'idle_check',
      idled: 1,
      ended: 1,
      timeout_minutes: 15,
      transitions: [
        { session_id: 'quiet', status: 'idle' },
        { session_id: 'gone', status: 'ended' },
      ],
    });
    const byId = Object.fromEntries(store.getSessions().map((s) => [s.id, s.status]));
    expect(byId).toEqual({ quiet: 'idle', slow: 'active' });
    vi.useRealTimers();
  });

  it("idles an unlisted active card past the server's timeout (another process swept it)", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-11T01:00:00Z'));
    store.setSessions([
      // WHY: A sweep in another process can leave this card without a broadcast transition. Exercise
      // the inferred-idle case.
      session('cli-swept', { last_event_at: '2026-09-11T00:50:00Z' }),
      session('recent', { last_event_at: '2026-09-11T00:53:00Z' }),
    ]);
    store.handleSessionUpdate({ type: 'idle_check', idled: 0, ended: 0, transitions: [], timeout_minutes: 8 });
    const byId = Object.fromEntries(store.getSessions().map((s) => [s.id, s.status]));
    expect(byId).toEqual({ 'cli-swept': 'idle', recent: 'active' });
    vi.useRealTimers();
  });

  it('falls back to its own clock when the server sends no transitions (an older server)', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-11T01:00:00Z'));
    store.setSessions([
      session('stale', { last_event_at: '2026-09-11T00:50:00Z' }),
      session('fresh', { last_event_at: '2026-09-11T00:58:00Z' }),
      session('ended', { status: 'ended', last_event_at: '2026-09-11T00:00:00Z' }),
    ]);
    store.handleSessionUpdate({ type: 'idle_check' });
    const byId = Object.fromEntries(store.getSessions().map((s) => [s.id, s.status]));
    expect(byId).toEqual({ stale: 'idle', fresh: 'active', ended: 'ended' });
    vi.useRealTimers();
  });

  it('bumps the auto-import signal when stored events change underneath: an import, a resync, a hook spool drain', () => {
    expect(store.getAutoImportSignal()).toBe(0);
    store.handleSessionUpdate({ type: 'hook_spool', ingested: 3 });
    expect(store.getAutoImportSignal()).toBe(1);
    store.handleSessionUpdate({ type: 'auto_import' });
    store.handleSessionUpdate({ type: 'resync' });
    expect(store.getAutoImportSignal()).toBe(3);
  });
});

describe('stats under a Monitor filter', () => {
  const snapshot = (cost: number) => ({ ...store.getStats(), total_cost_usd: cost });

  it('takes the unfiltered SSE snapshot when no stats filter is set', () => {
    store.setFilters({ event_type: 'tool_use' });
    store.applyBroadcastStats(snapshot(100));
    expect(store.getStats().total_cost_usd).toBe(100);
    expect(store.getStatsRefreshSignal()).toBe(0);
  });

  it('keeps the filtered totals and asks for a filtered refresh instead', () => {
    store.setFilters({ agent_type: 'codex' });
    store.setStats(snapshot(3));
    store.applyBroadcastStats(snapshot(100));
    expect(store.getStats().total_cost_usd).toBe(3);
    expect(store.getStatsRefreshSignal()).toBe(1);
  });

  it('does the same for a start-time filter', () => {
    store.setFilters({ date_from: '2026-09-01' });
    store.setStats(snapshot(3));
    store.applyBroadcastStats(snapshot(100));
    expect(store.getStats().total_cost_usd).toBe(3);
  });

  it('adds a live event only when it matches the agent filter', () => {
    store.setFilters({ agent_type: 'codex' });
    store.incrementEvent(ev(1, { agent_type: 'claude_code', tokens_in: 50, cost_usd: 1 }));
    store.incrementEvent(ev(2, { agent_type: 'codex', tokens_in: 5, cost_usd: 0.25 }));
    const s = store.getStats();
    expect([s.total_events, s.total_tokens_in, s.total_cost_usd]).toEqual([1, 5, 0.25]);
  });
});

describe('live events under the agent filter', () => {
  it('leaves out events, cards and totals for other agents', () => {
    store.setFilters({ agent_type: 'codex' });
    store.applyLiveEvent(ev(1, { agent_type: 'claude_code', session_id: 'claude-1', cost_usd: 2 }));
    expect(store.getEvents()).toEqual([]);
    expect(store.getSessions()).toEqual([]);
    expect(store.getStats().total_events).toBe(0);
  });

  it('applies a matching event everywhere', () => {
    store.setFilters({ agent_type: 'codex' });
    store.applyLiveEvent(ev(1, { agent_type: 'codex', session_id: 'codex-1', cost_usd: 2 }));
    expect(store.getEvents().map(e => e.id)).toEqual([1]);
    expect(store.getSessions().map(s => s.id)).toEqual(['codex-1']);
    expect(store.getStats().total_events).toBe(1);
  });

  it('handles turn_end and session_end uniformly by event_type and source without provider branching', () => {
    store.setFilters({});
    store.applyLiveEvent(ev(1, {
      agent_type: 'antigravity',
      session_id: 'agr-import-turn',
      event_type: 'turn_end',
      source: 'import',
    }));
    store.applyLiveEvent(ev(2, {
      agent_type: 'codex',
      session_id: 'codex-import-end',
      event_type: 'session_end',
      source: 'import',
    }));
    store.applyLiveEvent(ev(3, {
      agent_type: 'claude_code',
      session_id: 'claude-live-turn',
      event_type: 'turn_end',
      source: 'hook',
    }));
    store.applyLiveEvent(ev(4, {
      agent_type: 'codex',
      session_id: 'codex-live-turn',
      event_type: 'turn_end',
      source: 'otel',
    }));
    store.applyLiveEvent(ev(5, {
      agent_type: 'claude_code',
      session_id: 'claude-live-end',
      event_type: 'session_end',
      source: 'hook',
    }));
    store.applyLiveEvent(ev(6, {
      agent_type: 'codex',
      session_id: 'codex-live-end',
      event_type: 'session_end',
      source: 'otel',
    }));

    const byId = Object.fromEntries(store.getSessions().map(s => [s.id, s.status]));
    expect(byId).toEqual({
      'agr-import-turn': 'active',
      'codex-import-end': 'active',
      'claude-live-turn': 'idle',
      'codex-live-turn': 'idle',
      'claude-live-end': 'ended',
      'codex-live-end': 'ended',
    });
  });
});

describe('a filtered stats read in flight', () => {
  const snapshot = (cost: number) => ({ ...store.getStats(), total_events: 10, total_cost_usd: cost });

  it('keeps matching events that arrive while it is in flight', () => {
    store.setFilters({ agent_type: 'codex' });
    store.beginFilteredStatsRead();
    store.incrementEvent(ev(1, { agent_type: 'codex', cost_usd: 0.5 }));
    store.incrementEvent(ev(2, { agent_type: 'claude_code', cost_usd: 9 }));
    store.endFilteredStatsRead(snapshot(3));
    const s = store.getStats();
    expect([s.total_events, s.total_cost_usd]).toEqual([11, 3.5]);
  });

  it('does not re-apply them to a later read', () => {
    store.setFilters({ agent_type: 'codex' });
    store.beginFilteredStatsRead();
    store.incrementEvent(ev(1, { agent_type: 'codex', cost_usd: 0.5 }));
    store.endFilteredStatsRead(snapshot(3));
    store.beginFilteredStatsRead();
    store.endFilteredStatsRead(snapshot(4));
    expect(store.getStats().total_cost_usd).toBe(4);
  });

  it('leaves the totals alone when the read is abandoned', () => {
    store.setFilters({ agent_type: 'codex' });
    store.setStats(snapshot(3));
    store.beginFilteredStatsRead();
    store.incrementEvent(ev(1, { agent_type: 'codex', cost_usd: 0.5 }));
    store.endFilteredStatsRead(null);
    expect(store.getStats().total_cost_usd).toBe(3.5);
  });
});

describe('server build', () => {
  it('reports a stale server build, and a restart clears it', () => {
    expect(store.getServerBuildStale()).toBe(false);
    store.setServerBuild({ tracked: true, stale: true });
    expect(store.getServerBuildStale()).toBe(true);
    store.setServerBuild({ tracked: true, stale: false });
    expect(store.getServerBuildStale()).toBe(false);
  });

  it('treats an untracked or missing build as not stale', () => {
    store.setServerBuild({ tracked: false, stale: true });
    expect(store.getServerBuildStale()).toBe(false);
    store.setServerBuild(undefined);
    expect(store.getServerBuildStale()).toBe(false);
  });

  it('tracks unpriced models from the snapshot, and an absent list clears them', () => {
    expect(store.getUnpricedModels()).toEqual([]);
    const models = [{ model: 'gpt-new', usage_events: 2, last_seen: '2026-10-04 12:00:00' }];
    store.setUnpricedModels(models);
    expect(store.getUnpricedModels()).toEqual(models);
    store.setUnpricedModels(undefined);
    expect(store.getUnpricedModels()).toEqual([]);
  });

  it('tracks harness drift from the snapshot, and an absent summary clears it', () => {
    const none = { collected: false, total: 0, findings: [] };
    expect(store.getHarnessDrift()).toEqual(none);
    const summary = {
      collected: true,
      total: 1,
      findings: [{
        harness: 'claude', signal: 'unknown_record_kind' as const, record_kind: 'brand-new-record',
        first_seen_version: '2.1.349', first_seen_at: '2026-12-16T09:00:00.000Z', records: 5, sources: 2,
      }],
    };
    store.setHarnessDrift(summary);
    expect(store.getHarnessDrift()).toEqual(summary);
    store.setHarnessDrift(undefined);
    expect(store.getHarnessDrift()).toEqual(none);
  });
});

describe('edited-file tracking', () => {
  function edit(id: number, sessionId: string, filePath: string): AgentEvent {
    return ev(id, {
      session_id: sessionId,
      agent_type: 'claude_code',
      event_type: 'tool_use',
      tool_name: 'Edit',
      created_at: '2026-09-11T00:00:00Z',
      metadata: JSON.stringify({ file_path: filePath }),
    } as Partial<AgentEvent>);
  }

  it('keeps file identity for a session a filter hides and restores', () => {
    store.setSessions([session('s1')]);
    store.handleEventForSession(edit(1, 's1', '/a.ts'));
    store.setSessions([]);
    store.setSessions([session('s1', { files_edited: 1 })]);

    store.handleEventForSession(edit(2, 's1', '/b.ts'));

    expect(store.getSessions()[0].files_edited).toBe(2);
  });

  it('asks the server for each new file while the set is incomplete', async () => {
    fetchSessionDetail.mockReset();
    fetchSessionDetail
      .mockResolvedValueOnce({ session: session('s1', { files_edited: 4 }) })
      .mockResolvedValueOnce({ session: session('s1', { files_edited: 5 }) });
    store.setSessions([session('s1', { files_edited: 3 })]);

    store.handleEventForSession(edit(1, 's1', '/new.ts'));
    await vi.waitFor(() => expect(store.getSessions()[0].files_edited).toBe(4));
    store.handleEventForSession(edit(2, 's1', '/other.ts'));
    await vi.waitFor(() => expect(store.getSessions()[0].files_edited).toBe(5));

    store.handleEventForSession(edit(3, 's1', '/other.ts'));
    expect(fetchSessionDetail).toHaveBeenCalledTimes(2);
    expect(store.getSessions()[0].files_edited).toBe(5);
  });

  it('refetches once more when an edit lands during a running refetch', async () => {
    fetchSessionDetail.mockReset();
    let release: (value: unknown) => void = () => {};
    fetchSessionDetail
      .mockReturnValueOnce(new Promise(resolve => { release = resolve; }))
      .mockResolvedValueOnce({ session: session('s1', { files_edited: 5 }) });
    store.setSessions([session('s1', { files_edited: 3 })]);

    store.handleEventForSession(edit(1, 's1', '/new.ts'));
    store.handleEventForSession(edit(2, 's1', '/other.ts'));
    release({ session: session('s1', { files_edited: 4 }) });

    await vi.waitFor(() => expect(store.getSessions()[0].files_edited).toBe(5));
    expect(fetchSessionDetail).toHaveBeenCalledTimes(2);
  });

  it('treats a session built from a live event as having unknown files', async () => {
    fetchSessionDetail.mockReset();
    fetchSessionDetail
      .mockResolvedValueOnce({ session: session('hidden', { files_edited: 3 }) })
      .mockResolvedValueOnce({ session: session('hidden', { files_edited: 4 }) });
    store.setSessions([]);

    store.handleEventForSession(edit(1, 'hidden', '/a.ts'));
    await vi.waitFor(() => expect(store.getSessions()[0].files_edited).toBe(3));
    store.handleEventForSession(edit(2, 'hidden', '/b.ts'));

    await vi.waitFor(() => expect(store.getSessions()[0].files_edited).toBe(4));
    expect(fetchSessionDetail).toHaveBeenCalledTimes(2);
  });

  it('does not ask the server for a session with no edits yet', () => {
    fetchSessionDetail.mockReset();
    store.setSessions([session('s1')]);
    store.handleEventForSession(edit(1, 's1', '/a.ts'));
    expect(fetchSessionDetail).not.toHaveBeenCalled();
    expect(store.getSessions()[0].files_edited).toBe(1);
  });

  it('caps the sessions it tracks, dropping the least recently edited', () => {
    const cap = store.EDITED_FILE_SESSION_CAP;
    const ids = Array.from({ length: cap + 1 }, (_, index) => `s${index}`);
    store.setSessions(ids.map(id => session(id)));
    ids.forEach((id, index) => {
      // WHY: Refresh the oldest set before adding one at capacity so the test distinguishes recency
      // eviction from insertion order.
      if (index === cap) store.handleEventForSession(edit(index * 2 + 1, 's0', '/again.ts'));
      store.handleEventForSession(edit(index * 2, id, '/a.ts'));
    });

    expect(store.trackedEditedFileSessionCount()).toBe(cap);
    store.handleEventForSession(edit(9_999, 's0', '/b.ts'));
    const s0 = store.getSessions().find(row => row.id === 's0');
    expect(s0?.files_edited).toBe(3);
  });

  it('keeps counting distinct files for a session still listed', () => {
    store.setSessions([session('s1')]);
    store.handleEventForSession(edit(1, 's1', '/a.ts'));
    store.setSessions([session('s1', { files_edited: 1 })]);
    store.handleEventForSession(edit(2, 's1', '/b.ts'));
    store.handleEventForSession(edit(3, 's1', '/a.ts'));

    expect(store.getSessions()[0].files_edited).toBe(2);
  });
});

describe('projection fields on session cards', () => {
  const projected = {
    title: 'Parser repair',
    context_used_tokens: 80_000,
    context_window_tokens: 200_000,
    context_pct: 40,
    integration_mode: 'claude-jsonl',
    fidelity: 'full',
  };

  it('keeps them when a live event updates the card', () => {
    store.setSessions([session('s1', projected)]);
    store.handleEventForSession(ev(1, {
      session_id: 's1', agent_type: 'claude_code', event_type: 'tool_use', tool_name: 'Read',
      created_at: '2026-09-11T00:05:00Z', metadata: '{}',
    } as Partial<AgentEvent>));
    expect(store.getSessions()[0]).toMatchObject({ ...projected, event_count: 1 });
  });

  it('refreshes them from the session read when its transcript is parsed', async () => {
    fetchSessionDetail.mockReset();
    fetchSessionDetail.mockResolvedValueOnce({ session: session('s1', { ...projected, context_pct: 55, context_used_tokens: 110_000 }) });
    store.setSessions([session('s1', projected)]);

    store.handleSessionUpdate({ type: 'session_parsed', session_id: 's1' });

    await vi.waitFor(() => expect(store.getSessions()[0].context_pct).toBe(55));
    expect(store.getSessions()[0].context_used_tokens).toBe(110_000);
  });
});
