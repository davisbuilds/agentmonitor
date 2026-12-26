import type { Database } from 'better-sqlite3';
import { getDb } from '../db/connection.js';
import type { HarnessId } from '../harnesses/types.js';
import { INGEST_MAPPING_REVISION } from './ingest-revision.js';
import { compareHarnessVersions } from './yields.js';

export type IngestChannel = 'otel_log' | 'otel_metric' | 'event_post';
export type IngestOutcome = 'mapped' | 'skipped' | 'unmapped' | 'no_session' | 'untyped' | 'refused';
/** A harness a record names, or `other` for a sender no harness here matches. */
export type IngestHarness = HarnessId | 'other';

/** The name of every record skipped on purpose: they are one total. */
const SKIPPED_NAME = '';
/** A log record that carries no event name. */
const UNNAMED = '(unnamed)';
/** A name that cannot be stored, or one past a day's limit of names. */
const OTHER_NAME = '(other)';
/** A request refused whole because it was protobuf, which is not read. */
export const PROTOBUF_NAME = '(protobuf)';
/** A request or post the route could read nothing from: not JSON, or JSON without what the route reads. */
export const UNREADABLE_NAME = '(unreadable)';
/** A request refused whole because its body was over the route's size limit. */
export const TOO_LARGE_NAME = '(too_large)';
/** A record that names no version, or one past a day's limit of versions. */
const NO_VERSION = '';

const NAME_PATTERN = /^[A-Za-z0-9_.:-]{1,96}$/;
const VERSION_PATTERN = /^[A-Za-z0-9_.+-]{1,40}$/;
const RESERVED_NAMES = new Set([SKIPPED_NAME, UNNAMED, OTHER_NAME, PROTOBUF_NAME, UNREADABLE_NAME, TOO_LARGE_NAME]);
const MAX_NAMES_PER_DAY = 512;
const MAX_PENDING_ROWS = 4096;
const FLUSH_INTERVAL_MS = 15_000;
const WARN_INTERVAL_MS = 60_000;
const MAX_VERSIONS_PER_DAY = 16;
const RETAINED_DAYS = 90;
const DAY_MS = 24 * 60 * 60_000;

/**
 * What the discard rule reads over `windowDays`. A refused name is a finding at
 * `minRecords` while it was last refused within `refusedWithinDays`, since a
 * working sender is never refused and a fixed one stops; any other at
 * `minRecords` and `minShare` of what its harness sent on the channel, leaving
 * out what is skipped on purpose.
 */
const DISCARD_RULE = { windowDays: 14, minRecords: 50, minShare: 0.05, refusedWithinDays: 2 };
const LISTED_DISCARDS = 50;
const HISTOGRAM_FORM = ':histogram';
const DISCARDED: readonly IngestOutcome[] = ['unmapped', 'no_session', 'untyped', 'refused'];

export interface IngestOutcomeEntry {
  /** The agent type or service the record names, as received. */
  agentType: string | undefined;
  version?: string | undefined;
  channel: IngestChannel;
  /** Ignored for `skipped`, which has no name. */
  name?: string | undefined;
  /** What OTLP's own event name field holds. Counted in place of a missing `name` when it reads as a name. */
  nameField?: string | undefined;
  /** The instrumentation scope of an OTEL log record. A record with no name is counted under it. */
  scope?: string | undefined;
  outcome: IngestOutcome;
  count?: number;
}

export interface IngestOutcomeRow {
  harness: IngestHarness;
  version: string;
  channel: IngestChannel;
  name: string;
  outcome: IngestOutcome;
  count: number;
}

function ingestHarness(agentType: string | undefined): IngestHarness {
  if (agentType === 'claude_code' || agentType === 'claude') return 'claude';
  if (agentType === 'codex' || agentType === 'antigravity') return agentType;
  return 'other';
}

/** The outcomes of one request, added up before they are stored in one write. */
export class IngestOutcomeBatch {
  private readonly table = new Map<string, IngestOutcomeRow>();

  add(entry: IngestOutcomeEntry): void {
    const count = entry.count ?? 1;
    if (!Number.isSafeInteger(count) || count <= 0) return;
    const harness = ingestHarness(entry.agentType);
    // WHY: A sender that is no known harness is judged only on what was refused, so its names are
    // not kept: they are whatever another program chose to send. A refused post's name is a field
    // of the contract, and a request refused whole has a fixed name.
    const named = harness !== 'other'
      || (entry.outcome === 'refused' && (entry.channel === 'event_post' || RESERVED_NAMES.has(entry.name ?? '')));
    const row: IngestOutcomeRow = {
      harness,
      version: typeof entry.version === 'string' && VERSION_PATTERN.test(entry.version) ? entry.version : NO_VERSION,
      channel: entry.channel,
      name: entry.outcome === 'skipped' ? SKIPPED_NAME : named ? storedName(entry.name, entry.nameField, entry.scope) : OTHER_NAME,
      outcome: entry.outcome,
      count,
    };
    this.put(row);
  }

