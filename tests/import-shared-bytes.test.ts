import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, beforeEach, mock } from 'node:test';
import Database from 'better-sqlite3';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-import-shared-bytes-'));
const singletonDbPath = path.join(tempDir, 'singleton.db');
process.env.AGENTMONITOR_DB_PATH = singletonDbPath;
process.env.AGENTMONITOR_PROJECTS_DIR = path.join(tempDir, 'empty-projects');
process.env.AGENTMONITOR_TIMEZONE = 'UTC';

const { initSchema } = await import('../src/db/schema.js');
const { closeDb, getDb } = await import('../src/db/connection.js');
const { parseClaudeCodeFile } = await import('../src/import/claude-code.js');
const { readCodexRollout, reconcileCodexRollout, CODEX_LINEAGE_VERSION } = await import('../src/import/codex-rollout.js');
const { parseCodexSessionRollouts } = await import('../src/import/codex-session.js');
const { diskStamp, isUnchangedOnDisk } = await import('../src/import/shared.js');
const { claudeHarnessAdapter, importClaudeBytes, processClaudeFile } = await import('../src/harnesses/claude.js');
const { codexHarnessAdapter, processCodexFile } = await import('../src/harnesses/codex.js');
const { createCodexRolloutInventory } = await import('../src/util/codex-rollout-history.js');

initSchema();

const extraDbs: Database.Database[] = [];

function openTempDb(name: string): Database.Database {
  const filePath = path.join(tempDir, `${name}-${crypto.randomUUID()}.db`);
  const db = new Database(filePath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  initSchema(db);
  extraDbs.push(db);
  return db;
}

function resetSingletonDb(): void {
  const db = getDb();
  assert.equal(fs.realpathSync(db.name), fs.realpathSync(singletonDbPath));
  db.exec(`
    DELETE FROM events;
    DELETE FROM sessions;
    DELETE FROM agents;
    DELETE FROM import_state;
    DELETE FROM session_trace_summary;
  `);
}

after(() => {
  for (const db of extraDbs) {
    try {
      db.close();
    } catch {
      // WHY: Cleanup must still remove the temp directory even if a handle was already closed.
    }
  }
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

beforeEach(() => {
  mock.restoreAll();
  resetSingletonDb();
});

function sha256(bytes: Buffer): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function jsonl(lines: unknown[]): string {
  return lines.map(line => JSON.stringify(line)).join('\n') + '\n';
}

function normalizedSnapshot(db: Database.Database) {
  const events = (db.prepare(`
    SELECT event_id, session_id, agent_type, event_type, tool_name, status,
           tokens_in, tokens_out, cache_read_tokens, cache_write_tokens, cache_write_1h_tokens,
           branch, project, duration_ms, client_timestamp, metadata, payload_truncated,
           model, cost_usd, cost_source, source, source_ref
    FROM events
    ORDER BY event_id
  `).all() as Array<Record<string, unknown>>);

  const sessions = (db.prepare(`
    SELECT id, agent_id, agent_type, project, branch, status, metadata
    FROM sessions
    ORDER BY id
  `).all() as Array<Record<string, unknown>>);

  const importState = (db.prepare(`
    SELECT file_path, file_hash, file_size, file_mtime, source, events_imported, parser_version
    FROM import_state
    ORDER BY file_path
  `).all() as Array<Record<string, unknown>>);

  const traceSummary = (db.prepare(`
    SELECT session_id, trace_id, agent_type, project, primary_model, started_at, ended_at,
           observation_count, error_count, tokens_in, tokens_out,
           cache_read_tokens, cache_write_tokens, cost_usd, latency_ms_total,
           coverage_json, quality_score, quality_grade, projection_version
    FROM session_trace_summary
    ORDER BY session_id
  `).all() as Array<Record<string, unknown>>);

  return { events, sessions, importState, traceSummary };
}

function writeClaudeFixture(rootDir: string, sessionId: string, extraRawLine?: string): string {
  const filePath = path.join(rootDir, 'projects', 'demo-project', `${sessionId}.jsonl`);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const lines = [
    {
      type: 'assistant',
      sessionId,
      uuid: `${sessionId}-u1`,
      timestamp: '2026-10-01T10:00:00Z',
      cwd: '/synthetic/demo-project',
      gitBranch: 'main',
      entrypoint: 'cli',
      message: {
        id: `${sessionId}-msg-1`,
        model: 'claude-sonnet-4-5-20250929',
        usage: {
          input_tokens: 1200,
          output_tokens: 300,
          cache_read_input_tokens: 500,
          cache_creation_input_tokens: 100,
        },
      },
    },
    {
      type: 'tool_use',
      sessionId,
      uuid: `${sessionId}-u2`,
      timestamp: '2026-10-01T10:01:00Z',
      cwd: '/synthetic/demo-project',
      gitBranch: 'main',
      entrypoint: 'cli',
      name: 'Bash',
      input: { command: 'pnpm test' },
    },
  ];
  const body = extraRawLine ? `${jsonl(lines)}${extraRawLine}\n` : jsonl(lines);
  fs.writeFileSync(filePath, body);
  return filePath;
}

function writeSingleCodexFixture(rootDir: string, sessionId: string, extraRawLine?: string): string {
  const filePath = path.join(rootDir, 'sessions', '2026', '11', '01', `rollout-2026-11-01T10-00-00-${sessionId}.jsonl`);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const lines = [
    {
      type: 'session_meta',
      timestamp: '2026-11-01T10:00:00Z',
      payload: {
        id: sessionId,
        cwd: '/synthetic/codex-single',
        source: 'cli',
        timestamp: '2026-11-01T10:00:00Z',
      },
    },
    {
      type: 'turn_context',
      timestamp: '2026-11-01T10:00:01Z',
      payload: { model: 'gpt-5.6-terra' },
    },
    {
      type: 'event_msg',
      timestamp: '2026-11-01T10:01:00Z',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: 20_000,
            cached_input_tokens: 8_000,
            output_tokens: 500,
          },
        },
      },
    },
  ];
  const body = extraRawLine ? `${jsonl(lines)}${extraRawLine}\n` : jsonl(lines);
  fs.writeFileSync(filePath, body);
  return filePath;
}

