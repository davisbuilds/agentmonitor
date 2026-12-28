import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { discoverClaudeTranscriptFiles } from '../src/util/file-discovery.js';

test('discoverClaudeTranscriptFiles respects exclude patterns for path segments and relative paths', () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-discovery-'));

  try {
    const includedDir = path.join(rootDir, 'project-a');
    const excludedSegmentDir = path.join(rootDir, 'project-a', 'vercel-plugin');
    const excludedRelativeDir = path.join(rootDir, 'nested', 'sessions');

    fs.mkdirSync(includedDir, { recursive: true });
    fs.mkdirSync(excludedSegmentDir, { recursive: true });
    fs.mkdirSync(excludedRelativeDir, { recursive: true });

    fs.writeFileSync(path.join(includedDir, 'session-a.jsonl'), '');
    fs.writeFileSync(path.join(excludedSegmentDir, 'skill-injections.jsonl'), '');
    fs.writeFileSync(path.join(excludedRelativeDir, 'fixture.jsonl'), '');

    const files = discoverClaudeTranscriptFiles(rootDir, {
      excludePatterns: ['vercel-plugin', path.join('nested', 'sessions')],
    });

    assert.deepEqual(files, [path.join(includedDir, 'session-a.jsonl')]);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('a file a connector downloaded beside the transcripts is not one', () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-discovery-'));

  try {
    const kept = [
      path.join(rootDir, 'project-a', 'session-a.jsonl'),
      path.join(rootDir, 'project-connector-downloads', 'session-b.jsonl'),
    ];
    const downloads = [
      path.join(rootDir, 'connector-downloads', 'export.jsonl'),
      path.join(rootDir, 'project-a', 'connector-downloads', 'export.jsonl'),
      path.join(rootDir, 'project-a', 'session-a', 'connector-downloads', 'nested', 'export.jsonl'),
    ];
    for (const file of [...kept, ...downloads]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '{"type":"user"}\n');
    }

    assert.deepEqual(discoverClaudeTranscriptFiles(rootDir), kept);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('a workflow run journal is not a transcript; the subagent transcripts beside it and other journals are', () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-discovery-'));

  try {
    const subagents = path.join(rootDir, 'project-a', 'session-a', 'subagents');
    const kept = [
      path.join(rootDir, 'project-a', 'journal.jsonl'),
      path.join(rootDir, 'project-a', 'session-a.jsonl'),
      path.join(subagents, 'agent-a1.jsonl'),
      path.join(subagents, 'workflows', 'wf_1', 'agent-a2.jsonl'),
    ];
    for (const file of [...kept, path.join(subagents, 'workflows', 'wf_1', 'journal.jsonl')]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '{"type":"launched"}\n');
    }

    assert.deepEqual(discoverClaudeTranscriptFiles(rootDir), kept);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});
