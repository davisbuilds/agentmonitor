import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, beforeEach } from 'node:test';
import Database from 'better-sqlite3';
import { DATA_SCHEMA_VERSION } from '../src/db/schema-version.js';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-parser-versioning-'));
const dbPath = path.join(tempDir, 'agentmonitor.db');
process.env.AGENTMONITOR_DB_PATH = dbPath;

const { initSchema } = await import('../src/db/schema.js');
const { closeDb, getDb } = await import('../src/db/connection.js');
const { insertEvent } = await import('../src/db/queries.js');
const { runImport, runImportAsync } = await import('../src/import/index.js');
const { claudeHarnessAdapter } = await import('../src/harnesses/claude.js');
const { codexHarnessAdapter } = await import('../src/harnesses/codex.js');
const { antigravityHarnessAdapter } = await import('../src/harnesses/antigravity.js');
const { fileSourceKey } = await import('../src/import/source-ref.js');
const {
  clearParseCheckpoints,
  syncAllCodexFiles,
  syncAllFiles,
  syncAntigravitySessionFileDetailed,
  syncCodexSessionFileDetailed,
  syncSessionFileDetailed,
} = await import('../src/watcher/index.js');
const { main: runCliMain } = await import('../src/cli.js');

initSchema();

function resetDb(): void {
  clearParseCheckpoints();
  const db = getDb();
  assert.equal(fs.realpathSync(db.name), fs.realpathSync(dbPath));
  db.exec(`
    DELETE FROM events;
    DELETE FROM sessions;
    DELETE FROM agents;
    DELETE FROM import_state;
    DELETE FROM watched_files;
    DELETE FROM browsing_sessions;
    DELETE FROM messages;
    DELETE FROM tool_calls;
    DELETE FROM session_turns;
    DELETE FROM session_items;
    DELETE FROM session_trace_summary;
    DELETE FROM session_context_observations;
    DELETE FROM session_catalog_observation_entries;
  `);
}

function encodeVarint(n: number | bigint): Buffer {
  const bytes: number[] = [];
  let v = typeof n === 'bigint' ? n : BigInt(n);
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.push(Number(v));
  return Buffer.from(bytes);
}

function pbVarint(field: number, value: number | bigint): Buffer {
  return Buffer.concat([encodeVarint((field << 3) | 0), encodeVarint(value)]);
}

function pbBytes(field: number, data: Buffer | string): Buffer {
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf-8') : data;
  return Buffer.concat([encodeVarint((field << 3) | 2), encodeVarint(buf.length), buf]);
}

function makeAntigravityDb(
  filePath: string,
  options: {
    steps: Array<{ idx: number; kindField: number; timestampSec: number }>;
    generations: Array<{ idx: number; model: string; input: number; output: number; messageId?: string; createdSec: number }>;
  },
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const convDb = new Database(filePath);
  try {
    convDb.exec(`
      CREATE TABLE IF NOT EXISTS steps (
        idx INTEGER PRIMARY KEY,
        step_type INTEGER,
        status INTEGER,
        step_payload BLOB,
        metadata BLOB
      );
      CREATE TABLE IF NOT EXISTS gen_metadata (
        idx INTEGER PRIMARY KEY,
        data BLOB
      );
    `);
    const insStep = convDb.prepare(
      'INSERT OR REPLACE INTO steps(idx, step_type, status, step_payload, metadata) VALUES (?, ?, ?, ?, ?)',
    );
    for (const s of options.steps) {
      const payload = Buffer.concat([
        pbVarint(1, s.kindField),
        pbVarint(4, 3),
        pbBytes(s.kindField, pbBytes(1, `step-${s.idx}`)),
      ]);
      const meta = pbBytes(1, pbVarint(1, s.timestampSec));
      insStep.run(s.idx, s.kindField, 3, payload, meta);
    }
    const insGen = convDb.prepare('INSERT OR REPLACE INTO gen_metadata(idx, data) VALUES (?, ?)');
    for (const g of options.generations) {
      const usageParts: Buffer[] = [
        pbVarint(1, 1531),
        pbVarint(2, g.input),
        pbVarint(3, g.output),
      ];
      if (g.messageId) usageParts.push(pbBytes(7, g.messageId));
      const gmParts: Buffer[] = [
        pbBytes(19, g.model),
        pbBytes(4, Buffer.concat(usageParts)),
        pbBytes(9, pbBytes(4, pbVarint(1, g.createdSec))),
      ];
      insGen.run(g.idx, pbBytes(1, Buffer.concat(gmParts)));
    }
  } finally {
    convDb.close();
  }
}

async function runCliCapture(args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const { exitCode } = await runCliMain(['node', 'amon', ...args], {
    stdout: { write: (chunk: string | Uint8Array) => { stdout += String(chunk); return true; } } as NodeJS.WriteStream,
    stderr: { write: (chunk: string | Uint8Array) => { stderr += String(chunk); return true; } } as NodeJS.WriteStream,
  });
  return { exitCode, stdout, stderr };
}

beforeEach(() => {
  resetDb();
});

