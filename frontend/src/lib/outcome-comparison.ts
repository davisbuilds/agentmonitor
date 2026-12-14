import type { AnalyticsOutcomeComparison } from './api/client';

export interface UncomparedWork {
  belowThreshold: number;
  singleAgentOnly: number;
  unknownSize: number;
}

/**
 * What the selected pair left out of the comparison; null when it left nothing out.
 * The response's unknown-size total spans every agent, so only the pair's share counts.
 */
export function uncomparedWork(data: AnalyticsOutcomeComparison | null): UncomparedWork | null {
  if (!data) return null;
  const { baseline, comparison } = data.pair;
  const unknownOf = (agent: string) => data.unknown_size.by_agent[agent]?.prs ?? 0;
  const work = {
    belowThreshold: data.insufficient_cells.length,
    singleAgentOnly: data.single_agent_cells.length,
    unknownSize: unknownOf(baseline) + (comparison === baseline ? 0 : unknownOf(comparison)),
  };
  return work.belowThreshold > 0 || work.singleAgentOnly > 0 || work.unknownSize > 0 ? work : null;
}
