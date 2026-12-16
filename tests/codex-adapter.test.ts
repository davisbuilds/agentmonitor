import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import type { EventRow } from '../src/db/queries.js';

let tempDir = '';
/* eslint-disable @typescript-eslint/consistent-type-imports */
let getDb: typeof import('../src/db/connection.js').getDb;
let closeDb: typeof import('../src/db/connection.js').closeDb;
let initSchema: typeof import('../src/db/schema.js').initSchema;
let normalizeCodexExporterRecord: typeof import('../src/live/codex-adapter.js').normalizeCodexExporterRecord;
let syncCodexLiveSession: typeof import('../src/live/codex-adapter.js').syncCodexLiveSession;
let syncCodexSummaryLiveEvent: typeof import('../src/live/codex-adapter.js').syncCodexSummaryLiveEvent;
let parseCodexSessionMessages: typeof import('../src/parser/codex-sessions.js').parseCodexSessionMessages;
let config: typeof import('../src/config.js').config;
/* eslint-enable @typescript-eslint/consistent-type-imports */

before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-live-codex-'));
  process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'test.db');

  const dbModule = await import('../src/db/connection.js');
  getDb = dbModule.getDb;
  closeDb = dbModule.closeDb;
  ({ initSchema } = await import('../src/db/schema.js'));
  ({ normalizeCodexExporterRecord, syncCodexLiveSession, syncCodexSummaryLiveEvent } = await import('../src/live/codex-adapter.js'));
  ({ parseCodexSessionMessages } = await import('../src/parser/codex-sessions.js'));
  ({ config } = await import('../src/config.js'));

  initSchema();
});

