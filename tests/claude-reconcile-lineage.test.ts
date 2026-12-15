import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, describe } from 'node:test';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-claude-lineage-'));
process.env.AGENTMONITOR_DB_PATH = path.join(tempDir, 'agentmonitor.db');

const { initSchema } = await import('../src/db/schema.js');
const { closeDb, getDb } = await import('../src/db/connection.js');
const { insertEvent } = await import('../src/db/queries.js');
const { repairClaudeImportUsage } = await import('../src/import/claude-usage-repair.js');
const { runImport } = await import('../src/import/index.js');
const { maintainSessionTraceSummary } = await import('../src/trace-quality/summary.js');
const { pricingRegistry } = await import('../src/pricing/index.js');
const { config } = await import('../src/config.js');

const MODEL = 'claude-sonnet-4-5-20250929';
const USAGE = { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 20_000, cache_creation_input_tokens: 3_000 };
const AT = '2026-01-05T10:00:00.000Z';

const hash = (value: string) => crypto.createHash('sha256').update(value).digest('hex').slice(0, 32);
const legacyId = (sessionId: string, index: number) => `import-cc-${hash(`claude-code:${sessionId}:${index}`)}`;
const uuidId = (uuid: string) => `import-ccu-${hash(`claude-code:uuid:${uuid}`)}`;

type Turn = { uuid: string; messageId: string; timestamp: string; usage?: typeof USAGE };

function claudeDirFor(name: string): string {
  const dir = path.join(tempDir, `claude-${name}`);
  fs.mkdirSync(path.join(dir, 'projects', '-synthetic-project'), { recursive: true });
  return dir;
}

function writeTranscript(claudeDir: string, sessionId: string, turns: Turn[]): string {
  const file = path.join(claudeDir, 'projects', '-synthetic-project', `${sessionId}.jsonl`);
  fs.writeFileSync(file, turns.map(turn => JSON.stringify({
    type: 'assistant',
    sessionId,
    uuid: turn.uuid,
    timestamp: turn.timestamp,
    message: {
      id: turn.messageId, role: 'assistant', model: MODEL, usage: turn.usage ?? USAGE,
      content: [{ type: 'text', text: 'done' }],
    },
  })).join('\n') + '\n');
  return file;
}

function seedRow(eventId: string, sessionId: string, timestamp = AT): void {
  const db = getDb();
  assert.equal(db.name, process.env.AGENTMONITOR_DB_PATH);
  insertEvent({
    event_id: eventId,
    session_id: sessionId,
    agent_type: 'claude_code',
    event_type: 'llm_response',
    status: 'success',
    tokens_in: USAGE.input_tokens,
    tokens_out: USAGE.output_tokens,
    cache_read_tokens: USAGE.cache_read_input_tokens,
    cache_write_tokens: USAGE.cache_creation_input_tokens,
    model: MODEL,
    client_timestamp: timestamp,
    metadata: {},
    source: 'import',
  }, { db });
}

function row(eventId: string) {
  return getDb().prepare(`
    SELECT session_id, tokens_in, tokens_out, cache_read_tokens, cache_write_tokens, cost_usd
    FROM events WHERE event_id = ?
  `).get(eventId) as {
    session_id: string; tokens_in: number; tokens_out: number;
    cache_read_tokens: number; cache_write_tokens: number; cost_usd: number;
  } | undefined;
}

function billed(sessions: string[]) {
  const marks = sessions.map(() => '?').join(', ');
  const events = getDb().prepare(`
    SELECT COALESCE(SUM(tokens_in), 0) AS tokens_in, COALESCE(SUM(tokens_out), 0) AS tokens_out,
           COALESCE(SUM(cost_usd), 0) AS cost_usd
    FROM events WHERE session_id IN (${marks}) AND agent_type = 'claude_code'
  `).get(...sessions) as { tokens_in: number; tokens_out: number; cost_usd: number };
  const summary = getDb().prepare(`
    SELECT COALESCE(SUM(tokens_in), 0) AS tokens_in, COALESCE(SUM(tokens_out), 0) AS tokens_out,
           COALESCE(SUM(cost_usd), 0) AS cost_usd
    FROM session_trace_summary WHERE session_id IN (${marks})
  `).get(...sessions) as { tokens_in: number; tokens_out: number; cost_usd: number };
  return { events, summary };
}

const LINE_COST = pricingRegistry.calculate(MODEL, {
  input: USAGE.input_tokens,
  output: USAGE.output_tokens,
  cacheRead: USAGE.cache_read_input_tokens,
  cacheWrite: USAGE.cache_creation_input_tokens,
}, AT)!;

function near(actual: number, expected: number, message?: string): void {
  assert.ok(Math.abs(actual - expected) < 1e-9, `${message ?? 'value'}: ${actual} != ${expected}`);
}

