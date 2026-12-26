import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, beforeEach } from 'node:test';
import type { Database } from 'better-sqlite3';
import type * as QueriesModule from '../src/db/queries.js';
import type * as ArrivalModule from '../src/drift/arrival.js';
import type * as FindingsModule from '../src/drift/findings.js';
import type * as StoreModule from '../src/drift/store.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-harness-arrival-'));
const dbPath = path.join(dir, 'test.db');
process.env.AGENTMONITOR_DB_PATH = dbPath;

let db: Database;
let closeDb: (() => void) | undefined;
let arrival: typeof ArrivalModule;
let queries: typeof QueriesModule;
let findings: typeof FindingsModule;
let store: typeof StoreModule;

const NOW = Date.UTC(2031, 0, 15, 12, 0, 0);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const iso = (ms: number): string => new Date(ms).toISOString();
const nothingHidden: ArrivalModule.HiddenTranscripts = () => new Set();

interface Live {
  agentType?: 'claude_code' | 'codex' | 'antigravity';
  source?: 'hook' | 'otel' | 'import';
  events?: number;
  /** How long before NOW the last event arrived, and how long the session ran. */
  quietMs?: number;
  ranMs?: number;
  transcript?: boolean;
  sqlTime?: boolean;
}

let sessions = 0;
/** A session reported through the real ingestion path, which also gives it a live-only session row. */
function live(options: Live = {}): string {
  const { agentType = 'claude_code', source = 'hook', events = 6, quietMs = 2 * HOUR, ranMs = 30 * MINUTE, transcript = true, sqlTime = false } = options;
  const id = `00000000-0000-4000-8000-${String(sessions++).padStart(12, '0')}`;
  const end = NOW - quietMs;
  const backdate = db.prepare('UPDATE events SET created_at = ? WHERE id = ?');
  for (let i = 0; i < events; i++) {
    const at = iso(events === 1 ? end : end - ranMs + (ranMs * i) / (events - 1));
    const row = queries.insertEvent({
      session_id: id, agent_type: agentType, event_type: 'tool_use', tool_name: 'Bash', status: 'success',
      tokens_in: 0, tokens_out: 0, metadata: null, source, client_timestamp: at,
    });
    assert.ok(row, 'the event was stored');
    backdate.run(sqlTime ? at.slice(0, 19).replace('T', ' ') : at, row.id);
  }
  if (transcript) imported(id, agentType === 'claude_code' ? 'claude' : agentType);
  return id;
}

/** What the transcript importer leaves for a session: a row that names its file. */
function imported(id: string, agent: string): void {
  db.prepare(`
    INSERT INTO browsing_sessions (id, agent, integration_mode, fidelity, file_path) VALUES (@id, @agent, @mode, 'full', @file)
    ON CONFLICT(id) DO UPDATE SET integration_mode = excluded.integration_mode, fidelity = 'full', file_path = excluded.file_path
  `).run({ id, agent, mode: `${agent}-jsonl`, file: `/transcripts/${id}.jsonl` });
}

function read(hidden: ArrivalModule.HiddenTranscripts = nothingHidden): ArrivalModule.HarnessArrival[] {
  return arrival.readArrivals(db, { nowMs: NOW, hidden });
}
const of = (rows: ArrivalModule.HarnessArrival[], harness: string): ArrivalModule.HarnessArrival => {
  const row = rows.find(entry => entry.harness === harness);
  assert.ok(row, `no arrival entry for ${harness}`);
  return row;
};

before(async () => {
  const connection = await import('../src/db/connection.js');
  closeDb = connection.closeDb;
  const { initSchema } = await import('../src/db/schema.js');
  queries = await import('../src/db/queries.js');
  arrival = await import('../src/drift/arrival.js');
  findings = await import('../src/drift/findings.js');
  store = await import('../src/drift/store.js');
  db = connection.getDb();
  assert.equal(path.resolve(db.name), path.resolve(dbPath));
  initSchema(db);
});

