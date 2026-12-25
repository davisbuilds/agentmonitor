import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, beforeEach } from 'node:test';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-harness-registry-'));
const dbPath = path.join(tempDir, 'agentmonitor.db');
process.env.AGENTMONITOR_DB_PATH = dbPath;

const { initSchema } = await import('../src/db/schema.js');
const { closeDb, getDb } = await import('../src/db/connection.js');
const { insertEvent } = await import('../src/db/queries.js');
const {
  HARNESS_ADAPTERS,
  getHarnessAdapter,
  selectHarnessAdapters,
} = await import('../src/harnesses/registry.js');
const {
  agentSpellings,
  browserAgentName,
  eventAgentType,
} = await import('../src/util/agent-identity.js');
const {
  findMissingSessionProjections,
  hashAntigravityDb,
} = await import('../src/watcher/index.js');
const {
  notifyHarnessActivity,
  startWatcher,
  stopWatcher,
} = await import('../src/watcher/service.js');

initSchema();

beforeEach(() => {
  const db = getDb();
  assert.equal(fs.realpathSync(db.name), fs.realpathSync(dbPath));
  db.exec(`
    DELETE FROM events;
    DELETE FROM sessions;
    DELETE FROM browsing_sessions;
    DELETE FROM session_turns;
    DELETE FROM session_items;
    DELETE FROM watched_files;
  `);
});

