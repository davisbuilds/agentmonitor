import assert from 'node:assert/strict';

export const scenarios = [
  {
    id: 'live-session',
    description: 'Synthetic transcript → compiled watcher/projection → API → live browser update without reload',
    route: '/app/#monitor?session=',
    fixture: 'claude-live-v1',
    checks: ['initial-api', 'initial-browser', 'updated-api', 'updated-browser'],
    limits: ['Claude JSONL only; no external harness hooks, provider authentication, or installed-service checks'],
  },
  {
    id: 'usage',
    description: 'Known usage totals → compiled API → browser cards and project filter; separate API and UI timings',
    route: '/app/#analytics?view=usage&from=2026-07-01&to=2026-07-31',
    fixture: 'usage-1000-v1',
    checks: ['totals-api', 'totals-browser', 'filtered-api', 'filtered-browser'],
    limits: ['Synthetic 1,000-event fixture; timings are observations, not a production performance guarantee'],
  },
  {
    id: 'antigravity-live',
    description: 'Antigravity SQLite WAL + transcript + summaries → compiled watcher/importer → Sessions, Search, Live, Usage, and live WAL browser update without reload',
    route: '/app/#sessions',
    fixture: 'antigravity-live-v1',
    checks: ['sessions-and-detail', 'search', 'usage-initial', 'live-initial', 'wal-updated-api', 'wal-updated-browser'],
    limits: ['Synthetic Antigravity SQLite WAL + transcript + summaries fixture; no agy CLI binary, quota polling, or installed-service checks'],
  },
  {
    id: 'harness-drift',
    description: 'A record kind no parser knows per harness, a version whose turns lose their token usage, live sessions that leave no transcript, and an OTEL event name no parser maps → compiled tally → health and report API → `amon drift report` → header notice without reload',
    route: '/app/#monitor',
    fixture: 'harness-drift-v1',
    checks: ['no-finding-for-new-keys', 'claude-unknown-kind', 'codex-unknown-kind', 'antigravity-unknown-kind', 'claude-yield-drop', 'claude-transcripts-missing', 'codex-dropped-input', 'triage-report', 'notice-details'],
    limits: ['The host runs the compiled tally, stores the ingest counts and pushes the stats snapshot on request; the server\'s own schedule for each is not exercised', 'Runs once per session: a second run in the same session fails its first check'],
  },
] as const;

export type Scenario = typeof scenarios[number]['id'];
export type Check = { name: string; status: 'passed' | 'failed' | 'not_run'; detail?: string };
export const usageExpected = {
  all: { total_usage_events: 1000, total_input_tokens: 100000, total_output_tokens: 20000, total_cost_usd: 10 },
  alpha: { total_usage_events: 600, total_input_tokens: 60000, total_output_tokens: 12000, total_cost_usd: 6 },
};
export const antigravityUsageExpected = {
  initial: { total_usage_events: 1, total_input_tokens: 100000, total_output_tokens: 10000, total_cost_usd: 0.45 },
  updated: { total_usage_events: 2, total_input_tokens: 200000, total_output_tokens: 20000, total_cost_usd: 0.9 },
};

export function scenarioById(id: string) {
  const scenario = scenarios.find(entry => entry.id === id);
  if (!scenario) throw new Error(`Unknown scenario: ${id}. Use list.`);
  return scenario;
}

export function assertUsage(actual: unknown, expected: typeof usageExpected.all): void {
  assert.ok(actual && typeof actual === 'object', 'Missing usage summary');
  for (const [key, value] of Object.entries(expected)) {
    assert.equal((actual as Record<string, unknown>)[key], value, `Usage ${key}`);
  }
}
