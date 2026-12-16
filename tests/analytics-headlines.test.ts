import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-analytics-headlines-'));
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

const codexId = '01990000-0000-7000-8000-000000000001';
const session = db.prepare(`INSERT INTO browsing_sessions
  (id, agent, integration_mode, project, started_at, message_count, user_message_count, parent_session_id, relationship_type)
  VALUES (?, ?, ?, 'demo', ?, ?, ?, ?, ?)`);
session.run('a', 'claude', 'claude-jsonl', '2026-03-02T10:00:00Z', 3, 2, null, null);
session.run('a-sub', 'claude', 'claude-jsonl', '2026-03-02T10:05:00Z', 2, 1, 'a', 'subagent');
session.run(codexId, 'codex', 'codex-jsonl', '2026-03-04T09:00:00Z', 2, 1, null, null);
session.run('p', 'claude', 'claude-jsonl', '2026-02-28T10:00:00Z', 2, 3, null, null);

const message = db.prepare(`INSERT INTO messages (session_id, ordinal, role, content, timestamp) VALUES (?, ?, 'assistant', '[]', ?)`);
const messages: Array<[string, string[]]> = [
  // WHY: A child running inside the parent’s interval does not add wall time.
  ['a', ['2026-03-02T10:00:00Z', '2026-03-02T10:10:00Z', '2026-03-02T10:40:00Z']],
  ['a-sub', ['2026-03-02T10:05:00Z', '2026-03-02T10:06:00Z']],
  [codexId, ['2026-03-04T09:00:00Z', '2026-03-04T09:20:00Z']],
  ['p', ['2026-02-28T10:00:00Z', '2026-02-28T10:12:00Z']],
];
for (const [id, times] of messages) times.forEach((time, ordinal) => message.run(id, ordinal, time));

const item = db.prepare(`INSERT INTO session_items (session_id, kind, status) VALUES (?, 'tool_result', ?)`);
for (const status of ['success', 'success', 'success', 'error']) item.run('a', status);
for (const status of ['success', 'error']) item.run(codexId, status);
item.run(codexId, 'completed');
for (const status of ['success', 'error']) item.run('p', status);

const usage = db.prepare(`INSERT INTO events (session_id, agent_type, event_type, model, tokens_in, cost_usd, client_timestamp, source)
  VALUES (?, ?, 'llm_response', 'claude-opus-5-5', 10, ?, ?, 'import')`);
usage.run('a', 'claude_code', 1.0, '2026-03-02T10:01:00Z');
usage.run(codexId, 'codex', 0.5, '2026-03-04T09:01:00Z');
usage.run('ghost', 'claude_code', 2.0, '2026-03-03T12:00:00Z');
usage.run('p', 'claude_code', 1.0, '2026-02-28T10:01:00Z');

const range = { date_from: '2026-03-02', date_to: '2026-03-04' };

test('the overview compares each headline with the period before, day by day', () => {
  const overview = queries.getAnalyticsHeadlines(range);
  assert.deepEqual(overview.days, ['2026-03-02', '2026-03-03', '2026-03-04']);
  assert.deepEqual(overview.prior_range, { from: '2026-02-27', to: '2026-03-01' });

  assert.deepEqual([overview.cost.value, overview.cost.prior, overview.cost.daily], [3.5, 1, [1, 2, 0.5]]);
  assert.deepEqual([overview.cost.per_session_usd, overview.cost.sessions_with_transcript, overview.cost.usage_sessions], [0.75, 2, 3]);

  assert.deepEqual([overview.prompts.value, overview.prompts.prior, overview.prompts.daily], [4, 3, [3, 0, 1]]);

  assert.deepEqual([overview.sessions.value, overview.sessions.prior, overview.sessions.daily], [2, 1, [1, 0, 1]]);
  assert.equal(overview.sessions.delegated_share, 0.33);
  assert.deepEqual(overview.sessions.daily_delegated_share, [0.5, null, 0]);

  assert.deepEqual(overview.active_hours, { value: 0.92, prior: 0.2, daily: [0.42, 0, 0.5] });
});

