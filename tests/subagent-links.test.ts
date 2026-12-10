import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import Database from 'better-sqlite3';
import type { ParsedSession } from '../src/parser/claude-code.js';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-subagent-links-'));
process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'unused.db');

const { initSchema } = await import('../src/db/schema.js');
const { DATA_SCHEMA_VERSION } = await import('../src/db/schema-version.js');
const { parseSessionMessages, insertParsedSession } = await import('../src/parser/claude-code.js');
const { parseCodexSessionMessages } = await import('../src/parser/codex-sessions.js');

const handles: Database.Database[] = [];
after(() => {
  for (const handle of handles) if (handle.open) handle.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

let stores = 0;
function store(): Database.Database {
  const db = new Database(path.join(tempDir, `store-${++stores}.db`));
  handles.push(db);
  initSchema(db);
  return db;
}

const jsonl = (lines: object[]) => lines.map(line => JSON.stringify(line)).join('\n') + '\n';
const at = (second: number) => new Date(Date.UTC(2026, 11, 1, 10, 0, second)).toISOString();

function claudeParent(sessionId: string, agentId: string, extra: object[] = []): string {
  return jsonl([
    { type: 'user', sessionId, cwd: '/work/project', timestamp: at(0), message: { role: 'user', content: [{ type: 'text', text: 'Review the change' }] } },
    { type: 'assistant', sessionId, cwd: '/work/project', timestamp: at(1), message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'toolu_agent', name: 'Agent', input: { description: 'Review', subagent_type: 'general-purpose', prompt: 'Look at it' } },
    ] } },
    { type: 'user', sessionId, cwd: '/work/project', timestamp: at(9),
      toolUseResult: { agentId, status: 'completed', description: 'Review' },
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_agent', content: 'Done' }] } },
    ...extra,
  ]);
}

function claudeChild(sessionId: string, agentId: string): string {
  return jsonl([
    { type: 'user', sessionId, agentId, isSidechain: true, cwd: '/work/project', timestamp: at(2), message: { role: 'user', content: 'Look at it' } },
    { type: 'assistant', sessionId, agentId, isSidechain: true, cwd: '/work/project', timestamp: at(8), message: { role: 'assistant', content: [{ type: 'text', text: 'Looks fine' }] } },
  ]);
}

function syncClaude(db: Database.Database, id: string, content: string): void {
  insertParsedSession(db, parseSessionMessages(content, id, `/work/${id}.jsonl`), `/work/${id}.jsonl`, content.length, `hash-${content.length}`);
}

const spawnLink = (db: Database.Database, sessionId: string, toolName: string) => db.prepare(
  'SELECT subagent_session_id, subagent_handle FROM tool_calls WHERE session_id = ? AND tool_name = ?',
).get(sessionId, toolName) as { subagent_session_id: string | null; subagent_handle: string | null } | undefined;
const child = (db: Database.Database, id: string) => db.prepare(
  'SELECT parent_session_id, relationship_type, agent_handle FROM browsing_sessions WHERE id = ?',
).get(id) as { parent_session_id: string | null; relationship_type: string | null; agent_handle: string | null } | undefined;

