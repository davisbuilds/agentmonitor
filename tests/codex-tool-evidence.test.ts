import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, describe } from 'node:test';
import type { EventProjectionSource } from '../src/trace-quality/projection.js';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-codex-tool-evidence-'));
process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'agentmonitor.db');

const { parseCodexSessionMessages } = await import('../src/parser/codex-sessions.js');
const { TOOL_OUTPUT_PREVIEW_CHARS } = await import('../src/parser/tool-output.js');
const { initSchema } = await import('../src/db/schema.js');
const { closeDb, getDb } = await import('../src/db/connection.js');
const watcher = await import('../src/watcher/index.js');

const SESSION = '019f1111-0000-7000-8000-000000000001';
const at = (second: number) => `2026-10-26T10:00:${String(second).padStart(2, '0')}.000Z`;
type Line = Record<string, unknown>;
const meta: Line = { type: 'session_meta', timestamp: at(0), payload: { id: SESSION, cwd: '/work/alpha', source: 'cli' } };
const prompt: Line = { type: 'response_item', timestamp: at(1), payload: { role: 'user', content: [{ type: 'input_text', text: 'build it' }] } };
const call = (callId: string, second: number): Line => ({
  type: 'response_item', timestamp: at(second),
  payload: { type: 'function_call', name: 'exec_command', call_id: callId, arguments: JSON.stringify({ cmd: 'pnpm build' }) },
});
const customCall = (callId: string, second: number): Line => ({
  type: 'response_item', timestamp: at(second),
  payload: { type: 'custom_tool_call', name: 'exec', call_id: callId, input: 'run()' },
});
const output = (callId: string, second: number, text: string): Line => ({
  type: 'response_item', timestamp: at(second), payload: { type: 'function_call_output', call_id: callId, output: text },
});
const customOutput = (callId: string, second: number, text: string): Line => ({
  type: 'response_item', timestamp: at(second),
  payload: { type: 'custom_tool_call_output', call_id: callId, output: [{ type: 'input_text', text }] },
});
const reply: Line = { type: 'response_item', timestamp: at(9), payload: { role: 'assistant', content: [{ type: 'output_text', text: 'built' }] } };
const jsonl = (lines: Line[]) => lines.map(line => JSON.stringify(line)).join('\n');
const blocks = (content: string) => JSON.parse(content) as Array<Record<string, unknown>>;