function writePaginatedCodexFamily(rootDir: string, sessionId: string, pageId: string, abandonedId: string) {
  const model = 'gpt-5.6-terra';
  const oldDay = '2026-11-01';
  const suffixDay = '2026-11-02';
  const today = '2026-11-11';
  const meta = (ordinal: number, day: string, extra: Record<string, unknown> = {}) => ({
    ordinal,
    type: 'session_meta',
    timestamp: `${day}T10:00:00Z`,
    payload: {
      id: sessionId,
      cwd: '/synthetic/codex-paginated',
      source: 'cli',
      timestamp: `${oldDay}T10:00:00Z`,
      history_mode: 'paginated',
      ...extra,
    },
  });
  const turn = (ordinal: number, day: string) => ({
    ordinal,
    type: 'turn_context',
    timestamp: `${day}T10:00:01Z`,
    payload: { model },
  });
  const counter = (ordinal: number, day: string, minute: number, input: number, cached: number, output: number) => ({
    ordinal,
    type: 'event_msg',
    timestamp: `${day}T10:${String(minute).padStart(2, '0')}:00Z`,
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: {
          input_tokens: input,
          cached_input_tokens: cached,
          output_tokens: output,
        },
      },
    },
  });

  const prefix = [meta(0, oldDay), turn(1, oldDay), counter(2, oldDay, 1, 200_000, 100_000, 2_000)];
  const prefixBytes = Buffer.byteLength(jsonl(prefix), 'utf8');
  const rootLines = [...prefix, turn(3, suffixDay), counter(4, suffixDay, 1, 205_000, 102_000, 2_050)];
  const pageLines = [
    meta(3, today, {
      history_base: {
        thread_id: sessionId,
        end_byte_offset: prefixBytes,
        end_ordinal_exclusive: 3,
      },
    }),
    turn(4, today),
    counter(5, today, 1, 200_000, 100_000, 2_000),
    counter(6, today, 2, 201_000, 100_400, 2_010),
  ];
  const abandonedLines = [
    meta(3, '2026-11-05', {
      history_base: {
        thread_id: sessionId,
        end_byte_offset: prefixBytes,
        end_ordinal_exclusive: 3,
      },
    }),
    turn(4, '2026-11-05'),
    counter(5, '2026-11-05', 1, 200_000, 100_000, 2_000),
    counter(6, '2026-11-05', 2, 202_000, 100_500, 2_030),
  ];

  const root = path.join(rootDir, 'sessions', 'a-root', `rollout-2026-11-01T10-00-00-${sessionId}.jsonl`);
  const abandoned = path.join(rootDir, 'sessions', 'b-abandoned', `rollout-2026-11-05T10-00-00-${abandonedId}.jsonl`);
  const page = path.join(rootDir, 'sessions', 'c-page', `rollout-2026-11-11T10-00-00-${pageId}.jsonl`);
  for (const [file, lines] of [[root, rootLines], [abandoned, abandonedLines], [page, pageLines]] as const) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, jsonl(lines));
  }
  return { root, page, abandoned };
}