beforeEach(() => {
  assert.equal(path.resolve(db.name), path.resolve(dbPath));
  db.exec('DELETE FROM events; DELETE FROM browsing_sessions; DELETE FROM harness_observations; DELETE FROM harness_observation_sources;');
});

after(() => {
  closeDb?.();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('live sessions that each left a transcript read ok, per harness and live source', () => {
  for (let i = 0; i < 6; i++) live();
  for (let i = 0; i < 7; i++) live({ agentType: 'codex', source: 'otel', sqlTime: true });
  for (let i = 0; i < 6; i++) live({ agentType: 'antigravity', source: 'hook', transcript: false });

  assert.deepEqual(read(), [
    { harness: 'claude', live_source: 'hook', status: 'ok', sessions: 6, with_transcript: 6, missing_since_at: null },
    { harness: 'codex', live_source: 'otel', status: 'not_judged', sessions: 7, with_transcript: 7, missing_since_at: null },
  ]);
});

test('the session row that live events create is not a transcript', () => {
  const ids = Array.from({ length: 6 }, () => live({ transcript: false }));
  const rows = db.prepare(`SELECT COUNT(*) AS n FROM browsing_sessions WHERE id IN (${ids.map(() => '?').join(', ')}) AND file_path IS NULL`).get(...ids) as { n: number };
  assert.equal(rows.n, 6, 'ingestion gave every live session a row of its own');

  assert.deepEqual([of(read(), 'claude').status, of(read(), 'claude').with_transcript], ['missing', 0]);

  for (const id of ids.slice(0, 3)) imported(id, 'claude');
  assert.deepEqual([of(read(), 'claude').status, of(read(), 'claude').with_transcript], ['ok', 3]);
});

test('Codex sessions are counted but never judged, because Codex keeps no rollout for many of them', () => {
  for (let i = 0; i < 2; i++) live({ agentType: 'codex', source: 'otel', quietMs: (8 + i) * HOUR });
  for (let i = 0; i < 6; i++) live({ agentType: 'codex', source: 'otel', quietMs: (2 + i) * HOUR, transcript: false });

  const report = store.readHarnessDrift(db, undefined, { nowMs: NOW, hidden: nothingHidden });

  assert.deepEqual(of(report.arrivals, 'codex'), {
    harness: 'codex', live_source: 'otel', status: 'not_judged', sessions: 8, with_transcript: 2,
    missing_since_at: iso(NOW - 7 * HOUR - 30 * MINUTE),
  });
  assert.deepEqual(findings.harnessDriftFindings(report), []);

  const asked: string[] = [];
  read(harness => { asked.push(harness); return new Set(); });
  assert.deepEqual(asked, [], 'the disk is not searched for a harness that is not judged');
});

test('fewer than half of the recent live sessions with a transcript is missing, since the oldest one without', () => {
  live({ quietMs: 9 * HOUR });
  live({ quietMs: 8 * HOUR });
  live({ quietMs: 7 * HOUR, ranMs: 20 * MINUTE, transcript: false });
  for (let i = 0; i < 3; i++) live({ quietMs: (6 - i) * HOUR, transcript: false });

  assert.deepEqual(of(read(), 'claude'), {
    harness: 'claude', live_source: 'hook', status: 'missing', sessions: 6, with_transcript: 2,
    missing_since_at: iso(NOW - 7 * HOUR - 20 * MINUTE),
  });
});

test('exactly half with a transcript is still ok', () => {
  for (let i = 0; i < 3; i++) live();
  for (let i = 0; i < 3; i++) live({ transcript: false, quietMs: 3 * HOUR });

  const claude = of(read(), 'claude');

  assert.deepEqual([claude.status, claude.sessions, claude.with_transcript], ['ok', 6, 3]);
  assert.equal(claude.missing_since_at, iso(NOW - 3 * HOUR - 30 * MINUTE));
});

test('four sessions are too few to judge, even with no transcript among them', () => {
  for (let i = 0; i < 4; i++) live({ transcript: false });

  assert.deepEqual(of(read(), 'claude'), {
    harness: 'claude', live_source: 'hook', status: 'insufficient_data', sessions: 4, with_transcript: 0,
    missing_since_at: iso(NOW - 2 * HOUR - 30 * MINUTE),
  });
  assert.deepEqual(of(read(), 'codex'), {
    harness: 'codex', live_source: 'otel', status: 'not_judged', sessions: 0, with_transcript: 0, missing_since_at: null,
  });
});

test('a session is considered only once it is quiet, recent, substantial and reported live', () => {
  for (let i = 0; i < 5; i++) live();
  live({ transcript: false, events: 4 });
  live({ transcript: false, quietMs: 59 * MINUTE });
  live({ transcript: false, quietMs: 14 * DAY + HOUR, ranMs: 30 * MINUTE });
  live({ transcript: false, source: 'import' });
  live({ transcript: false, source: 'otel' });

  assert.deepEqual([of(read(), 'claude').sessions, of(read(), 'claude').with_transcript], [5, 5]);

  live({ transcript: false, events: 5, quietMs: 61 * MINUTE });
  assert.deepEqual([of(read(), 'claude').sessions, of(read(), 'claude').with_transcript], [6, 5]);
});

test('only the ten most recent sessions are judged', () => {
  for (let i = 0; i < 12; i++) live({ quietMs: (30 + i) * HOUR });
  for (let i = 0; i < 6; i++) live({ quietMs: (2 + i) * HOUR, transcript: false });

  assert.deepEqual(
    [of(read(), 'claude').status, of(read(), 'claude').sessions, of(read(), 'claude').with_transcript],
    ['missing', 10, 4],
  );

  db.exec('DELETE FROM events; DELETE FROM browsing_sessions;');
  for (let i = 0; i < 12; i++) live({ quietMs: (30 + i) * HOUR, transcript: false });
  for (let i = 0; i < 10; i++) live({ quietMs: (2 + i) * HOUR });

  assert.deepEqual(of(read(), 'claude'), {
    harness: 'claude', live_source: 'hook', status: 'ok', sessions: 10, with_transcript: 10, missing_since_at: null,
  });
});

test('a session whose transcript sync was told to skip is not counted, and older sessions take its place', () => {
  for (let i = 0; i < 12; i++) live({ quietMs: (30 + i) * HOUR });
  const skipped = Array.from({ length: 6 }, (_, i) => live({ quietMs: (2 + i) * HOUR, transcript: false }));
  const asked: string[][] = [];

  const claude = of(read((harness, ids) => {
    if (harness === 'claude') asked.push([...ids].sort());
    return new Set(harness === 'claude' ? skipped : []);
  }), 'claude');

  assert.deepEqual(claude, { harness: 'claude', live_source: 'hook', status: 'ok', sessions: 10, with_transcript: 10, missing_since_at: null });
  assert.deepEqual(asked, [[...skipped].sort()]);
});

test('however many recent sessions sync skips, older ones in the window are still judged', () => {
  for (let i = 0; i < 6; i++) live({ quietMs: 5 * DAY + i * HOUR, transcript: false });
  const skipped = new Set(Array.from({ length: 45 }, (_, i) => live({ quietMs: 2 * HOUR + i * 10 * MINUTE, ranMs: 5 * MINUTE, transcript: false })));

  const claude = of(read(harness => (harness === 'claude' ? skipped : new Set())), 'claude');

  assert.deepEqual([claude.status, claude.sessions, claude.with_transcript], ['missing', 6, 0]);
});

test('nothing is asked about skipped transcripts while every session has one', () => {
  for (let i = 0; i < 6; i++) live();
  let asked = 0;

  read(() => { asked++; return new Set(); });

  assert.equal(asked, 0);
});

test('the sync exclude patterns hide a transcript that is on disk, and only that one', () => {
  const claudeDir = path.join(dir, 'claude');
  const codexHome = path.join(dir, 'codex');
  const [hiddenClaude, keptClaude, hiddenCodex, keptCodex, absent] = ['a1', 'a2', 'b1', 'b2', 'c9'].map(tag => `11111111-2222-4333-8444-0000000000${tag}`);
  const write = (file: string): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"type":"user"}\n');
  };
  write(path.join(claudeDir, 'projects', '-work-private-notes', `${hiddenClaude}.jsonl`));
  write(path.join(claudeDir, 'projects', '-work-open', `${keptClaude}.jsonl`));
  write(path.join(codexHome, 'sessions', '2026', '12', '19', `rollout-2026-12-19T10-00-00-${hiddenCodex}.jsonl`));
  write(path.join(codexHome, 'sessions', '2026', '12', '20', `rollout-2026-12-20T10-00-00-${keptCodex}.jsonl`));
  const roots = { claudeDir, codexHome, antigravityDir: path.join(dir, 'none') };
  const ids = [hiddenClaude, keptClaude, hiddenCodex, keptCodex, absent];

  const hidden = arrival.hiddenBySyncExcludes({ ...roots, excludePatterns: ['-work-private-*', '2026/12/19'] });
  assert.deepEqual([...hidden('claude', ids)], [hiddenClaude]);
  assert.deepEqual([...hidden('codex', ids)], [hiddenCodex]);

  const locked = path.join(claudeDir, 'projects', '-work-private-locked');
  fs.mkdirSync(locked);
  fs.chmodSync(locked, 0o000);
  const warn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
  try {
    assert.deepEqual([...hidden('claude', ids)], ids, 'when the skipped transcripts cannot be listed, no session is judged');
    hidden('claude', ids);
    assert.equal(warnings.length, 1, 'the failure is logged once, not on every read');
    assert.match(warnings[0], /\[drift\].*-work-private-locked/);
  } finally {
    console.warn = warn;
    fs.chmodSync(locked, 0o700);
    fs.rmdirSync(locked);
  }
  assert.deepEqual([...hidden('claude', ids)], [hiddenClaude]);

  const none = arrival.hiddenBySyncExcludes({ ...roots, excludePatterns: [] });
  assert.deepEqual([...none('claude', ids), ...none('codex', ids)], []);
});

