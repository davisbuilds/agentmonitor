import { isDeepStrictEqual } from 'node:util';
import type { Database } from 'better-sqlite3';
import type { BrowsingSessionDbRow } from '../api/v2/types.js';
import { buildCodexSummaryLiveItem } from '../live/codex-adapter.js';
import { inferProjectionCapabilities } from '../live/projector.js';
import { parseStoredTimestamp } from '../util/local-day.js';
import { extractCodexRolloutUuid, isCodexUuid } from '../util/codex-session-id.js';
import type { EventRow } from './queries.js';
import { itemReferenceSelect, resolveItemRows } from './item-references.js';
import { isStoredUserMessage, takesUserMessages } from '../parser/user-message.js';

type BrowserRow = BrowsingSessionDbRow & {
  cwd: string | null;
  project_identity: string | null;
  skill_context_capabilities_json: string | null;
};

interface TwinMessage {
  role: string;
  timestamp: string | null;
  indexed: number;
  search_text: string | null;
  content: string;
}

interface TwinItem {
  kind: string;
  status: string | null;
  created_at: string | null;
  payload_json: string;
  source_item_id: string | null;
  turn_source_id: string | null;
}

export interface CodexTwinExclusions {
  no_rollout_twin: number;
  parity: number;
  referenced: number;
}

function nativeIdentity(id: string): string | undefined {
  const rolloutUuid = extractCodexRolloutUuid(id);
  if (rolloutUuid) return rolloutUuid;
  return isCodexUuid(id) ? id.toLowerCase() : undefined;
}

function instant(timestamp: string | null): number | undefined {
  return timestamp === null ? undefined : parseStoredTimestamp(timestamp)?.getTime();
}

function spanContains(rolloutTime: string | null, nativeTime: string | null, edge: 'start' | 'end'): boolean {
  if (nativeTime === null) return true;
  const native = instant(nativeTime);
  const rollout = instant(rolloutTime);
  return rollout !== undefined && native !== undefined && (edge === 'start' ? rollout <= native : rollout >= native);
}

function browserCovers(native: BrowserRow, rollout: BrowserRow): boolean {
  const capabilities = inferProjectionCapabilities(rollout);
  const nativeCapabilities = inferProjectionCapabilities(native);
  if (!capabilities || !nativeCapabilities || capabilities.history === 'none' ||
      capabilities.search === 'none' || capabilities.live_items === 'none' || native.fidelity === 'full') return false;
  const capabilityLevel = { none: 0, summary: 1, full: 2 };
  for (const field of ['history', 'search', 'live_items', 'tool_analytics'] as const) {
    if (capabilityLevel[capabilities[field]] < capabilityLevel[nativeCapabilities[field]]) return false;
  }
  const comparable = ['project', 'title', 'first_message', 'cwd', 'context_used_tokens', 'context_window_tokens',
    'file_path', 'file_hash', 'file_size', 'project_identity', 'skill_context_capabilities_json'] as const;
  return comparable.every(field => native[field] === null || native[field] === rollout[field])
    && native.parent_session_id?.toLowerCase() === rollout.parent_session_id?.toLowerCase()
    && native.relationship_type === rollout.relationship_type
    && spanContains(rollout.started_at, native.started_at, 'start')
    && spanContains(rollout.ended_at, native.ended_at, 'end')
    && spanContains(rollout.last_item_at, native.last_item_at, 'end')
    && rollout.message_count >= native.message_count
    && rollout.user_message_count >= native.user_message_count;
}

function parsePayload(item: TwinItem): unknown {
  try {
    return JSON.parse(item.payload_json);
  } catch {
    return undefined;
  }
}

function sameTime(left: string | null, right: string | null): boolean {
  const at = instant(left);
  return left === right || (at !== undefined && at === instant(right));
}

function exactSearchBlock(message: TwinMessage, text: string): boolean {
  if (message.search_text === text) return true;
  if (!message.search_text?.includes(text)) return false;
  try {
    const blocks: unknown = JSON.parse(message.content);
    return Array.isArray(blocks) && blocks.some(block => block?.type === 'text' && block.text === text);
  } catch {
    return false;
  }
}

