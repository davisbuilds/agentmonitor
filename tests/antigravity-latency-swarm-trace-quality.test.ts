import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, beforeEach } from 'node:test';
import Database from 'better-sqlite3';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-agr-wave42-'));
const dbPath = path.join(tempDir, 'agentmonitor.db');
process.env.AGENTMONITOR_DB_PATH = dbPath;

const { initSchema } = await import('../src/db/schema.js');
const { closeDb, getDb } = await import('../src/db/connection.js');
const { decodeGeneratorMetadata } = await import('../src/import/antigravity/proto.js');
const { readAntigravityConversationSnapshot } = await import('../src/import/antigravity/snapshot.js');
const {
  antigravitySnapshotToEvents,
  ingestAntigravitySnapshot,
} = await import('../src/import/antigravity.js');
const { repairAntigravityImportUsage } = await import('../src/import/antigravity-usage-repair.js');
const { antigravityHarnessAdapter } = await import('../src/harnesses/antigravity.js');
const { SUBAGENT_SPAWN_TOOLS } = await import('../src/parser/subagent-spawn-tools.js');
const { parseAntigravityTranscript } = await import('../src/parser/antigravity-transcript.js');
const { parseAntigravitySessions } = await import('../src/parser/antigravity-sessions.js');
const { insertParsedSession } = await import('../src/parser/claude-code.js');
const { syncAntigravityLiveSession } = await import('../src/live/antigravity-adapter.js');
const { syncAntigravitySessionFileDetailed } = await import('../src/watcher/index.js');
const {
  SESSION_TRACE_SUMMARY_VERSION,
  bumpSessionTraceSummaryForEvent,
  deriveSessionTraceSummary,
  ensureSessionTraceSummaryBackfill,
  maintainSessionTraceSummary,
} = await import('../src/trace-quality/summary.js');
const { coverageForEvents } = await import('../src/trace-quality/projection.js');
const { readToolTiming } = await import('../src/monitor/tool-timing.js');
const { getLiveSession, listLiveSessions } = await import('../src/db/v2-queries.js');
const { getSessionSkillContext } = await import('../src/skills/session-skill-context.js');
const { upsertAntigravityStatuslineContext } = await import('../src/live/projector.js');

initSchema();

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
const buf = (a: number[]) => Buffer.from(a);

function durationBytes(seconds: number, nanos = 0): number[] {
  return [
    ...(seconds !== 0 ? vField(1, seconds) : []),
    ...(nanos !== 0 ? vField(2, nanos) : []),
  ];
}

function buildGenBlob(opts: {
  model: string;
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  createdAtSecs?: number;
  messageId?: string;
  ttft?: number[];
  streaming?: number[];
}): Buffer {
  const usageFields = [
    ...vField(2, opts.input),
    ...vField(3, opts.output),
    ...(opts.cacheWrite !== undefined ? vField(4, opts.cacheWrite) : []),
    ...(opts.cacheRead !== undefined ? vField(5, opts.cacheRead) : []),
    ...(opts.messageId ? sField(7, opts.messageId) : []),
  ];
  const chatStart = opts.createdAtSecs !== undefined
    ? lField(9, lField(4, vField(1, opts.createdAtSecs)))
    : [];
  const gm = [
    ...lField(4, usageFields),
    ...chatStart,
    ...(opts.ttft !== undefined ? lField(11, opts.ttft) : []),
    ...(opts.streaming !== undefined ? lField(12, opts.streaming) : []),
    ...sField(19, opts.model),
  ];
  return buf(lField(1, gm));
}

function buildToolCallBytes(call: { id?: string; name?: string; argumentsJson?: string }): number[] {
  return [
    ...(call.id ? sField(1, call.id) : []),
    ...(call.name ? sField(2, call.name) : []),
    ...(call.argumentsJson ? sField(3, call.argumentsJson) : []),
  ];
}

function buildStepMeta(secs: number, nanos = 0, toolCall?: { id?: string; name?: string; argumentsJson?: string }): Buffer {
  const ts = [...vField(1, secs), ...(nanos ? vField(2, nanos) : [])];
  return buf([
    ...lField(1, ts),
    ...(toolCall ? lField(4, buildToolCallBytes(toolCall)) : []),
  ]);
}

function buildStepPayload(
  stepType: number,
  oneofField: number,
  status = 3,
  inner: number[] = vField(1, 1),
): Buffer {
  return buf([...vField(1, stepType), ...vField(4, status), ...lField(5, vField(1, 1)), ...lField(oneofField, inner)]);
}

function buildPlannerPayload(opts: {
  messageId?: string;
  toolCalls?: Array<{ id?: string; name?: string; argumentsJson?: string }>;
  status?: number;
}): Buffer {
  const inner = [
    ...(opts.messageId ? sField(6, opts.messageId) : []),
    ...(opts.toolCalls ?? []).flatMap(tc => lField(7, buildToolCallBytes(tc))),
  ];
  return buildStepPayload(15, 20, opts.status ?? 3, inner.length > 0 ? inner : vField(1, 1));
}