test('parseClaudeCodeFile accepts pre-read content without calling fs.readFileSync', () => {
  const claudeDir = path.join(tempDir, 'claude-parse-content');
  const filePath = writeClaudeFixture(claudeDir, 'cc-parse-content-1');
  const baseline = parseClaudeCodeFile(filePath);
  const bytes = fs.readFileSync(filePath);
  const text = bytes.toString('utf-8');

  const readSpy = mock.method(fs, 'readFileSync');
  const fromBuffer = parseClaudeCodeFile(filePath, { content: bytes });
  const fromString = parseClaudeCodeFile(filePath, { content: text });

  assert.equal(readSpy.mock.callCount(), 0);
  assert.deepEqual(fromBuffer, baseline);
  assert.deepEqual(fromString, baseline);
});

test('importClaudeBytes performs zero file reads or stats and matches path-based importAll', () => {
  const claudeDir = path.join(tempDir, 'claude-bytes-parity');
  const filePath = writeClaudeFixture(claudeDir, 'cc-bytes-parity-1');
  const baselineDb = openTempDb('claude-baseline');
  const candidateDb = openTempDb('claude-candidate');

  claudeHarnessAdapter.importAll(baselineDb, { claudeDir });

  const stamp = diskStamp(filePath);
  const bytes = fs.readFileSync(filePath);
  const hash = sha256(bytes);

  const readSpy = mock.method(fs, 'readFileSync');
  const statSpy = mock.method(fs, 'statSync');

  const first = importClaudeBytes(candidateDb, filePath, { bytes, hash, stamp });
  const second = importClaudeBytes(candidateDb, filePath, { bytes, hash, stamp });

  assert.equal(readSpy.mock.callCount(), 0);
  assert.equal(statSpy.mock.callCount(), 0);
  assert.equal(first.skippedUnchanged, false);
  assert.equal(second.skippedUnchanged, true);
  assert.deepEqual(normalizedSnapshot(candidateDb), normalizedSnapshot(baselineDb));

  mock.restoreAll();
  const malformedDir = path.join(tempDir, 'claude-bytes-malformed');
  const malformedPath = writeClaudeFixture(malformedDir, 'cc-bytes-malformed-1', '{truncated');
  const malformedBaseDb = openTempDb('claude-malformed-baseline');
  const malformedCandDb = openTempDb('claude-malformed-candidate');
  claudeHarnessAdapter.importAll(malformedBaseDb, { claudeDir: malformedDir });

  const malformedStamp = diskStamp(malformedPath);
  const malformedBytes = fs.readFileSync(malformedPath);
  const malformedHash = sha256(malformedBytes);
  const malformedReadSpy = mock.method(fs, 'readFileSync');
  const malformedStatSpy = mock.method(fs, 'statSync');
  importClaudeBytes(malformedCandDb, malformedPath, {
    bytes: malformedBytes,
    hash: malformedHash,
    stamp: malformedStamp,
  });

  assert.equal(malformedReadSpy.mock.callCount(), 0);
  assert.equal(malformedStatSpy.mock.callCount(), 0);
  assert.deepEqual(normalizedSnapshot(malformedCandDb), normalizedSnapshot(malformedBaseDb));
  assert.equal(normalizedSnapshot(malformedCandDb).importState.length, 0);

  mock.restoreAll();
  const wrapperDb = openTempDb('claude-wrapper');
  const wrapperReadSpy = mock.method(fs, 'readFileSync');
  const wrappedFirst = processClaudeFile(filePath, { claudeDir }, wrapperDb);
  assert.equal(wrapperReadSpy.mock.callCount(), 1);
  assert.equal(wrappedFirst.skippedUnchanged, false);
  const wrappedSecond = processClaudeFile(filePath, { claudeDir }, wrapperDb);
  assert.equal(wrapperReadSpy.mock.callCount(), 1);
  assert.equal(wrappedSecond.skippedUnchanged, true);
  assert.deepEqual(normalizedSnapshot(wrapperDb), normalizedSnapshot(baselineDb));
});

