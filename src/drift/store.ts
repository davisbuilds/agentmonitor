import type { Database } from 'better-sqlite3';
import type { HarnessId } from '../harnesses/types.js';
import { readArrivals, type ArrivalOptions, type HarnessArrival } from './arrival.js';
import { ACCEPTED_DROPS, type AcceptedDrop } from './dispositions.js';
import { readIngestDiscards, type HarnessDiscards, type IngestCatalogs } from './ingest-outcomes.js';
import { KNOWN_UNUSED_INGEST } from '../otel/known-unused.js';
import {
  ANTIGRAVITY_RECORD_TYPES, CLAUDE_RECORD_TYPES, CODEX_RECORD_TYPES, type RecordTypeCatalog,
} from '../parser/record-types.js';
import {
  FIELD_KIND_PREFIX, FIELD_OVERFLOW_KIND, OVERFLOW_KIND, UNATTRIBUTED_VERSION, UNTYPED_KIND, type ObservationRow,
} from './tally.js';
import {
  YIELD_HIT_KIND_PREFIX, YIELD_KIND_PREFIX, YIELD_RULES, YIELDS, compareHarnessVersions, evaluateYield,
  type AcceptedOutcome, type YieldBasis, type YieldDefinition, type YieldPoint, type YieldPool, type YieldStatus,
} from './yields.js';

export interface SourceState {
  harness: HarnessId;
  fingerprint: string;
  tallyVersion: number;
  talliedAt: string;
}

export interface SourceStamp {
  key: string;
  harness: HarnessId;
  fingerprint: string;
  tallyVersion: number;
  talliedAt: string;
}

export type HarnessCatalogs = Record<HarnessId, RecordTypeCatalog>;

/** The record catalogs a report classifies against unless given others. */
export const HARNESS_CATALOGS: HarnessCatalogs = {
  claude: CLAUDE_RECORD_TYPES,
  codex: CODEX_RECORD_TYPES,
  antigravity: ANTIGRAVITY_RECORD_TYPES,
};
const HARNESS_ORDER: readonly HarnessId[] = ['claude', 'codex', 'antigravity'];

/** False on a store no server with this build has opened for writing yet. */
export function hasHarnessObservationTables(db: Database): boolean {
  return db.prepare(`
    SELECT COUNT(*) FROM sqlite_master
    WHERE type = 'table' AND name IN ('harness_observation_sources', 'harness_observations')
  `).pluck().get() === 2;
}

export function loadSourceStates(db: Database): Map<string, SourceState> {
  const rows = db.prepare('SELECT source_key, harness, fingerprint, tally_version, tallied_at FROM harness_observation_sources').all() as Array<{
    source_key: string; harness: HarnessId; fingerprint: string; tally_version: number; tallied_at: string;
  }>;
  return new Map(rows.map(row => [row.source_key, {
    harness: row.harness, fingerprint: row.fingerprint, tallyVersion: row.tally_version, talliedAt: row.tallied_at,
  }]));
}

/** Drop stored sources and their counts. For a source that was never a transcript, not one whose transcript is gone. */
export function forgetSources(db: Database, keys: readonly string[]): void {
  if (keys.length === 0) return;
  db.transaction(() => {
    const observations = db.prepare('DELETE FROM harness_observations WHERE source_id = (SELECT id FROM harness_observation_sources WHERE source_key = ?)');
    const source = db.prepare('DELETE FROM harness_observation_sources WHERE source_key = ?');
    for (const key of keys) {
      observations.run(key);
      source.run(key);
    }
  }).immediate();
}

function stampSource(db: Database, source: SourceStamp): number {
  return db.prepare(`
    INSERT INTO harness_observation_sources (source_key, harness, fingerprint, tally_version, tallied_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(source_key) DO UPDATE SET
      harness = excluded.harness, fingerprint = excluded.fingerprint,
      tally_version = excluded.tally_version, tallied_at = excluded.tallied_at
    RETURNING id
  `).pluck().get(source.key, source.harness, source.fingerprint, source.tallyVersion, source.talliedAt) as number;
}

/** Changes whenever a tally is stored, so a reader can tell its copy of a report is out of date. Null without the tables. */
export function harnessObservationStamp(db: Database): string | null {
  if (!hasHarnessObservationTables(db)) return null;
  return db.prepare("SELECT COUNT(*) || ':' || COALESCE(MAX(tallied_at), '') FROM harness_observation_sources").pluck().get() as string;
}

