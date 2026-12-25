import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import test, { after, before } from 'node:test';
import type * as FormatterModule from '../src/cli/formatters/drift.js';
import type { DriftTriageReport } from '../src/drift/triage.js';

class CaptureStream extends Writable {
  output = '';
  override _write(chunk: Buffer | string, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.output += chunk.toString();
    callback();
  }
}

async function runCli(args: string[]) {
  const { main } = await import('../src/cli.js');
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const result = await main(['/usr/local/bin/node', '/repo/dist/cli.js', ...args], { stdout, stderr });
  return { ...result, stdout: stdout.output, stderr: stderr.output };
}

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmonitor-cli-drift-'));
const dbPath = path.join(tempDir, 'agentmonitor.db');
const transcript = path.join(tempDir, 'claude', 'projects', 'p', 'held.jsonl');
process.env.AGENTMONITOR_DB_PATH = dbPath;
let formatter: typeof FormatterModule;

before(async () => {
  const { initSchema } = await import('../src/db/schema.js');
  const { getDb } = await import('../src/db/connection.js');
  const { replaceSourceObservations } = await import('../src/drift/store.js');
  const { SourceTally, addClaudeLine } = await import('../src/drift/tally.js');
  formatter = await import('../src/cli/formatters/drift.js');
  const db = getDb();
  assert.equal(path.resolve(db.name), path.resolve(dbPath));
  initSchema(db);
  const lines = [
    { type: 'assistant', version: '2.1.400', timestamp: '2026-12-01T10:00:00.000Z', cwd: '/work', message: { id: 'm', model: 'x', usage: { input_tokens: 1, output_tokens: 1 } } },
    { type: 'brand-new', version: '2.1.400', timestamp: '2026-12-01T10:00:01.000Z', detail: 'SECRET-VALUE', state: { mode: 'SECRET-MODE' } },
  ].map(line => JSON.stringify(line));
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, `${lines.join('\n')}\n`);
  const tally = new SourceTally();
  for (const line of lines) addClaudeLine(tally, line);
  replaceSourceObservations(db, { key: transcript, harness: 'claude', fingerprint: 'f', tallyVersion: 3, talliedAt: '2026-12-01T11:00:00.000Z' }, tally.rows());
});

