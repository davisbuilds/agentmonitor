import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';

export const READERS_DIR = 'readers';
export const READERS_COPY_DIR = 'readers-copy';
export const READERS_COPY = `${READERS_COPY_DIR}/agentmonitor.db`;

const ITEM_PAGE = 200;
const LATENCY_RUNS = 20;
const ANALYTICS_ROUTES = [
  '/api/v2/analytics/headlines', '/api/v2/analytics/tools', '/api/v2/analytics/git-activity',
  '/api/v2/analytics/outcomes', '/api/v2/analytics/skills/health', '/api/v2/analytics/skills/daily',
  '/api/v2/analytics/friction',
];
const STORAGE_REPORT = ['database', 'storage', '--detailed', '--json'];
export const REQUEST_TIME_KEYS = ['asOf'];
export const REBUILD_TIME_KEYS = ['created_at'];

export interface ReaderEntry {
  key: string;
  sha: string;
  bytes: number;
  stored_bytes?: Record<string, number>;
}

export interface CliRun {
  status: number | null;
  stdout: string;
}

export interface RecordReadersOptions {
  base: string;
  db: Database.Database;
  dir: string;
  cli: (args: string[]) => CliRun;
  rebuildSummary: (sessionId: string) => void;
  liveBloatInventory: () => unknown;
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

class Recorder {
  readonly counts: Record<string, number> = {};
  private readonly files = new Map<string, number>();

  constructor(private readonly dir: string) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  add(category: string, key: string, text: string, storedBytes?: Record<string, number>): void {
    let fd = this.files.get(category);
    if (fd === undefined) {
      fd = fs.openSync(path.join(this.dir, `${category}.jsonl`), 'w', 0o600);
      this.files.set(category, fd);
    }
    const entry: ReaderEntry = { key, sha: sha(text), bytes: Buffer.byteLength(text) };
    if (storedBytes) entry.stored_bytes = storedBytes;
    fs.writeSync(fd, JSON.stringify(entry) + '\n');
    this.counts[category] = (this.counts[category] ?? 0) + 1;
  }

  close(): void {
    for (const fd of this.files.values()) fs.closeSync(fd);
    this.files.clear();
  }
}

export function withoutStoredBytes(value: unknown, at = '', found: Record<string, number> = {}): { value: unknown; found: Record<string, number> } {
  if (Array.isArray(value)) {
    return { value: value.map((entry, index) => withoutStoredBytes(entry, `${at}[${index}]`, found).value), found };
  }
  if (value && typeof value === 'object') {
    const kept: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      const where = at ? `${at}.${key}` : key;
      if (/bytes/i.test(key) && typeof entry === 'number') found[where] = entry;
      else kept[key] = withoutStoredBytes(entry, where, found).value;
    }
    return { value: kept, found };
  }
  return { value, found };
}

export function withoutKeys(value: unknown, keys: readonly string[]): unknown {
  if (Array.isArray(value)) return value.map(entry => withoutKeys(entry, keys));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value)
      .filter(([key]) => !keys.includes(key))
      .map(([key, entry]) => [key, withoutKeys(entry, keys)]));
  }
  return value;
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)];
}

