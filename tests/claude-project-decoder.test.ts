import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-claude-project-decoder-'));
process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'unused.db');

const { parseClaudeCodeFile } = await import('../src/import/claude-code.js');
const { parseSessionMessages } = await import('../src/parser/claude-code.js');

after(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('importer fills cwd-less lines from firstCwd, preserves explicit per-line cwd, and keeps scratch cwd null', () => {
  const projDir = path.join(tempDir, 'projects', '-Users-dev-Dev-alpha-repo');
  fs.mkdirSync(projDir, { recursive: true });
  const filePath = path.join(projDir, 'proj-fallback.jsonl');
  const lines = [
    {
      type: 'progress',
      timestamp: '2026-11-01T10:00:00.000Z',
      sessionId: 'proj-fallback',
      uuid: 'u-p0',
    },
    {
      type: 'assistant',
      timestamp: '2026-11-01T10:00:01.000Z',
      sessionId: 'proj-fallback',
      uuid: 'u-p1',
      cwd: '/Users/dev/Dev/alpha-repo',
      message: {
        id: 'm-p1',
        role: 'assistant',
        model: 'claude-sonnet-4-5-20250929',
        content: [{ type: 'text', text: 'in alpha' }],
        usage: { input_tokens: 100, output_tokens: 20 },
      },
    },
    {
      type: 'assistant',
      timestamp: '2026-11-01T10:00:02.000Z',
      sessionId: 'proj-fallback',
      uuid: 'u-p2',
      cwd: '/Users/dev/Dev/beta-repo',
      message: {
        id: 'm-p2',
        role: 'assistant',
        model: 'claude-sonnet-4-5-20250929',
        content: [{ type: 'text', text: 'in beta' }],
        usage: { input_tokens: 100, output_tokens: 20 },
      },
    },
    {
      type: 'assistant',
      timestamp: '2026-11-01T10:00:03.000Z',
      sessionId: 'proj-fallback',
      uuid: 'u-p3',
      cwd: '/tmp',
      message: {
        id: 'm-p3',
        role: 'assistant',
        model: 'claude-sonnet-4-5-20250929',
        content: [{ type: 'text', text: 'in scratch' }],
        usage: { input_tokens: 100, output_tokens: 20 },
      },
    },
  ];
  const content = `${lines.map(l => JSON.stringify(l)).join('\n')}\n`;
  fs.writeFileSync(filePath, content);

  const watched = parseSessionMessages(content, 'proj-fallback', filePath);
  const imported = parseClaudeCodeFile(filePath, { content });

  assert.equal(watched.metadata.project, 'alpha-repo');
  assert.deepEqual(
    imported.map(e => e.project ?? null),
    ['alpha-repo', 'alpha-repo', 'beta-repo', null],
  );
});

test('watcher and importer both fall back to encoded project path when no line has cwd', () => {
  const projDir = path.join(tempDir, 'projects', '-Users-dev-Dev-gamma-app');
  fs.mkdirSync(projDir, { recursive: true });
  const filePath = path.join(projDir, 'proj-nocwd.jsonl');
  const content = `${JSON.stringify({
    type: 'assistant',
    timestamp: '2026-11-01T10:00:00.000Z',
    sessionId: 'proj-nocwd',
    uuid: 'u-nocwd-1',
    message: {
      id: 'm-nocwd-1',
      role: 'assistant',
      model: 'claude-sonnet-4-5-20250929',
      content: [{ type: 'text', text: 'no cwd' }],
      usage: { input_tokens: 100, output_tokens: 20 },
    },
  })}\n`;
  fs.writeFileSync(filePath, content);

  const watched = parseSessionMessages(content, 'proj-nocwd', filePath);
  const imported = parseClaudeCodeFile(filePath, { content });

  assert.equal(watched.metadata.project, 'gamma-app');
  assert.equal(imported.length, 1);
  assert.equal(imported[0].project, 'gamma-app');
});