test('the schema records a session\'s agent handle and the handle a spawn call names', () => {
  const db = store();
  assert.equal(db.pragma('user_version', { simple: true }), DATA_SCHEMA_VERSION);
  const columns = (table: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(column => column.name);
  assert.ok(columns('browsing_sessions').includes('agent_handle'));
  assert.ok(columns('tool_calls').includes('subagent_handle'));
});

for (const order of ['parent first', 'child first'] as const) {
  test(`a Claude Agent call links to the subagent its result names (${order})`, () => {
    const db = store();
    const agentId = 'a0123456789abcdef';
    const childId = `agent-${agentId}`;
    if (order === 'parent first') syncClaude(db, 'claude-parent', claudeParent('claude-parent', agentId));
    syncClaude(db, childId, claudeChild('claude-parent', agentId));
    if (order === 'child first') syncClaude(db, 'claude-parent', claudeParent('claude-parent', agentId));
    assert.deepEqual(spawnLink(db, 'claude-parent', 'Agent'), { subagent_session_id: childId, subagent_handle: agentId });
    assert.deepEqual(child(db, childId), { parent_session_id: 'claude-parent', relationship_type: 'subagent', agent_handle: agentId });
  });
}

const launchedTrailer = (agentId: string) => `Async agent launched successfully.\nagentId: ${agentId} (internal ID - do not mention to user. Use SendMessage with to: '${agentId}' to continue this agent.)\nThe agent is working in the background.`;

function claudeSpawningSubagent(rootId: string, spawnerId: string, resultText: string): string {
  return jsonl([
    { type: 'user', sessionId: rootId, agentId: spawnerId, isSidechain: true, cwd: '/work/project', timestamp: at(1), message: { role: 'user', content: 'Review the diff' } },
    { type: 'assistant', sessionId: rootId, agentId: spawnerId, isSidechain: true, cwd: '/work/project', timestamp: at(2), message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'toolu_nested', name: 'Agent', input: { description: 'Trace callers', subagent_type: 'general-purpose', prompt: 'Look at it' } },
    ] } },
    { type: 'user', sessionId: rootId, agentId: spawnerId, isSidechain: true, cwd: '/work/project', timestamp: at(3),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_nested', content: [{ type: 'text', text: resultText }] }] } },
  ]);
}

for (const order of ['spawner first', 'child first'] as const) {
  test(`a Claude subagent's Agent call links to the agent its result text names (${order})`, () => {
    const db = store();
    const spawner = 'agent-a1111111111111111';
    const agentId = 'a2222222222222222';
    if (order === 'spawner first') syncClaude(db, spawner, claudeSpawningSubagent('claude-root', 'a1111111111111111', launchedTrailer(agentId)));
    syncClaude(db, `agent-${agentId}`, claudeChild('claude-root', agentId));
    if (order === 'child first') syncClaude(db, spawner, claudeSpawningSubagent('claude-root', 'a1111111111111111', launchedTrailer(agentId)));
    assert.deepEqual(spawnLink(db, spawner, 'Agent'), { subagent_session_id: `agent-${agentId}`, subagent_handle: agentId });
    assert.deepEqual(child(db, `agent-${agentId}`), { parent_session_id: 'claude-root', relationship_type: 'subagent', agent_handle: agentId });
  });
}

test('an Agent result links the agent named on its last trailer line, not one its output mentions', () => {
  const db = store();
  const spawner = 'agent-a3333333333333333';
  syncClaude(db, spawner, claudeSpawningSubagent('claude-root', 'a3333333333333333',
    'The earlier run reported agentId: a9999999999999999 as stale.\nagentId: a8888888888888888 quoted in a line\nDone.\nagentId: a4444444444444444 (use SendMessage with to: \'a4444444444444444\' to continue this agent)'));
  assert.deepEqual(spawnLink(db, spawner, 'Agent'), { subagent_session_id: 'agent-a4444444444444444', subagent_handle: 'a4444444444444444' });

  const unnamed = 'agent-a5555555555555555';
  syncClaude(db, unnamed, claudeSpawningSubagent('claude-root', 'a5555555555555555', 'The earlier run reported agentId: a9999999999999999 as stale.'));
  assert.deepEqual(spawnLink(db, unnamed, 'Agent'), { subagent_session_id: null, subagent_handle: null });
});

test('an answer that merely looks like an agent id links nothing', () => {
  const db = store();
  syncClaude(db, 'claude-asker', jsonl([
    { type: 'assistant', sessionId: 'claude-asker', cwd: '/work/project', timestamp: at(1), message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'toolu_ask', name: 'AskUserQuestion', input: { questions: [{ question: 'Which one?', options: [{ label: 'agent-oneshots' }, { label: 'other' }] }] } },
    ] } },
  ]));
  assert.deepEqual(spawnLink(db, 'claude-asker', 'AskUserQuestion'), { subagent_session_id: null, subagent_handle: null });
});

const parentUuid = '019d0000-0000-7000-8000-000000000001';
const childUuid = '019d0000-0000-7000-8000-000000000002';
const grandchildUuid = '019d0000-0000-7000-8000-000000000003';