after(async () => {
  await stopWatcher();
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('registry resolves every harness by id, eventAgentType, and importSource', () => {
  assert.deepEqual(HARNESS_ADAPTERS.map(adapter => adapter.id), ['claude', 'codex', 'antigravity']);

  const claude = getHarnessAdapter('claude');
  assert.ok(claude);
  assert.equal(getHarnessAdapter('claude_code'), claude);
  assert.equal(getHarnessAdapter('claude-code'), claude);
  assert.equal(claude.eventAgentType, 'claude_code');
  assert.equal(claude.importSource, 'claude-code');
  assert.equal(claude.importParserVersion, 3);
  assert.equal(claude.watcherParserVersion, 2);
  assert.equal(claude.watcherImportsEvents, false);
  assert.equal(claude.defaultIntegrationMode, 'claude-jsonl');
  assert.equal(claude.defaultFidelity, 'full');

  const codex = getHarnessAdapter('codex');
  assert.ok(codex);
  assert.equal(codex.eventAgentType, 'codex');
  assert.equal(codex.importSource, 'codex');
  assert.equal(codex.importParserVersion, 3);
  assert.equal(codex.watcherParserVersion, 5);
  assert.equal(codex.watcherImportsEvents, false);
  assert.equal(codex.defaultIntegrationMode, 'codex-jsonl');
  assert.equal(codex.defaultFidelity, 'full');

  const antigravity = getHarnessAdapter('antigravity');
  assert.ok(antigravity);
  assert.equal(antigravity.eventAgentType, 'antigravity');
  assert.equal(antigravity.importSource, 'antigravity');
  assert.equal(antigravity.watcherParserVersion, 5);
  assert.equal(antigravity.watcherImportsEvents, true);
  assert.equal(antigravity.defaultIntegrationMode, 'antigravity-sqlite');
  assert.equal(antigravity.defaultFidelity, 'summary');

  assert.equal(getHarnessAdapter('opencode'), undefined);
  assert.equal(getHarnessAdapter('unknown'), undefined);
});

test('selectHarnessAdapters handles all, aliases, and unknown sources', () => {
  assert.deepEqual(selectHarnessAdapters('all').map(adapter => adapter.id), ['claude', 'codex', 'antigravity']);
  assert.deepEqual(selectHarnessAdapters('claude').map(adapter => adapter.id), ['claude']);
  assert.deepEqual(selectHarnessAdapters('claude-code').map(adapter => adapter.id), ['claude']);
  assert.deepEqual(selectHarnessAdapters('claude_code').map(adapter => adapter.id), ['claude']);
  assert.deepEqual(selectHarnessAdapters('codex').map(adapter => adapter.id), ['codex']);
  assert.deepEqual(selectHarnessAdapters('antigravity').map(adapter => adapter.id), ['antigravity']);
  assert.deepEqual(selectHarnessAdapters('unknown'), []);
});

test('agent-identity helpers back known harnesses via the registry and pass through unknown agents', () => {
  assert.equal(browserAgentName('claude_code'), 'claude');
  assert.equal(browserAgentName('claude-code'), 'claude');
  assert.equal(browserAgentName('claude'), 'claude');
  assert.equal(browserAgentName('codex'), 'codex');
  assert.equal(browserAgentName('antigravity'), 'antigravity');
  assert.equal(browserAgentName('opencode'), 'opencode');
  assert.equal(browserAgentName('pi'), 'pi');

  assert.equal(eventAgentType('claude'), 'claude_code');
  assert.equal(eventAgentType('claude-code'), 'claude_code');
  assert.equal(eventAgentType('claude_code'), 'claude_code');
  assert.equal(eventAgentType('codex'), 'codex');
  assert.equal(eventAgentType('antigravity'), 'antigravity');
  assert.equal(eventAgentType('opencode'), 'opencode');
  assert.equal(eventAgentType('pi'), 'pi');

  assert.deepEqual(agentSpellings('claude'), ['claude', 'claude_code']);
  assert.deepEqual(agentSpellings('claude_code'), ['claude', 'claude_code']);
  assert.deepEqual(agentSpellings('codex'), ['codex']);
  assert.deepEqual(agentSpellings('antigravity'), ['antigravity']);
  assert.deepEqual(agentSpellings('opencode'), ['opencode']);
});

test('findMissingSessionProjections covers every registered harness including Antigravity', () => {
  const db = getDb();
  const root = path.join(tempDir, 'missing-all');
  const claudeDir = path.join(root, 'claude');
  const codexHome = path.join(root, 'codex');
  const antigravityDir = path.join(root, 'antigravity');

  const claudeFile = path.join(claudeDir, 'projects', 'p', 'c1.jsonl');
  const codexFile = path.join(codexHome, 'sessions', '2026', '12', '01', 'rollout-1.jsonl');
  const agrFile = path.join(antigravityDir, 'conversations', 'aaaa1111-2222-3333-4444-555555555555.db');
  for (const file of [claudeFile, codexFile, agrFile]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
  }

  const insertWatched = db.prepare(`
    INSERT INTO watched_files (file_path, file_hash, file_mtime, status)
    VALUES (?, ?, ?, 'parsed')
  `);
  insertWatched.run(claudeFile, 'h1', new Date().toISOString());
  insertWatched.run(codexFile, 'h2', new Date().toISOString());
  insertWatched.run(agrFile, hashAntigravityDb(agrFile), new Date().toISOString());

  const discovered = HARNESS_ADAPTERS.flatMap(adapter => adapter.discoverSessionFiles({
    claudeDir,
    codexHome,
    antigravityDir,
  }));
  const missing = findMissingSessionProjections(db, discovered);
  assert.deepEqual(missing, [claudeFile, codexFile, agrFile].sort());
});

test('notifyHarnessActivity attaches late Antigravity directory and ignores harnesses without late attach', async () => {
  assert.equal(notifyHarnessActivity('antigravity'), false);

  const root = path.join(tempDir, 'notify-activity');
  const claudeDir = path.join(root, 'claude');
  const codexHome = path.join(root, 'codex');
  const antigravityDir = path.join(root, 'antigravity');
  fs.mkdirSync(path.join(claudeDir, 'projects'), { recursive: true });
  fs.mkdirSync(path.join(codexHome, 'sessions'), { recursive: true });

  await startWatcher({ claudeDir, codexHome, antigravityDir });
  try {
    assert.equal(notifyHarnessActivity('claude'), false);
    assert.equal(notifyHarnessActivity('codex'), false);
    assert.equal(notifyHarnessActivity('antigravity'), false);

    fs.mkdirSync(path.join(antigravityDir, 'conversations'), { recursive: true });
    assert.equal(notifyHarnessActivity('antigravity'), true);
    assert.equal(notifyHarnessActivity('antigravity'), false);
  } finally {
    await stopWatcher();
  }
});

test('insertEvent dispatches onEventIngested through the harness registry while skipping imports and benchmarks', () => {
  const db = getDb();

  const liveCodex = insertEvent({
    event_id: 'reg-codex-live-1',
    session_id: 'reg-codex-live',
    agent_type: 'codex',
    event_type: 'user_prompt',
    status: 'success',
    tokens_in: 0,
    tokens_out: 0,
    source: 'otel',
    metadata: { message: 'hello from registry' },
  });
  assert.ok(liveCodex);
  const projected = db.prepare('SELECT id, agent FROM browsing_sessions WHERE id = ?').get('reg-codex-live') as
    | { id: string; agent: string }
    | undefined;
  assert.deepEqual(projected, { id: 'reg-codex-live', agent: 'codex' });

  insertEvent({
    event_id: 'reg-codex-import-1',
    session_id: 'reg-codex-import',
    agent_type: 'codex',
    event_type: 'user_prompt',
    status: 'success',
    tokens_in: 0,
    tokens_out: 0,
    source: 'import',
    metadata: { message: 'imported prompt' },
  });
  assert.equal(
    db.prepare('SELECT id FROM browsing_sessions WHERE id = ?').get('reg-codex-import'),
    undefined,
  );

  insertEvent({
    event_id: 'reg-codex-bench-1',
    session_id: 'reg-codex-bench',
    agent_type: 'codex',
    event_type: 'user_prompt',
    status: 'success',
    tokens_in: 0,
    tokens_out: 0,
    source: 'benchmark',
    metadata: { message: 'benchmark prompt' },
  });
  assert.equal(
    db.prepare('SELECT id FROM browsing_sessions WHERE id = ?').get('reg-codex-bench'),
    undefined,
  );

  const liveClaude = insertEvent({
    event_id: 'reg-claude-live-1',
    session_id: 'reg-claude-live',
    agent_type: 'claude_code',
    event_type: 'turn_end',
    status: 'success',
    tokens_in: 0,
    tokens_out: 0,
    source: 'hook',
    metadata: {},
  });
  assert.ok(liveClaude);
  assert.deepEqual(
    db.prepare('SELECT id, agent, integration_mode, fidelity FROM browsing_sessions WHERE id = ?').get('reg-claude-live'),
    { id: 'reg-claude-live', agent: 'claude', integration_mode: 'claude-hook', fidelity: 'summary' },
  );

  insertEvent({
    event_id: 'reg-claude-api-1',
    session_id: 'reg-claude-api',
    agent_type: 'claude_code',
    event_type: 'llm_response',
    status: 'success',
    tokens_in: 10,
    tokens_out: 5,
    source: 'api',
    metadata: {},
  });
  assert.equal(
    db.prepare('SELECT id FROM browsing_sessions WHERE id = ?').get('reg-claude-api'),
    undefined,
  );

  insertEvent({
    event_id: 'reg-claude-import-1',
    session_id: 'reg-claude-import',
    agent_type: 'claude_code',
    event_type: 'user_prompt',
    status: 'success',
    tokens_in: 0,
    tokens_out: 0,
    source: 'import',
    metadata: { message: 'imported claude prompt' },
  });
  assert.equal(
    db.prepare('SELECT id FROM browsing_sessions WHERE id = ?').get('reg-claude-import'),
    undefined,
  );
});

test('the Claude watcher reports a changed transcript and not the workflow run journal beside it', async () => {
  const root = path.join(tempDir, 'claude-watch');
  const subagents = path.join(root, 'projects', 'p', 'session-a', 'subagents');
  const journal = path.join(subagents, 'workflows', 'wf_1', 'journal.jsonl');
  const transcript = path.join(subagents, 'agent-a1.jsonl');
  fs.mkdirSync(path.dirname(journal), { recursive: true });
  const changed: string[] = [];
  const claude = getHarnessAdapter('claude');
  assert.ok(claude);
  const handle = claude.createWatchers({ rootDir: root, excludePatterns: [], onFileChange: filePath => { changed.push(filePath); }, isActive: () => true });

  try {
    await handle.waitForReady(new AbortController().signal);
    fs.writeFileSync(journal, '{"type":"launched"}\n');
    fs.writeFileSync(transcript, '{"type":"user"}\n');
    const deadline = Date.now() + 8000;
    while (!changed.includes(transcript) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
    await new Promise(resolve => setTimeout(resolve, 600));

    assert.deepEqual([...new Set(changed)], [transcript]);
  } finally {
    await handle.close();
  }
});
