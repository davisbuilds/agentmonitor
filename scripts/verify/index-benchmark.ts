import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import Database from 'better-sqlite3';
import { compareIndexChange, explain, regressions, replicateSchema, type AuditStatement } from './index-audit.js';
import { openReadOnly } from './readonly.js';

interface Query extends AuditStatement {
  name: string;
  params: unknown[];
}

const tables = ['events', 'session_turns', 'session_items'];
const range = { date_from: '2026-08-20T00:00:00Z', date_to: '2026-08-28T00:00:00Z' };
const importedSession = 'fixture-0';
const relevantTables = /\b(events|session_turns|session_items)\b/i;
const stat1 = "SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_stat1'";
const cacheSizeKiB = 64_000;

function capture(db: Database.Database, name: string, run: () => unknown): Query[] {
  const statements: Query[] = [];
  const prepare = db.prepare;
  db.prepare = function (this: Database.Database, sql: string) {
    const statement = prepare.call(this, sql) as Database.Statement;
    if (!statement.reader || !relevantTables.test(sql)) return statement;
    const { all, get } = statement;
    statement.all = (...params) => {
      statements.push({ name, sql, params });
      return all.call(statement, ...params);
    };
    statement.get = (...params) => {
      statements.push({ name, sql, params });
      return get.call(statement, ...params);
    };
    return statement;
  } as typeof db.prepare;
  try {
    run();
    assert.ok(statements.length > 0, `No relevant SQL recorded for ${name}`);
    return statements.map((entry, i) => statements.length === 1 ? entry : { ...entry, name: `${name}/${i + 1}` });
  } finally { db.prepare = prepare; }
}