after(() => {
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('v31 -> v32 migration is additive, adds zero indexes on events, passes fast-path, and reparses zero files', () => {
  const migrationDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-v31-upgrade-'));
  const migrationDbPath = path.join(migrationDir, 'v31.db');
  const claudeDir = path.join(migrationDir, 'claude');
  const sessionFile = path.join(claudeDir, 'projects', 'demo', 'v31-sess.jsonl');
  fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
  fs.writeFileSync(sessionFile, `${JSON.stringify({
    type: 'user',
    sessionId: 'v31-sess',
    uuid: 'u-1',
    timestamp: '2026-11-20T10:00:00Z',
    message: { role: 'user', content: 'hello v31' },
  })}\n`);
  const stat = fs.statSync(sessionFile, { bigint: true });

  const db = new Database(migrationDbPath);
  try {
    initSchema(db);
    const indexesBefore = (db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'events' ORDER BY name",
    ).pluck().all() as string[]);

    db.exec(`
      ALTER TABLE events DROP COLUMN source_ref;
      ALTER TABLE import_state DROP COLUMN parser_version;
      ALTER TABLE watched_files DROP COLUMN parser_version;
      PRAGMA user_version = 31;
    `);
    db.prepare(`
      INSERT INTO events (event_id, session_id, agent_type, event_type, source, metadata)
      VALUES ('v31-evt', 'v31-sess', 'claude_code', 'user_prompt', 'import', '{}')
    `).run();
    db.prepare(`
      INSERT INTO import_state (file_path, file_hash, file_size, file_mtime, source, events_imported)
      VALUES (?, 'hash-v31', ?, ?, 'claude-code', 1)
    `).run(sessionFile, Number(stat.size), stat.mtimeNs.toString());
    db.prepare(`
      INSERT INTO watched_files (file_path, file_hash, file_mtime, file_size, status)
      VALUES (?, 'hash-v31', ?, ?, 'parsed')
    `).run(sessionFile, stat.mtimeNs.toString(), Number(stat.size));

    initSchema(db);

    assert.equal(db.pragma('user_version', { simple: true }), DATA_SCHEMA_VERSION);
    const indexesAfter = (db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'events' ORDER BY name",
    ).pluck().all() as string[]);
    assert.deepEqual(indexesAfter, indexesBefore);

    const migratedEvent = db.prepare('SELECT source_ref FROM events WHERE event_id = ?')
      .get('v31-evt') as { source_ref: string | null };
    assert.equal(migratedEvent.source_ref, null);

    const migratedImport = db.prepare('SELECT parser_version FROM import_state WHERE file_path = ?')
      .get(sessionFile) as { parser_version: number };
    assert.equal(migratedImport.parser_version, 1);

    const migratedWatched = db.prepare('SELECT parser_version FROM watched_files WHERE file_path = ?')
      .get(sessionFile) as { parser_version: number };
    assert.equal(migratedWatched.parser_version, 1);

    const writer = new Database(migrationDbPath);
    try {
      db.pragma('busy_timeout = 0');
      writer.exec('BEGIN IMMEDIATE');
      const start = performance.now();
      initSchema(db);
      assert.ok(performance.now() - start < 50, 'v32 fast-path should skip write lock');
    } finally {
      writer.close();
      db.pragma('busy_timeout = 30000');
    }

    const imp = runImport({ source: 'claude-code', claudeDir, parserVersion: 1 }, db);
    assert.equal(imp.skippedFiles, 1);
    assert.equal(imp.parserUpgrades, 0);
    assert.equal(imp.totalEventsImported, 0);

    const sync = syncAllFiles(db, claudeDir);
    assert.equal(sync.skipped, 1);
    assert.equal(sync.parsed, 0);
    assert.equal(sync.parserUpgrades, 0);
  } finally {
    db.close();
    fs.rmSync(migrationDir, { recursive: true, force: true });
  }
});

test('Claude import persists compact source_ref and reconciles in place on parser_version bump', () => {
  const claudeDir = path.join(tempDir, 'claude-bump');
  const projectDir = path.join(claudeDir, 'projects', 'demo');
  fs.mkdirSync(projectDir, { recursive: true });

  const sessionId = 'cc-version-session';
  const filePath = path.join(projectDir, `${sessionId}.jsonl`);
  const line = {
    type: 'assistant',
    sessionId,
    uuid: 'uuid-turn-1',
    timestamp: '2026-11-20T10:00:00Z',
    cwd: '/tmp/demo',
    message: {
      id: 'msg-1',
      model: 'claude-sonnet-4-5-20250929',
      usage: { input_tokens: 100, output_tokens: 50 },
    },
  };
  fs.writeFileSync(filePath, `${JSON.stringify(line)}\n`);

  const first = runImport({ source: 'claude-code', claudeDir });
  assert.equal(first.totalEventsImported, 1);
  assert.equal(first.parserUpgrades, 0);

  const db = getDb();
  const expectedRef = `cc:${fileSourceKey(filePath)}:u:uuid-turn-1`;
  const row1 = db.prepare('SELECT id, event_id, source_ref, tokens_in FROM events WHERE session_id = ?')
    .get(sessionId) as { id: number; event_id: string; source_ref: string | null; tokens_in: number };
  assert.equal(row1.source_ref, expectedRef);

  for (const nonImportSource of ['hook', 'otel', 'api', 'benchmark'] as const) {
    insertEvent({
      event_id: `non-import-${nonImportSource}`,
      session_id: sessionId,
      agent_type: 'claude_code',
      event_type: 'tool_use',
      tool_name: 'Read',
      status: 'success',
      tokens_in: 0,
      tokens_out: 0,
      source: nonImportSource,
      source_ref: 'must-not-persist',
      metadata: {},
    });
    const stored = db.prepare('SELECT source_ref FROM events WHERE event_id = ?')
      .get(`non-import-${nonImportSource}`) as { source_ref: string | null };
    assert.equal(stored.source_ref, null);
  }

  db.prepare(`
    UPDATE events SET event_id = 'import-ccu-old-canonical', tokens_in = 999 WHERE id = ?
  `).run(row1.id);
  db.prepare(`
    INSERT INTO events (event_id, session_id, agent_type, event_type, status, tokens_in, tokens_out, source, source_ref, metadata)
    VALUES ('import-ccu-stale', ?, 'claude_code', 'response', 'success', 0, 0, 'import', ?, '{}')
  `).run(sessionId, `cc:${fileSourceKey(filePath)}:L999`);

  const nextVersion = claudeHarnessAdapter.importParserVersion + 1;
  const second = runImport({ source: 'claude-code', claudeDir, parserVersion: nextVersion });
  assert.equal(second.skippedFiles, 0);
  assert.equal(second.parserUpgrades, 1);
  assert.equal(second.totalEventsRefreshed, 1);
  assert.equal(second.totalEventsRemoved, 1);

  const afterRows = db.prepare(`
    SELECT id, event_id, source, source_ref, tokens_in
    FROM events WHERE session_id = ? ORDER BY id
  `).all(sessionId) as Array<{ id: number; event_id: string; source: string; source_ref: string | null; tokens_in: number }>;
  assert.equal(afterRows.length, 5);
  assert.equal(afterRows[0].id, row1.id);
  assert.equal(afterRows[0].event_id, row1.event_id);
  assert.equal(afterRows[0].tokens_in, 100);
  assert.equal(afterRows[0].source_ref, expectedRef);
  assert.deepEqual(
    afterRows.slice(1).map(r => r.event_id),
    ['non-import-hook', 'non-import-otel', 'non-import-api', 'non-import-benchmark'],
  );

  const state = db.prepare('SELECT parser_version FROM import_state WHERE file_path = ?')
    .get(filePath) as { parser_version: number };
  assert.equal(state.parser_version, nextVersion);
});

