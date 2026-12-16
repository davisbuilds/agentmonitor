import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCodexSessionChunk, parseCodexSessionMessages } from '../src/parser/codex-sessions.js';

const jsonl = [
  JSON.stringify({
    type: 'session_meta',
    timestamp: '2026-07-07T10:00:00.000Z',
    payload: { id: 's1', cwd: '/tmp/proj', timestamp: '2026-07-07T10:00:00.000Z' },
  }),
  JSON.stringify({
    type: 'event_msg',
    timestamp: '2026-07-07T10:00:01.000Z',
    payload: {
      type: 'token_count',
      info: {
        last_token_usage: { input_tokens: 1_000, cached_input_tokens: 500, output_tokens: 20, total_tokens: 1_020 },
        total_token_usage: { input_tokens: 5_000, total_tokens: 5_100 },
        model_context_window: 258_400,
      },
    },
  }),
  JSON.stringify({
    type: 'event_msg',
    timestamp: '2026-07-07T10:00:02.000Z',
    payload: {
      type: 'token_count',
      info: {
        last_token_usage: { input_tokens: 64_000, cached_input_tokens: 60_000, output_tokens: 300, total_tokens: 64_300 },
        total_token_usage: { input_tokens: 200_000, total_tokens: 260_000 },
        model_context_window: 258_400,
      },
    },
  }),
].join('\n');

test('parseCodexSessionMessages: reports last request occupancy + reported window', () => {
  const parsed = parseCodexSessionMessages(jsonl, 's1');
  assert.equal(parsed.metadata.context_used_tokens, 64_000);
  assert.equal(parsed.metadata.context_window_reported, 258_400);
});

test('parseCodexSessionMessages: no token_count yields undefined occupancy', () => {
  const noTokens = JSON.stringify({
    type: 'session_meta',
    timestamp: '2026-07-07T10:00:00.000Z',
    payload: { id: 's2', cwd: '/tmp/p', timestamp: '2026-07-07T10:00:00.000Z' },
  });
  const parsed = parseCodexSessionMessages(noTokens, 's2');
  assert.equal(parsed.metadata.context_used_tokens, undefined);
  assert.equal(parsed.metadata.context_window_reported, undefined);
});

test('parseCodexSessionMessages: captures latest observed model across turn_context, llm_response, and chunk continuations', () => {
  const chunk1 = [
    JSON.stringify({
      type: 'session_meta',
      timestamp: '2026-07-07T10:00:00.000Z',
      payload: { id: 's3', cwd: '/tmp/proj', timestamp: '2026-07-07T10:00:00.000Z' },
    }),
    JSON.stringify({
      type: 'turn_context',
      timestamp: '2026-07-07T10:00:01.000Z',
      payload: { cwd: '/tmp/proj', model: 'gpt-5.3' },
    }),
  ].join('\n');

  const first = parseCodexSessionChunk(chunk1, 's3');
  assert.equal(first.parsed.metadata.model, 'gpt-5.3');
  assert.equal(first.state.model, 'gpt-5.3');

  const chunk2 = JSON.stringify({
    type: 'event_msg',
    timestamp: '2026-07-07T10:00:02.000Z',
    payload: {
      type: 'token_count',
      info: {
        last_token_usage: { input_tokens: 40_000, output_tokens: 100 },
      },
    },
  });
  const second = parseCodexSessionChunk(chunk2, 's3', undefined, first.state);
  assert.equal(second.parsed.metadata.model, 'gpt-5.3', 'continued chunk retains prior model');

  const chunk3 = [
    JSON.stringify({
      type: 'turn_context',
      timestamp: '2026-07-07T10:00:03.000Z',
      payload: { cwd: '/tmp/proj', model: 'gpt-5.4' },
    }),
    JSON.stringify({
      type: 'response_item',
      timestamp: '2026-07-07T10:00:04.000Z',
      payload: { type: 'llm_response', model: 'o3' },
    }),
  ].join('\n');
  const third = parseCodexSessionChunk(chunk3, 's3', undefined, second.state);
  assert.equal(third.parsed.metadata.model, 'o3', 'latest model wins');
});
