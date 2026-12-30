import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, beforeEach } from 'node:test';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { packageVersion } from '../src/cli/package.js';

let server: Server;
let baseUrl = '';
let tempDir = '';
let getDb: (() => { exec: (sql: string) => void }) | null = null;
let closeDb: (() => void) | null = null;

async function postJson(url: string, body: unknown): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function postRawJson(url: string, body: string): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  });
}

async function getEvents(): Promise<{ events: Array<Record<string, unknown>>; total: number }> {
  const response = await fetch(`${baseUrl}/api/v2/monitor/events?limit=20`);
  assert.equal(response.status, 200);
  return response.json() as Promise<{ events: Array<Record<string, unknown>>; total: number }>;
}

async function getHealth(): Promise<{ sse_clients: number; version?: string }> {
  const response = await fetch(`${baseUrl}/api/health`);
  assert.equal(response.status, 200);
  return response.json() as Promise<{ sse_clients: number; version?: string }>;
}

test('GET /api/health includes the running package version', async () => {
  const health = await getHealth();
  assert.equal(health.version, packageVersion());
});

before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-test-'));
  process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'agentmonitor-test.db');
  process.env.AGENTMONITOR_MAX_PAYLOAD_KB = '1';
  process.env.AGENTMONITOR_MAX_SSE_CLIENTS = '1';
  process.env.AGENTMONITOR_SSE_HEARTBEAT_MS = '1000';

  const { initSchema } = await import('../src/db/schema.js');
  const dbModule = await import('../src/db/connection.js');
  const { createApp } = await import('../src/app.js');

  getDb = dbModule.getDb as () => { exec: (sql: string) => void };
  closeDb = dbModule.closeDb as () => void;

  initSchema();
  server = createApp().listen(0, '127.0.0.1');
  await once(server, 'listening');

  const address = server.address() as AddressInfo | null;
  if (!address || typeof address === 'string') {
    throw new Error('Failed to determine test server address');
  }
  baseUrl = `http://127.0.0.1:${address.port}`;
});

beforeEach(() => {
  if (!getDb) throw new Error('Database not initialized');
  getDb().exec(`
    DELETE FROM events;
    DELETE FROM sessions;
    DELETE FROM agents;
  `);
});

