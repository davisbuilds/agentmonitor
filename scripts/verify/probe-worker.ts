import type * as V2Queries from '../../src/db/v2-queries.js';
import type * as WatcherIndex from '../../src/watcher/index.js';
import type * as ClaudeParser from '../../src/parser/claude-code.js';
import type * as CodexParser from '../../src/parser/codex-sessions.js';
import type * as ClaudeLive from '../../src/live/claude-adapter.js';
import type * as CodexLive from '../../src/live/codex-adapter.js';
import type * as TraceService from '../../src/trace-quality/service.js';
import type * as Connection from '../../src/db/connection.js';
import type * as Schema from '../../src/db/schema.js';
import type * as PathExcludes from '../../src/util/path-excludes.js';
import type * as RecordTypes from '../../src/parser/record-types.js';
import type * as TranscriptFile from '../../src/util/transcript-file.js';
import type * as Config from '../../src/config.js';
import type * as App from '../../src/app.js';
import type * as Storage from '../../src/db/storage.js';
import type * as TraceSummary from '../../src/trace-quality/summary.js';
import type * as LiveBloat from '../../src/db/prune-live-bloat.js';
import type * as ItemReferences from '../../src/db/item-references.js';
import type * as ClaudeSpawnResults from '../../src/db/claude-spawn-results.js';
import type * as ClaudeHarness from '../../src/harnesses/claude.js';
import type * as CodexHarness from '../../src/harnesses/codex.js';
import type * as AntigravityHarness from '../../src/harnesses/antigravity.js';
import type * as AntigravityImport from '../../src/import/antigravity.js';
import type * as AntigravitySnapshot from '../../src/import/antigravity/snapshot.js';
import type * as AntigravitySqlite from '../../src/import/antigravity/sqlite.js';
import type * as AntigravitySummary from '../../src/import/antigravity/summary.js';
import type * as AntigravityParser from '../../src/parser/antigravity-sessions.js';
import type * as AntigravityTranscript from '../../src/parser/antigravity-transcript.js';
import type * as AntigravityLive from '../../src/live/antigravity-adapter.js';
import type * as WatcherService from '../../src/watcher/service.js';
import type * as ImportSchedulerModule from '../../src/watcher/import-scheduler.js';
import type * as SourceRef from '../../src/import/source-ref.js';
import type * as CodexSessionId from '../../src/util/codex-session-id.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { once } from 'node:events';
import Database from 'better-sqlite3';
import { openReadOnly } from './readonly.js';
import { copyDatabase } from '../../src/db/backup.js';
import { analyzeQuotaDatabase } from './quota-analysis.js';
import { analyzePlanYield, HARNESS_BY_PROVIDER, PLAN_YIELD_USAGE_COLUMNS, type UsageEvent } from '../../src/usage/plan-yield.js';
import { loadPlanPrices } from '../../src/usage/plan-prices.js';
import { createCandidateIndex } from './candidate-index.js';
import { planFlags } from './plan-flags.js';
import { columnBalance, EVEN_COLUMNS_MIN_RATIO, LAYOUT_ROUTES, LAYOUT_WIDTHS } from './layout-balance.js';
import { launchPatchedChromium } from '../browser-runtime.cjs';
import { auditIndexes, explain, replicateSchema, type AuditStatement, type StatementOrigin } from './index-audit.js';
import { reviveParams, serializeParams } from './record-sql.js';
import { repoRoot, writeJson } from './session.js';
import { READERS_COPY, READERS_DIR, recordReaders } from './reader-differential.js';
import { PIPELINES_COPY, PIPELINES_COPY_DIR, PIPELINES_DIR, recordPipelines } from './pipeline-differential.js';
import { RECLAIM_COPY, SNAPSHOT_FILE, SUITE_TMP, type DatabaseTarget, type ProbeId, type ProbeOptions } from './probe.js';

const request = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')) as {
  probe: ProbeId; target: DatabaseTarget | null; options: ProbeOptions; evidence: string; snapshot_dir: string | null;
};
const built = (module: string) => pathToFileURL(path.join(repoRoot, 'dist', module)).href;
const elapsed = (start: number) => Math.round((performance.now() - start) * 100) / 100;
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

async function health(options: ProbeOptions) {
  const base = options.url ?? 'http://127.0.0.1:3141';
  const url = new URL(base);
  let server: Record<string, unknown> | null = null;
  let error: string | null = null;
  try {
    const response = await fetch(new URL('/api/health', url), { signal: AbortSignal.timeout(3_000) });
    server = await response.json() as Record<string, unknown>;
  } catch (cause) { error = String(cause); }
  let listener: Record<string, unknown> | null = null;
  try {
    const out = execFileSync('lsof', ['-nP', `-iTCP:${url.port || '80'}`, '-sTCP:LISTEN', '-Fpc'], { encoding: 'utf8' });
    const pid = out.match(/^p(\d+)/m)?.[1];
    if (pid) {
      listener = {
        pid: Number(pid),
        command: out.match(/^c(.+)$/m)?.[1] ?? null,
        started: execFileSync('ps', ['-o', 'lstart=', '-p', pid], { encoding: 'utf8' }).trim(),
        args: execFileSync('ps', ['-o', 'args=', '-p', pid], { encoding: 'utf8' }).trim(),
      };
    }
  } catch { /* WHY: The process-list tool can be unavailable even when the database can be inspected. */ }
  const dbBytes = request.target ? fs.statSync(request.target.path).size : null;
  const reported = typeof server?.db_size_bytes === 'number' ? server.db_size_bytes : null;
  return {
    measurements: {},
    observations: {
      url: base,
      server,
      server_error: error,
      listener,
      build: server?.build ?? null,
      // WHY: Unrelated database files can have equal sizes.
      database_size_matches: reported === null || dbBytes === null ? 'unknown' : reported === dbBytes,
      target_matches_running_server: 'unknown',
    },
  };
}

async function ingestion(probeOptions: ProbeOptions) {
  const db = openReadOnly(request.target!.path);
  const { createConfig } = await import(built('config.js')) as typeof Config;
  const { discoverSessionFiles, discoverCodexSessionFiles, findMissingSessionProjections } = await import(built('watcher/index.js')) as typeof WatcherIndex;
  const { antigravityHarnessAdapter } = await import(built('harnesses/antigravity.js')) as typeof AntigravityHarness;
  const { hashAntigravityImport } = await import(built('import/antigravity/snapshot.js')) as typeof AntigravitySnapshot;
  const { openReadOnlySqliteWithRetry } = await import(built('import/antigravity/sqlite.js')) as typeof AntigravitySqlite;
  const { createAntigravitySummaryLoader } = await import(built('import/antigravity/summary.js')) as typeof AntigravitySummary;
  const { resolveAntigravityTranscriptPaths } = await import(built('parser/antigravity-transcript.js')) as typeof AntigravityTranscript;
  const config = createConfig(process.env);
  const { normalizeExcludePatterns } = await import(built('util/path-excludes.js')) as typeof PathExcludes;
  const recordTypes = await import(built('parser/record-types.js')) as typeof RecordTypes;
  const { readTranscriptFile } = await import(built('util/transcript-file.js')) as typeof TranscriptFile;
  const catalogs = {
    claude: { catalog: recordTypes.CLAUDE_RECORD_TYPES, kindOf: recordTypes.claudeRecordKind },
    codex: { catalog: recordTypes.CODEX_RECORD_TYPES, kindOf: recordTypes.codexRecordKind },
  };
  const options = { excludePatterns: normalizeExcludePatterns(probeOptions.excludePatterns ?? config.sync.excludePatterns) };
  const claudeDir = probeOptions.claudeDir!;
  const codexHome = probeOptions.codexHome!;
  const antigravityDir = probeOptions.antigravityDir;
  const antigravityDirs = probeOptions.antigravityDirs;
  const files = {
    claude: discoverSessionFiles(claudeDir, options),
    codex: discoverCodexSessionFiles(codexHome, options),
  };
  const importState = new Map((db.prepare('SELECT file_path, file_hash, file_size, file_mtime FROM import_state').all() as Array<{
    file_path: string; file_hash: string; file_size: number; file_mtime: string | null;
  }>).map(row => [row.file_path, row]));
  const watched = new Map((db.prepare('SELECT file_path, status FROM watched_files').all() as Array<{
    file_path: string; status: string;
  }>).map(row => [row.file_path, row]));
  const coverage = (list: string[]) => {
    // WHY: The watcher retains no mtime for a file skipped by hash, so later modification cannot be
    // inferred.
    const watcher: Record<string, number> = { parsed: 0, skipped: 0, error: 0, unwatched: 0 };
    for (const file of list) {
      const status = watched.get(file)?.status ?? 'unwatched';
      watcher[status] = (watcher[status] ?? 0) + 1;
    }
    return { discovered: list.length, watcher, missing_browser_projection: findMissingSessionProjections(db, list).length };
  };
  const summary: Record<string, unknown> = {};
  for (const [source, list] of Object.entries(files)) {
    const imports = { unchanged: 0, changed_since_import: 0, unstamped: 0, invalidated: 0, never_imported: 0 };
    for (const file of list) {
      const stat = fs.statSync(file, { bigint: true });
      const state = importState.get(file);
      if (!state) imports.never_imported++;
      else if (state.file_hash === '') imports.invalidated++;
      else if (state.file_mtime === null) imports.unstamped++;
      else if (state.file_mtime !== stat.mtimeNs.toString() || state.file_size !== Number(stat.size)) imports.changed_since_import++;
      else imports.unchanged++;
    }
    // WHY: An unknown record type can indicate upstream format drift. Counts expose it without
    // recording content.
    const { catalog, kindOf } = catalogs[source as keyof typeof catalogs];
    const record_types = recordTypes.emptyRecordTypeTally();
    for (const file of list) recordTypes.tallyRecordTypes(readTranscriptFile(file).toString('utf8'), kindOf, catalog, record_types);
    summary[source] = { ...coverage(list), import_state: imports, record_types };
  }
  const antigravityFiles = antigravityHarnessAdapter.discoverSessionFiles({
    ...options,
    ...(antigravityDirs && antigravityDirs.length > 1
      ? { antigravityDirs }
      : antigravityDir !== undefined
        ? { antigravityDir }
        : {}),
  });
  const antigravitySummaryLoader = createAntigravitySummaryLoader();
  const antigravityImports = { unchanged: 0, changed_since_import: 0, invalidated: 0, never_imported: 0, fingerprint_unavailable: 0 };
  const antigravityRecordTypes = recordTypes.emptyRecordTypeTally();
  for (const file of antigravityFiles) {
    const state = importState.get(file);
    if (!state) antigravityImports.never_imported++;
    else if (state.file_hash === '') antigravityImports.invalidated++;
    else {
      try {
        if (state.file_hash === hashAntigravityImport(file, { summaryLoader: antigravitySummaryLoader })) antigravityImports.unchanged++;
        else antigravityImports.changed_since_import++;
      } catch {
        antigravityImports.fingerprint_unavailable++;
      }
    }
    try {
      if (fs.statSync(file).size > 0) {
        const stepRows = openReadOnlySqliteWithRetry(file, agrDb => {
          const hasSteps = agrDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'").get();
          if (!hasSteps) return [];
          return agrDb.prepare('SELECT step_type, step_payload FROM steps').all() as Array<{
            step_type: number;
            step_payload: Buffer;
          }>;
        });
        if (stepRows) recordTypes.tallyAntigravitySqliteSteps(stepRows, antigravityRecordTypes);
      }
    } catch {
      // WHY: A live Antigravity DB can be locked or rotated during the scan; skip its steps rather than failing the probe.
    }
    const { fullPath, compactPath } = resolveAntigravityTranscriptPaths(file);
    for (const transcriptPath of [fullPath, compactPath]) {
      try {
        const stat = fs.statSync(transcriptPath);
        if (!stat.isFile() || stat.size === 0) continue;
        recordTypes.tallyAntigravityTranscript(fs.readFileSync(transcriptPath, 'utf8'), antigravityRecordTypes);
        break;
      } catch {
        continue;
      }
    }
  }
  const antigravity = { ...coverage(antigravityFiles), import_state: antigravityImports, record_types: antigravityRecordTypes };
  const recency = db.prepare(`
    SELECT MAX(imported_at) AS last_import, (SELECT MAX(last_parsed_at) FROM watched_files) AS last_parse FROM import_state
  `).get();
  db.close();
  return { measurements: {}, observations: {
    discovery: {
      claude_dir: claudeDir,
      codex_home: codexHome,
      antigravity_dir: antigravityDir,
      ...(antigravityDirs && antigravityDirs.length > 1 ? { antigravity_dirs: antigravityDirs } : {}),
      exclude_patterns: options.excludePatterns,
      matches_running_service: 'unknown',
    },
    ...summary, antigravity, ...(recency as object),
  } };
}

