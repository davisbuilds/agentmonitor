import { test, expect, type Page } from '@playwright/test';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type { Server } from 'node:http';
import { useIsolatedDb } from './isolated-db.js';

let tempDir = '';
let baseUrl = '';
let server: Server;
/* eslint-disable @typescript-eslint/consistent-type-imports */
let closeDb: typeof import('../src/db/connection.js').closeDb;
let setInsightProviderConfigForTests: typeof import('../src/insights/service.js').setInsightProviderConfigForTests;
let getDb: typeof import('../src/db/connection.js').getDb;
/* eslint-enable @typescript-eslint/consistent-type-imports */

const NO_KEYS = {
  openai: { apiKey: null },
  anthropic: { apiKey: null },
  gemini: { apiKey: null },
} as const;

test.beforeAll(async () => {
  const builtIndex = path.join(process.cwd(), 'frontend', 'dist', 'index.html');
  if (!fs.existsSync(builtIndex)) {
    throw new Error('frontend/dist/index.html is missing. Run `pnpm build` before Playwright tests.');
  }

  tempDir = await useIsolatedDb('agentmonitor-e2e-analytics-views-');

  const { initSchema } = await import('../src/db/schema.js');
  ({ closeDb } = await import('../src/db/connection.js'));
  ({ setInsightProviderConfigForTests } = await import('../src/insights/service.js'));
  const { createApp } = await import('../src/app.js');

  initSchema();
  ({ getDb } = await import('../src/db/connection.js'));
  getDb().prepare(`
    INSERT INTO browsing_sessions (
      id, project, agent, first_message, started_at, message_count, user_message_count,
      live_status, integration_mode, fidelity, capabilities_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'e2e-analytics-views-session',
    'alpha',
    'claude',
    'Seeded analytics session',
    new Date().toISOString(),
    4,
    2,
    'ended',
    'claude-jsonl',
    'full',
    JSON.stringify({ history: 'full', search: 'full', tool_analytics: 'full', live_items: 'full' }),
  );
  const app = createApp();
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to resolve Playwright test server address');
  }
  baseUrl = `http://127.0.0.1:${address.port}`;
});

test.afterAll(async () => {
  setInsightProviderConfigForTests?.(null);
  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function subTab(page: Page, name: string) {
  return page.getByRole('button', { name, exact: true });
}

// WHY: Override the server process’s provider configuration so ambient operator credentials cannot
// influence the fixture.
test('Insights is hidden and its deep link falls back to Overview without an API key', async ({ page }) => {
  setInsightProviderConfigForTests(NO_KEYS);

  const status = page.waitForResponse(res => new URL(res.url()).pathname === '/api/v2/insights');
  await page.goto(`${baseUrl}/app/#analytics`);
  // WHY: Wait for the status response and another rendered tab so the absence check cannot pass before
  // the page loads.
  await expect(subTab(page, 'Quality')).toBeVisible();
  await status;
  await expect(subTab(page, 'Insights')).toHaveCount(0);

  const fresh = await page.context().newPage();
  await fresh.goto(`${baseUrl}/app/#analytics?view=insights&kind=usage`);
  await expect(fresh).not.toHaveURL(/view=insights/);
  await expect(subTab(fresh, 'Overview')).toHaveAttribute('aria-pressed', 'true');
  await expect(fresh.getByRole('heading', { name: 'Tool Usage' })).toBeVisible();
  await expect(fresh.getByRole('button', { name: 'Generate Insight' })).toHaveCount(0);
});

test('Insights appears once any provider has an API key', async ({ page }) => {
  setInsightProviderConfigForTests({ ...NO_KEYS, gemini: { apiKey: 'test-gemini-key' } });

  await page.goto(`${baseUrl}/app/#analytics`);
  await expect(subTab(page, 'Insights')).toBeVisible();

  const fresh = await page.context().newPage();
  await fresh.goto(`${baseUrl}/app/#analytics?view=insights`);
  await expect(fresh).toHaveURL(/view=insights/);
  await expect(subTab(fresh, 'Insights')).toHaveAttribute('aria-pressed', 'true');
  await expect(fresh.getByRole('button', { name: 'Generate Insight' })).toBeVisible();
});

test('a link that names an unknown provider still opens Insights', async ({ page }) => {
  setInsightProviderConfigForTests({ ...NO_KEYS, gemini: { apiKey: 'test-gemini-key' } });
  await page.goto(`${baseUrl}/app/#analytics?view=insights&provider=unknown&model=test`);
  await expect(page.getByRole('heading', { name: 'Saved Insights' })).toBeVisible();
  await expect(page.getByText(/Insight generation requires .*OPENAI_API_KEY/)).toBeVisible();
});

test('every sub-view tab stays reachable on a phone without widening the page', async ({ page }) => {
  setInsightProviderConfigForTests({ ...NO_KEYS, gemini: { apiKey: 'test-gemini-key' } });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${baseUrl}/app/#analytics`);
  await expect(subTab(page, 'Insights')).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBe(0);
  await subTab(page, 'Quality').click();
  await expect(page).toHaveURL(/view=quality/);
});

function daysAgo(days: number): string {
  const date = new Date();
  date.setDate(date.getDate() - days);
  return date.toISOString().slice(0, 10);
}

function saveInsight(title: string): number | bigint {
  return getDb().prepare(`
    INSERT INTO insights (
      kind, title, prompt, content, date_from, date_to, project, agent, provider, model,
      analytics_summary_json, analytics_coverage_json, usage_summary_json, usage_coverage_json, input_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'overview',
    title,
    null,
    'Saved insight body.',
    daysAgo(7),
    daysAgo(3),
    null,
    null,
    'openai',
    'gpt-5-mini',
    JSON.stringify({ total_sessions: 1, total_messages: 4 }),
    JSON.stringify({ included_sessions: 1, matching_sessions: 1, note: '' }),
    JSON.stringify({ total_usage_events: 0, total_cost_usd: 0 }),
    JSON.stringify({ usage_events: 0, matching_events: 0, note: '' }),
    JSON.stringify({ analytics_activity: [] }),
  ).lastInsertRowid;
}

test('saved insights stay readable without an API key, with generation disabled', async ({ page }) => {
  setInsightProviderConfigForTests(NO_KEYS);
  const title = 'Insight saved under an earlier key';
  const id = saveInsight(title);

  try {
    const generateRequests: string[] = [];
    page.context().on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/v2/insights/generate') generateRequests.push(request.method());
    });

    await page.goto(`${baseUrl}/app/#analytics`);
    await expect(subTab(page, 'Insights')).toBeVisible();

    const fresh = await page.context().newPage();
    await fresh.goto(`${baseUrl}/app/#analytics?view=insights`);
    await expect(subTab(fresh, 'Insights')).toHaveAttribute('aria-pressed', 'true');
    await expect(fresh.getByText(title).first()).toBeVisible();
    await expect(fresh.getByRole('button', { name: 'Generate Insight' })).toBeDisabled();

    const listLoaded = fresh.waitForResponse(res => {
      const url = new URL(res.url());
      return url.pathname === '/api/v2/insights' && url.searchParams.get('kind') === 'workflow';
    });
    await fresh.locator('select:has(option[value="workflow"])').selectOption('workflow');
    await listLoaded;
    await expect(fresh.getByText('No saved insights for the current filters.')).toBeVisible();
    await expect(fresh).toHaveURL(/view=insights/);
    await expect(subTab(fresh, 'Insights')).toHaveAttribute('aria-pressed', 'true');
    await expect(fresh.getByRole('button', { name: 'Generate Insight' })).toBeDisabled();
    expect(generateRequests).toEqual([]);
  } finally {
    getDb().prepare('DELETE FROM insights WHERE id = ?').run(id);
  }
});

test('deleting the final saved insight without an API key drops Insights', async ({ page }) => {
  setInsightProviderConfigForTests(NO_KEYS);
  const title = 'Final saved insight, deleted here';
  const id = saveInsight(title);

  try {
    await page.goto(`${baseUrl}/app/#analytics?view=insights`);
    await expect(page.getByText(title).first()).toBeVisible();
    await expect(page.getByRole('button', { name: 'Generate Insight' })).toBeDisabled();

    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(page).not.toHaveURL(/view=insights/);
    await expect(subTab(page, 'Overview')).toHaveAttribute('aria-pressed', 'true');
    await expect(subTab(page, 'Insights')).toHaveCount(0);
  } finally {
    getDb().prepare('DELETE FROM insights WHERE id = ?').run(id);
  }
});

test('a refresh after the final saved insight is removed elsewhere drops Insights', async ({ page }) => {
  setInsightProviderConfigForTests(NO_KEYS);
  const title = 'Final saved insight, removed elsewhere';
  const id = saveInsight(title);

  try {
    await page.goto(`${baseUrl}/app/#analytics?view=insights`);
    await expect(page.getByText(title).first()).toBeVisible();

    getDb().prepare('DELETE FROM insights WHERE id = ?').run(id);
    await page.getByRole('button', { name: 'Refresh', exact: true }).first().click();
    await expect(page).not.toHaveURL(/view=insights/);
    await expect(subTab(page, 'Overview')).toHaveAttribute('aria-pressed', 'true');
    await expect(subTab(page, 'Insights')).toHaveCount(0);
  } finally {
    getDb().prepare('DELETE FROM insights WHERE id = ?').run(id);
  }
});

test('Overview leaves top sessions to Usage and skill panels to Skills', async ({ page }) => {
  const requestedPaths: string[] = [];
  page.on('request', (request) => {
    requestedPaths.push(new URL(request.url()).pathname);
  });

  await page.goto(`${baseUrl}/app/#analytics`);
  // WHY: Observe an Overview request before making assertions about the requests a view does not send.
  await expect(page.getByRole('heading', { name: 'Tool Usage' })).toBeVisible();
  await expect.poll(() => requestedPaths.includes('/api/v2/analytics/summary')).toBe(true);
  await expect(page.getByRole('heading', { name: 'Top Sessions' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Raw skill invocation volume' })).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Skill consultations' })).toHaveCount(0);
  expect(requestedPaths).not.toContain('/api/v2/analytics/top-sessions');
  expect(requestedPaths).not.toContain('/api/v2/analytics/skills/daily');

  await subTab(page, 'Usage').click();
  await expect(page.getByRole('heading', { name: 'Top Sessions' })).toHaveCount(1);

  await subTab(page, 'Skills').click();
  await expect(page.getByRole('heading', { name: 'Raw skill invocation volume' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Skill consultation explorer' })).toBeVisible();
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export CSV' }).click();
  expect((await download).suggestedFilename()).toMatch(/^agentmonitor-skills-.*\.csv$/);
});

test('Top Sessions keeps the cost beside the session, however long its details run', async ({ page }) => {
  // WHY: Use a long project name to exercise the card’s overflow protection.
  const usage = getDb().prepare(`INSERT INTO events (session_id, agent_type, event_type, model, project, tokens_in, cost_usd, client_timestamp, source)
    VALUES ('e2e-analytics-views-session', 'claude_code', 'llm_response', 'claude-opus-5-5', 'a-project-whose-name-runs-on-and-on', 1000, 1.5, ?, 'import')`);
  const id = usage.run(new Date().toISOString()).lastInsertRowid;
  try {
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${baseUrl}/app/#analytics?view=usage`);
      const panel = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Top Sessions' }) });
      const card = panel.locator('div.rounded-lg').first();
      const cost = panel.getByText('$1.50', { exact: true });
      await expect(cost).toBeVisible();
      const [cardBox, costBox] = [await card.boundingBox(), await cost.boundingBox()];
      expect(costBox!.y - cardBox!.y, `cost at ${width}px`).toBeLessThan(24);
      expect(cardBox!.x + cardBox!.width - (costBox!.x + costBox!.width), `cost at ${width}px`).toBeLessThan(24);
    }
  } finally {
    getDb().prepare('DELETE FROM events WHERE id = ?').run(id);
  }
});

test('Overview opens on the headline row, with Velocity folded into it', async ({ page }) => {
  await page.goto(`${baseUrl}/app/#analytics`);
  const headlines = page.getByRole('region', { name: 'Overview headlines' });
  await expect(headlines).toBeVisible();
  for (const tile of ['cost', 'prompts', 'sessions', 'tool-errors', 'active-hours']) {
    await expect(headlines.getByTestId(`headline-${tile}`)).toBeVisible();
  }
  await expect(page.getByRole('heading', { name: 'Velocity' })).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Session Depth' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Context Size' })).toBeVisible();
  const delegated = page.getByRole('region', { name: 'Delegated Work' });
  await expect(delegated).toBeVisible();
  await delegated.getByRole('button', { name: 'Cost' }).click();
  await expect(delegated.getByRole('button', { name: 'Cost' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('region', { name: 'Friction' })).toBeVisible();
  await expect(page.getByText('Active filters')).toHaveCount(0);
});

test('Context Size shows what a session held at start-up and at its peak, and opens it', async ({ page }) => {
  const request = getDb().prepare(`INSERT INTO events (session_id, agent_type, event_type, tokens_in, cache_read_tokens, client_timestamp, source)
    VALUES ('e2e-analytics-views-session', 'claude_code', 'llm_response', ?, ?, ?, 'import')`);
  const now = Date.now();
  const ids = [[42_000, 0], [500, 119_500], [500, 79_500]]
    .map(([input, cached], index) => request.run(input, cached, new Date(now + index * 1000).toISOString()).lastInsertRowid);
  const message = getDb().prepare('INSERT INTO messages (session_id, ordinal, role, content) VALUES (\'e2e-analytics-views-session\', ?, ?, ?)');
  const messageIds = [
    ['user', [{ type: 'text', text: 'x'.repeat(400) }]],
    ['assistant', [{ type: 'text', text: 'x'.repeat(1_000) }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'x'.repeat(986) } }]],
    ['user', [{ type: 'tool_result', tool_use_id: 't1', content: 'x'.repeat(2_000) }]],
  ].map(([role, blocks], index) => message.run(index, role, JSON.stringify(blocks)).lastInsertRowid);
  try {
    await page.goto(`${baseUrl}/app/#analytics`);
    const panel = page.getByRole('region', { name: 'Context Size' });
    const claude = panel.getByTestId('context-size-claude');
    await expect(claude.getByTestId('context-size-claude-startup')).toHaveText('42.0K');
    await expect(claude.getByTestId('context-size-claude-peak')).toHaveText('120.0K');
    await expect(claude).toContainText('Start-up is 35% of the median peak.');
    await expect(claude.getByTestId('context-size-claude-part-unsplit')).toHaveText('Not split 41.9K');
    await expect(claude.getByTestId('context-size-claude-part-messages')).toHaveText('Messages 19.6K');
    await expect(claude.getByTestId('context-size-claude-part-tool_calls')).toHaveText('Tool calls 19.5K');
    await expect(claude.getByTestId('context-size-claude-part-tool_output')).toHaveText('Tool output 39.0K');
    await expect(claude.getByRole('img', { name: /^Peak: Not split 41.9K, Messages 19.6K, Tool calls 19.5K, Tool output 39.0K tokens$/ })).toBeVisible();
    await expect(claude.getByRole('button', { name: /tokens at start-up, median of 1 session/ })).toHaveCount(1);

    await claude.getByRole('button', { name: 'Seeded analytics session' }).click();
    await expect(page).toHaveURL(/#sessions\?.*e2e-analytics-views-session/);
  } finally {
    const remove = getDb().prepare('DELETE FROM events WHERE id = ?');
    for (const id of ids) remove.run(id);
    const removeMessage = getDb().prepare('DELETE FROM messages WHERE id = ?');
    for (const id of messageIds) removeMessage.run(id);
  }
});

test('the shared project filter scopes the skill volume chart on Skills', async ({ page }) => {
  const skillRequests: URL[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname === '/api/v2/analytics/skills/daily') skillRequests.push(url);
  });

  await page.goto(`${baseUrl}/app/#analytics?view=skills`);
  await expect(page.getByRole('heading', { name: 'Raw skill invocation volume' })).toBeVisible();
  await expect.poll(() => skillRequests.length).toBeGreaterThan(0);

  await page.getByLabel('Filter by project').selectOption('alpha');
  await expect.poll(() => skillRequests.some(url => url.searchParams.get('project') === 'alpha')).toBe(true);
  await expect(page).toHaveURL(/view=skills/);
});

