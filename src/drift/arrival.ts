import path from 'node:path';
import type { Database } from 'better-sqlite3';
import { config } from '../config.js';
import { getHarnessAdapter } from '../harnesses/registry.js';
import type { HarnessDiscoveryOptions, HarnessId } from '../harnesses/types.js';

/** What reports a harness's activity while it runs, apart from its transcript. */
export type LiveSource = 'hook' | 'otel';

export type ArrivalStatus = 'ok' | 'missing' | 'insufficient_data' | 'not_judged';

/** Whether the sessions a harness reported live also left a transcript in the store. */
export interface HarnessArrival {
  harness: HarnessId;
  live_source: LiveSource;
  /**
   * `missing` when fewer than half of the sessions considered have a transcript; `not_judged` for a
   * harness whose live reporting includes sessions it keeps no transcript for.
   */
  status: ArrivalStatus;
  /** The most recent finished live sessions considered, at most ten. */
  sessions: number;
  with_transcript: number;
  /** When the oldest considered session with no transcript began; null when none is missing. */
  missing_since_at: string | null;
}

/** Of these live sessions with no stored transcript, the ones whose transcript sync was told to skip. */
export type HiddenTranscripts = (harness: HarnessId, sessionIds: readonly string[]) => ReadonlySet<string>;

export interface ArrivalOptions {
  nowMs?: number;
  hidden?: HiddenTranscripts;
}

const ARRIVAL_SESSIONS = 10;
const ARRIVAL_MIN_SESSIONS = 5;
const ARRIVAL_MIN_LIVE_EVENTS = 5;
const ARRIVAL_QUIET_MS = 60 * 60_000;
const ARRIVAL_WINDOW_MS = 14 * 24 * 60 * 60_000;

// WHY: Codex reports every conversation over OTEL, including one-shot runs and its own review
// conversations, and keeps no rollout for those. On one host that was 44% of recent sessions while
// every session Codex kept a thread for had its rollout, so a missing transcript says nothing there.
const LIVE_SOURCES: ReadonlyArray<{ harness: HarnessId; source: LiveSource; judged: boolean }> = [
  { harness: 'claude', source: 'hook', judged: true },
  { harness: 'codex', source: 'otel', judged: false },
];

let discoveryFailure = '';

/**
 * Sessions whose transcript exists on disk but matches the sync exclude patterns. When the
 * skipped transcripts cannot be listed, every session asked about is returned, so none is judged.
 */
export function hiddenBySyncExcludes(options: HarnessDiscoveryOptions): HiddenTranscripts {
  return (harness, sessionIds) => {
    const adapter = getHarnessAdapter(harness);
    if (!adapter || !options.excludePatterns?.length || sessionIds.length === 0) return new Set();
    try {
      const synced = new Set(adapter.discoverSessionFiles(options));
      const skipped = adapter.discoverSessionFiles({ ...options, excludePatterns: [] })
        .filter(file => !synced.has(file))
        .map(file => path.basename(file));
      return new Set(sessionIds.filter(id => skipped.some(name => name.includes(id))));
    } catch (err) {
      // WHY: This runs on the health and stats paths, and it reads directories sync was told to skip.
      const failure = err instanceof Error ? err.message : String(err);
      if (failure !== discoveryFailure) {
        discoveryFailure = failure;
        console.warn(`[drift] could not list the transcripts sync skips, so live sessions with no transcript are not judged: ${failure}`);
      }
      return new Set(sessionIds);
    }
  };
}

interface Candidate {
  id: string;
  first_at: string;
  last_at: string;
  has_transcript: number;
}

function sqlTimeToIso(value: string): string {
  return new Date(`${value.replace(' ', 'T')}Z`).toISOString();
}

/** A live session with no transcript in the store. */
export interface MissingTranscriptSession {
  session_id: string;
  began_at: string;
  last_event_at: string;
}

/** One entry per harness that reports live sessions; Antigravity reports none and has no entry. */
export function readArrivals(db: Database, options: ArrivalOptions = {}): HarnessArrival[] {
  return judgeArrivals(db, options).map(entry => entry.arrival);
}

/** The judged sessions of one harness and live source that have no transcript, newest first. */
export function readMissingTranscriptSessions(
  db: Database, harness: HarnessId, liveSource: LiveSource, options: ArrivalOptions = {},
): MissingTranscriptSession[] {
  return judgeArrivals(db, options).find(entry => entry.arrival.harness === harness && entry.arrival.live_source === liveSource)?.missing ?? [];
}

function judgeArrivals(db: Database, options: ArrivalOptions): Array<{ arrival: HarnessArrival; missing: MissingTranscriptSession[] }> {
  const nowMs = options.nowMs ?? Date.now();
  const hidden = options.hidden ?? hiddenBySyncExcludes({ excludePatterns: config.sync.excludePatterns, runtimeConfig: config });
  // WHY: A session's first minutes have no transcript yet, and a session of a few events may never
  // write one, so only sessions that are quiet and did real work are judged. Live events give a
  // session a row of its own, so a row counts only once a transcript import has claimed it.
  const candidates = db.prepare(`
    SELECT session_id AS id, MIN(datetime(created_at)) AS first_at, MAX(datetime(created_at)) AS last_at,
      EXISTS (
        SELECT 1 FROM browsing_sessions
        WHERE browsing_sessions.id = events.session_id AND browsing_sessions.file_path IS NOT NULL
      ) AS has_transcript
    FROM events
    WHERE agent_type = ? AND datetime(created_at) >= datetime(?) AND source = ?
    GROUP BY session_id
    HAVING COUNT(*) >= ? AND last_at <= datetime(?)
    ORDER BY last_at DESC, session_id
  `);
  return LIVE_SOURCES.flatMap(({ harness, source, judged: isJudged }): Array<{ arrival: HarnessArrival; missing: MissingTranscriptSession[] }> => {
    const adapter = getHarnessAdapter(harness);
    if (!adapter) return [];
    const found = candidates.all(
      adapter.eventAgentType, new Date(nowMs - ARRIVAL_WINDOW_MS).toISOString(), source,
      ARRIVAL_MIN_LIVE_EVENTS, new Date(nowMs - ARRIVAL_QUIET_MS).toISOString(),
    ) as Candidate[];
    const without = found.filter(session => !session.has_transcript).map(session => session.id);
    const skipped = isJudged && without.length > 0 ? hidden(harness, without) : new Set<string>();
    const judged = found.filter(session => !skipped.has(session.id)).slice(0, ARRIVAL_SESSIONS);
    const missing = judged.filter(session => !session.has_transcript);
    const withTranscript = judged.length - missing.length;
    return [{ missing: missing.map(session => ({
      session_id: session.id, began_at: sqlTimeToIso(session.first_at), last_event_at: sqlTimeToIso(session.last_at),
    })), arrival: {
      harness,
      live_source: source,
      status: !isJudged ? 'not_judged'
        : judged.length < ARRIVAL_MIN_SESSIONS ? 'insufficient_data' : withTranscript * 2 < judged.length ? 'missing' : 'ok',
      sessions: judged.length,
      with_transcript: withTranscript,
      missing_since_at: missing.length === 0 ? null : sqlTimeToIso(missing.map(session => session.first_at).sort()[0]),
    } }];
  });
}
