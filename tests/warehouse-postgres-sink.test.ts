import assert from 'node:assert/strict';
import test from 'node:test';

import { planRuns, publishRuns } from '../src/warehouse/postgres-sink.js';
import type { PublishLineage, WarehouseConfig, WarehouseRunRow } from '../src/warehouse/types.js';

function runRow(overrides: Partial<WarehouseRunRow> = {}): WarehouseRunRow {
  return {
    account: 'local',
    session_id: 'session-1',
    model: 'gpt-5.4',
    input_tokens: 100,
    output_tokens: 50,
    cache_read_tokens: 10,
    cache_write_tokens: 0,
    cost_usd: 0.012,
    latency_ms: 1234,
    observation_count: 4,
    error_count: 0,
    quality_score: 0.9,
    quality_grade: 'A',
    project: 'agentmonitor',
    agent_type: 'codex',
    started_at: '2026-06-30T10:00:00.000Z',
    day: '2026-06-30',
    published_run_id: 'run-1',
    usage_coverage: 'observed',
    cost_coverage: 'priced',
    cost_provenance: 'estimated',
    timestamp_coverage: 'exact',
    tool_outcome_coverage: 'complete',
    latency_coverage: 'observed',
    has_full_transcript: true,
    ...overrides,
  };
}

function lineage(overrides: Partial<PublishLineage> = {}): PublishLineage {
  return {
    run_id: 'run-1',
    created_at: '2026-06-30T10:01:00.000Z',
    account: 'local',
    window_start: '2026-06-30',
    window_end: '2026-06-30',
    sessions_published: 1,
    sessions_suppressed: 0,
    min_batch: 0,
    amon_version: '0.5.0',
    grant_role: 'medallion_bi',
    grant_skipped: false,
    ...overrides,
  };
}

function warehouseConfig(overrides: Partial<WarehouseConfig> = {}): WarehouseConfig {
  return {
    enabled: false,
    dsn: null,
    account: 'local',
    schema: 'agentmonitor',
    biRole: 'medallion_bi',
    ...overrides,
  };
}

test('dry-run plan emits idempotent run upsert, lineage insert, and BI grant lookup', () => {
  const plan = planRuns([runRow()], lineage(), warehouseConfig(), { biRoleExists: true });

  assert.equal(plan.dry_run, true);
  assert.equal(plan.rows_published, 1);
  assert.equal(plan.grant_skipped, false);
  assert.ok(plan.statements.includes('CREATE SCHEMA IF NOT EXISTS agentmonitor'));
  assert.ok(plan.statements.some(statement => statement.includes('CREATE TABLE IF NOT EXISTS agentmonitor.runs')));
  assert.ok(plan.statements.some(statement => (
    statement.includes('INSERT INTO agentmonitor.runs') &&
    statement.includes('ON CONFLICT (account, session_id) DO UPDATE')
  )));
  assert.ok(plan.statements.some(statement => statement.includes('INSERT INTO agentmonitor.publish_run')));
  assert.ok(plan.statements.includes('SELECT 1 FROM pg_roles WHERE rolname = $1'));
  assert.ok(plan.statements.includes('GRANT USAGE ON SCHEMA agentmonitor TO medallion_bi'));
  assert.ok(plan.statements.includes('GRANT SELECT ON ALL TABLES IN SCHEMA agentmonitor TO medallion_bi'));
});

test('dry-run plan records skipped grant when the BI role is absent', () => {
  const plan = planRuns([runRow()], lineage(), warehouseConfig(), { biRoleExists: false });

  assert.equal(plan.grant_skipped, true);
  assert.equal(plan.lineage.grant_skipped, true);
  assert.ok(plan.statements.includes('SELECT 1 FROM pg_roles WHERE rolname = $1'));
  assert.equal(plan.statements.some(statement => statement.startsWith('GRANT ')), false);
});

test('dry-run plan omits role lookup and grant when BI role is disabled', () => {
  const plan = planRuns([runRow()], lineage({ grant_role: null }), warehouseConfig({ biRole: null }));

  assert.equal(plan.grant_role, null);
  assert.equal(plan.grant_skipped, false);
  assert.equal(plan.statements.some(statement => statement.includes('pg_roles')), false);
  assert.equal(plan.statements.some(statement => statement.startsWith('GRANT ')), false);
});

test('sink rejects unsafe schema and role identifiers before planning SQL', () => {
  assert.throws(
    () => planRuns([runRow()], lineage(), warehouseConfig({ schema: 'bad;drop' })),
    /invalid schema identifier/,
  );
  assert.throws(
    () => planRuns([runRow()], lineage(), warehouseConfig({ biRole: 'bad;drop' })),
    /invalid role identifier/,
  );
});

const RETRACT = 'DELETE FROM agentmonitor.runs WHERE account = $1 AND session_id = ANY($2::text[])';

/** Records what publishRuns sends, as a `pg` client would receive it. */
function recordingClient(deleted = 2) {
  const calls: Array<{ sql: string; values?: unknown[] }> = [];
  return {
    calls,
    client: {
      connect: async () => undefined,
      end: async () => undefined,
      query: async (sql: string, values?: unknown[]) => {
        calls.push({ sql, values });
        return { rowCount: sql.startsWith('DELETE') ? deleted : 1 };
      },
    },
  };
}

test('a dry-run plan retracts superseded session rows for the account', () => {
  const plan = planRuns([runRow()], lineage(), warehouseConfig(), { retractSessionIds: ['rollout-a', 'rollout-b'] });
  assert.equal(plan.rows_retracted, 2);
  const upsert = plan.statements.findIndex(statement => statement.startsWith('INSERT INTO agentmonitor.runs'));
  assert.ok(plan.statements.indexOf(RETRACT) > upsert, 'the retraction follows the upserts');
});