const csvViews = [
  { view: 'overview', file: 'analytics', endpoint: '/api/v2/analytics/projects', error: 'Failed to load project breakdown.' },
  { view: 'skills', file: 'skills', endpoint: '/api/v2/analytics/skills/daily', error: 'Failed to load skill analytics.' },
  { view: 'usage', file: 'usage', endpoint: '/api/v2/usage/overview', error: 'Failed to load usage data.' },
];

for (const { view, file, endpoint, error } of csvViews) {
  test(`${view} CSV waits for the selected range and recovers after a failed load`, async ({ page }) => {
    await page.goto(`${baseUrl}/app/#analytics?view=${view}`);
    const exportButton = page.getByRole('button', { name: 'Export CSV' });
    await expect(exportButton).toBeEnabled();

    const requestedFrom = Promise.withResolvers<string>();
    const unblock = Promise.withResolvers<void>();
    await page.route(url => url.pathname === endpoint, async route => {
      requestedFrom.resolve(new URL(route.request().url()).searchParams.get('date_from')!);
      await unblock.promise;
      await route.fulfill({ status: 500, json: { error: 'fixture error' } });
    }, { times: 1 });

    await page.getByRole('button', { name: '7D', exact: true }).click();
    const from = await requestedFrom.promise;
    try {
      await expect(exportButton).toBeDisabled();
    } finally {
      unblock.resolve();
    }
    await expect(page.getByText(error, { exact: true }).first()).toBeVisible();
    await expect(exportButton).toBeDisabled();

    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
    await expect(exportButton).toBeEnabled();
    const [download] = await Promise.all([page.waitForEvent('download'), exportButton.click()]);
    expect(download.suggestedFilename()).toMatch(new RegExp(`^agentmonitor-${file}-${from}-to-.*\\.csv$`));
    const csv = await fs.promises.readFile(await download.path(), 'utf8');
    expect(csv).toContain(`Filters,From,${from}\n`);
  });
}