async function monitorStats(options: ProbeOptions) {
  const db = openReadOnly(request.target!.path);
  const { monitorStatsStatements } = await import(built('db/v2-queries.js')) as typeof V2Queries;
  const runs = Math.max(1, options.runs ?? 1);
  const statements = monitorStatsStatements({ agent: options.agent, since: options.since }).statements.map(statement => {
    const plan = (db.prepare(`EXPLAIN QUERY PLAN ${statement.sql}`).all(...statement.values) as Array<{ detail: string }>)
      .map(row => row.detail);
    const samples: number[] = [];
    let rows = 0;
    for (let run = 0; run < runs; run++) {
      const start = performance.now();
      rows = db.prepare(statement.sql).all(...statement.values).length;
      samples.push(elapsed(start));
    }
    return { name: statement.name, median_ms: median(samples), samples_ms: samples, rows, plan };
  });
  db.close();
  return {
    measurements: {
      sum_statement_medians_ms: Math.round(statements.reduce((sum, entry) => sum + entry.median_ms, 0) * 100) / 100,
      statements,
    },
    observations: { filter: { agent: options.agent ?? null, since: options.since ?? null }, runs },
    limits: [runs === 1 ? 'One sample per statement, no warmup' : `${runs} samples per statement, no separate warmup`,
      'The sum of statement medians is not an endpoint latency measurement; unfiltered requests also use a product cache'],
  };
}

async function subagentLinks() {
  const { claudeSpawnResultNames } = await import(built('db/claude-spawn-results.js')) as typeof ClaudeSpawnResults;
  const db = openReadOnly(request.target!.path);
  try {
    const share = (part: number, whole: number) => whole > 0 ? Math.round((part / whole) * 10_000) / 10_000 : null;
    const children = db.prepare(`
      SELECT c.id, c.agent, c.parent_session_id, c.agent_handle, substr(c.started_at, 1, 7) AS month,
        EXISTS (SELECT 1 FROM tool_calls t WHERE t.subagent_session_id = c.id) AS linked,
        EXISTS (SELECT 1 FROM browsing_sessions p WHERE p.id = c.parent_session_id) AS parent_present
      FROM browsing_sessions c WHERE c.relationship_type = 'subagent'
    `).all() as Array<{ id: string; agent: string; parent_session_id: string | null; agent_handle: string | null; month: string | null; linked: number; parent_present: number }>;
    const namedByCall = db.prepare(`
      SELECT 1 FROM tool_calls t
      WHERE t.subagent_handle = @handle
        AND t.session_id IN (SELECT @parent UNION ALL SELECT id FROM browsing_sessions WHERE parent_session_id = @parent)
      LIMIT 1
    `);
    const familySpawnCalls = db.prepare(`
      SELECT session_id, tool_use_id FROM tool_calls
      WHERE tool_name IN ('Agent', 'Task') AND tool_use_id IS NOT NULL
        AND session_id IN (SELECT @parent UNION ALL SELECT id FROM browsing_sessions WHERE parent_session_id = @parent)
    `);
    const claudeResultHandles = new Map<string, Set<string>>();
    const namedByClaudeResult = (parent: string, handle: string): boolean => {
      let handles = claudeResultHandles.get(parent);
      if (!handles) {
        const bySession = new Map<string, Set<string>>();
        for (const call of familySpawnCalls.all({ parent }) as Array<{ session_id: string; tool_use_id: string }>) {
          const ids = bySession.get(call.session_id) ?? new Set<string>();
          ids.add(call.tool_use_id);
          bySession.set(call.session_id, ids);
        }
        handles = new Set<string>();
        for (const [sessionId, ids] of bySession) {
          for (const agentId of claudeSpawnResultNames(db, sessionId, ids).values()) handles.add(agentId);
        }
        claudeResultHandles.set(parent, handles);
      }
      return handles.has(handle);
    };
    const agents: Record<string, Record<string, unknown>> = {};
    for (const agent of [...new Set(children.map(row => row.agent))].sort()) {
      const rows = children.filter(row => row.agent === agent);
      const counts = { subagent_sessions: rows.length, linked: 0, unlinked_parent_absent: 0, unlinked_named_in_store: 0, unlinked_unnamed: 0 };
      const unlinkedByMonth: Record<string, Record<string, number>> = {};
      for (const row of rows) {
        if (row.linked) { counts.linked++; continue; }
        let bucket: 'unlinked_parent_absent' | 'unlinked_named_in_store' | 'unlinked_unnamed';
        const handle = row.agent_handle ?? (agent === 'claude' && row.id.startsWith('agent-') ? row.id.slice('agent-'.length) : null);
        if (!row.parent_present || !row.parent_session_id) bucket = 'unlinked_parent_absent';
        else if (handle && (namedByCall.get({ handle, parent: row.parent_session_id })
          || (agent === 'claude' && namedByClaudeResult(row.parent_session_id, handle)))) bucket = 'unlinked_named_in_store';
        else bucket = 'unlinked_unnamed';
        counts[bucket]++;
        const month = row.month ?? 'unknown';
        unlinkedByMonth[month] ??= {};
        unlinkedByMonth[month][bucket] = (unlinkedByMonth[month][bucket] ?? 0) + 1;
      }
      const calls = db.prepare(`
        SELECT COUNT(*) AS spawn_calls,
          SUM(t.subagent_handle IS NOT NULL OR t.subagent_session_id IS NOT NULL) AS named,
          SUM(EXISTS (SELECT 1 FROM browsing_sessions c WHERE c.id = t.subagent_session_id)) AS linked_to_stored_child
        FROM tool_calls t JOIN browsing_sessions s ON s.id = t.session_id
        WHERE s.agent = ? AND t.tool_name IN ('Agent', 'Task', 'spawn_agent', 'invoke_subagent')
      `).get(agent) as { spawn_calls: number; named: number | null; linked_to_stored_child: number | null };
      agents[agent] = {
        ...counts,
        coverage: share(counts.linked, counts.subagent_sessions),
        linkable_coverage: share(counts.linked, counts.linked + counts.unlinked_named_in_store),
        spawn_calls: calls.spawn_calls,
        spawn_calls_named_share: share(calls.named ?? 0, calls.spawn_calls),
        spawn_calls_linked_to_stored_child_share: share(calls.linked_to_stored_child ?? 0, calls.spawn_calls),
        unlinked_by_month: unlinkedByMonth,
      };
    }
    return {
      measurements: { agents },
      observations: { schema_version: db.pragma('user_version', { simple: true }) },
      limits: ['linkable_coverage is linked / (linked + unlinked_named_in_store): the share of subagents whose spawn the store records that a call links to'],
    };
  } finally { db.close(); }
}

async function snapshot() {
  const source = request.target!.path;
  const bytes = fs.statSync(source).size + (fs.existsSync(`${source}-wal`) ? fs.statSync(`${source}-wal`).size : 0);
  const stats = fs.statfsSync(os.tmpdir());
  const free = Number(stats.bavail) * Number(stats.bsize);
  if (free < bytes * 2) throw new Error(`Snapshot needs about ${bytes * 2} free bytes in ${os.tmpdir()}; ${free} available`);
  const destination = path.join(request.snapshot_dir!, SNAPSHOT_FILE);
  const db = openReadOnly(source);
  const start = performance.now();
  await copyDatabase(db, destination);
  const ms = elapsed(start);
  db.close();
  return {
    measurements: { backup_ms: ms },
    observations: { snapshot: destination, snapshot_bytes: fs.statSync(destination).size, source_bytes: bytes },
    limits: ['Remove the snapshot directory when finished; it holds a full copy of the database'],
  };
}

function isAntigravityTranscriptContent(content: string): boolean {
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as { step_index?: unknown; type?: unknown };
      return typeof parsed === 'object' && parsed !== null
        && typeof parsed.step_index === 'number'
        && typeof parsed.type === 'string'
        && /^[A-Z][A-Z0-9_]+$/.test(parsed.type);
    } catch {
      return false;
    }
  }
  return false;
}

