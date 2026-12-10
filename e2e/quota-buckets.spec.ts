import { test, expect } from '@playwright/test';
import { once } from 'node:events';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type * as Connection from '../src/db/connection.js';
import { useIsolatedDb } from './isolated-db.js';

let tempDir = '';
let baseUrl = '';
let server: Server;
let closeDb: typeof Connection.closeDb;

test.beforeAll(async () => {
  tempDir = await useIsolatedDb('agentmonitor-e2e-quota-buckets-');
  const { initSchema } = await import('../src/db/schema.js');
  ({ closeDb } = await import('../src/db/connection.js'));
  const { createApp } = await import('../src/app.js');
  initSchema();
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
  test(`quota pools and counts remain distinct at ${width}px`, async ({ page, request }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    const response = await request.post(`${baseUrl}/api/provider-quotas/antigravity`, {
      data: {
        status: 'available', source: 'antigravity-cli-usage', source_version: '1.5.27',
        buckets: [
          { id: 'gemini-5h', label: 'Gemini Models · Five Hour Limit Remaining', used_percent: 10 },
          { id: 'gemini-weekly', label: 'Gemini Models · Weekly Limit Remaining', used_percent: 20 },
          { id: '3p-5h', label: 'Claude and GPT models · Five Hour Limit Remaining', used_percent: 30 },
          { id: '3p-weekly', label: 'Claude and GPT models · Weekly Limit Remaining', used_percent: 90 },
          { id: 'requests', label: 'Requests', remaining_amount: 42 },
          { id: 'disabled', label: 'Inactive pool', used_percent: 100, disabled: true },
        ],
      },
    });
    expect(response.status()).toBe(202);
    await page.goto(`${baseUrl}/app/`);
    await page.getByRole('button', { name: 'Quota left: Antigravity 10%' }).click();
    const detail = page.getByRole('dialog', { name: 'Provider quota detail' });
    for (const percent of [90, 80, 70, 10]) await expect(detail.getByText(`${percent}% left`, { exact: true })).toBeVisible();
    await expect(detail.getByText('42 left', { exact: true })).toBeVisible();
    await expect(detail.getByText('disabled', { exact: true })).toBeVisible();
    await expect(detail.getByText('reset unavailable')).toHaveCount(5);
    await expect(detail.getByText('Claude and GPT models · Weekly Limit Remaining', { exact: true })).toBeVisible();
    const bounds = await detail.boundingBox();
    expect(bounds).not.toBeNull();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
    await page.screenshot({ path: testInfo.outputPath(`quota-pools-${width}.png`), fullPage: true });
  });
}