test('Git shows where the spend went, and what that rests on', async ({ page }) => {
  // WHY: Seed spending without stored calls so the chart exercises a meaningful unmatched total.
  const usage = getDb().prepare(`INSERT INTO events (session_id, agent_type, event_type, model, project, tokens_in, cost_usd, client_timestamp, source)
    VALUES ('e2e-analytics-views-session', 'claude_code', 'llm_response', 'claude-opus-5-5', 'alpha', 1000, 1.5, ?, 'import')`);
  const id = usage.run(new Date().toISOString()).lastInsertRowid;
  try {
    await page.goto(`${baseUrl}/app/#analytics?view=git`);
    const section = page.getByRole('region', { name: 'Cost per Outcome' });
    await expect(section).toBeVisible();
    await expect(section.getByText('No pull request merged in the selected range.')).toBeVisible();
    await expect(section.getByTestId('outcome-segment')).toHaveCount(1);
    await expect(section.getByRole('list', { name: 'Where the spend went' }).getByRole('listitem')).toHaveCount(6);
    const coverage = section.getByTestId('outcome-coverage');
    await expect(coverage).toContainText('0% of the spend could be followed');
    await expect(coverage).toContainText('GitHub lookups are off');
  } finally {
    getDb().prepare('DELETE FROM events WHERE id = ?').run(id);
  }
});

