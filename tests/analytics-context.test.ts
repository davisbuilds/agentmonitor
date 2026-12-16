import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-context-'));
process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'test.db');
process.env.AGENTMONITOR_TIMEZONE = 'UTC';
const { getDb, closeDb } = await import('../src/db/connection.js');
const { initSchema } = await import('../src/db/schema.js');
const queries = await import('../src/db/v2-queries.js');

after(() => {
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

initSchema();
const db = getDb();
assert.equal(db.name, process.env.AGENTMONITOR_DB_PATH);

const session = db.prepare(`INSERT INTO browsing_sessions
  (id, agent, integration_mode, project, title, started_at, message_count, user_message_count, parent_session_id, relationship_type)
  VALUES (?, ?, ?, 'demo', ?, ?, 10, 1, ?, ?)`);
const insertEvent = db.prepare(`INSERT INTO events
  (event_id, session_id, agent_type, event_type, tokens_in, tokens_out, cache_read_tokens, cache_write_tokens, client_timestamp, metadata, source)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
let sequence = 0;

interface RequestRow {
  input?: number; cacheRead?: number; cacheWrite?: number; output?: number;
  metadata?: Record<string, unknown>; source?: string; eventType?: string;
}

/** Record a session's requests a minute apart, in the order given. */
function requests(sessionId: string, agentType: string, startedAt: string, rows: RequestRow[]): void {
  const start = Date.parse(startedAt);
  rows.forEach((row, index) => {
    insertEvent.run(
      `evt-${sequence++}`, sessionId, agentType, row.eventType ?? 'llm_response',
      row.input ?? 0, row.output ?? 50, row.cacheRead ?? 0, row.cacheWrite ?? 0,
      new Date(start + (index + 1) * 60_000).toISOString(), JSON.stringify(row.metadata ?? {}), row.source ?? 'import',
    );
  });
}

session.run('c1', 'claude', 'claude-jsonl', 'Backlog sweep', '2026-03-02T10:00:00Z', null, null);
requests('c1', 'claude_code', '2026-03-02T10:00:00Z', [
  { input: 1_000, cacheWrite: 39_000 },
  { input: 10, cacheRead: 40_000, cacheWrite: 59_990 },
  { input: 10, cacheRead: 50_000, metadata: { agent_id: 'reviewer' } },
  { input: 10, cacheRead: 250_000, cacheWrite: 49_990 },
  { input: 10, cacheRead: 99_990 },
  { eventType: 'tool_use', input: 900_000 },
  { output: 400 },
]);

session.run('c2', 'claude', 'claude-jsonl', 'Quick fix', '2026-03-02T12:00:00Z', null, null);
requests('c2', 'claude_code', '2026-03-02T12:00:00Z', [
  { input: 50_000 }, { input: 10, cacheRead: 59_990 }, { input: 10, cacheRead: 79_990 },
]);

session.run('c3', 'claude', 'claude-jsonl', 'Investigation', '2026-03-04T10:00:00Z', null, null);
requests('c3', 'claude_code', '2026-03-04T10:00:00Z', [
  { input: 60_000 }, { input: 10, cacheRead: 119_990 }, { input: 10, cacheRead: 199_990 },
]);

session.run('c-short', 'claude', 'claude-jsonl', 'One-shot', '2026-03-03T08:00:00Z', null, null);
requests('c-short', 'claude_code', '2026-03-03T08:00:00Z', [{ input: 30_000 }, { input: 10, cacheRead: 30_990 }]);

session.run('c-hook', 'claude', 'claude-hook', null, '2026-03-03T09:00:00Z', null, null);
requests('c-hook', 'claude_code', '2026-03-03T09:00:00Z', [
  { input: 70_000, source: 'api' }, { input: 80_000, source: 'api' }, { input: 90_000, source: 'api' },
]);

session.run('c-sub', 'claude', 'claude-jsonl', null, '2026-03-02T10:05:00Z', 'c1', 'subagent');
requests('c-sub', 'claude_code', '2026-03-02T10:05:00Z', [{ input: 500_000 }, { input: 600_000 }, { input: 700_000 }]);

session.run('x1', 'codex', 'codex-jsonl', 'Cross-repo work', '2026-03-03T09:00:00Z', null, 'conversation');
requests('x1', 'codex', '2026-03-03T09:00:00Z', [
  { input: 28_000 },
  { input: 5_000, cacheRead: 95_000 },
  { input: 2_000, cacheRead: 238_000, metadata: { _usage_source: 'request' } },
  { input: 1_000, cacheRead: 248_000, metadata: { _usage_source: 'compaction' } },
  { input: 20_000, cacheRead: 30_000, source: 'otel' },
  { input: 40_000 },
]);

session.run('x-internal', 'codex', 'codex-jsonl', null, '2026-03-03T09:30:00Z', null, 'internal');
requests('x-internal', 'codex', '2026-03-03T09:30:00Z', [{ input: 900_000 }, { input: 900_000 }, { input: 900_000 }]);

session.run('x-otel', 'codex', 'codex-otel', null, '2026-03-03T11:00:00Z', null, null);

session.run('c-old', 'claude', 'claude-jsonl', 'Before the range', '2026-02-10T10:00:00Z', null, null);
requests('c-old', 'claude_code', '2026-02-10T10:00:00Z', [{ input: 999_000 }, { input: 999_000 }, { input: 999_000 }]);

const insertMessage = db.prepare('INSERT INTO messages (session_id, ordinal, role, content, content_length) VALUES (?, ?, ?, ?, ?)');
function messages(sessionId: string, rows: Array<[role: string, blocks: unknown[]]>): void {
  rows.forEach(([role, blocks], index) => {
    const content = JSON.stringify(blocks);
    insertMessage.run(sessionId, index, role, content, content.length);
  });
}
const words = (count: number) => 'x'.repeat(count);

messages('c1', [
  ['user', [{ type: 'text', text: words(1_600) }]],
  ['assistant', [{ type: 'text', text: words(40) }, { type: 'thinking', thinking: words(60) }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: words(286) } }]],
  ['user', [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: words(573) }] }]],
]);
messages('x1', [
  ['developer', [{ type: 'text', text: `<skills_instructions>${words(5_579)}` }]],
  ['user', [{ type: 'text', text: `# AGENTS.md instructions${words(2_776)}` }, { type: 'text', text: words(1_400) }]],
  ['assistant', [
    { type: 'tool_use', id: 't2', name: 'exec', input: words(250) },
    { type: 'tool_result', tool_use_id: 't2', content: 'é'.repeat(100), output_bytes: 1_000 },
    { type: 'tool_result', tool_use_id: 't3', content: '', output_bytes: 250 },
  ]],
]);

const range = { date_from: '2026-03-02', date_to: '2026-03-05' };
const byAgent = (params: Record<string, string> = range) =>
  Object.fromEntries(queries.getAnalyticsContext(params).agents.map(row => [row.agent, row]));

test('a session is its first request and its largest, from the usage its transcript import recorded', () => {
  const result = queries.getAnalyticsContext(range);
  assert.equal(result.min_requests, 3);
  const { claude, codex } = byAgent();

  assert.deepEqual(claude.largest.map(row => [row.id, row.title, row.startup_tokens, row.peak_tokens, row.requests]), [
    ['c1', 'Backlog sweep', 40_000, 300_000, 4],
    ['c3', 'Investigation', 60_000, 200_000, 3],
    ['c2', 'Quick fix', 50_000, 80_000, 3],
  ]);
  assert.deepEqual(codex.largest.map(row => [row.id, row.startup_tokens, row.peak_tokens, row.requests]), [
    ['x1', 28_000, 240_000, 4],
  ]);
});

test('sizes are spread per agent over the started sessions with enough requests', () => {
  const { claude, codex } = byAgent();
  assert.deepEqual([claude.sessions, claude.short_sessions, claude.unobservable_sessions], [3, 1, 1]);
  assert.deepEqual(claude.startup_tokens, { p25: 40_000, median: 50_000, p75: 60_000 });
  assert.deepEqual(claude.peak_tokens, { p25: 80_000, median: 200_000, p75: 300_000 });

  assert.deepEqual([codex.sessions, codex.short_sessions, codex.unobservable_sessions], [1, 0, 1]);
  assert.deepEqual(codex.startup_tokens, { p25: 28_000, median: 28_000, p75: 28_000 });
  assert.deepEqual(codex.peak_tokens, { p25: 240_000, median: 240_000, p75: 240_000 });
});

test('start-up is charted on every day of the range, by the day a session started', () => {
  const { claude, codex } = byAgent();
  assert.deepEqual(claude.daily, [
    { date: '2026-03-02', sessions: 2, median_startup_tokens: 40_000 },
    { date: '2026-03-03', sessions: 0, median_startup_tokens: null },
    { date: '2026-03-04', sessions: 1, median_startup_tokens: 60_000 },
    { date: '2026-03-05', sessions: 0, median_startup_tokens: null },
  ]);
  assert.deepEqual(codex.daily.filter(day => day.sessions > 0), [{ date: '2026-03-03', sessions: 1, median_startup_tokens: 28_000 }]);
});

test('an agent whose sessions recorded no request sizes is listed with none measured', () => {
  const { codex } = byAgent({ date_from: '2026-03-03', date_to: '2026-03-03', agent: 'codex', project: 'demo' });
  assert.equal(codex.sessions, 1);
  db.prepare("UPDATE browsing_sessions SET project = 'other' WHERE id = 'x1'").run();
  try {
    const only = byAgent({ ...range, project: 'demo' }).codex;
    assert.deepEqual([only.sessions, only.unobservable_sessions, only.startup_tokens, only.peak_tokens, only.largest], [0, 1, null, null, []]);
  } finally {
    db.prepare("UPDATE browsing_sessions SET project = 'demo' WHERE id = 'x1'").run();
  }
});

test('composition reads the stored message blocks of the measured sessions', () => {
  const { claude, codex } = byAgent();
  assert.equal(claude.composition?.sessions, 1);
  assert.deepEqual(claude.composition?.startup, { instructions: null, skills: null, memory: null, prompt: 0.01, rest: 0.99 });
  assert.deepEqual(claude.composition?.growth, { user: 0, assistant: 0.1, tool_calls: 0.3, tool_output: 0.6, harness: 0 });

  assert.deepEqual(codex.composition?.startup, { instructions: 0.025, skills: 0.05, memory: null, prompt: 0.0125, rest: 0.9125 });
  assert.deepEqual(codex.composition?.growth, { user: 0, assistant: 0, tool_calls: 0.25, tool_output: 0.75, harness: 0 });

  const none = byAgent({ ...range, agent: 'claude', date_from: '2026-03-04' }).claude;
  assert.equal(none.sessions, 1);
  assert.equal(none.composition, null);
});

test('the agent filter keeps one agent', () => {
  assert.deepEqual(queries.getAnalyticsContext({ ...range, agent: 'codex' }).agents.map(row => row.agent), ['codex']);
});
