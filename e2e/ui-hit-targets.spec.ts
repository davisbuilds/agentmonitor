import { test, expect, type Locator, type Page } from '@playwright/test';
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

const MIN_TARGET = 24;
const MESSAGES = 24;

test.beforeAll(async () => {
  const builtIndex = path.join(process.cwd(), 'frontend', 'dist', 'index.html');
  if (!fs.existsSync(builtIndex)) {
    throw new Error('frontend/dist/index.html is missing. Run `pnpm build` before Playwright tests.');
  }
  tempDir = await useIsolatedDb('agentmonitor-e2e-ui-hit-targets-');

  const { initSchema } = await import('../src/db/schema.js');
  ({ closeDb } = await import('../src/db/connection.js'));
  const { getDb } = await import('../src/db/connection.js');
  const { createApp } = await import('../src/app.js');
  initSchema();
  const db = getDb();

  const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
  db.prepare(`
    INSERT INTO sessions (id, agent_id, agent_type, project, branch, status, started_at, last_event_at, metadata)
    VALUES ('targets-live', 'claude_code', 'claude_code', 'targets', 'main', 'active', ?, ?, '{}')
  `).run(now, now);
  db.prepare(`
    INSERT INTO events (session_id, agent_type, event_type, status, model, project, tokens_in, tokens_out, cost_usd, created_at, source)
    VALUES ('targets-live', 'claude_code', 'llm_response', 'success', 'claude-opus-4-8', 'targets', 100, 10, 1, ?, 'import')
  `).run(now);

  const capabilities = JSON.stringify({ history: 'full', search: 'full', tool_analytics: 'full', live_items: 'full' });
  const started = Date.now() - 60 * 60 * 1000;
  db.prepare(`
    INSERT INTO browsing_sessions (
      id, project, agent, first_message, title, started_at, message_count, user_message_count,
      live_status, integration_mode, fidelity, capabilities_json
    ) VALUES ('targets-session', 'targets', 'claude', 'Walk the transcript', 'Hit target fixture', ?, ?, ?, 'ended', 'claude-jsonl', 'full', ?)
  `).run(new Date(started).toISOString(), MESSAGES, MESSAGES / 2, capabilities);
  const insertMessage = db.prepare(`
    INSERT INTO messages (session_id, ordinal, role, content, timestamp, content_length)
    VALUES ('targets-session', ?, ?, ?, ?, 10)
  `);
  for (let ordinal = 0; ordinal < MESSAGES; ordinal++) {
    insertMessage.run(
      ordinal,
      ordinal % 2 ? 'assistant' : 'user',
      JSON.stringify([{ type: 'text', text: `Message ${ordinal}` }]),
      new Date(started + ordinal * 60_000).toISOString(),
    );
  }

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

interface HitBox {
  drawn: { width: number; height: number };
  missed: Array<[number, number]>;
}

async function hitBox(control: Locator): Promise<HitBox> {
  return control.evaluate((el, min) => {
    const rect = el.getBoundingClientRect();
    const halfWidth = Math.max(rect.width, min) / 2 - 0.5;
    const halfHeight = Math.max(rect.height, min) / 2 - 0.5;
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const points: Array<[number, number]> = [
      [cx - halfWidth, cy - halfHeight], [cx + halfWidth, cy - halfHeight],
      [cx - halfWidth, cy + halfHeight], [cx + halfWidth, cy + halfHeight],
      [cx - halfWidth, cy], [cx + halfWidth, cy], [cx, cy - halfHeight], [cx, cy + halfHeight],
    ];
    const missed = points.filter(([x, y]) => {
      const hit = document.elementFromPoint(x, y);
      return !hit || !el.contains(hit);
    }).map(([x, y]) => [Math.round(x - rect.left), Math.round(y - rect.top)] as [number, number]);
    return { drawn: { width: rect.width, height: rect.height }, missed };
  }, MIN_TARGET);
}

async function expectTarget(control: Locator): Promise<HitBox> {
  await expect(control).toBeVisible();
  const box = await hitBox(control);
  expect(box.missed, 'points of the 24px box around the control that miss it').toEqual([]);
  return box;
}

async function clickJustOutside(page: Page, control: Locator): Promise<void> {
  const box = await control.boundingBox();
  if (!box) throw new Error('control has no box');
  await page.mouse.click(box.x - 1.5, box.y + box.height / 2);
}

test('an info button answers a click anywhere in its 24px box without drawing larger', async ({ page }) => {
  await page.goto(`${baseUrl}/app/#analytics`);
  const info = page.getByRole('button', { name: 'About Activity' });
  const box = await expectTarget(info);
  expect(box.drawn).toEqual({ width: 20, height: 20 });

  await clickJustOutside(page, info);
  await expect(page.getByRole('dialog', { name: 'About Activity' })).toBeVisible();
});

test('the Monitor status dot and token breakdown have 24px targets', async ({ page }) => {
  await page.goto(`${baseUrl}/app/#monitor`);
  const status = page.getByRole('button', { name: /^(Connected|Connecting|Disconnected)$/ });
  const statusBox = await expectTarget(status);
  expect(statusBox.drawn).toEqual({ width: 12, height: 12 });

  const tokens = page.getByRole('button', { name: /^Tokens .*show breakdown$/ });
  await expectTarget(tokens);
  await page.mouse.click(...await belowCenter(tokens));
  await expect(page.getByRole('dialog', { name: 'Token breakdown' })).toBeVisible();
});

async function belowCenter(control: Locator): Promise<[number, number]> {
  const box = await control.boundingBox();
  if (!box) throw new Error('control has no box');
  return [box.x + box.width / 2, box.y + box.height + 1.5];
}

test('the session detail button in the viewer header has a 24px target', async ({ page }) => {
  await page.goto(`${baseUrl}/app/#sessions?session=targets-session`);
  await expectTarget(page.getByRole('button', { name: /Full detail/ }));
});

test('the activity map has no dead gaps between buckets', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto(`${baseUrl}/app/#sessions?session=targets-session`);
  const buckets = page.getByRole('button', { name: /^Jump to bucket \d+$/ });
  await expect(buckets.first()).toBeVisible();
  const count = await buckets.count();
  expect(count).toBeGreaterThan(2);

  const gaps = await buckets.first().evaluate((first) => {
    const column = first.parentElement!;
    const bars = [...column.querySelectorAll<HTMLElement>('button')].filter((b) => b.getClientRects().length);
    return bars.slice(0, -1).map((bar, i) => {
      const drawnA = (bar.querySelector('[aria-hidden="true"]') ?? bar).getBoundingClientRect();
      const drawnB = (bars[i + 1].querySelector('[aria-hidden="true"]') ?? bars[i + 1]).getBoundingClientRect();
      const x = drawnA.left + drawnA.width / 2;
      const y = (drawnA.bottom + drawnB.top) / 2;
      const hit = document.elementFromPoint(x, y)?.closest('button');
      return { gap: drawnB.top - drawnA.bottom, hitsBucket: hit === bar || hit === bars[i + 1] };
    });
  });
  expect(gaps.some((g) => g.gap > 0), 'the drawn bars stay visibly separated').toBe(true);
  expect(gaps.filter((g) => !g.hitsBucket)).toEqual([]);
});
