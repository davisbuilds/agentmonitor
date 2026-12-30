import type { Database } from 'better-sqlite3';
import type { HarnessId } from '../harnesses/types.js';
import { readMissingTranscriptSessions, type ArrivalOptions, type MissingTranscriptSession } from './arrival.js';
import { ACCEPTED_DROPS, RELEASE_NOTES_READ, type AcceptedDrop } from './dispositions.js';
import {
  harnessDriftFindings, type DiscardedInputFinding, type TranscriptsMissingFinding, type UnknownKindFinding, type YieldDropFinding,
} from './findings.js';
import { countUnjudgedIngestRecords, explainDiscard, type DiscardExplanation, type HarnessDiscards, type IngestCatalogs } from './ingest-outcomes.js';
import { shapeOfRecord, shapeOfStep, type RecordShape } from './record-shape.js';
import { findAntigravityStep, findYieldLines, parseSourceLine, readSourceLines, sourceLineKind } from './source-records.js';
import {
  HARNESS_CATALOGS, hasHarnessObservationTables, readHarnessDrift,
  type HarnessCatalogs, type HarnessDrift, type HarnessDriftReport, type HarnessYield,
} from './store.js';
import { FIELD_KIND_PREFIX, UNATTRIBUTED_VERSION, UNTYPED_KIND } from './tally.js';
import {
  YIELD_HIT_KIND_PREFIX, YIELD_KIND_PREFIX, YIELD_RULES, YIELDS, compareHarnessVersions, fallsShort,
  type AcceptedState, type YieldDefinition,
} from './yields.js';

/** A stored source that bears on a finding. `path` is local and private: check before pasting a report anywhere public. */
export interface TriageSource {
  path: string;
  records: number;
  last_seen_at: string | null;
}

export interface UnknownKindExplanation {
  /** The sources that held the kind most recently, newest first. */
  recent_sources: Array<TriageSource & { versions: string[] }>;
  /** The other kinds the sources that hold it also hold, by how many of those sources hold each. */
  beside: Array<{ kind: string; sources: number }>;
  /** One record of the kind, as key names and value types; null when none could be read. */
  record: RecordShape | null;
  /** Why `record` is null. */
  record_note: string | null;
}

export interface YieldDropExplanation {
  /** Each version from the fall on, oldest first. */
  versions: Array<{ version: string; opportunities: number; hits: number; rate: number }>;
  /** The version to name in an entry that accepts the fall: the first whose own rate fell, where accepting clears the finding. */
  accept_at_version: string | null;
  margin: number;
  /** Sources judged in those versions, and how many fall short: a rate below the baseline by more than the margin. */
  sources: { judged: number; short: number };
  /** What the short sources are compared with: the rest in the same versions, or the versions the baseline came from. */
  compared_with: 'same_versions' | 'baseline_versions' | null;
  /** The kinds whose share of short sources differs most from their share of the compared sources. */
  kinds: Array<{ kind: string; short_share: number; other_share: number }>;
  recent_short_sources: Array<TriageSource & { opportunities: number; hits: number }>;
  /** For a signal read from a record: one record that missed beside one that carried it. Null for a signal counted per source. */
  records: { missed: RecordShape | null; carried: RecordShape | null; note: string | null } | null;
}

export interface TranscriptsMissingExplanation {
  /** The judged sessions with no transcript, newest first. */
  sessions: MissingTranscriptSession[];
}

export type TriagedFinding =
  | (DiscardedInputFinding & { explanation: DiscardExplanation })
  | (UnknownKindFinding & { explanation: UnknownKindExplanation })
  | (YieldDropFinding & { explanation: YieldDropExplanation })
  | (TranscriptsMissingFinding & { explanation: TranscriptsMissingExplanation });

export interface AcceptedDropStatus extends AcceptedDrop {
  /** Null when the entry names a signal this build does not count. */
  label: string | null;
  /** `no_fall` suggests removing the entry, once every host's report says the same. */
  state: AcceptedState;
  at_version: string | null;
  /**
   * The level the entry accepted and the last version it was measured over.
   * A small accepted version is measured together with the versions after it,
   * so check that this is the level meant. Null until a pool holds it.
   */
  rate: number | null;
  through_version: string | null;
  /** False when the accepted level is at or under the signal's margin, so no further fall can be flagged. Null until a pool holds it. */
  can_fall_again: boolean | null;
}

