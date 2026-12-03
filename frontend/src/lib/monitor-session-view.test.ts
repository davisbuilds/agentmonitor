import { describe, it, expect } from 'vitest';
import type { AgentEvent, Session } from './api/client';
import {
  followedSessionSummary,
  monitorSessionTitle,
  sessionOccupancy,
  sessionEventDetail,
  sessionEventLabel,
  sessionRecentEvents,
} from './monitor-session-view';

function session(extra: Partial<Session> = {}): Session {
  return {
    id: 's1',
    agent_id: 'claude_code',
    agent_type: 'claude_code',
    status: 'active',
    started_at: '2026-10-26T10:00:00Z',
    last_event_at: '2026-10-26T10:00:00Z',
    event_count: 0,
    tokens_in: 0,
    tokens_out: 0,
    total_cost_usd: 0,
    ...extra,
  };
}

let nextId = 1;
function event(extra: Partial<AgentEvent> = {}): AgentEvent {
  return {
    id: nextId++,
    session_id: 's1',
    agent_type: 'claude_code',
    event_type: 'tool_use',
    status: 'success',
    tokens_in: 0,
    tokens_out: 0,
    created_at: '2026-10-26T10:00:00Z',
    ...extra,
  };
}

describe('followedSessionSummary', () => {
  it('is nothing until either row is known', () => {
    expect(followedSessionSummary(null, null)).toBeNull();
  });

  it('uses whichever row is known', () => {
    const card = session({ total_cost_usd: 2 });
    const detail = session({ total_cost_usd: 3 });
    expect(followedSessionSummary(card, null)).toBe(card);
    expect(followedSessionSummary(null, detail)).toBe(detail);
  });

  it('takes the larger figure from each row when both are known', () => {
    // WHY: Seed a live-only update and an import-only update so preferring one source wholesale would
    // lose a fact.
    const card = session({ event_count: 12, tokens_in: 900, total_cost_usd: 1.5, last_event_at: '2026-10-26T10:05:00Z' });
    const detail = session({ event_count: 10, tokens_in: 1200, total_cost_usd: 1.2, mode: 'headless' });
    const merged = followedSessionSummary(card, detail);
    expect(merged).toMatchObject({ event_count: 12, tokens_in: 1200, total_cost_usd: 1.5, mode: 'headless' });
    expect(merged?.last_event_at).toBe('2026-10-26T10:05:00Z');
  });
});

describe('sessionRecentEvents', () => {
  it('lists the session\'s events newest first, once each, without other sessions\' events', () => {
    const older = event({ created_at: '2026-10-26T10:00:00Z' });
    const newer = event({ created_at: '2026-10-26T10:02:00Z' });
    const live = event({ created_at: '2026-10-26T10:03:00Z' });
    const otherSession = event({ session_id: 's2', created_at: '2026-10-26T10:04:00Z' });
    const ids = sessionRecentEvents('s1', [newer, older], [live, otherSession, newer]).map(e => e.id);
    expect(ids).toEqual([live.id, newer.id, older.id]);
  });

  it('orders by time before id, so an imported event lands where it happened', () => {
    const live = event({ created_at: '2026-10-26T10:05:00Z' });
    const imported = event({ created_at: '2026-10-26T10:01:00Z' });
    expect(sessionRecentEvents('s1', [imported], [live]).map(e => e.id)).toEqual([live.id, imported.id]);
  });

  it('breaks a tie in time by the newer id', () => {
    const first = event({ created_at: '2026-10-26T10:00:00Z' });
    const second = event({ created_at: '2026-10-26T10:00:00Z' });
    expect(sessionRecentEvents('s1', [first, second], []).map(e => e.id)).toEqual([second.id, first.id]);
  });

  it('keeps the newest up to the limit', () => {
    const events = Array.from({ length: 5 }, (_, n) => event({ created_at: `2026-10-26T10:0${n}:00Z` }));
    expect(sessionRecentEvents('s1', events, [], 2).map(e => e.id)).toEqual([events[4].id, events[3].id]);
  });
});

describe('sessionEventLabel', () => {
  it('names the tool after the event type', () => {
    expect(sessionEventLabel(event({ event_type: 'tool_use', tool_name: 'Bash' }))).toBe('tool_use › Bash');
    expect(sessionEventLabel(event({ event_type: 'session_start' }))).toBe('session_start');
  });
});

