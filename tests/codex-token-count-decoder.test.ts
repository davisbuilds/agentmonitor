import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-codex-token-count-'));
process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'agentmonitor.db');

const { parseCodexFile } = await import('../src/import/codex.js');
const { parseCodexSessionMessages } = await import('../src/parser/codex-sessions.js');

after(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function writeRollout(name: string, lines: unknown[]): { filePath: string; content: string } {
  const dir = path.join(tempDir, 'codex', 'sessions', '2026', '10', '01');
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `rollout-2026-10-01T10-00-00-${name}.jsonl`);
  const content = `${lines.map(line => JSON.stringify(line)).join('\n')}\n`;
  fs.writeFileSync(filePath, content);
  return { filePath, content };
}

test('Stage B #2: malformed non-numeric token_count envelopes are rejected consistently across importer and watcher parser', () => {
  const sessionId = '01d10000-0000-7000-8000-000000000001';
  const lines = [
    { type: 'session_meta', timestamp: '2026-10-01T10:00:00.000Z', payload: { id: sessionId, cwd: '/work', originator: 'codex_cli_rs' } },
    { type: 'turn_context', timestamp: '2026-10-01T10:00:01.000Z', payload: { model: 'gpt-5.2' } },
    {
      type: 'event_msg',
      timestamp: '2026-10-01T10:00:02.000Z',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: '1500', cached_input_tokens: '500', output_tokens: '100' },
          last_token_usage: { input_tokens: '1500', cached_input_tokens: '500', output_tokens: '100' },
          model_context_window: '200000',
        },
      },
    },
    {
      type: 'event_msg',
      timestamp: '2026-10-01T10:00:03.000Z',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: 2000, cached_input_tokens: 400, output_tokens: 50 },
          last_token_usage: { input_tokens: 500, cached_input_tokens: 100, output_tokens: 50 },
          model_context_window: 200_000,
        },
      },
    },
  ];
  const { filePath, content } = writeRollout(sessionId, lines);

  const parsed = parseCodexSessionMessages(content, sessionId);
  assert.equal(parsed.metadata.context_used_tokens, 500);
  assert.equal(parsed.metadata.context_window_reported, 200_000);

  const imported = parseCodexFile(filePath, { codexDir: path.join(tempDir, 'codex'), content });
  const llm = imported.filter(e => e.event_type === 'llm_response');
  assert.equal(llm.length, 1, 'non-numeric total_token_usage must not be billed as a valid counter');
  assert.equal(llm[0].tokens_in, 1600);
  assert.equal(llm[0].cache_read_tokens, 400);
  assert.equal(llm[0].tokens_out, 50);
});

test('Stage B #2: token_count keeps cumulative billing deltas (total_token_usage) distinct from single-turn occupancy (last_token_usage + model_context_window)', () => {
  const sessionId = '01d10000-0000-7000-8000-000000000002';
  const lines = [
    { type: 'session_meta', timestamp: '2026-10-01T10:00:00.000Z', payload: { id: sessionId, cwd: '/work', originator: 'codex_cli_rs' } },
    { type: 'turn_context', timestamp: '2026-10-01T10:00:01.000Z', payload: { model: 'gpt-5.2' } },
    {
      type: 'event_msg',
      timestamp: '2026-10-01T10:00:02.000Z',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: 10_000, cached_input_tokens: 6_000, output_tokens: 200 },
          last_token_usage: { input_tokens: 10_000, cached_input_tokens: 6_000, output_tokens: 200 },
          model_context_window: 200_000,
        },
      },
    },
    {
      type: 'event_msg',
      timestamp: '2026-10-01T10:00:03.000Z',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: 25_000, cached_input_tokens: 18_000, output_tokens: 500 },
          last_token_usage: { input_tokens: 15_000, cached_input_tokens: 12_000, output_tokens: 300 },
          model_context_window: 200_000,
        },
      },
    },
  ];
  const { filePath, content } = writeRollout(sessionId, lines);

  const parsed = parseCodexSessionMessages(content, sessionId);
  assert.equal(parsed.metadata.context_used_tokens, 15_000, 'occupancy must use last_token_usage.input_tokens, not cumulative total');
  assert.equal(parsed.metadata.context_window_reported, 200_000);

  const imported = parseCodexFile(filePath, { codexDir: path.join(tempDir, 'codex'), content });
  const llm = imported.filter(e => e.event_type === 'llm_response');
  assert.equal(llm.length, 2);
  assert.equal(llm[0].tokens_in, 4_000);
  assert.equal(llm[0].cache_read_tokens, 6_000);
  assert.equal(llm[0].tokens_out, 200);
  assert.equal(llm[1].tokens_in, 3_000);
  assert.equal(llm[1].cache_read_tokens, 12_000);
  assert.equal(llm[1].tokens_out, 300);
});

test('Stage B #2: mixed numeric/non-numeric cumulative usage object is rejected atomically without resetting baseline', () => {
  const sessionId = '01d10000-0000-7000-8000-000000000003';
  const lines = [
    { type: 'session_meta', timestamp: '2026-10-01T10:00:00.000Z', payload: { id: sessionId, cwd: '/work', originator: 'codex_cli_rs' } },
    { type: 'turn_context', timestamp: '2026-10-01T10:00:01.000Z', payload: { model: 'gpt-5.2' } },
    {
      type: 'event_msg',
      timestamp: '2026-10-01T10:00:02.000Z',
      payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 1000, output_tokens: 100 } } },
    },
    {
      type: 'event_msg',
      timestamp: '2026-10-01T10:00:03.000Z',
      payload: { type: 'token_count', info: { total_token_usage: { input_tokens: '1500', output_tokens: 150 } } },
    },
    {
      type: 'event_msg',
      timestamp: '2026-10-01T10:00:04.000Z',
      payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 2000, output_tokens: 200 } } },
    },
  ];
  const { filePath, content } = writeRollout(sessionId, lines);
  const imported = parseCodexFile(filePath, { codexDir: path.join(tempDir, 'codex'), content });
  const llm = imported.filter(e => e.event_type === 'llm_response');
  const totalIn = llm.reduce((sum, e) => sum + e.tokens_in + (e.cache_read_tokens ?? 0), 0);
  const totalOut = llm.reduce((sum, e) => sum + e.tokens_out, 0);
  assert.equal(totalIn, 2000, 'malformed mixed usage object must not reset cumulative input baseline to zero');
  assert.equal(totalOut, 200);
});