function resolveAntigravityDbFromResyncInput(inputPath: string): {
  sessionId: string;
  srcDbPath: string | null;
  srcTranscriptPath: string | null;
} {
  const resolved = path.resolve(inputPath);
  if (resolved.endsWith('.db')) {
    return {
      sessionId: path.basename(resolved, '.db'),
      srcDbPath: resolved,
      srcTranscriptPath: null,
    };
  }
  const normalized = resolved.split(path.sep);
  const logsIdx = normalized.lastIndexOf('logs');
  if (
    logsIdx >= 3
    && normalized[logsIdx - 1] === '.system_generated'
    && normalized[logsIdx - 3] === 'brain'
  ) {
    const sessionId = normalized[logsIdx - 2];
    const rootDir = normalized.slice(0, logsIdx - 3).join(path.sep) || path.sep;
    const candidateDb = path.join(rootDir, 'conversations', `${sessionId}.db`);
    return {
      sessionId,
      srcDbPath: fs.existsSync(candidateDb) ? candidateDb : null,
      srcTranscriptPath: resolved,
    };
  }
  return {
    sessionId: path.basename(resolved, '.jsonl'),
    srcDbPath: null,
    srcTranscriptPath: resolved,
  };
}

async function copySqliteReadOnlySnapshot(srcPath: string, dstPath: string): Promise<void> {
  fs.mkdirSync(path.dirname(dstPath), { recursive: true });
  const reader = openReadOnly(srcPath);
  try {
    await copyDatabase(reader, dstPath);
  } finally {
    reader.close();
  }
}

async function resyncAntigravity(
  db: Database.Database,
  inputPath: string,
  options: ProbeOptions,
) {
  const watcher = await import(built('watcher/index.js')) as typeof WatcherIndex;
  const claude = await import(built('parser/claude-code.js')) as typeof ClaudeParser;
  const antigravityHarness = await import(built('harnesses/antigravity.js')) as typeof AntigravityHarness;
  const antigravityImport = await import(built('import/antigravity.js')) as typeof AntigravityImport;
  const antigravitySnapshot = await import(built('import/antigravity/snapshot.js')) as typeof AntigravitySnapshot;
  const antigravitySummary = await import(built('import/antigravity/summary.js')) as typeof AntigravitySummary;
  const antigravityParser = await import(built('parser/antigravity-sessions.js')) as typeof AntigravityParser;
  const antigravityTranscript = await import(built('parser/antigravity-transcript.js')) as typeof AntigravityTranscript;
  const antigravityLive = await import(built('live/antigravity-adapter.js')) as typeof AntigravityLive;
  const { safelyMaintainTraceSummaryForSession } = await import(built('trace-quality/service.js')) as typeof TraceService;

  const resolved = resolveAntigravityDbFromResyncInput(inputPath);
  const { sessionId, srcDbPath } = resolved;
  let srcTranscriptPath = resolved.srcTranscriptPath;
  if (!srcTranscriptPath && srcDbPath) {
    const { fullPath, compactPath } = antigravityTranscript.resolveAntigravityTranscriptPaths(srcDbPath, sessionId);
    for (const candidate of [fullPath, compactPath]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile() && fs.statSync(candidate).size > 0) {
        srcTranscriptPath = candidate;
        break;
      }
    }
  }

  const workRoot = path.join(request.evidence, 'transcripts', 'antigravity');
  const conversationsDir = path.join(workRoot, 'conversations');
  fs.mkdirSync(conversationsDir, { recursive: true });
  if (srcDbPath) {
    const summarySrc = antigravitySummary.findAntigravitySummaryDbPath(srcDbPath);
    if (summarySrc && fs.existsSync(summarySrc) && fs.statSync(summarySrc).size > 0) {
      await copySqliteReadOnlySnapshot(summarySrc, path.join(workRoot, 'conversation_summaries.db'));
    }
  }

  const transcriptRaw = srcTranscriptPath ? fs.readFileSync(srcTranscriptPath, 'utf8') : '';
  const transcriptLines = transcriptRaw.split('\n').filter(line => line.trim()).map(line => line + '\n');

  type RawStepRow = { idx: number; step_type: number; status: number; step_payload: Buffer; metadata: Buffer | null };
  type RawGenRow = { idx: number; data: Buffer };
  let sourceSteps: RawStepRow[] = [];
  let sourceGens: RawGenRow[] = [];
  if (srcDbPath && fs.existsSync(srcDbPath) && fs.statSync(srcDbPath).size > 0) {
    const reader = openReadOnly(srcDbPath);
    try {
      const tables = new Set(
        (reader.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('steps', 'gen_metadata')").all() as Array<{ name: string }>)
          .map(row => row.name),
      );
      if (tables.has('steps')) {
        sourceSteps = reader.prepare('SELECT idx, step_type, status, step_payload, metadata FROM steps ORDER BY idx').all() as RawStepRow[];
      }
      if (tables.has('gen_metadata')) {
        sourceGens = reader.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx').all() as RawGenRow[];
      }
    } finally {
      reader.close();
    }
  }

  const useTranscriptSplit = transcriptLines.length >= 2;
  if (!useTranscriptSplit && sourceSteps.length < 2) {
    throw new Error(`resync needs an Antigravity conversation with at least two steps or transcript lines; ${inputPath} has ${sourceSteps.length} steps and ${transcriptLines.length} transcript lines`);
  }

  const syncOptions = {
    parserVersion: antigravityHarness.antigravityHarnessAdapter.watcherParserVersion,
    importParserVersion: antigravityHarness.antigravityHarnessAdapter.importParserVersion,
  };
  const countMessages = (id: string) => (db.prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?').get(id) as { n: number }).n;

  const workDbPath = path.join(conversationsDir, `${sessionId}.db`);
  const phaseId = `${sessionId}-phases`;
  const phaseDbPath = path.join(conversationsDir, `${phaseId}.db`);

  const runPhases = (targetDbPath: string, targetSessionId: string) => {
    antigravitySnapshot.resetAntigravityHashCache();
    const timing: Record<string, number | object> = {};
    let t = performance.now();
    const hashes = antigravitySnapshot.computeAntigravityHashes(targetDbPath, { throwOnError: true });
    timing.hash_ms = elapsed(t);
    t = performance.now();
    const snapshot = antigravitySnapshot.readAntigravityConversationSnapshot(targetDbPath, {
      includeTranscript: true,
      includeSummary: true,
      throwOnError: true,
      ...(hashes.summaryLoaded ? { preloadedSummary: hashes.summary } : {}),
      ...(hashes.preReadTranscript ? { preReadTranscript: hashes.preReadTranscript } : {}),
    });
    timing.read_ms = elapsed(t);
    t = performance.now();
    const parsed = antigravityParser.antigravitySnapshotToParsedSession(snapshot);
    timing.parse_ms = elapsed(t);
    t = performance.now();
    antigravityImport.ingestAntigravitySnapshot(db, snapshot, {
      importStateHash: hashes.importHash,
      parserVersion: syncOptions.importParserVersion,
    });
    timing.import_ms = elapsed(t);
    t = performance.now();
    const write = claude.insertParsedSession(db, parsed, targetDbPath, fs.statSync(targetDbPath).size, hashes.watcherHash);
    timing.write = write;
    timing.write_ms = elapsed(t);
    t = performance.now();
    antigravityLive.syncAntigravityLiveSession(db, parsed, { keptMessages: write.messagesKept });
    timing.live_ms = elapsed(t);
    t = performance.now();
    safelyMaintainTraceSummaryForSession(targetSessionId, 'verification probe');
    timing.trace_ms = elapsed(t);
    return timing;
  };

  let first: WatcherIndex.SyncSessionOutcome;
  let second: WatcherIndex.SyncSessionOutcome;
  let steady: WatcherIndex.SyncSessionOutcome;
  let prefixMs: number;
  let appendMs: number;
  let steadyMs: number;
  let prefixPhases: Record<string, number | object>;
  let appendPhases: Record<string, number | object>;
  let totalItems: number;
  let appendCount: number;
  let sourceBytes: number;

  if (useTranscriptSplit) {
    totalItems = transcriptLines.length;
    appendCount = Math.min(Math.max(1, options.appendLines ?? 10), transcriptLines.length - 1);
    const prefix = transcriptLines.slice(0, transcriptLines.length - appendCount).join('');
    const rest = transcriptLines.slice(transcriptLines.length - appendCount).join('');
    sourceBytes = Buffer.byteLength(transcriptRaw);

    const seedDb = async (dstPath: string) => {
      if (srcDbPath && fs.existsSync(srcDbPath) && fs.statSync(srcDbPath).size > 0) {
        await copySqliteReadOnlySnapshot(srcDbPath, dstPath);
      } else {
        const created = new Database(dstPath);
        try {
          created.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB, metadata BLOB);');
          created.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB);');
        } finally {
          created.close();
        }
      }
    };

    await seedDb(workDbPath);
    const workTranscriptPath = antigravityTranscript.resolveAntigravityTranscriptPaths(workDbPath, sessionId).fullPath;
    fs.mkdirSync(path.dirname(workTranscriptPath), { recursive: true });
    fs.writeFileSync(workTranscriptPath, prefix);
    antigravitySnapshot.resetAntigravityHashCache();
    let start = performance.now();
    first = watcher.syncAntigravitySessionFileDetailed(db, workDbPath, syncOptions);
    prefixMs = elapsed(start);
    fs.appendFileSync(workTranscriptPath, rest);
    start = performance.now();
    second = watcher.syncAntigravitySessionFileDetailed(db, workDbPath, syncOptions);
    appendMs = elapsed(start);
    start = performance.now();
    steady = watcher.syncAntigravitySessionFileDetailed(db, workDbPath, syncOptions);
    steadyMs = elapsed(start);

    await seedDb(phaseDbPath);
    const phaseTranscriptPath = antigravityTranscript.resolveAntigravityTranscriptPaths(phaseDbPath, phaseId).fullPath;
    fs.mkdirSync(path.dirname(phaseTranscriptPath), { recursive: true });
    fs.writeFileSync(phaseTranscriptPath, prefix);
    prefixPhases = runPhases(phaseDbPath, phaseId);
    fs.appendFileSync(phaseTranscriptPath, rest);
    appendPhases = runPhases(phaseDbPath, phaseId);
  } else {
    totalItems = sourceSteps.length;
    appendCount = Math.min(Math.max(1, options.appendLines ?? 10), sourceSteps.length - 1);
    const prefixSteps = sourceSteps.slice(0, sourceSteps.length - appendCount);
    const restSteps = sourceSteps.slice(sourceSteps.length - appendCount);
    sourceBytes = fs.statSync(srcDbPath!).size;

    const openWritableConversation = (targetPath: string, initialSteps: readonly RawStepRow[]) => {
      const handle = new Database(targetPath);
      handle.pragma('journal_mode = WAL');
      handle.pragma('wal_autocheckpoint = 0');
      handle.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB, metadata BLOB);');
      handle.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB);');
      const insStep = handle.prepare('INSERT INTO steps(idx, step_type, status, step_payload, metadata) VALUES (?, ?, ?, ?, ?)');
      for (const row of initialSteps) {
        insStep.run(row.idx, row.step_type, row.status, row.step_payload, row.metadata);
      }
      handle.pragma('wal_checkpoint(TRUNCATE)');
      return handle;
    };
    const appendRemaining = (handle: Database.Database) => {
      const insStep = handle.prepare('INSERT INTO steps(idx, step_type, status, step_payload, metadata) VALUES (?, ?, ?, ?, ?)');
      const insGen = handle.prepare('INSERT INTO gen_metadata(idx, data) VALUES (?, ?)');
      handle.transaction(() => {
        for (const row of restSteps) {
          insStep.run(row.idx, row.step_type, row.status, row.step_payload, row.metadata);
        }
        for (const row of sourceGens) {
          insGen.run(row.idx, row.data);
        }
      })();
    };

    const workWriter = openWritableConversation(workDbPath, prefixSteps);
    try {
      antigravitySnapshot.resetAntigravityHashCache();
      let start = performance.now();
      first = watcher.syncAntigravitySessionFileDetailed(db, workDbPath, syncOptions);
      prefixMs = elapsed(start);
      appendRemaining(workWriter);
      start = performance.now();
      second = watcher.syncAntigravitySessionFileDetailed(db, workDbPath, syncOptions);
      appendMs = elapsed(start);
      start = performance.now();
      steady = watcher.syncAntigravitySessionFileDetailed(db, workDbPath, syncOptions);
      steadyMs = elapsed(start);
    } finally {
      workWriter.close();
    }

    const phaseWriter = openWritableConversation(phaseDbPath, prefixSteps);
    try {
      prefixPhases = runPhases(phaseDbPath, phaseId);
      appendRemaining(phaseWriter);
      appendPhases = runPhases(phaseDbPath, phaseId);
    } finally {
      phaseWriter.close();
    }
  }

  const replayedSession = second.session_id ?? first.session_id ?? sessionId;
  const observations = {
    agent: 'antigravity',
    source_kind: useTranscriptSplit ? 'transcript' : 'sqlite',
    transcript_bytes: sourceBytes,
    lines: totalItems,
    appended_lines: appendCount,
    end_to_end_results: [first.result, second.result],
    end_to_end_parses: [first.parse ?? null, second.parse ?? null],
    steady_result: steady.result,
    messages_after: countMessages(replayedSession),
    stored_bytes: (() => {
      const scope = request.target!.kind === 'scratch' ? '' : ' WHERE session_id = ?';
      const args = request.target!.kind === 'scratch' ? [] : [replayedSession];
      const messageBytes = db.prepare(`SELECT COALESCE(SUM(length(CAST(content AS BLOB))), 0) FROM messages${scope}`).pluck().get(...args) as number;
      const itemBytes = db.prepare(`SELECT COALESCE(SUM(length(CAST(payload_json AS BLOB))), 0) FROM session_items${scope}`).pluck().get(...args) as number;
      return { messages: messageBytes, item_payloads: itemBytes, item_to_message_ratio: messageBytes > 0 ? Math.round((itemBytes / messageBytes) * 10_000) / 10_000 : null };
    })(),
  };
  return {
    measurements: {
      end_to_end: { prefix_ms: prefixMs, append_ms: appendMs, steady_ms: steadyMs },
      phases: { prefix: prefixPhases, append: appendPhases },
    },
    observations,
    limits: [request.target!.kind === 'scratch'
      ? 'Scratch database holds only this conversation; a large store adds index and search-index cost'
      : 'Snapshot already holds the installed copy of this session, so the prefix step may trim rows before the append'],
  };
}

