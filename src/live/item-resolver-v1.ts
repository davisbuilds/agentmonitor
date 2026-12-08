import { createHash } from 'node:crypto';

// WHY: Frozen copy of the transcript item pipeline as of resolver v1. Stored references depend on
// these exact bytes, so later changes to the live normalizers must not reach this file; they need
// resolver v2 and a schema version.

export const RESOLVER_V1 = 1;

interface BlockV1 {
  type?: unknown;
  text?: unknown;
  thinking?: unknown;
  id?: unknown;
  name?: unknown;
  input?: unknown;
  content?: unknown;
  is_error?: unknown;
  tool_use_id?: unknown;
  output_bytes?: unknown;
  outcome?: unknown;
}

export interface ResolvedBlockV1 {
  block_index: number;
  payload: string;
}

function parseBlocks(content: string): BlockV1[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return [{ type: 'text', text: content }];
  }
  return Array.isArray(parsed) ? parsed as BlockV1[] : [];
}

function payloadOf(block: BlockV1): Record<string, unknown> | null {
  if (!block || typeof block !== 'object') return null;
  switch (block.type) {
    case 'text':
      return { text: block.text ?? '' };
    case 'thinking': {
      const text = (block.text ?? block.thinking ?? '') as string;
      if (typeof text !== 'string' || !text.trim()) return null;
      return { text };
    }
    case 'tool_use':
      return { tool_name: block.name ?? 'unknown', input: block.input ?? null };
    case 'tool_result':
      if (block.outcome === 'unrecorded') {
        return {
          content: block.content ?? '',
          ...(typeof block.output_bytes === 'number' ? { output_bytes: block.output_bytes } : {}),
          outcome: 'unrecorded',
        };
      }
      return { content: block.content ?? '', is_error: Boolean(block.is_error) };
    default:
      return null;
  }
}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const DATA_URI = /(data:image\/[a-z0-9.+-]+(?:;[a-z0-9.+-]+=[^;,"'\s\\]*)*;)base64,([A-Za-z0-9+/]+={0,2})/gi;
const SERIALIZED_IMAGE_SOURCE = new RegExp(
  String.raw`((\\*)"type\2":\s*\2"base64\2",\s*\2"media_type\2":\s*\2"image/[^"\\]*\2",\s*\2"data\2":\s*\2")`
  + String.raw`([A-Za-z0-9+/]+={0,2})`,
  'gi',
);
const UNCHANGED = Symbol('unchanged');

function describe(base64: string): string {
  const bytes = Buffer.from(base64, 'base64');
  return `omitted-image;sha256=${createHash('sha256').update(bytes).digest('hex')};bytes=${bytes.length}`;
}

function describeTextualImages(text: string): string {
  return text
    .replace(DATA_URI, (_match, prefix: string, data: string) => prefix + describe(data))
    .replace(SERIALIZED_IMAGE_SOURCE, (_match, prefix: string, _escapes: string, data: string) => prefix + describe(data));
}

function isImageSource(value: Record<string, unknown>, parentType: unknown): value is Record<string, unknown> & { data: string } {
  if (value['type'] !== 'base64') return false;
  const data = value['data'];
  if (typeof data !== 'string' || !BASE64.test(data)) return false;
  const mediaType = value['media_type'];
  return typeof mediaType === 'string' ? mediaType.toLowerCase().startsWith('image/') : parentType === 'image';
}

function strip(value: unknown, parentType: unknown): unknown {
  if (typeof value === 'string') {
    if (!value.includes('base64')) return UNCHANGED;
    let nested: unknown = UNCHANGED;
    const trimmed = value.trimStart();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        nested = JSON.parse(value);
      } catch {
        nested = UNCHANGED;
      }
    }
    let text: string;
    if (nested === UNCHANGED) {
      text = describeTextualImages(value);
    } else {
      const inner = strip(nested, null);
      text = inner === UNCHANGED ? value : JSON.stringify(inner);
    }
    return text === value ? UNCHANGED : text;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map(item => {
      const next = strip(item, parentType);
      if (next === UNCHANGED) return item;
      changed = true;
      return next;
    });
    return changed ? out : UNCHANGED;
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (isImageSource(record, parentType)) return { ...record, data: describe(record.data) };
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(record)) {
      const next = strip(item, record['type']);
      out[key] = next === UNCHANGED ? item : next;
      if (next !== UNCHANGED) changed = true;
    }
    return changed ? out : UNCHANGED;
  }
  return UNCHANGED;
}

function stripImages(json: string): string {
  if (!json.includes('base64')) return json;
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return describeTextualImages(json);
  }
  const out = strip(value, null);
  return out === UNCHANGED ? json : JSON.stringify(out);
}

export function itemBlocksV1(content: string): ResolvedBlockV1[] {
  const items: ResolvedBlockV1[] = [];
  for (const [blockIndex, block] of parseBlocks(content).entries()) {
    const payload = payloadOf(block);
    if (payload) items.push({ block_index: blockIndex, payload: stripImages(JSON.stringify(payload)) });
  }
  return items;
}

export function resolvePayloadV1(content: string, blockIndex: number): string | null {
  const block = parseBlocks(content)[blockIndex];
  const payload = block === undefined ? null : payloadOf(block);
  return payload ? stripImages(JSON.stringify(payload)) : null;
}