export interface GrownKind {
  kind: string;
  note: string;
  reviewed: string;
  share_before: number;
  share_after: number;
  records_before: number;
  records_after: number;
  sources_after: number;
}

export interface KnownUnusedReview {
  harness: HarnessId;
  known_unused: number;
  /** Entries whose review is more than six months old. Counted, not raised. */
  not_reviewed_in_six_months: number;
  /** Entries whose share of the harness's records has grown since their review. */
  grown: GrownKind[];
}

export interface DriftTriageReport {
  /** False until a server has tallied a transcript: no findings then means not looked, not clean. */
  collected: boolean;
  findings: TriagedFinding[];
  accepted: AcceptedDropStatus[];
  known_unused: KnownUnusedReview[];
  /** What each harness sent over OTEL and event posts and what was dropped from it. */
  discards: HarnessDiscards[];
  /** Records counted in the window by a server running another build's mapping, which are not judged. */
  discards_unjudged: number;
  /** For each harness with a known version, the ones this store has seen whose release notes are unread. */
  new_versions: NewVersions[];
}

export interface NewVersions {
  harness: HarnessId;
  /** The newest version whose release notes were read, or null when none were. */
  read_through: string | null;
  /** The versions seen above it, oldest first. */
  versions: string[];
}

export interface DriftTriageOptions {
  catalogs?: HarnessCatalogs;
  arrival?: ArrivalOptions;
  accepted?: readonly AcceptedDrop[];
  ingest?: IngestCatalogs;
  releaseNotesRead?: Partial<Record<HarnessId, string>>;
  nowMs?: number;
}

// WHY: Set against two hosts' stores under four earlier review dates: this lists at most one kind per harness, and three sources let through kinds that a few long sessions had grown.
const GROWTH_RULE = { factor: 3, minRecordsBefore: 20, minRecordsAfter: 20, minSourcesAfter: 5 };

const LISTED_SOURCES = 5;
const LISTED_KINDS = 10;
const BESIDE_KINDS = 15;
const KIND_SHARE_GAP = 0.25;
const SIX_MONTHS_MS = 183 * 24 * 60 * 60_000;
const isYieldKind = (kind: string) => kind.startsWith(YIELD_KIND_PREFIX) || kind.startsWith(YIELD_HIT_KIND_PREFIX);
const isRecordKind = (kind: string) => !isYieldKind(kind) && !kind.startsWith(FIELD_KIND_PREFIX);
const newestFirst = <T extends { last_seen_at: string | null; path: string }>(a: T, b: T) => (
  (b.last_seen_at ?? '').localeCompare(a.last_seen_at ?? '') || a.path.localeCompare(b.path)
);

function recordOf(
  harness: HarnessId, sourceKey: string, find: (lines: readonly string[]) => number | null, fieldPath?: readonly string[],
): RecordShape | 'gone' | 'unread' | null {
  let read;
  try {
    read = readSourceLines(harness, sourceKey);
  } catch {
    return 'unread';
  }
  if (!read) return 'gone';
  const at = find(read.lines);
  return at === null ? null : { path: read.path, objects: shapeOfRecord(parseSourceLine(read.lines[at]), fieldPath) };
}

function stepOf(dbPath: string, kind: string): RecordShape | 'gone' | null {
  try {
    const step = findAntigravityStep(dbPath, kind);
    return step === 'gone' || step === null ? step : { path: dbPath, objects: shapeOfStep(step) };
  } catch {
    return null;
  }
}