async function resync(options: ProbeOptions) {
  const transcript = options.transcript;
  if (!transcript || !fs.existsSync(transcript)) throw new Error('resync needs an existing transcript path');
  const { initSchema } = await import(built('db/schema.js')) as typeof Schema;
  const { getDb, closeDb } = await import(built('db/connection.js')) as typeof Connection;
  initSchema();
  const db = getDb();
  assert.equal(fs.realpathSync(db.name), fs.realpathSync(request.target!.path), 'resync must write only its scratch or snapshot database');

  if (transcript.endsWith('.db')) {
    try {
      return await resyncAntigravity(db, transcript, options);
    } finally {
      closeDb();
    }
  }

  const content = fs.readFileSync(transcript, 'utf8');
  if (
    transcript.includes(`${path.sep}.system_generated${path.sep}logs${path.sep}transcript`)
    || isAntigravityTranscriptContent(content)
  ) {
    try {
      return await resyncAntigravity(db, transcript, options);
    } finally {
      closeDb();
    }
  }

  const watcher = await import(built('watcher/index.js')) as typeof WatcherIndex;
  const claude = await import(built('parser/claude-code.js')) as typeof ClaudeParser;
  const codex = await import(built('parser/codex-sessions.js')) as typeof CodexParser;
  const claudeLive = await import(built('live/claude-adapter.js')) as typeof ClaudeLive;
  const codexLive = await import(built('live/codex-adapter.js')) as typeof CodexLive;
  const { safelyMaintainTraceSummaryForSession } = await import(built('trace-quality/service.js')) as typeof TraceService;

  const isCodex = transcript.includes(`${path.sep}.codex${path.sep}`) || content.slice(0, 200).includes('"session_meta"');
  const lines = content.split('\n').filter(line => line.trim()).map(line => line + '\n');
  if (lines.length < 2) throw new Error(`resync needs a transcript with at least two lines (one kept, one appended); ${transcript} has ${lines.length}`);
  const append = Math.min(Math.max(1, options.appendLines ?? 10), lines.length - 1);
  const prefix = lines.slice(0, lines.length - append).join('');
  const rest = lines.slice(lines.length - append).join('');
  const dir = path.join(request.evidence, 'transcripts');
  fs.mkdirSync(dir, { recursive: true });
  const base = path.basename(transcript, '.jsonl');
  const sync = isCodex ? watcher.syncCodexSessionFileDetailed : watcher.syncSessionFileDetailed;
  const countMessages = (sessionId: string) => (db.prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?').get(sessionId) as { n: number }).n;

  const copy = path.join(dir, `${base}.jsonl`);
  fs.writeFileSync(copy, prefix);
  let start = performance.now();
  const first = sync(db, copy);
  const prefixMs = elapsed(start);
  fs.appendFileSync(copy, rest);
  start = performance.now();
  const second = sync(db, copy);
  const appendMs = elapsed(start);
  const replayedSession = second.session_id ?? first.session_id ?? base;

  const phaseId = `${base}-phases`;
  const phaseFile = path.join(dir, `${phaseId}.jsonl`);
  const phases = (text: string) => {
    fs.writeFileSync(phaseFile, text);
    const timing: Record<string, number | object> = {};
    let t = performance.now();
    const bytes = fs.readFileSync(phaseFile);
    timing.read_ms = elapsed(t);
    t = performance.now();
    createHash('sha256').update(bytes).digest('hex');
    timing.hash_ms = elapsed(t);
    t = performance.now();
    const parsed = isCodex
      ? codex.parseCodexSessionMessages(bytes.toString('utf8'), phaseId, phaseFile)
      : claude.parseSessionMessages(bytes.toString('utf8'), phaseId, phaseFile);
    timing.parse_ms = elapsed(t);
    t = performance.now();
    timing.write = claude.insertParsedSession(db, parsed, phaseFile, bytes.length, 'probe');
    timing.write_ms = elapsed(t);
    t = performance.now();
    if (isCodex) codexLive.syncCodexLiveSession(db, parsed); else claudeLive.syncClaudeLiveSession(db, parsed);
    timing.live_ms = elapsed(t);
    t = performance.now();
    safelyMaintainTraceSummaryForSession(phaseId, 'verification probe');
    timing.trace_ms = elapsed(t);
    return timing;
  };
  const prefixPhases = phases(prefix);
  const appendPhases = phases(prefix + rest);
  const parseChunk = (isCodex ? codex.parseCodexSessionChunk : claude.parseSessionChunk) as (
    content: string, sessionId: string, filePath: string, state?: unknown) => { state: unknown };
  const head = parseChunk(prefix, phaseId, phaseFile);
  const resumeStart = performance.now();
  parseChunk(rest, phaseId, phaseFile, head.state);
  appendPhases.resumed_parse_ms = elapsed(resumeStart);
  const observations = {
    agent: isCodex ? 'codex' : 'claude',
    transcript_bytes: Buffer.byteLength(content),
    lines: lines.length,
    appended_lines: append,
    end_to_end_results: [first.result, second.result],
    end_to_end_parses: [first.parse ?? null, second.parse ?? null],
    messages_after: countMessages(replayedSession),
    stored_bytes: (() => {
      const scope = request.target!.kind === 'scratch' ? '' : ' WHERE session_id = ?';
      const args = request.target!.kind === 'scratch' ? [] : [replayedSession];
      const messageBytes = db.prepare(`SELECT COALESCE(SUM(length(CAST(content AS BLOB))), 0) FROM messages${scope}`).pluck().get(...args) as number;
      const itemBytes = db.prepare(`SELECT COALESCE(SUM(length(CAST(payload_json AS BLOB))), 0) FROM session_items${scope}`).pluck().get(...args) as number;
      return { messages: messageBytes, item_payloads: itemBytes, item_to_message_ratio: messageBytes > 0 ? Math.round((itemBytes / messageBytes) * 10_000) / 10_000 : null };
    })(),
  };
  closeDb();
  return {
    measurements: {
      end_to_end: { prefix_ms: prefixMs, append_ms: appendMs },
      phases: { prefix: prefixPhases, append: appendPhases },
    },
    observations,
    limits: [request.target!.kind === 'scratch'
      ? 'Scratch database holds only this transcript; a large store adds index and search-index cost'
      : 'Snapshot already holds the installed copy of this session, so the prefix step may trim rows before the append'],
  };
}

/** Read routes the plans probe drives; ids come from the target database. */
function planRoutes(ids: {
  codexSession?: string;
  claudeSession?: string;
  antigravitySession?: string;
  monitorSession?: string;
  antigravityMonitorSession?: string;
  study?: string;
}): string[] {
  const to = new Date().toISOString().slice(0, 10);
  const from = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);
  const window = `date_from=${from}&date_to=${to}`;
  const withAgent = (prefix: string, names: string[]) => names.flatMap(name => [
    `${prefix}/${name}?${window}`,
    `${prefix}/${name}?${window}&agent=codex`,
    `${prefix}/${name}?${window}&agent=antigravity`,
  ]);
  const routes = [
    '/api/v2/agents', '/api/v2/projects',
    ...withAgent('/api/v2/analytics', ['activity', 'agents', 'change-markers', 'hour-of-week', 'outcomes', 'projects', 'skills/daily', 'skills/health', 'summary', 'tools', 'top-sessions', 'velocity']),
    ...withAgent('/api/v2/usage', ['agents', 'daily', 'facets', 'models', 'models/daily', 'overview', 'projects', 'summary', 'top-sessions', 'tiers']),
    '/api/v2/monitor/stats', '/api/v2/monitor/stats?agent=codex', '/api/v2/monitor/stats?agent=claude_code', '/api/v2/monitor/stats?agent=antigravity',
    '/api/v2/monitor/events', '/api/v2/monitor/events?agent=codex', '/api/v2/monitor/events?agent=codex&tool_name=exec_command',
    '/api/v2/monitor/events?agent=codex&event_type=tool_use',
    '/api/v2/monitor/events?agent=claude_code&since=2026-09-01',
    '/api/v2/monitor/events?agent=antigravity', '/api/v2/monitor/events?agent=antigravity&tool_name=run_command',
    '/api/v2/monitor/events?agent=antigravity&event_type=tool_use',
    '/api/v2/monitor/filter-options',
    '/api/v2/monitor/tools', '/api/v2/monitor/tools?agent=codex', '/api/v2/monitor/tools?agent=antigravity',
    '/api/v2/monitor/sessions', '/api/v2/monitor/sessions?agent=codex', '/api/v2/monitor/sessions?agent=antigravity',
    '/api/v2/sessions?limit=50', '/api/v2/sessions?agent=codex&limit=50', '/api/v2/sessions?agent=antigravity&limit=50',
    '/api/v2/activity/sessions', '/api/v2/activity/sessions?agent=codex', '/api/v2/activity/sessions?agent=antigravity', `/api/v2/activity/sessions?${window}`,
    '/api/v2/search?q=index&limit=20',
    '/api/v2/live/sessions', '/api/v2/live/sessions?agent=antigravity',
    '/api/v2/metrics', '/api/v2/benchmarks',
    '/api/v2/trace-quality/traces?limit=20', '/api/v2/trace-quality/traces?agent=antigravity&limit=20',
    '/api/v2/insights', '/api/v2/pins',
  ];
  for (const id of [...new Set([ids.monitorSession, ids.antigravityMonitorSession].filter((value): value is string => Boolean(value)))]) {
    routes.push(`/api/v2/monitor/sessions/${encodeURIComponent(id)}`);
  }
  for (const id of [ids.codexSession, ids.claudeSession, ids.antigravitySession]) {
    if (!id) continue;
    const session = `/api/v2/sessions/${encodeURIComponent(id)}`;
    routes.push(
      session,
      `${session}/activity`,
      `${session}/messages?limit=50`,
      `${session}/skill-context`,
      `/api/v2/live/sessions/${encodeURIComponent(id)}`,
      `/api/v2/live/sessions/${encodeURIComponent(id)}/items?limit=50`,
    );
  }
  if (ids.study) routes.push(`/api/v2/benchmarks/${encodeURIComponent(ids.study)}`);
  return routes;
}

