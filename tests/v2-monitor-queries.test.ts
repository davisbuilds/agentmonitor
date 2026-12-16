import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';

import type { closeDb as closeDbType, getDb as getDbType } from '../src/db/connection.js';
import type {
  getLiveSession as getLiveSessionType,
  getMonitorSessionWithEvents as getMonitorSessionWithEventsType,
  getMonitorStats as getMonitorStatsType,
  getMonitorToolStats as getMonitorToolStatsType,
  listMonitorEvents as listMonitorEventsType,
  listMonitorSessions as listMonitorSessionsType,
} from '../src/db/v2-queries.js';

let tempDir = '';
let closeDb: typeof closeDbType;
let getDb: typeof getDbType;
let getMonitorToolStats: typeof getMonitorToolStatsType;
let listMonitorSessions: typeof listMonitorSessionsType;
let listMonitorEvents: typeof listMonitorEventsType;
let getMonitorStats: typeof getMonitorStatsType;
let getLiveSession: typeof getLiveSessionType;
let getMonitorSessionWithEvents: typeof getMonitorSessionWithEventsType;
let monitorDate = '';
let monitorSince = '';
let monitorUntil = '';

function sqliteDateTime(date: string, time: string): string {
  return `${date} ${time}`;
}

before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-v2-monitor-queries-'));
  process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'test.db');
  process.env.AGENTMONITOR_SESSION_TIMEOUT = '1000000';

  const { initSchema } = await import('../src/db/schema.js');
  const dbModule = await import('../src/db/connection.js');
  const queries = await import('../src/db/v2-queries.js');
  closeDb = dbModule.closeDb;
  getDb = dbModule.getDb;
  getMonitorToolStats = queries.getMonitorToolStats;
  listMonitorSessions = queries.listMonitorSessions;
  listMonitorEvents = queries.listMonitorEvents;
  getMonitorStats = queries.getMonitorStats;
  getLiveSession = queries.getLiveSession;
  getMonitorSessionWithEvents = queries.getMonitorSessionWithEvents;
  initSchema();

  const db = getDb();
  monitorDate = new Date().toISOString().slice(0, 10);
  monitorSince = `${monitorDate}T00:00:00Z`;
  monitorUntil = `${monitorDate}T23:59:59Z`;
  const monitorAStartedAt = `${monitorDate}T12:00:00Z`;
  const monitorALastEventAt = `${monitorDate}T12:10:00Z`;
  const monitorBStartedAt = `${monitorDate}T13:00:00Z`;
  const monitorBLastEventAt = `${monitorDate}T13:10:00Z`;
  const event1CreatedAt = sqliteDateTime(monitorDate, '12:01:00');
  const event2CreatedAt = sqliteDateTime(monitorDate, '12:02:00');
  const event3CreatedAt = sqliteDateTime(monitorDate, '13:02:00');

  db.exec(`
    INSERT INTO agents (id, agent_type, name) VALUES
      ('codex-default', 'codex', 'Codex'),
      ('claude-default', 'claude_code', 'Claude')
  `);

  db.prepare(`
    INSERT INTO sessions (
      id, agent_id, agent_type, project, branch, status, started_at, last_event_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'monitor-a', 'codex-default', 'codex', 'alpha', 'main', 'active', monitorAStartedAt, monitorALastEventAt,
    'monitor-b', 'claude-default', 'claude_code', 'alpha', 'main', 'idle', monitorBStartedAt, monitorBLastEventAt,
  );

  db.prepare(`
    INSERT INTO events (
      event_id, session_id, agent_type, event_type, tool_name, status, tokens_in, tokens_out,
      branch, project, duration_ms, created_at, metadata, model, cost_usd, source
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?),
      (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?),
      (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'evt-monitor-1', 'monitor-a', 'codex', 'tool_use', 'apply_patch', 'success', 100, 20,
    'main', 'alpha', 1200, event1CreatedAt,
    '{"file_path":"src/app.ts","lines_added":3,"lines_removed":1}', 'gpt-5.5', 0.25, 'api',
    'evt-monitor-2', 'monitor-a', 'codex', 'tool_use', 'apply_patch', 'error', 50, 5,
    'main', 'alpha', 3000, event2CreatedAt,
    '{"file_path":"src/app.ts","lines_added":2,"lines_removed":0}', 'gpt-5.5', 0.10, 'otel',
    'evt-monitor-3', 'monitor-b', 'claude_code', 'tool_use', 'Read', 'success', 80, 10,
    'main', 'alpha', 500, event3CreatedAt,
    '{}', 'claude-sonnet-4-5', 0.05, 'api',
  );
});

