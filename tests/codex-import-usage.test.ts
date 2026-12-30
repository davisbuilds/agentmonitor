import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, beforeEach, describe, mock } from 'node:test';
import Database from 'better-sqlite3';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-codex-import-usage-'));
process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'agentmonitor.db');

const { initSchema } = await import('../src/db/schema.js');
const { closeDb, getDb } = await import('../src/db/connection.js');
const { runImport } = await import('../src/import/index.js');
const { parseCodexFile } = await import('../src/import/codex.js');
const { reconcileCodexImport } = await import('../src/import/codex-reconcile.js');
const { insertEvent } = await import('../src/db/queries.js');

const SESSION = '019f0000-0000-7000-8000-000000000001';
const codexDir = path.join(tempDir, 'codex');
const sessionsDir = path.join(codexDir, 'sessions', '2026', '07', '12');
const rollout = path.join(sessionsDir, `rollout-2026-07-12T10-00-00-${SESSION}.jsonl`);

type Line = Record<string, unknown>;
const meta = (id = SESSION): Line => ({
  type: 'session_meta',
  timestamp: '2026-07-12T10:00:00Z',
  payload: { id, cwd: '/tmp/codex-usage-fixture', timestamp: '2026-07-12T10:00:00Z', source: 'cli' },
});
const turn = (model = 'gpt-5.6-terra'): Line => ({ type: 'turn_context', timestamp: '2026-07-12T10:00:01Z', payload: { model } });
const counter = (minute: number, input: number, cached: number, output: number): Line => ({
  type: 'event_msg',
  timestamp: `2026-07-12T10:${String(minute).padStart(2, '0')}:00Z`,
  payload: {
    type: 'token_count',
    info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output } },
  },
});
const patch = (minute: number): Line => ({
  type: 'response_item',
  timestamp: `2026-07-12T10:${String(minute).padStart(2, '0')}:30Z`,
  payload: { type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch\n*** Update File: a.ts\n+x\n*** End Patch' },
});

function writeRollout(lines: Line[]): void {
  fs.writeFileSync(rollout, lines.map(l => JSON.stringify(l)).join('\n'));
}

type StoredRow = {
  id: number; event_id: string; event_type: string; tokens_in: number; tokens_out: number;
  cache_read_tokens: number; model: string | null; cost_usd: number | null; created_at: string;
  client_timestamp: string | null; source: string; agent_type: string;
};

function importRows(sessionId = SESSION): StoredRow[] {
  return getDb().prepare(`
    SELECT id, event_id, event_type, tokens_in, tokens_out, cache_read_tokens, model, cost_usd,
           created_at, client_timestamp, source, agent_type
    FROM events WHERE session_id = ? AND event_id LIKE 'import-cdx-%' ORDER BY event_id
  `).all(sessionId) as StoredRow[];
}

/** The rows a file's parse should leave, keyed the way the store keys them. */
function expectedRows(): Array<Pick<StoredRow, 'event_id' | 'event_type' | 'tokens_in' | 'tokens_out' | 'cache_read_tokens' | 'model' | 'client_timestamp'>> {
  const seen = new Set<string>();
  return parseCodexFile(rollout, { codexDir })
    .filter(e => { if (seen.has(e.event_id!)) return false; seen.add(e.event_id!); return true; })
    .map(e => ({
      event_id: e.event_id!, event_type: e.event_type, tokens_in: e.tokens_in, tokens_out: e.tokens_out,
      cache_read_tokens: e.cache_read_tokens ?? 0, model: e.model ?? null, client_timestamp: e.client_timestamp ?? null,
    }))
    .sort((a, b) => a.event_id.localeCompare(b.event_id));
}

function shape(rows: StoredRow[]) {
  return rows.map(r => ({
    event_id: r.event_id, event_type: r.event_type, tokens_in: r.tokens_in, tokens_out: r.tokens_out,
    cache_read_tokens: r.cache_read_tokens, model: r.model, client_timestamp: r.client_timestamp,
  }));
}

function importCodex(extra: Record<string, unknown> = {}) {
  return runImport({ source: 'codex', codexDir, ...extra });
}

before(() => {
  initSchema();
  assert.equal(fs.realpathSync(getDb().name), fs.realpathSync(process.env.AGENTMONITOR_DB_PATH!));
});
after(() => {
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('Codex import reconciles a session to its rollout', () => {
  beforeEach(() => {
    assert.equal(fs.realpathSync(getDb().name), fs.realpathSync(process.env.AGENTMONITOR_DB_PATH!));
    getDb().exec(`
      DELETE FROM events; DELETE FROM sessions; DELETE FROM import_state; DELETE FROM session_trace_summary;
      DELETE FROM session_items; DELETE FROM session_turns; DELETE FROM browsing_sessions;
    `);
    fs.rmSync(codexDir, { recursive: true, force: true });
    fs.mkdirSync(sessionsDir, { recursive: true });
  });

  test('a shortened rewrite leaves no row the parse no longer produces', () => {
    writeRollout([meta(), turn(), counter(1, 1000, 0, 10), patch(1), counter(2, 3000, 1000, 30), counter(3, 6000, 2000, 60)]);
    importCodex();
    const firstIds = importRows().map(r => r.event_id);

    writeRollout([meta(), turn(), counter(1, 1500, 500, 15)]);
    importCodex();

    assert.deepEqual(shape(importRows()), expectedRows());
    assert.ok(firstIds.some(id => !importRows().some(r => r.event_id === id)), 'the fixture must actually orphan rows');
  });

  test('a changed counter updates tokens and cost together, keeping the row identity', () => {
    writeRollout([meta(), turn(), counter(1, 1000, 0, 10)]);
    importCodex();
    const before = importRows().find(r => r.event_type === 'llm_response')!;

    writeRollout([meta(), turn(), counter(1, 400_000, 300_000, 5_000)]);
    importCodex();
    const after = importRows().find(r => r.event_type === 'llm_response')!;

    assert.equal(after.event_id, before.event_id);
    assert.equal(after.id, before.id, 'the row is updated in place');
    assert.equal(after.created_at, before.created_at, 'created_at is not moved to the repair time');
    assert.equal(after.tokens_in, 100_000);
    assert.equal(after.cache_read_tokens, 300_000);
    const expected = parseCodexFile(rollout, { codexDir }).find(e => e.event_type === 'llm_response')!;
    assert.equal(after.cost_usd, expected.cost_usd);
    const label = getDb().prepare('SELECT cost_source FROM events WHERE id = ?').get(after.id) as { cost_source: string };
    assert.equal(label.cost_source, 'estimated');
  });

  test('an unchanged forced re-import writes nothing', () => {
    writeRollout([meta(), turn(), counter(1, 1000, 0, 10), counter(2, 3000, 1000, 30)]);
    importCodex();
    const before = importRows();

    const result = importCodex({ force: true });

    assert.equal(result.totalEventsImported, 0);
    assert.equal(result.totalEventsRefreshed, 0);
    assert.deepEqual(importRows(), before);
  });

  test('rows from other producers for the same session are never touched', () => {
    writeRollout([meta(), turn(), counter(1, 1000, 0, 10), counter(2, 3000, 1000, 30)]);
    importCodex();
    const other = (eventId: string, source: string, agent = 'codex') => insertEvent({
      event_id: eventId, session_id: SESSION, agent_type: agent, event_type: 'llm_response', status: 'success',
      tokens_in: 100, tokens_out: 10, model: 'gpt-5.6-terra', cost_usd: 0.5, source, metadata: {},
      client_timestamp: '2026-07-12T10:05:00Z',
    });
    other('otel-row', 'otel');
    other('api-row', 'api');
    other('bench-row', 'benchmark');
    other('claude-row', 'import', 'claude_code');
    getDb().prepare(`
      INSERT INTO events (event_id, session_id, agent_type, event_type, status, tokens_in, tokens_out, source)
      VALUES (NULL, ?, 'codex', 'llm_response', 'success', 100, 10, 'import')
    `).run(SESSION);
    const projectedBefore = getDb().prepare(
      "SELECT source_turn_id FROM session_turns WHERE session_id = ? AND source_turn_id IN ('otel-row', 'api-row') ORDER BY 1",
    ).all(SESSION);
    assert.equal(projectedBefore.length, 2, 'the fixture must give other producers a projection to lose');

    writeRollout([meta(), turn(), counter(1, 1500, 500, 15)]);
    const orphans = importRows().filter(r => !expectedRows().some(e => e.event_id === r.event_id)).length;
    const result = importCodex();

    assert.equal(result.totalEventsRemoved, orphans, 'only the importer\'s own stale rows are counted');
    assert.deepEqual(getDb().prepare(
      "SELECT source_turn_id FROM session_turns WHERE session_id = ? AND source_turn_id IN ('otel-row', 'api-row') ORDER BY 1",
    ).all(SESSION), projectedBefore);

    const others = getDb().prepare(`
      SELECT COALESCE(event_id, '(null)') AS id FROM events
      WHERE session_id = ? AND (event_id IS NULL OR event_id NOT LIKE 'import-cdx-%') ORDER BY id
    `).all(SESSION) as Array<{ id: string }>;
    assert.deepEqual(others.map(o => o.id), ['(null)', 'api-row', 'bench-row', 'claude-row', 'otel-row']);
  });

  test('import and reconciliation retain native event rows without creating a browser projection', () => {
    writeRollout([meta(), turn(), counter(1, 1000, 0, 10), counter(2, 3000, 1000, 30), counter(3, 6000, 2000, 60)]);
    importCodex();
    writeRollout([meta(), turn(), counter(1, 400_000, 300_000, 5_000)]);
    importCodex();

    const db = getDb();
    assert.deepEqual(shape(importRows()), expectedRows());
    assert.equal(importRows().find(r => r.event_type === 'llm_response')?.tokens_in, 100_000);
    assert.equal(db.prepare('SELECT id FROM browsing_sessions WHERE id = ?').get(SESSION), undefined);
    assert.equal(db.prepare('SELECT id FROM session_turns WHERE session_id = ?').get(SESSION), undefined);
    assert.equal(db.prepare('SELECT id FROM session_items WHERE session_id = ?').get(SESSION), undefined);
  });

  test('Codex event source governs projection even when its ID has no import prefix', () => {
    const db = getDb();
    const event = {
      event_id: 'codex-import-source-control', session_id: SESSION, agent_type: 'codex',
      event_type: 'user_prompt', status: 'success', tokens_in: 0, tokens_out: 0, metadata: { message: 'Inspect the build' },
    } as const;
    assert.ok(insertEvent({ ...event, source: 'import' }));
    assert.equal(db.prepare('SELECT id FROM browsing_sessions WHERE id = ?').get(SESSION), undefined);

    assert.ok(insertEvent({ ...event, event_id: 'codex-otel-source-control', source: 'otel' }));
    assert.deepEqual(db.prepare('SELECT integration_mode FROM browsing_sessions WHERE id = ?').get(SESSION), {
      integration_mode: 'codex-otel',
    });
    assert.deepEqual(
      db.prepare('SELECT source_turn_id FROM session_turns WHERE session_id = ?').pluck().all(SESSION),
      ['codex-otel-source-control'],
    );
    assert.deepEqual(
      db.prepare('SELECT source_item_id FROM session_items WHERE session_id = ?').pluck().all(SESSION),
      ['codex-otel-source-control'],
    );
  });

  test('the trace summary follows the reconciled rows', () => {
    writeRollout([meta(), turn(), counter(1, 1000, 0, 10), counter(2, 3000, 1000, 30), counter(3, 6000, 2000, 60)]);
    importCodex();
    writeRollout([meta(), turn(), counter(1, 1500, 500, 15)]);
    importCodex();

    const summary = getDb().prepare('SELECT cost_usd FROM session_trace_summary WHERE session_id = ?').get(SESSION) as { cost_usd: number };
    const parsed = parseCodexFile(rollout, { codexDir }).reduce((sum, e) => sum + (e.cost_usd ?? 0), 0);
    assert.ok(parsed > 0);
    assert.ok(Math.abs(summary.cost_usd - parsed) < 1e-12, `${summary.cost_usd} vs ${parsed}`);
  });

  test('a failure after the delete leaves the session exactly as it was, and a retry completes it', () => {
    writeRollout([meta(), turn(), counter(1, 1000, 0, 10), counter(2, 3000, 1000, 30), counter(3, 6000, 2000, 60)]);
    importCodex();
    const before = importRows();
    const itemsBefore = getDb().prepare('SELECT COUNT(*) AS n FROM session_items WHERE session_id = ?').get(SESSION);

    writeRollout([meta(), turn(), counter(1, 1500, 500, 15)]);
    const events = parseCodexFile(rollout, { codexDir });
    assert.throws(() => reconcileCodexImport(events, { apply: true, onAfterDelete: () => { throw new Error('injected'); } }), /injected/);
    assert.deepEqual(importRows(), before);
    assert.deepEqual(getDb().prepare('SELECT COUNT(*) AS n FROM session_items WHERE session_id = ?').get(SESSION), itemsBefore);

    const retry = reconcileCodexImport(events, { apply: true });
    assert.ok(retry.deleted > 0);
    assert.deepEqual(shape(importRows()), expectedRows());
  });

  test('reconciliation succeeds with projection inserts blocked', () => {
    writeRollout([meta(), turn(), counter(1, 1000, 0, 10), counter(2, 3000, 1000, 30), counter(3, 6000, 2000, 60)]);
    importCodex();
    writeRollout([meta(), turn(), counter(1, 1000, 0, 10), counter(2, 3000, 1000, 30), counter(3, 6000, 2000, 60), counter(4, 9000, 3000, 90), counter(5, 12_000, 4000, 120)]);
    const added = `import-cdx-${crypto.createHash('sha256').update(`codex:${SESSION}:token:3`).digest('hex').slice(0, 32)}`;
    assert.ok(parseCodexFile(rollout, { codexDir }).some(e => e.event_id === added), 'the fixture must insert this row');
    getDb().exec(`
      CREATE TEMP TRIGGER fail_codex_item BEFORE INSERT ON session_items
      WHEN NEW.source_item_id = '${added}'
      BEGIN SELECT RAISE(ABORT, 'injected item failure'); END;
    `);
    try {
      const result = reconcileCodexImport(parseCodexFile(rollout, { codexDir }), { apply: true });
      assert.equal(result.inserted, 2);
    } finally {
      getDb().exec('DROP TRIGGER IF EXISTS fail_codex_item');
    }
    assert.deepEqual(shape(importRows()), expectedRows());
  });

  test('the import hash commits with the rows it describes', () => {
    writeRollout([meta(), turn(), counter(1, 1000, 0, 10), counter(2, 3000, 1000, 30), counter(3, 6000, 2000, 60)]);
    importCodex();
    const before = importRows();
    const hashBefore = getDb().prepare('SELECT file_hash FROM import_state WHERE file_path = ?').get(rollout);
    writeRollout([meta(), turn(), counter(1, 1500, 500, 15)]);
    getDb().exec(`
      CREATE TEMP TRIGGER fail_import_state BEFORE UPDATE ON import_state
      BEGIN SELECT RAISE(ABORT, 'injected hash failure'); END;
    `);
    try {
      assert.throws(() => importCodex(), /injected hash failure/);
    } finally {
      getDb().exec('DROP TRIGGER IF EXISTS fail_import_state');
    }
    // WHY: File hashes and imported rows must agree so future imports do not skip a failed update.
    assert.deepEqual(importRows(), before);
    assert.deepEqual(getDb().prepare('SELECT file_hash FROM import_state WHERE file_path = ?').get(rollout), hashBefore);
  });

  test('the session mode commits with the hash, so a failed mode write is retried', () => {
    const interactive = (): Line => ({ ...meta(), payload: { ...(meta().payload as object), originator: 'codex-tui' } });
    writeRollout([interactive(), turn(), counter(1, 1000, 0, 10)]);
    importCodex();
    getDb().prepare("UPDATE sessions SET metadata = '{}' WHERE id = ?").run(SESSION);
    const hashBefore = getDb().prepare('SELECT file_hash FROM import_state WHERE file_path = ?').get(rollout);
    const rowsBefore = importRows();

    writeRollout([interactive(), turn(), counter(1, 2000, 500, 20)]);
    getDb().exec(`
      CREATE TEMP TRIGGER fail_session_mode BEFORE UPDATE OF metadata ON sessions
      BEGIN SELECT RAISE(ABORT, 'injected mode failure'); END;
    `);
    try {
      assert.throws(() => importCodex(), /injected mode failure/);
    } finally {
      getDb().exec('DROP TRIGGER IF EXISTS fail_session_mode');
    }
    assert.deepEqual(getDb().prepare('SELECT file_hash FROM import_state WHERE file_path = ?').get(rollout), hashBefore);
    assert.deepEqual(importRows(), rowsBefore);

    importCodex();
    const mode = getDb().prepare("SELECT json_extract(metadata, '$.mode') AS mode FROM sessions WHERE id = ?").get(SESSION) as { mode: string };
    assert.equal(mode.mode, 'interactive', 'the next import retries the backfill instead of skipping the file');
  });

  test('a read-only preview matches apply and skips new event IDs owned by other sessions', () => {
    writeRollout([meta(), turn(), counter(1, 1000, 0, 10), counter(2, 3000, 1000, 30), counter(3, 6000, 2000, 60)]);
    importCodex();
    const before = importRows();
    writeRollout([meta(), turn(), counter(1, 1500, 500, 15), patch(2), patch(3)]);
    const events = parseCodexFile(rollout, { codexDir });
    const [collision] = events.filter(event => event.event_type === 'tool_use');
    const foreignSession = 'other-session';
    insertEvent({ ...collision, session_id: foreignSession });

    const writable = getDb();
    const previewDb = new Database(writable.name, { readonly: true, fileMustExist: true });
    let preview;
    try {
      writable.exec('BEGIN IMMEDIATE');
      const removed = writable.prepare('DELETE FROM events WHERE event_id = ?').run(collision.event_id);
      assert.equal(removed.changes, 1);
      const changesBefore = writable.prepare('SELECT total_changes()').pluck().get();
      preview = reconcileCodexImport(events, { apply: false, previewDb });
      assert.equal(writable.prepare('SELECT total_changes()').pluck().get(), changesBefore);
    } finally {
      previewDb.close();
      if (writable.inTransaction) writable.exec('ROLLBACK');
    }
    assert.deepEqual(importRows(), before);
    const applied = reconcileCodexImport(events, { apply: true });
    assert.deepEqual(preview, applied);
    assert.equal(applied.inserted, 1);
    assert.equal(applied.deleted, 2);
    assert.equal(applied.updated, 2);
    assert.equal(applied.unchanged, 1);
    assert.equal(importRows(foreignSession).length, 1);
    assert.deepEqual(reconcileCodexImport(events, { apply: false }), {
      ...applied, inserted: 0, deleted: 0, updated: 0, unchanged: 4,
    });
  });

  test('importing again after a reconcile reports no changes', () => {
    writeRollout([meta(), turn(), counter(1, 1000, 0, 10), counter(2, 3000, 1000, 30)]);
    importCodex();
    writeRollout([meta(), turn(), counter(1, 1500, 500, 15)]);
    importCodex();
    const settled = importRows();

    const again = reconcileCodexImport(parseCodexFile(rollout, { codexDir }), { apply: true });
    assert.deepEqual({ inserted: again.inserted, updated: again.updated, deleted: again.deleted }, { inserted: 0, updated: 0, deleted: 0 });
    assert.deepEqual(importRows(), settled);
  });

  test('the recorded hash is of the bytes that were parsed: the file is read once', () => {
    writeRollout([meta(), turn(), counter(1, 1000, 0, 10)]);
    const reads = mock.method(fs, 'readFileSync');
    try {
      importCodex();
      const ofRollout = reads.mock.calls.filter(c => String(c.arguments[0]) === rollout).length;
      assert.equal(ofRollout, 1);
    } finally {
      reads.mock.restore();
    }
    const state = getDb().prepare('SELECT file_hash FROM import_state WHERE file_path = ?').get(rollout) as { file_hash: string };
    assert.equal(state.file_hash, crypto.createHash('sha256').update(fs.readFileSync(rollout)).digest('hex'));
  });

  test('a date-scoped import never deletes rows', () => {
    writeRollout([meta(), turn(), counter(1, 1000, 0, 10), counter(2, 3000, 1000, 30), counter(3, 6000, 2000, 60)]);
    importCodex();
    const before = importRows().length;
    writeRollout([meta(), turn(), counter(1, 1500, 500, 15)]);
    importCodex({ from: new Date('2026-07-01T00:00:00Z') });
    assert.equal(importRows().length, before);
  });

  test('a session owned by a foreign transcript mode is refused, while codex-jsonl reconciles events without touching browser rows', () => {
    writeRollout([meta(), turn(), counter(1, 1000, 0, 10), counter(2, 3000, 1000, 30), counter(3, 6000, 2000, 60)]);
    importCodex();
    getDb().prepare(`
      INSERT INTO browsing_sessions (id, agent, integration_mode, message_count, user_message_count)
      VALUES (?, 'claude', 'claude-jsonl', 7, 3)
      ON CONFLICT(id) DO UPDATE SET agent = excluded.agent, integration_mode = excluded.integration_mode,
        message_count = excluded.message_count, user_message_count = excluded.user_message_count
    `).run(SESSION);
    const before = importRows();

    writeRollout([meta(), turn(), counter(1, 1500, 500, 15)]);
    const refused = reconcileCodexImport(parseCodexFile(rollout, { codexDir }), { apply: true });

    assert.equal(refused.reconciled, false);
    assert.deepEqual(importRows(), before);
    const foreignMode = getDb().prepare('SELECT integration_mode FROM browsing_sessions WHERE id = ?').get(SESSION) as { integration_mode: string };
    assert.equal(foreignMode.integration_mode, 'claude-jsonl');

    getDb().prepare(`
      UPDATE browsing_sessions SET agent = 'codex', integration_mode = 'codex-jsonl' WHERE id = ?
    `).run(SESSION);
    const reconciled = reconcileCodexImport(parseCodexFile(rollout, { codexDir }), { apply: true });
    assert.equal(reconciled.reconciled, true);
    assert.deepEqual(shape(importRows()), expectedRows());
    const codexRow = getDb().prepare('SELECT integration_mode, message_count, user_message_count FROM browsing_sessions WHERE id = ?').get(SESSION);
    assert.deepEqual(codexRow, { integration_mode: 'codex-jsonl', message_count: 7, user_message_count: 3 });
  });

  test('a rollout without session_meta cannot own a session, so nothing is deleted', () => {
    writeRollout([meta(), turn(), counter(1, 1000, 0, 10), counter(2, 3000, 1000, 30), counter(3, 6000, 2000, 60)]);
    importCodex();
    const before = importRows().length;
    writeRollout([turn(), counter(1, 1500, 500, 15)]);
    const result = reconcileCodexImport(parseCodexFile(rollout, { codexDir }), { apply: true });
    assert.equal(result.reconciled, false);
    assert.equal(result.deleted, 0);
    assert.ok(importRows().length >= before);
  });

  test('a rollout with a line that does not parse deletes nothing, and a full read then reconciles it', () => {
    writeRollout([meta(), turn(), counter(1, 1000, 0, 10), counter(2, 3000, 1000, 30), counter(3, 6000, 2000, 60)]);
    importCodex();
    const stored = importRows().map(r => r.event_id);

    const cut = [meta(), turn(), counter(1, 1500, 500, 15)].map(l => JSON.stringify(l)).join('\n');
    fs.writeFileSync(rollout, `${cut}\n{"type":"event_msg","timestamp":"2026-07`);
    const partial = importCodex();
    assert.equal(partial.totalEventsRemoved, 0);
    assert.deepEqual(stored.filter(id => !importRows().some(r => r.event_id === id)), [], 'no stored row is deleted');

    writeRollout([meta(), turn(), counter(1, 1500, 500, 15)]);
    importCodex();
    assert.deepEqual(shape(importRows()), expectedRows());
  });

  test('reconciling imported events leaves an active OTEL projection intact', () => {
    const edit = (body: string): Line => ({ ...patch(1), payload: { ...(patch(1).payload as Record<string, unknown>), input: `*** Begin Patch\n*** Update File: a.ts\n${body}\n*** End Patch` } });
    writeRollout([meta(), turn(), counter(1, 1000, 0, 10), edit('+x'), counter(3, 6000, 2000, 60)]);
    importCodex();
    insertEvent({
      event_id: 'otel-active-control', session_id: SESSION, agent_type: 'codex', event_type: 'user_prompt',
      status: 'success', tokens_in: 0, tokens_out: 0, source: 'otel', metadata: { message: 'Inspect the build' },
      client_timestamp: new Date().toISOString(),
    });
    const db = getDb();
    const changed = importRows().find(row => row.event_type === 'tool_use')!;
    const legacyTurn = db.prepare(`
      INSERT INTO session_turns (session_id, agent_type, source_turn_id, status)
      VALUES (?, 'codex', ?, 'success')
    `).run(SESSION, changed.event_id).lastInsertRowid;
    db.prepare(`
      INSERT INTO session_items (session_id, turn_id, ordinal, source_item_id, kind, status, payload_json)
      VALUES (?, ?, 0, ?, 'tool_call', 'success', '{}')
    `).run(SESSION, legacyTurn, changed.event_id);

    const otelProjection = () => [
      db.prepare('SELECT * FROM browsing_sessions WHERE id = ?').get(SESSION),
      db.prepare('SELECT * FROM session_turns WHERE session_id = ? AND source_turn_id = ?')
        .get(SESSION, 'otel-active-control'),
      db.prepare('SELECT * FROM session_items WHERE session_id = ? AND source_item_id = ?')
        .get(SESSION, 'otel-active-control'),
    ];
    const before = otelProjection();
    assert.equal((before[0] as { ended_at: string | null }).ended_at, null);

    writeRollout([meta(), turn(), counter(1, 1000, 0, 10), edit('+x\n+y'), counter(3, 6000, 2000, 60)]);
    const result = importCodex();
    assert.deepEqual([result.totalEventsRefreshed, result.totalEventsImported, result.totalEventsRemoved], [1, 0, 0]);
    assert.deepEqual(otelProjection(), before);
    assert.equal(db.prepare('SELECT 1 FROM session_turns WHERE id = ?').get(legacyTurn), undefined);
    assert.equal(db.prepare('SELECT 1 FROM session_items WHERE turn_id = ?').get(legacyTurn), undefined);
  });
});


/** A UUIDv7 whose leading 48 bits encode `iso`, the way Codex mints ids. */
function v7(iso: string, tail = '000000000001'): string {
  const hex = Date.parse(iso).toString(16).padStart(12, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7000-8000-${tail}`;
}
const CHILD = v7('2026-07-25T20:53:37Z', '00000000c41d');
const PARENT = v7('2026-07-20T09:00:00Z', '0000000a4e17');
const childRollout = () => path.join(sessionsDir, `rollout-2026-07-25T20-53-37-${CHILD}.jsonl`);

const spawnMeta = (source: unknown = { subagent: { thread_spawn: { parent_thread_id: PARENT, depth: 1 } } }): Line => ({
  type: 'session_meta',
  timestamp: '2026-07-25T20:53:38Z',
  payload: { id: CHILD, cwd: '/tmp/codex-usage-fixture', timestamp: '2026-07-25T20:53:37Z', source },
});
// WHY: Spawned history can acquire fresh timestamps. Use turn identities to recognize the copied
// prefix.
const turnAt = (issuedIso: string, model = 'gpt-5.6-sol'): Line => ({
  type: 'turn_context', timestamp: '2026-07-25T20:53:38Z', payload: { model, turn_id: v7(issuedIso, '0000000000aa') },
});
const count = (input: number, cached: number, output: number, lastInput = 0): Line => ({
  type: 'event_msg',
  timestamp: '2026-07-25T20:53:38Z',
  payload: {
    type: 'token_count',
    info: {
      total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output },
      last_token_usage: { input_tokens: lastInput, cached_input_tokens: 0, output_tokens: 0 },
    },
  },
});
const copiedPatch: Line = {
  type: 'response_item', timestamp: '2026-07-25T20:53:38Z',
  payload: { type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch\n*** Update File: parent.ts\n+p\n*** End Patch' },
};
const tokenId = (sessionId: string, index: number) =>
  `import-cdx-${crypto.createHash('sha256').update(`codex:${sessionId}:token:${index}`).digest('hex').slice(0, 32)}`;

function writeChild(lines: Line[]): string {
  const file = childRollout();
  fs.writeFileSync(file, lines.map(l => JSON.stringify(l)).join('\n'));
  return file;
}
const usage = (file: string) => parseCodexFile(file, { codexDir }).filter(e => e.event_type === 'llm_response');

describe('a subagent rollout bills only its own activity', () => {
  before(() => { fs.mkdirSync(sessionsDir, { recursive: true }); });

  const copiedPrefix: Line[] = [
    turnAt('2026-07-20T09:00:01Z'), count(400_000, 300_000, 4_000, 400_000), copiedPatch,
    turnAt('2026-07-21T09:00:00Z'), count(900_000, 700_000, 9_000, 500_000), count(1_500_000, 1_200_000, 15_000, 600_000),
  ];

  test('copied history produces no usage and no file change', () => {
    const file = writeChild([spawnMeta(), ...copiedPrefix, turnAt('2026-07-25T20:53:40Z'), count(1_530_000, 1_225_000, 15_500, 30_000)]);
    const events = parseCodexFile(file, { codexDir });

    const llm = events.filter(e => e.event_type === 'llm_response');
    assert.equal(llm.length, 1);
    assert.equal(llm[0].tokens_in + (llm[0].cache_read_tokens ?? 0), 30_000, 'measured from the last copied counter');
    assert.equal(llm[0].cache_read_tokens, 25_000);
    assert.equal(llm[0].tokens_out, 500);
    assert.equal(events.filter(e => e.event_type === 'tool_use').length, 0, 'the parent\'s edit is not the child\'s');
    const end = events.find(e => e.event_type === 'session_end')!;
    assert.equal((end.metadata as Record<string, unknown>)._inherited_counters_skipped, 3);
  });

  test('the child\'s own events keep the ids they always had', () => {
    const file = writeChild([spawnMeta(), ...copiedPrefix, turnAt('2026-07-25T20:53:40Z'), count(1_530_000, 1_225_000, 15_500, 30_000)]);
    assert.deepEqual(usage(file).map(e => e.event_id), [tokenId(CHILD, 4)]);
  });

  test('the session model comes from the child\'s first own turn', () => {
    const file = writeChild([spawnMeta(), ...copiedPrefix, turnAt('2026-07-25T20:53:40Z', 'gpt-5.6-terra'), count(1_530_000, 1_225_000, 15_500, 30_000)]);
    const start = parseCodexFile(file, { codexDir }).find(e => e.event_type === 'session_start')!;
    assert.equal(start.model, 'gpt-5.6-terra');
  });

  test('a compacted child keeps billing its own earlier usage', () => {
    const file = writeChild([
      spawnMeta(), { type: 'compacted', timestamp: '2026-07-25T20:53:38Z', payload: {} },
      turnAt('2026-07-25T21:10:00Z'), count(3_600_000, 3_100_000, 21_000, 0), count(3_630_000, 3_125_000, 21_100, 30_000),
    ]);
    const llm = usage(file);
    assert.equal(llm.reduce((sum, e) => sum + e.tokens_in + (e.cache_read_tokens ?? 0), 0), 3_630_000);
  });

  test('a child whose first counter follows its own tool call is billed as before', () => {
    const file = writeChild([spawnMeta(), turnAt('2026-07-25T20:53:40Z'), copiedPatch, count(230_000, 200_000, 2_000, 230_000)]);
    const events = parseCodexFile(file, { codexDir });
    assert.equal(usage(file)[0].tokens_in + (usage(file)[0].cache_read_tokens ?? 0), 230_000);
    assert.equal(events.filter(e => e.event_type === 'tool_use').length, 1, 'an edit after the boundary is the child\'s');
  });

  test('a repeated counter just after the boundary adds nothing', () => {
    const file = writeChild([spawnMeta(), ...copiedPrefix, turnAt('2026-07-25T20:53:40Z'), count(1_500_000, 1_200_000, 15_000, 600_000)]);
    assert.equal(usage(file).length, 0);
  });

  test('a subagent with no datable turn is billed as before and flagged', () => {
    const undated = copiedPrefix.map(l => l.type === 'turn_context' ? { ...l, payload: { model: 'gpt-5.6-sol' } } : l);
    const file = writeChild([spawnMeta(), ...undated]);
    const events = parseCodexFile(file, { codexDir });
    assert.equal(events.filter(e => e.event_type === 'llm_response').length, 3);
    const start = events.find(e => e.event_type === 'session_start')!;
    assert.equal((start.metadata as Record<string, unknown>)._subagent_boundary, 'unresolved');
  });

  test('a non-subagent rollout is untouched even with the same shape', () => {
    const file = writeChild([spawnMeta('cli'), ...copiedPrefix, turnAt('2026-07-25T20:53:40Z'), count(1_530_000, 1_225_000, 15_500, 30_000)]);
    const events = parseCodexFile(file, { codexDir });
    assert.equal(events.filter(e => e.event_type === 'llm_response').length, 4);
    assert.equal(events.filter(e => e.event_type === 'tool_use').length, 1);
    const start = events.find(e => e.event_type === 'session_start')!;
    assert.equal((start.metadata as Record<string, unknown>)._subagent_boundary, undefined);
  });

  test('re-importing a child stored before the boundary removes the copied rows and keeps its own row', () => {
    assert.equal(fs.realpathSync(getDb().name), fs.realpathSync(process.env.AGENTMONITOR_DB_PATH!));
    getDb().exec('DELETE FROM events; DELETE FROM sessions; DELETE FROM import_state; DELETE FROM session_items; DELETE FROM session_turns; DELETE FROM browsing_sessions; DELETE FROM session_trace_summary;');
    for (const f of fs.readdirSync(sessionsDir)) fs.rmSync(path.join(sessionsDir, f));
    const own = [turnAt('2026-07-25T20:53:40Z'), count(1_530_000, 1_225_000, 15_500, 30_000)];
    writeChild([spawnMeta('cli'), ...copiedPrefix, ...own]);
    runImport({ source: 'codex', codexDir });
    const ownRowBefore = getDb().prepare('SELECT id, created_at FROM events WHERE event_id = ?').get(tokenId(CHILD, 4));

    writeChild([spawnMeta(), ...copiedPrefix, ...own]);
    runImport({ source: 'codex', codexDir });

    const llm = getDb().prepare(`SELECT event_id, tokens_in + cache_read_tokens AS input FROM events WHERE session_id = ? AND event_type = 'llm_response'`).all(CHILD) as Array<{ event_id: string; input: number }>;
    assert.deepEqual(llm, [{ event_id: tokenId(CHILD, 4), input: 30_000 }]);
    assert.deepEqual(getDb().prepare('SELECT id, created_at FROM events WHERE event_id = ?').get(tokenId(CHILD, 4)), ownRowBefore);
    assert.equal((getDb().prepare(`SELECT COUNT(*) AS n FROM events WHERE session_id = ? AND event_type = 'tool_use'`).get(CHILD) as { n: number }).n, 0);
  });
});


type Usage3 = [input: number, cached: number, output: number];
const asUsage = ([input, cached, output]: Usage3) => ({
  input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: output,
  reasoning_output_tokens: 0, total_tokens: input + output,
});
/** Codex's per-request usage line: the request's usage and the thread's running total after it. */
const record = (minute: number, responseId: string, own: Usage3, thread: Usage3, threadId = SESSION, model?: string): Line => ({
  type: 'token_usage_record',
  timestamp: `2026-07-12T10:${String(minute).padStart(2, '0')}:10Z`,
  payload: {
    session_id: threadId, thread_id: threadId, turn_id: 'turn', root_turn_id: 'turn', response_id: responseId,
    model, usage: asUsage(own), turn_token_usage: asUsage(own), thread_token_usage: asUsage(thread),
  },
});
const compacted = (minute: number, responseId: string): Line => ({
  type: 'compacted',
  timestamp: `2026-07-12T10:${String(minute).padStart(2, '0')}:20Z`,
  payload: { message: '', replacement_history: [], compaction_response_id: responseId },
});
const compactionId = (responseId: string, sessionId = SESSION) =>
  `import-cdx-${crypto.createHash('sha256').update(`codex:${sessionId}:response:${responseId}`).digest('hex').slice(0, 32)}`;
const llmRows = () => parseCodexFile(rollout, { codexDir }).filter(e => e.event_type === 'llm_response');
const sessionEnd = () => parseCodexFile(rollout, { codexDir }).find(e => e.event_type === 'session_end')!.metadata as Record<string, unknown>;
/** Everything billed, cache-inclusive input plus output, as Codex's thread total counts it. */
const billed = () => llmRows().reduce((sum, e) => sum + e.tokens_in + (e.cache_read_tokens ?? 0) + e.tokens_out, 0);

// WHY: Sessions can start before per-request records existed, so newer records may omit the opening
// activity still present in the counter.
const compactionRollout = (overrides: { secondCounter?: Line; compactRecord?: Line; compactLine?: Line } = {}): Line[] => [
  meta(), turn(), counter(0, 400, 0, 10),
  record(1, 'resp-1', [1_000, 800, 50], [1_400, 800, 60]), counter(1, 1_400, 800, 60),
  overrides.compactRecord ?? record(2, 'resp-compact', [5_000, 4_000, 300], [6_400, 4_800, 360]),
  overrides.compactLine ?? compacted(2, 'resp-compact'),
  overrides.secondCounter ?? counter(2, 1_400, 800, 60),
  record(3, 'resp-3', [2_000, 1_500, 70], [8_400, 6_300, 430]), counter(3, 3_400, 2_300, 130),
];

describe('on the counter path, a compaction request is billed once', () => {
  before(() => { fs.mkdirSync(sessionsDir, { recursive: true }); });

  test('the compaction Codex recorded but left out of its counter becomes its own row', () => {
    writeRollout(compactionRollout());
    const compaction = llmRows().find(e => e.event_id === compactionId('resp-compact'));
    assert.ok(compaction, 'the compaction is billed');
    assert.equal(compaction.tokens_in, 1_000, 'uncached input');
    assert.equal(compaction.cache_read_tokens, 4_000);
    assert.equal(compaction.tokens_out, 300);
    assert.equal(compaction.model, 'gpt-5.6-terra');
    assert.equal(compaction.client_timestamp, '2026-07-12T10:02:10Z');
    assert.ok((compaction.cost_usd ?? 0) > 0);
    assert.equal(billed(), 8_400 + 430, 'the rows add up to Codex\'s own thread total');
    assert.deepEqual(sessionEnd().total_thread_tokens, { input_tokens: 8_400, cached_input_tokens: 6_300, output_tokens: 430 });
    assert.equal(sessionEnd()._usage_instrument, 'counter');
  });

  test('a compaction on the counter path keeps its request model', () => {
    writeRollout(compactionRollout({
      compactRecord: record(2, 'resp-compact', [5_000, 4_000, 300], [6_400, 4_800, 360], SESSION, 'gpt-5.6-sol'),
    }));
    assert.equal(llmRows().find(e => e.event_id === compactionId('resp-compact'))?.model, 'gpt-5.6-sol');
    assert.equal(billed(), 8_400 + 430);
  });

  test('counter rows keep the ids they had before compactions were billed', () => {
    const lines = compactionRollout();
    writeRollout(lines.filter(l => l.type !== 'token_usage_record' && l.type !== 'compacted'));
    const before = llmRows().map(e => e.event_id);
    writeRollout(lines);
    assert.deepEqual(llmRows().map(e => e.event_id).filter(id => id !== compactionId('resp-compact')), before);
  });

  test('a compaction already inside the counter is not billed twice', () => {
    writeRollout(compactionRollout({ secondCounter: counter(2, 6_400, 4_800, 360) }));
    assert.equal(llmRows().some(e => e.event_id === compactionId('resp-compact')), false);
    assert.equal(sessionEnd()._compactions_unbilled, 1);
  });

  test('a record from another thread is not this session\'s usage', () => {
    writeRollout(compactionRollout({ compactRecord: record(2, 'resp-compact', [5_000, 4_000, 300], [6_400, 4_800, 360], 'another-thread') }));
    assert.equal(llmRows().some(e => e.event_id === compactionId('resp-compact')), false);
  });

  test('another thread\'s record is not billed even when this thread\'s total grows by its usage', () => {
    writeRollout([
      meta(), turn(), counter(0, 400, 0, 10),
      record(1, 'resp-1', [1_000, 800, 50], [1_400, 800, 60]), counter(1, 1_400, 800, 60),
      record(2, 'resp-compact', [5_000, 4_000, 300], [5_000, 4_000, 300], 'another-thread'), compacted(2, 'resp-compact'),
      record(2, 'resp-own', [0, 0, 0], [6_400, 4_800, 360]), counter(2, 1_400, 800, 60),
    ]);
    assert.equal(llmRows().some(e => e.event_id === compactionId('resp-compact')), false);
  });

  test('another thread\'s record does not move this thread\'s total', () => {
    const lines = compactionRollout();
    const at = lines.findIndex(l => l.type === 'compacted');
    lines.splice(at + 1, 0, record(2, 'resp-foreign', [9, 9, 9], [99_999, 99_999, 99_999], 'another-thread'));
    writeRollout(lines);
    assert.ok(llmRows().some(e => e.event_id === compactionId('resp-compact')), 'the own compaction is still billed');
  });

  test('a compaction whose request has no record is counted, not guessed', () => {
    writeRollout(compactionRollout({ compactLine: compacted(2, 'resp-unrecorded') }));
    assert.equal(llmRows().some(e => e.event_id === compactionId('resp-unrecorded')), false);
    assert.equal(sessionEnd()._compactions_unbilled, 1);
  });

  test('a counter that resets after the compaction fails closed', () => {
    writeRollout(compactionRollout({ secondCounter: counter(2, 10, 0, 1) }));
    assert.equal(llmRows().some(e => e.event_id === compactionId('resp-compact')), false);
    assert.equal(sessionEnd()._compactions_unbilled, 1);
  });

  test('a compaction at the end of the file is checked against the last counter', () => {
    writeRollout([
      meta(), turn(), counter(0, 400, 0, 10),
      record(1, 'resp-1', [1_000, 800, 50], [1_400, 800, 60]), counter(1, 1_400, 800, 60),
      record(2, 'resp-compact', [5_000, 4_000, 300], [6_400, 4_800, 360]), compacted(2, 'resp-compact'),
    ]);
    assert.ok(llmRows().some(e => e.event_id === compactionId('resp-compact')));
    assert.equal(billed(), 6_400 + 360);
  });

  test('a compaction named twice is billed once', () => {
    const lines = compactionRollout();
    const at = lines.findIndex(l => l.type === 'compacted');
    lines.splice(at + 1, 0, compacted(2, 'resp-compact'));
    writeRollout(lines);
    assert.equal(llmRows().filter(e => e.event_id === compactionId('resp-compact')).length, 1);
  });

  test('a rollout without usage records parses exactly as before', () => {
    writeRollout([meta(), turn(), counter(1, 1_000, 800, 50), { type: 'compacted', timestamp: '2026-07-12T10:02:00Z', payload: { message: '' } }, counter(3, 3_000, 2_300, 120)]);
    const events = parseCodexFile(rollout, { codexDir });
    assert.equal(events.filter(e => e.event_type === 'llm_response').length, 2);
    const end = events.find(e => e.event_type === 'session_end')!.metadata as Record<string, unknown>;
    assert.equal('total_thread_tokens' in end, false);
    assert.equal('_compactions_unbilled' in end, false);
  });

  test('a compaction copied into a subagent from its parent is not the child\'s', () => {
    const file = writeChild([
      spawnMeta(), turnAt('2026-07-20T09:00:01Z'), count(400_000, 300_000, 4_000, 400_000),
      { ...record(2, 'resp-parent-compact', [5_000, 4_000, 300], [405_000, 304_000, 4_300], CHILD), timestamp: '2026-07-25T20:53:38Z' },
      { ...compacted(2, 'resp-parent-compact'), timestamp: '2026-07-25T20:53:38Z' },
      turnAt('2026-07-25T20:53:40Z'), count(430_000, 325_000, 4_500, 30_000),
    ]);
    assert.equal(usage(file).some(e => e.event_id === compactionId('resp-parent-compact', CHILD)), false);
    const end = parseCodexFile(file, { codexDir }).find(e => e.event_type === 'session_end')!.metadata as Record<string, unknown>;
    assert.equal('_compactions_unbilled' in end, false, 'the parent\'s compaction is not the child\'s to bill or to miss');
  });
});

const requestId = compactionId;
const turnAbortedAt = (minute: number): Line => ({
  type: 'event_msg', timestamp: `2026-07-12T10:${String(minute).padStart(2, '0')}:40Z`, payload: { type: 'turn_aborted', reason: 'interrupted' },
});
const requestRollout = (): Line[] => [
  meta(), turn(),
  record(1, 'resp-1', [1_000, 800, 50], [1_000, 800, 50]), counter(1, 1_000, 800, 50), patch(1),
  record(2, 'resp-compact', [5_000, 4_000, 300], [6_000, 4_800, 350]), compacted(2, 'resp-compact'), counter(2, 1_000, 800, 50),
  record(3, 'resp-aborted', [700, 600, 20], [6_700, 5_400, 370]), turnAbortedAt(3),
  turn('gpt-5.6-sol'), record(4, 'resp-4', [2_000, 1_500, 70], [8_700, 6_900, 440]), counter(4, 3_000, 2_300, 120), patch(4),
];
const patchIds = () => parseCodexFile(rollout, { codexDir }).filter(e => e.tool_name === 'apply_patch').map(e => e.event_id);

describe('a rollout recorded per request from its first request is billed per request', () => {
  before(() => { fs.mkdirSync(sessionsDir, { recursive: true }); });

  test('each own request is one row keyed by its response, and no counter is billed', () => {
    writeRollout(requestRollout());
    assert.deepEqual(llmRows().map(e => e.event_id), ['resp-1', 'resp-compact', 'resp-aborted', 'resp-4'].map(id => requestId(id)));
    const first = llmRows()[0];
    assert.equal(first.tokens_in, 200, 'uncached input');
    assert.equal(first.cache_read_tokens, 800);
    assert.equal(first.tokens_out, 50);
    assert.equal(first.client_timestamp, '2026-07-12T10:01:10Z');
    assert.ok((first.cost_usd ?? 0) > 0);
    assert.equal(sessionEnd()._usage_instrument, 'request');
  });

  test('the rows add up to Codex\'s thread total, the aborted turn\'s request included', () => {
    writeRollout(requestRollout());
    assert.equal(billed(), 8_700 + 440);
    assert.equal('_compactions_unbilled' in sessionEnd(), false);
  });

  test('each request is priced with the model of its own turn', () => {
    writeRollout(requestRollout());
    assert.deepEqual(llmRows().map(e => e.model), ['gpt-5.6-terra', 'gpt-5.6-terra', 'gpt-5.6-terra', 'gpt-5.6-sol']);
  });

  test('a request model overrides its turn only for that response', () => {
    writeRollout([
      meta(), turn(),
      record(1, 'resp-1', [1_000, 800, 50], [1_000, 800, 50], SESSION, 'gpt-5.6-sol'),
      record(2, 'resp-2', [700, 600, 20], [1_700, 1_400, 70]),
      record(3, 'resp-3', [300, 200, 10], [2_000, 1_600, 80], SESSION, 'gpt-5.6-terra'),
    ]);
    const rows = llmRows();
    assert.deepEqual(rows.map(row => row.model), ['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-terra']);
    assert.deepEqual(rows.map(row => (row.metadata as Record<string, unknown>)._model_source), ['token_usage_record', 'turn_context', 'turn_context']);
    assert.equal(rows[0].cost_usd, (200 * 5 + 800 * 0.5 + 50 * 30) / 1_000_000);
    assert.equal(billed(), 2_000 + 80);
  });

  test('a compaction keeps the id and the source it had on the counter path', () => {
    writeRollout(requestRollout());
    const sources = llmRows().map(e => (e.metadata as Record<string, unknown>)._usage_source);
    assert.deepEqual(sources, ['request', 'compaction', 'request', 'request']);
  });

  test('a compaction named before its record is billed once, from the record', () => {
    const lines = requestRollout();
    const at = lines.findIndex(l => l.type === 'compacted');
    const [named] = lines.splice(at, 1);
    lines.splice(at - 1, 0, named);
    writeRollout(lines);
    assert.equal(llmRows().filter(e => e.event_id === requestId('resp-compact')).length, 1);
    assert.equal(billed(), 8_700 + 440);
    assert.equal('_compactions_unbilled' in sessionEnd(), false);
  });

  test('file changes keep the ids the counter path gave them', () => {
    const lines = requestRollout();
    writeRollout(lines.filter(l => l.type !== 'token_usage_record'));
    const before = patchIds();
    assert.equal(before.length, 2);
    writeRollout(lines);
    assert.deepEqual(patchIds(), before);
  });

  test('a request recorded twice is billed once', () => {
    const lines = requestRollout();
    lines.splice(3, 0, record(1, 'resp-1', [1_000, 800, 50], [1_000, 800, 50]));
    writeRollout(lines);
    assert.equal(llmRows().filter(e => e.event_id === requestId('resp-1')).length, 1);
  });

  test('another thread\'s record in the rollout is not billed', () => {
    const lines = requestRollout();
    lines.splice(3, 0, record(1, 'resp-foreign', [9, 9, 9], [9, 9, 9], 'another-thread'));
    writeRollout(lines);
    assert.equal(llmRows().some(e => e.event_id === requestId('resp-foreign')), false);
    assert.equal(sessionEnd()._usage_instrument, 'request');
  });

  test('another thread\'s record ahead of the first own one does not decide the instrument', () => {
    const lines = requestRollout();
    lines.splice(2, 0, record(1, 'resp-foreign', [9, 9, 9], [99, 99, 99], 'another-thread'));
    writeRollout(lines);
    assert.equal(sessionEnd()._usage_instrument, 'request');
  });

  test('a subagent bills its own requests and none of its copied history', () => {
    const own = (minute: number, responseId: string, usage3: Usage3, thread: Usage3): Line =>
      ({ ...record(minute, responseId, usage3, thread, CHILD), timestamp: `2026-07-25T20:5${minute}:39Z` });
    const file = writeChild([
      spawnMeta(), turnAt('2026-07-20T09:00:01Z'), count(400_000, 300_000, 4_000, 400_000),
      record(1, 'resp-parent', [400_000, 300_000, 4_000], [400_000, 300_000, 4_000], PARENT),
      turnAt('2026-07-25T20:53:40Z'), own(4, 'resp-child-1', [3_000, 2_000, 100], [3_000, 2_000, 100]),
      count(403_000, 302_000, 4_100), own(5, 'resp-child-2', [4_000, 3_000, 200], [7_000, 5_000, 300]),
      count(407_000, 305_000, 4_300),
    ]);
    assert.deepEqual(usage(file).map(e => e.event_id), [compactionId('resp-child-1', CHILD), compactionId('resp-child-2', CHILD)]);
    const end = parseCodexFile(file, { codexDir }).find(e => e.event_type === 'session_end')!.metadata as Record<string, unknown>;
    assert.equal(end._usage_instrument, 'request');
  });

  test('a rollout whose records start mid-thread keeps the counter', () => {
    writeRollout(compactionRollout());
    assert.equal(sessionEnd()._usage_instrument, 'counter');
    assert.equal(llmRows().filter(e => (e.metadata as Record<string, unknown>)._usage_source === undefined).length, 3);
  });

  const writeRaw = (lines: Array<Line | string>) =>
    fs.writeFileSync(rollout, lines.map(l => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n'));

  test('a record that does not parse, with lines after it, leaves the session to the counter', () => {
    writeRaw([
      meta(), turn(),
      record(1, 'resp-1', [100, 0, 10], [100, 0, 10]), counter(1, 100, 0, 10),
      '{"type":"token_usage_record","payload":{"response_id":"resp-2",', counter(2, 200, 0, 20),
    ]);
    assert.equal(sessionEnd()._usage_instrument, 'counter');
    assert.equal(billed(), 200 + 20);
  });

  test('records that do not add up to the thread total leave the session to the counter', () => {
    writeRollout([
      meta(), turn(),
      record(1, 'resp-1', [100, 0, 10], [100, 0, 10]), counter(1, 100, 0, 10),
      counter(2, 200, 0, 20),
      record(3, 'resp-3', [100, 0, 10], [300, 0, 30]), counter(3, 300, 0, 30),
    ]);
    assert.equal(sessionEnd()._usage_instrument, 'counter');
    assert.equal(billed(), 300 + 30);
  });

  test('a counter that grows past the last record leaves the session to the counter', () => {
    writeRollout([
      meta(), turn(),
      record(1, 'resp-1', [100, 0, 10], [100, 0, 10]), counter(1, 100, 0, 10),
      counter(2, 200, 0, 20),
    ]);
    assert.equal(sessionEnd()._usage_instrument, 'counter');
    assert.equal(billed(), 200 + 20);
  });

  test('a partial last line, a write in progress, keeps the request path', () => {
    writeRaw([...requestRollout(), '{"type":"token_usage_rec']);
    assert.equal(sessionEnd()._usage_instrument, 'request');
    assert.equal(billed(), 8_700 + 440);
  });
});

describe('an insert-only import never bills a request beside its counter row', () => {
  // WHY: Date-scoped and partially unreadable imports do not have enough source coverage to remove
  // older accounting rows.
  before(() => { fs.mkdirSync(sessionsDir, { recursive: true }); });
  beforeEach(() => {
    assert.equal(fs.realpathSync(getDb().name), fs.realpathSync(process.env.AGENTMONITOR_DB_PATH!));
    getDb().exec('DELETE FROM events; DELETE FROM sessions; DELETE FROM import_state; DELETE FROM session_items; DELETE FROM session_turns; DELETE FROM browsing_sessions;');
  });
  const usageTotal = () => importRows().reduce((sum, row) => sum + row.tokens_in + row.cache_read_tokens + row.tokens_out, 0);
  const requestRows = () => (getDb().prepare(`
    SELECT COUNT(*) AS n FROM events WHERE session_id = ? AND json_extract(metadata, '$._usage_source') = 'request'
  `).get(SESSION) as { n: number }).n;
  const storeFromCounter = () => {
    const lines = requestRollout();
    writeRollout(lines.filter(l => l.type !== 'token_usage_record'));
    runImport({ source: 'codex', codexDir });
    return lines;
  };

  test('a date-scoped import of a session stored from the counter keeps the counter', () => {
    const lines = storeFromCounter();
    const before = usageTotal();
    writeRollout(lines);
    runImport({ source: 'codex', codexDir, from: new Date('2026-07-01T00:00:00Z'), force: true });
    assert.equal(requestRows(), 0, 'no request row lands beside the counter row it repeats');
    assert.equal(usageTotal(), before + 5_000 + 300, 'only the compaction the counter left out is added');
  });

  test('a rollout with a malformed line keeps a counter-stored session on the counter', () => {
    const lines = storeFromCounter();
    const before = usageTotal();
    fs.writeFileSync(rollout, `${lines.map(l => JSON.stringify(l)).join("\n")}\n{not json`);
    runImport({ source: 'codex', codexDir, force: true });
    assert.equal(requestRows(), 0);
    assert.equal(usageTotal(), before + 5_000 + 300);
  });

  test('a session stored per request keeps its rows when a malformed first record drops the parse to the counter', () => {
    const lines = requestRollout();
    writeRollout(lines);
    runImport({ source: 'codex', codexDir });
    const before = usageTotal();
    const first = lines.findIndex(l => l.type === 'token_usage_record');
    fs.writeFileSync(rollout, lines.map((l, i) => (i === first ? '{not json' : JSON.stringify(l))).join('\n'));
    runImport({ source: 'codex', codexDir, force: true });
    assert.equal(usageTotal(), before, 'no counter row lands beside the request rows it repeats');
  });

  test('a session not yet stored is billed per request on the insert-only path', () => {
    writeRollout(requestRollout());
    runImport({ source: 'codex', codexDir, from: new Date('2026-07-01T00:00:00Z') });
    assert.equal(usageTotal(), 8_700 + 440);
  });
});
