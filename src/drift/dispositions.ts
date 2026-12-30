import type { HarnessId } from '../harnesses/types.js';

/**
 * A loss signal's fall that was looked at and is the new normal: the harness
 * dropped something for good and there is nothing to read instead. Add an
 * entry with the finding's harness, its `yield` id and the `since_version`
 * that `amon drift report` gives for it. The fall is then not reported, and
 * later versions are compared with it and what follows. The report gives the
 * level each entry accepted, and says when an entry no longer matches a fall
 * and can be removed.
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

/**
 * The newest version of each harness whose release notes were read at triage.
 * `amon drift report` lists the versions a store has seen above it, which is
 * the range to read next. Raise it after reading them. A harness left out has
 * had none read.
 */
export const RELEASE_NOTES_READ: Partial<Record<HarnessId, string>> = { claude: '2.1.358', codex: '0.180.0', antigravity: '1.6.6' };