after(() => {
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('monitor tool stats aggregate errors, duration, and per-agent counts', () => {
  const tools = getMonitorToolStats({ project: 'alpha', date_from: '2026-06-01' });
  const patch = tools.find(tool => tool.tool_name === 'apply_patch');

  assert.ok(patch);
  assert.equal(patch.total_calls, 2);
  assert.equal(patch.error_count, 1);
  assert.equal(patch.error_rate, 0.5);
  assert.equal(patch.avg_duration_ms, 2100);
  assert.deepEqual(patch.by_agent, { codex: 2 });
});

test('monitor session and event queries apply filters, limits, and rollups', () => {
  const sessions = listMonitorSessions({
    project: 'alpha',
    exclude_status: 'ended',
    agent: 'codex',
    date_from: monitorDate,
    date_to: monitorDate,
    limit: 0,
  });
  assert.equal(sessions.total, 1);
  assert.equal(sessions.sessions[0]?.id, 'monitor-a');
  assert.equal(sessions.sessions[0]?.event_count, 2);
  assert.equal(sessions.sessions[0]?.files_edited, 1);
  assert.equal(sessions.sessions[0]?.lines_added, 5);
  assert.equal(sessions.sessions[0]?.lines_removed, 1);

  const events = listMonitorEvents({
    agent: 'codex',
    event_type: 'tool_use',
    tool_name: 'apply_patch',
    session_id: 'monitor-a',
    branch: 'main',
    model: 'gpt-5.5',
    source: 'otel',
    since: monitorSince,
    until: monitorUntil,
    limit: 5,
    offset: 0,
  });
  assert.equal(events.total, 1);
  assert.equal(events.events[0]?.event_id, 'evt-monitor-2');

  const stats = getMonitorStats({ agent: 'codex', since: monitorSince });
  assert.equal(stats.total_events, 2);
  assert.equal(stats.tool_breakdown.apply_patch, 2);
  assert.equal(stats.total_cost_usd, 0.35);
});

test('monitor sessions carry the browsing session title, occupancy, and projection contract', () => {
  const db = getDb();
  assert.equal(fs.realpathSync(db.name), fs.realpathSync(path.join(tempDir, 'test.db')));
  db.prepare(`
    INSERT INTO browsing_sessions (
      id, agent, project, first_message, title, parent_session_id, integration_mode, fidelity,
      context_used_tokens, context_window_tokens
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('monitor-a', 'codex', 'alpha', 'Fix the parser', 'Parser repair', 'parent-a', 'codex-jsonl', 'full', 64_000, 256_000);

  const enriched = {
    title: 'Parser repair',
    first_message: 'Fix the parser',
    context_used_tokens: 64_000,
    context_window_tokens: 256_000,
    context_pct: 25,
    integration_mode: 'codex-jsonl',
    fidelity: 'full',
    parent_session_id: 'parent-a',
  };
  const bare = {
    title: null,
    first_message: null,
    context_used_tokens: null,
    context_window_tokens: null,
    context_pct: null,
    integration_mode: null,
    fidelity: null,
    parent_session_id: null,
  };
  const pick = (row: Record<string, unknown> | undefined) => Object.fromEntries(
    Object.keys(enriched).map(key => [key, row?.[key]]),
  );

  const { sessions } = listMonitorSessions({ limit: 0 });
  assert.deepEqual(pick(sessions.find(s => s.id === 'monitor-a') as unknown as Record<string, unknown>), enriched);
  assert.deepEqual(pick(sessions.find(s => s.id === 'monitor-b') as unknown as Record<string, unknown>), bare);

  assert.deepEqual(pick(getMonitorSessionWithEvents('monitor-a', 0).session as unknown as Record<string, unknown>), enriched);
  assert.deepEqual(pick(getMonitorSessionWithEvents('monitor-b', 0).session as unknown as Record<string, unknown>), bare);

  db.prepare('UPDATE browsing_sessions SET context_window_tokens = NULL WHERE id = ?').run('monitor-a');
  const unknownWindow = getMonitorSessionWithEvents('monitor-a', 0).session;
  assert.equal(unknownWindow?.context_pct, null);
  assert.equal(unknownWindow?.context_used_tokens, 64_000);
  db.prepare('DELETE FROM browsing_sessions WHERE id = ?').run('monitor-a');
});

test('monitor sessions count Antigravity file-edit tools and PascalCase file path keys', () => {
  const db = getDb();
  assert.equal(fs.realpathSync(db.name), fs.realpathSync(path.join(tempDir, 'test.db')));
  const startedAt = `${monitorDate}T14:00:00Z`;
  const lastEventAt = `${monitorDate}T14:10:00Z`;
  const createdAt = sqliteDateTime(monitorDate, '14:05:00');
  db.prepare("INSERT OR IGNORE INTO agents (id, agent_type, name) VALUES ('agr-default', 'antigravity', 'Antigravity')").run();
  db.prepare(`
    INSERT INTO sessions (id, agent_id, agent_type, project, branch, status, started_at, last_event_at)
    VALUES ('monitor-agr', 'agr-default', 'antigravity', 'alpha', 'main', 'active', ?, ?)
  `).run(startedAt, lastEventAt);
  const ins = db.prepare(`
    INSERT INTO events (
      event_id, session_id, agent_type, event_type, tool_name, status, tokens_in, tokens_out,
      branch, project, duration_ms, created_at, metadata, model, cost_usd, source
    ) VALUES (?, 'monitor-agr', 'antigravity', 'tool_use', ?, 'success', 10, 5, 'main', 'alpha', 100, ?, ?, 'gemini-4-neon', 0.01, 'import')
  `);
  ins.run('evt-agr-1', 'edit_file', createdAt, JSON.stringify({ Path: '/repo/a.ts' }));
  ins.run('evt-agr-2', 'write_file', createdAt, JSON.stringify({ Path: '/repo/a.ts' }));
  ins.run('evt-agr-3', 'write_to_file', createdAt, JSON.stringify({ TargetFile: '/repo/b.ts' }));
  ins.run('evt-agr-4', 'replace_file_content', createdAt, JSON.stringify({ TargetFile: '/repo/c.ts' }));
  ins.run('evt-agr-5', 'multi_replace_file_content', createdAt, JSON.stringify({ TargetFile: '/repo/d.ts' }));
  ins.run('evt-agr-6', 'file_change', createdAt, JSON.stringify({ AbsolutePath: '/repo/e.ts' }));
  ins.run('evt-agr-7', 'code_action', createdAt, JSON.stringify({ file_path: '/repo/f.ts' }));
  ins.run('evt-agr-8', 'read_file', createdAt, JSON.stringify({ Path: '/repo/ignored.ts' }));

  try {
    const listed = listMonitorSessions({ agent: 'antigravity', project: 'alpha', limit: 0 });
    assert.equal(listed.total, 1);
    assert.equal(listed.sessions[0]?.files_edited, 6);

    const detail = getMonitorSessionWithEvents('monitor-agr', 10);
    assert.equal(detail.session?.files_edited, 6);
  } finally {
    db.prepare("DELETE FROM events WHERE session_id = 'monitor-agr'").run();
    db.prepare("DELETE FROM sessions WHERE id = 'monitor-agr'").run();
  }
});

test('getLiveSession attaches trace_coverage from session_trace_summary', () => {
  const db = getDb();
  assert.equal(fs.realpathSync(db.name), fs.realpathSync(path.join(tempDir, 'test.db')));
  const sessionId = 'live-trace-coverage-1';
  const coverage = {
    source_kinds: ['antigravity-transcript'],
    transcript_coverage: 'full',
    usage_coverage: 'complete',
    tool_outcome_coverage: 'complete',
    prompt_coverage: 'complete',
    subagent_coverage: 'complete',
    compaction_coverage: 'complete',
  };
  try {
    db.prepare(`
      INSERT INTO browsing_sessions (id, agent, integration_mode, fidelity, started_at)
      VALUES (?, 'antigravity', 'antigravity-transcript', 'full', '2026-07-01T10:00:00.000Z')
    `).run(sessionId);
    assert.equal(getLiveSession(sessionId)?.trace_coverage, null);

    db.prepare(`
      INSERT INTO session_trace_summary (
        session_id, trace_id, agent_type, coverage_json, projection_version
      ) VALUES (?, 'trace-live-1', 'antigravity', ?, 'v1')
    `).run(sessionId, JSON.stringify(coverage));
    assert.deepEqual(getLiveSession(sessionId)?.trace_coverage, coverage);
  } finally {
    db.prepare('DELETE FROM session_trace_summary WHERE session_id = ?').run(sessionId);
    db.prepare('DELETE FROM browsing_sessions WHERE id = ?').run(sessionId);
  }
});
