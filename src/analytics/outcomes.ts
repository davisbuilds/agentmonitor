/**
 * Cost per outcome, the parts that need no database: allocating cost along a
 * session's timeline, PR size buckets, and per-project estimates pooled toward
 * the overall figure. getAnalyticsOutcomes reads the rows these take.
 */

/** Where a minute of spend went, in the order every view lists them. */
export const OUTCOME_CLASSES = ['merged_pr', 'direct', 'other_landed', 'not_landed', 'nothing_after', 'unobservable'] as const;
export type OutcomeClass = typeof OUTCOME_CLASSES[number];
/** What a milestone came to: the classes a milestone can carry. */
export type MilestoneOutcome = Exclude<OutcomeClass, 'nothing_after' | 'unobservable'>;

/** A minute of spend in one root session (null: no session here to read it from). */
export interface CostMinute {
  root: string | null;
  /** The minute's start, epoch ms. */
  at: number;
  /** False when the root's sessions have no tool calls stored, so no milestone could be seen. */
  observable: boolean;
}

/** Something a root session produced: a credited commit, or a pull request it opened. */
export interface Milestone {
  root: string;
  at: number;
  outcome: MilestoneOutcome;
}

/**
 * Each minute's class and milestone under the "next" rule: the first milestone
 * of the same root at or after the minute's start. Work leads to output, so a
 * minute goes to what it led to; one with nothing after it is `nothing_after`.
 */
export function allocate<S extends Milestone>(minutes: CostMinute[], milestones: S[]): Array<{ outcome: OutcomeClass; milestone: S | null }> {
  const byRoot = new Map<string, S[]>();
  for (const milestone of milestones) {
    const list = byRoot.get(milestone.root);
    if (list) list.push(milestone);
    else byRoot.set(milestone.root, [milestone]);
  }
  for (const list of byRoot.values()) list.sort((a, b) => a.at - b.at);
  return minutes.map(minute => {
    if (minute.root === null || !minute.observable) return { outcome: 'unobservable', milestone: null };
    const list = byRoot.get(minute.root) ?? [];
    let low = 0;
    let high = list.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (list[mid].at < minute.at) low = mid + 1;
      else high = mid;
    }
    const milestone = list[low] ?? null;
    return milestone ? { outcome: milestone.outcome, milestone } : { outcome: 'nothing_after', milestone: null };
  });
}

/** Fixed buckets of lines changed, stable across ranges (quartiles would move with them). */
export const SIZE_BUCKETS = ['<200', '200-499', '500-999', '1000+'] as const;
export type SizeBucket = typeof SIZE_BUCKETS[number];

export function sizeBucket(lines: number): SizeBucket {
  if (lines < 200) return '<200';
  if (lines < 500) return '200-499';
  if (lines < 1000) return '500-999';
  return '1000+';
}

/** The q-quantile of ascending values, interpolating linearly between ranks. */
export function quantile(sorted: number[], q: number): number {
  const rank = (sorted.length - 1) * q;
  const below = Math.floor(rank);
  const above = Math.min(below + 1, sorted.length - 1);
  return sorted[below] + (sorted[above] - sorted[below]) * (rank - below);
}

const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
/** Sample variance (n - 1). */
const variance = (values: number[]) => {
  const center = mean(values);
  return values.reduce((sum, value) => sum + (value - center) ** 2, 0) / (values.length - 1);
};
/** τ²'s floor: no between-project spread to measure still leaves each project its own weight. */
const MIN_BETWEEN_VARIANCE = 1e-6;

export interface PooledProject {
  project: string;
  prs: number;
  median_usd: number;
  /** The project's typical cost, pulled toward the overall one as far as its few PRs warrant. */
  pooled_usd: number;
}

/**
 * Per-project cost per PR with partial pooling. Most spread is between PRs in
 * one project, so a project's own figure on a few PRs says little: its mean
 * log cost is shrunk toward the overall mean by τ²/(τ² + σ²/n), with σ² the
 * within-project variance and τ² the between-project variance by method of
 * moments (floored, so a single project keeps its own figure). Costs must be
 * positive.
 */