describe('Codex tool evidence from the rollout', () => {
  test('a call carries its call id, and its output becomes a receipt on the same message', () => {
    const parsed = parseCodexSessionMessages(jsonl([meta, prompt, call('call-1', 2), output('call-1', 5, 'Wall time: 3 seconds\nok'), reply]), SESSION);
    const callMessage = parsed.messages.find(message => message.has_tool_use === 1)!;
    assert.deepEqual(blocks(callMessage.content), [
      { type: 'tool_use', id: 'call-1', name: 'exec_command', input: { cmd: 'pnpm build' } },
      { type: 'tool_result', tool_use_id: 'call-1', content: 'Wall time: 3 seconds\nok', timestamp: at(5), output_bytes: 23, outcome: 'unrecorded' },
    ]);
    assert.equal(callMessage.content_length, callMessage.content.length);
    assert.equal(parsed.toolCalls[0].tool_use_id, 'call-1');
  });

  test('a custom tool output given as content parts is read the same way', () => {
    const parsed = parseCodexSessionMessages(jsonl([meta, prompt, customCall('call-2', 2), customOutput('call-2', 4, 'Script completed')]), SESSION);
    const receipt = blocks(parsed.messages.find(message => message.has_tool_use === 1)!.content)[1];
    assert.deepEqual(receipt, { type: 'tool_result', tool_use_id: 'call-2', content: 'Script completed', timestamp: at(4), output_bytes: 16, outcome: 'unrecorded' });
  });

  test('without tool capture the receipt keeps the timing and size but no preview', () => {
    const parsed = parseCodexSessionMessages(
      jsonl([meta, prompt, call('call-1', 2), output('call-1', 5, 'secret output')]), SESSION, undefined, { captureToolOutput: false },
    );
    const receipt = blocks(parsed.messages.find(message => message.has_tool_use === 1)!.content)[1];
    assert.deepEqual(receipt, { type: 'tool_result', tool_use_id: 'call-1', content: '', timestamp: at(5), output_bytes: 13, outcome: 'unrecorded' });
  });

  test('a long output keeps only a bounded head+tail preview', () => {
    const longOutput = `HEAD:${'x'.repeat(9_990)}:TAIL`;
    const parsed = parseCodexSessionMessages(jsonl([meta, prompt, call('call-1', 2), output('call-1', 5, longOutput)]), SESSION);
    const receipt = blocks(parsed.messages.find(message => message.has_tool_use === 1)!.content)[1];
    const preview = receipt.content as string;
    assert.ok(preview.length <= TOOL_OUTPUT_PREVIEW_CHARS);
    assert.ok(preview.startsWith('HEAD:'));
    assert.ok(preview.endsWith(':TAIL'));
    assert.match(preview, /\n… \[truncated \d+ chars\] …\n/);
    assert.equal(receipt.output_bytes, Buffer.byteLength(longOutput, 'utf8'));
  });

  test('receipts add no message and change no role or human-turn count', () => {
    const withOutputs = parseCodexSessionMessages(jsonl([meta, prompt, call('call-1', 2), output('call-1', 5, 'ok'), reply]), SESSION);
    const without = parseCodexSessionMessages(jsonl([meta, prompt, call('call-1', 2), reply]), SESSION);
    assert.deepEqual(withOutputs.messages.map(m => [m.ordinal, m.role, m.has_tool_use]), without.messages.map(m => [m.ordinal, m.role, m.has_tool_use]));
    assert.equal(withOutputs.metadata.message_count, without.metadata.message_count);
    assert.equal(withOutputs.metadata.user_message_count, without.metadata.user_message_count);
  });

  test('an output whose call is not in the rollout is dropped, not invented a call', () => {
    const parsed = parseCodexSessionMessages(jsonl([meta, prompt, output('call-gone', 5, 'ok'), reply]), SESSION);
    assert.equal(parsed.messages.some(message => message.content.includes('tool_result')), false);
    assert.equal(parsed.metadata.message_count, 2);
  });
});