function hasSearchText(messages: readonly TwinMessage[], payload: unknown, kind: string, at: string | null): boolean {
  const role = kind === 'user_message' ? 'user' : kind === 'assistant_message' ? 'assistant' : 'developer';
  const text = (payload as { text?: unknown } | null)?.text;
  return typeof text !== 'string' || !text.trim() || messages.some(message =>
    message.role === role && sameTime(at, message.timestamp) && exactSearchBlock(message, text));
}

function sentMessages(rollout: BrowserRow, messages: readonly TwinMessage[]): number {
  if (!takesUserMessages(rollout.relationship_type)) return 0;
  return messages.filter(message => message.role === 'user' && isStoredUserMessage(message.content)).length;
}

function transcriptCovers(
  rollout: BrowserRow, messages: readonly TwinMessage[], nativeItems: readonly TwinItem[], rolloutItems: readonly TwinItem[],
  eventForProjection: (source: string | null) => EventRow | undefined,
): boolean {
  if (messages.length === 0 || messages.length !== rollout.message_count || rolloutItems.length === 0 ||
      !messages.some(message => message.search_text?.trim()) || messages.some(message => message.indexed !== 1) ||
      sentMessages(rollout, messages) !== rollout.user_message_count) return false;

  let previousMatch = -1;
  for (const native of nativeItems) {
    const turnEvent = eventForProjection(native.turn_source_id);
    const itemEvent = native.source_item_id === native.turn_source_id ? turnEvent : eventForProjection(native.source_item_id);
    if ([turnEvent, itemEvent].some(event => event && event.source !== 'import')) return false;
    const payload = parsePayload(native);
    if (payload === undefined) return false;
    if (turnEvent && turnEvent.id === itemEvent?.id && eventRepeatsItem(turnEvent, native, payload)) continue;
    // WHY: Some analytics and trace readers consume native tool outcomes even when a rollout is
    // available. Retain both projections until those outcomes can be resolved through the alias.
    if (native.kind !== 'user_message' && native.kind !== 'assistant_message' && native.kind !== 'instructions') return false;
    if (!hasSearchText(messages, payload, native.kind, native.created_at)) return false;
    previousMatch = rolloutItems.findIndex((item, index) =>
      index > previousMatch && item.kind === native.kind && item.status === native.status &&
      sameTime(item.created_at, native.created_at) && isDeepStrictEqual(payload, parsePayload(item)));
    if (previousMatch < 0) return false;
  }
  return true;
}

function eventRepeatsItem(event: EventRow, item: TwinItem, payload: unknown): boolean {
  if (event.event_type !== 'session_start' && event.event_type !== 'session_end' && event.event_type !== 'llm_response') {
    return false;
  }
  const projected = buildCodexSummaryLiveItem(event);
  return projected !== null && projected.kind === item.kind && (projected.status ?? event.status) === item.status &&
    sameTime(projected.created_at ?? null, item.created_at) &&
    isDeepStrictEqual(JSON.parse(JSON.stringify(projected.payload)), payload);
}

