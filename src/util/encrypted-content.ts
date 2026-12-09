const FERNET_TOKEN = /^gAAAAA[A-Za-z0-9_-]{40,}={0,2}$/;
const QUOTED_FERNET_TOKEN = /gAAAAA[A-Za-z0-9_-]{40,}={0,2}/g;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/**
 * Codex encrypts what agents send each other, including the `message`
 * argument of `spawn_agent` and `send_message`. The ciphertext is unreadable
 * here, so a call keeps a marker with its size in place of it.
 */
export function markEncryptedArguments(input: unknown): unknown {
  const record = asRecord(input);
  if (!record) return input;
  let marked: Record<string, unknown> | null = null;
  for (const [key, value] of Object.entries(record)) {
    if (typeof value !== 'string' || !FERNET_TOKEN.test(value)) continue;
    marked ??= { ...record };
    marked[key] = { encrypted: true, bytes: value.length };
  }
  return marked ?? input;
}

/** Text that quotes an encrypted argument, as Codex review prompts do, keeps a marker in its place. */
export function markQuotedCiphertext(text: string): string {
  return text.replace(QUOTED_FERNET_TOKEN, token => `[encrypted, ${token.length} bytes]`);
}

/** Codex OTEL metadata with encrypted arguments and quoted ciphertext replaced by markers. */
export function markCodexOtelCiphertext(metadata: Record<string, unknown>): Record<string, unknown> {
  const marked = markFields(metadata);
  const payload = asRecord(marked.payload);
  if (!payload) return marked;
  const markedPayload = markFields(payload);
  return markedPayload === payload ? marked : { ...marked, payload: markedPayload };
}

const ARGUMENT_FIELDS = ['arguments', 'input'];
const TEXT_FIELDS = ['message', 'text', 'content_preview'];

function markFields(record: Record<string, unknown>): Record<string, unknown> {
  let marked: Record<string, unknown> | null = null;
  const replace = (key: string, value: unknown) => {
    if (value === record[key]) return;
    marked ??= { ...record };
    marked[key] = value;
  };
  for (const key of ARGUMENT_FIELDS) {
    const value = record[key];
    replace(key, typeof value === 'string' ? markQuotedCiphertext(value) : markEncryptedArguments(value));
  }
  for (const key of TEXT_FIELDS) {
    const value = record[key];
    if (typeof value === 'string') replace(key, markQuotedCiphertext(value));
  }
  return marked ?? record;
}
