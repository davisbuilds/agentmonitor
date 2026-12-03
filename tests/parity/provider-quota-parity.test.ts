/**
 * Black-box parity tests for provider quota ingestion.
 * Contract tests for the TypeScript runtime.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  getJson,
  postJson,
} from './helpers/runtime.js';

test('GET /api/v2/monitor/stats carries pushed provider quota snapshots', async () => {
  await postJson('/api/provider-quotas/claude/statusline', {
    rate_limits: {
      five_hour: { used_percentage: 12, resets_at: 1_776_933_923 },
      seven_day: { used_percentage: 34, resets_at: 1_777_416_387 },
    },
  });
  await postJson('/api/provider-quotas/codex', {
    status: 'available',
    source: 'parity-test',
    plan_type: 'plus',
    primary: { used_percent: 5, resets_at: '2026-04-23T08:45:23Z', window_minutes: 300 },
    secondary: { used_percent: 24, resets_at: '2026-04-28T22:46:27Z', window_minutes: 10080 },
    credits: { has_credits: false, unlimited: false, balance: '0' },
  });

  const res = await getJson('/api/v2/monitor/stats');
  assert.equal(res.status, 200);

  const body = (await res.json()).quota_monitor;
  assert.equal(Array.isArray(body), true);

  const claude = body.find((row: { provider: string }) => row.provider === 'claude');
  assert.ok(claude, 'missing claude_code usage row');
  assert.equal(claude.agent_type, 'claude_code');
  assert.equal(claude.status, 'available');
  assert.equal(claude.primary.used_percent, 12);
  assert.equal(claude.primary.window_minutes, 300);
  assert.equal(claude.secondary.used_percent, 34);
  assert.equal(claude.secondary.window_minutes, 10080);

  const codex = body.find((row: { provider: string }) => row.provider === 'codex');
  assert.ok(codex, 'missing codex usage row');
  assert.equal(codex.agent_type, 'codex');
  assert.equal(codex.status, 'available');
  assert.equal(codex.plan_type, 'plus');
  assert.equal(codex.primary.used_percent, 5);
  assert.equal(codex.secondary.used_percent, 24);
  assert.equal(codex.credits.has_credits, false);
});
