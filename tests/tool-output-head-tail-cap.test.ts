import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, beforeEach, describe } from 'node:test';
import Database from 'better-sqlite3';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-tool-output-cap-'));
const dbPath = path.join(tempDir, 'agentmonitor.db');
process.env.AGENTMONITOR_DB_PATH = dbPath;

const { initSchema } = await import('../src/db/schema.js');
const { closeDb, getDb } = await import('../src/db/connection.js');
const { ITEM_REFERENCE_SELECT, resolveItemRows } = await import('../src/db/item-references.js');
const { getAnalyticsGitActivity, pullRequestsOpenedBetween } = await import('../src/db/v2-queries.js');
const { antigravityHarnessAdapter } = await import('../src/harnesses/antigravity.js');
const { codexHarnessAdapter } = await import('../src/harnesses/codex.js');
const { syncAntigravityLiveSession } = await import('../src/live/antigravity-adapter.js');
const { syncCodexLiveSession } = await import('../src/live/codex-adapter.js');
const { applyLivePrivacyPolicy } = await import('../src/live/normalize.js');
const { parseAntigravitySessions } = await import('../src/parser/antigravity-sessions.js');
const { parseAntigravityTranscript } = await import('../src/parser/antigravity-transcript.js');
const { insertParsedSession } = await import('../src/parser/claude-code.js');
const { parseCodexSessionMessages } = await import('../src/parser/codex-sessions.js');
const { TOOL_OUTPUT_PREVIEW_CHARS, truncateToolOutputHeadTail } = await import('../src/parser/tool-output.js');
const { isRedactedPayload } = await import('../src/util/payload-redaction.js');

function varint(n: number): number[] {
  const out: number[] = [];
  let big = n;
  do {
    let b = big & 0x7f;
    big = Math.floor(big / 128);
    if (big > 0) b |= 0x80;
    out.push(b);
  } while (big > 0);
  return out;
}
const tag = (f: number, w: number) => varint((f << 3) | w);
const vField = (f: number, n: number) => [...tag(f, 0), ...varint(n)];
const lField = (f: number, b: number[]) => [...tag(f, 2), ...varint(b.length), ...b];

function stepBlob(type: number, oneof: number): Buffer {
  return Buffer.from([
    ...vField(1, type),
    ...vField(4, 3),
    ...lField(5, vField(1, 1)),
    ...lField(oneof, vField(1, 1)),
  ]);
}

function metaBlob(secs: number): Buffer {
  return Buffer.from(lField(1, vField(1, secs)));
}