test('tool error rates stay per agent, each over the outcomes that agent records', () => {
  const byAgent = Object.fromEntries(queries.getAnalyticsHeadlines(range).tool_errors.map(row => [row.agent, row]));
  assert.deepEqual(Object.keys(byAgent).sort(), ['claude', 'codex']);
  assert.deepEqual(byAgent.claude, { agent: 'claude', results: 4, errors: 1, rate: 0.25, prior_rate: 0.5 });
  assert.deepEqual(byAgent.codex, { agent: 'codex', results: 2, errors: 1, rate: 0.5, prior_rate: null });
});

test('an agent filter narrows every headline to that agent', () => {
  const overview = queries.getAnalyticsHeadlines({ ...range, agent: 'codex' });
  assert.equal(overview.cost.value, 0.5);
  assert.equal(overview.sessions.value, 1);
  assert.deepEqual(overview.tool_errors.map(row => row.agent), ['codex']);
  assert.equal(overview.active_hours.value, 0.25);
});

test('a telemetry-only session has a row but no transcript, so cost per session leaves it out', () => {
  const summaryOnly = '01990000-0000-7000-8000-000000000002';
  session.run(summaryOnly, 'codex', 'codex-summary', '2026-03-03T08:00:00Z', 0, 0, null, null);
  usage.run(summaryOnly, 'codex', 0.25, '2026-03-03T08:01:00Z');
  const { cost } = queries.getAnalyticsHeadlines(range);
  assert.deepEqual([cost.per_session_usd, cost.sessions_with_transcript, cost.usage_sessions], [0.75, 2, 4]);
});

test('SQLite-only Antigravity summary sessions do not count as transcribed, while antigravity-transcript sessions do and default to full fidelity', () => {
  const sqliteId = 'agr-sqlite-headline-1';
  const transcriptId = 'agr-transcript-headline-1';
  try {
    db.prepare(`
      INSERT INTO browsing_sessions (
        id, agent, integration_mode, fidelity, capabilities_json, project, started_at, message_count, user_message_count
      ) VALUES
        (?, 'antigravity', 'antigravity-sqlite', 'summary', '{"history":"summary","search":"summary","tool_analytics":"summary","live_items":"summary"}', 'demo', '2026-03-03T10:00:00Z', 2, 1),
        (?, 'antigravity', 'antigravity-transcript', NULL, NULL, 'demo', '2026-03-03T11:00:00Z', 2, 1)
    `).run(sqliteId, transcriptId);
    message.run(sqliteId, 0, '2026-03-03T10:00:00Z');
    message.run(transcriptId, 0, '2026-03-03T11:00:00Z');
    usage.run(sqliteId, 'antigravity', 0.4, '2026-03-03T10:01:00Z');
    usage.run(transcriptId, 'antigravity', 0.6, '2026-03-03T11:01:00Z');

    const { cost } = queries.getAnalyticsHeadlines({ ...range, agent: 'antigravity' });
    assert.equal(cost.usage_sessions, 2);
    assert.equal(cost.sessions_with_transcript, 1);
    assert.equal(cost.per_session_usd, 0.6);

    const summary = queries.getAnalyticsSummary({ ...range, agent: 'antigravity' });
    assert.equal(summary.coverage.fidelity_breakdown.full, 1);
    assert.equal(summary.coverage.fidelity_breakdown.summary, 1);
    assert.equal(summary.coverage.capability_breakdown.history.full, 1);
  } finally {
    for (const id of [sqliteId, transcriptId]) {
      db.prepare('DELETE FROM events WHERE session_id = ?').run(id);
      db.prepare('DELETE FROM messages WHERE session_id = ?').run(id);
      db.prepare('DELETE FROM browsing_sessions WHERE id = ?').run(id);
    }
  }
});
