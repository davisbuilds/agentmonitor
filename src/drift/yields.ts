import type { HarnessId } from '../harnesses/types.js';

/** Kind prefix for the records a yield could have been read from. Not a record kind. */
export const YIELD_KIND_PREFIX = 'yield/';
/** Kind prefix for the records a yield was read from. Not a record kind. */
export const YIELD_HIT_KIND_PREFIX = 'yield_hit/';

/**
 * How a yield is counted. `field`: records of a kind that carry what a parser
 * takes from them, counted while a source is tallied. `presence`: sources that
 * hold at least one record of a kind, out of every source or, for a yield the
 * tally counts itself, out of the sources expected to hold it. `typed`:
 * records that name a type.
 */
export type YieldBasis = 'field' | 'presence' | 'typed';

export interface YieldDefinition {
  id: string;
  harness: HarnessId;
  basis: YieldBasis;
  /** What is counted, worded to follow "share of": "assistant turns that carry token usage". */
  label: string;
  /** For `presence` out of every source, the record kind a source should hold. Unset when the tally counts the yield. */
  recordKind?: string;
}

export interface YieldRule {
  /** A pool is flagged when its rate is below its baseline by more than this. */
  margin: number;
  /** Consecutive versions are pooled until they hold this many opportunities. */
  minOpportunities: number;
}

/**
 * Set from the spread across six months of versions on one host: field and
 * typed rates stayed within 3 points of each other, presence rates within 30.
 */
export const YIELD_RULES: Record<YieldBasis, YieldRule> = {
  field: { margin: 0.1, minOpportunities: 50 },
  typed: { margin: 0.1, minOpportunities: 50 },
  presence: { margin: 0.5, minOpportunities: 20 },
};

/** A pool is compared with this many of the most recent pools that were not flagged. */
const BASELINE_POOLS = 3;

const field = (harness: HarnessId, id: string, label: string): YieldDefinition => ({ id, harness, basis: 'field', label });
const presence = (harness: HarnessId, recordKind: string, label: string): YieldDefinition => ({
  id: `presence.${recordKind}`, harness, basis: 'presence', label, recordKind,
});
const answered = (harness: HarnessId, recordKind: string, label: string): YieldDefinition => ({
  id: `presence.${recordKind}`, harness, basis: 'presence', label,
});
const typed = (harness: HarnessId): YieldDefinition => ({ id: 'typed', harness, basis: 'typed', label: 'lines that name a record type' });

export const YIELDS: readonly YieldDefinition[] = [
  field('claude', 'assistant.usage', 'assistant turns that carry token usage'),
  field('claude', 'assistant.message_id', 'assistant turns that carry the message id billing is deduplicated by'),
  field('claude', 'assistant.model', 'assistant turns that name their model'),
  field('claude', 'cache_write.split', 'cache writes that say how long they are kept'),
  field('claude', 'tool_use.result', 'tool calls with a result'),
  field('claude', 'spawn.child', 'subagent spawns whose result names the child'),
  field('claude', 'record.timestamp', 'conversation records with a usable time'),
  field('claude', 'record.cwd', 'conversation records that name their working directory'),
  presence('claude', 'assistant', 'transcripts with an assistant turn'),
  typed('claude'),
  field('codex', 'token_count.usage', 'token counts that carry totals'),
  field('codex', 'turn_context.model', 'turn contexts that name their model'),
  field('codex', 'tool_call.output', 'tool calls with an output'),
  field('codex', 'spawn.child', 'subagent spawns whose output names the child'),
  field('codex', 'record.timestamp', 'records with a usable time'),
  field('codex', 'session_meta.cwd', 'session headers that name their working directory'),
  presence('codex', 'session_meta', 'rollouts with a session header'),
  answered('codex', 'event_msg/token_count', 'rollouts the model answered in that hold a token count'),
  answered('codex', 'turn_context', 'rollouts the model answered in that hold a turn context'),
  typed('codex'),
  field('antigravity', 'transcript.created_at', 'transcript entries with a usable time'),
  field('antigravity', 'planner.model', 'planner responses that name their model'),
  typed('antigravity'),
];

