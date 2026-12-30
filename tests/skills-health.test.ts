import assert from 'node:assert/strict';
import { once } from 'node:events';
import test, { before, after } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { Database } from 'better-sqlite3';
import type { SkillHealthRow } from '../src/api/v2/types.ts';

let db: Database;
let closeDb: () => void;
let getAnalyticsSkillsDaily: (params?: Record<string, unknown>) => Array<{
  date: string;
  total: number;
  skills: Array<{ skill_name: string; count: number }>;
}>;
let getAnalyticsSkillsHealth: (params?: Record<string, unknown>) => SkillHealthRow[];
let getAnalyticsSkillConsultations: (params?: Record<string, unknown>) => {
  byHarness: unknown[];
  comparability: unknown;
};
let getAnalyticsSkillHealthParts: (params?: Record<string, unknown>) => {
  data: SkillHealthRow[];
  consultations: {
    byHarness: unknown[];
    comparability: unknown;
  };
};
let server: Server;
let baseUrl: string;
let catalogRoot: string;
let tempDir = '';

function makeCatalogSkill(root: string, name: string, version: string | null): void {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  const frontmatter = version ? `name: ${name}\nversion: ${version}` : `name: ${name}`;
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\n${frontmatter}\n---\n\n# ${name}\n`);
}