describe('a receipt for a call stored by an earlier sync', () => {
  const dir = path.join(tempDir, 'sessions');
  before(() => {
    initSchema();
    assert.equal(fs.realpathSync(getDb().name), fs.realpathSync(process.env.AGENTMONITOR_DB_PATH!));
    fs.mkdirSync(dir, { recursive: true });
  });
  after(() => {
    closeDb();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('keeps Codex OTEL outcomes and skill reads after bounding long tool results', async () => {
    const { parseOtelLogs } = await import('../src/otel/parser.js');
    const { insertEvent } = await import('../src/db/queries.js');
    const { selectSkillInvocationOccurrences } = await import('../src/skills/invocation-ledger.js');
    const { deriveSessionTraceSummary } = await import('../src/trace-quality/summary.js');
    const { projectTraceQuality } = await import('../src/trace-quality/projection.js');

    const attr = (key: string, stringValue: string) => ({ key, value: { stringValue } });
    const output = 'x'.repeat(5_000);
    const logRecords = ['exec', 'exec_command'].flatMap(tool => {
      const command = `${'echo x; '.repeat(200)}cat /example/skills/${tool}-first/SKILL.md ${' '.repeat(2_000)}/example/skills/${tool}-second/SKILL.md`;
      const common = [attr('tool_name', tool), attr('call_id', `call-${tool}`)];
      return [{
        attributes: [...common, attr('event.name', 'codex.tool_decision'), attr('decision', 'approved')],
      }, {
        attributes: [
          ...common,
          attr('event.name', 'codex.tool_result'),
          attr('arguments', JSON.stringify({ cmd: command })),
          attr('output', output),
          { key: 'success', value: { boolValue: tool === 'exec_command' } },
        ],
      }];
    });
    const events = parseOtelLogs({
      resourceLogs: [{
        resource: { attributes: [attr('service.name', 'codex_cli_rs'), attr('session.id', SESSION)] },
        scopeLogs: [{ logRecords }],
      }],
    });
    assert.equal(events.length, 4);
    for (const event of events) insertEvent(event);

    const db = getDb();
    const results = db.prepare(
      "SELECT * FROM events WHERE session_id = ? AND json_extract(metadata, '$.otel_event_name') = 'codex.tool_result'",
    ).all(SESSION) as EventProjectionSource[];
    assert.equal(results.length, 2);
    for (const { metadata, status } of results) {
      const meta = JSON.parse(metadata ?? '{}');
      assert.equal(status, meta.call_id === 'call-exec_command' ? 'success' : 'error');
      assert.equal(meta.output, 'x'.repeat(512));
      assert.equal(meta.content_preview, undefined);
      assert.ok(meta.arguments.cmd.length <= 1024);
    }

    const reads = selectSkillInvocationOccurrences(db)
      .filter(read => read.sessionId === SESSION)
      .map(read => [read.detectionSource, read.skillName]);
    assert.deepEqual(reads.sort(), [
      ['codex_otel', 'exec_command-first'],
      ['codex_otel', 'exec_command-second'],
    ]);
    const summary = deriveSessionTraceSummary(SESSION, db);
    assert.equal(summary.error_count, 1);
    assert.equal(summary.coverage.tool_outcome_coverage, 'complete');

    const trace = projectTraceQuality({ sessionId: SESSION, agentType: 'codex', events: results });
    assert.deepEqual(trace.observations.map(row => row.input_summary), Array(2).fill('x'.repeat(237) + '...'));
  });

  test('a capped OTEL command still matches the original ordered transcript consultation', async () => {
    const { parseOtelLogs } = await import('../src/otel/parser.js');
    const { insertEvent } = await import('../src/db/queries.js');
    const { selectSkillInvocationOccurrences } = await import('../src/skills/invocation-ledger.js');

    const nativeId = '019f1111-0000-7000-8000-000000000002';
    const command = `${'echo x; '.repeat(200)}cat /example/skills/check-build/SKILL.md`;
    const file = path.join(dir, `rollout-2026-10-26T10-00-00-${nativeId}.jsonl`);
    const header = { ...meta, payload: { id: nativeId, cwd: '/work/alpha', source: 'cli' } };
    const execution = {
      ...call('skill-call', 2),
      payload: { type: 'function_call', name: 'exec_command', call_id: 'skill-call', arguments: JSON.stringify({ cmd: command }) },
    };
    fs.writeFileSync(file, jsonl([header, prompt, execution, reply]) + '\n');
    const db = getDb();
    assert.equal(watcher.syncCodexSessionFileDetailed(db, file).result, 'parsed');
    const consultations = () => selectSkillInvocationOccurrences(db, { agent: 'codex' })
      .filter(read => read.canonicalSessionId === nativeId);
    const before = consultations();
    assert.equal(before.length, 1);
    assert.ok(before[0].matchedObservation);
    assert.equal(before[0].detectionSource, 'codex_jsonl');

    const attr = (key: string, stringValue: string) => ({ key, value: { stringValue } });
    const events = parseOtelLogs({ resourceLogs: [{
      resource: { attributes: [attr('service.name', 'codex_cli_rs'), attr('session.id', nativeId)] },
      scopeLogs: [{ logRecords: [{
        timeUnixNano: (BigInt(Date.parse(at(5))) * 1_000_000n).toString(),
        attributes: [
          attr('event.name', 'codex.tool_result'),
          attr('tool_name', 'exec_command'),
          attr('call_id', 'skill-call'),
          attr('arguments', JSON.stringify({ cmd: command })),
        ],
      }] }],
    }] });
    assert.equal(events.length, 1);
    const stored = insertEvent(events[0]);
    assert.ok(stored);
    const preview = JSON.parse(stored.metadata).arguments.cmd as string;
    assert.ok(preview.length <= 1024);

    const after = consultations();
    assert.equal(after.length, 1);
    assert.equal(after[0].detectionSource, 'codex_otel');
    assert.deepEqual(after[0].matchedObservation, before[0].matchedObservation);
    assert.deepEqual(after[0].classificationCapability, before[0].classificationCapability);
  });

  test('a capped OTEL command whose full text reads no skill adds no consultation', async () => {
    const { parseOtelLogs } = await import('../src/otel/parser.js');
    const { insertEvent } = await import('../src/db/queries.js');
    const { selectSkillInvocationOccurrences } = await import('../src/skills/invocation-ledger.js');

    const nativeId = '019f1111-0000-7000-8000-000000000003';
    const steps = Array.from({ length: 90 }, (_, index) => `echo step${index}`).join(' && ');
    const command = `sed -n '1,200p' /example/skills/unread/SKILL.md && ${steps} && echo $(git rev-parse HEAD)`;
    assert.ok(command.length > 1024);
    const file = path.join(dir, `rollout-2026-10-26T10-00-00-${nativeId}.jsonl`);
    const header = { ...meta, payload: { id: nativeId, cwd: '/work/alpha', source: 'cli' } };
    const execution = {
      ...call('unread-call', 2),
      payload: { type: 'function_call', name: 'exec_command', call_id: 'unread-call', arguments: JSON.stringify({ cmd: command }) },
    };
    fs.writeFileSync(file, jsonl([header, prompt, execution, reply]) + '\n');
    const db = getDb();
    assert.equal(watcher.syncCodexSessionFileDetailed(db, file).result, 'parsed');
    const consultations = () => selectSkillInvocationOccurrences(db, { agent: 'codex' })
      .filter(read => read.canonicalSessionId === nativeId);
    assert.deepEqual(consultations(), []);

    const attr = (key: string, stringValue: string) => ({ key, value: { stringValue } });
    const events = parseOtelLogs({ resourceLogs: [{
      resource: { attributes: [attr('service.name', 'codex_cli_rs'), attr('session.id', nativeId)] },
      scopeLogs: [{ logRecords: [{
        timeUnixNano: (BigInt(Date.parse(at(5))) * 1_000_000n).toString(),
        attributes: [
          attr('event.name', 'codex.tool_result'),
          attr('tool_name', 'exec_command'),
          attr('call_id', 'unread-call'),
          attr('arguments', JSON.stringify({ cmd: command })),
        ],
      }] }],
    }] });
    assert.equal(events.length, 1);
    const stored = insertEvent(events[0]);
    assert.ok(stored);
    const metadata = JSON.parse(stored.metadata);
    assert.ok(metadata.arguments.cmd.length <= 1024);
    assert.match(metadata.arguments.cmd, /\/example\/skills\/unread\/SKILL\.md/);

    assert.deepEqual(consultations(), []);
  });

  test('lands on the stored call message and its projected turn, in place', () => {
    const file = path.join(dir, `rollout-2026-10-26T10-00-00-${SESSION}.jsonl`);
    fs.writeFileSync(file, jsonl([meta, prompt, call('call-1', 2), reply]) + '\n');
    assert.equal(watcher.syncCodexSessionFileDetailed(getDb(), file).result, 'parsed');
    fs.appendFileSync(file, jsonl([output('call-1', 7, 'ok')]) + '\n');
    const outcome = watcher.syncCodexSessionFileDetailed(getDb(), file);
    assert.equal(outcome.parse, 'resumed', 'the output arrives in a continued parse');

    const sessionId = SESSION;
    const stored = getDb().prepare('SELECT ordinal, content FROM messages WHERE session_id = ? AND ordinal = 1').get(sessionId) as { ordinal: number; content: string };
    assert.deepEqual(blocks(stored.content)[1], { type: 'tool_result', tool_use_id: 'call-1', content: 'ok', timestamp: at(7), output_bytes: 2, outcome: 'unrecorded' });
    const items = getDb().prepare(`
      SELECT i.ordinal, i.kind, i.source_item_id, i.created_at FROM session_items i JOIN session_turns t ON t.id = i.turn_id
      WHERE t.session_id = ? AND t.source_turn_id = 'codex-message:1' ORDER BY i.ordinal
    `).all(sessionId);
    assert.deepEqual(items, [
      { ordinal: 0, kind: 'tool_call', source_item_id: 'call-1', created_at: at(2) },
      { ordinal: 1, kind: 'tool_result', source_item_id: 'call-1', created_at: at(7) },
    ]);
    const result = getDb().prepare(`
      SELECT i.status, i.payload_json FROM session_items i JOIN session_turns t ON t.id = i.turn_id
      WHERE t.session_id = ? AND i.kind = 'tool_result'
    `).get(sessionId) as { status: string; payload_json: string };
    assert.equal(result.status, 'completed');
    assert.deepEqual(JSON.parse(result.payload_json), { content: 'ok', output_bytes: 2, outcome: 'unrecorded' });
    assert.equal((getDb().prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?').get(sessionId) as { n: number }).n, 3);
  });
});
