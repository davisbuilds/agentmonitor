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
  /** For `field`, where in the record the parser reads from. Only used to show a record's structure. */
  path?: readonly string[];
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

const field = (harness: HarnessId, id: string, label: string, path?: string): YieldDefinition => ({
  id, harness, basis: 'field', label, ...(path ? { path: path.split('.') } : {}),
});
const presence = (harness: HarnessId, recordKind: string, label: string): YieldDefinition => ({
  id: `presence.${recordKind}`, harness, basis: 'presence', label, recordKind,
});
const answered = (harness: HarnessId, recordKind: string, label: string): YieldDefinition => ({
  id: `presence.${recordKind}`, harness, basis: 'presence', label,
});
const typed = (harness: HarnessId): YieldDefinition => ({ id: 'typed', harness, basis: 'typed', label: 'lines that name a record type' });

export const YIELDS: readonly YieldDefinition[] = [
  field('claude', 'assistant.usage', 'assistant turns that carry token usage', 'message.usage.input_tokens'),
  field('claude', 'assistant.message_id', 'assistant turns that carry the message id billing is deduplicated by', 'message.id'),
  field('claude', 'assistant.model', 'assistant turns that name their model', 'message.model'),
  field('claude', 'cache_write.split', 'cache writes that say how long they are kept', 'message.usage.cache_creation.ephemeral_5m_input_tokens'),
  field('claude', 'tool_use.result', 'tool calls with a result'),
  field('claude', 'spawn.child', 'subagent spawns whose result names the child', 'toolUseResult.agentId'),
  field('claude', 'record.timestamp', 'conversation records with a usable time', 'timestamp'),
  field('claude', 'record.cwd', 'conversation records that name their working directory', 'cwd'),
  presence('claude', 'assistant', 'transcripts with an assistant turn'),
  typed('claude'),
  field('codex', 'token_count.usage', 'token counts that carry totals', 'payload.info.total_token_usage.input_tokens'),
  field('codex', 'turn_context.model', 'turn contexts that name their model', 'payload.model'),
  field('codex', 'tool_call.output', 'tool calls with an output', 'payload.output'),
  field('codex', 'spawn.child', 'subagent spawns whose output names the child', 'payload.output'),
  field('codex', 'record.timestamp', 'records with a usable time', 'timestamp'),
  field('codex', 'session_meta.cwd', 'session headers that name their working directory', 'payload.cwd'),
  presence('codex', 'session_meta', 'rollouts with a session header'),
  answered('codex', 'event_msg/token_count', 'rollouts the model answered in that hold a token count'),
  answered('codex', 'turn_context', 'rollouts the model answered in that hold a turn context'),
  typed('codex'),
  field('antigravity', 'transcript.created_at', 'transcript entries with a usable time', 'created_at'),
  field('antigravity', 'planner.model', 'planner responses that name their model', 'model'),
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
  /** The pool begins at a version whose fall was accepted, so it has no baseline and later pools are compared from it on. */
  accepted: boolean;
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
  /** What each accepted version came to on these counts, oldest version first. */
  accepted: AcceptedOutcome[];
  /** The pools the fall that is still open is compared with, oldest first. Empty when nothing is flagged. */
  baseline_versions: Array<{ from_version: string; to_version: string }>;
  /**
   * The version to name in an entry that accepts the open fall. Accepting it
   * leaves nothing flagged. It is the first such version whose own rate fell
   * and whose accepted level is the level the signal is at now, then the
   * first whose own rate fell, then the earliest. Null when nothing is flagged.
   */
  accept_at_version: string | null;
}

/**
 * `in_effect`: the fall is there and is not reported. `not_judged`: these
 * counts hold no version from that one on, or no baseline before it.
 * `no_fall`: judged, and nothing fell, so the entry changes no verdict.
 */
export type AcceptedState = 'in_effect' | 'not_judged' | 'no_fall';

