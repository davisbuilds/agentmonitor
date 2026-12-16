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
  tempDir = await useIsolatedDb('agentmonitor-e2e-ui-search-input-');

  const { initSchema } = await import('../src/db/schema.js');
  ({ closeDb } = await import('../src/db/connection.js'));
  const { getDb } = await import('../src/db/connection.js');
  const { createApp } = await import('../src/app.js');
  initSchema();
  const db = getDb();

  const capabilities = JSON.stringify({ history: 'full', search: 'full', tool_analytics: 'full', live_items: 'full' });
  const insertSession = db.prepare(`
    INSERT INTO browsing_sessions (
      id, project, agent, first_message, title, started_at, message_count, user_message_count,
      live_status, integration_mode, fidelity, capabilities_json
    ) VALUES (?, 'demo', 'claude', ?, ?, ?, 1, 1, 'ended', 'claude-jsonl', 'full', ?)
  `);
  const insertMessage = db.prepare(`
    INSERT INTO messages (session_id, ordinal, role, content, timestamp, content_length)
    VALUES (?, 0, 'user', ?, ?, 10)
  `);
  const seed = (id: string, title: string, text: string) => {
    const at = new Date().toISOString();
    insertSession.run(id, text, title, at, capabilities);
    insertMessage.run(id, JSON.stringify([{ type: 'text', text }]), at);
  };
  seed('lockfile', 'Lockfile bump', 'Bump the pnpm-lock.yaml after the upgrade');
  seed('branch', 'Branch rebase', 'Rebased fix/search-input onto main');

  server = createApp().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Failed to resolve Playwright test server address');
  baseUrl = `http://127.0.0.1:${address.port}`;
});

test.afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('the Sessions search finds a hyphenated file name as typed', async ({ page }) => {
  await page.goto(`${baseUrl}/app/#sessions`);
  await page.getByRole('searchbox', { name: 'Search transcripts' }).fill('pnpm-lock.yaml');
  await expect(page.getByText('1 result', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /Lockfile bump/ })).toBeVisible();
  await expect(page.getByText(/could not read this query|Invalid search syntax/)).toHaveCount(0);
});

test('an unmatched quote still searches its words', async ({ page }) => {
  await page.goto(`${baseUrl}/app/#sessions`);
  await page.getByRole('searchbox', { name: 'Search transcripts' }).fill('"rebased fix/search-input');
  await expect(page.getByText('1 result', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /Branch rebase/ })).toBeVisible();
});

test('the jump palette finds a branch name', async ({ page }) => {
  await page.goto(`${baseUrl}/app/#monitor`);
  await page.getByRole('button', { name: 'Jump to session or transcript' }).click();
  await page.getByRole('textbox', { name: 'Search sessions and transcripts' }).fill('fix/search-input');
  await expect(page.getByText('Showing 1 of 1 transcript matches')).toBeVisible();
});