test('single-file Codex readCache performs zero extra fs.readFileSync calls and matches importAll', () => {
  const codexDir = path.join(tempDir, 'codex-single-cache');
  const sessionId = '01a30000-0000-7000-8000-000000000001';
  const filePath = writeSingleCodexFixture(codexDir, sessionId);
  const baselineDb = openTempDb('codex-single-baseline');
  const reconcileDb = openTempDb('codex-single-reconcile');
  const processDb = openTempDb('codex-single-process');

  codexHarnessAdapter.importAll(baselineDb, { codexDir });

  const resolvedPath = path.resolve(filePath);
  const cachedRead = readCodexRollout(resolvedPath);
  const readCache = new Map([[resolvedPath, cachedRead]]);
  const inventory = createCodexRolloutInventory([resolvedPath]);

  const readPaths: string[] = [];
  const originalReadFileSync = fs.readFileSync;
  mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
    readPaths.push(path.resolve(String(args[0])));
    return originalReadFileSync.apply(fs, args);
  });

  const parsed = parseCodexSessionRollouts(resolvedPath, { codexDir, inventory, readCache });
  const reconciled = reconcileCodexRollout(resolvedPath, {
    apply: true,
    codexDir,
    inventory,
    db: reconcileDb,
    parserVersion: codexHarnessAdapter.importParserVersion,
    readCache,
  });
  const processed = processCodexFile(
    resolvedPath,
    { codexDir },
    processDb,
    codexHarnessAdapter.importParserVersion,
    inventory,
    readCache,
  );
  const processNoInvDb = openTempDb('codex-single-no-inv');
  const processedWithoutInventory = processCodexFile(
    resolvedPath,
    { codexDir },
    processNoInvDb,
    codexHarnessAdapter.importParserVersion,
    undefined,
    readCache,
  );

  const rolloutReads = readPaths.filter(file => path.basename(file) !== 'config.toml');
  assert.deepEqual(rolloutReads, []);
  assert.ok(parsed.events.length > 0);
  assert.equal(reconciled.counts.reconciled, true);
  assert.equal(processed.skippedUnchanged, false);
  assert.equal(processedWithoutInventory.skippedUnchanged, false);
  assert.deepEqual(normalizedSnapshot(reconcileDb), normalizedSnapshot(baselineDb));
  assert.deepEqual(normalizedSnapshot(processDb), normalizedSnapshot(baselineDb));
  assert.deepEqual(normalizedSnapshot(processNoInvDb), normalizedSnapshot(baselineDb));
});

