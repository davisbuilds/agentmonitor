import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const repoRoot = process.cwd();
const builtServer = path.join(repoRoot, 'dist', 'server.js');
const builtFrontend = path.join(repoRoot, 'frontend', 'dist', 'index.html');
assert.equal(fs.existsSync(builtServer), true, 'dist/server.js is missing; run pnpm build');
assert.equal(
  fs.existsSync(builtFrontend),
  true,
  'frontend/dist/index.html is missing; run pnpm build',
);

async function stopChild(child) {
  if (child.exitCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  let timeoutId;
  const timeout = new Promise(resolve => {
    timeoutId = setTimeout(resolve, 5_000, 'timeout');
  });
  const result = await Promise.race([
    exited.then(() => 'exited'),
    timeout,
  ]);
  clearTimeout(timeoutId);
  if (result === 'timeout') {
    const killed = once(child, 'exit');
    child.kill('SIGKILL');
    await killed;
  }
}

async function waitForChildExit(child, label, timeoutMs) {
  const result = await new Promise((resolve, reject) => {
    let timer;
    const cleanup = () => {
      clearTimeout(timer);
      child.off('error', onError);
      child.off('exit', onExit);
    };
    const onError = error => {
      cleanup();
      reject(new Error(`${label} could not start: ${error.message}`, { cause: error }));
    };
    const onExit = (code, signal) => {
      cleanup();
      resolve({ code, signal, timedOut: false });
    };
    timer = setTimeout(() => {
      cleanup();
      resolve({ code: null, signal: null, timedOut: true });
    }, timeoutMs);
    child.once('error', onError);
    child.once('exit', onExit);
  });

  if (result.timedOut) {
    await stopChild(child);
    throw new Error(`${label} timed out after ${timeoutMs}ms`);
  }
  return result;
}

async function runDojoRuntimeSmoke(baseUrl) {
  if (process.env['AGENTMONITOR_VERIFY_DOJO_RUNTIME'] !== '1') {
    return { status: 'not_requested' };
  }

  const runtimePath = path.resolve(
    repoRoot,
    '..',
    'dojo',
    'scripts',
    'skill_health_runtime.py',
  );
  if (!fs.existsSync(runtimePath)) {
    console.log(`Dojo runtime smoke skipped: ${runtimePath} is absent`);
    return { status: 'skipped_absent' };
  }

  const healthUrl = `${baseUrl}/api/v2/analytics/skills/health`
    + '?date_from=2026-07-01&date_to=2026-07-29';
  const python = [
    'import importlib.util, json, sys',
    'spec = importlib.util.spec_from_file_location("skill_health_runtime", sys.argv[1])',
    'module = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(module)',
    'rows = module.load_health_rows(url=sys.argv[2], path=None)',
    'if not any(row.get("name") == "test-strategy" for row in rows):',
    '    raise RuntimeError("Dojo runtime response is missing test-strategy")',
    'print(json.dumps({"rows": len(rows), "test_strategy": True}))',
  ].join('\n');
  const child = spawn('python3', ['-c', python, runtimePath, healthUrl], {
    cwd: repoRoot,
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => {
    stdout += chunk;
  });
  child.stderr.on('data', chunk => {
    stderr += chunk;
  });
  const result = await waitForChildExit(child, 'Dojo runtime smoke', 15_000);
  assert.equal(
    result.code,
    0,
    `Dojo runtime smoke failed (signal: ${result.signal ?? 'none'})\n${stderr}${stdout}`,
  );
  let payload;
  try {
    payload = JSON.parse(stdout.trim());
  } catch (error) {
    throw new Error(
      `Dojo runtime smoke returned invalid JSON on stdout\nstdout: ${stdout}\nstderr: ${stderr}`,
      { cause: error },
    );
  }
  if (stderr && process.env['AGENTMONITOR_VERIFY_DEBUG'] === '1') {
    console.error(stderr);
  }
  return { status: 'passed', ...payload };
}

function codexEvidenceFixture(codexHome, id) {
  const directory = path.join(codexHome, 'sessions', '2026', '11', '27');
  const rolloutName = `rollout-2026-11-27T11-00-00-${id}`;
  const sessionId = id.toLowerCase();
  const filePath = path.join(directory, `${rolloutName}.jsonl`);
  const cwd = '/work/context-oracle';
  const hostPath = '/host/skills/shared/SKILL.md';
  const secondHostPath = '/work/skills/shared/SKILL.md';
  const cloudPath = 'skill://example/cloud-shared';
  const recoveryPath = '/host/skills/recovered/SKILL.md';
  const instructionSentinel = 'synthetic instruction body never returned by the context endpoint';
  const block = (heading, section, ...entries) =>
    ['<skills_instructions>', `## ${heading}`, section, ...entries, '</skills_instructions>'].join('\n');
  const record = (second, type, payload) => ({
    type,
    timestamp: `2026-11-27T11:00:${String(second).padStart(2, '0')}Z`,
    payload,
  });
  const message = (second, role, text) => record(second, 'response_item', {
    type: 'message',
    role,
    content: [{ type: 'input_text', text }],
  });
  const turn = second => record(second, 'turn_context', { cwd, model: 'gpt-5.6-terra' });
  const jsonl = records => records.map(item => JSON.stringify(item) + '\n').join('');
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(filePath, jsonl([
    record(0, 'session_meta', { id, cwd, originator: 'codex_cli_rs', cli_version: '0.145.0' }),
    message(1, 'user', block('Skills', '### Available skills',
      '- quoted-only: Quoted by the user. (file: /quote/SKILL.md)')),
    message(2, 'developer', block('Host skills', '### Available skills',
      `- shared: First host skill. (file: ${hostPath})`,
      `- shared: Second host skill. (file: ${secondHostPath})`)),
    message(3, 'developer', block('Cloud skills', '### Available skills',
      `- shared: Cloud skill. (cloud package: ${cloudPath})`)),
    turn(4),
    record(5, 'world_state', { full: true, state: { agents_md: { text: instructionSentinel } } }),
  ]));
  return {
    sessionId,
    filePath,
    hostPath,
    secondHostPath,
    cloudPath,
    recoveryPath,
    instructionSentinel,
    append: (...records) => fs.appendFileSync(filePath, jsonl(records)),
    delta: message(6, 'developer', block('Host skills update', '### Added or updated skills:',
      `- renamed: Updated host skill. (file: ${hostPath})`)),
    deltaTurn: turn(7),
    rollback: record(8, 'event_msg', { type: 'thread_rolled_back', num_turns: 1 }),
    recovery: [
      message(9, 'developer', block('Host skills', '### Available skills',
        `- recovered: Full refresh after rollback. (file: ${recoveryPath})`)),
      turn(10),
    ],
  };
}

function catalogEntries(entries) {
  return entries.map(({ name, sourceLocation }) => [name, sourceLocation]);
}

function catalogHistory(context) {
  return context.catalog.occurrences.map(occurrence => [
    occurrence.catalogSource,
    occurrence.catalogKind,
    catalogEntries(occurrence.entries),
  ]);
}

const tempPrefix = path.join(os.tmpdir(), 'agentmonitor-skill-context-built-');
const tempDir = fs.mkdtempSync(tempPrefix);
const resolvedTempDir = path.resolve(tempDir);
let childForCleanup;
let closeDbForCleanup;
let portProbeForCleanup;

try {
  assert.equal(
    resolvedTempDir.startsWith(path.resolve(os.tmpdir()) + path.sep),
    true,
    'temporary directory must remain under the system temp directory',
  );
  assert.equal(
    path.basename(resolvedTempDir).startsWith('agentmonitor-skill-context-built-'),
    true,
    'temporary directory prefix mismatch',
  );

  const verifierRunId = randomUUID().replaceAll('-', '');
  const claudeSessionId = `claude-skill-oracle-${verifierRunId}`;
  const codexSessionId = `codex-skill-oracle-${verifierRunId}`;
  const antigravitySessionId = `antigravity-skill-oracle-${verifierRunId}`;
  const dbPath = path.join(resolvedTempDir, 'agentmonitor.db');
  const claudeDir = path.join(resolvedTempDir, 'claude');
  const projectsDir = path.join(claudeDir, 'projects');
  const catalogDir = path.join(resolvedTempDir, 'catalog');
  const codexHome = path.join(resolvedTempDir, 'codex');
  const antigravityHome = path.join(resolvedTempDir, 'antigravity-cli');
  fs.mkdirSync(projectsDir, { recursive: true });
  fs.mkdirSync(catalogDir, { recursive: true });
  fs.mkdirSync(path.join(codexHome, 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(antigravityHome, 'conversations'), { recursive: true });

  const portProbe = net.createServer();
  portProbeForCleanup = portProbe;
  await new Promise((resolve, reject) => {
    portProbe.listen(0, '127.0.0.1', resolve);
    portProbe.once('error', reject);
  });
  const portAddress = portProbe.address();
  assert.ok(portAddress && typeof portAddress !== 'string');
  const port = portAddress.port;
  await new Promise(resolve => portProbe.close(resolve));
  portProbeForCleanup = undefined;

  Object.assign(process.env, {
    AGENTMONITOR_DB_PATH: dbPath,
    AGENTMONITOR_HOST: '127.0.0.1',
    AGENTMONITOR_PORT: String(port),
    AGENTMONITOR_PROJECTS_DIR: projectsDir,
    AGENTMONITOR_CLAUDE_DIR: claudeDir,
    AGENTMONITOR_ANTIGRAVITY_DIR: antigravityHome,
    AGENTMONITOR_SKILL_CATALOG_DIRS: catalogDir,
    AGENTMONITOR_AUTO_IMPORT_MINUTES: '0',
    AGENTMONITOR_HOOK_SPOOL_DIR: path.join(resolvedTempDir, 'hook-spool'),
    AGENTMONITOR_EXECUTIONS_DIR: path.join(resolvedTempDir, 'executions'),
    AGENTMONITOR_GIT_POLL_INTERVAL_MS: '0',
    AGENTMONITOR_CLAUDE_QUOTA_POLL_ENABLED: 'false',
    AGENTMONITOR_ANTIGRAVITY_QUOTA_POLL_ENABLED: 'false',
    CODEX_HOME: codexHome,
  });

  const { config } = await import('../dist/config.js');
  assert.equal(config.dbPath, dbPath, 'built verification must use the disposable database');
  const { initSchema } = await import('../dist/db/schema.js');
  const { getDb, closeDb } = await import('../dist/db/connection.js');
  closeDbForCleanup = closeDb;
  const {
    insertParsedSession,
    parseSessionMessages,
  } = await import('../dist/parser/claude-code.js');
  const { parseCodexSessionMessages } = await import('../dist/parser/codex-sessions.js');
  const { syncCodexLiveSession } = await import('../dist/live/codex-adapter.js');
  const { parseAntigravitySessions } = await import('../dist/parser/antigravity-sessions.js');
  const { syncAntigravityLiveSession } = await import('../dist/live/antigravity-adapter.js');
  const { default: SqliteDatabase } = await import('better-sqlite3');
  const { syncCodexSessionFileDetailed } = await import('../dist/watcher/index.js');

  initSchema();
  const db = getDb();
  assert.equal(db.name, dbPath);
  db.prepare(`
    INSERT INTO skill_catalog_snapshots (
      name, version, first_seen_at, last_seen_at
    ) VALUES ('test-strategy', '1.0.0', '2026-06-01T00:00:00Z', '2026-08-01T00:00:00Z')
  `).run();

  const claudeSkillLine = (timestamp, id, skill = 'test-strategy') => JSON.stringify({
    type: 'assistant',
    cwd: '/work/alpha',
    timestamp,
    message: {
      role: 'assistant',
      content: [{
        type: 'tool_use',
        id,
        name: 'Skill',
        input: { skill },
      }],
    },
  });
  const additionalClaudeSkills = Array.from(
    { length: 35 },
    (_, index) => claudeSkillLine(
      '2026-07-10T09:59:00Z',
      `claude-fixture-${index + 1}`,
      `fixture-skill-${String(index + 1).padStart(2, '0')}`,
    ),
  );
  const claudeSource = [
    ...additionalClaudeSkills,
    claudeSkillLine('2026-07-10T10:00:00Z', 'claude-first'),
    claudeSkillLine('2026-07-10T10:01:00Z', 'claude-repeat'),
    JSON.stringify({
      type: 'system',
      subtype: 'compact_boundary',
      cwd: '/work/alpha',
      timestamp: '2026-07-10T10:02:00Z',
    }),
    claudeSkillLine('2026-07-10T10:03:00Z', 'claude-rehydration'),
  ].join('\n');
  const claudePath = path.join(
    projectsDir,
    '-work-alpha',
    `${claudeSessionId}.jsonl`,
  );
  fs.mkdirSync(path.dirname(claudePath), { recursive: true });
  fs.writeFileSync(claudePath, claudeSource);
  insertParsedSession(
    db,
    parseSessionMessages(
      claudeSource,
      claudeSessionId,
      claudePath,
    ),
    claudePath,
    Buffer.byteLength(claudeSource),
    'built-claude-oracle',
  );

  const catalog = `<skills_instructions>
## Skills
- test-strategy: Guide agents to test behavior. (file: /skills/test-strategy/SKILL.md)
</skills_instructions>`;
  const codexSkillLine = timestamp => JSON.stringify({
    type: 'response_item',
    timestamp,
    payload: {
      name: 'exec_command',
      arguments: JSON.stringify({
        cmd: 'cat /skills/test-strategy/SKILL.md',
      }),
    },
  });
  const codexSource = [
    JSON.stringify({
      type: 'session_meta',
      timestamp: '2026-07-10T11:00:00Z',
      payload: {
        cwd: '/work/codex',
        originator: 'codex_cli_rs',
        cli_version: '0.145.0',
      },
    }),
    JSON.stringify({
      type: 'response_item',
      timestamp: '2026-07-10T11:00:01Z',
      payload: {
        role: 'developer',
        content: [{ type: 'input_text', text: catalog }],
      },
    }),
    JSON.stringify({
      type: 'turn_context',
      timestamp: '2026-07-10T11:00:01Z',
      payload: { cwd: '/work/codex', model: 'gpt-5.6-terra' },
    }),
    codexSkillLine('2026-07-10T11:00:02Z'),
    JSON.stringify({
      type: 'compacted',
      timestamp: '2026-07-10T11:00:03Z',
      payload: { replacement_history: [] },
    }),
    codexSkillLine('2026-07-10T11:00:04Z'),
  ].join('\n');
  const codexPath = path.join(
    resolvedTempDir,
    path.basename(codexHome),
    'sessions',
    '2026',
    '07',
    '10',
    `${codexSessionId}.jsonl`,
  );
  fs.mkdirSync(path.dirname(codexPath), { recursive: true });
  fs.writeFileSync(codexPath, codexSource);
  const parsedCodex = parseCodexSessionMessages(
    codexSource,
    codexSessionId,
    codexPath,
  );
  insertParsedSession(
    db,
    parsedCodex,
    codexPath,
    Buffer.byteLength(codexSource),
    'built-codex-oracle',
  );
  syncCodexLiveSession(db, parsedCodex);

  const antigravityDbPath = path.join(
    antigravityHome,
    'conversations',
    `${antigravitySessionId}.db`,
  );
  const agrConvDb = new SqliteDatabase(antigravityDbPath);
  agrConvDb.exec('CREATE TABLE steps(idx INTEGER, step_type INTEGER, status INTEGER, step_payload BLOB, metadata BLOB);');
  agrConvDb.exec('CREATE TABLE gen_metadata(idx INTEGER, data BLOB);');
  agrConvDb.close();
  const agrSummaryDb = new SqliteDatabase(path.join(antigravityHome, 'conversation_summaries.db'));
  agrSummaryDb.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      preview TEXT NOT NULL DEFAULT '',
      workspace_uris TEXT NOT NULL DEFAULT '[]',
      parent_conversation_id TEXT NOT NULL DEFAULT ''
    );
  `);
  agrSummaryDb.prepare(`
    INSERT INTO conversation_summaries (conversation_id, title, preview, workspace_uris, parent_conversation_id)
    VALUES (?, 'Antigravity skill oracle', '', '["file:///work/antigravity"]', '')
  `).run(antigravitySessionId);
  agrSummaryDb.close();

  const agrSkillPath = '/Users/example/.gemini/config/skills/test-strategy/SKILL.md';
  const agrTranscriptPath = path.join(
    antigravityHome,
    'brain',
    antigravitySessionId,
    '.system_generated',
    'logs',
    'transcript_full.jsonl',
  );
  fs.mkdirSync(path.dirname(agrTranscriptPath), { recursive: true });
  const agrTranscriptEntries = [
    {
      step_index: 0,
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-07-10T12:00:00Z',
      content: '<USER_REQUEST>\nMention /Users/example/.gemini/config/skills/prose-ignored/SKILL.md only in prose.\n</USER_REQUEST>',
    },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-07-10T12:00:01Z',
      tool_calls: [{ id: 'agr-read-1', name: 'read_file', args: { Path: agrSkillPath } }],
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'DONE',
      call_id: 'agr-read-1',
      created_at: '2026-07-10T12:00:02Z',
      content: '1: ---\n2: name: test-strategy\n---',
    },
    {
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-07-10T12:00:03Z',
      tool_calls: [{ id: 'agr-read-2', name: 'read_file', args: { Path: agrSkillPath } }],
    },
    {
      step_index: 4,
      type: 'GENERIC',
      status: 'DONE',
      call_id: 'agr-read-2',
      created_at: '2026-07-10T12:00:04Z',
      content: '1: ---\n2: name: test-strategy\n---',
    },
    {
      step_index: 5,
      type: 'CHECKPOINT',
      status: 'DONE',
      created_at: '2026-07-10T12:00:05Z',
      content: '# Resuming from a compaction',
    },
    {
      step_index: 6,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-07-10T12:00:06Z',
      tool_calls: [{ id: 'agr-read-3', name: 'read_file', args: { Path: agrSkillPath } }],
    },
    {
      step_index: 7,
      type: 'GENERIC',
      status: 'DONE',
      call_id: 'agr-read-3',
      created_at: '2026-07-10T12:00:07Z',
      content: '1: ---\n2: name: test-strategy\n---',
    },
  ];
  fs.writeFileSync(
    agrTranscriptPath,
    agrTranscriptEntries.map(entry => JSON.stringify(entry)).join('\n') + '\n',
    'utf-8',
  );
  const parsedAntigravity = parseAntigravitySessions(antigravityDbPath);
  insertParsedSession(
    db,
    parsedAntigravity,
    antigravityDbPath,
    fs.statSync(antigravityDbPath).size,
    'built-antigravity-oracle',
  );
  syncAntigravityLiveSession(db, parsedAntigravity);

  assert.deepEqual(
    db.prepare(`
      SELECT agent, COUNT(*) AS observations
      FROM browsing_sessions
      JOIN session_context_observations
        ON session_context_observations.session_id = browsing_sessions.id
      GROUP BY agent
      ORDER BY agent
    `).all(),
    [
      { agent: 'antigravity', observations: 4 },
      { agent: 'claude', observations: 39 },
      { agent: 'codex', observations: 4 },
    ],
    'built parsers must seed the expected context observations before server startup',
  );

  const evidence = codexEvidenceFixture(codexHome, randomUUID());
  const missingEvidence = codexEvidenceFixture(codexHome, randomUUID());
  const downgradeEvidence = db.prepare(`
    UPDATE browsing_sessions
    SET skill_context_capabilities_json = json_remove(skill_context_capabilities_json, '$.codexEvidenceVersion')
    WHERE id = ?
  `);
  for (const fixture of [evidence, missingEvidence]) {
    assert.equal(syncCodexSessionFileDetailed(db, fixture.filePath).result, 'parsed');
    assert.equal(downgradeEvidence.run(fixture.sessionId).changes, 1);
  }
  fs.unlinkSync(missingEvidence.filePath);
  const readWatchedState = db.prepare(`
    SELECT file_hash, file_mtime, file_size FROM watched_files WHERE file_path = ?
  `);
  const oldWatchState = readWatchedState.get(evidence.filePath);
  assert.ok(oldWatchState);
  const evidenceStat = fs.statSync(evidence.filePath, { bigint: true });
  assert.equal(oldWatchState.file_mtime, evidenceStat.mtimeNs.toString());
  assert.equal(oldWatchState.file_size, Number(evidenceStat.size));
  const refreshed = syncCodexSessionFileDetailed(db, evidence.filePath);
  assert.equal(refreshed.result, 'parsed', 'normal sync must replay a stale Codex projection with unchanged source');
  assert.equal(refreshed.parse, 'full', 'legacy refresh must replace the previous projection');
  assert.deepEqual(readWatchedState.get(evidence.filePath), oldWatchState);
  assert.equal(syncCodexSessionFileDetailed(db, evidence.filePath).result, 'skipped');
  closeDb();

  const child = spawn(process.execPath, [builtServer], {
    cwd: repoRoot,
    env: { ...process.env, PATH: '/usr/bin:/bin' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  childForCleanup = child;
  let childOutput = '';
  child.stdout.on('data', chunk => {
    childOutput += chunk;
  });
  child.stderr.on('data', chunk => {
    childOutput += chunk;
  });

  const baseUrl = `http://127.0.0.1:${port}`;

  async function waitForHealth() {
    for (let attempt = 0; attempt < 80; attempt++) {
      if (child.exitCode !== null) {
        throw new Error(`built server exited early (${child.exitCode})\n${childOutput}`);
      }
      let response;
      try {
        response = await fetch(`${baseUrl}/api/health`);
      } catch {
        await new Promise(resolve => setTimeout(resolve, 100));
        continue;
      }
      if (response.ok) {
        const marker = await fetch(
          `${baseUrl}/api/v2/sessions/${encodeURIComponent(codexSessionId)}/skill-context`,
        );
        if (marker.status !== 200) {
          throw new Error(
            `loopback port ${port} answered health without the verifier session marker; `
            + 'another runtime likely claimed the selected port',
          );
        }
        const health = await response.json();
        if (health.startup?.ready === true) return;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error(`built server did not complete startup warmup\n${childOutput}`);
  }

  await waitForHealth();

  async function readContext(sessionId) {
    const response = await fetch(
      `${baseUrl}/api/v2/sessions/${encodeURIComponent(sessionId)}/skill-context`,
    );
    assert.equal(response.status, 200);
    return response.json();
  }

  function appendEvidence(...records) {
    evidence.append(...records);
    const outcome = syncCodexSessionFileDetailed(getDb(), evidence.filePath);
    assert.notEqual(outcome.result, 'error');
  }

  const missingContext = await readContext(missingEvidence.sessionId);
  for (const surface of [missingContext.catalog, missingContext.instructions, missingContext.consultationClassification]) {
    assert.equal(surface.observable, false);
    assert.equal(surface.reason, 'codex_context_evidence_unverified');
  }

  const initialContext = await readContext(evidence.sessionId);
  const initialHostEntries = [
    ['shared', evidence.hostPath],
    ['shared', evidence.secondHostPath],
  ];
  const cloudEntries = [['shared', evidence.cloudPath]];
  const initialHistory = [
    ['host', 'full', initialHostEntries],
    ['cloud', 'full', cloudEntries],
  ];
  assert.deepEqual(catalogHistory(initialContext), initialHistory);
  assert.deepEqual(
    initialContext.catalog.current.map(source => [source.source, source.status, source.basis, catalogEntries(source.entries)]),
    [
      ['host', 'observed', 'full', initialHostEntries],
      ['cloud', 'observed', 'full', cloudEntries],
    ],
  );
  assert.equal(initialContext.instructions.observable, true);
  assert.deepEqual(
    initialContext.instructions.occurrences.map(load => [load.filePath, load.memoryType, load.loadReason]),
    [[null, 'AGENTS.md', 'instruction_file_identity_unavailable']],
  );
  assert.equal(JSON.stringify(initialContext).includes(evidence.instructionSentinel), false);

  appendEvidence(evidence.delta);
  const pendingContext = await readContext(evidence.sessionId);
  assert.deepEqual(catalogHistory(pendingContext), initialHistory);
  assert.equal(pendingContext.catalog.current.find(source => source.source === 'host')?.status, 'unknown');
  appendEvidence(evidence.deltaTurn);
  const updatedContext = await readContext(evidence.sessionId);
  const updateEntries = [['renamed', evidence.hostPath]];
  const updatedHistory = [...initialHistory, ['host', 'delta', updateEntries]];
  assert.deepEqual(catalogHistory(updatedContext), updatedHistory);
  assert.deepEqual(
    updatedContext.catalog.current.map(source => [source.source, source.status, source.basis, catalogEntries(source.entries)]),
    [
      ['host', 'observed', 'delta', [...updateEntries, ['shared', evidence.secondHostPath]]],
      ['cloud', 'observed', 'full', cloudEntries],
    ],
  );

  appendEvidence(evidence.rollback);
  const rolledBackContext = await readContext(evidence.sessionId);
  assert.deepEqual(catalogHistory(rolledBackContext), updatedHistory);
  assert.deepEqual(
    rolledBackContext.catalog.current.map(source => [source.source, source.status]),
    [['host', 'unknown'], ['cloud', 'unknown']],
  );
  appendEvidence(...evidence.recovery);
  const recoveredContext = await readContext(evidence.sessionId);
  const recoveryEntries = [['recovered', evidence.recoveryPath]];
  assert.deepEqual(catalogHistory(recoveredContext), [...updatedHistory, ['host', 'full', recoveryEntries]]);
  assert.deepEqual(
    recoveredContext.catalog.current.map(source => [source.source, source.status, catalogEntries(source.entries ?? [])]),
    [['host', 'observed', recoveryEntries], ['cloud', 'unknown', []]],
  );

  const evidenceHealthResponse = await fetch(
    `${baseUrl}/api/v2/analytics/skills/health?date_from=2026-11-27&date_to=2026-11-27&agent=codex`,
  );
  assert.equal(evidenceHealthResponse.status, 200);
  const evidenceHealth = await evidenceHealthResponse.json();
  const evidenceSkills = evidenceHealth.consultations.byHarness
    .find(harness => harness.harness === 'codex')?.skills;
  assert.ok(evidenceSkills);
  assert.equal(evidenceSkills.some(skill => skill.name === 'quoted-only'), false);
  const sharedSkill = evidenceSkills.find(skill => skill.name === 'shared');
  assert.ok(sharedSkill);
  assert.equal(sharedSkill.sessionsInWindow, 2);
  assert.equal(sharedSkill.eligibleSessionsInWindow, 1);
  assert.equal(sharedSkill.exposure.jointlyEligiblePresentedSessions, 1);

  const healthResponse = await fetch(
    `${baseUrl}/api/v2/analytics/skills/health?date_from=2026-07-01&date_to=2026-07-29`,
  );
  assert.equal(healthResponse.status, 200);
  const health = await healthResponse.json();
  if (process.env['AGENTMONITOR_VERIFY_DEBUG'] === '1') {
    console.error(JSON.stringify(health.consultations, null, 2));
  }
  assert.deepEqual(
    health.consultations.byHarness.map(item => item.harness),
    ['antigravity', 'claude', 'codex'],
  );
  const antigravity = health.consultations.byHarness
    .find(item => item.harness === 'antigravity')
    ?.skills.find(skill => skill.name === 'test-strategy');
  const claude = health.consultations.byHarness
    .find(item => item.harness === 'claude')
    ?.skills.find(skill => skill.name === 'test-strategy');
  const codex = health.consultations.byHarness
    .find(item => item.harness === 'codex')
    ?.skills.find(skill => skill.name === 'test-strategy');
  assert.ok(antigravity);
  assert.ok(claude);
  assert.ok(codex);
  assert.deepEqual(antigravity.classes, {
    first_read: 1,
    rehydration_after_compaction: 1,
    repeat_no_compaction: 1,
    unclassifiable: 0,
  });
  assert.deepEqual(claude.classes, {
    first_read: 1,
    rehydration_after_compaction: 1,
    repeat_no_compaction: 1,
    unclassifiable: 0,
  });
  assert.deepEqual(codex.classes, {
    first_read: 1,
    rehydration_after_compaction: 1,
    repeat_no_compaction: 0,
    unclassifiable: 0,
  });
  const agrContextResponse = await fetch(
    `${baseUrl}/api/v2/sessions/${encodeURIComponent(antigravitySessionId)}/skill-context`,
  );
  assert.equal(agrContextResponse.status, 200);
  const agrContext = await agrContextResponse.json();
  assert.equal(agrContext.harness, 'antigravity');
  assert.deepEqual(agrContext.consultationClassification, { observable: true });
  const dojoRuntimeSmoke = await runDojoRuntimeSmoke(baseUrl);

  const realization = {
    id: 'built-codex-realization',
    harness: 'codex',
    profileIdentity: 'profile:built-smoke',
    profileComposition: ['built-smoke'],
    canonicalRevision: 'dojo@built-smoke',
    validFrom: '2026-07-01T00:00:00Z',
    validTo: '2026-12-01T00:00:00Z',
    skills: [{
      name: 'test-strategy',
      descriptionFingerprint: '1'.repeat(64),
      version: '1.0.0',
      contentIdentity: '2'.repeat(64),
    }],
    provenance: {
      producer: 'dojo',
      producerVersion: '0.1.0',
      artifactId: 'artifact:built-smoke',
      artifactRevision: 'r1',
      sourceUri: 'file:///tmp/built-smoke.json',
    },
  };
  const createResponse = await fetch(
    `${baseUrl}/api/v2/skills/expected-realizations/${realization.id}`,
    {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(realization),
    },
  );
  assert.equal(createResponse.status, 201);
  const replayResponse = await fetch(
    `${baseUrl}/api/v2/skills/expected-realizations/${realization.id}`,
    {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(realization),
    },
  );
  assert.equal(replayResponse.status, 200);
  const associateResponse = await fetch(
    `${baseUrl}/api/v2/sessions/${encodeURIComponent(codexSessionId)}/expected-skill-realization`,
    {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ realizationId: realization.id }),
    },
  );
  assert.equal(associateResponse.status, 201);
  const contextResponse = await fetch(
    `${baseUrl}/api/v2/sessions/${encodeURIComponent(codexSessionId)}/skill-context`,
  );
  assert.equal(contextResponse.status, 200);
  const context = await contextResponse.json();
  assert.equal(context.catalog.observable, true);
  assert.equal(context.expectedRealization.status, 'associated');
  assert.equal(context.catalog.occurrences[0].comparison.status, 'compared');
  assert.deepEqual(context.catalog.occurrences[0].comparison.omitted, []);
  assert.deepEqual(
    context.catalog.occurrences[0].comparison.descriptionMismatched.map(skill => skill.name),
    ['test-strategy'],
  );

  const associateSourceResponse = await fetch(
    `${baseUrl}/api/v2/sessions/${encodeURIComponent(evidence.sessionId)}/expected-skill-realization`,
    {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ realizationId: realization.id }),
    },
  );
  assert.equal(associateSourceResponse.status, 201);
  const sourceContext = await readContext(evidence.sessionId);
  assert.equal(sourceContext.expectedRealization.status, 'associated');
  for (const occurrence of sourceContext.catalog.occurrences) {
    assert.deepEqual(occurrence.comparison, { status: 'unavailable', reason: 'catalog_scope_unverified' });
  }

  const playwright = spawn(
    'pnpm',
    [
      'exec',
      'playwright',
      'test',
      'e2e/skill-consultation-analytics.spec.ts',
      '--project=chromium',
      '--reporter=line',
    ],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        AGENTMONITOR_E2E_URL: baseUrl,
      },
      stdio: 'inherit',
    },
  );
  const [playwrightCode] = await once(playwright, 'exit');
  assert.equal(playwrightCode, 0, 'skill consultation Playwright verification failed');

  console.log(
    JSON.stringify({
      builtRuntime: true,
      healthHarnesses: ['antigravity', 'claude', 'codex'],
      antigravityClasses: antigravity.classes,
      claudeClasses: claude.classes,
      codexClasses: codex.classes,
      realizationCreate: createResponse.status,
      realizationReplay: replayResponse.status,
      association: associateResponse.status,
      context: contextResponse.status,
      antigravityContext: agrContextResponse.status,
      codexContextReplay: {
        unchangedSourceReparsed: true,
        missingSourceUnverified: true,
        recoveredSources: recoveredContext.catalog.current.map(({ source, status }) => [source, status]),
      },
      dojoRuntimeSmoke,
    }),
  );
} finally {
  try {
    if (childForCleanup) await stopChild(childForCleanup);
  } finally {
    try {
      if (portProbeForCleanup?.listening) {
        await new Promise((resolve, reject) => {
          portProbeForCleanup.close(error => error ? reject(error) : resolve());
        });
      }
      closeDbForCleanup?.();
    } finally {
      assert.equal(
        resolvedTempDir.startsWith(path.resolve(os.tmpdir()) + path.sep),
        true,
        'refusing to remove a non-temp verification directory',
      );
      // WHY: Codex can still be cloning plugins at teardown, making an otherwise successful cleanup
      // fail with ENOTEMPTY.
      fs.rmSync(resolvedTempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }
}