interface RecordedStatement { sql: string; params: unknown[]; route: string }
interface StatementFailure { route: string; sql: string; error: string }
const statementFailure = (entry: RecordedStatement, error: unknown): StatementFailure => ({
  route: entry.route, sql: entry.sql.replace(/\s+/g, ' ').trim().slice(0, 300), error: String(error),
});
function coverageSummary(routes: string[], failed: Record<string, number>, statements: number, errors: StatementFailure[]) {
  const routeFailures = Object.keys(failed).length;
  return {
    scope: 'built-in route sample',
    status: routeFailures || errors.length ? 'partial' : 'complete',
    routes_attempted: routes.length, routes_succeeded: routes.length - routeFailures, routes_failed: routeFailures,
    statements_recorded: statements, statements_succeeded: statements - errors.length, statements_failed: errors.length,
  };
}


// WHY: A write with RETURNING is reported as a reader, but cannot be timed on the read-only copy.
const WRITE_STATEMENT = /^\s*(?:INSERT|UPDATE|DELETE|REPLACE)\b/i;

/**
 * Drive the compiled app's read routes against the snapshot and record each
 * distinct read statement (SQL and parameters) that `include` accepts. `setup`
 * runs on the app's connection after its startup migrations, before any route.
 */
async function recordRouteStatements(
  file: string,
  include: (sql: string) => boolean,
  setup?: (db: Database.Database) => void,
): Promise<{ recorded: RecordedStatement[]; routes: string[]; failed: Record<string, number> }> {
  const recorded = new Map<string, RecordedStatement>();
  let route = 'startup';
  let recording = false;
  const prepare = Database.prototype.prepare;
  let wrapped = false;
  Database.prototype.prepare = function (this: Database.Database, sql: string) {
    const statement = prepare.call(this, sql);
    if (!wrapped) {
      wrapped = true;
      const proto = Object.getPrototypeOf(statement) as Record<string, (...args: unknown[]) => unknown>;
      for (const method of ['all', 'get', 'iterate']) {
        const original = proto[method];
        proto[method] = function (this: Database.Statement, ...args: unknown[]) {
          if (recording && this.reader && !WRITE_STATEMENT.test(this.source) && include(this.source)) {
            const key = `${this.source}\u0000${JSON.stringify(args)}`;
            if (!recorded.has(key)) recorded.set(key, { sql: this.source, params: args, route });
          }
          return original.apply(this, args);
        };
      }
    }
    return statement;
  } as typeof Database.prototype.prepare;

  const { initSchema } = await import(built('db/schema.js')) as typeof Schema;
  const { getDb, closeDb } = await import(built('db/connection.js')) as typeof Connection;
  const { createApp } = await import(built('app.js')) as typeof App;
  initSchema();
  const db = getDb();
  assert.equal(fs.realpathSync(db.name), fs.realpathSync(file), 'the app must run only on its snapshot');
  setup?.(db);
  const one = (sql: string) => (db.prepare(sql).get() as Record<string, string> | undefined);
  const routes = planRoutes({
    codexSession: one(`SELECT id FROM browsing_sessions WHERE agent = 'codex' ORDER BY started_at DESC LIMIT 1`)?.id,
    claudeSession: one(`SELECT id FROM browsing_sessions WHERE agent = 'claude' ORDER BY started_at DESC LIMIT 1`)?.id,
    antigravitySession: one(`SELECT id FROM browsing_sessions WHERE agent = 'antigravity' ORDER BY started_at DESC LIMIT 1`)?.id,
    monitorSession: one(`SELECT id FROM sessions ORDER BY last_event_at DESC LIMIT 1`)?.id,
    antigravityMonitorSession: one(`SELECT id FROM sessions WHERE agent_type = 'antigravity' ORDER BY last_event_at DESC LIMIT 1`)?.id,
    study: one(`SELECT study_id FROM events WHERE study_id IS NOT NULL LIMIT 1`)?.study_id,
  });

  const server = createApp().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const failed: Record<string, number> = {};
  recording = true;
  for (const path of routes) {
    route = path;
    try {
      const response = await fetch(base + path, { signal: AbortSignal.timeout(120_000) });
      await response.arrayBuffer();
      if (response.status !== 200) failed[path] = response.status;
    } catch { failed[path] = -1; }
  }
  recording = false;
  await new Promise<void>(resolve => server.close(() => resolve()));
  closeDb();
  const corpus = path.join(request.evidence, 'sql-corpus');
  fs.mkdirSync(corpus, { recursive: true });
  fs.writeFileSync(path.join(corpus, 'routes.jsonl'), [...recorded.values()]
    .map(entry => JSON.stringify({ sql: entry.sql, params: serializeParams(entry.params) })).join('\n') + '\n');
  return { recorded: [...recorded.values()], routes, failed };
}

const explainOn = (db: Database.Database, sql: string, params: unknown[]) =>
  (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>).map(row => row.detail);

/** Three timed runs on a warm cache; the first is the coldest. */
function timeOn(db: Database.Database, sql: string, params: unknown[]) {
  const samples: number[] = [];
  let rows = 0;
  for (let run = 0; run < 3; run++) {
    const start = performance.now();
    rows = db.prepare(sql).all(...params).length;
    samples.push(elapsed(start));
  }
  return { samples_ms: samples, median_ms: median(samples), rows };
}

/**
 * Index impact on a snapshot: drive the compiled app's read routes, record each
 * statement that touches the index's table, then compare its plan and timing
 * with the index present and dropped inside a rolled-back transaction.
 */
async function plans(options: ProbeOptions) {
  const file = request.target!.path;
  let index = options.index;
  let table = '';
  const { recorded, routes, failed } = await recordRouteStatements(file, sql => new RegExp(`\\b${table}\\b`).test(sql), db => {
    if (options.indexSql) {
      index = createCandidateIndex(db, options.indexSql);
    }
    const found = db.prepare(`SELECT tbl_name FROM sqlite_master WHERE type = 'index' AND name = ?`).get(index) as { tbl_name: string } | undefined;
    if (!index || !found) throw new Error(`Index ${index ?? '(unnamed)'} not found in the snapshot`);
    table = found.tbl_name;
  });

  const raw = new Database(file);
  raw.pragma('cache_size = -64000');
  const explain = (sql: string, params: unknown[]) => explainOn(raw, sql, params).join(' | ');
  const time = (sql: string, params: unknown[]) => {
    const { samples_ms, median_ms } = timeOn(raw, sql, params);
    return { samples_ms, median_ms };
  };
  const changed: unknown[] = [];
  let unchanged = 0;
  const failures: StatementFailure[] = [];
  for (const entry of recorded) {
    try {
      const withIndex = explain(entry.sql, entry.params);
      raw.exec('BEGIN');
      raw.exec(`DROP INDEX "${index!.replaceAll('"', '""')}"`);
      const withoutIndex = explain(entry.sql, entry.params);
      if (withIndex === withoutIndex) { raw.exec('ROLLBACK'); unchanged++; continue; }
      const without = time(entry.sql, entry.params);
      raw.exec('ROLLBACK');
      const withTiming = time(entry.sql, entry.params);
      changed.push({
        route: entry.route,
        sql: entry.sql.replace(/\s+/g, ' ').trim().slice(0, 300),
        plan_with: withIndex, plan_without: withoutIndex,
        with: withTiming, without,
      });
    } catch (error) {
      if (raw.inTransaction) raw.exec('ROLLBACK');
      failures.push(statementFailure(entry, error));
    }
  }
  raw.close();
  return {
    measurements: { statements: recorded.length, unchanged, changed },
    observations: {
      index, table, routes: routes.length, attempted_routes: routes, failed_routes: failed, compare_errors: failures,
      coverage: coverageSummary(routes, failed, recorded.length, failures),
    },
    limits: ['Each compared statement is timed three times per variant on a warm cache; the first run of each is the coldest'],
  };
}

