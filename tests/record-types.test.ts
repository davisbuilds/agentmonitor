import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { STEP_PAYLOAD_KINDS } from '../src/import/antigravity/fieldmap.js';
import {
  ANTIGRAVITY_RECORD_TYPES,
  CLAUDE_RECORD_TYPES,
  CODEX_RECORD_TYPES,
  antigravitySqliteStepKind,
  antigravityTranscriptFieldKinds,
  antigravityTranscriptRecordKind,
  claudeRecordKind,
  codexRecordKind,
  emptyRecordTypeTally,
  tallyAntigravitySqliteSteps,
  tallyAntigravityTranscript,
  tallyRecordTypes,
} from '../src/parser/record-types.js';

function varint(n: number): number[] {
  const out: number[] = [];
  let v = n;
  do {
    let b = v & 0x7f;
    v = Math.floor(v / 128);
    if (v > 0) b |= 0x80;
    out.push(b);
  } while (v > 0);
  return out;
}
const protoTag = (f: number, w: number) => varint((f << 3) | w);
const protoVarint = (f: number, n: number) => [...protoTag(f, 0), ...varint(n)];
const protoLen = (f: number, b: number[]) => [...protoTag(f, 2), ...varint(b.length), ...b];
const stepPayload = (type: number, oneof?: number) => Buffer.from([
  ...protoVarint(1, type),
  ...protoVarint(4, 3),
  ...protoLen(5, protoVarint(1, 1)),
  ...(oneof !== undefined ? protoLen(oneof, protoVarint(1, 1)) : []),
]);