describe('sessionEventDetail', () => {
  it('reads what the event did from its metadata, string or parsed', () => {
    expect(sessionEventDetail(event({ metadata: { command: 'pnpm test' } }))).toBe('pnpm test');
    expect(sessionEventDetail(event({ metadata: JSON.stringify({ file_path: 'src/app.ts' }) }))).toBe('src/app.ts');
    expect(sessionEventDetail(event({ metadata: { arguments: { cmd: 'ls -la' } } }))).toBe('ls -la');
  });

  it('shows Codex tool output ahead of command detail and keeps historical previews', () => {
    const result = { otel_event_name: 'codex.tool_result', output: 'command output', arguments: { cmd: 'ls -la' } };
    expect(sessionEventDetail(event({ metadata: result }))).toBe('command output');
    expect(sessionEventDetail(event({ metadata: { ...result, content_preview: 'historical preview' } }))).toBe('historical preview');
  });

  it('shows a prompt only on the prompt event', () => {
    expect(sessionEventDetail(event({ event_type: 'user_prompt', metadata: { message: 'fix the bug' } }))).toBe('fix the bug');
    expect(sessionEventDetail(event({ event_type: 'tool_use', metadata: { message: 'internal note' } }))).toBeNull();
  });

  it('reads an error string or an error object\'s message', () => {
    expect(sessionEventDetail(event({ event_type: 'error', metadata: { error: 'rate limited' } }))).toBe('rate limited');
    expect(sessionEventDetail(event({ event_type: 'error', metadata: { error: { message: 'boom' } } }))).toBe('boom');
  });

  it('is nothing for empty or unreadable metadata', () => {
    expect(sessionEventDetail(event({ metadata: undefined }))).toBeNull();
    expect(sessionEventDetail(event({ metadata: '{not json' }))).toBeNull();
    expect(sessionEventDetail(event({ metadata: { command: '   ' } }))).toBeNull();
  });
});

describe('sessionOccupancy', () => {
  it('reads the projected occupancy off the session row', () => {
    expect(sessionOccupancy(session({ context_used_tokens: 50_000, context_window_tokens: 200_000, context_pct: 25 })))
      .toEqual({ used: 50_000, window: 200_000, pct: 25 });
  });

  it('is unknown without a projected percentage', () => {
    expect(sessionOccupancy(session({ context_used_tokens: 50_000, context_window_tokens: null, context_pct: null }))).toBeNull();
    expect(sessionOccupancy(session())).toBeNull();
    expect(sessionOccupancy(null)).toBeNull();
  });
});

describe('monitorSessionTitle', () => {
  it('prefers the harness title, then the opening prompt', () => {
    expect(monitorSessionTitle(session({ title: '  Parser   repair ', first_message: 'Fix it' }))).toBe('Parser repair');
    expect(monitorSessionTitle(session({ title: null, first_message: 'Fix the\nparser' }))).toBe('Fix the parser');
  });

  it('is nothing when the projection names no title', () => {
    expect(monitorSessionTitle(session())).toBeNull();
    expect(monitorSessionTitle(session({ first_message: '<local-command-caveat>x</local-command-caveat>' }))).toBeNull();
  });
});

describe('followedSessionSummary projection fields', () => {
  it('carries the projection fields from the session\'s own read', () => {
    const card = session({ event_count: 5 });
    const detail = session({ event_count: 3, title: 'Parser repair', context_pct: 40, context_used_tokens: 80, context_window_tokens: 200 });
    const summary = followedSessionSummary(card, detail);
    expect(summary?.title).toBe('Parser repair');
    expect(sessionOccupancy(summary)).toEqual({ used: 80, window: 200, pct: 40 });
    expect(summary?.event_count).toBe(5);
  });

  it('keeps the card\'s refreshed projection over the session\'s earlier read', () => {
    const card = session({ title: 'Renamed', context_pct: 55, context_used_tokens: 110, context_window_tokens: 200 });
    const detail = session({ title: 'Parser repair', context_pct: 40, context_used_tokens: 80, context_window_tokens: 200 });
    const summary = followedSessionSummary(card, detail);
    expect(summary?.title).toBe('Renamed');
    expect(sessionOccupancy(summary)).toEqual({ used: 110, window: 200, pct: 55 });
  });
});