const HOTSPOT_LIMIT = 25;

/**
 * Where the app's reads spend their time: drive the compiled app's read routes
 * on a snapshot, then time and explain every distinct statement they ran,
 * slowest first, with plan hints such as an aggregate that looks up each match.
 */
interface MeasuredColumns {
  name: string;
  side_by_side: boolean;
  columns: Array<{ height: number; panels: Array<{ name: string; height: number }> }>;
}

async function layout(options: ProbeOptions) {
  const file = request.target!.path;
  const { initSchema } = await import(built('db/schema.js')) as typeof Schema;
  const { getDb, closeDb } = await import(built('db/connection.js')) as typeof Connection;
  const { createApp } = await import(built('app.js')) as typeof App;
  initSchema();
  assert.equal(fs.realpathSync(getDb().name), fs.realpathSync(file), 'the app must run only on its snapshot');
  const server = createApp().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const range = [options.from && `from=${options.from}`, options.to && `to=${options.to}`].filter(Boolean).join('&');
  const routes = LAYOUT_ROUTES.map(route => (!range || !route.startsWith('analytics') ? route : `${route}${route.includes('?') ? '&' : '?'}${range}`));
  type Judged = { route: string; width: number; ratio: number | null; even: boolean } & MeasuredColumns;
  const browser = await launchPatchedChromium({ timeout: 15_000 });
  let perWidth: Array<{ groups: Judged[]; failed: Array<[string, string]> }>;
  try {
    perWidth = await Promise.all(LAYOUT_WIDTHS.map(async width => {
      const groups: Judged[] = [];
      const failed: Array<[string, string]> = [];
      const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: 'block' });
      await context.route('**/*', route => (new URL(route.request().url()).origin === base ? route.continue() : route.abort()));
      for (const route of routes) {
        const page = await context.newPage();
        let pending = 0;
        const isRead = (url: string) => url.includes('/api/') && !url.includes('/stream');
        page.on('request', entry => { if (isRead(entry.url())) pending += 1; });
        // WHY: A panel whose read failed renders a short error block, which would be measured as
        // if it were the panel. A request the app itself cancelled is not a failure.
        const failedReads: string[] = [];
        const readName = (url: string) => new URL(url).pathname;
        page.on('requestfinished', entry => { if (isRead(entry.url())) pending -= 1; });
        page.on('requestfailed', entry => {
          if (!isRead(entry.url())) return;
          pending -= 1;
          const reason = entry.failure()?.errorText ?? 'failed';
          if (!reason.includes('ERR_ABORTED')) failedReads.push(`${readName(entry.url())} (${reason})`);
        });
        page.on('response', response => {
          if (isRead(response.url()) && response.status() >= 400) failedReads.push(`${readName(response.url())} (${response.status()})`);
        });
        const measure = () => page.evaluate(() => [...document.querySelectorAll('[data-balanced-columns]')].map(group => {
          const columns = [...group.children].map(column => {
            const panels = [...column.children].map(panel => ({ panel, box: panel.getBoundingClientRect() })).filter(entry => entry.box.height > 0);
            return {
              left: Math.round(column.getBoundingClientRect().left),
              height: panels.length === 0 ? 0 : Math.round(panels[panels.length - 1].box.bottom - panels[0].box.top),
              panels: panels.map(({ panel, box }) => ({
                name: (panel.getAttribute('aria-label') ?? panel.querySelector('h2, h3')?.textContent ?? panel.tagName).trim().slice(0, 60),
                height: Math.round(box.height),
              })),
            };
          });
          return {
            name: group.getAttribute('data-balanced-columns') ?? '',
            side_by_side: new Set(columns.map(column => column.left)).size === columns.length && columns.length > 1,
            columns: columns.map(({ height, panels }) => ({ height, panels })),
          };
        }));
        try {
          await page.goto(`${base}/app/#${route}`, { timeout: 30_000 });
          // WHY: Panels load their own reads and grow as each lands, so a measurement counts only
          // once no read is in flight and three samples in a row agree.
          let last = '';
          let steady = 0;
          let measured: MeasuredColumns[] = [];
          const deadline = performance.now() + 45_000;
          while (steady < 3) {
            if (performance.now() > deadline) throw new Error('the page did not settle in 45 s');
            await page.waitForTimeout(400);
            measured = await measure();
            const signature = JSON.stringify(measured);
            steady = pending === 0 && signature === last ? steady + 1 : 0;
            last = signature;
          }
          for (const group of measured) {
            groups.push({ route, width, ...columnBalance(group.columns.map(column => column.height), group.side_by_side), ...group });
          }
          if (failedReads.length > 0) failed.push([`${width}:${route}`, `reads failed: ${[...new Set(failedReads)].join(', ')}`.slice(0, 300)]);
        } catch (error) { failed.push([`${width}:${route}`, String(error).slice(0, 300)]); }
        await page.close();
      }
      await context.close();
      return { groups, failed };
    }));
  } finally {
    await browser.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    closeDb();
  }
  const groups = perWidth.flatMap(entry => entry.groups);
  const failed = Object.fromEntries(perWidth.flatMap(entry => entry.failed));
  const judged = groups.filter(group => group.ratio !== null);
  return {
    measurements: {
      min_ratio: EVEN_COLUMNS_MIN_RATIO,
      widths: [...LAYOUT_WIDTHS],
      pages: routes.length,
      layouts_judged: judged.length,
      unmeasured_pages: Object.keys(failed),
      uneven: judged.filter(group => !group.even).map(({ route, width, name, ratio, columns }) => ({ route, width, name, ratio, heights: columns.map(column => column.height) })),
    },
    observations: { layouts: groups, failed_pages: failed },
  };
}

async function hotspots() {
  const file = request.target!.path;
  const { recorded, routes, failed } = await recordRouteStatements(file, () => true);
  const db = openReadOnly(file);
  db.pragma('cache_size = -64000');
  const measured: Array<{ route: string; sql: string; median_ms: number; samples_ms: number[]; rows: number; plan: string[]; flags: string[] }> = [];
  const errors: StatementFailure[] = [];
  for (const entry of recorded) {
    try {
      const plan = explainOn(db, entry.sql, entry.params);
      measured.push({
        route: entry.route,
        sql: entry.sql.replace(/\s+/g, ' ').trim().slice(0, 300),
        ...timeOn(db, entry.sql, entry.params),
        plan,
        flags: planFlags(entry.sql, plan),
      });
    } catch (error) { errors.push(statementFailure(entry, error)); }
  }
  db.close();
  measured.sort((a, b) => b.median_ms - a.median_ms);
  const flagged: Record<string, number> = {};
  for (const entry of measured) for (const flag of entry.flags) flagged[flag] = (flagged[flag] ?? 0) + 1;
  return {
    measurements: {
      statements: measured.length,
      sum_statement_medians_ms: Math.round(measured.reduce((sum, entry) => sum + entry.median_ms, 0) * 100) / 100,
      flagged,
      slowest: measured.slice(0, HOTSPOT_LIMIT),
    },
    observations: {
      routes: routes.length, attempted_routes: routes, failed_routes: failed, errors,
      coverage: coverageSummary(routes, failed, recorded.length, errors),
    },
    limits: [
      `Lists the ${HOTSPOT_LIMIT} slowest statements; counts cover all of them`,
      'Times each statement three times on a separate read-only connection after the routes ran, so caches are warm',
      'The sum of distinct statement medians is not an endpoint or workload latency measurement',
      'Plan flags are hints for ranking, not verdicts',
    ],
  };
}

/**
 * What compaction would return: copy the database through the online backup
 * API (read-only), then run compact's own steps on the copy, a full search-index
 * optimize and a VACUUM, and compare sizes. The parent deletes the copy.
 */
async function reclaim() {
  const source = request.target!.path;
  const sourceBytes = fs.statSync(source).size;
  const walBytes = fs.existsSync(`${source}-wal`) ? fs.statSync(`${source}-wal`).size : 0;
  const stats = fs.statfsSync(request.evidence);
  const free = Number(stats.bavail) * Number(stats.bsize);
  const needed = (sourceBytes + walBytes) * 2;
  if (free < needed) throw new Error(`Reclaim needs about ${needed} free bytes in ${request.evidence}; ${free} available`);
  const { readStorageReport } = await import(built('db/storage.js')) as typeof Storage;

  const copy = path.join(request.evidence, RECLAIM_COPY);
  const reader = openReadOnly(source);
  let start = performance.now();
  await copyDatabase(reader, copy);
  const copyMs = elapsed(start);
  reader.close();

  const db = new Database(copy);
  try {
    const current = readStorageReport(db);
    start = performance.now();
    db.exec("INSERT INTO messages_fts(messages_fts) VALUES('optimize')");
    const optimizeMs = elapsed(start);
    start = performance.now();
    db.exec('VACUUM');
    // WHY: VACUUM in WAL mode can leave the compacted pages in the WAL until a checkpoint.
    db.pragma('wal_checkpoint(TRUNCATE)');
    const vacuumMs = elapsed(start);
    const projected = readStorageReport(db);
    return {
      measurements: {
        current: {
          database_bytes: sourceBytes,
          wal_bytes: walBytes,
          free_bytes: current.free_bytes,
          search_index_bytes: current.search_index_bytes,
        },
        projected: { database_bytes: projected.database_bytes, search_index_bytes: projected.search_index_bytes },
        reclaimable_bytes: Math.max(0, sourceBytes + walBytes - projected.database_bytes),
        copy_ms: copyMs,
        optimize_ms: optimizeMs,
        vacuum_ms: vacuumMs,
      },
      observations: { method: 'online backup copy, then FTS optimize and VACUUM on the copy' },
      limits: ['Timings are for the copy on this machine; compact also writes and validates a backup first'],
    };
  } finally {
    db.close();
  }
}

