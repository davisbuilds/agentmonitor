import assert from 'node:assert/strict';
import fs from 'node:fs';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import test, { after, before } from 'node:test';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-outcome-cmp-api-'));
process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'test.db');
process.env.AGENTMONITOR_TIMEZONE = 'UTC';
process.env.AGENTMONITOR_GITHUB_LOOKUPS = '1';

const { initSchema } = await import('../src/db/schema.js');
const { getDb, closeDb } = await import('../src/db/connection.js');
const { createApp } = await import('../src/app.js');
const { main } = await import('../src/cli.js');

class CaptureStream extends Writable {
  output = '';

  override _write(chunk: Buffer | string, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.output += chunk.toString();
    callback();
  }
}

async function runCli(args: string[]) {
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const result = await main(['/usr/local/bin/node', '/repo/dist/cli.js', ...args], { stdout, stderr });
  return { ...result, stdout: stdout.output, stderr: stderr.output };
}

let server: http.Server | null = null;
let baseUrl = '';

before(async () => {
  initSchema();
  const db = getDb();
  assert.equal(fs.realpathSync(db.name), fs.realpathSync(process.env.AGENTMONITOR_DB_PATH!));

  const at = (day: number, hour: number, minute = 0, second = 0) => new Date(Date.UTC(2026, 5, day, hour, minute, second)).toISOString();
  const alpha = path.join(tempDir, 'alpha');
  db.prepare('INSERT INTO git_repos (root, last_scanned_at, github_repo) VALUES (?, ?, ?)').run(alpha, at(20, 0), 'owner/alpha');
  const commitRow = db.prepare(`INSERT INTO git_commits (repo_root, sha, authored_at, committed_at, author_name, author_email, subject, landing)
    VALUES (?, ?, ?, ?, 'Dev', 'dev@example.com', ?, 'merged')`);
  const session = db.prepare(`INSERT INTO browsing_sessions (id, agent, integration_mode, cwd, title, started_at, ended_at, message_count, user_message_count)
    VALUES (?, ?, ?, ?, 'work', ?, ?, 10, 1)`);
  let ordinal = 0;
  const message = db.prepare("INSERT INTO messages (session_id, ordinal, role, content, timestamp) VALUES (?, ?, 'assistant', '[]', ?)");
  const call = db.prepare('INSERT INTO tool_calls (message_id, session_id, tool_name, tool_use_id, input_json) VALUES (?, ?, ?, ?, ?)');
  const resultItem = db.prepare("INSERT INTO session_items (session_id, ordinal, source_item_id, kind, status, payload_json) VALUES (?, 0, ?, 'tool_result', 'success', ?)");
  const usage = db.prepare(`INSERT INTO events (session_id, agent_type, event_type, model, project, tokens_in, tokens_out, cost_usd, client_timestamp, source)
    VALUES (?, ?, 'llm_response', 'claude-opus-5-5', 'alpha', ?, 0, ?, ?, 'import')`);
  const pr = db.prepare(`INSERT INTO github_pull_requests (repo, number, state, merged_at, created_at, checked_at, additions, deletions, changed_files, commit_count, author_is_bot, details_at)
    VALUES ('owner/alpha', ?, 'MERGED', ?, ?, ?, ?, 0, 1, 1, 0, ?)`);
  const member = db.prepare("INSERT INTO github_pull_request_commits (repo, number, sha, source) VALUES ('owner/alpha', ?, ?, 'github')");

  for (const [num, usd, hour] of [[1, 6, 8], [2, 8, 10], [3, 10, 12]] as const) {
    const sid = `c-${num}`;
    const sha = `aaaa22220${num}`;
    session.run(sid, 'claude', 'claude-jsonl', alpha, at(10, hour), at(10, hour + 1));
    usage.run(sid, 'claude_code', usd * 1000, usd, at(10, hour, 5));
    const msgId = Number(message.run(sid, ordinal++, at(10, hour, 10)).lastInsertRowid);
    call.run(msgId, sid, 'Bash', `toolu_${sha}`, JSON.stringify({ command: `git commit -m "feat: ${num}"` }));
    commitRow.run(alpha, sha, at(10, hour, 10, 20), at(10, hour, 10, 20), `feat: ${num}`);
    pr.run(num, at(10, hour + 1), at(10, hour, 15), at(20, 0), 120, at(20, 0));
    member.run(num, sha);
  }
  for (const [num, usd, hour] of [[4, 3, 14], [5, 5, 16], [6, 7, 18]] as const) {
    const sid = `01990000-0000-7000-8000-00000000200${num}`;
    const sha = `cccc22220${num}`;
    session.run(sid, 'codex', 'codex-jsonl', alpha, at(10, hour), at(10, hour + 1));
    usage.run(sid, 'codex', usd * 1000, usd, at(10, hour, 5));
    const msgId = Number(message.run(sid, ordinal++, at(10, hour, 10)).lastInsertRowid);
    call.run(msgId, sid, 'exec_command', `call_${sha}`, JSON.stringify({ cmd: 'git commit -F msg.txt' }));
    resultItem.run(sid, `call_${sha}:result`, JSON.stringify({ output: `[feat/${num} ${sha}] feat: ${num}` }));
    commitRow.run(alpha, sha, at(10, hour, 10, 20), at(10, hour, 10, 20), `feat: ${num}`);
    pr.run(num, at(10, hour + 1), at(10, hour, 15), at(20, 0), 120, at(20, 0));
    member.run(num, sha);
  }

  const app = createApp({ serveStatic: false, enableOtel: false });
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server!.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  if (server) {
    await new Promise<void>(resolve => server!.close(() => resolve()));
  }
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('GET /api/v2/analytics/outcome-comparison returns controlled comparison and rejects invalid query params', async () => {
  const res = await fetch(`${baseUrl}/api/v2/analytics/outcome-comparison?date_from=2026-06-10&date_to=2026-06-10`);
  assert.equal(res.status, 200);
  const body = await res.json() as {
    pair: { baseline: string; comparison: string };
    summary: { status: string; comparable_cells: number; controlled: { weighted_diff_usd: number; weighted_ratio: number } };
    comparable_cells: Array<{ project: string; size_bucket: string }>;
  };
  assert.deepEqual(body.pair, { baseline: 'claude', comparison: 'codex' });
  assert.equal(body.summary.status, 'comparable');
  assert.equal(body.summary.comparable_cells, 1);
  assert.equal(body.summary.controlled.weighted_diff_usd, -3);
  assert.equal(body.summary.controlled.weighted_ratio, 0.625);
  assert.equal(body.comparable_cells[0].project, 'alpha');

  const badMin = await fetch(`${baseUrl}/api/v2/analytics/outcome-comparison?min_cell_prs=0`);
  assert.equal(badMin.status, 400);
  const badMinBody = await badMin.json() as { code: string };
  assert.equal(badMinBody.code, 'invalid_query');

  const sameAgent = await fetch(`${baseUrl}/api/v2/analytics/outcome-comparison?baseline=claude_code&comparison=claude`);
  assert.equal(sameAgent.status, 400);
  const sameAgentBody = await sameAgent.json() as { code: string };
  assert.equal(sameAgentBody.code, 'invalid_query');
});

test('amon analytics outcome-comparison matches HTTP JSON output and validates flags', async () => {
  const httpRes = await fetch(`${baseUrl}/api/v2/analytics/outcome-comparison?date_from=2026-06-10&date_to=2026-06-10&min_cell_prs=3`);
  assert.equal(httpRes.status, 200);
  const httpBody = await httpRes.json();

  closeDb();
  const cliJson = await runCli([
    'analytics', 'outcome-comparison',
    '--date-from', '2026-06-10',
    '--date-to', '2026-06-10',
    '--min-cell-prs', '3',
    '--json',
  ]);
  assert.equal(cliJson.exitCode, 0, cliJson.stderr);
  assert.deepEqual(JSON.parse(cliJson.stdout), httpBody);

  const cliHuman = await runCli(['analytics', 'outcome-comparison', '--date-from', '2026-06-10', '--date-to', '2026-06-10']);
  assert.equal(cliHuman.exitCode, 0, cliHuman.stderr);
  assert.match(cliHuman.stdout, /claude vs codex/i);
  assert.match(cliHuman.stdout, /alpha/);

  const badPair = await runCli(['analytics', 'outcome-comparison', '--pair', 'claude_code,claude']);
  assert.equal(badPair.exitCode, 2);

  const badMin = await runCli(['analytics', 'outcome-comparison', '--min-cell-prs', '0']);
  assert.equal(badMin.exitCode, 2);
});
