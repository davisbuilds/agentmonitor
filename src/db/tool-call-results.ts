import type Database from 'better-sqlite3';
import { isRedactedPayload } from '../util/payload-redaction.js';
import { ITEM_REFERENCE_SELECT, resolveItemRows } from './item-references.js';

export interface ToolResultItem {
  session_id: string;
  source_item_id: string | null;
  kind: string;
  status: string | null;
  payload_json: string;
}

export interface ToolResultMessage {
  id: number;
  session_id: string;
  role: string;
  content: string;
}

export interface ToolResultCall {
  session_id: string;
  tool_use_id: string | null;
  message_id?: number | null;
}

export interface ToolCallResult {
  text: string | null;
  isError: boolean;
  outcome: string | null;
  payload?: Record<string, unknown>;
}

interface ToolResultLookupOptions {
  successfulOnly?: boolean;
  userMessagesOnly?: boolean;
}

interface ResultCandidate {
  content: unknown;
  payload?: Record<string, unknown>;
  outcome: string | null;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function candidate(content: unknown, payload?: Record<string, unknown>): ResultCandidate {
  return { content, payload, outcome: typeof payload?.outcome === 'string' ? payload.outcome : null };
}

function preferredResult(first: ResultCandidate | undefined, second: ResultCandidate | undefined): ResultCandidate | undefined {
  if (second && (!first || (first.outcome === 'unrecorded' && second.outcome !== 'unrecorded'))) return second;
  return first;
}

function resultKey(sessionId: string, toolUseId: string, messageId?: number): string {
  return JSON.stringify([sessionId, toolUseId, messageId]);
}

function resultText(content: unknown): string | null {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const text = content.flatMap(block => {
    const entry = asRecord(block);
    return entry?.type === 'text' && typeof entry.text === 'string' ? [entry.text] : [];
  });
  return text.length > 0 ? text.join('\n') : null;
}

function legacyMessageText(content: unknown): string | null {
  if (content == null) return null;
  if (typeof content === 'object') return JSON.stringify(content);
  return String(content);
}

export function createToolCallResultLookup(
  items: readonly ToolResultItem[],
  messages: readonly ToolResultMessage[],
  options: ToolResultLookupOptions = {},
): (call: ToolResultCall) => ToolCallResult | null {
  const itemResults = new Map<string, ResultCandidate>();
  const userResults = new Map<string, ResultCandidate>();
  const assistantResults = new Map<string, ResultCandidate>();
  const { successfulOnly, userMessagesOnly } = options;
  const remember = (results: Map<string, ResultCandidate>, key: string, next: ResultCandidate): void => {
    const first = results.get(key);
    if (!first || (!successfulOnly && preferredResult(first, next) === next)) results.set(key, next);
  };

  for (const item of items) {
    if (item.kind !== 'tool_result' || !item.source_item_id || (successfulOnly && item.status !== 'success')) continue;
    let result: ResultCandidate;
    try {
      const payload = asRecord(JSON.parse(item.payload_json));
      if (payload?.unavailable === true && !successfulOnly) continue;
      result = candidate(payload?.content, payload);
    } catch {
      result = candidate(item.payload_json || undefined);
    }
    remember(itemResults, resultKey(item.session_id, item.source_item_id), result);
  }

  for (const message of messages) {
    const isUser = message.role === 'user';
    if (!isUser && (userMessagesOnly || message.role !== 'assistant')) continue;
    let blocks: unknown;
    try {
      blocks = JSON.parse(message.content);
    } catch {
      continue;
    }
    if (!Array.isArray(blocks)) continue;
    for (const value of blocks) {
      const block = asRecord(value);
      if (block?.type !== 'tool_result' || typeof block.tool_use_id !== 'string' || !block.tool_use_id) continue;
      const result = candidate(block.content, block);
      const error = block.is_error;
      if (successfulOnly && ((error != null && error !== false && error !== 0) || result.outcome === 'unrecorded')) continue;
      const key = resultKey(message.session_id, block.tool_use_id, isUser ? undefined : message.id);
      remember(isUser ? userResults : assistantResults, key, result);
    }
  }

  return ({ session_id, tool_use_id, message_id }) => {
    if (!tool_use_id) return null;
    const key = resultKey(session_id, tool_use_id);
    const item = itemResults.get(key);
    const user = userResults.get(key);
    const assistant = message_id == null ? undefined : assistantResults.get(resultKey(session_id, tool_use_id, message_id));
    const result = successfulOnly ? item ?? user ?? assistant : preferredResult(item, preferredResult(user, assistant));
    if (!result) return null;

    const text = successfulOnly && item && typeof item.content !== 'string'
      ? legacyMessageText((user ?? assistant)?.content)
      : successfulOnly ? legacyMessageText(result.content)
        : resultText(result.content) ?? (result === item && !isRedactedPayload(result.payload) ? resultText(preferredResult(user, assistant)?.content) : null);
    return { text, isError: result.payload?.is_error === true, outcome: result.outcome, payload: result.payload };
  };
}

export function loadSuccessfulToolCallResults(
  db: Database.Database,
  calls: readonly ToolResultCall[],
): ReturnType<typeof createToolCallResultLookup> {
  const uniqueCalls = new Map<string, [string, string]>();
  for (const { session_id, tool_use_id } of calls) {
    if (tool_use_id) uniqueCalls.set(resultKey(session_id, tool_use_id), [session_id, tool_use_id]);
  }
  const keys = [...uniqueCalls.values()];
  const items: ToolResultItem[] = [];
  const messages = new Map<number, ToolResultMessage>();
  const chunkSize = 500;
  for (let start = 0; start < keys.length; start += chunkSize) {
    const chunk = keys.slice(start, start + chunkSize);
    const requested = `WITH requested(session_id, tool_use_id) AS (VALUES ${chunk.map(() => '(?, ?)').join(', ')})`;
    const values = chunk.flat();
    const stored = db.prepare(`
      ${requested}
      SELECT si.session_id, si.source_item_id, si.kind, si.status, si.payload_json, ${ITEM_REFERENCE_SELECT}
      FROM requested
      JOIN session_items si ON si.session_id = requested.session_id AND si.source_item_id = requested.tool_use_id
      WHERE si.kind = 'tool_result' AND si.status = 'success'
      ORDER BY si.id
    `).all(...values) as ToolResultItem[];
    items.push(...resolveItemRows(db, stored));

    const matchingMessages = db.prepare(`
      ${requested}
      SELECT m.id, m.session_id, m.role, m.content
      FROM messages m
      WHERE m.session_id IN (SELECT session_id FROM requested)
        AND m.role = 'user'
        AND m.content LIKE '%"type":"tool_result"%'
        AND EXISTS (
          SELECT 1 FROM json_each(CASE WHEN json_valid(m.content) THEN m.content END) AS block
          JOIN requested ON requested.session_id = m.session_id
            AND requested.tool_use_id = CASE WHEN block.type = 'object' THEN json_extract(block.value, '$.tool_use_id') END
          WHERE CASE WHEN block.type = 'object' THEN json_extract(block.value, '$.type') END = 'tool_result'
        )
    `).all(...values) as ToolResultMessage[];
    for (const message of matchingMessages) messages.set(message.id, message);
  }

  const sortedMessages = [...messages.values()].sort((left, right) => left.id - right.id);
  return createToolCallResultLookup(items, sortedMessages, { successfulOnly: true, userMessagesOnly: true });
}
