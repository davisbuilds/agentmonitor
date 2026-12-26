import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { launchPatchedChromium } from '../browser-runtime.cjs';
import { antigravityUsageExpected, assertUsage, scenarioById, usageExpected, type Check, type Scenario } from './contracts.js';
import { control, provenance, readSession, repoRoot, startSession, StartupError, stopSession, writeJson, type Session } from './session.js';

export interface RunOptions { session?: string; maxApiMs?: number; maxUiMs?: number; signal?: AbortSignal }
export async function runScenario(id: Scenario, options: RunOptions = {}) {
  options = { ...options, signal: options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(120_000)])
    : AbortSignal.timeout(120_000) };
  const scenario = scenarioById(id);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-evidence-'));
  fs.chmodSync(directory, 0o700);
  const result = {
    schema_version: 1, scenario: id, fixture: scenario.fixture,
    status: 'blocked' as 'passed' | 'failed' | 'blocked',
    started_at: new Date().toISOString(), finished_at: '', directory,
    runtime: null as Session['provenance'] | null,
    session: null as string | null, browser: null as string | null,
    checks: scenario.checks.map(name => ({ name, status: 'not_run' } as Check)),
    measurements: {} as Record<string, unknown>,
    limits: [...scenario.limits, 'Compiled app and watcher fixture host; not amon serve, Portless, or live installation'],
    artifacts: [] as string[], errors: [] as string[],
    cleanup: 'not_started' as string,
  };
  let session: Session | undefined;
  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let page: Page | undefined;
  let locked = false;
  const observations: Record<string, unknown> = {};
  const browserLog: unknown[] = [];
  const artifact = (name: string) => path.join(directory, name);
  const persist = () => writeJson(artifact('result.json'), result);
  const interrupted = () => { void browser?.close().catch(() => {}); };
  const assertIdentity = () => {
    const current = provenance();
    for (const key of ['backend_sha256', 'frontend_sha256', 'verifier_sha256', 'benchmark_sha256', 'lockfile_sha256'] as const) {
      assert.equal(current[key], session!.provenance[key], `${key} changed since start; stop and start a new session`);
    }
  };
  async function check(name: string, action: () => Promise<void>) {
    options.signal?.throwIfAborted();
    const entry = result.checks.find(item => item.name === name)!;
    try { await action(); entry.status = 'passed'; }
    catch (error) { entry.status = 'failed'; entry.detail = String(error); throw error; }
    finally { persist(); }
  }
  async function api(route: string, label: string) {
    options.signal?.throwIfAborted();
    const response = await fetch(session!.url + route, { signal: AbortSignal.timeout(8_000) });
    const body = await response.json() as Record<string, unknown>;
    observations[label] = { url: response.url, status: response.status, body };
    assert.equal(response.status, 200, `API ${route}`);
    return body;
  }
  async function screenshot(name: string) {
    await page!.screenshot({ path: artifact(name), fullPage: true, timeout: 5_000 });
    result.artifacts.push(artifact(name));
  }
  async function cards(expected: string[]) {
    for (const [index, label] of ['Total Cost', 'Input Tokens', 'Output Tokens', 'Usage Events'].entries()) {
      const card = page!.getByText(label, { exact: true }).locator('..');
      await expect(card.locator('span.tabular').first()).toHaveText(expected[index], { timeout: 10_000 });
      observations[`card:${label}`] = await card.innerText();
    }
  }
  persist();
  try {
    session = options.session
      ? readSession(options.session)
      : await startSession(options.signal, { fixture: id === 'antigravity-live' ? 'antigravity' : 'default' });
    result.session = session.directory;
    result.runtime = session.provenance;
    result.cleanup = options.session ? 'retained' : 'pending';
    persist();
    assert.equal(session.status, 'running', 'Session must be running');
    await control(session, 'status');
    assertIdentity();
    fs.closeSync(fs.openSync(path.join(session.directory, 'verification.lock'), 'wx', 0o600));
    locked = true;
    options.signal?.throwIfAborted();
    browser = await launchPatchedChromium({ timeout: 15_000 });
    result.browser = browser.version();
    options.signal?.addEventListener('abort', interrupted, { once: true });
    options.signal?.throwIfAborted();
    context = await browser.newContext({ viewport: { width: 1280, height: 900 }, timezoneId: 'UTC', locale: 'en-US', serviceWorkers: 'block' });
    await context.route('**/*', route => new URL(route.request().url()).origin === session!.url ? route.continue() : route.abort());
    await context.tracing.start({ screenshots: true, snapshots: true, sources: true });
    page = await context.newPage();
    page.setDefaultTimeout(10_000);
    page.setDefaultNavigationTimeout(15_000);
    page.on('console', message => browserLog.push({ type: message.type(), text: message.text() }));
    page.on('pageerror', error => browserLog.push({ type: 'pageerror', text: String(error) }));
    page.on('requestfailed', request => browserLog.push({ type: 'requestfailed', url: request.url(), error: request.failure() }));
    result.status = 'failed';
    if (id === 'live-session') {
      const state = await control(session, 'status');
      const route = `/api/v2/live/sessions/${String(state.liveId)}/items`;
      await check('initial-api', async () => {
        const body = await api(route, 'initial-api');
        assert.ok(JSON.stringify(body).includes('Initial verification response'), 'Initial transcript projected');
      });
      await check('initial-browser', async () => {
        await page!.goto(session!.url + scenario.route + encodeURIComponent(String(state.liveId)));
        await expect(page!.getByText('Initial verification response', { exact: true }).first()).toBeVisible();
        await screenshot('before.png');
      });
      const documentId = await page.evaluate(() => performance.timeOrigin);
      const update = await control(session, 'advance');
      observations.advance = update;
      await check('updated-api', async () => {
        await expect.poll(async () => JSON.stringify(await api(route, 'updated-api')).includes(String(update.marker)), { timeout: 12_000 }).toBe(true);
      });
      await check('updated-browser', async () => {
        await expect(page!.getByText(String(update.marker), { exact: true }).first()).toBeVisible({ timeout: 12_000 });
        assert.equal(await page!.evaluate(() => performance.timeOrigin), documentId, 'Browser document must not reload');
        await screenshot('after.png');
      });
    } else if (id === 'antigravity-live') {
      const state = await control(session, 'status');
      const agr = state.antigravity as {
        id: string;
        childId: string;
        project: string;
        title: string;
        childTitle: string;
        needle: string;
        dateFrom: string;
        dateTo: string;
      };
      assert.ok(agr && typeof agr.id === 'string', 'Missing Antigravity fixture metadata');
      const usageRoute = `/api/v2/usage/overview?date_from=${agr.dateFrom}&date_to=${agr.dateTo}&project=${encodeURIComponent(agr.project)}&agent=antigravity`;
      const usageUrl = `${session.url}/app/#analytics?view=usage&from=${agr.dateFrom}&to=${agr.dateTo}&project=${encodeURIComponent(agr.project)}&agent=antigravity`;
      const liveItemsRoute = `/api/v2/live/sessions/${encodeURIComponent(agr.id)}/items`;
      observations.expected = antigravityUsageExpected;

      await check('sessions-and-detail', async () => {
        const list = await api(`/api/v2/sessions?project=${encodeURIComponent(agr.project)}&agent=antigravity`, 'antigravity-sessions-list') as {
          data: Array<{ id: string; child_count?: number; integration_mode?: string; fidelity?: string }>;
        };
        const root = list.data.find(row => row.id === agr.id);
        assert.ok(root, `Expected ${agr.id} in Antigravity sessions list`);
        assert.equal(root.integration_mode, 'antigravity-transcript');
        assert.equal(root.fidelity, 'full');
        assert.equal(root.child_count, 1);
        assert.equal(list.data.some(row => row.id === agr.childId), false, 'Linked subagent should nest under parent');

        const detail = await api(`/api/v2/sessions/${encodeURIComponent(agr.id)}`, 'antigravity-session-detail') as {
          trace_coverage?: { has_full_transcript?: boolean } | null;
        };
        assert.equal(detail.trace_coverage?.has_full_transcript, true);

        const children = await api(`/api/v2/sessions/${encodeURIComponent(agr.id)}/children`, 'antigravity-session-children') as {
          data: Array<{ id: string; title?: string | null }>;
        };
        assert.ok(children.data.some(child => child.id === agr.childId && child.title === agr.childTitle));

        await page!.goto(session!.url + '/app/#sessions');
        const rootRow = page!.getByRole('row', { name: new RegExp(agr.title) });
        await expect(rootRow).toBeVisible();
        await expect(rootRow.getByRole('cell', { name: agr.project, exact: true })).toBeVisible();
        const subagentToggle = page!.getByRole('button', { name: '1 subagent' });
        await subagentToggle.click();
        await expect(page!.getByRole('button', { name: new RegExp(agr.childTitle) })).toBeVisible();
        await rootRow.getByRole('button', { name: new RegExp(agr.title) }).click();
        await expect(page!.getByText(`Verify ${agr.needle} workflow end to end`)).toBeVisible();
        await expect(page!.getByText('<USER_REQUEST>')).toHaveCount(0);
        await expect(page!.getByText('Antigravity initial verification summary ready.')).toBeVisible();
        await page!.getByRole('button', { name: 'Full detail' }).click();
        await expect(page!.getByText('Antigravity transcript')).toBeVisible();
        await screenshot('sessions-detail.png');
      });

      await check('search', async () => {
        const searchBody = await api(
          `/api/v2/search?q=${encodeURIComponent(agr.needle)}&project=${encodeURIComponent(agr.project)}&agent=antigravity`,
          'antigravity-search',
        ) as { data: Array<{ session_id: string; snippet: string }>; total: number };
        assert.ok(searchBody.total >= 1);
        assert.ok(searchBody.data.some(hit => hit.session_id === agr.id && hit.snippet.includes('<mark>')));

        await page!.goto(session!.url + '/app/#sessions');
        const searchInput = page!.getByRole('searchbox', { name: 'Search transcripts' });
        await searchInput.fill(agr.needle);
        await searchInput.press('Enter');
        const hitButton = page!.locator('button', { hasText: agr.title }).first();
        await expect(hitButton).toBeVisible();
        await hitButton.click();
        await expect(page!.getByText('Antigravity initial verification summary ready.')).toBeVisible();
      });

      await check('usage-initial', async () => {
        assertUsage((await api(usageRoute, 'antigravity-usage-initial')).summary, antigravityUsageExpected.initial);
        await page!.goto(usageUrl);
        await cards(['$0.45', '100.0K', '10.0K', '1']);
      });

      await check('live-initial', async () => {
        const itemsBody = await api(liveItemsRoute, 'antigravity-live-initial');
        assert.ok(JSON.stringify(itemsBody).includes('Antigravity initial verification summary ready.'));
        const monitorBody = await api(
          `/api/v2/monitor/sessions?project=${encodeURIComponent(agr.project)}&agent=antigravity`,
          'antigravity-monitor-initial',
        ) as { sessions: Array<{ id: string }> };
        assert.ok(monitorBody.sessions.some(row => row.id === agr.id));

        await page!.goto(`${session!.url}/app/#monitor?session=${encodeURIComponent(agr.id)}`);
        await expect(page!.getByText('Antigravity initial verification summary ready.', { exact: true }).first()).toBeVisible();
        await screenshot('before.png');
      });

      const documentId = await page.evaluate(() => performance.timeOrigin);
      const update = await control(session, 'advance-antigravity');
      observations.advance = update;
      assert.equal(update.mainDbUnchanged, true, 'WAL update must keep main .db bytes unchanged');
      assert.ok(Number(update.walBytes) > 0, 'WAL update must write frames to .db-wal');

      await check('wal-updated-api', async () => {
        await expect.poll(
          async () => JSON.stringify(await api(liveItemsRoute, 'antigravity-wal-items')).includes(String(update.marker)),
          { timeout: 15_000 },
        ).toBe(true);
        await expect.poll(
          async () => ((await api(usageRoute, 'antigravity-usage-updated')).summary as { total_usage_events?: number })?.total_usage_events,
          { timeout: 15_000 },
        ).toBe(antigravityUsageExpected.updated.total_usage_events);
        assertUsage((await api(usageRoute, 'antigravity-usage-updated')).summary, antigravityUsageExpected.updated);
      });

      await check('wal-updated-browser', async () => {
        await expect(page!.getByText(String(update.marker)).first()).toBeVisible({ timeout: 15_000 });
        assert.equal(await page!.evaluate(() => performance.timeOrigin), documentId, 'Browser document must not reload');
        await screenshot('after.png');
        await page!.goto(usageUrl);
        await cards(['$0.90', '200.0K', '20.0K', '2']);
        await screenshot('usage-after.png');
      });
    } else if (id === 'harness-drift') {
      interface DriftFinding { harness: string; record_kind: string; first_seen_version: string | null; first_seen_at: string | null; records: number }
      interface DriftSummary { collected: boolean; total: number; findings: DriftFinding[] }
      const summary = async (label: string) => (await api('/api/health', label)).harness_drift as DriftSummary;
      const notice = page.getByTestId('harness-drift-notice');
      await page.goto(session.url + scenario.route);
      await expect(page.getByRole('heading', { name: 'Active Agents' })).toBeVisible();
      const documentId = await page.evaluate(() => performance.timeOrigin);
      await check('no-finding-for-new-keys', async () => {
        assert.deepEqual(await summary('initial-api'), { collected: false, total: 0, findings: [] }, 'harness-drift needs a session it has not already run in');
        observations['new-keys'] = await control(session!, 'drift', { step: 'new-keys' });
        assert.deepEqual(await summary('new-keys-api'), { collected: true, total: 0, findings: [] });
        const report = await api('/api/v2/harness-drift', 'new-keys-report') as {
          harnesses: Array<{ harness: string; unknown_kinds: string[]; record_kinds: Array<{ kind: string; class: string; field: boolean }> }>;
        };
        assert.deepEqual(report.harnesses.map(entry => [entry.harness, entry.unknown_kinds]), [['claude', []], ['codex', []], ['antigravity', []]]);
        assert.deepEqual(
          report.harnesses[2].record_kinds.find(entry => entry.kind === 'transcript_field/verification_new_field'),
          { ...report.harnesses[2].record_kinds.find(entry => entry.kind === 'transcript_field/verification_new_field'), class: 'unknown', field: true },
          'The planted key was tallied as a field, so its absence from the findings is a decision and not a miss',
        );
        await expect(notice).toHaveCount(0);
        await screenshot('before.png');
      });
      const planted = [
        { step: 'claude', kind: 'verification-unknown-kind', version: '9.9.9', label: 'Claude Code 9.9.9' },
        { step: 'codex', kind: 'response_item/verification_unknown_item', version: '9.9.9', label: 'Codex 9.9.9' },
        { step: 'antigravity', kind: 'transcript/VERIFICATION_UNKNOWN_STEP', version: null, label: 'Antigravity' },
      ] as const;
      for (const [index, plant] of planted.entries()) {
        await check(`${plant.step}-unknown-kind`, async () => {
          observations[plant.step] = await control(session!, 'drift', { step: plant.step });
          const current = await summary(`${plant.step}-api`);
          assert.equal(current.total, index + 1, 'Each planted kind adds exactly one finding');
          const finding = current.findings.find(entry => entry.harness === plant.step);
          assert.deepEqual(
            { record_kind: finding?.record_kind, first_seen_version: finding?.first_seen_version, records: finding?.records },
            { record_kind: plant.kind, first_seen_version: plant.version, records: 1 },
          );
          assert.ok(finding?.first_seen_at, 'The finding says when the kind first appeared');
          const text = index === 0 ? 'Harness change' : `${index + 1} harness changes`;
          await expect(async () => {
            await control(session!, 'drift', { step: 'broadcast' });
            await expect(notice).toHaveText(text, { timeout: 1_000 });
          }).toPass({ timeout: 12_000 });
        });
      }
      await check('claude-yield-drop', async () => {
        observations.yield = await control(session!, 'drift', { step: 'yield' });
        const current = await summary('yield-api') as unknown as { total: number; findings: Array<Record<string, unknown>> };
        assert.equal(current.total, planted.length + 1, 'The lossy version adds exactly one finding');
        const { first_seen_at: _since, ...finding } = current.findings.find(entry => entry.signal === 'yield_drop') ?? {};
        assert.deepEqual(finding, {
          harness: 'claude', signal: 'yield_drop', yield: 'assistant.usage', label: 'assistant turns that carry token usage',
          first_seen_version: '9.9.2', rate: 0, baseline_rate: 1, opportunities: 60,
        });
        await expect(async () => {
          await control(session!, 'drift', { step: 'broadcast' });
          await expect(notice).toHaveText(`${planted.length + 1} harness changes`, { timeout: 1_000 });
        }).toPass({ timeout: 12_000 });
      });
      await check('claude-transcripts-missing', async () => {
        observations.arrival = await control(session!, 'drift', { step: 'arrival' });
        const current = await summary('arrival-api') as unknown as { total: number; findings: Array<Record<string, unknown>> };
        assert.equal(current.total, planted.length + 2, 'Live sessions with no transcript add exactly one finding');
        const { first_seen_at: since, ...finding } = current.findings.find(entry => entry.signal === 'transcripts_missing') ?? {};
        assert.deepEqual(finding, {
          harness: 'claude', signal: 'transcripts_missing', live_source: 'hook', first_seen_version: null, sessions: 8, with_transcript: 2,
        });
        assert.ok(typeof since === 'string' && Date.now() - Date.parse(since) > 60 * 60_000, 'The finding dates from the oldest session with no transcript');
        const report = await api('/api/v2/harness-drift', 'arrival-report') as { arrivals: Array<{ harness: string; status: string }> };
        assert.deepEqual(report.arrivals.map(entry => [entry.harness, entry.status]), [['claude', 'missing'], ['codex', 'not_judged']]);
        await expect(async () => {
          await control(session!, 'drift', { step: 'broadcast' });
          await expect(notice).toHaveText(`${planted.length + 2} harness changes`, { timeout: 1_000 });
        }).toPass({ timeout: 12_000 });
      });
      const droppedName = 'codex.verification_unmapped_event';
      await check('codex-dropped-input', async () => {
        const attribute = (key: string, stringValue: string) => ({ key, value: { stringValue } });
        const record = (name: string, index: number) => ({ timeUnixNano: String(1798000000000000000n + BigInt(index)), attributes: [attribute('event.name', name)] });
        const sent = await fetch(`${session!.url}/api/otel/v1/logs`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            resourceLogs: [{
              resource: { attributes: [attribute('service.name', 'codex_exec'), attribute('service.version', '9.9.9')] },
              scopeLogs: [{ logRecords: [...Array.from({ length: 60 }, (_, index) => record(droppedName, index)), ...Array.from({ length: 5 }, (_, index) => record('codex.startup_phase', 100 + index))] }],
            }],
          }),
        });
        assert.deepEqual([sent.status, await sent.json()], [200, {}], 'The server answers a batch it maps nothing from as it always has');
        observations.discard = await control(session!, 'drift', { step: 'discard' });
        const current = await summary('discard-api') as unknown as { total: number; findings: Array<Record<string, unknown>> };
        assert.equal(current.total, planted.length + 3, 'A dropped event name adds exactly one finding, and the known one sent with it adds none');
        const { first_seen_at: day, ...finding } = current.findings.find(entry => entry.signal === 'discarded_input') ?? {};
        assert.deepEqual(finding, {
          harness: 'codex', signal: 'discarded_input', channel: 'otel_log', name: droppedName, outcome: 'unmapped',
          first_seen_version: '9.9.9', records: 60, share: 60 / 65, window_days: 14,
        });
        assert.equal(day, new Date().toISOString().slice(0, 10));
        const report = await api('/api/v2/harness-drift', 'discard-report') as {
          discards: Array<{ harness: string; channel: string; records: number; mapped: number; known_discarded: number }>;
        };
        assert.deepEqual(report.discards, [{ ...report.discards[0], harness: 'codex', channel: 'otel_log', records: 65, mapped: 0, known_discarded: 5 }]);
        await expect(async () => {
          await control(session!, 'drift', { step: 'broadcast' });
          await expect(notice).toHaveText(`${planted.length + 3} harness changes`, { timeout: 1_000 });
        }).toPass({ timeout: 12_000 });
      });
      await check('triage-report', async () => {
        interface Shape { path: string; objects: Array<{ at: string; keys: Array<{ key: string }> }> }
        interface Triaged {
          harness: string; signal: string; record_kind?: string;
          explanation: {
            versions?: Array<{ version: string | null; records: number }>; beside?: Array<{ name: string; outcome: string; records: number }>;
            recent_sources?: Array<{ path: string }>; record?: Shape | null; accept_at_version?: string | null;
            sources?: { judged: number; short: number }; records?: { missed: Shape | null; carried: Shape | null } | null;
            sessions?: Array<{ session_id: string }>;
          };
        }
        const { triage } = await control(session!, 'drift', { step: 'triage' }) as { triage: { collected: boolean; findings: Triaged[]; accepted: unknown[] } };
        observations.triage = { findings: triage.findings.map(finding => [finding.harness, finding.signal]) };
        const keysAt = (shape: Shape | null | undefined, at: string) => shape?.objects.find(object => object.at === at)?.keys.map(key => key.key);
        assert.deepEqual([triage.collected, triage.findings.length, triage.accepted], [true, planted.length + 3, []]);
        const discarded = triage.findings.find(entry => entry.signal === 'discarded_input')?.explanation;
        assert.deepEqual(discarded?.versions, [{ version: '9.9.9', records: 60 }], 'The dropped name says which version sent it');
        assert.deepEqual(discarded?.beside?.map(entry => [entry.name, entry.outcome, entry.records]), [['codex.startup_phase', 'unmapped', 5]], 'The dropped name says what arrives beside it');
        for (const plant of planted) {
          const finding = triage.findings.find(entry => entry.record_kind === plant.kind);
          assert.equal(finding?.explanation.recent_sources?.length, 1, `${plant.kind} names the source that holds it`);
          assert.ok(keysAt(finding?.explanation.record, '')?.includes('type'), `${plant.kind} shows the keys of one record`);
        }
        const drop = triage.findings.find(entry => entry.signal === 'yield_drop')?.explanation;
        assert.ok(drop?.sources && drop.sources.short >= 1 && drop.sources.short <= drop.sources.judged, 'The fall names the sources that fall short');
        assert.equal(drop.accept_at_version, '9.9.2', 'The fall names the version to accept');
        assert.ok(keysAt(drop.records?.missed, 'message')?.includes('role'), 'A record that missed shows the object the field was in');
        assert.equal(keysAt(drop.records?.missed, 'message')?.includes('usage'), false, 'The record that missed has no usage key');
        assert.deepEqual(keysAt(drop.records?.carried, 'message.usage'), ['input_tokens', 'output_tokens']);
        assert.equal(triage.findings.find(entry => entry.signal === 'transcripts_missing')?.explanation.sessions?.length, 6);
      });
      await check('notice-details', async () => {
        await notice.click();
        const rows = page!.getByRole('dialog', { name: 'Harness changes' }).getByTestId('harness-drift-finding');
        await expect(rows).toHaveCount(planted.length + 3);
        const discarded = rows.filter({ hasText: droppedName });
        await expect(discarded).toContainText('60 dropped, not mapped');
        await expect(discarded).toContainText('OTEL log event, 92% of what it sent in 14 days');
        await expect(discarded).toContainText('Codex 9.9.9');
        const missing = rows.filter({ hasText: 'Live sessions with no transcript' });
        await expect(missing).toContainText('2 of the last 8 have one');
        await expect(missing).toContainText('Claude Code');
        const drop = rows.filter({ hasText: 'Fewer assistant turns that carry token usage' });
        await expect(drop).toContainText('0%, was 100%');
        await expect(drop).toContainText('Claude Code 9.9.2');
        for (const plant of planted) {
          const row = rows.filter({ hasText: plant.kind });
          await expect(row).toContainText(plant.label);
          await expect(row).toContainText('1 record');
        }
        assert.equal(await page!.evaluate(() => performance.timeOrigin), documentId, 'Browser document must not reload');
        await screenshot('after.png');
      });
    } else {
      const route = '/api/v2/usage/overview?date_from=2026-07-01&date_to=2026-07-31';
      observations.expected = usageExpected;
      await check('totals-api', async () => assertUsage((await api(route, 'totals-api')).summary, usageExpected.all));
      const initialStarted = performance.now();
      await check('totals-browser', async () => {
        await page!.goto(session!.url + scenario.route);
        await cards(['$10.00', '100.0K', '20.0K', '1.0K']);
      });
      result.measurements.ui_initial_ms = performance.now() - initialStarted;
      await screenshot('before.png');
      await check('filtered-api', async () => assertUsage((await api(route + '&project=alpha', 'filtered-api')).summary, usageExpected.alpha));
      const filterStarted = performance.now();
      await check('filtered-browser', async () => {
        await page!.getByRole('combobox', { name: 'Filter by project' }).selectOption('alpha');
        await cards(['$6.00', '60.0K', '12.0K', '600']);
      });
      const filterMs = performance.now() - filterStarted;
      result.measurements.ui_filter_ms = filterMs;
      result.measurements.ui_policy = 'Single browser navigation/filter-to-asserted-cards sample, no warmup; not API latency';
      await screenshot('after.png');
      const benchmark = await promisify(execFile)(process.execPath, [
        '--import', 'tsx', 'scripts/benchmark-usage-overview.ts', '--base-url', session.url,
        '--date-from', '2026-07-01', '--date-to', '2026-07-31', '--warmups', '1', '--runs', '5',
      ], { cwd: repoRoot, timeout: 30_000, signal: options.signal });
      const measurement = JSON.parse(benchmark.stdout) as { median_ms: number };
      result.measurements.api = { ...measurement, passed: undefined, status: 'observed' };
      result.measurements.thresholds = { max_api_ms: options.maxApiMs ?? null, max_ui_ms: options.maxUiMs ?? null };
      if (options.maxApiMs !== undefined) assert.ok(measurement.median_ms <= options.maxApiMs, `API median ${measurement.median_ms} > ${options.maxApiMs} ms`);
      if (options.maxUiMs !== undefined) assert.ok(filterMs <= options.maxUiMs, `UI filter ${filterMs} > ${options.maxUiMs} ms`);
    }
    assertIdentity();
    options.signal?.throwIfAborted();
    result.status = 'passed';
  } catch (error) {
    if (options.signal?.aborted) result.status = 'blocked';
    if (error instanceof StartupError) {
      result.session = error.directory;
      result.runtime = error.identity;
      result.cleanup = 'host_exited';
      result.artifacts.push(path.join(error.directory, 'host.log'), path.join(error.directory, 'failure.json'));
    }
    result.errors.push(String(error));
    if (page && !page.isClosed()) await screenshot('failure.png').catch(error => result.errors.push(`Screenshot: ${String(error)}`));
  } finally {
    options.signal?.removeEventListener('abort', interrupted);
    try {
      if (context && browser?.isConnected()) {
        await context.tracing.stop({ path: artifact('trace.zip') });
        result.artifacts.push(artifact('trace.zip'));
      }
    } catch (error) { result.errors.push(`Trace: ${String(error)}`); }
    try { await browser?.close(); }
    catch (error) { result.errors.push(`Browser cleanup: ${String(error)}`); result.status = 'failed'; }
    if (locked) {
      try { fs.unlinkSync(path.join(session!.directory, 'verification.lock')); }
      catch (error) { result.errors.push(`Lock cleanup: ${String(error)}`); result.status = 'failed'; }
    }
    if (session && !options.session) {
      try { await stopSession(session); result.cleanup = 'stopped'; }
      catch (error) { result.cleanup = 'failed'; result.status = 'failed'; result.errors.push(`Host cleanup: ${String(error)}`); }
    }
    if (session) {
      const log = path.join(session.directory, 'host.log');
      if (fs.existsSync(log)) { fs.copyFileSync(log, artifact('host.log')); result.artifacts.push(artifact('host.log')); }
    }
    writeJson(artifact('observations.json'), observations);
    writeJson(artifact('browser.json'), browserLog);
    result.artifacts.push(artifact('observations.json'), artifact('browser.json'));
    result.finished_at = new Date().toISOString();
    persist();
  }
  return result;
}