after(async () => {
  const { closeDb } = await import('../src/db/connection.js');
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('drift report --json gives each finding with what explains it', async () => {
  const { stdout, exitCode } = await runCli(['drift', 'report', '--json']);

  assert.equal(exitCode, 0);
  const report = JSON.parse(stdout) as DriftTriageReport;
  assert.equal(report.collected, true);
  assert.deepEqual(report.findings.map(finding => [finding.signal, finding.harness]), [['unknown_record_kind', 'claude']]);
  const [finding] = report.findings;
  assert.ok(finding.signal === 'unknown_record_kind');
  assert.equal(finding.explanation.recent_sources[0].path, transcript);
  assert.deepEqual(finding.explanation.record?.objects.map(object => object.at), ['', 'state']);
  assert.deepEqual(report.accepted, []);
  assert.deepEqual(report.known_unused.map(review => [review.harness, review.grown]), [['claude', []]]);
  assert.ok(!stdout.includes('SECRET'));
});

test('drift report prints the finding, its evidence and what to do, and no value from a record', async () => {
  const { stdout, exitCode } = await runCli(['drift', 'report']);

  assert.equal(exitCode, 0);
  assert.match(stdout, /^Harness drift: 1 open finding, 0 accepted falls, 0 known-unused kinds grown\n/);
  assert.match(stdout, /1\. claude: unknown record kind "brand-new"\n {3}1 record in 1 source, since 2\.1\.400, first seen 2026-12-01T10:00:01\.000Z/);
  assert.ok(stdout.includes(`     ${transcript} (1 record, last 2026-12-01T10:00:01.000Z, in 2.1.400)`));
  assert.match(stdout, /Beside it in the sources that hold it: assistant \(1\)/);
  assert.ok(stdout.includes(`   One record (${transcript}):\n     (record): type:string, version:string, timestamp:string, detail:string, state:object\n     state: mode:string\n`));
  assert.match(stdout, /Next: check what it holds, then list it in src\/parser\/record-types\.ts/);
  assert.match(stdout, /ACCEPTED FALLS \(src\/drift\/dispositions\.ts\)\n {2}none\n/);
  assert.match(stdout, /claude: \d+ entries, 0 not reviewed in six months, 0 grown/);
  assert.match(stdout, /Check it before pasting it anywhere public\.\n$/);
  assert.ok(!stdout.includes('SECRET'));
});

test('drift report refuses an argument it does not take', async () => {
  const { exitCode, stderr } = await runCli(['drift', 'report', 'everything']);

  assert.notEqual(exitCode, 0);
  assert.match(stderr, /Unexpected argument: everything/);
});

const shape = (file: string, key: string) => ({ path: file, objects: [{ at: '', keys: [{ key: 'type', type: 'string' as const }], unlisted: 2 }, { at: 'message', keys: [{ key, type: 'object' as const }], unlisted: 0 }] });
const fallen: DriftTriageReport = {
  collected: true,
  findings: [{
    harness: 'claude', signal: 'yield_drop', yield: 'assistant.usage', label: 'assistant turns that carry token usage',
    first_seen_version: '2.1.301', first_seen_at: '2026-12-01T10:00:00.000Z', rate: 9 / 70, baseline_rate: 1, opportunities: 70,
    explanation: {
      versions: [{ version: '2.1.301', opportunities: 70, hits: 9, rate: 9 / 70 }],
      margin: 0.1,
      sources: { judged: 4, short: 3 },
      compared_with: 'baseline_versions',
      kinds: [{ kind: 'system', short_share: 1, other_share: 0.25 }],
      recent_short_sources: [{ path: '/t/new-3.jsonl', records: 21, last_seen_at: '2026-12-03T12:00:00.000Z', opportunities: 20, hits: 0 }],
      records: { missed: shape('/t/new-3.jsonl', 'token_usage'), carried: null, note: 'no record that carried it is left on disk' },
    },
  }, {
    harness: 'claude', signal: 'transcripts_missing', live_source: 'hook', first_seen_version: null, first_seen_at: '2026-12-02T08:00:00.000Z',
    sessions: 6, with_transcript: 2,
    explanation: { sessions: [{ session_id: 'session-1', began_at: '2026-12-02T08:00:00.000Z', last_event_at: '2026-12-02T08:05:00.000Z' }] },
  }],
  accepted: [
    { harness: 'claude', yield: 'record.cwd', since_version: '2.1.290', reason: 'Dropped upstream.', accepted_on: '2026-12-20', label: 'l', state: 'in_effect', at_version: '2.1.291', can_fall_again: false },
    { harness: 'codex', yield: 'record.timestamp', since_version: '0.150.0', reason: 'Gone.', accepted_on: '2026-12-21', label: 'l', state: 'no_fall', at_version: '0.150.0', can_fall_again: null },
    { harness: 'codex', yield: 'nope', since_version: '0.151.0', reason: 'Typo.', accepted_on: '2026-12-22', label: null, state: 'not_judged', at_version: null, can_fall_again: null },
  ],
  known_unused: [{
    harness: 'claude', known_unused: 30, not_reviewed_in_six_months: 2,
    grown: [{ kind: 'attachment', note: 'harness context attachments', reviewed: '2026-06-30', share_before: 0.037, share_after: 0.12, records_before: 20, records_after: 120, sources_after: 3 }],
  }],
};

test('a fallen signal is printed with its versions, the kinds that set the short sources apart, both records and how to accept it', () => {
  const text = formatter.formatDriftTriage(fallen);

  assert.match(text, /^Harness drift: 2 open findings, 3 accepted falls, 1 known-unused kind grown\n/);
  assert.match(text, /1\. claude: assistant turns that carry token usage fell to 12\.9% \(was 100%\)\n {3}Signal assistant\.usage, since 2\.1\.301, first seen 2026-12-01T10:00:00\.000Z; flagged past 10% below the share before/);
  assert.match(text, /By version: 2\.1\.301 9\/70 \(12\.9%\)/);
  assert.match(text, /3 of 4 sources judged there fall short\.\n {3}Against the sources of the versions before the fall, the short sources differ in:\n {5}system: in 100% of the short sources, 25% of the others/);
  assert.match(text, /Short sources, newest first:\n {5}\/t\/new-3\.jsonl \(0\/20, last 2026-12-03T12:00:00\.000Z\)/);
  assert.match(text, /A record that missed it \(\/t\/new-3\.jsonl\):\n {5}\(record\): type:string, 2 keys not shown\n {5}message: token_usage:object/);
  assert.ok(!text.includes('A record that carried it'));
  assert.match(text, /Not shown: no record that carried it is left on disk\./);
  assert.match(text, /accept the fall in src\/drift\/dispositions\.ts with since_version "2\.1\.301"\./);
});

test('missing transcripts are printed with their sessions and cannot be accepted', () => {
  const text = formatter.formatDriftTriage(fallen);

  assert.match(text, /\n2\. claude: 2 of the last 6 sessions reported by hook events have a transcript\n {3}Sessions with none, newest first:\n {5}session-1 \(began 2026-12-02T08:00:00\.000Z, last event 2026-12-02T08:05:00\.000Z\)/);
  assert.match(text, /This finding cannot be accepted\./);
});

test('each accepted fall says what it came to here, and a grown kind says how far', () => {
  const text = formatter.formatDriftTriage(fallen);

  assert.match(text, / {2}claude record\.cwd since 2\.1\.290, applied at 2\.1\.291, accepted 2026-12-20: in effect here; the accepted share is too low for a further fall to be flagged until it recovers\. Dropped upstream\./);
  assert.match(text, / {2}codex record\.timestamp since 0\.150\.0, accepted 2026-12-21: no fall here; remove the entry once the report on every host says the same\. Gone\./);
  assert.match(text, / {2}codex nope \(not a signal this build counts\) since 0\.151\.0, accepted 2026-12-22: not judged here/);
  assert.match(text, / {2}claude: 30 entries, 2 not reviewed in six months, 1 grown\n {4}attachment: 3\.7% of records before 2026-06-30, 12% since \(20 then, 120 in 3 sources since\)\. Filed as: harness context attachments/);
  assert.match(text, /Next: look at what a grown kind now holds/);
});

test('a store with nothing tallied says so, and control characters from a transcript are not printed', () => {
  const text = formatter.formatDriftTriage({
    collected: false, accepted: [], known_unused: [],
    findings: [{
      harness: 'claude', signal: 'unknown_record_kind', record_kind: 'odd\u001b[31mkind', first_seen_version: null, first_seen_at: null, records: 1, sources: 1,
      explanation: { recent_sources: [], beside: [], record: null, record_note: 'the sources that held it are no longer on disk' },
    }],
  });

  assert.match(text, /Nothing is tallied yet/);
  assert.match(text, /unknown record kind "oddkind"\n {3}1 record in 1 source, since a version no record names\n/);
  assert.match(text, /No record shown: the sources that held it are no longer on disk\./);
  assert.match(text, /KNOWN-UNUSED KINDS \(src\/parser\/record-types\.ts\)\n {2}none tallied/);
});
