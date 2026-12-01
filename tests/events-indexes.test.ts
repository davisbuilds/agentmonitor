import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';

import type { closeDb as closeDbType, getDb as getDbType } from '../src/db/connection.js';
import type { initSchema as initSchemaType } from '../src/db/schema.js';

let tempDir = '';
let initSchema: typeof initSchemaType;
let closeDb: typeof closeDbType;
let getDb: typeof getDbType;

before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-events-indexes-'));
  process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'events-indexes.db');

  const schema = await import('../src/db/schema.js');
  const dbModule = await import('../src/db/connection.js');
  initSchema = schema.initSchema;
  closeDb = dbModule.closeDb;
  getDb = dbModule.getDb;

  initSchema();

  const db = getDb();
  const insert = db.prepare(
    `INSERT INTO events (event_id, session_id, agent_type, event_type, tool_name, created_at, model, tokens_in, tokens_out, cost_usd)
     VALUES (?, ?, 'claude', 'tool_use', 'Edit', ?, 'claude-opus-4-8', 10, 20, 0.01)`,
  );
  for (let i = 0; i < 50; i++) {
    insert.run(`evt-${i}`, `session-${i % 5}`, `2026-05-${String((i % 28) + 1).padStart(2, '0')}T00:00:00Z`);
  }
});