function codexMeta(id: string, spawn?: { parent: string; agentPath: string }): object {
  return {
    timestamp: at(0), type: 'session_meta',
    payload: {
      id, cwd: '/work/project', originator: 'codex_cli_rs', timestamp: at(0),
      source: spawn ? { subagent: { thread_spawn: { parent_thread_id: spawn.parent, depth: spawn.agentPath.split('/').length - 2, agent_path: spawn.agentPath, agent_nickname: 'Carver', agent_role: null } } } : 'cli',
    },
  };
}

function codexSpawner(id: string, taskName: string, handle: string, spawn?: { parent: string; agentPath: string }): string {
  return jsonl([
    codexMeta(id, spawn),
    { timestamp: at(1), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Split the work' }] } },
    { timestamp: at(2), type: 'response_item', payload: { type: 'function_call', name: 'spawn_agent', call_id: `call_spawn_${taskName}`,
      arguments: JSON.stringify({ task_name: taskName, fork_turns: 'none', model: 'gpt-6.1-sol', reasoning_effort: 'high', message: 'gAAAAABencrypted' }) } },
    { timestamp: at(3), type: 'response_item', payload: { type: 'function_call_output', call_id: `call_spawn_${taskName}`, output: JSON.stringify({ task_name: handle }) } },
  ]);
}

function codexChild(id: string, parent: string, agentPath: string): string {
  return jsonl([
    codexMeta(id, { parent, agentPath }),
    { timestamp: at(4), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Working on it' }] } },
  ]);
}

function syncCodex(db: Database.Database, id: string, content: string): ParsedSession {
  const parsed = parseCodexSessionMessages(content, id, `/work/rollout-${id}.jsonl`);
  insertParsedSession(db, parsed, `/work/rollout-${id}.jsonl`, content.length, `hash-${content.length}`);
  return parsed;
}

for (const order of ['parent first', 'child first'] as const) {
  test(`a Codex spawn_agent call links to the subagent at the path its output names (${order})`, () => {
    const db = store();
    const parent = codexSpawner(parentUuid, 'review', '/root/review');
    if (order === 'parent first') syncCodex(db, parentUuid, parent);
    syncCodex(db, childUuid, codexChild(childUuid, parentUuid, '/root/review'));
    if (order === 'child first') syncCodex(db, parentUuid, parent);
    assert.deepEqual(spawnLink(db, parentUuid, 'spawn_agent'), { subagent_session_id: childUuid, subagent_handle: '/root/review' });
    assert.deepEqual(child(db, childUuid), { parent_session_id: parentUuid, relationship_type: 'subagent', agent_handle: '/root/review' });
  });
}

test('a nested Codex spawn links under its own parent, not the root', () => {
  const db = store();
  syncCodex(db, parentUuid, codexSpawner(parentUuid, 'review', '/root/review'));
  syncCodex(db, childUuid, codexSpawner(childUuid, 'tests', '/root/review/tests', { parent: parentUuid, agentPath: '/root/review' }));
  syncCodex(db, grandchildUuid, codexChild(grandchildUuid, childUuid, '/root/review/tests'));
  assert.equal(spawnLink(db, childUuid, 'spawn_agent')?.subagent_session_id, grandchildUuid);
  assert.equal(spawnLink(db, parentUuid, 'spawn_agent')?.subagent_session_id, childUuid);
  assert.equal(child(db, grandchildUuid)?.agent_handle, '/root/review/tests');
});

test('a linked Codex parent re-syncs without rewriting its unchanged history', () => {
  const db = store();
  const parent = codexSpawner(parentUuid, 'review', '/root/review');
  syncCodex(db, parentUuid, parent);
  syncCodex(db, childUuid, codexChild(childUuid, parentUuid, '/root/review'));
  const parsed = parseCodexSessionMessages(parent, parentUuid, `/work/rollout-${parentUuid}.jsonl`);
  const { messagesKept } = insertParsedSession(db, parsed, `/work/rollout-${parentUuid}.jsonl`, parent.length, 'hash-again');
  assert.equal(messagesKept, parsed.metadata.message_count, 'the stored link does not count as a changed tool call');
  assert.equal(spawnLink(db, parentUuid, 'spawn_agent')?.subagent_session_id, childUuid);
});

test('a call that names its child by id gives that child the handle when the child names none itself', () => {
  const db = store();
  const childId = '6215dd01-f064-496b-ba70-c2d0993bc5ee';
  const session = (id: string, toolCalls: ParsedSession['toolCalls'], relationship: string | null): ParsedSession => ({
    messages: [{ session_id: id, ordinal: 0, role: 'assistant', content: '[]', timestamp: at(1), has_thinking: 0, has_tool_use: toolCalls.length ? 1 : 0, content_length: 2 }],
    toolCalls,
    metadata: {
      session_id: id, project: 'project', agent: 'antigravity', first_message: null, started_at: at(1), ended_at: at(1),
      message_count: 1, user_message_count: 0, parent_session_id: null, relationship_type: relationship,
    },
  });
  insertParsedSession(db, session(childId, [], 'subagent'), `/work/${childId}`, 1, 'hash-child');
  insertParsedSession(db, session('ag-parent', [{
    session_id: 'ag-parent', tool_name: 'invoke_subagent', category: 'agent', tool_use_id: 'call-1', input_json: '{}',
    subagent_session_id: childId, subagent_handle: childId, message_ordinal: 0,
  }], null), '/work/ag-parent', 1, 'hash-parent');
  assert.deepEqual(child(db, childId), { parent_session_id: 'ag-parent', relationship_type: 'subagent', agent_handle: childId });
});

test('existing stores gain the links: the new columns on upgrade, and a parser-version re-parse fills them', async () => {
  const { syncSessionFileDetailed } = await import('../src/watcher/index.js');
  const { claudeHarnessAdapter } = await import('../src/harnesses/claude.js');
  const db = store();
  db.exec('ALTER TABLE tool_calls DROP COLUMN subagent_handle; ALTER TABLE browsing_sessions DROP COLUMN agent_handle; PRAGMA user_version = 35');
  initSchema(db);
  assert.equal(db.pragma('user_version', { simple: true }), DATA_SCHEMA_VERSION);

  const dir = path.join(tempDir, 'claude-upgrade');
  fs.mkdirSync(dir);
  const agentId = 'a00000000000000aa';
  const file = path.join(dir, 'claude-upgrading.jsonl');
  fs.writeFileSync(file, claudeParent('claude-upgrading', agentId));
  assert.equal(syncSessionFileDetailed(db, file, { parserVersion: 1 }).result, 'parsed');
  db.exec("UPDATE tool_calls SET subagent_session_id = NULL, subagent_handle = NULL WHERE session_id = 'claude-upgrading'");

  assert.equal(syncSessionFileDetailed(db, file, { parserVersion: 1 }).result, 'skipped');
  assert.deepEqual(spawnLink(db, 'claude-upgrading', 'Agent'), { subagent_session_id: null, subagent_handle: null });
  assert.ok(claudeHarnessAdapter.watcherParserVersion > 1);
  syncSessionFileDetailed(db, file, { parserVersion: claudeHarnessAdapter.watcherParserVersion });
  assert.deepEqual(spawnLink(db, 'claude-upgrading', 'Agent'), { subagent_session_id: `agent-${agentId}`, subagent_handle: agentId });
});

test('the upgrade links Claude spawn calls from their stored results when the transcripts are gone', () => {
  const db = store();
  const root = 'claude-root-gone';
  const spawner = 'agent-a6666666666666666';
  const nested = 'a7777777777777777';
  const topLevel = 'a6666666666666666';
  syncClaude(db, root, jsonl([
    { type: 'assistant', sessionId: root, cwd: '/work/project', timestamp: at(1), message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'toolu_top', name: 'Agent', input: { description: 'Review', subagent_type: 'general-purpose', prompt: 'Review the diff' } },
    ] } },
    { type: 'user', sessionId: root, cwd: '/work/project', timestamp: at(2),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_top', content: [{ type: 'text', text: launchedTrailer(topLevel) }] }] } },
  ]));
  syncClaude(db, spawner, claudeSpawningSubagent(root, topLevel, launchedTrailer(nested)));
  syncClaude(db, `agent-${nested}`, claudeChild(root, nested));
  db.exec(`
    UPDATE tool_calls SET subagent_session_id = NULL, subagent_handle = NULL;
    UPDATE browsing_sessions SET agent_handle = NULL;
    PRAGMA user_version = 37;
  `);
  const rollback = path.join(tempDir, 'backups', 'rollback.db');
  fs.rmSync(path.join(tempDir, 'backups'), { recursive: true, force: true });
  initSchema(db);
  const copy = new Database(rollback, { readonly: true, fileMustExist: true });
  try {
    assert.equal(copy.pragma('user_version', { simple: true }), 37);
    assert.equal(copy.prepare("SELECT COUNT(*) FROM tool_calls WHERE subagent_handle IS NOT NULL").pluck().get(), 0);
  } finally { copy.close(); }
  assert.equal(db.pragma('user_version', { simple: true }), DATA_SCHEMA_VERSION);
  assert.deepEqual(spawnLink(db, root, 'Agent'), { subagent_session_id: spawner, subagent_handle: topLevel });
  assert.deepEqual(spawnLink(db, spawner, 'Agent'), { subagent_session_id: `agent-${nested}`, subagent_handle: nested });
  assert.equal(child(db, spawner)?.agent_handle, topLevel);
  assert.equal(child(db, `agent-${nested}`)?.agent_handle, nested);
});

