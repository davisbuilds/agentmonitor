import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, beforeEach, describe } from 'node:test';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-quota-raw-payload-'));
process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'test.db');
process.env.AGENTMONITOR_MAX_SSE_CLIENTS = '0';

const { initSchema } = await import('../src/db/schema.js');
const { closeDb, getDb } = await import('../src/db/connection.js');
const { upsertProviderQuotaSnapshot } = await import('../src/db/queries.js');
const { createApp } = await import('../src/app.js');
const {
  MAX_PROVIDER_QUOTA_RAW_PAYLOAD_BYTES,
  sanitizeProviderQuotaRawPayload,
} = await import('../src/provider-quotas/raw-payload.js');

let server: Server;
let baseUrl = '';

before(async () => {
  initSchema();
  server = createApp().listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(() => {
  const db = getDb();
  assert.equal(fs.realpathSync(db.name), fs.realpathSync(process.env.AGENTMONITOR_DB_PATH!));
  db.exec('DELETE FROM provider_quotas; DELETE FROM provider_quota_samples; DELETE FROM events; DELETE FROM sessions; DELETE FROM agents;');
});

after(async () => {
  if (server) {
    await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
  }
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('sanitizeProviderQuotaRawPayload allowlist and byte cap', () => {
  test('sanitizes claude raw_payload to allowlisted fields and bounds strings', () => {
    const longVersion = 'v'.repeat(400);
    const result = sanitizeProviderQuotaRawPayload('claude', {
      version: longVersion,
      session_id: 'secret-session',
      cost: { total_cost_usd: 99 },
      cwd: '/Users/example/private',
      rate_limits: {
        five_hour: { used_percentage: 25.5, resets_at: 1780000000, extra: 'drop' },
        seven_day: { used_percentage: 60, resets_at: '2026-12-05T00:00:00Z', bogus: 123 },
        unknown_window: { used_percentage: 10 },
      },
    });
    assert.ok(result);
    const parsed = JSON.parse(result) as Record<string, unknown>;
    assert.deepEqual(parsed, {
      version: 'v'.repeat(256),
      rate_limits: {
        five_hour: { used_percentage: 25.5, resets_at: 1780000000 },
        seven_day: { used_percentage: 60, resets_at: '2026-12-05T00:00:00Z' },
      },
    });
  });

  test('sanitizes antigravity raw_payload to allowlisted fields and bounded safe bucket keys', () => {
    const result = sanitizeProviderQuotaRawPayload('antigravity', {
      product: 'antigravity',
      version: '1.5.15',
      plan_tier: 'Google AI Pro',
      agent_state: 'idle',
      cycle_mode: 'auto',
      email: 'private@example.com',
      subagents: [{ name: 'self', prompt: 'secret' }],
      conversation_title: 'Sensitive title',
      workspace: { project_dir: '/Users/example/secret' },
      quota: {
        'gemini-5h': { remaining_fraction: 0.9, reset_time: '2026-12-01T02:00:00Z', reset_in_seconds: 3600, disabled: false, secret: 'x' },
        'gemini-weekly': { remaining_fraction: 0.7, reset_time: '2026-12-07T00:00:00Z', reset_in_seconds: 90000 },
        '3p-5h': { remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z', reset_in_seconds: 0 },
        '3p-weekly': { remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z', reset_in_seconds: 0 },
        'unlisted-bucket': { remaining_fraction: 0.1, token: 'drop-me' },
        'argon-weekly': { remaining_amount: 42 },
        'bad key with spaces': { remaining_fraction: 0.5 },
        constructor: { remaining_fraction: 0.5 },
      },
    });
    assert.ok(result);
    assert.deepEqual(JSON.parse(result), {
      product: 'antigravity',
      version: '1.5.15',
      plan_tier: 'Google AI Pro',
      agent_state: 'idle',
      cycle_mode: 'auto',
      quota: {
        'gemini-5h': { remaining_fraction: 0.9, reset_time: '2026-12-01T02:00:00Z', reset_in_seconds: 3600, disabled: false },
        'gemini-weekly': { remaining_fraction: 0.7, reset_time: '2026-12-07T00:00:00Z', reset_in_seconds: 90000 },
        '3p-5h': { remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z', reset_in_seconds: 0 },
        '3p-weekly': { remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z', reset_in_seconds: 0 },
        'unlisted-bucket': { remaining_fraction: 0.1 },
        'argon-weekly': { remaining_amount: 42 },
      },
    });

    const manyBuckets: Record<string, unknown> = {};
    for (let i = 0; i < 70; i += 1) {
      manyBuckets[`pool-${i}`] = { remaining_fraction: 0.5 };
    }
    const capped = sanitizeProviderQuotaRawPayload('antigravity', { quota: manyBuckets }, 64 * 1024);
    assert.ok(capped);
    const parsedCapped = JSON.parse(capped) as { quota: Record<string, unknown> };
    assert.equal(Object.keys(parsedCapped.quota).length, 64);
  });

  test('sanitizes codex raw_payload including nested account and rateLimitsByLimitId without retaining email', () => {
    const manyLimits: Record<string, unknown> = {
      codex: {
        limitId: 'codex',
        limitName: 'Codex Default',
        planType: 'plus',
        rateLimitReachedType: null,
        primary: { usedPercent: 24, resetsAt: 1780063813, windowDurationMins: 300, extra: true },
        secondary: { usedPercent: 57, resetsAt: 1780188058, windowDurationMins: 10080 },
        credits: { hasCredits: true, unlimited: false, balance: '825.62', secret_token: 'nope' },
      },
    };
    for (let i = 0; i < 25; i += 1) {
      manyLimits[`extra-${i}`] = { limitId: `extra-${i}` };
    }

    const result = sanitizeProviderQuotaRawPayload('codex', {
      account: { account: { email: 'private@example.com', planType: 'plus' }, extra: 'drop' },
      rate_limits: {
        rateLimitsByLimitId: manyLimits,
      },
      extraRoot: 'drop',
    });
    assert.ok(result);
    const parsed = JSON.parse(result) as {
      account?: Record<string, unknown>;
      rate_limits?: { limit_ids?: string[]; [k: string]: unknown };
    };
    assert.deepEqual(parsed.account, { planType: 'plus' });
    assert.equal(parsed.rate_limits?.limitId, 'codex');
    assert.equal(parsed.rate_limits?.limitName, 'Codex Default');
    assert.deepEqual(parsed.rate_limits?.primary, { usedPercent: 24, resetsAt: 1780063813, windowDurationMins: 300 });
    assert.deepEqual(parsed.rate_limits?.credits, { hasCredits: true, unlimited: false, balance: '825.62' });
    assert.equal(parsed.rate_limits?.limit_ids?.length, 16);
    assert.equal(result.includes('private@example.com'), false);
    assert.equal(result.includes('secret_token'), false);
  });

  test('enforces UTF-8 byte cap with deterministic truncation sentinel and handles pre-serialized strings', () => {
    const oversized = sanitizeProviderQuotaRawPayload('antigravity', {
      product: 'a'.repeat(256),
      version: 'b'.repeat(256),
      plan_tier: 'c'.repeat(256),
      agent_state: 'd'.repeat(256),
      cycle_mode: 'e'.repeat(256),
    }, 200);
    assert.ok(oversized);
    assert.ok(Buffer.byteLength(oversized, 'utf8') <= 200);
    const sentinel = JSON.parse(oversized) as { _truncated: boolean; _original_bytes: number; provider: string };
    assert.equal(sentinel._truncated, true);
    assert.ok(sentinel._original_bytes > 200);
    assert.equal(sentinel.provider, 'antigravity');

    assert.equal(sanitizeProviderQuotaRawPayload('antigravity', oversized, 200), oversized);
    assert.equal(sanitizeProviderQuotaRawPayload('claude', 'not-valid-json{'), null);
    assert.equal(sanitizeProviderQuotaRawPayload('claude', { unknown: 'only' }), null);
    assert.equal(sanitizeProviderQuotaRawPayload('claude', null), null);
    assert.equal(MAX_PROVIDER_QUOTA_RAW_PAYLOAD_BYTES, 4096);
  });

  for (const failingSource of ['claude-statusline', 'claude-oauth-usage']) {
    test(`writeProviderQuotaSnapshot enforces allowlist on write and re-sanitizes the kept raw_payload after a ${failingSource} failure`, () => {
      const db = getDb();
      upsertProviderQuotaSnapshot({
        provider: 'claude',
        status: 'available',
        source: 'claude-statusline',
        updated_at: '2026-12-01T10:00:00.000Z',
        primary: { used_percent: 15, resets_at: 1780000000, window_minutes: 300 },
        raw_payload: {
          version: '2.1.300',
          session_id: 'must-not-persist',
          prompt: 'secret prompt text',
          rate_limits: { five_hour: { used_percentage: 15, resets_at: 1780000000 } },
        },
      });

      const firstRow = db.prepare('SELECT raw_payload FROM provider_quotas WHERE provider = ?').get('claude') as { raw_payload: string };
      assert.equal(firstRow.raw_payload.includes('must-not-persist'), false);
      assert.equal(firstRow.raw_payload.includes('secret prompt text'), false);
      assert.equal(JSON.parse(firstRow.raw_payload).version, '2.1.300');

      db.prepare('UPDATE provider_quotas SET raw_payload = ? WHERE provider = ?').run(
        JSON.stringify({ version: '2.1.300', legacy_secret: 'must-be-stripped-on-carry-forward' }),
        'claude',
      );

      upsertProviderQuotaSnapshot({
        provider: 'claude',
        status: 'error',
        source: failingSource,
        updated_at: '2026-12-01T10:05:00.000Z',
        error_message: 'timeout',
      });

      const carriedRow = db.prepare('SELECT raw_payload FROM provider_quotas WHERE provider = ?').get('claude') as { raw_payload: string };
      assert.deepEqual(JSON.parse(carriedRow.raw_payload), { version: '2.1.300' });
    });
  }
});

describe('HTTP /api/provider-quotas body limits and route hardening', () => {
  test('rejects bodies larger than 64kb on /api/provider-quotas with 413 while /api/events accepts >64kb up to 1mb', async () => {
    const largeQuotaBody = JSON.stringify({
      version: '1.0.0',
      padding: 'x'.repeat(70 * 1024),
      rate_limits: { five_hour: { used_percentage: 10, resets_at: 1780000000 } },
    });

    for (const endpoint of [
      '/api/provider-quotas/claude/statusline',
      '/api/provider-quotas/antigravity/statusline',
      '/api/provider-quotas/codex',
    ]) {
      const res = await fetch(`${baseUrl}${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: largeQuotaBody,
      });
      assert.equal(res.status, 413, `expected 413 on ${endpoint}, got ${res.status}`);
    }

    const largeEventRes = await fetch(`${baseUrl}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session_id: 'large-event-session',
        agent_type: 'claude_code',
        event_type: 'tool_use',
        tool_name: 'Bash',
        metadata: { payload: 'x'.repeat(70 * 1024) },
      }),
    });
    assert.equal(largeEventRes.status, 201, 'POST /api/events must still accept payloads over 64kb');
  });

  test('POST /api/provider-quotas/:provider rejects arrays, primitives, and invalid status/agent_type and picks allowlisted fields', async () => {
    for (const invalidBody of ['[]', '["a"]', '123', '"hello"', 'null']) {
      const res = await fetch(`${baseUrl}/api/provider-quotas/codex`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: invalidBody,
      });
      assert.equal(res.status, 400, `expected 400 for body ${invalidBody}, got ${res.status}`);
    }

    const badStatusRes = await fetch(`${baseUrl}/api/provider-quotas/codex`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'bogus_status' }),
    });
    assert.equal(badStatusRes.status, 400);

    const badAgentRes = await fetch(`${baseUrl}/api/provider-quotas/codex`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent_type: 'evil_agent' }),
    });
    assert.equal(badAgentRes.status, 400);

    const validRes = await fetch(`${baseUrl}/api/provider-quotas/codex`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        status: 'available',
        source: 'manual',
        plan_type: 'plus',
        unexpected_field: 'ignored',
        primary: { used_percent: 33, resets_at: 1780000000, window_minutes: 300 },
        raw_payload: {
          account: { planType: 'plus', email: 'private@example.com' },
          rate_limits: { limitId: 'codex', primary: { usedPercent: 33 } },
          secret: 'drop-me',
        },
      }),
    });
    assert.equal(validRes.status, 202);

    const row = getDb().prepare('SELECT plan_type, primary_used_percent, raw_payload FROM provider_quotas WHERE provider = ?').get('codex') as {
      plan_type: string | null;
      primary_used_percent: number | null;
      raw_payload: string | null;
    };
    assert.equal(row.plan_type, 'plus');
    assert.equal(row.primary_used_percent, 33);
    assert.ok(row.raw_payload);
    assert.equal(row.raw_payload.includes('private@example.com'), false);
    assert.equal(row.raw_payload.includes('drop-me'), false);
    assert.deepEqual(JSON.parse(row.raw_payload), {
      account: { planType: 'plus' },
      rate_limits: { limitId: 'codex', primary: { usedPercent: 33 } },
    });
  });
});


test('quota ingestion accepts bounded separate buckets and rejects invalid bucket identities', async () => {
  const post = (buckets: unknown) => fetch(`${baseUrl}/api/provider-quotas/antigravity`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ buckets }),
  });
  const valid = await post([{ id: 'requests', remaining_amount: 42 }]);
  assert.equal(valid.status, 202);
  const quotas = await import('../src/db/queries.js');
  assert.equal(quotas.getProviderQuotas().find(row => row.provider === 'antigravity')?.buckets[0]?.remaining_amount, 42);
  for (const invalid of [null, [{ id: '' }], [{ id: 'same' }, { id: 'same' }], [{ id: 'requests', remaining_amount: -1 }]]) {
    const response = await post(invalid);
    assert.equal(response.status, 400);
    await response.body?.cancel();
  }
});
