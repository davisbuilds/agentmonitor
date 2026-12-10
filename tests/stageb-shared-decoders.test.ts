import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-stageb-decoders-'));
process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'agentmonitor.db');

const { parseCodexFile } = await import('../src/import/codex.js');
const { runImport } = await import('../src/import/index.js');
const { getDb, closeDb } = await import('../src/db/connection.js');
const { initSchema } = await import('../src/db/schema.js');
const { codexHarnessAdapter } = await import('../src/harnesses/codex.js');
const { parseCodexSessionMessages } = await import('../src/parser/codex-sessions.js');
const { readToolTiming } = await import('../src/monitor/tool-timing.js');

after(() => {
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function uuidV7(ms: number, tail = '000000000000'): string {
  const hex = ms.toString(16).padStart(12, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7000-8000-${tail}`;
}

const SPAWNED_AT = Date.parse('2026-09-15T15:23:49.000Z');
const PARENT_ID = uuidV7(SPAWNED_AT - 300_000, 'aaaaaaaaaaaa');
const CHILD_ID = uuidV7(SPAWNED_AT, 'bbbbbbbbbbbb');

function spawnMeta(id = CHILD_ID) {
  return {
    type: 'session_meta',
    timestamp: new Date(SPAWNED_AT).toISOString(),
    payload: {
      id,
      cwd: '/work/project',
      timestamp: new Date(SPAWNED_AT).toISOString(),
      originator: 'codex_cli_rs',
      source: { subagent: { thread_spawn: { parent_thread_id: PARENT_ID, depth: 1 } } },
      thread_source: 'subagent',
    },
  };
}

function turn(ms: number, model = 'gpt-5.2') {
  return {
    type: 'turn_context',
    timestamp: new Date(ms).toISOString(),
    payload: { turn_id: uuidV7(ms), cwd: '/work/project', model },
  };
}

function tokenCount(ms: number, totalIn: number, cachedIn: number, totalOut: number, lastIn = 10_000) {
  return {
    type: 'event_msg',
    timestamp: new Date(ms).toISOString(),
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: { input_tokens: totalIn, cached_input_tokens: cachedIn, output_tokens: totalOut },
        last_token_usage: { input_tokens: lastIn, cached_input_tokens: 0, output_tokens: 100 },
        model_context_window: 200_000,
      },
    },
  };
}

function userMsg(ms: number, text: string) {
  return {
    type: 'response_item',
    timestamp: new Date(ms).toISOString(),
    payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
  };
}

function assistantMsg(ms: number, text: string) {
  return {
    type: 'response_item',
    timestamp: new Date(ms).toISOString(),
    payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] },
  };
}

function writeRollout(name: string, lines: unknown[]): { filePath: string; content: string } {
  const dir = path.join(tempDir, 'codex', 'sessions', '2026', '09', '15');
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `rollout-2026-09-15T15-23-49-${name}.jsonl`);
  const content = `${lines.map(line => JSON.stringify(line)).join('\n')}\n`;
  fs.writeFileSync(filePath, content);
  return { filePath, content };
}

test('Stage B #1: copied parent token_count and messages before the first copied turn_context are excluded in both parser and importer', () => {
  const lines = [
    spawnMeta(),
    userMsg(SPAWNED_AT - 120_000, '# AGENTS.md instructions for /work/project'),
    tokenCount(SPAWNED_AT - 100_000, 500_000, 400_000, 5_000, 50_000),
    userMsg(SPAWNED_AT - 90_000, 'copied parent prompt before first turn_context'),
    assistantMsg(SPAWNED_AT - 80_000, 'copied parent reply before first turn_context'),
    turn(SPAWNED_AT - 60_000, 'gpt-5.2'),
    userMsg(SPAWNED_AT - 50_000, 'copied parent prompt after turn_context'),
    turn(SPAWNED_AT + 1_000, 'gpt-5.2'),
    assistantMsg(SPAWNED_AT + 2_000, 'child own answer'),
    tokenCount(SPAWNED_AT + 3_000, 520_000, 415_000, 5_200, 20_000),
  ];
  const { filePath, content } = writeRollout(CHILD_ID, lines);

  const parsed = parseCodexSessionMessages(content, CHILD_ID);
  const texts = parsed.messages.map(m => JSON.parse(m.content)[0]?.text);
  assert.deepEqual(
    texts,
    ['# AGENTS.md instructions for /work/project', 'child own answer'],
    'watcher parser must drop copied parent messages that begin at an inherited token_count before the first copied turn_context',
  );

  const imported = parseCodexFile(filePath, { codexDir: path.join(tempDir, 'codex'), content });
  const llm = imported.filter(e => e.event_type === 'llm_response');
  assert.equal(llm.length, 1);
  assert.equal(llm[0].tokens_in + (llm[0].cache_read_tokens ?? 0), 20_000);
});

test('Stage B #1: copied parent compacted + token_usage_record span (without turn_context or token_count) is excluded in both parser and importer', () => {
  const lines = [
    spawnMeta(),
    { type: 'compacted', timestamp: new Date(SPAWNED_AT - 80_000).toISOString(), payload: { message: 'parent summary' } },
    {
      type: 'token_usage_record',
      timestamp: new Date(SPAWNED_AT - 70_000).toISOString(),
      payload: {
        thread_id: CHILD_ID,
        response_id: 'resp_parent_copied',
        usage: { input_tokens: 100_000, cached_input_tokens: 80_000, output_tokens: 1_000 },
        thread_token_usage: { input_tokens: 100_000, cached_input_tokens: 80_000, output_tokens: 1_000 },
      },
    },
    userMsg(SPAWNED_AT - 60_000, 'copied parent prompt after usage record'),
    turn(SPAWNED_AT + 1_000, 'gpt-5.2'),
    assistantMsg(SPAWNED_AT + 2_000, 'child own reply'),
    {
      type: 'token_usage_record',
      timestamp: new Date(SPAWNED_AT + 3_000).toISOString(),
      payload: {
        thread_id: CHILD_ID,
        response_id: 'resp_child_own',
        usage: { input_tokens: 10_000, cached_input_tokens: 5_000, output_tokens: 200 },
        thread_token_usage: { input_tokens: 110_000, cached_input_tokens: 85_000, output_tokens: 1_200 },
      },
    },
  ];
  const { filePath, content } = writeRollout(`${CHILD_ID}-tur`, lines);

  const parsed = parseCodexSessionMessages(content, CHILD_ID);
  const texts = parsed.messages.map(m => JSON.parse(m.content)[0]?.text);
  assert.deepEqual(
    texts,
    ['child own reply'],
    'watcher parser must treat compacted + token_usage_record pre-boundary span as inherited parent history',
  );
  assert.ok(!parsed.skillContext.observations.some(o => o.kind === 'compaction'));

  const imported = parseCodexFile(filePath, { codexDir: path.join(tempDir, 'codex'), content });
  const llm = imported.filter(e => e.event_type === 'llm_response');
  assert.equal(llm.length, 1);
  assert.equal(llm[0].tokens_in + (llm[0].cache_read_tokens ?? 0), 10_000);
});

test('Stage B #1: child own pre-turn compacted record (with no parent turns or usage before boundary) is kept by both parser and importer', () => {
  const child2 = uuidV7(SPAWNED_AT + 10_000, 'cccccccccccc');
  const lines = [
    spawnMeta(child2),
    {
      type: 'compacted',
      timestamp: new Date(SPAWNED_AT + 11_000).toISOString(),
      payload: { message: 'child own compaction', compaction_response_id: 'resp_child_compact' },
    },
    turn(SPAWNED_AT + 12_000, 'gpt-5.2'),
    {
      type: 'token_usage_record',
      timestamp: new Date(SPAWNED_AT + 12_500).toISOString(),
      payload: {
        thread_id: child2,
        response_id: 'resp_child_compact',
        usage: { input_tokens: 30_000, cached_input_tokens: 20_000, output_tokens: 400 },
        thread_token_usage: { input_tokens: 30_000, cached_input_tokens: 20_000, output_tokens: 400 },
      },
    },
    assistantMsg(SPAWNED_AT + 13_000, 'child answer after own compaction'),
  ];
  const { filePath, content } = writeRollout(child2, lines);

  const parsed = parseCodexSessionMessages(content, child2);
  assert.ok(parsed.skillContext.observations.some(o => o.kind === 'compaction'));

  const imported = parseCodexFile(filePath, { codexDir: path.join(tempDir, 'codex'), content });
  const llm = imported.filter(e => e.event_type === 'llm_response');
  assert.equal(llm.length, 1);
  assert.equal(
    (llm[0].metadata as Record<string, unknown>)?._usage_source,
    'compaction',
    'importer must preserve child own pre-turn compacted record when no inherited parent span exists',
  );
});

test('Stage B #1: tool-timing reader agrees on inheritedSpan when child has a preamble before copied parent history', () => {
  const child3 = uuidV7(SPAWNED_AT + 20_000, 'dddddddddddd');
  const lines = [
    spawnMeta(child3),
    userMsg(SPAWNED_AT + 20_100, '# AGENTS.md instructions for /work/project'),
    turn(SPAWNED_AT - 60_000, 'gpt-5.2'),
    { type: 'response_item', timestamp: new Date(SPAWNED_AT - 59_000).toISOString(), payload: { type: 'function_call', call_id: 'call_parent', name: 'exec_command', arguments: '{}' } },
    { type: 'response_item', timestamp: new Date(SPAWNED_AT - 58_000).toISOString(), payload: { type: 'function_call_output', call_id: 'call_parent', output: 'ok' } },
    turn(SPAWNED_AT + 21_000, 'gpt-5.2'),
    { type: 'response_item', timestamp: new Date(SPAWNED_AT + 21_100).toISOString(), payload: { type: 'function_call', call_id: 'call_child', name: 'exec_command', arguments: '{}' } },
    { type: 'response_item', timestamp: new Date(SPAWNED_AT + 21_500).toISOString(), payload: { type: 'function_call_output', call_id: 'call_child', output: 'ok' } },
  ];
  const { filePath } = writeRollout(child3, lines);
  const timing = readToolTiming({ source: 'codex', sessionId: child3, filePaths: [filePath] });
  assert.deepEqual(timing.intervals.map(i => i.callId), ['call_child']);
  assert.equal(timing.coverage.copiedRecords, 3, 'preamble ahead of copied span must not be counted as copied parent records');
});

test('Stage B #1: bumped Codex importParserVersion reconciles previously imported pre-turn child compaction without --force', () => {
  const db = getDb();
  initSchema(db);
  assert.equal(fs.realpathSync.native(db.name), fs.realpathSync.native(path.join(tempDir, 'agentmonitor.db')));
  db.exec('DELETE FROM events; DELETE FROM sessions; DELETE FROM import_state;');

  const child4 = uuidV7(SPAWNED_AT + 30_000, 'eeeeeeeeeeee');
  const codexRoot = path.join(tempDir, 'codex-reimport');
  const dir = path.join(codexRoot, 'sessions', '2026', '09', '15');
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `rollout-2026-09-15T15-24-19-${child4}.jsonl`);
  const lines = [
    spawnMeta(child4),
    {
      type: 'compacted',
      timestamp: new Date(SPAWNED_AT + 31_000).toISOString(),
      payload: { message: 'child own compaction', compaction_response_id: 'resp_child_compact_v2' },
    },
    turn(SPAWNED_AT + 32_000, 'gpt-5.2'),
    {
      type: 'token_usage_record',
      timestamp: new Date(SPAWNED_AT + 32_500).toISOString(),
      payload: {
        thread_id: child4,
        response_id: 'resp_child_compact_v2',
        usage: { input_tokens: 30_000, cached_input_tokens: 20_000, output_tokens: 400 },
        thread_token_usage: { input_tokens: 30_000, cached_input_tokens: 20_000, output_tokens: 400 },
      },
    },
  ];
  fs.writeFileSync(filePath, `${lines.map(line => JSON.stringify(line)).join('\n')}\n`);

  runImport({ source: 'codex', codexDir: codexRoot }, db);
  db.prepare("UPDATE events SET metadata = json_set(metadata, '$._usage_source', 'request') WHERE session_id = ? AND event_type = 'llm_response'").run(child4);
  db.prepare('UPDATE import_state SET parser_version = 1 WHERE file_path = ?').run(filePath);

  assert.ok(codexHarnessAdapter.importParserVersion >= 2, 'Codex importParserVersion must be bumped above 1');
  const rerun = runImport({ source: 'codex', codexDir: codexRoot }, db);
  assert.equal(rerun.skippedFiles, 0, 'existing v1 import_state must re-import under bumped importParserVersion');

  const metaJson = db.prepare("SELECT metadata FROM events WHERE session_id = ? AND event_type = 'llm_response'").pluck().get(child4) as string;
  assert.equal((JSON.parse(metaJson) as Record<string, unknown>)._usage_source, 'compaction');
  assert.equal(db.prepare('SELECT parser_version FROM import_state WHERE file_path = ?').pluck().get(filePath), codexHarnessAdapter.importParserVersion);
});
