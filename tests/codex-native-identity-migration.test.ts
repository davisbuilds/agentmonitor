import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import Database from 'better-sqlite3';
import type { migrateCodexRolloutIdentity as migrateCodexRolloutIdentityFn } from '../src/db/migrations/codex-native-identity.js';
import type { normalizeIngestEvent as normalizeIngestEventFn } from '../src/contracts/event-contract.js';
import type { parseCodexFile as parseCodexFileFn } from '../src/import/codex.js';
import type { parseOtelLogs as parseOtelLogsFn } from '../src/otel/parser.js';
import type {
  extractCanonicalCodexSessionId as extractCanonicalCodexSessionIdFn,
  extractCodexRolloutUuid as extractCodexRolloutUuidFn,
} from '../src/util/codex-session-id.js';
import type { syncCodexSessionFileDetailed as syncCodexSessionFileDetailedFn } from '../src/watcher/index.js';
import type { codexHarnessAdapter as codexHarnessAdapterVal } from '../src/harnesses/codex.js';
import type {
  ensureSessionTraceSummaryBackfill as ensureSessionTraceSummaryBackfillFn,
  sessionTraceId as sessionTraceIdFn,
} from '../src/trace-quality/summary.js';
import type {
  getSessionChildren as getSessionChildrenFn,
  searchMessages as searchMessagesFn,
} from '../src/db/v2-queries.js';
import { DATA_SCHEMA_VERSION } from '../src/db/schema-version.js';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amon-codex-v33-'));
const dbPath = path.join(tempDir, 'test.db');
process.env.AGENTMONITOR_DB_PATH = dbPath;

let db: Database.Database;
let closeDb: () => void;
let initSchema: (target?: Database.Database) => void;
let migrateCodexRolloutIdentity: typeof migrateCodexRolloutIdentityFn;
let extractCodexRolloutUuid: typeof extractCodexRolloutUuidFn;
let extractCanonicalCodexSessionId: typeof extractCanonicalCodexSessionIdFn;
let syncCodexSessionFileDetailed: typeof syncCodexSessionFileDetailedFn;
let codexHarnessAdapter: typeof codexHarnessAdapterVal;
let sessionTraceId: typeof sessionTraceIdFn;
let ensureSessionTraceSummaryBackfill: typeof ensureSessionTraceSummaryBackfillFn;
let getSessionChildren: typeof getSessionChildrenFn;
let searchMessages: typeof searchMessagesFn;
let normalizeIngestEvent: typeof normalizeIngestEventFn;
let parseCodexFile: typeof parseCodexFileFn;
let parseOtelLogs: typeof parseOtelLogsFn;
let server: Server;
let baseUrl: string;