after(async () => {
  if (server) {
    await new Promise<void>((resolve, reject) => {
      server.close(err => {
        if (err) {
          reject(err);
          return;
        }
        resolve();
      });
    });
  }
  closeDb?.();
  if (tempDir) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('POST /api/events rejects invalid enum values', async () => {
  const response = await postJson(`${baseUrl}/api/events`, {
    session_id: 'session-1',
    agent_type: 'claude_code',
    event_type: 'unknown_type',
  });

  assert.equal(response.status, 400);
  const body = await response.json() as { error: string; details: Array<{ field: string }> };
  assert.equal(body.error, 'Invalid event payload');
  assert.ok(body.details.some(detail => detail.field === 'event_type'));
});

test('POST /api/events accepts double-encoded JSON object payloads', async () => {
  const nested = JSON.stringify({
    session_id: 'session-double-encoded',
    agent_type: 'codex',
    event_type: 'tool_use',
    tool_name: 'exec_command',
  });
  const response = await postRawJson(`${baseUrl}/api/events`, JSON.stringify(nested));
  assert.equal(response.status, 201);

  const events = await getEvents();
  assert.equal(events.total, 1);
  assert.equal(events.events[0].session_id, 'session-double-encoded');
});

test('POST /api/events routes malformed double-quoted bodies through validation', async () => {
  const response = await postRawJson(`${baseUrl}/api/events`, '""just a string""');
  assert.equal(response.status, 400);
  const body = await response.json() as { error: string };
  assert.equal(body.error, 'Invalid event payload');
});

test('POST /api/events deduplicates by event_id', async () => {
  const payload = {
    event_id: 'evt-duplicate-1',
    session_id: 'session-1',
    agent_type: 'claude_code',
    event_type: 'tool_use',
    tool_name: 'Bash',
  };

  const first = await postJson(`${baseUrl}/api/events`, payload);
  assert.equal(first.status, 201);
  const firstBody = await first.json() as { received: number; duplicates: number };
  assert.equal(firstBody.received, 1);
  assert.equal(firstBody.duplicates, 0);

  const second = await postJson(`${baseUrl}/api/events`, payload);
  assert.equal(second.status, 200);
  const secondBody = await second.json() as { received: number; duplicates: number };
  assert.equal(secondBody.received, 0);
  assert.equal(secondBody.duplicates, 1);

  const events = await getEvents();
  assert.equal(events.total, 1);
});

test('POST /api/events retains repeated instruction loads without an event_id', async () => {
  const payload = {
    session_id: 'session-instruction-loads',
    agent_type: 'claude_code',
    event_type: 'instruction_load',
    source: 'hook',
    metadata: {
      file_path: '/work/project/CLAUDE.md',
      memory_type: 'Project',
      load_reason: 'compact',
    },
  };

  const first = await postJson(`${baseUrl}/api/events`, payload);
  const second = await postJson(`${baseUrl}/api/events`, payload);
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);

  const events = await getEvents();
  assert.equal(events.total, 2);
  assert.equal(events.events.every(event => event.event_type === 'instruction_load'), true);
  assert.equal(JSON.stringify(events.events).includes('instruction contents'), false);
});

test('duplicate event_id does not refresh existing session activity', async () => {
  const sessionId = 'session-dup-no-refresh';
  const payload = {
    event_id: 'evt-duplicate-no-refresh',
    session_id: sessionId,
    agent_type: 'codex',
    event_type: 'tool_use',
    tool_name: 'Read',
  };

  const first = await postJson(`${baseUrl}/api/events`, payload);
  assert.equal(first.status, 201);

  if (!getDb) throw new Error('Database not initialized');
  getDb().exec(`
    UPDATE sessions
    SET status = 'idle',
        last_event_at = '2000-01-01 00:00:00',
        ended_at = NULL
    WHERE id = '${sessionId}'
  `);

  const second = await postJson(`${baseUrl}/api/events`, payload);
  assert.equal(second.status, 200);
  const secondBody = await second.json() as { duplicates: number };
  assert.equal(secondBody.duplicates, 1);

  const stored = getDb().prepare('SELECT status, last_event_at FROM sessions WHERE id = ?').get(sessionId);
  assert.deepEqual({ ...stored as object }, { status: 'idle', last_event_at: '2000-01-01 00:00:00' });
});

test('POST /api/events/batch reports received, duplicates, and rejected items', async () => {
  const response = await postJson(`${baseUrl}/api/events/batch`, {
    events: [
      {
        event_id: 'batch-1',
        session_id: 'session-1',
        agent_type: 'codex',
        event_type: 'response',
      },
      {
        event_id: 'batch-1',
        session_id: 'session-1',
        agent_type: 'codex',
        event_type: 'response',
      },
      {
        session_id: 'session-2',
        agent_type: 'codex',
        event_type: 'response',
        status: 'bad',
      },
      {
        session_id: '',
        agent_type: 'codex',
        event_type: 'response',
      },
    ],
  });

  assert.equal(response.status, 201);
  const body = await response.json() as {
    received: number;
    duplicates: number;
    rejected: Array<{ index: number }>;
  };

  assert.equal(body.received, 1);
  assert.equal(body.duplicates, 1);
  assert.deepEqual(body.rejected.map(item => item.index), [2, 3]);
});

test('POST /api/events stores client_timestamp while keeping server created_at', async () => {
  const clientTimestamp = '2020-01-02T03:04:05.000Z';
  const response = await postJson(`${baseUrl}/api/events`, {
    session_id: 'session-ts',
    agent_type: 'claude_code',
    event_type: 'response',
    client_timestamp: clientTimestamp,
  });
  assert.equal(response.status, 201);

  const events = await getEvents();
  assert.equal(events.total, 1);

  const event = events.events[0] as Record<string, unknown>;
  assert.equal(event.client_timestamp, clientTimestamp);
  assert.equal(event.payload_truncated, 0);
  assert.ok(typeof event.created_at === 'string');

  const createdAt = String(event.created_at);
  const createdAtDate = new Date(createdAt.endsWith('Z') ? createdAt : `${createdAt}Z`);
  assert.ok(!Number.isNaN(createdAtDate.getTime()));
  assert.notEqual(event.created_at, event.client_timestamp);
});

test('POST /api/events preserves caller-supplied branch without probing local git repos', async () => {
  const sessionId = 'session-branch-preserve';
  const project = path.basename(process.cwd());
  const currentBranch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
    cwd: process.cwd(),
    encoding: 'utf-8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  }).trim();
  const worktreeBranch = currentBranch === 'feature/worktree-branch'
    ? 'feature/worktree-branch-alt'
    : 'feature/worktree-branch';

  const response = await postJson(`${baseUrl}/api/events`, {
    session_id: sessionId,
    agent_type: 'codex',
    event_type: 'tool_use',
    tool_name: 'exec_command',
    project,
    branch: worktreeBranch,
  });
  assert.equal(response.status, 201);

  const detailRes = await fetch(`${baseUrl}/api/v2/monitor/sessions/${sessionId}`);
  assert.equal(detailRes.status, 200);
  const detail = await detailRes.json() as { session: { branch: string | null } };
  assert.equal(detail.session.branch, worktreeBranch);

  const noBranchSessionId = 'session-no-implicit-git-branch';
  const noBranchRes = await postJson(`${baseUrl}/api/events`, {
    session_id: noBranchSessionId,
    agent_type: 'codex',
    event_type: 'tool_use',
    tool_name: 'exec_command',
    project,
  });
  assert.equal(noBranchRes.status, 201);

  const noBranchDetailRes = await fetch(`${baseUrl}/api/v2/monitor/sessions/${noBranchSessionId}`);
  assert.equal(noBranchDetailRes.status, 200);
  const noBranchDetail = await noBranchDetailRes.json() as { session: { branch: string | null } };
  assert.equal(noBranchDetail.session.branch, null);
});

test('POST /api/events stores byte-capped metadata and payload_truncated marker', async () => {
  const response = await postJson(`${baseUrl}/api/events`, {
    session_id: 'session-big',
    agent_type: 'claude_code',
    event_type: 'tool_use',
    tool_name: 'Bash',
    metadata: {
      command: 'pnpm test',
      blob: '😀'.repeat(1200),
    },
  });
  assert.equal(response.status, 201);

  const events = await getEvents();
  const event = events.events[0] as Record<string, unknown>;

  assert.equal(event.payload_truncated, 1);
  assert.ok(Buffer.byteLength(String(event.metadata), 'utf8') <= 1024);

  const metadata = JSON.parse(String(event.metadata)) as {
    _truncated: boolean;
    command?: string;
  };
  assert.equal(metadata._truncated, true);
  assert.equal(metadata.command, 'pnpm test');
});

test('a prompt over the cap keeps its opening words, so a Codex app job is still recognized', async () => {
  const prompt = `Generate a concise, single-line task title of at most 36 characters. ${'x'.repeat(4000)}`;
  const response = await postJson(`${baseUrl}/api/events`, {
    session_id: 'codex-app-job-big',
    agent_type: 'codex',
    event_type: 'user_prompt',
    source: 'otel',
    metadata: { message: prompt },
  });
  assert.equal(response.status, 201);

  const event = (await getEvents()).events.find(row => (row as { session_id: string }).session_id === 'codex-app-job-big') as Record<string, unknown>;
  assert.equal(event.payload_truncated, 1);
  assert.ok(Buffer.byteLength(String(event.metadata), 'utf8') <= 1024);
  const metadata = JSON.parse(String(event.metadata)) as { message?: string };
  assert.ok(metadata.message?.startsWith('Generate a concise, single-line task title'), String(event.metadata));
});

test('turn_end transitions live sessions to idle across all agents without ended_at, and subsequent events reactivate', async () => {
  for (const agentType of ['claude_code', 'codex', 'antigravity']) {
    const sessionId = `session-turn-end-${agentType}`;

    await postJson(`${baseUrl}/api/events`, {
      session_id: sessionId,
      agent_type: agentType,
      event_type: 'session_start',
      source: 'hook',
    });
    const turnEndRes = await postJson(`${baseUrl}/api/events`, {
      session_id: sessionId,
      agent_type: agentType,
      event_type: 'turn_end',
      source: 'hook',
    });
    assert.equal(turnEndRes.status, 201);

    const idleRes = await fetch(`${baseUrl}/api/v2/monitor/sessions?limit=0`);
    assert.equal(idleRes.status, 200);
    const idleBody = await idleRes.json() as { sessions: Array<{ id: string; status: string; ended_at: string | null }> };
    const idled = idleBody.sessions.find(item => item.id === sessionId);
    assert.ok(idled);
    assert.equal(idled.status, 'idle');
    assert.equal(idled.ended_at, null);

    await postJson(`${baseUrl}/api/events`, {
      session_id: sessionId,
      agent_type: agentType,
      event_type: 'tool_use',
      tool_name: 'Read',
      source: 'hook',
    });

    const activeRes = await fetch(`${baseUrl}/api/v2/monitor/sessions?limit=0`);
    assert.equal(activeRes.status, 200);
    const activeBody = await activeRes.json() as { sessions: Array<{ id: string; status: string }> };
    const reactivated = activeBody.sessions.find(item => item.id === sessionId);
    assert.ok(reactivated);
    assert.equal(reactivated.status, 'active');
  }
});

test('session_end ends live sessions uniformly across all agents including claude_code', async () => {
  for (const agentType of ['claude_code', 'codex', 'antigravity']) {
    const sessionId = `session-ended-uniform-${agentType}`;

    await postJson(`${baseUrl}/api/events`, {
      session_id: sessionId,
      agent_type: agentType,
      event_type: 'session_start',
      source: 'hook',
    });
    await postJson(`${baseUrl}/api/events`, {
      session_id: sessionId,
      agent_type: agentType,
      event_type: 'session_end',
      source: 'hook',
    });

    const allRes = await fetch(`${baseUrl}/api/v2/monitor/sessions?limit=0`);
    assert.equal(allRes.status, 200);
    const body = await allRes.json() as { sessions: Array<{ id: string; status: string; ended_at: string | null }> };
    const ended = body.sessions.find(item => item.id === sessionId);
    assert.ok(ended);
    assert.equal(ended.status, 'ended');
    assert.notEqual(ended.ended_at, null);
  }
});

test('stale idle sessions are finalized to ended on read even with ended_at already set', async () => {
  const sessionId = 'session-stale-idle';
  await postJson(`${baseUrl}/api/events`, {
    session_id: sessionId,
    agent_type: 'claude_code',
    event_type: 'tool_use',
  });

  if (!getDb) throw new Error('Database not initialized');
  getDb().exec(`
    UPDATE sessions
    SET status = 'idle',
        last_event_at = '2000-01-01 00:00:00',
        ended_at = '2020-01-01 00:00:00'
    WHERE id = '${sessionId}'
  `);

  const liveRes = await fetch(`${baseUrl}/api/v2/monitor/sessions?exclude_status=ended&limit=0`);
  assert.equal(liveRes.status, 200);
  const liveBody = await liveRes.json() as { sessions: Array<{ id: string }> };
  assert.ok(!liveBody.sessions.some(s => s.id === sessionId));

  const allRes = await fetch(`${baseUrl}/api/v2/monitor/sessions?limit=0`);
  assert.equal(allRes.status, 200);
  const allBody = await allRes.json() as { sessions: Array<{ id: string; status: string }> };
  const session = allBody.sessions.find(s => s.id === sessionId);
  assert.ok(session);
  assert.equal(session.status, 'ended');
});

test('GET /api/v2/monitor/sessions supports limit=0 as unbounded', async () => {
  for (let i = 0; i < 3; i += 1) {
    const response = await postJson(`${baseUrl}/api/events`, {
      session_id: `session-unbounded-${i}`,
      agent_type: 'claude_code',
      event_type: 'tool_use',
    });
    assert.equal(response.status, 201);
  }

  const limitedRes = await fetch(`${baseUrl}/api/v2/monitor/sessions?exclude_status=ended&limit=1`);
  assert.equal(limitedRes.status, 200);
  const limitedBody = await limitedRes.json() as { sessions: Array<{ id: string }> };
  assert.equal(limitedBody.sessions.length, 1);

  const unboundedRes = await fetch(`${baseUrl}/api/v2/monitor/sessions?exclude_status=ended&limit=0`);
  assert.equal(unboundedRes.status, 200);
  const unboundedBody = await unboundedRes.json() as { sessions: Array<{ id: string }> };
  assert.equal(unboundedBody.sessions.length, 3);
});

test('GET /api/v2/monitor/sessions ignores malformed JSON metadata rows', async () => {
  const sessionId = 'session-malformed-json';
  const ingestRes = await postJson(`${baseUrl}/api/events`, {
    session_id: sessionId,
    agent_type: 'claude_code',
    event_type: 'tool_use',
    tool_name: 'Edit',
    metadata: { file_path: 'src/file.ts', lines_added: 3, lines_removed: 1 },
  });
  assert.equal(ingestRes.status, 201);

  if (!getDb) throw new Error('Database not initialized');
  getDb().exec(`UPDATE events SET metadata = '{"broken":' WHERE session_id = '${sessionId}'`);

  const sessionsRes = await fetch(`${baseUrl}/api/v2/monitor/sessions?limit=10`);
  assert.equal(sessionsRes.status, 200);
  const sessionsBody = await sessionsRes.json() as { sessions: Array<{ id: string }> };
  assert.ok(sessionsBody.sessions.some(session => session.id === sessionId));

  const detailRes = await fetch(`${baseUrl}/api/v2/monitor/sessions/${sessionId}`);
  assert.equal(detailRes.status, 200);
  const detailBody = await detailRes.json() as { session: { id: string } };
  assert.equal(detailBody.session.id, sessionId);
});

test('initSchema preserves legacy invalid metadata by JSON-encoding full raw value', async () => {
  const sessionId = 'session-migration-preserve-invalid-json';
  const legacyRawMetadata = 'legacy metadata text not json {foo:bar';
  const ingestRes = await postJson(`${baseUrl}/api/events`, {
    session_id: sessionId,
    agent_type: 'claude_code',
    event_type: 'tool_use',
    tool_name: 'Edit',
    metadata: { command: 'echo hi' },
  });
  assert.equal(ingestRes.status, 201);

  if (!getDb) throw new Error('Database not initialized');
  getDb().exec(`
    UPDATE events
    SET metadata = '${legacyRawMetadata}', payload_truncated = 0
    WHERE session_id = '${sessionId}';
    PRAGMA user_version = 30;
  `);

  const { initSchema } = await import('../src/db/schema.js');
  initSchema();

  const events = await getEvents();
  const migrated = events.events.find(evt => evt.session_id === sessionId) as Record<string, unknown> | undefined;
  assert.ok(migrated);
  assert.equal(migrated.payload_truncated, 0);
  assert.equal(JSON.parse(String(migrated.metadata)), legacyRawMetadata);
});

test('recent import events remain visible as live sessions', async () => {
  const sessionId = 'session-recent-import-live';
  const nowIso = new Date().toISOString();
  const response = await postJson(`${baseUrl}/api/events`, {
    session_id: sessionId,
    agent_type: 'codex',
    event_type: 'llm_response',
    source: 'import',
    client_timestamp: nowIso,
  });
  assert.equal(response.status, 201);

  const sessionsRes = await fetch(`${baseUrl}/api/v2/monitor/sessions?exclude_status=ended&limit=0`);
  assert.equal(sessionsRes.status, 200);
  const sessionsBody = await sessionsRes.json() as { sessions: Array<{ id: string; status: string }> };
  const session = sessionsBody.sessions.find(s => s.id === sessionId);
  assert.ok(session);
  assert.notEqual(session.status, 'ended');
});

test('historical import events are finalized as ended', async () => {
  const sessionId = 'session-old-import-ended';
  const oldIso = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  const response = await postJson(`${baseUrl}/api/events`, {
    session_id: sessionId,
    agent_type: 'codex',
    event_type: 'llm_response',
    source: 'import',
    client_timestamp: oldIso,
  });
  assert.equal(response.status, 201);

  const allRes = await fetch(`${baseUrl}/api/v2/monitor/sessions?limit=0`);
  assert.equal(allRes.status, 200);
  const allBody = await allRes.json() as { sessions: Array<{ id: string; status: string }> };
  const session = allBody.sessions.find(s => s.id === sessionId);
  assert.ok(session);
  assert.equal(session.status, 'ended');

  const liveRes = await fetch(`${baseUrl}/api/v2/monitor/sessions?exclude_status=ended&limit=0`);
  assert.equal(liveRes.status, 200);
  const liveBody = await liveRes.json() as { sessions: Array<{ id: string }> };
  assert.ok(!liveBody.sessions.some(s => s.id === sessionId));
});

test('recent import session_end does not force session to ended', async () => {
  const sessionId = 'session-import-recent-end';
  const nowIso = new Date().toISOString();
  const response = await postJson(`${baseUrl}/api/events`, {
    session_id: sessionId,
    agent_type: 'codex',
    event_type: 'session_end',
    source: 'import',
    client_timestamp: nowIso,
  });
  assert.equal(response.status, 201);

  const liveRes = await fetch(`${baseUrl}/api/v2/monitor/sessions?exclude_status=ended&limit=0`);
  assert.equal(liveRes.status, 200);
  const liveBody = await liveRes.json() as { sessions: Array<{ id: string; status: string }> };
  const session = liveBody.sessions.find(s => s.id === sessionId);
  assert.ok(session);
  assert.notEqual(session.status, 'ended');
});

test('duplicate session_end does not re-end an active session', async () => {
  const sessionId = 'session-dup-session-end';
  const endEventId = 'evt-dup-session-end-1';

  const firstEndRes = await postJson(`${baseUrl}/api/events`, {
    event_id: endEventId,
    session_id: sessionId,
    agent_type: 'codex',
    event_type: 'session_end',
  });
  assert.equal(firstEndRes.status, 201);

  const reactivateRes = await postJson(`${baseUrl}/api/events`, {
    session_id: sessionId,
    agent_type: 'codex',
    event_type: 'tool_use',
    tool_name: 'Read',
  });
  assert.equal(reactivateRes.status, 201);

  const duplicateEndRes = await postJson(`${baseUrl}/api/events`, {
    event_id: endEventId,
    session_id: sessionId,
    agent_type: 'codex',
    event_type: 'session_end',
  });
  assert.equal(duplicateEndRes.status, 200);
  const duplicateBody = await duplicateEndRes.json() as { duplicates: number };
  assert.equal(duplicateBody.duplicates, 1);

  const allRes = await fetch(`${baseUrl}/api/v2/monitor/sessions?limit=0`);
  assert.equal(allRes.status, 200);
  const allBody = await allRes.json() as { sessions: Array<{ id: string; status: string }> };
  const session = allBody.sessions.find(s => s.id === sessionId);
  assert.ok(session);
  assert.equal(session.status, 'active');
});

test('SSE enforces max clients and cleans up disconnected clients', async () => {
  const sseController = new AbortController();
  const first = await fetch(`${baseUrl}/api/stream`, {
    signal: sseController.signal,
    headers: { Accept: 'text/event-stream' },
  });
  assert.equal(first.status, 200);
  assert.match(first.headers.get('content-type') || '', /text\/event-stream/);

  const blocked = await fetch(`${baseUrl}/api/stream`, {
    headers: { Accept: 'text/event-stream' },
  });
  assert.equal(blocked.status, 503);
  const blockedBody = await blocked.json() as { error: string; max_clients: number };
  assert.equal(blockedBody.error, 'SSE client limit reached');
  assert.equal(blockedBody.max_clients, 1);

  const healthWhileOpen = await getHealth();
  assert.equal(healthWhileOpen.sse_clients, 1);

  sseController.abort();
  try {
    await first.body?.cancel();
  } catch {
    // WHY: Aborting the request can close the stream before explicit cancellation reaches it.
  }

  let closed = false;
  for (let i = 0; i < 20; i += 1) {
    const health = await getHealth();
    if (health.sse_clients === 0) {
      closed = true;
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(closed, true);
});

test('POST /api/events preserves source field through normalization', async () => {
  const response = await postJson(`${baseUrl}/api/events`, {
    session_id: 'session-source',
    agent_type: 'claude_code',
    event_type: 'tool_use',
    tool_name: 'Bash',
    source: 'hook',
  });
  assert.equal(response.status, 201);

  const events = await getEvents();
  assert.equal(events.total, 1);
  assert.equal(events.events[0].source, 'hook');
});
