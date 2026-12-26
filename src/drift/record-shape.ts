import { decodeMessage } from '../import/antigravity/proto.js';

export type ShapeType = 'string' | 'number' | 'boolean' | 'null' | 'array' | 'object' | 'varint' | 'fixed64' | 'bytes' | 'fixed32';

export interface ShapeObject {
  /** Where the object sits in the record: empty for the record itself, else a dotted path. */
  at: string;
  keys: Array<{ key: string; type: ShapeType }>;
  /** Keys left out because they do not read as field names, or are past the listed number. */
  unlisted: number;
}

/** A record's structure: key names and value types, never a value. */
export interface RecordShape {
  /** The file the record was read from. */
  path: string;
  objects: ShapeObject[];
}

// WHY: Transcripts key some objects by file path, by prose or by an id, so a key is printed only
// when it reads as a field name. A name, a bare filename or an id with few digits still passes.
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,47}$/;
const MAX_KEY_DIGITS = 3;
const isFieldName = (key: string) => IDENTIFIER.test(key) && key.replace(/\D/g, '').length <= MAX_KEY_DIGITS;
const MAX_LISTED_KEYS = 40;
const MAX_NESTED_KEYS = 16;
const WIRE_TYPES: Record<number, ShapeType> = { 0: 'varint', 1: 'fixed64', 2: 'bytes', 5: 'fixed32' };

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function typeOf(value: unknown): ShapeType {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return 'array';
  const type = typeof value;
  return type === 'string' || type === 'number' || type === 'boolean' ? type : 'object';
}

function listed(at: string, value: Record<string, unknown>): ShapeObject {
  const shown: ShapeObject = { at, keys: [], unlisted: 0 };
  for (const [key, held] of Object.entries(value)) {
    if (isFieldName(key) && shown.keys.length < MAX_LISTED_KEYS) shown.keys.push({ key, type: typeOf(held) });
    else shown.unlisted++;
  }
  return shown;
}

/**
 * The key names and value types of a parsed JSON record. With `fieldPath`,
 * each object on the way to that field as far as it exists; without, the
 * record and each small object one level down.
 */
export function shapeOfRecord(value: unknown, fieldPath?: readonly string[]): ShapeObject[] {
  if (!isPlainObject(value)) return [];
  const top = listed('', value);
  const objects = [top];
  if (fieldPath) {
    let held: Record<string, unknown> = value;
    for (const [depth, key] of fieldPath.entries()) {
      const next = Object.hasOwn(held, key) ? held[key] : undefined;
      if (!isPlainObject(next)) break;
      objects.push(listed(fieldPath.slice(0, depth + 1).join('.'), next));
      held = next;
    }
    return objects;
  }
  for (const { key, type } of top.keys) {
    const nested = value[key];
    if (type !== 'object' || !isPlainObject(nested)) continue;
    const keys = Object.keys(nested);
    objects.push(keys.length <= MAX_NESTED_KEYS && keys.every(isFieldName)
      ? listed(key, nested)
      : { at: key, keys: [], unlisted: keys.length });
  }
  return objects;
}

/** An Antigravity conversation-store step has no key names: its field numbers and wire types. */
export function shapeOfStep(stepPayload: Buffer): ShapeObject[] {
  const fields = [...decodeMessage(stepPayload)].sort(([a], [b]) => a - b);
  return [{
    at: '',
    keys: fields.slice(0, MAX_LISTED_KEYS).map(([number, occurrences]) => ({ key: String(number), type: WIRE_TYPES[occurrences[0]?.wire ?? 2] })),
    unlisted: Math.max(0, fields.length - MAX_LISTED_KEYS),
  }];
}
