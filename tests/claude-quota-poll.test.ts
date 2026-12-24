import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, beforeEach } from 'node:test';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-claude-quota-'));
const dbPath = path.join(tempDir, 'agentmonitor.db');
process.env.AGENTMONITOR_DB_PATH = dbPath;

const { createApp } = await import('../src/app.js');
const { closeDb, getDb } = await import('../src/db/connection.js');
const { initSchema } = await import('../src/db/schema.js');
const { getProviderQuotas } = await import('../src/db/queries.js');
const { pollClaudeQuotaSnapshot } = await import('../src/provider-quotas/claude.js');

const marker = randomUUID();
const securityPath = path.join(tempDir, 'security');
const fiveHourReset = '2035-01-01T00:00:00.000Z';
const sevenDayReset = '2035-01-07T00:00:00.000Z';
const usage = {
  five_hour: { utilization: 12.5, resets_at: fiveHourReset },
  seven_day: { utilization: 33, resets_at: sevenDayReset },
  seven_day_opus: null,
  ignored: marker,
};
const claude = () => getProviderQuotas().find(row => row.provider === 'claude')!;
const sampleCount = () => getDb().prepare('SELECT COUNT(*) AS count FROM provider_quota_samples').get();

function credentials(expiresAt: number, subscriptionType = 'max', accessToken = marker, rateLimitTier?: unknown) {
  process.env.TEST_CLAUDE_KEYCHAIN_PAYLOAD = JSON.stringify({
    claudeAiOauth: { accessToken, expiresAt, subscriptionType, rateLimitTier, refreshToken: `refresh-${marker}`, scopes: [marker] },
  });
}
const historyPlans = () => getDb().prepare('SELECT source, plan_type, observation_count, start_reason, end_reason FROM provider_quota_bucket_history WHERE bucket_id = ? ORDER BY id')
  .all('primary') as Array<{ source: string; plan_type: string | null; observation_count: number; start_reason: string; end_reason: string | null }>;
const tick = () => new Promise(resolve => setTimeout(resolve, 5));
const samplePlans = () => getDb().prepare('SELECT plan_type FROM provider_quota_samples ORDER BY id').pluck().all();

let requests: Array<{ url?: string; method?: string; beta?: string | string[]; contentType?: string; userAgent?: string; authenticated: boolean }>;
let respond: (req: IncomingMessage, res: ServerResponse) => void;
let respondProfile: (req: IncomingMessage, res: ServerResponse) => void;
let respondProbe: (req: IncomingMessage, res: ServerResponse) => void;
let probes: Array<{ method?: string; authorization?: string; headers: Record<string, string | string[] | undefined>; body: string }>;

const setupToken = `sk-ant-oat01-fake-${randomUUID()}`;
const tokenPath = path.join(tempDir, 'claude-token.env');
const fiveHourResetSeconds = String(Date.parse(fiveHourReset) / 1000);
const sevenDayResetSeconds = String(Date.parse(sevenDayReset) / 1000);
const rateLimitHeaders = (overrides: Record<string, string | null> = {}) => Object.fromEntries(Object.entries({
  'anthropic-ratelimit-unified-status': 'allowed',
  'anthropic-ratelimit-unified-5h-status': 'allowed',
  'anthropic-ratelimit-unified-5h-utilization': '0.1',
  'anthropic-ratelimit-unified-5h-reset': fiveHourResetSeconds,
  'anthropic-ratelimit-unified-7d-status': 'allowed',
  'anthropic-ratelimit-unified-7d-utilization': '0.71',
  'anthropic-ratelimit-unified-7d-reset': sevenDayResetSeconds,
  'anthropic-ratelimit-unified-representative-claim': 'five_hour',
  ...overrides,
}).filter((entry): entry is [string, string] => entry[1] !== null));

function writeTokenFile(content: string, mode = 0o600) {
  fs.rmSync(tokenPath, { recursive: true, force: true });
  fs.writeFileSync(tokenPath, content, { mode });
  fs.chmodSync(tokenPath, mode);
  return tokenPath;
}
const usageRequests = () => requests.filter(request => request.url === '/api/oauth/usage');

function profile(organization: unknown, extra: Record<string, unknown> = {}) {
  respondProfile = (_, res) => res.end(JSON.stringify({ ...extra, organization }));
}

const usageServer = createServer((req, res) => {
  if (req.url === '/v1/messages') {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const { authorization, ...headers } = req.headers;
      probes.push({ method: req.method, authorization, headers, body: Buffer.concat(chunks).toString('utf8') });
      respondProbe(req, res);
    });
    return;
  }
  requests.push({
    url: req.url,
    method: req.method,
    beta: req.headers['anthropic-beta'],
    contentType: req.headers['content-type'],
    userAgent: req.headers['user-agent'],
    authenticated: req.headers.authorization === `Bearer ${marker}`,
  });
  if (req.url === '/api/oauth/profile') respondProfile(req, res);
  else respond(req, res);
});
let app: Server;