/** One harness version's count for a yield. */
export interface YieldPoint {
  version: string;
  opportunities: number;
  hits: number;
}

/** Consecutive versions compared as one, because none alone holds enough opportunities. */
export interface YieldPool {
  from_version: string;
  to_version: string;
  opportunities: number;
  rate: number;
  /** Null when no earlier pool exists to compare with. */
  baseline_rate: number | null;
  dropped: boolean;
}

/**
 * `dropped`: the most recent pool is below its baseline. `insufficient_data`:
 * no pool holds enough opportunities yet. `unversioned`: the harness's records
 * name no version, so there is nothing to compare between.
 */
export type YieldStatus = 'ok' | 'dropped' | 'insufficient_data' | 'unversioned';

export interface YieldEvaluation {
  status: YieldStatus;
  pools: YieldPool[];
  /** The first version of the run of flagged pools that is still open. */
  dropped_since_version: string | null;
  /** Opportunities in the newest versions that do not yet fill a pool. */
  pending_opportunities: number;
}

const VERSION_NUMBERS = /^v?(\d+(?:\.\d+)*)(.*)$/;
const versionText = new Intl.Collator('en', { numeric: true });

/**
 * Order two harness versions oldest first: by their dotted numbers, a
 * prerelease before its release, and versions with no number before the rest.
 */
export function compareHarnessVersions(a: string, b: string): number {
  const left = VERSION_NUMBERS.exec(a);
  const right = VERSION_NUMBERS.exec(b);
  if (!left || !right) return left ? 1 : right ? -1 : versionText.compare(a, b);
  const leftNumbers = left[1].split('.').map(Number);
  const rightNumbers = right[1].split('.').map(Number);
  for (let i = 0; i < Math.max(leftNumbers.length, rightNumbers.length); i++) {
    const difference = (leftNumbers[i] ?? 0) - (rightNumbers[i] ?? 0);
    if (difference !== 0) return difference;
  }
  if (left[2] === right[2]) return 0;
  if (!left[2] || !right[2]) return left[2] ? -1 : 1;
  return versionText.compare(left[2], right[2]);
}

const RATE_TOLERANCE = 1e-9;

/** Judge a yield from its per-version counts, given oldest version first. */
export function evaluateYield(points: readonly YieldPoint[], rule: YieldRule): YieldEvaluation {
  const pools: YieldPool[] = [];
  const unflagged: Array<{ opportunities: number; hits: number }> = [];
  let open: { from: string; to: string; opportunities: number; hits: number } | null = null;
  for (const point of points) {
    if (point.opportunities <= 0) continue;
    open = open
      ? { from: open.from, to: point.version, opportunities: open.opportunities + point.opportunities, hits: open.hits + point.hits }
      : { from: point.version, to: point.version, opportunities: point.opportunities, hits: point.hits };
    if (open.opportunities < rule.minOpportunities) continue;
    const recent = unflagged.slice(-BASELINE_POOLS);
    const baseline = recent.length === 0
      ? null
      : recent.reduce((sum, pool) => sum + pool.hits, 0) / recent.reduce((sum, pool) => sum + pool.opportunities, 0);
    const rate = open.hits / open.opportunities;
    const dropped = baseline !== null && baseline - rate > rule.margin + RATE_TOLERANCE;
    pools.push({ from_version: open.from, to_version: open.to, opportunities: open.opportunities, rate, baseline_rate: baseline, dropped });
    if (!dropped) unflagged.push(open);
    open = null;
  }
  const pending_opportunities = open?.opportunities ?? 0;
  if (pools.length === 0) return { status: 'insufficient_data', pools, dropped_since_version: null, pending_opportunities };
  let since = pools.length;
  while (since > 0 && pools[since - 1].dropped) since--;
  return since === pools.length
    ? { status: 'ok', pools, dropped_since_version: null, pending_opportunities }
    : { status: 'dropped', pools, dropped_since_version: pools[since].from_version, pending_opportunities };
}
