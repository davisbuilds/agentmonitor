import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { RESOLVER_V1, itemBlocksV1, type ResolvedBlockV1 } from '../live/item-resolver-v1.js';

export const ITEM_REFERENCE_COLUMNS = ['ref_message_id', 'ref_block_index', 'ref_resolver', 'ref_payload_sha256', 'ref_payload_bytes'] as const;
export const ITEM_REFERENCE_SELECT = ITEM_REFERENCE_COLUMNS.join(', ');

export const INLINE_PAYLOAD_KEYS = ['call_id', 'tool_use_id', 'outcome', 'otel_event_name', 'item_type', 'tool_name', 'is_error', 'output_bytes'] as const;

const TRANSCRIPT_TURN_PREFIXES = ['claude-message:', 'codex-message:', 'antigravity-message:'] as const;
const MIN_SAVING_BYTES = 64;
const CHUNK = 500;

export interface ItemReference {
  ref_message_id: number | null;
  ref_block_index: number | null;
  ref_resolver: number | null;
  ref_payload_sha256: string | null;
  ref_payload_bytes: number | null;
}

type WithReference = { session_id: string; payload_json: string } & Partial<ItemReference>;
type ReferencedMessage = { session_id: string; content: string };
type WithoutReference<T> = Omit<T, keyof ItemReference>;

export function itemReferenceSelect(db: Database.Database, alias: string): string {
  const columns = new Set((db.prepare('PRAGMA table_info(session_items)').all() as Array<{ name: string }>).map(col => col.name));
  return ITEM_REFERENCE_COLUMNS.every(column => columns.has(column))
    ? ITEM_REFERENCE_COLUMNS.map(column => `${alias}.${column}`).join(', ')
    : 'NULL AS ref_message_id';
}

function unavailablePayload(reason: 'source_message_missing' | 'unknown_resolver' | 'payload_mismatch'): string {
  return JSON.stringify({ unavailable: true, reason });
}

function payloadDigest(payload: string): { sha256: string; bytes: number } {
  return { sha256: createHash('sha256').update(payload).digest('hex').slice(0, 16), bytes: Buffer.byteLength(payload) };
}

function referenceResidue(payload: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return '{}';
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return '{}';
  const kept: Record<string, unknown> = {};
  for (const key of INLINE_PAYLOAD_KEYS) {
    if (key in parsed) kept[key] = (parsed as Record<string, unknown>)[key];
  }
  return JSON.stringify(kept);
}

export type ResolvedBlockCache = Map<number, Map<number, string>>;

function resolveOne(
  reference: ItemReference, sessionId: string, message: ReferencedMessage | undefined, blocks: ResolvedBlockCache,
): string {
  if (reference.ref_resolver !== RESOLVER_V1) return unavailablePayload('unknown_resolver');
  if (!message || message.session_id !== sessionId) return unavailablePayload('source_message_missing');
  const key = reference.ref_message_id ?? -1;
  let resolved = blocks.get(key);
  if (!resolved) {
    resolved = new Map(itemBlocksV1(message.content).map(block => [block.block_index, block.payload]));
    blocks.set(key, resolved);
  }
  const payload = resolved.get(reference.ref_block_index ?? -1) ?? null;
  if (payload === null) return unavailablePayload('source_message_missing');
  const digest = payloadDigest(payload);
  if (digest.sha256 !== reference.ref_payload_sha256 || digest.bytes !== reference.ref_payload_bytes) {
    return unavailablePayload('payload_mismatch');
  }
  return payload;
}

export function resolveItemRows<T extends WithReference>(
  db: Database.Database,
  rows: T[],
  loaded?: ReadonlyMap<number, ReferencedMessage>,
  blocks: ResolvedBlockCache = new Map(),
): Array<WithoutReference<T>> {
  const messages = new Map<number, ReferencedMessage>();
  const wanted = [...new Set(rows.map(row => row.ref_message_id).filter((id): id is number => typeof id === 'number'))];
  const missing: number[] = [];
  for (const id of wanted) {
    const known = loaded?.get(id);
    if (known) messages.set(id, known);
    else missing.push(id);
  }
  for (let start = 0; start < missing.length; start += CHUNK) {
    const chunk = missing.slice(start, start + CHUNK);
    const found = db.prepare(`SELECT id, session_id, content FROM messages WHERE id IN (${chunk.map(() => '?').join(', ')})`)
      .all(...chunk) as Array<{ id: number } & ReferencedMessage>;
    for (const message of found) messages.set(message.id, message);
  }
  return rows.map(row => {
    const { ref_message_id, ref_block_index, ref_resolver, ref_payload_sha256, ref_payload_bytes, ...rest } = row;
    if (typeof ref_message_id !== 'number') return rest as WithoutReference<T>;
    rest.payload_json = resolveOne(
      { ref_message_id, ref_block_index: ref_block_index ?? null, ref_resolver: ref_resolver ?? null, ref_payload_sha256: ref_payload_sha256 ?? null, ref_payload_bytes: ref_payload_bytes ?? null },
      row.session_id,
      messages.get(ref_message_id),
      blocks,
    );
    return rest as WithoutReference<T>;
  });
}

