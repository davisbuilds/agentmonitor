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
let getStats: typeof import('../src/db/queries.js').getStats;
let broadcaster: typeof import('../src/sse/emitter.js').broadcaster;
/* eslint-enable @typescript-eslint/consistent-type-imports */

test.beforeAll(async () => {
  const builtIndex = path.join(process.cwd(), 'frontend', 'dist', 'index.html');
  if (!fs.existsSync(builtIndex)) {
    throw new Error('frontend/dist/index.html is missing. Run `pnpm build` before Playwright tests.');
  }
  tempDir = await useIsolatedDb('agentmonitor-e2e-harness-drift-');

  const { initSchema } = await import('../src/db/schema.js');
  ({ closeDb } = await import('../src/db/connection.js'));
  ({ getStats } = await import('../src/db/queries.js'));
  ({ broadcaster } = await import('../src/sse/emitter.js'));
  const { createApp } = await import('../src/app.js');
  initSchema();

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

interface UnknownKind {
  harness: string;
  signal: 'unknown_record_kind';
  record_kind: string;
  first_seen_version: string | null;
  first_seen_at: string | null;
  records: number;
  sources: number;
}
interface YieldDrop {
  harness: string;
  signal: 'yield_drop';
  yield: string;
  label: string;
  first_seen_version: string | null;
  first_seen_at: string | null;
  rate: number;
  baseline_rate: number;
  opportunities: number;
}
interface TranscriptsMissing {
  harness: string;
  signal: 'transcripts_missing';
  live_source: 'hook' | 'otel';
  first_seen_version: null;
  first_seen_at: string | null;
  sessions: number;
  with_transcript: number;
}
interface DiscardedInput {
  harness: string;
  signal: 'discarded_input';
  channel: 'otel_log' | 'otel_metric' | 'event_post';
  name: string;
  outcome: 'unmapped' | 'no_session' | 'untyped' | 'refused';
  first_seen_version: string | null;
  first_seen_at: string | null;
  records: number;
  share: number;
  window_days: number;
}
type Finding = UnknownKind | YieldDrop | TranscriptsMissing | DiscardedInput;
const push = (findings: Finding[], total = findings.length) => broadcaster.broadcast('stats', {
  ...getStats(), harness_drift: { collected: true, total, findings },
} as unknown as Record<string, unknown>);

test('the header names record kinds no parser knows, by harness and first version', async ({ page }) => {
  await page.goto(`${baseUrl}/app/`);
  await expect(page.getByRole('heading', { name: 'Active Agents' })).toBeVisible();
  const notice = page.getByTestId('harness-drift-notice');
  await expect(notice).toHaveCount(0);

  const findings: Finding[] = [
    { harness: 'claude', signal: 'unknown_record_kind', record_kind: 'brand-new-record', first_seen_version: '2.1.349', first_seen_at: '2026-12-16T09:00:00.000Z', records: 1234, sources: 2 },
    { harness: 'antigravity', signal: 'unknown_record_kind', record_kind: 'transcript/FUTURE_STEP_TYPE', first_seen_version: null, first_seen_at: null, records: 1, sources: 1 },
  ];
  await expect(async () => { push(findings, 5); await expect(notice).toBeVisible({ timeout: 500 }); }).toPass();
  await expect(notice).toHaveText('5 harness changes');
  await notice.click();
  const dialog = page.getByRole('dialog', { name: 'Harness changes' });
  const rows = dialog.getByTestId('harness-drift-finding');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText('brand-new-record');
  await expect(rows.nth(0)).toContainText('1.2K records');
  await expect(rows.nth(0)).toContainText('Claude Code 2.1.349, first seen Dec 16, 2026');
  await expect(rows.nth(1)).toContainText('transcript/FUTURE_STEP_TYPE');
  await expect(rows.nth(1)).toContainText('1 record');
  await expect(rows.nth(1)).toContainText(/Antigravity\s*$/);
  await expect(dialog).toContainText('and 3 more.');
  await expect(dialog).toContainText('src/parser/record-types.ts');

  push(findings.slice(0, 1));
  await expect(notice).toHaveText('Harness change');

  push([]);
  await expect(notice).toHaveCount(0);
});

test('a falling share names what is arriving less often, by how much, and since which version', async ({ page }) => {
  await page.goto(`${baseUrl}/app/`);
  await expect(page.getByRole('heading', { name: 'Active Agents' })).toBeVisible();
  const notice = page.getByTestId('harness-drift-notice');
  const drop: YieldDrop = {
    harness: 'codex', signal: 'yield_drop', yield: 'token_count.usage', label: 'token counts that carry totals',
    first_seen_version: '0.181.0', first_seen_at: '2026-12-08T10:00:00.000Z', rate: 0.124, baseline_rate: 0.998, opportunities: 640,
  };
  await expect(async () => { push([drop]); await expect(notice).toBeVisible({ timeout: 500 }); }).toPass();
  await expect(notice).toHaveText('Harness change');
  await notice.click();
  const dialog = page.getByRole('dialog', { name: 'Harness changes' });
  const row = dialog.getByTestId('harness-drift-finding');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('Fewer token counts that carry totals');
  await expect(row).toContainText('12%, was 100%');
  await expect(row).toContainText('Codex 0.181.0, first seen Dec 8, 2026');
  await expect(dialog).toContainText('src/drift/yields.ts');
  await expect(dialog).toContainText('amon drift report shows a record that lost it');
  await expect(dialog).toContainText('src/drift/dispositions.ts');
  await expect(dialog).not.toContainText('src/parser/record-types.ts');

  push([drop, { harness: 'claude', signal: 'unknown_record_kind', record_kind: 'brand-new-record', first_seen_version: '2.1.349', first_seen_at: '2026-12-16T09:00:00.000Z', records: 2, sources: 1 }]);
  await expect(dialog.getByTestId('harness-drift-finding')).toHaveCount(2);
  await expect(dialog).toContainText('src/parser/record-types.ts');
});

test('live sessions with no transcript are named with how many of the recent ones have one', async ({ page }) => {
  await page.goto(`${baseUrl}/app/`);
  await expect(page.getByRole('heading', { name: 'Active Agents' })).toBeVisible();
  const notice = page.getByTestId('harness-drift-notice');
  const missing: TranscriptsMissing = {
    harness: 'claude', signal: 'transcripts_missing', live_source: 'hook', first_seen_version: null,
    first_seen_at: '2026-12-20T05:30:00.000Z', sessions: 8, with_transcript: 1,
  };
  await expect(async () => {
    broadcaster.broadcast('stats', { ...getStats(), harness_drift: { collected: false, total: 1, findings: [missing] } } as unknown as Record<string, unknown>);
    await expect(notice).toBeVisible({ timeout: 500 });
  }).toPass();
  await expect(notice).toHaveText('Harness change');
  await notice.click();
  const dialog = page.getByRole('dialog', { name: 'Harness changes' });
  const row = dialog.getByTestId('harness-drift-finding');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('Live sessions with no transcript');
  await expect(row).toContainText('1 of the last 8 have one');
  await expect(row).toContainText('Claude Code, first seen Dec 20, 2026');
  await expect(dialog).toContainText('where the harness writes transcripts now');
  await expect(dialog).not.toContainText('src/drift/yields.ts');
  await expect(dialog).not.toContainText('src/parser/record-types.ts');
});

test('dropped input is named with its channel, what became of it and how much of the channel it is', async ({ page }) => {
  await page.goto(`${baseUrl}/app/`);
  await expect(page.getByRole('heading', { name: 'Active Agents' })).toBeVisible();
  const notice = page.getByTestId('harness-drift-notice');
  const dropped = (harness: string, channel: DiscardedInput['channel'], name: string, outcome: DiscardedInput['outcome'], version: string | null): DiscardedInput => ({
    harness, signal: 'discarded_input', channel, name, outcome, first_seen_version: version, first_seen_at: '2026-12-21', records: 1840, share: 0.153, window_days: 14,
  });
  const findings = [
    dropped('codex', 'otel_log', 'codex.tool_outcome', 'unmapped', '0.181.0'),
    dropped('claude', 'otel_metric', 'claude_code.token.usage:reasoning', 'untyped', '2.1.352'),
    dropped('claude', 'event_post', 'tool_use:tokens_in', 'refused', null),
    dropped('other', 'otel_log', '(protobuf)', 'refused', null),
  ];
  await expect(async () => {
    broadcaster.broadcast('stats', { ...getStats(), harness_drift: { collected: false, total: findings.length, findings } } as unknown as Record<string, unknown>);
    await expect(notice).toBeVisible({ timeout: 500 });
  }).toPass();
  await expect(notice).toHaveText('4 harness changes');
  await notice.click();
  const dialog = page.getByRole('dialog', { name: 'Harness changes' });
  const rows = dialog.getByTestId('harness-drift-finding');
  await expect(rows).toHaveCount(4);
  await expect(rows.nth(0)).toContainText('codex.tool_outcome');
  await expect(rows.nth(0)).toContainText('1.8K dropped, not mapped');
  await expect(rows.nth(0)).toContainText('OTEL log event, 15% of what it sent in 14 days');
  await expect(rows.nth(0)).toContainText('Codex 0.181.0, first seen Dec 21, 2026');
  await expect(rows.nth(1)).toContainText('1.8K stored as input tokens');
  await expect(rows.nth(1)).toContainText('OTEL metric, 15%');
  await expect(rows.nth(2)).toContainText('1.8K refused');
  await expect(rows.nth(2)).toContainText('event post, 15%');
  await expect(rows.nth(2)).toContainText('Claude Code, first seen Dec 21, 2026');
  await expect(rows.nth(3)).toContainText('(protobuf)');
  await expect(rows.nth(3)).toContainText('A sender that names no harness, first seen Dec 21, 2026');
  await expect(dialog).toContainText('is being dropped or misread');
  await expect(dialog).toContainText('A refused one clears within two days of the sender being fixed');
  await expect(dialog).not.toContainText('src/parser/record-types.ts');
});
