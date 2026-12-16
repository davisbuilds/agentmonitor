import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, describe } from 'node:test';
import Database from 'better-sqlite3';
import type { closeDb as closeDbFn, getDb as getDbFn } from '../src/db/connection.js';
import type { resolveItemRows as resolveItemRowsFn } from '../src/db/item-references.js';
import type { syncAntigravityLiveSession as syncAgrLiveFn } from '../src/live/antigravity-adapter.js';
import type { parseAntigravitySessions as parseAgrFn } from '../src/parser/antigravity-sessions.js';
import type { parseAntigravityTranscript as parseTranscriptFn } from '../src/parser/antigravity-transcript.js';
import type { insertParsedSession as insertParsedFn } from '../src/parser/claude-code.js';
import type { isInjectedContextText as isInjectedFn } from '../src/parser/session-title.js';
import type {
  extractAntigravitySkillNamesFromToolCall as extractSkillNamesFn,
  fingerprintAntigravitySkillCall as fingerprintSkillFn,
  isAntigravityShellTool as isShellToolFn,
} from '../src/skills/invocation-detection.js';

function varint(n: number): number[] {
  const out: number[] = [];
  let big = n;
  do {
    let b = big & 0x7f;
    big = Math.floor(big / 128);
    if (big > 0) b |= 0x80;
    out.push(b);
  } while (big > 0);
  return out;
}
const tag = (f: number, w: number) => varint((f << 3) | w);
const vField = (f: number, n: number) => [...tag(f, 0), ...varint(n)];
const lField = (f: number, b: number[]) => [...tag(f, 2), ...varint(b.length), ...b];
const sField = (f: number, s: string) => lField(f, [...Buffer.from(s, 'utf-8')]);

interface ProtoToolCallSpec {
  id?: string;
  name?: string;
  argsJson?: string;
}

const chatToolCallBytes = (tc: ProtoToolCallSpec) => [
  ...(tc.id ? sField(1, tc.id) : []),
  ...(tc.name ? sField(2, tc.name) : []),
  ...(tc.argsJson ? sField(3, tc.argsJson) : []),
];

function stepBlob(options: {
  type: number;
  oneof: number;
  status?: number;
  plannerToolCalls?: ProtoToolCallSpec[];
}): Buffer {
  const payloadBytes = options.oneof === 20 && options.plannerToolCalls?.length
    ? options.plannerToolCalls.flatMap(tc => lField(7, chatToolCallBytes(tc)))
    : vField(1, 1);
  return Buffer.from([
    ...vField(1, options.type),
    ...vField(4, options.status ?? 3),
    ...lField(5, vField(1, 1)),
    ...lField(options.oneof, payloadBytes),
  ]);
}

function metaBlob(secs: number, toolCall?: ProtoToolCallSpec): Buffer {
  return Buffer.from([
    ...lField(1, vField(1, secs)),
    ...(toolCall ? lField(4, chatToolCallBytes(toolCall)) : []),
  ]);
}

function writeConversationDb(
  dbPath: string,
  steps: Array<{
    idx: number;
    type: number;
    oneof: number;
    status?: number;
    tsSecs: number;
    plannerToolCalls?: ProtoToolCallSpec[];
    stepToolCall?: ProtoToolCallSpec;
  }>,
): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.exec('CREATE TABLE IF NOT EXISTS steps(idx INTEGER, step_type INTEGER, status INTEGER, step_payload BLOB, metadata BLOB);');
  db.exec('CREATE TABLE IF NOT EXISTS gen_metadata(idx INTEGER, data BLOB);');
  assert.equal(fs.realpathSync(db.name), fs.realpathSync(dbPath));
  db.exec('DELETE FROM steps; DELETE FROM gen_metadata;');
  const insStep = db.prepare('INSERT INTO steps(idx, step_type, status, step_payload, metadata) VALUES (?, ?, ?, ?, ?)');
  for (const s of steps) {
    insStep.run(
      s.idx,
      s.type,
      s.status ?? 3,
      stepBlob({ type: s.type, oneof: s.oneof, status: s.status, plannerToolCalls: s.plannerToolCalls }),
      metaBlob(s.tsSecs, s.stepToolCall),
    );
  }
  db.close();
}