test('Claude parent and agent-* child transcripts isolate reconciliation and guard resumed-transcript event_id collisions', () => {
  const claudeDir = path.join(tempDir, 'claude-isolation');
  const projDir = path.join(claudeDir, 'projects', 'demo');
  const sessionId = 'shared-parent-session';
  const parentPath = path.join(projDir, `${sessionId}.jsonl`);
  const childPath = path.join(projDir, sessionId, 'subagents', 'agent-sub1.jsonl');
  const resumedPath = path.join(projDir, 'resumed-session.jsonl');
  fs.mkdirSync(path.dirname(childPath), { recursive: true });

  fs.writeFileSync(parentPath, `${JSON.stringify({
    type: 'assistant',
    sessionId,
    uuid: 'parent-uuid-1',
    timestamp: '2026-11-20T10:00:00Z',
    message: { id: 'pm-1', model: 'claude-sonnet-4-5-20250929', usage: { input_tokens: 100, output_tokens: 20 } },
  })}\n`);
  fs.writeFileSync(childPath, `${JSON.stringify({
    type: 'assistant',
    sessionId,
    isSidechain: true,
    agentId: 'sub1',
    uuid: 'child-uuid-1',
    timestamp: '2026-11-20T10:01:00Z',
    message: { id: 'cm-1', model: 'claude-sonnet-4-5-20250929', usage: { input_tokens: 40, output_tokens: 10 } },
  })}\n`);

  const first = runImport({ source: 'claude-code', claudeDir });
  assert.equal(first.totalEventsImported, 2);

  fs.writeFileSync(resumedPath, [
    JSON.stringify({
      type: 'assistant',
      sessionId: 'resumed-session',
      uuid: 'parent-uuid-1',
      timestamp: '2026-11-20T10:00:00Z',
      message: { id: 'pm-1', model: 'claude-sonnet-4-5-20250929', usage: { input_tokens: 999, output_tokens: 999 } },
    }),
    JSON.stringify({
      type: 'assistant',
      sessionId: 'resumed-session',
      uuid: 'resumed-own-uuid',
      timestamp: '2026-11-20T10:05:00Z',
      message: { id: 'rm-2', model: 'claude-sonnet-4-5-20250929', usage: { input_tokens: 50, output_tokens: 15 } },
    }),
  ].join('\n'));
  const resumedFirst = runImport({ source: 'claude-code', claudeDir });
  assert.equal(resumedFirst.totalEventsImported, 1);

  const db = getDb();
  const parentKey = fileSourceKey(parentPath);
  const childKey = fileSourceKey(childPath);
  assert.notEqual(parentKey, childKey);

  db.prepare(`
    INSERT INTO events (event_id, session_id, agent_type, event_type, status, tokens_in, tokens_out, source, source_ref, metadata)
    VALUES ('import-ccu-parent-stale', ?, 'claude_code', 'response', 'success', 0, 0, 'import', ?, '{}')
  `).run(sessionId, `cc:${parentKey}:L888`);

  const resumedKey = fileSourceKey(resumedPath);
  db.prepare(`
    INSERT INTO events (event_id, session_id, agent_type, event_type, status, tokens_in, tokens_out, source, source_ref, metadata)
    VALUES ('import-ccu-resumed-rename-collision', 'resumed-session', 'claude_code', 'llm_response', 'success', 0, 0, 'import', ?, '{}')
  `).run(`cc:${resumedKey}:u:parent-uuid-1`);

  const second = runImport({ source: 'claude-code', claudeDir, parserVersion: claudeHarnessAdapter.importParserVersion + 1 });
  assert.equal(second.parserUpgrades, 3);
  assert.equal(second.totalEventsRemoved, 1);

  const sharedRows = db.prepare(`
    SELECT source_ref, tokens_in FROM events WHERE session_id = ? ORDER BY source_ref
  `).all(sessionId) as Array<{ source_ref: string; tokens_in: number }>;
  assert.equal(sharedRows.length, 2);
  assert.ok(sharedRows.some(r => r.source_ref === `cc:${parentKey}:u:parent-uuid-1` && r.tokens_in === 100));
  assert.ok(sharedRows.some(r => r.source_ref === `cc:${childKey}:u:child-uuid-1` && r.tokens_in === 40));

  const resumedOwned = db.prepare(`
    SELECT event_id, source_ref FROM events WHERE session_id = 'resumed-session' ORDER BY id
  `).all() as Array<{ event_id: string; source_ref: string }>;
  assert.ok(resumedOwned.some(r => r.source_ref === `cc:${resumedKey}:u:resumed-own-uuid`));
});