/** Run the unit test suite with the SQL recorder; its statements are the corpus. */
function recordCorpus(directory: string) {
  const start = performance.now();
  // WHY: A deadline can kill the suite before it removes its scratch directory.
  const tmp = path.join(request.evidence, SUITE_TMP);
  fs.mkdirSync(tmp, { recursive: true });
  const run = spawnSync(process.execPath, [
    '--import', 'tsx', '--import', './scripts/verify/record-sql.ts', '--test', 'tests/*.test.ts', 'tests/codebase/*.test.ts',
  ], {
    cwd: repoRoot,
    env: {
      ...process.env, TMPDIR: tmp, TMP: tmp, TEMP: tmp, AGENTMONITOR_RECORD_SQL_DIR: directory,
      AGENTMONITOR_GITHUB_LOOKUPS: '0', AGENTMONITOR_HOOK_SPOOL_DIR: path.join(tmp, 'hook-spool'),
    },
    encoding: 'utf8',
    maxBuffer: 512 * 1024 * 1024,
  });
  const count = (label: string) => Number(new RegExp(`^ℹ ${label} (\\d+)$`, 'm').exec(run.stdout ?? '')?.[1] ?? Number.NaN);
  return { pass: count('pass'), fail: count('fail'), exit_code: run.status, ms: elapsed(start) };
}

/** A plan test explains the shape it pins; the statement under EXPLAIN is the one that counts. */
const explainPrefix = /^\s*EXPLAIN\s+(QUERY\s+PLAN\s+)?/i;

function loadCorpus(directories: string[]) {
  const statements = new Map<string, AuditStatement>();
  let files = 0;
  let explained = 0;
  for (const directory of directories) {
    for (const file of fs.readdirSync(directory).filter(name => name.endsWith('.jsonl'))) {
      files++;
      for (const line of fs.readFileSync(path.join(directory, file), 'utf8').split('\n')) {
        if (!line) continue;
        const entry = JSON.parse(line) as { sql: string; params: string | null };
        const sql = entry.sql.replace(explainPrefix, '');
        const origin: StatementOrigin = file === 'routes.jsonl' ? 'route' : sql !== entry.sql ? 'plan_test' : 'test_run';
        const known = statements.get(sql);
        if (known) {
          if (!known.origins!.includes(origin)) known.origins!.push(origin);
          continue;
        }
        if (origin === 'plan_test') explained++;
        statements.set(sql, { sql, params: entry.params === null ? null : reviveParams(entry.params), origins: [origin] });
      }
    }
  }
  return { files, explained, statements: [...statements.values()] };
}

const dataStatement = /^\s*(SELECT|INSERT|UPDATE|DELETE|REPLACE|WITH)\b/i;
const writer = /^\s*(INSERT|UPDATE|DELETE|REPLACE)\b|\)\s*(INSERT|UPDATE|DELETE)\b/i;

/**
 * Which indexes on a table the app's statements need: plans for every corpus
 * statement on an empty copy of the schema, each index dropped in turn, after
 * checking the copy plans each statement as the real database does.
 */
async function indexAudit(options: ProbeOptions) {
  const tables = [...new Set([options.table ?? 'events'].flat())];
  if (tables.length === 0) throw new Error('Specify at least one table');
  for (const table of tables) {
    if (!/^\w+$/.test(table)) throw new Error(`Invalid table name: ${table}`);
  }
  const recorded = path.join(request.evidence, 'sql-corpus');
  const suite = options.corpus?.length ? null : recordCorpus(recorded);
  const directories = options.corpus?.length ? options.corpus : [recorded];
  for (const directory of directories) {
    if (!fs.existsSync(directory)) throw new Error(`No SQL corpus in ${directory}${suite ? ' (the test suite recorded nothing; see worker.log)' : ''}`);
  }
  const corpus = loadCorpus(directories);
  const mentions = new RegExp(`\\b(?:${tables.join('|')})\\b`, 'i');
  const candidates = corpus.statements.filter(entry => dataStatement.test(entry.sql) && mentions.test(entry.sql));

  const live = openReadOnly(request.target!.path);
  const copyPath = path.join(request.evidence, 'schema-copy.db');
  const copy = new Database(copyPath);
  try {
    const findTable = live.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`);
    for (const table of tables) {
      if (!findTable.get(table)) throw new Error(`No table ${table} in the database`);
    }
    const sqliteStat1Present = Boolean(findTable.get('sqlite_stat1'));
    replicateSchema(live, copy);

    // WHY: A schema-only copy is useful for comparison only if it reproduces the real query plans.
    const compared: AuditStatement[] = [];
    const mismatches: Array<{ sql: string; live: string[]; copy: string[] }> = [];
    const unpreparable: Array<{ sql: string; error: string }> = [];
    for (const entry of candidates) {
      let livePlan: string[];
      let copyPlan: string[];
      try {
        livePlan = explain(live, entry);
        copyPlan = explain(copy, entry);
      } catch (error) {
        unpreparable.push({ sql: entry.sql.replace(/\s+/g, ' ').trim().slice(0, 200), error: String(error) });
        continue;
      }
      if (livePlan.join('\n') === copyPlan.join('\n')) compared.push(entry);
      else mismatches.push({ sql: entry.sql.replace(/\s+/g, ' ').trim().slice(0, 200), live: livePlan, copy: copyPlan });
    }

    const indexBytes = new Map<string, number>();
    const sizeOf = live.prepare(`SELECT COALESCE(SUM(pgsize), 0) AS bytes FROM dbstat WHERE name = ?`);
    const indexNames = live.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? ORDER BY name`);
    const tableByIndex = new Map<string, string>();
    const tableSizes = tables.map(table => {
      const names = indexNames.all(table) as Array<{ name: string }>;
      let totalIndexBytes = 0;
      for (const { name } of names) {
        const { bytes } = sizeOf.get(name) as { bytes: number };
        indexBytes.set(name, bytes);
        tableByIndex.set(name, table);
        totalIndexBytes += bytes;
      }
      return { table, table_bytes: (sizeOf.get(table) as { bytes: number }).bytes, index_bytes: totalIndexBytes };
    });

    const start = performance.now();
    const audit = auditIndexes(copy, tables, compared, indexBytes);
    const single = tables.length === 1;
    return {
      measurements: {
        table_bytes: tableSizes.reduce((sum, table) => sum + table.table_bytes, 0),
        index_bytes: tableSizes.reduce((sum, table) => sum + table.index_bytes, 0),
        ...(!single && { tables: tableSizes }),
        drop_set: audit.drop_set,
        drop_set_bytes: audit.drop_set_bytes,
        indexes: audit.verdicts.map(verdict => ({
          ...verdict, bytes: indexBytes.get(verdict.name) ?? 0,
          ...(!single && { table: tableByIndex.get(verdict.name) }),
        })),
        kept_by_joint_check: audit.kept_by_joint_check,
        audit_ms: elapsed(start),
      },
      observations: {
        ...(single ? { table: tables[0] } : { tables }),
        corpus: {
          directories, recorded_by: suite ? 'unit test suite' : '--corpus', suite,
          files: corpus.files, statements: corpus.statements.length, from_plan_tests: corpus.explained,
          table_statements: candidates.length, table_writers: candidates.filter(entry => writer.test(entry.sql)).length,
        },
        control: {
          sqlite_stat1_present: sqliteStat1Present, compared: compared.length, mismatched: mismatches.length,
          unpreparable: unpreparable.length, mismatches, unpreparable_statements: unpreparable,
        },
        schema_copy: copyPath,
      },
      limits: [
        ...(sqliteStat1Present ? ['The target has sqlite_stat1; the audit does not test index changes with collected statistics'] : []),
        ...(mismatches.length ? [`${mismatches.length} statements plan differently on the schema copy and are left out of the audit`] : []),
        ...(unpreparable.length ? [`${unpreparable.length} corpus statements could not be explained and are left out of the audit`] : []),
        ...(suite && suite.fail !== 0 ? ['The test suite did not pass cleanly; its corpus may be incomplete'] : []),
      ],
    };
  } finally {
    copy.close();
    live.close();
  }
}

async function readers() {
  const copy = path.join(request.evidence, READERS_COPY);
  const { initSchema } = await import(built('db/schema.js')) as typeof Schema;
  const { getDb, closeDb } = await import(built('db/connection.js')) as typeof Connection;
  const { createApp } = await import(built('app.js')) as typeof App;
  const { maintainSessionTraceSummary } = await import(built('trace-quality/summary.js')) as typeof TraceSummary;
  const { readLiveBloatInventory, LIVE_BLOAT_CATEGORIES } = await import(built('db/prune-live-bloat.js')) as typeof LiveBloat;
  initSchema();
  const db = getDb();
  assert.equal(fs.realpathSync(db.name), fs.realpathSync(copy), 'the app must run only on its copy');
  const server = createApp().listen(0, '127.0.0.1');
  // WHY: The CLI runs synchronously and blocks this event loop; an idle-timeout close would reset the next pooled request.
  server.keepAliveTimeout = 0;
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const cli = (args: string[]) => {
    const run = spawnSync(process.execPath, [path.join(repoRoot, 'dist', 'cli.js'), '--db-path', copy, ...args], {
      encoding: 'utf8', env: { ...process.env, AGENTMONITOR_DB_PATH: copy }, maxBuffer: 256 * 1024 * 1024, timeout: 600_000,
    });
    return { status: run.status, stdout: run.stdout };
  };
  try {
    const recorded = await recordReaders({
      base, db, dir: path.join(request.evidence, READERS_DIR), cli,
      rebuildSummary: sessionId => maintainSessionTraceSummary(sessionId, db),
      liveBloatInventory: () => readLiveBloatInventory(db, 'snapshot', LIVE_BLOAT_CATEGORIES),
    });
    return {
      measurements: { latency: recorded.latency, requests: recorded.requests, digests: recorded.counts },
      observations: { range: recorded.range, coverage: recorded.coverage, failed_routes: recorded.failures },
      limits: [
        `Analytics and trace listings use the snapshot's full range: ${recorded.range.date_from} to ${recorded.range.date_to}`,
        'Analytics digests leave out request-time fields (asOf); the live-bloat inventory is taken with a fixed path so its digest compares across copies',
      ],
    };
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    closeDb();
  }
}