before(async () => {
  const conn = await import('../src/db/connection.js');
  closeDb = conn.closeDb;
  const schema = await import('../src/db/schema.js');
  initSchema = schema.initSchema;
  ({ migrateCodexRolloutIdentity } = await import('../src/db/migrations/codex-native-identity.js'));
  ({ extractCodexRolloutUuid, extractCanonicalCodexSessionId } = await import('../src/util/codex-session-id.js'));
  ({ syncCodexSessionFileDetailed } = await import('../src/watcher/index.js'));
  ({ codexHarnessAdapter } = await import('../src/harnesses/codex.js'));
  ({ sessionTraceId, ensureSessionTraceSummaryBackfill } = await import('../src/trace-quality/summary.js'));
  ({ getSessionChildren, searchMessages } = await import('../src/db/v2-queries.js'));
  ({ normalizeIngestEvent } = await import('../src/contracts/event-contract.js'));
  ({ parseCodexFile } = await import('../src/import/codex.js'));
  ({ parseOtelLogs } = await import('../src/otel/parser.js'));
  const { createApp } = await import('../src/app.js');
  initSchema();
  db = conn.getDb();
  assert.equal(fs.realpathSync(db.name), fs.realpathSync(dbPath));
  server = createApp().listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  if (server) {
    server.close();
    await once(server, 'close');
  }
  closeDb?.();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function clearAllTables(): void {
  assert.equal(fs.realpathSync(db.name), fs.realpathSync(dbPath));
  for (const table of [
    'session_catalog_observation_entries',
    'session_context_observations',
    'session_expected_skill_realizations',
    'skill_expected_realizations',
    'pinned_messages',
    'tool_calls',
    'messages',
    'session_items',
    'session_turns',
    'trace_quality_export_state',
    'session_trace_summary',
    'browsing_sessions',
    'events',
    'sessions',
    'watched_files',
    'retired_session_aliases',
  ]) {
    db.prepare(`DELETE FROM ${table}`).run();
  }
}

test('extractCodexRolloutUuid and extractCanonicalCodexSessionId extract the first UUID and lowercase it', () => {
  const nativeUuid = '019c0000-0000-7000-8000-0000000000aa';
  const physicalUuid = '019c0000-0000-7000-8000-0000000000bb';
  assert.equal(
    extractCodexRolloutUuid(`rollout-2026-03-01T10-20-30-${nativeUuid.toUpperCase()}`),
    nativeUuid,
  );
  assert.equal(
    extractCodexRolloutUuid(`rollout-2026-03-01T10-20-30-${nativeUuid}_${physicalUuid}`),
    nativeUuid,
  );
  assert.equal(extractCodexRolloutUuid('rollout-invalid-no-uuid'), null);
  assert.equal(extractCodexRolloutUuid(`rollout-abcd-ef-ghTij-kl-mn-${nativeUuid}`), null);
  assert.equal(
    extractCanonicalCodexSessionId(`rollout-2026-03-01T10-20-30-${nativeUuid}_${physicalUuid}`),
    nativeUuid,
  );
  assert.equal(extractCanonicalCodexSessionId('rollout-no-uuid-AtAll'), 'rollout-no-uuid-AtAll');
  assert.equal(
    codexHarnessAdapter.sessionIdFromFilePath(`/synthetic/rollout-2026-03-01T10-20-30-${nativeUuid}_${physicalUuid}.jsonl.zst`),
    nativeUuid,
  );
  assert.equal(
    codexHarnessAdapter.sessionIdFromFilePath('/synthetic/rollout-no-uuid-Case.jsonl'),
    'rollout-no-uuid-Case',
  );
});

test('multi-rollout deduplication picks deterministic winner, remaps pins, and preserves earliest started_at', () => {
  clearAllTables();
  const targetUuid = '019c0000-0000-7000-8000-000000000101';
  const physicalUuid = '019c0000-0000-7000-8000-000000000102';
  const winnerRollout = `rollout-2026-03-01T11-00-00-${targetUuid}`;
  const replacementRollout = `rollout-2026-03-01T10-00-00-${targetUuid}_${physicalUuid}`;
  const malformedRollout = 'rollout-2026-03-01T12-00-00-not-a-uuid';

  db.prepare(`
    INSERT INTO browsing_sessions (
      id, agent, integration_mode, fidelity, project, started_at, ended_at, last_item_at,
      message_count, user_message_count, file_path
    ) VALUES (?, 'codex', 'codex-jsonl', 'summary', 'demo', ?, ?, ?, ?, ?, ?)
  `).run(winnerRollout, '2026-03-01T11:00:00Z', '2026-03-01T12:00:00Z', '2026-03-01T12:00:00Z', 4, 2, '/synthetic/winner.jsonl');
  db.prepare(`
    INSERT INTO browsing_sessions (
      id, agent, integration_mode, fidelity, project, started_at, ended_at, last_item_at,
      message_count, user_message_count, file_path
    ) VALUES (?, 'codex', 'codex-jsonl', 'summary', 'demo', ?, ?, ?, ?, ?, ?)
  `).run(replacementRollout, '2026-03-01T09:00:00Z', '2026-03-01T10:30:00Z', '2026-03-01T10:30:00Z', 2, 1, '/synthetic/loser.jsonl');
  db.prepare(`
    INSERT INTO browsing_sessions (id, agent, integration_mode, fidelity, project, started_at, message_count)
    VALUES (?, 'codex', 'codex-jsonl', 'summary', 'demo', '2026-03-01T12:00:00Z', 1)
  `).run(malformedRollout);

  const wMsg0 = Number(db.prepare(`
    INSERT INTO messages (session_id, ordinal, role, content, timestamp)
    VALUES (?, 0, 'user', '[{"type":"text","text":"winner unique token alpha"}]', '2026-03-01T11:00:00Z')
  `).run(winnerRollout).lastInsertRowid);
  const wMsg1 = Number(db.prepare(`
    INSERT INTO messages (session_id, ordinal, role, content, timestamp)
    VALUES (?, 1, 'assistant', '[{"type":"text","text":"winner reply"}]', '2026-03-01T11:01:00Z')
  `).run(winnerRollout).lastInsertRowid);
  const lMsg0 = Number(db.prepare(`
    INSERT INTO messages (session_id, ordinal, role, content, timestamp)
    VALUES (?, 0, 'user', '[{"type":"text","text":"loser obsolete token omega"}]', '2026-03-01T09:00:00Z')
  `).run(replacementRollout).lastInsertRowid);

  db.prepare('INSERT INTO pinned_messages (session_id, message_id, message_ordinal) VALUES (?, ?, 0)')
    .run(replacementRollout, lMsg0);
  db.prepare('INSERT INTO pinned_messages (session_id, message_id, message_ordinal) VALUES (?, ?, 5)')
    .run(replacementRollout, lMsg0);
  db.prepare('INSERT INTO pinned_messages (session_id, message_id, message_ordinal) VALUES (?, ?, 1)')
    .run(winnerRollout, wMsg1);

  db.prepare(`
    INSERT INTO skill_expected_realizations (id, harness, profile_identity, canonical_revision, valid_from, payload_json, content_hash)
    VALUES ('real-1', 'codex', 'default', 'rev-1', '2026-03-01', '{}', 'hash-1')
  `).run();
  db.prepare('INSERT INTO session_expected_skill_realizations (session_id, realization_id) VALUES (?, ?)')
    .run(replacementRollout, 'real-1');

  const stats = migrateCodexRolloutIdentity(db);
  assert.equal(stats.duplicateRolloutsRemoved, 1);
  assert.equal(stats.rolloutsRenamed, 1);
  assert.equal(stats.rolloutsSkipped, 1);

  const migrated = db.prepare('SELECT id, started_at, message_count, file_path FROM browsing_sessions WHERE id = ?')
    .get(targetUuid) as { id: string; started_at: string; message_count: number; file_path: string } | undefined;
  assert.deepEqual(migrated, {
    id: targetUuid,
    started_at: '2026-03-01T09:00:00Z',
    message_count: 4,
    file_path: '/synthetic/winner.jsonl',
  });
  assert.ok(db.prepare('SELECT id FROM browsing_sessions WHERE id = ?').get(malformedRollout));
  assert.equal(db.prepare('SELECT id FROM browsing_sessions WHERE id = ?').get(winnerRollout), undefined);
  assert.equal(db.prepare('SELECT id FROM browsing_sessions WHERE id = ?').get(replacementRollout), undefined);

  const pins = db.prepare('SELECT session_id, message_id, message_ordinal FROM pinned_messages ORDER BY message_ordinal')
    .all() as Array<{ session_id: string; message_id: number | null; message_ordinal: number }>;
  assert.deepEqual(pins, [
    { session_id: targetUuid, message_id: wMsg0, message_ordinal: 0 },
    { session_id: targetUuid, message_id: wMsg1, message_ordinal: 1 },
    { session_id: targetUuid, message_id: null, message_ordinal: 5 },
  ]);

  const realization = db.prepare('SELECT session_id, realization_id FROM session_expected_skill_realizations WHERE session_id = ?')
    .get(targetUuid);
  assert.deepEqual(realization, { session_id: targetUuid, realization_id: 'real-1' });

  db.exec("INSERT INTO messages_fts(messages_fts) VALUES('integrity-check')");
  assert.equal(searchMessages({ q: 'alpha' }).total, 1);
  assert.equal(searchMessages({ q: 'omega' }).total, 0);
});

test('twin merge preserves all child tables, widens timestamps, drops summary turns/items, passes FTS check, and invalidates summary', () => {
  clearAllTables();
  const uuid = '019c0000-0000-7000-8000-000000000201';
  const rollout = `rollout-2026-03-02T10-00-00-${uuid}`;
  const childUuid = '019c0000-0000-7000-8000-000000000202';
  const childRollout = `rollout-2026-03-02T10-05-00-${childUuid}`;

  db.prepare(`
    INSERT INTO browsing_sessions (
      id, agent, integration_mode, fidelity, capabilities_json, project, first_message, title, cwd,
      started_at, ended_at, last_item_at, live_status, message_count, user_message_count,
      file_path, file_size, file_hash, context_used_tokens, context_window_tokens,
      project_identity, skill_context_capabilities_json
    ) VALUES (?, 'codex', 'codex-jsonl', 'summary', '{"history":"summary","search":"summary","tool_analytics":"summary","live_items":"summary"}',
      'demo', 'rollout prompt', NULL, '/work/demo',
      '2026-03-02T10:00:00Z', '2026-03-02T10:20:00Z', '2026-03-02T10:20:00Z', 'ended', 2, 1,
      '/synthetic/rollout.jsonl', 512, 'hash-r', 4000, 128000, 'proj-1', '{"version":2}')
  `).run(rollout);
  db.prepare(`
    INSERT INTO browsing_sessions (
      id, agent, integration_mode, fidelity, capabilities_json, project, first_message, title,
      started_at, ended_at, last_item_at, live_status, message_count, user_message_count
    ) VALUES (?, 'codex', 'codex-otel', 'summary', '{"history":"none","search":"none","tool_analytics":"summary","live_items":"summary"}',
      'demo', 'otel prompt', 'Native Title',
      '2026-03-02T09:55:00Z', NULL, '2026-03-02T10:25:00Z', 'live', 1, 1)
  `).run(uuid);
  db.prepare(`
    INSERT INTO browsing_sessions (
      id, agent, integration_mode, fidelity, project, parent_session_id, relationship_type, started_at, message_count
    ) VALUES (?, 'codex', 'codex-jsonl', 'summary', 'demo', ?, 'subagent', '2026-03-02T10:05:00Z', 1)
  `).run(childRollout, rollout);

  const msgId = Number(db.prepare(`
    INSERT INTO messages (session_id, ordinal, role, content, timestamp)
    VALUES (?, 0, 'user', '[{"type":"text","text":"twinmergeunique hello"}]', '2026-03-02T10:00:00Z')
  `).run(rollout).lastInsertRowid);
  db.prepare(`
    INSERT INTO tool_calls (message_id, session_id, tool_name, category, tool_use_id, subagent_session_id)
    VALUES (?, ?, 'exec_command', 'Bash', 'call-1', ?)
  `).run(msgId, rollout, childRollout);

  const obsId = Number(db.prepare(`
    INSERT INTO session_context_observations (session_id, ordinal, kind, source, skill_name)
    VALUES (?, 0, 'catalog_presentation', 'codex_rollout', 'test-skill')
  `).run(rollout).lastInsertRowid);
  db.prepare(`
    INSERT INTO session_catalog_observation_entries (observation_id, ordinal, skill_name, description)
    VALUES (?, 0, 'test-skill', 'desc')
  `).run(obsId);

  db.prepare('INSERT INTO pinned_messages (session_id, message_id, message_ordinal) VALUES (?, ?, 0)')
    .run(rollout, msgId);
  db.prepare(`
    INSERT INTO skill_expected_realizations (id, harness, profile_identity, canonical_revision, valid_from, payload_json, content_hash)
    VALUES ('real-2', 'codex', 'default', 'rev-2', '2026-03-02', '{}', 'hash-2')
  `).run();
  db.prepare('INSERT INTO session_expected_skill_realizations (session_id, realization_id) VALUES (?, ?)')
    .run(rollout, 'real-2');

  const rolloutTurnId = Number(db.prepare(`
    INSERT INTO session_turns (session_id, agent_type, source_turn_id, status, started_at)
    VALUES (?, 'codex', 'codex-message:0', 'completed', '2026-03-02T10:00:00Z')
  `).run(rollout).lastInsertRowid);
  db.prepare(`
    INSERT INTO session_items (session_id, turn_id, ordinal, source_item_id, kind, status, payload_json, created_at)
    VALUES (?, ?, 0, 'codex-message:0:item:0', 'user_message', 'success', '{"text":"twinmergeunique hello"}', '2026-03-02T10:00:00Z')
  `).run(rollout, rolloutTurnId);

  const twinTurnId = Number(db.prepare(`
    INSERT INTO session_turns (session_id, agent_type, source_turn_id, status, started_at)
    VALUES (?, 'codex', 'codex-event:1', 'completed', '2026-03-02T10:00:00Z')
  `).run(uuid).lastInsertRowid);
  db.prepare(`
    INSERT INTO session_items (session_id, turn_id, ordinal, source_item_id, kind, status, payload_json, created_at)
    VALUES (?, ?, 0, 'codex-event:1', 'user_message', 'success', '{"text":"stale summary"}', '2026-03-02T10:00:00Z')
  `).run(uuid, twinTurnId);

  db.prepare(`
    INSERT INTO trace_quality_export_state (provider, local_trace_id, status)
    VALUES ('langfuse', ?, 'exported')
  `).run(sessionTraceId(rollout));

  db.prepare(`
    INSERT INTO events (event_id, session_id, agent_type, event_type, tokens_in, tokens_out, cost_usd, source, client_timestamp)
    VALUES ('ev-cost-1', ?, 'codex', 'llm_response', 1000, 200, 0.25, 'import', '2026-03-02T10:10:00Z')
  `).run(uuid);

  db.prepare(`
    INSERT INTO session_trace_summary (session_id, trace_id, agent_type, observation_count, cost_usd, projection_version)
    VALUES (?, ?, 'codex', 1, 0, 'sts:v6'), (?, ?, 'codex', 1, 0.25, 'sts:v6')
  `).run(rollout, sessionTraceId(rollout), uuid, sessionTraceId(uuid));

  const stats = migrateCodexRolloutIdentity(db);
  assert.equal(stats.rolloutsMergedIntoTwin, 1);
  assert.equal(stats.rolloutsRenamed, 1);
  assert.equal(stats.summariesInvalidated, 1);

  const merged = db.prepare('SELECT * FROM browsing_sessions WHERE id = ?').get(uuid) as Record<string, unknown>;
  assert.equal(merged['integration_mode'], 'codex-jsonl');
  assert.equal(merged['file_path'], '/synthetic/rollout.jsonl');
  assert.equal(merged['title'], 'Native Title');
  assert.equal(merged['first_message'], 'rollout prompt');
  assert.equal(merged['started_at'], '2026-03-02T09:55:00Z');
  assert.equal(merged['last_item_at'], '2026-03-02T10:25:00Z');
  assert.equal(merged['live_status'], 'live');
  assert.equal(merged['ended_at'], null);

  assert.equal(db.prepare('SELECT COUNT(*) FROM session_turns WHERE session_id = ?').pluck().get(uuid), 1);
  assert.equal(db.prepare('SELECT source_turn_id FROM session_turns WHERE session_id = ?').pluck().get(uuid), 'codex-message:0');
  assert.equal(db.prepare('SELECT COUNT(*) FROM session_items WHERE session_id = ?').pluck().get(uuid), 1);
  assert.equal(db.prepare('SELECT session_id FROM messages WHERE id = ?').pluck().get(msgId), uuid);
  assert.deepEqual(
    db.prepare('SELECT session_id, subagent_session_id FROM tool_calls WHERE message_id = ?').get(msgId),
    { session_id: uuid, subagent_session_id: childUuid },
  );
  assert.equal(db.prepare('SELECT parent_session_id FROM browsing_sessions WHERE id = ?').pluck().get(childUuid), uuid);
  assert.equal(db.prepare('SELECT session_id FROM session_context_observations WHERE id = ?').pluck().get(obsId), uuid);
  assert.equal(db.prepare('SELECT COUNT(*) FROM session_catalog_observation_entries WHERE observation_id = ?').pluck().get(obsId), 1);
  assert.equal(db.prepare('SELECT session_id FROM pinned_messages WHERE message_ordinal = 0').pluck().get(), uuid);
  assert.equal(db.prepare('SELECT session_id FROM session_expected_skill_realizations WHERE realization_id = ?').pluck().get('real-2'), uuid);
  assert.equal(db.prepare('SELECT local_trace_id FROM trace_quality_export_state').pluck().get(), sessionTraceId(uuid));

  assert.equal(db.prepare('SELECT session_id FROM session_trace_summary WHERE session_id = ?').get(rollout), undefined);
  assert.equal(db.prepare('SELECT projection_version FROM session_trace_summary WHERE session_id = ?').pluck().get(uuid), 'stale:v33');

  ensureSessionTraceSummaryBackfill();
  const rederived = db.prepare('SELECT cost_usd, coverage_json FROM session_trace_summary WHERE session_id = ?')
    .get(uuid) as { cost_usd: number; coverage_json: string };
  assert.equal(rederived.cost_usd, 0.25);
  const coverage = JSON.parse(rederived.coverage_json) as { has_token_usage?: boolean; has_cost?: boolean };
  assert.equal(coverage.has_token_usage, true);
  assert.equal(coverage.has_cost, true);

  db.exec("INSERT INTO messages_fts(messages_fts) VALUES('integrity-check')");
  assert.equal(searchMessages({ q: 'twinmergeunique' }).total, 1);

  const secondRun = migrateCodexRolloutIdentity(db);
  assert.deepEqual(secondRun, {
    rolloutsMergedIntoTwin: 0,
    rolloutsRenamed: 0,
    duplicateRolloutsRemoved: 0,
    rolloutsSkipped: 0,
    eventsDeleted: 0,
    eventsRekeyed: 0,
    sessionsDeleted: 0,
    sessionsRekeyed: 0,
    summariesInvalidated: 0,
  });
});

test('step 3 cleans up legacy zero-usage rollout events and duplicate sessions while preserving usage-bearing rollout events', () => {
  clearAllTables();
  const uuidWithImport = '019c0000-0000-7000-8000-000000000301';
  const rolloutWithImport = `rollout-2026-03-03T10-00-00-${uuidWithImport}`;
  const uuidUsageOnly = '019c0000-0000-7000-8000-000000000302';
  const rolloutUsageOnly = `rollout-2026-03-03T11-00-00-${uuidUsageOnly}`;

  db.prepare(`
    INSERT INTO events (event_id, session_id, agent_type, event_type, tokens_in, cost_usd, source)
    VALUES
      ('imp-1', ?, 'codex', 'llm_response', 500, 0.1, 'import'),
      ('leg-zero', ?, 'codex', 'response', 0, 0, 'import'),
      ('leg-usage', ?, 'codex', 'response', 100, 0.05, 'import'),
      ('only-usage', ?, 'codex', 'response', 200, 0.08, 'import')
  `).run(uuidWithImport, rolloutWithImport, rolloutWithImport, rolloutUsageOnly);

  db.prepare(`
    INSERT INTO sessions (id, agent_id, agent_type, status, started_at, ended_at, last_event_at)
    VALUES
      (?, 'codex', 'codex', 'ended', '2026-03-03T10:05:00Z', '2026-03-03T10:10:00Z', '2026-03-03T10:10:00Z'),
      (?, 'codex', 'codex', 'ended', '2026-03-03T10:00:00Z', '2026-03-03T10:15:00Z', '2026-03-03T10:15:00Z'),
      (?, 'codex', 'codex', 'ended', '2026-03-03T11:00:00Z', '2026-03-03T11:10:00Z', '2026-03-03T11:10:00Z')
  `).run(uuidWithImport, rolloutWithImport, rolloutUsageOnly);

  const stats = migrateCodexRolloutIdentity(db);
  assert.equal(stats.eventsDeleted, 1);
  assert.equal(stats.eventsRekeyed, 2);
  assert.equal(stats.sessionsDeleted, 1);
  assert.equal(stats.sessionsRekeyed, 1);

  assert.equal(db.prepare("SELECT id FROM events WHERE event_id = 'leg-zero'").get(), undefined);
  assert.equal(db.prepare("SELECT session_id FROM events WHERE event_id = 'leg-usage'").pluck().get(), uuidWithImport);
  assert.equal(db.prepare("SELECT session_id FROM events WHERE event_id = 'only-usage'").pluck().get(), uuidUsageOnly);

  const mergedSess = db.prepare('SELECT started_at, ended_at, last_event_at FROM sessions WHERE id = ?')
    .get(uuidWithImport) as { started_at: string; ended_at: string; last_event_at: string };
  assert.deepEqual(mergedSess, {
    started_at: '2026-03-03T10:00:00Z',
    ended_at: '2026-03-03T10:15:00Z',
    last_event_at: '2026-03-03T10:15:00Z',
  });
  assert.ok(db.prepare('SELECT id FROM sessions WHERE id = ?').get(uuidUsageOnly));
  assert.equal(db.prepare('SELECT id FROM sessions WHERE id = ?').get(rolloutWithImport), undefined);
  assert.equal(db.prepare('SELECT id FROM sessions WHERE id = ?').get(rolloutUsageOnly), undefined);
});

test('step 3 rekeys orphaned rollout summaries with no remaining source rows and records retired aliases', () => {
  clearAllTables();
  const orphanUuid = '019c0000-0000-7000-8000-000000000351';
  const orphanRollout = `rollout-2026-03-03T12-00-00-${orphanUuid}`;
  const orphanOlderRollout = `rollout-2026-03-03T11-00-00-${orphanUuid}`;

  db.prepare(`
    INSERT INTO session_trace_summary (session_id, trace_id, agent_type, observation_count, cost_usd, projection_version)
    VALUES
      (?, ?, 'codex', 12, 0.42, 'sts:v6'),
      (?, ?, 'codex', 3, 0.1, 'sts:v6')
  `).run(orphanRollout, sessionTraceId(orphanRollout), orphanOlderRollout, sessionTraceId(orphanOlderRollout));

  migrateCodexRolloutIdentity(db);

  const kept = db.prepare('SELECT session_id, trace_id, observation_count, cost_usd, projection_version FROM session_trace_summary WHERE session_id = ?')
    .get(orphanUuid) as { session_id: string; trace_id: string; observation_count: number; cost_usd: number; projection_version: string } | undefined;
  assert.deepEqual(kept, {
    session_id: orphanUuid,
    trace_id: sessionTraceId(orphanUuid),
    observation_count: 12,
    cost_usd: 0.42,
    projection_version: 'sts:v6',
  });
  assert.equal(db.prepare("SELECT COUNT(*) FROM session_trace_summary WHERE session_id LIKE 'rollout-%'").pluck().get(), 0);
  const aliases = db.prepare('SELECT legacy_session_id FROM retired_session_aliases WHERE canonical_session_id = ? ORDER BY legacy_session_id')
    .pluck()
    .all(orphanUuid);
  assert.deepEqual(aliases, [orphanOlderRollout, orphanRollout]);
});

test('watcher writes new Codex rollouts directly under native UUID, links subagents directly, and route fallback resolves old rollout URLs', async () => {
  clearAllTables();
  const parentUuid = '019c0000-0000-7000-8000-000000000401';
  const childUuid = '019c0000-0000-7000-8000-000000000402';
  const sessionsDir = path.join(tempDir, 'codex-home', 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });

  const parentFile = path.join(sessionsDir, `rollout-2026-03-04T10-00-00-${parentUuid}.jsonl`);
  const childFile = path.join(sessionsDir, `rollout-2026-03-04T10-01-00-${childUuid}.jsonl`);
  fs.writeFileSync(parentFile, [
    JSON.stringify({
      timestamp: '2026-03-04T10:00:00Z',
      type: 'session_meta',
      payload: { id: parentUuid, cwd: '/work/example', source: 'cli', originator: 'codex_cli_rs', timestamp: '2026-03-04T10:00:00Z' },
    }),
    JSON.stringify({
      timestamp: '2026-03-04T10:00:05Z',
      type: 'response_item',
      payload: { role: 'user', content: [{ type: 'input_text', text: 'parent hello' }] },
    }),
  ].join('\n') + '\n');
  fs.writeFileSync(childFile, [
    JSON.stringify({
      timestamp: '2026-03-04T10:01:00Z',
      type: 'session_meta',
      payload: {
        id: childUuid,
        cwd: '/work/example',
        source: { subagent: { thread_spawn: { parent_thread_id: parentUuid, agent_path: 'worker' } } },
        originator: 'codex_cli_rs',
        timestamp: '2026-03-04T10:01:00Z',
      },
    }),
    JSON.stringify({
      timestamp: '2026-03-04T10:01:05Z',
      type: 'response_item',
      payload: { role: 'user', content: [{ type: 'input_text', text: 'child hello' }] },
    }),
  ].join('\n') + '\n');

  const parentOut = syncCodexSessionFileDetailed(db, parentFile);
  const childOut = syncCodexSessionFileDetailed(db, childFile);
  assert.equal(parentOut.result, 'parsed');
  assert.equal(parentOut.session_id, parentUuid);
  assert.equal(childOut.result, 'parsed');
  assert.equal(childOut.session_id, childUuid);

  const children = getSessionChildren(parentUuid);
  assert.equal(children.length, 1);
  assert.equal(children[0]?.id, childUuid);
  assert.equal(children[0]?.parent_session_id, parentUuid);

  const legacyParam = `rollout-2026-03-04T10-00-00-${parentUuid}`;
  const detailRes = await fetch(`${baseUrl}/api/v2/sessions/${legacyParam}`);
  assert.equal(detailRes.status, 200);
  const detailBody = await detailRes.json() as { id: string };
  assert.equal(detailBody.id, parentUuid);

  const msgsRes = await fetch(`${baseUrl}/api/v2/sessions/${legacyParam}/messages`);
  assert.equal(msgsRes.status, 200);
  const msgsBody = await msgsRes.json() as { data: unknown[]; total: number };
  assert.equal(msgsBody.total, 1);

  const liveRes = await fetch(`${baseUrl}/api/v2/live/sessions/${legacyParam}`);
  assert.equal(liveRes.status, 200);
  const liveBody = await liveRes.json() as { id: string };
  assert.equal(liveBody.id, parentUuid);
});

test('uppercase native Codex UUIDs normalize across migration, ingestion boundaries, and v2 route lookups', async () => {
  clearAllTables();
  const lowerUuid = '019c0000-0000-7000-8000-000000000501';
  const upperUuid = lowerUuid.toUpperCase();
  const rolloutId = `rollout-2026-03-05T10-00-00-${upperUuid}`;
  const childLower = '019c0000-0000-7000-8000-000000000502';
  const childUpper = childLower.toUpperCase();

  db.prepare(`
    INSERT INTO browsing_sessions (
      id, agent, integration_mode, fidelity, file_path, message_count, user_message_count,
      first_message, title, started_at, ended_at, last_item_at, live_status
    ) VALUES
      (?, 'codex', 'codex-jsonl', 'full', '/synthetic/upper-rollout.jsonl', 4, 2, 'upper prompt', NULL, '2026-03-05T10:00:00Z', '2026-03-05T10:15:00Z', '2026-03-05T10:15:00Z', 'ended'),
      (?, 'codex', 'codex-otel', 'summary', NULL, 1, 0, NULL, 'Upper OTEL Title', '2026-03-05T09:58:00Z', '2026-03-05T10:20:00Z', '2026-03-05T10:20:00Z', 'ended')
  `).run(rolloutId, upperUuid);

  const msgId = Number(db.prepare(`
    INSERT INTO messages (session_id, ordinal, role, content, timestamp)
    VALUES (?, 0, 'user', 'upper case test', '2026-03-05T10:00:01Z')
  `).run(rolloutId).lastInsertRowid);
  db.prepare(`
    INSERT INTO tool_calls (message_id, session_id, tool_name, subagent_session_id)
    VALUES (?, ?, 'spawn_agent', ?)
  `).run(msgId, rolloutId, childUpper);

  db.prepare(`
    INSERT INTO events (event_id, session_id, agent_type, event_type, tokens_in, cost_usd, source)
    VALUES
      ('ev-upper-import', ?, 'codex', 'llm_response', 300, 0.12, 'import'),
      ('ev-upper-otel', ?, 'codex', 'tool_use', 0, 0, 'otel'),
      ('ev-upper-legacy-zero', ?, 'codex', 'response', 0, 0, 'import')
  `).run(upperUuid, upperUuid, rolloutId);

  db.prepare(`
    INSERT INTO sessions (id, agent_id, agent_type, status, started_at, ended_at, last_event_at)
    VALUES
      (?, 'codex', 'codex', 'ended', '2026-03-05T09:58:00Z', '2026-03-05T10:10:00Z', '2026-03-05T10:10:00Z'),
      (?, 'codex', 'codex', 'active', '2026-03-05T10:00:00Z', NULL, '2026-03-05T10:25:00Z')
  `).run(lowerUuid, upperUuid);

  db.prepare(`
    INSERT INTO session_trace_summary (session_id, trace_id, agent_type, observation_count, cost_usd, projection_version)
    VALUES (?, ?, 'codex', 5, 0.12, 'sts:v6')
  `).run(upperUuid, sessionTraceId(upperUuid));

  migrateCodexRolloutIdentity(db);

  const browsing = db.prepare('SELECT id, title, integration_mode, started_at FROM browsing_sessions WHERE id = ?')
    .get(lowerUuid) as { id: string; title: string | null; integration_mode: string; started_at: string } | undefined;
  assert.deepEqual(browsing, {
    id: lowerUuid,
    title: 'Upper OTEL Title',
    integration_mode: 'codex-jsonl',
    started_at: '2026-03-05T09:58:00Z',
  });
  assert.equal(db.prepare('SELECT id FROM browsing_sessions WHERE id = ?').get(upperUuid), undefined);
  assert.equal(db.prepare('SELECT subagent_session_id FROM tool_calls WHERE message_id = ?').pluck().get(msgId), childLower);
  assert.deepEqual(
    db.prepare('SELECT DISTINCT session_id FROM events').pluck().all(),
    [lowerUuid],
  );
  assert.equal(db.prepare("SELECT id FROM events WHERE event_id = 'ev-upper-legacy-zero'").get(), undefined);
  assert.deepEqual(
    db.prepare('SELECT id, status, started_at, ended_at, last_event_at FROM sessions').all(),
    [{
      id: lowerUuid,
      status: 'active',
      started_at: '2026-03-05T09:58:00Z',
      ended_at: null,
      last_event_at: '2026-03-05T10:25:00Z',
    }],
  );

  const upperRes = await fetch(`${baseUrl}/api/v2/sessions/${upperUuid}`);
  assert.equal(upperRes.status, 200);
  const upperBody = await upperRes.json() as { id: string };
  assert.equal(upperBody.id, lowerUuid);

  const normalizedApi = normalizeIngestEvent({
    session_id: upperUuid,
    agent_type: 'codex',
    event_type: 'tool_use',
  });
  assert.equal(normalizedApi.ok, true);
  if (normalizedApi.ok) assert.equal(normalizedApi.event.session_id, lowerUuid);

  const otelParsed = parseOtelLogs({
    resourceLogs: [{
      resource: { attributes: [{ key: 'service.name', value: { stringValue: 'codex_cli_rs' } }] },
      scopeLogs: [{
        logRecords: [{
          timeUnixNano: '1772704800000000000',
          attributes: [
            { key: 'event.name', value: { stringValue: 'codex.user_prompt' } },
            { key: 'conversation.id', value: { stringValue: upperUuid } },
          ],
        }],
      }],
    }],
  });
  assert.equal(otelParsed.length, 1);
  assert.equal(otelParsed[0]?.session_id, lowerUuid);

  const upperFile = path.join(tempDir, `rollout-2026-03-05T11-00-00-${upperUuid}.jsonl`);
  fs.writeFileSync(upperFile, [
    JSON.stringify({
      timestamp: '2026-03-05T11:00:00Z',
      type: 'session_meta',
      payload: { id: upperUuid, cwd: '/work/example', originator: 'codex_cli_rs' },
    }),
    JSON.stringify({
      timestamp: '2026-03-05T11:00:05Z',
      type: 'turn_context',
      payload: { model: 'gpt-5.3-codex', cwd: '/work/example' },
    }),
    JSON.stringify({
      timestamp: '2026-03-05T11:00:10Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: { total_token_usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 20, total_tokens: 120 } },
      },
    }),
  ].join('\n') + '\n');
  const imported = parseCodexFile(upperFile);
  assert.ok(imported.length > 0);
  assert.ok(imported.every(ev => ev.session_id === lowerUuid));

  const requestUpperFile = path.join(tempDir, `rollout-2026-03-05T12-00-00-${upperUuid}.jsonl`);
  fs.writeFileSync(requestUpperFile, [
    JSON.stringify({
      timestamp: '2026-03-05T12:00:00Z',
      type: 'session_meta',
      payload: { id: upperUuid, cwd: '/work/example', originator: 'codex_cli_rs' },
    }),
    JSON.stringify({
      timestamp: '2026-03-05T12:00:05Z',
      type: 'turn_context',
      payload: { model: 'gpt-5.3-codex', cwd: '/work/example' },
    }),
    JSON.stringify({
      timestamp: '2026-03-05T12:00:10Z',
      type: 'token_usage_record',
      payload: {
        response_id: 'resp-upper-1',
        thread_id: upperUuid,
        usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 20, total_tokens: 120 },
        thread_token_usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 20, total_tokens: 120 },
      },
    }),
  ].join('\n') + '\n');
  const importedRequests = parseCodexFile(requestUpperFile);
  const requestUsage = importedRequests.filter(ev => (ev.tokens_in ?? 0) > 0 || (ev.tokens_out ?? 0) > 0);
  assert.equal(requestUsage.length, 1);
  assert.equal(requestUsage[0]?.session_id, lowerUuid);
  assert.equal((requestUsage[0]?.tokens_in ?? 0) + (requestUsage[0]?.tokens_out ?? 0), 120);
});

