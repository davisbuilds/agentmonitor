import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, beforeEach, describe } from 'node:test';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-fast-mode-'));
process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'agentmonitor.db');

const { initSchema, ensureSchemaForRead } = await import('../src/db/schema.js');
const { closeDb, getDb, openReadOnlyDb } = await import('../src/db/connection.js');
const { insertEvent, refreshImportedUsage } = await import('../src/db/queries.js');
const { getUsageRows, getUsageSummary } = await import('../src/db/v2-queries.js');
const { runImport } = await import('../src/import/index.js');
const { parseCodexFile } = await import('../src/import/codex.js');
const { reconciledEvent } = await import('../src/import/codex-reconcile.js');
const { repairCodexImportUsage } = await import('../src/import/codex-usage-repair.js');
const { parseClaudeCodeFile } = await import('../src/import/claude-code.js');
const { repairClaudeImportUsage } = await import('../src/import/claude-usage-repair.js');
const { checkClaudeTranscriptCosts } = await import('../src/import/claude-cost-state.js');
const { pricingRegistry } = await import('../src/pricing/index.js');
const { recalculateEventCosts } = await import('../src/pricing/recalc.js');

const codexDir = path.join(tempDir, 'codex');
const sessionsDir = path.join(codexDir, 'sessions', '2026', '11', '20');
const claudeDir = path.join(tempDir, 'claude');
const projectDir = path.join(claudeDir, 'projects', '-tmp-fast-fixture');
const MODEL = 'gpt-6.2-sol';
const STANDARD = 2;
const FAST = 4;