export type ReferencePlan =
  | { kind: 'reference'; reference: ItemReference; residue: string }
  | { kind: 'inline'; reason: 'not_transcript' | 'no_message' | 'no_block' | 'mismatch' | 'too_small' };

export interface PlannableMessage {
  id: number;
  content: string;
  blocks?: ResolvedBlockV1[];
}

export function messageFinder(db: Database.Database): (sessionId: string, ordinal: number) => PlannableMessage | undefined {
  const messageAt = db.prepare('SELECT id, content FROM messages WHERE session_id = ? AND ordinal = ?');
  let cached: { key: string; message: PlannableMessage | undefined } | null = null;
  return (sessionId, ordinal) => {
    const key = `${sessionId}\u0000${ordinal}`;
    if (cached?.key !== key) {
      const found = messageAt.get(sessionId, ordinal) as { id: number; content: string } | undefined;
      cached = { key, message: found ? { ...found, blocks: itemBlocksV1(found.content) } : undefined };
    }
    return cached.message;
  };
}

export interface PlannableItem {
  session_id: string;
  ordinal: number;
  payload_json: string;
  turn_source_id: string | null;
}

export function planItemReference(
  item: PlannableItem,
  findMessage: (sessionId: string, ordinal: number) => PlannableMessage | undefined,
): ReferencePlan {
  const prefix = TRANSCRIPT_TURN_PREFIXES.find(candidate => item.turn_source_id?.startsWith(candidate));
  if (!prefix) return { kind: 'inline', reason: 'not_transcript' };
  const messageOrdinal = Number(item.turn_source_id!.slice(prefix.length));
  if (!Number.isInteger(messageOrdinal)) return { kind: 'inline', reason: 'not_transcript' };
  const message = findMessage(item.session_id, messageOrdinal);
  if (!message) return { kind: 'inline', reason: 'no_message' };
  const block = (message.blocks ?? itemBlocksV1(message.content))[item.ordinal];
  if (!block) return { kind: 'inline', reason: 'no_block' };
  if (block.payload !== item.payload_json) return { kind: 'inline', reason: 'mismatch' };
  const residue = referenceResidue(item.payload_json);
  if (Buffer.byteLength(item.payload_json) - Buffer.byteLength(residue) < MIN_SAVING_BYTES) return { kind: 'inline', reason: 'too_small' };
  const digest = payloadDigest(item.payload_json);
  return {
    kind: 'reference',
    reference: {
      ref_message_id: message.id,
      ref_block_index: block.block_index,
      ref_resolver: RESOLVER_V1,
      ref_payload_sha256: digest.sha256,
      ref_payload_bytes: digest.bytes,
    },
    residue,
  };
}

export interface ReferenceConversion {
  converted: number;
  inline: Record<string, number>;
  payload_bytes_before: number;
  payload_bytes_after: number;
}

const CONVERSION_BATCH = 5000;

export function convertItemsToReferences(db: Database.Database, options: { sessionId?: string } = {}): ReferenceConversion {
  const result: ReferenceConversion = { converted: 0, inline: {}, payload_bytes_before: 0, payload_bytes_after: 0 };
  const batch = db.prepare(`
    SELECT i.id, i.session_id, i.ordinal, i.payload_json, t.source_turn_id AS turn_source_id
    FROM session_items i LEFT JOIN session_turns t ON t.id = i.turn_id
    WHERE i.id > ? AND i.ref_message_id IS NULL ${options.sessionId === undefined ? '' : 'AND i.session_id = ?'}
    ORDER BY i.id LIMIT ${CONVERSION_BATCH}
  `);
  const findMessage = messageFinder(db);
  const update = db.prepare(`
    UPDATE session_items SET payload_json = ?, ref_message_id = ?, ref_block_index = ?, ref_resolver = ?,
      ref_payload_sha256 = ?, ref_payload_bytes = ?
    WHERE id = ?
  `);
  let after = 0;
  for (;;) {
    const params: unknown[] = [after];
    if (options.sessionId !== undefined) params.push(options.sessionId);
    const rows = batch.all(...params) as Array<PlannableItem & { id: number }>;
    if (rows.length === 0) break;
    for (const row of rows) {
      after = row.id;
      const bytes = Buffer.byteLength(row.payload_json);
      result.payload_bytes_before += bytes;
      const plan = planItemReference(row, findMessage);
      if (plan.kind === 'inline') {
        result.inline[plan.reason] = (result.inline[plan.reason] ?? 0) + 1;
        result.payload_bytes_after += bytes;
        continue;
      }
      const { reference } = plan;
      update.run(plan.residue, reference.ref_message_id, reference.ref_block_index, reference.ref_resolver,
        reference.ref_payload_sha256, reference.ref_payload_bytes, row.id);
      result.converted++;
      result.payload_bytes_after += Buffer.byteLength(plan.residue);
    }
  }
  return result;
}
