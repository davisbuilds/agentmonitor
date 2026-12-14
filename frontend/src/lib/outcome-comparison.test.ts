import { describe, expect, it } from 'vitest';
import type { AgentOutcomeStats, AnalyticsOutcomeComparison } from './api/client';
import { uncomparedWork } from './outcome-comparison';

const stats: AgentOutcomeStats = {
  prs: 3,
  median_usd: 4,
  p25_usd: 3,
  p75_usd: 5,
  mean_usd: 4,
  total_usd: 12,
  median_tokens: 4000,
  usd_per_mtok: 1000,
  zero_cost_prs: 0,
};

function comparison(overrides: Partial<AnalyticsOutcomeComparison> = {}): AnalyticsOutcomeComparison {
  return {
    pair: { baseline: 'claude', comparison: 'codex' },
    min_cell_prs: 3,
    total_attributed_merged_prs: 11,
    single_agent_prs: 11,
    mixed_agent: { prs: 0, share: 0, median_usd: null, total_usd: 0, by_agent_set: [] },
    unknown_size: { prs: 0, share: 0, median_usd: null, by_agent: {} },
    agents: [],
    summary: {
      status: 'comparable',
      reason: null,
      comparable_cells: 1,
      comparable_prs: { baseline: 3, comparison: 3, total: 6 },
      coverage: { comparable_share_of_baseline_prs: 1, comparable_share_of_comparison_prs: 1, comparable_share_of_pair_prs: 1 },
      controlled: {
        weighted_baseline_median_usd: 4,
        weighted_comparison_median_usd: 4,
        weighted_diff_usd: 0,
        weighted_ratio: 1,
        overlap_weighted_baseline_median_usd: 4,
        overlap_weighted_comparison_median_usd: 4,
        overlap_weighted_diff_usd: 0,
        overlap_weighted_ratio: 1,
      },
      raw_uncontrolled: { baseline_median_usd: 4, comparison_median_usd: 4, diff_usd: 0, ratio: 1 },
    },
    comparable_cells: [],
    insufficient_cells: [],
    single_agent_cells: [],
    filter: { date_from: null, date_to: null, project: null },
    coverage: {
      observable_share: 1,
      lookups: true,
      github_merged: null,
      github_linked: null,
      truncated_commit_lists: 0,
      membership: { github: 0, local: 0, none: 0 },
    },
    ...overrides,
  };
}

describe('uncompared work', () => {
  it('counts unknown-size pull requests from the selected pair only', () => {
    const data = comparison({
      unknown_size: {
        prs: 8,
        share: 0.5,
        median_usd: 3,
        by_agent: {
          antigravity: { prs: 5, median_usd: 2 },
          claude: { prs: 2, median_usd: 3 },
          codex: { prs: 1, median_usd: 4 },
        },
      },
    });
    expect(uncomparedWork(data)).toEqual({ belowThreshold: 0, singleAgentOnly: 0, unknownSize: 3 });
  });

  it("says nothing when only another agent's pull requests lack a size", () => {
    const data = comparison({
      unknown_size: { prs: 5, share: 0.3, median_usd: 2, by_agent: { antigravity: { prs: 5, median_usd: 2 } } },
    });
    expect(uncomparedWork(data)).toBeNull();
  });

  it('reports the pair-scoped cells beside the unknown-size count', () => {
    const data = comparison({
      pair: { baseline: 'codex', comparison: 'antigravity' },
      unknown_size: { prs: 4, share: 0.2, median_usd: 2, by_agent: { claude: { prs: 4, median_usd: 2 } } },
      insufficient_cells: [{ project: 'alpha', size_bucket: '<200', reason: 'below_min_cell_prs', baseline: stats, comparison: { ...stats, prs: 1 } }],
      single_agent_cells: [{ project: 'beta', size_bucket: '1000+', present_agent: 'codex', stats }],
    });
    expect(uncomparedWork(data)).toEqual({ belowThreshold: 1, singleAgentOnly: 1, unknownSize: 0 });
    expect(uncomparedWork(null)).toBeNull();
  });
});
