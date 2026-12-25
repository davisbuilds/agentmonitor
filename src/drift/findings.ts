import type { Database } from 'better-sqlite3';
import { getDb } from '../db/connection.js';
import type { HarnessId } from '../harnesses/types.js';
import { harnessObservationStamp, readHarnessDrift, type HarnessDriftReport } from './store.js';

/** One thing an upstream harness change did that the operator should look at. */
export interface HarnessDriftFinding {
  harness: HarnessId;
  signal: 'unknown_record_kind';
  record_kind: string;
  /** Null when no line in the transcripts that hold the kind names a version. */
  first_seen_version: string | null;
  first_seen_at: string | null;
  records: number;
  sources: number;
}

export interface HarnessDriftSummary {
  /** False until the server has tallied a transcript: no findings then means not looked, not clean. */
  collected: boolean;
  /** Every open finding, including those `findings` leaves out. */
  total: number;
  /** The most recently first-seen findings, at most `MAX_LISTED_FINDINGS`. */
  findings: HarnessDriftFinding[];
}

export const MAX_LISTED_FINDINGS = 20;
const SUMMARY_CACHE_MS = 60_000;

/** The open findings in a report, most recently first seen first. */
export function harnessDriftFindings(report: HarnessDriftReport): HarnessDriftFinding[] {
  const findings = report.harnesses.flatMap(harness => harness.record_kinds
    .filter(kind => kind.class === 'unknown' && !kind.field)
    .map((kind): HarnessDriftFinding => ({
      harness: harness.harness,
      signal: 'unknown_record_kind',
      record_kind: kind.kind,
      first_seen_version: kind.first_seen_version,
      first_seen_at: kind.first_seen_at,
      records: kind.records,
      sources: kind.sources,
    })));
  return findings.sort((a, b) => (b.first_seen_at ?? '').localeCompare(a.first_seen_at ?? ''));
}

let cache: { at: number; db: Database; stamp: string | null; summary: HarnessDriftSummary } | null = null;

/**
 * The summary the header notice, `/api/health` and `amon doctor` share. It is
 * re-read after a tally is stored, and otherwise at most once a minute: the
 * stats snapshot asks for it every few seconds.
 */
export function getHarnessDriftSummary(nowMs = Date.now(), db: Database = getDb()): HarnessDriftSummary {
  const stamp = harnessObservationStamp(db);
  if (!cache || cache.db !== db || cache.stamp !== stamp || nowMs - cache.at >= SUMMARY_CACHE_MS) {
    const report = readHarnessDrift(db);
    const findings = harnessDriftFindings(report);
    cache = {
      at: nowMs, db, stamp,
      summary: { collected: report.collected, total: findings.length, findings: findings.slice(0, MAX_LISTED_FINDINGS) },
    };
  }
  return cache.summary;
}
