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

interface Entry {
  kind: string;
  version: string | null;
  at: string | null;
  isRecord: boolean;
}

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
 * one, else the nearest following.
 */
export class SourceTally {
  private readonly entries: Entry[] = [];
  private fixedVersion: string | null | undefined;
  private recordCount = 0;

  /** Records and untyped lines added so far; field kinds are not records. */
  get records(): number {
    return this.recordCount;
  }

  /** Attribute every record in the source to one version, known or not, instead of line by line. */
  attributeAllTo(version: unknown): void {
    if (this.fixedVersion === undefined) this.fixedVersion = boundedVersion(version);
  }

  add(kind: string | null, version?: unknown, at?: unknown): void {
    this.entries.push({ kind: kind ?? UNTYPED_KIND, version: boundedVersion(version), at: recordTime(at), isRecord: true });
    this.recordCount++;
  }

  /** A kind counted beside the record it was read from, at that record's version and time. */
  addField(kind: string): void {
    this.entries.push({ kind, version: null, at: null, isRecord: false });
  }

  rows(): ObservationRow[] {
    const rows = new Map<string, ObservationRow>();
    const kinds = new Set<string>([UNTYPED_KIND, OVERFLOW_KIND]);
    const versions = new Set<string>();
    let version = this.fixedVersion !== undefined
      ? this.fixedVersion
      : this.entries.find(entry => entry.version !== null)?.version ?? null;
    let at = this.entries.find(entry => entry.at !== null)?.at ?? null;
    for (const entry of this.entries) {
      if (this.fixedVersion === undefined && entry.version !== null) version = entry.version;
      if (entry.at !== null) at = entry.at;
      let rowVersion = version ?? UNATTRIBUTED_VERSION;
      if (!versions.has(rowVersion)) {
        if (versions.size >= MAX_VERSIONS_PER_SOURCE) rowVersion = UNATTRIBUTED_VERSION;
        versions.add(rowVersion);
      }
      let kind = entry.kind === UNTYPED_KIND || KIND_PATTERN.test(entry.kind) ? entry.kind : OVERFLOW_KIND;
      if (!kinds.has(kind)) {
        if (kinds.size >= MAX_KINDS_PER_SOURCE) kind = OVERFLOW_KIND;
        else kinds.add(kind);
      }
      const key = `${rowVersion}\n${kind}`;
      const row = rows.get(key);
      if (!row) {
        rows.set(key, { harnessVersion: rowVersion, kind, count: 1, firstAt: at, lastAt: at });
        continue;
      }
      row.count++;
      if (at !== null) {
        if (row.firstAt === null || at < row.firstAt) row.firstAt = at;
        if (row.lastAt === null || at > row.lastAt) row.lastAt = at;
      }
    }
    return [...rows.values()];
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