test('replacement rollout with distinct physical filename UUID resolves from session_meta and avoids duplicate rows on reparse', async () => {
  clearAllTables();
  const nativeUuid = '019c0000-0000-7000-8000-000000000701';
  const physicalUuid = '019c0000-0000-7000-8000-000000000702';
  const replacementDir = path.join(tempDir, 'codex-replacement', 'sessions');
  fs.mkdirSync(replacementDir, { recursive: true });
  const replacementId = `rollout-2026-03-07T10-00-00-${physicalUuid}`;
  const replacementFile = path.join(replacementDir, `${replacementId}.jsonl`);
  fs.writeFileSync(replacementFile, [
    JSON.stringify({
      timestamp: '2026-03-07T10:00:00Z',
      type: 'session_meta',
      payload: { id: nativeUuid, cwd: '/work/example', originator: 'codex_cli_rs', timestamp: '2026-03-07T10:00:00Z' },
    }),
    JSON.stringify({
      timestamp: '2026-03-07T10:00:05Z',
      type: 'response_item',
      payload: { role: 'user', content: [{ type: 'input_text', text: 'replacement thread prompt' }] },
    }),
  ].join('\n') + '\n');

  db.prepare(`
    INSERT INTO browsing_sessions (
      id, agent, integration_mode, fidelity, file_path, message_count, user_message_count, first_message
    ) VALUES (?, 'codex', 'codex-jsonl', 'full', ?, 1, 1, 'replacement thread prompt')
  `).run(replacementId, replacementFile);
  db.prepare(`
    INSERT INTO events (event_id, session_id, agent_type, event_type, tokens_in, cost_usd, source)
    VALUES ('ev-replacement-1', ?, 'codex', 'llm_response', 150, 0.04, 'import')
  `).run(replacementId);
  db.prepare(`
    INSERT INTO sessions (id, agent_id, agent_type, status, started_at, ended_at, last_event_at)
    VALUES (?, 'codex', 'codex', 'ended', '2026-03-07T10:00:00Z', '2026-03-07T10:05:00Z', '2026-03-07T10:05:00Z')
  `).run(replacementId);

  migrateCodexRolloutIdentity(db);

  assert.deepEqual(
    db.prepare('SELECT id FROM browsing_sessions WHERE file_path = ?').pluck().all(replacementFile),
    [nativeUuid],
  );
  assert.equal(db.prepare('SELECT id FROM browsing_sessions WHERE id = ?').get(physicalUuid), undefined);
  assert.equal(db.prepare("SELECT session_id FROM events WHERE event_id = 'ev-replacement-1'").pluck().get(), nativeUuid);
  assert.deepEqual(db.prepare('SELECT id FROM sessions').pluck().all(), [nativeUuid]);

  const replacementRes = await fetch(`${baseUrl}/api/v2/sessions/${replacementId}`);
  assert.equal(replacementRes.status, 200);
  const replacementBody = await replacementRes.json() as { id: string };
  assert.equal(replacementBody.id, nativeUuid);

  db.prepare(`
    INSERT INTO browsing_sessions (
      id, agent, integration_mode, fidelity, file_path, message_count, user_message_count
    ) VALUES (?, 'codex', 'codex-jsonl', 'full', ?, 1, 1)
  `).run(physicalUuid, replacementFile);
  const resync = syncCodexSessionFileDetailed(db, replacementFile, { force: true });
  assert.equal(resync.result, 'parsed');
  assert.equal(resync.session_id, nativeUuid);
  assert.deepEqual(
    db.prepare('SELECT id FROM browsing_sessions WHERE file_path = ?').pluck().all(replacementFile),
    [nativeUuid],
  );
});