function url(server: Server) {
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

let lastPoll = '';

async function poll(timeoutMs?: number, signInFile?: string) {
  const started = performance.now();
  const sent = requests.length;
  const probed = probes.length;
  await pollClaudeQuotaSnapshot({ securityPath, baseUrl: url(usageServer), timeoutMs, signInFile });
  lastPoll = `last poll took ${Math.round(performance.now() - started)} ms, sent ${requests.length - sent} usage request(s) `
    + `and ${probes.length - probed} probe(s), error_message ${JSON.stringify(claude().error_message)}`;
}

async function postStatusline() {
  const response = await fetch(`${url(app)}/api/provider-quotas/claude/statusline`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rate_limits: { five_hour: { used_percentage: 42 } } }),
  });
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { accepted: true });
}

before(async () => {
  fs.writeFileSync(securityPath, `#!/bin/sh
[ "$#" = 4 ] && [ "$1" = find-generic-password ] && [ "$2" = -s ] && [ "$3" = "Claude Code-credentials" ] && [ "$4" = -w ] || exit 2
if [ "$TEST_CLAUDE_KEYCHAIN_FAILURE" = 1 ]; then
  printf '%s' "$TEST_CLAUDE_KEYCHAIN_PAYLOAD" >&2
  exit 1
fi
printf '%s' "$TEST_CLAUDE_KEYCHAIN_PAYLOAD"
`, { mode: 0o700 });
  initSchema();
  app = createApp().listen(0, '127.0.0.1');
  usageServer.listen(0, '127.0.0.1');
  await Promise.all([once(app, 'listening'), once(usageServer, 'listening')]);
});

beforeEach(() => {
  const db = getDb();
  assert.equal(fs.realpathSync(db.name), fs.realpathSync(dbPath));
  db.exec(`DELETE FROM provider_quotas; DELETE FROM provider_quota_samples;
    DELETE FROM provider_quota_bucket_history; DELETE FROM provider_quota_collection_state;`);
  delete process.env.TEST_CLAUDE_KEYCHAIN_FAILURE;
  credentials(Date.now() + 60_000);
  requests = [];
  probes = [];
  respond = (_, res) => res.end(JSON.stringify(usage));
  respondProfile = (_, res) => res.writeHead(404).end();
  respondProbe = (_, res) => res.writeHead(200, rateLimitHeaders()).end(JSON.stringify({ content: [{ text: setupToken }] }));
  fs.rmSync(tokenPath, { recursive: true, force: true });
});