export function poolProjects(groups: Array<{ project: string; costs: number[] }>): PooledProject[] {
  const logs = groups.map(group => group.costs.map(Math.log));
  const all = logs.flat();
  const grand = mean(all);
  const spread = logs.filter(values => values.length > 1).map(variance);
  const within = spread.length > 0 ? mean(spread) : 0;
  const between = logs.length > 1
    ? Math.max(variance(logs.map(mean)) - mean(logs.map(values => within / values.length)), MIN_BETWEEN_VARIANCE)
    : MIN_BETWEEN_VARIANCE;
  return groups.map((group, index) => {
    const own = mean(logs[index]);
    const weight = between / (between + within / logs[index].length);
    return {
      project: group.project,
      prs: group.costs.length,
      median_usd: quantile([...group.costs].sort((a, b) => a - b), 0.5),
      pooled_usd: Math.exp(weight * own + (1 - weight) * grand),
    };
  });
}

export interface OutcomePullRequestRecord {
  project: string;
  size_bucket: SizeBucket | null;
  usd: number;
  tokens: number;
  agents: string[];
}

export interface AgentOutcomeStats {
  prs: number;
  median_usd: number | null;
  p25_usd: number | null;
  p75_usd: number | null;
  mean_usd: number | null;
  total_usd: number;
  median_tokens: number | null;
  usd_per_mtok: number | null;
  zero_cost_prs: number;
}

export interface AgentOverallSummary extends AgentOutcomeStats {
  agent: string;
  sized_prs: number;
  unknown_size_prs: number;
}

export interface ComparableOutcomeCell {
  project: string;
  size_bucket: SizeBucket;
  baseline: AgentOutcomeStats;
  comparison: AgentOutcomeStats;
  median_diff_usd: number;
  median_ratio: number | null;
  combined_prs: number;
  combined_weight: number;
  overlap_weight: number;
}

export interface InsufficientOutcomeCell {
  project: string;
  size_bucket: SizeBucket;
  reason: 'below_min_cell_prs';
  baseline: AgentOutcomeStats;
  comparison: AgentOutcomeStats;
}

export interface SingleAgentOutcomeCell {
  project: string;
  size_bucket: SizeBucket;
  present_agent: string;
  stats: AgentOutcomeStats;
}

export interface OutcomeComparisonSummary {
  status: 'comparable' | 'insufficient_overlap';
  reason: string | null;
  comparable_cells: number;
  comparable_prs: {
    baseline: number;
    comparison: number;
    total: number;
  };
  coverage: {
    comparable_share_of_baseline_prs: number | null;
    comparable_share_of_comparison_prs: number | null;
    comparable_share_of_pair_prs: number | null;
  };
  controlled: {
    weighted_baseline_median_usd: number | null;
    weighted_comparison_median_usd: number | null;
    weighted_diff_usd: number | null;
    weighted_ratio: number | null;
    overlap_weighted_baseline_median_usd: number | null;
    overlap_weighted_comparison_median_usd: number | null;
    overlap_weighted_diff_usd: number | null;
    overlap_weighted_ratio: number | null;
  };
  raw_uncontrolled: {
    baseline_median_usd: number | null;
    comparison_median_usd: number | null;
    diff_usd: number | null;
    ratio: number | null;
  };
}

export interface OutcomeComparisonResult {
  pair: { baseline: string; comparison: string };
  min_cell_prs: number;
  total_attributed_merged_prs: number;
  single_agent_prs: number;
  mixed_agent: {
    prs: number;
    share: number | null;
    median_usd: number | null;
    total_usd: number;
    by_agent_set: Array<{ agents: string[]; prs: number; median_usd: number | null }>;
  };
  unknown_size: {
    prs: number;
    share: number | null;
    median_usd: number | null;
    by_agent: Record<string, { prs: number; median_usd: number | null }>;
  };
  agents: AgentOverallSummary[];
  summary: OutcomeComparisonSummary;
  comparable_cells: ComparableOutcomeCell[];
  insufficient_cells: InsufficientOutcomeCell[];
  single_agent_cells: SingleAgentOutcomeCell[];
}

export interface OutcomeComparisonOptions {
  baseline?: string;
  comparison?: string;
  minCellPrs?: number;
}

export interface OutcomeComparisonReport extends OutcomeComparisonResult {
  filter: {
    date_from: string | null;
    date_to: string | null;
    project: string | null;
  };
  coverage: {
    observable_share: number | null;
    lookups: boolean;
    github_merged: number | null;
    github_linked: number | null;
    truncated_commit_lists: number;
    membership: { github: number; local: number; none: number };
  };
}

const roundUsd = (value: number) => Math.round(value * 1e6) / 1e6;
const roundRatio = (value: number) => Math.round(value * 10_000) / 10_000;