test('date-scoped and malformed Claude imports never delete rows or bump stored parser_version', () => {
  const claudeDir = path.join(tempDir, 'claude-guards');
  const projectDir = path.join(claudeDir, 'projects', 'demo');
  fs.mkdirSync(projectDir, { recursive: true });
  const filePath = path.join(projectDir, 'guard-sess.jsonl');
  const line = JSON.stringify({
    type: 'assistant',
    sessionId: 'guard-sess',
    uuid: 'guard-u1',
    timestamp: '2026-11-20T10:00:00Z',
    message: { id: 'gm-1', model: 'claude-sonnet-4-5-20250929', usage: { input_tokens: 20, output_tokens: 10 } },
  });
  fs.writeFileSync(filePath, `${line}\n`);

  runImport({ source: 'claude-code', claudeDir });
  const db = getDb();
  const staleRef = `cc:${fileSourceKey(filePath)}:L777`;
  db.prepare(`
    INSERT INTO events (event_id, session_id, agent_type, event_type, status, tokens_in, tokens_out, source, source_ref, metadata)
    VALUES ('import-ccu-keep-on-guard', 'guard-sess', 'claude_code', 'response', 'success', 0, 0, 'import', ?, '{}')
  `).run(staleRef);

  const initialVersion = claudeHarnessAdapter.importParserVersion;
  const nextVersion = initialVersion + 1;
  const dateScoped = runImport({
    source: 'claude-code',
    claudeDir,
    from: new Date('2026-11-20T00:00:00Z'),
    parserVersion: nextVersion,
  });
  assert.equal(dateScoped.totalEventsRemoved, 0);
  assert.ok(db.prepare('SELECT 1 FROM events WHERE event_id = ?').get('import-ccu-keep-on-guard'));
  assert.equal(
    (db.prepare('SELECT parser_version FROM import_state WHERE file_path = ?').get(filePath) as { parser_version: number }).parser_version,
    initialVersion,
  );

  fs.writeFileSync(filePath, `${line}\n{truncated-json`);
  const malformed = runImport({ source: 'claude-code', claudeDir, parserVersion: nextVersion });
  assert.equal(malformed.totalEventsRemoved, 0);
  assert.ok(db.prepare('SELECT 1 FROM events WHERE event_id = ?').get('import-ccu-keep-on-guard'));
  assert.equal(
    (db.prepare('SELECT parser_version FROM import_state WHERE file_path = ?').get(filePath) as { parser_version: number }).parser_version,
    initialVersion,
  );
});

test('Codex import persists compact source_ref, updates canonical event_id renames in place on version bump, and protects OTEL rows', () => {
  const codexDir = path.join(tempDir, 'codex-bump');
  const sessionsDir = path.join(codexDir, 'sessions', '2026', '11', '20');
  fs.mkdirSync(sessionsDir, { recursive: true });
  const sessionId = 'aaaaaaaa-1111-7222-8333-444444444444';
  const rolloutPath = path.join(sessionsDir, `rollout-2026-11-20T10-00-00-${sessionId}.jsonl`);
  const lines = [
    { type: 'session_meta', timestamp: '2026-11-20T10:00:00Z', payload: { id: sessionId, cwd: '/tmp/demo', timestamp: '2026-11-20T10:00:00Z' } },
    { type: 'turn_context', timestamp: '2026-11-20T10:00:01Z', payload: { model: 'gpt-5.6-sol' } },
    {
      type: 'token_usage_record',
      timestamp: '2026-11-20T10:00:02Z',
      payload: {
        response_id: 'resp-codex-1',
        thread_id: sessionId,
        usage: { input_tokens: 200, cached_input_tokens: 50, output_tokens: 40 },
        thread_token_usage: { input_tokens: 200, cached_input_tokens: 50, output_tokens: 40 },
      },
    },
  ];
  fs.writeFileSync(rolloutPath, `${lines.map(l => JSON.stringify(l)).join('\n')}\n`);

  const first = runImport({ source: 'codex', codexDir });
  assert.equal(first.totalEventsImported, 3);
  assert.equal(first.parserUpgrades, 0);

  const db = getDb();
  const key = fileSourceKey(rolloutPath);
  const reqRow = db.prepare(`
    SELECT id, event_id, source_ref, tokens_in FROM events WHERE session_id = ? AND event_type = 'llm_response'
  `).get(sessionId) as { id: number; event_id: string; source_ref: string | null; tokens_in: number };
  assert.equal(reqRow.source_ref, `cdx:${key}:r:resp-codex-1`);

  insertEvent({
    event_id: 'codex-otel-keep',
    session_id: sessionId,
    agent_type: 'codex',
    event_type: 'llm_response',
    status: 'success',
    tokens_in: 12,
    tokens_out: 8,
    source: 'otel',
    metadata: {},
  });

  db.prepare(`
    UPDATE events SET event_id = 'import-cdx-old-canonical', tokens_in = 999 WHERE id = ?
  `).run(reqRow.id);
  db.prepare(`
    INSERT INTO events (event_id, session_id, agent_type, event_type, status, tokens_in, tokens_out, source, source_ref, metadata)
    VALUES ('import-cdx-stale-row', ?, 'codex', 'llm_response', 'success', 1, 1, 'import', ?, '{}')
  `).run(sessionId, `cdx:${key}:L999`);

  const nextVersion = codexHarnessAdapter.importParserVersion + 1;
  const second = runImport({ source: 'codex', codexDir, parserVersion: nextVersion });
  assert.equal(second.parserUpgrades, 1);
  assert.equal(second.totalEventsRefreshed, 1);
  assert.equal(second.totalEventsRemoved, 1);

  const updatedReq = db.prepare(`
    SELECT id, event_id, source_ref, tokens_in FROM events WHERE session_id = ? AND source = 'import' AND event_type = 'llm_response'
  `).all(sessionId) as Array<{ id: number; event_id: string; source_ref: string; tokens_in: number }>;
  assert.equal(updatedReq.length, 1);
  assert.equal(updatedReq[0].id, reqRow.id);
  assert.equal(updatedReq[0].event_id, reqRow.event_id);
  assert.equal(updatedReq[0].tokens_in, 150);
  assert.ok(db.prepare('SELECT 1 FROM events WHERE event_id = ?').get('codex-otel-keep'));
  assert.equal(
    (db.prepare('SELECT parser_version FROM import_state WHERE file_path = ?').get(path.resolve(rolloutPath)) as { parser_version: number }).parser_version,
    nextVersion,
  );

  fs.appendFileSync(rolloutPath, '{broken-codex-json\n');
  const malformed = runImport({ source: 'codex', codexDir, parserVersion: nextVersion + 1 });
  assert.equal(malformed.totalEventsRemoved, 0);
  assert.equal(
    (db.prepare('SELECT parser_version FROM import_state WHERE file_path = ?').get(path.resolve(rolloutPath)) as { parser_version: number }).parser_version,
    nextVersion,
  );
});