test('cold-cache Codex readCache without inventory uses cached plain-file bytes with zero openSync/readSync/readFileSync calls', () => {
  const codexDir = path.join(tempDir, 'codex-cold-plain-cache');
  const sessionId = '01a35000-0000-7000-8000-000000000001';
  const filePath = path.resolve(writeSingleCodexFixture(codexDir, sessionId));
  const cachedRead = readCodexRollout(filePath);
  const readCache = new Map([[filePath, cachedRead]]);
  const targetDb = openTempDb('codex-cold-plain');

  fs.writeFileSync(filePath, 'not valid json header\n');

  const openedPaths: string[] = [];
  const originalOpenSync = fs.openSync;
  mock.method(fs, 'openSync', (...args: Parameters<typeof fs.openSync>) => {
    openedPaths.push(path.resolve(String(args[0])));
    return originalOpenSync.apply(fs, args);
  });
  const readPaths: string[] = [];
  const originalReadFileSync = fs.readFileSync;
  mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
    readPaths.push(path.resolve(String(args[0])));
    return originalReadFileSync.apply(fs, args);
  });

  const processed = processCodexFile(
    filePath,
    { codexDir },
    targetDb,
    codexHarnessAdapter.importParserVersion,
    undefined,
    readCache,
  );

  assert.equal(processed.skippedUnchanged, false);
  assert.ok(processed.eventsImported > 0);
  assert.deepEqual(openedPaths.filter(file => file === filePath), []);
  assert.deepEqual(readPaths.filter(file => path.basename(file) !== 'config.toml'), []);
});

test('paginated Codex family readCache skips cached members, reads uncached sibling once, and preserves lineage-v2 hashes', () => {
  const codexDir = path.join(tempDir, 'codex-paginated-cache');
  const sessionId = '01a40000-0000-7000-8000-000000000001';
  const pageId = '01a40000-0000-7000-8000-000000000002';
  const abandonedId = '01a40000-0000-7000-8000-000000000003';
  const { root, page, abandoned } = writePaginatedCodexFamily(codexDir, sessionId, pageId, abandonedId);

  const baselineDb = openTempDb('codex-paginated-baseline');
  const fullCacheDb = openTempDb('codex-paginated-full-cache');
  const partialCacheDb = openTempDb('codex-paginated-partial-cache');

  codexHarnessAdapter.importAll(baselineDb, { codexDir });

  const rootPath = path.resolve(root);
  const pagePath = path.resolve(page);
  const abandonedPath = path.resolve(abandoned);
  const rootRead = readCodexRollout(rootPath);
  const pageRead = readCodexRollout(pagePath);
  const abandonedRead = readCodexRollout(abandonedPath);
  const inventory = createCodexRolloutInventory([rootPath, pagePath, abandonedPath]);

  const fullCache = new Map([
    [rootPath, rootRead],
    [pagePath, pageRead],
    [abandonedPath, abandonedRead],
  ]);

  const originalReadFileSync = fs.readFileSync;
  const fullReadPaths: string[] = [];
  mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
    fullReadPaths.push(path.resolve(String(args[0])));
    return originalReadFileSync.apply(fs, args);
  });
  processCodexFile(pagePath, { codexDir }, fullCacheDb, codexHarnessAdapter.importParserVersion, inventory, fullCache);
  assert.deepEqual(fullReadPaths.filter(file => path.basename(file) !== 'config.toml'), []);
  mock.restoreAll();

  const partialCache = new Map([
    [rootPath, rootRead],
    [pagePath, pageRead],
  ]);
  const partialReadPaths: string[] = [];
  mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
    partialReadPaths.push(path.resolve(String(args[0])));
    return originalReadFileSync.apply(fs, args);
  });

  processCodexFile(pagePath, { codexDir }, partialCacheDb, codexHarnessAdapter.importParserVersion, undefined, partialCache);
  assert.deepEqual(partialReadPaths.filter(file => path.basename(file) !== 'config.toml'), [abandonedPath]);

  const baseline = normalizedSnapshot(baselineDb);
  const fullSnap = normalizedSnapshot(fullCacheDb);
  const partialSnap = normalizedSnapshot(partialCacheDb);
  assert.deepEqual(fullSnap, baseline);
  assert.deepEqual(partialSnap, baseline);

  assert.equal(fullSnap.importState.length, 3);
  const hashByFile = new Map(fullSnap.importState.map(row => [row.file_path, String(row.file_hash)]));
  for (const [file, memberRead] of [[rootPath, rootRead], [pagePath, pageRead], [abandonedPath, abandonedRead]] as const) {
    const storedHash = hashByFile.get(file) ?? '';
    assert.ok(storedHash.startsWith(`${CODEX_LINEAGE_VERSION}${memberRead.hash}:`), `expected lineage-v2 hash for ${file}, got ${storedHash}`);
  }
});

