import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, beforeEach, describe } from 'node:test';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-skill-overlap-'));
process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'agentmonitor.db');

const { initSchema } = await import('../src/db/schema.js');
const { closeDb, getDb } = await import('../src/db/connection.js');
const { selectSkillInvocationOccurrences } = await import('../src/skills/invocation-ledger.js');

// WHY: One command can be recorded as bare OTEL text and as a wrapped transcript tool call, so string
// equality does not establish uniqueness.
const SESSION = '019a0000-0000-7000-8000-000000000001';
const JSONL_SESSION = `rollout-2026-07-01T09-00-00-${SESSION}`;
const read = (skill: string) => `cat ~/.agents/skills/${skill}/SKILL.md`;
const wrapped = (skill: string) => `const r = await tools.exec_command({cmd:"${read(skill)}"})`;

let ordinal = 0;

function otelRead(skill: string, at: string): void {
  otelCommand('exec_command', read(skill), at);
}

function otelCommand(
  tool: string, command: string, at: string, success = true, callId?: string, durationMs?: number,
): void {
  getDb().prepare(`
    INSERT INTO events (session_id, agent_type, event_type, tool_name, status, created_at, client_timestamp, metadata, duration_ms, source)
    VALUES (?, 'codex', 'tool_use', ?, 'success', ?, ?, ?, ?, 'otel')
  `).run(SESSION, tool, at, at, JSON.stringify({
    otel_event_name: 'codex.tool_result', arguments: command, success, call_id: callId,
  }), durationMs ?? null);
}

function jsonlRead(command: string, at: string, callId?: string): void {
  const message = getDb().prepare(
    `INSERT INTO messages (session_id, ordinal, role, content, timestamp) VALUES (?, ?, 'assistant', '[]', ?)`,
  ).run(JSONL_SESSION, ordinal++, at);
  getDb().prepare(
    `INSERT INTO tool_calls (message_id, session_id, tool_name, input_json, tool_use_id) VALUES (?, ?, 'exec', ?, ?)`,
  ).run(message.lastInsertRowid, JSONL_SESSION, JSON.stringify({ cmd: command }), callId ?? null);
}

function counts(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const o of selectSkillInvocationOccurrences(getDb())) out[o.skillName] = (out[o.skillName] ?? 0) + 1;
  return out;
}