test('Antigravity import persists compact source_ref, reconciles renames/deletes on version bump, and isolates non-import rows', () => {
  const agrDir = path.join(tempDir, 'agr-bump');
  const sessionId = 'bbbbbbbb-1111-2222-3333-444444444444';
  const convPath = path.join(agrDir, 'conversations', `${sessionId}.db`);
  const ts = Math.floor(Date.UTC(2026, 10, 20, 10, 0, 0) / 1000);
  makeAntigravityDb(convPath, {
    steps: [{ idx: 0, kindField: 19, timestampSec: ts }],
    generations: [{ idx: 0, model: 'gemini-4-neon', input: 300, output: 30, messageId: 'agr-msg-1', createdSec: ts + 5 }],
  });

  const first = runImport({ source: 'antigravity', antigravityDir: agrDir });
  assert.equal(first.totalEventsImported, 3);
  assert.equal(first.parserUpgrades, 0);

  const db = getDb();
  const genRow = db.prepare(`
    SELECT id, event_id, source_ref, tokens_in FROM events WHERE session_id = ? AND event_type = 'llm_response'
  `).get(sessionId) as { id: number; event_id: string; source_ref: string | null; tokens_in: number };
  assert.equal(genRow.source_ref, 'agr:gen:0');

  insertEvent({
    event_id: 'agr-hook-keep',
    session_id: sessionId,
    agent_type: 'antigravity',
    event_type: 'tool_use',
    tool_name: 'run_command',
    status: 'success',
    tokens_in: 0,
    tokens_out: 0,
    source: 'hook',
    metadata: {},
  });

  db.prepare(`
    UPDATE events SET event_id = 'import-agr-old-canonical', tokens_in = 9999 WHERE id = ?
  `).run(genRow.id);
  db.prepare(`
    INSERT INTO events (event_id, session_id, agent_type, event_type, status, tokens_in, tokens_out, source, source_ref, metadata)
    VALUES ('import-agr-stale', ?, 'antigravity', 'response', 'success', 0, 0, 'import', 'agr:step:999', '{}')
  `).run(sessionId);

  const nextVersion = antigravityHarnessAdapter.importParserVersion + 1;
  const second = runImport({ source: 'antigravity', antigravityDir: agrDir, parserVersion: nextVersion });
  assert.equal(second.parserUpgrades, 1);
  assert.equal(second.totalEventsRefreshed, 1);
  assert.equal(second.totalEventsRemoved, 1);

  const genAfter = db.prepare(`
    SELECT id, event_id, source_ref, tokens_in FROM events WHERE session_id = ? AND source = 'import' AND event_type = 'llm_response'
  `).all(sessionId) as Array<{ id: number; event_id: string; source_ref: string; tokens_in: number }>;
  assert.equal(genAfter.length, 1);
  assert.equal(genAfter[0].id, genRow.id);
  assert.equal(genAfter[0].event_id, genRow.event_id);
  assert.equal(genAfter[0].tokens_in, 300);
  assert.ok(db.prepare('SELECT 1 FROM events WHERE event_id = ?').get('agr-hook-keep'));
  assert.equal(
    (db.prepare('SELECT parser_version FROM import_state WHERE file_path = ?').get(convPath) as { parser_version: number }).parser_version,
    nextVersion,
  );
});

test('watcher parser_version bump bypasses readCheckpoint and rebuilds session_turns/session_items even when messages are unchanged', () => {
  const db = getDb();

  const claudeDir = path.join(tempDir, 'watch-claude-bump');
  const claudeFile = path.join(claudeDir, 'projects', 'demo', 'watch-cc-1.jsonl');
  fs.mkdirSync(path.dirname(claudeFile), { recursive: true });
  fs.writeFileSync(claudeFile, [
    JSON.stringify({
      type: 'user',
      sessionId: 'watch-cc-1',
      timestamp: '2026-11-20T10:00:00Z',
      cwd: '/tmp/demo',
      message: { role: 'user', content: 'Explain parser versioning' },
    }),
    JSON.stringify({
      type: 'assistant',
      sessionId: 'watch-cc-1',
      timestamp: '2026-11-20T10:00:05Z',
      cwd: '/tmp/demo',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Versions trigger clean rebuilds.' }] },
    }),
  ].join('\n') + '\n');

  const ccFirst = syncSessionFileDetailed(db, claudeFile, { parserVersion: 1 });
  assert.equal(ccFirst.result, 'parsed');
  assert.equal(ccFirst.parse, 'full');

  db.prepare("UPDATE session_turns SET title = 'stale-turn-title' WHERE session_id = ?").run('watch-cc-1');
  db.prepare("UPDATE session_items SET payload_json = '{\"stale\":true}' WHERE session_id = ?").run('watch-cc-1');

  const ccSkipped = syncSessionFileDetailed(db, claudeFile, { parserVersion: 1 });
  assert.equal(ccSkipped.result, 'skipped');
  assert.equal(
    db.prepare('SELECT title FROM session_turns WHERE session_id = ? ORDER BY id LIMIT 1').pluck().get('watch-cc-1'),
    'stale-turn-title',
  );

  const ccUpgraded = syncSessionFileDetailed(db, claudeFile, { parserVersion: 2 });
  assert.equal(ccUpgraded.result, 'parsed');
  assert.equal(ccUpgraded.parse, 'full');
  assert.equal(ccUpgraded.parserUpgrade, true);
  assert.equal(ccUpgraded.live?.reset, true);
  assert.notEqual(
    db.prepare('SELECT title FROM session_turns WHERE session_id = ? ORDER BY id LIMIT 1').pluck().get('watch-cc-1'),
    'stale-turn-title',
  );
  assert.equal(
    db.prepare('SELECT COUNT(*) FROM session_items WHERE session_id = ? AND payload_json = \'{"stale":true}\'').pluck().get('watch-cc-1'),
    0,
  );
  assert.equal(
    db.prepare('SELECT parser_version FROM watched_files WHERE file_path = ?').pluck().get(claudeFile),
    2,
  );

  const codexHome = path.join(tempDir, 'watch-codex-bump');
  const codexId = 'cccccccc-1111-7222-8333-444444444444';
  const codexFile = path.join(codexHome, 'sessions', '2026', '11', '20', `rollout-2026-11-20T10-00-00-${codexId}.jsonl`);
  fs.mkdirSync(path.dirname(codexFile), { recursive: true });
  fs.writeFileSync(codexFile, [
    JSON.stringify({ type: 'session_meta', timestamp: '2026-11-20T10:00:00Z', payload: { id: codexId, cwd: '/tmp/demo' } }),
    JSON.stringify({ type: 'response_item', timestamp: '2026-11-20T10:00:01Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Codex prompt' }] } }),
  ].join('\n') + '\n');

  const cdxFirst = syncCodexSessionFileDetailed(db, codexFile, { parserVersion: 1 });
  assert.equal(cdxFirst.result, 'parsed');
  const codexSessionKey = path.basename(codexFile, '.jsonl');
  db.prepare("UPDATE session_turns SET title = 'stale-codex-turn' WHERE session_id = ?").run(codexSessionKey);

  const cdxStats = syncAllCodexFiles(db, codexHome, { parserVersion: 2 });
  assert.equal(cdxStats.parsed, 1);
  assert.equal(cdxStats.parserUpgrades, 1);
  assert.notEqual(
    db.prepare('SELECT title FROM session_turns WHERE session_id = ? ORDER BY id LIMIT 1').pluck().get(codexSessionKey),
    'stale-codex-turn',
  );
  assert.equal(
    db.prepare('SELECT parser_version FROM watched_files WHERE file_path = ?').pluck().get(path.resolve(codexFile)),
    2,
  );
});