test('syncing a shorter legacy sibling after a richer rollout sharing a native UUID preserves the richer transcript', () => {
  clearAllTables();
  const sharedUuid = '019c0000-0000-7000-8000-000000000751';
  const legacyDir = path.join(tempDir, 'codex-legacy-siblings', 'sessions');
  fs.mkdirSync(legacyDir, { recursive: true });
  const richerFile = path.join(legacyDir, `rollout-2026-03-08T10-00-00-${sharedUuid}.jsonl`);
  const shorterFile = path.join(legacyDir, `rollout-2026-03-08T09-00-00-${sharedUuid}_019c0000-0000-7000-8000-000000000752.jsonl`);
  fs.writeFileSync(richerFile, [
    JSON.stringify({
      timestamp: '2026-03-08T10:00:00Z',
      type: 'session_meta',
      payload: { id: sharedUuid, cwd: '/work/example', originator: 'codex_cli_rs', timestamp: '2026-03-08T10:00:00Z' },
    }),
    JSON.stringify({
      timestamp: '2026-03-08T10:00:05Z',
      type: 'response_item',
      payload: { role: 'user', content: [{ type: 'input_text', text: 'first prompt' }] },
    }),
    JSON.stringify({
      timestamp: '2026-03-08T10:00:10Z',
      type: 'response_item',
      payload: { role: 'assistant', content: [{ type: 'output_text', text: 'detailed assistant response that makes this sibling clearly richer' }] },
    }),
  ].join('\n') + '\n');
  fs.writeFileSync(shorterFile, [
    JSON.stringify({
      timestamp: '2026-03-08T09:00:00Z',
      type: 'session_meta',
      payload: { id: sharedUuid, cwd: '/work/example', originator: 'codex_cli_rs', timestamp: '2026-03-08T09:00:00Z' },
    }),
    JSON.stringify({
      timestamp: '2026-03-08T09:00:05Z',
      type: 'response_item',
      payload: { role: 'user', content: [{ type: 'input_text', text: 'short' }] },
    }),
  ].join('\n') + '\n');

  const first = syncCodexSessionFileDetailed(db, richerFile);
  assert.equal(first.result, 'parsed');
  assert.equal(first.session_id, sharedUuid);
  assert.equal(db.prepare('SELECT message_count FROM browsing_sessions WHERE id = ?').pluck().get(sharedUuid), 2);

  const second = syncCodexSessionFileDetailed(db, shorterFile);
  assert.equal(second.result, 'skipped');
  assert.equal(db.prepare('SELECT message_count FROM browsing_sessions WHERE id = ?').pluck().get(sharedUuid), 2);
  assert.equal(db.prepare('SELECT file_path FROM browsing_sessions WHERE id = ?').pluck().get(sharedUuid), richerFile);
});

