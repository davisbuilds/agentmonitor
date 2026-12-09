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

const encrypted = (author: string) => JSON.stringify([{ type: 'agent_message', author, recipient: '/root', message_type: 'message', encrypted: true }]);

test.beforeAll(async () => {
  const builtIndex = path.join(process.cwd(), 'frontend', 'dist', 'index.html');
  if (!fs.existsSync(builtIndex)) {
    throw new Error('frontend/dist/index.html is missing. Run `pnpm build` before Playwright tests.');
  }

  tempDir = await useIsolatedDb('agentmonitor-e2e-inter-agent-');
  const { initSchema } = await import('../src/db/schema.js');
  const { getDb } = await import('../src/db/connection.js');
  ({ closeDb } = await import('../src/db/connection.js'));
  const { createApp } = await import('../src/app.js');

  initSchema();
  const db = getDb();
  const full = JSON.stringify({ history: 'full', search: 'full', tool_analytics: 'full', live_items: 'full' });
  db.prepare(`
    INSERT INTO browsing_sessions (
      id, project, agent, first_message, title, started_at, message_count, user_message_count,
      integration_mode, fidelity, capabilities_json
    ) VALUES ('sess-agents', 'agentmonitor', 'codex', 'Split the review', 'Split review', '2026-12-01T10:00:00.000Z', 5, 1, 'codex-jsonl', 'full', ?)
  `).run(full);
  const insertMessage = db.prepare(`
    INSERT INTO messages (session_id, ordinal, role, content, timestamp, content_length)
    VALUES ('sess-agents', ?, ?, ?, ?, 10)
  `);
  insertMessage.run(0, 'user', JSON.stringify([{ type: 'text', text: 'Split the review' }]), '2026-12-01T10:00:00.000Z');
  insertMessage.run(1, 'agent', encrypted('/root/review'), '2026-12-01T10:01:00.000Z');
  insertMessage.run(2, 'agent', encrypted('/root/tests'), '2026-12-01T10:02:00.000Z');
  insertMessage.run(3, 'agent', encrypted('/root/review'), '2026-12-01T10:03:00.000Z');
  insertMessage.run(4, 'assistant', JSON.stringify([{ type: 'text', text: 'The review is in.' }]), '2026-12-01T10:04:00.000Z');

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

test('encrypted inter-agent messages fold into one summary that expands on click', async ({ page }) => {
  await page.goto(`${baseUrl}/app/#sessions?session=sess-agents`);
  const summary = page.getByRole('button', { name: /3 encrypted messages from \/root\/review, \/root\/tests/ });
  await expect(summary).toHaveAttribute('aria-expanded', 'false');
  await summary.click();
  await expect(summary).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('[data-message-ordinal="3"]')).toBeVisible();
});

test('opening a link to a message inside a folded run expands the run and highlights the message', async ({ page }) => {
  await page.goto(`${baseUrl}/app/#sessions?session=sess-agents&message=2`);
  const summary = page.getByRole('button', { name: /3 encrypted messages/ });
  await expect(summary).toHaveAttribute('aria-expanded', 'true');
  const target = page.locator('[data-message-ordinal="2"]');
  await expect(target).toBeVisible();
  await expect(target).toHaveClass(/ring-accent/);
});