function computeAgentOutcomeStats(items: OutcomePullRequestRecord[]): AgentOutcomeStats {
  if (items.length === 0) {
    return {
      prs: 0,
      median_usd: null,
      p25_usd: null,
      p75_usd: null,
      mean_usd: null,
      total_usd: 0,
      median_tokens: null,
      usd_per_mtok: null,
      zero_cost_prs: 0,
    };
  }
  const sortedUsd = items.map(item => item.usd).sort((a, b) => a - b);
  const sortedTokens = items.map(item => item.tokens).sort((a, b) => a - b);
  const totalUsd = items.reduce((sum, item) => sum + item.usd, 0);
  const totalTokens = items.reduce((sum, item) => sum + item.tokens, 0);
  return {
    prs: items.length,
    median_usd: roundUsd(quantile(sortedUsd, 0.5)),
    p25_usd: roundUsd(quantile(sortedUsd, 0.25)),
    p75_usd: roundUsd(quantile(sortedUsd, 0.75)),
    mean_usd: roundUsd(totalUsd / items.length),
    total_usd: roundUsd(totalUsd),
    median_tokens: Math.round(quantile(sortedTokens, 0.5)),
    usd_per_mtok: totalTokens > 0 ? roundUsd((totalUsd / totalTokens) * 1_000_000) : null,
    zero_cost_prs: items.filter(item => item.usd <= 0).length,
  };
}

function sizeBucketOrder(bucket: SizeBucket): number {
  return SIZE_BUCKETS.indexOf(bucket);
}

