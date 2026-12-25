import {
  antigravitySqliteStepKind,
  antigravityTranscriptFieldKinds,
  antigravityTranscriptRecordKind,
  claudeRecordKind,
  codexRecordKind,
} from '../parser/record-types.js';

/** The harness version of a record no line in its source attributes. */
export const UNATTRIBUTED_VERSION = '';
/** Lines that are not JSON, or carry no type. */
export const UNTYPED_KIND = '(untyped)';
/** Kinds that are not a bounded identifier, or arrive after a source's distinct-kind limit. */
export const OVERFLOW_KIND = '(other)';
/** Antigravity top-level transcript keys, tallied beside its record kinds. */
export const FIELD_KIND_PREFIX = 'transcript_field/';
/** `OVERFLOW_KIND` for field kinds, so a field that cannot be named is still not counted as a record. */
export const FIELD_OVERFLOW_KIND = `${FIELD_KIND_PREFIX}${OVERFLOW_KIND}`;

const MAX_KINDS_PER_SOURCE = 256;
const MAX_VERSIONS_PER_SOURCE = 16;
const KIND_PATTERN = /^[A-Za-z0-9_.:/-]{1,96}$/;
const VERSION_PATTERN = /^[A-Za-z0-9_.+-]{1,40}$/;

export interface ObservationRow {
  harnessVersion: string;
  kind: string;
  count: number;
  firstAt: string | null;
  lastAt: string | null;
}

interface Row extends ObservationRow {
  /** Whether the row holds records seen before any line in the source gave a time. */
  untimed: boolean;
}

// WHY: Not a string a harness can report: `boundedVersion` admits no control characters.
const PENDING_VERSION = '\u0000';

function boundedVersion(value: unknown): string | null {
  return typeof value === 'string' && VERSION_PATTERN.test(value) ? value : null;
}

function recordTime(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 40) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * What one transcript source holds: record kinds by harness version, with the
 * first and last record time of each. Most kinds carry no version or time of
 * their own, so a record takes them from the nearest preceding line that has
 * one, else the nearest following. Counts are folded in as records are added,
 * so a tally holds one row per kind and version however long the source is.
 */
export class SourceTally {
  private readonly table = new Map<string, Row>();
  private readonly kinds = new Set<string>([UNTYPED_KIND, OVERFLOW_KIND, FIELD_OVERFLOW_KIND]);
  private readonly versions = new Set<string>();
  private version = PENDING_VERSION;
  private versionFixed = false;
  private at: string | null = null;
  private recordCount = 0;

  /** Records and untyped lines added so far; field kinds are not records. */
  get records(): number {
    return this.recordCount;
  }

  /** Attribute every record in the source to one version, known or not, instead of line by line. */
  attributeAllTo(version: unknown): void {
    if (this.versionFixed) return;
    this.versionFixed = true;
    this.resolveVersion(boundedVersion(version) ?? UNATTRIBUTED_VERSION);
  }

  add(kind: string | null, version?: unknown, at?: unknown): void {
    const ownVersion = this.versionFixed ? null : boundedVersion(version);
    if (ownVersion !== null) this.resolveVersion(ownVersion);
    const ownTime = recordTime(at);
    if (ownTime !== null) this.resolveTime(ownTime);
    this.count(kind ?? UNTYPED_KIND, OVERFLOW_KIND);
    this.recordCount++;
  }

  /** A kind counted beside the record it was read from, at that record's version and time. */
  addField(kind: string): void {
    this.count(kind, FIELD_OVERFLOW_KIND);
  }

  rows(): ObservationRow[] {
    return [...this.table.values()].map(row => ({
      harnessVersion: row.harnessVersion === PENDING_VERSION ? UNATTRIBUTED_VERSION : row.harnessVersion,
      kind: row.kind,
      count: row.count,
      firstAt: row.firstAt,
      lastAt: row.lastAt,
    }));
  }

  private resolveVersion(version: string): void {
    let bounded = version;
    if (!this.versions.has(bounded)) {
      if (this.versions.size >= MAX_VERSIONS_PER_SOURCE) bounded = UNATTRIBUTED_VERSION;
      this.versions.add(bounded);
    }
    if (this.version === PENDING_VERSION) {
      for (const [key, row] of [...this.table]) {
        this.table.delete(key);
        row.harnessVersion = bounded;
        this.table.set(`${bounded}\n${row.kind}`, row);
      }
    }
    this.version = bounded;
  }

  private resolveTime(at: string): void {
    if (this.at === null) {
      for (const row of this.table.values()) {
        if (!row.untimed) continue;
        row.firstAt = at;
        row.lastAt = at;
        row.untimed = false;
      }
    }
    this.at = at;
  }

  private count(rawKind: string, overflowKind: string): void {
    let kind = rawKind === UNTYPED_KIND || KIND_PATTERN.test(rawKind) ? rawKind : overflowKind;
    if (!this.kinds.has(kind)) {
      if (this.kinds.size >= MAX_KINDS_PER_SOURCE) kind = overflowKind;
      else this.kinds.add(kind);
    }
    const key = `${this.version}\n${kind}`;
    const row = this.table.get(key);
    if (!row) {
      this.table.set(key, { harnessVersion: this.version, kind, count: 1, firstAt: this.at, lastAt: this.at, untimed: this.at === null });
      return;
    }
    row.count++;
    if (this.at === null) return;
    if (row.firstAt === null || this.at < row.firstAt) row.firstAt = this.at;
    if (row.lastAt === null || this.at > row.lastAt) row.lastAt = this.at;
  }
}

function parseLine(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined;
}

/** Add one Claude Code transcript line. Blank lines are not records. */
export function addClaudeLine(tally: SourceTally, raw: string): void {
  if (!raw.trim()) return;
  const line = parseLine(raw);
  tally.add(claudeRecordKind(line), field(line, 'version'), field(line, 'timestamp'));
}

/**
 * Add one Codex rollout line. Every record takes the version in the rollout's
 * own header, its first `session_meta`: that build wrote the file, copied
 * history included.
 */
export function addCodexLine(tally: SourceTally, raw: string): void {
  if (!raw.trim()) return;
  const line = parseLine(raw);
  if (field(line, 'type') === 'session_meta') tally.attributeAllTo(field(field(line, 'payload'), 'cli_version'));
  tally.add(codexRecordKind(line), undefined, field(line, 'timestamp'));
}

/** Add one Antigravity transcript line: its entry type, and each top-level key as a field kind. */
export function addAntigravityTranscriptLine(tally: SourceTally, raw: string): void {
  if (!raw.trim()) return;
  const line = parseLine(raw);
  const kind = antigravityTranscriptRecordKind(line);
  tally.add(kind, undefined, field(line, 'created_at'));
  if (kind === null) return;
  for (const fieldKind of antigravityTranscriptFieldKinds(line)) tally.addField(fieldKind);
}

/** Add one Antigravity conversation-store step. Steps carry no time of their own. */
export function addAntigravityStep(tally: SourceTally, step: { step_payload: Buffer; step_type?: number }): void {
  tally.add(antigravitySqliteStepKind(step.step_payload, step.step_type));
}