describe('reconciling a transcript after the usage repair', () => {
  before(() => {
    initSchema();
  });

  after(() => {
    closeDb();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function legacyOriginalUuidCopy(name: string) {
    const original = `${name}-original`;
    const resumed = `${name}-resumed`;
    const claudeDir = claudeDirFor(name);
    const copied: Turn = { uuid: `${name}-u0`, messageId: `${name}-m0`, timestamp: AT };
    writeTranscript(claudeDir, original, [copied]);
    writeTranscript(claudeDir, resumed, [
      copied,
      { uuid: `${name}-u1`, messageId: `${name}-m1`, timestamp: '2026-01-05T11:00:00.000Z' },
    ]);
    seedRow(legacyId(original, 0), original);
    seedRow(uuidId(`${name}-u0`), resumed);
    for (const sessionId of [original, resumed]) maintainSessionTraceSummary(sessionId);
    return { claudeDir, original, resumed, kept: legacyId(original, 0), copy: uuidId(`${name}-u0`) };
  }

  test('a re-import does not re-bill the copy the repair zeroed', () => {
    const { claudeDir, original, resumed, kept, copy } = legacyOriginalUuidCopy('rebill');
    const sessions = [original, resumed];
    near(billed(sessions).events.cost_usd, 2 * LINE_COST, 'before the repair the line bills twice');

    const repair = repairClaudeImportUsage(getDb(), { claudeDir, apply: true });
    assert.equal(repair.rows_deduplicated, 1);
    assert.equal(row(copy)!.tokens_in, 0);

    const preview = runImport({ source: 'claude-code', claudeDir, dryRun: true });
    const result = runImport({ source: 'claude-code', claudeDir });

    assert.equal(row(kept)!.tokens_in, USAGE.input_tokens, 'the original keeps the line');
    assert.deepEqual(row(copy), {
      session_id: resumed, tokens_in: 0, tokens_out: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 0,
    }, 'the resumed copy stays zeroed');
    const after = billed(sessions);
    assert.equal(after.events.tokens_in, 2 * USAGE.input_tokens, 'the copied line and the resumed turn, once each');
    near(after.events.cost_usd, 2 * LINE_COST, 'events');
    assert.equal(after.summary.tokens_in, after.events.tokens_in, 'the trace summary agrees with events');
    near(after.summary.cost_usd, after.events.cost_usd, 'summary');
    assert.deepEqual(
      [preview.totalEventsImported, preview.totalEventsRefreshed, preview.totalEventsRemoved],
      [result.totalEventsImported, result.totalEventsRefreshed, result.totalEventsRemoved],
      'the dry run reports what the import did',
    );

    const bumpPreview = runImport({ source: 'claude-code', claudeDir, parserVersion: 99, dryRun: true });
    const bump = runImport({ source: 'claude-code', claudeDir, parserVersion: 99 });
    assert.equal(bumpPreview.totalEventsRefreshed, 0, 'a parser upgrade previews no change to the repaired copy');
    assert.equal(bump.totalEventsRefreshed, 0, 'and makes none');
    assert.equal(row(copy)!.tokens_in, 0);
  });

  test('a copy the repair zeroed under its positional id is not re-billed when it is re-keyed', () => {
    const original = 'z-rekey-original';
    const resumed = 'a-rekey-resumed';
    const claudeDir = claudeDirFor('rekey');
    const copied: Turn = { uuid: 'rekey-u0', messageId: 'rekey-m0', timestamp: AT };
    writeTranscript(claudeDir, original, [copied]);
    writeTranscript(claudeDir, resumed, [copied, { uuid: 'rekey-u1', messageId: 'rekey-m1', timestamp: '2026-01-05T11:00:00.000Z' }]);
    seedRow(legacyId(original, 0), original);
    seedRow(legacyId(resumed, 0), resumed);
    seedRow(legacyId(resumed, 1), resumed, '2026-01-05T11:00:00.000Z');
    for (const sessionId of [original, resumed]) maintainSessionTraceSummary(sessionId);

    assert.equal(repairClaudeImportUsage(getDb(), { claudeDir, apply: true }).rows_deduplicated, 1);
    runImport({ source: 'claude-code', claudeDir });

    const after = billed([original, resumed]);
    assert.equal(after.events.tokens_in, 2 * USAGE.input_tokens);
    assert.equal(after.summary.tokens_in, after.events.tokens_in);
    assert.equal(repairClaudeImportUsage(getDb(), { claudeDir, apply: false }).rows_corrected, 0,
      'the import left nothing for the repair to undo');
  });

  test('a date-scoped re-import does not re-bill the zeroed copy either', () => {
    const { claudeDir, original, resumed, copy } = legacyOriginalUuidCopy('scoped');
    repairClaudeImportUsage(getDb(), { claudeDir, apply: true });

    runImport({ source: 'claude-code', claudeDir, from: new Date('2026-01-01T00:00:00Z') });

    assert.equal(row(copy)!.tokens_in, 0);
    assert.equal(billed([original, resumed]).events.tokens_in, 2 * USAGE.input_tokens);
  });

  test('a date-scoped re-import still brings a partly written turn up to its final usage', () => {
    const sessionId = 'scoped-partial';
    const claudeDir = claudeDirFor(sessionId);
    writeTranscript(claudeDir, sessionId, [{ uuid: 'scoped-partial-u0', messageId: 'scoped-partial-m0', timestamp: AT }]);
    seedRow(uuidId('scoped-partial-u0'), sessionId);
    getDb().prepare('UPDATE events SET tokens_out = 1 WHERE event_id = ?').run(uuidId('scoped-partial-u0'));

    const result = runImport({ source: 'claude-code', claudeDir, from: new Date('2026-01-01T00:00:00Z') });

    assert.equal(result.totalEventsRefreshed, 1);
    assert.equal(row(uuidId('scoped-partial-u0'))!.tokens_out, USAGE.output_tokens);
  });

  test('a store the old import re-inflated is recovered by running the repair again', () => {
    const { claudeDir, original, resumed, copy } = legacyOriginalUuidCopy('reinflated');
    const sessions = [original, resumed];
    repairClaudeImportUsage(getDb(), { claudeDir, apply: true });
    runImport({ source: 'claude-code', claudeDir });
    getDb().prepare(`
      UPDATE events SET tokens_in = ?, tokens_out = ?, cache_read_tokens = ?, cache_write_tokens = ?,
        cost_usd = ?, cost_source = 'estimated'
      WHERE event_id = ?
    `).run(USAGE.input_tokens, USAGE.output_tokens, USAGE.cache_read_input_tokens,
      USAGE.cache_creation_input_tokens, LINE_COST, copy);
    maintainSessionTraceSummary(resumed);
    near(billed(sessions).events.cost_usd, 3 * LINE_COST, 'the copied line bills twice again');

    const again = repairClaudeImportUsage(getDb(), { claudeDir, apply: true });

    assert.equal(again.rows_deduplicated, 1);
    const repaired = billed(sessions);
    near(repaired.events.cost_usd, 2 * LINE_COST, 'events');
    near(repaired.summary.cost_usd, 2 * LINE_COST, 'summary');

    fs.appendFileSync(path.join(claudeDir, 'projects', '-synthetic-project', `${resumed}.jsonl`), JSON.stringify({
      type: 'user', sessionId: resumed, uuid: 'reinflated-u2', timestamp: '2026-01-05T12:00:00.000Z',
      message: { role: 'user', content: 'more' },
    }) + '\n');
    runImport({ source: 'claude-code', claudeDir });
    near(billed(sessions).events.cost_usd, 2 * LINE_COST, 'an append to the resumed transcript keeps it repaired');
  });

  test('a zeroed copy is billed when no other stored copy of its line bills', () => {
    const { claudeDir, original, resumed, kept, copy } = legacyOriginalUuidCopy('none-billing');
    getDb().prepare(`
      UPDATE events SET tokens_in = 0, tokens_out = 0, cache_read_tokens = 0, cache_write_tokens = 0, cost_usd = 0
      WHERE event_id IN (?, ?)
    `).run(kept, copy);
    for (const sessionId of [original, resumed]) maintainSessionTraceSummary(sessionId);

    runImport({ source: 'claude-code', claudeDir });

    const after = billed([original, resumed]);
    assert.equal(after.events.tokens_in, 2 * USAGE.input_tokens, 'the copied line and the resumed turn, once each');
    near(after.events.cost_usd, 2 * LINE_COST, 'events');
    assert.equal(after.summary.tokens_in, after.events.tokens_in);
  });

  test('a zeroed copy the repair can no longer rank stays as stored', () => {
    const original = 'reused-original';
    const resumed = 'reused-resumed';
    const claudeDir = claudeDirFor('reused');
    const copied: Turn = { uuid: 'reused-u0', messageId: 'reused-m0', timestamp: AT };
    writeTranscript(claudeDir, original, [copied, { uuid: 'reused-u2', messageId: 'reused-m2', timestamp: '2026-01-05T12:00:00.000Z' }]);
    writeTranscript(claudeDir, resumed, [copied, { uuid: 'reused-u1', messageId: 'reused-m1', timestamp: '2026-01-05T11:00:00.000Z' }]);
    seedRow(legacyId(original, 0), original);
    seedRow(uuidId('reused-u0'), resumed);
    getDb().prepare('UPDATE events SET tokens_in = 0, tokens_out = 0, cache_read_tokens = 0, cache_write_tokens = 0, cost_usd = 0 WHERE event_id = ?')
      .run(uuidId('reused-u0'));
    assert.equal(repairClaudeImportUsage(getDb(), { claudeDir, apply: false }).rows_ambiguous, 1,
      'the original was used again after the resume, so the repair ranks neither copy');

    runImport({ source: 'claude-code', claudeDir });

    assert.equal(row(uuidId('reused-u0'))!.tokens_in, 0, 'the copy is not billed a second time');
    assert.equal(row(legacyId(original, 0))!.tokens_in, USAGE.input_tokens);
  });

  test('a zeroed uuid copy stays as stored when the transcripts disagree on the line', () => {
    const original = 'disagree-original';
    const resumed = 'disagree-resumed';
    const claudeDir = claudeDirFor('disagree');
    const copied: Turn = { uuid: 'disagree-u0', messageId: 'disagree-m0', timestamp: AT };
    writeTranscript(claudeDir, original, [{ ...copied, usage: { ...USAGE, output_tokens: 900 } }]);
    writeTranscript(claudeDir, resumed, [copied, { uuid: 'disagree-u1', messageId: 'disagree-m1', timestamp: '2026-01-05T11:00:00.000Z' }]);
    seedRow(legacyId(original, 0), original);
    seedRow(uuidId('disagree-u0'), resumed);
    getDb().prepare('UPDATE events SET tokens_in = 0, tokens_out = 0, cache_read_tokens = 0, cache_write_tokens = 0, cost_usd = 0 WHERE event_id = ?')
      .run(uuidId('disagree-u0'));
    const preview = repairClaudeImportUsage(getDb(), { claudeDir, apply: false });
    assert.equal(preview.rows_deduplicated, 0, 'the copies disagree, so the repair ranks neither');

    runImport({ source: 'claude-code', claudeDir });

    assert.equal(row(uuidId('disagree-u0'))!.tokens_in, 0, 'the copy is not billed a second time');
    assert.equal(row(legacyId(original, 0))!.tokens_in, USAGE.input_tokens, 'the original still bills the line');
  });

  test('an import that overrides the configured exclusions ranks copies over the transcripts it imports', () => {
    const { claudeDir, original, resumed, kept, copy } = legacyOriginalUuidCopy('override');
    const configured = config.sync.excludePatterns;
    config.sync.excludePatterns = [`${original}.jsonl`];
    try {
      const repair = repairClaudeImportUsage(getDb(), { claudeDir, apply: true, excludePatterns: [] });
      assert.equal(repair.rows_deduplicated, 1);

      runImport({ source: 'claude-code', claudeDir, excludePatterns: [], parserVersion: 99 });
    } finally {
      config.sync.excludePatterns = configured;
    }

    assert.equal(row(kept)!.tokens_in, USAGE.input_tokens, 'the original keeps the line');
    assert.equal(row(copy)!.tokens_in, 0, 'the resumed copy stays zeroed');
    near(billed([original, resumed]).events.cost_usd, 2 * LINE_COST, 'the copied line and the resumed turn, once each');
  });

  test('a zeroed row that is the only stored copy of its line is still billed', () => {
    const original = 'sole-original';
    const resumed = 'sole-resumed';
    const claudeDir = claudeDirFor('sole');
    const copied: Turn = { uuid: 'sole-u0', messageId: 'sole-m0', timestamp: AT };
    writeTranscript(claudeDir, original, [copied]);
    writeTranscript(claudeDir, resumed, [copied, { uuid: 'sole-u1', messageId: 'sole-m1', timestamp: '2026-01-05T11:00:00.000Z' }]);
    seedRow(uuidId('sole-u0'), resumed);
    getDb().prepare(`
      UPDATE events SET tokens_in = 0, tokens_out = 0, cache_read_tokens = 0, cache_write_tokens = 0, cost_usd = 0
      WHERE event_id = ?
    `).run(uuidId('sole-u0'));

    runImport({ source: 'claude-code', claudeDir });

    assert.equal(row(uuidId('sole-u0'))!.tokens_in, USAGE.input_tokens, 'no other row bills the line');
    near(row(uuidId('sole-u0'))!.cost_usd, LINE_COST, 'cost');
  });

  test('a stale usage value on a line that is not a copy is still corrected', () => {
    const sessionId = 'stale-own';
    const claudeDir = claudeDirFor(sessionId);
    writeTranscript(claudeDir, sessionId, [{ uuid: 'stale-u0', messageId: 'stale-m0', timestamp: AT }]);
    seedRow(uuidId('stale-u0'), sessionId);
    getDb().prepare('UPDATE events SET tokens_in = 0, tokens_out = 0, cache_read_tokens = 0, cache_write_tokens = 0, cost_usd = 0 WHERE event_id = ?')
      .run(uuidId('stale-u0'));

    runImport({ source: 'claude-code', claudeDir });

    assert.equal(row(uuidId('stale-u0'))!.tokens_out, USAGE.output_tokens);
  });
});
