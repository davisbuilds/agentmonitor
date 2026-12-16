import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, beforeEach } from 'node:test';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-undated-import-ts-'));
process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'test.db');
process.env.AGENTMONITOR_TIMEZONE = 'UTC';

const { getDb, closeDb } = await import('../src/db/connection.js');
const { initSchema } = await import('../src/db/schema.js');
const queries = await import('../src/db/v2-queries.js');
const { overlappingOtelUsageCondition } = await import('../src/db/usage-reconciliation.js');
const { advanceModelUseRollup, modelUseBuckets } = await import('../src/db/model-use-rollup.js');
const {
  SESSION_TRACE_SUMMARY_VERSION,
  ensureSessionTraceSummaryBackfill,
  hasPendingSessionTraceSummaryBackfill,
  maintainSessionTraceSummary,
} = await import('../src/trace-quality/summary.js');

initSchema();
const db = getDb();
assert.equal(db.name, process.env.AGENTMONITOR_DB_PATH);

after(() => {
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

beforeEach(() => {
  db.exec(`
    DELETE FROM events;
    DELETE FROM tool_calls;
    DELETE FROM messages;
    DELETE FROM session_items;
    DELETE FROM browsing_sessions;
    DELETE FROM session_trace_summary;
    DELETE FROM git_commits;
    DELETE FROM git_repos;
    DELETE FROM github_pull_request_commits;
    DELETE FROM github_pull_requests;
    DROP TABLE IF EXISTS model_use_quarter_hours;
    DROP TABLE IF EXISTS analytics_rollup_state;
    DROP TRIGGER IF EXISTS events_model_use_delete;
    DROP TRIGGER IF EXISTS events_model_use_update;
  `);
});

let seq = 0;
function insertRawEvent(row: {
  session_id: string;
  agent_type: string;
  event_type?: string;
  model?: string | null;
  project?: string | null;
  tokens_in?: number;
  tokens_out?: number;
  cost_usd?: number | null;
  source?: string | null;
  client_timestamp?: string | null;
  created_at: string;
}): number {
  const result = db.prepare(`
    INSERT INTO events (
      event_id, session_id, agent_type, event_type, status,
      model, project, tokens_in, tokens_out, cost_usd,
      source, client_timestamp, created_at
    )
    VALUES (?, ?, ?, ?, 'success', ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    `evt-${++seq}`,
    row.session_id,
    row.agent_type,
    row.event_type ?? 'llm_response',
    row.model === undefined ? 'gemini-2.5-pro' : row.model,
    row.project === undefined ? 'alpha' : row.project,
    row.tokens_in ?? 1000,
    row.tokens_out ?? 200,
    row.cost_usd === undefined ? 0.25 : row.cost_usd,
    row.source === undefined ? 'import' : row.source,
    row.client_timestamp === undefined ? null : row.client_timestamp,
    row.created_at,
  );
  return Number(result.lastInsertRowid);
}

function queryPlan(sql: string, values: unknown[] = []): string {
  return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...values) as Array<{ detail: string }>)
    .map(row => row.detail)
    .join(' | ');
}

test('undated imported generations are excluded from import-day date windows while live events keep created_at', () => {
  insertRawEvent({
    session_id: 'agy-1',
    agent_type: 'antigravity',
    model: 'gemini-2.5-pro',
    project: 'alpha',
    cost_usd: 0.25,
    source: 'import',
    client_timestamp: '2026-04-01T10:00:00Z',
    created_at: '2026-04-10 12:00:00',
  });
  insertRawEvent({
    session_id: 'agy-1',
    agent_type: 'antigravity',
    model: 'gemini-3-undated',
    project: 'alpha',
    cost_usd: 0.5,
    tokens_in: 5000,
    source: 'import',
    client_timestamp: null,
    created_at: '2026-04-10 12:00:00',
  });
  insertRawEvent({
    session_id: 'hook-1',
    agent_type: 'claude_code',
    model: 'claude-sonnet-4-5-20250929',
    project: 'beta',
    cost_usd: 0.1,
    source: 'hook',
    client_timestamp: null,
    created_at: '2026-04-10T14:00:00Z',
  });
  insertRawEvent({
    session_id: 'legacy-null-source',
    agent_type: 'claude_code',
    model: 'claude-sonnet-4-5-20250929',
    project: 'beta',
    cost_usd: 0.05,
    source: null,
    client_timestamp: null,
    created_at: '2026-04-10T15:00:00Z',
  });

  const importDay = { date_from: '2026-04-10', date_to: '2026-04-10' };
  const importDayRows = queries.getUsageRows(importDay);
  assert.deepEqual(importDayRows.map(r => r.session_id), ['hook-1', 'legacy-null-source']);
  assert.equal(Math.round(importDayRows.reduce((s, r) => s + r.cost_usd, 0) * 1e6) / 1e6, 0.15);

  const importDayDaily = queries.getUsageDaily(importDay);
  assert.equal(importDayDaily.length, 1);
  assert.equal(importDayDaily[0].date, '2026-04-10');
  assert.equal(importDayDaily[0].cost_usd, 0.15);
  assert.equal(importDayDaily[0].usage_events, 2);

  const importDayModelsDaily = queries.getUsageModelsDaily(importDay);
  assert.deepEqual(importDayModelsDaily[0].models.map(m => m.model), ['claude-sonnet-4-5-20250929']);

  const importDaySummary = queries.getUsageSummary(importDay);
  assert.equal(importDaySummary.total_cost_usd, 0.15);
  assert.equal(importDaySummary.total_usage_events, 2);

  const coverageFromRows = queries.getUsageCoverage(importDay, importDayRows);
  const coverageStandalone = queries.getUsageCoverage(importDay);
  assert.deepEqual(coverageFromRows, coverageStandalone);
  assert.equal(coverageFromRows.matching_events, 2);
  assert.equal(coverageFromRows.usage_events, 2);
  assert.equal(coverageFromRows.missing_usage_events, 0);

  const facets = queries.getUsageFacets(importDay);
  assert.deepEqual(facets.models, ['claude-sonnet-4-5-20250929']);
  assert.deepEqual(facets.agents, ['claude_code']);

  assert.deepEqual(queries.getUsageRows({ date_from: '2026-04-10' }).map(r => r.session_id), ['hook-1', 'legacy-null-source']);
  assert.deepEqual(queries.getUsageRows({ date_to: '2026-04-10' }).map(r => r.session_id), ['agy-1', 'hook-1', 'legacy-null-source']);

  const unboundedRows = queries.getUsageRows({});
  assert.equal(unboundedRows.length, 4);
  const undatedRow = unboundedRows.find(r => r.model === 'gemini-3-undated');
  assert.ok(undatedRow);
  assert.equal(undatedRow.timestamp, null);

  const unboundedSummary = queries.getUsageSummary({});
  assert.equal(unboundedSummary.total_cost_usd, 0.9);
  assert.equal(unboundedSummary.total_usage_events, 4);
  assert.deepEqual(unboundedSummary.peak_day, { date: '2026-04-01', cost_usd: 0.25 });

  const unboundedDaily = queries.getUsageDaily({});
  const dayByDate = new Map(unboundedDaily.map(d => [d.date, d]));
  assert.equal(dayByDate.get('2026-04-01')?.cost_usd, 0.25);
  assert.equal(dayByDate.get('2026-04-10')?.cost_usd, 0.15);

  assert.deepEqual(queries.getUsageCoverage({}, unboundedRows), queries.getUsageCoverage({}));
});

test('outcome attribution places undated imported spend in unobservable instead of milestones after import time', () => {
  const repoRoot = path.join(tempDir, 'repo');
  db.prepare('INSERT INTO git_repos (root, last_scanned_at, github_repo) VALUES (?, ?, ?)').run(
    repoRoot,
    '2026-04-20T00:00:00Z',
    'owner/repo',
  );
  db.prepare(`
    INSERT INTO browsing_sessions (id, agent, integration_mode, cwd, title, started_at, ended_at, message_count, user_message_count)
    VALUES ('s-outcome', 'claude', 'claude-jsonl', ?, 'work', '2026-04-10T10:00:00Z', '2026-04-10T16:00:00Z', 4, 1)
  `).run(repoRoot);
  const msgId = Number(
    db.prepare("INSERT INTO messages (session_id, ordinal, role, content, timestamp) VALUES ('s-outcome', 0, 'assistant', '[]', '2026-04-10T15:00:00Z')")
      .run().lastInsertRowid,
  );
  db.prepare('INSERT INTO tool_calls (message_id, session_id, tool_name, tool_use_id, input_json) VALUES (?, ?, ?, ?, ?)')
    .run(msgId, 's-outcome', 'Bash', 'toolu_commit_1', JSON.stringify({ command: 'git commit -m "feat: shipped"' }));
  db.prepare(`
    INSERT INTO git_commits (repo_root, sha, authored_at, committed_at, author_name, author_email, subject, landing)
    VALUES (?, 'abcd000001', '2026-04-10T15:00:30Z', '2026-04-10T15:00:30Z', 'Dev', 'dev@example.com', 'feat: shipped', 'merged')
  `).run(repoRoot);
  db.prepare(`
    INSERT INTO github_pull_requests (repo, number, state, merged_at, created_at, checked_at, additions, deletions, changed_files, commit_count, author_is_bot, details_at)
    VALUES ('owner/repo', 1, 'MERGED', '2026-04-10T16:00:00Z', '2026-04-10T15:01:00Z', '2026-04-20T00:00:00Z', 20, 5, 1, 1, 0, '2026-04-20T00:00:00Z')
  `).run();
  db.prepare("INSERT INTO github_pull_request_commits (repo, number, sha, source) VALUES ('owner/repo', 1, 'abcd000001', 'github')").run();

  insertRawEvent({
    session_id: 's-outcome',
    agent_type: 'claude_code',
    project: 'repo',
    cost_usd: 0.2,
    source: 'import',
    client_timestamp: '2026-04-10T13:00:00Z',
    created_at: '2026-04-10 13:05:00',
  });
  insertRawEvent({
    session_id: 's-outcome',
    agent_type: 'claude_code',
    project: 'repo',
    cost_usd: 0.5,
    source: 'import',
    client_timestamp: null,
    created_at: '2026-04-10 12:00:00',
  });

  const unbounded = queries.getAnalyticsOutcomes({});
  const spend = Object.fromEntries(unbounded.spend.filter(row => row.usd > 0).map(row => [row.outcome, row.usd]));
  assert.equal(unbounded.total_usd, 0.7);
  assert.deepEqual(spend, { merged_pr: 0.2, unobservable: 0.5 });
  assert.equal(unbounded.merged_prs.median_usd, 0.2);

  const bounded = queries.getAnalyticsOutcomes({ date_from: '2026-04-10', date_to: '2026-04-10' });
  const boundedSpend = Object.fromEntries(bounded.spend.filter(row => row.usd > 0).map(row => [row.outcome, row.usd]));
  assert.equal(bounded.total_usd, 0.2);
  assert.deepEqual(boundedSpend, { merged_pr: 0.2 });
});

test('undated imported rows do not falsely overlap live OTEL usage rows', () => {
  insertRawEvent({
    session_id: 's-otel',
    agent_type: 'codex',
    model: 'gpt-5.4',
    cost_usd: 0.3,
    source: 'otel',
    client_timestamp: '2026-04-01T10:00:00Z',
    created_at: '2026-04-01 10:00:01',
  });
  insertRawEvent({
    session_id: 's-otel',
    agent_type: 'codex',
    model: 'gpt-5.4',
    cost_usd: 0.4,
    source: 'import',
    client_timestamp: null,
    created_at: '2026-04-10 12:00:00',
  });

  const rows = queries.getUsageRows({ date_from: '2026-04-01', date_to: '2026-04-01' });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].source, 'otel');
  assert.equal(rows[0].cost_usd, 0.3);
});

test('model-use rollup and change markers exclude undated imports and rebuild stale v1 rollups', () => {
  for (const day of [10, 11, 12, 13]) {
    insertRawEvent({
      session_id: `agy-undated-${day}`,
      agent_type: 'antigravity',
      model: 'gemini-undated-only',
      source: 'import',
      client_timestamp: null,
      created_at: `2026-04-${day} 12:00:00`,
    });
    insertRawEvent({
      session_id: `agy-dated-${day}`,
      agent_type: 'antigravity',
      model: 'gemini-dated-real',
      source: 'import',
      client_timestamp: `2026-04-${day}T09:00:00Z`,
      created_at: `2026-04-${day} 12:00:00`,
    });
    insertRawEvent({
      session_id: `api-live-${day}`,
      agent_type: 'claude_code',
      model: 'claude-live-no-client-ts',
      source: 'api',
      client_timestamp: null,
      created_at: `2026-04-${day} 09:00:00`,
    });
  }

  const scanModels = new Set(modelUseBuckets(db).map(row => row.model));
  assert.equal(scanModels.has('gemini-undated-only'), false);
  assert.equal(scanModels.has('gemini-dated-real'), true);
  assert.equal(scanModels.has('claude-live-no-client-ts'), true);

  for (let i = 0; i < 20 && !advanceModelUseRollup(db, 5).done; i++);
  const foldedModels = new Set(modelUseBuckets(db).map(row => row.model));
  assert.equal(foldedModels.has('gemini-undated-only'), false);
  assert.equal(foldedModels.has('gemini-dated-real'), true);
  assert.equal(foldedModels.has('claude-live-no-client-ts'), true);

  const markers = queries.getAnalyticsChangeMarkers({ date_from: '2026-04-01', date_to: '2026-04-30' }).markers
    .filter(marker => marker.kind === 'model')
    .map(marker => marker.model);
  assert.equal(markers.includes('gemini-undated-only'), false);
  assert.equal(markers.includes('gemini-dated-real'), true);
  assert.equal(markers.includes('claude-live-no-client-ts'), true);

  db.prepare(`
    INSERT INTO model_use_quarter_hours (agent_type, model, bucket, first_jd)
    VALUES ('antigravity', 'gemini-undated-only', 0, 2461140.5)
  `).run();
  db.prepare("UPDATE analytics_rollup_state SET definition = 'v1|stale' WHERE name = 'model_use'").run();

  assert.equal(modelUseBuckets(db).some(row => row.model === 'gemini-undated-only'), false);
  const rebuilt = advanceModelUseRollup(db, 100);
  assert.equal(rebuilt.reset, true);
  assert.equal(modelUseBuckets(db).some(row => row.model === 'gemini-undated-only'), false);

  const undatedId = Number(
    (db.prepare("SELECT id FROM events WHERE model = 'gemini-undated-only' LIMIT 1").get() as { id: number }).id,
  );
  db.prepare("UPDATE events SET client_timestamp = '2026-04-14T10:00:00Z' WHERE id = ?").run(undatedId);
  assert.equal(modelUseBuckets(db).some(row => row.model === 'gemini-undated-only'), true);
});

test('date-bounded usage and reconciliation queries preserve expression indexes in EXPLAIN QUERY PLAN', () => {
  for (let i = 0; i < 30; i++) {
    insertRawEvent({
      session_id: `s-${i % 5}`,
      agent_type: ['antigravity', 'claude_code', 'codex'][i % 3],
      model: 'gemini-2.5-pro',
      source: i % 2 === 0 ? 'import' : 'hook',
      client_timestamp: i % 2 === 0 ? `2026-04-${String((i % 20) + 1).padStart(2, '0')}T10:00:00Z` : null,
      created_at: `2026-04-${String((i % 20) + 1).padStart(2, '0')} 10:00:00`,
    });
  }

  const window = { date_from: '2026-04-05', date_to: '2026-04-15' };
  const rowsPlan = queryPlan(
    queries.usageRowsStatement(window).sql,
    queries.usageRowsStatement(window).values,
  );
  assert.match(rowsPlan, /SEARCH e USING COVERING INDEX idx_events_usage_covering \(<expr>>\? AND <expr><\?\)/, rowsPlan);

  const agentRowsStmt = queries.usageRowsStatement({ agent: 'antigravity', ...window });
  const agentRowsPlan = queryPlan(agentRowsStmt.sql, agentRowsStmt.values);
  assert.match(agentRowsPlan, /SEARCH e USING COVERING INDEX idx_events_usage_covering \(<expr>>\? AND <expr><\?\)/, agentRowsPlan);

  const costStmt = queries.usageCostTotalStatement({ agent: 'antigravity', ...window });
  const costPlan = queryPlan(costStmt.sql, costStmt.values);
  assert.match(costPlan, /SEARCH e USING COVERING INDEX idx_events_usage_covering \(<expr>>\? AND <expr><\?\)/, costPlan);

  const sessionCountStmt = queries.usageSessionEventCountStatement(['s-0', 's-1'], window);
  const sessionCountPlan = queryPlan(sessionCountStmt.sql, sessionCountStmt.values);
  assert.match(sessionCountPlan, /SEARCH e USING COVERING INDEX idx_events_session_window \(session_id=\? AND <expr>>\? AND <expr><\?\)/, sessionCountPlan);

  const prepare = db.prepare;
  const coveragePlans: string[] = [];
  const explainRaw = (sql: string, args: unknown[]) =>
    (prepare.call(db, `EXPLAIN QUERY PLAN ${sql}`).all(...args) as Array<{ detail: string }>)
      .map(row => row.detail)
      .join(' | ');
  db.prepare = function (sql: string) {
    const stmt = prepare.call(this, sql);
    if (sql.includes('FROM events e') && (sql.includes('matching_events') || sql.includes('GROUP BY COALESCE(NULLIF(e.source'))) {
      const origGet = stmt.get.bind(stmt);
      const origAll = stmt.all.bind(stmt);
      stmt.get = (...args: unknown[]) => {
        coveragePlans.push(explainRaw(sql, args));
        return origGet(...args);
      };
      stmt.all = (...args: unknown[]) => {
        coveragePlans.push(explainRaw(sql, args));
        return origAll(...args);
      };
    }
    return stmt;
  };
  try {
    queries.getUsageCoverage(window, queries.getUsageRows(window));
  } finally {
    db.prepare = prepare;
  }
  assert.equal(coveragePlans.length, 2);
  for (const plan of coveragePlans) {
    assert.match(plan, /SEARCH e USING (?:COVERING )?INDEX idx_events_usage_matching_covering \(<expr>>\? AND <expr><\?\)/, plan);
    assert.doesNotMatch(plan, /\bSCAN e\b/, plan);
  }

  const otelPlan = queryPlan(
    `SELECT e.id FROM events e WHERE e.session_id = ? AND ${overlappingOtelUsageCondition('e')}`,
    ['s-0'],
  );
  assert.match(otelPlan, /idx_events_import_usage_session_ts \(session_id=\? AND agent_type=\? AND <expr>>\?\)/, otelPlan);
});

test('observed sessions and recent unpriced models do not assign undated imports to the import date', () => {
  insertRawEvent({
    session_id: 'agy-undated-session',
    agent_type: 'antigravity',
    model: 'unpriced-undated-model',
    cost_usd: null,
    source: 'import',
    client_timestamp: null,
    created_at: '2026-04-10 12:00:00',
  });
  insertRawEvent({
    session_id: 'live-unpriced-session',
    agent_type: 'codex',
    model: 'unpriced-live-model',
    cost_usd: null,
    source: 'otel',
    client_timestamp: null,
    created_at: '2026-04-10 12:00:00',
  });

  const observed = queries.listObservedSessions({ date_from: '2026-04-10', date_to: '2026-04-10' });
  assert.deepEqual(observed.data.map(row => row.session_id), ['live-unpriced-session']);
  assert.equal(observed.unresolved_timestamps, 1);

  const unpriced = queries.listRecentUnpricedModels('2026-04-09T00:00:00Z', db);
  assert.deepEqual(unpriced.map(row => row.model), ['unpriced-live-model']);
});

test('trace summary version bump invalidates stored sts:v8 rows so overlap totals recompute', () => {
  insertRawEvent({
    session_id: 's-trace-backfill',
    agent_type: 'codex',
    model: 'gpt-5.4',
    tokens_in: 100,
    tokens_out: 25,
    cost_usd: 0.15,
    source: 'otel',
    client_timestamp: '2026-04-01T10:00:00Z',
    created_at: '2026-04-01 10:00:00',
  });
  insertRawEvent({
    session_id: 's-trace-backfill',
    agent_type: 'codex',
    model: 'gpt-5.4',
    tokens_in: 400,
    tokens_out: 50,
    cost_usd: 0.4,
    source: 'import',
    client_timestamp: null,
    created_at: '2026-04-10 12:00:00',
  });

  maintainSessionTraceSummary('s-trace-backfill', db);
  const fresh = db.prepare(
    'SELECT projection_version, cost_usd, tokens_in FROM session_trace_summary WHERE session_id = ?',
  ).get('s-trace-backfill') as { projection_version: string; cost_usd: number; tokens_in: number };
  assert.equal(fresh.projection_version, SESSION_TRACE_SUMMARY_VERSION);
  assert.equal(Number(fresh.cost_usd.toFixed(6)), 0.55);
  assert.equal(fresh.tokens_in, 500);

  db.prepare(
    "UPDATE session_trace_summary SET projection_version = 'sts:v8', cost_usd = 0.4, tokens_in = 400 WHERE session_id = ?",
  ).run('s-trace-backfill');
  assert.equal(hasPendingSessionTraceSummaryBackfill(db), true);
  assert.equal(ensureSessionTraceSummaryBackfill(), 1);
  assert.equal(hasPendingSessionTraceSummaryBackfill(db), false);

  const rebuilt = db.prepare(
    'SELECT projection_version, cost_usd, tokens_in FROM session_trace_summary WHERE session_id = ?',
  ).get('s-trace-backfill') as { projection_version: string; cost_usd: number; tokens_in: number };
  assert.equal(rebuilt.projection_version, SESSION_TRACE_SUMMARY_VERSION);
  assert.equal(Number(rebuilt.cost_usd.toFixed(6)), 0.55);
  assert.equal(rebuilt.tokens_in, 500);
});