  /** Put back rows this class made, as they are: a stored name is not input to be read again. */
  restore(rows: readonly IngestOutcomeRow[]): void {
    for (const row of rows) this.put(row);
  }

  private put(row: IngestOutcomeRow): void {
    let key = rowKey(row);
    if (!this.table.has(key) && this.table.size >= MAX_PENDING_ROWS) {
      if (row.outcome !== 'skipped') row.name = OTHER_NAME;
      row.version = NO_VERSION;
      key = rowKey(row);
    }
    const held = this.table.get(key);
    if (held) held.count += row.count;
    else this.table.set(key, row);
  }

  get size(): number {
    return this.table.size;
  }

  rows(): IngestOutcomeRow[] {
    return [...this.table.values()];
  }
}

const rowKey = (row: IngestOutcomeRow) => [row.harness, row.version, row.channel, row.name, row.outcome].join('\n');

const reads = (value: unknown): value is string => typeof value === 'string' && NAME_PATTERN.test(value);
const SCOPE_PATTERN = /^[A-Za-z0-9_.:-]{1,80}$/;

function storedName(name: unknown, nameField?: unknown, scope?: unknown): string {
  // WHY: Codex fills OTLP's event name field with a source location on records it gives no name,
  // so the field stands in for a missing name only when it reads as one. Without it the record is
  // told apart by the component that sent it: a warning from one is expected, an event from
  // another that lost its name is not.
  if (name === undefined || name === null || name === '') return reads(nameField) ? nameField : typeof scope === 'string' && SCOPE_PATTERN.test(scope) ? `${UNNAMED}:${scope}` : UNNAMED;
  if (typeof name !== 'string') return OTHER_NAME;
  return RESERVED_NAMES.has(name) || NAME_PATTERN.test(name) ? name : OTHER_NAME;
}

/** False on a store no server with this build has opened for writing yet. */
export function hasIngestOutcomeTable(db: Database): boolean {
  return db.prepare("SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'harness_ingest_outcomes'").pluck().get() === 1;
}

const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/**
 * Add a batch to the day's counts under a mapping revision, within the day's
 * limits, and drop days past retention. Counts made under another revision are
 * kept for their dates and never added to.
 */
export function recordIngestOutcomes(db: Database, batch: IngestOutcomeBatch, revision: string, nowMs = Date.now()): void {
  const rows = batch.rows();
  if (rows.length === 0) return;
  const day = dayOf(nowMs);
  db.transaction(() => {
    db.prepare('DELETE FROM harness_ingest_outcomes WHERE day < ?').run(dayOf(nowMs - RETAINED_DAYS * DAY_MS));
    const names = new Map<string, Set<string>>();
    const versions = new Map<string, Set<string>>();
    const upsert = db.prepare(`
      INSERT INTO harness_ingest_outcomes (day, revision, harness, harness_version, channel, name, outcome, count)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(day, revision, harness, harness_version, channel, name, outcome) DO UPDATE SET count = count + excluded.count
    `);
    for (const row of rows) {
      const seenNames = held(names, `${row.harness}\n${row.channel}`, () => db.prepare(
        'SELECT DISTINCT name FROM harness_ingest_outcomes WHERE day = ? AND harness = ? AND channel = ?',
      ).pluck().all(day, row.harness, row.channel) as string[]);
      const seenVersions = held(versions, row.harness, () => db.prepare(
        'SELECT DISTINCT harness_version FROM harness_ingest_outcomes WHERE day = ? AND harness = ?',
      ).pluck().all(day, row.harness) as string[]);
      const name = bounded(seenNames, row.name, MAX_NAMES_PER_DAY, RESERVED_NAMES.has(row.name), OTHER_NAME);
      const version = bounded(seenVersions, row.version, MAX_VERSIONS_PER_DAY, row.version === NO_VERSION, NO_VERSION);
      upsert.run(day, revision, row.harness, version, row.channel, name, row.outcome, row.count);
    }
  }).immediate();
}

