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

const at = (minute: number, second = 0) => new Date(Date.UTC(2026, 11, 1, 10, minute, second)).toISOString();

test.beforeAll(async () => {
  const builtIndex = path.join(process.cwd(), 'frontend', 'dist', 'index.html');
  if (!fs.existsSync(builtIndex)) {
    throw new Error('frontend/dist/index.html is missing. Run `pnpm build` before Playwright tests.');
  }

  tempDir = await useIsolatedDb('agentmonitor-e2e-session-context-');
  const { initSchema } = await import('../src/db/schema.js');
  const { getDb } = await import('../src/db/connection.js');
  ({ closeDb } = await import('../src/db/connection.js'));
  const { createApp } = await import('../src/app.js');

  initSchema();
  const db = getDb();
  const full = JSON.stringify({ history: 'full', search: 'full', tool_analytics: 'full', live_items: 'full' });
  const session = db.prepare(`
    INSERT INTO browsing_sessions (
      id, project, agent, first_message, title, started_at, message_count, user_message_count,
      integration_mode, fidelity, capabilities_json
    ) VALUES (?, 'agentmonitor', 'claude', 'Trace the import', ?, ?, ?, 1, ?, 'full', ?)
  `);
  session.run('sess-context', 'Trace the import', at(0), 8, 'claude-jsonl', full);
  session.run('sess-telemetry', 'Telemetry only', at(0), 1, 'claude-hook', full);
  const message = db.prepare('INSERT INTO messages (session_id, ordinal, role, content, timestamp, content_length) VALUES (?, ?, ?, ?, ?, 10)');
  for (let ordinal = 0; ordinal < 8; ordinal++) {
    message.run('sess-context', ordinal, ordinal % 2 === 0 ? 'user' : 'assistant',
      JSON.stringify([{ type: 'text', text: `Context message ${ordinal}` }]), at(ordinal, 30));
  }
  message.run('sess-telemetry', 0, 'user', JSON.stringify([{ type: 'text', text: 'Telemetry only' }]), at(0, 30));
  const request = db.prepare(`
    INSERT INTO events (event_id, session_id, agent_type, event_type, tokens_in, tokens_out, cache_read_tokens, cache_write_tokens, client_timestamp, source)
    VALUES (?, 'sess-context', 'claude_code', 'llm_response', 100, 50, ?, 0, ?, 'import')
  `);
  [40_000, 90_000, 150_000, 45_000, 60_000].forEach((tokens, index) => request.run(`ctx-${index}`, tokens - 100, at(index + 1)));
  db.prepare(`INSERT INTO session_context_observations (session_id, ordinal, kind, source, observed_at)
    VALUES ('sess-context', 3, 'compaction', 'claude_jsonl', ?)`).run(at(3, 45));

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

test('a session charts its context request by request, marks the compaction, and opens the transcript from a bar', async ({ page }) => {
  await page.goto(`${baseUrl}/app/#sessions?session=sess-context`);
  const strip = page.getByTestId('session-context');
  await expect(strip.getByTestId('session-context-summary')).toHaveText('5 requests · start-up 40.0K · peak 150.0K · 1 compaction');
  await expect(strip.getByRole('button')).toHaveCount(5);
  await expect(strip.getByRole('button', { name: 'Request 3: 150.0K tokens. A compaction follows' })).toBeVisible();
  await expect(strip.getByText('Compaction', { exact: true })).toBeVisible();
  await expect(strip.getByText('Friction', { exact: true })).toHaveCount(0);

  await strip.getByRole('button', { name: 'Request 5: 60.0K tokens' }).click();
  await expect(page.locator('[data-message-ordinal="4"]')).toHaveClass(/ring-accent/);

  await strip.locator('summary').click();
  await expect(strip.getByRole('button')).toHaveCount(0);
  await expect(strip.getByTestId('session-context-summary')).toBeVisible();
});

test('a session with no recorded request sizes shows no context chart', async ({ page }) => {
  await page.goto(`${baseUrl}/app/#sessions?session=sess-telemetry`);
  await expect(page.locator('[data-message-ordinal="0"]')).toBeVisible();
  await expect(page.getByTestId('session-context')).toHaveCount(0);
});