test('isolated Database handle receives all Claude and Codex writes with zero leakage into singleton getDb()', () => {
  const claudeDir = path.join(tempDir, 'isolated-claude');
  const codexSingleDir = path.join(tempDir, 'isolated-codex-single');
  const codexMalformedDir = path.join(tempDir, 'isolated-codex-malformed');
  const codexPaginatedDir = path.join(tempDir, 'isolated-codex-paginated');

  const claudeFile = writeClaudeFixture(claudeDir, 'cc-isolated-1');
  const claudeMalformedFile = writeClaudeFixture(claudeDir, 'cc-isolated-malformed', '{not-valid-json');
  const codexSingleFile = writeSingleCodexFixture(codexSingleDir, '01a50000-0000-7000-8000-000000000001');
  const codexMalformedFile = writeSingleCodexFixture(codexMalformedDir, '01a50000-0000-7000-8000-000000000009', '{broken');
  const paginated = writePaginatedCodexFamily(
    codexPaginatedDir,
    '01a60000-0000-7000-8000-000000000001',
    '01a60000-0000-7000-8000-000000000002',
    '01a60000-0000-7000-8000-000000000003',
  );

  const isolatedDb = openTempDb('isolated-target');

  const claudeBytes = fs.readFileSync(claudeFile);
  importClaudeBytes(isolatedDb, claudeFile, {
    bytes: claudeBytes,
    hash: sha256(claudeBytes),
    stamp: diskStamp(claudeFile),
  });

  const claudeMalformedBytes = fs.readFileSync(claudeMalformedFile);
  importClaudeBytes(isolatedDb, claudeMalformedFile, {
    bytes: claudeMalformedBytes,
    hash: sha256(claudeMalformedBytes),
    stamp: diskStamp(claudeMalformedFile),
  });

  const singlePath = path.resolve(codexSingleFile);
  const singleRead = readCodexRollout(singlePath);
  processCodexFile(
    singlePath,
    { codexDir: codexSingleDir },
    isolatedDb,
    codexHarnessAdapter.importParserVersion,
    createCodexRolloutInventory([singlePath]),
    new Map([[singlePath, singleRead]]),
  );

  fs.appendFileSync(singlePath, jsonl([
    {
      type: 'event_msg',
      timestamp: '2026-11-01T10:02:00Z',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: 25_000,
            cached_input_tokens: 9_000,
            output_tokens: 700,
          },
        },
      },
    },
  ]));
  const updatedSingleRead = readCodexRollout(singlePath);
  const appendedResult = processCodexFile(
    singlePath,
    { codexDir: codexSingleDir },
    isolatedDb,
    codexHarnessAdapter.importParserVersion,
    createCodexRolloutInventory([singlePath]),
    new Map([[singlePath, updatedSingleRead]]),
  );
  assert.ok(appendedResult.eventsImported > 0);
  assert.ok(appendedResult.eventsRefreshed > 0);

  writeSingleCodexFixture(codexSingleDir, '01a50000-0000-7000-8000-000000000001');
  const revertedSingleRead = readCodexRollout(singlePath);
  const revertedResult = processCodexFile(
    singlePath,
    { codexDir: codexSingleDir },
    isolatedDb,
    codexHarnessAdapter.importParserVersion,
    createCodexRolloutInventory([singlePath]),
    new Map([[singlePath, revertedSingleRead]]),
  );
  assert.ok(revertedResult.eventsRemoved > 0);

  const malformedPath = path.resolve(codexMalformedFile);
  const malformedRead = readCodexRollout(malformedPath);
  processCodexFile(
    malformedPath,
    { codexDir: codexMalformedDir },
    isolatedDb,
    codexHarnessAdapter.importParserVersion,
    createCodexRolloutInventory([malformedPath]),
    new Map([[malformedPath, malformedRead]]),
  );

  const rootPath = path.resolve(paginated.root);
  const pagePath = path.resolve(paginated.page);
  const abandonedPath = path.resolve(paginated.abandoned);
  processCodexFile(
    pagePath,
    { codexDir: codexPaginatedDir },
    isolatedDb,
    codexHarnessAdapter.importParserVersion,
    createCodexRolloutInventory([rootPath, pagePath, abandonedPath]),
    new Map([
      [rootPath, readCodexRollout(rootPath)],
      [pagePath, readCodexRollout(pagePath)],
      [abandonedPath, readCodexRollout(abandonedPath)],
    ]),
  );

  const isolatedEvents = isolatedDb.prepare('SELECT COUNT(*) AS count FROM events').get() as { count: number };
  const isolatedSessions = isolatedDb.prepare('SELECT COUNT(*) AS count FROM sessions').get() as { count: number };
  const isolatedImportState = isolatedDb.prepare('SELECT COUNT(*) AS count FROM import_state').get() as { count: number };
  const isolatedSummaries = isolatedDb.prepare('SELECT COUNT(*) AS count FROM session_trace_summary').get() as { count: number };
  const claudeSession = isolatedDb.prepare('SELECT metadata FROM sessions WHERE id = ?').get('cc-isolated-1') as { metadata: string } | undefined;

  assert.ok(isolatedEvents.count >= 10, `expected imported events in isolated DB, got ${isolatedEvents.count}`);
  assert.equal(isolatedSessions.count, 5);
  assert.equal(isolatedImportState.count, 5);
  assert.equal(isolatedSummaries.count, 5);
  assert.equal(JSON.parse(claudeSession?.metadata ?? '{}').mode, 'interactive');

  const singletonDb = getDb();
  for (const table of ['events', 'sessions', 'agents', 'import_state', 'session_trace_summary']) {
    const row = singletonDb.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number };
    assert.equal(row.count, 0, `expected zero rows leaked into singleton ${table}, got ${row.count}`);
  }
});

