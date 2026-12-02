import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, beforeEach } from 'node:test';
import type { Response } from 'express';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-live-ingest-sse-'));
const dbPath = path.join(tempDir, 'test.db');
process.env.AGENTMONITOR_DB_PATH = dbPath;
process.env.AGENTMONITOR_SSE_HEARTBEAT_MS = '60000';

const { initSchema } = await import('../src/db/schema.js');
const { closeDb, getDb } = await import('../src/db/connection.js');
const { insertEvent } = await import('../src/db/queries.js');
const { liveBroadcaster } = await import('../src/api/v2/live-stream.js');
const { createApp } = await import('../src/app.js');
const { drainHookSpool } = await import('../src/import/hook-spool.js');
const { syncCodexLiveSession } = await import('../src/live/codex-adapter.js');

interface ParsedLiveFrame {
  id: number;
  type: string;
  payload?: Record<string, unknown>;
}

function captureLiveFrames(): { frames: ParsedLiveFrame[]; detach: () => void } {
  const frames: ParsedLiveFrame[] = [];
  const res = new EventEmitter() as EventEmitter & {
    writableEnded: boolean;
    destroyed: boolean;
    writeHead: () => void;
    write: (chunk: string) => boolean;
    end: () => void;
  };
  res.writableEnded = false;
  res.destroyed = false;
  res.writeHead = () => {};
  res.write = (chunk: string) => {
    for (const block of chunk.split('\n\n')) {
      const dataLine = block.split('\n').find(line => line.startsWith('data:'));
      if (!dataLine) continue;
      const parsed = JSON.parse(dataLine.slice(5).trim()) as ParsedLiveFrame;
      if (parsed.type !== 'connected') frames.push(parsed);
    }
    return true;
  };
  res.end = () => {
    res.writableEnded = true;
  };

  assert.equal(liveBroadcaster.addClient(res as unknown as Response, {}), true);
  return {
    frames,
    detach: () => {
      res.emit('close');
    },
  };
}

let server: Server;
let baseUrl = '';