describe('Codex OTEL and JSONL skill reads are reconciled per skill', () => {
  before(() => {
    initSchema();
    assert.equal(fs.realpathSync(getDb().name), fs.realpathSync(process.env.AGENTMONITOR_DB_PATH!));
  });
  beforeEach(() => {
    const db = getDb();
    assert.equal(fs.realpathSync(db.name), fs.realpathSync(process.env.AGENTMONITOR_DB_PATH!));
    db.exec('DELETE FROM tool_calls; DELETE FROM messages; DELETE FROM browsing_sessions; DELETE FROM events;');
    db.prepare(
      `INSERT INTO browsing_sessions (id, agent, project, started_at, integration_mode) VALUES (?, 'codex', NULL, ?, 'codex-jsonl')`,
    ).run(JSONL_SESSION, '2026-07-01T09:00:00Z');
    ordinal = 0;
  });
  after(() => {
    closeDb();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('a skill seen only in JSONL still counts when OTEL saw a different one', () => {
    otelRead('skill-alpha', '2026-07-01T10:00:00Z');
    jsonlRead(read('skill-alpha'), '2026-07-01T10:00:00Z');
    jsonlRead(read('skill-beta'), '2026-07-01T10:05:00Z');
    assert.deepEqual(counts(), { 'skill-alpha': 1, 'skill-beta': 1 });
  });

  test('the same read reported by both sources counts once, even when the command text differs', () => {
    otelRead('skill-alpha', '2026-07-01T10:00:00Z');
    jsonlRead(wrapped('skill-alpha'), '2026-07-01T10:00:00Z');
    assert.deepEqual(counts(), { 'skill-alpha': 1 });
  });

  test('JSONL fills in reads OTEL missed for a skill it did see', () => {
    otelRead('skill-alpha', '2026-07-01T10:00:00Z');
    jsonlRead(read('skill-alpha'), '2026-07-01T10:00:00Z');
    jsonlRead(read('skill-alpha'), '2026-07-01T11:00:00Z');
    assert.deepEqual(counts(), { 'skill-alpha': 2 });
  });

  test('the reads JSONL adds are the ones no OTEL row matches', () => {
    otelRead('skill-alpha', '2026-07-01T11:00:00Z');
    jsonlRead(wrapped('skill-alpha'), '2026-07-01T10:00:00Z');
    jsonlRead(read('skill-alpha'), '2026-07-01T11:00:00Z');
    const alpha = selectSkillInvocationOccurrences(getDb()).filter(o => o.skillName === 'skill-alpha');
    assert.deepEqual(alpha.map(o => [o.detectionSource, o.timestamp]).sort(), [
      ['codex_jsonl', '2026-07-01T10:00:00Z'],
      ['codex_otel', '2026-07-01T11:00:00Z'],
    ]);
  });
  test('ignores paths in quoted fixture source in OTEL and native calls', () => {
    const fixture = "cat > test.ts <<'FIXTURE'\ncat /examples/not-a-skill/SKILL.md\nFIXTURE";
    const at = '2026-07-01T10:00:00Z';
    otelCommand('exec_command', fixture, at);
    jsonlRead(fixture, at);
    otelRead('actual-skill', at);
    assert.deepEqual(counts(), { 'actual-skill': 1 });
  });

  test('counts one read across wrapper, child and rollout while retaining identical subsequent reads', () => {
    const at = '2026-07-01T10:00:00.001Z';
    otelRead('skill-alpha', at);
    otelCommand('exec', wrapped('skill-alpha'), '2026-07-01T10:00:00.003Z');
    jsonlRead(wrapped('skill-alpha'), '2026-07-01T10:00:00.000Z');
    jsonlRead(read('skill-alpha'), '2026-07-01T10:05:00.000Z');
    const alpha = selectSkillInvocationOccurrences(getDb()).filter(o => o.skillName === 'skill-alpha');
    assert.deepEqual(alpha.map(o => o.timestamp).sort(), [at, '2026-07-01T10:05:00.000Z']);
  });

  test('a failed child result prevents the wrapper and native call from counting', () => {
    const command = wrapped('skill-alpha');
    otelCommand('exec_command', read('skill-alpha'), '2026-07-01T10:00:00.001Z', false);
    otelCommand('exec', command, '2026-07-01T10:00:00.003Z');
    jsonlRead(command, '2026-07-01T10:00:00.000Z');
    assert.deepEqual(counts(), {});
  });

  test('does not merge different IDs for nearby executions of the same command', () => {
    const command = read('skill-alpha');
    otelCommand('exec_command', command, '2026-07-01T10:00:00.000Z', true, 'otel-call');
    jsonlRead(command, '2026-07-01T10:00:00.015Z', 'native-call');
    assert.deepEqual(counts(), { 'skill-alpha': 2 });
  });

  for (const timing of ['OTEL duration', 'native start'] as const) {
    test('reconciles an early child in a long wrapper using ' + timing, () => {
      const command = wrapped('skill-alpha') + '; await tools.exec_command({cmd:"sleep 10"});';
      const child = '2026-07-01T10:00:00.500Z';
      otelCommand('exec_command', read('skill-alpha'), child, true, 'child-call');
      otelCommand('exec', command, '2026-07-01T10:00:10.500Z', true, 'wrapper-call', timing === 'OTEL duration' ? 10_500 : undefined);
      if (timing === 'native start') jsonlRead(command, '2026-07-01T10:00:00.000Z', 'wrapper-call');
      const reads = selectSkillInvocationOccurrences(getDb());
      assert.deepEqual(reads.map(row => row.timestamp), [child]);
    });
  }

  test('keeps a second read after the recorded wrapper interval', () => {
    const command = wrapped('skill-alpha') + '; await tools.exec_command({cmd:"sleep 10"});';
    const child = '2026-07-01T10:00:00.500Z';
    const standalone = '2026-07-01T10:00:10.520Z';
    otelCommand('exec_command', read('skill-alpha'), child, true, 'child-call');
    otelCommand('exec', command, '2026-07-01T10:00:10.500Z', true, 'wrapper-call', 10_500);
    otelCommand('exec_command', read('skill-alpha'), standalone, true, 'standalone-call');
    const reads = selectSkillInvocationOccurrences(getDb());
    assert.deepEqual(reads.map(row => [row.timestamp, row.toolUseId]), [
      [child, 'wrapper-call'],
      [standalone, 'standalone-call'],
    ]);
  });

});
