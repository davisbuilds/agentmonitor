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

const EASE_OUT = 'cubic-bezier(0.22, 1, 0.36, 1)';

test.beforeAll(async () => {
  const builtIndex = path.join(process.cwd(), 'frontend', 'dist', 'index.html');
  if (!fs.existsSync(builtIndex)) {
    throw new Error('frontend/dist/index.html is missing. Run `pnpm build` before Playwright tests.');
  }
  tempDir = await useIsolatedDb('agentmonitor-e2e-ui-motion-');

  const { initSchema } = await import('../src/db/schema.js');
  ({ closeDb } = await import('../src/db/connection.js'));
  const { getDb } = await import('../src/db/connection.js');
  const { createApp } = await import('../src/app.js');
  initSchema();
  const db = getDb();

  const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
  db.prepare(`
    INSERT INTO sessions (id, agent_id, agent_type, project, branch, status, started_at, last_event_at, metadata)
    VALUES ('motion-live', 'claude_code', 'claude_code', 'motion', 'main', 'active', ?, ?, '{}')
  `).run(now, now);
  db.prepare(`
    INSERT INTO events (session_id, agent_type, event_type, status, model, project, tokens_in, tokens_out, cost_usd, created_at, source)
    VALUES ('motion-live', 'claude_code', 'llm_response', 'success', 'claude-opus-4-8', 'motion', 100, 10, 1, ?, 'import')
  `).run(now);

  const capabilities = JSON.stringify({ history: 'full', search: 'full', tool_analytics: 'full', live_items: 'full' });
  db.prepare(`
    INSERT INTO browsing_sessions (
      id, project, agent, first_message, title, started_at, message_count, user_message_count,
      live_status, integration_mode, fidelity, capabilities_json
    ) VALUES ('motion-session', 'motion', 'claude', 'Plan the change', 'Motion fixture', ?, 2, 1, 'ended', 'claude-jsonl', 'full', ?)
  `).run(new Date().toISOString(), capabilities);
  const insertMessage = db.prepare(`
    INSERT INTO messages (session_id, ordinal, role, content, timestamp, content_length)
    VALUES ('motion-session', ?, ?, ?, ?, 10)
  `);
  insertMessage.run(0, 'user', JSON.stringify([{ type: 'text', text: 'Plan the change' }]), new Date().toISOString());
  insertMessage.run(1, 'assistant', JSON.stringify([
    { type: 'thinking', thinking: 'Weighing the two options before answering.' },
    { type: 'text', text: 'Here is the plan.' },
  ]), new Date().toISOString());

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

interface OpenedPanel {
  origin: string;
  width: number;
  transitions: Array<{ property: string; duration: unknown; easing: string; from: unknown }>;
  opacity: string;
  scale: string;
}

async function openAndObserve(page: Page, trigger: Locator, panelName: string): Promise<OpenedPanel> {
  const handle = await trigger.elementHandle();
  return page.evaluate(async ({ button, name }) => {
    (button as HTMLElement).click();
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const panel = document.querySelector<HTMLElement>(`[role="dialog"][aria-label="${name}"]`);
    if (!panel) throw new Error(`popover ${name} did not open`);
    const style = getComputedStyle(panel);
    return {
      origin: style.transformOrigin,
      width: panel.offsetWidth,
      transitions: panel.getAnimations().map((animation) => {
        const transition = animation as CSSTransition;
        const timing = transition.effect?.getTiming();
        const keyframes = (transition.effect as KeyframeEffect | null)?.getKeyframes() ?? [];
        return {
          property: transition.transitionProperty,
          duration: timing?.duration,
          easing: String(timing?.easing ?? ''),
          from: keyframes[0]?.[transition.transitionProperty],
        };
      }),
      opacity: style.opacity,
      scale: style.scale,
    };
  }, { button: handle, name: panelName });
}

test('a left-aligned popover grows from its top-left corner with a short ease-out entrance', async ({ page }) => {
  await page.goto(`${baseUrl}/app/#monitor`);
  const trigger = page.getByRole('button', { name: /^Tokens .*show breakdown$/ });
  await expect(trigger).toBeVisible();

  const opened = await openAndObserve(page, trigger, 'Token breakdown');
  expect(opened.origin).toBe('0px 0px');
  const byProperty = Object.fromEntries(opened.transitions.map((t) => [t.property, t]));
  expect(Object.keys(byProperty).sort()).toEqual(['opacity', 'scale']);
  expect(byProperty.scale.from).toBe('0.95');
  expect(byProperty.opacity.from).toBe('0');
  for (const transition of opened.transitions) {
    expect(transition.duration).toBe(140);
    expect(transition.easing).toBe(EASE_OUT);
  }
  const panel = page.getByRole('dialog', { name: 'Token breakdown' });
  await expect(panel).toHaveCSS('opacity', '1');
  await expect(panel).toHaveCSS('scale', 'none');
});

test('a right-aligned popover grows from its top-right corner', async ({ page }) => {
  await page.goto(`${baseUrl}/app/#monitor`);
  const trigger = page.getByRole('button', { name: /quota/i }).first();
  await expect(trigger).toBeVisible();

  const opened = await openAndObserve(page, trigger, 'Provider quota detail');
  expect(opened.origin).toBe(`${opened.width}px 0px`);
  expect(opened.transitions.map((t) => t.property).sort()).toEqual(['opacity', 'scale']);
});

test('reduced motion opens popovers at rest, with nothing animating', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(`${baseUrl}/app/#monitor`);
  const trigger = page.getByRole('button', { name: /^Tokens .*show breakdown$/ });
  await expect(trigger).toBeVisible();

  const opened = await openAndObserve(page, trigger, 'Token breakdown');
  expect(opened.transitions).toEqual([]);
  expect(opened.opacity).toBe('1');
  expect(opened.scale).toBe('none');
  expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
});

const thinkingToggle = (page: Page) => page.getByRole('button', { name: /Thinking \(\d+ chars\)/ });

test('a disclosure keeps one glyph and turns it, reversing from mid-turn when clicked again', async ({ page }) => {
  await page.goto(`${baseUrl}/app/#sessions?session=motion-session`);
  const toggle = thinkingToggle(page);
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');

  const handle = await toggle.elementHandle();
  const observed = await page.evaluate(async (button) => {
    const el = button as HTMLElement;
    const frame = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const glyph = el.querySelector<HTMLElement>('[data-testid="disclosure-glyph"]');
    if (!glyph) throw new Error('disclosure glyph missing');
    const rotateFrom = (target: HTMLElement) => target.getAnimations().map((animation) => {
      const keyframes = (animation.effect as KeyframeEffect | null)?.getKeyframes() ?? [];
      return { property: (animation as CSSTransition).transitionProperty, from: keyframes[0]?.rotate, to: keyframes.at(-1)?.rotate };
    });
    el.click();
    await frame();
    const opening = rotateFrom(glyph);
    await new Promise((resolve) => setTimeout(resolve, 50));
    el.click();
    await frame();
    const reversing = rotateFrom(glyph);
    return {
      sameNode: el.querySelector('[data-testid="disclosure-glyph"]') === glyph,
      opening,
      reversing,
    };
  }, handle);

  expect(observed.sameNode).toBe(true);
  expect(observed.opening).toEqual([{ property: 'rotate', from: 'none', to: '90deg' }]);
  expect(observed.reversing).toHaveLength(1);
  expect(observed.reversing[0].to).toBe('none');
  expect(observed.reversing[0].from).not.toBe('90deg');
  expect(observed.reversing[0].from).not.toBe('none');

  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(toggle.getByTestId('disclosure-glyph')).toHaveCSS('rotate', '90deg');
  await expect(page.getByText('Weighing the two options before answering.')).toBeVisible();
});
