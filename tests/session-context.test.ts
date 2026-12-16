import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-session-context-'));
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

const session = db.prepare(`INSERT INTO browsing_sessions (id, agent, integration_mode, project, started_at, message_count, user_message_count)
  VALUES (?, ?, ?, 'demo', '2026-03-02T10:00:00Z', 10, 1)`);
const insertEvent = db.prepare(`INSERT INTO events
  (event_id, session_id, agent_type, event_type, tokens_in, tokens_out, cache_read_tokens, cache_write_tokens, client_timestamp, metadata, source)
  VALUES (?, ?, ?, ?, ?, 50, ?, 0, ?, ?, ?)`);
const insertMessage = db.prepare('INSERT INTO messages (session_id, ordinal, role, content, timestamp) VALUES (?, ?, ?, \'[]\', ?)');
const insertObservation = db.prepare(`INSERT INTO session_context_observations (session_id, ordinal, kind, source, observed_at)
  VALUES (?, ?, 'compaction', 'claude_jsonl', ?)`);
const at = (minute: number, second = 0) => new Date(Date.UTC(2026, 2, 2, 10, minute, second)).toISOString();
let sequence = 0;
function request(sessionId: string, minute: number, tokens: number, options: { metadata?: Record<string, unknown>; source?: string; eventType?: string } = {}): void {
  insertEvent.run(`evt-${sequence++}`, sessionId, 'claude_code', options.eventType ?? 'llm_response', 100, tokens - 100, at(minute),
    JSON.stringify(options.metadata ?? {}), options.source ?? 'import');
}

session.run('s1', 'claude', 'claude-jsonl');
insertMessage.run('s1', 0, 'user', at(0, 30));
insertMessage.run('s1', 1, 'assistant', at(1, 30));
insertMessage.run('s1', 2, 'user', null);
insertMessage.run('s1', 3, 'user', at(3, 30));
request('s1', 1, 40_000);
request('s1', 2, 90_000);
request('s1', 2, 500_000, { metadata: { agent_id: 'reviewer' } });
request('s1', 3, 150_000);
request('s1', 3, 900_000, { source: 'api' });
request('s1', 4, 45_000);
request('s1', 5, 60_000);
request('s1', 5, 800_000, { metadata: { _usage_source: 'compaction' } });
request('s1', 6, 700_000, { eventType: 'tool_use' });
insertObservation.run('s1', 4, at(3, 45));
insertObservation.run('s1', 9, null);

test('a session\'s own requests are charted in order, each with the message to open and the compactions that follow it', () => {
  const series = queries.getSessionContext('s1');
  assert.deepEqual([series.requests, series.startup_tokens, series.peak_tokens, series.compactions], [5, 40_000, 150_000, 2]);
  assert.deepEqual(series.buckets, [
    { first_request: 0, requests: 1, max_tokens: 40_000, at: at(1), ordinal: 0, compactions: 0 },
    { first_request: 1, requests: 1, max_tokens: 90_000, at: at(2), ordinal: 1, compactions: 0 },
    { first_request: 2, requests: 1, max_tokens: 150_000, at: at(3), ordinal: 1, compactions: 1 },
    { first_request: 3, requests: 1, max_tokens: 45_000, at: at(4), ordinal: 3, compactions: 0 },
    { first_request: 4, requests: 1, max_tokens: 60_000, at: at(5), ordinal: 3, compactions: 0 },
  ]);
});

test('a long session is drawn in at most 90 runs, each keeping its largest request', () => {
  session.run('long', 'claude', 'claude-jsonl');
  const start = Date.UTC(2026, 2, 2, 12);
  db.transaction(() => {
    for (let index = 0; index < 500; index++) {
      insertEvent.run(`long-${index}`, 'long', 'claude_code', 'llm_response', 100, 1_000 + index * 10 - 100,
        new Date(start + index * 1000).toISOString(), '{}', 'import');
    }
  })();
  const series = queries.getSessionContext('long');
  assert.equal(series.requests, 500);
  assert.equal(series.buckets.length, 84);
  assert.deepEqual(series.buckets[0], { first_request: 0, requests: 6, max_tokens: 1_050, at: new Date(start).toISOString(), ordinal: null, compactions: 0 });
  assert.deepEqual([series.buckets[83].first_request, series.buckets[83].requests, series.buckets[83].max_tokens], [498, 2, 5_990]);
  assert.equal(series.buckets.reduce((sum, bucket) => sum + bucket.requests, 0), 500);
});

test('a session with no stored request size has an empty series', () => {
  session.run('hook', 'claude', 'claude-hook');
  assert.deepEqual(queries.getSessionContext('hook'), { requests: 0, startup_tokens: null, peak_tokens: null, buckets: [], compactions: 0 });
});