function writeSummaryDb(
  home: string,
  rows: Array<{
    conversation_id: string;
    title?: string;
    preview?: string;
    workspace_uris?: string;
    parent_conversation_id?: string;
    nesting_depth?: number;
    agent_name?: string;
  }>,
): void {
  const summaryPath = path.join(home, 'conversation_summaries.db');
  fs.mkdirSync(path.dirname(summaryPath), { recursive: true });
  const db = new Database(summaryPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      preview TEXT NOT NULL DEFAULT '',
      workspace_uris TEXT NOT NULL DEFAULT '[]',
      parent_conversation_id TEXT NOT NULL DEFAULT '',
      nesting_depth INTEGER NOT NULL DEFAULT 0,
      agent_name TEXT NOT NULL DEFAULT ''
    );
  `);
  assert.equal(fs.realpathSync(db.name), fs.realpathSync(summaryPath));
  db.exec('DELETE FROM conversation_summaries;');
  const ins = db.prepare(`
    INSERT INTO conversation_summaries (
      conversation_id, title, preview, workspace_uris,
      parent_conversation_id, nesting_depth, agent_name
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  for (const r of rows) {
    ins.run(
      r.conversation_id,
      r.title ?? '',
      r.preview ?? '',
      r.workspace_uris ?? '[]',
      r.parent_conversation_id ?? '',
      r.nesting_depth ?? 0,
      r.agent_name ?? '',
    );
  }
  db.close();
}

function writeTranscript(
  home: string,
  sessionId: string,
  entries: Array<Record<string, unknown>>,
): string {
  const filePath = path.join(home, 'brain', sessionId, '.system_generated', 'logs', 'transcript_full.jsonl');
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n', 'utf-8');
  return filePath;
}

let tempDir = '';
let dbPath = '';
let getDb: typeof getDbFn;
let closeDb: typeof closeDbFn;
let resolveItemRows: typeof resolveItemRowsFn;
let parseAntigravitySessions: typeof parseAgrFn;
let parseAntigravityTranscript: typeof parseTranscriptFn;
let syncAntigravityLiveSession: typeof syncAgrLiveFn;
let insertParsedSession: typeof insertParsedFn;
let isInjectedContextText: typeof isInjectedFn;
let isAntigravityShellTool: typeof isShellToolFn;
let extractAntigravitySkillNamesFromToolCall: typeof extractSkillNamesFn;
let fingerprintAntigravitySkillCall: typeof fingerprintSkillFn;

before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-agr-pairing-'));
  dbPath = path.join(tempDir, 'monitor.db');
  process.env.AGENTMONITOR_DB_PATH = dbPath;
  process.env.AGENTMONITOR_TIMEZONE = 'UTC';

  const dbModule = await import('../src/db/connection.js');
  getDb = dbModule.getDb;
  closeDb = dbModule.closeDb;
  const { initSchema } = await import('../src/db/schema.js');
  initSchema();

  ({ resolveItemRows } = await import('../src/db/item-references.js'));
  ({ parseAntigravitySessions } = await import('../src/parser/antigravity-sessions.js'));
  ({ parseAntigravityTranscript } = await import('../src/parser/antigravity-transcript.js'));
  ({ syncAntigravityLiveSession } = await import('../src/live/antigravity-adapter.js'));
  ({ insertParsedSession } = await import('../src/parser/claude-code.js'));
  ({ isInjectedContextText } = await import('../src/parser/session-title.js'));
  ({
    isAntigravityShellTool,
    extractAntigravitySkillNamesFromToolCall,
    fingerprintAntigravitySkillCall,
  } = await import('../src/skills/invocation-detection.js'));
});