test('Antigravity watcher and importer parser_versions upgrade independently without forcing the sibling pipeline', () => {
  const db = getDb();
  const agrDir = path.join(tempDir, 'agr-dual-pipeline');
  const sessionId = 'dddddddd-1111-2222-3333-444444444444';
  const convPath = path.join(agrDir, 'conversations', `${sessionId}.db`);
  const ts = Math.floor(Date.UTC(2026, 10, 20, 10, 0, 0) / 1000);
  makeAntigravityDb(convPath, {
    steps: [{ idx: 0, kindField: 19, timestampSec: ts }],
    generations: [{ idx: 0, model: 'gemini-4-neon', input: 200, output: 20, messageId: 'dual-msg-1', createdSec: ts + 5 }],
  });

  const initial = syncAntigravitySessionFileDetailed(db, convPath, { parserVersion: 1, importParserVersion: 1 });
  assert.equal(initial.result, 'parsed');
  assert.equal(db.prepare('SELECT parser_version FROM watched_files WHERE file_path = ?').pluck().get(convPath), 1);
  assert.equal(db.prepare('SELECT parser_version FROM import_state WHERE file_path = ?').pluck().get(convPath), 1);

  db.prepare("UPDATE session_turns SET title = 'keep-watcher-turn' WHERE session_id = ?").run(sessionId);
  db.prepare("UPDATE events SET tokens_in = 7777 WHERE session_id = ? AND event_type = 'llm_response'").run(sessionId);

  const importOnly = syncAntigravitySessionFileDetailed(db, convPath, { parserVersion: 1, importParserVersion: 2 });
  assert.equal(importOnly.result, 'skipped');
  assert.equal(db.prepare('SELECT parser_version FROM import_state WHERE file_path = ?').pluck().get(convPath), 2);
  assert.equal(db.prepare('SELECT parser_version FROM watched_files WHERE file_path = ?').pluck().get(convPath), 1);
  assert.equal(
    db.prepare("SELECT tokens_in FROM events WHERE session_id = ? AND event_type = 'llm_response'").pluck().get(sessionId),
    200,
  );
  assert.equal(
    db.prepare('SELECT title FROM session_turns WHERE session_id = ? ORDER BY id LIMIT 1').pluck().get(sessionId),
    'keep-watcher-turn',
  );

  db.prepare("UPDATE events SET tokens_in = 8888 WHERE session_id = ? AND event_type = 'llm_response'").run(sessionId);
  const watcherOnly = syncAntigravitySessionFileDetailed(db, convPath, { parserVersion: 2, importParserVersion: 2 });
  assert.equal(watcherOnly.result, 'parsed');
  assert.equal(watcherOnly.parserUpgrade, true);
  assert.equal(watcherOnly.live?.reset, true);
  assert.equal(db.prepare('SELECT parser_version FROM watched_files WHERE file_path = ?').pluck().get(convPath), 2);
  assert.equal(db.prepare('SELECT parser_version FROM import_state WHERE file_path = ?').pluck().get(convPath), 2);
  assert.notEqual(
    db.prepare('SELECT title FROM session_turns WHERE session_id = ? ORDER BY id LIMIT 1').pluck().get(sessionId),
    'keep-watcher-turn',
  );
  assert.equal(
    db.prepare("SELECT tokens_in FROM events WHERE session_id = ? AND event_type = 'llm_response'").pluck().get(sessionId),
    8888,
  );
});

test('runImportAsync yields between files and respects AbortSignal', async () => {
  const claudeDir = path.join(tempDir, 'async-import');
  const projDir = path.join(claudeDir, 'projects', 'demo');
  fs.mkdirSync(projDir, { recursive: true });
  for (let i = 0; i < 4; i++) {
    fs.writeFileSync(path.join(projDir, `async-sess-${i}.jsonl`), `${JSON.stringify({
      type: 'assistant',
      sessionId: `async-sess-${i}`,
      uuid: `async-u-${i}`,
      timestamp: '2026-11-20T10:00:00Z',
      message: { id: `am-${i}`, model: 'claude-sonnet-4-5-20250929', usage: { input_tokens: 10, output_tokens: 5 } },
    })}\n`);
  }

  let yielded = false;
  setImmediate(() => { yielded = true; });
  const result = await runImportAsync({ source: 'claude-code', claudeDir });
  assert.equal(yielded, true, 'setImmediate callback should interleave while runImportAsync yields between files');
  assert.equal(result.totalFiles, 4);
  assert.equal(result.totalEventsImported, 4);

  const controller = new AbortController();
  setImmediate(() => controller.abort());
  const aborted = await runImportAsync({
    source: 'claude-code',
    claudeDir,
    force: true,
    signal: controller.signal,
  });
  assert.ok(aborted.totalFiles < 4, `expected abort to stop early, processed ${aborted.totalFiles} files`);
});

