import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-git-analytics-'));
process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'test.db');
process.env.AGENTMONITOR_TIMEZONE = 'UTC';
const { getDb, closeDb } = await import('../src/db/connection.js');
const { initSchema } = await import('../src/db/schema.js');
const queries = await import('../src/db/v2-queries.js');

after(() => {
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

initSchema();
const db = getDb();
assert.equal(db.name, process.env.AGENTMONITOR_DB_PATH);

const root = path.join(tempDir, 'alpha');
const at = (hour: number, minute = 0, second = 0) => new Date(Date.UTC(2026, 2, 2, hour, minute, second)).toISOString();
db.prepare("INSERT INTO git_repos (root, last_scanned_at, github_repo) VALUES (?, ?, 'owner/alpha')").run(root, at(23));
const commitRow = db.prepare(`INSERT INTO git_commits (repo_root, sha, authored_at, committed_at, author_name, author_email, subject, co_authors_json, is_merge)
  VALUES (?, ?, ?, ?, 'Dev', ?, ?, ?, ?)`);
const addCommit = (sha: string, when: string, subject: string, coAuthors: string[] = [], isMerge = 0, email = 'dev@example.com') =>
  commitRow.run(root, sha, when, when, email, subject, JSON.stringify(coAuthors), isMerge);

const session = db.prepare(`INSERT INTO browsing_sessions (id, agent, integration_mode, cwd, title, started_at, ended_at, message_count, user_message_count)
  VALUES (?, ?, ?, ?, ?, ?, ?, 10, 1)`);
let ordinal = 0;
const message = db.prepare('INSERT INTO messages (session_id, ordinal, role, content, timestamp) VALUES (?, ?, \'assistant\', \'[]\', ?)');
const call = db.prepare('INSERT INTO tool_calls (message_id, session_id, tool_name, tool_use_id, input_json) VALUES (?, ?, ?, ?, ?)');
const result = db.prepare("INSERT INTO session_items (session_id, ordinal, source_item_id, kind, status, payload_json) VALUES (?, 0, ?, 'tool_result', 'success', ?)");
function runs(sessionId: string, when: string, command: string, callId: string, output?: { row: string; id: string }) {
  const messageId = Number(message.run(sessionId, ordinal++, when).lastInsertRowid);
  call.run(messageId, sessionId, 'Bash', callId, JSON.stringify({ command }));
  if (output) result.run(output.row, output.id, JSON.stringify({ content: command.startsWith('gh pr create') ? callId === 'call_pr8' ? prUrl(8) : prUrl(7) : '[main bbb2222] fix: two' }));
}
const prUrl = (n: number) => `https://github.com/owner/alpha/pull/${n}`;

session.run('c1', 'claude', 'claude-jsonl', root, 'Ship one', at(9), at(10, 30), );
runs('c1', at(10), 'git commit -m "feat: one"', 'toolu_c1');
addCommit('aaa1111aaaa', at(10, 0, 30), 'feat: one', ['Claude Opus 5.5 <noreply@anthropic.com>']);
runs('c1', at(10, 5), 'gh pr create --fill', 'toolu_pr7', { row: 'c1', id: 'toolu_pr7' });
addCommit('eee5555eeee', at(20), 'Merge pull request #7 from owner/feat-one', [], 1);

const uuid = '01990000-0000-7000-8000-000000000001';
session.run(uuid, 'codex', 'codex-jsonl', root, 'Ship two', at(11), at(11, 30));
runs(uuid, at(11), 'git commit -F msg.txt', 'call_commit', { row: uuid, id: 'call_commit:result' });
addCommit('bbb2222bbbb', at(11, 0, 10), 'fix: two', [], 0, 'agent@example.com');
runs(uuid, at(11, 5), 'gh pr create --fill', 'call_pr8', { row: uuid, id: 'call_pr8:result' });

session.run('c2', 'claude', 'claude-jsonl', root, null, at(11, 50), at(12, 30));
addCommit('ccc3333cccc', at(12), 'chore: three', ['Claude Opus 5.5 <noreply@anthropic.com>'], 0, 'upstream@example.com');
runs('c2', at(12, 1), 'git commit -F other.txt', 'toolu_c2');

addCommit('ddd4444dddd', at(15), 'docs: four', [], 0, 'DEV+OTHER@EXAMPLE.COM');

const range = { date_from: '2026-03-02', date_to: '2026-03-02' };

test('commits count for an agent only on proof, the rest as outside, and coverage says why', () => {
  const activity = queries.getAnalyticsGitActivity(range);
  assert.deepEqual(activity.days, [{ date: '2026-03-02', by_agent: { claude: 1, codex: 1 }, outside: 2 }]);
  assert.deepEqual(activity.coverage, { commits: 4, proven: 2, time_only: 1, trailer_without_session: 1 });
  assert.deepEqual(activity.agents, [
    { agent: 'claude', commits: 1, sessions: 1, prs_opened: 1, prs_merged: 1 },
    { agent: 'codex', commits: 1, sessions: 1, prs_opened: 1, prs_merged: 0 },
  ]);
  assert.deepEqual(activity.projects, [{ project: 'alpha', commits: 4, by_agent: { claude: 1, codex: 1 }, outside: 2 }]);
  assert.deepEqual(activity.pull_requests.map(pr => [pr.number, pr.merged, pr.session_id, pr.agent]), [
    [8, false, uuid, 'codex'],
    [7, true, 'c1', 'claude'],
  ]);
});

test('the agent filter keeps that agent\'s proven commits and pull requests', () => {
  const activity = queries.getAnalyticsGitActivity({ ...range, agent: 'codex' });
  assert.deepEqual(activity.days[0], { date: '2026-03-02', by_agent: { codex: 1 }, outside: 0 });
  assert.deepEqual(activity.agents.map(row => row.agent), ['codex']);
});

test('My work counts author aliases and proven session commits in the chart and project totals', () => {
  const myWork = queries.getAnalyticsGitActivity(range, new Set(['dev@example.com', 'dev+other@example.com']));
  assert.deepEqual(myWork.days, [{ date: '2026-03-02', by_agent: { claude: 1, codex: 1 }, outside: 1 }]);
  assert.deepEqual(myWork.projects, [{ project: 'alpha', commits: 3, by_agent: { claude: 1, codex: 1 }, outside: 1 }]);
  assert.deepEqual(myWork.coverage, { commits: 3, proven: 2, time_only: 0, trailer_without_session: 0 });
  assert.deepEqual(myWork.pull_requests, queries.getAnalyticsGitActivity(range).pull_requests);
  assert.equal(myWork.author_identity_configured, true);

  const noIdentity = queries.getAnalyticsGitActivity(range, new Set());
  assert.equal(noIdentity.author_identity_configured, false);
  assert.deepEqual(noIdentity.days, [{ date: '2026-03-02', by_agent: { claude: 1, codex: 1 }, outside: 0 }]);
});

test('a session shows the commits it proved and the pull requests it opened', () => {
  assert.deepEqual(queries.getSessionGitActivity('c1'), {
    commits: [{ sha: 'aaa1111aaaa', subject: 'feat: one', project: 'alpha', authored_at: at(10, 0, 30) }],
    pull_requests: [{ url: prUrl(7), repo: 'owner/alpha', number: 7, opened_at: at(10, 5), merged: true }],
  });
  assert.deepEqual(queries.getSessionGitActivity('c2'), { commits: [], pull_requests: [] }, 'being near a commit proves nothing');
});

test('a pull request whose URL arrived in a later poll of the running process counts for its session', () => {
  const day = (hour: number, minute = 0) => new Date(Date.UTC(2026, 2, 3, hour, minute)).toISOString();
  const id = '01990000-0000-7000-8000-000000000002';
  session.run(id, 'codex', 'codex-jsonl', root, 'Open a PR', day(9), day(10));
  const toolCall = (when: string, toolName: string, input: string, callId: string, output: string) => {
    const messageId = Number(message.run(id, ordinal++, when).lastInsertRowid);
    call.run(messageId, id, toolName, callId, input);
    result.run(id, `${callId}:result`, JSON.stringify({ output }));
  };
  toolCall(day(9, 10), 'exec_command', JSON.stringify({ cmd: 'gh pr create --fill' }), 'call_open',
    'Chunk ID: aa\nProcess running with session ID 4242\nOutput:\n');
  toolCall(day(9, 11), 'write_stdin', JSON.stringify({ session_id: 5151, chars: '' }), 'call_other', prUrl(3));
  toolCall(day(9, 12), 'write_stdin', JSON.stringify({ session_id: 4242, chars: '' }), 'call_poll', `Output:\n${prUrl(9)}\n`);

  assert.deepEqual(queries.getSessionGitActivity(id).pull_requests.map(pr => pr.number), [9]);
  const activity = queries.getAnalyticsGitActivity({ date_from: '2026-03-03', date_to: '2026-03-03' });
  assert.deepEqual(activity.agents.map(row => [row.agent, row.prs_opened]), [['codex', 1]]);
});

test('GitHub\'s word marks a pull request merged that local git never saw merge', () => {
  assert.equal(queries.getSessionGitActivity(uuid).pull_requests[0].merged, false);
  const cache = db.prepare("INSERT INTO github_pull_requests (repo, number, state, merged_at, checked_at) VALUES ('owner/alpha', ?, ?, ?, ?)");
  cache.run(8, 'MERGED', at(21), at(22));
  cache.run(7, 'OPEN', null, at(9));
  assert.deepEqual(queries.getAnalyticsGitActivity(range).pull_requests.map(pr => [pr.number, pr.merged]), [[8, true], [7, true]]);
});

test('a commit run as `git -C <repo> commit` counts for its session', () => {
  const day = (hour: number, minute = 0) => new Date(Date.UTC(2026, 2, 4, hour, minute)).toISOString();
  session.run('c-dash-c', 'claude', 'claude-jsonl', root, 'Commit from outside', day(9), day(10));
  runs('c-dash-c', day(9, 30), `git -C ${root} commit -m "feat: through -C"`, 'toolu_dash_c');
  addCommit('fff6666ffff', new Date(Date.UTC(2026, 2, 4, 9, 30, 20)).toISOString(), 'feat: through -C');
  assert.deepEqual(queries.getSessionGitActivity('c-dash-c').commits.map(row => row.sha), ['fff6666ffff']);
});

test('a pull request listed beside the one a call created is not one the session opened, on GitHub\'s word', () => {
  const day = (hour: number, minute = 0) => new Date(Date.UTC(2026, 2, 5, hour, minute)).toISOString();
  session.run('c-list', 'claude', 'claude-jsonl', root, 'List and open', day(9), day(10));
  const messageId = Number(message.run('c-list', ordinal++, day(9, 30)).lastInsertRowid);
  call.run(messageId, 'c-list', 'Bash', 'toolu_list', JSON.stringify({ command: 'gh pr list --json url; gh pr create --fill' }));
  result.run('c-list', 'toolu_list', JSON.stringify({ content: `[{"url":"${prUrl(2)}"},{"url":"${prUrl(1)}"}]\n${prUrl(11)}` }));
  const cache = db.prepare("INSERT OR REPLACE INTO github_pull_requests (repo, number, state, merged_at, created_at, checked_at) VALUES ('owner/alpha', ?, 'OPEN', NULL, ?, ?)");
  cache.run(2, '2026-02-01T00:00:00Z', day(11));
  cache.run(11, new Date(Date.UTC(2026, 2, 5, 9, 31)).toISOString(), day(11));
  assert.deepEqual(queries.getSessionGitActivity('c-list').pull_requests.map(pr => pr.number), [1, 11]);
});

test('GitHub\'s answer about a pull request opened after the call is about another one that took the name, so it decides nothing', () => {
  const day = (hour: number, minute = 0) => new Date(Date.UTC(2026, 2, 6, hour, minute)).toISOString();
  session.run('c-renamed', 'claude', 'claude-jsonl', root, 'Before the rename', day(9), day(10));
  runs('c-renamed', day(9, 30), 'gh pr create --fill', 'toolu_renamed');
  result.run('c-renamed', 'toolu_renamed', JSON.stringify({ content: prUrl(12) }));
  db.prepare("INSERT OR REPLACE INTO github_pull_requests (repo, number, state, merged_at, created_at, checked_at) VALUES ('owner/alpha', 12, 'MERGED', ?, ?, ?)")
    .run('2026-04-01T00:00:00Z', '2026-03-28T00:00:00Z', '2026-04-02T00:00:00Z');
  assert.deepEqual(queries.getSessionGitActivity('c-renamed').pull_requests.map(pr => [pr.number, pr.merged]), [[12, false]]);
});

test('a pull request opened from a yielded cell, with the repository flag, counts once its wait returns the URL', () => {
  const day = (hour: number, minute = 0) => new Date(Date.UTC(2026, 2, 7, hour, minute)).toISOString();
  const id = '01990000-0000-7000-8000-000000000003';
  session.run(id, 'codex', 'codex-jsonl', root, 'Open from a cell', day(9), day(10));
  const toolCall = (when: string, toolName: string, input: string, callId: string, output: string) => {
    const messageId = Number(message.run(id, ordinal++, when).lastInsertRowid);
    call.run(messageId, id, toolName, callId, input);
    result.run(id, `${callId}:result`, JSON.stringify({ output }));
  };
  toolCall(day(9, 10), 'exec', JSON.stringify('text(await tools.exec_command({cmd:"gh -R owner/alpha pr create --fill"}))'), 'call_cell',
    'Script running with cell ID 67\nWall time 10.0 seconds\nOutput:\n');
  toolCall(day(9, 11), 'wait', JSON.stringify({ cell_id: '68', yield_time_ms: 1000 }), 'call_wait_other', prUrl(4));
  toolCall(day(9, 12), 'wait', JSON.stringify({ cell_id: '67', yield_time_ms: 1000 }), 'call_wait', `Script completed\nOutput:\n${prUrl(13)}\n`);
  assert.deepEqual(queries.getSessionGitActivity(id).pull_requests.map(pr => pr.number), [13]);
});

test('an amend counts for the session that made it, though the author date predates the session', () => {
  const day = (hour: number, minute = 0) => new Date(Date.UTC(2026, 2, 8, hour, minute)).toISOString();
  session.run('c-amend', 'claude', 'claude-jsonl', root, 'Amend it', day(10), day(11));
  runs('c-amend', day(10, 30), 'git commit --amend --no-edit', 'toolu_amend', { row: 'c-amend', id: 'toolu_amend' });
  db.prepare("UPDATE session_items SET payload_json = ? WHERE session_id = 'c-amend' AND source_item_id = 'toolu_amend'")
    .run(JSON.stringify({ content: '[main 99aa111] feat: amended' }));
  db.prepare(`INSERT INTO git_commits (repo_root, sha, authored_at, committed_at, author_name, author_email, subject, co_authors_json, is_merge)
    VALUES (?, '99aa1112222', ?, ?, 'Dev', 'dev@example.com', 'feat: amended', '[]', 0)`).run(root, day(8), new Date(Date.UTC(2026, 2, 8, 10, 30, 5)).toISOString());
  assert.deepEqual(queries.getSessionGitActivity('c-amend').commits.map(row => row.sha), ['99aa1112222']);
  session.run('c-amend-next', 'claude', 'claude-jsonl', root, 'Amend the next day', '2026-03-09T00:30:00.000Z', '2026-03-09T02:00:00.000Z');
  runs('c-amend-next', '2026-03-09T01:00:00.000Z', 'git commit --amend --no-edit', 'toolu_amend_next', { row: 'c-amend-next', id: 'toolu_amend_next' });
  db.prepare("UPDATE session_items SET payload_json = ? WHERE session_id = 'c-amend-next' AND source_item_id = 'toolu_amend_next'")
    .run(JSON.stringify({ content: '[main 77bb333] feat: amended next day' }));
  db.prepare(`INSERT INTO git_commits (repo_root, sha, authored_at, committed_at, author_name, author_email, subject, co_authors_json, is_merge)
    VALUES (?, '77bb3334444', ?, ?, 'Dev', 'dev@example.com', 'feat: amended next day', '[]', 0)`).run(root, day(23), '2026-03-09T01:00:05.000Z');
  const activity = queries.getAnalyticsGitActivity({ date_from: '2026-03-08', date_to: '2026-03-08' });
  assert.deepEqual(activity.agents.map(row => [row.agent, row.commits, row.sessions]), [['claude', 2, 2]]);
});

test('a process a cell\'s wait names is followed in turn, to the poll that prints the URL', () => {
  const day = (hour: number, minute = 0) => new Date(Date.UTC(2026, 2, 10, hour, minute)).toISOString();
  const id = '01990000-0000-7000-8000-000000000004';
  session.run(id, 'codex', 'codex-jsonl', root, 'Chained continuation', day(9), day(10));
  const toolCall = (when: string, toolName: string, input: string, callId: string, output: string) => {
    const messageId = Number(message.run(id, ordinal++, when).lastInsertRowid);
    call.run(messageId, id, toolName, callId, input);
    result.run(id, `${callId}:result`, JSON.stringify({ output }));
  };
  toolCall(day(9, 10), 'exec', JSON.stringify('text(await tools.exec_command({cmd:"gh pr create --fill"}))'), 'call_chain', 'Script running with cell ID 5\nOutput:\n');
  toolCall(day(9, 11), 'wait', JSON.stringify({ cell_id: '5' }), 'call_chain_wait', 'Script completed\nOutput:\n{"chunk_id":"aa","session_id":4343,"output":""}');
  toolCall(day(9, 12), 'write_stdin', JSON.stringify({ session_id: 4343, chars: '' }), 'call_chain_poll', `Output:\n${prUrl(14)}\n`);
  assert.deepEqual(queries.getSessionGitActivity(id).pull_requests.map(pr => pr.number), [14]);
});

test('a pull request a GitHub tool created counts by the URL it returned, not links in its body', () => {
  const day = (hour: number, minute = 0) => new Date(Date.UTC(2026, 2, 11, hour, minute)).toISOString();
  session.run('x-tool', 'codex', 'codex-jsonl', root, 'Open through the app', day(9), day(10));
  const messageId = Number(message.run('x-tool', ordinal++, day(9, 30)).lastInsertRowid);
  call.run(messageId, 'x-tool', 'mcp__codex_apps__github_create_pull_request', 'call_app_pr', JSON.stringify({ repo: 'owner/alpha', title: 'feat: through the app' }));
  const created = { url: prUrl(15), number: 15, state: 'open', body: `Follows ${prUrl(7)} and ${prUrl(8)}.` };
  result.run('x-tool', 'call_app_pr', JSON.stringify({ content: `Wall time: 1.5 seconds\nOutput:\n${JSON.stringify(created)}` }));
  assert.deepEqual(queries.getSessionGitActivity('x-tool').pull_requests.map(pr => pr.number), [15]);
});

test('a session resumed after it ended keeps the commits it made after resuming', () => {
  const day = (hour: number, minute = 0) => new Date(Date.UTC(2026, 2, 12, hour, minute)).toISOString();
  session.run('c-resumed', 'claude', 'claude-jsonl', root, 'Resume later', day(9), day(10));
  db.prepare("UPDATE browsing_sessions SET last_item_at = ? WHERE id = 'c-resumed'").run(day(16));
  runs('c-resumed', day(9, 30), 'git commit -m "feat: before the end"', 'toolu_resumed_before');
  addCommit('1a1a1a1a1a1', new Date(Date.UTC(2026, 2, 12, 9, 30, 20)).toISOString(), 'feat: before the end', ['Claude Opus 5.5 <noreply@anthropic.com>']);
  runs('c-resumed', day(15), 'git commit -m "feat: after resuming"', 'toolu_resumed_after');
  addCommit('2b2b2b2b2b2', new Date(Date.UTC(2026, 2, 12, 15, 0, 20)).toISOString(), 'feat: after resuming', ['Claude Opus 5.5 <noreply@anthropic.com>']);
  assert.deepEqual(queries.getSessionGitActivity('c-resumed').commits.map(row => row.sha), ['1a1a1a1a1a1', '2b2b2b2b2b2']);
  const activity = queries.getAnalyticsGitActivity({ date_from: '2026-03-12', date_to: '2026-03-12' });
  assert.deepEqual(activity.agents.map(row => [row.agent, row.commits, row.sessions]), [['claude', 2, 1]]);
});

test('git call reads seek sessions in the span and each result by its call id, not every tool call or session item', () => {
  db.exec('ANALYZE');
  const prepare = db.prepare;
  const plans = new Map<string, string>();
  Object.defineProperty(db, 'prepare', {
    configurable: true,
    value: (sql: string) => {
      const statement = prepare.call(db, sql);
      const name = sql.includes("tc.tool_name LIKE '%create_pull_request'") ? 'calls'
        : sql.includes('source_item_id IN (?, ?)') ? 'result' : null;
      if (name) {
        for (const method of ['all', 'get'] as const) {
          const original = statement[method].bind(statement);
          Object.defineProperty(statement, method, {
            value: (...args: unknown[]) => {
              plans.set(name, (prepare.call(db, `EXPLAIN QUERY PLAN ${sql}`).all(...args) as Array<{ detail: string }>)
                .map(row => row.detail).join(' | '));
              return original(...args);
            },
          });
        }
      }
      return statement;
    },
  });
  try {
    queries.getAnalyticsGitActivity(range);
  } finally {
    Object.defineProperty(db, 'prepare', { value: prepare, configurable: true });
  }
  const calls = plans.get('calls') ?? '';
  assert.match(calls, /SEARCH tc USING INDEX idx_tc_session_id/, calls);
  assert.doesNotMatch(calls, /SCAN tc/, calls);
  const lookup = plans.get('result') ?? '';
  assert.match(lookup, /SEARCH session_items USING INDEX idx_si_source_item_id/, lookup);
});

test('backgrounded Antigravity run_command commits and PRs count once command_status, manage_task, or SYSTEM_MESSAGE confirms completion', () => {
  const day = (hour: number, minute = 0, second = 0) => new Date(Date.UTC(2026, 2, 13, hour, minute, second)).toISOString();
  const insertSystemMessage = db.prepare(
    "INSERT INTO messages (session_id, ordinal, role, content, timestamp) VALUES (?, ?, 'system', ?, ?)",
  );
  const insertItem = db.prepare(
    "INSERT INTO session_items (session_id, ordinal, source_item_id, kind, status, payload_json) VALUES (?, ?, ?, 'tool_result', ?, ?)",
  );
  const agrCall = (
    sessionId: string,
    when: string,
    toolName: string,
    callId: string,
    input: Record<string, unknown>,
    status: string,
    content: string,
    isError = false,
  ) => {
    const messageId = Number(message.run(sessionId, ordinal++, when).lastInsertRowid);
    call.run(messageId, sessionId, toolName, callId, JSON.stringify(input));
    insertItem.run(sessionId, ordinal++, callId, status, JSON.stringify({ content, is_error: isError }));
  };

  session.run('agr-bg-ok', 'antigravity', 'antigravity-transcript', root, 'Background git work', day(9), day(10));
  agrCall(
    'agr-bg-ok',
    day(9, 10, 0),
    'run_command',
    'agr_bg_commit_1',
    { CommandLine: 'git commit -m "feat: bg command_status commit"' },
    'success',
    'Tool is running as a background task with task id: bg-task-1',
  );
  agrCall(
    'agr-bg-ok',
    day(9, 10, 5),
    'command_status',
    'agr_bg_poll_running',
    { CommandId: 'bg-task-1' },
    'success',
    'Status: RUNNING\nRunning pre-commit hook...',
  );
  agrCall(
    'agr-bg-ok',
    day(9, 10, 20),
    'command_status',
    'agr_bg_poll_done',
    { CommandId: 'bg-task-1' },
    'success',
    'Command exited with code 0.\n\nCommand output:\n[main 111aaaa] feat: bg command_status commit\n 1 file changed, 1 insertion(+)',
  );
  addCommit('111aaaa1111', day(9, 10, 15), 'feat: bg command_status commit');

  agrCall(
    'agr-bg-ok',
    day(9, 15, 0),
    'run_command',
    'agr_bg_pr_1',
    { CommandLine: 'gh pr create --fill' },
    'completed',
    'Tool is running as a background task with task id: bg-task-2',
  );
  agrCall(
    'agr-bg-ok',
    day(9, 15, 3),
    'manage_task',
    'agr_bg_pr_other',
    { Action: 'status', TaskId: 'bg-task-999' },
    'success',
    `Command exited with code 0.\n${prUrl(50)}`,
  );
  agrCall(
    'agr-bg-ok',
    day(9, 15, 10),
    'manage_task',
    'agr_bg_pr_done',
    { Action: 'status', TaskId: 'bg-task-2' },
    'success',
    `Command exited with code 0.\n${prUrl(51)}\n`,
  );

  agrCall(
    'agr-bg-ok',
    day(9, 20, 0),
    'run_command',
    'agr_bg_sys_commit',
    { CommandLine: 'git commit -m "feat: bg system_message commit"' },
    'completed',
    'Tool is running as a background task with task id: bg-task-3',
  );
  insertSystemMessage.run(
    'agr-bg-ok',
    ordinal++,
    JSON.stringify([{
      type: 'text',
      text: 'Task id "bg-task-3" finished with result:\nCommand exited with code 0.\n\nCommand output:\n[main 222bbbb] feat: bg system_message commit\n 1 file changed',
    }]),
    day(9, 20, 12),
  );
  addCommit('222bbbb2222', day(9, 20, 10), 'feat: bg system_message commit');

  agrCall(
    'agr-bg-ok',
    day(9, 25, 0),
    'run_command',
    'agr_bg_sys_pr',
    { CommandLine: 'gh pr create --fill' },
    'success',
    'Tool is running as a background task with task id: bg-task-4',
  );
  insertSystemMessage.run(
    'agr-bg-ok',
    ordinal++,
    JSON.stringify([{
      type: 'text',
      text: `Task id "bg-task-4" finished with result:\nCommand exited with code 0.\n${prUrl(52)}\n`,
    }]),
    day(9, 25, 8),
  );

  session.run('agr-bg-fail', 'antigravity', 'antigravity-transcript', root, 'Failed background git work', day(11), day(12));
  agrCall(
    'agr-bg-fail',
    day(11, 5, 0),
    'run_command',
    'agr_bg_fail_exit',
    { CommandLine: 'git commit -m "feat: bg failed commit"' },
    'success',
    'Tool is running as a background task with task id: fail-task-1',
  );
  insertSystemMessage.run(
    'agr-bg-fail',
    ordinal++,
    JSON.stringify([{
      type: 'text',
      text: 'Task id "fail-task-1" finished with result:\nCommand exited with code 1.\npre-commit failed',
    }]),
    day(11, 5, 10),
  );
  addCommit('333cccc3333', day(11, 5, 8), 'feat: bg failed commit');

  agrCall(
    'agr-bg-fail',
    day(11, 10, 0),
    'run_command',
    'agr_bg_nothing',
    { CommandLine: 'git commit -m "feat: bg nothing commit"' },
    'success',
    'Tool is running as a background task with task id: fail-task-2',
  );
  agrCall(
    'agr-bg-fail',
    day(11, 10, 10),
    'command_status',
    'agr_bg_nothing_poll',
    { CommandId: 'fail-task-2' },
    'success',
    'Command exited with code 0.\nOn branch main\nnothing to commit, working tree clean',
  );
  addCommit('444dddd4444', day(11, 10, 8), 'feat: bg nothing commit');

  agrCall(
    'agr-bg-fail',
    day(11, 15, 0),
    'run_command',
    'agr_bg_unfinished',
    { CommandLine: 'git commit -m "feat: bg unfinished commit"' },
    'completed',
    'Tool is running as a background task with task id: fail-task-3',
  );
  agrCall(
    'agr-bg-fail',
    day(11, 15, 5),
    'command_status',
    'agr_bg_unfinished_poll',
    { CommandId: 'fail-task-3' },
    'success',
    'Status: RUNNING\nStill running...',
  );
  addCommit('555eeee5555', day(11, 15, 4), 'feat: bg unfinished commit');

  agrCall(
    'agr-bg-fail',
    day(11, 20, 0),
    'run_command',
    'agr_bg_pr_fail',
    { CommandLine: 'gh pr create --fill' },
    'success',
    'Tool is running as a background task with task id: fail-task-4',
  );
  agrCall(
    'agr-bg-fail',
    day(11, 20, 10),
    'manage_task',
    'agr_bg_pr_fail_poll',
    { Action: 'status', TaskId: 'fail-task-4' },
    'success',
    `Command exited with code 1.\nfailed to open ${prUrl(53)}`,
  );

  const okActivity = queries.getSessionGitActivity('agr-bg-ok');
  assert.deepEqual(okActivity.commits.map(c => c.sha).sort(), ['111aaaa1111', '222bbbb2222']);
  assert.deepEqual(okActivity.pull_requests.map(pr => pr.number).sort((a, b) => a - b), [51, 52]);

  const failActivity = queries.getSessionGitActivity('agr-bg-fail');
  assert.deepEqual(failActivity.commits, []);
  assert.deepEqual(failActivity.pull_requests, []);

  const dayAnalytics = queries.getAnalyticsGitActivity({ date_from: '2026-03-13', date_to: '2026-03-13' });
  assert.deepEqual(
    dayAnalytics.agents.find(a => a.agent === 'antigravity'),
    { agent: 'antigravity', commits: 2, sessions: 1, prs_opened: 2, prs_merged: 0 },
  );
});