after(() => {
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function indexNames(): Set<string> {
  return new Set(
    (getDb().prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='events'").all() as Array<{ name: string }>).map(
      r => r.name,
    ),
  );
}

function queryPlan(sql: string, ...params: unknown[]): string {
  return (getDb().prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>)
    .map(r => r.detail)
    .join(' | ');
}

test('the redundant bare session_id index is dropped (superseded by composite)', () => {
  const names = indexNames();
  assert.equal(names.has('idx_events_session_id'), false, 'bare idx_events_session_id should be superseded');
});

test('filter-option enumeration keeps the event-type index', () => {
  // WHY: The low-cardinality index still matters because it covers the distinct-value filter query.
  assert.ok(indexNames().has('idx_events_event_type'), 'idx_events_event_type should be retained for DISTINCT enumeration');
});

test('filter-option DISTINCT enumeration uses a covering index (no temp b-tree)', () => {
  for (const column of ['agent_type', 'event_type']) {
    const plan = queryPlan(`SELECT DISTINCT ${column} FROM events WHERE ${column} IS NOT NULL ORDER BY ${column}`);
    assert.match(plan, /COVERING INDEX/, `${column}: expected covering index, got: ${plan}`);
    assert.doesNotMatch(plan, /TEMP B-TREE/, `${column}: expected no temp b-tree, got: ${plan}`);
  }
});

test('v14 retires the events indexes no statement needs', () => {
  const names = indexNames();
  for (const name of ['idx_events_agent_type', 'idx_events_created_model']) {
    assert.ok(!names.has(name), `${name} should be dropped`);
  }
});

test('a per-study benchmark read seeks the study index', () => {
  const plan = queryPlan(`SELECT * FROM events WHERE source = 'benchmark' AND study_id = ?`, 'study-1');
  assert.match(plan, /idx_events_study_id \(study_id=\?\)/, plan);
});

test('covering composite event indexes exist', () => {
  const names = indexNames();
  assert.ok(names.has('idx_events_session_reconcile'), 'idx_events_session_reconcile should exist');
  assert.ok(names.has('idx_events_import_usage_session_ts'), 'idx_events_import_usage_session_ts should exist');
  assert.ok(!names.has('idx_events_codex_import_usage_session_ts'), 'the Codex-only import usage index is replaced');
  assert.ok(names.has('idx_events_usage_covering'), 'idx_events_usage_covering should exist');
  assert.ok(
    names.has('idx_events_usage_matching_covering'),
    'idx_events_usage_matching_covering should exist',
  );
  assert.ok(names.has('idx_events_benchmark_monitor'), 'idx_events_benchmark_monitor should exist');
  assert.ok(names.has('idx_events_created_at_order'), 'idx_events_created_at_order should exist');
  assert.ok(names.has('idx_events_tool_name'), 'idx_events_tool_name should remain');
});

test('v31 retires Tier 1 indexes and leaves deterministic plans', () => {
  const names = indexNames();
  for (const retired of ['idx_events_usage_ts', 'idx_events_created_at', 'idx_events_session_cost']) {
    assert.ok(!names.has(retired), retired);
  }
  assert.equal(getDb().pragma('user_version', { simple: true }), 32);
  assert.equal(getDb().prepare("SELECT 1 FROM sqlite_master WHERE name = 'sqlite_stat1'").get(), undefined);
  const plan = queryPlan('SELECT SUM(tokens_in), SUM(tokens_out), SUM(cost_usd) FROM events WHERE session_id = ?', 'session-1');
  assert.match(plan, /SEARCH events USING INDEX \w+ \(session_id=\?\)/);
});

test('event-session reconciliation uses the dedicated composite index', () => {
  const plan = queryPlan(
    `SELECT id FROM events
     WHERE session_id = ? AND agent_type = 'codex' AND source = 'import'`,
    'session-1',
  );
  assert.match(
    plan,
    /idx_events_session_reconcile/,
    `expected event-session reconciliation index, got: ${plan}`,
  );
});

test('windowed usage session counts seek both session and normalized event time', async () => {
  const { usageSessionEventCountStatement } = await import('../src/db/v2-queries.js');
  const { sql, values } = usageSessionEventCountStatement(['session-1'], { date_from: '2026-05-02', date_to: '2026-05-06' });
  const plan = queryPlan(sql, ...values);
  assert.match(plan, /idx_events_session_window \(session_id=\? AND <expr>>\? AND <expr><\?\)/, plan);
});

test('observed session reads keep the dedicated event-evidence index across filters', async () => {
  const { listObservedSessions } = await import('../src/db/v2-queries.js');
  const db = getDb();
  const prepare = db.prepare;
  const plans: string[] = [];
  db.prepare = function (sql) {
    if (sql.includes('event_evidence AS')) {
      const params = Array.from({ length: (sql.match(/\?/g) ?? []).length }, () => null);
      plans.push((prepare.call(this, `EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>)
        .map(row => row.detail).join(' | '));
    }
    return prepare.call(this, sql);
  };
  try {
    assert.equal(listObservedSessions().total, 5);
    assert.equal(listObservedSessions({ agent: 'codex' }).total, 0);
    assert.equal(listObservedSessions({ date_from: '2026-05-01T00:00:00Z', date_to: '2026-06-01T00:00:00Z' }).total, 5);
  } finally { db.prepare = prepare; }
  assert.equal(plans.length, 3);
  for (const plan of plans) assert.match(plan, /\bSCAN events USING (?:COVERING )?INDEX idx_events_observed_identity\b/, plan);
});

test('OTEL usage reconciliation seeks imported rows by session, agent and normalized timestamp', async () => {
  // WHY: The correlation spans multiple agents. A partial agent index cannot support that lookup.
  const { overlappingOtelUsageCondition } = await import('../src/db/usage-reconciliation.js');
  const plan = queryPlan(`SELECT e.id FROM events e WHERE e.session_id = ? AND ${overlappingOtelUsageCondition('e')}`, 'session-1');
  assert.match(
    plan,
    /idx_events_import_usage_session_ts \(session_id=\? AND agent_type=\? AND <expr>>\?\)/,
    `expected a session+agent+timestamp range seek, got: ${plan}`,
  );
});

test('recent Monitor events stream from the normalized created-at order index', () => {
  const plan = queryPlan(
    `SELECT * FROM events
     WHERE source IS NULL OR source != 'benchmark'
     ORDER BY datetime(created_at) DESC, id DESC
     LIMIT ?`,
    100,
  );
  assert.match(plan, /idx_events_created_at_order/, `expected normalized order index, got: ${plan}`);
  assert.doesNotMatch(plan, /TEMP B-TREE/, `expected no temporary ordering b-tree, got: ${plan}`);
});

test('Monitor usage totals scan the metric-only covering index', () => {
  const plan = queryPlan(
    `SELECT SUM(e.tokens_in), SUM(e.tokens_out), SUM(e.cost_usd)
     FROM events e
     WHERE (e.source IS NULL OR e.source != 'benchmark')
       AND (
         COALESCE(e.cost_usd, 0) > 0
         OR COALESCE(e.tokens_in, 0) > 0
         OR COALESCE(e.tokens_out, 0) > 0
         OR COALESCE(e.cache_read_tokens, 0) > 0
         OR COALESCE(e.cache_write_tokens, 0) > 0
       )`,
  );
  assert.match(plan, /COVERING INDEX idx_events_usage_covering/, `expected Monitor usage covering index, got: ${plan}`);
});

test('Usage row selection range-seeks the metric-only covering index', () => {
  const plan = queryPlan(
    `SELECT
       e.session_id,
       COALESCE(NULLIF(e.source, ''), 'api') as source,
       COALESCE(NULLIF(e.project, ''), 'unknown') as project,
       e.agent_type,
       COALESCE(NULLIF(e.model, ''), 'unknown') as model,
       COALESCE(e.cost_usd, 0) as cost_usd,
       COALESCE(e.tokens_in, 0) as tokens_in,
       COALESCE(e.tokens_out, 0) as tokens_out,
       COALESCE(e.cache_read_tokens, 0) as cache_read_tokens,
       COALESCE(e.cache_write_tokens, 0) as cache_write_tokens,
       COALESCE(e.client_timestamp, e.created_at) as timestamp
     FROM events e
     WHERE datetime(COALESCE(e.client_timestamp, e.created_at)) >= datetime(?)
       AND (e.source IS NULL OR e.source != 'benchmark')
       AND (
         COALESCE(e.cost_usd, 0) > 0
         OR COALESCE(e.tokens_in, 0) > 0
         OR COALESCE(e.tokens_out, 0) > 0
         OR COALESCE(e.cache_read_tokens, 0) > 0
         OR COALESCE(e.cache_write_tokens, 0) > 0
       )`,
    '2026-07-13',
  );
  assert.match(
    plan,
    /SEARCH e USING COVERING INDEX idx_events_usage_covering \(<expr>>\?\)/,
    `expected Usage timestamp range seek on the covering index, got: ${plan}`,
  );
});

test('Usage matching coverage range-seeks an all-event covering index', () => {
  const plan = queryPlan(
    `SELECT COUNT(*), COUNT(DISTINCT e.session_id)
     FROM events e
     WHERE datetime(COALESCE(e.client_timestamp, e.created_at)) >= datetime(?)
       AND (e.source IS NULL OR e.source != 'benchmark')`,
    '2026-07-13',
  );
  assert.match(
    plan,
    /SEARCH e USING COVERING INDEX idx_events_usage_matching_covering \(<expr>>\?\)/,
    `expected Usage matching coverage to use its covering index, got: ${plan}`,
  );
});

test('benchmark subtraction seeks the benchmark-only Monitor index', () => {
  const plan = queryPlan(
    `SELECT session_id, agent_type, tool_name, model
     FROM events
     WHERE source = 'benchmark'`,
  );
  assert.match(plan, /COVERING INDEX idx_events_benchmark_monitor/, `expected benchmark Monitor index, got: ${plan}`);
});

test('filtered event reads normalize SQL, ISO and offset timestamps on both bounds', async () => {
  const { getEvents, getSessionWithEvents, getStats, getToolAnalytics, getCostByProject, getCostByModel } = await import('../src/db/queries.js');
  const { listMonitorEvents, getMonitorStats } = await import('../src/db/v2-queries.js');
  const db = getDb();
  const insert = db.prepare(`
    INSERT INTO events (event_id, session_id, agent_type, event_type, tool_name, model, cost_usd, created_at)
    VALUES (?, 'time-fixture', 'claude', 'tool_use', 'Run', 'time-model', 1, ?)
  `);
  insert.run('too-early', '2026-11-29T00:44:59+01:00');
  insert.run('lower-bound', '2026-11-28 23:45:00');
  insert.run('upper-bound-iso', '2026-11-29T00:45:00Z');
  insert.run('upper-bound-offset', '2026-11-29T01:45:00+01:00');
  const bounds = { since: '2026-11-28T23:45:00Z', until: '2026-11-29T00:45:00Z' };
  const expected = ['upper-bound-offset', 'upper-bound-iso', 'lower-bound'];
  assert.deepEqual(getEvents(bounds).events.map(event => event.event_id), expected);
  assert.deepEqual(listMonitorEvents(bounds).events.map(event => event.event_id), expected);
  assert.deepEqual(getSessionWithEvents('time-fixture', 3).events.map(event => event.event_id), expected);
  assert.equal(getStats(bounds).total_events, 3);
  assert.equal(getMonitorStats(bounds).total_events, 3);
  assert.equal(getToolAnalytics(bounds)[0].total_calls, 3);
  assert.equal(getCostByProject(10, bounds)[0].event_count, 3);
  assert.equal(getCostByModel(bounds)[0].event_count, 3);
});

test('the recalc read uses the same sparse pending-cost index as recent unpriced models', async () => {
  const { recalculateEventCosts } = await import('../src/pricing/recalc.js');
  const db = getDb();
  const prepare = db.prepare;
  const plans: string[] = [];
  db.prepare = function (sql) {
    if (/^\s*SELECT id, session_id, source, model/.test(sql)) {
      plans.push(...(prepare.call(this, `EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>).map(row => row.detail));
    }
    return prepare.call(this, sql);
  };
  try {
    recalculateEventCosts(db, { apply: false, missingOnly: true });
  } finally {
    db.prepare = prepare;
  }
  assert.match(plans.join(' | '), /\bUSING INDEX idx_events_cost_pending\b/);
});

test('the retired indexes can be removed together without changing the aligned Monitor plans', async () => {
  const { default: Database } = await import('better-sqlite3');
  const { compareIndexRemoval, explain, replicateSchema } = await import('../scripts/verify/index-audit.js');
  const { monitorEventsStatements, monitorStatsStatements, recentUnpricedUsageStatement } = await import('../src/db/v2-queries.js');
  const legacy = new Database(':memory:');
  try {
    replicateSchema(getDb(), legacy);
    legacy.exec(`
      CREATE INDEX idx_events_usage_ts ON events(datetime(COALESCE(client_timestamp, created_at)));
      CREATE INDEX idx_events_created_at ON events(created_at);
      CREATE INDEX idx_events_session_cost ON events(session_id, tokens_in, tokens_out, cost_usd);
    `);
    const window = { since: '2026-11-28T23:45:00Z', until: '2026-11-29T00:45:00Z' };
    const { count, page } = monitorEventsStatements(window);
    const statements = [
      count, page, ...monitorStatsStatements(window).statements,
      recentUnpricedUsageStatement(window.since, legacy),
    ].map(({ sql, values }) => ({ sql, params: values }));
    for (const { sql, values } of [count, page]) {
      assert.match(explain(getDb(), { sql, params: values }).join(' | '), /idx_events_created_at_order/);
    }
    assert.equal(compareIndexRemoval(legacy, 'events', [
      'idx_events_usage_ts', 'idx_events_created_at', 'idx_events_session_cost',
    ], statements), null);
    assert.ok(compareIndexRemoval(legacy, 'events', ['idx_events_created_at_order'], statements)?.regressions.includes('fewer_index_terms'));
  } finally {
    legacy.close();
  }
});

test('cost timeline keeps its event-time range seek and includes benchmark usage', async () => {
  const { getCostOverTime } = await import('../src/db/queries.js');
  const db = getDb();
  db.prepare(`
    INSERT INTO events (event_id, session_id, agent_type, event_type, source, cost_usd, created_at, client_timestamp)
    VALUES ('timeline-benchmark', 'timeline-session', 'claude', 'llm_response', 'benchmark', 2,
            '2026-12-01T22:00:00Z', '2026-12-01T23:50:00Z'),
           ('timeline-api', 'timeline-session', 'claude', 'llm_response', NULL, 1,
            '2026-12-01T23:50:00Z', NULL)
  `).run();
  const prepare = db.prepare;
  const since = '2026-12-01T23:45:00Z';
  let plan = '';
  db.prepare = function (sql) {
    if (sql.includes('GROUP BY bucket')) {
      const values = Array.from({ length: (sql.match(/\?/g) ?? []).length }, () => since);
      plan = (prepare.call(this, `EXPLAIN QUERY PLAN ${sql}`).all(...values) as Array<{ detail: string }>)
        .map(row => row.detail).join(' | ');
    }
    return prepare.call(this, sql);
  };
  try {
    const bucket = getCostOverTime({ since }).find(row => row.bucket === '2026-12-01T23:00:00Z');
    assert.equal(bucket?.cost_usd, 3);
    assert.equal(bucket?.event_count, 2);
  } finally {
    db.prepare = prepare;
  }
  assert.match(plan, /SEARCH e USING INDEX idx_events_usage_matching_covering \(<expr>>\?\)/, plan);
  assert.match(plan, /SEARCH e USING INDEX idx_events_benchmark_monitor \(source=\?\)/, plan);
});
