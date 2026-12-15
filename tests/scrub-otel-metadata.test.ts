import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, beforeEach } from 'node:test';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-otel-metadata-scrub-'));
const dbPath = path.join(dir, 'test.db');
process.env.AGENTMONITOR_DB_PATH = dbPath;

const { closeDb, getDb } = await import('../src/db/connection.js');
const { initSchema } = await import('../src/db/schema.js');
const { scrubOtelMetadata } = await import('../src/db/scrub-otel-metadata.js');
const { getUsageSummary, getMonitorSessionTranscript, getMonitorSessionWithEvents } = await import('../src/db/v2-queries.js');
const { selectSkillInvocationOccurrences } = await import('../src/skills/invocation-ledger.js');

const SESSION = '019a0000-0000-7000-8000-000000000003';
const AT = '2026-11-28T12:00:00Z';
const eventMetadata = {
  otel_event_name: 'codex.tool_result',
  call_id: 'call-test',
  success: false,
  outcome: 'recorded',
  decision: 'approved',
  decision_source: 'policy',
  mcp_server: 'tools',
  mcp_server_origin: 'config',
};

const patch = [
  '*** Begin Patch',
  '*** Update File: src/example.ts',
  '-' + 'a'.repeat(3_000),
  '+' + 'b'.repeat(2_000),
  '+const added = true;',
  '*** End Patch',
].join('\n');

function insertEvent(toolName: string, metadata: unknown, agent = 'codex', source = 'otel'): number {
  const result = getDb().prepare(`
    INSERT INTO events (
      session_id, agent_type, event_type, tool_name, metadata, source, created_at, project,
      status, tokens_in, tokens_out, cache_read_tokens, cache_write_tokens, cache_write_1h_tokens,
      model, cost_usd, cost_source, client_timestamp, duration_ms
    ) VALUES (?, ?, 'tool_use', ?, ?, ?, ?, 'fixture', 'error', 31, 6, 11, 3, 2, 'gpt-5.6', 0.125, 'reported', ?, 124)
  `).run(SESSION, agent, toolName, typeof metadata === 'string' ? metadata : JSON.stringify(metadata), source, AT, AT);
  return Number(result.lastInsertRowid);
}

function eventRows(): Array<Record<string, unknown> & { id: number; metadata: string }> {
  return getDb().prepare('SELECT * FROM events ORDER BY id').all() as ReturnType<typeof eventRows>;
}

function addRolloutRead(command: string): void {
  const db = getDb();
  db.prepare(`
    INSERT INTO browsing_sessions (id, agent, project, started_at, integration_mode)
    VALUES (?, 'codex', 'fixture', ?, 'codex-jsonl')
  `).run(SESSION, AT);
  const message = db.prepare(`
    INSERT INTO messages (session_id, ordinal, role, content, timestamp) VALUES (?, 0, 'assistant', '[]', ?)
  `).run(SESSION, AT);
  db.prepare(`
    INSERT INTO tool_calls (message_id, session_id, tool_name, input_json) VALUES (?, ?, 'exec', ?)
  `).run(message.lastInsertRowid, SESSION, JSON.stringify({ cmd: command }));
}

const sha256 = (input: string): string => createHash('sha256').update(input).digest('hex');

before(() => {
  initSchema();
});

beforeEach(() => {
  const db = getDb();
  assert.equal(fs.realpathSync.native(db.name), fs.realpathSync.native(dbPath));
  db.exec('DELETE FROM tool_calls; DELETE FROM messages; DELETE FROM browsing_sessions; DELETE FROM events; DELETE FROM sessions;');
  db.prepare("INSERT INTO sessions (id, agent_id, agent_type, project) VALUES (?, 'fixture', 'codex', 'fixture')").run(SESSION);
});