function insertSession(id: string, agent: string, integrationMode: string | null = null): void {
  db.prepare(
    `INSERT INTO browsing_sessions (id, agent, project, started_at, integration_mode)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(id, agent, 'proj', '2026-07-01T09:00:00Z', integrationMode);
}

function insertMessage(sessionId: string, ordinal: number, role: string, content: string, timestamp: string): number {
  const info = db.prepare(
    `INSERT INTO messages (session_id, ordinal, role, content, timestamp) VALUES (?, ?, ?, ?, ?)`,
  ).run(sessionId, ordinal, role, content, timestamp);
  return Number(info.lastInsertRowid);
}

function insertToolCall(messageId: number, sessionId: string, toolName: string, inputJson: string): void {
  db.prepare(
    `INSERT INTO tool_calls (message_id, session_id, tool_name, input_json) VALUES (?, ?, ?, ?)`,
  ).run(messageId, sessionId, toolName, inputJson);
}

function insertSnapshot(name: string, version: string | null, first: string, last: string): void {
  db.prepare(
    `INSERT INTO skill_catalog_snapshots (name, version, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?)`,
  ).run(name, version, first, last);
}

const skillCall = (skill: string) =>
  JSON.stringify([{ type: 'tool_use', name: 'Skill', input: { skill } }]);
const toolResult = (body: string) =>
  JSON.stringify([{ type: 'tool_result', tool_use_id: 'x', content: body }]);
const userText = (text: string) => JSON.stringify([{ type: 'text', text }]);

/** An explicit Skill invocation followed by its tool_result and then a final user turn. */
function seedInvocation(
  sessionId: string,
  skill: string,
  finalUserContent: string,
  ts = '2026-07-01T10:00:00Z',
): void {
  insertSession(sessionId, 'claude');
  const msgId = insertMessage(sessionId, 0, 'assistant', skillCall(skill), ts);
  insertToolCall(msgId, sessionId, 'Skill', JSON.stringify({ skill }));
  insertMessage(sessionId, 1, 'user', toolResult(`${skill} body`), ts);
  insertMessage(sessionId, 2, 'user', finalUserContent, ts);
}

before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-health-'));
  process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'test.db');

  catalogRoot = path.join(tempDir, 'catalog');
  makeCatalogSkill(catalogRoot, 'write-spec', '1.0.0');
  makeCatalogSkill(catalogRoot, 'test-strategy', '1.0.0');
  makeCatalogSkill(catalogRoot, 'never-used', '2.0.0');
  makeCatalogSkill(catalogRoot, 'diagnose', '1.0.0');
  makeCatalogSkill(catalogRoot, 'first-principles', '1.0.0');
  makeCatalogSkill(catalogRoot, '_review', '1.0.0');
  makeCatalogSkill(catalogRoot, 'bumped', '2.0.0');
  process.env.AGENTMONITOR_SKILL_CATALOG_DIRS = catalogRoot;

  const { initSchema } = await import('../src/db/schema.js');
  const dbModule = await import('../src/db/connection.js');
  initSchema();
  db = dbModule.getDb();
  closeDb = dbModule.closeDb;
  ({
    getAnalyticsSkillsDaily,
    getAnalyticsSkillsHealth,
    getAnalyticsSkillConsultations,
    getAnalyticsSkillHealthParts,
  } = await import('../src/db/v2-queries.js'));

  insertSnapshot('write-spec', '1.0.0', '2026-06-01T00:00:00Z', '2026-07-31T00:00:00Z');
  insertSnapshot('bumped', '1.0.0', '2026-06-01T00:00:00Z', '2026-06-30T00:00:00Z');
  insertSnapshot('bumped', '2.0.0', '2026-07-01T00:00:00Z', '2026-07-31T00:00:00Z');
  seedInvocation('s-bumped', 'bumped', userText('ok'), '2026-06-15T10:00:00Z');

  seedInvocation('s-misfire', 'write-spec', userText('[Request interrupted by user]'));
  seedInvocation('s-clean', 'test-strategy', userText('thanks, do the next thing'));
  db.prepare(
    `UPDATE browsing_sessions SET project = 'claude-only' WHERE id = 's-clean'`,
  ).run();
  seedInvocation('s-ghost', 'ghost-skill', userText('ok continue'));

  insertSession('s-codex', 'codex', 'codex-jsonl');
  const codexMsg = insertMessage('s-codex', 0, 'assistant', '[]', '2026-07-02T10:00:00Z');
  insertToolCall(
    codexMsg,
    's-codex',
    'exec_command',
    JSON.stringify({ cmd: 'cat ~/.codex/skills/deep-research/SKILL.md' }),
  );

  // WHY: Codex changed the captured tool name. Both transcript and event views need the new spelling
  // to see the same invocation.
  insertSession('s-codex-exec', 'codex', 'codex-jsonl');
  const codexExecMsg = insertMessage('s-codex-exec', 0, 'assistant', '[]', '2026-07-03T10:00:00Z');
  insertToolCall(
    codexExecMsg,
    's-codex-exec',
    'exec',
    JSON.stringify({ cmd: 'cat ~/.agents/skills/diagnose/SKILL.md' }),
  );
  db.prepare(`
    INSERT INTO events (
      event_id, session_id, agent_type, event_type, tool_name, status, project,
      created_at, client_timestamp, metadata, source
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'codex-exec-skill-event',
    'codex-exec-event-session',
    'codex',
    'tool_use',
    'exec',
    'success',
    'proj',
    '2026-07-04 10:00:00',
    '2026-07-04T10:00:00Z',
    JSON.stringify({ arguments: { cmd: 'cat ~/.agents/skills/first-principles/SKILL.md' } }),
    'otel',
  );

  insertSession('s-codex-shell-variable', 'codex', 'codex-jsonl');
  const shellVariableMsg = insertMessage(
    's-codex-shell-variable', 0, 'assistant', '[]', '2026-07-05T10:00:00Z',
  );
  insertToolCall(
    shellVariableMsg,
    's-codex-shell-variable',
    'exec_command',
    JSON.stringify({
      cmd: 'for skill in diagnose; do cat "/skills/$skill/SKILL.md"; done; cat /skills/*/SKILL.md',
    }),
  );

  const fallbackUuid = '019d0000-0000-0000-0000-000000000002';
  const fallbackSessionId = `rollout-2026-07-06T10-00-00-${fallbackUuid}`;
  insertSession(fallbackSessionId, 'codex', 'codex-jsonl');
  const fallbackMessage = insertMessage(
    fallbackSessionId, 0, 'assistant', '[]', '2026-07-06T10:00:00Z',
  );
  insertToolCall(
    fallbackMessage,
    fallbackSessionId,
    'exec',
    JSON.stringify({ cmd: 'cat ~/.agents/skills/jsonl-fallback/SKILL.md' }),
  );
  db.prepare(`
    INSERT INTO events (
      event_id, session_id, agent_type, event_type, tool_name, status, project,
      created_at, client_timestamp, metadata, source
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'codex-placeholder-skill-event',
    fallbackUuid,
    'codex',
    'tool_use',
    'exec',
    'success',
    'proj',
    '2026-07-06 10:00:00',
    '2026-07-06T10:00:00Z',
    JSON.stringify({ arguments: { cmd: 'cat /skills/$skill/SKILL.md' } }),
    'otel',
  );

  insertSession('s-codex-underscore-skill', 'codex', 'codex-jsonl');
  const underscoreMessage = insertMessage(
    's-codex-underscore-skill', 0, 'assistant', '[]', '2026-07-07T10:00:00Z',
  );
  insertToolCall(
    underscoreMessage,
    's-codex-underscore-skill',
    'exec',
    JSON.stringify({ cmd: 'cat ~/.agents/skills/_review/SKILL.md' }),
  );

  // WHY: A later OTEL row outside the requested window cannot suppress the in-window transcript
  // fallback.
  const dateFallbackUuid = '019d0000-0000-0000-0000-000000000003';
  const dateFallbackSessionId = `rollout-2026-07-08T10-00-00-${dateFallbackUuid}`;
  insertSession(dateFallbackSessionId, 'codex', 'codex-jsonl');
  const dateFallbackMessage = insertMessage(
    dateFallbackSessionId, 0, 'assistant', '[]', '2026-07-08T10:00:00Z',
  );
  insertToolCall(
    dateFallbackMessage,
    dateFallbackSessionId,
    'exec',
    JSON.stringify({ cmd: 'cat ~/.agents/skills/date-filter-fallback/SKILL.md' }),
  );
  db.prepare(`
    INSERT INTO events (
      event_id, session_id, agent_type, event_type, tool_name, status, project,
      created_at, client_timestamp, metadata, source
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'codex-out-of-window-concrete-event',
    dateFallbackUuid,
    'codex',
    'tool_use',
    'exec',
    'success',
    'proj',
    '2026-07-20 10:00:00',
    '2026-07-20T10:00:00Z',
    JSON.stringify({ arguments: { cmd: 'cat ~/.agents/skills/date-filter-fallback/SKILL.md' } }),
    'otel',
  );

  const { createApp } = await import('../src/app.js');
  const app = createApp();
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}`;
});

after(() => {
  server?.close();
  closeDb?.();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
});

function rowsByName(): Map<string, SkillHealthRow> {
  return new Map(getAnalyticsSkillsHealth().map(r => [r.name, r]));
}

test('counts an interrupted invocation as a misfire and attributes the installed version', () => {
  const row = rowsByName().get('write-spec');
  assert.ok(row);
  assert.equal(row.invocations, 1);
  assert.equal(row.version, '1.0.0');
  assert.equal(row.versionApproximate, false);
  assert.equal(row.misfires, 1);
  assert.equal(row.misfireRate, 1);
  assert.equal(row.neverFired, false);
});

test('an interrupt after the skill instructions Claude adds is still a misfire', () => {
  const bodies = [
    userText('Base directory for this skill: /skills/write-plan\n\nPlan the work.'),
    JSON.stringify([{ type: 'text', text: 'Plan the work.', injected: true }]),
  ];
  bodies.forEach((body, index) => {
    const session = `s-body-${index}`;
    const skill = `body-skill-${index}`;
    seedInvocation(session, skill, body);
    insertMessage(session, 3, 'user', userText('[Request interrupted by user]'), '2026-07-01T10:00:05Z');
    assert.equal(getAnalyticsSkillsHealth().find(row => row.name === skill)?.misfires, 1);
    db.prepare('DELETE FROM tool_calls WHERE session_id = ?').run(session);
    db.prepare('DELETE FROM messages WHERE session_id = ?').run(session);
    db.prepare('DELETE FROM browsing_sessions WHERE id = ?').run(session);
  });
});

test('does not count a clean invocation as a misfire', () => {
  const row = rowsByName().get('test-strategy');
  assert.ok(row);
  assert.equal(row.invocations, 1);
  assert.equal(row.misfires, 0);
  assert.equal(row.misfireRate, 0);
});

test('counts a Codex invocation but marks it misfire-ineligible', () => {
  const row = rowsByName().get('deep-research');
  assert.ok(row);
  assert.equal(row.invocations, 1);
  assert.equal(row.misfireEligible, 0);
  assert.equal(row.misfires, null);
  assert.equal(row.misfireRate, null);
});

test('counts newer Codex exec skill reads from JSONL and live events', () => {
  const health = rowsByName();
  assert.equal(health.get('diagnose')?.invocations, 1);
  assert.equal(health.get('first-principles')?.invocations, 1);

  const daily = getAnalyticsSkillsDaily({ date_from: '2026-07-03', date_to: '2026-07-04' });
  const byDate = new Map(daily.map(day => [day.date, day]));
  assert.deepEqual(byDate.get('2026-07-03')?.skills, [{ skill_name: 'diagnose', count: 1 }]);
  assert.deepEqual(byDate.get('2026-07-04')?.skills, [{ skill_name: 'first-principles', count: 1 }]);
});

test('does not count shell-variable or glob SKILL.md paths as skill invocations', () => {
  const inferredPlaceholders = [...rowsByName().keys()].filter(name => name === '$skill' || name === '*');
  assert.deepEqual(inferredPlaceholders, []);
  assert.deepEqual(
    getAnalyticsSkillsDaily({ date_from: '2026-07-05', date_to: '2026-07-05' }),
    [],
  );
});

test('uses the JSONL skill read when matching OTEL events contain no concrete skill', () => {
  assert.equal(rowsByName().get('jsonl-fallback')?.invocations, 1);
  assert.deepEqual(
    getAnalyticsSkillsDaily({ date_from: '2026-07-06', date_to: '2026-07-06' }),
    [{ date: '2026-07-06', total: 1, skills: [{ skill_name: 'jsonl-fallback', count: 1 }] }],
  );
});

test('counts concrete skill directory names that begin with an underscore', () => {
  assert.equal(rowsByName().get('_review')?.invocations, 1);
  assert.deepEqual(
    getAnalyticsSkillsDaily({ date_from: '2026-07-07', date_to: '2026-07-07' }),
    [{ date: '2026-07-07', total: 1, skills: [{ skill_name: '_review', count: 1 }] }],
  );
});

test('an out-of-window OTEL skill read does not suppress an in-window JSONL fallback', () => {
  const params = { date_from: '2026-07-08', date_to: '2026-07-08' };
  assert.equal(
    getAnalyticsSkillsHealth(params).find(row => row.name === 'date-filter-fallback')?.invocations,
    1,
  );
  assert.deepEqual(
    getAnalyticsSkillsDaily(params),
    [{
      date: '2026-07-08',
      total: 1,
      skills: [{ skill_name: 'date-filter-fallback', count: 1 }],
    }],
  );
});

test('exposes misfireEligible as the denominator behind misfireRate', () => {
  const byName = rowsByName();
  assert.equal(byName.get('write-spec')?.misfireEligible, 1);
  assert.equal(byName.get('test-strategy')?.misfireEligible, 1);
});

test('retains an invocation whose skill is absent from the catalog with a null version', () => {
  const row = rowsByName().get('ghost-skill');
  assert.ok(row);
  assert.equal(row.invocations, 1);
  assert.equal(row.version, null);
  assert.equal(row.neverFired, false);
});

test('emits never-fired rows for installed catalog skills with no invocations', () => {
  const row = rowsByName().get('never-used');
  assert.ok(row);
  assert.equal(row.neverFired, true);
  assert.equal(row.invocations, 0);
  assert.equal(row.version, '2.0.0');
  assert.equal(row.misfireRate, null);
});

test('surfaces a freshly-installed version as never-fired even when an older version has invocations', () => {
  const rows = getAnalyticsSkillsHealth().filter(r => r.name === 'bumped');
  const byVersion = new Map(rows.map(r => [r.version, r]));
  assert.equal(byVersion.get('1.0.0')?.neverFired, false);
  assert.equal(byVersion.get('1.0.0')?.invocations, 1);
  assert.equal(byVersion.get('2.0.0')?.neverFired, true);
  assert.equal(byVersion.get('2.0.0')?.invocations, 0);
});

test('excludes out-of-range invocations but still lists never-fired catalog skills', () => {
  const rows = new Map(
    getAnalyticsSkillsHealth({ date_from: '2026-08-01' }).map(r => [r.name, r]),
  );
  assert.equal(rows.get('write-spec')?.neverFired, true);
  assert.equal(rows.has('ghost-skill'), false);
  assert.equal(rows.get('never-used')?.neverFired, true);
});

test('the batched health path preserves phase-1 and consultation results', () => {
  const params = { date_from: '2026-07-01', date_to: '2026-07-08' };
  const batched = getAnalyticsSkillHealthParts(params);
  const consultations = getAnalyticsSkillConsultations(params);
  assert.deepEqual(batched.data, getAnalyticsSkillsHealth(params));
  assert.deepEqual(batched.consultations.byHarness, consultations.byHarness);
  assert.deepEqual(batched.consultations.comparability, consultations.comparability);
});

test('GET /api/v2/analytics/skills/health returns the daily-style envelope with health rows', async () => {
  const res = await fetch(`${baseUrl}/api/v2/analytics/skills/health`);
  assert.equal(res.status, 200);

  const body = await res.json() as {
    data: Array<SkillHealthRow & {
      compatibilityOnly: boolean;
      crossHarnessComparable: boolean;
    }>;
    coverage: unknown;
    dataSemantics: {
      data: string;
      compatibilityOnly: boolean;
      crossHarnessComparable: boolean;
    };
    consultations: {
      byHarness: Array<{ harness: string }>;
      comparability: { status: string; limitingEvidence: string[] };
    };
  };
  assert.ok(Array.isArray(body.data));
  assert.ok(body.coverage);
  assert.equal(body.dataSemantics.data, 'phase_1_compatibility');
  assert.equal(body.dataSemantics.compatibilityOnly, true);
  assert.equal(body.dataSemantics.crossHarnessComparable, false);
  assert.ok(body.data.length > 0);
  for (const row of body.data) {
    assert.equal(typeof row.name, 'string');
    assert.equal(typeof row.invocations, 'number');
    assert.equal(typeof row.neverFired, 'boolean');
    assert.equal(row.compatibilityOnly, true);
    assert.equal(row.crossHarnessComparable, false);
  }
  assert.deepEqual(
    body.consultations.byHarness.map(harness => harness.harness),
    ['claude', 'codex'],
  );
  assert.deepEqual(body.consultations.comparability, {
    status: 'not_directly_comparable',
    limitingEvidence: ['different_detection_semantics'],
  });

  const byName = new Map(body.data.map(r => [r.name, r]));
  assert.equal(byName.get('write-spec')?.misfireRate, 1);
  assert.equal(byName.get('test-strategy')?.misfireRate, 0);
  assert.equal(byName.get('deep-research')?.misfireRate, null);
  assert.equal(byName.get('never-used')?.neverFired, true);
});

test('GET /api/v2/analytics/skills/health labels a single-harness slice as comparable', async () => {
  const res = await fetch(`${baseUrl}/api/v2/analytics/skills/health?agent=claude`);
  assert.equal(res.status, 200);
  const body = await res.json() as {
    data: Array<{
      compatibilityOnly: boolean;
      crossHarnessComparable: boolean;
    }>;
    dataSemantics: {
      data: string;
      window: string;
      compatibilityOnly: boolean;
      crossHarnessComparable: boolean;
    };
    consultations: {
      byHarness: Array<{ harness: string }>;
      comparability: { status: string; limitingEvidence: string[] };
    };
  };
  assert.ok(body.data.length > 0);
  assert.ok(body.data.every(row =>
    row.compatibilityOnly === false
    && row.crossHarnessComparable === true
  ));
  assert.deepEqual(body.dataSemantics, {
    data: 'phase_1_compatibility',
    window: 'session_start_legacy',
    compatibilityOnly: false,
    crossHarnessComparable: true,
  });
  assert.deepEqual(
    body.consultations.byHarness.map(harness => harness.harness),
    ['claude'],
  );
  assert.deepEqual(body.consultations.comparability, {
    status: 'single_harness',
    limitingEvidence: [],
  });
});

test('GET /api/v2/analytics/skills/health derives labels from an unfiltered single-harness population', async () => {
  const res = await fetch(
    `${baseUrl}/api/v2/analytics/skills/health?project=claude-only`,
  );
  assert.equal(res.status, 200);
  const body = await res.json() as {
    data: Array<{
      compatibilityOnly: boolean;
      crossHarnessComparable: boolean;
    }>;
    dataSemantics: {
      compatibilityOnly: boolean;
      crossHarnessComparable: boolean;
    };
    consultations: {
      comparability: { status: string; limitingEvidence: string[] };
    };
  };
  assert.deepEqual(body.consultations.comparability, {
    status: 'single_harness',
    limitingEvidence: [],
  });
  assert.ok(body.data.length > 0);
  assert.ok(body.data.every(row =>
    row.compatibilityOnly === false
    && row.crossHarnessComparable === true
  ));
  assert.equal(body.dataSemantics.compatibilityOnly, false);
  assert.equal(body.dataSemantics.crossHarnessComparable, true);
});

test('GET /api/v2/analytics/skills/health honors the date range for backfill queries', async () => {
  const res = await fetch(`${baseUrl}/api/v2/analytics/skills/health?date_from=2026-07-01&date_to=2026-07-01`);
  assert.equal(res.status, 200);

  const body = await res.json() as { data: SkillHealthRow[] };
  const byName = new Map(body.data.map(r => [r.name, r]));
  assert.equal(byName.get('write-spec')?.invocations, 1);
  assert.equal(byName.get('deep-research'), undefined);
});

test('health reuses the TTL-scoped catalog scan for never-fired rows', async () => {
  const skillName = 'installed-after-health-refresh';
  const skillDir = path.join(catalogRoot, skillName);
  try {
    const initial = await fetch(`${baseUrl}/api/v2/analytics/skills/health`);
    assert.equal(initial.status, 200);
    makeCatalogSkill(catalogRoot, skillName, '1.0.0');

    const withinTtl = await fetch(`${baseUrl}/api/v2/analytics/skills/health`);
    assert.equal(withinTtl.status, 200);
    const body = await withinTtl.json() as { data: SkillHealthRow[] };
    assert.equal(
      body.data.some(row => row.name === skillName),
      false,
      'a second filesystem scan would expose the newly installed skill inside the TTL',
    );
  } finally {
    fs.rmSync(skillDir, { recursive: true, force: true });
  }
});