function explainUnknownKind(db: Database, finding: UnknownKindFinding): UnknownKindExplanation {
  const { harness, record_kind: kind } = finding;
  const recent = (db.prepare(`
    SELECT s.source_key AS path, SUM(o.count) AS records, MAX(o.last_at) AS last_seen_at, json_group_array(DISTINCT o.harness_version) AS versions
    FROM harness_observations o JOIN harness_observation_sources s ON s.id = o.source_id
    WHERE o.harness = ? AND o.kind = ?
    GROUP BY o.source_id
    ORDER BY last_seen_at IS NULL, last_seen_at DESC, s.tallied_at DESC, s.source_key
    LIMIT ?
  `).all(harness, kind, LISTED_SOURCES) as Array<{ path: string; records: number; last_seen_at: string | null; versions: string }>).map(row => ({
    ...row,
    versions: (JSON.parse(row.versions) as string[]).filter(version => version !== UNATTRIBUTED_VERSION).sort(compareHarnessVersions),
  }));
  const beside = (db.prepare(`
    SELECT kind, COUNT(DISTINCT source_id) AS sources FROM harness_observations
    WHERE harness = ? AND kind <> ? AND source_id IN (SELECT source_id FROM harness_observations WHERE harness = ? AND kind = ?)
    GROUP BY kind ORDER BY sources DESC, kind
  `).all(harness, kind, harness, kind) as Array<{ kind: string; sources: number }>).filter(row => !isYieldKind(row.kind)).slice(0, BESIDE_KINDS);
  let record: RecordShape | null = null;
  let gone = 0;
  for (const source of recent) {
    const found = harness === 'antigravity' && kind.startsWith('sqlite/')
      ? stepOf(source.path, kind)
      : recordOf(harness, source.path, lines => {
        const at = lines.findIndex(line => sourceLineKind(harness, parseSourceLine(line)) === kind);
        return at === -1 ? null : at;
      });
    if (found === 'gone') gone++;
    else if (found && found !== 'unread') {
      record = found;
      break;
    }
  }
  const record_note = record ? null
    : gone === recent.length ? 'the sources that held it are no longer on disk' : 'no record of the kind could be read from the sources that held it';
  return { recent_sources: recent, beside, record, record_note };
}

interface JudgedSource extends TriageSource {
  opportunities: number;
  hits: number;
  kinds: Set<string>;
}

function judgedSources(db: Database, harness: HarnessId, definition: YieldDefinition, versions: readonly string[]): {
  sources: JudgedSource[]; versions: Map<string, { opportunities: number; hits: number }>;
} {
  const perVersion = new Map<string, { opportunities: number; hits: number }>();
  const sources = new Map<number, JudgedSource>();
  if (versions.length === 0) return { sources: [], versions: perVersion };
  const rows = db.prepare(`
    SELECT o.source_id AS id, s.source_key AS path, o.harness_version AS version, o.kind, SUM(o.count) AS count, MAX(o.last_at) AS last_at
    FROM harness_observations o JOIN harness_observation_sources s ON s.id = o.source_id
    WHERE o.harness = ? AND o.harness_version IN (${versions.map(() => '?').join(', ')})
    GROUP BY o.source_id, o.harness_version, o.kind
  `).all(harness, ...versions) as Array<{ id: number; path: string; version: string; kind: string; count: number; last_at: string | null }>;
  const cells = new Map<string, { id: number; version: string; counts: Map<string, number> }>();
  for (const row of rows) {
    const source = sources.get(row.id) ?? { path: row.path, records: 0, last_seen_at: null, opportunities: 0, hits: 0, kinds: new Set<string>() };
    sources.set(row.id, source);
    if (!isYieldKind(row.kind)) source.kinds.add(row.kind);
    if (isRecordKind(row.kind)) source.records += row.count;
    if (row.last_at !== null && (source.last_seen_at === null || row.last_at > source.last_seen_at)) source.last_seen_at = row.last_at;
    const key = `${row.id}\n${row.version}`;
    const cell = cells.get(key) ?? { id: row.id, version: row.version, counts: new Map<string, number>() };
    cells.set(key, cell);
    cell.counts.set(row.kind, row.count);
  }
  for (const cell of cells.values()) {
    const records = [...cell.counts].reduce((sum, [kind, count]) => (isRecordKind(kind) ? sum + count : sum), 0);
    let opportunities = cell.counts.get(`${YIELD_KIND_PREFIX}${definition.id}`) ?? 0;
    let hits = cell.counts.get(`${YIELD_HIT_KIND_PREFIX}${definition.id}`) ?? 0;
    if (definition.recordKind !== undefined) {
      opportunities = records > 0 ? 1 : 0;
      hits = cell.counts.has(definition.recordKind) ? 1 : 0;
    } else if (definition.basis === 'typed') {
      opportunities = records;
      hits = records - (cell.counts.get(UNTYPED_KIND) ?? 0);
    }
    const source = sources.get(cell.id);
    if (!source) continue;
    source.opportunities += opportunities;
    source.hits += hits;
    const version = perVersion.get(cell.version) ?? { opportunities: 0, hits: 0 };
    perVersion.set(cell.version, { opportunities: version.opportunities + opportunities, hits: version.hits + hits });
  }
  return { sources: [...sources.values()].filter(source => source.opportunities > 0), versions: perVersion };
}