function held(map: Map<string, Set<string>>, key: string, load: () => string[]): Set<string> {
  let set = map.get(key);
  if (!set) {
    set = new Set(load());
    map.set(key, set);
  }
  return set;
}

function bounded(seen: Set<string>, value: string, limit: number, exempt: boolean, overflow: string): string {
  if (exempt || seen.has(value)) return value;
  const counted = [...seen].filter(entry => !RESERVED_NAMES.has(entry) && entry !== NO_VERSION).length;
  if (counted >= limit) return overflow;
  seen.add(value);
  return value;
}

const EVENT_TYPE_PATTERN = /^[a-z_]{1,32}$/;

/** What one event post counts as: its event type when the contract took it, else the type and the first field it failed on. */
export function eventPostOutcome(body: unknown, errors: readonly { field: string }[] | null): IngestOutcomeEntry {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { agentType: undefined, channel: 'event_post', name: UNREADABLE_NAME, outcome: 'refused' };
  }
  const post = body as Record<string, unknown>;
  const agentType = typeof post.agent_type === 'string' ? post.agent_type : undefined;
  const eventType = typeof post.event_type === 'string' && EVENT_TYPE_PATTERN.test(post.event_type) ? post.event_type : undefined;
  if (errors === null) return { agentType, channel: 'event_post', name: eventType, outcome: 'mapped' };
  const field = errors[0]?.field;
  const typed = eventType !== undefined && ingestHarness(agentType) !== 'other';
  return { agentType, channel: 'event_post', name: typed ? `${eventType}:${field}` : field, outcome: 'refused' };
}

let pending = new IngestOutcomeBatch();
let flushTimer: ReturnType<typeof setInterval> | null = null;
let lastWarnAt = 0;

/**
 * Count what a request's records came to. The counts are held in memory and
 * stored by `flushIngestOutcomes`, which a timer calls, so no request waits on
 * the write and a failure here never reaches the request.
 */
export function countIngestOutcomes(entries: readonly IngestOutcomeEntry[]): void {
  try {
    for (const entry of entries) pending.add(entry);
    if (flushTimer === null && pending.size > 0) {
      flushTimer = setInterval(() => flushIngestOutcomes(), FLUSH_INTERVAL_MS);
      flushTimer.unref();
    }
  } catch (err) {
    warn(err);
  }
}

/** Store the counts held in memory. A failure is logged and the counts are kept for the next attempt. */
export function flushIngestOutcomes(nowMs = Date.now(), db?: Database): void {
  if (pending.size === 0) return;
  const batch = pending;
  pending = new IngestOutcomeBatch();
  try {
    recordIngestOutcomes(db ?? getDb(), batch, INGEST_MAPPING_REVISION, nowMs);
  } catch (err) {
    pending.restore(batch.rows());
    warn(err);
  }
}

function warn(err: unknown): void {
  const now = Date.now();
  if (now - lastWarnAt < WARN_INTERVAL_MS) return;
  lastWarnAt = now;
  console.warn(`[drift] could not count ingest outcomes: ${err instanceof Error ? err.message : String(err)}`);
}

/**
 * Discarded input that is known and unused: listing it closes its finding. An
 * entry covers one outcome on one channel, for the names given or for every
 * name that begins with `prefix`.
 */
export interface KnownUnusedIngestEntry {
  channel: IngestChannel;
  outcome: IngestOutcome;
  names?: readonly string[];
  /** Covers plain names only: a name in a form, `name:form`, is listed by name. */
  prefix?: string;
  note: string;
}

export interface KnownUnusedIngest {
  /** The day these entries were last checked against real input. */
  reviewed: string;
  entries: readonly KnownUnusedIngestEntry[];
}

export type IngestCatalogs = Partial<Record<IngestHarness, KnownUnusedIngest>>;

export interface DiscardedName {
  name: string;
  outcome: IngestOutcome;
  /** Records in the window, and their share of what the harness sent on the channel in it, skipped records left out. */
  records: number;
  share: number;
  first_seen_day: string;
  /** Null when no record that carried it named a version. */
  first_seen_version: string | null;
  /** The last day in the window it was counted. */
  last_seen_day: string;
  known: boolean;
  /** Why it is listed as known and unused. */
  note: string | null;
  /** True when it is not known and meets the rule: a finding. */
  material: boolean;
}

