import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, describe } from 'node:test';
import type Database from 'better-sqlite3';
import type { importBenchmarkResults as ImportBenchmarkResults } from '../src/import/benchmark.js';
import type { insertEvent as InsertEvent } from '../src/db/queries.js';
import type { listMonitorEvents as ListMonitorEvents } from '../src/db/v2-queries.js';
import type { runDataMigrations as RunDataMigrations } from '../src/db/schema.js';

let tempDir = '';
let closeDb: (() => void) | null = null;
let importBenchmarkResults: typeof ImportBenchmarkResults;
let listMonitorEvents: typeof ListMonitorEvents;
let insertEvent: typeof InsertEvent;
let runDataMigrations: typeof RunDataMigrations;
let getDb: () => Database.Database;

function writeResults(rows: object[]): string {
  const file = path.join(tempDir, `results-${Math.random().toString(36).slice(2)}.jsonl`);
  fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  return file;
}

// WHY: Use a named directory so the legacy study fallback resolves deterministically.
function writeResultsInDir(dirName: string, rows: object[]): string {
  const dir = path.join(tempDir, dirName);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'results.jsonl');
  fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  return file;
}

function benchRow(runId: string): { event_id: string; study_id: string | null; study: string | null; metadata: string } {
  const rows = getDb()
    .prepare("SELECT event_id, study_id, study, metadata FROM events WHERE source = 'benchmark'")
    .all() as Array<{ event_id: string; study_id: string | null; study: string | null; metadata: string }>;
  const hit = rows.find(r => r.event_id.endsWith(`::${runId}`));
  if (!hit) throw new Error(`no benchmark row for run_id ${runId}`);
  return hit;
}

function studyCols(runId: string): { study_id: string | null; study: string | null } {
  const { study_id, study } = benchRow(runId);
  return { study_id, study };
}

function meta(runId: string): Record<string, unknown> {
  return JSON.parse(benchRow(runId).metadata) as Record<string, unknown>;
}

const minimaxRow = {
  run_id: 'codex:task-a:minimax-m3:trial1',
  harness: 'codex',
  model: 'minimax-m3',
  task: 'task-a',
  trial: 1,
  ts_iso: '2026-08-29T14:18:20',
  success: true,
  completed: true,
  wall_time_s: 12.5,
  turns: 3,
  tokens_input_uncached: 1_000_000,
  tokens_output: 1_000_000,
  tokens_cache_read: 0,
  tokens_cache_write: 0,
  tokens_reasoning: 200,
  token_basis: 'vendor_split',
  cost_usd: null,
};

const codexRow = {
  run_id: 'codex:task-a:gpt-5.6-terra-xhigh:trial1',
  harness: 'codex',
  model: 'gpt-5.6-terra-xhigh',
  task: 'task-a',
  trial: 1,
  ts_iso: '2026-08-29T14:20:00',
  success: true,
  tokens_input_uncached: 100_000,
  tokens_output: 1_000,
};

before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-bench-import-'));
  process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'test.db');

  const { initSchema } = await import('../src/db/schema.js');
  const dbModule = await import('../src/db/connection.js');
  closeDb = dbModule.closeDb;
  getDb = dbModule.getDb;
  initSchema();
  assert.equal(dbModule.getDb().name, path.join(tempDir, 'test.db'));

  ({ importBenchmarkResults } = await import('../src/import/benchmark.js'));
  ({ insertEvent } = await import('../src/db/queries.js'));
  ({ listMonitorEvents } = await import('../src/db/v2-queries.js'));
  ({ runDataMigrations } = await import('../src/db/schema.js'));
});

