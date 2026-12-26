import {
  antigravitySqliteStepKind,
  antigravityTranscriptFieldKinds,
  antigravityTranscriptRecordKind,
  claudeRecordKind,
  codexRecordKind,
} from '../parser/record-types.js';
import { SUBAGENT_SPAWN_TOOLS, claudeSpawnedAgentId, codexSpawnedAgent, codexToolOutputText } from '../parser/subagent-spawn-tools.js';
import { isFailedCodexToolResult } from '../util/codex-tool-result.js';
import { YIELD_HIT_KIND_PREFIX, YIELD_KIND_PREFIX } from './yields.js';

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
const MAX_OPEN_YIELDS = 4096;
const KIND_PATTERN = /^[A-Za-z0-9_.:/-]{1,96}$/;
const VERSION_PATTERN = /^[A-Za-z0-9_.+-]{1,40}$/;

export interface ObservationRow {
  harnessVersion: string;
  kind: string;
  count: number;
  firstAt: string | null;
  lastAt: string | null;
}

type SourceYieldNote = 'expected' | 'found' | 'exempt';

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
  private readonly openYields = new Map<string, { id: string; version: string; countUnclosed: boolean; record: number }>();
  /**
   * Called as a yield is counted on a record, with that record's position in
   * the source from 1: the record itself, the later one that decided it, or
   * the one left waiting when the source ended. Not called for a yield counted once for the whole source.
   */
  onYield: ((id: string, hit: boolean, record: number) => void) | null = null;
  private readonly sourceYields = new Map<string, Set<SourceYieldNote>>();
  private firstVersion: string | null = null;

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

  /** Count one record a yield could have been read from, at that record's version, and whether it was. */
  addYield(id: string, hit: boolean): void {
    this.countYield(id, hit, this.version);
    this.onYield?.(id, hit, this.recordCount);
  }

  /**
   * Remember a record whose yield is decided by a later one, such as a tool
   * call waiting for its result. `countUnclosed` counts it as missed when the
   * source ends first; otherwise it is then left out.
   */
  openYield(id: string, key: string, countUnclosed: boolean): void {
    const openKey = `${id}\n${key}`;
    if (this.openYields.has(openKey)) return;
    if (this.openYields.size >= MAX_OPEN_YIELDS) {
      for (const oldest of this.openYields.keys()) {
        this.openYields.delete(oldest);
        break;
      }
    }
    this.openYields.set(openKey, { id, version: this.version, countUnclosed, record: this.recordCount });
  }

  /** Decide an open yield, counted at the version of the record that opened it. No-op when not open. */
  closeYield(id: string, key: string, hit: boolean): void {
    const openKey = `${id}\n${key}`;
    const open = this.openYields.get(openKey);
    if (!open) return;
    this.openYields.delete(openKey);
    this.countYield(id, hit, open.version);
    this.onYield?.(id, hit, this.recordCount);
  }

  /** Forget an open yield without counting it. */
  dropYield(id: string, key: string): void {
    this.openYields.delete(`${id}\n${key}`);
  }

  /**
   * Note what one record says about a yield counted once for the whole source:
   * that the source should hold it, that it does, or that this source is not one to judge.
   */
  noteSourceYield(id: string, note: SourceYieldNote): void {
    const notes = this.sourceYields.get(id);
    if (notes) notes.add(note);
    else this.sourceYields.set(id, new Set([note]));
  }

  /**
   * The source's rows. Ends the source: a yield still open is settled as its
   * `countUnclosed` says, and each source yield is counted at the source's first version.
   */
  rows(): ObservationRow[] {
    for (const open of this.openYields.values()) {
      if (!open.countUnclosed) continue;
      this.countYield(open.id, false, open.version);
      this.onYield?.(open.id, false, open.record);
    }
    this.openYields.clear();
    for (const [id, notes] of this.sourceYields) {
      if (notes.has('expected') && !notes.has('exempt')) this.countYield(id, notes.has('found'), this.firstVersion ?? this.version);
    }
    this.sourceYields.clear();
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
      this.firstVersion = bounded;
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

  // WHY: Yield ids are fixed in code, so they need no bounding and must not compete with a
  // source's record kinds for its distinct-kind limit.
  private countYield(id: string, hit: boolean, openedAt: string): void {
    const version = openedAt === PENDING_VERSION && this.firstVersion !== null ? this.firstVersion : openedAt;
    for (const kind of hit ? [`${YIELD_KIND_PREFIX}${id}`, `${YIELD_HIT_KIND_PREFIX}${id}`] : [`${YIELD_KIND_PREFIX}${id}`]) {
      const key = `${version}\n${kind}`;
      const row = this.table.get(key);
      if (row) row.count++;
      else this.table.set(key, { harnessVersion: version, kind, count: 1, firstAt: null, lastAt: null, untimed: false });
    }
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

const hasText = (value: unknown): boolean => typeof value === 'string' && value.trim().length > 0;
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const blocksOf = (content: unknown): unknown[] => (Array.isArray(content) ? content : []);

// WHY: Claude Code writes an API error as an assistant turn from this model, with no usage or id of
// its own. Counting those would move the rates with the error rate, not with the format.
const CLAUDE_SYNTHETIC_MODEL = '<synthetic>';

function addClaudeYields(tally: SourceTally, line: unknown): void {
  const type = field(line, 'type');
  if (type !== 'user' && type !== 'assistant') return;
  tally.addYield('record.timestamp', recordTime(field(line, 'timestamp')) !== null);
  tally.addYield('record.cwd', hasText(field(line, 'cwd')));
  const message = field(line, 'message');
  const blocks = blocksOf(field(message, 'content'));
  if (type === 'user') {
    for (const block of blocks) {
      const id = field(block, 'tool_use_id');
      if (field(block, 'type') !== 'tool_result' || typeof id !== 'string') continue;
      tally.closeYield('tool_use.result', id, true);
      if (field(block, 'is_error') === true) tally.dropYield('spawn.child', id);
      else tally.closeYield('spawn.child', id, claudeSpawnedAgentId(field(line, 'toolUseResult'), field(block, 'content')) !== null);
    }
    return;
  }
  if (field(message, 'model') !== CLAUDE_SYNTHETIC_MODEL) {
    const usage = field(message, 'usage');
    tally.addYield('assistant.usage', isCount(field(usage, 'input_tokens')) && isCount(field(usage, 'output_tokens')));
    tally.addYield('assistant.message_id', hasText(field(message, 'id')));
    tally.addYield('assistant.model', hasText(field(message, 'model')));
    const written = field(usage, 'cache_creation_input_tokens');
    if (isCount(written) && written > 0) {
      const split = field(usage, 'cache_creation');
      tally.addYield('cache_write.split', isCount(field(split, 'ephemeral_5m_input_tokens')) || isCount(field(split, 'ephemeral_1h_input_tokens')));
    }
  }
  for (const block of blocks) {
    const id = field(block, 'id');
    if (field(block, 'type') !== 'tool_use' || typeof id !== 'string' || !id) continue;
    tally.openYield('tool_use.result', id, true);
    const name = field(block, 'name');
    if (typeof name === 'string' && SUBAGENT_SPAWN_TOOLS.includes(name)) tally.openYield('spawn.child', id, false);
  }
}

const CODEX_TOKEN_COUNT_PRESENCE = 'presence.event_msg/token_count';
const CODEX_TURN_CONTEXT_PRESENCE = 'presence.turn_context';
const CODEX_ANSWERED_YIELDS = [CODEX_TOKEN_COUNT_PRESENCE, CODEX_TURN_CONTEXT_PRESENCE];

function isCodexModelOutput(payload: unknown): boolean {
  const payloadType = field(payload, 'type');
  return field(payload, 'role') === 'assistant' || payloadType === 'reasoning' || (typeof payloadType === 'string' && payloadType.endsWith('_call'));
}

// WHY: Codex writes a rollout for conversations that run no turn of their own: a stub for each
// guardian thread, and a review's parent, whose turns are in a child thread's rollout. Their share
// follows how Codex is used, so only a rollout the model answered in is expected to hold a turn's records.
function noteCodexAnswered(tally: SourceTally, type: string, payload: unknown): void {
  const payloadType = field(payload, 'type');
  if (type === 'turn_context') tally.noteSourceYield(CODEX_TURN_CONTEXT_PRESENCE, 'found');
  if (type === 'event_msg' && payloadType === 'token_count') tally.noteSourceYield(CODEX_TOKEN_COUNT_PRESENCE, 'found');
  const note = type === 'response_item' && isCodexModelOutput(payload)
    ? 'expected'
    : type === 'event_msg' && payloadType === 'item_completed' && field(field(payload, 'item'), 'type') === 'EnteredReviewMode' ? 'exempt' : null;
  if (note) for (const id of CODEX_ANSWERED_YIELDS) tally.noteSourceYield(id, note);
}

function addCodexYields(tally: SourceTally, line: unknown): void {
  const type = field(line, 'type');
  if (typeof type !== 'string') return;
  tally.addYield('record.timestamp', recordTime(field(line, 'timestamp')) !== null);
  const payload = field(line, 'payload');
  const payloadType = field(payload, 'type');
  if (type === 'session_meta') tally.addYield('session_meta.cwd', hasText(field(payload, 'cwd')));
  if (type === 'turn_context') tally.addYield('turn_context.model', hasText(field(payload, 'model')));
  if (type === 'event_msg' && payloadType === 'token_count') {
    tally.addYield('token_count.usage', isCount(field(field(field(payload, 'info'), 'total_token_usage'), 'input_tokens')));
  }
  noteCodexAnswered(tally, type, payload);
  const callId = field(payload, 'call_id');
  if (type !== 'response_item' || typeof callId !== 'string' || !callId) return;
  if (payloadType === 'function_call' || payloadType === 'custom_tool_call') {
    tally.openYield('tool_call.output', callId, true);
    const name = field(payload, 'name');
    if (typeof name === 'string' && SUBAGENT_SPAWN_TOOLS.includes(name)) tally.openYield('spawn.child', callId, false);
  } else if (payloadType === 'function_call_output' || payloadType === 'custom_tool_call_output') {
    tally.closeYield('tool_call.output', callId, true);
    if (isFailedCodexToolResult(payload as Record<string, unknown>)) tally.dropYield('spawn.child', callId);
    else tally.closeYield('spawn.child', callId, codexSpawnedAgent(codexToolOutputText(field(payload, 'output'))) !== null);
  }
}

/** Add one Claude Code transcript line. Blank lines are not records. */
export function addClaudeLine(tally: SourceTally, raw: string): void {
  if (!raw.trim()) return;
  const line = parseLine(raw);
  tally.add(claudeRecordKind(line), field(line, 'version'), field(line, 'timestamp'));
  addClaudeYields(tally, line);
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
  addCodexYields(tally, line);
}

/** Add one Antigravity transcript line: its entry type, and each top-level key as a field kind. */
export function addAntigravityTranscriptLine(tally: SourceTally, raw: string): void {
  if (!raw.trim()) return;
  const line = parseLine(raw);
  const kind = antigravityTranscriptRecordKind(line);
  tally.add(kind, undefined, field(line, 'created_at'));
  if (kind === null) return;
  for (const fieldKind of antigravityTranscriptFieldKinds(line)) tally.addField(fieldKind);
  tally.addYield('transcript.created_at', recordTime(field(line, 'created_at')) !== null);
  if (field(line, 'type') === 'PLANNER_RESPONSE') tally.addYield('planner.model', hasText(field(line, 'model')));
}

/** Add one Antigravity conversation-store step. Steps carry no time of their own. */
export function addAntigravityStep(tally: SourceTally, step: { step_payload: Buffer; step_type?: number }): void {
  tally.add(antigravitySqliteStepKind(step.step_payload, step.step_type));
}
