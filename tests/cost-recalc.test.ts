import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import test, { after, before, beforeEach, describe } from 'node:test';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-cost-recalc-'));
process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'agentmonitor.db');

const { initSchema } = await import('../src/db/schema.js');
const { closeDb, getDb } = await import('../src/db/connection.js');
const { recalculateEventCosts } = await import('../src/pricing/recalc.js');
const { maintainSessionTraceSummary } = await import('../src/trace-quality/summary.js');
const { refreshImportedUsage } = await import('../src/db/queries.js');
const { pricingRegistry } = await import('../src/pricing/index.js');

const MODEL = 'claude-sonnet-5';
const TABLE_COST = 2;

function seed(
  sessionId: string,
  eventId: string,
  cost: number | null,
  source = 'import',
  costSource: 'reported' | 'estimated' | null = null,
): void {
  getDb().prepare(`
    INSERT INTO events (event_id, session_id, agent_type, event_type, status,
      tokens_in, tokens_out, cache_read_tokens, cache_write_tokens, model, cost_usd,
      source, client_timestamp, cost_source)
    VALUES (?, ?, 'claude_code', 'llm_response', 'success', 1000000, 0, 0, 0, ?, ?, ?, '2026-09-20T10:00:00Z', ?)
  `).run(eventId, sessionId, MODEL, cost, source, costSource);
}

function costOf(eventId: string): number | null {
  return (getDb().prepare('SELECT cost_usd FROM events WHERE event_id = ?').get(eventId) as { cost_usd: number | null }).cost_usd;
}

function summaryCost(sessionId: string): number | undefined {
  return (getDb().prepare('SELECT cost_usd FROM session_trace_summary WHERE session_id = ?')
    .get(sessionId) as { cost_usd: number } | undefined)?.cost_usd;
}