test('publishing deletes superseded session rows inside its transaction and reports them', async () => {
  const { calls, client } = recordingClient(2);
  const result = await publishRuns([runRow()], lineage(), warehouseConfig({ dsn: 'postgresql://unused' }), {
    retractSessionIds: ['rollout-a', 'rollout-b'],
    client,
  });
  assert.equal(result.rows_retracted, 2);
  const sql = calls.map(call => call.sql);
  const retract = calls.find(call => call.sql === RETRACT);
  assert.deepEqual(retract?.values, [lineage().account, ['rollout-a', 'rollout-b']]);
  assert.ok(sql.indexOf('BEGIN') < sql.indexOf(RETRACT) && sql.indexOf(RETRACT) < sql.indexOf('COMMIT'));
});

test('publishing with nothing superseded deletes nothing', async () => {
  const { calls, client } = recordingClient();
  const result = await publishRuns([runRow()], lineage(), warehouseConfig({ dsn: 'postgresql://unused' }), { client });
  assert.equal(result.rows_retracted, 0);
  assert.equal(calls.some(call => call.sql.startsWith('DELETE')), false);
});

test('DDL defines bigint token and nullable latency columns, latency_coverage, and idempotent ALTER TABLE upgrades', () => {
  const plan = planRuns([runRow()], lineage(), warehouseConfig(), { biRoleExists: true });

  const createRuns = plan.statements.find(statement => statement.startsWith('CREATE TABLE IF NOT EXISTS agentmonitor.runs'));
  assert.ok(createRuns);
  assert.match(createRuns, /\binput_tokens bigint\b/i);
  assert.match(createRuns, /\boutput_tokens bigint\b/i);
  assert.match(createRuns, /\bcache_read_tokens bigint\b/i);
  assert.match(createRuns, /\bcache_write_tokens bigint\b/i);
  assert.match(createRuns, /\blatency_ms bigint,/i);
  assert.doesNotMatch(createRuns, /\blatency_ms\s+(integer|bigint)\s+NOT NULL/i);
  assert.match(createRuns, /\blatency_coverage text NOT NULL DEFAULT 'unavailable'/i);

  const alterDropAdd = plan.statements.find(statement => statement.startsWith('ALTER TABLE agentmonitor.runs'));
  assert.ok(alterDropAdd);
  assert.match(alterDropAdd, /ALTER COLUMN latency_ms DROP NOT NULL/i);
  assert.match(alterDropAdd, /ADD COLUMN IF NOT EXISTS latency_coverage text NOT NULL DEFAULT 'unavailable'/i);

  const alterBigint = plan.statements.find(statement => /ALTER COLUMN input_tokens TYPE bigint/i.test(statement));
  assert.ok(alterBigint);
  assert.match(alterBigint, /information_schema\.columns/i);
  assert.match(alterBigint, /data_type <> 'bigint'/i);
  assert.match(alterBigint, /ALTER TABLE agentmonitor\.runs/i);
  assert.match(alterBigint, /ALTER COLUMN output_tokens TYPE bigint/i);
  assert.match(alterBigint, /ALTER COLUMN cache_read_tokens TYPE bigint/i);
  assert.match(alterBigint, /ALTER COLUMN cache_write_tokens TYPE bigint/i);
  assert.match(alterBigint, /ALTER COLUMN latency_ms TYPE bigint/i);

  const upsert = plan.statements.find(statement => statement.startsWith('INSERT INTO agentmonitor.runs'));
  assert.ok(upsert);
  assert.match(upsert, /\blatency_coverage\b/);
  assert.match(upsert, /latency_coverage = EXCLUDED\.latency_coverage/);
});

test('publishing binds bigint token counts and nullable latency values cleanly', async () => {
  const large = 3_000_000_000;
  const rows: WarehouseRunRow[] = [
    runRow({
      session_id: 'session-bigint',
      input_tokens: large,
      output_tokens: large + 1,
      cache_read_tokens: large + 2,
      cache_write_tokens: large + 3,
      latency_ms: large + 4,
      latency_coverage: 'observed',
    }),
    runRow({
      session_id: 'session-null-latency',
      latency_ms: null,
      latency_coverage: 'unavailable',
    }),
  ];
  const { calls, client } = recordingClient(0);
  const result = await publishRuns(rows, lineage({ sessions_published: 2 }), warehouseConfig({ dsn: 'postgresql://unused' }), { client });
  assert.equal(result.rows_published, 2);

  const upserts = calls.filter(call => call.sql.startsWith('INSERT INTO agentmonitor.runs'));
  assert.equal(upserts.length, 2);
  assert.ok(upserts[0]?.values?.includes(large));
  assert.ok(upserts[0]?.values?.includes(large + 1));
  assert.ok(upserts[0]?.values?.includes(large + 2));
  assert.ok(upserts[0]?.values?.includes(large + 3));
  assert.ok(upserts[0]?.values?.includes(large + 4));
  assert.ok(upserts[0]?.values?.includes('observed'));

  const columns = upserts[1]!.sql.match(/\(([^)]+)\)\s+VALUES/)?.[1]?.split(',').map(col => col.trim()) ?? [];
  const latencyIndex = columns.indexOf('latency_ms');
  const latencyCoverageIndex = columns.indexOf('latency_coverage');
  assert.ok(latencyIndex >= 0);
  assert.ok(latencyCoverageIndex >= 0);
  assert.equal(upserts[1]?.values?.[latencyIndex], null);
  assert.equal(upserts[1]?.values?.[latencyCoverageIndex], 'unavailable');
});