export interface HarnessDiscards {
  harness: IngestHarness;
  channel: IngestChannel;
  window_days: number;
  /** Everything received on the channel in the window, and what became of it. */
  records: number;
  mapped: number;
  skipped: number;
  discarded: number;
  /** How much of `discarded` is under names listed as known. */
  known_discarded: number;
  /** The discarded names: every material one, then those not known, then the known, most records first, up to a limit. */
  discards: DiscardedName[];
  unlisted_discards: number;
}

interface WindowRow { harness: IngestHarness; channel: IngestChannel; name: string; outcome: IngestOutcome; records: number; last_day: string }

/** What each harness sent on each channel in the window and what was dropped from it. Empty without the table. */
export function readIngestDiscards(db: Database, catalogs: IngestCatalogs, nowMs = Date.now(), revision = INGEST_MAPPING_REVISION): HarnessDiscards[] {
  if (!hasIngestOutcomeTable(db)) return [];
  const from = dayOf(nowMs - (DISCARD_RULE.windowDays - 1) * DAY_MS);
  const rows = db.prepare(`
    SELECT harness, channel, name, outcome, SUM(count) AS records, MAX(day) AS last_day
    FROM harness_ingest_outcomes WHERE day >= ? AND day <= ? AND revision = ?
    GROUP BY harness, channel, name, outcome
  `).all(from, dayOf(nowMs), revision) as WindowRow[];
  const firsts = db.prepare(`
    WITH first AS (
      SELECT harness, channel, name, outcome, MIN(day) AS day FROM harness_ingest_outcomes GROUP BY harness, channel, name, outcome
    )
    SELECT held.harness, held.channel, held.name, held.outcome, held.day, held.harness_version AS version
    FROM first JOIN harness_ingest_outcomes AS held
      ON held.day = first.day AND held.harness = first.harness AND held.channel = first.channel
      AND held.name = first.name AND held.outcome = first.outcome
  `).all() as Array<{ harness: IngestHarness; channel: IngestChannel; name: string; outcome: IngestOutcome; day: string; version: string }>;
  const firstSeen = new Map<string, { day: string; version: string | null }>();
  for (const row of firsts) {
    const key = [row.harness, row.channel, row.name, row.outcome].join('\n');
    const version = row.version === NO_VERSION ? null : row.version;
    const seen = firstSeen.get(key);
    if (!seen) firstSeen.set(key, { day: row.day, version });
    else if (version !== null && (seen.version === null || compareHarnessVersions(version, seen.version) < 0)) seen.version = version;
  }

  const everMapped = new Set((db.prepare(
    "SELECT DISTINCT harness, channel, name FROM harness_ingest_outcomes WHERE outcome = 'mapped'",
  ).all() as Array<{ harness: string; channel: string; name: string }>).map(row => [row.harness, row.channel, row.name].join('\n')));

  const groups = new Map<string, WindowRow[]>();
  for (const row of rows) {
    const key = `${row.harness}\n${row.channel}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  return [...groups.values()].map((group): HarnessDiscards => {
    const { harness, channel } = group[0];
    const total = (outcomes: readonly IngestOutcome[]) => group.filter(row => outcomes.includes(row.outcome)).reduce((sum, row) => sum + row.records, 0);
    const records = group.reduce((sum, row) => sum + row.records, 0);
    const judged = records - total(['skipped']);
    const known = (catalogs[harness]?.entries ?? []).filter(entry => entry.channel === channel);
    const stillRefused = dayOf(nowMs - (DISCARD_RULE.refusedWithinDays - 1) * DAY_MS);
    // WHY: A harness sends many names only ever as histograms, which a prefix lists as a whole. One
    // that was stored as a counter and now arrives as a histogram is a loss the prefix must not hide.
    const underPrefix = (name: string) => !name.includes(':')
      || (name.endsWith(HISTOGRAM_FORM) && !everMapped.has([harness, channel, name.slice(0, -HISTOGRAM_FORM.length)].join('\n')));
    const discards = group.filter(row => DISCARDED.includes(row.outcome)).map((row): DiscardedName => {
      const share = row.records / judged;
      const note = known.find(entry => entry.outcome === row.outcome
        && (entry.names?.includes(row.name)
          || (entry.prefix !== undefined && row.name.startsWith(entry.prefix) && underPrefix(row.name))))?.note ?? null;
      const first = firstSeen.get([harness, channel, row.name, row.outcome].join('\n'));
      const enough = row.records >= DISCARD_RULE.minRecords && (row.outcome === 'refused'
        ? row.last_day >= stillRefused
        : harness !== 'other' && share >= DISCARD_RULE.minShare);
      return {
        name: row.name,
        outcome: row.outcome,
        records: row.records,
        share,
        first_seen_day: first?.day ?? from,
        first_seen_version: first?.version ?? null,
        last_seen_day: row.last_day,
        known: note !== null,
        note,
        material: note === null && enough,
      };
    }).sort((a, b) => Number(b.material) - Number(a.material) || Number(a.known) - Number(b.known)
      || b.records - a.records || a.name.localeCompare(b.name));
    const listed = discards.filter((entry, index) => entry.material || index < LISTED_DISCARDS);
    return {
      harness, channel,
      window_days: DISCARD_RULE.windowDays,
      records,
      mapped: total(['mapped']),
      skipped: total(['skipped']),
      discarded: total(DISCARDED),
      known_discarded: discards.filter(entry => entry.known).reduce((sum, entry) => sum + entry.records, 0),
      discards: listed,
      unlisted_discards: discards.length - listed.length,
    };
  }).sort((a, b) => a.harness.localeCompare(b.harness) || a.channel.localeCompare(b.channel));
}

/** Records counted in the window under another build's mapping, which are not judged. */
export function countUnjudgedIngestRecords(db: Database, nowMs = Date.now(), revision = INGEST_MAPPING_REVISION): number {
  if (!hasIngestOutcomeTable(db)) return 0;
  return db.prepare(`
    SELECT COALESCE(SUM(count), 0) FROM harness_ingest_outcomes WHERE day >= ? AND day <= ? AND revision != ?
  `).pluck().get(dayOf(nowMs - (DISCARD_RULE.windowDays - 1) * DAY_MS), dayOf(nowMs), revision) as number;
}

export interface DiscardExplanation {
  /** The name's records in the window by harness version, oldest version first; a null version names none. */
  versions: Array<{ version: string | null; records: number }>;
  /** The names that arrive most on the same channel in the window, with what became of each. */
  beside: Array<{ name: string; outcome: IngestOutcome; records: number; share: number; first_seen_day: string }>;
}

const BESIDE_NAMES = 12;

/** What explains one discarded name: who sent it, and what arrives beside it. */
export function explainDiscard(
  db: Database, harness: IngestHarness, channel: IngestChannel, name: string, outcome: IngestOutcome, nowMs = Date.now(), revision = INGEST_MAPPING_REVISION,
): DiscardExplanation {
  const from = dayOf(nowMs - (DISCARD_RULE.windowDays - 1) * DAY_MS);
  const to = dayOf(nowMs);
  const versions = (db.prepare(`
    SELECT harness_version AS version, SUM(count) AS records FROM harness_ingest_outcomes
    WHERE day >= ? AND day <= ? AND revision = ? AND harness = ? AND channel = ? AND name = ? AND outcome = ?
    GROUP BY harness_version
  `).all(from, to, revision, harness, channel, name, outcome) as Array<{ version: string; records: number }>)
    .sort((a, b) => (a.version === NO_VERSION ? -1 : b.version === NO_VERSION ? 1 : compareHarnessVersions(a.version, b.version)))
    .map(row => ({ version: row.version === NO_VERSION ? null : row.version, records: row.records }));
  const beside = db.prepare(`
    WITH first AS (
      SELECT name, outcome, MIN(day) AS first_seen_day FROM harness_ingest_outcomes
      WHERE harness = ? AND channel = ? GROUP BY name, outcome
    )
    SELECT held.name, held.outcome, SUM(held.count) AS records, first.first_seen_day
    FROM harness_ingest_outcomes AS held JOIN first ON first.name = held.name AND first.outcome = held.outcome
    WHERE held.day >= ? AND held.day <= ? AND held.revision = ? AND held.harness = ? AND held.channel = ?
      AND held.outcome != 'skipped' AND NOT (held.name = ? AND held.outcome = ?)
    GROUP BY held.name, held.outcome ORDER BY records DESC, held.name LIMIT ?
  `).all(harness, channel, from, to, revision, harness, channel, name, outcome, BESIDE_NAMES) as Array<{ name: string; outcome: IngestOutcome; records: number; first_seen_day: string }>;
  const received = db.prepare(`
    SELECT COALESCE(SUM(count), 0) FROM harness_ingest_outcomes
    WHERE day >= ? AND day <= ? AND revision = ? AND harness = ? AND channel = ? AND outcome != 'skipped'
  `).pluck().get(from, to, revision, harness, channel) as number;
  return { versions, beside: beside.map(row => ({ ...row, share: received === 0 ? 0 : row.records / received })) };
}
