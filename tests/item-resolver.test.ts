import assert from 'node:assert/strict';
import test from 'node:test';
import { RESOLVER_V1, itemBlocksV1, resolvePayloadV1 } from '../src/live/item-resolver-v1.js';
import { applyLivePrivacyPolicy, normalizeClaudeBlock, type ClaudeLiveBlock } from '../src/live/normalize.js';
import { stripInlineImages } from '../src/util/inline-images.js';

const PNG = Buffer.from('a tiny stand-in for image bytes').toString('base64');

const message = (blocks: unknown[]) => JSON.stringify(blocks);

test('resolver v1 pins the payload bytes of every transcript block kind', () => {
  const content = message([
    { type: 'text', text: 'hello "there"' },
    { type: 'thinking', thinking: 'from the thinking field' },
    { type: 'thinking', text: 'from the text field', thinking: 'ignored' },
    { type: 'thinking', thinking: '   ' },
    { type: 'tool_use', id: 'call-1', name: 'Bash', input: { command: 'ls -la' } },
    { type: 'tool_use', id: 'call-2' },
    { type: 'tool_result', tool_use_id: 'call-1', content: 'ok', is_error: false },
    { type: 'tool_result', tool_use_id: 'call-2', content: 'boom', is_error: true },
    { type: 'tool_result', tool_use_id: 'call-3', content: 'done', output_bytes: 4, outcome: 'unrecorded' },
    { type: 'tool_result', tool_use_id: 'call-4', outcome: 'unrecorded' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } },
    { type: 'text', text: 'hello "there"' },
  ]);
  assert.equal(RESOLVER_V1, 1);
  assert.deepEqual(itemBlocksV1(content), [
    { block_index: 0, payload: '{"text":"hello \\"there\\""}' },
    { block_index: 1, payload: '{"text":"from the thinking field"}' },
    { block_index: 2, payload: '{"text":"from the text field"}' },
    { block_index: 4, payload: '{"tool_name":"Bash","input":{"command":"ls -la"}}' },
    { block_index: 5, payload: '{"tool_name":"unknown","input":null}' },
    { block_index: 6, payload: '{"content":"ok","is_error":false}' },
    { block_index: 7, payload: '{"content":"boom","is_error":true}' },
    { block_index: 8, payload: '{"content":"done","output_bytes":4,"outcome":"unrecorded"}' },
    { block_index: 9, payload: '{"content":"","outcome":"unrecorded"}' },
    { block_index: 11, payload: '{"text":"hello \\"there\\""}' },
  ], 'dropped blocks keep their index gap; identical blocks resolve to their own index');
  assert.equal(resolvePayloadV1(content, 11), '{"text":"hello \\"there\\""}');
  assert.equal(resolvePayloadV1(content, 3), null, 'a block that yields no item resolves to nothing');
  assert.equal(resolvePayloadV1(content, 10), null);
  assert.equal(resolvePayloadV1(content, 99), null);
});

test('resolver v1 strips inline images the way the projector does', () => {
  const content = message([
    { type: 'tool_result', tool_use_id: 'img', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }] },
    { type: 'text', text: `see data:image/png;base64,${PNG} here` },
  ]);
  const [result, text] = itemBlocksV1(content);
  assert.doesNotMatch(result.payload, new RegExp(PNG.slice(0, 16)));
  assert.match(result.payload, /omitted-image;sha256=[0-9a-f]{64};bytes=\d+/);
  assert.match(text.payload, /data:image\/png;omitted-image;sha256=/);
});

test('content that is not a block array resolves as one text block, and malformed arrays resolve to nothing', () => {
  assert.deepEqual(itemBlocksV1('plain text, not JSON'), [{ block_index: 0, payload: '{"text":"plain text, not JSON"}' }]);
  assert.deepEqual(itemBlocksV1('{"type":"text"}'), []);
  assert.deepEqual(itemBlocksV1('[null, 7, {"type":"text","text":"kept"}]'), [{ block_index: 2, payload: '{"text":"kept"}' }]);
});

test('resolver v1 matches today\'s adapter pipeline byte for byte (transcription check, replaced by resolver v2 when adapters change)', () => {
  const blocks: ClaudeLiveBlock[] = [
    { type: 'text', text: 'plain' },
    { type: 'text' },
    { type: 'thinking', thinking: 'reasoning' },
    { type: 'thinking', text: 'reasoning text' },
    { type: 'tool_use', id: 'a', name: 'Read', input: { file_path: '/tmp/x', nested: [1, { deep: true }] } },
    { type: 'tool_use', id: 'b', name: 'Edit' },
    { type: 'tool_result', tool_use_id: 'a', content: 'file body', is_error: false },
    { type: 'tool_result', tool_use_id: 'b', content: 'denied', is_error: true },
    { type: 'tool_result', tool_use_id: 'c', content: 'x', output_bytes: 1, outcome: 'unrecorded' },
    { type: 'tool_result', tool_use_id: 'd', content: JSON.stringify([{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: PNG } }]) },
    { type: 'text', text: `inline data:image/gif;base64,${PNG}` },
  ];
  const capture = { capturePrompts: true, captureReasoning: true, captureToolArguments: true, diffPayloadMaxBytes: 0 };
  const content = JSON.stringify(blocks);
  for (const role of ['user', 'assistant'] as const) {
    const expected = blocks.flatMap((block, index) => {
      const item = normalizeClaudeBlock(role, block);
      if (!item) return [];
      return [{ block_index: index, payload: stripInlineImages(JSON.stringify(applyLivePrivacyPolicy(item, capture).payload)) }];
    });
    assert.ok(expected.length >= 10, 'the comparison covers the block kinds');
    assert.deepEqual(itemBlocksV1(content), expected, role);
  }
});
