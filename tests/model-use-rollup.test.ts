import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, beforeEach } from 'node:test';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-model-use-rollup-'));
process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'test.db');
process.env.AGENTMONITOR_TIMEZONE = 'UTC';

const { getDb, closeDb } = await import('../src/db/connection.js');
const { initSchema } = await import('../src/db/schema.js');
const { insertEvent } = await import('../src/db/queries.js');
const { getAnalyticsChangeMarkers } = await import('../src/db/v2-queries.js');
const { advanceModelUseRollup, modelUseBuckets, suspendModelUseRollup } = await import('../src/db/model-use-rollup.js');

initSchema();
const db = getDb();
assert.equal(db.name, process.env.AGENTMONITOR_DB_PATH);

after(() => {
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const at = (day: number, hour: number, minute = 0) => new Date(Date.UTC(2026, 3, day, hour, minute)).toISOString();
let seq = 0;
function use(agent: string, model: string | null, when: string | null, source = 'api'): number {
  const row = insertEvent({
    event_id: `use-${++seq}`,
    session_id: `s-${agent}`,
    agent_type: agent,
    event_type: 'llm_response',
    status: 'success',
    tokens_in: 1,
    tokens_out: 1,
    model: model ?? undefined,
    source,
    client_timestamp: when ?? undefined,
    metadata: null,
  });
  return Number((row as { id: number }).id);
}

function fullScan(): Array<{ agent_type: string; model: string; first_at: string }> {
  return db.prepare(`
    SELECT agent_type, model, strftime('%Y-%m-%dT%H:%M:%fZ', MIN(jd)) AS first_at
    FROM (
      SELECT agent_type, model, julianday(COALESCE(client_timestamp, created_at)) AS jd
      FROM events
      WHERE model IS NOT NULL AND model NOT IN ('', 'codex-auto-review', '<synthetic>') AND source != 'benchmark'
        AND (client_timestamp IS NOT NULL OR source IS NULL OR source != 'import')
    )
    WHERE jd IS NOT NULL
    GROUP BY agent_type, model, CAST((jd - 2440587.5) * 86400000 + 0.5 AS INTEGER) / 900000
  `).all() as Array<{ agent_type: string; model: string; first_at: string }>;
}

const canonical = (rows: Array<{ agent_type: string; model: string; first_at: string }>) =>
  rows.map(row => `${row.agent_type}|${row.model}|${row.first_at}`).sort();

function catchUp(): void {
  for (let i = 0; i < 100 && !advanceModelUseRollup(db, 3).done; i++);
}

const range = { date_from: '2026-04-01', date_to: '2026-04-30' };

beforeEach(() => {
  db.exec('DELETE FROM events');
});

function seed(): void {
  for (const day of [2, 3, 4, 5]) {
    use('codex', 'gpt-5.1-codex', at(day, 9, 7));
    use('codex', 'gpt-5.1-codex', at(day, 9, 22));
    use('claude_code', 'claude-opus-5-5', at(day, 14));
  }
  use('claude_code', 'claude-sonnet-5-5', at(6, 10));
  use('codex', 'codex-auto-review', at(2, 8));
  use('claude_code', '<synthetic>', at(2, 8));
  use('claude_code', 'claude-opus-5-5', at(1, 1), 'benchmark');
  use('antigravity', 'gemini-undated-import', null, 'import');
  use('codex', '', at(1, 1));
  use('codex', null, at(1, 1));
}

test('the rollup answers exactly what the full scan answers, filters included', () => {
  seed();
  const expected = canonical(fullScan());
  assert.ok(expected.length >= 9, 'fixture spans several agents, models and quarter hours');
  catchUp();
  assert.deepEqual(canonical(modelUseBuckets(db)), expected);
  assert.deepEqual(getAnalyticsChangeMarkers(range).markers.filter(m => m.kind === 'model').map(m => `${m.agent}|${'model' in m ? m.model : ''}`),
    ['codex|gpt-5.1-codex', 'claude|claude-opus-5-5']);
});

test('events stored after the last fold, late ones included, count before the next fold', () => {
  seed();
  catchUp();
  use('codex', 'gpt-5.1-codex', at(1, 23));
  use('gemini', 'gemini-3-pro', at(7, 12));
  assert.deepEqual(canonical(modelUseBuckets(db)), canonical(fullScan()));
  catchUp();
  assert.deepEqual(canonical(modelUseBuckets(db)), canonical(fullScan()));
});

test('reads come from the stored rollup, not a scan of every event', () => {
  seed();
  catchUp();
  db.prepare("INSERT INTO model_use_quarter_hours (agent_type, model, bucket, first_jd) VALUES ('planted', 'only-in-rollup', 0, 2440588.0)").run();
  assert.ok(modelUseBuckets(db).some(row => row.model === 'only-in-rollup'));
});

test('deleting a folded event that counted makes reads fall back until the rollup is rebuilt', () => {
  seed();
  const earliest = use('codex', 'gpt-5.1-codex', at(1, 6));
  catchUp();
  db.prepare('DELETE FROM events WHERE id = ?').run(earliest);
  assert.deepEqual(canonical(modelUseBuckets(db)), canonical(fullScan()), 'reads stay exact while the rollup is stale');
  const progress = advanceModelUseRollup(db, 3);
  assert.equal(progress.reset, true, 'the next fold rebuilds from scratch');
  catchUp();
  assert.deepEqual(canonical(modelUseBuckets(db)), canonical(fullScan()));
});

test('changing the model or time of a folded event invalidates the rollup; other columns do not', () => {
  seed();
  const moved = use('codex', 'gpt-5.1-codex', at(1, 6));
  catchUp();
  db.prepare('UPDATE events SET cost_usd = 1.5, tokens_in = 99, metadata = ? WHERE id = ?').run('{"x":1}', moved);
  assert.equal(advanceModelUseRollup(db, 3).reset, false, 'cost, tokens and metadata do not affect model use');

  db.prepare('UPDATE events SET client_timestamp = ? WHERE id = ?').run(at(8, 6), moved);
  assert.deepEqual(canonical(modelUseBuckets(db)), canonical(fullScan()));
  assert.equal(advanceModelUseRollup(db, 3).reset, true);
  catchUp();

  db.prepare("UPDATE events SET model = 'gpt-5.2-codex' WHERE id = ?").run(moved);
  assert.deepEqual(canonical(modelUseBuckets(db)), canonical(fullScan()));
  catchUp();
  assert.deepEqual(canonical(modelUseBuckets(db)), canonical(fullScan()));

  const benchmark = use('claude_code', 'claude-opus-5-5', at(1, 2), 'benchmark');
  catchUp();
  db.prepare("UPDATE events SET source = 'api' WHERE id = ?").run(benchmark);
  assert.deepEqual(canonical(modelUseBuckets(db)), canonical(fullScan()), 'a row that starts to count is seen');
});

test('without its triggers the rollup is not trusted, and the next fold restores them', () => {
  seed();
  catchUp();
  db.exec('DROP TRIGGER events_model_use_delete');
  db.prepare("INSERT INTO model_use_quarter_hours (agent_type, model, bucket, first_jd) VALUES ('planted', 'stale', 0, 2440588.0)").run();
  assert.ok(!modelUseBuckets(db).some(row => row.model === 'stale'), 'a rollup that may have missed deletes is not read');
  assert.equal(advanceModelUseRollup(db, 3).reset, true);
  catchUp();
  assert.deepEqual(canonical(modelUseBuckets(db)), canonical(fullScan()));
});

test('a store that never built the rollup is read by full scan', () => {
  seed();
  db.exec('DROP TABLE IF EXISTS model_use_quarter_hours; DROP TABLE IF EXISTS analytics_rollup_state;');
  for (const name of ['events_model_use_delete', 'events_model_use_update']) db.exec(`DROP TRIGGER IF EXISTS ${name}`);
  assert.deepEqual(canonical(modelUseBuckets(db)), canonical(fullScan()));
});

test('suspending the rollup for bulk work makes reads fall back until the next fold rebuilds it', () => {
  seed();
  catchUp();
  suspendModelUseRollup(db);
  db.prepare("INSERT INTO model_use_quarter_hours (agent_type, model, bucket, first_jd) VALUES ('planted', 'suspended', 0, 2440588.0)").run();
  assert.ok(!modelUseBuckets(db).some(row => row.model === 'suspended'));
  db.prepare('DELETE FROM events WHERE id IN (SELECT id FROM events ORDER BY id LIMIT 3)').run();
  assert.equal(advanceModelUseRollup(db, 3).reset, true);
  catchUp();
  assert.deepEqual(canonical(modelUseBuckets(db)), canonical(fullScan()));
});
