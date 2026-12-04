import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-codex-interruptions-'));
const dbPath = path.join(tempDir, 'test.db');
const catalogDir = path.join(tempDir, 'catalog');
fs.mkdirSync(catalogDir);
process.env.AGENTMONITOR_DB_PATH = dbPath;
process.env.AGENTMONITOR_TIMEZONE = 'UTC';
process.env.AGENTMONITOR_SKILL_CATALOG_DIRS = catalogDir;
const { getDb, closeDb } = await import('../src/db/connection.js');
const { initSchema } = await import('../src/db/schema.js');
const queries = await import('../src/db/v2-queries.js');

after(() => {
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

initSchema();
const db = getDb();
assert.equal(fs.realpathSync(db.name), fs.realpathSync(dbPath));

const ABORTED = '<turn_aborted>\nThe user interrupted the previous turn on purpose. If any tools/commands were aborted, they may have partially executed; verify current state before retrying.\n</turn_aborted>';
const DEVELOPER_COPY = '<turn_aborted>\nThe previous turn was interrupted on purpose. Any running unified exec processes may still be running in the background.\n</turn_aborted>';
const text = (value: string) => JSON.stringify([{ type: 'text', text: value }]);

const session = db.prepare(`INSERT INTO browsing_sessions
  (id, agent, integration_mode, project, title, started_at, message_count, user_message_count, relationship_type)
  VALUES (?, ?, ?, ?, ?, '2026-04-06T09:00:00Z', ?, ?, ?)`);
const message = db.prepare('INSERT INTO messages (session_id, ordinal, role, content, timestamp) VALUES (?, ?, ?, ?, ?)');
const toolCall = db.prepare("INSERT INTO tool_calls (message_id, session_id, tool_name, input_json) VALUES (?, ?, 'Skill', ?)");

function seed(id: string, agent: 'codex' | 'claude', rows: Array<[string, string]>, relationship: string | null = 'conversation'): number[] {
  const users = rows.filter(([role]) => role === 'user').length;
  session.run(id, agent, agent === 'codex' ? 'codex-jsonl' : 'claude-jsonl', id, id, rows.length, users, relationship);
  return rows.map(([role, content], ordinal) => Number(message.run(
    id, ordinal, role, content, `2026-04-06T10:${String(ordinal).padStart(2, '0')}:00Z`,
  ).lastInsertRowid));
}

seed('cx-both', 'codex', [
  ['user', text('port the parser')],
  ['assistant', text('working on it')],
  ['user', text(ABORTED)],
  ['developer', text(DEVELOPER_COPY)],
  ['user', text('carry on, but skip the tests')],
  ['assistant', text('resuming')],
  ['developer', text(DEVELOPER_COPY)],
  ['user', text(`  ${ABORTED}\n`)],
]);
seed('cx-developer', 'codex', [
  ['user', text('summarize the log')],
  ['assistant', text('reading it')],
  ['developer', text(DEVELOPER_COPY)],
  ['user', text('only the errors')],
  ['assistant', text('summary')],
]);
seed('cx-only-aborted', 'codex', [
  ['assistant', text('resumed thread')],
  ['user', text(ABORTED)],
]);
seed('cx-mixed', 'codex', [
  ['user', text(`${ABORTED}\nplease also check the importer`)],
  ['assistant', text('checking')],
  ['user', text(`${ABORTED}\nand the exporter\n${ABORTED}`)],
  ['developer', text(`${DEVELOPER_COPY}\nAlso run the linter before replying.`)],
]);
seed('cl-tagged', 'claude', [
  ['user', text(ABORTED)],
  ['assistant', text('that looks like markup')],
  ['developer', text(DEVELOPER_COPY)],
], null);

const codexSkill = seed('cx-skill', 'codex', [
  ['assistant', '[]'],
  ['user', text(ABORTED)],
  ['user', text('try again')],
]);
toolCall.run(codexSkill[0], 'cx-skill', JSON.stringify({ skill: 'codex-probe' }));
const codexNoticeSkill = seed('cx-skill-notice', 'codex', [
  ['assistant', '[]'],
  ['developer', text(DEVELOPER_COPY)],
  ['user', text('try again')],
]);
toolCall.run(codexNoticeSkill[0], 'cx-skill-notice', JSON.stringify({ skill: 'codex-notice-probe' }));
const claudeSkill = seed('cl-skill', 'claude', [
  ['assistant', '[]'],
  ['developer', text(DEVELOPER_COPY)],
  ['user', text(ABORTED)],
  ['user', text('try again')],
], null);
toolCall.run(claudeSkill[0], 'cl-skill', JSON.stringify({ skill: 'claude-probe' }));

const range = { date_from: '2026-04-01', date_to: '2026-04-30' };
const promptsPerSession: Record<string, number> = {
  'cx-both': 2, 'cx-developer': 2, 'cx-only-aborted': 0, 'cx-mixed': 2, 'cl-tagged': 1,
  'cx-skill': 1, 'cx-skill-notice': 1, 'cl-skill': 2,
};

test('a Codex interruption counts once in friction, opening at its message, from either form', () => {
  assert.deepEqual(queries.getSessionFriction('cx-both'), [{ kind: 'interruptions', count: 2, ordinal: 2 }]);
  assert.deepEqual(queries.getSessionFriction('cx-developer'), [{ kind: 'interruptions', count: 1, ordinal: 2 }]);
  assert.deepEqual(queries.getSessionFriction('cx-only-aborted'), [{ kind: 'interruptions', count: 1, ordinal: 1 }]);
});

test('the marker in another harness or beside other text is not an interruption', () => {
  assert.deepEqual(queries.getSessionFriction('cl-tagged'), []);
  assert.deepEqual(queries.getSessionFriction('cx-mixed'), []);
  const friction = queries.getAnalyticsFriction(range);
  assert.deepEqual(friction.recent.map(row => row.id).sort(),
    ['cx-both', 'cx-developer', 'cx-only-aborted', 'cx-skill', 'cx-skill-notice']);
  assert.equal(friction.interruptions, 5);
});

test('hour-of-week prompt slots do not count an interruption as a prompt', () => {
  for (const [id, prompts] of Object.entries(promptsPerSession)) {
    const grid = queries.getAnalyticsHourOfWeek({ ...range, project: id });
    assert.equal(grid.reduce((sum, cell) => sum + cell.user_message_count, 0), prompts, id);
  }
});

test('session activity buckets do not count an interruption as a user message', () => {
  for (const [id, prompts] of Object.entries(promptsPerSession)) {
    const activity = queries.getSessionActivity(id);
    assert.equal(activity.data.reduce((sum, bucket) => sum + bucket.user_message_count, 0), prompts, id);
  }
});

test('daily activity does not take an interruption as evidence of a conversation', () => {
  const daily = queries.getDailyConversationActivity('2026-04-06', '2026-04-06');
  const codex = Object.fromEntries(daily.data.filter(row => row.agent === 'codex').map(row => [row.classification, row.count]));
  assert.deepEqual(codex, { conversation: 5, unclassified: 1 });
});

test('a skill invocation followed by a Codex interruption misfires; the same text in Claude does not', () => {
  const health = new Map(queries.getAnalyticsSkillsHealth(range).map(row => [row.name, row]));
  const misfire = (name: string) => [health.get(name)?.misfireEligible, health.get(name)?.misfires];
  assert.deepEqual(misfire('codex-probe'), [1, 1]);
  assert.deepEqual(misfire('codex-notice-probe'), [1, 1]);
  assert.deepEqual(misfire('claude-probe'), [1, 0]);
});