test('Git keeps merged pull requests\' figures when their spend came before the range', async ({ page }) => {
  // WHY: Put outcomes inside the range but their linked spend outside it to distinguish outcome cost
  // from interval spend.
  const week = { week: '2026-11-02', prs: 2, median_usd: 3, p25_usd: 2, p75_usd: 4, p90_usd: 5, median_tokens: 30_000, usd_per_mtok: 100 };
  await page.route('**/api/v2/analytics/outcomes*', route => route.fulfill({ json: {
    total_usd: 0,
    spend: [],
    merged_prs: { prs: 2, median_usd: 3, p25_usd: 2, p75_usd: 4, p90_usd: 5, all_in_usd: 0 },
    weeks: [week],
    sizes: [{ bucket: '<200', prs: 2, median_usd: 3 }],
    unknown_size: 0,
    projects: [{ project: 'alpha', prs: 2, median_usd: 3, pooled_usd: 3 }],
    coverage: { observable_share: null, lookups: true, github_merged: 2, github_linked: 2, truncated_commit_lists: 0, membership: { github: 2, local: 0, none: 0 } },
  } }));
  await page.goto(`${baseUrl}/app/#analytics?view=git`);
  const section = page.getByRole('region', { name: 'Cost per Outcome' });
  await expect(section.getByRole('group', { name: 'Cost per outcome headlines' })).toContainText('median per merged pull request');
  await expect(section.getByTestId('outcome-no-spend')).toBeVisible();
  await expect(section.getByTestId('outcome-segment')).toHaveCount(0);
  await expect(section.getByRole('list', { name: 'Median cost by pull request size' })).toBeVisible();
  await expect(section.getByText('all spend over')).toHaveCount(0);
});

