import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, beforeEach, describe } from 'node:test';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

let tempDir = '';
let server: Server;
let baseUrl = '';
/* eslint-disable @typescript-eslint/consistent-type-imports */
let getDb: typeof import('../src/db/connection.js').getDb;
let closeDb: typeof import('../src/db/connection.js').closeDb;
let initSchema: typeof import('../src/db/schema.js').initSchema;
let getLiveSession: typeof import('../src/db/v2-queries.js').getLiveSession;
let syncSessionFileDetailed: typeof import('../src/watcher/index.js').syncSessionFileDetailed;
let broadcaster: typeof import('../src/sse/emitter.js').broadcaster;
/* eslint-enable @typescript-eslint/consistent-type-imports */

function postClaudeStatusline(body: unknown): Promise<Response> {
  return fetch(`${baseUrl}/api/provider-quotas/claude/statusline`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function writeClaudeTranscript(filePath: string, sessionId: string, inputTokens: number): void {
  const lines = [
    JSON.stringify({
      type: 'user',
      sessionId,
      cwd: '/Users/example/Dev/proj-claude',
      timestamp: '2026-12-29T16:00:00.000Z',
      message: { role: 'user', content: 'Investigate occupancy' },
    }),
    JSON.stringify({
      type: 'assistant',
      sessionId,
      timestamp: '2026-12-29T16:00:05.000Z',
      message: {
        role: 'assistant',
        model: 'claude-opus-4-6',
        content: [{ type: 'text', text: 'Checking context occupancy now.' }],
        usage: {
          input_tokens: inputTokens,
          output_tokens: 120,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
    }),
  ];
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${lines.join('\n')}\n`);
}

describe('Claude statusline context occupancy', () => {
  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-claude-statusline-ctx-'));
    process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'test.db');
    process.env.AGENTMONITOR_MAX_SSE_CLIENTS = '4';

    const dbModule = await import('../src/db/connection.js');
    getDb = dbModule.getDb;
    closeDb = dbModule.closeDb;
    ({ initSchema } = await import('../src/db/schema.js'));
    ({ getLiveSession } = await import('../src/db/v2-queries.js'));
    ({ syncSessionFileDetailed } = await import('../src/watcher/index.js'));
    ({ broadcaster } = await import('../src/sse/emitter.js'));
    const { createApp } = await import('../src/app.js');

    initSchema();
    server = createApp().listen(0, '127.0.0.1');
    await once(server, 'listening');
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  beforeEach(() => {
    const db = getDb();
    assert.equal(fs.realpathSync(db.name), fs.realpathSync(process.env.AGENTMONITOR_DB_PATH!));
    db.exec('DELETE FROM provider_quotas; DELETE FROM provider_quota_samples; DELETE FROM browsing_sessions; DELETE FROM watched_files;');
  });

  after(async () => {
    broadcaster?.closeAllClients();
    server.closeAllConnections?.();
    await new Promise<void>(resolve => server.close(() => resolve()));
    closeDb();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('ingests context_window without rate_limits, derives compaction ceiling, handles overshoot, and emits SSE update', async () => {
    const events: string[] = [];
    const fakeRes = {
      writableEnded: false,
      destroyed: false,
      writeHead: () => fakeRes,
      write: (chunk: string) => {
        events.push(chunk);
        return true;
      },
      on: () => fakeRes,
      off: () => fakeRes,
      once: () => fakeRes,
      end: () => {},
    };
    broadcaster.addClient(fakeRes as unknown as Parameters<typeof broadcaster.addClient>[0]);

    try {
      const res = await postClaudeStatusline({
        session_id: 'claude-ctx-1',
        cwd: '/Users/example/Dev/proj-claude',
        model: { id: 'claude-opus-4-6', display_name: 'Opus' },
        context_window: {
          total_input_tokens: 200_000,
          total_output_tokens: 2_000,
          context_window_size: 1_000_000,
          used_percentage: 50,
          remaining_percentage: 50,
        },
      });
      assert.equal(res.status, 202);
      const body = await res.json() as { accepted: boolean };
      assert.equal(body.accepted, true);

      const live = getLiveSession('claude-ctx-1');
      assert.ok(live);
      assert.equal(live.agent, 'claude');
      assert.equal(live.project, 'proj-claude');
      assert.equal(live.integration_mode, 'claude-statusline');
      assert.equal(live.context_used_tokens, 200_000);
      assert.equal(live.context_window_tokens, 400_000);
      assert.equal(live.context_pct, 50);
      assert.ok(events.some(chunk => chunk.includes('"session_parsed"') && chunk.includes('claude-ctx-1')));

      const overshootRes = await postClaudeStatusline({
        session_id: 'claude-ctx-1',
        model: { id: 'claude-opus-4-6', display_name: 'Opus' },
        context_window: {
          total_input_tokens: 412_000,
          context_window_size: 1_000_000,
          used_percentage: 103,
        },
      });
      assert.equal(overshootRes.status, 202);
      assert.deepEqual(await overshootRes.json(), { accepted: true });
      const afterOvershoot = getLiveSession('claude-ctx-1');
      assert.equal(afterOvershoot?.context_used_tokens, 412_000);
      assert.equal(afterOvershoot?.context_window_tokens, 400_000);
      assert.equal(afterOvershoot?.context_pct, 100);
    } finally {
      broadcaster.closeAllClients();
    }
  });

  test('preserves claude-jsonl metadata on statusline update and retains compaction ceiling across subsequent JSONL syncs', async () => {
    const sessionId = 'claude-jsonl-preserve-1';
    const transcriptPath = path.join(tempDir, 'projects', '-Users-example-Dev-proj-claude', `${sessionId}.jsonl`);
    writeClaudeTranscript(transcriptPath, sessionId, 160_000);

    const firstSync = syncSessionFileDetailed(getDb(), transcriptPath);
    assert.equal(firstSync.result, 'parsed');
    const beforeStatusline = getLiveSession(sessionId);
    assert.ok(beforeStatusline);
    assert.equal(beforeStatusline.integration_mode, 'claude-jsonl');
    assert.equal(beforeStatusline.fidelity, 'full');
    assert.equal(beforeStatusline.context_window_tokens, 1_000_000);

    const statusRes = await postClaudeStatusline({
      session_id: sessionId,
      model: { id: 'claude-opus-4-6', display_name: 'Opus' },
      context_window: {
        total_input_tokens: 160_000,
        context_window_size: 1_000_000,
        used_percentage: 40,
      },
    });
    assert.equal(statusRes.status, 202);
    assert.deepEqual(await statusRes.json(), { accepted: true });

    const afterStatusline = getLiveSession(sessionId);
    assert.ok(afterStatusline);
    assert.equal(afterStatusline.integration_mode, 'claude-jsonl');
    assert.equal(afterStatusline.fidelity, 'full');
    assert.equal(afterStatusline.first_message, 'Investigate occupancy');
    assert.equal(afterStatusline.message_count, 2);
    assert.equal(afterStatusline.context_used_tokens, 160_000);
    assert.equal(afterStatusline.context_window_tokens, 400_000);
    assert.equal(afterStatusline.context_pct, 40);

    fs.appendFileSync(transcriptPath, `${JSON.stringify({
      type: 'assistant',
      sessionId,
      timestamp: '2026-12-29T16:01:00.000Z',
      message: {
        role: 'assistant',
        model: 'claude-opus-4-6',
        content: [{ type: 'text', text: 'Next turn right past ceiling.' }],
        usage: {
          input_tokens: 412_000,
          output_tokens: 80,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
    })}\n`);

    const secondSync = syncSessionFileDetailed(getDb(), transcriptPath);
    assert.equal(secondSync.result, 'parsed');
    const afterSecondSync = getLiveSession(sessionId);
    assert.ok(afterSecondSync);
    assert.equal(afterSecondSync.context_used_tokens, 412_000);
    assert.equal(afterSecondSync.context_window_tokens, 400_000);
    assert.equal(afterSecondSync.context_pct, 100);
  });

  test('preserves compaction ceiling on post-compaction low-percentage ambiguity and updates when auto-compact turns off', async () => {
    const sessionId = 'claude-post-compact-1';
    const first = await postClaudeStatusline({
      session_id: sessionId,
      model: { id: 'claude-opus-4-6' },
      context_window: {
        current_usage: {
          input_tokens: 40_000,
          cache_creation_input_tokens: 60_000,
          cache_read_input_tokens: 100_000,
        },
        context_window_size: 1_000_000,
        used_percentage: 50,
      },
    });
    assert.equal(first.status, 202);
    assert.deepEqual(await first.json(), { accepted: true });
    assert.equal(getLiveSession(sessionId)?.context_window_tokens, 400_000);

    const postCompact = await postClaudeStatusline({
      session_id: sessionId,
      model: { id: 'claude-opus-4-6' },
      context_window: {
        total_input_tokens: 5_000,
        context_window_size: 1_000_000,
        used_percentage: 1,
      },
    });
    assert.equal(postCompact.status, 202);
    assert.deepEqual(await postCompact.json(), { accepted: true });
    const afterCompact = getLiveSession(sessionId);
    assert.equal(afterCompact?.context_used_tokens, 5_000);
    assert.equal(afterCompact?.context_window_tokens, 400_000);
    assert.equal(afterCompact?.context_pct, 1);

    const autoCompactOff = await postClaudeStatusline({
      session_id: sessionId,
      model: { id: 'claude-opus-4-6' },
      context_window: {
        total_input_tokens: 200_000,
        context_window_size: 1_000_000,
        used_percentage: 20,
      },
    });
    assert.equal(autoCompactOff.status, 202);
    assert.deepEqual(await autoCompactOff.json(), { accepted: true });
    const afterAutoCompactOff = getLiveSession(sessionId);
    assert.equal(afterAutoCompactOff?.context_used_tokens, 200_000);
    assert.equal(afterAutoCompactOff?.context_window_tokens, 1_000_000);
    assert.equal(afterAutoCompactOff?.context_pct, 20);
  });

  test('does not freeze an inferred model default across model switches or disable the over-window guard when no statusline reported a window', () => {
    const switchId = 'claude-model-switch-no-statusline';
    const switchPath = path.join(tempDir, 'projects', '-Users-example-Dev-proj-claude', `${switchId}.jsonl`);
    fs.mkdirSync(path.dirname(switchPath), { recursive: true });
    fs.writeFileSync(switchPath, `${[
      JSON.stringify({
        type: 'user',
        sessionId: switchId,
        cwd: '/Users/example/Dev/proj-claude',
        timestamp: '2026-12-29T16:00:00.000Z',
        message: { role: 'user', content: 'Start on Haiku' },
      }),
      JSON.stringify({
        type: 'assistant',
        sessionId: switchId,
        timestamp: '2026-12-29T16:00:05.000Z',
        message: {
          role: 'assistant',
          model: 'claude-haiku-4-5-20251001',
          content: [{ type: 'text', text: 'Running on Haiku.' }],
          usage: { input_tokens: 50_000, output_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
        },
      }),
    ].join('\n')}\n`);

    assert.equal(syncSessionFileDetailed(getDb(), switchPath).result, 'parsed');
    assert.equal(getLiveSession(switchId)?.context_window_tokens, 200_000);

    fs.appendFileSync(switchPath, `${JSON.stringify({
      type: 'assistant',
      sessionId: switchId,
      timestamp: '2026-12-29T16:01:00.000Z',
      message: {
        role: 'assistant',
        model: 'claude-opus-4-6',
        content: [{ type: 'text', text: 'Switched to Opus 1M.' }],
        usage: { input_tokens: 300_000, output_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      },
    })}\n`);

    assert.equal(syncSessionFileDetailed(getDb(), switchPath).result, 'parsed');
    const switched = getLiveSession(switchId);
    assert.equal(switched?.context_used_tokens, 300_000);
    assert.equal(switched?.context_window_tokens, 1_000_000);
    assert.equal(switched?.context_pct, 30);

    const guardId = 'claude-over-window-guard-no-statusline';
    const guardPath = path.join(tempDir, 'projects', '-Users-example-Dev-proj-claude', `${guardId}.jsonl`);
    fs.writeFileSync(guardPath, `${[
      JSON.stringify({
        type: 'user',
        sessionId: guardId,
        cwd: '/Users/example/Dev/proj-claude',
        timestamp: '2026-12-29T16:00:00.000Z',
        message: { role: 'user', content: 'Grow past 200k on inferred default' },
      }),
      JSON.stringify({
        type: 'assistant',
        sessionId: guardId,
        timestamp: '2026-12-29T16:00:05.000Z',
        message: {
          role: 'assistant',
          model: 'claude-haiku-4-5-20251001',
          content: [{ type: 'text', text: 'Turn 1' }],
          usage: { input_tokens: 50_000, output_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
        },
      }),
    ].join('\n')}\n`);

    assert.equal(syncSessionFileDetailed(getDb(), guardPath).result, 'parsed');
    assert.equal(getLiveSession(guardId)?.context_window_tokens, 200_000);

    fs.appendFileSync(guardPath, `${JSON.stringify({
      type: 'assistant',
      sessionId: guardId,
      timestamp: '2026-12-29T16:01:00.000Z',
      message: {
        role: 'assistant',
        model: 'claude-haiku-4-5-20251001',
        content: [{ type: 'text', text: 'Turn 2 past 200k' }],
        usage: { input_tokens: 250_000, output_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      },
    })}\n`);

    assert.equal(syncSessionFileDetailed(getDb(), guardPath).result, 'parsed');
    const guarded = getLiveSession(guardId);
    assert.ok(guarded?.context_window_tokens != null && guarded.context_window_tokens >= 250_000);
  });

  test('does not advance last_item_at or reset live_status on idle Claude statusline refreshes', async () => {
    const sessionId = 'claude-idle-refresh-1';
    const transcriptPath = path.join(tempDir, 'projects', '-Users-example-Dev-proj-claude', `${sessionId}.jsonl`);
    writeClaudeTranscript(transcriptPath, sessionId, 160_000);
    assert.equal(syncSessionFileDetailed(getDb(), transcriptPath).result, 'parsed');

    const idleIso = '2026-12-29T16:00:05.000Z';
    getDb().prepare('UPDATE browsing_sessions SET live_status = ?, last_item_at = ? WHERE id = ?')
      .run('ended', idleIso, sessionId);

    const res = await postClaudeStatusline({
      session_id: sessionId,
      model: { id: 'claude-opus-4-6' },
      context_window: {
        total_input_tokens: 160_000,
        context_window_size: 1_000_000,
        used_percentage: 40,
      },
    });
    assert.equal(res.status, 202);
    assert.deepEqual(await res.json(), { accepted: true });

    const row = getDb().prepare(
      'SELECT live_status, last_item_at, context_used_tokens, context_window_tokens FROM browsing_sessions WHERE id = ?',
    ).get(sessionId) as {
      live_status: string | null;
      last_item_at: string | null;
      context_used_tokens: number | null;
      context_window_tokens: number | null;
    };
    assert.equal(row.live_status, 'ended');
    assert.equal(row.last_item_at, idleIso);
    assert.equal(row.context_used_tokens, 160_000);
    assert.equal(row.context_window_tokens, 400_000);
  });
});