const jsonl = (lines: unknown[]) => lines.map(line => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n');

test('a new record type is reported as unknown, apart from read and known-unused ones', () => {
  const tally = tallyRecordTypes(jsonl([
    { type: 'assistant' }, { type: 'assistant' }, { type: 'pr-link' }, { type: 'brand-new-record' }, '{not json', { no: 'type' },
  ]), claudeRecordKind, CLAUDE_RECORD_TYPES, emptyRecordTypeTally());
  assert.deepEqual(tally, {
    lines: 6, untyped: 2, read: { assistant: 2 }, known_unused: { 'pr-link': 1 }, unknown: { 'brand-new-record': 1 },
  });
});

test('a Claude queued command is kinded apart from the attachments amon does not read', () => {
  const tally = tallyRecordTypes(jsonl([
    { type: 'attachment', attachment: { type: 'queued_command' } }, { type: 'attachment', attachment: { type: 'hook_success' } },
    { type: 'attachment', attachment: null }, { type: 'attachment' },
  ]), claudeRecordKind, CLAUDE_RECORD_TYPES, emptyRecordTypeTally());
  assert.deepEqual(tally, { lines: 4, untyped: 0, read: { 'attachment/queued_command': 1 }, known_unused: { attachment: 3 }, unknown: {} });
});

test('Codex lines are kinded by payload type, and an older role-only response item is a message', () => {
  const tally = tallyRecordTypes(jsonl([
    { type: 'event_msg', payload: { type: 'token_count' } },
    { type: 'event_msg', payload: { type: 'agent_reasoning' } },
    { type: 'event_msg', payload: { type: 'agent_reasoning_v2' } },
    { type: 'event_msg', payload: { type: 'item_completed' } },
    { type: 'response_item', payload: { role: 'user', content: [] } },
    { type: 'response_item', payload: { type: 'reasoning' } },
    { type: 'session_meta', payload: {} },
  ]), codexRecordKind, CODEX_RECORD_TYPES, emptyRecordTypeTally());
  assert.deepEqual(tally.read, {
    'event_msg/token_count': 1,
    'event_msg/agent_reasoning': 1,
    'response_item/message': 1,
    'response_item/reasoning': 1,
    session_meta: 1,
  });
  assert.deepEqual(tally.known_unused, { 'event_msg/item_completed': 1 });
  assert.deepEqual(tally.unknown, { 'event_msg/agent_reasoning_v2': 1 });
});

test('no type is both read and known-unused', () => {
  for (const catalog of [CLAUDE_RECORD_TYPES, CODEX_RECORD_TYPES, ANTIGRAVITY_RECORD_TYPES]) {
    assert.deepEqual(Object.keys(catalog.read).filter(type => Object.hasOwn(catalog.knownUnused, type)), []);
  }
});

/** The record types a source file compares a line's `type` against. */
function branchedTypes(file: string, patterns: RegExp[]): string[] {
  const source = fs.readFileSync(file, 'utf8');
  return patterns.flatMap(pattern => [...source.matchAll(pattern)].map(match => match.slice(1).filter(Boolean).join('/')));
}

test('every record type a parser branches on is listed as read', () => {
  const claude = [
    ...branchedTypes('src/parser/claude-code.ts', [/\bline(?:Type|\.type) [!=]== '([a-z-]+)'/g]),
    ...branchedTypes('src/parser/claude-code.ts', [/\battachment\?\.type [!=]== '([a-z_]+)'/g]).map(type => `attachment/${type}`),
    ...branchedTypes('src/import/claude-code.ts', [/\bline\.type [!=]== '([a-z_-]+)'/g]),
  ];
  const codexPatterns = [
    /line\.type [!=]== '(?!event_msg'|response_item')([a-z_]+)'/g,
    /line\.type === '(event_msg)' && (?:entry\.)?line\.payload\?\.type === '([a-z_]+)'/g,
  ];
  const contextSource = fs.readFileSync('src/parser/codex-context.ts', 'utf8');
  const contextEventBranch = contextSource.slice(
    contextSource.indexOf("case 'event_msg': {"), contextSource.indexOf("case 'response_item': {"),
  );
  const contextEvents = [...contextEventBranch.matchAll(/\btype === '([a-z_]+)'/g)].map(match => `event_msg/${match[1]}`);
  const contextRecordBranch = contextSource.slice(contextSource.indexOf('switch (line.type) {'), contextSource.indexOf("case 'event_msg': {"));
  const contextRecords = [...contextRecordBranch.matchAll(/case '([a-z_]+)': \{/g)].map(match => match[1]);
  assert.ok(contextEvents.length >= 5 && contextRecords.length >= 4, 'the patterns must find the context parser\'s branches');
  const codex = [
    ...branchedTypes('src/parser/codex-sessions.ts', codexPatterns),
    ...branchedTypes('src/import/codex.ts', codexPatterns),
    ...contextRecords,
    ...contextEvents,
  ];
  assert.ok(claude.includes('attachment/queued_command') && claude.includes('user'), 'the patterns must find the Claude parser\'s branches');
  assert.ok(claude.length >= 4 && codex.length >= 6, 'the patterns must find the parsers\' branches');
  assert.deepEqual([...new Set(claude)].filter(type => !Object.hasOwn(CLAUDE_RECORD_TYPES.read, type)), []);
  assert.deepEqual([...new Set(codex)].filter(type => !Object.hasOwn(CODEX_RECORD_TYPES.read, type)), []);

  const agrTranscriptSource = fs.readFileSync('src/parser/antigravity-transcript.ts', 'utf8');
  const agrTypes = [...agrTranscriptSource.matchAll(/'([A-Z][A-Z0-9_]+)'/g)]
    .map(match => match[1])
    .filter(token => !['DONE', 'ERROR', 'RUNNING', 'USER_EXPLICIT', 'MODEL'].includes(token));
  assert.ok(agrTypes.length >= 10, 'pattern must find Antigravity transcript entry types');
  const missingAgrTranscript = [...new Set(agrTypes)].filter(type => (
    !Object.hasOwn(ANTIGRAVITY_RECORD_TYPES.read, `transcript/${type}`)
    && !Object.hasOwn(ANTIGRAVITY_RECORD_TYPES.knownUnused, `transcript/${type}`)
  ));
  assert.deepEqual(missingAgrTranscript, []);

  const missingSqliteKinds = Object.values(STEP_PAYLOAD_KINDS).filter(kind => (
    !Object.hasOwn(ANTIGRAVITY_RECORD_TYPES.read, `sqlite/${kind}`)
  ));
  assert.deepEqual(missingSqliteKinds, []);
});

test('Antigravity SQLite steps tally known oneof kinds, unknown oneof fields, bare step types, and untyped blobs', () => {
  const tally = emptyRecordTypeTally();
  tallyAntigravitySqliteSteps([
    { step_payload: stepPayload(14, 19), step_type: 14 },
    { step_payload: stepPayload(15, 20), step_type: 15 },
    { step_payload: stepPayload(132, 140), step_type: 132 },
    { step_payload: stepPayload(199, 250), step_type: 199 },
    { step_payload: stepPayload(177), step_type: 177 },
    { step_payload: Buffer.alloc(0), step_type: 0 },
  ], tally);

  assert.equal(antigravitySqliteStepKind(stepPayload(14, 19), 14), 'sqlite/user_input');
  assert.equal(antigravitySqliteStepKind(stepPayload(199, 250), 199), 'sqlite/field:250');
  assert.equal(antigravitySqliteStepKind(stepPayload(177), 177), 'sqlite/step_type:177');
  assert.equal(antigravitySqliteStepKind(Buffer.alloc(0), 0), null);

  assert.deepEqual(tally, {
    lines: 6,
    untyped: 1,
    read: {
      'sqlite/user_input': 1,
      'sqlite/planner_response': 1,
      'sqlite/generic': 1,
    },
    known_unused: {},
    unknown: {
      'sqlite/field:250': 1,
      'sqlite/step_type:177': 1,
    },
  });
});

test('Antigravity transcripts tally known/unknown entry types and notable fields including exit_code and media', () => {
  const tally = emptyRecordTypeTally();
  tallyAntigravityTranscript(jsonl([
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-15T10:00:00Z', content: 'hi' },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', output_tokens: 42, content: 'running', media: [{ mime: 'image/png' }] },
    { step_index: 2, source: 'MODEL', type: 'RUN_COMMAND', status: 'DONE', content: 'ok', exit_code: 0, future_key: 'drift' },
    { step_index: 3, type: 'CONVERSATION_HISTORY', content: 'summary' },
    { step_index: 4, type: 'CHECKPOINT' },
    { step_index: 5, type: 'BRAND_NEW_STEP', content: 'hello' },
    '{not json',
    { no: 'type' },
  ]), tally);

  assert.equal(antigravityTranscriptRecordKind({ type: 'USER_INPUT' }), 'transcript/USER_INPUT');
  assert.equal(antigravityTranscriptRecordKind({ no: 'type' }), null);
  assert.deepEqual(
    antigravityTranscriptFieldKinds({ type: 'RUN_COMMAND', exit_code: 0, media: [] }).sort(),
    ['transcript_field/exit_code', 'transcript_field/media', 'transcript_field/type'],
  );

  assert.equal(tally.lines, 8);
  assert.equal(tally.untyped, 2);
  assert.equal(tally.read['transcript/USER_INPUT'], 1);
  assert.equal(tally.read['transcript/PLANNER_RESPONSE'], 1);
  assert.equal(tally.read['transcript/RUN_COMMAND'], 1);
  assert.equal(tally.read['transcript/CHECKPOINT'], 1);
  assert.equal(tally.read['transcript_field/step_index'], 6);
  assert.equal(tally.read['transcript_field/content'], 5);
  assert.equal(tally.known_unused['transcript/CONVERSATION_HISTORY'], 1);
  assert.equal(tally.known_unused['transcript_field/source'], 3);
  assert.equal(tally.known_unused['transcript_field/output_tokens'], 1);
  assert.equal(tally.known_unused['transcript_field/exit_code'], 1);
  assert.equal(tally.known_unused['transcript_field/media'], 1);
  assert.deepEqual(tally.unknown, {
    'transcript/BRAND_NEW_STEP': 1,
    'transcript_field/future_key': 1,
  });
});

test('each catalog dates its review with a real day that has passed, and a later review names a known-unused kind', () => {
  const today = new Date().toISOString().slice(0, 10);
  const day = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value)
    && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value && value <= today;
  for (const [harness, catalog] of Object.entries({ claude: CLAUDE_RECORD_TYPES, codex: CODEX_RECORD_TYPES, antigravity: ANTIGRAVITY_RECORD_TYPES })) {
    assert.ok(day(catalog.reviewed), `${harness}: reviewed is ${catalog.reviewed}`);
    for (const [kind, reviewed] of Object.entries(catalog.reviewedKinds ?? {})) {
      assert.ok(Object.hasOwn(catalog.knownUnused, kind), `${harness}: ${kind} is not a known-unused kind`);
      assert.ok(day(reviewed) && reviewed > catalog.reviewed, `${harness}: ${kind} was reviewed on ${reviewed}, not after ${catalog.reviewed}`);
    }
  }
});
