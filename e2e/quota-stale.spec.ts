import { test, expect } from '@playwright/test';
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
/* eslint-enable @typescript-eslint/consistent-type-imports */

test.beforeAll(async () => {
  const builtIndex = path.join(process.cwd(), 'frontend', 'dist', 'index.html');
  if (!fs.existsSync(builtIndex)) {
    throw new Error('frontend/dist/index.html is missing. Run `pnpm build` before Playwright tests.');
  }
  tempDir = await useIsolatedDb('agentmonitor-e2e-quota-stale-');
  const { initSchema } = await import('../src/db/schema.js');
  ({ closeDb } = await import('../src/db/connection.js'));
  const { upsertProviderQuotaSnapshot } = await import('../src/db/queries.js');
  const { createApp } = await import('../src/app.js');
  initSchema();

  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  upsertProviderQuotaSnapshot({
    provider: 'claude',
    status: 'available',
    source: 'claude-statusline',
    updated_at: minutesAgo(2),
    primary: { used_percent: 20, resets_at: null, window_minutes: 300 },
  });
  upsertProviderQuotaSnapshot({
    provider: 'codex',
    status: 'available',
    source: 'codex-app-server',
    updated_at: minutesAgo(20),
    plan_type: 'pro',
    primary: { used_percent: 40, resets_at: null, window_minutes: 300 },
    secondary: { used_percent: 10, resets_at: null, window_minutes: 10080 },
  });
  upsertProviderQuotaSnapshot({
    provider: 'codex',
    status: 'error',
    source: 'codex-app-server',
    updated_at: minutesAgo(1),
    error_message: 'Timed out waiting for Codex quota response after 5000ms',
  });

  server = createApp().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Failed to resolve test server address');
  baseUrl = `http://127.0.0.1:${address.port}`;
});

test.afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('a failed quota refresh keeps the last good reading, marked stale', async ({ page }) => {
  await page.goto(`${baseUrl}/app/`);
  const pill = page.getByRole('button', { name: 'Quota left: Claude 80%, Codex 60% (stale)' });
  await expect(pill).toBeVisible();
  await expect(pill.getByTitle('Claude', { exact: true }).locator('svg')).toBeVisible();
  await expect(pill.getByTitle(/Codex.*Last known reading/).locator('svg')).toBeVisible();
  for (const name of ['Claude', 'Codex']) {
    await expect(pill.getByText(name, { exact: true })).toHaveCount(0);
  }

  await pill.click();
  const detail = page.getByRole('dialog', { name: 'Provider quota detail' });
  for (const name of ['Claude', 'Codex']) {
    const providerHeading = detail.getByRole('heading', { name, exact: true });
    await expect(providerHeading.locator('svg')).toBeVisible();
  }
  await expect(detail.getByText(/Stale: read 20 ?m(in)? ago/)).toBeVisible();
  await expect(detail.getByText('Refresh failed: Timed out waiting for Codex quota response after 5000ms', { exact: false })).toBeVisible();
  await expect(detail.getByText('60% left')).toBeVisible();
  await expect(detail.getByText(/last tried/)).toBeVisible();
  if (process.env.QUOTA_STALE_SCREENSHOT) await page.screenshot({ path: process.env.QUOTA_STALE_SCREENSHOT });
});

test('a push-only quota reading past its reset stays visible as stale', async ({ page, request }) => {
  const response = await request.post(`${baseUrl}/api/provider-quotas/claude/statusline`, {
    data: {
      rate_limits: {
        five_hour: { used_percentage: 25, resets_at: Math.floor(Date.now() / 1000) - 60 },
      },
    },
  });
  expect(response.status()).toBe(202);
  expect(await response.json()).toEqual({ accepted: true });

  await page.goto(`${baseUrl}/app/`);
  const pill = page.getByRole('button', { name: /Quota left: Claude 75% \(stale\)/ });
  await expect(pill).toBeVisible();
  await expect(pill.getByTitle(/Claude.*Last known reading/).locator('.bg-line-strong')).toBeVisible();

  await pill.click();
  const detail = page.getByRole('dialog', { name: 'Provider quota detail' });
  const claude = detail.getByRole('heading', { name: 'Claude', exact: true }).locator('../..');
  await expect(claude.getByText(/Stale: read /)).toBeVisible();
  await expect(claude.getByText('75% left')).toBeVisible();
  await expect(claude.getByText('reset passed')).toBeVisible();
  await expect(claude.getByText(/updated /)).toBeVisible();
  await expect(claude.getByText(/Refresh failed|last tried/)).toHaveCount(0);
});
