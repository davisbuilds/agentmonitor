import type { ContentBlock, Message } from './api/client';
import { parseMessageBlocks } from './transcript-blocks';

/** A transcript row: one message, or a run of encrypted inter-agent messages shown as one summary. */
export type TranscriptRow =
  | { kind: 'message'; message: Message }
  | { kind: 'encrypted'; messages: Message[]; agents: string[]; from: string | null; to: string | null };

/** The inter-agent block of a message, if it carries one. */
export function interAgentBlock(message: Pick<Message, 'content'>): ContentBlock | null {
  return parseMessageBlocks(message.content).find(block => block.type === 'agent_message') ?? null;
}

function isEncryptedOnly(message: Message): boolean {
  const block = interAgentBlock(message);
  return Boolean(block?.encrypted) && !block?.text;
}

/**
 * Fold each run of consecutive encrypted inter-agent messages into one row.
 * Codex encrypts most of what agents send each other, so a parent that worked
 * with several subagents would otherwise show a long column of locked rows.
 */
export function transcriptRows(messages: Message[]): TranscriptRow[] {
  const rows: TranscriptRow[] = [];
  for (const message of messages) {
    const last = rows[rows.length - 1];
    if (!isEncryptedOnly(message)) {
      rows.push({ kind: 'message', message });
      continue;
    }
    const author = interAgentBlock(message)?.author ?? 'unknown';
    if (last?.kind === 'encrypted') {
      last.messages.push(message);
      if (!last.agents.includes(author)) last.agents.push(author);
      last.to = message.timestamp ?? last.to;
      continue;
    }
    rows.push({ kind: 'encrypted', messages: [message], agents: [author], from: message.timestamp, to: message.timestamp });
  }
  return rows;
}

/** The folded run holding the message at an ordinal, by the id of its first message. */
export function runHolding(rows: TranscriptRow[], ordinal: number): number | null {
  for (const row of rows) {
    if (row.kind === 'encrypted' && row.messages.some(message => message.ordinal === ordinal)) return row.messages[0].id;
  }
  return null;
}

/**
 * Who an inter-agent message is with, from this session's side: received from
 * its author when this session is the recipient, otherwise sent to its
 * recipient. A session with no handle of its own is the root agent, `/root`.
 */
export function interAgentView(block: ContentBlock, selfHandle: string | null): { direction: 'from' | 'to'; agent: string; type: string } {
  const self = selfHandle ?? '/root';
  const received = block.recipient === self || block.author !== self;
  return {
    direction: received ? 'from' : 'to',
    agent: (received ? block.author : block.recipient) ?? 'unknown',
    type: (block.message_type ?? 'message').replaceAll('_', ' '),
  };
}

/**
 * The session an agent handle names, seen from this session: one of its
 * subagents, or the agent that spawned it. Unknown handles and this session's
 * own handle link nowhere.
 */
export function agentSessionFor(
  handle: string,
  session: { id: string; agent_handle?: string | null; parent_session_id?: string | null },
  children: Array<{ id: string; agent_handle?: string | null }>,
): string | null {
  const child = children.find(candidate => candidate.agent_handle === handle);
  if (child) return child.id;
  const own = session.agent_handle;
  if (!own || !session.parent_session_id || own === handle) return null;
  const parentHandle = own.slice(0, own.lastIndexOf('/')) || '/root';
  return handle === parentHandle ? session.parent_session_id : null;
}