after(async () => {
  for (const server of [app, usageServer]) {
    if (server?.listening) {
      server.close();
      server.closeAllConnections();
      await once(server, 'close');
    }
  }
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('Claude OAuth usage writes both plan windows and a history sample', async () => {
  await poll();
  assert.equal(claude().source, 'claude-oauth-usage');
  assert.equal(claude().status, 'available', lastPoll);
  assert.equal(claude().stale, false);
  assert.equal(claude().windows_observed_at, claude().updated_at);
  assert.deepEqual(claude().primary, {
    used_percent: 12.5, remaining_percent: 87.5, resets_at: fiveHourReset, window_minutes: 300,
  });
  assert.deepEqual(claude().secondary, {
    used_percent: 33, remaining_percent: 67, resets_at: sevenDayReset, window_minutes: 10080,
  });
  assert.deepEqual(sampleCount(), { count: 1 });
  const sent = { method: 'GET', beta: 'oauth-2025-04-20', contentType: 'application/json', userAgent: requests[0]?.userAgent, authenticated: true };
  assert.deepEqual(requests, [{ url: '/api/oauth/usage', ...sent }, { url: '/api/oauth/profile', ...sent }]);
  assert.match(requests[0]?.userAgent ?? '', /^claude-code\//);

  await postStatusline();
  assert.equal(claude().source, 'claude-statusline');
});

function forgetRecordedPlan() {
  getDb().exec('DELETE FROM provider_quota_collection_state');
}

test('the live account plan is recorded, narrowed by a rate-limit tier that names it', async () => {
  credentials(Date.now() + 60_000, 'pro', marker, 'default_claude_ai');
  for (const [organizationType, tier, expected] of [
    ['claude_max', 'default_claude_max_5x', 'max_5x'],
    ['claude_max', 'default_claude_max_20x', 'max_20x'],
    ['claude_max', null, 'max'],
    ['claude_pro', 'default_claude_ai', 'pro'],
    ['claude_team', 'default_claude_max_5x', 'team'],
    ['claude_enterprise', undefined, 'enterprise'],
  ] as const) {
    profile({ organization_type: organizationType, rate_limit_tier: tier });
    await poll();
    assert.equal(claude().status, 'available', lastPoll);
    assert.equal(claude().plan_type, expected, `${organizationType} ${tier}`);
    assert.equal(historyPlans().at(-1)?.plan_type, expected);
    assert.equal(samplePlans().at(-1), expected);
  }
});

test('the live plan beats a stale plan in the stored sign-in', async () => {
  credentials(Date.now() + 60_000, 'max', marker, 'default_claude_max_5x');
  profile({ organization_type: 'claude_max', rate_limit_tier: 'default_claude_max_20x' });
  await poll();
  await postStatusline();
  assert.equal(claude().plan_type, 'max_20x');
  assert.deepEqual(new Set(historyPlans().map(row => row.plan_type)), new Set(['max_20x']));
  assert.deepEqual(new Set(samplePlans()), new Set(['max_20x']));
});

test('a failed live check keeps the poll available and carries the last live plan without flapping', async () => {
  credentials(Date.now() + 60_000, 'max', marker, 'default_claude_max_5x');
  profile({ organization_type: 'claude_max', rate_limit_tier: 'default_claude_max_20x' });
  await poll();
  const failures: Array<[string, (req: IncomingMessage, res: ServerResponse) => void]> = [
    ['HTTP 500', (_, res) => res.writeHead(500).end()],
    ['HTTP 429', (_, res) => res.writeHead(429).end()],
    ['invalid JSON', (_, res) => res.end('{')],
    ['null body', (_, res) => res.end('null')],
    ['no organization', (_, res) => res.end(JSON.stringify({ account: {} }))],
    ['unknown organization type', (_, res) => res.end(JSON.stringify({ organization: { organization_type: 'api' } }))],
    ['redirect', (_, res) => res.writeHead(302, { Location: `${url(usageServer)}/redirected` }).end()],
    ['hung body', (_, res) => res.writeHead(200).flushHeaders()],
  ];
  for (const [label, failure] of failures) {
    respondProfile = failure;
    await poll(1_000);
    assert.equal(claude().status, 'available', `${label}: ${lastPoll}`);
    assert.equal(claude().error_message, null, label);
    assert.equal(claude().plan_type, 'max_20x', label);
  }
  assert.equal(requests.some(request => request.url === '/redirected'), false);
  assert.deepEqual(historyPlans().map(row => [row.plan_type, row.observation_count, row.end_reason]),
    [['max_20x', failures.length + 1, null]]);

  const dayAgo = new Date(Date.now() - 25 * 60 * 60_000).toISOString();
  getDb().prepare("UPDATE provider_quota_collection_state SET identity_observed_at = ? WHERE provider = 'claude'").run(dayAgo);
  respondProfile = (_, res) => res.writeHead(500).end();
  await poll();
  await poll();
  assert.equal(claude().plan_type, 'max_5x');
  profile({ organization_type: 'claude_max', rate_limit_tier: 'default_claude_max_20x' });
  await poll();
  assert.deepEqual(historyPlans().map(row => row.plan_type), ['max_20x', 'max_5x', 'max_20x']);
  assert.deepEqual(samplePlans(), ['max_20x', 'max_5x', 'max_20x']);
});

test('without a live plan the stored sign-in names the plan, narrowed by a rate-limit tier that names it', async () => {
  for (const [subscriptionType, tier, expected] of [
    ['max', 'default_claude_max_5x', 'max_5x'],
    ['max', 'default_claude_max_20x', 'max_20x'],
    ['max', undefined, 'max'],
    ['pro', 'default_claude_ai', 'pro'],
    ['pro', 'default_claude_pro', 'pro'],
    ['team', 'team_premium', 'team_premium'],
  ] as const) {
    forgetRecordedPlan();
    credentials(Date.now() + 60_000, subscriptionType, marker, tier);
    await poll();
    assert.equal(claude().status, 'available', lastPoll);
    assert.equal(claude().plan_type, expected, `${subscriptionType} ${tier}`);
    assert.equal(historyPlans().at(-1)?.plan_type, expected);
    assert.equal(samplePlans().at(-1), expected);
  }
});

const malformedTiers = [
  `sk-ant-oat01-${marker}`,
  `default_claude_max_${'a'.repeat(400)}`,
  `max_${'0123456789abcdef'.repeat(2)}`,
  'default_claude_MAX_5x',
  'default_claude_max_5x\n',
  'max__5x',
  42,
  { tier: 'max_5x' },
];

function assertNoMarkerInDatabaseFiles() {
  const files = fs.readdirSync(tempDir).filter(name => name.startsWith(path.basename(dbPath)));
  assert.ok(files.includes(path.basename(dbPath)));
  for (const file of files) {
    assert.equal(fs.readFileSync(path.join(tempDir, file)).includes(marker), false, `credential field in ${file}`);
  }
}

test('a token-like, oversized or malformed live value is rejected', async () => {
  credentials(Date.now() + 60_000, 'pro');
  for (const tier of malformedTiers) {
    profile({ organization_type: 'claude_max', rate_limit_tier: tier });
    await poll();
    assert.equal(claude().status, 'available', lastPoll);
    assert.equal(claude().plan_type, 'max', JSON.stringify(tier));
  }
  for (const organizationType of [`claude_max_${marker}`, `sk-ant-oat01-${marker}`, 'CLAUDE_MAX', 'claude_max\n', `claude_${'max'.repeat(200)}`, 42, null]) {
    forgetRecordedPlan();
    profile({ organization_type: organizationType, rate_limit_tier: 'default_claude_max_20x' });
    await poll();
    assert.equal(claude().status, 'available', lastPoll);
    assert.equal(claude().plan_type, 'pro', JSON.stringify(organizationType));
  }
  assert.deepEqual(new Set(historyPlans().map(row => row.plan_type)), new Set(['max', 'pro']));
  assertNoMarkerInDatabaseFiles();
});

test('a token-like, oversized or malformed stored rate-limit tier records the subscription type alone', async () => {
  for (const tier of malformedTiers) {
    forgetRecordedPlan();
    credentials(Date.now() + 60_000, 'max', marker, tier);
    await poll();
    assert.equal(claude().status, 'available', lastPoll);
    assert.equal(claude().plan_type, 'max', JSON.stringify(tier));
  }
  assert.deepEqual(new Set(historyPlans().map(row => row.plan_type)), new Set(['max']));
  assertNoMarkerInDatabaseFiles();
});

test('statusline readings carry the plan the OAuth poll last observed, and only a plan change starts a new interval', async () => {
  profile({ organization_type: 'claude_max', rate_limit_tier: 'default_claude_max_5x' });
  await poll();
  await poll();
  await postStatusline();
  assert.equal(claude().source, 'claude-statusline');
  assert.equal(claude().plan_type, 'max_5x');
  await postStatusline();
  await tick();
  await poll();

  profile({ organization_type: 'claude_max', rate_limit_tier: 'default_claude_max_20x' });
  await poll();
  await postStatusline();
  assert.equal(claude().plan_type, 'max_20x');

  assert.deepEqual(historyPlans(), [
    { source: 'claude-oauth-usage', plan_type: 'max_5x', observation_count: 2, start_reason: 'initial', end_reason: 'context_changed' },
    { source: 'claude-statusline', plan_type: 'max_5x', observation_count: 2, start_reason: 'context_changed', end_reason: 'context_changed' },
    { source: 'claude-oauth-usage', plan_type: 'max_5x', observation_count: 1, start_reason: 'context_changed', end_reason: 'context_changed' },
    { source: 'claude-oauth-usage', plan_type: 'max_20x', observation_count: 1, start_reason: 'context_changed', end_reason: 'context_changed' },
    { source: 'claude-statusline', plan_type: 'max_20x', observation_count: 1, start_reason: 'context_changed', end_reason: null },
  ]);
  assert.deepEqual(samplePlans(), ['max_5x', 'max_5x', 'max_5x', 'max_20x', 'max_20x']);
});

test('an exhausted window above 100 percent is kept at 100 instead of being dropped', async () => {
  respond = (_, res) => res.end(JSON.stringify({
    five_hour: { utilization: 104.2, resets_at: fiveHourReset },
    seven_day: { utilization: 33, resets_at: sevenDayReset },
  }));
  await poll();
  assert.equal(claude().status, 'available', lastPoll);
  assert.deepEqual(claude().primary, {
    used_percent: 100, remaining_percent: 0, resets_at: fiveHourReset, window_minutes: 300,
  });

  respond = (_, res) => res.end(JSON.stringify({
    five_hour: { utilization: 150, resets_at: fiveHourReset },
    seven_day: { utilization: 101, resets_at: sevenDayReset },
  }));
  await poll();
  assert.equal(claude().status, 'available', lastPoll);
  assert.equal(claude().error_message, null);
  assert.equal(claude().primary?.used_percent, 100);
  assert.equal(claude().secondary?.used_percent, 100);
});

test('negative and non-numeric utilization still rejects that window', async () => {
  respond = (_, res) => res.end(JSON.stringify({
    five_hour: { utilization: -1, resets_at: fiveHourReset },
    seven_day: { utilization: 33, resets_at: sevenDayReset },
  }));
  await poll();
  assert.equal(claude().primary, null);
  assert.equal(claude().secondary?.used_percent, 33);

  respond = (_, res) => res.end(JSON.stringify({
    five_hour: { utilization: '12', resets_at: fiveHourReset },
    seven_day: { utilization: null, resets_at: sevenDayReset },
  }));
  await poll();
  assert.equal(claude().status, 'error', lastPoll);
  assert.equal(claude().error_message, 'Claude returned an invalid quota response.');
});

test('expired, missing and non-plan credentials record the poll failure beside a current statusline reading', async () => {
  await postStatusline();
  const reading = claude();

  credentials(Date.now() - 1);
  await poll();
  credentials(Date.now() + 60_000, 'api');
  await poll();
  credentials(Date.now() + 60_000, 'max', '');
  await poll();

  assert.equal(requests.length, 0);
  assert.equal(claude().status, 'available', lastPoll);
  assert.equal(claude().stale, false);
  assert.equal(claude().source, 'claude-statusline');
  assert.equal(claude().error_message, 'Claude subscription credentials are unavailable or expired.');
  assert.ok(Date.parse(claude().updated_at!) > Date.parse(reading.updated_at!));
  assert.deepEqual(claude().primary, reading.primary);
  assert.equal(claude().windows_observed_at, reading.windows_observed_at);
});

test('expired credentials mark the poll\'s own last reading stale', async () => {
  await poll();
  const reading = claude();
  credentials(Date.now() - 1);
  await poll();
  assert.equal(claude().status, 'error', lastPoll);
  assert.equal(claude().stale, true);
  assert.equal(claude().source, 'claude-oauth-usage');
  assert.deepEqual(claude().primary, reading.primary);
  assert.equal(claude().windows_observed_at, reading.windows_observed_at);
});

for (const status of [200, 401, 500]) {
  test(`a delayed HTTP ${status} poll preserves the statusline observation made in flight`, async () => {
    let reading: ReturnType<typeof claude> | undefined;
    let push: Promise<void> | undefined;
    respond = (_, res) => {
      push = postStatusline().then(() => { reading = claude(); });
      void push.then(() => res.writeHead(status).end(JSON.stringify(usage)), () => res.destroy());
    };

    await poll();
    await push;
    assert.equal(usageRequests().length, 1);
    assert.equal(reading?.source, 'claude-statusline');
    assert.deepEqual(claude(), reading);
    assert.deepEqual(sampleCount(), { count: 1 });
  });
}

test('an HTTP body timeout marks a gap while preserving the previous successful windows', async () => {
  await poll();
  assert.equal(claude().source, 'claude-oauth-usage');
  const reading = claude();
  respond = (_, res) => res.writeHead(200).flushHeaders();
  await poll(2_000);
  assert.equal(usageRequests().length, 2, lastPoll);
  assert.equal(claude().status, 'error', lastPoll);
  assert.equal(claude().stale, true);
  assert.deepEqual(claude().primary, reading.primary);
  assert.deepEqual(claude().secondary, reading.secondary);
  assert.equal(claude().windows_observed_at, reading.windows_observed_at);
});

test('the bearer token is absent from process output and every SQLite file', async (t) => {
  const output: string[] = [];
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write;
    t.mock.method(stream, 'write', (...args: unknown[]) => {
      output.push(String(args[0]));
      return Reflect.apply(write, stream, args);
    });
  }
  const containsMarker = (bytes: Buffer) => bytes.includes(marker);
  assert.equal(containsMarker(Buffer.from(`Authorization: Bearer ${marker}`)), true);

  respondProfile = (_, res) => res.end(marker);
  await poll();
  profile({ organization_type: 'claude_max', rate_limit_tier: `default_claude_max_${marker}`, name: marker },
    { account: { email: `${marker}@example.com`, uuid: marker } });
  await poll();
  const reading = claude();
  respond = (_, res) => res.end(marker);
  await poll();
  process.env.TEST_CLAUDE_KEYCHAIN_FAILURE = '1';
  await poll();

  assert.equal(reading.source, 'claude-oauth-usage');
  assert.equal(claude().status, 'error', lastPoll);
  assert.deepEqual(claude().primary, reading.primary);
  assert.equal(claude().windows_observed_at, reading.windows_observed_at);
  assert.equal(reading.plan_type, 'max');
  assert.equal(usageRequests().length, 3);
  assertNoMarkerInDatabaseFiles();
  assert.equal(containsMarker(Buffer.from(JSON.stringify(getProviderQuotas()))), false, 'credential in snapshot');
  assert.equal(containsMarker(Buffer.from(output.join(''))), false, 'credential in stdout or stderr');
});

const headerPrimary = { used_percent: 10, remaining_percent: 90, resets_at: fiveHourReset, window_minutes: 300 };
const headerSecondary = { used_percent: 71, remaining_percent: 29, resets_at: sevenDayReset, window_minutes: 10080 };

test('without a Keychain sign-in, a configured token file reads quota from one minimal inference probe', async () => {
  credentials(Date.now() - 1);
  await poll(undefined, writeTokenFile(`# setup token\n\nCLAUDE_CODE_OAUTH_TOKEN=${setupToken}\n`));
  assert.equal(claude().status, 'available', lastPoll);
  assert.equal(claude().source, 'claude-ratelimit-headers');
  assert.equal(claude().error_message, null);
  assert.equal(claude().stale, false);
  assert.equal(claude().plan_type, null);
  assert.deepEqual(claude().primary, headerPrimary);
  assert.deepEqual(claude().secondary, headerSecondary);
  assert.equal(requests.length, 0);
  assert.equal(probes.length, 1, lastPoll);
  const [probe] = probes;
  assert.equal(probe.method, 'POST');
  assert.equal(probe.authorization, `Bearer ${setupToken}`);
  assert.equal(probe.headers['anthropic-beta'], 'oauth-2025-04-20');
  assert.equal(probe.headers['anthropic-version'], '2023-06-01');
  assert.equal(probe.headers['content-type'], 'application/json');
  assert.match(String(probe.headers['user-agent']), /^claude-code\//);
  assert.deepEqual(JSON.parse(probe.body), {
    model: 'claude-haiku-5-5',
    max_tokens: 1,
    system: "You are Claude Code, Anthropic's official CLI for Claude.",
    messages: [{ role: 'user', content: 'hi' }],
  });

  process.env.TEST_CLAUDE_KEYCHAIN_FAILURE = '1';
  respondProbe = (_, res) => res.writeHead(200, rateLimitHeaders({ 'anthropic-ratelimit-unified-5h-utilization': '0.25' })).end();
  await poll(undefined, tokenPath);
  assert.equal(claude().status, 'available', lastPoll);
  assert.equal(claude().primary?.used_percent, 25);
  assert.equal(probes.length, 2);
});

test('a working Keychain sign-in never spends the probe, even with a token file configured', async () => {
  writeTokenFile(`CLAUDE_CODE_OAUTH_TOKEN=${setupToken}\n`);
  await poll(undefined, tokenPath);
  await poll(undefined, tokenPath);
  assert.equal(claude().status, 'available', lastPoll);
  assert.equal(claude().source, 'claude-oauth-usage');
  assert.equal(probes.length, 0);
  assert.equal(usageRequests().length, 2);
});

test('without a token file a failed Keychain read records its error and sends nothing else', async () => {
  credentials(Date.now() - 1);
  await poll();
  respond = (_, res) => res.writeHead(401).end();
  credentials(Date.now() + 60_000);
  await poll();
  assert.equal(probes.length, 0);
  assert.equal(claude().status, 'error');
  assert.equal(claude().source, 'claude-oauth-usage');
  assert.equal(claude().error_message, 'Claude quota request failed.');
});

test('a refused usage request falls back to the probe and keeps the plan the poll last observed', async () => {
  writeTokenFile(`CLAUDE_CODE_OAUTH_TOKEN=${setupToken}\n`);
  profile({ organization_type: 'claude_max', rate_limit_tier: 'default_claude_max_20x' });
  await poll(undefined, tokenPath);
  assert.equal(claude().plan_type, 'max_20x');

  respond = (_, res) => res.writeHead(401).end();
  await poll(undefined, tokenPath);
  assert.equal(claude().status, 'available', lastPoll);
  assert.equal(claude().source, 'claude-ratelimit-headers');
  assert.equal(claude().plan_type, 'max_20x');
  assert.deepEqual(claude().primary, headerPrimary);
  assert.equal(probes.length, 1);
  await postStatusline();
  assert.equal(claude().plan_type, 'max_20x');
  assert.deepEqual(historyPlans().map(row => [row.source, row.plan_type, row.start_reason]), [
    ['claude-oauth-usage', 'max_20x', 'initial'],
    ['claude-ratelimit-headers', 'max_20x', 'context_changed'],
    ['claude-statusline', 'max_20x', 'context_changed'],
  ]);

  await tick();
  forgetRecordedPlan();
  await poll(undefined, tokenPath);
  assert.equal(claude().plan_type, 'max', 'the stored sign-in names the plan when none was recorded');
  forgetRecordedPlan();
  credentials(Date.now() - 1);
  await poll(undefined, tokenPath);
  assert.equal(claude().status, 'available', lastPoll);
  assert.equal(claude().plan_type, null);
});

test('an expired Keychain sign-in falls back to the probe and keeps the plan the poll last observed', async () => {
  writeTokenFile(`CLAUDE_CODE_OAUTH_TOKEN=${setupToken}\n`);
  profile({ organization_type: 'claude_max', rate_limit_tier: 'default_claude_max_20x' });
  await poll(undefined, tokenPath);
  assert.equal(claude().plan_type, 'max_20x', lastPoll);
  assert.equal(claude().source, 'claude-oauth-usage');
  assert.equal(probes.length, 0);

  credentials(Date.now() - 1);
  await poll(undefined, tokenPath);
  assert.equal(claude().status, 'available', lastPoll);
  assert.equal(claude().source, 'claude-ratelimit-headers');
  assert.equal(claude().plan_type, 'max_20x');
  assert.equal(probes.length, 1);
});

test('a network failure on the usage request sends no probe, even with a token file configured', async () => {
  writeTokenFile(`CLAUDE_CODE_OAUTH_TOKEN=${setupToken}\n`);
  respond = (req, res) => { req.socket.destroy(); res.destroy(); };
  await poll(undefined, tokenPath);
  assert.equal(usageRequests().length, 1, lastPoll);
  assert.equal(probes.length, 0, lastPoll);
  assert.equal(claude().status, 'error');
  assert.equal(claude().source, 'claude-oauth-usage');
  assert.equal(claude().error_message, 'Could not read Claude quotas. Check subscription sign-in in the service context.');
});

test('a token file that is not private, not a file or not exactly one token record is refused without a request', async () => {
  credentials(Date.now() - 1);
  const record = `CLAUDE_CODE_OAUTH_TOKEN=${setupToken}`;
  const cases: Array<[string, () => string]> = [
    ['mode 0644', () => writeTokenFile(`${record}\n`, 0o644)],
    ['mode 0640', () => writeTokenFile(`${record}\n`, 0o640)],
    ['mode 0602', () => writeTokenFile(`${record}\n`, 0o602)],
    ['directory', () => { fs.rmSync(tokenPath, { force: true }); fs.mkdirSync(tokenPath, { mode: 0o700 }); return tokenPath; }],
    ['missing', () => path.join(tempDir, 'absent.env')],
    ['unknown key', () => writeTokenFile(`${record}\nOTHER=${setupToken}\n`)],
    ['only an unknown key', () => writeTokenFile(`ANTHROPIC_API_KEY=${setupToken}\n`)],
    ['duplicate', () => writeTokenFile(`${record}\n${record}\n`)],
    ['empty value', () => writeTokenFile('CLAUDE_CODE_OAUTH_TOKEN=\n')],
    ['double quotes', () => writeTokenFile(`CLAUDE_CODE_OAUTH_TOKEN="${setupToken}"\n`)],
    ['single quotes', () => writeTokenFile(`CLAUDE_CODE_OAUTH_TOKEN='${setupToken}'\n`)],
    ['inner whitespace', () => writeTokenFile(`CLAUDE_CODE_OAUTH_TOKEN=${setupToken} x\n`)],
    ['trailing whitespace', () => writeTokenFile(`${record} \n`)],
    ['export prefix', () => writeTokenFile(`export ${record}\n`)],
    ['no record', () => writeTokenFile('# nothing here\n\n')],
    ['shell expansion', () => writeTokenFile('CLAUDE_CODE_OAUTH_TOKEN=$(cat /etc/passwd)\n')],
  ];
  for (const [label, file] of cases) {
    await poll(undefined, file());
    assert.equal(claude().status, 'error', `${label}: ${lastPoll}`);
    assert.equal(claude().source, 'claude-ratelimit-headers', label);
    assert.match(claude().error_message ?? '', /token file/, label);
    assert.equal((claude().error_message ?? '').includes(setupToken), false, label);
    assert.equal(probes.length, 0, label);
  }
});

test('an at-limit 429 still carries the reading, and a response without usable headers is an error', async () => {
  credentials(Date.now() - 1);
  writeTokenFile(`CLAUDE_CODE_OAUTH_TOKEN=${setupToken}\n`);
  respondProbe = (_, res) => res.writeHead(429, rateLimitHeaders({
    'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-5h-utilization': '1.04',
  })).end('{"type":"error"}');
  await poll(undefined, tokenPath);
  assert.equal(claude().status, 'available', lastPoll);
  assert.deepEqual(claude().primary, { ...headerPrimary, used_percent: 100, remaining_percent: 0 });

  respondProbe = (_, res) => res.writeHead(200, rateLimitHeaders({
    'anthropic-ratelimit-unified-5h-utilization': '-0.1', 'anthropic-ratelimit-unified-7d-reset': 'soon',
  })).end();
  await poll(undefined, tokenPath);
  assert.equal(claude().status, 'available', lastPoll);
  assert.equal(claude().primary, null);
  assert.deepEqual(claude().secondary, { ...headerSecondary, resets_at: null });

  const failures: Array<[string, (req: IncomingMessage, res: ServerResponse) => void, string]> = [
    ['no headers', (_, res) => res.writeHead(200).end(), 'returned no rate-limit headers'],
    ['malformed headers', (_, res) => res.writeHead(200, rateLimitHeaders({
      'anthropic-ratelimit-unified-5h-utilization': 'abc', 'anthropic-ratelimit-unified-7d-utilization': '',
    })).end(), 'returned no rate-limit headers'],
    ['429 without headers', (_, res) => res.writeHead(429).end(), 'returned no rate-limit headers'],
    ['HTTP 403 with headers', (_, res) => res.writeHead(403, rateLimitHeaders()).end(), 'probe failed'],
    ['HTTP 500 with headers', (_, res) => res.writeHead(500, rateLimitHeaders()).end(), 'probe failed'],
    ['redirect', (_, res) => res.writeHead(302, { ...rateLimitHeaders(), Location: `${url(usageServer)}/redirected` }).end(), 'Could not read'],
    ['reset connection', (req, res) => { req.socket.destroy(); res.destroy(); }, 'Could not read'],
  ];
  for (const [label, failure, message] of failures) {
    respondProbe = failure;
    await poll(1_000, tokenPath);
    assert.equal(claude().status, 'error', `${label}: ${lastPoll}`);
    assert.equal(claude().source, 'claude-ratelimit-headers', label);
    assert.ok(claude().error_message?.includes(message), `${label}: ${claude().error_message}`);
  }
  assert.equal(requests.some(request => request.url === '/redirected'), false);
});

test('a failed probe stales the reading the Keychain poll made last', async () => {
  writeTokenFile(`CLAUDE_CODE_OAUTH_TOKEN=${setupToken}\n`);
  await poll(undefined, tokenPath);
  const reading = claude();
  credentials(Date.now() - 1);
  respondProbe = (_, res) => res.writeHead(500).end();
  await poll(undefined, tokenPath);
  assert.equal(claude().status, 'error', lastPoll);
  assert.equal(claude().stale, true);
  assert.deepEqual(claude().primary, reading.primary);
  assert.equal(claude().error_message,
    'Claude subscription credentials are unavailable or expired. The token-file fallback also failed: Claude rate-limit probe failed.');
});

test('the setup token is absent from errors, snapshots, process output and every SQLite file', async (t) => {
  const output: string[] = [];
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write;
    t.mock.method(stream, 'write', (...args: unknown[]) => {
      output.push(String(args[0]));
      return Reflect.apply(write, stream, args);
    });
  }
  const containsToken = (bytes: Buffer) => bytes.includes(setupToken);
  assert.equal(containsToken(Buffer.from(`Authorization: Bearer ${setupToken}`)), true);

  credentials(Date.now() - 1);
  writeTokenFile(`CLAUDE_CODE_OAUTH_TOKEN=${setupToken}\n`);
  await poll(undefined, tokenPath);
  assert.equal(claude().status, 'available', lastPoll);
  respondProbe = (_, res) => res.writeHead(200, rateLimitHeaders({
    'anthropic-ratelimit-unified-5h-utilization': setupToken, 'anthropic-ratelimit-unified-5h-reset': setupToken,
    'anthropic-ratelimit-unified-representative-claim': setupToken,
  })).end(setupToken);
  await poll(undefined, tokenPath);
  respondProbe = (_, res) => res.writeHead(401, { 'www-authenticate': setupToken }).end(setupToken);
  await poll(undefined, tokenPath);
  writeTokenFile(`CLAUDE_CODE_OAUTH_TOKEN="${setupToken}"\n`);
  await poll(undefined, tokenPath);
  writeTokenFile(`CLAUDE_CODE_OAUTH_TOKEN=${setupToken}\n`, 0o644);
  await poll(undefined, tokenPath);

  assert.equal(probes.length, 3);
  const files = fs.readdirSync(tempDir).filter(name => name.startsWith(path.basename(dbPath)));
  for (const file of files) {
    assert.equal(containsToken(fs.readFileSync(path.join(tempDir, file))), false, `token in ${file}`);
  }
  assert.equal(containsToken(Buffer.from(JSON.stringify(getProviderQuotas()))), false, 'token in snapshot');
  assert.equal(containsToken(Buffer.from(output.join(''))), false, 'token in stdout or stderr');
});