test('amon import --dry-run --json and amon sync sessions --dry-run --json report parser_upgrades on a read-only handle without modifying SQLite', async () => {
  const cliClaudeDir = path.join(tempDir, 'cli-dry-run-claude');
  const filePath = path.join(cliClaudeDir, 'projects', 'demo', 'cli-upgrade-sess.jsonl');
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, [
    JSON.stringify({
      type: 'user',
      sessionId: 'cli-upgrade-sess',
      uuid: 'cli-u-1',
      timestamp: '2026-11-20T10:00:00Z',
      cwd: '/tmp/demo',
      message: { role: 'user', content: 'CLI dry-run upgrade test' },
    }),
  ].join('\n') + '\n');

  runImport({ source: 'claude-code', claudeDir: cliClaudeDir });
  syncAllFiles(getDb(), cliClaudeDir);

  const db = getDb();
  db.prepare('UPDATE import_state SET parser_version = 0 WHERE file_path = ?').run(filePath);
  db.prepare('UPDATE watched_files SET parser_version = 0 WHERE file_path = ?').run(filePath);

  const writer = new Database(dbPath);
  try {
    writer.exec('BEGIN IMMEDIATE');

    const importDry = await runCliCapture([
      'import',
      '--source', 'claude-code',
      '--claude-dir', cliClaudeDir,
      '--dry-run',
      '--json',
    ]);
    assert.equal(importDry.exitCode, 0, importDry.stderr);
    const importPayload = JSON.parse(importDry.stdout) as {
      dry_run: boolean;
      parser_upgrades: number;
      files: Array<{ parserUpgrade?: boolean }>;
    };
    assert.equal(importPayload.dry_run, true);
    assert.equal(importPayload.parser_upgrades, 1);
    assert.equal(importPayload.files[0].parserUpgrade, true);

    const syncDry = await runCliCapture([
      'sync', 'sessions',
      '--source', 'claude',
      '--claude-dir', cliClaudeDir,
      '--dry-run',
      '--json',
    ]);
    assert.equal(syncDry.exitCode, 0, syncDry.stderr);
    const syncPayload = JSON.parse(syncDry.stdout) as {
      dry_run: boolean;
      claude_files: number;
      parser_upgrades: number;
    };
    assert.equal(syncPayload.dry_run, true);
    assert.equal(syncPayload.claude_files, 1);
    assert.equal(syncPayload.parser_upgrades, 1);

    const syncHuman = await runCliCapture([
      'sync', 'sessions',
      '--source', 'claude',
      '--claude-dir', cliClaudeDir,
      '--dry-run',
    ]);
    assert.equal(syncHuman.exitCode, 0, syncHuman.stderr);
    assert.match(syncHuman.stdout, /parser_upgrades:\s*1/);
  } finally {
    writer.close();
  }

  assert.equal(
    db.prepare('SELECT parser_version FROM import_state WHERE file_path = ?').pluck().get(filePath),
    0,
  );
  assert.equal(
    db.prepare('SELECT parser_version FROM watched_files WHERE file_path = ?').pluck().get(filePath),
    0,
  );
});

test('reconcile removes stale child transcript rows when an agent-*.jsonl file becomes empty without touching parent or hook rows', () => {
  const childDir = path.join(tempDir, 'claude-empty-child');
  const projectDir = path.join(childDir, 'projects', 'demo');
  fs.mkdirSync(projectDir, { recursive: true });
  const sessionId = 'sess-empty-child';
  const parentFile = path.join(projectDir, `${sessionId}.jsonl`);
  const childFile = path.join(projectDir, 'agent-child-01.jsonl');

  fs.writeFileSync(parentFile, `${JSON.stringify({
    type: 'assistant',
    sessionId,
    uuid: 'parent-a1',
    timestamp: '2026-11-24T10:00:00Z',
    message: {
      id: 'msg-parent-1',
      model: 'claude-sonnet-4-6',
      content: [{ type: 'text', text: 'parent reply' }],
      usage: { input_tokens: 100, output_tokens: 20 },
    },
  })}\n`);
  fs.writeFileSync(childFile, `${JSON.stringify({
    type: 'assistant',
    sessionId,
    uuid: 'child-a1',
    timestamp: '2026-11-24T10:01:00Z',
    message: {
      id: 'msg-child-1',
      model: 'claude-sonnet-4-6',
      content: [{ type: 'text', text: 'child reply' }],
      usage: { input_tokens: 500, output_tokens: 80 },
    },
  })}\n`);

  insertEvent({
    event_id: 'hook-empty-child-1',
    session_id: sessionId,
    agent_type: 'claude_code',
    event_type: 'tool_use',
    tool_name: 'Bash',
    status: 'success',
    tokens_in: 0,
    tokens_out: 0,
    source: 'hook',
    metadata: {},
  });

  const first = runImport({ source: 'claude-code', claudeDir: childDir });
  assert.equal(first.totalEventsImported, 2);

  const db = getDb();
  const childPrefix = `cc:${fileSourceKey(childFile)}:`;
  const parentPrefix = `cc:${fileSourceKey(parentFile)}:`;
  assert.equal(
    db.prepare('SELECT COUNT(*) FROM events WHERE session_id = ? AND source_ref LIKE ?').pluck().get(sessionId, `${childPrefix}%`),
    1,
  );

  fs.writeFileSync(childFile, '');
  const second = runImport({ source: 'claude-code', claudeDir: childDir });
  const childResult = second.files.find(file => path.resolve(file.path) === path.resolve(childFile));
  assert.ok(childResult);
  assert.equal(childResult.eventsRemoved, 1);
  assert.equal(second.totalEventsRemoved, 1);

  assert.equal(
    db.prepare('SELECT COUNT(*) FROM events WHERE session_id = ? AND source_ref LIKE ?').pluck().get(sessionId, `${childPrefix}%`),
    0,
  );
  assert.equal(
    db.prepare('SELECT COUNT(*) FROM events WHERE session_id = ? AND source_ref LIKE ?').pluck().get(sessionId, `${parentPrefix}%`),
    1,
  );
  assert.equal(
    db.prepare("SELECT COUNT(*) FROM events WHERE session_id = ? AND source = 'hook'").pluck().get(sessionId),
    1,
  );

  const summary = db.prepare('SELECT tokens_in FROM session_trace_summary WHERE session_id = ?').get(sessionId) as {
    tokens_in: number;
  };
  assert.equal(summary.tokens_in, 100);

  const third = runImport({ source: 'claude-code', claudeDir: childDir });
  const childRepeat = third.files.find(file => path.resolve(file.path) === path.resolve(childFile));
  assert.equal(childRepeat?.skippedUnchanged, true);
});