const isRecord = (value: unknown) => typeof value === 'object' && value !== null && !Array.isArray(value);

/** One record the signal missed on, or was read from, among the newest sources of each group in turn; or why none is shown. */
function yieldRecord(
  harness: HarnessId, definition: YieldDefinition, groups: ReadonlyArray<readonly JudgedSource[]>, which: 'missed' | 'carried',
): { record: RecordShape | null; note: string | null } {
  const tried = { gone: 0, unread: 0, without: 0 };
  for (const source of groups.flatMap(sources => [...sources].sort(newestFirst).slice(0, LISTED_SOURCES))) {
    const found = recordOf(harness, source.path, lines => {
      if (definition.basis !== 'typed') return findYieldLines(harness, lines, definition.id)[which];
      const parsed = lines.map(parseSourceLine);
      // WHY: A line cut off mid-write is untyped too, and shows nothing of how the records changed.
      const untyped = parsed.map(line => isRecord(line) && sourceLineKind(harness, line) === null);
      const at = which === 'missed' ? untyped.lastIndexOf(true) : parsed.findIndex(line => sourceLineKind(harness, line) !== null);
      return at === -1 ? null : at;
    }, definition.path);
    if (found === 'gone') tried.gone++;
    else if (found === 'unread') tried.unread++;
    else if (found === null) tried.without++;
    else return { record: found, note: null };
  }
  const total = tried.gone + tried.unread + tried.without;
  const parts = [
    ...(tried.gone ? [`${tried.gone} ${tried.gone === 1 ? 'is' : 'are'} no longer on disk`] : []),
    ...(tried.unread ? [`${tried.unread} could not be read`] : []),
    ...(tried.without ? [`${tried.without} ${tried.without === 1 ? 'holds' : 'hold'} no whole record of the kind now`] : []),
  ];
  const why = total === 0 ? 'there is no source to read one from' : `of the ${total} ${total === 1 ? 'source' : 'sources'} tried, ${parts.join(', ')}`;
  return { record: null, note: `no record that ${which} it is shown: ${why}` };
}

