import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import type { OutcomePullRequestRecord } from '../src/analytics/outcomes.js';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-outcome-comparison-'));
process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'test.db');
process.env.AGENTMONITOR_TIMEZONE = 'UTC';
process.env.AGENTMONITOR_GITHUB_LOOKUPS = '1';

const { compareAgentOutcomes } = await import('../src/analytics/outcomes.js');
const { config } = await import('../src/config.js');
const { getDb, closeDb, openReadOnlyDb } = await import('../src/db/connection.js');
const { initSchema } = await import('../src/db/schema.js');
const queries = await import('../src/db/v2-queries.js');

after(() => {
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('compareAgentOutcomes controls for project and size mix when raw medians reverse (Simpson paradox)', () => {
  const records: OutcomePullRequestRecord[] = [
    { project: 'alpha', size_bucket: '<200', usd: 2, tokens: 1000, agents: ['claude'] },
    { project: 'alpha', size_bucket: '<200', usd: 2, tokens: 1000, agents: ['claude'] },
    { project: 'alpha', size_bucket: '<200', usd: 2, tokens: 1000, agents: ['claude'] },
    { project: 'alpha', size_bucket: '<200', usd: 2, tokens: 1000, agents: ['claude'] },
    { project: 'alpha', size_bucket: '<200', usd: 2, tokens: 1000, agents: ['claude'] },
    { project: 'alpha', size_bucket: '<200', usd: 2, tokens: 1000, agents: ['claude'] },
    { project: 'alpha', size_bucket: '<200', usd: 1, tokens: 500, agents: ['codex'] },
    { project: 'alpha', size_bucket: '<200', usd: 1, tokens: 500, agents: ['codex'] },
    { project: 'alpha', size_bucket: '<200', usd: 1, tokens: 500, agents: ['codex'] },
    { project: 'beta', size_bucket: '1000+', usd: 20, tokens: 10000, agents: ['claude'] },
    { project: 'beta', size_bucket: '1000+', usd: 20, tokens: 10000, agents: ['claude'] },
    { project: 'beta', size_bucket: '1000+', usd: 20, tokens: 10000, agents: ['claude'] },
    { project: 'beta', size_bucket: '1000+', usd: 10, tokens: 5000, agents: ['codex'] },
    { project: 'beta', size_bucket: '1000+', usd: 10, tokens: 5000, agents: ['codex'] },
    { project: 'beta', size_bucket: '1000+', usd: 10, tokens: 5000, agents: ['codex'] },
    { project: 'beta', size_bucket: '1000+', usd: 10, tokens: 5000, agents: ['codex'] },
    { project: 'beta', size_bucket: '1000+', usd: 10, tokens: 5000, agents: ['codex'] },
    { project: 'beta', size_bucket: '1000+', usd: 10, tokens: 5000, agents: ['codex'] },
  ];

  const result = compareAgentOutcomes(records, { baseline: 'claude', comparison: 'codex', minCellPrs: 3 });

  assert.equal(result.summary.status, 'comparable');
  assert.equal(result.summary.comparable_cells, 2);
  assert.equal(result.summary.raw_uncontrolled.baseline_median_usd, 2);
  assert.equal(result.summary.raw_uncontrolled.comparison_median_usd, 10);
  assert.equal(result.summary.raw_uncontrolled.diff_usd, 8);
  assert.equal(result.summary.controlled.weighted_baseline_median_usd, 11);
  assert.equal(result.summary.controlled.weighted_comparison_median_usd, 5.5);
  assert.equal(result.summary.controlled.weighted_diff_usd, -5.5);
  assert.equal(result.summary.controlled.weighted_ratio, 0.5);
  assert.equal(result.summary.controlled.overlap_weighted_diff_usd, -5.5);
  assert.equal(result.summary.controlled.overlap_weighted_ratio, 0.5);
  assert.equal(result.summary.coverage.comparable_share_of_pair_prs, 1);
});

test('compareAgentOutcomes separates mixed-agent, unknown-size, too-small, and single-agent-only cells', () => {
  const records: OutcomePullRequestRecord[] = [
    { project: 'alpha', size_bucket: '<200', usd: 4, tokens: 2000, agents: ['claude'] },
    { project: 'alpha', size_bucket: '<200', usd: 6, tokens: 3000, agents: ['claude'] },
    { project: 'alpha', size_bucket: '<200', usd: 3, tokens: 1500, agents: ['codex'] },
    { project: 'alpha', size_bucket: '<200', usd: 5, tokens: 2500, agents: ['codex'] },
    { project: 'alpha', size_bucket: '200-499', usd: 8, tokens: 4000, agents: ['claude'] },
    { project: 'alpha', size_bucket: '200-499', usd: 9, tokens: 4500, agents: ['claude'] },
    { project: 'alpha', size_bucket: '200-499', usd: 7, tokens: 3500, agents: ['codex'] },
    { project: 'beta', size_bucket: '500-999', usd: 12, tokens: 6000, agents: ['claude'] },
    { project: 'gamma', size_bucket: null, usd: 5, tokens: 2500, agents: ['claude'] },
    { project: 'alpha', size_bucket: '<200', usd: 15, tokens: 7500, agents: ['codex', 'claude'] },
    { project: 'delta', size_bucket: '<200', usd: 1.5, tokens: 750, agents: ['antigravity'] },
  ];

  const result = compareAgentOutcomes(records, { baseline: 'claude', comparison: 'codex', minCellPrs: 2 });

  assert.equal(result.total_attributed_merged_prs, 11);
  assert.equal(result.single_agent_prs, 10);
  assert.equal(result.mixed_agent.prs, 1);
  assert.equal(result.mixed_agent.median_usd, 15);
  assert.deepEqual(result.mixed_agent.by_agent_set, [{ agents: ['claude', 'codex'], prs: 1, median_usd: 15 }]);
  assert.equal(result.unknown_size.prs, 1);
  assert.deepEqual(result.unknown_size.by_agent, { claude: { prs: 1, median_usd: 5 } });

  assert.equal(result.comparable_cells.length, 1);
  assert.equal(result.comparable_cells[0].project, 'alpha');
  assert.equal(result.comparable_cells[0].size_bucket, '<200');
  assert.equal(result.comparable_cells[0].baseline.median_usd, 5);
  assert.equal(result.comparable_cells[0].comparison.median_usd, 4);
  assert.equal(result.comparable_cells[0].median_diff_usd, -1);

  assert.equal(result.insufficient_cells.length, 1);
  assert.equal(result.insufficient_cells[0].project, 'alpha');
  assert.equal(result.insufficient_cells[0].size_bucket, '200-499');
  assert.equal(result.insufficient_cells[0].reason, 'below_min_cell_prs');

  assert.equal(result.single_agent_cells.length, 1);
  assert.equal(result.single_agent_cells[0].project, 'beta');
  assert.equal(result.single_agent_cells[0].present_agent, 'claude');

  assert.deepEqual(result.agents.map(entry => entry.agent), ['claude', 'codex', 'antigravity']);
  assert.equal(result.summary.coverage.comparable_share_of_baseline_prs, 0.3333);
  assert.equal(result.summary.coverage.comparable_share_of_comparison_prs, 0.6667);
});

test('compareAgentOutcomes reports insufficient_overlap when no cell meets minCellPrs', () => {
  const records: OutcomePullRequestRecord[] = [
    { project: 'alpha', size_bucket: '<200', usd: 4, tokens: 2000, agents: ['claude'] },
    { project: 'alpha', size_bucket: '<200', usd: 3, tokens: 1500, agents: ['codex'] },
    { project: 'beta', size_bucket: '200-499', usd: 8, tokens: 4000, agents: ['claude'] },
  ];

  const result = compareAgentOutcomes(records, { baseline: 'claude', comparison: 'codex', minCellPrs: 3 });
  assert.equal(result.summary.status, 'insufficient_overlap');
  assert.equal(result.summary.comparable_cells, 0);
  assert.equal(result.summary.controlled.weighted_diff_usd, null);
  assert.equal(result.insufficient_cells.length, 1);
  assert.equal(result.single_agent_cells.length, 1);
});

test('getOutcomeComparison reads an explicit read-only handle and classifies single-agent, mixed-agent, and unknown-size PRs', async () => {
  initSchema();
  const db = getDb();
  assert.equal(db.name, process.env.AGENTMONITOR_DB_PATH);

  const at = (day: number, hour: number, minute = 0, second = 0) => new Date(Date.UTC(2026, 5, day, hour, minute, second)).toISOString();
  const alpha = path.join(tempDir, 'alpha');
  const beta = path.join(tempDir, 'beta');
  const repo = db.prepare('INSERT INTO git_repos (root, last_scanned_at, github_repo) VALUES (?, ?, ?)');
  repo.run(alpha, at(20, 0), 'owner/alpha');
  repo.run(beta, at(20, 0), 'owner/beta');

  const commitRow = db.prepare(`INSERT INTO git_commits (repo_root, sha, authored_at, committed_at, author_name, author_email, subject, landing)
    VALUES (?, ?, ?, ?, 'Dev', 'dev@example.com', ?, 'merged')`);
  const session = db.prepare(`INSERT INTO browsing_sessions (id, agent, integration_mode, cwd, title, started_at, ended_at, message_count, user_message_count)
    VALUES (?, ?, ?, ?, 'work', ?, ?, 10, 1)`);
  let ordinal = 0;
  const message = db.prepare("INSERT INTO messages (session_id, ordinal, role, content, timestamp) VALUES (?, ?, 'assistant', '[]', ?)");
  const call = db.prepare('INSERT INTO tool_calls (message_id, session_id, tool_name, tool_use_id, input_json) VALUES (?, ?, ?, ?, ?)');
  const resultItem = db.prepare("INSERT INTO session_items (session_id, ordinal, source_item_id, kind, status, payload_json) VALUES (?, 0, ?, 'tool_result', 'success', ?)");
  const usage = db.prepare(`INSERT INTO events (session_id, agent_type, event_type, model, project, tokens_in, tokens_out, cost_usd, client_timestamp, source)
    VALUES (?, ?, 'llm_response', 'claude-opus-5-5', ?, ?, ?, ?, ?, 'import')`);
  const pr = db.prepare(`INSERT INTO github_pull_requests (repo, number, state, merged_at, created_at, checked_at, additions, deletions, changed_files, commit_count, author_is_bot, details_at)
    VALUES (?, ?, 'MERGED', ?, ?, ?, ?, ?, 1, 1, 0, ?)`);
  const member = db.prepare('INSERT INTO github_pull_request_commits (repo, number, sha, source) VALUES (?, ?, ?, ?)');

  const addClaudePr = (num: number, repoDir: string, ghRepo: string, project: string, usd: number, lines: number | null, day: number, hour: number) => {
    const sid = `c-${num}`;
    const sha = `aaaa00000${num}`;
    session.run(sid, 'claude', 'claude-jsonl', repoDir, at(day, hour), at(day, hour + 1));
    usage.run(sid, 'claude_code', project, usd * 1000, 0, usd, at(day, hour, 5));
    const msgId = Number(message.run(sid, ordinal++, at(day, hour, 10)).lastInsertRowid);
    call.run(msgId, sid, 'Bash', `toolu_${sha}`, JSON.stringify({ command: `git commit -m "feat: ${num}"` }));
    const made = at(day, hour, 10, 20);
    commitRow.run(repoDir, sha, made, made, `feat: ${num}`);
    pr.run(ghRepo, num, at(day, hour + 1), at(day, hour, 15), at(20, 0), lines, lines === null ? null : 0, at(20, 0));
    member.run(ghRepo, num, sha, 'github');
  };

  const addCodexPr = (num: number, repoDir: string, ghRepo: string, project: string, usd: number, lines: number | null, day: number, hour: number) => {
    const sid = `01990000-0000-7000-8000-00000000000${num}`;
    const sha = `cccc00000${num}`;
    session.run(sid, 'codex', 'codex-jsonl', repoDir, at(day, hour), at(day, hour + 1));
    usage.run(sid, 'codex', project, usd * 1000, 0, usd, at(day, hour, 5));
    const msgId = Number(message.run(sid, ordinal++, at(day, hour, 10)).lastInsertRowid);
    call.run(msgId, sid, 'exec_command', `call_${sha}`, JSON.stringify({ cmd: 'git commit -F msg.txt' }));
    resultItem.run(sid, `call_${sha}:result`, JSON.stringify({ output: `[feat/${num} ${sha}] feat: ${num}` }));
    const made = at(day, hour, 10, 20);
    commitRow.run(repoDir, sha, made, made, `feat: ${num}`);
    pr.run(ghRepo, num, at(day, hour + 1), at(day, hour, 15), at(20, 0), lines, lines === null ? null : 0, at(20, 0));
    member.run(ghRepo, num, sha, 'github');
  };

  addClaudePr(1, alpha, 'owner/alpha', 'alpha', 6, 100, 10, 8);
  addClaudePr(2, alpha, 'owner/alpha', 'alpha', 8, 120, 10, 10);
  addCodexPr(3, alpha, 'owner/alpha', 'alpha', 3, 90, 10, 12);
  addCodexPr(4, alpha, 'owner/alpha', 'alpha', 5, 110, 10, 14);
  addClaudePr(5, beta, 'owner/beta', 'beta', 4, null, 11, 8);

  session.run('c-mix', 'claude', 'claude-jsonl', alpha, at(11, 10), at(11, 12));
  usage.run('c-mix', 'claude_code', 'alpha', 5000, 0, 5, at(11, 10, 5));
  const mixMsg1 = Number(message.run('c-mix', ordinal++, at(11, 10, 10)).lastInsertRowid);
  call.run(mixMsg1, 'c-mix', 'Bash', 'toolu_mix1', JSON.stringify({ command: 'git commit -m "feat: part1"' }));
  commitRow.run(alpha, 'dddd000001', at(11, 10, 10, 20), at(11, 10, 10, 20), 'feat: part1');

  const mixCodexId = '01990000-0000-7000-8000-000000000099';
  session.run(mixCodexId, 'codex', 'codex-jsonl', alpha, at(11, 11), at(11, 12));
  const mixMsg2 = Number(message.run(mixCodexId, ordinal++, at(11, 11, 10)).lastInsertRowid);
  call.run(mixMsg2, mixCodexId, 'exec_command', 'call_mix2', JSON.stringify({ cmd: 'git commit -F msg.txt' }));
  resultItem.run(mixCodexId, 'call_mix2:result', JSON.stringify({ output: '[feat/mix dddd000002] feat: part2' }));
  commitRow.run(alpha, 'dddd000002', at(11, 11, 10, 20), at(11, 11, 10, 20), 'feat: part2');

  pr.run('owner/alpha', 6, at(11, 13), at(11, 10, 15), at(20, 0), 100, 0, at(20, 0));
  member.run('owner/alpha', 6, 'dddd000001', 'github');
  member.run('owner/alpha', 6, 'dddd000002', 'github');

  const copyPath = path.join(tempDir, 'copy.db');
  await db.backup(copyPath);
  const reader = openReadOnlyDb(copyPath);
  try {
    assert.equal(fs.realpathSync(db.name), fs.realpathSync(process.env.AGENTMONITOR_DB_PATH!));
    db.exec('DELETE FROM github_pull_requests; DELETE FROM events;');

    const comparison = queries.getOutcomeComparison(
      { date_from: '2026-06-10', date_to: '2026-06-11', minCellPrs: 2 },
      reader,
    );
    assert.equal(comparison.total_attributed_merged_prs, 6);
    assert.equal(comparison.single_agent_prs, 5);
    assert.equal(comparison.mixed_agent.prs, 1);
    assert.equal(comparison.mixed_agent.median_usd, 5);
    assert.equal(comparison.unknown_size.prs, 1);
    assert.equal(comparison.summary.status, 'comparable');
    assert.equal(comparison.comparable_cells.length, 1);
    assert.equal(comparison.comparable_cells[0].project, 'alpha');
    assert.equal(comparison.comparable_cells[0].size_bucket, '<200');
    assert.equal(comparison.comparable_cells[0].baseline.median_usd, 7);
    assert.equal(comparison.comparable_cells[0].comparison.median_usd, 4);
    assert.equal(comparison.summary.controlled.weighted_diff_usd, -3);
    assert.equal(comparison.coverage.github_merged, 6);
    assert.equal(comparison.coverage.github_linked, 6);
    assert.equal(comparison.coverage.observable_share, 1);

    const range = { date_from: '2026-06-10', date_to: '2026-06-11' };
    const githubCoverage = (coverage: { github_merged: number | null; github_linked: number | null }) =>
      ({ github_merged: coverage.github_merged, github_linked: coverage.github_linked });
    assert.deepEqual(
      githubCoverage(comparison.coverage),
      githubCoverage(queries.getAnalyticsOutcomes(range, reader).coverage),
      'with lookups on, both surfaces report the same GitHub coverage',
    );

    const lookups = config.git.githubLookups;
    config.git.githubLookups = false;
    try {
      const offComparison = queries.getOutcomeComparison({ ...range, minCellPrs: 2 }, reader);
      const offOutcomes = queries.getAnalyticsOutcomes(range, reader);
      assert.deepEqual(githubCoverage(offOutcomes.coverage), { github_merged: null, github_linked: null });
      assert.deepEqual(
        githubCoverage(offComparison.coverage),
        githubCoverage(offOutcomes.coverage),
        'with lookups off, rows left from earlier lookups are not reported as GitHub coverage',
      );
    } finally {
      config.git.githubLookups = lookups;
    }
  } finally {
    reader.close();
  }
});