test('watcher parser upgrade clears stale Claude and Codex projections when a reparse produces zero messages', () => {
  const watchDir = path.join(tempDir, 'watcher-empty-upgrade');
  const claudeFile = path.join(watchDir, 'claude', 'projects', 'demo', 'watch-empty-claude.jsonl');
  const codexId = '019a0000-0000-7000-8000-000000000999';
  const codexSessionId = `rollout-2026-11-24T10-00-00-${codexId}`;
  const codexFile = path.join(watchDir, 'codex', 'sessions', '2026', '11', '24', `${codexSessionId}.jsonl`);
  fs.mkdirSync(path.dirname(claudeFile), { recursive: true });
  fs.mkdirSync(path.dirname(codexFile), { recursive: true });

  fs.writeFileSync(claudeFile, `${JSON.stringify({
    type: 'user',
    sessionId: 'watch-empty-claude',
    uuid: 'u-1',
    timestamp: '2026-11-24T10:00:00Z',
    message: { role: 'user', content: 'initial claude message' },
  })}\n`);
  fs.writeFileSync(codexFile, [
    JSON.stringify({
      type: 'session_meta',
      timestamp: '2026-11-24T10:00:00Z',
      payload: { id: codexId, cwd: '/workspace/demo', timestamp: '2026-11-24T10:00:00Z' },
    }),
    JSON.stringify({
      type: 'response_item',
      timestamp: '2026-11-24T10:00:01Z',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'initial codex message' }] },
    }),
  ].join('\n') + '\n');

  const db = getDb();
  assert.equal(syncSessionFileDetailed(db, claudeFile, { parserVersion: 1 }).result, 'parsed');
  assert.equal(syncCodexSessionFileDetailed(db, codexFile, { parserVersion: 1 }).result, 'parsed');
  assert.equal(db.prepare('SELECT COUNT(*) FROM browsing_sessions WHERE id = ?').pluck().get('watch-empty-claude'), 1);
  assert.equal(db.prepare('SELECT COUNT(*) FROM messages WHERE session_id = ?').pluck().get('watch-empty-claude'), 1);
  assert.equal(db.prepare('SELECT COUNT(*) FROM session_items WHERE session_id = ?').pluck().get('watch-empty-claude'), 1);
  assert.equal(db.prepare('SELECT COUNT(*) FROM browsing_sessions WHERE id = ?').pluck().get(codexId), 1);
  assert.equal(db.prepare('SELECT COUNT(*) FROM messages WHERE session_id = ?').pluck().get(codexId), 1);
  assert.equal(db.prepare('SELECT COUNT(*) FROM session_items WHERE session_id = ?').pluck().get(codexId), 1);

  fs.writeFileSync(claudeFile, `${JSON.stringify({ type: 'progress', timestamp: '2026-11-24T10:05:00Z' })}\n`);
  fs.writeFileSync(codexFile, `${JSON.stringify({
    type: 'session_meta',
    timestamp: '2026-11-24T10:00:00Z',
    payload: { id: codexId, cwd: '/workspace/demo', timestamp: '2026-11-24T10:00:00Z' },
  })}\n`);

  const claudeUpgrade = syncSessionFileDetailed(db, claudeFile, { parserVersion: 2 });
  assert.equal(claudeUpgrade.result, 'skipped');
  assert.equal(claudeUpgrade.parserUpgrade, true);
  assert.equal(db.prepare('SELECT COUNT(*) FROM browsing_sessions WHERE id = ?').pluck().get('watch-empty-claude'), 0);
  assert.equal(db.prepare('SELECT COUNT(*) FROM messages WHERE session_id = ?').pluck().get('watch-empty-claude'), 0);
  assert.equal(db.prepare('SELECT COUNT(*) FROM session_turns WHERE session_id = ?').pluck().get('watch-empty-claude'), 0);
  assert.equal(db.prepare('SELECT COUNT(*) FROM session_items WHERE session_id = ?').pluck().get('watch-empty-claude'), 0);
  assert.equal(db.prepare('SELECT parser_version FROM watched_files WHERE file_path = ?').pluck().get(claudeFile), 2);

  const codexUpgrade = syncCodexSessionFileDetailed(db, codexFile, { parserVersion: 2 });
  assert.equal(codexUpgrade.result, 'skipped');
  assert.equal(codexUpgrade.parserUpgrade, true);
  assert.equal(db.prepare('SELECT COUNT(*) FROM browsing_sessions WHERE id = ?').pluck().get(codexId), 0);
  assert.equal(db.prepare('SELECT COUNT(*) FROM messages WHERE session_id = ?').pluck().get(codexId), 0);
  assert.equal(db.prepare('SELECT COUNT(*) FROM session_turns WHERE session_id = ?').pluck().get(codexId), 0);
  assert.equal(db.prepare('SELECT COUNT(*) FROM session_items WHERE session_id = ?').pluck().get(codexId), 0);
  assert.equal(db.prepare('SELECT parser_version FROM watched_files WHERE file_path = ?').pluck().get(path.resolve(codexFile)), 2);
});