function appendClaudeLine(filePath: string, sessionId: string): void {
  fs.appendFileSync(filePath, jsonl([{
    type: 'tool_use',
    sessionId,
    uuid: `${sessionId}-u3`,
    timestamp: '2026-10-01T10:02:00Z',
    cwd: '/synthetic/demo-project',
    gitBranch: 'main',
    entrypoint: 'cli',
    name: 'Read',
    input: { file_path: 'README.md' },
  }]));
}

function storedImportState(db: Database.Database, filePath: string) {
  return db.prepare('SELECT file_hash, file_size, file_mtime FROM import_state WHERE file_path = ?')
    .get(filePath) as { file_hash: string; file_size: number; file_mtime: string } | undefined;
}

function importClaudeAcrossGrowth(db: Database.Database, sessionId: string, dir: string): string {
  const filePath = writeClaudeFixture(path.join(tempDir, dir), sessionId);
  const preGrowth = diskStamp(filePath);
  appendClaudeLine(filePath, sessionId);
  const bytes = fs.readFileSync(filePath);
  importClaudeBytes(db, filePath, { bytes, hash: sha256(bytes), stamp: preGrowth });
  assert.equal(storedImportState(db, filePath)?.file_size, preGrowth.size);
  return filePath;
}

test('a Claude transcript that grew between stat and read skips on disk after its next hash-matching pass', () => {
  const db = openTempDb('claude-grew-during-read');
  const filePath = importClaudeAcrossGrowth(db, 'cc-grew-during-read-1', 'claude-grew-during-read');
  const eventsBefore = normalizedSnapshot(db).events;
  const checkOptions = { parserVersion: claudeHarnessAdapter.importParserVersion };

  const second = processClaudeFile(filePath, {}, db);

  assert.equal(second.skippedUnchanged, true);
  assert.equal(storedImportState(db, filePath)?.file_size, fs.statSync(filePath).size);
  assert.equal(isUnchangedOnDisk(filePath, diskStamp(filePath), checkOptions, db), true);

  const readSpy = mock.method(fs, 'readFileSync');
  const third = processClaudeFile(filePath, {}, db);
  assert.equal(third.skippedUnchanged, true);
  assert.equal(readSpy.mock.callCount(), 0);
  assert.deepEqual(normalizedSnapshot(db).events, eventsBefore);
});

