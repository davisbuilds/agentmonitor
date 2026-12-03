import type { AgentEvent, Session } from './api/client';
import { parseTimestamp } from './format';
import { mergeSessionAggregates } from './monitor-session-merge';
import { getSessionPreviewText } from './session-text';

/** How many of a session's events its Monitor view reads and keeps. */
export const SESSION_EVENT_LIMIT = 50;

const PROJECTION_FIELDS = [
  'title', 'first_message', 'context_used_tokens', 'context_window_tokens', 'context_pct',
  'integration_mode', 'fidelity', 'parent_session_id',
] as const;

/**
 * The followed session's figures. The card's row is the one live events keep
 * current; the session's own read covers a session the cards do not list
 * (ended, or hidden by the agent filter). With both, each figure takes the
 * larger, as a card's backfill does; title and occupancy come from the card,
 * which backfills refresh, else from the session's read.
 */
export function followedSessionSummary(cardRow: Session | null, detailRow: Session | null): Session | null {
  if (!cardRow || !detailRow) return cardRow ?? detailRow;
  const merged: Session = mergeSessionAggregates(cardRow, detailRow);
  for (const field of PROJECTION_FIELDS) {
    (merged as unknown as Record<string, unknown>)[field] = cardRow[field] ?? detailRow[field] ?? null;
  }
  return merged;
}

function eventTime(event: AgentEvent): number {
  const ms = parseTimestamp(event.created_at).getTime();
  return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms;
}

/** The session's recent events, newest first: its own read plus the live events since. */
export function sessionRecentEvents(
  sessionId: string,
  fetched: readonly AgentEvent[],
  live: readonly AgentEvent[],
  limit = SESSION_EVENT_LIMIT,
): AgentEvent[] {
  const byId = new Map<number, AgentEvent>();
  for (const event of [...fetched, ...live]) {
    if (event.session_id === sessionId) byId.set(event.id, event);
  }
  // WHY: Sort by event time because the importer may allocate a newer ID to an older event.
  return [...byId.values()]
    .sort((a, b) => eventTime(b) - eventTime(a) || b.id - a.id)
    .slice(0, limit);
}

/** An event's label: its type, and the tool it ran. */
export function sessionEventLabel(event: AgentEvent): string {
  return event.tool_name ? `${event.event_type} › ${event.tool_name}` : event.event_type;
}

function eventMetadata(event: AgentEvent): Record<string, unknown> {
  const { metadata } = event;
  if (!metadata) return {};
  if (typeof metadata !== 'string') return metadata;
  try {
    const parsed = JSON.parse(metadata) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function nested(value: unknown, key: string): unknown {
  return value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;
}

/** What an event did: the prompt, command, file, pattern or error it carries. */
export function sessionEventDetail(event: AgentEvent): string | null {
  const meta = eventMetadata(event);
  if (event.event_type === 'user_prompt') {
    const prompt = text(meta.message);
    if (prompt) return prompt;
  }
  const preview = text(meta.content_preview) ?? (meta.otel_event_name === 'codex.tool_result' ? text(meta.output) : null);
  if (preview) return preview;
  for (const key of ['command', 'file_path', 'pattern', 'query', 'diff_preview', 'error']) {
    const value = text(meta[key]);
    if (value) return value;
  }
  return text(nested(meta.error, 'message')) ?? text(nested(meta.arguments, 'cmd'));
}

export interface SessionOccupancy { used: number | null; window: number | null; pct: number; }

/** The session's context-window occupancy, or null while the projection has no window evidence. */
export function sessionOccupancy(session: Session | null): SessionOccupancy | null {
  if (session?.context_pct == null) return null;
  return {
    used: session.context_used_tokens ?? null,
    window: session.context_window_tokens ?? null,
    pct: session.context_pct,
  };
}

/** The session's harness title or opening prompt, or null when neither is known. */
export function monitorSessionTitle(session: Session): string | null {
  const title = session.title?.replace(/\s+/g, ' ').trim();
  if (title) return title;
  return getSessionPreviewText(session.first_message);
}