after(() => {
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function makeEventRow(overrides: Partial<EventRow> & Pick<EventRow, 'id' | 'session_id' | 'event_type'>): EventRow {
  return {
    id: overrides.id,
    event_id: overrides.event_id ?? `evt-${overrides.id}`,
    schema_version: overrides.schema_version ?? 1,
    session_id: overrides.session_id,
    agent_type: overrides.agent_type ?? 'codex',
    event_type: overrides.event_type,
    tool_name: overrides.tool_name ?? null,
    status: overrides.status ?? 'success',
    tokens_in: overrides.tokens_in ?? 0,
    tokens_out: overrides.tokens_out ?? 0,
    branch: overrides.branch ?? null,
    project: overrides.project ?? '/Users/example/Dev/agentmonitor',
    duration_ms: overrides.duration_ms ?? null,
    created_at: overrides.created_at ?? '2026-03-24 12:00:00',
    client_timestamp: overrides.client_timestamp ?? '2026-03-24T12:00:00.000Z',
    metadata: overrides.metadata ?? '{}',
    payload_truncated: overrides.payload_truncated ?? 0,
    model: overrides.model ?? null,
    cost_usd: overrides.cost_usd ?? null,
    cache_read_tokens: overrides.cache_read_tokens ?? 0,
    cache_write_tokens: overrides.cache_write_tokens ?? 0,
    source: overrides.source ?? 'otel',
  };
}

test('summary projections mark database fallback time as UTC without guessing client offsets', () => {
  const db = getDb();
  for (const [index, clientTimestamp, expected] of [
    [0, null, '2026-03-24T12:00:00Z'],
    [1, '2026-03-24T08:00:00-04:00', '2026-03-24T08:00:00-04:00'],
    [2, '2026-03-24 08:00:00', '2026-03-24 08:00:00'],
  ] as const) {
    const row = makeEventRow({
      id: 900 + index, session_id: `timestamp-control-${index}`, event_type: 'user_prompt',
      created_at: '2026-03-24 12:00:00', metadata: JSON.stringify({ message: 'fixture' }),
    });
    // WHY: The fixture builder replaces null with its default, so assign null after construction to
    // exercise it.
    row.client_timestamp = clientTimestamp;
    const result = syncCodexSummaryLiveEvent(db, row);
    assert.equal(result.last_item_at, expected);
    const session = db.prepare('SELECT started_at FROM browsing_sessions WHERE id = ?')
      .get(row.session_id) as { started_at: string };
    const turn = db.prepare('SELECT started_at FROM session_turns WHERE session_id = ?')
      .get(row.session_id) as { started_at: string };
    const item = db.prepare('SELECT created_at FROM session_items WHERE session_id = ?')
      .get(row.session_id) as { created_at: string };
    assert.equal(session.started_at, expected);
    assert.equal(turn.started_at, expected);
    assert.equal(item.created_at, expected);
  }
});

test('syncCodexSummaryLiveEvent creates summary session, turn, and user item for OTEL prompt events', () => {
  const db = getDb();
  const row = makeEventRow({
    id: 1,
    session_id: 'codex-summary-001',
    event_type: 'user_prompt',
    metadata: JSON.stringify({ message: 'Summarize the flaky test failures' }),
  });

  const result = syncCodexSummaryLiveEvent(db, row);

  assert.equal(result.inserted_turns, 1);
  assert.equal(result.inserted_items, 1);
  assert.equal(result.fidelity, 'summary');
  assert.equal(result.integration_mode, 'codex-otel');

  const session = db.prepare(`
    SELECT first_message, integration_mode, fidelity, capabilities_json, message_count, user_message_count
    FROM browsing_sessions WHERE id = ?
  `).get('codex-summary-001') as {
    first_message: string;
    integration_mode: string;
    fidelity: string;
    capabilities_json: string | null;
    message_count: number;
    user_message_count: number;
  };
  const turn = db.prepare('SELECT source_turn_id, title FROM session_turns WHERE session_id = ?').get('codex-summary-001') as {
    source_turn_id: string;
    title: string;
  };
  const item = db.prepare('SELECT kind, payload_json FROM session_items WHERE session_id = ?').get('codex-summary-001') as {
    kind: string;
    payload_json: string;
  };

  assert.equal(session.first_message, 'Summarize the flaky test failures');
  assert.equal(session.integration_mode, 'codex-otel');
  assert.equal(session.fidelity, 'summary');
  assert.deepEqual(JSON.parse(session.capabilities_json ?? '{}'), {
    history: 'none',
    search: 'none',
    tool_analytics: 'none',
    live_items: 'summary',
  });
  assert.equal(session.message_count, 1);
  assert.equal(session.user_message_count, 1);
  assert.equal(turn.source_turn_id, 'evt-1');
  assert.equal(turn.title, 'Summarize the flaky test failures');
  assert.equal(item.kind, 'user_message');
  assert.deepEqual(JSON.parse(item.payload_json), { text: 'Summarize the flaky test failures' });
});

test('syncCodexSummaryLiveEvent redacts tool arguments when capture is disabled', () => {
  const db = getDb();
  const row = makeEventRow({
    id: 2,
    session_id: 'codex-summary-002',
    event_type: 'tool_use',
    tool_name: 'shell',
    metadata: JSON.stringify({ command: 'cat ~/.ssh/config', cwd: '/tmp' }),
  });

  const result = syncCodexSummaryLiveEvent(db, row, {
    privacyPolicy: {
      capturePrompts: true,
      captureReasoning: true,
      captureToolArguments: false,
      diffPayloadMaxBytes: 1024,
    },
  });

  assert.equal(result.inserted_items, 1);

  const item = db.prepare('SELECT kind, payload_json FROM session_items WHERE session_id = ?').get('codex-summary-002') as {
    kind: string;
    payload_json: string;
  };
  const payload = JSON.parse(item.payload_json) as {
    tool_name?: string;
    input?: unknown;
    input_redacted?: boolean;
  };

  assert.equal(item.kind, 'tool_call');
  assert.equal(payload.tool_name, 'shell');
  assert.deepEqual(payload.input, { redacted: true });
  assert.equal(payload.input_redacted, true);
});

test('syncCodexSummaryLiveEvent materializes tool_result items for codex.tool_result metadata', () => {
  const db = getDb();
  const row = makeEventRow({
    id: 3,
    session_id: 'codex-summary-003',
    event_type: 'tool_use',
    tool_name: 'shell',
    status: 'error',
    metadata: JSON.stringify({
      otel_event_name: 'codex.tool_result',
      call_id: 'call-xyz',
      output: 'permission denied',
      success: false,
    }),
  });

  const result = syncCodexSummaryLiveEvent(db, row);
  assert.equal(result.inserted_items, 1);

  const item = db.prepare('SELECT kind, payload_json FROM session_items WHERE session_id = ?').get('codex-summary-003') as {
    kind: string;
    payload_json: string;
  };
  const payload = JSON.parse(item.payload_json) as {
    tool_name?: string;
    output?: string;
    success?: boolean;
  };

  assert.equal(item.kind, 'tool_result');
  assert.equal(payload.tool_name, 'shell');
  assert.equal(payload.output, 'permission denied');
  assert.equal(payload.success, false);
});

test('syncCodexSummaryLiveEvent materializes assistant messages for codex response items', () => {
  const db = getDb();
  const row = makeEventRow({
    id: 4,
    session_id: 'codex-summary-004',
    event_type: 'response',
    metadata: JSON.stringify({
      otel_event_name: 'codex.response',
      response_item_type: 'message_from_assistant',
      content_preview: 'Pinned the Node runtime and updated the docs.',
    }),
  });

  const result = syncCodexSummaryLiveEvent(db, row);
  assert.equal(result.inserted_items, 1);

  const item = db.prepare('SELECT kind, payload_json FROM session_items WHERE session_id = ?').get('codex-summary-004') as {
    kind: string;
    payload_json: string;
  };
  const payload = JSON.parse(item.payload_json) as {
    text?: string;
    item_type?: string;
  };

  assert.equal(item.kind, 'assistant_message');
  assert.equal(payload.text, 'Pinned the Node runtime and updated the docs.');
  assert.equal(payload.item_type, 'message_from_assistant');
});

test('syncCodexSummaryLiveEvent creates no turns for requests or reasoning without text', () => {
  const db = getDb();
  const empty = makeEventRow({
    id: 41,
    session_id: 'codex-summary-reasoning',
    event_type: 'response',
    metadata: JSON.stringify({ otel_event_name: 'codex.response', response_item_type: 'reasoning' }),
  });
  const withText = makeEventRow({
    id: 42,
    session_id: 'codex-summary-reasoning',
    event_type: 'response',
    metadata: JSON.stringify({
      otel_event_name: 'codex.response',
      response_item_type: 'reasoning',
      content_preview: 'Checking the lockfile first.',
    }),
  });

  const request = makeEventRow({ id: 43, session_id: empty.session_id, event_type: 'llm_request' });
  for (const row of [request, empty]) {
    const result = syncCodexSummaryLiveEvent(db, row);
    assert.deepEqual([result.inserted_items, result.inserted_turns], [0, 0]);
  }
  const projected = syncCodexSummaryLiveEvent(db, withText);
  assert.deepEqual([projected.inserted_items, projected.inserted_turns], [1, 1]);
  assert.deepEqual(
    db.prepare('SELECT source_turn_id FROM session_turns WHERE session_id = ?').pluck().all(empty.session_id),
    [withText.event_id],
  );
  const items = db.prepare('SELECT kind, payload_json FROM session_items WHERE session_id = ?').all('codex-summary-reasoning') as Array<{
    kind: string;
    payload_json: string;
  }>;
  assert.deepEqual(items.map(item => [item.kind, (JSON.parse(item.payload_json) as { text?: string }).text]), [
    ['reasoning', 'Checking the lockfile first.'],
  ]);
});

test('syncCodexSummaryLiveEvent clears stale ended_at when live OTEL activity resumes', () => {
  const db = getDb();
  const endedRow = makeEventRow({
    id: 5,
    session_id: 'codex-summary-005',
    event_type: 'session_end',
    source: 'otel',
    client_timestamp: '2026-03-24T12:00:00.000Z',
  });
  const liveRow = makeEventRow({
    id: 6,
    session_id: 'codex-summary-005',
    event_type: 'tool_use',
    source: 'otel',
    tool_name: 'exec_command',
    created_at: '2026-03-24 12:01:00',
    client_timestamp: new Date().toISOString(),
    metadata: JSON.stringify({
      otel_event_name: 'codex.tool_decision',
      arguments: { cmd: 'pwd' },
    }),
  });

  syncCodexSummaryLiveEvent(db, endedRow);
  syncCodexSummaryLiveEvent(db, liveRow);

  const session = db.prepare(`
    SELECT ended_at, live_status, integration_mode
    FROM browsing_sessions
    WHERE id = ?
  `).get('codex-summary-005') as {
    ended_at: string | null;
    live_status: string;
    integration_mode: string;
  };

  assert.equal(session.ended_at, null);
  assert.equal(session.live_status, 'live');
  assert.equal(session.integration_mode, 'codex-otel');
});

test('syncCodexSummaryLiveEvent projects turn_end as a status item without stamping ended_at', () => {
  const db = getDb();
  const nowIso = new Date().toISOString();
  const turnEndRow = makeEventRow({
    id: 7,
    event_id: 'codex-turn-end-007',
    session_id: 'codex-summary-turn-end',
    event_type: 'turn_end',
    source: 'otel',
    client_timestamp: nowIso,
  });

  const result = syncCodexSummaryLiveEvent(db, turnEndRow);
  assert.equal(result.inserted_turns, 1);
  assert.equal(result.inserted_items, 1);
  assert.notEqual(result.live_status, 'ended');

  const session = db.prepare(`
    SELECT ended_at, live_status
    FROM browsing_sessions
    WHERE id = ?
  `).get('codex-summary-turn-end') as { ended_at: string | null; live_status: string };
  assert.equal(session.ended_at, null);
  assert.notEqual(session.live_status, 'ended');

  const turn = db.prepare(`
    SELECT title FROM session_turns WHERE session_id = ?
  `).get('codex-summary-turn-end') as { title: string };
  assert.equal(turn.title, 'Turn ended');

  const item = db.prepare(`
    SELECT kind, status FROM session_items WHERE session_id = ?
  `).get('codex-summary-turn-end') as { kind: string; status: string };
  assert.deepEqual(item, { kind: 'status_change', status: 'turn_end' });
});

test('normalizeCodexExporterRecord preserves reserved richer item kinds for future exporters', () => {
  const planItem = normalizeCodexExporterRecord({
    type: 'turn/plan/updated',
    id: 'plan-1',
    created_at: '2026-03-24T12:15:00.000Z',
    payload: {
      steps: [
        { label: 'Inspect telemetry', status: 'completed' },
        { label: 'Document exporter contract', status: 'in_progress' },
      ],
    },
  });
  const diffItem = normalizeCodexExporterRecord({
    type: 'turn/diff/updated',
    id: 'diff-1',
    created_at: '2026-03-24T12:16:00.000Z',
    payload: { files: [{ path: 'src/live/codex-adapter.ts' }] },
  });

  assert.deepEqual(planItem, {
    kind: 'plan_update',
    created_at: '2026-03-24T12:15:00.000Z',
    source_item_id: 'plan-1',
    status: undefined,
    payload: {
      steps: [
        { label: 'Inspect telemetry', status: 'completed' },
        { label: 'Document exporter contract', status: 'in_progress' },
      ],
    },
  });
  assert.deepEqual(diffItem, {
    kind: 'diff_snapshot',
    created_at: '2026-03-24T12:16:00.000Z',
    source_item_id: 'diff-1',
    status: undefined,
    payload: { files: [{ path: 'src/live/codex-adapter.ts' }] },
  });
});

test('OTEL prompts title the session with the first prompt that is not injected context', () => {
  const db = getDb();
  syncCodexSummaryLiveEvent(db, makeEventRow({
    id: 9101, session_id: 'codex-summary-title', event_type: 'user_prompt',
    metadata: JSON.stringify({ message: '<environment_context>\n  <cwd>/work</cwd>\n</environment_context>' }),
  }));
  syncCodexSummaryLiveEvent(db, makeEventRow({
    id: 9102, session_id: 'codex-summary-title', event_type: 'user_prompt',
    metadata: JSON.stringify({ message: '  Tidy the\n  release notes ' }),
  }));
  const session = db.prepare('SELECT first_message, relationship_type FROM browsing_sessions WHERE id = ?')
    .get('codex-summary-title') as { first_message: string | null; relationship_type: string | null };
  assert.deepEqual(session, { first_message: 'Tidy the release notes', relationship_type: null });
});

test('an auto-review approval thread is internal from its first event', () => {
  const db = getDb();
  syncCodexSummaryLiveEvent(db, makeEventRow({
    id: 9301, session_id: 'codex-auto-review-thread', event_type: 'session_start', model: 'codex-auto-review',
  }));
  const row = db.prepare('SELECT relationship_type FROM browsing_sessions WHERE id = ?')
    .get('codex-auto-review-thread') as { relationship_type: string | null };
  assert.equal(row.relationship_type, 'internal');
});

test("the Codex app's background-job threads are classified as internal", () => {
  const db = getDb();
  syncCodexSummaryLiveEvent(db, makeEventRow({
    id: 9201, session_id: 'codex-app-job', event_type: 'user_prompt',
    metadata: JSON.stringify({ message: 'Generate a concise, single-line task title of at most 36 characters.' }),
  }));
  syncCodexSummaryLiveEvent(db, makeEventRow({
    id: 9202, session_id: 'codex-app-job', event_type: 'llm_response', metadata: '{}',
  }));
  const row = db.prepare('SELECT relationship_type FROM browsing_sessions WHERE id = ?')
    .get('codex-app-job') as { relationship_type: string | null };
  assert.equal(row.relationship_type, 'internal');
});

test('Codex summary tool items keep no copy of their arguments when argument capture is off', () => {
  const db = getDb();
  const policy = {
    capturePrompts: true,
    captureReasoning: true,
    captureToolArguments: false,
    diffPayloadMaxBytes: 1024,
  };
  syncCodexSummaryLiveEvent(db, makeEventRow({
    id: 9101,
    session_id: 'codex-summary-args-off',
    event_type: 'tool_use',
    tool_name: 'exec_command',
    metadata: JSON.stringify({
      otel_event_name: 'codex.tool_decision',
      call_id: 'call-args-off',
      arguments: { cmd: 'secret-arguments-marker' },
      payload: { arguments: 'secret-nested-marker', decision: 'approved' },
    }),
  }), { privacyPolicy: policy });
  syncCodexSummaryLiveEvent(db, makeEventRow({
    id: 9102,
    session_id: 'codex-summary-args-off',
    event_type: 'response',
    metadata: JSON.stringify({
      response_item_type: 'local_shell_call',
      arguments: 'secret-shell-marker',
    }),
  }), { privacyPolicy: policy });

  const rows = db.prepare('SELECT kind, payload_json FROM session_items WHERE session_id = ? ORDER BY id')
    .all('codex-summary-args-off') as Array<{ kind: string; payload_json: string }>;
  assert.deepEqual(rows.map(row => row.kind), ['tool_call', 'command_execution']);
  for (const row of rows) {
    assert.doesNotMatch(row.payload_json, /secret-/);
    const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
    assert.equal(payload.input_redacted, true);
  }
  const decision = JSON.parse(rows[0]!.payload_json) as { payload?: { decision?: string } };
  assert.equal(decision.payload?.decision, 'approved');
});

test('a late Codex session_end older than the newest activity keeps the session open', () => {
  const db = getDb();
  const sessionId = 'codex-summary-stale-end';
  const newer = new Date().toISOString();
  syncCodexSummaryLiveEvent(db, makeEventRow({
    id: 9110, session_id: sessionId, event_type: 'user_prompt', client_timestamp: newer,
    metadata: JSON.stringify({ message: 'Keep going' }),
  }));
  const result = syncCodexSummaryLiveEvent(db, makeEventRow({
    id: 9111, session_id: sessionId, event_type: 'session_end',
    client_timestamp: new Date(Date.now() - 60_000).toISOString(),
  }));

  const session = db.prepare('SELECT live_status, ended_at, last_item_at FROM browsing_sessions WHERE id = ?')
    .get(sessionId) as { live_status: string; ended_at: string | null; last_item_at: string };
  assert.deepEqual(session, { live_status: 'live', ended_at: null, last_item_at: newer });
  assert.equal(result.live_status, 'live');
});

test('syncCodexLiveSession passes observed model into resolveContextWindow while preserving explicit codexDefault override', () => {
  const db = getDb();
  const jsonl = [
    JSON.stringify({
      type: 'session_meta',
      timestamp: '2026-07-07T10:00:00.000Z',
      payload: { id: 'codex-model-window-1', cwd: '/tmp/proj', timestamp: '2026-07-07T10:00:00.000Z' },
    }),
    JSON.stringify({
      type: 'turn_context',
      timestamp: '2026-07-07T10:00:01.000Z',
      payload: { cwd: '/tmp/proj', model: 'gpt-5.4' },
    }),
    JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-07-07T10:00:02.000Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 120_000, output_tokens: 500 },
        },
      },
    }),
  ].join('\n');

  const parsed = parseCodexSessionMessages(jsonl, 'codex-model-window-1');
  const originalDefault = config.contextWindow.codexDefault;
  try {
    config.contextWindow.codexDefault = 256_000;
    syncCodexLiveSession(db, parsed);
    const inferred = db.prepare('SELECT context_window_tokens FROM browsing_sessions WHERE id = ?')
      .get('codex-model-window-1') as { context_window_tokens: number | null };
    assert.equal(inferred.context_window_tokens, 1_050_000, 'gpt-5.4 infers 1.05M window when reportedWindow is absent');

    config.contextWindow.codexDefault = 512_000;
    syncCodexLiveSession(db, {
      ...parsed,
      metadata: { ...parsed.metadata, session_id: 'codex-model-window-override' },
    });
    const overridden = db.prepare('SELECT context_window_tokens FROM browsing_sessions WHERE id = ?')
      .get('codex-model-window-override') as { context_window_tokens: number | null };
    assert.equal(overridden.context_window_tokens, 512_000, 'explicit non-default codexDefault override still wins');
  } finally {
    config.contextWindow.codexDefault = originalDefault;
  }
});
