import type * as Sse from '../../src/sse/emitter.js';
import type * as Live from '../../src/api/v2/live-stream.js';
import type * as Watcher from '../../src/watcher/service.js';
import type * as App from '../../src/app.js';
import type * as Connection from '../../src/db/connection.js';
import type * as Schema from '../../src/db/schema.js';
import type * as DriftSources from '../../src/drift/sources.js';
import type * as DriftSweep from '../../src/drift/sweep.js';
import type * as IngestOutcomes from '../../src/drift/ingest-outcomes.js';
import type * as Queries from '../../src/db/queries.js';
import type * as Stream from '../../src/api/stream.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import { repoRoot, sessionPrefix, writeJson, type DriftStep, type Session } from './session.js';

const directory = fs.realpathSync(process.argv[2]);
assert.equal(path.dirname(directory), fs.realpathSync(os.tmpdir()));
assert.ok(path.basename(directory).startsWith(sessionPrefix));
const startup = JSON.parse(fs.readFileSync(path.join(directory, 'startup.json'), 'utf8')) as Pick<Session, 'id' | 'provenance'> & {
  fixture?: 'default' | 'antigravity';
};
const includeAntigravity = startup.fixture === 'antigravity';
const token = fs.readFileSync(path.join(directory, 'control-token'), 'utf8');
const dbPath = path.join(directory, 'fixture.db');
const claudeDir = path.join(directory, 'claude');
const codexHome = path.join(directory, 'codex');
const antigravityDir = path.join(directory, 'antigravity');
const projects = path.join(claudeDir, 'projects', '-verification');
for (const dir of [projects, path.join(codexHome, 'sessions'), antigravityDir, path.join(directory, 'executions'), path.join(directory, 'catalog')]) {
  fs.mkdirSync(dir, { recursive: true });
}
Object.assign(process.env, {
  AGENTMONITOR_DB_PATH: dbPath,
  AGENTMONITOR_HOST: '127.0.0.1',
  AGENTMONITOR_INSIGHTS_AUTH: 'api_key',
  AGENTMONITOR_CLAUDE_DIR: claudeDir,
  AGENTMONITOR_ANTIGRAVITY_DIR: antigravityDir,
  AGENTMONITOR_PROJECTS_DIR: path.join(directory, 'projects'),
  AGENTMONITOR_EXECUTIONS_DIR: path.join(directory, 'executions'),
  AGENTMONITOR_SKILL_CATALOG_DIRS: path.join(directory, 'catalog'),
  // WHY: Antigravity fixture verification needs watcher event ingestion enabled without altering the default probe fixture.
  AGENTMONITOR_AUTO_IMPORT_MINUTES: includeAntigravity ? '10' : '0',
  AGENTMONITOR_ENABLE_LIVE_TAB: 'true',
  AGENTMONITOR_TIMEZONE: 'UTC',
  AGENTMONITOR_USAGE_BUDGETS_PATH: path.join(directory, 'budgets.json'),
  AGENTMONITOR_PLAN_PRICES_PATH: path.join(directory, 'plan-prices.json'),
  AGENTMONITOR_TRACE_QUALITY_FINDINGS_PATH: path.join(directory, 'findings.json'),
});

const built = (module: string) => pathToFileURL(path.join(repoRoot, 'dist', module)).href;
const { initSchema } = await import(built('db/schema.js')) as typeof Schema;
const { getDb, closeDb } = await import(built('db/connection.js')) as typeof Connection;
const { createApp } = await import(built('app.js')) as typeof App;
const { startWatcher, stopWatcher } = await import(built('watcher/service.js')) as typeof Watcher;
const { liveBroadcaster } = await import(built('api/v2/live-stream.js')) as typeof Live;
const { broadcaster } = await import(built('sse/emitter.js')) as typeof Sse;
const { discoverDriftSources } = await import(built('drift/sources.js')) as typeof DriftSources;
const { runObservationSweep } = await import(built('drift/sweep.js')) as typeof DriftSweep;
const { flushIngestOutcomes } = await import(built('drift/ingest-outcomes.js')) as typeof IngestOutcomes;
const { insertEvent } = await import(built('db/queries.js')) as typeof Queries;
const { statsBroadcastPayload } = await import(built('api/stream.js')) as typeof Stream;

