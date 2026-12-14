import path from 'node:path';
import type { ParsedImportEvent } from './claude-code.js';

export type Buckets = [number, number, number, number, number];

export const ZERO_BUCKETS: Buckets = [0, 0, 0, 0, 0];

/** The stored columns the billing rule reads. */
export interface LineageRow {
  event_id: string;
  session_id: string;
  client_timestamp: string | null;
  model: string | null;
}

/** One transcript line's claim on an id it can be stored under. */
interface Claim {
  buckets: Buckets;
  /** The claiming transcript is the session the id was minted for. */
  ownsId: boolean;
  /** The line's current id, when the claim is on its positional one. */
  ownId: string | undefined;
  timestamp: string | null;
  model: string | null;
}

/** One transcript's copy of a producer line. */
interface LineCopy {
  legacyId: string | undefined;
  filePath: string;
  /** The session the copy's transcript reports for the line. */
  sessionId: string;
}

function usageBuckets(event: Pick<ParsedImportEvent,
  'tokens_in' | 'tokens_out' | 'cache_read_tokens' | 'cache_write_tokens' | 'cache_write_1h_tokens'>): Buckets {
  return [
    event.tokens_in ?? 0,
    event.tokens_out ?? 0,
    event.cache_read_tokens ?? 0,
    event.cache_write_tokens ?? 0,
    event.cache_write_1h_tokens ?? 0,
  ];
}

/** True when any bucket that is billed on its own (the 1-hour part is inside cache writes) is non-zero. */
export function bucketsBill(buckets: Buckets): boolean {
  return buckets.slice(0, 4).some(value => value > 0);
}

function isUuidId(id: string | undefined): id is string {
  return id?.startsWith('import-ccu-') === true;
}

function sameBuckets(a: Buckets, b: Buckets): boolean {
  return a.every((value, index) => value === b[index]);
}

/**
 * The parsed transcripts the billing rule reads: every id each line can be
 * stored under, and which transcripts hold each producer line.
 */
export class ClaudeLineIndex {
  readonly claims = new Map<string, Claim[]>();
  readonly copiesByLine = new Map<string, LineCopy[]>();
  readonly transcriptLines = new Map<string, Set<string>>();

  add(filePath: string, events: ParsedImportEvent[]): void {
    const lines = new Set<string>();
    this.transcriptLines.set(filePath, lines);
    const transcriptName = path.basename(filePath, '.jsonl');
    for (const event of events) {
      const buckets = usageBuckets(event);
      // WHY: Rows written before UUID-based identity still use positional keys.
      for (const id of new Set([event.event_id, event.legacy_event_id])) {
        if (!id) continue;
        const list = this.claims.get(id) ?? [];
        list.push({
          buckets,
          // WHY: Child transcripts report the parent's session ID but own their own positional rows.
          ownsId: transcriptName === event.session_id,
          ownId: id === event.event_id ? undefined : event.event_id,
          timestamp: event.client_timestamp ?? null,
          model: event.model ?? null,
        });
        this.claims.set(id, list);
      }
      if (isUuidId(event.event_id)) {
        const copies = this.copiesByLine.get(event.event_id) ?? [];
        copies.push({ legacyId: event.legacy_event_id, filePath, sessionId: event.session_id });
        this.copiesByLine.set(event.event_id, copies);
        lines.add(event.event_id);
      }
    }
  }

  /** What each of `ids` should bill, by `resolveClaims`; ids no transcript claims are absent. */
  corrections(storedRows: Map<string, LineageRow>, ids: Iterable<string> = this.claims.keys()): Map<string, Buckets | null> {
    const corrections = new Map<string, Buckets | null>();
    for (const id of ids) {
      const list = this.claims.get(id);
      if (list) corrections.set(id, resolveClaims(id, list, storedRows));
    }
    return corrections;
  }
}

/**
 * What a row stored under `id` should hold, or null when the claims leave that
 * undecidable.
 *
 * - One claim decides it.
 * - A uuid id names one producer line, so a resumed session's copy of it is
 *   the same line, not a collision — unless the copies disagree.
 * - A positional id minted for a session and also by that session's child
 *   agents belongs to the session once every child line that bills something is
 *   stored under its own id, so the row cannot be the only record of the child.
 *   Only token and cost columns are corrected, so a row the child wrote keeps
 *   the child's timestamp and model: it can be zeroed when the session's line
 *   bills nothing, but takes the session's tokens only if it is the session's
 *   own row.
 */