export interface AcceptedOutcome {
  version: string;
  /** The version the entry was applied at: the accepted one, or the first later one in these counts. */
  at_version: string | null;
  state: AcceptedState;
  /**
   * The last version of the pool the entry accepted, and that pool's rate: the
   * level later versions are compared with. The pool takes in later versions
   * when the accepted one holds too few records to fill it, and a fall within
   * it is not told apart from the accepted one. Null until a pool holds it.
   */
  through_version: string | null;
  rate: number | null;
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

/** Whether a rate is below a baseline by more than a rule's margin. */
export function fallsShort(rate: number, baseline: number, rule: YieldRule): boolean {
  return baseline - rate > rule.margin + RATE_TOLERANCE;
}

interface Counts { opportunities: number; hits: number }

function pooled(points: readonly YieldPoint[], rule: YieldRule, accepted: boolean): { pools: YieldPool[]; baseline: number | null; open: Counts | null } {
  const pools: YieldPool[] = [];
  const unflagged: Counts[] = [];
  const baselineNow = () => {
    const recent = unflagged.slice(-BASELINE_POOLS);
    return recent.length === 0 ? null : recent.reduce((sum, pool) => sum + pool.hits, 0) / recent.reduce((sum, pool) => sum + pool.opportunities, 0);
  };
  let open: { from: string; to: string; opportunities: number; hits: number } | null = null;
  for (const point of points) {
    open = open
      ? { from: open.from, to: point.version, opportunities: open.opportunities + point.opportunities, hits: open.hits + point.hits }
      : { from: point.version, to: point.version, opportunities: point.opportunities, hits: point.hits };
    if (open.opportunities < rule.minOpportunities) continue;
    const baseline = baselineNow();
    const rate = open.hits / open.opportunities;
    const dropped = baseline !== null && fallsShort(rate, baseline, rule);
    pools.push({
      from_version: open.from, to_version: open.to, opportunities: open.opportunities, rate, baseline_rate: baseline, dropped,
      accepted: accepted && pools.length === 0,
    });
    if (!dropped) unflagged.push(open);
    open = null;
  }
  return { pools, baseline: baselineNow(), open };
}

function judge(seen: readonly YieldPoint[], rule: YieldRule, accepted: readonly string[]): Omit<YieldEvaluation, 'accept_at_version'> {
  const starts: number[] = [];
  const outcomes: AcceptedOutcome[] = [];
  for (const version of [...new Set(accepted)].sort(compareHarnessVersions)) {
    const at = seen.findIndex(point => compareHarnessVersions(point.version, version) >= 0);
    const at_version = at === -1 ? null : seen[at].version;
    let state: AcceptedState = 'not_judged';
    if (at !== -1 && starts.includes(at)) state = 'in_effect';
    else if (at !== -1) {
      const before = pooled(seen.slice(starts.at(-1) ?? 0, at), rule, false).baseline;
      const after = pooled(seen.slice(at), rule, false);
      const first = after.pools[0]?.rate ?? (after.open ? after.open.hits / after.open.opportunities : null);
      const fell = before !== null && first !== null && fallsShort(first, before, rule);
      if (fell) state = 'in_effect';
      else if (before !== null && after.pools.length > 0) state = 'no_fall';
      if (state === 'in_effect') starts.push(at);
    }
    outcomes.push({ version, at_version, state, through_version: null, rate: null });
  }
  const pools: YieldPool[] = [];
  let open: Counts | null = null;
  [0, ...starts].forEach((from, index, bounds) => {
    const segment = pooled(seen.slice(from, bounds[index + 1] ?? seen.length), rule, index > 0);
    pools.push(...segment.pools);
    open = segment.open;
  });
  const pending_opportunities = (open as Counts | null)?.opportunities ?? 0;
  for (const outcome of outcomes) {
    const pool = outcome.state === 'in_effect' ? pools.find(candidate => candidate.accepted && candidate.from_version === outcome.at_version) : undefined;
    if (pool) Object.assign(outcome, { through_version: pool.to_version, rate: pool.rate });
  }
  if (pools.length === 0) return { status: 'insufficient_data', pools, dropped_since_version: null, pending_opportunities, accepted: outcomes, baseline_versions: [] };
  let since = pools.length;
  while (since > 0 && pools[since - 1].dropped) since--;
  if (since === pools.length) return { status: 'ok', pools, dropped_since_version: null, pending_opportunities, accepted: outcomes, baseline_versions: [] };
  let segment = since;
  while (segment > 0 && !pools[segment].accepted) segment--;
  return {
    status: 'dropped', pools, dropped_since_version: pools[since].from_version, pending_opportunities, accepted: outcomes,
    baseline_versions: pools.slice(segment, since).filter(pool => !pool.dropped).slice(-BASELINE_POOLS)
      .map(pool => ({ from_version: pool.from_version, to_version: pool.to_version })),
  };
}

/**
 * Judge a yield from its per-version counts, given oldest version first.
 * `accepted` names the versions at which a fall was accepted: where one is in
 * effect, that version begins a pool with no baseline before it.
 */
export function evaluateYield(points: readonly YieldPoint[], rule: YieldRule, accepted: readonly string[] = []): YieldEvaluation {
  const seen = points.filter(point => point.opportunities > 0);
  const judged = judge(seen, rule, accepted);
  const since = judged.dropped_since_version;
  if (since === null) return { ...judged, accept_at_version: null };
  const baseline = judged.pools.find(pool => pool.dropped && pool.from_version === since)?.baseline_rate ?? null;
  const now = judged.pools[judged.pools.length - 1].rate;
  const clearing = seen.flatMap(point => {
    if (compareHarnessVersions(point.version, since) < 0) return [];
    const tried = judge(seen, rule, [...accepted, point.version]);
    return tried.status === 'dropped' ? [] : [{ point, level: tried.accepted.find(outcome => outcome.version === point.version)?.rate ?? null }];
  });
  // WHY: A healthy version too small to fill a pool is pooled into the fall after it, and accepting it would accept a level halfway down.
  const fell = clearing.filter(({ point }) => baseline !== null && fallsShort(point.hits / point.opportunities, baseline, rule));
  // WHY: A fall that partly recovered clears at its lowest version too, and accepting that level would hide a later fall from the level it is at now.
  const current = fell.find(({ level }) => level === null || !fallsShort(level, now, rule));
  return { ...judged, accept_at_version: (current ?? fell[0] ?? clearing[0])?.point.version ?? null };
}