async function itemIntegrity(options: ProbeOptions) {
  const refs = await import(built('db/item-references.js')) as typeof ItemReferences;
  let file = request.target!.path;
  let conversion: ItemReferences.ReferenceConversion | null = null;
  let conversionMs: number | null = null;
  let upgradeMs: number | null = null;
  if (options.convertCopy) {
    const copy = path.join(options.convertCopy, SNAPSHOT_FILE);
    fs.copyFileSync(file, copy);
    fs.chmodSync(copy, 0o600);
    const { initSchema } = await import(built('db/schema.js')) as typeof Schema;
    const writer = new Database(copy);
    try {
      const upgradeStart = performance.now();
      initSchema(writer);
      upgradeMs = elapsed(upgradeStart);
      const start = performance.now();
      conversion = writer.transaction(() => refs.convertItemsToReferences(writer))();
      conversionMs = elapsed(start);
      writer.pragma('wal_checkpoint(TRUNCATE)');
    } finally { writer.close(); }
    file = copy;
  }

  const db = openReadOnly(file);
  try {
    const BATCH = 5000;
    const select = refs.itemReferenceSelect(db, 'i');
    const batch = db.prepare(`
      SELECT i.id, i.session_id, i.ordinal, i.payload_json, t.source_turn_id AS turn_source_id, ${select}
      FROM session_items i LEFT JOIN session_turns t ON t.id = i.turn_id
      WHERE i.id > ? ORDER BY i.id LIMIT ${BATCH}
    `);
    const findMessage = refs.messageFinder(db);
    const counts = { items: 0, payload_bytes: 0, would_convert: 0, removable_payload_bytes: 0, references: 0, referenced_stored_bytes: 0, referenced_resolved_bytes: 0 };
    const inline: Record<string, number> = {};
    const unresolved: Record<string, number> = {};
    let after = 0;
    for (;;) {
      const rows = batch.all(after) as Array<ItemReferences.PlannableItem & ItemReferences.ItemReference & { id: number }>;
      if (rows.length === 0) break;
      after = rows[rows.length - 1].id;
      const referenced = rows.filter(row => typeof row.ref_message_id === 'number');
      const storedBytes = new Map(referenced.map(row => [row.id, Buffer.byteLength(row.payload_json)]));
      for (const row of rows) {
        const bytes = Buffer.byteLength(row.payload_json);
        counts.items++;
        counts.payload_bytes += bytes;
        if (typeof row.ref_message_id === 'number') continue;
        const plan = refs.planItemReference(row, findMessage);
        if (plan.kind === 'inline') {
          inline[plan.reason] = (inline[plan.reason] ?? 0) + 1;
          continue;
        }
        counts.would_convert++;
        counts.removable_payload_bytes += bytes - Buffer.byteLength(plan.residue);
      }
      for (const resolved of refs.resolveItemRows(db, referenced)) {
        counts.references++;
        counts.referenced_stored_bytes += storedBytes.get(resolved.id) ?? 0;
        counts.referenced_resolved_bytes += Buffer.byteLength(resolved.payload_json);
        const reason = /^\{"unavailable":true,"reason":"([a-z_]+)"\}$/.exec(resolved.payload_json)?.[1];
        if (reason) unresolved[reason] = (unresolved[reason] ?? 0) + 1;
      }
    }
    const tableBytes = (db.prepare("SELECT COALESCE(SUM(pgsize), 0) FROM dbstat WHERE name = 'session_items'").pluck().get() as number);
    const share = (part: number, whole: number) => whole > 0 ? Math.round((part / whole) * 10_000) / 10_000 : null;
    return {
      measurements: {
        items: counts.items,
        payload_bytes: counts.payload_bytes,
        table_bytes: tableBytes,
        would_convert: counts.would_convert,
        removable_payload_bytes: counts.removable_payload_bytes,
        removable_share_of_payload: share(counts.removable_payload_bytes, counts.payload_bytes),
        removable_share_of_table: share(counts.removable_payload_bytes, tableBytes),
        conversion,
        conversion_ms: conversionMs,
        upgrade_ms: upgradeMs,
      },
      observations: {
        schema_version: db.pragma('user_version', { simple: true }),
        left_inline_by_reason: inline,
        references: {
          total: counts.references,
          unresolved_by_reason: unresolved,
          stored_bytes: counts.referenced_stored_bytes,
          resolved_bytes: counts.referenced_resolved_bytes,
        },
      },
    };
  } finally { db.close(); }
}

async function outcomeComparison(options: ProbeOptions) {
  const db = openReadOnly(request.target!.path);
  try {
    const { getOutcomeComparison } = await import(built('db/v2-queries.js')) as typeof V2Queries;
    const report = getOutcomeComparison(
      {
        date_from: options.from,
        date_to: options.to,
        project: options.project,
        baseline: options.pair?.[0],
        comparison: options.pair?.[1],
        minCellPrs: options.minCellPrs,
      },
      db,
    );
    return {
      measurements: {
        pair: report.pair,
        min_cell_prs: report.min_cell_prs,
        total_attributed_merged_prs: report.total_attributed_merged_prs,
        single_agent_prs: report.single_agent_prs,
        summary: report.summary,
        agents: report.agents,
        mixed_agent: report.mixed_agent,
        unknown_size: report.unknown_size,
        comparable_cells: report.comparable_cells,
        insufficient_cells: report.insufficient_cells,
        single_agent_cells: report.single_agent_cells,
      },
      observations: {
        filter: report.filter,
        coverage: report.coverage,
      },
    };
  } finally {
    db.close();
  }
}

async function quotaForecast(options: ProbeOptions) {
  const db = openReadOnly(request.target!.path);
  try { return analyzeQuotaDatabase(db, Date.now(), { assumeSingleAccount: options.assumeSingleAccount }); }
  finally { db.close(); }
}

async function planYield(options: ProbeOptions) {
  const db = openReadOnly(request.target!.path);
  try {
    const { usageRowsStatement } = await import(built('db/v2-queries.js')) as typeof V2Queries;
    const exists = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
    const earliest = exists('provider_quota_bucket_history') && exists('events') ? db.prepare('SELECT MIN(sampled_at) FROM provider_quota_bucket_history').pluck().get() as string | null : null;
    const harnesses = Object.values(HARNESS_BY_PROVIDER);
    let usage: UsageEvent[] = [];
    if (earliest && Number.isFinite(Date.parse(earliest))) {
      // WHY: A cycle can open up to seven days before its first reading; one more day absorbs the reporting time zone.
      const from = new Date(Date.parse(earliest) - 8 * 24 * 3_600_000).toISOString().slice(0, 10);
      const statement = usageRowsStatement({ date_from: from }, [`e.agent_type IN (${harnesses.map(() => '?').join(', ')})`], harnesses, db, PLAN_YIELD_USAGE_COLUMNS);
      usage = db.prepare(statement.sql).all(...statement.values) as UsageEvent[];
    }
    const report = analyzePlanYield(db, usage, Date.now(), { assumeSingleAccount: options.assumeSingleAccount, prices: loadPlanPrices(options.planPrices ?? null) });
    return { measurements: report.measurements, observations: { ...report.observations, plan_prices_source: options.planPricesSource ?? 'none', usage_rows_read: usage.length } };
  } finally { db.close(); }
}

async function pipelines(options: ProbeOptions) {
  const corpusDir = options.corpus?.[0];
  if (!corpusDir) throw new Error('pipelines needs --corpus DIR');
  const { initSchema } = await import(built('db/schema.js')) as typeof Schema;
  const { getDb, closeDb } = await import(built('db/connection.js')) as typeof Connection;
  const { clearParseCheckpoints } = await import(built('watcher/index.js')) as typeof WatcherIndex;
  const { claudeHarnessAdapter } = await import(built('harnesses/claude.js')) as typeof ClaudeHarness;
  const { codexHarnessAdapter } = await import(built('harnesses/codex.js')) as typeof CodexHarness;
  const { antigravityHarnessAdapter } = await import(built('harnesses/antigravity.js')) as typeof AntigravityHarness;
  const { resetAntigravityHashCache } = await import(built('import/antigravity/snapshot.js')) as typeof AntigravitySnapshot;
  const { syncWatchedFileNow } = await import(built('watcher/service.js')) as typeof WatcherService;
  const { ImportScheduler } = await import(built('watcher/import-scheduler.js')) as typeof ImportSchedulerModule;
  const { fileSourceKey } = await import(built('import/source-ref.js')) as typeof SourceRef;
  const { readTranscriptFile, transcriptBaseName } = await import(built('util/transcript-file.js')) as typeof TranscriptFile;
  const { extractCanonicalCodexSessionId, normalizeCodexSessionId } = await import(built('util/codex-session-id.js')) as typeof CodexSessionId;

  const recorded = recordPipelines({
    snapshotCopyPath: path.join(request.evidence, PIPELINES_COPY),
    copyDir: path.join(request.evidence, PIPELINES_COPY_DIR),
    corpusDir,
    outputDir: path.join(request.evidence, PIPELINES_DIR),
    deps: {
      initSchema,
      getDb,
      closeDb,
      clearParseCheckpoints,
      resetAntigravityHashCache,
      claudeAdapter: claudeHarnessAdapter,
      codexAdapter: codexHarnessAdapter,
      antigravityAdapter: antigravityHarnessAdapter,
      syncWatchedFileNow: (adapter, filePath, db, syncOptions) => syncWatchedFileNow(
        adapter,
        filePath,
        db,
        syncOptions
          ? { importScheduler: syncOptions.importScheduler as ImportSchedulerModule.ImportScheduler | null | undefined }
          : undefined,
      ),
      createImportScheduler: now => new ImportScheduler({
        enabled: true,
        windowMs: 30_000,
        now,
      }),
      fileSourceKey,
      readTranscriptFile,
      transcriptBaseName,
      extractCanonicalCodexSessionId,
      normalizeCodexSessionId,
    },
  });
  return {
    measurements: recorded.measurements,
    observations: recorded.observations,
    limits: [
      'Compares normalized digests of all 10 Contract tables scoped to corpus sessions and corpus file paths',
      'Ignores autoincrement ids, wall-clock timestamps, file_mtime, and import_state.events_imported per SC-03',
    ],
  };
}

const handlers: Record<ProbeId, (options: ProbeOptions) => Promise<{ measurements: unknown; observations: unknown; limits?: string[] }>> = {
  'quota-forecast': quotaForecast, 'plan-yield': planYield, health, ingestion, 'monitor-stats': monitorStats, 'outcome-comparison': outcomeComparison, snapshot, resync, plans, hotspots, layout, readers, pipelines, 'item-integrity': itemIntegrity, reclaim, 'index-audit': indexAudit, 'subagent-links': subagentLinks,
};
const output = await handlers[request.probe](request.options);
writeJson(path.join(request.evidence, 'worker.json'), output);