export async function recordReaders(options: RecordReadersOptions) {
  const { base, db } = options;
  const recorder = new Recorder(options.dir);
  const failures: Record<string, number> = {};
  let requests = 0;
  const get = async (route: string) => {
    requests++;
    const response = await fetch(base + route, { signal: AbortSignal.timeout(300_000) });
    const text = await response.text();
    if (response.status !== 200) failures[route] = response.status;
    return { status: response.status, text };
  };
  const record = async (category: string, route: string, volatileKeys: readonly string[] = []) => {
    const { status, text } = await get(route);
    let stable = text;
    if (volatileKeys.length > 0 && status === 200) stable = JSON.stringify(withoutKeys(JSON.parse(text), volatileKeys));
    recorder.add(category, route, `${status}\n${stable}`);
    return status === 200 ? JSON.parse(text) as Record<string, unknown> : null;
  };

  try {
    const range = db.prepare(`
      SELECT date(MIN(day), '-1 day') AS date_from, date(MAX(day), '+1 day') AS date_to FROM (
        SELECT date(started_at) AS day FROM browsing_sessions WHERE started_at IS NOT NULL
        UNION ALL SELECT date(COALESCE(last_item_at, ended_at)) FROM browsing_sessions WHERE COALESCE(last_item_at, ended_at) IS NOT NULL
        UNION ALL SELECT date(MIN(COALESCE(client_timestamp, created_at))) FROM events
        UNION ALL SELECT date(MAX(COALESCE(client_timestamp, created_at))) FROM events
        UNION ALL SELECT date(MIN(created_at)) FROM events
        UNION ALL SELECT date(MAX(created_at)) FROM events
        UNION ALL SELECT date(MIN(COALESCE(started_at, updated_at))) FROM session_trace_summary
        UNION ALL SELECT date(MAX(COALESCE(ended_at, started_at, updated_at))) FROM session_trace_summary
      ) WHERE day IS NOT NULL
    `).get() as { date_from: string | null; date_to: string | null };
    const dates = range.date_from && range.date_to
      ? `date_from=${range.date_from}&date_to=${range.date_to}` : '';

    const summaryRows = () => db.prepare('SELECT * FROM session_trace_summary ORDER BY session_id').all() as Array<Record<string, unknown>>;
    for (const row of summaryRows()) recorder.add('trace-summary', String(row.session_id), JSON.stringify(row));

    const itemSessions = db.prepare('SELECT DISTINCT session_id FROM session_items ORDER BY session_id').pluck().all() as string[];
    const kindsOf = db.prepare('SELECT DISTINCT kind FROM session_items WHERE session_id = ? ORDER BY kind').pluck();
    let itemsSeen = 0;
    for (const sessionId of itemSessions) {
      const items = `/api/v2/live/sessions/${encodeURIComponent(sessionId)}/items`;
      let cursor: string | undefined;
      do {
        const page = await record('item-pages', `${items}?limit=${ITEM_PAGE}${cursor ? `&cursor=${cursor}` : ''}`);
        for (const item of (page?.data as Array<{ id: number }> | undefined) ?? []) {
          recorder.add('items', `${sessionId}#${item.id}`, JSON.stringify(item));
          itemsSeen++;
        }
        cursor = page?.cursor as string | undefined;
      } while (cursor);
      let before: string | undefined;
      let route = `${items}?tail=true&limit=${ITEM_PAGE}`;
      for (;;) {
        const page = await record('item-pages', route);
        before = page?.before_cursor as string | undefined;
        if (!before) break;
        route = `${items}?before=${before}&limit=${ITEM_PAGE}`;
      }
      await record('item-pages', `${items}?tail=true&limit=1`);
      await record('item-pages', `${items}?limit=1`);
      await record('item-pages', `${items}?limit=500`);
      for (const kind of kindsOf.all(sessionId) as string[]) {
        await record('item-pages', `${items}?kinds=${encodeURIComponent(kind)}&limit=500`);
      }
    }

    const browsingSessions = db.prepare('SELECT id FROM browsing_sessions ORDER BY id').pluck().all() as string[];
    for (const sessionId of browsingSessions) {
      const session = `/api/v2/sessions/${encodeURIComponent(sessionId)}`;
      await record('session-routes', `${session}/git`);
      await record('session-routes', `${session}/friction`);
    }

    const discoverTraces = async (category: string | null) => {
      const ids: string[] = [];
      for (let offset = 0; ; offset += 500) {
        const route = `/api/v2/trace-quality/traces?limit=500&offset=${offset}`;
        const page = category ? await record(category, route) : await get(route).then(({ status, text }) => status === 200 ? JSON.parse(text) as Record<string, unknown> : null);
        const data = (page?.data as Array<{ id: string }> | undefined) ?? [];
        ids.push(...data.map(trace => trace.id));
        if (data.length < 500) break;
      }
      return ids;
    };
    const readTraces = async (ids: string[], traceCategory: string, observationCategory: string, volatileKeys: readonly string[] = []) => {
      for (const traceId of ids) {
        const trace = `/api/v2/trace-quality/traces/${encodeURIComponent(traceId)}`;
        await record(traceCategory, trace, volatileKeys);
        for (let offset = 0; ; offset += 1000) {
          const page = await record(observationCategory, `${trace}/observations?limit=1000&offset=${offset}`, volatileKeys);
          if (!page || offset + 1000 >= Number(page.total ?? 0)) break;
        }
      }
    };
    const traceIds = await discoverTraces('traces');
    await readTraces(traceIds, 'traces', 'observations');

    for (const route of ANALYTICS_ROUTES) await record('analytics', `${route}${dates ? `?${dates}` : ''}`, REQUEST_TIME_KEYS);

    const samples = db.prepare(`
      SELECT session_id FROM (
        SELECT i.session_id, b.agent, COUNT(DISTINCT i.kind) AS kinds, COUNT(*) AS n,
          ROW_NUMBER() OVER (PARTITION BY b.agent ORDER BY COUNT(DISTINCT i.kind) DESC, COUNT(*) DESC, i.session_id) AS rank
        FROM session_items i JOIN browsing_sessions b ON b.id = i.session_id
        GROUP BY i.session_id
      ) WHERE rank = 1 ORDER BY session_id
    `).pluck().all() as string[];
    const cli = (args: string[]) => {
      const run = options.cli(args);
      if (run.status !== 0) failures[`cli: ${args.join(' ')}`] = run.status ?? -1;
      return run;
    };
    for (const sessionId of samples) {
      const run = cli(['live', 'items', sessionId, '--limit', '500']);
      recorder.add('cli', `live items ${sessionId}`, `${run.status}\n${run.stdout}`);
    }
    const storage = cli(STORAGE_REPORT);
    let storageText = storage.stdout;
    let layout: Record<string, number> | undefined;
    try {
      const report = JSON.parse(storage.stdout) as Record<string, unknown>;
      storageText = JSON.stringify(withoutStoredBytes({ bloat: report.bloat }).value);
      layout = withoutStoredBytes(report).found;
      for (const key of ['table_pages', 'index_pages', 'free_pages', 'page_count']) {
        if (typeof report[key] === 'number') layout[key] = report[key];
      }
    } catch { /* WHY: Non-JSON output is compared byte for byte, so a failed command still shows up as a mismatch. */ }
    recorder.add('maintenance', `${STORAGE_REPORT.join(' ')} (reclaimable rows)`, `${storage.status}\n${storageText}`, layout);
    const inventory = withoutStoredBytes(options.liveBloatInventory());
    recorder.add('maintenance', 'live-bloat inventory (all categories)', JSON.stringify(inventory.value), inventory.found);

    const largest = db.prepare('SELECT session_id, COUNT(*) AS n FROM session_items GROUP BY session_id ORDER BY n DESC, session_id LIMIT 1')
      .get() as { session_id: string; n: number } | undefined;
    const latency: Record<string, unknown> = {};
    if (largest) {
      const items = `/api/v2/live/sessions/${encodeURIComponent(largest.session_id)}/items`;
      const middle = db.prepare('SELECT id FROM session_items WHERE session_id = ? ORDER BY id LIMIT 1 OFFSET ?')
        .pluck().get(largest.session_id, Math.floor(largest.n / 2)) as number;
      const trace = db.prepare('SELECT trace_id FROM session_trace_summary WHERE session_id = ?').pluck().get(largest.session_id) as string | undefined;
      const timed: Record<string, string> = {
        tail: `${items}?tail=true&limit=${ITEM_PAGE}`,
        before: `${items}?before=${middle}&limit=${ITEM_PAGE}`,
      };
      if (trace) timed.observations = `/api/v2/trace-quality/traces/${encodeURIComponent(trace)}/observations?limit=1000`;
      for (const [name, route] of Object.entries(timed)) {
        for (let i = 0; i < 3; i++) await get(route);
        const samplesMs: number[] = [];
        for (let i = 0; i < LATENCY_RUNS; i++) {
          const start = performance.now();
          await get(route);
          samplesMs.push(performance.now() - start);
        }
        latency[name] = { p50_ms: Math.round(percentile(samplesMs, 0.5) * 100) / 100, p95_ms: Math.round(percentile(samplesMs, 0.95) * 100) / 100, runs: LATENCY_RUNS };
      }
      latency.items_in_session = largest.n;
    }

    const summarySources = db.prepare(`
      SELECT id FROM browsing_sessions UNION SELECT DISTINCT session_id FROM events WHERE session_id IS NOT NULL ORDER BY 1
    `).pluck().all() as string[];
    for (const sessionId of summarySources) options.rebuildSummary(sessionId);
    for (const row of summaryRows()) {
      const { updated_at: _updatedAt, ...stable } = row;
      recorder.add('trace-summary-rebuilt', String(row.session_id), JSON.stringify(stable));
    }
    const known = new Set(traceIds);
    const rebuiltTraceIds = (await discoverTraces(null)).filter(id => !known.has(id)).sort();
    await readTraces(rebuiltTraceIds, 'traces-rebuilt', 'observations-rebuilt', REBUILD_TIME_KEYS);

    const storedItems = (db.prepare('SELECT COUNT(*) FROM session_items').pluck().get() as number);
    return {
      range,
      counts: recorder.counts,
      requests,
      failures,
      latency,
      coverage: {
        item_sessions: itemSessions.length,
        browsing_sessions: browsingSessions.length,
        summary_sources: summarySources.length,
        traces: traceIds.length,
        traces_created_by_rebuild: rebuiltTraceIds.length,
        cli_samples: samples.length,
        items_stored: storedItems,
        items_seen: itemsSeen,
        every_item_seen: storedItems === itemsSeen,
      },
    };
  } finally {
    recorder.close();
  }
}