function writeConversationDb(
  homeDir: string,
  sessionId: string,
  opts: {
    steps?: Array<{ idx: number; stepType: number; status?: number; payload: Buffer; metadata?: Buffer | null }>;
    gens?: Array<{ idx: number; blob: Buffer }>;
    transcriptLines?: unknown[];
    summary?: {
      title?: string | null;
      preview?: string | null;
      workspaceUris?: string[];
      parentId?: string | null;
      nestingDepth?: number | null;
      agentName?: string | null;
      status?: string | null;
      notFullyIdle?: number | null;
      killed?: number | null;
    };
  },
): string {
  const convDir = path.join(homeDir, 'conversations');
  fs.mkdirSync(convDir, { recursive: true });
  const convPath = path.join(convDir, `${sessionId}.db`);
  const db = new Database(convPath);
  db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB, metadata BLOB);');
  db.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB);');
  const insStep = db.prepare('INSERT INTO steps(idx, step_type, status, step_payload, metadata) VALUES (?, ?, ?, ?, ?)');
  for (const step of opts.steps ?? []) {
    insStep.run(step.idx, step.stepType, step.status ?? 3, step.payload, step.metadata ?? null);
  }
  const insGen = db.prepare('INSERT INTO gen_metadata(idx, data) VALUES (?, ?)');
  for (const gen of opts.gens ?? []) {
    insGen.run(gen.idx, gen.blob);
  }
  db.close();

  if (opts.transcriptLines) {
    const logsDir = path.join(homeDir, 'brain', sessionId, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(
      path.join(logsDir, 'transcript_full.jsonl'),
      opts.transcriptLines.map(line => JSON.stringify(line)).join('\n') + '\n',
      'utf8',
    );
  }

  if (opts.summary) {
    const summaryPath = path.join(homeDir, 'conversation_summaries.db');
    const sdb = new Database(summaryPath);
    sdb.exec(`
      CREATE TABLE IF NOT EXISTS conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        preview TEXT,
        workspace_uris TEXT,
        parent_conversation_id TEXT,
        nesting_depth INTEGER,
        agent_name TEXT,
        status TEXT,
        not_fully_idle INTEGER,
        killed INTEGER
      );
    `);
    sdb.prepare(`
      INSERT OR REPLACE INTO conversation_summaries (
        conversation_id, title, preview, workspace_uris, parent_conversation_id,
        nesting_depth, agent_name, status, not_fully_idle, killed
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      sessionId,
      opts.summary.title ?? null,
      opts.summary.preview ?? null,
      opts.summary.workspaceUris ? JSON.stringify(opts.summary.workspaceUris) : null,
      opts.summary.parentId ?? null,
      opts.summary.nestingDepth ?? null,
      opts.summary.agentName ?? null,
      opts.summary.status ?? null,
      opts.summary.notFullyIdle ?? null,
      opts.summary.killed ?? null,
    );
    sdb.close();
  }

  return convPath;
}

beforeEach(() => {
  const db = getDb();
  assert.equal(fs.realpathSync(db.name), fs.realpathSync(dbPath));
  db.exec(`
    DELETE FROM session_trace_summary;
    DELETE FROM session_items;
    DELETE FROM session_turns;
    DELETE FROM tool_calls;
    DELETE FROM messages;
    DELETE FROM browsing_sessions;
    DELETE FROM watched_files;
    DELETE FROM import_state;
    DELETE FROM events;
    DELETE FROM sessions;
    DELETE FROM agents;
  `);
});

after(() => {
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('decodeGeneratorMetadata decodes fields 11 and 12 (TTFT + streaming duration) and guards corrupt varints', () => {
  const blob = buildGenBlob({
    model: 'gemini-4-neon',
    input: 1000,
    output: 200,
    ttft: durationBytes(6, 20_400_000),
    streaming: durationBytes(0, 790_400_000),
  });
  const decoded = decodeGeneratorMetadata(blob);
  assert.equal(decoded.timeToFirstTokenMs, 6020);
  assert.equal(decoded.streamingDurationMs, 790);
  assert.equal(decoded.durationMs, 6811);

  const ttftOnly = decodeGeneratorMetadata(buildGenBlob({
    model: 'gemini-4-neon',
    input: 500,
    output: 100,
    ttft: durationBytes(2, 500_000_000),
  }));
  assert.equal(ttftOnly.timeToFirstTokenMs, 2500);
  assert.equal(ttftOnly.streamingDurationMs, undefined);
  assert.equal(ttftOnly.durationMs, 2500);

  const negativeVarint = [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01];
  const corruptBlob = buildGenBlob({
    model: 'gemini-4-neon',
    input: 1000,
    output: 200,
    ttft: [...tag(1, 0), ...negativeVarint],
    streaming: [0xff, 0xff],
  });
  const corrupt = decodeGeneratorMetadata(corruptBlob);
  assert.equal(corrupt.timeToFirstTokenMs, undefined);
  assert.equal(corrupt.streamingDurationMs, undefined);
  assert.equal(corrupt.durationMs, undefined);

  const zeroBlob = buildGenBlob({
    model: 'gemini-4-neon',
    input: 100,
    output: 10,
    ttft: [],
    streaming: [],
  });
  const zero = decodeGeneratorMetadata(zeroBlob);
  assert.equal(zero.timeToFirstTokenMs, 0);
  assert.equal(zero.streamingDurationMs, 0);
  assert.equal(zero.durationMs, 0);
});

test('Antigravity importParserVersion=2 backfills duration_ms and latency metadata and stays aligned with usage repair', () => {
  assert.equal(antigravityHarnessAdapter.importParserVersion, 2);

  const home = path.join(tempDir, 'latency-backfill');
  const sessionId = 'agr-lat-001';
  const t0 = Math.floor(Date.parse('2026-12-10T10:00:00Z') / 1000);
  const convPath = writeConversationDb(home, sessionId, {
    steps: [{ idx: 0, stepType: 14, payload: buildStepPayload(14, 19), metadata: buildStepMeta(t0) }],
    gens: [{
      idx: 0,
      blob: buildGenBlob({
        model: 'gemini-4-neon',
        input: 2000,
        output: 400,
        createdAtSecs: t0 + 1,
        messageId: 'lat-msg-1',
        ttft: durationBytes(3, 260_000_000),
        streaming: durationBytes(0, 740_000_000),
      }),
    }],
  });

  const snapshot = readAntigravityConversationSnapshot(convPath, { includeTranscript: false });
  const events = antigravitySnapshotToEvents(snapshot);
  const llm = events.find(e => e.event_type === 'llm_response')!;
  assert.equal(llm.duration_ms, 4000);
  assert.equal((llm.metadata as Record<string, unknown>).time_to_first_token_ms, 3260);
  assert.equal((llm.metadata as Record<string, unknown>).streaming_duration_ms, 740);

  const db = getDb();
  ingestAntigravitySnapshot(db, snapshot, { importStateHash: 'h-v1', parserVersion: 1 });
  db.prepare("UPDATE events SET duration_ms = NULL, metadata = json_remove(metadata, '$.time_to_first_token_ms', '$.streaming_duration_ms') WHERE session_id = ? AND event_type = 'llm_response'")
    .run(sessionId);
  db.prepare("UPDATE import_state SET parser_version = 1 WHERE file_path = ?").run(convPath);

  const importResults = antigravityHarnessAdapter.importAll(db, { antigravityDir: home });
  assert.equal(importResults.length, 1);
  assert.equal(importResults[0].skippedUnchanged, false);
  assert.equal(importResults[0].eventsRefreshed, 1);

  const row = db.prepare("SELECT duration_ms, metadata FROM events WHERE session_id = ? AND event_type = 'llm_response'")
    .get(sessionId) as { duration_ms: number | null; metadata: string };
  assert.equal(row.duration_ms, 4000);
  assert.equal(JSON.parse(row.metadata).time_to_first_token_ms, 3260);
  assert.equal(JSON.parse(row.metadata).streaming_duration_ms, 740);

  const state = db.prepare('SELECT parser_version FROM import_state WHERE file_path = ?')
    .get(convPath) as { parser_version: number };
  assert.equal(state.parser_version, 2);

  db.prepare("UPDATE events SET duration_ms = NULL WHERE session_id = ? AND event_type = 'llm_response'").run(sessionId);
  const repair = repairAntigravityImportUsage(db, { antigravityDir: home, apply: true });
  assert.equal(repair.rows_updated, 1);
  const afterRepair = db.prepare("SELECT duration_ms FROM events WHERE session_id = ? AND event_type = 'llm_response'")
    .get(sessionId) as { duration_ms: number | null };
  assert.equal(afterRepair.duration_ms, 4000);
});

test('conversation_summaries run-state drives Antigravity live_status (killed, not_fully_idle, status, fallback)', () => {
  const db = getDb();
  const home = path.join(tempDir, 'run-state');
  const nowSecs = Math.floor(Date.now() / 1000);
  const oldSecs = Math.floor(Date.parse('2026-10-01T10:00:00Z') / 1000);

  const cases = [
    { id: 'rs-killed', secs: nowSecs - 10, summary: { status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: 1, killed: 1 }, expected: 'ended' },
    { id: 'rs-not-idle', secs: oldSecs, summary: { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: 1, killed: 0 }, expected: 'live' },
    { id: 'rs-running', secs: oldSecs, summary: { status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: 0, killed: 0 }, expected: 'live' },
    { id: 'rs-idle', secs: nowSecs - 10, summary: { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: 0, killed: 0 }, expected: 'ended' },
    { id: 'rs-canceled', secs: nowSecs - 10, summary: { status: 'CASCADE_RUN_STATUS_CANCELING', notFullyIdle: 0, killed: 0 }, expected: 'ended' },
    { id: 'rs-fallback-recent', secs: nowSecs - 10, summary: { status: '', notFullyIdle: null, killed: null }, expected: 'live' },
    { id: 'rs-fallback-old', secs: oldSecs, summary: { status: null, notFullyIdle: null, killed: null }, expected: 'ended' },
  ];

  for (const tc of cases) {
    const convPath = writeConversationDb(home, tc.id, {
      steps: [{ idx: 0, stepType: 14, payload: buildStepPayload(14, 19), metadata: buildStepMeta(tc.secs) }],
      summary: tc.summary,
    });
    const parsed = parseAntigravitySessions(convPath);
    const { messagesKept } = insertParsedSession(db, parsed, convPath, 100, `h-${tc.id}`);
    const synced = syncAntigravityLiveSession(db, parsed, { keptMessages: messagesKept });
    assert.equal(synced.live_status, tc.expected, `case ${tc.id}`);
    const stored = db.prepare('SELECT live_status FROM browsing_sessions WHERE id = ?')
      .get(tc.id) as { live_status: string };
    assert.equal(stored.live_status, tc.expected, `stored ${tc.id}`);
    assert.equal(getLiveSession(tc.id)?.live_status, tc.expected, `v2 getLiveSession ${tc.id}`);
  }

  assert.deepEqual(
    listLiveSessions({ live_status: 'live', limit: 50 }).data.map(row => row.id).sort(),
    ['rs-fallback-recent', 'rs-not-idle', 'rs-running'],
    'v2 listLiveSessions(live) preserves authoritative running sessions past the 15-minute window',
  );
  assert.deepEqual(
    listLiveSessions({ active_only: true, limit: 50 }).data.map(row => row.id).sort(),
    ['rs-fallback-recent', 'rs-not-idle', 'rs-running'],
    'v2 listLiveSessions(active_only) preserves authoritative running sessions past the 15-minute window',
  );
  assert.equal(getSessionSkillContext(db, 'rs-running')?.active, true);
  assert.equal(getSessionSkillContext(db, 'rs-not-idle')?.active, true);
  assert.equal(getSessionSkillContext(db, 'rs-killed')?.active, false);
  assert.equal(getSessionSkillContext(db, 'rs-idle')?.active, false);

  upsertAntigravityStatuslineContext(db, {
    sessionId: 'rs-statusline-then-killed',
    project: 'demo',
    firstMessage: 'hello',
    title: 'hello',
    usedTokens: 1000,
    windowTokens: 100_000,
    observedAt: new Date((nowSecs + 5) * 1000).toISOString(),
  });
  const killedPath = writeConversationDb(home, 'rs-statusline-then-killed', {
    steps: [{ idx: 0, stepType: 14, payload: buildStepPayload(14, 19), metadata: buildStepMeta(nowSecs) }],
    summary: { status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: 1, killed: 1 },
  });
  const parsedKilled = parseAntigravitySessions(killedPath);
  const { messagesKept: killedKept } = insertParsedSession(db, parsedKilled, killedPath, 100, 'h-rs-statusline-then-killed');
  syncAntigravityLiveSession(db, parsedKilled, { keptMessages: killedKept });
  assert.equal(
    getLiveSession('rs-statusline-then-killed')?.live_status,
    'ended',
    'authoritative killed state overrides a slightly newer statusline live heartbeat',
  );
});

test('swarm is in SUBAGENT_SPAWN_TOOLS and send_message + inbound [Message] project as inter_agent_message with privacy redaction', () => {
  assert.ok(SUBAGENT_SPAWN_TOOLS.includes('swarm'));

  const db = getDb();
  const home = path.join(tempDir, 'inter-agent');
  const sessionId = 'agr-worker-001';
  const parentId = '11111111-2222-3333-4444-555555555555';
  const peerId = '66666666-7777-8888-9999-aaaaaaaaaaaa';
  const t0 = Math.floor(Date.parse('2026-12-16T10:00:00Z') / 1000);

  const convPath = writeConversationDb(home, sessionId, {
    steps: [
      { idx: 0, stepType: 114, payload: buildStepPayload(114, 114), metadata: buildStepMeta(t0) },
      {
        idx: 1,
        stepType: 15,
        payload: buildPlannerPayload({
          toolCalls: [{
            id: 'call-send-1',
            name: 'send_message',
            argumentsJson: JSON.stringify({ Recipient: peerId, Message: 'Secret handoff details' }),
          }],
        }),
        metadata: buildStepMeta(t0 + 2),
      },
      {
        idx: 2,
        stepType: 140,
        payload: buildStepPayload(140, 140),
        metadata: buildStepMeta(t0 + 3, 0, {
          id: 'call-send-1',
          name: 'send_message',
          argumentsJson: JSON.stringify({ Recipient: peerId, Message: 'Secret handoff details' }),
        }),
      },
      { idx: 3, stepType: 114, payload: buildStepPayload(114, 114), metadata: buildStepMeta(t0 + 4) },
    ],
    transcriptLines: [
      {
        step_index: 0,
        created_at: '2026-12-16T10:00:00.000Z',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-16T10:00:00Z sender=${parentId} priority=MESSAGE_PRIORITY_HIGH content=Top secret assignment\n</SYSTEM_MESSAGE>`,
      },
      {
        step_index: 1,
        created_at: '2026-12-16T10:00:02.000Z',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'Sending handoff.',
        tool_calls: [{
          id: 'call-send-1',
          name: 'send_message',
          args: { Recipient: peerId, Message: 'Secret handoff details' },
        }],
      },
      {
        step_index: 2,
        created_at: '2026-12-16T10:00:03.000Z',
        type: 'GENERIC',
        status: 'DONE',
        content: 'Message delivered.',
      },
      {
        step_index: 3,
        created_at: '2026-12-16T10:00:04.000Z',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-16T10:00:04Z sender=${sessionId}/task-1 priority=MESSAGE_PRIORITY_LOW content=Task id "cmd-1" finished with result: ok\n</SYSTEM_MESSAGE>`,
      },
    ],
  });

  const parsed = parseAntigravitySessions(convPath);
  const agentMsgs = parsed.messages.filter(m => m.role === 'agent').map(m => JSON.parse(m.content));
  assert.deepEqual(agentMsgs, [
    [{ type: 'agent_message', author: parentId, recipient: sessionId, message_type: 'message', text: 'Top secret assignment' }],
    [{ type: 'agent_message', author: sessionId, recipient: peerId, message_type: 'message', text: 'Secret handoff details' }],
  ]);

  const systemMsgs = parsed.messages.filter(m => m.role === 'system');
  assert.equal(systemMsgs.length, 1, 'background task completion stays role=system for Git attribution');
  assert.match(systemMsgs[0].content, /finished with result/);

  const sendToolCalls = parsed.toolCalls.filter(tc => tc.tool_name === 'send_message');
  assert.equal(sendToolCalls.length, 1, 'send_message tool_use/tool_call remains intact');

  const { messagesKept } = insertParsedSession(db, parsed, convPath, 1000, 'h-ia-1');
  syncAntigravityLiveSession(db, parsed, {
    keptMessages: messagesKept,
    privacyPolicy: {
      capturePrompts: true,
      captureReasoning: true,
      captureToolArguments: true,
      diffPayloadMaxBytes: 32768,
    },
  });

  const liveItems = db.prepare(`
    SELECT kind, payload_json, ref_message_id
    FROM session_items
    WHERE session_id = ? AND kind = 'inter_agent_message'
    ORDER BY id
  `).all(sessionId) as Array<{ kind: string; payload_json: string; ref_message_id: number | null }>;
  assert.deepEqual(liveItems.map(r => JSON.parse(r.payload_json)), [
    { author: parentId, recipient: sessionId, message_type: 'message', text: 'Top secret assignment' },
    { author: sessionId, recipient: peerId, message_type: 'message', text: 'Secret handoff details' },
  ]);
  assert.ok(liveItems.every(r => r.ref_message_id === null), 'inter_agent_message stays inline without modifying item-resolver-v1');

  syncAntigravityLiveSession(db, parsed, {
    forceResetLive: true,
    privacyPolicy: {
      capturePrompts: false,
      captureReasoning: true,
      captureToolArguments: false,
      diffPayloadMaxBytes: 32768,
    },
  });
  const redactedItems = db.prepare(`
    SELECT payload_json, ref_message_id
    FROM session_items
    WHERE session_id = ? AND kind = 'inter_agent_message'
    ORDER BY id
  `).all(sessionId) as Array<{ payload_json: string; ref_message_id: number | null }>;
  assert.deepEqual(redactedItems.map(r => JSON.parse(r.payload_json)), [
    { author: parentId, recipient: sessionId, message_type: 'message', redacted: true, reason: 'prompt_capture_disabled' },
    { author: sessionId, recipient: peerId, message_type: 'message', redacted: true, reason: 'prompt_capture_disabled' },
  ]);
  assert.equal(
    db.prepare("SELECT COUNT(*) FROM session_turns WHERE session_id = ? AND (title LIKE '%Top secret%' OR title LIKE '%Secret handoff%')").pluck().get(sessionId),
    0,
  );
  assert.ok(parseAntigravityTranscript(
    path.join(home, 'brain', sessionId, '.system_generated', 'logs', 'transcript_full.jsonl'),
    sessionId,
  ));
});

test('trace quality upgrades projection_confidence for full fidelity, reconciles session_items errors without double-counting, and bumps sts:v11', () => {
  assert.equal(SESSION_TRACE_SUMMARY_VERSION, 'sts:v11');

  const db = getDb();
  const home = path.join(tempDir, 'tq-parity');
  const cleanId = 'agr-tq-clean';
  const errId = 'agr-tq-err';
  const t0 = Math.floor(Date.parse('2026-12-16T11:00:00Z') / 1000);

  const cleanDb = writeConversationDb(home, cleanId, {
    steps: [
      { idx: 0, stepType: 14, payload: buildStepPayload(14, 19), metadata: buildStepMeta(t0) },
      { idx: 1, stepType: 15, payload: buildPlannerPayload({ toolCalls: [{ id: 'c-ok', name: 'read_file' }] }), metadata: buildStepMeta(t0 + 1) },
      { idx: 2, stepType: 140, payload: buildStepPayload(140, 140), metadata: buildStepMeta(t0 + 2, 0, { id: 'c-ok', name: 'read_file' }) },
    ],
    gens: [{
      idx: 0,
      blob: buildGenBlob({
        model: 'gemini-4-neon',
        input: 1000,
        output: 200,
        createdAtSecs: t0 + 1,
        messageId: 'clean-m1',
        ttft: durationBytes(1, 500_000_000),
        streaming: durationBytes(0, 500_000_000),
      }),
    }],
    transcriptLines: [
      { step_index: 0, created_at: '2026-12-16T11:00:00Z', type: 'USER_INPUT', status: 'DONE', content: 'Read file' },
      { step_index: 1, created_at: '2026-12-16T11:00:01Z', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Reading', tool_calls: [{ id: 'c-ok', name: 'read_file', args: { Path: '/tmp/a' } }] },
      { step_index: 2, created_at: '2026-12-16T11:00:02Z', type: 'GENERIC', status: 'DONE', content: 'file body' },
    ],
  });

  syncAntigravitySessionFileDetailed(db, cleanDb, {
    importParserVersion: antigravityHarnessAdapter.importParserVersion,
  });

  const cleanSummary = deriveSessionTraceSummary(cleanId, db);
  assert.equal(cleanSummary.coverage.has_full_transcript, true);
  assert.equal(cleanSummary.coverage.projection_confidence, 'high');
  assert.equal(cleanSummary.error_count, 0);
  assert.ok((cleanSummary.quality_score ?? 0) >= 0.9, `expected >= 0.9, got ${cleanSummary.quality_score}`);
  assert.equal(cleanSummary.quality_grade, 'A');

  const cov = coverageForEvents([{
    tokens_in: 100, tokens_out: 20, cache_read_tokens: 0, cache_write_tokens: 0,
    cost_usd: 0.01, event_type: 'llm_response', tool_name: null,
  }], { hasFullTranscript: true });
  assert.equal(cov.projection_confidence, 'high');
  assert.equal(cov.has_full_transcript, true);

  db.prepare(`
    INSERT INTO events (
      event_id, session_id, agent_type, event_type, status,
      tokens_in, tokens_out, cache_read_tokens, cache_write_tokens, duration_ms, metadata, source, created_at
    ) VALUES ('clean-bump-ev', ?, 'antigravity', 'llm_response', 'success', 50, 10, 0, 0, 100, '{}', 'import', '2026-12-16T11:00:05Z')
  `).run(cleanId);
  const cleanBumpId = Number(db.prepare("SELECT id FROM events WHERE event_id = 'clean-bump-ev'").pluck().get());
  bumpSessionTraceSummaryForEvent(cleanBumpId, db);
  const cleanAfterBump = db.prepare('SELECT coverage_json, quality_grade FROM session_trace_summary WHERE session_id = ?')
    .get(cleanId) as { coverage_json: string; quality_grade: string };
  assert.equal(JSON.parse(cleanAfterBump.coverage_json).projection_confidence, 'high');
  assert.equal(JSON.parse(cleanAfterBump.coverage_json).has_full_transcript, true);
  assert.equal(cleanAfterBump.quality_grade, 'A');

  const errDb = writeConversationDb(home, errId, {
    steps: [
      { idx: 0, stepType: 14, payload: buildStepPayload(14, 19), metadata: buildStepMeta(t0) },
      {
        idx: 1,
        stepType: 15,
        payload: buildPlannerPayload({
          toolCalls: [
            { id: 'c-shell-fail', name: 'run_command' },
            { id: 'c-both-fail', name: 'run_command' },
          ],
        }),
        metadata: buildStepMeta(t0 + 1),
      },
      {
        idx: 2,
        stepType: 28,
        status: 3,
        payload: buildStepPayload(28, 28, 3),
        metadata: buildStepMeta(t0 + 2, 0, { id: 'c-shell-fail', name: 'run_command' }),
      },
      {
        idx: 3,
        stepType: 28,
        status: 7,
        payload: buildStepPayload(28, 28, 7),
        metadata: buildStepMeta(t0 + 3, 0, { id: 'c-both-fail', name: 'run_command' }),
      },
    ],
    gens: [{
      idx: 0,
      blob: buildGenBlob({
        model: 'gemini-4-neon',
        input: 1000,
        output: 200,
        createdAtSecs: t0 + 1,
        messageId: 'err-m1',
      }),
    }],
    transcriptLines: [
      { step_index: 0, created_at: '2026-12-16T11:00:00Z', type: 'USER_INPUT', status: 'DONE', content: 'Run tests' },
      {
        step_index: 1,
        created_at: '2026-12-16T11:00:01Z',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'Running',
        tool_calls: [
          { id: 'c-shell-fail', name: 'run_command', args: { CommandLine: 'false' } },
          { id: 'c-both-fail', name: 'run_command', args: { CommandLine: 'exit 2' } },
        ],
      },
      {
        step_index: 2,
        created_at: '2026-12-16T11:00:02Z',
        type: 'RUN_COMMAND',
        status: 'DONE',
        content: 'Command exited with code 1',
      },
      {
        step_index: 3,
        created_at: '2026-12-16T11:00:03Z',
        type: 'RUN_COMMAND',
        status: 'ERROR',
        content: 'Command exited with code 2',
      },
    ],
  });

  syncAntigravitySessionFileDetailed(db, errDb, {
    importParserVersion: antigravityHarnessAdapter.importParserVersion,
  });

  const errSummary = deriveSessionTraceSummary(errId, db);
  assert.equal(errSummary.error_count, 2, 'counts shell non-zero exit from session_items without double-counting SQLite error step');

  db.prepare(`
    INSERT INTO events (
      event_id, session_id, agent_type, event_type, tool_name, status,
      tokens_in, tokens_out, cache_read_tokens, cache_write_tokens, metadata, source, created_at
    ) VALUES ('extra-dup-err', ?, 'antigravity', 'tool_use', 'run_command', 'error', 0, 0, 0, 0, ?, 'import', '2026-12-16T11:00:04Z')
  `).run(errId, JSON.stringify({ tool_call_id: 'c-shell-fail' }));
  const dupId = Number(db.prepare("SELECT id FROM events WHERE event_id = 'extra-dup-err'").pluck().get());
  bumpSessionTraceSummaryForEvent(dupId, db);

  const afterBump = db.prepare('SELECT error_count, coverage_json FROM session_trace_summary WHERE session_id = ?')
    .get(errId) as { error_count: number; coverage_json: string };
  assert.equal(afterBump.error_count, 2, 'incremental bump does not double-count already-reconciled session_items error');
  assert.equal(JSON.parse(afterBump.coverage_json).projection_confidence, 'high');

  maintainSessionTraceSummary(cleanId, db);
  db.prepare("UPDATE session_trace_summary SET projection_version = 'sts:v10', quality_grade = 'C' WHERE session_id = ?").run(cleanId);
  const backfilled = ensureSessionTraceSummaryBackfill();
  assert.ok(backfilled >= 1);
  const upgraded = db.prepare('SELECT projection_version, quality_grade FROM session_trace_summary WHERE session_id = ?')
    .get(cleanId) as { projection_version: string; quality_grade: string };
  assert.equal(upgraded.projection_version, 'sts:v11');
  assert.equal(upgraded.quality_grade, 'A');
});

test('tool-timing skips gen_metadata via includeGenerations=false, aligns call ID validation, and falls back to SQLite step timestamps', () => {
  const home = path.join(tempDir, 'tool-timing');
  const sessionId = 'agr-tt-sqlite';
  const t0 = Math.floor(Date.parse('2026-12-16T12:00:00Z') / 1000);

  const convPath = writeConversationDb(home, sessionId, {
    steps: [
      { idx: 0, stepType: 14, payload: buildStepPayload(14, 19), metadata: buildStepMeta(t0, 0) },
      {
        idx: 1,
        stepType: 15,
        payload: buildPlannerPayload({
          toolCalls: [
            { id: 'default_api/run_command#1', name: 'run_command', argumentsJson: '{"CommandLine":"ls"}' },
            { id: 'call-open', name: 'read_file', argumentsJson: '{"Path":"/tmp/x"}' },
          ],
        }),
        metadata: buildStepMeta(t0 + 1, 250_000_000),
      },
      {
        idx: 2,
        stepType: 28,
        status: 3,
        payload: buildStepPayload(28, 28, 3),
        metadata: buildStepMeta(t0 + 3, 750_000_000, {
          id: 'default_api/run_command#1',
          name: 'run_command',
          argumentsJson: '{"CommandLine":"ls"}',
        }),
      },
      {
        idx: 3,
        stepType: 14,
        status: 2,
        payload: buildStepPayload(14, 14, 2),
        metadata: buildStepMeta(t0 + 4, 0, {
          id: 'call-open',
          name: 'read_file',
        }),
      },
    ],
    gens: [{
      idx: 0,
      blob: buildGenBlob({ model: 'gemini-4-neon', input: 500, output: 100, createdAtSecs: t0 + 1 }),
    }],
  });

  const snapNoGen = readAntigravityConversationSnapshot(convPath, {
    includeTranscript: false,
    includeSummary: false,
    includeGenerations: false,
  });
  assert.equal(snapNoGen.generations.length, 0, 'includeGenerations=false skips gen_metadata decoding');

  const sqliteResult = readToolTiming({
    source: 'antigravity',
    sessionId,
    filePaths: [],
    antigravityDbPath: convPath,
  });
  assert.equal(sqliteResult.coverage.filesRead, 1);
  assert.equal(sqliteResult.coverage.openCalls, 1);
  assert.equal(sqliteResult.coverage.status, 'partial');
  assert.equal(sqliteResult.intervals.length, 1);
  assert.equal(sqliteResult.intervals[0].callId, 'default_api/run_command#1');
  assert.equal(sqliteResult.intervals[0].toolName, 'run_command');
  assert.equal(sqliteResult.intervals[0].returnedAt - sqliteResult.intervals[0].startedAt, 2500);

  const jsonlPath = path.join(home, 'brain', sessionId, '.system_generated', 'logs', 'transcript_full.jsonl');
  fs.mkdirSync(path.dirname(jsonlPath), { recursive: true });
  fs.writeFileSync(jsonlPath, [
    { step_index: 0, created_at: '2026-12-16T12:00:00Z', type: 'USER_INPUT', status: 'DONE', content: 'Run ls' },
    {
      step_index: 1,
      created_at: '2026-12-16T12:00:01Z',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      content: 'Running',
      tool_calls: [{ id: 'default_api/run_command#1', name: 'run_command', args: { CommandLine: 'ls' } }],
    },
    { step_index: 2, created_at: '2026-12-16T12:00:03Z', type: 'RUN_COMMAND', status: 'DONE', content: 'ok' },
    { step_index: 3, created_at: '2026-12-16T12:00:04Z', type: 'NOTIFY_USER', status: 'DONE', content: 'All done.' },
  ].map(l => JSON.stringify(l)).join('\n') + '\n');

  const jsonlResult = readToolTiming({
    source: 'antigravity',
    sessionId,
    filePaths: [jsonlPath],
    antigravityDbPath: convPath,
  });
  assert.equal(jsonlResult.coverage.status, 'available');
  assert.equal(jsonlResult.coverage.unmatchedReturns, 0);
  assert.equal(jsonlResult.intervals.length, 1);
  assert.equal(jsonlResult.intervals[0].callId, 'default_api/run_command#1');
  assert.equal(jsonlResult.intervals[0].returnedAt - jsonlResult.intervals[0].startedAt, 2000);
});

test('bumped Antigravity watcherParserVersion rebuilds previously v2-indexed projections on unchanged DB hash', () => {
  const home = path.join(tempDir, 'watcher-v3-upgrade');
  const sessionId = 'e1111111-2222-3333-4444-555555555555';
  const parentId = 'e0000000-2222-3333-4444-555555555555';
  const t0 = 1797415200;
  const convPath = writeConversationDb(home, sessionId, {
    steps: [
      { idx: 0, stepType: 20, status: 3, payload: buildStepPayload(20, 20, 3), metadata: buildStepMeta(t0) },
    ],
    gens: [{
      idx: 0,
      blob: buildGenBlob({
        model: 'gemini-4-neon',
        input: 1000,
        output: 200,
        createdAtSecs: t0 + 1,
        ttftSecs: 1,
        streamingSecs: 2,
      }),
    }],
    transcriptLines: [
      {
        step_index: 0,
        created_at: '2026-12-16T10:00:00.000Z',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-16T10:00:00Z sender=${parentId} priority=MESSAGE_PRIORITY_HIGH content=Upgrade projection check\n</SYSTEM_MESSAGE>`,
      },
    ],
  });

  const db = getDb();
  const initial = syncAntigravitySessionFileDetailed(db, convPath, {
    parserVersion: 2,
    importParserVersion: 1,
  });
  assert.equal(initial.result, 'parsed');

  db.prepare(`
    UPDATE session_items SET kind = 'instructions' WHERE session_id = ? AND kind = 'inter_agent_message'
  `).run(sessionId);
  assert.equal(
    db.prepare(`SELECT COUNT(*) FROM session_items WHERE session_id = ? AND kind = 'inter_agent_message'`).pluck().get(sessionId),
    0,
  );

  const upgraded = antigravityHarnessAdapter.syncFile(db, convPath, {
    importParserVersion: antigravityHarnessAdapter.importParserVersion,
  });
  assert.equal(upgraded.result, 'parsed');
  assert.equal(upgraded.parserUpgrade, true);
  assert.equal(
    db.prepare('SELECT parser_version FROM watched_files WHERE file_path = ?').pluck().get(convPath),
    antigravityHarnessAdapter.watcherParserVersion,
  );
  assert.equal(
    db.prepare(`SELECT COUNT(*) FROM session_items WHERE session_id = ? AND kind = 'inter_agent_message'`).pluck().get(sessionId),
    1,
    'upgraded watcherParserVersion must re-project existing v2 sessions instead of taking the import-only fast path',
  );
});