test('Git shows controlled agent comparison cells, switches pairs, and reports insufficient overlap honestly', async ({ page }) => {
  await page.route('**/api/v2/analytics/outcomes*', route => route.fulfill({ json: {
    total_usd: 120,
    spend: [{ outcome: 'merged_pr', usd: 120, share: 1 }],
    merged_prs: { prs: 10, median_usd: 7.5, p25_usd: 4, p75_usd: 11, p90_usd: 15, all_in_usd: 12 },
    weeks: [],
    sizes: [{ bucket: '<200', prs: 10, median_usd: 7.5 }],
    unknown_size: 0,
    projects: [{ project: 'alpha', prs: 10, median_usd: 7.5, pooled_usd: 7.5 }],
    coverage: { observable_share: 1, lookups: true, github_merged: 10, github_linked: 10, truncated_commit_lists: 0, membership: { github: 10, local: 0, none: 0 } },
  } }));
  await page.route('**/api/v2/analytics/outcome-comparison*', route => {
    const url = new URL(route.request().url());
    const baseline = url.searchParams.get('baseline') ?? 'claude';
    const comparison = url.searchParams.get('comparison') ?? 'codex';
    const agents = [
      { agent: 'claude', sized_prs: 5, unknown_size_prs: 0, prs: 5, median_usd: 8, p25_usd: 6, p75_usd: 10, mean_usd: 8, total_usd: 40, median_tokens: 10000, usd_per_mtok: 800, zero_cost_prs: 0 },
      { agent: 'codex', sized_prs: 4, unknown_size_prs: 0, prs: 4, median_usd: 5, p25_usd: 4, p75_usd: 6, mean_usd: 5, total_usd: 20, median_tokens: 8000, usd_per_mtok: 625, zero_cost_prs: 0 },
      { agent: 'antigravity', sized_prs: 2, unknown_size_prs: 0, prs: 2, median_usd: 4, p25_usd: 3, p75_usd: 5, mean_usd: 4, total_usd: 8, median_tokens: 9000, usd_per_mtok: 444, zero_cost_prs: 0 },
    ];
    if (comparison === 'antigravity') {
      return route.fulfill({ json: {
        pair: { baseline, comparison },
        min_cell_prs: 3,
        total_attributed_merged_prs: 12,
        single_agent_prs: 11,
        mixed_agent: { prs: 1, share: 0.0833, median_usd: 19, total_usd: 19, by_agent_set: [{ agents: ['claude', 'codex'], prs: 1, median_usd: 19 }] },
        unknown_size: { prs: 0, share: 0, median_usd: null, by_agent: {} },
        agents,
        summary: {
          status: 'insufficient_overlap',
          reason: 'No (project, size_bucket) cell has at least 3 single-agent merged PRs for both claude and antigravity',
          comparable_cells: 0,
          comparable_prs: { baseline: 0, comparison: 0, total: 0 },
          coverage: { comparable_share_of_baseline_prs: 0, comparable_share_of_comparison_prs: 0, comparable_share_of_pair_prs: 0 },
          controlled: { weighted_baseline_median_usd: null, weighted_comparison_median_usd: null, weighted_diff_usd: null, weighted_ratio: null, overlap_weighted_baseline_median_usd: null, overlap_weighted_comparison_median_usd: null, overlap_weighted_diff_usd: null, overlap_weighted_ratio: null },
          raw_uncontrolled: { baseline_median_usd: 8, comparison_median_usd: 4, diff_usd: -4, ratio: 0.5 },
        },
        comparable_cells: [],
        insufficient_cells: [{
          project: 'alpha',
          size_bucket: '<200',
          reason: 'below_min_cell_prs',
          baseline: agents[0],
          comparison: agents[2],
        }],
        single_agent_cells: [],
        filter: { date_from: null, date_to: null, project: null },
        coverage: { observable_share: 1, github_merged: 12, github_linked: 12, truncated_commit_lists: 0, membership: { github: 12, local: 0, none: 0 } },
      } });
    }
    return route.fulfill({ json: {
      pair: { baseline, comparison },
      min_cell_prs: 3,
      total_attributed_merged_prs: 12,
      single_agent_prs: 11,
      mixed_agent: { prs: 1, share: 0.0833, median_usd: 19, total_usd: 19, by_agent_set: [{ agents: ['claude', 'codex'], prs: 1, median_usd: 19 }] },
      unknown_size: { prs: 0, share: 0, median_usd: null, by_agent: {} },
      agents,
      summary: {
        status: 'comparable',
        reason: null,
        comparable_cells: 1,
        comparable_prs: { baseline: 5, comparison: 4, total: 9 },
        coverage: { comparable_share_of_baseline_prs: 1, comparable_share_of_comparison_prs: 1, comparable_share_of_pair_prs: 1 },
        controlled: { weighted_baseline_median_usd: 8, weighted_comparison_median_usd: 5, weighted_diff_usd: -3, weighted_ratio: 0.625, overlap_weighted_baseline_median_usd: 8, overlap_weighted_comparison_median_usd: 5, overlap_weighted_diff_usd: -3, overlap_weighted_ratio: 0.625 },
        raw_uncontrolled: { baseline_median_usd: 8, comparison_median_usd: 5, diff_usd: -3, ratio: 0.625 },
      },
      comparable_cells: [{
        project: 'alpha',
        size_bucket: '<200',
        baseline: agents[0],
        comparison: agents[1],
        median_diff_usd: -3,
        median_ratio: 0.625,
        combined_prs: 9,
        combined_weight: 1,
        overlap_weight: 1,
      }],
      insufficient_cells: [],
      single_agent_cells: [],
      filter: { date_from: null, date_to: null, project: null },
      coverage: { observable_share: 1, github_merged: 12, github_linked: 12, truncated_commit_lists: 0, membership: { github: 12, local: 0, none: 0 } },
    } });
  });

  await page.goto(`${baseUrl}/app/#analytics?view=git`);
  const panel = page.getByTestId('outcome-comparison');
  await expect(panel.getByRole('group', { name: 'Controlled agent comparison headlines' })).toContainText('0.63×');
  await expect(panel.getByRole('table', { name: 'Comparable project and size cells' })).toContainText('alpha');
  await expect(panel).toContainText('1 mixed-agent PR');

  await panel.getByRole('button', { name: 'Claude vs Antigravity' }).click();
  await expect(panel.getByTestId('outcome-comparison-insufficient')).toContainText('at least 3 single-agent merged PRs');
});