test('a full re-sync drops a link the parse no longer makes, even on unchanged rows', () => {
  const db = store();
  const content = jsonl([
    { type: 'assistant', sessionId: 'claude-stale', cwd: '/work/project', timestamp: at(1), message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'toolu_ask', name: 'AskUserQuestion', input: { questions: [{ question: 'Which one?', options: [{ label: 'agent-oneshots' }] }] } },
    ] } },
  ]);
  syncClaude(db, 'claude-stale', content);
  db.exec("UPDATE tool_calls SET subagent_session_id = 'agent-oneshots' WHERE session_id = 'claude-stale'");
  syncClaude(db, 'claude-stale', content);
  assert.deepEqual(spawnLink(db, 'claude-stale', 'AskUserQuestion'), { subagent_session_id: null, subagent_handle: null });
});

test('an older Codex spawn_agent output that names the child by id links to that child', () => {
  const db = store();
  const parent = jsonl([
    codexMeta(parentUuid),
    { timestamp: at(2), type: 'response_item', payload: { type: 'function_call', name: 'spawn_agent', call_id: 'call_old', arguments: JSON.stringify({ message: 'Check it' }) } },
    { timestamp: at(3), type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_old', output: JSON.stringify({ agent_id: childUuid.toUpperCase(), nickname: 'Hooke' }) } },
  ]);
  syncCodex(db, parentUuid, parent);
  syncCodex(db, childUuid, jsonl([
    { timestamp: at(0), type: 'session_meta', payload: { id: childUuid, cwd: '/work/project', timestamp: at(0), source: { subagent: { thread_spawn: { parent_thread_id: parentUuid, depth: 1 } } } } },
    { timestamp: at(4), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'On it' }] } },
  ]));
  assert.equal(spawnLink(db, parentUuid, 'spawn_agent')?.subagent_session_id, childUuid);
});

