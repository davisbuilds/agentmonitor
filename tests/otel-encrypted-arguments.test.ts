import assert from 'node:assert/strict';
import test from 'node:test';
import { parseOtelLogs } from '../src/otel/parser.js';

const ciphertext = `gAAAAAB${'x'.repeat(120)}==`;
const marker = { encrypted: true, bytes: ciphertext.length };

function codexLog(eventName: string, attributes: Record<string, string>, body?: unknown) {
  return parseOtelLogs({
    resourceLogs: [{
      resource: { attributes: [
        { key: 'service.name', value: { stringValue: 'codex_cli_rs' } },
        { key: 'conversation.id', value: { stringValue: '019d0000-0000-7000-8000-000000000201' } },
      ] },
      scopeLogs: [{ logRecords: [{
        timeUnixNano: String(Date.parse('2026-12-01T10:00:00Z') * 1_000_000),
        ...(body === undefined ? {} : { body: { stringValue: JSON.stringify(body) } }),
        attributes: [
          { key: 'event.name', value: { stringValue: eventName } },
          ...Object.entries(attributes).map(([key, value]) => ({ key, value: { stringValue: value } })),
        ],
      }] }],
    }],
  })[0];
}

for (const eventName of ['codex.tool_result', 'codex.tool_decision']) {
  test(`${eventName} for send_message stores a marker in place of the encrypted message`, () => {
    const event = codexLog(eventName, {
      tool_name: 'send_message', call_id: 'call-send',
      arguments: JSON.stringify({ target: '/root/review', message: ciphertext }),
    });
    const metadata = event.metadata as Record<string, unknown>;
    assert.deepEqual(metadata.arguments, { target: '/root/review', message: marker });
    assert.equal(JSON.stringify(metadata).includes('gAAAAA'), false);
  });
}

test('a Codex prompt that quotes an encrypted call keeps a marker in the quote', () => {
  const event = codexLog('codex.user_prompt', {
    prompt: `Review this: tool send_message call: {"target":"/root","message":"${ciphertext}"}`,
  });
  assert.equal(
    (event.metadata as Record<string, unknown>).message,
    `Review this: tool send_message call: {"target":"/root","message":"[encrypted, ${ciphertext.length} bytes]"}`,
  );
});

test('a Codex response that quotes an encrypted call keeps no ciphertext in its text or its content blocks', () => {
  const quote = `The call sent {"message":"${ciphertext}"}.`;
  const event = codexLog('codex.response', {}, {
    type: 'response_item',
    payload: { type: 'message_from_assistant', content: [{ type: 'output_text', text: quote }] },
  });
  const stored = JSON.stringify(event.metadata);
  assert.equal(stored.includes('gAAAAA'), false);
  assert.ok(stored.includes(`[encrypted, ${ciphertext.length} bytes]`));
});

test('a token-like run inside a longer base64 string is left alone', () => {
  const blob = `iVBORw0KGgo${ciphertext.replace(/=+$/, '')}AAAA`;
  const event = codexLog('codex.tool_result', { tool_name: 'exec', arguments: JSON.stringify({ cmd: `echo ${blob}` }) });
  assert.deepEqual((event.metadata as Record<string, unknown>).arguments, { cmd: `echo ${blob}` });
});