after(() => {
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('Antigravity Wave 1 Task 1.1: compacted pairing, classification, SQLite fallback, and adapter', () => {
  test('pairs compacted PLANNER_RESPONSE synthetic calls against SQLite stepToolCall by normalized args, unique name, and single pending fallback while keeping tool_use_id consistent', () => {
    const home = path.join(tempDir, 'compacted-pairing');
    const sessionId = 'c0c0c0c0-1111-2222-3333-444444444444';
    const childId = 'c1c1c1c1-1111-2222-3333-444444444444';
    const convDbPath = path.join(home, 'conversations', `${sessionId}.db`);
    const t0 = Date.parse('2026-12-01T10:00:00Z') / 1000;
    const skillPath = '/Users/example/.gemini/config/skills/diagnose/SKILL.md';

    writeConversationDb(convDbPath, [
      { idx: 0, type: 14, oneof: 19, tsSecs: t0 },
      { idx: 1, type: 15, oneof: 20, tsSecs: t0 + 1 },
      {
        idx: 2,
        type: 132,
        oneof: 140,
        tsSecs: t0 + 2,
        stepToolCall: {
          id: 'call_compacted_b',
          name: 'read_file',
          argsJson: JSON.stringify({ EndLine: 20, Path: '/Users/example/b.ts', StartLine: 1 }),
        },
      },
      {
        idx: 3,
        type: 132,
        oneof: 140,
        tsSecs: t0 + 3,
        stepToolCall: {
          id: 'call_compacted_a',
          name: 'read_file',
          argsJson: JSON.stringify({ Path: skillPath }),
        },
      },
      {
        idx: 4,
        type: 132,
        oneof: 140,
        tsSecs: t0 + 4,
        stepToolCall: {
          id: 'call_compacted_sub',
          name: 'invoke_subagent',
        },
      },
      { idx: 5, type: 15, oneof: 20, tsSecs: t0 + 5 },
      {
        idx: 6,
        type: 132,
        oneof: 140,
        tsSecs: t0 + 6,
        stepToolCall: {
          id: 'call_only_id',
        },
      },
      { idx: 7, type: 15, oneof: 20, tsSecs: t0 + 7 },
      {
        idx: 8,
        type: 132,
        oneof: 140,
        tsSecs: t0 + 8,
        stepToolCall: {
          id: 'call_wrong_name',
          name: 'edit_file',
        },
      },
    ]);

    writeTranscript(home, sessionId, [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-01T10:00:00Z', content: '<USER_REQUEST>\nCompacted pairing test\n</USER_REQUEST>' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-01T10:00:01Z',
        tool_calls: [
          { name: 'read_file', args: { Path: JSON.stringify(skillPath) } },
          { name: 'read_file', args: { Path: '"/Users/example/b.ts"', StartLine: '1', EndLine: '20' } },
          { name: 'invoke_subagent', args: { Role: '"Researcher"', TypeName: '"research"', Prompt: '"Check"' } },
        ],
      },
      { step_index: 2, type: 'GENERIC', status: 'DONE', created_at: '2026-12-01T10:00:02Z', content: 'contents of b.ts' },
      { step_index: 3, type: 'GENERIC', status: 'DONE', created_at: '2026-12-01T10:00:03Z', content: 'skill contents' },
      {
        step_index: 4,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-01T10:00:04Z',
        content: `Created the following subagent:\n{"conversationId":"${childId}"}`,
      },
      {
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-01T10:00:05Z',
        tool_calls: [{ name: 'grep_search', args: { Query: '"needle"' } }],
      },
      { step_index: 6, type: 'GENERIC', status: 'DONE', created_at: '2026-12-01T10:00:06Z', content: 'found needle' },
      {
        step_index: 7,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-01T10:00:07Z',
        tool_calls: [{ name: 'read_file', args: { Path: '"/Users/example/c.ts"' } }],
      },
      { step_index: 8, type: 'GENERIC', status: 'DONE', created_at: '2026-12-01T10:00:08Z', content: 'unrelated edit result' },
    ]);

    const parsed = parseAntigravitySessions(convDbPath);
    assert.equal(parsed.toolCalls.length, 5);

    const planner1Blocks = JSON.parse(parsed.messages[1].content) as Array<Record<string, unknown>>;
    const idSkill = planner1Blocks[0].id;
    const idB = planner1Blocks[1].id;
    const idSub = planner1Blocks[2].id;
    assert.equal(idSkill, parsed.toolCalls[0].tool_use_id);
    assert.equal(idB, parsed.toolCalls[1].tool_use_id);
    assert.equal(idSub, parsed.toolCalls[2].tool_use_id);

    const resultB = JSON.parse(parsed.messages[2].content)[0] as Record<string, unknown>;
    assert.equal(resultB.tool_use_id, idB, 'out-of-order read_file matches by normalized args and keeps synthetic id');

    const resultSkill = JSON.parse(parsed.messages[3].content)[0] as Record<string, unknown>;
    assert.equal(resultSkill.tool_use_id, idSkill, 'skill read_file matches by normalized args');

    const resultSub = JSON.parse(parsed.messages[4].content)[0] as Record<string, unknown>;
    assert.equal(resultSub.tool_use_id, idSub, 'invoke_subagent matches by unique name among synthetic calls');
    assert.equal(parsed.toolCalls[2].subagent_session_id, childId, 'compacted invoke_subagent still links child session');

    assert.ok(
      parsed.skillContext.observations.some(obs => obs.kind === 'consultation' && obs.skillName === 'diagnose'),
      'compacted skill read still emits skill consultation',
    );

    const resultGrep = JSON.parse(parsed.messages[6].content)[0] as Record<string, unknown>;
    assert.equal(resultGrep.tool_use_id, parsed.toolCalls[3].tool_use_id, 'id-only sqliteStepCall falls back to single synthetic GENERIC call');

    const resultWrongName = JSON.parse(parsed.messages[8].content)[0] as Record<string, unknown>;
    assert.equal(resultWrongName.tool_use_id, undefined, 'mismatched sqliteStepCall.name must not mispair onto single pending call');
  });

  test('matches late async native-ID results across subsequent PLANNER_RESPONSE turns without mispairing stale synthetic calls', () => {
    const home = path.join(tempDir, 'async-native-pending');
    const sessionId = 'a5a5a5a5-1111-2222-3333-555555555555';
    const childId = 'a6a6a6a6-1111-2222-3333-666666666666';
    const transcriptPath = writeTranscript(home, sessionId, [
      {
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-01T11:00:00Z',
        tool_calls: [
          { id: 'call_async_1', name: 'invoke_subagent', args: { Role: '"Async Worker"', TypeName: '"self"' } },
          { name: 'read_file', args: { Path: '"/tmp/stale.ts"' } },
        ],
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-01T11:00:01Z',
        content: 'Continuing while subagent runs.',
      },
      {
        step_index: 2,
        type: 'GENERIC',
        call_id: 'call_async_1',
        status: 'RUNNING',
        created_at: '2026-12-01T11:00:02Z',
        content: 'Subagent launching...',
      },
      {
        step_index: 3,
        type: 'GENERIC',
        call_id: 'call_async_1',
        status: 'DONE',
        created_at: '2026-12-01T11:00:03Z',
        content: `Created the following subagent:\n{"conversationId":"${childId}"}`,
      },
      {
        step_index: 4,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-01T11:00:04Z',
        content: 'Unidentified output after cleared turn',
      },
    ]);

    const parsed = parseAntigravityTranscript(transcriptPath, sessionId);
    assert.ok(parsed);
    const runningResult = JSON.parse(parsed.messages[2].content)[0] as Record<string, unknown>;
    assert.equal(runningResult.tool_use_id, 'call_async_1', 'late RUNNING result keeps native call_id across PLANNER_RESPONSE');
    assert.equal(runningResult.outcome, 'unrecorded');

    const doneResult = JSON.parse(parsed.messages[3].content)[0] as Record<string, unknown>;
    assert.equal(doneResult.tool_use_id, 'call_async_1', 'late DONE result matches native call_id after peeked RUNNING');
    assert.equal(parsed.toolCalls[0].subagent_session_id, childId, 'late DONE result links subagent');

    const strayResult = JSON.parse(parsed.messages[4].content)[0] as Record<string, unknown>;
    assert.equal(strayResult.tool_use_id, undefined, 'cleared synthetic call must not mispair across turns');
  });

  test('projects ERROR_MESSAGE as status_change (error) instead of instructions, survives prompt redaction, and resolves cleanly under Wave C item-resolver-v1', () => {
    const home = path.join(tempDir, 'error-message');
    const sessionId = 'e1e1e1e1-1111-2222-3333-777777777777';
    const convDbPath = path.join(home, 'conversations', `${sessionId}.db`);
    const t0 = Date.parse('2026-12-01T12:00:00Z') / 1000;
    const longErrorText = 'Provider rate limit exceeded while streaming response: retry after 30 seconds (request-id: req-1234567890-abcdef)';

    writeConversationDb(convDbPath, [
      { idx: 0, type: 14, oneof: 19, tsSecs: t0 },
      { idx: 1, type: 20, oneof: 24, status: 7, tsSecs: t0 + 1 },
    ]);
    writeTranscript(home, sessionId, [
      {
        step_index: 0,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-01T12:00:00Z',
        content: '<SYSTEM_MESSAGE>\nPrivate workspace instructions\n</SYSTEM_MESSAGE>',
      },
      {
        step_index: 1,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-01T12:00:01Z',
        content: '<USER_REQUEST>\nSecret user prompt\n</USER_REQUEST>',
      },
      {
        step_index: 2,
        type: 'ERROR_MESSAGE',
        status: 'ERROR',
        created_at: '2026-12-01T12:00:02Z',
        error: longErrorText,
      },
    ]);

    const parsed = parseAntigravitySessions(convDbPath);
    const errorMsg = parsed.messages[2];
    assert.equal(errorMsg.role, 'error');
    assert.deepEqual(JSON.parse(errorMsg.content), [{ type: 'text', text: longErrorText }]);

    const db = getDb();
    insertParsedSession(db, parsed, convDbPath, 500, 'hash-err-1');
    syncAntigravityLiveSession(db, parsed, {
      privacyPolicy: {
        capturePrompts: false,
        captureReasoning: false,
        captureToolArguments: false,
        diffPayloadMaxBytes: 1024,
      },
    });

    const rawItems = db.prepare(`
      SELECT id, session_id, kind, status, payload_json,
             ref_message_id, ref_block_index, ref_resolver, ref_payload_sha256, ref_payload_bytes
      FROM session_items
      WHERE session_id = ?
      ORDER BY id
    `).all(sessionId) as Array<{
      id: number;
      session_id: string;
      kind: string;
      status: string | null;
      payload_json: string;
      ref_message_id: number | null;
      ref_block_index: number | null;
      ref_resolver: number | null;
      ref_payload_sha256: string | null;
      ref_payload_bytes: number | null;
    }>;

    assert.equal(rawItems.length, 3);
    assert.equal(rawItems[0].kind, 'instructions');
    assert.equal(JSON.parse(rawItems[0].payload_json).redacted, true, 'SYSTEM_MESSAGE stays redacted as instructions');
    assert.equal(rawItems[1].kind, 'user_message');
    assert.equal(JSON.parse(rawItems[1].payload_json).redacted, true, 'USER_INPUT stays redacted');

    assert.equal(rawItems[2].kind, 'status_change', 'ERROR_MESSAGE projects as status_change, not instructions');
    assert.equal(rawItems[2].status, 'error');
    assert.notEqual(rawItems[2].ref_message_id, null, 'long ERROR_MESSAGE converts cleanly into a Wave C reference row');
    assert.equal(rawItems[2].ref_resolver, 1);

    const resolved = resolveItemRows(db, rawItems);
    const resolvedErrorPayload = JSON.parse(resolved[2].payload_json) as Record<string, unknown>;
    assert.equal(resolvedErrorPayload.unavailable, undefined, 'item-resolver-v1 resolves ERROR_MESSAGE without mismatch');
    assert.equal(resolvedErrorPayload.redacted, undefined, 'ERROR_MESSAGE stays visible when prompt capture is off');
    assert.equal(resolvedErrorPayload.text, longErrorText);
  });

  test('explicitly projects non-tool JSONL step types without falling through into tool_result', () => {
    const home = path.join(tempDir, 'non-tool-steps');
    const sessionId = 'f1f1f1f1-1111-2222-3333-888888888888';
    const transcriptPath = writeTranscript(home, sessionId, [
      { step_index: 0, type: 'DIRECTORY_RULES', status: 'DONE', created_at: '2026-12-01T13:00:00Z', content: 'Follow repo rules.' },
      { step_index: 1, type: 'PLAN_INPUT', status: 'DONE', created_at: '2026-12-01T13:00:01Z', content: '<USER_REQUEST>\nApprove the plan\n</USER_REQUEST>' },
      { step_index: 2, type: 'TASK_BOUNDARY', status: 'DONE', created_at: '2026-12-01T13:00:02Z', content: 'Entering execution phase.' },
      { step_index: 3, type: 'ASK_QUESTION', status: 'DONE', created_at: '2026-12-01T13:00:03Z', content: 'Selected Option A' },
      { step_index: 4, type: 'NOTIFY_USER', status: 'DONE', created_at: '2026-12-01T13:00:04Z', content: 'All checks passed.' },
      { step_index: 5, type: 'SUGGESTED_RESPONSES', status: 'DONE', created_at: '2026-12-01T13:00:05Z', content: '["Ship it", "Run again"]' },
    ]);

    const parsed = parseAntigravityTranscript(transcriptPath, sessionId);
    assert.ok(parsed);
    assert.equal(parsed.userMessageCount, 2, 'PLAN_INPUT and ASK_QUESTION count as user messages');
    assert.equal(parsed.firstUserMessage, 'Approve the plan');
    assert.deepEqual(
      parsed.messages.map(m => ({ role: m.role, blocks: JSON.parse(m.content) })),
      [
        { role: 'system', blocks: [{ type: 'text', text: 'Follow repo rules.' }] },
        { role: 'user', blocks: [{ type: 'text', text: 'Approve the plan' }] },
        { role: 'assistant', blocks: [{ type: 'text', text: 'Entering execution phase.' }] },
        { role: 'user', blocks: [{ type: 'text', text: 'Selected Option A' }] },
        { role: 'assistant', blocks: [{ type: 'text', text: 'All checks passed.' }] },
      ],
    );
  });

  test('marks non-zero exits on command_status and send_command_input as errors without broadening shell skill-read detection', async () => {
    const mod = await import('../src/skills/invocation-detection.js') as Record<string, unknown>;
    assert.equal(typeof mod.isAntigravityShellExitTool, 'function', 'exports dedicated isAntigravityShellExitTool helper');
    const isExitTool = mod.isAntigravityShellExitTool as (name: string) => boolean;

    for (const tool of ['run_command', 'shell_exec', 'command_status', 'send_command_input']) {
      assert.equal(isExitTool(tool), true, `isAntigravityShellExitTool(${tool})`);
    }
    assert.equal(isExitTool('read_file'), false);

    assert.equal(isAntigravityShellTool('command_status'), false, 'ANTIGRAVITY_SHELL_TOOLS stays focused on shell execution tools');
    assert.equal(isAntigravityShellTool('send_command_input'), false);
    assert.deepEqual(
      extractAntigravitySkillNamesFromToolCall('command_status', JSON.stringify({ CommandLine: 'cat /Users/example/.gemini/config/skills/diagnose/SKILL.md' })),
      [],
    );
    assert.equal(
      fingerprintAntigravitySkillCall('send_command_input', JSON.stringify({ CommandLine: 'cat /Users/example/.gemini/config/skills/diagnose/SKILL.md' })),
      null,
    );

    const home = path.join(tempDir, 'bg-shell-exit');
    const sessionId = 'b1b1b1b1-1111-2222-3333-999999999999';
    const transcriptPath = writeTranscript(home, sessionId, [
      {
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-01T14:00:00Z',
        tool_calls: [
          { id: 'cs_fail', name: 'command_status', args: { CommandId: '"cmd-1"' } },
          { id: 'sci_fail', name: 'send_command_input', args: { CommandId: '"cmd-2"', Input: '"y\\n"' } },
          { id: 'cs_ok', name: 'command_status', args: { CommandId: '"cmd-3"' } },
        ],
      },
      { step_index: 1, type: 'GENERIC', call_id: 'cs_fail', status: 'DONE', created_at: '2026-12-01T14:00:01Z', content: 'Command exited with code 1.\nTests failed.' },
      { step_index: 2, type: 'GENERIC', call_id: 'sci_fail', status: 'DONE', created_at: '2026-12-01T14:00:02Z', content: 'Command exited with code 2.\nAborted.' },
      { step_index: 3, type: 'GENERIC', call_id: 'cs_ok', status: 'DONE', created_at: '2026-12-01T14:00:03Z', content: 'Command exited with code 0.\nAll green.' },
    ]);

    const parsed = parseAntigravityTranscript(transcriptPath, sessionId);
    assert.ok(parsed);
    assert.equal(JSON.parse(parsed.messages[1].content)[0].is_error, true, 'command_status non-zero exit marked is_error');
    assert.equal(JSON.parse(parsed.messages[2].content)[0].is_error, true, 'send_command_input non-zero exit marked is_error');
    assert.equal(JSON.parse(parsed.messages[3].content)[0].is_error, false, 'command_status exit 0 stays non-error');
  });

  test('SQLite-only fallback emits tool_use + tool_result for file_change and git_commit, honors step.toolCall on typed steps, and keeps shell DONE unrecorded', () => {
    const home = path.join(tempDir, 'sqlite-fallback');
    const sessionId = 'd1d1d1d1-1111-2222-3333-aaaaaaaaaaaa';
    const convDbPath = path.join(home, 'conversations', `${sessionId}.db`);
    const t0 = Date.parse('2026-12-01T15:00:00Z') / 1000;

    writeConversationDb(convDbPath, [
      { idx: 0, type: 14, oneof: 19, status: 3, tsSecs: t0 },
      {
        idx: 1,
        type: 19,
        oneof: 23,
        status: 3,
        tsSecs: t0 + 1,
        stepToolCall: { id: 'call_write_1', name: 'write_to_file', argsJson: JSON.stringify({ Path: '/tmp/a.ts' }) },
      },
      {
        idx: 2,
        type: 11,
        oneof: 11,
        status: 3,
        tsSecs: t0 + 2,
        stepToolCall: { id: 'call_commit_1', name: 'git_commit', argsJson: JSON.stringify({ Message: 'feat: test' }) },
      },
      {
        idx: 3,
        type: 28,
        oneof: 28,
        status: 3,
        tsSecs: t0 + 3,
        stepToolCall: { id: 'call_cmd_done', name: 'run_command', argsJson: JSON.stringify({ CommandLine: 'pnpm test' }) },
      },
      {
        idx: 4,
        type: 28,
        oneof: 28,
        status: 7,
        tsSecs: t0 + 4,
        stepToolCall: { id: 'call_cmd_err', name: 'run_command', argsJson: JSON.stringify({ CommandLine: 'bad-cmd' }) },
      },
      { idx: 5, type: 20, oneof: 24, status: 7, tsSecs: t0 + 5 },
    ]);

    const parsed = parseAntigravitySessions(convDbPath);
    assert.equal(parsed.metadata.fidelity, 'summary');
    assert.equal(parsed.toolCalls.length, 4, 'write_to_file, git_commit, and both run_command emit toolCalls');
    assert.deepEqual(
      parsed.toolCalls.map(tc => ({ name: tc.tool_name, id: tc.tool_use_id, input: tc.input_json })),
      [
        { name: 'write_to_file', id: 'call_write_1', input: JSON.stringify({ Path: '/tmp/a.ts' }) },
        { name: 'git_commit', id: 'call_commit_1', input: JSON.stringify({ Message: 'feat: test' }) },
        { name: 'run_command', id: 'call_cmd_done', input: JSON.stringify({ CommandLine: 'pnpm test' }) },
        { name: 'run_command', id: 'call_cmd_err', input: JSON.stringify({ CommandLine: 'bad-cmd' }) },
      ],
    );

    const writeBlocks = JSON.parse(parsed.messages[1].content) as Array<Record<string, unknown>>;
    assert.equal(writeBlocks[0].type, 'tool_use');
    assert.equal(writeBlocks[0].id, 'call_write_1');
    assert.equal(writeBlocks[1].type, 'tool_result');
    assert.equal(writeBlocks[1].tool_use_id, 'call_write_1');
    assert.equal(writeBlocks[1].is_error, false);

    const commitBlocks = JSON.parse(parsed.messages[2].content) as Array<Record<string, unknown>>;
    assert.equal(commitBlocks[0].type, 'tool_use');
    assert.equal(commitBlocks[0].name, 'git_commit');
    assert.equal(commitBlocks[1].type, 'tool_result');
    assert.equal(commitBlocks[1].is_error, false);

    const cmdDoneBlocks = JSON.parse(parsed.messages[3].content) as Array<Record<string, unknown>>;
    assert.equal(cmdDoneBlocks[1].type, 'tool_result');
    assert.equal(cmdDoneBlocks[1].outcome, 'unrecorded', 'shell DONE without transcript stays outcome: unrecorded');

    const cmdErrBlocks = JSON.parse(parsed.messages[4].content) as Array<Record<string, unknown>>;
    assert.equal(cmdErrBlocks[1].type, 'tool_result');
    assert.equal(cmdErrBlocks[1].is_error, true, 'step status ERROR emits is_error: true');

    assert.equal(parsed.messages[5].role, 'error');
  });

  test('trailing SQLite generic result steps do not duplicate tool_use already emitted by transcript PLANNER_RESPONSE', () => {
    const home = path.join(tempDir, 'trailing-generic');
    const sessionId = 'd2d2d2d2-1111-2222-3333-bbbbbbbbbbbb';
    const convDbPath = path.join(home, 'conversations', `${sessionId}.db`);
    const t0 = Date.parse('2026-12-01T16:00:00Z') / 1000;

    writeConversationDb(convDbPath, [
      { idx: 0, type: 14, oneof: 19, tsSecs: t0 },
      { idx: 1, type: 15, oneof: 20, tsSecs: t0 + 1 },
      {
        idx: 2,
        type: 132,
        oneof: 140,
        status: 3,
        tsSecs: t0 + 2,
        stepToolCall: { id: 'call_trail_read', name: 'read_file', argsJson: JSON.stringify({ Path: '/tmp/a.ts' }) },
      },
      { idx: 3, type: 15, oneof: 20, tsSecs: t0 + 3 },
      {
        idx: 4,
        type: 132,
        oneof: 140,
        status: 3,
        tsSecs: t0 + 4,
        stepToolCall: { id: 'call_trail_edit', name: 'edit_file', argsJson: JSON.stringify({ Path: '/tmp/a.ts' }) },
      },
    ]);
    writeTranscript(home, sessionId, [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-01T16:00:00Z', content: '<USER_REQUEST>\nRead then edit\n</USER_REQUEST>' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-01T16:00:01Z',
        tool_calls: [{ name: 'read_file', args: { Path: '"/tmp/a.ts"' } }],
      },
    ]);

    const parsed = parseAntigravitySessions(convDbPath);
    assert.deepEqual(
      parsed.toolCalls.map(tc => tc.tool_name),
      ['read_file', 'edit_file'],
      'trailing generic result for transcript call does not duplicate read_file, while post-trailing-planner call still records edit_file',
    );
    const trailingResultMsg = parsed.messages[2];
    assert.equal(trailingResultMsg.role, 'user');
    const trailingResultBlocks = JSON.parse(trailingResultMsg.content) as Array<Record<string, unknown>>;
    assert.equal(trailingResultBlocks.length, 1);
    assert.equal(trailingResultBlocks[0].type, 'tool_result');
    assert.equal(trailingResultBlocks[0].tool_use_id, parsed.toolCalls[0].tool_use_id);
    assert.equal(trailingResultBlocks[0].is_error, false);
  });

  test('wires summary.agentName into metadata.agent_handle / fallback title and strips Antigravity XML tags from summary previews', () => {
    assert.equal(isInjectedContextText('<ADDITIONAL_METADATA>time=now</ADDITIONAL_METADATA>'), true);
    assert.equal(isInjectedContextText('<SYSTEM_MESSAGE>wakeup</SYSTEM_MESSAGE>'), true);

    const home = path.join(tempDir, 'summary-xml-agent');
    const xmlPreviewId = 'e2e2e2e2-1111-2222-3333-cccccccccccc';
    const sysPreviewId = 'e3e3e3e3-1111-2222-3333-dddddddddddd';
    const sqliteXmlId = 'e4e4e4e4-1111-2222-3333-eeeeeeeeeeee';
    const t0 = Date.parse('2026-12-01T17:00:00Z') / 1000;

    for (const id of [xmlPreviewId, sysPreviewId, sqliteXmlId]) {
      writeConversationDb(path.join(home, 'conversations', `${id}.db`), [
        { idx: 0, type: 14, oneof: 19, tsSecs: t0 },
      ]);
    }
    writeTranscript(home, xmlPreviewId, [
      {
        step_index: 0,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-01T17:00:00Z',
        content: '<USER_REQUEST>\nClean transcript prompt title\n</USER_REQUEST>',
      },
    ]);
    writeTranscript(home, sysPreviewId, [
      {
        step_index: 0,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-01T17:00:00Z',
        content: '<SYSTEM_MESSAGE>\nWakeup notice\n</SYSTEM_MESSAGE>',
      },
    ]);

    writeSummaryDb(home, [
      {
        conversation_id: xmlPreviewId,
        title: '',
        preview: '<USER_REQUEST>\nRaw XML preview\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal_time=now\n</ADDITIONAL_METADATA>',
        workspace_uris: JSON.stringify(['file:///Users/example/Dev/agentmonitor']),
      },
      {
        conversation_id: sysPreviewId,
        title: '',
        preview: 'The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] Wakeup notice',
        agent_name: 'codebase-researcher',
        parent_conversation_id: xmlPreviewId,
        nesting_depth: 1,
        workspace_uris: JSON.stringify(['file:///Users/example/Dev/agentmonitor']),
      },
      {
        conversation_id: sqliteXmlId,
        title: '',
        preview: '<USER_REQUEST>\nSQLite only prompt\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal_time=now\n</ADDITIONAL_METADATA>',
        workspace_uris: JSON.stringify(['file:///Users/example/Dev/agentmonitor']),
      },
    ]);

    const parsedXml = parseAntigravitySessions(path.join(home, 'conversations', `${xmlPreviewId}.db`));
    assert.equal(parsedXml.metadata.first_message, 'Clean transcript prompt title', 'raw XML preview does not override clean transcript prompt');

    const parsedSys = parseAntigravitySessions(path.join(home, 'conversations', `${sysPreviewId}.db`));
    assert.equal(parsedSys.metadata.agent_handle, 'codebase-researcher');
    assert.equal(parsedSys.metadata.first_message, 'codebase-researcher', 'SYSTEM_MESSAGE preview is stripped and falls back to summary.agentName');
    assert.equal(parsedSys.metadata.title, null, 'title stays null so parent invoke_subagent Role can populate it');

    const db = getDb();
    insertParsedSession(db, parsedSys, path.join(home, 'conversations', `${sysPreviewId}.db`), 100, 'hash-sys-agent');
    const storedChild = db.prepare('SELECT agent_handle, parent_session_id, relationship_type FROM browsing_sessions WHERE id = ?')
      .get(sysPreviewId) as { agent_handle: string | null; parent_session_id: string | null; relationship_type: string | null } | undefined;
    assert.equal(storedChild?.agent_handle, 'codebase-researcher');
    assert.equal(storedChild?.parent_session_id, xmlPreviewId);
    assert.equal(storedChild?.relationship_type, 'subagent');

    const parsedSqlite = parseAntigravitySessions(path.join(home, 'conversations', `${sqliteXmlId}.db`));
    assert.equal(parsedSqlite.metadata.first_message, 'SQLite only prompt', 'SQLite-only fallback strips XML wrapper from preview');
  });

  test('syncAntigravityLiveSession resets projected stream when foreign turns or orphan items exist', () => {
    const db = getDb();
    const sessionId = 'f2f2f2f2-1111-2222-3333-ffffffffffff';
    const home = path.join(tempDir, 'foreign-stream');
    const convDbPath = path.join(home, 'conversations', `${sessionId}.db`);
    const t0 = Date.parse('2026-12-01T18:00:00Z') / 1000;
    writeConversationDb(convDbPath, [{ idx: 0, type: 14, oneof: 19, tsSecs: t0 }]);
    writeTranscript(home, sessionId, [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-01T18:00:00Z', content: '<USER_REQUEST>\nHello live stream\n</USER_REQUEST>' },
    ]);

    const parsed = parseAntigravitySessions(convDbPath);
    insertParsedSession(db, parsed, convDbPath, 200, 'hash-foreign-1');

    db.prepare(`
      INSERT INTO session_turns (session_id, agent_type, source_turn_id, status, title, started_at, ended_at)
      VALUES (?, 'antigravity', 'foreign-turn:0', 'completed', 'Foreign turn', '2026-12-01T18:00:00Z', '2026-12-01T18:00:00Z')
    `).run(sessionId);

    const syncResult = syncAntigravityLiveSession(db, parsed);
    assert.equal(syncResult.reset, true, 'foreign source_turn_id triggers live stream reset');

    const turnSources = (db.prepare('SELECT source_turn_id FROM session_turns WHERE session_id = ?').all(sessionId) as Array<{ source_turn_id: string }>)
      .map(r => r.source_turn_id);
    assert.deepEqual(turnSources, ['antigravity-message:0']);

    db.prepare(`
      INSERT INTO session_items (session_id, turn_id, ordinal, source_item_id, kind, status, payload_json, created_at)
      VALUES (?, NULL, 0, 'orphan:0', 'status_change', 'success', '{}', '2026-12-01T18:00:00Z')
    `).run(sessionId);

    const orphanReset = syncAntigravityLiveSession(db, parsed);
    assert.equal(orphanReset.reset, true, 'orphan session_item with NULL turn_id triggers live stream reset');
    const orphanCount = (db.prepare('SELECT COUNT(*) AS c FROM session_items WHERE session_id = ? AND turn_id IS NULL').get(sessionId) as { c: number }).c;
    assert.equal(orphanCount, 0);
  });
});