type Line = Record<string, unknown>;
const at = (minute: number) => `2026-11-20T10:${String(minute).padStart(2, '0')}:00.000Z`;
function v7(iso: string, tail: string): string {
  const hex = Date.parse(iso).toString(16).padStart(12, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7000-8000-${tail}`;
}
const ROOT = v7('2026-11-20T09:59:00Z', '00000000f001');
const PARENT = v7('2026-11-19T09:00:00Z', '00000000f002');
const meta = (id: string, source: unknown = 'cli'): Line => ({
  type: 'session_meta', timestamp: at(0), payload: { id, cwd: '/tmp/fast-fixture', timestamp: at(0), source },
});
const turn = (minute: number, model: string | undefined = MODEL, turnId = v7(at(minute), '0000000000aa')): Line => ({
  type: 'turn_context', timestamp: at(minute), payload: { ...(model ? { model } : {}), turn_id: turnId },
});
const settings = (tier: string | null, threadId?: string): Line => ({
  type: 'event_msg', timestamp: at(1),
  payload: { type: 'thread_settings_applied', ...(threadId ? { thread_id: threadId } : {}), thread_settings: { model: MODEL, service_tier: tier } },
});
const counter = (minute: number, input: number): Line => ({
  type: 'event_msg', timestamp: at(minute),
  payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: 0 } } },
});
const request = (minute: number, id: string, input: number, threadInput: number, threadId = ROOT): Line => ({
  type: 'token_usage_record', timestamp: at(minute),
  payload: {
    response_id: id, thread_id: threadId,
    usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: 0 },
    thread_token_usage: { input_tokens: threadInput, cached_input_tokens: 0, output_tokens: 0 },
  },
});

function writeRollout(id: string, lines: Line[]): string {
  const file = path.join(sessionsDir, `rollout-2026-11-20T09-59-00-${id}.jsonl`);
  fs.writeFileSync(file, lines.map(line => JSON.stringify(line)).join('\n'));
  return file;
}
const usageOf = (file: string) => parseCodexFile(file, { codexDir })
  .filter(event => event.event_type === 'llm_response')
  .map(event => ({ speed: event.speed ?? null, perMTok: Math.round((event.cost_usd ?? 0) / event.tokens_in * 1e6 * 1e6) / 1e6 }));
const stored = () => getDb().prepare(
  "SELECT id, speed, cost_usd, cost_source FROM events WHERE event_type = 'llm_response' ORDER BY client_timestamp, id",
).all() as Array<{ id: number; speed: string | null; cost_usd: number | null; cost_source: string | null }>;
const near = (actual: number | null | undefined, expected: number) =>
  assert.ok(actual != null && Math.abs(actual - expected) < 1e-9, `got ${actual}, want ${expected}`);
const assertTempDb = () => assert.equal(fs.realpathSync(getDb().name), fs.realpathSync(process.env.AGENTMONITOR_DB_PATH!));

const switching = (): Line[] => [
  meta(ROOT), turn(1), settings('priority', ROOT), counter(2, 100_000),
  turn(3), settings('default', ROOT), counter(4, 200_000),
];

before(() => {
  initSchema();
  assertTempDb();
});
beforeEach(() => {
  assertTempDb();
  getDb().exec('DELETE FROM events; DELETE FROM import_state; DELETE FROM session_trace_summary; DELETE FROM sessions;');
  fs.rmSync(codexDir, { recursive: true, force: true });
  fs.rmSync(claudeDir, { recursive: true, force: true });
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
});
after(() => {
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('Fast mode rates', () => {
  const million = { input: 1_000, output: 1_000, cacheRead: 1_000, cacheWrite: 1_000 };
  const published: Record<string, { base: number[]; long?: number[] }> = {
    'gpt-6.3-astra': { base: [16, 80, 0.8, 20], long: [32, 120, 1.6, 40] },
    'gpt-6.2-astra': { base: [16, 80, 0.8, 20], long: [32, 120, 1.6, 40] },
    'gpt-6-astra': { base: [20, 100, 2, 25], long: [40, 150, 4, 50] },
    'gpt-6.2-sol': { base: [4, 20, 0.2, 5], long: [8, 30, 0.4, 10] },
    'gpt-6.1-sol': { base: [4, 20, 0.2, 5], long: [8, 30, 0.4, 10] },
    'gpt-6-sol': { base: [4, 20, 0.4, 5], long: [8, 30, 0.8, 10] },
    'gpt-6.1-terra': { base: [2, 10, 0.1, 2.5], long: [4, 15, 0.2, 5] },
    'gpt-6-luna': { base: [0.2, 1, 0.02, 0.25], long: [0.4, 1.5, 0.04, 0.5] },
    'gpt-5.6-sol': { base: [10, 60, 1, 12.5], long: [20, 90, 2, 25] },
    'gpt-5.6-terra': { base: [4, 24, 0.4, 5], long: [8, 36, 0.8, 10] },
    'gpt-5.6-luna': { base: [0.4, 2.4, 0.04, 0.5], long: [0.8, 3.6, 0.08, 1] },
    'gpt-5.5': { base: [12.5, 75, 1.25, 0] },
    'gpt-5.4': { base: [5, 30, 0.5, 0] },
    'gpt-5.4-mini': { base: [1.5, 9, 0.15, 0] },
    'claude-fable-5-2': { base: [16, 80, 0.4, 20] },
    'claude-opus-5-6': { base: [8, 40, 0.4, 10] },
    'claude-opus-5-5': { base: [8, 40, 0.4, 10] },
    'claude-opus-5': { base: [10, 50, 1, 12.5] },
  };

  test('each model bills the published Fast rates in both prompt-size bands', () => {
    for (const [model, { base, long }] of Object.entries(published)) {
      near(pricingRegistry.calculate(model, { ...million, speed: 'fast' }), base.reduce((sum, rate) => sum + rate, 0) / 1_000);
      if (!long) continue;
      const cost = pricingRegistry.calculate(model, { input: 300_000, output: 1_000, cacheRead: 1_000, cacheWrite: 1_000, speed: 'fast' });
      near(cost, (300 * long[0] + long[1] + long[2] + long[3]) / 1_000);
    }
  });

  test('a band or model with no published Fast rate bills at standard', () => {
    const long = { input: 300_000, output: 1_000 };
    assert.equal(pricingRegistry.calculate('gpt-5.5', { ...long, speed: 'fast' }), pricingRegistry.calculate('gpt-5.5', long));
    assert.equal(pricingRegistry.calculate('o3', { ...million, speed: 'fast' }), pricingRegistry.calculate('o3', million));
  });

  test('1-hour cache writes bill at the Fast 1-hour rate', () => {
    for (const [model, rate] of [['claude-fable-5-2', 32], ['claude-opus-5-6', 16], ['claude-opus-5-5', 16], ['claude-opus-5', 20]] as const) {
      near(pricingRegistry.calculate(model, { input: 0, output: 0, cacheWrite: 1_000_000, cacheWrite1h: 1_000_000, speed: 'fast' }), rate);
    }
  });
});

describe('Codex rollouts', () => {
  test('usage follows the thread speed across a switch, from the counter and from request records', () => {
    assert.deepEqual(usageOf(writeRollout(ROOT, switching())), [
      { speed: 'fast', perMTok: FAST }, { speed: null, perMTok: STANDARD },
    ]);
    assert.deepEqual(usageOf(writeRollout(ROOT, [
      meta(ROOT), turn(1), settings('default', ROOT), request(2, 'resp_a', 100_000, 100_000),
      turn(3), settings('priority', ROOT), request(4, 'resp_b', 100_000, 200_000),
    ])), [{ speed: null, perMTok: STANDARD }, { speed: 'fast', perMTok: FAST }]);
  });

  test('a thread that records no tier, or another tier, is not fast', () => {
    for (const line of [null, settings(null, ROOT), settings('default', ROOT), settings('flex', ROOT)]) {
      const file = writeRollout(ROOT, [meta(ROOT), turn(1), ...(line ? [line] : []), counter(2, 100_000)]);
      assert.deepEqual(usageOf(file), [{ speed: null, perMTok: STANDARD }]);
    }
  });

  test('a subagent takes its own speed, not the one in its copied parent history', () => {
    const child = v7('2026-11-20T09:59:00Z', '00000000f003');
    const spawned = { subagent: { thread_spawn: { parent_thread_id: PARENT, depth: 1 } } };
    const copied = (line: Line) => [
      meta(child, spawned), turn(1, MODEL, v7('2026-11-19T09:00:01Z', '0000000000aa')), line, counter(1, 500_000),
      turn(2), counter(3, 600_000),
    ];
    assert.deepEqual(usageOf(writeRollout(child, copied(settings('priority', PARENT)))), [{ speed: null, perMTok: STANDARD }]);
    assert.deepEqual(usageOf(writeRollout(child, copied(settings('priority')))), [{ speed: null, perMTok: STANDARD }]);
    assert.deepEqual(usageOf(writeRollout(child, copied(settings('priority', child)))), [{ speed: 'fast', perMTok: FAST }]);
  });

  test('a billed compaction keeps the speed it ran at', () => {
    const file = writeRollout(ROOT, [
      meta(ROOT), turn(1), settings('priority', ROOT), counter(2, 100_000),
      request(2, 'resp_unseen', 1, 100_000),
      counter(2, 100_000),
      request(3, 'resp_compact', 50_000, 150_000),
      { type: 'compacted', timestamp: at(3), payload: { compaction_response_id: 'resp_compact' } },
      settings('default', ROOT),
      counter(4, 100_000),
    ]);
    const compaction = parseCodexFile(file, { codexDir })
      .find(event => (event.metadata as Record<string, unknown>)._response_id === 'resp_compact');
    assert.ok(compaction, 'the fixture must bill its compaction');
    assert.equal(compaction.speed, 'fast');
    near(compaction.cost_usd, 0.05 * FAST);
  });

  test('a row kept on its stored model is still priced at its speed', () => {
    const file = writeRollout(ROOT, [meta(ROOT), settings('priority', ROOT), counter(2, 100_000)]);
    fs.writeFileSync(path.join(codexDir, 'config.toml'), 'model = "gpt-6-astra"\n');
    const event = parseCodexFile(file, { codexDir }).find(e => e.event_type === 'llm_response')!;
    const kept = reconciledEvent({ model: MODEL } as Parameters<typeof reconciledEvent>[0], event);
    assert.equal(kept.model, MODEL);
    near(kept.cost_usd, 0.1 * FAST);
  });
});

describe('stored Codex usage', () => {
  function storeAsBeforeSpeed(): void {
    writeRollout(ROOT, switching());
    runImport({ source: 'codex', codexDir });
    getDb().prepare("UPDATE events SET speed = NULL, cost_usd = 0.2 WHERE event_type = 'llm_response'").run();
    getDb().prepare('UPDATE import_state SET parser_version = 2').run();
  }

  test('an import stores the speed and a full recalculation keeps the Fast cost', () => {
    writeRollout(ROOT, switching());
    runImport({ source: 'codex', codexDir });
    const imported = stored();
    assert.deepEqual(imported.map(row => row.speed), ['fast', null]);
    near(imported[0].cost_usd, 0.1 * FAST);
    near(imported[1].cost_usd, 0.1 * STANDARD);
    assert.equal(recalculateEventCosts(getDb(), { apply: true }).updated, 0);
    getDb().exec('UPDATE events SET cost_usd = NULL, cost_source = NULL');
    recalculateEventCosts(getDb(), { apply: true, missingOnly: true });
    near(stored()[0].cost_usd, 0.1 * FAST);
  });

  test('the parser upgrade corrects rows imported before speed was read, in place and once', () => {
    storeAsBeforeSpeed();
    const ids = stored().map(row => row.id);
    runImport({ source: 'codex', codexDir });
    const corrected = stored();
    assert.deepEqual(corrected.map(row => row.id), ids);
    assert.deepEqual(corrected.map(row => row.speed), ['fast', null]);
    near(corrected[0].cost_usd, 0.1 * FAST);
    near(corrected[1].cost_usd, 0.1 * STANDARD);
    const summary = getDb().prepare('SELECT cost_usd FROM session_trace_summary WHERE session_id = ?').get(ROOT) as { cost_usd: number };
    near(summary.cost_usd, 0.1 * (FAST + STANDARD));
    assert.equal(runImport({ source: 'codex', codexDir }).totalEventsRefreshed, 0);
  });

  test('the repair command previews and applies the same correction', () => {
    storeAsBeforeSpeed();
    const preview = repairCodexImportUsage(getDb(), { codexDir });
    assert.equal(preview.rows_by_class.repriced, 1);
    near(preview.cost_after_usd - preview.cost_before_usd, 0.1 * (FAST - STANDARD));
    repairCodexImportUsage(getDb(), { codexDir, apply: true });
    assert.deepEqual(stored().map(row => row.speed), ['fast', null]);
  });

  test('cache savings are measured against the Fast input rate', () => {
    insertEvent({
      event_id: 'savings', session_id: 'savings', agent_type: 'codex', event_type: 'llm_response', status: 'success',
      tokens_in: 0, tokens_out: 0, cache_read_tokens: 100_000, model: MODEL, speed: 'fast', metadata: {},
      client_timestamp: at(5), source: 'import',
    });
    const savings = getUsageSummary({ date_from: '2026-11-19', date_to: '2026-11-21' }).estimated_cache_savings_usd;
    near(savings, 0.1 * (4 - 0.2));
  });
});

describe('Claude transcripts', () => {
  const CLAUDE = 'claude-opus-5-5';
  const SESSION = '0f000000-0000-4000-8000-00000000f004';
  const line = (uuid: string, speed: string | undefined, output = 1_000_000): Line => ({
    type: 'assistant', uuid, sessionId: SESSION, cwd: '/tmp/fast-fixture', timestamp: at(5),
    message: { id: `msg_${uuid}`, model: CLAUDE, usage: { input_tokens: 0, output_tokens: output, ...(speed ? { speed } : {}) } },
  });
  const transcript = path.join(projectDir, `${SESSION}.jsonl`);
  const write = (lines: Line[]) => fs.writeFileSync(transcript, lines.map(l => JSON.stringify(l)).join('\n'));

  test('each response is stored and priced at the speed it reports', () => {
    write([line('a', 'fast'), line('b', 'standard'), line('c', undefined)]);
    assert.deepEqual(parseClaudeCodeFile(transcript).map(event => event.speed ?? null), ['fast', null, null]);
    runImport({ source: 'claude-code', claudeDir });
    assert.deepEqual(stored().map(row => [row.speed, row.cost_usd]), [['fast', 40], [null, 20], [null, 20]]);
  });

  test('a forced import corrects a row stored without its speed', () => {
    write([line('a', 'fast')]);
    runImport({ source: 'claude-code', claudeDir });
    getDb().exec("UPDATE events SET speed = NULL, cost_usd = 20");
    runImport({ source: 'claude-code', claudeDir, force: true });
    assert.deepEqual(stored().map(row => [row.speed, row.cost_usd]), [['fast', 40]]);
  });

  test('later usage for a fast row, from a refresh or a repair, is priced fast', () => {
    write([line('a', 'fast', 500_000)]);
    runImport({ source: 'claude-code', claudeDir });
    const [event] = parseClaudeCodeFile(transcript);
    assert.ok(refreshImportedUsage({ ...event, event_id: event.event_id!, tokens_out: 750_000 }));
    near(stored()[0].cost_usd, 30);
    write([line('a', 'fast')]);
    assert.equal(repairClaudeImportUsage(getDb(), { claudeDir, apply: true }).rows_corrected, 1);
    near(stored()[0].cost_usd, 40);
  });

  test('the harness cost check does not price a model that ran fast at standard rates', () => {
    write([line('a', 'fast'), {
      type: 'cost-state', sessionId: SESSION, totalCostUSD: 40, startTime: Date.parse(at(0)), timestamp: at(9),
      modelUsage: { [CLAUDE]: { inputTokens: 0, outputTokens: 1_000_000, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 40 } },
    }, { type: 'user', uuid: 'u', sessionId: SESSION, timestamp: at(9), message: { role: 'user', content: 'hi' } }]);
    runImport({ source: 'claude-code', claudeDir });
    const [check] = checkClaudeTranscriptCosts({ claudeDir }, getDb());
    assert.equal(check.status, 'checked');
    near(check.ratio, 1);
    assert.equal(check.models[0].harness_tokens_cost_usd, null);
    assert.equal(check.coverage, null);
  });
});

describe('a store from before the speed column', () => {
  const columns = () => (getDb().prepare('PRAGMA table_info(events)').all() as Array<{ name: string }>).map(column => column.name);
  const downgrade = () => getDb().exec('DROP INDEX idx_events_usage_covering; ALTER TABLE events DROP COLUMN speed; PRAGMA user_version = 39');

  test('read-only commands still work on it, and the upgrade adds the column', () => {
    writeRollout(ROOT, switching());
    runImport({ source: 'codex', codexDir });
    downgrade();
    try {
      ensureSchemaForRead();
      assert.ok(!columns().includes('speed'));
      const readOnly = openReadOnlyDb();
      try {
        assert.equal(getUsageRows({}, [], [], readOnly).length, 2);
        recalculateEventCosts(readOnly, { apply: false });
        repairCodexImportUsage(readOnly, { codexDir });
        repairClaudeImportUsage(readOnly, { claudeDir });
      } finally {
        readOnly.close();
      }
      runImport({ source: 'codex', codexDir, dryRun: true, force: true });
      runImport({ source: 'claude-code', claudeDir, dryRun: true, force: true });
    } finally {
      initSchema();
    }
    assert.ok(columns().includes('speed'));
    const index = getDb().prepare("SELECT sql FROM sqlite_master WHERE name = 'idx_events_usage_covering'").get() as { sql: string };
    assert.match(index.sql, /\bspeed\b/);
  });
});
