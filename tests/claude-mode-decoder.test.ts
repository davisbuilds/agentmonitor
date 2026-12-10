import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-claude-mode-decoder-'));
process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'unused.db');

const { default: Database } = await import('better-sqlite3');
const { initSchema } = await import('../src/db/schema.js');
const { claudeHarnessAdapter } = await import('../src/harnesses/claude.js');
const { runImport } = await import('../src/import/index.js');
const { parseClaudeCodeFile } = await import('../src/import/claude-code.js');
const { parseSessionChunk, parseSessionMessages } = await import('../src/parser/claude-code.js');

const handles: InstanceType<typeof Database>[] = [];
after(() => {
  for (const db of handles) if (db.open) db.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('watcher and importer agree on first-wins entrypoint and promptSource across lines and chunks', () => {
  const filePath = path.join(tempDir, 'mode-split.jsonl');
  const line0 = JSON.stringify({
    type: 'user',
    timestamp: '2026-11-01T10:00:00.000Z',
    sessionId: 'mode-split',
    uuid: 'u-mode-0',
    promptSource: 'sdk',
    message: { role: 'user', content: [{ type: 'text', text: 'run' }] },
  });
  const line1 = JSON.stringify({
    type: 'assistant',
    timestamp: '2026-11-01T10:00:01.000Z',
    sessionId: 'mode-split',
    uuid: 'u-mode-1',
    entrypoint: 'cli',
    message: {
      id: 'msg-mode-1',
      role: 'assistant',
      model: 'claude-sonnet-4-5-20250929',
      content: [{ type: 'text', text: 'done' }],
      usage: { input_tokens: 100, output_tokens: 20 },
    },
  });
  const content = `${line0}\n${line1}\n`;
  fs.writeFileSync(filePath, content);

  const watched = parseSessionMessages(content, 'mode-split', filePath);
  const chunk1 = parseSessionChunk(`${line0}\n`, 'mode-split', filePath);
  const chunk2 = parseSessionChunk(`${line1}\n`, 'mode-split', filePath, chunk1.state);
  const imported = parseClaudeCodeFile(filePath, { content });

  assert.equal(watched.metadata.mode, 'headless');
  assert.equal(chunk2.parsed.metadata.mode, 'headless');
  assert.equal(imported.length, 2);
  assert.deepEqual(imported.map(event => event.mode), ['headless', 'headless']);
});

test('importer propagates transcript mode to lines without entrypoint/promptSource and ignores later conflicting entrypoints', () => {
  const filePath = path.join(tempDir, 'agent-mode-child.jsonl');
  const lines = [
    {
      type: 'fork-context-ref',
      timestamp: '2026-11-01T10:00:00.000Z',
    },
    {
      type: 'assistant',
      timestamp: '2026-11-01T10:00:01.000Z',
      sessionId: 'parent-mode-1',
      entrypoint: 'cli',
      uuid: 'u-mc-1',
      message: {
        id: 'msg-mc-1',
        role: 'assistant',
        model: 'claude-sonnet-4-5-20250929',
        content: [{ type: 'text', text: 'first' }],
        usage: { input_tokens: 100, output_tokens: 20 },
      },
    },
    {
      type: 'assistant',
      timestamp: '2026-11-01T10:00:02.000Z',
      sessionId: 'parent-mode-1',
      entrypoint: 'sdk-cli',
      uuid: 'u-mc-2',
      message: {
        id: 'msg-mc-2',
        role: 'assistant',
        model: 'claude-sonnet-4-5-20250929',
        content: [{ type: 'text', text: 'second' }],
        usage: { input_tokens: 100, output_tokens: 20 },
      },
    },
  ];
  const content = `${lines.map(l => JSON.stringify(l)).join('\n')}\n`;
  fs.writeFileSync(filePath, content);

  const watched = parseSessionMessages(content, 'agent-mode-child', filePath);
  const imported = parseClaudeCodeFile(filePath, { content });

  assert.equal(watched.metadata.mode, 'interactive');
  assert.equal(imported.length, 3);
  assert.deepEqual(imported.map(event => event.mode), ['interactive', 'interactive', 'interactive']);
});

test('bumped Claude importParserVersion re-imports v1 child sessions and backfills session mode without --force', () => {
  const db = new Database(path.join(tempDir, 'mode-upgrade.db'));
  handles.push(db);
  initSchema(db);
  const claudeDir = path.join(tempDir, 'claude-upgrade');
  const projDir = path.join(claudeDir, 'projects', '-tmp-mode-upgrade');
  fs.mkdirSync(projDir, { recursive: true });
  const filePath = path.join(projDir, 'agent-mode-upgrade.jsonl');
  fs.writeFileSync(
    filePath,
    [
      { type: 'fork-context-ref', timestamp: '2026-11-01T10:00:00.000Z' },
      {
        type: 'assistant',
        timestamp: '2026-11-01T10:00:01.000Z',
        sessionId: 'parent-mode-upgrade',
        entrypoint: 'cli',
        uuid: 'u-mu-1',
        message: {
          id: 'msg-mu-1',
          role: 'assistant',
          model: 'claude-sonnet-4-5-20250929',
          content: [{ type: 'text', text: 'ok' }],
          usage: { input_tokens: 100, output_tokens: 20 },
        },
      },
    ].map(l => JSON.stringify(l)).join('\n') + '\n',
  );

  const initial = runImport({ source: 'claude-code', claudeDir, parserVersion: 1 }, db);
  assert.equal(initial.totalEventsImported, 2);
  db.prepare("UPDATE sessions SET metadata = NULL WHERE id = 'agent-mode-upgrade'").run();

  assert.ok(claudeHarnessAdapter.importParserVersion >= 2);
  const upgraded = runImport({ source: 'claude-code', claudeDir }, db);
  assert.equal(upgraded.skippedFiles, 0);
  assert.equal(upgraded.parserUpgrades, 1);
  const meta = db.prepare("SELECT metadata FROM sessions WHERE id = 'agent-mode-upgrade'").pluck().get() as string | null;
  assert.equal(JSON.parse(meta ?? '{}').mode, 'interactive');
});
