import { isInjectedContextText } from './session-title.js';

export const INTERRUPT_MARKER = '[Request interrupted by user';

const INJECTED_PREFIXES = [
  INTERRUPT_MARKER,
  'This session is being continued from a previous conversation',
  'Base directory for this skill:',
  '(Re-invocation of ',
  '[SYSTEM NOTIFICATION - NOT USER INPUT]',
  '[Image: original ',
  '[Image: source: ',
  '[Usage limit reached;',
  '[Earlier usage-limit notes',
  'Your claude.ai usage limit has reset',
  'The coordinator sent a message while',
  'Another Claude session sent a message',
];
const TYPED_COMMAND_RE = /^<(?:command-name|command-message|bash-input)>/;
const IMAGE_TAG_RE = /^<\/?image\b[^>]*>$/;

interface MessageBlock {
  type?: unknown;
  text?: unknown;
  injected?: unknown;
}

function isSentText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (TYPED_COMMAND_RE.test(trimmed) || IMAGE_TAG_RE.test(trimmed)) return true;
  return !INJECTED_PREFIXES.some(prefix => trimmed.startsWith(prefix)) && !isInjectedContextText(trimmed);
}

/** False for a session whose user-role messages come from another agent or from the harness itself. */
export function takesUserMessages(relationshipType: string | null | undefined): boolean {
  return relationshipType !== 'subagent' && relationshipType !== 'internal';
}

/**
 * True when a user-role message holds something a person, or a client calling
 * the harness for them, sent: a prompt, an image or a typed command. Tool
 * results, notifications, summaries and instructions the harness adds under
 * the same role are not. `injected` is the parser's mark for a message its
 * transcript records as added; the text decides for the rest.
 */
export function isSentByUser(blocks: unknown): boolean {
  if (!Array.isArray(blocks)) return false;
  return (blocks as Array<MessageBlock | null>).some(block => {
    if (!block || typeof block !== 'object' || block.type === 'tool_result' || block.injected === true) return false;
    return block.type !== 'text' || (typeof block.text === 'string' && isSentText(block.text));
  });
}

/** `isSentByUser` for a stored message's JSON content. */
export function isStoredUserMessage(content: string | null): boolean {
  if (!content) return false;
  try {
    return isSentByUser(JSON.parse(content));
  } catch {
    return false;
  }
}