after(() => {
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('checks exact preview bytes and applies only metadata while preserving actual consumers', () => {
  const cmd = `${'echo x\n'.repeat(200)}cat ~/.agents/skills/alpha/SKILL.md`;
  const output = '📁'.repeat(256) + 'tail'.repeat(1_000);
  const preview = '📁'.repeat(250);
  const shellId = insertEvent('exec', { ...eventMetadata, success: true, arguments: { cmd }, output, content_preview: preview });
  const patchId = insertEvent('apply_patch', {
    ...eventMetadata, call_id: 'call-patch', input: { patch }, file_path: 'src/example.ts', lines_added: 2, lines_removed: 1,
  });
  const otherIds = [
    insertEvent('exec', { ...eventMetadata, arguments: { cmd }, output }, 'claude_code'),
    insertEvent('exec', { ...eventMetadata, arguments: { cmd }, output }, 'codex', 'api'),
    insertEvent('exec', { ...eventMetadata, otel_event_name: 'codex.tool_decision', arguments: { cmd }, output }),
  ];
  addRolloutRead(cmd);

  const before = eventRows();
  const skills = selectSkillInvocationOccurrences(getDb(), { agent: 'codex' });
  const usage = getUsageSummary({ agent: 'codex' });
  const monitor = getMonitorSessionWithEvents(SESSION).session;
  const transcript = getMonitorSessionTranscript(SESSION)?.entries;
  assert.ok(transcript);
  assert.equal(transcript[0].detail, preview);
  const longRead = skills.find(row => row.detectionSource === 'codex_otel');
  assert.ok(longRead?.commandFingerprint);
  assert.ok(skills.every(row => row.detectionSource === 'codex_otel'));
  assert.ok(usage.total_cost_usd > 0);
  assert.equal(monitor?.lines_added, 2);
  assert.equal(monitor?.lines_removed, 1);

  getDb().exec('BEGIN IMMEDIATE');
  let plan;
  try {
    plan = scrubOtelMetadata({ dbPath });
    assert.equal(plan.applied, false);
    assert.equal(plan.rows, 2);
    assert.equal(plan.db_path, fs.realpathSync.native(dbPath));
    assert.deepEqual(eventRows(), before);
  } finally {
    getDb().exec('ROLLBACK');
  }

  assert.deepEqual(scrubOtelMetadata({ dbPath }), plan);
  const applied = scrubOtelMetadata({ dbPath, expectDigest: plan.digest });
  assert.deepEqual(applied, { ...plan, applied: true });
  const after = eventRows();
  const oldStripped = before.map(({ metadata: _metadata, ...event }) => event);
  const newStripped = after.map(({ metadata: _metadata, ...event }) => event);
  assert.deepEqual(newStripped, oldStripped);
  for (const id of otherIds) {
    assert.deepEqual(after.find(row => row.id === id), before.find(row => row.id === id));
  }

  const beforeTargets = before.filter(row => row.id === shellId || row.id === patchId);
  const afterTargets = after.filter(row => row.id === shellId || row.id === patchId);
  const beforeBytes = beforeTargets.reduce((sum, row) => sum + Buffer.byteLength(row.metadata), 0);
  const afterBytes = afterTargets.reduce((sum, row) => sum + Buffer.byteLength(row.metadata), 0);
  assert.equal(plan.bytes_before, beforeBytes);
  assert.equal(plan.bytes_after, afterBytes);
  assert.equal(plan.bytes_reclaimable, beforeBytes - afterBytes);
  assert.ok(plan.bytes_reclaimable > 8_000);

  const hash = createHash('sha256').update(JSON.stringify(['otel-metadata-scrub-v1', plan.db_path]) + '\n');
  for (const [index, row] of beforeTargets.entries()) {
    hash.update(JSON.stringify([String(row.id), sha256(row.metadata), sha256(afterTargets[index].metadata)]) + '\n');
  }
  assert.equal(plan.digest, hash.digest('hex'));
  assert.deepEqual(plan.skipped, { invalid_metadata: 0, skill_evidence: 0, structured_metadata: 0 });
  assert.deepEqual(plan.next_commands, ['amon database compact --backup <path>']);

  const shell = JSON.parse(afterTargets[0].metadata);
  assert.deepEqual(shell, {
    ...eventMetadata, success: true, arguments: shell.arguments, output: '📁'.repeat(256),
    command_fingerprint: longRead.commandFingerprint,
    skill_reads: [{ commandFingerprint: longRead.commandFingerprint, skillNames: ['alpha'], wrapped: false }],
  });
  assert.ok(shell.arguments.cmd.length <= 1024);
  assert.match(shell.arguments.cmd, /~\/\.agents\/skills\/alpha\/SKILL\.md/);
  assert.deepEqual(JSON.parse(afterTargets[1].metadata), {
    ...eventMetadata, call_id: 'call-patch', file_path: 'src/example.ts', lines_added: 2, lines_removed: 1,
  });
  assert.deepEqual(selectSkillInvocationOccurrences(getDb(), { agent: 'codex' }), skills);
  assert.deepEqual(getUsageSummary({ agent: 'codex' }), usage);
  assert.deepEqual(getMonitorSessionWithEvents(SESSION).session, monitor);
  assert.deepEqual(getMonitorSessionTranscript(SESSION)?.entries, [
    { ...transcript[0], detail: '📁'.repeat(256) }, ...transcript.slice(1),
  ]);
  assert.equal(scrubOtelMetadata({ dbPath }).rows, 0);
});

test('scrubs legacy payloads and leaves ambiguous historical evidence intact', () => {
  const legacyId = insertEvent('apply_patch', {
    ...eventMetadata, payload: { input: JSON.stringify({ patch }), output: 'done'.repeat(300), call_id: 'nested-call' },
  });
  const ordinaryId = insertEvent('search', { ...eventMetadata, content_preview: 'search result', arguments: { query: 'fixture' } });
  const reserved = [
    insertEvent('exec', '{"otel_event_name":"codex.tool_result",'),
    insertEvent('exec', '["codex.tool_result"]'),
    insertEvent('shell_command', {
      ...eventMetadata, arguments: { cmd: `cat /${'a'.repeat(1024)}/alpha/SKILL.md` }, output: 'x'.repeat(2_000),
    }),
    insertEvent('exec', {
      ...eventMetadata, payload: { arguments: { cmd: 'cat /fixture/alpha/SKILL.md' } }, output: 'x'.repeat(2_000),
    }),
    insertEvent('search', { ...eventMetadata, output: { critical: 'retained' } }),
    insertEvent('search', { ...eventMetadata, output: '', content_preview: 'distinct legacy result' }),
    insertEvent('apply_patch', { ...eventMetadata, input: { patch: 'missing file marker' } }),
  ];
  const before = eventRows();
  const plan = scrubOtelMetadata({ dbPath });
  assert.equal(plan.rows, 2);
  assert.deepEqual(plan.skipped, { invalid_metadata: 2, skill_evidence: 2, structured_metadata: 3 });
  scrubOtelMetadata({ dbPath, expectDigest: plan.digest });
  const after = eventRows();
  for (const id of reserved) assert.deepEqual(after.find(row => row.id === id), before.find(row => row.id === id));
  assert.deepEqual(JSON.parse(after.find(row => row.id === legacyId)!.metadata), {
    ...eventMetadata, payload: { call_id: 'nested-call' }, output: 'done'.repeat(128),
    file_path: 'src/example.ts', lines_added: 2, lines_removed: 1,
  });
  assert.deepEqual(JSON.parse(after.find(row => row.id === ordinaryId)!.metadata), {
    ...eventMetadata, arguments: { query: 'fixture' }, output: 'search result',
  });
});

test('scrubs a long command whose full text reads no skill the same way ingest bounds it', () => {
  const steps = Array.from({ length: 90 }, (_, index) => `echo step${index}`).join(' && ');
  const command = `sed -n '1,200p' /example/skills/unread/SKILL.md && ${steps} && echo $(git rev-parse HEAD)`;
  const id = insertEvent('exec_command', { ...eventMetadata, arguments: { cmd: command }, output: 'x'.repeat(2_000) });
  const skills = selectSkillInvocationOccurrences(getDb(), { agent: 'codex' });
  assert.deepEqual(skills, []);

  const plan = scrubOtelMetadata({ dbPath });
  assert.deepEqual(plan.skipped, { invalid_metadata: 0, skill_evidence: 0, structured_metadata: 0 });
  assert.equal(plan.rows, 1);
  scrubOtelMetadata({ dbPath, expectDigest: plan.digest });

  const stored = JSON.parse(eventRows().find(row => row.id === id)!.metadata);
  assert.ok(stored.arguments.cmd.length <= 1024);
  assert.deepEqual(stored.skill_reads, []);
  assert.deepEqual(selectSkillInvocationOccurrences(getDb(), { agent: 'codex' }), skills);
});

test('a fault in a later write batch rolls back every metadata change and permits retry', () => {
  const largeField = 'ü'.repeat(600_000);
  const firstId = insertEvent('search', { ...eventMetadata, output: 'x'.repeat(2_000), retained: largeField });
  const secondId = insertEvent('search', { ...eventMetadata, output: 'y'.repeat(2_000) });
  const plan = scrubOtelMetadata({ dbPath });
  assert.equal(plan.rows, 2);
  const before = eventRows();
  getDb().exec(`
    CREATE TRIGGER scrub_test_failure BEFORE UPDATE OF metadata ON events
    WHEN NEW.id = ${secondId}
      AND (SELECT length(json_extract(metadata, '$.output')) FROM events WHERE id = ${firstId}) = 512
    BEGIN
      SELECT RAISE(ABORT, 'injected scrub failure');
    END;
  `);
  try {
    assert.throws(() => scrubOtelMetadata({ dbPath, expectDigest: plan.digest }), /injected scrub failure/);
    assert.deepEqual(eventRows(), before);
  } finally {
    getDb().exec('DROP TRIGGER scrub_test_failure');
  }
  assert.equal(scrubOtelMetadata({ dbPath, expectDigest: plan.digest }).applied, true);
  assert.equal(scrubOtelMetadata({ dbPath }).rows, 0);
});


test('changing metadata bytes without changing the candidate set invalidates a preview', () => {
  const id = insertEvent('search', { ...eventMetadata, output: 'x'.repeat(2_000) });
  const plan = scrubOtelMetadata({ dbPath });
  getDb().prepare("UPDATE events SET metadata = json_set(metadata, '$.output', ?) WHERE id = ?").run('y'.repeat(2_000), id);
  const before = eventRows();
  const updated = scrubOtelMetadata({ dbPath });
  assert.equal(updated.rows, plan.rows);
  assert.equal(updated.bytes_reclaimable, plan.bytes_reclaimable);
  assert.notEqual(updated.digest, plan.digest);
  assert.throws(() => scrubOtelMetadata({ dbPath, expectDigest: plan.digest }), /preview again/);
  assert.deepEqual(eventRows(), before);
  assert.equal(scrubOtelMetadata({ dbPath, expectDigest: updated.digest }).applied, true);
});

test('a trigger that changes an approved row in a later batch invalidates the write pass', () => {
  const firstId = insertEvent('search', { ...eventMetadata, output: 'x'.repeat(2_000), retained: 'ü'.repeat(600_000) });
  const secondId = insertEvent('search', { ...eventMetadata, output: 'y'.repeat(2_000) });
  const plan = scrubOtelMetadata({ dbPath });
  assert.equal(plan.rows, 2);
  const before = eventRows();
  getDb().exec(`
    CREATE TRIGGER scrub_change_later_row AFTER UPDATE OF metadata ON events
    WHEN NEW.id = ${firstId}
    BEGIN
      UPDATE events SET metadata = json_set(metadata, '$.output', hex(zeroblob(1000))) WHERE id = ${secondId};
    END;
  `);
  try {
    assert.throws(() => scrubOtelMetadata({ dbPath, expectDigest: plan.digest }), /preview again/);
    assert.deepEqual(eventRows(), before);
  } finally {
    getDb().exec('DROP TRIGGER scrub_change_later_row');
  }
  assert.equal(scrubOtelMetadata({ dbPath, expectDigest: plan.digest }).applied, true);
});

test('replaces stored Codex ciphertext with markers in tool arguments and quoted prompts', () => {
  const ciphertext = `gAAAAAB${'x'.repeat(120)}==`;
  const marker = { encrypted: true, bytes: ciphertext.length };
  const quote = `tool send_message call: {"target":"/root","message":"${ciphertext}"}`;
  const result = insertEvent('send_message', { ...eventMetadata, arguments: { target: '/root/review', message: ciphertext }, output: '' });
  const decision = insertEvent('spawn_agent', { ...eventMetadata, otel_event_name: 'codex.tool_decision', arguments: { task_name: 'review', message: ciphertext } });
  const prompt = insertEvent('', { otel_event_name: 'codex.user_prompt', message: `Review: ${quote}` });
  const truncated = insertEvent('', { _truncated: true, _original_bytes: 10_298, message: `Review: ${quote}` });
  const plain = insertEvent('exec', { ...eventMetadata, otel_event_name: 'codex.tool_decision', arguments: { cmd: 'ls' } });
  const response = insertEvent('', {
    otel_event_name: 'codex.response', text: `Sent: ${quote}`, content_preview: `Sent: ${quote}`,
    payload: { type: 'message_from_assistant', content: [{ type: 'output_text', text: `Sent: ${quote}` }] },
  });
  getDb().prepare("UPDATE events SET event_type = 'user_prompt', tool_name = NULL WHERE id IN (?, ?)").run(prompt, truncated);
  getDb().prepare("UPDATE events SET event_type = 'response', tool_name = NULL WHERE id = ?").run(response);
  const before = eventRows();

  const plan = scrubOtelMetadata({ dbPath });
  assert.deepEqual(plan.skipped, { invalid_metadata: 0, skill_evidence: 0, structured_metadata: 0 });
  assert.equal(plan.rows, 5);
  scrubOtelMetadata({ dbPath, expectDigest: plan.digest });
  const after = new Map(eventRows().map(row => [row.id, row]));
  const metadataOf = (id: number) => JSON.parse(after.get(id)!.metadata) as Record<string, unknown>;

  assert.deepEqual(metadataOf(result).arguments, { target: '/root/review', message: marker });
  assert.deepEqual(metadataOf(decision).arguments, { task_name: 'review', message: marker });
  const markedQuote = `Review: tool send_message call: {"target":"/root","message":"[encrypted, ${ciphertext.length} bytes]"}`;
  assert.equal(metadataOf(prompt).message, markedQuote);
  assert.equal(metadataOf(truncated).message, markedQuote);
  const markedSent = `Sent: ${markedQuote.slice('Review: '.length)}`;
  assert.deepEqual(metadataOf(response), {
    otel_event_name: 'codex.response', text: markedSent, content_preview: markedSent,
    payload: { type: 'message_from_assistant', content: [{ type: 'output_text', text: markedSent }] },
  });
  assert.equal(metadataOf(result).call_id, eventMetadata.call_id, 'provenance is kept');
  assert.deepEqual(after.get(plain), before.find(row => row.id === plain));
  assert.equal([...after.values()].some(row => row.metadata.includes('gAAAAA')), false);
  assert.equal(scrubOtelMetadata({ dbPath }).rows, 0, 'a second preview finds nothing left');
});

test('scrubs a tool result whose output and preview both quote ciphertext', () => {
  const ciphertext = `gAAAAAB${'y'.repeat(120)}==`;
  const output = `sent {"message":"${ciphertext}"} ok`;
  const id = insertEvent('exec', { ...eventMetadata, arguments: { cmd: 'cat log' }, output, content_preview: output });

  const plan = scrubOtelMetadata({ dbPath });
  assert.deepEqual(plan.skipped, { invalid_metadata: 0, skill_evidence: 0, structured_metadata: 0 });
  assert.equal(plan.rows, 1);
  scrubOtelMetadata({ dbPath, expectDigest: plan.digest });
  const stored = JSON.parse(eventRows().find(row => row.id === id)!.metadata) as Record<string, unknown>;
  assert.equal(stored.output, `sent {"message":"[encrypted, ${ciphertext.length} bytes]"} ok`);
  assert.equal('content_preview' in stored, false);
});