function resolveClaims(id: string, list: Claim[], storedRows: Map<string, LineageRow>): Buckets | null {
  const [first] = list;
  if (list.length === 1) return first.buckets;
  if (isUuidId(id)) return list.every(claim => sameBuckets(claim.buckets, first.buckets)) ? first.buckets : null;
  const owners = list.filter(claim => claim.ownsId);
  if (owners.length !== 1) return null;
  const [owner] = owners;
  const billedElsewhere = list.every(claim => claim.ownsId
    || claim.buckets.every(value => value === 0)
    || (claim.ownId !== undefined && storedRows.has(claim.ownId)));
  if (!billedElsewhere) return null;
  if (owner.buckets.every(value => value === 0)) return owner.buckets;
  const row = storedRows.get(id);
  const ownersRow = row !== undefined && row.client_timestamp === owner.timestamp && row.model === owner.model;
  return ownersRow ? owner.buckets : null;
}

/**
 * Rows that bill a producer line another row already bills, so the line counts
 * once however many rows hold it. Two histories store a line twice:
 *
 * - under both its uuid id and its transcript's positional id, when importers
 *   on either side of the id change each stored it;
 * - once per transcript, when a resumed session copies its predecessor's lines
 *   (same uuids, new session) and positional ids differ per file.
 *
 * The row kept is the one that belongs to the transcript the line came from.
 * Resuming copies the whole history, so the source is the transcript whose
 * lines all appear in every other transcript holding the line, each of which
 * also holds lines of its own. The source's uuid row is preferred over its
 * positional row; a uuid row another transcript stored does not count as the
 * source's. When no source can be established (the original was used again
 * after the resume), or the source has no stored row, the copies are
 * `unresolved` rather than guessed.
 *
 * Only lines whose transcripts agree on a non-zero contribution are considered,
 * and only ids no other line claims, so an ambiguous row is never the one kept
 * or the one zeroed.
 *
 * `lines` limits the decision to those uuid ids; every transcript holding one
 * of them, and every transcript claiming one of its copies' positional ids,
 * must be in `index`.
 */
export function duplicateLineRows(
  index: ClaudeLineIndex,
  stored: Map<string, LineageRow>,
  corrections: Map<string, Buckets | null>,
  lines: Iterable<string> = index.copiesByLine.keys(),
): { duplicates: Set<string>; unresolved: Set<string> } {
  const duplicates = new Set<string>();
  const unresolved = new Set<string>();
  const lineage = new Map<string, boolean>();
  const isResumedFrom = (resumed: string, source: string): boolean => {
    const key = `${resumed}\0${source}`;
    let answer = lineage.get(key);
    if (answer === undefined) {
      answer = resumedFrom(index.transcriptLines.get(resumed), index.transcriptLines.get(source));
      lineage.set(key, answer);
    }
    return answer;
  };
  const eligible = (id: string | undefined, contribution: Buckets): id is string => {
    if (id === undefined || !stored.has(id)) return false;
    const claimed = corrections.get(id);
    return claimed !== undefined && claimed !== null && sameBuckets(claimed, contribution);
  };
  for (const uuidId of lines) {
    const copies = index.copiesByLine.get(uuidId);
    if (!copies) continue;
    const contribution = corrections.get(uuidId);
    if (contribution === null) {
      // WHY: Copies starting mid-turn can disagree on what the same line contributes.
      for (const copy of copies) {
        if (copy.legacyId !== undefined && stored.has(copy.legacyId)) unresolved.add(copy.legacyId);
      }
      continue;
    }
    if (!contribution || contribution.every(value => value === 0)) continue;
    const candidates = [...new Set([uuidId, ...copies.map(copy => copy.legacyId)])]
      .filter((id): id is string => eligible(id, contribution));
    if (candidates.length < 2) continue;

    const sources = copies.filter(copy => copies.every(other => other === copy
      || isResumedFrom(other.filePath, copy.filePath)));
    const source = sources.length === 1 ? sources[0] : undefined;
    const kept = source === undefined ? undefined
      : candidates.find(id => id === uuidId && stored.get(id)!.session_id === source.sessionId)
        ?? candidates.find(id => id === source.legacyId);
    if (kept === undefined) {
      for (const id of candidates) unresolved.add(id);
      continue;
    }
    // WHY: A resumed transcript can retain previously zeroed copies; rebilling them would undo an
    // earlier repair.
    for (const id of candidates) if (id !== kept) duplicates.add(id);
  }
  return { duplicates, unresolved };
}

/** True when `resumed` holds every line of `source` and lines of its own. */
function resumedFrom(resumed: Set<string> | undefined, source: Set<string> | undefined): boolean {
  if (!resumed || !source || resumed.size <= source.size) return false;
  for (const line of source) if (!resumed.has(line)) return false;
  return true;
}
