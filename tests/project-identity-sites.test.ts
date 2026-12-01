import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, mock } from 'node:test';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-project-sites-')));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const repo = path.join(root, 'Dev', 'app');
fs.mkdirSync(path.join(repo, '.git', 'worktrees', 'app-task'), { recursive: true });
fs.writeFileSync(path.join(repo, '.git', 'worktrees', 'app-task', 'commondir'), '../..\n');
const cwd = path.join(root, 'Dev', '.worktrees', 'app-task');
fs.mkdirSync(cwd, { recursive: true });
fs.writeFileSync(path.join(cwd, '.git'), `gitdir: ${path.join(repo, '.git', 'worktrees', 'app-task')}\n`);

process.env.AGENTMONITOR_DB_PATH = path.join(root, 'unused.db');
const { parseSessionMessages } = await import('../src/parser/claude-code.js');
const { parseCodexSessionMessages } = await import('../src/parser/codex-sessions.js');
const { parseClaudeCodeFile } = await import('../src/import/claude-code.js');
const { parseCodexFile } = await import('../src/import/codex.js');
const { normalizeIngestEvent } = await import('../src/contracts/event-contract.js');

const claudeLines = [
  { type: 'user', uuid: 'u1', sessionId: 'c-1', cwd, timestamp: '2026-10-05T10:00:00Z', message: { role: 'user', content: 'hi' } },
  { type: 'assistant', uuid: 'a1', sessionId: 'c-1', cwd, timestamp: '2026-10-05T10:00:01Z', message: {
    role: 'assistant', model: 'claude-opus-4-8', content: [{ type: 'text', text: 'hello' }],
    usage: { input_tokens: 10, output_tokens: 5 }, id: 'msg_1',
  } },
];
const claudeFile = path.join(root, '-encoded-elsewhere', 'c-1.jsonl');
fs.mkdirSync(path.dirname(claudeFile), { recursive: true });
fs.writeFileSync(claudeFile, claudeLines.map(line => JSON.stringify(line)).join('\n'));

const codexLines = [
  { type: 'session_meta', timestamp: '2026-10-05T10:00:00Z', payload: { id: '01a0a5aa-cc7f-7b91-a14c-ffda7ce66b47', cwd, source: 'cli', timestamp: '2026-10-05T10:00:00Z' } },
  { type: 'response_item', timestamp: '2026-10-05T10:00:01Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] } },
  { type: 'event_msg', timestamp: '2026-10-05T10:00:02Z', payload: { type: 'token_count', info: {
    total_token_usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5, total_tokens: 15 },
    last_token_usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5, total_tokens: 15 },
  } } },
];
const codexFile = path.join(root, 'rollout-2026-10-05T10-00-00-01a0a5aa-cc7f-7b91-a14c-ffda7ce66b47.jsonl');
fs.writeFileSync(codexFile, codexLines.map(line => JSON.stringify(line)).join('\n'));

test('the Claude session browser names the project from the transcript cwd', () => {
  const parsed = parseSessionMessages(fs.readFileSync(claudeFile, 'utf8'), 'c-1', claudeFile);
  assert.equal(parsed.metadata.project, 'app');
});

test('the Codex session browser names the repository', () => {
  assert.equal(parseCodexSessionMessages(fs.readFileSync(codexFile, 'utf8'), 'codex-1', codexFile).metadata.project, 'app');
});

test('imported Claude and Codex events name the repository', () => {
  const claude = parseClaudeCodeFile(claudeFile);
  assert.ok(claude.length > 0);
  assert.deepEqual([...new Set(claude.map(event => event.project))], ['app']);
  const codex = parseCodexFile(codexFile);
  assert.ok(codex.length > 0);
  assert.deepEqual([...new Set(codex.map(event => event.project))], ['app']);
});

