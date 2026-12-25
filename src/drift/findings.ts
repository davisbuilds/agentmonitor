import type { Database } from 'better-sqlite3';
import { getDb } from '../db/connection.js';
import type { HarnessId } from '../harnesses/types.js';
import { harnessObservationStamp, readHarnessDrift, type HarnessDriftReport } from './store.js';

interface FindingBase {
  harness: HarnessId;
  /** Null when no line in the transcripts that hold it names a version. */
  first_seen_version: string | null;
  first_seen_at: string | null;
}

/** A record kind no parser knows: the parsers skip it. */
export interface UnknownKindFinding extends FindingBase {
  signal: 'unknown_record_kind';
  record_kind: string;
  records: number;
  sources: number;
}

/** Records the parsers read have stopped carrying something they take, since `first_seen_version`. */
export interface YieldDropFinding extends FindingBase {
  signal: 'yield_drop';
  yield: string;
  label: string;
  /** The share in the most recent versions, and the share before the drop. */
  rate: number;
  baseline_rate: number;
  opportunities: number;
}

/** One thing an upstream harness change did that the operator should look at. */
export type HarnessDriftFinding = UnknownKindFinding | YieldDropFinding;

export interface HarnessDriftSummary {
  /** False until the server has tallied a transcript: no findings then means not looked, not clean. */
  collected: boolean;
  /** Every open finding, including those `findings` leaves out. */
  total: number;
  /** The most recently first-seen findings, at most `MAX_LISTED_FINDINGS`. */
  findings: HarnessDriftFinding[];
}

/** What makes a finding the same finding from one reading to the next, whatever its counts are now. */
export function findingKey(finding: HarnessDriftFinding): string {
  return [
    finding.harness, finding.signal, finding.signal === 'yield_drop' ? finding.yield : finding.record_kind, finding.first_seen_version ?? '',
  ].join(' ');
}

/** The findings as log lines: one for each kind of finding present, each with what to do about it. */
export function findingLogLines(findings: readonly HarnessDriftFinding[]): string[] {
  const kinds = findings.flatMap(finding => (finding.signal === 'unknown_record_kind' ? [`${finding.harness} ${finding.record_kind}`] : []));
  const shares = findings.flatMap(finding => (finding.signal === 'yield_drop'
    ? [`${finding.harness} ${finding.label} (${percent(finding.rate)}, was ${percent(finding.baseline_rate)}, since ${finding.first_seen_version ?? 'an unnamed version'})`]
    : []));
  return [
    ...(kinds.length ? [`transcripts hold record kinds no parser knows: ${kinds.join(', ')}. Check what each holds, then list it in src/parser/record-types.ts as read or known unused.`] : []),
    ...(shares.length ? [`fewer records carry what the parsers take: ${shares.join(', ')}. Compare a transcript from that version with the parser that reads the record, then fix the parser and its check in src/drift/yields.ts.`] : []),
  ];
}

function percent(share: number): string {
  return `${Math.round(share * 100)}%`;
}

export const MAX_LISTED_FINDINGS = 20;
const SUMMARY_CACHE_MS = 60_000;

/** The open findings in a report, most recently first seen first. */
export function harnessDriftFindings(report: HarnessDriftReport): HarnessDriftFinding[] {
  const findings = report.harnesses.flatMap((harness): HarnessDriftFinding[] => [
    ...harness.record_kinds
      .filter(kind => kind.class === 'unknown' && !kind.field)
      .map((kind): UnknownKindFinding => ({
        harness: harness.harness,
        signal: 'unknown_record_kind',
        record_kind: kind.kind,
        first_seen_version: kind.first_seen_version,
        first_seen_at: kind.first_seen_at,
        records: kind.records,
        sources: kind.sources,
      })),
    ...harness.yields.flatMap((entry): YieldDropFinding[] => (entry.status !== 'dropped' || entry.rate === null || entry.baseline_rate === null ? [] : [{
      harness: harness.harness,
      signal: 'yield_drop',
      yield: entry.id,
      label: entry.label,
      first_seen_version: entry.dropped_since_version,
      first_seen_at: entry.dropped_since_at,
      rate: entry.rate,
      baseline_rate: entry.baseline_rate,
      opportunities: entry.opportunities,
    }])),
  ]);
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