function seed(db: Database.Database, count: number) {
  const event = db.prepare(`
    INSERT INTO events(event_id, session_id, agent_type, event_type, source, tool_name, model, project,
      client_timestamp, created_at, tokens_in, tokens_out, cost_usd, metadata)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const browser = db.prepare(`INSERT INTO browsing_sessions(id, agent, project, started_at, message_count, integration_mode, fidelity)
    VALUES (?, ?, 'fixture', ?, 1, ?, 'summary')`);
  const turn = db.prepare(`INSERT INTO session_turns (session_id, agent_type, source_turn_id, started_at)
    VALUES (?, ?, ?, ?)`);
  const item = db.prepare(`INSERT INTO session_items (session_id, turn_id, ordinal, source_item_id, kind, created_at, payload_json)
    VALUES (?, ?, ?, ?, ?, ?, '{"tool_name":"exec_command"}')`);
  const summary = db.prepare(`INSERT INTO session_trace_summary
    (session_id, agent_type, started_at, observation_count, tokens_in, projection_version)
    SELECT session_id, MIN(agent_type), MIN(created_at), COUNT(*), SUM(tokens_in), 'synthetic'
    FROM events WHERE source IS NOT 'benchmark' AND CAST(substr(session_id, 9) AS INTEGER) % 4 <> 0
    GROUP BY session_id`);
  const at = (i: number) => new Date(Date.UTC(2026, 7, 1) + i * 15_000).toISOString();
  const metadata = JSON.stringify({ command: 'cat skills/example/SKILL.md', evidence: 'x'.repeat(384) });
  db.transaction(() => {
    for (let i = 0; i < count; i++) {
      const session = i < 12_000 ? i % 3 : Math.floor(i / 200);
      const sessionId = `fixture-${session}`;
      const agent = session % 3 === 1 ? 'claude_code' : 'codex';
      const hasUsage = i % 5 === 0;
      const isTool = i % 4 === 0;
      const source = i % 97 === 0 ? 'benchmark' : i % 7 === 0 ? null
        : agent === 'codex' && i % 5 < 2 ? 'otel' : 'import';
      const id = source === 'import' && agent === 'codex' ? `import-cdx-${i}` : `event-${i}`;
      const created = at(i);
      const time = i % 32 === 0 ? null : created;
      const tool = isTool ? agent === 'codex' ? i % 3 === 0 ? 'exec' : 'exec_command' : 'Edit' : null;
      event.run(id, sessionId, agent, isTool ? 'tool_use' : hasUsage ? 'llm_response' : 'user_prompt',
        source, tool, agent === 'codex' ? 'gpt-5.5' : 'claude-opus-5-5', `project-${session % 20}`,
        time, created, hasUsage ? 250 + i % 325 : 0, hasUsage ? 30 : 0, hasUsage ? 0.01 : null, metadata);
      const newProjectedTurn = i % 10 === 0 && source !== 'benchmark' && source !== 'import';
      if (!newProjectedTurn) continue;
      if ((session < 3 && i < 30) || (session >= 60 && i % 200 === 0)) {
        browser.run(sessionId, agent === 'claude_code' ? 'claude' : agent, created,
          agent === 'codex' ? 'codex-otel' : 'claude-hook');
      }
      const turnId = turn.run(sessionId, agent, id, created).lastInsertRowid;
      item.run(sessionId, turnId, 0, `${id}-user`, 'user_message', created);
      item.run(sessionId, turnId, 1, `${id}-result`, 'tool_result', created);
    }
    summary.run();
  })();
  return Object.fromEntries([...tables, 'browsing_sessions', 'session_trace_summary'].map(table => [
    table, db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get(),
  ]));
}

function readOnly(file: string) {
  const db = openReadOnly(file);
  db.pragma(`cache_size = -${cacheSizeKiB}`);
  return db;
}

function median(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  return +sorted[Math.floor(sorted.length / 2)].toFixed(6);
}

function read(query: Query, db: Database.Database): () => unknown[] {
  const statement = db.prepare(query.sql);
  return () => statement.all(...query.params);
}

function sample(run: () => unknown) {
  const start = performance.now();
  run();
  return performance.now() - start;
}

function pair(beforeFile: string, afterFile: string, beforeQuery: Query, afterQuery: Query, runs: number) {
  const beforeDb = readOnly(beforeFile);
  try {
    const afterDb = readOnly(afterFile);
    try {
      const before = read(beforeQuery, beforeDb);
      const after = read(afterQuery, afterDb);
      const beforeRows = before();
      const afterRows = after();
      const orderGuaranteed = /\bORDER BY\b/i.test(beforeQuery.sql);
      const normalized = (rows: unknown[]) => orderGuaranteed ? rows : rows.map(row => JSON.stringify(row)).sort();
      const beforePlan = explain(beforeDb, beforeQuery);
      const afterPlan = explain(afterDb, afterQuery);
      const differentRows = !isDeepStrictEqual(normalized(beforeRows), normalized(afterRows));
      const warm: number[][] = [[], []];
      const cold: number[][] = [[], []];
      for (let i = 0; i < runs; i++) {
        for (const side of [i % 2, 1 - i % 2]) {
          warm[side].push(sample(side === 0 ? before : after));
          const db = readOnly(side === 0 ? beforeFile : afterFile);
          try { cold[side].push(sample(read(side === 0 ? beforeQuery : afterQuery, db))); }
          finally { db.close(); }
        }
      }
      const timings = (samples: number[][]) => {
        const [baselineMs, candidateMs] = samples.map(median);
        return { baseline_ms: baselineMs, candidate_ms: candidateMs, change_pct: +(100 * (candidateMs / baselineMs - 1)).toFixed(2) };
      };
      const observedTotals = [beforeRows[0], afterRows[0]].map(row => (row as { total?: number } | undefined)?.total);
      return {
        query: beforeQuery.name, rows: [beforeRows.length, afterRows.length], exact_result_parity: !differentRows,
        ...(observedTotals.every(total => total !== undefined) && { observed_totals: observedTotals }),
        baseline_plan: beforePlan, candidate_plan: afterPlan, regressions: regressions(beforeQuery.sql, beforePlan, afterPlan),
        warm: timings(warm), cold: timings(cold),
      };
    } finally { afterDb.close(); }
  } finally { beforeDb.close(); }
}

const { values } = parseArgs({ options: { events: { type: 'string' }, runs: { type: 'string' } }, strict: true });
const events = Number(values.events ?? 300_000);
const runs = Number(values.runs ?? 7);
assert.ok(Number.isSafeInteger(events) && events >= 200_000, '--events must be at least 200000');
assert.ok(Number.isSafeInteger(runs) && runs >= 3 && runs % 2 === 1, '--runs must be odd and at least 3');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-index-benchmark-'));
try {
  const baseline = path.join(dir, 'baseline.db');
  process.env.AGENTMONITOR_DB_PATH = baseline;
  const { initSchema } = await import('../../src/db/schema.js');
  const { closeDb, getDb } = await import('../../src/db/connection.js');
  const { listImportedCodexRows, importedClaudeCostByModel } = await import('../../src/db/queries.js');
  const { codexSkillEventStatement } = await import('../../src/skills/invocation-ledger.js');
  const { listObservedSessions, monitorEventsStatements, monitorStatsStatements, usageSessionEventCountStatement,
    getSessionTurns, getSessionItems, getTraceQualitySessionSourceRows } = await import('../../src/db/v2-queries.js');

  let fixture;
  let sqlite;
  let schemaVersion;
  let observed: Query[];
  let reconciliation: Query[];
  let toolOrder: Query[];
  let projections: Query[];
  const schema = new Database(':memory:');
  try {
    try {
      initSchema();
      const db = getDb();
      assert.equal(db.name, baseline);
      assert.equal(db.prepare(stat1).get(), undefined);
      fixture = seed(db, events);
      sqlite = db.prepare('SELECT sqlite_version()').pluck().get();
      schemaVersion = db.pragma('user_version', { simple: true });
      const from = (name: string, { sql, values }: { sql: string; values: unknown[] }): Query => ({ name, sql, params: values });
      observed = [
        ...capture(db, 'observed/all', () => listObservedSessions()),
        ...capture(db, 'observed/agent', () => listObservedSessions({ agent: 'codex' })),
        ...capture(db, 'observed/window', () => listObservedSessions(range)),
      ];
      reconciliation = [
        ...capture(db, 'reconcile/codex-import', () => listImportedCodexRows(importedSession, db)),
        ...capture(db, 'reconcile/claude-cost', () => importedClaudeCostByModel('fixture-1', '2026-08-01', '2026-08-03', db)),
        from('session-window/usage-count', usageSessionEventCountStatement([importedSession, 'fixture-1', 'fixture-2'],
          { date_from: '2026-08-01', date_to: '2026-08-01' })),
      ];
      const page = monitorEventsStatements({ agent: 'codex', tool_name: 'exec_command', limit: 50 });
      const modelSource = monitorEventsStatements({ agent: 'codex', tool_name: 'exec_command', model: 'gpt-5.5', source: 'otel', limit: 50 });
      const toolStats = monitorStatsStatements({ agent: 'codex' }).statements
        .filter(entry => ['total_events', 'tool_breakdown', 'agent_breakdown', 'model_breakdown'].includes(entry.name));
      toolOrder = [
        from('skill-ledger/window', codexSkillEventStatement(range)),
        from('monitor/tool-count', page.count), from('monitor/tool-page', page.page),
        from('monitor/tool-model-source-count', modelSource.count), from('monitor/tool-model-source-page', modelSource.page),
        ...toolStats.map(entry => from(`monitor/stats-${entry.name}`, entry)),
      ];
      projections = [
        ...capture(db, 'projection/turns', () => getSessionTurns(importedSession)),
        ...capture(db, 'projection/item-tail', () => getSessionItems(importedSession, { tail: true })),
        ...capture(db, 'projection/trace-sources', () => getTraceQualitySessionSourceRows(importedSession, db)),
      ];
      replicateSchema(db, schema);
      assert.equal(schema.prepare(stat1).get(), undefined);
    } finally { closeDb(); }
    const corpus = [...observed, ...reconciliation, ...toolOrder, ...projections];
    const sessionWindow = 'idx_events_session_window';
    const sessionReconcile = 'idx_events_session_reconcile';
    const tool = 'idx_events_agent_tool_order';
    const candidates = [
      { name: 'session-window-only', drop: [sessionReconcile], queries: reconciliation },
      { name: 'session-reconcile-only', drop: [sessionWindow], queries: reconciliation },
      { name: 'session-merged', drop: [sessionReconcile, sessionWindow], queries: reconciliation,
        create: 'CREATE INDEX idx_events_session_combined ON events(session_id, agent_type, source, datetime(COALESCE(client_timestamp, created_at)))' },
      { name: 'observed-index-removal', drop: ['idx_events_observed_identity'], queries: observed },
      { name: 'tool-order-narrowed', drop: [tool], queries: toolOrder,
        create: `CREATE INDEX ${tool} ON events(agent_type, tool_name, datetime(created_at) DESC, id DESC)` },
      { name: 'tool-order-without-model', drop: [tool], queries: toolOrder,
        create: `CREATE INDEX ${tool} ON events(agent_type, tool_name, datetime(created_at) DESC, id DESC, source)` },
      { name: 'tool-order-without-source', drop: [tool], queries: toolOrder,
        create: `CREATE INDEX ${tool} ON events(agent_type, tool_name, datetime(created_at) DESC, id DESC, model)` },
    ];
    const comparisons = candidates.map(({ name, drop, create, queries }) => {
      const file = path.join(dir, `candidate-${name}.db`);
      fs.copyFileSync(baseline, file);
      try {
        const db = new Database(file);
        try {
          db.transaction(() => {
            for (const index of drop) db.exec(`DROP INDEX ${index}`);
            if (create) db.prepare(create).run();
          })();
          assert.equal(db.prepare(stat1).get(), undefined);
        } finally { db.close(); }
        const warnings = compareIndexChange(schema, tables, { drop, create }, corpus);
        const measurements = queries.map(query => pair(baseline, file, query, query, runs));
        return { name, drop, create, audit_warning: warnings, measurements,
          passes_sample_gate: !warnings && measurements.every(result => result.exact_result_parity
            && result.regressions.length === 0 && result.warm.change_pct <= 10 && result.cold.change_pct <= 10) };
      } finally {
        for (const suffix of ['', '-wal', '-shm']) fs.rmSync(file + suffix, { force: true });
      }
    });

    const summaryAlternative = observed.map(query => {
      const evidence = /\), event_evidence AS \([\s\S]+?\), identities AS \(/;
      assert.match(query.sql, evidence);
      const sql = query.sql.replace(evidence, `), event_evidence AS (
        SELECT CASE WHEN agent_type = 'claude_code' THEN 'claude' ELSE agent_type END AS agent,
          session_id, MIN(started_at) AS instant,
          MAX(CASE WHEN tokens_in > 0 OR tokens_out > 0 OR cache_read_tokens > 0
            OR cache_write_tokens > 0 OR cost_usd > 0 THEN 1 ELSE 0 END) AS has_usage
        FROM session_trace_summary WHERE observation_count > 0 GROUP BY agent, session_id
      ), identities AS (`);
      return pair(baseline, baseline, query, { ...query, sql }, runs);
    });

    const db = readOnly(baseline);
    try {
      const projectionCoverage = projections.map(query => ({
        query: query.name, plan: explain(db, query), rows: read(query, db)().length,
      }));
      const indexBytes = Object.fromEntries(db.prepare(`SELECT name, SUM(pgsize) AS bytes FROM dbstat
        WHERE name IN (SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name IN ('events', 'session_turns', 'session_items'))
        GROUP BY name`).all().map(row => { const { name, bytes } = row as { name: string; bytes: number }; return [name, bytes]; }));
      process.stdout.write(JSON.stringify({
        fixture, sqlite, node: process.version, schema_version: schemaVersion, sqlite_stat1_present: false,
        database_bytes: fs.statSync(baseline).size, index_bytes: indexBytes, runs,
        method: 'Identical file copies, paired alternating-order medians of prepared statement execution. Warm samples follow one execution on the same connection. Cold samples use fresh SQLite connections. The OS file cache is uncontrolled.',
        audited_product_statements: corpus.length,
        projection_coverage: projectionCoverage,
        comparisons, summary_alternative: summaryAlternative,
      }, null, 2) + '\n');
    } finally { db.close(); }
  } finally { schema.close(); }
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
