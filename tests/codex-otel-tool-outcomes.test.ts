import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-codex-otel-outcomes-'));
process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'test.db');
process.env.AGENTMONITOR_TIMEZONE = 'UTC';

const { getDb, closeDb } = await import('../src/db/connection.js');
const { initSchema } = await import('../src/db/schema.js');
const { forgetEventsIndexes } = await import('../src/db/events-index-hints.js');
const queries = await import('../src/db/v2-queries.js');
const { deriveSessionTraceSummary } = await import('../src/trace-quality/summary.js');

after(() => {
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

initSchema();
const db = getDb();
assert.equal(fs.realpathSync(db.name), fs.realpathSync(process.env.AGENTMONITOR_DB_PATH!));

const insertSession = db.prepare(`
  INSERT INTO browsing_sessions (
    id, agent, integration_mode, fidelity, project, cwd, title, started_at, ended_at,
    message_count, user_message_count
  ) VALUES (?, 'codex', ?, 'summary', ?, ?, ?, ?, ?, 6, 1)
`);
const insertMessage = db.prepare(`
  INSERT INTO messages (session_id, ordinal, role, content, timestamp)
  VALUES (?, ?, 'assistant', '[]', ?)
`);
const insertToolCall = db.prepare(`
  INSERT INTO tool_calls (message_id, session_id, tool_name, tool_use_id, input_json)
  VALUES (?, ?, ?, ?, ?)
`);
const insertItem = db.prepare(`
  INSERT INTO session_items (session_id, ordinal, source_item_id, kind, status, payload_json, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?)
`);
const insertOtelEvent = db.prepare(`
  INSERT INTO events (
    event_id, session_id, agent_type, event_type, tool_name, status,
    tokens_in, tokens_out, cache_read_tokens, cache_write_tokens,
    source, client_timestamp, metadata
  ) VALUES (?, ?, 'codex', 'tool_use', 'exec_command', ?, 0, 0, 0, 0, 'otel', ?, ?)
`);

const at = (day: number, hour: number, minute = 0, second = 0) =>
  new Date(Date.UTC(2026, 6, day, hour, minute, second)).toISOString();

test('toolOutcomesByAgent reads Codex OTEL tool outcomes from events without OTEL session_items and never double-counts when both exist', () => {
  const uuid = '019a0000-0000-7000-8000-000000000101';
  insertSession.run(uuid, 'codex-jsonl', 'alpha', null, 'Events only', at(2, 10), at(2, 10, 30));
  insertItem.run(uuid, 0, 'call_e1', 'tool_result', 'completed', JSON.stringify({ content: 'ok', outcome: 'unrecorded' }), at(2, 10, 1));

  insertOtelEvent.run('ev-1', uuid, 'success', at(2, 10, 1), JSON.stringify({ otel_event_name: 'codex.tool_result', call_id: 'call_e1', success: true }));
  insertOtelEvent.run('ev-1-dup', uuid, 'success', at(2, 10, 1, 1), JSON.stringify({ otel_event_name: 'codex.tool_result', call_id: 'call_e1', success: true }));
  insertOtelEvent.run('ev-2', uuid, 'success', at(2, 10, 2), JSON.stringify({ otel_event_name: 'codex.tool_result', call_id: 'call_e2', success: true }));
  insertOtelEvent.run('ev-3', uuid, 'error', at(2, 10, 3), JSON.stringify({ otel_event_name: 'codex.tool_result', call_id: 'call_e3', success: false }));

  const range = { date_from: '2026-07-02', date_to: '2026-07-02', agent: 'codex' };
  const eventsOnly = queries.getAnalyticsHeadlines(range).tool_errors.find(row => row.agent === 'codex');
  assert.deepEqual(eventsOnly, { agent: 'codex', results: 3, errors: 1, rate: 0.333333, prior_rate: null });

  insertItem.run(uuid, 1, 'call_e1:result', 'tool_result', 'success', '{}', at(2, 10, 1));
  insertItem.run(uuid, 2, 'call_e2:result', 'tool_result', 'success', '{}', at(2, 10, 2));
  insertItem.run(uuid, 3, 'call_e3:result', 'tool_result', 'error', '{}', at(2, 10, 3));

  const dualPopulated = queries.getAnalyticsHeadlines(range).tool_errors.find(row => row.agent === 'codex');
  assert.deepEqual(dualPopulated, { agent: 'codex', results: 3, errors: 1, rate: 0.333333, prior_rate: null });

  const nativeUuid = '019a0000-0000-7000-8000-000000000102';
  insertSession.run(nativeUuid, 'codex-jsonl', 'alpha', null, 'Native UUID codex-jsonl', at(2, 11), at(2, 11, 30));
  insertOtelEvent.run('ev-n1', nativeUuid, 'error', at(2, 11, 1), JSON.stringify({ otel_event_name: 'codex.tool_result', call_id: 'call_n1', success: false }));

  const withNativeUuid = queries.getAnalyticsHeadlines(range).tool_errors.find(row => row.agent === 'codex');
  assert.deepEqual(withNativeUuid, { agent: 'codex', results: 4, errors: 2, rate: 0.5, prior_rate: null });
});

test('frictionSignals reads Codex OTEL failure streaks from events and avoids double-counting legacy OTEL session_items', () => {
  const streakUuid = '019a0000-0000-7000-8000-000000000201';
  insertSession.run(streakUuid, 'codex-jsonl', 'beta', null, 'Events streak', at(3, 10), at(3, 10, 30));
  for (let ordinal = 0; ordinal < 6; ordinal += 1) {
    const messageId = Number(insertMessage.run(streakUuid, ordinal, at(3, 10, 0, ordinal * 10)).lastInsertRowid);
    if (ordinal >= 1 && ordinal <= 5) {
      insertToolCall.run(messageId, streakUuid, 'exec_command', `f_call_${ordinal}`, '{}');
    }
  }
  const statuses: Array<'success' | 'error'> = ['success', 'error', 'error', 'error', 'success'];
  statuses.forEach((status, index) => {
    const callId = `f_call_${index + 1}`;
    insertOtelEvent.run(
      `ev-friction-${index}`,
      streakUuid,
      status,
      at(3, 10, 0, index + 1),
      JSON.stringify({ otel_event_name: 'codex.tool_result', call_id: callId, success: status === 'success' }),
    );
  });

  assert.deepEqual(queries.getSessionFriction(streakUuid), [{ kind: 'failure_streak', count: 3, ordinal: 2 }]);

  statuses.forEach((status, index) => {
    insertItem.run(streakUuid, index, `f_call_${index + 1}:result`, 'tool_result', status, '{}', at(3, 10, 0, index + 1));
  });
  assert.deepEqual(queries.getSessionFriction(streakUuid), [{ kind: 'failure_streak', count: 3, ordinal: 2 }]);

  const twoErrUuid = '019a0000-0000-7000-8000-000000000202';
  insertSession.run(twoErrUuid, 'codex-jsonl', 'beta', null, 'Two errors only', at(3, 11), at(3, 11, 30));
  for (let i = 1; i <= 2; i += 1) {
    insertOtelEvent.run(
      `ev-two-${i}`,
      twoErrUuid,
      'error',
      at(3, 11, 0, i),
      JSON.stringify({ otel_event_name: 'codex.tool_result', call_id: `two_call_${i}`, success: false }),
    );
    insertItem.run(twoErrUuid, i, `two_call_${i}:result`, 'tool_result', 'error', '{}', at(3, 11, 0, i));
  }
  assert.deepEqual(queries.getSessionFriction(twoErrUuid), []);

  const friction = queries.getAnalyticsFriction({ date_from: '2026-07-03', date_to: '2026-07-03', agent: 'codex' });
  assert.equal(friction.with_friction, 1);
  assert.equal(friction.failure_streaks, 1);
  assert.equal(friction.recent[0]?.id, streakUuid);
});

test('gitToolCalls proves Codex commits and polled PRs from events when OTEL session_items are absent', () => {
  const repoRoot = path.join(tempDir, 'repo-gamma');
  db.prepare("INSERT INTO git_repos (root, last_scanned_at, github_repo) VALUES (?, ?, 'owner/gamma')").run(repoRoot, at(4, 23));
  db.prepare(`
    INSERT INTO git_commits (repo_root, sha, authored_at, committed_at, author_name, author_email, subject, co_authors_json, is_merge)
    VALUES (?, '112233445566', ?, ?, 'Dev', 'dev@example.com', 'feat: from events', '[]', 0)
  `).run(repoRoot, at(4, 10, 0, 20), at(4, 10, 0, 20));

  const uuid = '019a0000-0000-7000-8000-000000000301';
  insertSession.run(uuid, 'codex-jsonl', 'gamma', repoRoot, 'Git from events', at(4, 10), at(4, 10, 30));

  const m0 = Number(insertMessage.run(uuid, 0, at(4, 10, 0, 5)).lastInsertRowid);
  insertToolCall.run(m0, uuid, 'exec_command', 'call_git_commit', JSON.stringify({ cmd: 'git commit -F msg.txt' }));
  insertItem.run(uuid, 0, 'call_git_commit', 'tool_result', 'completed', JSON.stringify({ content: '', outcome: 'unrecorded' }), at(4, 10, 0, 6));
  insertOtelEvent.run(
    'ev-git-commit',
    uuid,
    'success',
    at(4, 10, 0, 6),
    JSON.stringify({ otel_event_name: 'codex.tool_result', call_id: 'call_git_commit', output: '[main 1122334] feat: from events', success: true }),
  );

  const m1 = Number(insertMessage.run(uuid, 1, at(4, 10, 5)).lastInsertRowid);
  insertToolCall.run(m1, uuid, 'exec_command', 'call_pr_start', JSON.stringify({ cmd: 'gh pr create --fill' }));
  insertOtelEvent.run(
    'ev-pr-start',
    uuid,
    'success',
    at(4, 10, 5, 1),
    JSON.stringify({ otel_event_name: 'codex.tool_result', call_id: 'call_pr_start', output: 'Process running with session ID 7777\n', success: true }),
  );

  const m2 = Number(insertMessage.run(uuid, 2, at(4, 10, 6)).lastInsertRowid);
  insertToolCall.run(m2, uuid, 'write_stdin', 'call_pr_poll', JSON.stringify({ session_id: 7777, chars: '' }));
  insertOtelEvent.run(
    'ev-pr-poll',
    uuid,
    'success',
    at(4, 10, 6, 1),
    JSON.stringify({ otel_event_name: 'codex.tool_result', call_id: 'call_pr_poll', output: 'https://github.com/owner/gamma/pull/42\n', success: true }),
  );

  const sessionGit = queries.getSessionGitActivity(uuid);
  assert.deepEqual(sessionGit.commits.map(c => c.sha), ['112233445566']);
  assert.deepEqual(sessionGit.pull_requests.map(pr => pr.number), [42]);

  const analyticsGit = queries.getAnalyticsGitActivity({ date_from: '2026-07-04', date_to: '2026-07-04', agent: 'codex' });
  assert.deepEqual(analyticsGit.agents, [{ agent: 'codex', commits: 1, sessions: 1, prs_opened: 1, prs_merged: 0 }]);
});

test('deriveSessionTraceSummary upgrades codex-jsonl tool_outcome_coverage from events without OTEL session_items', () => {
  const completeId = '019a0000-0000-7000-8000-000000000401';
  insertSession.run(completeId, 'codex-jsonl', 'delta', null, 'Unified complete', at(5, 10), at(5, 10, 5));
  insertItem.run(completeId, 0, 'cx_1', 'tool_call', 'success', JSON.stringify({ tool_name: 'exec_command' }), at(5, 10, 1));
  insertItem.run(completeId, 1, 'cx_1', 'tool_result', 'completed', JSON.stringify({ content: 'ok', outcome: 'unrecorded' }), at(5, 10, 2));
  insertOtelEvent.run('ev-cov-1', completeId, 'success', at(5, 10, 2), JSON.stringify({ otel_event_name: 'codex.tool_result', call_id: 'cx_1', success: true }));

  assert.equal(deriveSessionTraceSummary(completeId, db).coverage.tool_outcome_coverage, 'complete');

  const partialId = '019a0000-0000-7000-8000-000000000402';
  insertSession.run(partialId, 'codex-jsonl', 'delta', null, 'Unified partial', at(5, 11), at(5, 11, 5));
  insertItem.run(partialId, 0, 'cx_p1', 'tool_call', 'success', JSON.stringify({ tool_name: 'exec_command' }), at(5, 11, 1));
  insertItem.run(partialId, 1, 'cx_p1', 'tool_result', 'completed', JSON.stringify({ content: 'ok', outcome: 'unrecorded' }), at(5, 11, 2));
  insertItem.run(partialId, 2, 'cx_p2', 'tool_call', 'success', JSON.stringify({ tool_name: 'exec_command' }), at(5, 11, 3));
  insertItem.run(partialId, 3, 'cx_p2', 'tool_result', 'completed', JSON.stringify({ content: 'ok', outcome: 'unrecorded' }), at(5, 11, 4));
  insertOtelEvent.run('ev-cov-p1', partialId, 'error', at(5, 11, 2), JSON.stringify({ otel_event_name: 'codex.tool_result', call_id: 'cx_p1', success: false }));

  assert.equal(deriveSessionTraceSummary(partialId, db).coverage.tool_outcome_coverage, 'partial');

  const rolloutOnlyUuid = '019a0000-0000-7000-8000-000000000403';
  insertSession.run(rolloutOnlyUuid, 'codex-jsonl', 'delta', null, 'Rollout only', at(5, 12), at(5, 12, 5));
  insertItem.run(rolloutOnlyUuid, 0, 'cx_r1', 'tool_call', 'success', JSON.stringify({ tool_name: 'exec_command' }), at(5, 12, 1));
  insertItem.run(rolloutOnlyUuid, 1, 'cx_r1', 'tool_result', 'completed', JSON.stringify({ content: 'ok', outcome: 'unrecorded' }), at(5, 12, 2));

  assert.equal(deriveSessionTraceSummary(rolloutOnlyUuid, db).coverage.tool_outcome_coverage, 'unrecorded');
});

test('gitToolCalls extracts only result output from Codex OTEL events and ignores PR URLs in tool arguments', () => {
  const repoRoot = path.join(tempDir, 'repo-pr-args');
  db.prepare("INSERT INTO git_repos (root, last_scanned_at, github_repo) VALUES (?, ?, 'owner/gamma')").run(repoRoot, at(6, 23));

  const uuid = '019a0000-0000-7000-8000-000000000501';
  insertSession.run(uuid, 'codex-jsonl', 'gamma', repoRoot, 'PR body references old PR', at(6, 10), at(6, 10, 30));

  const m0 = Number(insertMessage.run(uuid, 0, at(6, 10, 1)).lastInsertRowid);
  insertToolCall.run(
    m0,
    uuid,
    'exec_command',
    'call_pr_with_ref',
    JSON.stringify({ cmd: 'gh pr create --body "Follow-up to https://github.com/owner/gamma/pull/10"' }),
  );
  insertOtelEvent.run(
    'ev-pr-with-ref',
    uuid,
    'success',
    at(6, 10, 1, 2),
    JSON.stringify({
      otel_event_name: 'codex.tool_result',
      call_id: 'call_pr_with_ref',
      arguments: JSON.stringify({ cmd: 'gh pr create --body "Follow-up to https://github.com/owner/gamma/pull/10"' }),
      output: 'https://github.com/owner/gamma/pull/99\n',
      success: true,
    }),
  );

  const m1 = Number(insertMessage.run(uuid, 1, at(6, 10, 2)).lastInsertRowid);
  insertToolCall.run(
    m1,
    uuid,
    'exec_command',
    'call_pr_empty_output',
    JSON.stringify({ cmd: 'gh pr create --body "Refs https://github.com/owner/gamma/pull/11"' }),
  );
  insertItem.run(uuid, 1, 'call_pr_empty_output', 'tool_result', 'completed', JSON.stringify({ content: '', outcome: 'unrecorded' }), at(6, 10, 2, 2));
  insertOtelEvent.run(
    'ev-pr-empty-output',
    uuid,
    'success',
    at(6, 10, 2, 2),
    JSON.stringify({
      otel_event_name: 'codex.tool_result',
      call_id: 'call_pr_empty_output',
      arguments: JSON.stringify({ cmd: 'gh pr create --body "Refs https://github.com/owner/gamma/pull/11"' }),
      output: '',
      success: true,
    }),
  );

  const sessionGit = queries.getSessionGitActivity(uuid);
  assert.deepEqual(sessionGit.pull_requests.map(pr => pr.number), [99]);
});

test('toolOutcomesByAgent deduplicates Codex outcomes per call so transcript-only errors survive alongside OTEL events', () => {
  const uuid = '019a0000-0000-7000-8000-000000000601';
  insertSession.run(uuid, 'codex-jsonl', 'epsilon', null, 'Mixed OTEL and transcript error', at(10, 10), at(10, 10, 10));

  insertOtelEvent.run(
    'ev-mixed-1',
    uuid,
    'success',
    at(10, 10, 1),
    JSON.stringify({ otel_event_name: 'codex.tool_result', call_id: 'call_otel_ok', success: true }),
  );
  insertItem.run(
    uuid,
    0,
    'call_otel_ok:result',
    'tool_result',
    'success',
    JSON.stringify({ call_id: 'call_otel_ok', output: 'ok' }),
    at(10, 10, 1),
  );
  insertItem.run(
    uuid,
    1,
    'call_transcript_err',
    'tool_result',
    'error',
    JSON.stringify({ content: 'ENOENT: missing SKILL.md', is_error: true }),
    at(10, 10, 2),
  );

  const codex = queries.getAnalyticsHeadlines({ date_from: '2026-07-10', date_to: '2026-07-10', agent: 'codex' })
    .tool_errors.find(entry => entry.agent === 'codex');
  assert.deepEqual(codex, { agent: 'codex', results: 2, errors: 1, rate: 0.5, prior_rate: null });
});

test('Codex OTEL tool-result reads seek the tool-result index with or without planner statistics', () => {
  for (let i = 0; i < 40; i += 1) {
    insertOtelEvent.run(
      `ev-plan-noise-${i}`,
      `019a0000-0000-7000-8000-00000000${String(700 + i).padStart(4, '0')}`,
      'success',
      at(11, 10, i % 50),
      JSON.stringify({ otel_event_name: 'codex.tool_result', call_id: `call-noise-${i}`, success: true }),
    );
  }

  const capturePlans = (): string[] => {
    const prepare = db.prepare;
    const plans: string[] = [];
    Object.defineProperty(db, 'prepare', {
      configurable: true,
      value: (sql: string) => {
        const stmt = prepare.call(db, sql);
        if (sql.includes('codex.tool_result')) {
          const all = stmt.all.bind(stmt);
          Object.defineProperty(stmt, 'all', {
            value: (...args: unknown[]) => {
              const detail = (prepare.call(db, `EXPLAIN QUERY PLAN ${sql}`).all(...args) as Array<{ detail: string }>)
                .map(row => row.detail)
                .join(' | ');
              plans.push(detail);
              return all(...args);
            },
          });
        }
        return stmt;
      },
    });
    try {
      queries.getAnalyticsHeadlines({ date_from: '2026-07-02', date_to: '2026-07-02', agent: 'codex' });
      queries.getSessionFriction('019a0000-0000-7000-8000-000000000201');
      queries.getSessionGitActivity('019a0000-0000-7000-8000-000000000301');
    } finally {
      Object.defineProperty(db, 'prepare', { value: prepare, configurable: true });
    }
    return plans;
  };

  const states: Array<[string, () => void]> = [
    ['no statistics', () => db.exec('DROP TABLE IF EXISTS sqlite_stat1; ANALYZE sqlite_schema;')],
    ['ANALYZE', () => db.exec('ANALYZE')],
    ['ANALYZE run before the index existed', () => db.exec(`
      ANALYZE;
      DELETE FROM sqlite_stat1 WHERE idx = 'idx_events_codex_tool_results';
      ANALYZE sqlite_schema;
    `)],
  ];
  for (const [state, prepareState] of states) {
    prepareState();
    const plans = capturePlans();
    assert.ok(plans.length >= 3, `${state}: expected at least 3 OTEL event queries, captured ${plans.length}`);
    for (const plan of plans) {
      assert.match(plan, /SEARCH events USING INDEX idx_events_codex_tool_results \(session_id=\?/, `${state}: ${plan}`);
      assert.doesNotMatch(plan, /idx_events_event_type|idx_events_agent_event_covering|idx_events_session_reconcile/, `${state}: ${plan}`);
    }
  }
});

test('a Codex OTEL tool event with malformed metadata is stored and left out of tool outcomes', () => {
  const params = { date_from: '2026-07-10', date_to: '2026-07-10', agent: 'codex' };
  const before = queries.getAnalyticsHeadlines(params).tool_errors;
  const session = db.prepare(`
    SELECT session_id FROM events WHERE agent_type = 'codex' AND source = 'otel' AND client_timestamp LIKE '2026-07-10%' LIMIT 1
  `).pluck().get() as string;
  insertOtelEvent.run('ev-malformed-metadata', session, 'error', at(10, 11), '{"otel_event_name":"codex.tool_result",');
  assert.equal(db.prepare("SELECT COUNT(*) FROM events WHERE event_id = 'ev-malformed-metadata'").pluck().get(), 1);
  assert.deepEqual(queries.getAnalyticsHeadlines(params).tool_errors, before);
  db.prepare("DELETE FROM events WHERE event_id = 'ev-malformed-metadata'").run();
});

test('a store without the tool-result index reads the same Codex outcomes through the session index', () => {
  const params = { date_from: '2026-07-10', date_to: '2026-07-10', agent: 'codex' };
  const indexed = queries.getAnalyticsHeadlines(params).tool_errors;
  db.exec('DROP INDEX idx_events_codex_tool_results');
  forgetEventsIndexes(db);
  try {
    assert.deepEqual(queries.getAnalyticsHeadlines(params).tool_errors, indexed);
    assert.ok(indexed.length > 0);
  } finally {
    initSchema();
  }
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'idx_events_codex_tool_results'").get());
});