test('initSchema writes a validated pre-v33 rollback backup before migrating an existing store with Codex rows', () => {
  const upgradeDir = fs.mkdtempSync(path.join(tempDir, 'v33-backup-'));
  const upgradeDbPath = path.join(upgradeDir, 'store.db');
  const upgradeDb = new Database(upgradeDbPath);
  const emptyDir = fs.mkdtempSync(path.join(tempDir, 'v33-empty-'));
  const emptyDbPath = path.join(emptyDir, 'empty.db');
  const emptyDb = new Database(emptyDbPath);
  try {
    initSchema(upgradeDb);
    const uuid = '019c0000-0000-7000-8000-000000000601';
    const rollout = `rollout-2026-03-06T10-00-00-${uuid}`;
    upgradeDb.prepare(`
      INSERT INTO browsing_sessions (id, agent, integration_mode, fidelity, message_count, user_message_count)
      VALUES (?, 'codex', 'codex-jsonl', 'full', 1, 1)
    `).run(rollout);
    upgradeDb.prepare(`
      INSERT INTO messages (session_id, ordinal, role, content)
      VALUES (?, 0, 'user', 'preserve before v33')
    `).run(rollout);
    upgradeDb.pragma('user_version = 32');

    initSchema(upgradeDb);

    assert.equal(upgradeDb.pragma('user_version', { simple: true }), DATA_SCHEMA_VERSION);
    assert.ok(upgradeDb.prepare('SELECT id FROM browsing_sessions WHERE id = ?').get(uuid));
    assert.equal(upgradeDb.prepare('SELECT id FROM browsing_sessions WHERE id = ?').get(rollout), undefined);

    const backupDir = path.join(upgradeDir, 'backups');
    const backupPath = path.join(backupDir, 'rollback.db');
    assert.equal(fs.existsSync(backupPath), true);
    assert.equal(fs.statSync(backupDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(backupPath).mode & 0o777, 0o600);

    const backupConn = new Database(backupPath, { readonly: true, fileMustExist: true });
    try {
      assert.equal(backupConn.pragma('user_version', { simple: true }), 32);
      assert.equal(backupConn.pragma('integrity_check', { simple: true }), 'ok');
      assert.deepEqual(backupConn.pragma('foreign_key_check'), []);
      assert.ok(backupConn.prepare('SELECT id FROM browsing_sessions WHERE id = ?').get(rollout));
      assert.equal(backupConn.prepare('SELECT COUNT(*) FROM messages WHERE session_id = ?').pluck().get(rollout), 1);
    } finally {
      backupConn.close();
    }

    initSchema(emptyDb);
    emptyDb.pragma('user_version = 32');
    initSchema(emptyDb);
    assert.equal(emptyDb.pragma('user_version', { simple: true }), DATA_SCHEMA_VERSION);
    assert.equal(fs.existsSync(path.join(emptyDir, 'backups', 'rollback.db')), false);
  } finally {
    upgradeDb.close();
    emptyDb.close();
  }
});