let application: Server | undefined;
let controller: Server | undefined;
let antigravityWriterDb: Database.Database | undefined;
let session: Session | undefined;
let expiry: NodeJS.Timeout | undefined;
let closing: Promise<void> | undefined;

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
const protoTag = (f: number, w: number) => varint((f << 3) | w);
const protoVarint = (f: number, n: number) => [...protoTag(f, 0), ...varint(n)];
const protoLen = (f: number, b: number[]) => [...protoTag(f, 2), ...varint(b.length), ...b];
const protoStr = (f: number, s: string) => protoLen(f, [...Buffer.from(s, 'utf-8')]);

interface AgrToolCall {
  id: string;
  name: string;
  argsJson: string;
}

const agrToolCallBytes = (tc: AgrToolCall) => [
  ...protoStr(1, tc.id),
  ...protoStr(2, tc.name),
  ...protoStr(3, tc.argsJson),
];

function agrStepBlob(options: { type: number; oneof: number; status?: number; plannerToolCalls?: AgrToolCall[] }): Buffer {
  const payloadBytes = options.oneof === 20 && options.plannerToolCalls?.length
    ? options.plannerToolCalls.flatMap(tc => protoLen(7, agrToolCallBytes(tc)))
    : protoVarint(1, 1);
  return Buffer.from([
    ...protoVarint(1, options.type),
    ...protoVarint(4, options.status ?? 3),
    ...protoLen(5, protoVarint(1, 1)),
    ...protoLen(options.oneof, payloadBytes),
  ]);
}

function agrMetaBlob(secs: number, toolCall?: AgrToolCall): Buffer {
  return Buffer.from([
    ...protoLen(1, protoVarint(1, secs)),
    ...(toolCall ? protoLen(4, agrToolCallBytes(toolCall)) : []),
  ]);
}