export function inventoryCodexImportTwins(db: Database): { eligible: string[]; excluded: CodexTwinExclusions } {
  const browsing = db.prepare('SELECT * FROM browsing_sessions WHERE id = ?');
  const messages = db.prepare(`
    SELECT m.role, m.timestamp, m.content, s.content AS search_text, d.id IS NOT NULL AS indexed
    FROM messages m JOIN messages_search s ON s.id = m.id
    LEFT JOIN messages_fts_docsize d ON d.id = m.id
    WHERE m.session_id = ? ORDER BY m.ordinal, m.id
  `);
  const items = db.prepare(`
    SELECT i.session_id, i.kind, i.status, i.created_at, i.payload_json, i.source_item_id, t.source_turn_id AS turn_source_id,
      ${itemReferenceSelect(db, 'i')}
    FROM session_items i LEFT JOIN session_turns t ON t.id = i.turn_id
    WHERE i.session_id = ? ORDER BY i.id
  `);
  const itemsOf = (sessionId: string): TwinItem[] => resolveItemRows(db, items.all(sessionId) as Array<TwinItem & { session_id: string }>);
  const referenced = db.prepare(`
    SELECT 1 WHERE
      EXISTS (SELECT 1 FROM pinned_messages WHERE session_id = @id) OR
      EXISTS (SELECT 1 FROM messages WHERE session_id = @id) OR
      EXISTS (SELECT 1 FROM tool_calls WHERE session_id = @id OR subagent_session_id = @id) OR
      EXISTS (SELECT 1 FROM session_context_observations WHERE session_id = @id) OR
      EXISTS (SELECT 1 FROM session_expected_skill_realizations WHERE session_id = @id) OR
      EXISTS (SELECT 1 FROM browsing_sessions WHERE parent_session_id = @id) OR
      EXISTS (
        SELECT 1 FROM session_items i JOIN session_turns t ON t.id = i.turn_id
        WHERE t.session_id = @id AND i.session_id != t.session_id
      ) OR
      EXISTS (
        SELECT 1 FROM session_items i JOIN session_turns t ON t.id = i.turn_id
        WHERE i.session_id = @id AND i.session_id != t.session_id
      )
  `);
  const namedEvent = db.prepare(`
    SELECT * FROM events WHERE event_id = @source AND session_id = @id AND agent_type = 'codex'
  `);
  const numberedEvent = db.prepare(`
    SELECT * FROM events WHERE id = CAST(substr(@source, length('codex-event:') + 1) AS INTEGER)
      AND @source = 'codex-event:' || events.id AND event_id IS NULL AND session_id = @id AND agent_type = 'codex'
  `);
  const eventBacked = db.prepare(`
    SELECT EXISTS (SELECT 1 FROM events WHERE session_id = ? AND agent_type = 'codex' AND source = 'import')
    AND NOT EXISTS (SELECT 1 FROM events WHERE session_id = ? AND agent_type != 'codex') AS backed
  `).pluck();
  const rolloutByIdentity = new Map<string, string>();
  for (const { id } of db.prepare(`
    SELECT id FROM browsing_sessions WHERE agent = 'codex' AND integration_mode = 'codex-jsonl'
    ORDER BY message_count DESC, id
  `).iterate() as Iterable<{ id: string }>) {
    const key = id.startsWith('rollout-') ? nativeIdentity(id) : undefined;
    if (key && !rolloutByIdentity.has(key)) rolloutByIdentity.set(key, id);
  }

  const eligible: string[] = [];
  const excluded: CodexTwinExclusions = { no_rollout_twin: 0, parity: 0, referenced: 0 };
  for (const native of db.prepare(`
    SELECT * FROM browsing_sessions
    WHERE agent = 'codex' AND integration_mode IN ('codex-import', 'codex-otel', 'codex-summary')
      AND length(id) = 36 ORDER BY id
  `).iterate() as Iterable<BrowserRow>) {
    const key = nativeIdentity(native.id);
    if (!key) continue;
    const twinId = rolloutByIdentity.get(key);
    if (!twinId) {
      excluded.no_rollout_twin++;
      continue;
    }
    if (native.integration_mode !== 'codex-import') continue;
    if (referenced.get({ id: native.id })) {
      excluded.referenced++;
      continue;
    }
    const rollout = browsing.get(twinId) as BrowserRow;
    const eventForProjection = (source: string | null): EventRow | undefined => {
      if (source === null) return undefined;
      const params = { source, id: native.id };
      return (namedEvent.get(params) ?? (source.startsWith('codex-event:') ? numberedEvent.get(params) : undefined)) as EventRow | undefined;
    };
    if (!eventBacked.get(native.id, native.id) || !browserCovers(native, rollout) || !transcriptCovers(
      rollout, messages.all(twinId) as TwinMessage[], itemsOf(native.id), itemsOf(twinId), eventForProjection,
    )) {
      excluded.parity++;
      continue;
    }
    eligible.push(native.id);
  }
  return { eligible, excluded };
}