function explainYieldDrop(db: Database, harness: HarnessDrift, finding: YieldDropFinding): YieldDropExplanation {
  const definition = YIELDS.find(entry => entry.harness === finding.harness && entry.id === finding.yield);
  const reported = harness.yields.find(entry => entry.id === finding.yield);
  const rule = YIELD_RULES[definition?.basis ?? 'field'];
  const empty: YieldDropExplanation = {
    versions: [], accept_at_version: null, margin: rule.margin, sources: { judged: 0, short: 0 }, compared_with: null, kinds: [], recent_short_sources: [], records: null,
  };
  const since = finding.first_seen_version;
  if (!definition || !reported || since === null) return empty;
  const seen = harness.versions.flatMap(version => (version.version === null ? [] : [version.version])).sort(compareHarnessVersions);
  const judged = judgedSources(db, finding.harness, definition, seen.filter(version => compareHarnessVersions(version, since) >= 0));
  const isShort = (source: JudgedSource) => fallsShort(source.hits / source.opportunities, finding.baseline_rate, rule);
  const short = judged.sources.filter(isShort).sort(newestFirst);
  let others = judged.sources.filter(source => !isShort(source));
  let compared_with: YieldDropExplanation['compared_with'] = others.length > 0 ? 'same_versions' : null;
  if (others.length === 0) {
    const within = seen.filter(version => reported.baseline_versions.some(pool => (
      compareHarnessVersions(pool.from_version, version) <= 0 && compareHarnessVersions(version, pool.to_version) <= 0
    )));
    others = judgedSources(db, finding.harness, definition, within).sources;
    if (others.length > 0) compared_with = 'baseline_versions';
  }
  const share = (sources: readonly JudgedSource[], kind: string) => (sources.length === 0 ? 0 : sources.filter(source => source.kinds.has(kind)).length / sources.length);
  const kinds = compared_with === null ? [] : [...new Set([...short, ...others].flatMap(source => [...source.kinds]))]
    .map(kind => ({ kind, short_share: share(short, kind), other_share: share(others, kind) }))
    .filter(entry => Math.abs(entry.short_share - entry.other_share) >= KIND_SHARE_GAP)
    .sort((a, b) => Math.abs(b.short_share - b.other_share) - Math.abs(a.short_share - a.other_share) || a.kind.localeCompare(b.kind))
    .slice(0, LISTED_KINDS);
  let records: YieldDropExplanation['records'] = null;
  if (definition.recordKind === undefined && (definition.basis === 'field' || definition.basis === 'typed')) {
    const missed = yieldRecord(finding.harness, definition, [short], 'missed');
    const carried = yieldRecord(finding.harness, definition, [others, short], 'carried');
    const notes = [missed.note, carried.note].filter(note => note !== null);
    records = { missed: missed.record, carried: carried.record, note: notes.length ? notes.join('; ') : null };
  }
  return {
    versions: [...judged.versions].filter(([, counts]) => counts.opportunities > 0).sort(([a], [b]) => compareHarnessVersions(a, b))
      .map(([version, counts]) => ({ version, ...counts, rate: counts.hits / counts.opportunities })),
    accept_at_version: reported.accept_at_version,
    margin: rule.margin,
    sources: { judged: judged.sources.length, short: short.length },
    compared_with,
    kinds,
    recent_short_sources: short.slice(0, LISTED_SOURCES).map(source => ({
      path: source.path, records: source.records, last_seen_at: source.last_seen_at, opportunities: source.opportunities, hits: source.hits,
    })),
    records,
  };
}

function acceptedStatus(report: HarnessDriftReport, entry: AcceptedDrop): AcceptedDropStatus {
  const definition = YIELDS.find(candidate => candidate.harness === entry.harness && candidate.id === entry.yield);
  const reported: HarnessYield | undefined = report.harnesses.find(harness => harness.harness === entry.harness)?.yields.find(candidate => candidate.id === entry.yield);
  const outcome = reported?.accepted.find(candidate => candidate.version === entry.since_version);
  const rate = outcome?.rate ?? null;
  return {
    ...entry,
    label: definition?.label ?? null,
    state: outcome?.state ?? 'not_judged',
    at_version: outcome?.at_version ?? null,
    rate,
    through_version: outcome?.through_version ?? null,
    can_fall_again: rate !== null && definition ? rate > YIELD_RULES[definition.basis].margin : null,
  };
}

function reviewKnownUnused(db: Database, harness: HarnessId, catalogs: HarnessCatalogs, nowMs: number): KnownUnusedReview {
  const catalog = catalogs[harness];
  const entries = Object.entries(catalog.knownUnused).filter(([kind]) => !kind.startsWith(FIELD_KIND_PREFIX))
    .map(([kind, note]) => ({ kind, note, reviewed: catalog.reviewedKinds?.[kind] ?? catalog.reviewed }));
  // WHY: A session that runs across a review date would otherwise have the kinds it first shows
  // after the date counted as new growth against its own earlier records.
  const rows = (db.prepare(`
    SELECT kind, source_id AS source, SUM(count) AS count,
      MIN(MIN(first_at)) OVER (PARTITION BY source_id, harness_version) AS at
    FROM harness_observations WHERE harness = ? AND first_at IS NOT NULL
    GROUP BY source_id, harness_version, kind
  `).all(harness) as Array<{ kind: string; source: number; count: number; at: string }>).filter(row => isRecordKind(row.kind));
  const grown = entries.flatMap(({ kind, note, reviewed }): GrownKind[] => {
    const cutoff = `${reviewed}T23:59:59.999Z`;
    const own = rows.filter(row => row.kind === kind);
    if (own.length === 0) return [];
    const first = own.reduce((earliest, row) => (row.at < earliest ? row.at : earliest), own[0].at);
    const sum = (list: typeof rows) => list.reduce((total, row) => total + row.count, 0);
    const before = (row: (typeof rows)[number]) => row.at >= first && row.at <= cutoff;
    const after = (row: (typeof rows)[number]) => row.at > cutoff;
    const records_before = sum(own.filter(before));
    const records_after = sum(own.filter(after));
    const sources_after = new Set(own.filter(after).map(row => row.source)).size;
    if (records_before < GROWTH_RULE.minRecordsBefore || records_after < GROWTH_RULE.minRecordsAfter || sources_after < GROWTH_RULE.minSourcesAfter) return [];
    const share_before = records_before / sum(rows.filter(before));
    const share_after = records_after / sum(rows.filter(after));
    return share_after >= GROWTH_RULE.factor * share_before
      ? [{ kind, note, reviewed, share_before, share_after, records_before, records_after, sources_after }]
      : [];
  });
  return {
    harness,
    known_unused: entries.length,
    not_reviewed_in_six_months: entries.filter(entry => nowMs - Date.parse(`${entry.reviewed}T00:00:00Z`) > SIX_MONTHS_MS).length,
    grown: grown.sort((a, b) => b.share_after / b.share_before - a.share_after / a.share_before || a.kind.localeCompare(b.kind)),
  };
}