test('a dry run over a Claude transcript that grew between stat and read leaves import_state untouched', () => {
  const db = openTempDb('claude-grew-dry-run');
  const filePath = importClaudeAcrossGrowth(db, 'cc-grew-dry-run-1', 'claude-grew-dry-run');
  const stateBefore = storedImportState(db, filePath);

  const dryRun = processClaudeFile(filePath, { dryRun: true }, db);

  assert.equal(dryRun.skippedUnchanged, true);
  assert.deepEqual(storedImportState(db, filePath), stateBefore);
});

test('a single-file Codex rollout that grew between stat and read skips on disk after its next hash-matching pass', () => {
  const codexDir = path.join(tempDir, 'codex-grew-during-read');
  const sessionId = '01a30000-0000-7000-8000-0000000000a1';
  const filePath = path.resolve(writeSingleCodexFixture(codexDir, sessionId));
  const preGrowth = diskStamp(filePath);
  fs.appendFileSync(filePath, jsonl([{
    type: 'event_msg',
    timestamp: '2026-11-01T10:02:00Z',
    payload: {
      type: 'token_count',
      info: { total_token_usage: { input_tokens: 21_000, cached_input_tokens: 8_500, output_tokens: 600 } },
    },
  }]));
  const grownRead = { ...readCodexRollout(filePath), ...preGrowth };
  const db = openTempDb('codex-grew-during-read');
  const checkOptions = { parserVersion: codexHarnessAdapter.importParserVersion };

  processCodexFile(filePath, { codexDir }, db, codexHarnessAdapter.importParserVersion, undefined, new Map([[filePath, grownRead]]));
  assert.equal(storedImportState(db, filePath)?.file_size, preGrowth.size);
  const eventsBefore = normalizedSnapshot(db).events;

  const second = processCodexFile(filePath, { codexDir }, db, codexHarnessAdapter.importParserVersion);

  assert.equal(second.skippedUnchanged, true);
  assert.equal(storedImportState(db, filePath)?.file_size, fs.statSync(filePath).size);
  assert.equal(isUnchangedOnDisk(filePath, diskStamp(filePath), checkOptions, db), true);
  assert.deepEqual(normalizedSnapshot(db).events, eventsBefore);
});
