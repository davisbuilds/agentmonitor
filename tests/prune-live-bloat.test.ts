import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-prune-live-bloat-'));
const dbPath = path.join(tempDir, 'agentmonitor.db');
process.env.AGENTMONITOR_DB_PATH = dbPath;

const { initSchema, rebuildMessageSearchIndex } = await import('../src/db/schema.js');
const { closeDb, getDb } = await import('../src/db/connection.js');
const { pruneLiveBloat, DEFAULT_LIVE_BLOAT_CATEGORIES } = await import('../src/db/prune-live-bloat.js');
const { getMonitorSessionTranscript, getSessionItems, getSessionMessages, getUsageSummary,
  listBrowsingSessions, searchMessages } = await import('../src/db/v2-queries.js');
const { maintainSessionTraceSummary } = await import('../src/trace-quality/summary.js');

const start = '2026-11-28T12:00:00Z';
const end = '2026-11-28T12:00:01Z';
const late = '2026-11-28T12:01:00Z';
const prompt = 'test archivalquokka';
const twins = ['codex-import-twins'] as const;

before(() => initSchema());
beforeEach(() => {
  const db = getDb();
  assert.equal(fs.realpathSync(db.name), fs.realpathSync(dbPath));
  for (const table of ['session_items', 'session_turns', 'session_expected_skill_realizations', 'skill_expected_realizations',
    'session_context_observations', 'pinned_messages', 'tool_calls', 'messages', 'session_trace_summary',
    'browsing_sessions', 'events']) {
    db.exec(`DELETE FROM ${table}`);
  }
});
after(() => {
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function turn(session: string, source: string, time = start): number {
  return Number(getDb().prepare(`
    INSERT INTO session_turns (session_id, agent_type, source_turn_id, status, started_at, ended_at)
    VALUES (?, 'codex', ?, 'success', ?, ?)
  `).run(session, source, time, time).lastInsertRowid);
}

function item(session: string, turnId: number | null, text: string, time = start): void {
  getDb().prepare(`
    INSERT INTO session_items (session_id, turn_id, kind, status, payload_json, created_at)
    VALUES (?, ?, 'user_message', 'success', ?, ?)
  `).run(session, turnId, JSON.stringify({ text }), time);
}

function event(session: string, eventId: string | null = null, eventType = 'llm_response', at = start): number {
  return Number(getDb().prepare(`
    INSERT INTO events (event_id, session_id, agent_type, event_type, source,
      client_timestamp, project, tokens_in, tokens_out, cache_read_tokens, cost_usd, model)
    VALUES (?, ?, 'codex', ?, 'import', ?, 'demo', 210, 30, 90, 0.25, 'gpt-5.6-sol')
  `).run(eventId, session, eventType, at).lastInsertRowid);
}

function seedTwin(number: number, nativeMode = 'codex-import') {
  const native = `10000000-2000-3000-4000-${String(number).padStart(12, '0')}`;
  const rollout = `rollout-2026-11-28T12-00-00-${native}`;
  const db = getDb();
  db.prepare(`
    INSERT INTO browsing_sessions
      (id, agent, integration_mode, fidelity, project, first_message, started_at, ended_at, last_item_at, message_count, user_message_count)
    VALUES (?, 'codex', ?, 'summary', 'demo', ?, ?, ?, ?, 1, 1)
  `).run(native, nativeMode, prompt, start, end, end);
  event(native);
  db.prepare(`
    INSERT INTO browsing_sessions
      (id, agent, integration_mode, fidelity, project, first_message, started_at, ended_at, last_item_at, message_count, user_message_count)
    VALUES (?, 'codex', 'codex-jsonl', 'full', 'demo', ?, ?, ?, ?, 1, 1)
  `).run(rollout, prompt, start, end, end);
  db.prepare(`INSERT INTO messages(session_id, ordinal, role, content, timestamp)
    VALUES (?, 0, 'user', ?, ?)`).run(rollout, JSON.stringify([{ type: 'text', text: prompt }]), start);
  item(rollout, turn(rollout, 'codex-message:0'), prompt);
  item(native, turn(native, 'native-prompt'), prompt);
  maintainSessionTraceSummary(native, db);
  return { native, rollout };
}

function seedDefault() {
  const db = getDb();
  const session = 'legacy-codex-session';
  db.prepare(`
    INSERT INTO browsing_sessions (id, agent, integration_mode, fidelity, started_at, ended_at, last_item_at, message_count)
    VALUES (?, 'codex', 'codex-otel', 'summary', ?, ?, ?, 5)
  `).run(session, start, late, late);
  const eventId = event(session);
  const surviving = turn(session, `codex-event:${eventId}`, end);
  item(session, surviving, prompt, end);
  const sameIdOtherSession = event('other-session');
  item(session, turn(session, `codex-event:${sameIdOtherSession}`, late), 'stale');
  const explicit = 'codex-event:opaque-event-key';
  event(session, explicit);
  const survivingExplicit = turn(session, explicit, end);
  item(session, survivingExplicit, 'other evidence', end);
  turn(session, 'codex-event:999999', late);
  turn(session, 'independent-empty', late);
  const orphanTurn = turn('orphan', 'codex-event:888888');
  item('orphan', orphanTurn, 'orphan turn item');
  item('orphan', null, 'orphan item without a turn');
  maintainSessionTraceSummary(session, db);
  return { session, surviving, survivingExplicit };
}

function snapshot() {
  const db = getDb();
  return ['browsing_sessions', 'session_turns', 'session_items', 'session_trace_summary', 'events']
    .map(table => db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all());
}

function nativeUsageSummary(id: string): unknown {
  return getDb().prepare(`
    SELECT trace_id, agent_type, project, observation_count, tokens_in, tokens_out, cache_read_tokens, cost_usd
    FROM session_trace_summary WHERE session_id = ?
  `).get(id);
}

test('preview counts overlapping categories once for physical totals and reads beside an immediate writer', () => {
  seedDefault();
  seedTwin(1);
  const db = getDb();
  const before = snapshot();
  const preview = db.transaction(() => pruneLiveBloat({ dbPath })).immediate();
  assert.equal(preview.applied, false);
  assert.deepEqual(preview.categories, [...DEFAULT_LIVE_BLOAT_CATEGORIES].sort());
  assert.equal(preview.counts['dangling-codex-turns']?.rows, 3);
  assert.equal(preview.counts['empty-turns']?.rows, 2);
  assert.equal(preview.counts['orphaned-live']?.rows, 3);
  assert.equal(preview.counts['codex-import-twins'], undefined);
  assert.equal(preview.rows, 7);
  assert.ok(preview.bytes_reclaimable > 0);
  assert.match(preview.digest, /^[a-f0-9]{64}$/);
  assert.equal(pruneLiveBloat({ dbPath, categories: [...DEFAULT_LIVE_BLOAT_CATEGORIES].reverse() }).digest, preview.digest);
  assert.deepEqual(snapshot(), before);
});

test('apply removes only inventoried rows and repairs summary counters and bounds on the write handle', () => {
  const { session, surviving, survivingExplicit } = seedDefault();
  const db = getDb();
  const events = db.prepare('SELECT * FROM events ORDER BY id').all();
  const preview = pruneLiveBloat({ dbPath });
  assert.equal(pruneLiveBloat({ dbPath, expectDigest: preview.digest }).applied, true);
  assert.deepEqual(db.prepare('SELECT id FROM session_turns ORDER BY id').pluck().all(), [surviving, survivingExplicit]);
  assert.deepEqual(db.prepare('SELECT payload_json FROM session_items ORDER BY id').pluck().all(),
    [JSON.stringify({ text: prompt }), JSON.stringify({ text: 'other evidence' })]);
  assert.deepEqual(db.prepare('SELECT message_count, user_message_count, ended_at, last_item_at FROM browsing_sessions WHERE id = ?').get(session),
    { message_count: 2, user_message_count: 2, ended_at: end, last_item_at: end });
  assert.deepEqual(db.prepare('SELECT ended_at, tokens_in FROM session_trace_summary WHERE session_id = ?').get(session),
    { ended_at: end, tokens_in: 420 });
  assert.deepEqual(db.prepare('SELECT * FROM events ORDER BY id').all(), events);
  assert.equal(pruneLiveBloat({ dbPath }).rows, 0);
});

test('pruning an active summary moves its last item without recording a session end', () => {
  const { session } = seedDefault();
  const db = getDb();
  db.prepare("UPDATE browsing_sessions SET ended_at = NULL, live_status = 'live' WHERE id = ?").run(session);
  const preview = pruneLiveBloat({ dbPath });
  pruneLiveBloat({ dbPath, expectDigest: preview.digest });
  assert.deepEqual(db.prepare('SELECT ended_at, last_item_at FROM browsing_sessions WHERE id = ?').get(session),
    { ended_at: null, last_item_at: end });
});

test('unexpected delete-trigger writes roll the entire prune back', () => {
  seedDefault();
  const db = getDb();
  const preview = pruneLiveBloat({ dbPath });
  const before = snapshot();
  db.exec(`CREATE TRIGGER unintended_prune_write AFTER DELETE ON session_turns
    BEGIN UPDATE events SET tokens_in = 999999 WHERE id = (SELECT MIN(id) FROM events); END`);
  try {
    assert.throws(() => pruneLiveBloat({ dbPath, expectDigest: preview.digest }), /unexpected.*changes/i);
    assert.deepEqual(snapshot(), before);
  } finally {
    db.exec('DROP TRIGGER unintended_prune_write');
  }
});

test('an item added under an already-inventoried dangling turn invalidates the digest', () => {
  const { session } = seedDefault();
  const preview = pruneLiveBloat({ dbPath });
  const danglingTurn = getDb().prepare("SELECT id FROM session_turns WHERE source_turn_id = 'codex-event:999999'").pluck().get() as number;
  item(session, danglingTurn, 'changed deletion target');
  const before = snapshot();
  assert.throws(() => pruneLiveBloat({ dbPath, expectDigest: preview.digest }), /preview again/i);
  assert.deepEqual(snapshot(), before);
});

test('a failed summary write rolls back deleted items and turns, and a retry acquires ownership', () => {
  seedDefault();
  const db = getDb();
  const preview = pruneLiveBloat({ dbPath });
  const before = snapshot();
  db.exec(`CREATE TRIGGER fail_summary_update BEFORE UPDATE ON session_trace_summary
    BEGIN SELECT RAISE(ABORT, 'injected summary failure'); END`);
  try {
    assert.throws(() => pruneLiveBloat({ dbPath, expectDigest: preview.digest }), /injected summary failure/);
    assert.deepEqual(snapshot(), before);
  } finally {
    db.exec('DROP TRIGGER fail_summary_update');
  }
  assert.equal(pruneLiveBloat({ dbPath, expectDigest: preview.digest }).applied, true);
});

test('an eligible rollout keeps its browser, transcript, search and usage evidence after native projection removal', () => {
  const { native, rollout } = seedTwin(1);
  const db = getDb();
  db.prepare(`INSERT INTO events (session_id, agent_type, event_type, source, project, tool_name, metadata, client_timestamp)
    VALUES (?, 'codex', 'tool_use', 'otel', 'demo', 'exec_command', ?, ?)`)
    .run(native, JSON.stringify({ command: `${' '.repeat(1100)}cat /skills/test/SKILL.md`,
      file_path: 'test.ts', lines_added: 2, lines_removed: 1 }), end);
  maintainSessionTraceSummary(native, db);
  const before = {
    rolloutRow: listBrowsingSessions().data.find(row => row.id === rollout),
    items: getSessionItems(rollout), messages: getSessionMessages(rollout),
    search: searchMessages({ q: 'archivalquokka' }), usage: getUsageSummary(), nativeTrace: nativeUsageSummary(native),
    transcript: getMonitorSessionTranscript(native),
  };
  assert.equal(before.search.total, 1);
  assert.equal(before.nativeTrace && (before.nativeTrace as { tokens_in: number }).tokens_in, 210);
  const preview = pruneLiveBloat({ dbPath, categories: twins });
  assert.equal(preview.counts['codex-import-twins']?.rows, 1);
  assert.equal(preview.rows, 3);
  assert.equal(pruneLiveBloat({ dbPath, categories: twins, expectDigest: preview.digest }).applied, true);
  assert.equal(db.prepare('SELECT id FROM browsing_sessions WHERE id = ?').get(native), undefined);
  assert.deepEqual(getSessionItems(native).data, []);
  assert.deepEqual({
    rolloutRow: listBrowsingSessions().data.find(row => row.id === rollout),
    items: getSessionItems(rollout), messages: getSessionMessages(rollout),
    search: searchMessages({ q: 'archivalquokka' }), usage: getUsageSummary(), nativeTrace: nativeUsageSummary(native),
    transcript: getMonitorSessionTranscript(native),
  }, before);
});

test('rollout identity and parity failures and every durable native reference keep the native projection', () => {
  const db = getDb();
  const good = seedTwin(1);
  const missing = seedTwin(2, 'codex-otel');
  const badPayload = seedTwin(3);
  const pin = seedTwin(4);
  const message = seedTwin(5);
  const tool = seedTwin(6);
  const context = seedTwin(7);
  const realization = seedTwin(8);
  const wrongMode = seedTwin(9);
  const unindexed = seedTwin(10);
  db.prepare('DELETE FROM browsing_sessions WHERE id = ?').run(missing.rollout);
  db.prepare("UPDATE session_items SET payload_json = '{\"text\":\"different\"}' WHERE session_id = ?").run(badPayload.rollout);
  db.prepare('INSERT INTO pinned_messages (session_id, message_ordinal) VALUES (?, 0)').run(pin.native);
  db.prepare("INSERT INTO messages (session_id, ordinal, role, content) VALUES (?, 0, 'user', 'native text')").run(message.native);
  db.prepare("INSERT INTO tool_calls (message_id, session_id, tool_name) VALUES (1, ?, 'exec_command')").run(tool.native);
  db.prepare("INSERT INTO session_context_observations(session_id, ordinal, kind, source) VALUES (?, 0, 'consultation', 'fixture')").run(context.native);
  db.exec(`INSERT INTO skill_expected_realizations
    (id, harness, profile_identity, canonical_revision, valid_from, payload_json, content_hash)
    VALUES ('fixture', 'codex', 'fixture', 'fixture', '2026-11-28', '{}', 'fixture')`);
  db.prepare("INSERT INTO session_expected_skill_realizations(session_id, realization_id) VALUES (?, 'fixture')").run(realization.native);
  db.prepare("UPDATE browsing_sessions SET integration_mode = 'api-summary' WHERE id = ?").run(wrongMode.rollout);
  db.prepare(`INSERT INTO messages_fts(messages_fts, rowid, content)
    SELECT 'delete', m.id, s.content FROM messages m JOIN messages_search s ON s.id = m.id WHERE m.session_id = ?`).run(unindexed.rollout);
  try {
    const preview = pruneLiveBloat({ dbPath, categories: twins });
    assert.equal(preview.counts['codex-import-twins']?.rows, 1);
    assert.deepEqual(preview.excluded.codex_import_twins, { no_rollout_twin: 2, parity: 2, referenced: 5 });
    const stale = pruneLiveBloat({ dbPath, categories: twins });
    db.prepare('INSERT INTO pinned_messages (session_id, message_ordinal) VALUES (?, 0)').run(good.native);
    assert.throws(() => pruneLiveBloat({ dbPath, categories: twins, expectDigest: stale.digest }), /preview again/i);
    db.prepare('DELETE FROM pinned_messages WHERE session_id = ?').run(good.native);
    assert.equal(pruneLiveBloat({ dbPath, categories: twins, expectDigest: preview.digest }).applied, true);
    for (const { native } of [missing, badPayload, pin, message, tool, context, realization, wrongMode, unindexed]) {
      assert.ok(db.prepare('SELECT id FROM browsing_sessions WHERE id = ?').get(native), native);
      assert.ok(nativeUsageSummary(native), native);
    }
  } finally {
    rebuildMessageSearchIndex(db);
  }
});

test('event-only legacy summaries recompute bounds after pruning their last stale turn', () => {
  const db = getDb();
  const session = 'legacy-event-only';
  db.prepare(`
    INSERT INTO browsing_sessions (id, agent, integration_mode, fidelity, started_at, ended_at, last_item_at)
    VALUES (?, 'codex', 'codex-otel', 'summary', ?, ?, ?)
  `).run(session, start, late, late);
  event(session, null, 'llm_response', end);
  turn(session, 'codex-event:999999', late);
  const preview = pruneLiveBloat({ dbPath });
  pruneLiveBloat({ dbPath, expectDigest: preview.digest });
  assert.deepEqual(db.prepare('SELECT ended_at, last_item_at FROM browsing_sessions WHERE id = ?').get(session),
    { ended_at: end, last_item_at: end });
  assert.deepEqual(db.prepare('SELECT ended_at, tokens_in FROM session_trace_summary WHERE session_id = ?').get(session),
    { ended_at: end, tokens_in: 210 });
});

test('legacy status and usage live items can be retired when they exactly repeat retained import events', async () => {
  const { syncCodexSummaryLiveEvent } = await import('../src/live/codex-adapter.js');
  const { native, rollout } = seedTwin(1);
  const db = getDb();
  const read = db.prepare('SELECT * FROM events WHERE id = ?');
  for (const [kind, timestamp] of [['session_start', start], ['llm_response', start], ['session_end', end]]) {
    const id = event(native, 'import-' + kind, kind, timestamp);
    syncCodexSummaryLiveEvent(db, read.get(id) as Parameters<typeof syncCodexSummaryLiveEvent>[1]);
  }
  db.prepare("UPDATE browsing_sessions SET integration_mode = 'codex-import' WHERE id = ?").run(native);
  db.prepare('UPDATE browsing_sessions SET message_count = 2 WHERE id = ?').run(rollout);
  db.prepare(`INSERT INTO messages(session_id, ordinal, role, content, timestamp)
    VALUES (?, 1, 'assistant', 'The actual reply', ?)`).run(rollout, end);
  const assistant = turn(rollout, 'codex-message:1', end);
  db.prepare(`INSERT INTO session_items(session_id, turn_id, kind, status, payload_json, created_at)
    VALUES (?, ?, 'assistant_message', 'success', '{"text":"The actual reply"}', ?)`).run(rollout, assistant, end);
  const transcript = getMonitorSessionTranscript(native);
  const preview = pruneLiveBloat({ dbPath, categories: twins });
  assert.equal(preview.counts['codex-import-twins']?.rows, 1);
  assert.equal(preview.rows, 9);
  pruneLiveBloat({ dbPath, categories: twins, expectDigest: preview.digest });
  assert.deepEqual(getMonitorSessionTranscript(native), transcript);
  assert.ok(nativeUsageSummary(native));
});

test('a native projection linked to an OTEL event is protected even when its browser mode says import', () => {
  const { native } = seedTwin(1);
  getDb().prepare(`INSERT INTO events (event_id, session_id, agent_type, event_type, source, metadata)
    VALUES ('native-prompt', ?, 'codex', 'user_prompt', 'otel', ?)`)
    .run(native, JSON.stringify({ message: prompt }));
  const preview = pruneLiveBloat({ dbPath, categories: twins });
  assert.equal(preview.counts['codex-import-twins']?.rows, 0);
  assert.equal(preview.excluded.codex_import_twins.parity, 1);
});

test('a matching rollout live item cannot substitute for lost FTS token coverage', () => {
  const { native, rollout } = seedTwin(1);
  getDb().prepare('UPDATE messages SET content = ? WHERE session_id = ?').run(prompt + 'backup', rollout);
  assert.equal(searchMessages({ q: 'archivalquokka' }).total, 0);
  assert.equal(searchMessages({ q: 'archivalquokkabackup' }).total, 1);
  const preview = pruneLiveBloat({ dbPath, categories: twins });
  assert.equal(preview.counts['codex-import-twins']?.rows, 0);
  assert.equal(preview.excluded.codex_import_twins.parity, 1);
  assert.ok(nativeUsageSummary(native));
});