after(() => {
  closeDb?.();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('importBenchmarkResults', () => {
  test('imports rows as segregated benchmark events with derived cost', () => {
    const file = writeResults([minimaxRow, codexRow]);
    const result = importBenchmarkResults(file);

    assert.equal(result.rowsRead, 2);
    assert.equal(result.eventsImported, 2);
    assert.equal(result.duplicates, 0);
    assert.deepEqual(result.unpricedModels, []);

    const events = listMonitorEvents({ source: 'benchmark' }).events;
    assert.equal(events.length, 2);

    const minimax = events.find(e => e.model === 'minimax-m3');
    assert.ok(minimax);
    assert.equal(minimax.source, 'benchmark');
    assert.ok(minimax.session_id.endsWith('::codex:task-a:minimax-m3:trial1'));
    assert.equal(JSON.parse(minimax.metadata as string).run_id, 'codex:task-a:minimax-m3:trial1');
    assert.ok(Math.abs((minimax.cost_usd ?? 0) - 1.5) < 1e-9, `got ${minimax.cost_usd}`);
    assert.equal((minimax as { cost_source?: string }).cost_source, 'estimated');

    const codex = events.find(e => e.model === 'gpt-5.6-terra-xhigh');
    assert.ok(codex);
    assert.ok((codex.cost_usd ?? 0) > 0, 'effort-suffixed codex model should be priced');
  });

  test('is idempotent — re-importing the same file inserts nothing', () => {
    const file = writeResults([minimaxRow]);
    importBenchmarkResults(file);
    const second = importBenchmarkResults(file);
    assert.equal(second.eventsImported, 0);
    assert.equal(second.duplicates, 1);
  });

  test('reports unpriced models loudly and skips malformed rows', () => {
    const file = writeResults([
      { run_id: 'codex:task-b:mystery-model:trial1', harness: 'codex', model: 'mystery-model', tokens_input_uncached: 500, tokens_output: 100 },
      { run_id: 'no-model', harness: 'codex' },
    ]);
    const result = importBenchmarkResults(file);
    assert.equal(result.skipped, 1);
    assert.deepEqual(result.unpricedModels, ['mystery-model']);
  });

  test('dry-run counts without writing', () => {
    const file = writeResults([{ ...minimaxRow, run_id: 'codex:task-c:minimax-m3:trial1' }]);
    const before = listMonitorEvents({ source: 'benchmark' }).events.length;
    const result = importBenchmarkResults(file, { dryRun: true });
    assert.equal(result.eventsImported, 1);
    assert.equal(listMonitorEvents({ source: 'benchmark' }).events.length, before);
  });

  test('does not project codex benchmark cells into the live session browser', () => {
    const runId = 'codex:task-live:minimax-m3:trial1';
    const file = writeResults([{ ...minimaxRow, run_id: runId }]);
    importBenchmarkResults(file);

    const browsing = getDb()
      .prepare('SELECT COUNT(*) AS n FROM browsing_sessions WHERE id = ?')
      .get(runId) as { n: number };
    assert.equal(browsing.n, 0, 'codex benchmark row must not create a browsing_sessions projection');
  });

  test('re-import backfills a benchmark cost that was null at first import', () => {
    const runId = 'codex:task-backfill:mystery-model:trial1';
    const first = writeResults([
      { run_id: runId, harness: 'codex', model: 'mystery-model', tokens_input_uncached: 500, tokens_output: 100, cost_usd: null },
    ]);
    importBenchmarkResults(first);
    const stored = listMonitorEvents({ source: 'benchmark' }).events.find(e => e.session_id.endsWith(`::${runId}`));
    assert.ok(stored);
    assert.equal(stored.cost_usd, null, 'cost is null while the model is unpriced');

    const second = writeResults([
      { run_id: runId, harness: 'codex', model: 'mystery-model', tokens_input_uncached: 500, tokens_output: 100, cost_usd: 0.42 },
    ]);
    const result = importBenchmarkResults(second);
    assert.equal(result.duplicates, 1, 'the run_id already exists');
    assert.equal(result.costsBackfilled, 1, 'the previously-null cost is backfilled');

    const refreshed = listMonitorEvents({ source: 'benchmark' }).events.find(e => e.session_id.endsWith(`::${runId}`));
    assert.ok(Math.abs((refreshed?.cost_usd ?? 0) - 0.42) < 1e-9, `expected backfilled 0.42, got ${refreshed?.cost_usd}`);
    assert.equal((refreshed as { cost_source?: string }).cost_source, 'reported', 'a captured cost is the provider bill');
  });

  test('reads study + model identity straight from openbench row fields', () => {
    const runId = 'codex:task-id:gpt-5.6-terra-xhigh:trial1';
    const file = writeResults([{
      run_id: runId, harness: 'codex', model: 'gpt-5.6-terra-xhigh',
      task: 'task-id', trial: 1, tokens_input_uncached: 1000, tokens_output: 100,
      canonical_model: 'gpt-5.6-terra', reasoning_effort: 'xhigh', is_open_model: false,
      study: 'my-suite-2026-09-03', study_sha256: 'sha-abc123', suite: 'my-suite',
    }]);
    importBenchmarkResults(file);

    const cols = studyCols(runId);
    assert.equal(cols.study_id, 'sha-abc123', 'study_id = openbench study_sha256 (grouping key)');
    assert.equal(cols.study, 'my-suite-2026-09-03', 'study slug is the display label');

    const m = meta(runId);
    assert.equal(m.canonical_model, 'gpt-5.6-terra');
    assert.equal(m.reasoning_effort, 'xhigh');
    assert.equal(m.is_open_model, false);
    assert.equal(m.suite, 'my-suite');
  });

  test('Harbor suite provenance separates reruns in one directory and survives relocation', () => {
    const runId = 'codex:harbor-rerun:gpt-6-sol-high:trial1';
    const row = (hash: string) => ({
      ...codexRow, run_id: runId, model: 'gpt-6-sol-high',
      study: null, study_sha256: null, suite: null,
      canonical_model: null, reasoning_effort: null,
      candidate_provenance: {
        kind: 'harbor_job', suite_manifest_sha256: hash,
        suite_manifest: { schema_version: 1, suite: { id: 'repair-screen', title: 'Repair screen' } },
      },
    });
    for (const hash of ['a'.repeat(64), 'b'.repeat(64)]) {
      const file = writeResultsInDir('suite-runs', [row(hash)]);
      assert.equal(importBenchmarkResults(file).eventsImported, 1);
      const relocated = writeResultsInDir('downloaded-suite-runs', [row(hash)]);
      assert.equal(importBenchmarkResults(relocated).duplicates, 1);
      const stored = getDb().prepare('SELECT study_id, study, metadata FROM events WHERE event_id = ?')
        .get(`${hash}::${runId}`) as { study_id: string; study: string; metadata: string };
      assert.ok(stored);
      assert.equal(stored.study_id, hash);
      assert.equal(stored.study, 'repair-screen');
      const metadata = JSON.parse(stored.metadata);
      assert.equal(metadata.suite, 'repair-screen');
      assert.equal(metadata.canonical_model, 'gpt-6-sol');
      assert.equal(metadata.reasoning_effort, 'high');
    }
  });

  test('explicit row identity and manual override retain precedence over Harbor provenance', () => {
    const runId = 'codex:harbor-override:gpt-6-sol-high:trial1';
    const file = writeResults([{
      ...codexRow, run_id: runId,
      study: 'explicit-study', study_sha256: 'explicit-hash', suite: 'explicit-suite',
      candidate_provenance: {
        kind: 'harbor_job', suite_manifest_sha256: 'c'.repeat(64),
        suite_manifest: { suite: { id: 'harbor-suite' } },
      },
    }]);
    importBenchmarkResults(file);
    assert.deepEqual(studyCols(runId), { study_id: 'explicit-hash', study: 'explicit-study' });
    assert.equal(meta(runId).suite, 'explicit-suite');
    assert.equal(importBenchmarkResults(file, { study: 'manual-study' }).eventsImported, 1);
    assert.ok(getDb().prepare('SELECT 1 FROM events WHERE event_id = ?').get(`manual-study::${runId}`));
  });

  test('re-importing a Harbor file replaces the row the legacy importer keyed by directory', () => {
    const runId = 'codex:harbor-legacy:gpt-6-sol-high:trial1';
    const otherRunId = 'codex:harbor-legacy-other:gpt-6-sol-high:trial1';
    const hash = 'e'.repeat(64);
    const bare = (id: string) => ({
      ...codexRow, run_id: id, model: 'gpt-6-sol-high', study: null, study_sha256: null, suite: null,
    });
    writeResultsInDir('suite-runs', [bare(runId), bare(otherRunId)]);
    importBenchmarkResults(path.join(tempDir, 'suite-runs', 'results.jsonl'));
    const legacyId = `suite-runs::${runId}`;
    assert.ok(getDb().prepare('SELECT 1 FROM events WHERE event_id = ?').get(legacyId));

    const harborRow = {
      ...bare(runId),
      candidate_provenance: {
        kind: 'harbor_job', suite_manifest_sha256: hash,
        suite_manifest: { suite: { id: 'legacy-screen' } },
      },
    };
    const file = writeResultsInDir('suite-runs', [harborRow]);
    importBenchmarkResults(file, { study: 'manual-legacy' });
    assert.ok(getDb().prepare('SELECT 1 FROM events WHERE event_id = ?').get(legacyId));

    const result = importBenchmarkResults(file);
    assert.equal(result.eventsImported, 1);
    assert.equal(result.legacyRowsReplaced, 1);
    assert.equal(getDb().prepare('SELECT 1 FROM events WHERE event_id = ?').get(legacyId), undefined);
    assert.equal(getDb().prepare('SELECT 1 FROM sessions WHERE id = ?').get(legacyId), undefined);
    assert.ok(getDb().prepare('SELECT 1 FROM events WHERE event_id = ?').get(`${hash}::${runId}`));
    assert.ok(getDb().prepare('SELECT 1 FROM events WHERE event_id = ?').get(`suite-runs::${otherRunId}`));

    const again = importBenchmarkResults(file);
    assert.equal(again.duplicates, 1);
    assert.equal(again.legacyRowsReplaced, 0);
  });

  test('malformed Harbor identity cannot silently fall back to the shared directory name', () => {
    const invalid = [
      {},
      { suite_manifest_sha256: 'not-a-hash', suite_manifest: { suite: { id: 'bad' } } },
      { suite_manifest_sha256: 'd'.repeat(64), suite_manifest: { suite: [] } },
    ];
    for (const [index, provenance] of invalid.entries()) {
      const file = writeResultsInDir('suite-runs', [{
        ...codexRow, run_id: `invalid-harbor-${index}`,
        candidate_provenance: { kind: 'harbor_job', ...provenance },
      }]);
      for (const dryRun of [true, false]) {
        const result = importBenchmarkResults(file, { dryRun });
        assert.equal(result.skipped, 1);
        assert.equal(result.eventsImported, 0);
      }
    }
  });

  test('captures openbench usage-evidence grade and ranking-eligibility verbatim', () => {
    const runId = 'codex:task-ue:gpt-5.6-terra:trial1';
    const file = writeResults([{
      run_id: runId, harness: 'codex', model: 'gpt-5.6-terra',
      task: 'task-ue', trial: 1, tokens_input_uncached: 1000, tokens_output: 100,
      study: 'ue-suite', study_sha256: 'sha-ue', suite: 'ue-suite',
      usage_evidence_grade: 'proxy_measured',
      usage_ranking_eligible: false,
      usage_ranking_exclusion_reason: 'usage_unavailable',
    }]);
    importBenchmarkResults(file);

    const m = meta(runId);
    assert.equal(m.usage_evidence_grade, 'proxy_measured');
    assert.equal(m.usage_ranking_eligible, false, 'ranking-eligibility mirrored, not re-derived');
    assert.equal(m.usage_ranking_exclusion_reason, 'usage_unavailable');
  });

  test('re-import backfills ranking-eligibility onto a cell imported before the fields existed', () => {
    const runId = 'codex:task-bf:minimax-m3:trial1';
    const base = { run_id: runId, harness: 'codex', model: 'minimax-m3', task: 'task-bf', trial: 1, tokens_input_uncached: 10, tokens_output: 5, study: 'bf-suite', study_sha256: 'sha-bf' };
    importBenchmarkResults(writeResults([base]));
    assert.equal(meta(runId).usage_ranking_eligible, null);

    const second = importBenchmarkResults(writeResults([{ ...base, usage_ranking_eligible: false, usage_ranking_exclusion_reason: 'usage_unavailable' }]));
    assert.equal(second.duplicates, 1, 'same study+run → duplicate');

    const m = meta(runId);
    assert.equal(m.usage_ranking_eligible, false, 'verdict backfilled onto the pre-upgrade row');
    assert.equal(m.usage_ranking_exclusion_reason, 'usage_unavailable');
  });

  test('ranking-eligibility fields default to null when openbench omits them', () => {
    const runId = 'codex:task-noue:minimax-m3:trial1';
    const file = writeResults([{
      run_id: runId, harness: 'codex', model: 'minimax-m3',
      task: 'task-noue', trial: 1, tokens_input_uncached: 10, tokens_output: 5,
      study: 'noue-suite', study_sha256: 'sha-noue',
    }]);
    importBenchmarkResults(file);

    const m = meta(runId);
    assert.equal(m.usage_ranking_eligible, null);
    assert.equal(m.usage_ranking_exclusion_reason, null);
  });

  test('legacy fallback: no openbench identity fields → derive from parent dir + strip suffix', () => {
    const runId = 'codex:legacy:minimax-m3:trial1';
    const file = writeResultsInDir('legacy-study-2026-09-03', [{
      run_id: runId, harness: 'codex', model: 'gpt-5.6-terra-xhigh',
      task: 'legacy', trial: 1, tokens_input_uncached: 1000, tokens_output: 100,
    }]);
    importBenchmarkResults(file);

    const cols = studyCols(runId);
    assert.equal(cols.study_id, 'legacy-study-2026-09-03', 'legacy study_id falls back to parent dir');
    assert.equal(cols.study, 'legacy-study-2026-09-03', 'legacy slug falls back to parent dir');

    const m = meta(runId);
    assert.equal(m.canonical_model, 'gpt-5.6-terra', 'effort suffix stripped as legacy fallback');
    assert.equal(m.reasoning_effort, 'xhigh', 'recognized suffix recovered');
  });

  test('bare/relative path resolves to its real containing directory, not "." or ".."', () => {
    const runId = 'codex:bare:minimax-m3:trial1';
    const prevCwd = process.cwd();
    try {
      process.chdir(tempDir);
      fs.writeFileSync('bare.jsonl', JSON.stringify({ run_id: runId, harness: 'codex', model: 'minimax-m3', task: 'bare', trial: 1, tokens_input_uncached: 10, tokens_output: 5 }) + '\n');
      // WHY: A relative filename with no named parent must use the resolved directory so independent
      // files do not share a study key.
      importBenchmarkResults('bare.jsonl');
    } finally {
      process.chdir(prevCwd);
    }
    assert.equal(studyCols(runId).study_id, path.basename(tempDir), 'resolves to the containing dir name');
  });

  test('data migration deletes pre-namespacing benchmark rows (study_id NULL) so re-import cannot double-count', () => {
    const db = getDb();
    // WHY: Legacy events used bare run IDs. Leaving them beside namespaced replacements would
    // double-count usage.
    insertEvent({
      event_id: 'legacy:run:1', session_id: 'legacy:run:1', agent_type: 'codex',
      event_type: 'llm_response', status: 'success', model: 'minimax-m3',
      tokens_in: 10, tokens_out: 5, cost_usd: 0.01, source: 'benchmark', metadata: null,
    });
    insertEvent({
      event_id: 'sha-keep::run:1', session_id: 'sha-keep::run:1', agent_type: 'codex',
      event_type: 'llm_response', status: 'success', model: 'minimax-m3',
      tokens_in: 10, tokens_out: 5, cost_usd: 0.01, source: 'benchmark',
      study_id: 'sha-keep', study: 'keep', metadata: null,
    });
    const nullRows = (): number =>
      (db.prepare("SELECT COUNT(*) AS n FROM events WHERE source = 'benchmark' AND study_id IS NULL").get() as { n: number }).n;
    const sessionRows = (id: string): number =>
      (db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE id = ?').get(id) as { n: number }).n;
    assert.equal(nullRows(), 1, 'legacy NULL-study benchmark row present before migration');
    assert.equal(sessionRows('legacy:run:1'), 1, 'legacy benchmark session present before migration');

    db.pragma('user_version = 4');
    runDataMigrations(db);

    assert.equal(nullRows(), 0, 'legacy NULL-study benchmark row deleted');
    // WHY: Deleting events can leave their session summaries behind, which would still inflate the
    // session tally.
    assert.equal(sessionRows('legacy:run:1'), 0, 'orphaned legacy benchmark session deleted');
    const kept = (db.prepare("SELECT COUNT(*) AS n FROM events WHERE event_id = 'sha-keep::run:1'").get() as { n: number }).n;
    assert.equal(kept, 1, 'namespaced row preserved');
    assert.equal(sessionRows('sha-keep::run:1'), 1, 'a session that still has events is preserved');
  });

  test('two runs of one suite with the same run_id are two studies (event_id namespaced)', () => {
    // WHY: OpenBench reruns reuse run IDs. Use the study identity too so separate studies retain
    // their own events.
    const runId = 'codex:t:glm-5.3-flash:trial1';
    const base = { run_id: runId, harness: 'codex', model: 'glm-5.3-flash', task: 't', trial: 1, tokens_input_uncached: 10, tokens_output: 5, study: 'dup-suite-2026-09-03', suite: 'dup-suite' };
    const a = importBenchmarkResults(writeResults([{ ...base, study_sha256: 'sha-runA' }]));
    const b = importBenchmarkResults(writeResults([{ ...base, study_sha256: 'sha-runB' }]));

    assert.equal(a.eventsImported, 1);
    assert.equal(b.eventsImported, 1, 'same run_id in a different study is not a duplicate');
    assert.equal(b.duplicates, 0);

    const byId = (eid: string) => getDb().prepare('SELECT study_id FROM events WHERE event_id = ?').get(eid) as { study_id: string } | undefined;
    assert.equal(byId(`sha-runA::${runId}`)?.study_id, 'sha-runA');
    assert.equal(byId(`sha-runB::${runId}`)?.study_id, 'sha-runB');
    const distinct = getDb().prepare(
      "SELECT COUNT(DISTINCT study_id) AS n FROM events WHERE study = 'dup-suite-2026-09-03'"
    ).get() as { n: number };
    assert.equal(distinct.n, 2, 'same slug, two grouping keys, both cells kept');
  });

  test('re-importing the same study is idempotent', () => {
    const row = { run_id: 'codex:idem:minimax-m3:trial1', harness: 'codex', model: 'minimax-m3', task: 'idem', trial: 1, tokens_input_uncached: 10, tokens_output: 5, study: 'idem-suite', study_sha256: 'sha-idem', suite: 'idem-suite' };
    assert.equal(importBenchmarkResults(writeResults([row])).eventsImported, 1);
    const second = importBenchmarkResults(writeResults([row]));
    assert.equal(second.eventsImported, 0);
    assert.equal(second.duplicates, 1, 'same study + run_id → duplicate');
  });

  test('skips non-object JSON rows instead of aborting the whole import', () => {
    const goodRow = { ...minimaxRow, run_id: 'codex:task-good:minimax-m3:trial1' };
    const file = path.join(tempDir, 'nonobject.jsonl');
    fs.writeFileSync(file, ['null', '[1,2,3]', '42', JSON.stringify(goodRow)].join('\n') + '\n');
    const result = importBenchmarkResults(file);
    assert.equal(result.rowsRead, 4);
    assert.equal(result.skipped, 3, 'the three non-object rows are skipped');
    assert.equal(result.eventsImported, 1, 'the valid row still imports');
  });

  test('prices effort-suffixed Gemini 4 benchmark rows against the canonical rate card', () => {
    const file = writeResults([
      {
        run_id: 'openbench:task-g4:gemini-4-neon-high:trial1',
        harness: 'antigravity',
        model: 'gemini-4-neon-high',
        task: 'task-g4',
        trial: 1,
        ts_iso: '2026-11-24T12:00:00Z',
        tokens_input_uncached: 1_000_000,
        tokens_output: 100_000,
        tokens_cache_read: 200_000,
      },
      {
        run_id: 'openbench:task-g4:gemini-4-neon-xhigh:trial1',
        harness: 'antigravity',
        model: 'gemini-4-neon-xhigh',
        task: 'task-g4',
        trial: 1,
        ts_iso: '2026-11-24T12:00:00Z',
        tokens_input_uncached: 1_000_000,
        tokens_output: 100_000,
        tokens_cache_read: 200_000,
      },
      {
        run_id: 'openbench:task-g4:gemini-4-hydrogen-tiered-xhigh:trial1',
        harness: 'antigravity',
        model: 'gemini-4-hydrogen-tiered-xhigh',
        task: 'task-g4',
        trial: 1,
        ts_iso: '2026-11-24T12:00:00Z',
        tokens_input_uncached: 1_000_000,
        tokens_output: 100_000,
        tokens_cache_read: 200_000,
      },
    ]);
    const result = importBenchmarkResults(file);
    assert.equal(result.eventsImported, 3);
    assert.deepEqual(result.unpricedModels, []);

    const byRun = (id: string) => getDb().prepare('SELECT cost_usd, cost_source FROM events WHERE event_id LIKE ?').get(`%::${id}`) as { cost_usd: number | null; cost_source: string | null };
    const neonExpected = 3 + 1.5 + 0.03;
    const hydrogenExpected = 1.5 + 0.75 + 0.015;
    assert.ok(Math.abs((byRun('openbench:task-g4:gemini-4-neon-high:trial1').cost_usd ?? 0) - neonExpected) < 1e-9);
    assert.ok(Math.abs((byRun('openbench:task-g4:gemini-4-neon-xhigh:trial1').cost_usd ?? 0) - neonExpected) < 1e-9);
    assert.ok(Math.abs((byRun('openbench:task-g4:gemini-4-hydrogen-tiered-xhigh:trial1').cost_usd ?? 0) - hydrogenExpected) < 1e-9);
  });
});