/**
 * Store one source's tally in place of what was stored for it. A tally with no
 * rows keeps the stored counts and only records that this state of the source
 * was read, so a transcript that was emptied does not erase its history.
 */
export function replaceSourceObservations(db: Database, source: SourceStamp, rows: readonly ObservationRow[]): void {
  db.transaction(() => {
    const sourceId = stampSource(db, source);
    if (rows.length === 0) return;
    db.prepare('DELETE FROM harness_observations WHERE source_id = ?').run(sourceId);
    const insert = db.prepare(`
      INSERT INTO harness_observations (source_id, harness, harness_version, kind, count, first_at, last_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    for (const row of rows) {
      insert.run(sourceId, source.harness, row.harnessVersion, row.kind, row.count, row.firstAt, row.lastAt);
    }
  }).immediate();
}

export type RecordKindClass = 'read' | 'known_unused' | 'unknown' | 'untyped' | 'overflow';

export interface HarnessVersionSeen {
  /** Null for records no line in their source attributes to a version. */
  version: string | null;
  first_seen_at: string | null;
  last_seen_at: string | null;
  sources: number;
  records: number;
}

export interface HarnessRecordKind {
  kind: string;
  class: RecordKindClass;
  /** What reads the kind, or why nothing does; null for an unknown kind. */
  note: string | null;
  /** A top-level key tallied beside its record: never a finding, and not counted in `records` totals. */
  field: boolean;
  records: number;
  sources: number;
  first_seen_at: string | null;
  first_seen_version: string | null;
  last_seen_at: string | null;
}

/** How much of what the parsers take from a harness's records is still arriving, by version. */
export interface HarnessYield {
  id: string;
  label: string;
  basis: YieldBasis;
  status: YieldStatus;
  /** The most recent pool's rate, opportunities and baseline; null or zero when no pool is full. */
  rate: number | null;
  baseline_rate: number | null;
  opportunities: number;
  dropped_since_version: string | null;
  dropped_since_at: string | null;
  /** What each entry for this signal in `src/drift/dispositions.ts` came to on this store. */
  accepted: AcceptedOutcome[];
  /** The version ranges the open fall is compared with, oldest first; empty when nothing is flagged. */
  baseline_versions: Array<{ from_version: string; to_version: string }>;
  /** The version to name in `src/drift/dispositions.ts` to accept the open fall; null when nothing is flagged. */
  accept_at_version: string | null;
  /** Opportunities in the newest versions that do not yet fill a pool. */
  pending_opportunities: number;
  /** The most recent pools, oldest first. */
  pools: YieldPool[];
}

export interface HarnessDrift {
  harness: HarnessId;
  sources: number;
  last_tallied_at: string | null;
  versions: HarnessVersionSeen[];
  record_kinds: HarnessRecordKind[];
  /** Field kinds and yield counts are left out of `record_kinds`; yields are judged here. */
  yields: HarnessYield[];
  /** Record kinds no catalog entry classifies; field kinds are left out. */
  unknown_kinds: string[];
}

export interface HarnessDriftReport {
  /** False until a server has tallied at least one source; the lists are then empty, not zero. */
  collected: boolean;
  harnesses: HarnessDrift[];
  /** Read from live activity, not from the tally, so it is filled whether or not `collected` is true. */
  arrivals: HarnessArrival[];
  /** What each harness sent over OTEL and event posts in the last days and what was dropped from it. Counted as it arrives, so it is filled whether or not `collected` is true. */
  discards: HarnessDiscards[];
}

function classify(catalog: RecordTypeCatalog, kind: string): { class: RecordKindClass; note: string | null } {
  if (kind === UNTYPED_KIND) return { class: 'untyped', note: null };
  if (kind === OVERFLOW_KIND || kind === FIELD_OVERFLOW_KIND) return { class: 'overflow', note: null };
  if (Object.hasOwn(catalog.read, kind)) return { class: 'read', note: catalog.read[kind] };
  if (Object.hasOwn(catalog.knownUnused, kind)) return { class: 'known_unused', note: catalog.knownUnused[kind] };
  return { class: 'unknown', note: null };
}

const versionOrNull = (version: string | null) => (version === null || version === UNATTRIBUTED_VERSION ? null : version);

/** The report lists a yield's most recent pools; older ones only add size. */
const REPORTED_POOLS = 12;
const YIELD_PREFIXES = [YIELD_KIND_PREFIX, YIELD_HIT_KIND_PREFIX];
const NOT_RECORD_PREFIXES = [FIELD_KIND_PREFIX, ...YIELD_PREFIXES];
const notPrefixed = (prefixes: readonly string[]) => prefixes.map(() => 'substr(kind, 1, ?) <> ?').join(' AND ');
const prefixArgs = (prefixes: readonly string[]) => prefixes.flatMap(prefix => [prefix.length, prefix]);

type VersionRow = HarnessVersionSeen & { harness: HarnessId; version: string };
type KindCount = { records: number; sources: number } | undefined;

function judgeYield(
  definition: YieldDefinition,
  versions: readonly VersionRow[],
  countOf: (version: string, kind: string) => KindCount,
  accepted: readonly string[],
): HarnessYield {
  const pointAt = (version: VersionRow): YieldPoint => {
    if (definition.recordKind !== undefined) {
      return { version: version.version, opportunities: version.sources, hits: countOf(version.version, definition.recordKind)?.sources ?? 0 };
    }
    if (definition.basis === 'typed') {
      return { version: version.version, opportunities: version.records, hits: version.records - (countOf(version.version, UNTYPED_KIND)?.records ?? 0) };
    }
    return {
      version: version.version,
      opportunities: countOf(version.version, `${YIELD_KIND_PREFIX}${definition.id}`)?.records ?? 0,
      hits: countOf(version.version, `${YIELD_HIT_KIND_PREFIX}${definition.id}`)?.records ?? 0,
    };
  };
  const base = { id: definition.id, label: definition.label, basis: definition.basis };
  const versioned = versions.filter(row => row.version !== UNATTRIBUTED_VERSION).sort((a, b) => compareHarnessVersions(a.version, b.version));
  const evaluation = evaluateYield(versioned.map(pointAt), YIELD_RULES[definition.basis], accepted);
  const unattributed = versions.find(row => row.version === UNATTRIBUTED_VERSION);
  if (evaluation.pools.length === 0 && evaluation.pending_opportunities === 0 && unattributed) {
    const point = pointAt(unattributed);
    return {
      ...base, status: point.opportunities > 0 ? 'unversioned' : 'insufficient_data',
      rate: point.opportunities > 0 ? point.hits / point.opportunities : null, baseline_rate: null, opportunities: point.opportunities,
      dropped_since_version: null, dropped_since_at: null, accepted: evaluation.accepted, baseline_versions: [], accept_at_version: null,
      pending_opportunities: 0, pools: [],
    };
  }
  const latest = evaluation.pools.at(-1);
  return {
    ...base,
    status: evaluation.status,
    rate: latest?.rate ?? null,
    baseline_rate: latest?.baseline_rate ?? null,
    opportunities: latest?.opportunities ?? 0,
    dropped_since_version: evaluation.dropped_since_version,
    dropped_since_at: versioned.find(row => row.version === evaluation.dropped_since_version)?.first_seen_at ?? null,
    accepted: evaluation.accepted,
    baseline_versions: evaluation.baseline_versions,
    accept_at_version: evaluation.accept_at_version,
    pending_opportunities: evaluation.pending_opportunities,
    pools: evaluation.pools.slice(-REPORTED_POOLS),
  };
}

/** What the stored observations say about each harness, classified against the current catalogs. */
export function readHarnessDrift(
  db: Database,
  catalogs: HarnessCatalogs = HARNESS_CATALOGS,
  arrival: ArrivalOptions = {},
  accepted: readonly AcceptedDrop[] = ACCEPTED_DROPS,
  ingest: IngestCatalogs = KNOWN_UNUSED_INGEST,
): HarnessDriftReport {
  const discards = readIngestDiscards(db, ingest, arrival.nowMs);
  if (!hasHarnessObservationTables(db)) return { collected: false, harnesses: [], arrivals: [], discards };
  const arrivals = readArrivals(db, arrival);
  const sources = db.prepare(`
    SELECT harness, COUNT(*) AS sources, MAX(tallied_at) AS last_tallied_at
    FROM harness_observation_sources GROUP BY harness
  `).all() as Array<{ harness: HarnessId; sources: number; last_tallied_at: string | null }>;
  if (sources.length === 0) return { collected: false, harnesses: [], arrivals, discards };

  const versions = db.prepare(`
    SELECT harness, harness_version AS version, MIN(first_at) AS first_seen_at, MAX(last_at) AS last_seen_at,
      COUNT(DISTINCT source_id) AS sources, SUM(count) AS records
    FROM harness_observations
    WHERE ${notPrefixed(NOT_RECORD_PREFIXES)}
    GROUP BY harness, harness_version
    ORDER BY first_seen_at IS NULL, first_seen_at, harness_version
  `).all(...prefixArgs(NOT_RECORD_PREFIXES)) as VersionRow[];
  const totals = db.prepare(`
    SELECT harness, kind, SUM(count) AS records, COUNT(DISTINCT source_id) AS sources, MAX(last_at) AS last_seen_at
    FROM harness_observations WHERE ${notPrefixed(YIELD_PREFIXES)} GROUP BY harness, kind ORDER BY kind
  `).all(...prefixArgs(YIELD_PREFIXES)) as Array<{ harness: HarnessId; kind: string; records: number; sources: number; last_seen_at: string | null }>;
  // WHY: Codex copies history into a new rollout under the newer version, so two versions can first
  // show a kind at the same instant. The older one wrote it.
  const firstSeen = new Map<string, { first_seen_at: string; version: string }>();
  for (const row of db.prepare(`
    SELECT harness, kind, harness_version AS version, MIN(first_at) AS first_seen_at
    FROM harness_observations WHERE first_at IS NOT NULL GROUP BY harness, kind, harness_version
  `).all() as Array<{ harness: HarnessId; kind: string; first_seen_at: string; version: string }>) {
    const key = `${row.harness}\n${row.kind}`;
    const held = firstSeen.get(key);
    const earlier = !held || row.first_seen_at < held.first_seen_at
      || (row.first_seen_at === held.first_seen_at && row.version !== UNATTRIBUTED_VERSION
        && (held.version === UNATTRIBUTED_VERSION || compareHarnessVersions(row.version, held.version) < 0));
    if (earlier) firstSeen.set(key, row);
  }
  const presenceKinds = [...new Set(YIELDS.flatMap(entry => (entry.recordKind === undefined ? [] : [entry.recordKind]))), UNTYPED_KIND];
  const yieldCounts = new Map((db.prepare(`
    SELECT harness, harness_version AS version, kind, SUM(count) AS records, COUNT(DISTINCT source_id) AS sources
    FROM harness_observations
    WHERE substr(kind, 1, ?) = ? OR substr(kind, 1, ?) = ? OR kind IN (${presenceKinds.map(() => '?').join(', ')})
    GROUP BY harness, harness_version, kind
  `).all(...prefixArgs(YIELD_PREFIXES), ...presenceKinds) as Array<{ harness: HarnessId; version: string; kind: string; records: number; sources: number }>)
    .map(row => [`${row.harness}\n${row.version}\n${row.kind}`, row]));

  const harnesses = HARNESS_ORDER.flatMap((harness): HarnessDrift[] => {
    const source = sources.find(row => row.harness === harness);
    if (!source) return [];
    const record_kinds = totals.filter(row => row.harness === harness).map((row): HarnessRecordKind => {
      const first = firstSeen.get(`${harness}\n${row.kind}`);
      return {
        kind: row.kind,
        ...classify(catalogs[harness], row.kind),
        field: row.kind.startsWith(FIELD_KIND_PREFIX),
        records: row.records,
        sources: row.sources,
        first_seen_at: first?.first_seen_at ?? null,
        first_seen_version: versionOrNull(first?.version ?? null),
        last_seen_at: row.last_seen_at,
      };
    });
    return [{
      harness,
      sources: source.sources,
      last_tallied_at: source.last_tallied_at,
      versions: versions.filter(row => row.harness === harness).map(row => ({
        version: versionOrNull(row.version),
        first_seen_at: row.first_seen_at,
        last_seen_at: row.last_seen_at,
        sources: row.sources,
        records: row.records,
      })),
      record_kinds,
      yields: YIELDS.filter(entry => entry.harness === harness).map(entry => judgeYield(
        entry, versions.filter(row => row.harness === harness), (version, kind) => yieldCounts.get(`${harness}\n${version}\n${kind}`),
        accepted.filter(drop => drop.harness === harness && drop.yield === entry.id).map(drop => drop.since_version),
      )),
      unknown_kinds: record_kinds.filter(kind => kind.class === 'unknown' && !kind.field).map(kind => kind.kind),
    }];
  });
  return { collected: true, harnesses, arrivals, discards };
}