function agrGenBlob(model: string, inp: number, out: number, cached: number, createdSecs: number): Buffer {
  return Buffer.from(protoLen(1, [
    ...protoStr(19, model),
    ...protoLen(4, [
      ...protoVarint(1, 1020),
      ...protoVarint(2, inp),
      ...protoVarint(3, out),
      ...protoVarint(5, cached),
      ...protoVarint(9, 0),
      ...protoVarint(10, out),
    ]),
    ...protoLen(9, protoLen(4, protoVarint(1, createdSecs))),
  ]));
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function closeApplication() {
  if (closing) return closing;
  closing = (async () => {
    const watchdog = setTimeout(() => {
      if (session) writeJson(path.join(directory, 'session.json'), { ...session, status: 'failed', error: 'Cleanup timed out' });
      process.exit(1);
    }, 5_000);
    try {
      if (expiry) clearTimeout(expiry);
      await stopWatcher();
      if (antigravityWriterDb) {
        antigravityWriterDb.close();
        antigravityWriterDb = undefined;
      }
      liveBroadcaster.closeAllClients();
      broadcaster.closeAllClients();
      if (application?.listening) {
        const closed = new Promise<void>((resolve, reject) => application!.close(error => error ? reject(error) : resolve()));
        application.closeAllConnections();
        await closed;
      }
      closeDb();
      if (session) {
        session.status = 'stopped';
        writeJson(path.join(directory, 'session.json'), session);
      }
    } catch (error) {
      if (session) writeJson(path.join(directory, 'session.json'), { ...session, status: 'failed', error: String(error) });
      console.error(error);
      process.exit(1);
    } finally { clearTimeout(watchdog); }
  })();
  return closing;
}

async function shutdown() {
  try { await closeApplication(); }
  catch (error) {
    if (session) writeJson(path.join(directory, 'session.json'), { ...session, status: 'failed', error: String(error) });
    process.exitCode = 1;
  } finally { controller?.close(); controller?.closeAllConnections(); }
}
process.once('SIGTERM', () => { void shutdown(); });
process.once('SIGINT', () => { void shutdown(); });

try {
  initSchema();
  const db = getDb();
  assert.equal(fs.realpathSync(db.name), fs.realpathSync(dbPath), 'Fixture must never use the install DB');
  // WHY: Synthetic rows isolate the aggregation and rendering behavior from the ingestion path.
  const insert = db.prepare(`INSERT INTO events
    (session_id, agent_type, event_type, status, tokens_in, tokens_out, cost_usd, project, model, created_at, source)
    VALUES (?, 'codex', 'llm_response', 'success', 100, 20, 0.01, ?, 'gpt-5.5', '2026-07-10T12:00:00Z', 'otel')`);
  const insertSession = db.prepare(`INSERT INTO browsing_sessions (id, project, agent, started_at, ended_at)
    VALUES (?, ?, 'codex', '2026-07-10T12:00:00Z', '2026-07-10T12:01:00Z')`);
  db.transaction(() => {
    for (let index = 0; index < 10; index++) insertSession.run(`verify-usage-${index}`, index < 6 ? 'alpha' : 'beta');
    for (let index = 0; index < 1000; index++) insert.run(`verify-usage-${Math.floor(index / 100)}`, index < 600 ? 'alpha' : 'beta');
  })();

  const liveId = `verify-live-${startup.id}`;
  const transcript = path.join(projects, `${liveId}.jsonl`);
  const message = (role: string, text: string) => JSON.stringify({
    type: role, uuid: randomUUID(), sessionId: liveId, cwd: '/verification', timestamp: new Date().toISOString(),
    message: { id: randomUUID(), role, content: [{ type: 'text', text }] },
  }) + '\n';
  fs.writeFileSync(transcript, message('user', 'Verify the live session') + message('assistant', 'Initial verification response'));

  let antigravityState: {
    id: string;
    childId: string;
    project: string;
    title: string;
    childTitle: string;
    needle: string;
    dateFrom: string;
    dateTo: string;
  } | null = null;
  let advanceAntigravity: (() => { marker: string; sessionId: string; mainDbUnchanged: boolean; walBytes: number }) | null = null;

  if (includeAntigravity) {
    const agrId = randomUUID();
    const agrChildId = randomUUID();
    const agrProject = 'verify-antigravity';
    const agrProjectPath = `/verification/${agrProject}`;
    const agrTitle = 'Antigravity Live Verification Session';
    const agrChildTitle = 'Antigravity Research Subagent';
    const agrNeedle = 'VerifyAntigravityNeedle';
    const agrBaseSecs = Math.floor(Date.now() / 1000) - 30;
    const agrDateFrom = new Date((agrBaseSecs - 86_400) * 1000).toISOString().slice(0, 10);
    const agrDateTo = new Date((agrBaseSecs + 86_400) * 1000).toISOString().slice(0, 10);
    const agrIso = (offsetSecs: number) => new Date((agrBaseSecs + offsetSecs) * 1000).toISOString();
    const agrConversationsDir = path.join(antigravityDir, 'conversations');
    fs.mkdirSync(agrConversationsDir, { recursive: true });

    const agrReadCall: AgrToolCall = {
      id: 'call_verify_agr_read',
      name: 'read_file',
      argsJson: JSON.stringify({ Path: `${agrProjectPath}/README.md` }),
    };
    const agrSubagentCall: AgrToolCall = {
      id: 'call_verify_agr_subagent',
      name: 'invoke_subagent',
      argsJson: JSON.stringify({ Role: agrChildTitle, TypeName: 'research', Prompt: `Inspect ${agrNeedle} details` }),
    };

    const agrDbPath = path.join(agrConversationsDir, `${agrId}.db`);
    antigravityWriterDb = new Database(agrDbPath);
    antigravityWriterDb.pragma('journal_mode = WAL');
    antigravityWriterDb.pragma('wal_autocheckpoint = 0');
    antigravityWriterDb.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB, metadata BLOB);');
    antigravityWriterDb.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB);');
    const insAgrStep = antigravityWriterDb.prepare(
      'INSERT INTO steps(idx, step_type, status, step_payload, metadata) VALUES (?, ?, ?, ?, ?)',
    );
    const insAgrGen = antigravityWriterDb.prepare('INSERT INTO gen_metadata(idx, data) VALUES (?, ?)');
    insAgrStep.run(0, 14, 3, agrStepBlob({ type: 14, oneof: 19 }), agrMetaBlob(agrBaseSecs));
    insAgrStep.run(1, 15, 3, agrStepBlob({ type: 15, oneof: 20, plannerToolCalls: [agrReadCall, agrSubagentCall] }), agrMetaBlob(agrBaseSecs + 4));
    insAgrStep.run(2, 132, 3, agrStepBlob({ type: 132, oneof: 140 }), agrMetaBlob(agrBaseSecs + 8, agrReadCall));
    insAgrStep.run(3, 132, 3, agrStepBlob({ type: 132, oneof: 140 }), agrMetaBlob(agrBaseSecs + 10, agrSubagentCall));
    insAgrStep.run(4, 15, 3, agrStepBlob({ type: 15, oneof: 20 }), agrMetaBlob(agrBaseSecs + 12));
    insAgrGen.run(0, agrGenBlob('gemini-4-neon', 100_000, 10_000, 0, agrBaseSecs + 12));
    antigravityWriterDb.pragma('wal_checkpoint(TRUNCATE)');
    let nextAgrStepIdx = 5;
    let nextAgrGenIdx = 1;

    const agrChildDb = new Database(path.join(agrConversationsDir, `${agrChildId}.db`));
    try {
      agrChildDb.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB, metadata BLOB);');
      agrChildDb.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB);');
      agrChildDb.prepare('INSERT INTO steps(idx, step_type, status, step_payload, metadata) VALUES (?, ?, ?, ?, ?)')
        .run(0, 14, 3, agrStepBlob({ type: 14, oneof: 19 }), agrMetaBlob(agrBaseSecs + 11));
    } finally {
      agrChildDb.close();
    }

    const writeAgrTranscript = (sessionId: string, entries: Array<Record<string, unknown>>) => {
      const filePath = path.join(antigravityDir, 'brain', sessionId, '.system_generated', 'logs', 'transcript_full.jsonl');
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n', 'utf8');
    };
    writeAgrTranscript(agrId, [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: agrIso(0),
        content: `<USER_REQUEST>\nVerify ${agrNeedle} workflow end to end\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal_time=now\n</ADDITIONAL_METADATA>`,
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: agrIso(4),
        model: 'gemini-4-neon',
        thinking: `Reviewing ${agrNeedle} files before replying.`,
        content: `Initial Antigravity response for ${agrNeedle}.`,
        tool_calls: [
          { id: agrReadCall.id, name: agrReadCall.name, args: { Path: `${agrProjectPath}/README.md` } },
          { id: agrSubagentCall.id, name: agrSubagentCall.name, args: { Role: agrChildTitle, TypeName: 'research', Prompt: `Inspect ${agrNeedle} details` } },
        ],
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        call_id: agrReadCall.id,
        status: 'DONE',
        created_at: agrIso(8),
        content: `Read README.md for ${agrNeedle}.`,
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'GENERIC',
        call_id: agrSubagentCall.id,
        status: 'DONE',
        created_at: agrIso(10),
        content: `Created the following subagent:\n{\n  "conversationId": "${agrChildId}"\n}`,
      },
      {
        step_index: 4,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: agrIso(12),
        model: 'gemini-4-neon',
        content: 'Antigravity initial verification summary ready.',
      },
    ]);
    writeAgrTranscript(agrChildId, [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: agrIso(11),
        content: `<USER_REQUEST>\nInspect ${agrNeedle} details\n</USER_REQUEST>`,
      },
    ]);

    const summaryDb = new Database(path.join(antigravityDir, 'conversation_summaries.db'));
    try {
      summaryDb.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT NOT NULL DEFAULT '',
          preview TEXT NOT NULL DEFAULT '',
          workspace_uris TEXT NOT NULL DEFAULT '[]',
          parent_conversation_id TEXT NOT NULL DEFAULT '',
          nesting_depth INTEGER NOT NULL DEFAULT 0,
          agent_name TEXT NOT NULL DEFAULT ''
        );
      `);
      const insSummary = summaryDb.prepare(`
        INSERT INTO conversation_summaries (
          conversation_id, title, preview, workspace_uris,
          parent_conversation_id, nesting_depth, agent_name
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      insSummary.run(agrId, agrTitle, `Verify ${agrNeedle}`, JSON.stringify([`file://${agrProjectPath}`]), '', 0, '');
      insSummary.run(agrChildId, '', `Inspect ${agrNeedle}`, JSON.stringify([`file://${agrProjectPath}`]), agrId, 1, 'research');
    } finally {
      summaryDb.close();
    }

    antigravityState = {
      id: agrId,
      childId: agrChildId,
      project: agrProject,
      title: agrTitle,
      childTitle: agrChildTitle,
      needle: agrNeedle,
      dateFrom: agrDateFrom,
      dateTo: agrDateTo,
    };
    advanceAntigravity = () => {
      assert.ok(antigravityWriterDb, 'Antigravity WAL writer database must be open');
      const marker = `echo wal-live-${randomUUID()}`;
      const mainBefore = sha256File(agrDbPath);
      const stepIdx = nextAgrStepIdx++;
      const genIdx = nextAgrGenIdx++;
      const walSecs = agrBaseSecs + 15 + genIdx;
      const walToolCall: AgrToolCall = {
        id: `call_verify_agr_wal_${stepIdx}`,
        name: 'run_command',
        argsJson: JSON.stringify({ CommandLine: marker }),
      };
      insAgrStep.run(stepIdx, 132, 3, agrStepBlob({ type: 132, oneof: 140 }), agrMetaBlob(walSecs, walToolCall));
      insAgrGen.run(genIdx, agrGenBlob('gemini-4-neon', 100_000, 10_000, 0, walSecs));
      const mainAfter = sha256File(agrDbPath);
      assert.equal(mainAfter, mainBefore, 'WAL-only update must leave main .db file unchanged');
      const walBytes = fs.statSync(`${agrDbPath}-wal`).size;
      assert.ok(walBytes > 0, 'WAL-only update must commit frames to .db-wal');
      return { marker, sessionId: agrId, mainDbUnchanged: true, walBytes };
    };
  }

  const driftVersion = '9.9.9';
  const driftRollout = path.join(codexHome, 'sessions', '2026', '12', '01', `rollout-2026-12-01T10-00-00-${randomUUID()}.jsonl`);
  const driftConversation = randomUUID();
  const driftTranscript = path.join(antigravityDir, 'brain', driftConversation, '.system_generated', 'logs', 'transcript_full.jsonl');
  const jsonLine = (record: Record<string, unknown>) => JSON.stringify(record) + '\n';
  const plantDrift: Partial<Record<Exclude<DriftStep, 'broadcast' | 'triage'>, () => void>> = {
    'new-keys': () => {
      fs.appendFileSync(transcript, jsonLine({
        type: 'assistant', uuid: randomUUID(), sessionId: liveId, cwd: '/verification', timestamp: new Date().toISOString(),
        version: driftVersion, verification_new_key: true,
        message: { id: randomUUID(), role: 'assistant', content: [{ type: 'text', text: 'A known record with a new key' }] },
      }));
      fs.mkdirSync(path.dirname(driftRollout), { recursive: true });
      fs.writeFileSync(driftRollout, jsonLine({
        type: 'session_meta', timestamp: new Date().toISOString(),
        payload: { id: randomUUID(), cli_version: driftVersion, cwd: '/verification', verification_new_key: true },
      }));
      const conversations = path.join(antigravityDir, 'conversations');
      fs.mkdirSync(conversations, { recursive: true });
      const conversation = new Database(path.join(conversations, `${driftConversation}.db`));
      try {
        conversation.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB, metadata BLOB);');
        conversation.prepare('INSERT INTO steps(idx, step_type, status, step_payload, metadata) VALUES (?, ?, ?, ?, ?)')
          .run(0, 14, 3, agrStepBlob({ type: 14, oneof: 19 }), agrMetaBlob(Math.floor(Date.now() / 1000)));
      } finally { conversation.close(); }
      fs.mkdirSync(path.dirname(driftTranscript), { recursive: true });
      fs.writeFileSync(driftTranscript, jsonLine({
        step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: new Date().toISOString(),
        content: 'A known entry with a new key', verification_new_field: true,
      }));
    },
    claude: () => fs.appendFileSync(transcript, jsonLine({ type: 'verification-unknown-kind' })),
    codex: () => fs.appendFileSync(driftRollout, jsonLine({
      type: 'response_item', timestamp: new Date().toISOString(), payload: { type: 'verification_unknown_item' },
    })),
    antigravity: () => fs.appendFileSync(driftTranscript, jsonLine({
      step_index: 1, type: 'VERIFICATION_UNKNOWN_STEP', created_at: new Date().toISOString(),
    })),
    yield: () => {
      const turns = (version: string, usage: Record<string, number> | undefined) => Array.from({ length: 60 }, (_, index) => jsonLine({
        type: 'assistant', uuid: randomUUID(), sessionId: driftConversation, cwd: '/verification', version,
        timestamp: new Date(Date.now() - (120 - index) * 1000).toISOString(),
        message: { id: `${version}-${index}`, role: 'assistant', model: 'claude-verification', content: [{ type: 'text', text: 'ok' }], usage },
      })).join('');
      fs.writeFileSync(path.join(path.dirname(transcript), `${driftConversation}.jsonl`), (
        turns('9.9.1', { input_tokens: 1, output_tokens: 1 }) + turns('9.9.2', undefined)
      ));
    },
    arrival: () => {
      // WHY: Ingestion stamps an event with the time it arrived, and a session is judged only after an hour's quiet.
      const backdate = db.prepare('UPDATE events SET created_at = ? WHERE id = ?');
      const imported = db.prepare("UPDATE browsing_sessions SET integration_mode = 'claude-jsonl', fidelity = 'full', file_path = ? WHERE id = ?");
      for (let session = 0; session < 8; session++) {
        const id = `verify-arrival-${startup.id}-${session}`;
        const endedMs = Date.now() - (10 - session) * 60 * 60_000;
        for (let event = 0; event < 6; event++) {
          const at = new Date(endedMs - (6 - event) * 60_000).toISOString();
          const row = insertEvent({
            session_id: id, agent_type: 'claude_code', event_type: 'tool_use', tool_name: 'Bash', status: 'success',
            tokens_in: 0, tokens_out: 0, metadata: null, source: 'hook', client_timestamp: at,
          });
          assert.ok(row, 'The hook event was stored');
          backdate.run(at, row.id);
        }
        if (session < 2) assert.equal(imported.run(path.join(projects, `${id}.jsonl`), id).changes, 1, 'Ingestion gave the live session a row');
      }
      // WHY: The summary is read again once a tally is stored, so the harness also writes a record the parsers know.
      fs.appendFileSync(transcript, jsonLine({
        type: 'user', uuid: randomUUID(), sessionId: liveId, cwd: '/verification', timestamp: new Date().toISOString(),
        version: driftVersion, message: { role: 'user', content: 'Sessions go on reporting through hooks' },
      }));
    },
  };
  plantDrift.discard = () => {
    // WHY: The server stores these counts on a timer, and re-reads the summary once a tally is
    // stored, so the host stores them now and writes a record the parsers know.
    flushIngestOutcomes();
    fs.appendFileSync(transcript, jsonLine({
      type: 'user', uuid: randomUUID(), sessionId: liveId, cwd: '/verification', timestamp: new Date().toISOString(),
      version: driftVersion, message: { role: 'user', content: 'The counts of what was sent are stored' },
    }));
  };
  const requestJson = async (request: AsyncIterable<Buffer>) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as { step?: string };
  };

  await startWatcher({ claudeDir, codexHome, antigravityDir });
  if (closing) {
    await closing;
    process.exit(0);
  }
  application = createApp().listen(0, '127.0.0.1');
  await once(application, 'listening');
  controller = createServer((request, response) => {
    void (async () => {
      response.setHeader('content-type', 'application/json');
      if (request.headers.authorization !== `Bearer ${token}`) {
        response.writeHead(403).end(JSON.stringify({ error: 'Unauthorized verification control' }));
        return;
      }
      if (request.method === 'GET' && request.url === '/status') {
        response.end(JSON.stringify({
          session,
          liveId,
          transcript,
          ...(antigravityState ? { antigravity: antigravityState } : {}),
        }));
      } else if (request.method === 'POST' && request.url === '/advance' && !closing) {
        const marker = `Verification follow-up ${randomUUID()}`;
        fs.appendFileSync(transcript, message('assistant', marker));
        response.end(JSON.stringify({ marker, liveId }));
      } else if (request.method === 'POST' && request.url === '/advance-antigravity' && !closing) {
        if (!advanceAntigravity) {
          response.writeHead(400).end(JSON.stringify({ error: 'Antigravity fixture not enabled for this session' }));
          return;
        }
        response.end(JSON.stringify(advanceAntigravity()));
      } else if (request.method === 'POST' && request.url === '/drift' && !closing) {
        const { step } = await requestJson(request);
        if (step === 'triage') {
          // WHY: The report is a command, so it is run as one, from the build and under this host's paths.
          const report = await promisify(execFile)(process.execPath, [path.join(repoRoot, 'dist', 'cli.js'), 'drift', 'report', '--json'], {
            env: process.env, timeout: 15_000, maxBuffer: 16 * 1024 * 1024,
          });
          response.end(JSON.stringify({ step, triage: JSON.parse(report.stdout) }));
          return;
        }
        if (step !== 'broadcast' && !(step !== undefined && Object.hasOwn(plantDrift, step))) {
          response.writeHead(400).end(JSON.stringify({ error: 'Unknown drift step' }));
          return;
        }
        let sweep: Awaited<ReturnType<typeof runObservationSweep>> | null = null;
        if (step !== 'broadcast') {
          plantDrift[step as Exclude<DriftStep, 'broadcast' | 'triage'>]!();
          sweep = await runObservationSweep(
            getDb(), discoverDriftSources({ claudeDir, codexHome, antigravityDir, excludePatterns: [] }), { idleMs: 0 },
          );
        }
        broadcaster.broadcast('stats', statsBroadcastPayload());
        response.end(JSON.stringify({ step, sweep }));
      } else if (request.method === 'POST' && request.url === '/stop') {
        await closeApplication();
        response.end(JSON.stringify({ status: 'stopped' }));
        controller!.close();
        controller!.closeIdleConnections();
      } else {
        response.writeHead(404).end(JSON.stringify({ error: 'Unknown verification action' }));
      }
    })().catch(error => {
      console.error(error);
      response.writeHead(500).end(JSON.stringify({ error: String(error) }));
    });
  }).listen(0, '127.0.0.1');
  await once(controller, 'listening');
  const appAddress = application.address();
  const controlAddress = controller.address();
  assert.ok(appAddress && typeof appAddress !== 'string' && controlAddress && typeof controlAddress !== 'string');
  session = {
    schema_version: 1, ...startup, directory, status: 'running',
    url: `http://127.0.0.1:${appAddress.port}`, control_url: `http://127.0.0.1:${controlAddress.port}`,
    expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
  };
  writeJson(path.join(directory, 'session.json'), session);
  expiry = setTimeout(() => { void shutdown(); }, 60 * 60_000);
  process.send?.('ready');
} catch (error) {
  console.error(error);
  await shutdown();
  process.exitCode = 1;
}
