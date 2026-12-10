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
  const delegated = page.getByRole('region', { name: 'Delegated Work' });
  await expect(delegated).toBeVisible();
  await delegated.getByRole('button', { name: 'Cost' }).click();
  await expect(delegated.getByRole('button', { name: 'Cost' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('region', { name: 'Friction' })).toBeVisible();
  await expect(page.getByText('Active filters')).toHaveCount(0);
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
