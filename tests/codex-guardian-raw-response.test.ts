import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, beforeEach, describe } from 'node:test';

let tempDir = '';
/* eslint-disable @typescript-eslint/consistent-type-imports */
let getDb: typeof import('../src/db/connection.js').getDb;
let closeDb: typeof import('../src/db/connection.js').closeDb;
let initSchema: typeof import('../src/db/schema.js').initSchema;
let parseCodexFile: typeof import('../src/import/codex.js').parseCodexFile;
let codexHarnessAdapter: typeof import('../src/harnesses/codex.js').codexHarnessAdapter;
let checkSessionTotals: typeof import('../src/import/session-total-check.js').checkSessionTotals;
let getSessionContext: typeof import('../src/db/v2-queries.js').getSessionContext;
let CODEX_RECORD_TYPES: typeof import('../src/parser/record-types.js').CODEX_RECORD_TYPES;
let tallyRecordTypes: typeof import('../src/parser/record-types.js').tallyRecordTypes;
let codexRecordKind: typeof import('../src/parser/record-types.js').codexRecordKind;
let emptyRecordTypeTally: typeof import('../src/parser/record-types.js').emptyRecordTypeTally;
let repairCodexImportUsage: typeof import('../src/import/codex-usage-repair.js').repairCodexImportUsage;
/* eslint-enable @typescript-eslint/consistent-type-imports */

