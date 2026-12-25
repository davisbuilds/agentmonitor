import type { HarnessId } from '../harnesses/types.js';

/**
 * A loss signal's fall that was looked at and is the new normal: the harness
 * dropped something for good and there is nothing to read instead. Add an
 * entry with the finding's harness, its `yield` id and its
 * `first_seen_version`. The fall is then not reported, and later versions are
 * compared with it and what follows. `amon drift report` says when an entry
 * no longer matches a fall and can be removed.
 */
export interface AcceptedDrop {
  harness: HarnessId;
  yield: string;
  since_version: string;
  /** What changed upstream and why nothing is read instead. */
  reason: string;
  /** The day it was accepted, as YYYY-MM-DD. */
  accepted_on: string;
}

export const ACCEPTED_DROPS: readonly AcceptedDrop[] = [];