before(async () => {
  initSchema();
  const app = createApp();
  await new Promise<void>(resolve => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

beforeEach(() => {
  liveBroadcaster.resetForTests();
  const db = getDb();
  assert.equal(fs.realpathSync(db.name), fs.realpathSync(dbPath));
  db.exec(`
    DELETE FROM events;
    DELETE FROM sessions;
    DELETE FROM browsing_sessions;
    DELETE FROM session_turns;
    DELETE FROM session_items;
    DELETE FROM session_trace_summary;
  `);
});

after(async () => {
  liveBroadcaster.resetForTests();
  await new Promise<void>(resolve => server.close(() => resolve()));
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('POST /api/events and /api/events/batch broadcast live projection events only for new rows', async () => {
  const capture = captureLiveFrames();
  try {
    const singlePayload = {
      event_id: 'live-evt-1',
      session_id: 'live-codex-api-1',
      agent_type: 'codex',
      event_type: 'user_prompt',
      status: 'success',
      metadata: { message: 'Explain the module layout' },
    };

    const res1 = await fetch(`${baseUrl}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(singlePayload),
    });
    assert.equal(res1.status, 201);

    assert.deepEqual(capture.frames.map(f => f.type), ['session_presence', 'turn_update', 'item_delta']);
    assert.equal(capture.frames[0].payload?.session_id, 'live-codex-api-1');
    assert.equal(capture.frames[0].payload?.integration_mode, 'codex-summary');
    assert.equal(capture.frames[0].payload?.fidelity, 'summary');
    assert.equal(capture.frames[1].payload?.inserted_turns, 1);
    assert.equal(capture.frames[1].payload?.reset, false);
    assert.equal(capture.frames[2].payload?.inserted_items, 1);

    const dupRes = await fetch(`${baseUrl}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(singlePayload),
    });
    assert.equal(dupRes.status, 200);
    assert.equal(capture.frames.length, 3);

    capture.frames.length = 0;
    const batchRes = await fetch(`${baseUrl}/api/events/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        events: [
          singlePayload,
          {
            event_id: 'live-evt-2',
            session_id: 'live-codex-api-1',
            agent_type: 'codex',
            event_type: 'tool_use',
            tool_name: 'exec_command',
            status: 'success',
            metadata: { command: 'ls' },
          },
        ],
      }),
    });
    assert.equal(batchRes.status, 201);
    assert.deepEqual(capture.frames.map(f => f.type), ['session_presence', 'turn_update', 'item_delta']);
  } finally {
    capture.detach();
  }
});

test('POST /api/otel/v1/logs and /v1/metrics broadcast live updates and protect codex-jsonl rows', async () => {
  const capture = captureLiveFrames();
  const nowNs = String(BigInt(Date.now()) * 1_000_000n);
  try {
    const logRes = await fetch(`${baseUrl}/api/otel/v1/logs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        resourceLogs: [{
          resource: { attributes: [{ key: 'service.name', value: { stringValue: 'codex_cli_rs' } }] },
          scopeLogs: [{
            logRecords: [{
              timeUnixNano: nowNs,
              body: { stringValue: 'codex.user_prompt' },
              attributes: [
                { key: 'event.name', value: { stringValue: 'codex.user_prompt' } },
                { key: 'conversation.id', value: { stringValue: 'otel-summary-session' } },
                { key: 'prompt', value: { stringValue: 'Check status' } },
              ],
            }],
          }],
        }],
      }),
    });
    assert.equal(logRes.status, 200);
    assert.deepEqual(capture.frames.map(f => f.type), ['session_presence', 'turn_update', 'item_delta']);
    assert.equal(capture.frames[0].payload?.session_id, 'otel-summary-session');
    assert.equal(capture.frames[0].payload?.integration_mode, 'codex-otel');

    capture.frames.length = 0;
    const metricRes = await fetch(`${baseUrl}/api/otel/v1/metrics`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        resourceMetrics: [{
          resource: { attributes: [{ key: 'service.name', value: { stringValue: 'codex_cli_rs' } }] },
          scopeMetrics: [{
            metrics: [{
              name: 'codex_cli_rs.token.usage',
              sum: {
                dataPoints: [{
                  timeUnixNano: nowNs,
                  asInt: '120',
                  attributes: [
                    { key: 'session.id', value: { stringValue: 'otel-metric-session' } },
                    { key: 'type', value: { stringValue: 'input' } },
                    { key: 'model', value: { stringValue: 'gpt-5' } },
                  ],
                }],
              },
            }],
          }],
        }],
      }),
    });
    assert.equal(metricRes.status, 200);
    assert.deepEqual(capture.frames.map(f => f.type), ['session_presence', 'turn_update', 'item_delta']);
    assert.equal(capture.frames[0].payload?.session_id, 'otel-metric-session');
    assert.equal(capture.frames[0].payload?.integration_mode, 'codex-otel');

    const db = getDb();
    const transcriptSessionId = 'codex-jsonl-protected';
    const earlier = new Date(Date.now() - 60_000).toISOString();
    syncCodexLiveSession(db, {
      messages: [{
        session_id: transcriptSessionId,
        ordinal: 0,
        role: 'user',
        content: JSON.stringify([{ type: 'text', text: 'From rollout' }]),
        timestamp: earlier,
        has_thinking: 0,
        has_tool_use: 0,
        content_length: 40,
      }],
      toolCalls: [],
      metadata: {
        session_id: transcriptSessionId,
        project: 'demo',
        agent: 'codex',
        first_message: 'From rollout',
        cwd: '/work/demo',
        title: null,
        started_at: earlier,
        ended_at: earlier,
        message_count: 1,
        user_message_count: 1,
      },
    });
    db.prepare('UPDATE browsing_sessions SET file_path = ? WHERE id = ?')
      .run('/work/demo/rollout.jsonl', transcriptSessionId);

    capture.frames.length = 0;
    const laterNs = String(BigInt(Date.now()) * 1_000_000n);
    const presenceRes = await fetch(`${baseUrl}/api/otel/v1/logs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        resourceLogs: [{
          resource: { attributes: [{ key: 'service.name', value: { stringValue: 'codex_cli_rs' } }] },
          scopeLogs: [{
            logRecords: [{
              timeUnixNano: laterNs,
              body: { stringValue: 'codex.user_prompt' },
              attributes: [
                { key: 'event.name', value: { stringValue: 'codex.user_prompt' } },
                { key: 'conversation.id', value: { stringValue: transcriptSessionId } },
                { key: 'prompt', value: { stringValue: 'Follow-up via OTEL' } },
              ],
            }],
          }],
        }],
      }),
    });
    assert.equal(presenceRes.status, 200);
    assert.deepEqual(capture.frames.map(f => f.type), ['session_presence']);
    assert.equal(capture.frames[0].payload?.session_id, transcriptSessionId);
    assert.equal(capture.frames[0].payload?.integration_mode, 'codex-jsonl');

    const stored = db.prepare(`
      SELECT integration_mode, message_count, last_item_at FROM browsing_sessions WHERE id = ?
    `).get(transcriptSessionId) as { integration_mode: string; message_count: number; last_item_at: string };
    assert.equal(stored.integration_mode, 'codex-jsonl');
    assert.equal(stored.message_count, 1);
    assert.ok(stored.last_item_at > earlier);
    const turnCount = db.prepare('SELECT COUNT(*) FROM session_turns WHERE session_id = ?').pluck().get(transcriptSessionId);
    assert.equal(turnCount, 1);
  } finally {
    capture.detach();
  }
});

test('drainHookSpool broadcasts live updates for new events and offline imports stay silent', () => {
  const capture = captureLiveFrames();
  const spoolDir = path.join(tempDir, 'spool');
  fs.mkdirSync(spoolDir, { recursive: true, mode: 0o700 });
  try {
    const file = path.join(spoolDir, '100-spool-codex-1.json');
    fs.writeFileSync(file, JSON.stringify({
      event_id: 'spool-codex-1',
      session_id: 'spool-codex-session',
      agent_type: 'codex',
      event_type: 'user_prompt',
      status: 'success',
      metadata: { message: 'Spooled prompt' },
    }), { mode: 0o600 });

    const firstDrain = drainHookSpool(spoolDir);
    assert.equal(firstDrain.ingested, 1);
    assert.deepEqual(capture.frames.map(f => f.type), ['session_presence', 'turn_update', 'item_delta']);

    capture.frames.length = 0;
    fs.writeFileSync(path.join(spoolDir, '101-spool-codex-dup.json'), JSON.stringify({
      event_id: 'spool-codex-1',
      session_id: 'spool-codex-session',
      agent_type: 'codex',
      event_type: 'user_prompt',
      status: 'success',
      metadata: { message: 'Spooled prompt' },
    }), { mode: 0o600 });
    const dupDrain = drainHookSpool(spoolDir);
    assert.equal(dupDrain.duplicates, 1);
    assert.equal(capture.frames.length, 0);

    insertEvent({
      event_id: 'offline-import-1',
      session_id: 'offline-import-session',
      agent_type: 'codex',
      event_type: 'user_prompt',
      status: 'success',
      tokens_in: 0,
      tokens_out: 0,
      source: 'import',
      metadata: { message: 'Offline import' },
    });
    assert.equal(capture.frames.length, 0);
  } finally {
    capture.detach();
    fs.rmSync(spoolDir, { recursive: true, force: true });
  }
});

test('POST /api/events for Claude hooks broadcasts summary stream then presence-only after claude-jsonl upgrade', async () => {
  const capture = captureLiveFrames();
  const db = getDb();
  const sessionId = 'live-claude-hook-sse';
  const earlier = new Date(Date.now() - 30_000).toISOString();
  const later = new Date().toISOString();
  try {
    const hookRes = await fetch(`${baseUrl}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event_id: 'claude-sse-1',
        session_id: sessionId,
        agent_type: 'claude_code',
        event_type: 'user_prompt',
        status: 'success',
        source: 'hook',
        client_timestamp: earlier,
        metadata: { prompt: 'Run checks' },
      }),
    });
    assert.equal(hookRes.status, 201);
    assert.deepEqual(capture.frames.map(f => f.type), ['session_presence', 'turn_update', 'item_delta']);
    assert.equal(capture.frames[0].payload?.integration_mode, 'claude-hook');
    assert.equal(capture.frames[0].payload?.fidelity, 'summary');

    const liveGet = await fetch(`${baseUrl}/api/v2/live/sessions/${sessionId}`);
    assert.equal(liveGet.status, 200);

    db.prepare(`
      UPDATE browsing_sessions
      SET integration_mode = 'claude-jsonl', fidelity = 'full', file_path = '/tmp/live-claude-hook-sse.jsonl'
      WHERE id = ?
    `).run(sessionId);

    capture.frames.length = 0;
    const afterRes = await fetch(`${baseUrl}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event_id: 'claude-sse-2',
        session_id: sessionId,
        agent_type: 'claude_code',
        event_type: 'tool_use',
        tool_name: 'Bash',
        status: 'success',
        source: 'hook',
        client_timestamp: later,
        metadata: { tool_input: { command: 'pnpm test' } },
      }),
    });
    assert.equal(afterRes.status, 201);
    assert.deepEqual(capture.frames.map(f => f.type), ['session_presence']);
    assert.equal(capture.frames[0].payload?.integration_mode, 'claude-jsonl');
    assert.equal(capture.frames[0].payload?.fidelity, 'full');
  } finally {
    capture.detach();
  }
});