function loadEntries(file: string): Map<string, ReaderEntry> {
  const entries = new Map<string, ReaderEntry>();
  if (!fs.existsSync(file)) return entries;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line) continue;
    const entry = JSON.parse(line) as ReaderEntry;
    entries.set(entry.key, entry);
  }
  return entries;
}

const MISMATCH_LIMIT = 200;

export function compareReaders(evidenceA: string, evidenceB: string) {
  const dirA = path.join(evidenceA, READERS_DIR);
  const dirB = path.join(evidenceB, READERS_DIR);
  for (const dir of [dirA, dirB]) {
    if (!fs.existsSync(dir)) throw new Error(`${dir} does not exist; pass two readers evidence directories`);
  }
  const categories = [...new Set([...fs.readdirSync(dirA), ...fs.readdirSync(dirB)])]
    .filter(name => name.endsWith('.jsonl')).map(name => name.slice(0, -'.jsonl'.length)).sort();
  const summary: Record<string, { a: number; b: number; mismatched: number }> = {};
  const mismatches: Array<{ category: string; key: string; a: string | null; b: string | null }> = [];
  const storedBytes: Array<{ key: string; a: Record<string, number> | undefined; b: Record<string, number> | undefined }> = [];
  let total = 0;
  for (const category of categories) {
    const a = loadEntries(path.join(dirA, `${category}.jsonl`));
    const b = loadEntries(path.join(dirB, `${category}.jsonl`));
    let mismatched = 0;
    for (const key of new Set([...a.keys(), ...b.keys()])) {
      const left = a.get(key);
      const right = b.get(key);
      if (category === 'maintenance') storedBytes.push({ key, a: left?.stored_bytes, b: right?.stored_bytes });
      if (left?.sha === right?.sha) continue;
      mismatched++;
      if (mismatches.length < MISMATCH_LIMIT) mismatches.push({ category, key, a: left?.sha ?? null, b: right?.sha ?? null });
    }
    summary[category] = { a: a.size, b: b.size, mismatched };
    total += mismatched;
  }
  type ProbeResult = {
    status?: string;
    measurements?: { latency?: Record<string, { p95_ms?: number }> };
    observations?: { coverage?: { every_item_seen?: boolean }; failed_routes?: Record<string, number> };
  };
  const resultOf = (evidence: string): ProbeResult => {
    try { return JSON.parse(fs.readFileSync(path.join(evidence, 'result.json'), 'utf8')) as ProbeResult; } catch { return {}; }
  };
  const incomplete: string[] = [];
  const results = [resultOf(evidenceA), resultOf(evidenceB)];
  for (const [index, result] of results.entries()) {
    const side = index === 0 ? 'a' : 'b';
    if (result.status !== 'observed') incomplete.push(`${side}: probe status is ${result.status ?? 'missing'}, not observed`);
    if (result.observations?.coverage?.every_item_seen !== true) incomplete.push(`${side}: not every stored item was read`);
    const failed = Object.keys(result.observations?.failed_routes ?? {});
    if (failed.length > 0) incomplete.push(`${side}: ${failed.length} reader request(s) failed, so the readers behind them were not exercised (first: ${failed[0]})`);
  }
  const latencyA = results[0].measurements?.latency ?? {};
  const latencyB = results[1].measurements?.latency ?? {};
  const latency: Record<string, { a_p95_ms: number | null; b_p95_ms: number | null; ratio: number | null }> = {};
  for (const name of ['tail', 'before', 'observations']) {
    const left = latencyA[name]?.p95_ms ?? null;
    const right = latencyB[name]?.p95_ms ?? null;
    latency[name] = { a_p95_ms: left, b_p95_ms: right, ratio: left && right ? Math.round((right / left) * 100) / 100 : null };
  }
  return {
    equal: total === 0 && categories.length > 0 && incomplete.length === 0,
    incomplete,
    failed_routes: { a: results[0].observations?.failed_routes ?? {}, b: results[1].observations?.failed_routes ?? {} },
    mismatched: total,
    categories: summary,
    mismatches,
    mismatches_truncated: total > mismatches.length,
    stored_bytes: storedBytes,
    latency,
  };
}