/** The versions of a harness that quota readings name: the ones installed, whether or not a session used them. */
function quotaReadingVersions(db: Database, provider: HarnessId): string[] {
  const present = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'provider_quota_bucket_history'").get();
  if (!present) return [];
  return db.prepare('SELECT DISTINCT source_version FROM provider_quota_bucket_history WHERE provider = ? AND source_version IS NOT NULL')
    .pluck().all(provider) as string[];
}

/** Every open finding with what explains it, the accepted falls, and the known-unused kinds that grew. Reads only. */
export function readDriftTriage(db: Database, options: DriftTriageOptions = {}): DriftTriageReport {
  const catalogs = options.catalogs ?? HARNESS_CATALOGS;
  const accepted = options.accepted ?? ACCEPTED_DROPS;
  const nowMs = options.nowMs ?? Date.now();
  const arrival = { nowMs, ...options.arrival };
  const report = readHarnessDrift(db, catalogs, arrival, accepted, options.ingest);
  const findings = harnessDriftFindings(report).map((finding): TriagedFinding => {
    if (finding.signal === 'transcripts_missing') {
      return { ...finding, explanation: { sessions: readMissingTranscriptSessions(db, finding.harness, finding.live_source, arrival) } };
    }
    if (finding.signal === 'discarded_input') {
      return { ...finding, explanation: explainDiscard(db, finding.harness, finding.channel, finding.name, finding.outcome, nowMs) };
    }
    if (finding.signal === 'unknown_record_kind') return { ...finding, explanation: explainUnknownKind(db, finding) };
    const harness = report.harnesses.find(entry => entry.harness === finding.harness);
    if (!harness) throw new Error(`No tallied sources for ${finding.harness}`);
    return { ...finding, explanation: explainYieldDrop(db, harness, finding) };
  });
  return {
    collected: report.collected,
    findings,
    accepted: accepted.map(entry => acceptedStatus(report, entry)),
    known_unused: hasHarnessObservationTables(db) ? report.harnesses.map(harness => reviewKnownUnused(db, harness.harness, catalogs, nowMs)) : [],
    discards: report.discards,
    discards_unjudged: countUnjudgedIngestRecords(db, nowMs),
    new_versions: (Object.keys(catalogs) as HarnessId[]).flatMap((harness): NewVersions[] => {
      const read = (options.releaseNotesRead ?? RELEASE_NOTES_READ)[harness] ?? null;
      const tallied = report.harnesses.find(entry => entry.harness === harness)?.versions ?? [];
      const seen = harness === 'antigravity'
        ? quotaReadingVersions(db, harness)
        : tallied.flatMap(entry => (entry.version === null ? [] : [entry.version]));
      if (seen.length === 0) return [];
      const versions = seen.filter(version => read === null || compareHarnessVersions(version, read) > 0).sort(compareHarnessVersions);
      return [{ harness, read_through: read, versions }];
    }),
  };
}
