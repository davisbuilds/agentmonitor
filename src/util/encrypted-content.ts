const FERNET_TOKEN = /^gAAAAA[A-Za-z0-9_-]{40,}={0,2}$/;
// WHY: Without boundaries the pattern also matches inside longer base64 data, such as images in tool output.
const QUOTED_FERNET_TOKEN = /(?<![A-Za-z0-9_+/-])gAAAAA[A-Za-z0-9_-]{40,}={0,2}(?![A-Za-z0-9_+/=-])/g;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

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

export function markQuotedCiphertext(text: string): string {
  return text.replace(QUOTED_FERNET_TOKEN, token => `[encrypted, ${token.length} bytes]`);
}

export function markCodexOtelCiphertext(metadata: Record<string, unknown>): Record<string, unknown> {
  return markValue(metadata) as Record<string, unknown>;
}

function markValue(value: unknown): unknown {
  if (typeof value === 'string') return markQuotedCiphertext(value);
  if (Array.isArray(value)) {
    const marked = value.map(markValue);
    return marked.some((item, index) => item !== value[index]) ? marked : value;
  }
  const record = asRecord(value);
  if (!record) return value;
  let marked: Record<string, unknown> | null = null;
  for (const [key, item] of Object.entries(record)) {
    const next = typeof item === 'string' && FERNET_TOKEN.test(item)
      ? { encrypted: true, bytes: item.length }
      : markValue(item);
    if (next === item) continue;
    marked ??= { ...record };
    marked[key] = next;
  }
  return marked ?? record;
}
