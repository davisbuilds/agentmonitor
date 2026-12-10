import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-claude-child-decoder-'));
process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'unused.db');

const { parseClaudeCodeFile } = await import('../src/import/claude-code.js');
const { parseSessionChunk, parseSessionMessages } = await import('../src/parser/claude-code.js');

after(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('watcher and importer agree on explicit line.agentId and whitespace fallback across chunks', () => {
  const filePath = path.join(tempDir, 'agent-filehandle.jsonl');
  const firstLine = JSON.stringify({
    type: 'assistant',
    timestamp: '2026-11-01T10:00:00.000Z',
    sessionId: 'parent-session-1',
    agentId: 'explicit-handle',
    uuid: 'u-child-1',
    message: {
      id: 'msg-child-1',
      role: 'assistant',
      model: 'claude-sonnet-4-5-20250929',
      content: [{ type: 'text', text: 'first turn' }],
      usage: { input_tokens: 100, output_tokens: 20 },
    },
  });
  const secondLine = JSON.stringify({
    type: 'assistant',
    timestamp: '2026-11-01T10:01:00.000Z',
    sessionId: 'parent-session-1',
    agentId: '   ',
    uuid: 'u-child-2',
    message: {
      id: 'msg-child-2',
      role: 'assistant',
      model: 'claude-sonnet-4-5-20250929',
      content: [{ type: 'text', text: 'second turn' }],
      usage: { input_tokens: 120, output_tokens: 25 },
    },
  });
  const content = `${firstLine}\n${secondLine}\n`;
  fs.writeFileSync(filePath, content);

  const imported = parseClaudeCodeFile(filePath, { content });
  assert.equal(imported.length, 2);
  assert.equal((imported[0].metadata as Record<string, unknown>)['agent_id'], 'explicit-handle');
  assert.equal((imported[0].metadata as Record<string, unknown>)['agent_transcript'], 'agent-filehandle');
  assert.equal((imported[1].metadata as Record<string, unknown>)['agent_id'], 'filehandle');

  const watched = parseSessionMessages(content, 'agent-filehandle', filePath);
  assert.equal(watched.metadata.relationship_type, 'subagent');
  assert.equal(watched.metadata.parent_session_id, 'parent-session-1');
  assert.equal(watched.metadata.agent_handle, 'explicit-handle');

  const chunk1 = parseSessionChunk(`${firstLine}\n`, 'agent-filehandle', filePath);
  const chunk2 = parseSessionChunk(`${secondLine}\n`, 'agent-filehandle', filePath, chunk1.state);
  assert.equal(chunk2.parsed.metadata.agent_handle, 'explicit-handle');
});

test('bare agent- prefix without a handle is not classified as a child agent by either pipeline', () => {
  const filePath = path.join(tempDir, 'agent-.jsonl');
  const content = `${JSON.stringify({
    type: 'assistant',
    timestamp: '2026-11-01T10:00:00.000Z',
    sessionId: 'parent-session-2',
    uuid: 'u-bare-1',
    message: {
      id: 'msg-bare-1',
      role: 'assistant',
      model: 'claude-sonnet-4-5-20250929',
      content: [{ type: 'text', text: 'hello' }],
      usage: { input_tokens: 100, output_tokens: 20 },
    },
  })}\n`;
  fs.writeFileSync(filePath, content);

  const imported = parseClaudeCodeFile(filePath, { content });
  assert.equal(imported.length, 1);
  assert.equal((imported[0].metadata as Record<string, unknown>)['agent_id'], undefined);
  assert.equal((imported[0].metadata as Record<string, unknown>)['agent_transcript'], undefined);

  const watched = parseSessionMessages(content, 'agent-', filePath);
  assert.equal(watched.metadata.relationship_type, null);
  assert.equal(watched.metadata.parent_session_id, null);
  assert.equal(watched.metadata.agent_handle, null);
});