test('missing transcripts are a finding, raised even before anything has been tallied', () => {
  for (let i = 0; i < 2; i++) live({ quietMs: (8 + i) * HOUR });
  for (let i = 0; i < 5; i++) live({ quietMs: (2 + i) * HOUR, transcript: false });
  for (let i = 0; i < 6; i++) live({ agentType: 'codex', source: 'otel' });

  const report = store.readHarnessDrift(db, undefined, { nowMs: NOW, hidden: nothingHidden });
  assert.equal(report.collected, false);
  assert.deepEqual(findings.harnessDriftFindings(report), [{
    harness: 'claude', signal: 'transcripts_missing', live_source: 'hook', first_seen_version: null,
    first_seen_at: iso(NOW - 6 * HOUR - 30 * MINUTE), sessions: 7, with_transcript: 2,
  }]);

  const summary = findings.getHarnessDriftSummary(NOW, db);
  assert.deepEqual([summary.collected, summary.total, summary.findings.map(finding => finding.signal)], [false, 1, ['transcripts_missing']]);
});

test('the log line for missing transcripts says what was seen and where to look', () => {
  const finding: FindingsModule.HarnessDriftFinding = {
    harness: 'claude', signal: 'transcripts_missing', live_source: 'hook', first_seen_version: null,
    first_seen_at: '2026-12-20T05:30:00.000Z', sessions: 8, with_transcript: 1,
  };

  const lines = findings.findingLogLines([finding]);

  assert.equal(lines.length, 1);
  assert.match(lines[0], /claude: 1 of the last 8 sessions reported by hook events has a transcript, since 2026-12-20T05:30:00\.000Z/);
  assert.match(lines[0], /where the harness writes its transcripts/);
  assert.match(lines[0], /`amon drift report` lists them/);
  assert.doesNotMatch(lines[0], /record-types|yields\.ts/);
  assert.equal(findings.findingKey(finding), findings.findingKey({ ...finding, sessions: 10, with_transcript: 0, first_seen_at: '2026-12-21T00:00:00.000Z' }));
});