function writeAntigravityFixture(
  home: string,
  sessionId: string,
  entries: Array<Record<string, unknown>>,
): { dbFile: string; transcriptPath: string } {
  const dbFile = path.join(home, 'conversations', `${sessionId}.db`);
  fs.mkdirSync(path.dirname(dbFile), { recursive: true });
  const convDb = new Database(dbFile);
  convDb.exec('CREATE TABLE IF NOT EXISTS steps(idx INTEGER, step_type INTEGER, status INTEGER, step_payload BLOB, metadata BLOB);');
  convDb.exec('CREATE TABLE IF NOT EXISTS gen_metadata(idx INTEGER, data BLOB);');
  convDb.prepare('INSERT INTO steps(idx, step_type, status, step_payload, metadata) VALUES (?, ?, ?, ?, ?)')
    .run(0, 14, 3, stepBlob(14, 19), metaBlob(Math.floor(Date.parse('2026-12-10T10:00:00Z') / 1000)));
  convDb.close();

  const summaryPath = path.join(home, 'conversation_summaries.db');
  const summaryDb = new Database(summaryPath);
  summaryDb.exec(`
    CREATE TABLE IF NOT EXISTS conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      preview TEXT NOT NULL DEFAULT '',
      workspace_uris TEXT NOT NULL DEFAULT '[]',
      parent_conversation_id TEXT NOT NULL DEFAULT '',
      nesting_depth INTEGER NOT NULL DEFAULT 0,
      agent_name TEXT NOT NULL DEFAULT ''
    );
  `);
  summaryDb.prepare(`
    INSERT OR REPLACE INTO conversation_summaries (conversation_id, title, preview, workspace_uris)
    VALUES (?, ?, ?, ?)
  `).run(sessionId, 'Tool Output Cap Test', 'preview', JSON.stringify(['file:///Users/example/Dev/sample-repo']));
  summaryDb.close();

  const transcriptPath = path.join(home, 'brain', sessionId, '.system_generated', 'logs', 'transcript_full.jsonl');
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  fs.writeFileSync(transcriptPath, `${entries.map(e => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  return { dbFile, transcriptPath };
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe('tool-output head+tail truncation helper', () => {
  test('returns input verbatim up to maxChars and bounds longer outputs with head + marker + tail', () => {
    assert.equal(TOOL_OUTPUT_PREVIEW_CHARS, 8_192);
    const exact = 'a'.repeat(TOOL_OUTPUT_PREVIEW_CHARS);
    assert.equal(truncateToolOutputHeadTail(exact), exact);

    const headProof = 'HEAD-BANNER-START\n';
    const tailProof = '\nTAIL-PROOF-END: Command exited with code 1';
    const input = `${headProof}${'m'.repeat(16_000)}${tailProof}`;
    const result = truncateToolOutputHeadTail(input);
    assert.ok(result.length <= TOOL_OUTPUT_PREVIEW_CHARS, `expected <= ${TOOL_OUTPUT_PREVIEW_CHARS}, got ${result.length}`);
    assert.ok(result.startsWith(headProof));
    assert.ok(result.endsWith(tailProof));
    assert.match(result, /\n… \[truncated \d+ chars\] …\n/);
  });

  test('never splits UTF-16 surrogate pairs at either boundary and respects small caps', () => {
    for (const prefix of ['', 'x']) {
      const input = `${prefix}${'😀'.repeat(6_000)}`;
      const truncated = truncateToolOutputHeadTail(input);
      assert.ok(truncated.length <= TOOL_OUTPUT_PREVIEW_CHARS);
      assert.equal(hasLoneSurrogate(truncated), false);
      assert.equal(Buffer.from(truncated, 'utf8').toString('utf8'), truncated);
    }

    assert.equal(truncateToolOutputHeadTail('hello', 0), '');
    assert.equal(truncateToolOutputHeadTail('😀abc', 1), '');
    const tiny = truncateToolOutputHeadTail('😀'.repeat(50), 11);
    assert.ok(tiny.length <= 11);
    assert.equal(hasLoneSurrogate(tiny), false);
  });
});

describe('Antigravity and Codex bounded tool outputs, privacy, references, and git attribution', () => {
  before(() => {
    initSchema();
  });

  beforeEach(() => {
    const db = getDb();
    assert.equal(fs.realpathSync(db.name), fs.realpathSync(dbPath));
    db.exec(`
      DELETE FROM session_items;
      DELETE FROM session_turns;
      DELETE FROM tool_calls;
      DELETE FROM messages;
      DELETE FROM browsing_sessions;
      DELETE FROM git_commits;
      DELETE FROM watched_files;
    `);
  });

  after(() => {
    closeDb();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('Antigravity >12 KB failing shell output preserves is_error, output_bytes, and head+tail across messages and session_items', () => {
    const home = path.join(tempDir, 'agr-shell-fail');
    const sessionId = 'agr-cap-fail-0001';
    const head = 'HEAD-LINE: running build and commit\n';
    const middle = 'log-line-padding-0123456789\n'.repeat(500);
    const tail = '[main abc1234] feat: tail commit\nhttps://github.com/org/repo/pull/99\nCommand exited with code 1';
    const fullOutput = `${head}${middle}${tail}`;
    assert.ok(fullOutput.length > 12_000);
    const fullBytes = Buffer.byteLength(fullOutput, 'utf8');

    const { dbFile } = writeAntigravityFixture(home, sessionId, [
      {
        step_index: 0,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-10T10:00:00Z',
        content: '<USER_REQUEST>\nCommit and open PR\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-10T10:00:01Z',
        tool_calls: [{ id: 'call-fail-1', name: 'run_command', args: { CommandLine: '"git commit -m test && gh pr create"' } }],
      },
      {
        step_index: 2,
        type: 'RUN_COMMAND',
        call_id: 'call-fail-1',
        status: 'DONE',
        created_at: '2026-12-10T10:00:02Z',
        content: fullOutput,
      },
    ]);

    const parsed = parseAntigravitySessions(dbFile);
    const resultMsg = parsed.messages[2]!;
    const block = (JSON.parse(resultMsg.content) as Array<Record<string, unknown>>)[0]!;
    assert.equal(block.type, 'tool_result');
    assert.equal(block.is_error, true);
    assert.equal(block.output_bytes, fullBytes);
    assert.equal(typeof block.content, 'string');
    const storedText = block.content as string;
    assert.ok(storedText.length <= TOOL_OUTPUT_PREVIEW_CHARS);
    assert.ok(storedText.includes('HEAD-LINE: running build and commit'));
    assert.ok(storedText.includes('[main abc1234] feat: tail commit'));
    assert.ok(storedText.split('\n').some(line => line.trim() === 'https://github.com/org/repo/pull/99'));
    assert.ok(storedText.includes('Command exited with code 1'));

    const db = getDb();
    insertParsedSession(db, parsed, dbFile, fullBytes, 'hash-agr-fail');
    syncAntigravityLiveSession(db, parsed);

    const rawItems = db.prepare(`
      SELECT id, session_id, kind, status, payload_json, ${ITEM_REFERENCE_SELECT}
      FROM session_items
      WHERE session_id = ? AND kind = 'tool_result'
    `).all(sessionId) as Array<{
      id: number;
      session_id: string;
      kind: string;
      status: string;
      payload_json: string;
      ref_message_id: number | null;
      ref_resolver: number | null;
    }>;
    assert.equal(rawItems.length, 1);
    assert.equal(rawItems[0]!.status, 'error');
    assert.notEqual(rawItems[0]!.ref_message_id, null, 'large Antigravity recorded tool_result stores as v1 reference');
    assert.equal(rawItems[0]!.ref_resolver, 1);

    const resolved = resolveItemRows(db, rawItems);
    const payload = JSON.parse(resolved[0]!.payload_json) as Record<string, unknown>;
    assert.equal(payload.unavailable, undefined);
    assert.equal(payload.is_error, true);
    assert.equal(payload.content, storedText);
  });

  test('Antigravity >12 KB successful shell output preserves tail commit SHA and PR URL for gitToolCalls', () => {
    const home = path.join(tempDir, 'agr-shell-git');
    const sessionId = 'agr-cap-git-0001';
    const head = 'HEAD-GIT: starting checks\n';
    const middle = 'test-output-line-0123456789\n'.repeat(500);
    const tail = '[main abc1234] feat: bounded tail proof\nhttps://github.com/org/repo/pull/99\nCommand exited with code 0';
    const fullOutput = `${head}${middle}${tail}`;
    const fullBytes = Buffer.byteLength(fullOutput, 'utf8');

    const { dbFile } = writeAntigravityFixture(home, sessionId, [
      {
        step_index: 0,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-10T10:00:00Z',
        content: '<USER_REQUEST>\nCommit and open PR\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-10T10:00:01Z',
        tool_calls: [{ id: 'call-git-1', name: 'run_command', args: { CommandLine: '"git commit -m \\"feat: bounded tail proof\\" && gh pr create --fill"' } }],
      },
      {
        step_index: 2,
        type: 'RUN_COMMAND',
        call_id: 'call-git-1',
        status: 'DONE',
        created_at: '2026-12-10T10:00:05Z',
        content: fullOutput,
      },
    ]);

    const parsed = parseAntigravitySessions(dbFile);
    const gitBlock = (JSON.parse(parsed.messages[2]!.content) as Array<Record<string, unknown>>)[0]!;
    assert.equal(gitBlock.output_bytes, fullBytes);
    assert.ok((gitBlock.content as string).length <= TOOL_OUTPUT_PREVIEW_CHARS);
    assert.ok((gitBlock.content as string).includes('HEAD-GIT: starting checks'));
    assert.ok((gitBlock.content as string).includes('[main abc1234] feat: bounded tail proof'));
    const db = getDb();
    insertParsedSession(db, parsed, dbFile, fullBytes, 'hash-agr-git');
    syncAntigravityLiveSession(db, parsed);

    const sha = 'abc1234000000000000000000000000000000001';
    db.prepare(`
      INSERT INTO git_commits (repo_root, sha, subject, authored_at, committed_at, author_email, co_authors_json, is_merge)
      VALUES (?, ?, ?, ?, ?, ?, '[]', 0)
    `).run('/Users/example/Dev/sample-repo', sha, 'feat: bounded tail proof', '2026-12-10T10:00:05.000Z', '2026-12-10T10:00:05.000Z', 'dev@example.com');

    const fromMs = Date.parse('2026-12-10T09:55:00Z');
    const toMs = Date.parse('2026-12-10T10:10:00Z');
    const prs = pullRequestsOpenedBetween(fromMs, toMs);
    assert.deepEqual(prs, [{ repo: 'org/repo', number: 99 }]);

    const gitActivity = getAnalyticsGitActivity({ date_from: '2026-12-10', date_to: '2026-12-10' });
    const agrAgent = gitActivity.agents.find(a => a.agent === 'antigravity');
    assert.ok(agrAgent, 'antigravity agent attributed in git activity');
    assert.equal(agrAgent.commits, 1);
    assert.equal(agrAgent.prs_opened, 1);
  });

  test('Antigravity >12 KB invoke_subagent output extracts middle conversationId before truncation', () => {
    const home = path.join(tempDir, 'agr-subagent-mid');
    const sessionId = 'agr-parent-mid-0001';
    const childId = 'subagent-middle-uuid-9999';
    const fullOutput = JSON.stringify({
      prefix: 'p'.repeat(6_000),
      conversationId: childId,
      suffix: 's'.repeat(6_000),
    });
    assert.ok(fullOutput.length > 12_000);
    const fullBytes = Buffer.byteLength(fullOutput, 'utf8');

    const { transcriptPath } = writeAntigravityFixture(home, sessionId, [
      {
        step_index: 0,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-10T10:00:00Z',
        content: '<USER_REQUEST>\nDelegate work\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-10T10:00:01Z',
        tool_calls: [{ id: 'call-sub-1', name: 'invoke_subagent', args: { Role: '"Worker"' } }],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        call_id: 'call-sub-1',
        status: 'DONE',
        created_at: '2026-12-10T10:00:02Z',
        content: fullOutput,
      },
    ]);

    const parsed = parseAntigravityTranscript(transcriptPath, sessionId);
    assert.ok(parsed);
    assert.equal(parsed.toolCalls[0]!.subagent_session_id, childId);
    assert.equal(parsed.toolCalls[0]!.subagent_handle, childId);

    const block = (JSON.parse(parsed.messages[2]!.content) as Array<Record<string, unknown>>)[0]!;
    assert.equal(block.output_bytes, fullBytes);
    const storedContent = block.content as string;
    assert.ok(storedContent.length <= TOOL_OUTPUT_PREVIEW_CHARS);
    assert.equal(storedContent.includes(childId), false, 'conversationId sat in the truncated middle');
  });

  test('Codex >12 KB exec_command compound output preserves header exit code and tail commit SHA + PR URL', () => {
    const sessionId = '019f2222-0000-7000-8000-000000000001';
    const header = 'Chunk ID: c1\nWall time: 1.2000 seconds\nProcess exited with code 0\nOriginal token count: 4000\nOutput:\n';
    const middle = 'codex-build-log-line-0123456789\n'.repeat(450);
    const tail = '[main abc1234] feat: codex tail proof\nhttps://github.com/org/repo/pull/99\n';
    const fullOutput = `${header}${middle}${tail}`;
    assert.ok(fullOutput.length > 12_000);
    const fullBytes = Buffer.byteLength(fullOutput, 'utf8');

    const jsonl = [
      { type: 'session_meta', timestamp: '2026-12-10T10:00:00.000Z', payload: { id: sessionId, cwd: '/Users/example/Dev/sample-repo', source: 'cli' } },
      { type: 'response_item', timestamp: '2026-12-10T10:00:01.000Z', payload: { role: 'user', content: [{ type: 'input_text', text: 'commit and open PR' }] } },
      { type: 'response_item', timestamp: '2026-12-10T10:00:02.000Z', payload: { type: 'function_call', name: 'exec_command', call_id: 'call-cx-1', arguments: JSON.stringify({ cmd: 'git commit -m "feat: codex tail proof" && gh pr create --fill' }) } },
      { type: 'response_item', timestamp: '2026-12-10T10:00:05.000Z', payload: { type: 'function_call_output', call_id: 'call-cx-1', output: fullOutput } },
    ].map(line => JSON.stringify(line)).join('\n');

    const parsed = parseCodexSessionMessages(jsonl, sessionId);
    const callMsg = parsed.messages.find(m => m.has_tool_use === 1)!;
    const receipt = (JSON.parse(callMsg.content) as Array<Record<string, unknown>>)[1]!;
    assert.equal(receipt.type, 'tool_result');
    assert.equal(receipt.output_bytes, fullBytes);
    assert.equal(receipt.outcome, 'unrecorded');
    const storedContent = receipt.content as string;
    assert.ok(storedContent.length <= TOOL_OUTPUT_PREVIEW_CHARS);
    assert.ok(storedContent.includes('Process exited with code 0'));
    assert.ok(storedContent.includes('[main abc1234] feat: codex tail proof'));
    assert.ok(storedContent.split('\n').some(line => line.trim() === 'https://github.com/org/repo/pull/99'));

    const db = getDb();
    insertParsedSession(db, parsed, `/tmp/${sessionId}.jsonl`, jsonl.length, 'hash-cx-git');
    syncCodexLiveSession(db, parsed);

    const rawItems = db.prepare(`
      SELECT id, session_id, kind, status, payload_json, ${ITEM_REFERENCE_SELECT}
      FROM session_items
      WHERE session_id = ? AND kind = 'tool_result'
    `).all(sessionId) as Array<{
      id: number;
      session_id: string;
      kind: string;
      status: string;
      payload_json: string;
      ref_message_id: number | null;
      ref_resolver: number | null;
    }>;
    assert.equal(rawItems.length, 1);
    assert.notEqual(rawItems[0]!.ref_message_id, null, 'large Codex unrecorded tool_result stores as v1 reference');
    assert.equal(rawItems[0]!.ref_resolver, 1);

    const resolved = resolveItemRows(db, rawItems);
    const payload = JSON.parse(resolved[0]!.payload_json) as Record<string, unknown>;
    assert.equal(payload.unavailable, undefined);
    assert.equal(payload.output_bytes, fullBytes);
    assert.equal(payload.outcome, 'unrecorded');
    assert.equal(payload.content, storedContent);

    const sha = 'abc1234000000000000000000000000000000002';
    db.prepare(`
      INSERT INTO git_commits (repo_root, sha, subject, authored_at, committed_at, author_email, co_authors_json, is_merge)
      VALUES (?, ?, ?, ?, ?, ?, '[]', 0)
    `).run('/Users/example/Dev/sample-repo', sha, 'feat: codex tail proof', '2026-12-10T10:00:05.000Z', '2026-12-10T10:00:05.000Z', 'dev@example.com');

    const prs = pullRequestsOpenedBetween(Date.parse('2026-12-10T09:55:00Z'), Date.parse('2026-12-10T10:10:00Z'));
    assert.deepEqual(prs, [{ repo: 'org/repo', number: 99 }]);

    const gitActivity = getAnalyticsGitActivity({ date_from: '2026-12-10', date_to: '2026-12-10' });
    const codexAgent = gitActivity.agents.find(a => a.agent === 'codex');
    assert.ok(codexAgent, 'codex agent attributed in git activity');
    assert.equal(codexAgent.commits, 1);
    assert.equal(codexAgent.prs_opened, 1);
  });

  test('privacy redaction gates both normal and unrecorded tool results in parser and applyLivePrivacyPolicy', () => {
    const home = path.join(tempDir, 'agr-privacy');
    const sessionId = 'agr-cap-privacy-0001';
    const runningSecret = `SECRET-RUNNING-TOKEN-${'r'.repeat(400)}`;
    const doneSecret = `SECRET-DONE-TOKEN-${'d'.repeat(400)}\nCommand exited with code 1`;

    const { dbFile, transcriptPath } = writeAntigravityFixture(home, sessionId, [
      {
        step_index: 0,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-10T10:00:00Z',
        content: '<USER_REQUEST>\nRun secret check\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-10T10:00:01Z',
        tool_calls: [{ id: 'call-priv-1', name: 'run_command', args: { CommandLine: '"cat ~/.secret"' } }],
      },
      {
        step_index: 2,
        type: 'RUN_COMMAND',
        call_id: 'call-priv-1',
        status: 'RUNNING',
        created_at: '2026-12-10T10:00:02Z',
        content: runningSecret,
      },
      {
        step_index: 3,
        type: 'RUN_COMMAND',
        call_id: 'call-priv-1',
        status: 'DONE',
        created_at: '2026-12-10T10:00:03Z',
        content: doneSecret,
      },
    ]);

    const redactedParse = parseAntigravityTranscript(transcriptPath, sessionId, { captureToolOutput: false });
    assert.ok(redactedParse);
    const runningBlock = (JSON.parse(redactedParse.messages[2]!.content) as Array<Record<string, unknown>>)[0]!;
    const doneBlock = (JSON.parse(redactedParse.messages[3]!.content) as Array<Record<string, unknown>>)[0]!;
    assert.equal(runningBlock.content, '');
    assert.equal(runningBlock.outcome, 'unrecorded');
    assert.equal(runningBlock.output_bytes, Buffer.byteLength(runningSecret, 'utf8'));
    assert.equal(doneBlock.content, '');
    assert.equal(doneBlock.is_error, true, 'exit-code detection still runs on full output when tool output capture is disabled');
    assert.equal(doneBlock.output_bytes, Buffer.byteLength(doneSecret, 'utf8'));

    const offPolicy = {
      capturePrompts: true,
      captureReasoning: true,
      captureToolArguments: false,
      diffPayloadMaxBytes: 1024,
    };
    const recordedLive = applyLivePrivacyPolicy(
      { kind: 'tool_result', status: 'error', payload: { content: doneSecret, is_error: true } },
      offPolicy,
    );
    assert.deepEqual(recordedLive.payload, { content: '', is_error: true, output_redacted: true });
    assert.equal(isRedactedPayload(recordedLive.payload), true);

    const unrecordedLive = applyLivePrivacyPolicy(
      { kind: 'tool_result', status: 'completed', payload: { content: runningSecret, output_bytes: Buffer.byteLength(runningSecret, 'utf8'), outcome: 'unrecorded' } },
      offPolicy,
    );
    assert.deepEqual(unrecordedLive.payload, {
      content: '',
      output_bytes: Buffer.byteLength(runningSecret, 'utf8'),
      outcome: 'unrecorded',
      output_redacted: true,
    });
    assert.equal(isRedactedPayload(unrecordedLive.payload), true);

    const parsedFull = parseAntigravitySessions(dbFile);
    const db = getDb();
    insertParsedSession(db, parsedFull, dbFile, 1000, 'hash-agr-priv');
    syncAntigravityLiveSession(db, parsedFull, { privacyPolicy: offPolicy });

    const items = db.prepare(`
      SELECT kind, status, payload_json, ref_message_id
      FROM session_items
      WHERE session_id = ? AND kind = 'tool_result'
      ORDER BY id
    `).all(sessionId) as Array<{ kind: string; status: string; payload_json: string; ref_message_id: number | null }>;
    assert.equal(items.length, 2);
    for (const item of items) {
      assert.equal(item.ref_message_id, null, 'redacted tool_result stays inline');
      assert.doesNotMatch(item.payload_json, /SECRET-/);
      const payload = JSON.parse(item.payload_json) as Record<string, unknown>;
      assert.equal(payload.content, '');
      assert.equal(payload.output_redacted, true);
    }
    const runningPayload = JSON.parse(items[0]!.payload_json) as Record<string, unknown>;
    assert.equal(runningPayload.outcome, 'unrecorded');
    assert.equal(runningPayload.output_bytes, Buffer.byteLength(runningSecret, 'utf8'));
    const donePayload = JSON.parse(items[1]!.payload_json) as Record<string, unknown>;
    assert.equal(donePayload.is_error, true);
  });

  test('Antigravity unrecorded and recorded large tool results round-trip cleanly through item-resolver-v1', () => {
    const home = path.join(tempDir, 'agr-v1-roundtrip');
    const sessionId = 'agr-cap-v1-0001';
    const runningBody = `RUNNING-HEAD\n${'a'.repeat(10_000)}\nRUNNING-TAIL`;
    const doneBody = `DONE-HEAD\n${'b'.repeat(10_000)}\nDONE-TAIL`;

    const { dbFile } = writeAntigravityFixture(home, sessionId, [
      {
        step_index: 0,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-10T10:00:00Z',
        content: '<USER_REQUEST>\nRun long tool\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-10T10:00:01Z',
        tool_calls: [{ id: 'call-rt-1', name: 'run_command', args: { CommandLine: '"pnpm build"' } }],
      },
      {
        step_index: 2,
        type: 'RUN_COMMAND',
        call_id: 'call-rt-1',
        status: 'RUNNING',
        created_at: '2026-12-10T10:00:02Z',
        content: runningBody,
      },
      {
        step_index: 3,
        type: 'RUN_COMMAND',
        call_id: 'call-rt-1',
        status: 'DONE',
        created_at: '2026-12-10T10:00:03Z',
        content: doneBody,
      },
    ]);

    const parsed = parseAntigravitySessions(dbFile);
    const db = getDb();
    insertParsedSession(db, parsed, dbFile, 20_000, 'hash-agr-rt');
    syncAntigravityLiveSession(db, parsed);

    const rawItems = db.prepare(`
      SELECT id, session_id, kind, status, payload_json, ${ITEM_REFERENCE_SELECT}
      FROM session_items
      WHERE session_id = ? AND kind = 'tool_result'
      ORDER BY id
    `).all(sessionId) as Array<{
      id: number;
      session_id: string;
      kind: string;
      status: string;
      payload_json: string;
      ref_message_id: number | null;
      ref_resolver: number | null;
    }>;
    assert.equal(rawItems.length, 2);
    assert.notEqual(rawItems[0]!.ref_message_id, null);
    assert.equal(rawItems[0]!.ref_resolver, 1);
    assert.notEqual(rawItems[1]!.ref_message_id, null);
    assert.equal(rawItems[1]!.ref_resolver, 1);

    const resolved = resolveItemRows(db, rawItems);
    const runningResolved = JSON.parse(resolved[0]!.payload_json) as Record<string, unknown>;
    const doneResolved = JSON.parse(resolved[1]!.payload_json) as Record<string, unknown>;
    assert.equal(runningResolved.unavailable, undefined);
    assert.equal(runningResolved.outcome, 'unrecorded');
    assert.equal(runningResolved.output_bytes, Buffer.byteLength(runningBody, 'utf8'));
    assert.ok((runningResolved.content as string).includes('RUNNING-HEAD'));
    assert.ok((runningResolved.content as string).includes('RUNNING-TAIL'));

    assert.equal(doneResolved.unavailable, undefined);
    assert.equal(doneResolved.is_error, false);
    assert.equal(doneResolved.output_bytes, undefined);
    assert.ok((doneResolved.content as string).includes('DONE-HEAD'));
    assert.ok((doneResolved.content as string).includes('DONE-TAIL'));
  });

  test('coordinated parser version bump: Antigravity watcherParserVersion is at least 3 while Codex remains 5', () => {
    assert.ok(antigravityHarnessAdapter.watcherParserVersion >= 3);
    assert.equal(codexHarnessAdapter.watcherParserVersion, 5);
  });
});
