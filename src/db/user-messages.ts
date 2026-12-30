import type { Database } from 'better-sqlite3';
import { isStoredUserMessage, takesUserMessages } from '../parser/user-message.js';

const TRANSCRIPT_MODES = new Set(['claude-jsonl', 'codex-jsonl', 'antigravity-transcript', 'antigravity-sqlite']);

/** SQL: a user-role message with something besides tool results, which `isStoredUserMessage` then judges. */
export function mayBeUserMessage(alias: string): string {
  return `${alias}.role = 'user' AND json_valid(${alias}.content) AND EXISTS (
    SELECT 1 FROM json_each(${alias}.content) block
    WHERE COALESCE(json_extract(block.value, '$.type'), '') != 'tool_result'
  )`;
}

/** SQL: a session's user message count given its relationship, zero where `takesUserMessages` is false. */
export function userMessageCountFor(relationship: string, count: string): string {
  return `CASE WHEN ${relationship} IN ('subagent', 'internal') THEN 0 ELSE ${count} END`;
}

/** Sessions whose stored user message count differs from the count over their own messages. */
export function pendingUserMessageRecounts(db: Database): Array<{ id: string; count: number }> {
  const columns = new Set((db.prepare('PRAGMA table_info(browsing_sessions)').all() as Array<{ name: string }>).map(column => column.name));
  if (!columns.has('relationship_type') || !columns.has('integration_mode')) return [];
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages'").get()) return [];

  const counts = new Map<string, number>();
  const rows = db.prepare(`SELECT m.session_id, m.content FROM messages m WHERE ${mayBeUserMessage('m')}`)
    .iterate() as IterableIterator<{ session_id: string; content: string }>;
  for (const row of rows) {
    if (isStoredUserMessage(row.content)) counts.set(row.session_id, (counts.get(row.session_id) ?? 0) + 1);
  }

  const sessions = db.prepare('SELECT id, integration_mode, relationship_type, user_message_count FROM browsing_sessions')
    .all() as Array<{ id: string; integration_mode: string | null; relationship_type: string | null; user_message_count: number }>;
  return sessions.flatMap(session => {
    const recounted = TRANSCRIPT_MODES.has(session.integration_mode ?? '') ? counts.get(session.id) ?? 0 : session.user_message_count;
    const count = takesUserMessages(session.relationship_type) ? recounted : 0;
    return count === session.user_message_count ? [] : [{ id: session.id, count }];
  });
}

/**
 * v44 — the parsers counted task notifications, summaries, injected
 * instructions and the prompts of reviews and subagents as messages the user
 * sent. Recount stored sessions from their messages, which also corrects one
 * whose transcript is gone.
 */
export function recountUserMessages(db: Database): void {
  const pending = pendingUserMessageRecounts(db);
  if (pending.length === 0) return;
  const update = db.prepare('UPDATE browsing_sessions SET user_message_count = ? WHERE id = ?');
  for (const { id, count } of pending) update.run(count, id);
  console.error(`[migration] recounted user messages for ${pending.length} session(s)`);
}
