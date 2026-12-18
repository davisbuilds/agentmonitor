import { test, expect } from '@playwright/test';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type { Server } from 'node:http';
import type * as Connection from '../src/db/connection.js';
import { seedPlanValueFixture } from '../tests/helpers/plan-value-fixture.js';
import { useIsolatedDb } from './isolated-db.js';

let tempDir = '';
let baseUrl = '';
let server: Server;
let closeDb: typeof Connection.closeDb;

test.beforeAll(async () => {
  const builtIndex = path.join(process.cwd(), 'frontend', 'dist', 'index.html');
  if (!fs.existsSync(builtIndex)) throw new Error('frontend/dist/index.html is missing. Run `pnpm build` before Playwright tests.');
  tempDir = await useIsolatedDb('agentmonitor-e2e-plan-value-');
  const { config } = await import('../src/config.js');
  config.usage.planPricesPath = path.join(tempDir, 'plan-prices.json');
  const { initSchema } = await import('../src/db/schema.js');
  ({ closeDb } = await import('../src/db/connection.js'));
  const { getDb } = await import('../src/db/connection.js');
  const { createApp } = await import('../src/app.js');
  initSchema();
  seedPlanValueFixture(getDb(), Date.now());
  server = createApp().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing server address');
  baseUrl = `http://127.0.0.1:${address.port}`;
});

test.afterAll(async () => {
  if (server) await new Promise<void>(resolve => server.close(() => resolve()));
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

for (const width of [1280, 390]) {
  test(`plan value shows counts and ranges beside each figure, marks plan changes and opens its windows at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${baseUrl}/app/#analytics?view=usage&from=2026-06-01&to=2026-06-30`);
    const section = page.getByTestId('usage-plan-value');
    await expect(section.getByRole('heading', { name: 'Plan value' })).toBeVisible();
    await expect(section.getByTestId('plan-value-no-prices')).toBeVisible();
    await expect(section.getByTestId('plan-value-notes')).toContainText('Codex: More than one account');

    const max = section.getByRole('button', { name: /Weekly secondary\s*Plan unknown/ }).filter({ visible: true });
    await expect(max).toHaveCount(1);
    await expect(section.getByText('4 of 4', { exact: true }).filter({ visible: true })).toBeVisible();
    await expect(section.getByText('$33.33–$150 · n=4').filter({ visible: true }).first()).toBeVisible();
    await expect(section.getByText('$25.00–$150 · n=4').filter({ visible: true }).first()).toBeVisible();

    await max.click();
    await expect(max).toHaveAttribute('aria-expanded', 'true');
    await expect(section.getByText('Plan changed during this window').filter({ visible: true })).toHaveCount(0);
    await expect(section.getByText('Jun 22 – Jun 28', { exact: true }).filter({ visible: true })).toBeVisible();

    const fiveHour = section.getByRole('button', { name: /5-hour primary/ }).filter({ visible: true });
    await expect(section.getByText('1 window', { exact: true }).filter({ visible: true })).toBeVisible();
    await fiveHour.click();
    await expect(section.getByText('Used elsewhere: 100% of movement had no usage here').filter({ visible: true })).toBeVisible();

    await section.getByRole('button', { name: /5-hour gemini-5h/ }).filter({ visible: true }).click();
    await expect(section.getByText('Dollars incomplete: 50% of tokens have no price').filter({ visible: true })).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBe(0);
  });
}

test('plan value marks a declared plan change and an open window', async ({ page }) => {
  const { config } = await import('../src/config.js');
  fs.writeFileSync(config.usage.planPricesPath, JSON.stringify((await import('../tests/helpers/plan-value-fixture.js')).PLAN_VALUE_FIXTURE_PRICES));
  try {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`${baseUrl}/app/#analytics?view=usage&from=2026-06-01&to=2026-06-30`);
    const section = page.getByTestId('usage-plan-value');
    await expect(section.getByText('Plan changed', { exact: true }).filter({ visible: true })).toBeVisible();
    await expect(section.getByText('5.2×', { exact: true }).filter({ visible: true }).first()).toBeVisible();

    const today = new Date().toLocaleDateString('en-CA');
    await page.goto(`${baseUrl}/app/#analytics?view=usage&from=${today}&to=${today}`);
    const open = section.getByRole('button', { name: /5-hour primary/ }).filter({ visible: true });
    await open.click();
    await expect(section.getByTestId('plan-value-cycle').filter({ visible: true }).getByText('open', { exact: true })).toBeVisible();

    const threeDaysAgo = new Date(Date.now() - 3 * 86_400_000).toLocaleDateString('en-CA');
    await page.goto(`${baseUrl}/app/#analytics?view=usage&from=${threeDaysAgo}&to=${today}`);
    await expect(section.getByText(/1 open · 1 ended early/).filter({ visible: true })).toBeVisible();
    await section.getByRole('button', { name: /Weekly gemini-weekly/ }).filter({ visible: true }).click();
    const replaced = section.getByTestId('plan-value-cycle').filter({ visible: true }).filter({ hasText: 'Ended early: new window' });
    await expect(replaced).toHaveCount(1);
    await expect(replaced.getByText('open', { exact: true })).toHaveCount(0);
  } finally {
    fs.rmSync(config.usage.planPricesPath, { force: true });
  }
});