function writeJsonl(filePath: string, lines: unknown[]): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${lines.map(line => JSON.stringify(line)).join('\n')}\n`);
}

function parentRolloutLines(
  parentId: string,
  responseId: string,
  options: { parentInput?: number; parentCached?: number; parentOutput?: number } = {},
): unknown[] {
  const parentInput = options.parentInput ?? 10_000;
  const parentCached = options.parentCached ?? 2_000;
  const parentOutput = options.parentOutput ?? 500;
  return [
    {
      timestamp: '2026-12-28T21:48:00.000Z',
      type: 'session_meta',
      payload: { id: parentId, cwd: '/Users/example/Dev/sample', originator: 'codex_cli_rs', source: 'cli' },
    },
    {
      timestamp: '2026-12-28T21:48:01.000Z',
      type: 'turn_context',
      payload: { turn_id: '01a2be90-dde3-75d1-ae0d-61a44d4796a0', model: 'gpt-6.2-sol' },
    },
    {
      timestamp: '2026-12-28T21:48:40.000Z',
      type: 'token_usage_record',
      payload: {
        response_id: 'resp_parent_turn_1',
        thread_id: parentId,
        usage: { input_tokens: parentInput, cached_input_tokens: parentCached, output_tokens: parentOutput },
        thread_token_usage: { input_tokens: parentInput, cached_input_tokens: parentCached, output_tokens: parentOutput },
      },
    },
    {
      timestamp: '2026-12-28T21:48:41.097Z',
      type: 'event_msg',
      payload: {
        type: 'raw_response_completed',
        response_id: responseId,
        guardian: {
          parent_turn_id: '01a2be90-dde3-75d1-ae0d-61a44d4796a0',
          model: 'codex-auto-review',
          incomplete_error: false,
        },
        token_usage: {
          input_tokens: 24_521,
          cached_input_tokens: 5_888,
          cache_write_input_tokens: 0,
          output_tokens: 195,
          reasoning_output_tokens: 125,
          total_tokens: 24_716,
        },
        usage_metadata: null,
      },
    },
    {
      timestamp: '2026-12-28T21:48:42.000Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: parentInput, cached_input_tokens: parentCached, output_tokens: parentOutput },
          last_token_usage: { input_tokens: parentInput, cached_input_tokens: parentCached, output_tokens: parentOutput },
          model_context_window: 475_000,
        },
      },
    },
  ];
}

function guardianChildRolloutLines(parentId: string, childId: string, responseId: string): unknown[] {
  return [
    {
      timestamp: '2026-12-28T21:48:40.500Z',
      type: 'session_meta',
      payload: {
        id: childId,
        session_id: parentId,
        parent_thread_id: parentId,
        cwd: '/Users/example/Dev/sample',
        originator: 'codex_cli_rs',
        source: { subagent: { other: 'guardian' } },
      },
    },
    {
      timestamp: '2026-12-28T21:48:40.600Z',
      type: 'turn_context',
      payload: { turn_id: '01a2be90-e000-75d1-ae0d-61a44d4796a0', model: 'codex-auto-review' },
    },
    {
      timestamp: '2026-12-28T21:48:41.097Z',
      type: 'token_usage_record',
      payload: {
        response_id: responseId,
        thread_id: childId,
        usage: { input_tokens: 24_521, cached_input_tokens: 5_888, output_tokens: 195 },
        thread_token_usage: { input_tokens: 24_521, cached_input_tokens: 5_888, output_tokens: 195 },
      },
    },
    {
      timestamp: '2026-12-28T21:48:41.100Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: 24_521, cached_input_tokens: 5_888, output_tokens: 195 },
          last_token_usage: { input_tokens: 24_521, cached_input_tokens: 5_888, output_tokens: 195 },
          model_context_window: 258_400,
        },
      },
    },
  ];
}

describe('Codex guardian raw_response_completed usage import', () => {
  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-codex-guardian-'));
    process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'test.db');

    const dbModule = await import('../src/db/connection.js');
    getDb = dbModule.getDb;
    closeDb = dbModule.closeDb;
    ({ initSchema } = await import('../src/db/schema.js'));
    ({ parseCodexFile } = await import('../src/import/codex.js'));
    ({ codexHarnessAdapter } = await import('../src/harnesses/codex.js'));
    ({ checkSessionTotals } = await import('../src/import/session-total-check.js'));
    ({ getSessionContext } = await import('../src/db/v2-queries.js'));
    ({ CODEX_RECORD_TYPES, tallyRecordTypes, codexRecordKind, emptyRecordTypeTally } = await import('../src/parser/record-types.js'));
    ({ repairCodexImportUsage } = await import('../src/import/codex-usage-repair.js'));

    initSchema();
  });

  beforeEach(() => {
    const db = getDb();
    assert.equal(fs.realpathSync(db.name), fs.realpathSync(process.env.AGENTMONITOR_DB_PATH!));
    db.exec('DELETE FROM events; DELETE FROM import_state; DELETE FROM browsing_sessions; DELETE FROM session_trace_summary;');
  });

  after(() => {
    closeDb();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('catalogs event_msg/raw_response_completed as read so harness drift does not flag it as unknown', () => {
    assert.ok(Object.hasOwn(CODEX_RECORD_TYPES.read, 'event_msg/raw_response_completed'));
    const tally = tallyRecordTypes(
      JSON.stringify(parentRolloutLines('01a2be90-db57-7ca0-89fa-1a3155a9cc82', 'resp_tally_1')[3]),
      codexRecordKind,
      CODEX_RECORD_TYPES,
      emptyRecordTypeTally(),
    );
    assert.equal(tally.unknown['event_msg/raw_response_completed'], undefined);
    assert.equal(tally.read['event_msg/raw_response_completed'], 1);
  });

  test('imports ephemeral guardian raw_response_completed under guardian model and excludes it from parent context series and thread-total checks', () => {
    const codexHome = path.join(tempDir, 'ephemeral-codex');
    const parentId = '01a2be90-db57-7ca0-89fa-1a3155a9cc82';
    const responseId = 'resp_ephemeral_guardian_1';
    const parentPath = path.join(codexHome, 'sessions', '2026', '12', '28', `rollout-2026-12-28T21-48-00-${parentId}.jsonl`);
    writeJsonl(parentPath, parentRolloutLines(parentId, responseId));

    const parsed = parseCodexFile(parentPath, { codexDir: codexHome });
    const guardianEvent = parsed.find(e => (e.metadata as Record<string, unknown>)?._usage_source === 'guardian_review');
    assert.ok(guardianEvent, 'expected a guardian_review llm_response event');
    assert.equal(guardianEvent.model, 'codex-auto-review');
    assert.equal(guardianEvent.tokens_in, 24_521 - 5_888);
    assert.equal(guardianEvent.cache_read_tokens, 5_888);
    assert.equal(guardianEvent.tokens_out, 195);
    assert.equal(guardianEvent.cost_usd, undefined);

    codexHarnessAdapter.importAll(getDb(), { codexDir: codexHome });

    const rows = getDb().prepare(
      "SELECT session_id, model, tokens_in, cache_read_tokens, tokens_out, metadata FROM events WHERE event_type = 'llm_response' ORDER BY id",
    ).all() as Array<{ session_id: string; model: string; tokens_in: number; cache_read_tokens: number; tokens_out: number; metadata: string }>;
    assert.equal(rows.length, 2);
    const reviewRow = rows.find(r => r.model === 'codex-auto-review');
    assert.ok(reviewRow);
    assert.equal(reviewRow.session_id, parentId);
    assert.equal(reviewRow.tokens_in, 18_633);
    assert.equal(reviewRow.cache_read_tokens, 5_888);
    assert.equal(reviewRow.tokens_out, 195);

    const contextSeries = getSessionContext(parentId);
    assert.equal(contextSeries.requests, 1, 'guardian sidecar call must not enter parent context curve');
    assert.equal(contextSeries.peak_tokens, 10_000);

    const totals = checkSessionTotals({ source: 'codex', claudeDir: tempDir, codexDir: codexHome }, getDb());
    assert.equal(totals.sessions.length, 1);
    assert.equal(totals.sessions[0].ratio, 1);

    const repair = repairCodexImportUsage(getDb(), { codexDir: codexHome, apply: false });
    assert.deepEqual(repair.counter_mismatches, []);
  });

  test('deduplicates guardian reviews with a child rollout regardless of import order and gives ownership to the child session', () => {
    for (const order of ['child-first', 'parent-first'] as const) {
      const db = getDb();
      db.exec('DELETE FROM events; DELETE FROM import_state; DELETE FROM browsing_sessions; DELETE FROM session_trace_summary;');

      const codexHome = path.join(tempDir, `dedup-${order}`);
      const parentId = '01a2be90-db57-7ca0-89fa-1a3155a9cc82';
      const childId = '01a2be90-db77-7640-8008-6a63deac79f6';
      const responseId = `resp_shared_guardian_${order}`;
      const parentPath = path.join(codexHome, 'sessions', '2026', '12', '28', `rollout-2026-12-28T21-48-00-${parentId}.jsonl`);
      const childPath = path.join(codexHome, 'sessions', '2026', '12', '28', `rollout-2026-12-28T21-48-40-${childId}.jsonl`);
      writeJsonl(parentPath, parentRolloutLines(parentId, responseId));
      writeJsonl(childPath, guardianChildRolloutLines(parentId, childId, responseId));

      const first = order === 'child-first' ? childPath : parentPath;
      const second = order === 'child-first' ? parentPath : childPath;

      const stagedCodex = path.join(tempDir, `only-${order}-staged`);
      fs.mkdirSync(path.join(stagedCodex, 'sessions', '2026', '12', '28'), { recursive: true });
      fs.copyFileSync(first, path.join(stagedCodex, 'sessions', '2026', '12', '28', path.basename(first)));
      codexHarnessAdapter.importAll(db, { codexDir: stagedCodex });

      const afterFirst = db.prepare(
        "SELECT session_id FROM events WHERE event_type = 'llm_response' AND model = 'codex-auto-review'",
      ).all() as Array<{ session_id: string }>;
      assert.equal(afterFirst.length, 1);
      assert.equal(afterFirst[0].session_id, order === 'child-first' ? childId : parentId);

      fs.copyFileSync(second, path.join(stagedCodex, 'sessions', '2026', '12', '28', path.basename(second)));
      codexHarnessAdapter.importAll(db, { codexDir: stagedCodex });

      const guardianRows = db.prepare(
        "SELECT session_id, model, tokens_in, cache_read_tokens, tokens_out FROM events WHERE event_type = 'llm_response' AND model = 'codex-auto-review'",
      ).all() as Array<{ session_id: string; model: string; tokens_in: number; cache_read_tokens: number; tokens_out: number }>;
      assert.equal(guardianRows.length, 1, `${order}: guardian review must be counted exactly once`);
      assert.equal(guardianRows[0].session_id, childId, `${order}: child rollout should own the guardian review`);
      assert.equal(guardianRows[0].tokens_in, 18_633);
      assert.equal(guardianRows[0].cache_read_tokens, 5_888);
      assert.equal(guardianRows[0].tokens_out, 195);

      const totals = checkSessionTotals({ source: 'codex', claudeDir: tempDir, codexDir: stagedCodex }, db);
      const bySession = Object.fromEntries(totals.sessions.map(s => [s.session_id, s.ratio]));
      assert.equal(bySession[parentId], 1, `${order}: parent thread total ratio must stay 1`);
      assert.equal(bySession[childId], 1, `${order}: child guardian thread total ratio must stay 1`);
    }
  });

  test('upgrades a v3 child guardian row to the canonical response key without duplicating when parent and child reconcile', async () => {
    const crypto = await import('node:crypto');
    const { codexResponseSourceRef, fileSourceKey } = await import('../src/import/source-ref.js');
    const db = getDb();

    const codexHome = path.join(tempDir, 'upgrade-v3-guardian');
    const parentId = '01a2be90-db57-7ca0-89fa-1a3155a9cc82';
    const childId = '01a2be90-db77-7640-8008-6a63deac79f6';
    const responseId = 'resp_v3_upgrade_1';
    const parentPath = path.join(codexHome, 'sessions', '2026', '12', '28', `rollout-2026-12-28T21-48-00-${parentId}.jsonl`);
    const childPath = path.join(codexHome, 'sessions', '2026', '12', '28', `rollout-2026-12-28T21-48-40-${childId}.jsonl`);
    writeJsonl(parentPath, parentRolloutLines(parentId, responseId));
    writeJsonl(childPath, guardianChildRolloutLines(parentId, childId, responseId));

    const legacyChildEventId = `import-cdx-${crypto.createHash('sha256').update(`codex:${childId}:response:${responseId}`).digest('hex').slice(0, 32)}`;
    db.prepare(`
      INSERT INTO events (event_id, session_id, agent_type, event_type, status, tokens_in, tokens_out, cache_read_tokens, model, source, source_ref, client_timestamp, metadata)
      VALUES (?, ?, 'codex', 'llm_response', 'success', 18633, 195, 5888, 'codex-auto-review', 'import', ?, '2026-12-28T21:48:41.097Z', ?)
    `).run(
      legacyChildEventId,
      childId,
      codexResponseSourceRef(fileSourceKey(childPath), responseId),
      JSON.stringify({ _synthetic: true, _source: 'codex_session_jsonl', _model_source: 'turn_context', _usage_source: 'request', _response_id: responseId, usage_observed: true }),
    );
    db.prepare(`
      INSERT INTO import_state (file_path, file_hash, file_size, file_mtime, source, events_imported, parser_version)
      VALUES (?, 'legacy-hash', 1, '2026-12-28T00:00:00.000Z', 'codex', 1, 3)
    `).run(path.resolve(childPath));

    codexHarnessAdapter.importAll(db, { codexDir: codexHome });

    const guardianRows = db.prepare(
      "SELECT session_id, event_id, tokens_in, cache_read_tokens, tokens_out FROM events WHERE event_type = 'llm_response' AND model = 'codex-auto-review'",
    ).all() as Array<{ session_id: string; event_id: string; tokens_in: number; cache_read_tokens: number; tokens_out: number }>;
    assert.equal(guardianRows.length, 1);
    assert.equal(guardianRows[0].session_id, childId);
    assert.equal(guardianRows[0].tokens_in, 18_633);
    assert.notEqual(guardianRows[0].event_id, legacyChildEventId);
  });

  test('skips copied parent raw_response_completed lines before a thread_spawn subagent boundary', () => {
    const codexHome = path.join(tempDir, 'forked-subagent');
    const subagentId = '01a2be91-0000-7000-8000-000000000001';
    const subagentPath = path.join(codexHome, 'sessions', '2026', '12', '28', `rollout-2026-12-28T21-49-00-${subagentId}.jsonl`);
    writeJsonl(subagentPath, [
      {
        timestamp: '2026-12-28T21:49:00.000Z',
        type: 'session_meta',
        payload: {
          id: subagentId,
          cwd: '/Users/example/Dev/sample',
          originator: 'codex_cli_rs',
          source: { subagent: { thread_spawn: { parent_thread_id: '01a2be90-db57-7ca0-89fa-1a3155a9cc82' } } },
        },
      },
      {
        timestamp: '2026-12-28T21:49:00.001Z',
        type: 'turn_context',
        payload: { turn_id: '01a2be90-dde3-75d1-ae0d-61a44d4796a0', model: 'gpt-6.2-sol' },
      },
      parentRolloutLines('01a2be90-db57-7ca0-89fa-1a3155a9cc82', 'resp_inherited_guardian_1')[3],
      {
        timestamp: '2026-12-28T21:49:01.000Z',
        type: 'turn_context',
        payload: { turn_id: '01a2be91-0001-7000-8000-000000000002', model: 'gpt-6.2-sol' },
      },
    ]);

    const parsed = parseCodexFile(subagentPath, { codexDir: codexHome });
    assert.equal(
      parsed.some(e => (e.metadata as Record<string, unknown>)?._usage_source === 'guardian_review'),
      false,
    );
  });

  test('deduplicates guardian usage when the child rollout falls back to counter accounting', () => {
    for (const order of ['child-first', 'parent-first'] as const) {
      const db = getDb();
      db.exec('DELETE FROM events; DELETE FROM import_state; DELETE FROM browsing_sessions; DELETE FROM session_trace_summary;');

      const parentId = '01a2be90-db57-7ca0-89fa-1a3155a9cc82';
      const childId = '01a2be90-db77-7640-8008-6a63deac79f6';
      const responseId = `resp_counter_fallback_${order}`;
      const stagedCodex = path.join(tempDir, `counter-fallback-${order}`);
      const dayDir = path.join(stagedCodex, 'sessions', '2026', '12', '28');
      const parentPath = path.join(dayDir, `rollout-2026-12-28T21-48-00-${parentId}.jsonl`);
      const childPath = path.join(dayDir, `rollout-2026-12-28T21-48-40-${childId}.jsonl`);

      const childLinesWithUncoveredGrowth = [
        ...guardianChildRolloutLines(parentId, childId, responseId),
        {
          timestamp: '2026-12-28T21:48:45.000Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 30_000, cached_input_tokens: 6_000, output_tokens: 250 },
              last_token_usage: { input_tokens: 5_479, cached_input_tokens: 112, output_tokens: 55 },
              model_context_window: 258_400,
            },
          },
        },
      ];

      if (order === 'child-first') {
        writeJsonl(childPath, childLinesWithUncoveredGrowth);
        codexHarnessAdapter.importAll(db, { codexDir: stagedCodex });
        writeJsonl(parentPath, parentRolloutLines(parentId, responseId));
        codexHarnessAdapter.importAll(db, { codexDir: stagedCodex });
      } else {
        writeJsonl(parentPath, parentRolloutLines(parentId, responseId));
        codexHarnessAdapter.importAll(db, { codexDir: stagedCodex });
        writeJsonl(childPath, childLinesWithUncoveredGrowth);
        codexHarnessAdapter.importAll(db, { codexDir: stagedCodex });
      }

      const guardianRows = db.prepare(
        "SELECT session_id, tokens_in, cache_read_tokens, tokens_out FROM events WHERE event_type = 'llm_response' AND model = 'codex-auto-review' ORDER BY id",
      ).all() as Array<{ session_id: string; tokens_in: number; cache_read_tokens: number; tokens_out: number }>;
      const totalTokens = guardianRows.reduce((sum, r) => sum + r.tokens_in + r.cache_read_tokens + r.tokens_out, 0);
      assert.equal(totalTokens, 30_250, `${order}: must not double-count the 24,716 tokens from R1`);
      assert.ok(guardianRows.every(r => r.session_id === childId), `${order}: child rollout should own all guardian rows`);
    }
  });
});