export function compareAgentOutcomes(
  records: OutcomePullRequestRecord[],
  options: OutcomeComparisonOptions = {},
): OutcomeComparisonResult {
  const baseline = options.baseline ?? 'claude';
  const comparison = options.comparison ?? 'codex';
  if (baseline === comparison) {
    throw new Error(`Outcome comparison requires two distinct agents, got ${baseline}`);
  }
  const minCellPrs = Math.max(1, Math.floor(options.minCellPrs ?? 3));

  const normalized = records
    .map(record => ({ ...record, agents: [...new Set(record.agents)].sort() }))
    .filter(record => record.agents.length > 0);
  const mixedRecords = normalized.filter(record => record.agents.length > 1);
  const singleRecords = normalized.filter(record => record.agents.length === 1);
  const total = normalized.length;

  const mixedBySet = new Map<string, { agents: string[]; records: OutcomePullRequestRecord[] }>();
  for (const record of mixedRecords) {
    const key = record.agents.join('+');
    let group = mixedBySet.get(key);
    if (!group) mixedBySet.set(key, group = { agents: record.agents, records: [] });
    group.records.push(record);
  }
  const mixedStats = computeAgentOutcomeStats(mixedRecords);

  const unknownSizeRecords = singleRecords.filter(record => record.size_bucket === null);
  const unknownSizeByAgent = new Map<string, OutcomePullRequestRecord[]>();
  for (const record of unknownSizeRecords) {
    const agent = record.agents[0];
    const list = unknownSizeByAgent.get(agent);
    if (list) list.push(record);
    else unknownSizeByAgent.set(agent, [record]);
  }
  const unknownSizeStats = computeAgentOutcomeStats(unknownSizeRecords);

  const recordsByAgent = new Map<string, OutcomePullRequestRecord[]>();
  for (const record of singleRecords) {
    const agent = record.agents[0];
    const list = recordsByAgent.get(agent);
    if (list) list.push(record);
    else recordsByAgent.set(agent, [record]);
  }
  const agents: AgentOverallSummary[] = [...recordsByAgent.entries()]
    .map(([agent, list]) => {
      const unknownCount = list.filter(record => record.size_bucket === null).length;
      return {
        agent,
        sized_prs: list.length - unknownCount,
        unknown_size_prs: unknownCount,
        ...computeAgentOutcomeStats(list),
      };
    })
    .sort((a, b) => b.prs - a.prs || a.agent.localeCompare(b.agent));

  const cellBuckets = new Map<string, {
    project: string;
    size_bucket: SizeBucket;
    baseline: OutcomePullRequestRecord[];
    comparison: OutcomePullRequestRecord[];
  }>();
  for (const record of singleRecords) {
    if (record.size_bucket === null) continue;
    const agent = record.agents[0];
    if (agent !== baseline && agent !== comparison) continue;
    const key = `${record.project}\0${record.size_bucket}`;
    let cell = cellBuckets.get(key);
    if (!cell) {
      cell = { project: record.project, size_bucket: record.size_bucket, baseline: [], comparison: [] };
      cellBuckets.set(key, cell);
    }
    if (agent === baseline) cell.baseline.push(record);
    else cell.comparison.push(record);
  }

  const rawComparable: Array<{
    project: string;
    size_bucket: SizeBucket;
    baseline: AgentOutcomeStats;
    comparison: AgentOutcomeStats;
    combinedPrs: number;
    overlapScore: number;
  }> = [];
  const insufficientCells: InsufficientOutcomeCell[] = [];
  const singleAgentCells: SingleAgentOutcomeCell[] = [];

  for (const cell of cellBuckets.values()) {
    const baselineStats = computeAgentOutcomeStats(cell.baseline);
    const comparisonStats = computeAgentOutcomeStats(cell.comparison);
    if (baselineStats.prs >= minCellPrs && comparisonStats.prs >= minCellPrs) {
      const combinedPrs = baselineStats.prs + comparisonStats.prs;
      rawComparable.push({
        project: cell.project,
        size_bucket: cell.size_bucket,
        baseline: baselineStats,
        comparison: comparisonStats,
        combinedPrs,
        overlapScore: (baselineStats.prs * comparisonStats.prs) / combinedPrs,
      });
    } else if (baselineStats.prs > 0 && comparisonStats.prs > 0) {
      insufficientCells.push({
        project: cell.project,
        size_bucket: cell.size_bucket,
        reason: 'below_min_cell_prs',
        baseline: baselineStats,
        comparison: comparisonStats,
      });
    } else if (baselineStats.prs > 0 || comparisonStats.prs > 0) {
      const presentAgent = baselineStats.prs > 0 ? baseline : comparison;
      singleAgentCells.push({
        project: cell.project,
        size_bucket: cell.size_bucket,
        present_agent: presentAgent,
        stats: baselineStats.prs > 0 ? baselineStats : comparisonStats,
      });
    }
  }

  rawComparable.sort((a, b) =>
    b.combinedPrs - a.combinedPrs
    || a.project.localeCompare(b.project)
    || sizeBucketOrder(a.size_bucket) - sizeBucketOrder(b.size_bucket));
  insufficientCells.sort((a, b) =>
    (b.baseline.prs + b.comparison.prs) - (a.baseline.prs + a.comparison.prs)
    || a.project.localeCompare(b.project)
    || sizeBucketOrder(a.size_bucket) - sizeBucketOrder(b.size_bucket));
  singleAgentCells.sort((a, b) =>
    b.stats.prs - a.stats.prs
    || a.project.localeCompare(b.project)
    || sizeBucketOrder(a.size_bucket) - sizeBucketOrder(b.size_bucket));

  const totalCombined = rawComparable.reduce((sum, cell) => sum + cell.combinedPrs, 0);
  const totalOverlap = rawComparable.reduce((sum, cell) => sum + cell.overlapScore, 0);

  const comparableCells: ComparableOutcomeCell[] = rawComparable.map(cell => {
    const baseMedian = cell.baseline.median_usd as number;
    const compMedian = cell.comparison.median_usd as number;
    return {
      project: cell.project,
      size_bucket: cell.size_bucket,
      baseline: cell.baseline,
      comparison: cell.comparison,
      median_diff_usd: roundUsd(compMedian - baseMedian),
      median_ratio: baseMedian > 0 ? roundRatio(compMedian / baseMedian) : null,
      combined_prs: cell.combinedPrs,
      combined_weight: roundRatio(cell.combinedPrs / totalCombined),
      overlap_weight: roundRatio(cell.overlapScore / totalOverlap),
    };
  });

  const baselineAll = recordsByAgent.get(baseline) ?? [];
  const comparisonAll = recordsByAgent.get(comparison) ?? [];
  const baselineOverall = computeAgentOutcomeStats(baselineAll);
  const comparisonOverall = computeAgentOutcomeStats(comparisonAll);
  const comparableBaselinePrs = rawComparable.reduce((sum, cell) => sum + cell.baseline.prs, 0);
  const comparableComparisonPrs = rawComparable.reduce((sum, cell) => sum + cell.comparison.prs, 0);
  const totalPairPrs = baselineAll.length + comparisonAll.length;

  let controlled: OutcomeComparisonSummary['controlled'] = {
    weighted_baseline_median_usd: null,
    weighted_comparison_median_usd: null,
    weighted_diff_usd: null,
    weighted_ratio: null,
    overlap_weighted_baseline_median_usd: null,
    overlap_weighted_comparison_median_usd: null,
    overlap_weighted_diff_usd: null,
    overlap_weighted_ratio: null,
  };

  if (rawComparable.length > 0) {
    let wBase = 0;
    let wComp = 0;
    let oBase = 0;
    let oComp = 0;
    for (const cell of rawComparable) {
      const cw = cell.combinedPrs / totalCombined;
      const ow = cell.overlapScore / totalOverlap;
      const bm = cell.baseline.median_usd as number;
      const cm = cell.comparison.median_usd as number;
      wBase += cw * bm;
      wComp += cw * cm;
      oBase += ow * bm;
      oComp += ow * cm;
    }
    controlled = {
      weighted_baseline_median_usd: roundUsd(wBase),
      weighted_comparison_median_usd: roundUsd(wComp),
      weighted_diff_usd: roundUsd(wComp - wBase),
      weighted_ratio: wBase > 0 ? roundRatio(wComp / wBase) : null,
      overlap_weighted_baseline_median_usd: roundUsd(oBase),
      overlap_weighted_comparison_median_usd: roundUsd(oComp),
      overlap_weighted_diff_usd: roundUsd(oComp - oBase),
      overlap_weighted_ratio: oBase > 0 ? roundRatio(oComp / oBase) : null,
    };
  }

  const rawBase = baselineOverall.median_usd;
  const rawComp = comparisonOverall.median_usd;
  const rawUncontrolled: OutcomeComparisonSummary['raw_uncontrolled'] = {
    baseline_median_usd: rawBase,
    comparison_median_usd: rawComp,
    diff_usd: rawBase !== null && rawComp !== null ? roundUsd(rawComp - rawBase) : null,
    ratio: rawBase !== null && rawComp !== null && rawBase > 0 ? roundRatio(rawComp / rawBase) : null,
  };

  const summary: OutcomeComparisonSummary = {
    status: comparableCells.length > 0 ? 'comparable' : 'insufficient_overlap',
    reason: comparableCells.length > 0
      ? null
      : `No (project, size_bucket) cell has at least ${minCellPrs} single-agent merged PRs for both ${baseline} and ${comparison}`,
    comparable_cells: comparableCells.length,
    comparable_prs: {
      baseline: comparableBaselinePrs,
      comparison: comparableComparisonPrs,
      total: comparableBaselinePrs + comparableComparisonPrs,
    },
    coverage: {
      comparable_share_of_baseline_prs: baselineAll.length > 0 ? roundRatio(comparableBaselinePrs / baselineAll.length) : null,
      comparable_share_of_comparison_prs: comparisonAll.length > 0 ? roundRatio(comparableComparisonPrs / comparisonAll.length) : null,
      comparable_share_of_pair_prs: totalPairPrs > 0 ? roundRatio((comparableBaselinePrs + comparableComparisonPrs) / totalPairPrs) : null,
    },
    controlled,
    raw_uncontrolled: rawUncontrolled,
  };

  return {
    pair: { baseline, comparison },
    min_cell_prs: minCellPrs,
    total_attributed_merged_prs: total,
    single_agent_prs: singleRecords.length,
    mixed_agent: {
      prs: mixedRecords.length,
      share: total > 0 ? roundRatio(mixedRecords.length / total) : null,
      median_usd: mixedStats.median_usd,
      total_usd: mixedStats.total_usd,
      by_agent_set: [...mixedBySet.values()]
        .map(group => ({
          agents: group.agents,
          prs: group.records.length,
          median_usd: computeAgentOutcomeStats(group.records).median_usd,
        }))
        .sort((a, b) => b.prs - a.prs || a.agents.join('+').localeCompare(b.agents.join('+'))),
    },
    unknown_size: {
      prs: unknownSizeRecords.length,
      share: singleRecords.length > 0 ? roundRatio(unknownSizeRecords.length / singleRecords.length) : null,
      median_usd: unknownSizeStats.median_usd,
      by_agent: Object.fromEntries(
        [...unknownSizeByAgent.entries()]
          .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
          .map(([agent, list]) => [agent, { prs: list.length, median_usd: computeAgentOutcomeStats(list).median_usd }]),
      ),
    },
    agents,
    summary,
    comparable_cells: comparableCells,
    insufficient_cells: insufficientCells,
    single_agent_cells: singleAgentCells,
  };
}