describe('recalculateEventCosts', () => {
  before(() => {
    initSchema();
    assert.equal(fs.realpathSync(getDb().name), fs.realpathSync(process.env.AGENTMONITOR_DB_PATH!));
  });
  beforeEach(() => {
    getDb().exec('DELETE FROM events; DELETE FROM session_trace_summary;');
  });
  after(() => {
    closeDb();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('an import usage refresh prices an undated row at its created_at, as recalc does', () => {
    const storedAt = '2026-11-20 10:00:00';
    getDb().prepare(`
      INSERT INTO events (event_id, session_id, agent_type, event_type, status,
        tokens_in, tokens_out, cache_read_tokens, cache_write_tokens, model, cost_usd,
        source, client_timestamp, cost_source, created_at)
      VALUES ('undated', 's-undated', 'claude_code', 'llm_response', 'success', 500000, 0, 0, 0,
        'gemini-4-carbon', 1, 'import', NULL, 'estimated', ?)
    `).run(storedAt);
    const tokens = { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 };
    const atStoredInstant = pricingRegistry.calculate('gemini-4-carbon', tokens, storedAt)!;
    assert.notEqual(atStoredInstant, pricingRegistry.calculate('gemini-4-carbon', tokens), 'the fixture must straddle a dated rate change');

    assert.notEqual(refreshImportedUsage({ event_id: 'undated', session_id: 's-undated', tokens_in: 1_000_000, tokens_out: 0 }), null);

    assert.equal(costOf('undated'), atStoredInstant);
    assert.equal(recalculateEventCosts(getDb(), { apply: true }).updated, 0);
  });

  test('missing-only prices unpriced rows and leaves every existing cost alone', () => {
    seed('s-missing', 'unpriced', null);
    seed('s-missing', 'stale-estimate', 0.5);
    seed('s-missing', 'captured', 1.5, 'benchmark');

    const report = recalculateEventCosts(getDb(), { apply: true, missingOnly: true });

    assert.equal(costOf('unpriced'), TABLE_COST);
    assert.equal(costOf('stale-estimate'), 0.5);
    assert.equal(costOf('captured'), 1.5);
    assert.equal(report.updated, 1);
    assert.equal(report.missing_only, true);
  });

  test('a full recalc still re-derives existing estimates', () => {
    seed('s-full', 'stale-estimate', 0.5, 'import', 'estimated');

    const report = recalculateEventCosts(getDb(), { apply: true });

    assert.equal(costOf('stale-estimate'), TABLE_COST);
    assert.equal(report.updated, 1);
  });

  test('a full recalc keeps a benchmark row\'s captured provider cost', () => {
    // WHY: Repricing benchmark rows would replace actual provider costs with estimates and require
    // re-import to recover them.
    seed('s-bench', 'captured', 1.5, 'benchmark');
    seed('s-bench', 'uncosted', null, 'benchmark');

    const report = recalculateEventCosts(getDb(), { apply: true });

    assert.equal(costOf('captured'), 1.5);
    assert.equal(costOf('uncosted'), TABLE_COST);
    assert.equal(report.updated, 1);
  });

  test('applying refreshes the cached per-session summary cost', () => {
    seed('s-summary', 'unpriced', null);
    maintainSessionTraceSummary('s-summary');
    assert.equal(summaryCost('s-summary'), 0);

    const report = recalculateEventCosts(getDb(), { apply: true, missingOnly: true });

    assert.equal(summaryCost('s-summary'), TABLE_COST);
    assert.equal(report.sessions_resummarized, 1);
  });

  test('prices an uncosted benchmark row without giving its session a trace summary', () => {
    seed('s-bench', 'bench-unpriced', null, 'benchmark');

    const report = recalculateEventCosts(getDb(), { apply: true, missingOnly: true });

    assert.equal(costOf('bench-unpriced'), TABLE_COST);
    assert.equal(summaryCost('s-bench'), undefined);
    assert.equal(report.sessions_resummarized, 0);
  });

  test('a failed summary refresh rolls the cost update back so a retry can finish it', () => {
    seed('s-atomic', 'unpriced', null);
    const db = getDb();
    db.exec('ALTER TABLE session_trace_summary RENAME TO session_trace_summary_hidden');
    try {
      assert.throws(() => recalculateEventCosts(db, { apply: true, missingOnly: true }));
      assert.equal(costOf('unpriced'), null);
    } finally {
      db.exec('ALTER TABLE session_trace_summary_hidden RENAME TO session_trace_summary');
    }

    const retry = recalculateEventCosts(db, { apply: true, missingOnly: true });
    assert.equal(costOf('unpriced'), TABLE_COST);
    assert.equal(summaryCost('s-atomic'), TABLE_COST);
    assert.equal(retry.sessions_resummarized, 1);
  });

  test('a dry run reports the change without writing it', () => {
    seed('s-dry', 'unpriced', null);

    const report = recalculateEventCosts(getDb(), { apply: false, missingOnly: true });

    assert.equal(report.updated, 1);
    assert.equal(report.dry_run, true);
    assert.equal(costOf('unpriced'), null);
    assert.equal(report.sessions_resummarized, 1);
  });

  test('reports the same full cost diff as applying on a store with legacy provenance', () => {
    seed('session-a', 'unpriced', null);
    seed('session-a', 'stale-estimate', 0.5, 'import', 'estimated');
    seed('session-b', 'legacy-estimate', TABLE_COST);
    seed('session-b', 'captured', 1.5, 'benchmark');
    const reader = new Database(process.env.AGENTMONITOR_DB_PATH!, { readonly: true, fileMustExist: true });
    try {
      const preview = recalculateEventCosts(reader, { apply: false });
      assert.deepEqual(preview, {
        dry_run: true, missing_only: false, scanned: 3, updated: 2, unchanged: 1,
        unknown_model: 0, costs_attributed: 2, sessions_resummarized: 1,
      });
      assert.equal(costOf('unpriced'), null);
      assert.equal(costOf('stale-estimate'), 0.5);
      assert.deepEqual(recalculateEventCosts(getDb(), { apply: true }), { ...preview, dry_run: false });
    } finally {
      reader.close();
    }
  });
});