test('the upgrade clears a link on a tool that never starts a subagent, even when its transcript is gone', () => {
  const db = store();
  syncClaude(db, 'claude-gone', claudeParent('claude-gone', 'a00000000000000bb', [
    { type: 'assistant', sessionId: 'claude-gone', cwd: '/work/project', timestamp: at(20), message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'toolu_ask', name: 'AskUserQuestion', input: { questions: [] } },
    ] } },
  ]));
  db.exec("UPDATE tool_calls SET subagent_session_id = 'agent-oneshots' WHERE tool_name = 'AskUserQuestion'");
  db.exec('ALTER TABLE tool_calls DROP COLUMN subagent_handle; ALTER TABLE browsing_sessions DROP COLUMN agent_handle; PRAGMA user_version = 35');
  initSchema(db);
  assert.equal(spawnLink(db, 'claude-gone', 'AskUserQuestion')?.subagent_session_id, null);
  assert.equal(spawnLink(db, 'claude-gone', 'Agent')?.subagent_session_id, 'agent-a00000000000000bb', 'a spawn call keeps its link');
});

test('a non-spawn tool whose output names a session id neither links nor reparents it', () => {
  const db = store();
  syncCodex(db, childUuid, jsonl([codexMeta(childUuid)]));
  const before = child(db, childUuid);
  syncCodex(db, parentUuid, jsonl([
    codexMeta(parentUuid),
    { timestamp: at(2), type: 'response_item', payload: { type: 'function_call', name: 'list_agents', call_id: 'call_list', arguments: '{}' } },
    { timestamp: at(3), type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_list', output: JSON.stringify({ agent_id: childUuid }) } },
  ]));
  assert.deepEqual(child(db, childUuid), before);
  assert.deepEqual(spawnLink(db, parentUuid, 'list_agents'), { subagent_session_id: null, subagent_handle: null });
});

test('a child synced after its parent takes the handle the parent\'s call gave it', () => {
  const db = store();
  const childId = 'b56d7a14-87b9-40dc-91d8-67fab55ac805';
  const session = (id: string, toolCalls: ParsedSession['toolCalls'], relationship: string | null): ParsedSession => ({
    messages: [{ session_id: id, ordinal: 0, role: 'assistant', content: '[]', timestamp: at(1), has_thinking: 0, has_tool_use: toolCalls.length ? 1 : 0, content_length: 2 }],
    toolCalls,
    metadata: {
      session_id: id, project: 'project', agent: 'antigravity', first_message: null, started_at: at(1), ended_at: at(1),
      message_count: 1, user_message_count: 0, parent_session_id: null, relationship_type: relationship,
    },
  });
  insertParsedSession(db, session('ag-parent-first', [{
    session_id: 'ag-parent-first', tool_name: 'invoke_subagent', category: 'agent', tool_use_id: 'call-1', input_json: '{}',
    subagent_session_id: childId, subagent_handle: childId, message_ordinal: 0,
  }], null), '/work/ag-parent-first', 1, 'hash-parent');
  insertParsedSession(db, session(childId, [], 'subagent'), `/work/${childId}`, 1, 'hash-child');
  assert.equal(child(db, childId)?.agent_handle, childId);
  assert.equal(child(db, childId)?.parent_session_id, 'ag-parent-first');
});

for (const order of ['child before fork', 'fork before child'] as const) {
  test(`a fork that copies a spawn result does not take the subagent from its real parent (${order})`, () => {
    const db = store();
    const forkUuid = '019d0000-0000-7000-8000-000000000009';
    const spawnLines = [
      { timestamp: at(2), type: 'response_item', payload: { type: 'function_call', name: 'spawn_agent', call_id: 'call_old', arguments: JSON.stringify({ message: 'Check it' }) } },
      { timestamp: at(3), type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_old', output: JSON.stringify({ agent_id: childUuid }) } },
    ];
    const childContent = jsonl([
      { timestamp: at(0), type: 'session_meta', payload: { id: childUuid, cwd: '/work/project', timestamp: at(0), source: { subagent: { thread_spawn: { parent_thread_id: parentUuid, depth: 1 } } } } },
      { timestamp: at(4), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'On it' }] } },
    ]);
    syncCodex(db, parentUuid, jsonl([codexMeta(parentUuid), ...spawnLines]));
    if (order === 'child before fork') syncCodex(db, childUuid, childContent);
    syncCodex(db, forkUuid, jsonl([codexMeta(forkUuid), ...spawnLines]));
    if (order === 'fork before child') syncCodex(db, childUuid, childContent);
    assert.equal(child(db, childUuid)?.parent_session_id, parentUuid);
    syncCodex(db, childUuid, childContent + jsonl([{ timestamp: at(5), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done' }] } }]));
    assert.equal(child(db, childUuid)?.parent_session_id, parentUuid, 'a later child sync keeps its own parent');
  });
}

test('a v38 upgrade with nothing to repair writes no rollback copy', () => {
  const dir = fs.mkdtempSync(path.join(tempDir, 'v38-clean-'));
  const db = new Database(path.join(dir, 'store.db'));
  handles.push(db);
  initSchema(db);
  db.pragma('user_version = 37');
  initSchema(db);
  assert.equal(db.pragma('user_version', { simple: true }), DATA_SCHEMA_VERSION);
  assert.equal(fs.existsSync(path.join(dir, 'backups', 'rollback.db')), false);
});