test('normalizeIngestEvent derives project purely from strings without touching the filesystem', (t) => {
  const statSpy = t.mock.method(fs, 'statSync', () => {
    throw new Error('normalizeIngestEvent must not call fs.statSync');
  });
  const readSpy = t.mock.method(fs, 'readFileSync', () => {
    throw new Error('normalizeIngestEvent must not call fs.readFileSync');
  });
  const readdirSpy = t.mock.method(fs, 'readdirSync', () => {
    throw new Error('normalizeIngestEvent must not call fs.readdirSync');
  });

  const linkedWorktree = normalizeIngestEvent({
    session_id: 's',
    agent_type: 'claude_code',
    event_type: 'tool_use',
    project: 'app',
    cwd: '/workspace/Dev/.worktrees/app-task',
  });
  assert.ok(linkedWorktree.ok);
  assert.equal(linkedWorktree.event.project, 'app', 'preserves locally canonicalized project from hook');
  assert.ok(!('cwd' in linkedWorktree.event), 'the cwd is not stored');

  const externalAgentWorktree = normalizeIngestEvent({
    session_id: 's',
    agent_type: 'codex',
    event_type: 'tool_use',
    project: 'canonical-repo',
    cwd: '/home/user/.codex/worktrees/run/canonical-repo',
  });
  assert.ok(externalAgentWorktree.ok);
  assert.equal(
    externalAgentWorktree.event.project,
    'canonical-repo',
    'preserves producer-resolved project for external agent worktrees under home dir',
  );

  const agentWorktree = normalizeIngestEvent({
    session_id: 's',
    agent_type: 'claude_code',
    event_type: 'tool_use',
    cwd: '/workspace/Dev/app/.claude/worktrees/agent-1',
  });
  assert.ok(agentWorktree.ok);
  assert.equal(agentWorktree.event.project, 'app', 'folds .claude/worktrees purely by string when project is omitted');

  const codexWorktree = normalizeIngestEvent({
    session_id: 's',
    agent_type: 'codex',
    event_type: 'tool_use',
    cwd: '/workspace/Dev/app/.codex/worktrees/run-2/subdir',
  });
  assert.ok(codexWorktree.ok);
  assert.equal(codexWorktree.event.project, 'app', 'folds .codex/worktrees purely by string when project is omitted');

  const cwdOnly = normalizeIngestEvent({
    session_id: 's',
    agent_type: 'claude_code',
    event_type: 'tool_use',
    cwd: '/workspace/Dev/plain-app/',
  });
  assert.ok(cwdOnly.ok);
  assert.equal(cwdOnly.event.project, 'plain-app', 'derives basename when only cwd is supplied');

  const without = normalizeIngestEvent({
    session_id: 's',
    agent_type: 'claude_code',
    event_type: 'tool_use',
    project: 'app-task',
  });
  assert.ok(without.ok);
  assert.equal(without.event.project, 'app-task', 'without a cwd the given project stands');

  const scratch = normalizeIngestEvent({
    session_id: 's',
    agent_type: 'claude_code',
    event_type: 'tool_use',
    project: 'ephemeral-run',
    cwd: '/tmp/ephemeral-run',
  });
  assert.ok(scratch.ok);
  assert.equal(scratch.event.project, undefined, 'suppresses scratch cwd even when project was sent');

  assert.equal(statSpy.mock.callCount(), 0);
  assert.equal(readSpy.mock.callCount(), 0);
  assert.equal(readdirSpy.mock.callCount(), 0);
  mock.restoreAll();
});

test('every site names no project for scratch work', () => {
  const scratch = '/tmp/agentmonitor-sites-scratch-run.g35Rbg';
  const lines = claudeLines.map(line => ({ ...line, sessionId: 'c-2', cwd: scratch }));
  const file = path.join(root, '-tmp-agentmonitor-sites-scratch-run-g35Rbg', 'c-2.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.map(line => JSON.stringify(line)).join('\n'));
  assert.equal(parseSessionMessages(fs.readFileSync(file, 'utf8'), 'c-2', file).metadata.project, null);
  assert.deepEqual([...new Set(parseClaudeCodeFile(file).map(event => event.project ?? null))], [null]);

  const codex = codexLines.map(line => line.type === 'session_meta'
    ? { ...line, payload: { ...line.payload, id: '01a0a5aa-cc7f-7b91-a14c-ffda7ce66b48', cwd: scratch } }
    : line);
  const rollout = path.join(root, 'rollout-2026-10-05T10-00-00-01a0a5aa-cc7f-7b91-a14c-ffda7ce66b48.jsonl');
  fs.writeFileSync(rollout, codex.map(line => JSON.stringify(line)).join('\n'));
  assert.equal(parseCodexSessionMessages(fs.readFileSync(rollout, 'utf8'), 'codex-2', rollout).metadata.project, null);
  assert.deepEqual([...new Set(parseCodexFile(rollout).map(event => event.project ?? null))], [null]);

  const ingested = normalizeIngestEvent({
    session_id: 's', agent_type: 'claude_code', event_type: 'tool_use', project: 'agentmonitor-sites-scratch-run.g35Rbg', cwd: scratch,
  });
  assert.ok(ingested.ok);
  assert.equal(ingested.event.project ?? null, null);
});
