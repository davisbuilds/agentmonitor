import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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
      accept_at_version: '2.1.302',
      margin: 0.1,
      sources: { judged: 4, short: 3 },
      compared_with: 'baseline_versions',
      kinds: [{ kind: 'system', short_share: 1, other_share: 0.25 }],
      recent_short_sources: [{ path: '/t/new-3.jsonl', records: 21, last_seen_at: '2026-12-03T12:00:00.000Z', opportunities: 20, hits: 0 }],
      records: { missed: shape('/t/new-3.jsonl', 'token_usage'), carried: null, note: 'no record that carried it is shown: of the 2 sources tried, 2 are no longer on disk' },
    },
  }, {
    harness: 'claude', signal: 'transcripts_missing', live_source: 'hook', first_seen_version: null, first_seen_at: '2026-12-02T08:00:00.000Z',
    sessions: 6, with_transcript: 2,
    explanation: { sessions: [{ session_id: 'session-1', began_at: '2026-12-02T08:00:00.000Z', last_event_at: '2026-12-02T08:05:00.000Z' }] },
  }],
  accepted: [
    { harness: 'claude', yield: 'record.cwd', since_version: '2.1.290', reason: 'Dropped upstream.', accepted_on: '2026-12-20', label: 'l', state: 'in_effect', at_version: '2.1.291', rate: 0.031, through_version: '2.1.293', can_fall_again: false },
    { harness: 'claude', yield: 'assistant.model', since_version: '2.1.295', reason: 'Renamed.', accepted_on: '2026-12-23', label: 'l', state: 'in_effect', at_version: '2.1.295', rate: 0.4, through_version: '2.1.295', can_fall_again: true },
    { harness: 'claude', yield: 'record.timestamp', since_version: '2.1.299', reason: 'Too new.', accepted_on: '2026-12-24', label: 'l', state: 'in_effect', at_version: '2.1.299', rate: null, through_version: null, can_fall_again: null },
    { harness: 'codex', yield: 'record.timestamp', since_version: '0.150.0', reason: 'Gone.', accepted_on: '2026-12-21', label: 'l', state: 'no_fall', at_version: '0.150.0', rate: null, through_version: null, can_fall_again: null },
    { harness: 'codex', yield: 'nope', since_version: '0.151.0', reason: 'Typo.', accepted_on: '2026-12-22', label: null, state: 'not_judged', at_version: null, rate: null, through_version: null, can_fall_again: null },
  ],
  known_unused: [{
    harness: 'claude', known_unused: 30, not_reviewed_in_six_months: 2,
    grown: [{ kind: 'attachment', note: 'harness context attachments', reviewed: '2026-06-30', share_before: 0.037, share_after: 0.12, records_before: 20, records_after: 120, sources_after: 3 }],
  }],
  discards: [],
  discards_unjudged: 0,
  new_versions: [
    { harness: 'claude', read_through: '2.1.340', versions: ['2.1.341', '2.1.345', '2.1.352'] },
    { harness: 'codex', read_through: null, versions: ['0.179.0'] },
  ],
};

const dropped = (name: string, outcome: 'unmapped' | 'refused', records: number, share: number, known = false) => ({
  name, outcome, records, share, first_seen_day: '2026-12-20', first_seen_version: '0.180.0', last_seen_day: '2026-12-25',
  known, note: known ? 'A timing.' : null, material: false,
});
const discarded = (
  harness: 'codex' | 'claude' | 'other', channel: 'otel_log' | 'otel_metric' | 'event_post', name: string,
  outcome: 'unmapped' | 'refused' | 'no_session' | 'untyped',
) => ({
  harness, signal: 'discarded_input' as const, channel, name, outcome,
  first_seen_version: null, first_seen_at: '2026-12-24', records: 60, share: 0.5, window_days: 14, explanation: { versions: [], beside: [] },
});

test('dropped input is printed with what arrives beside it, what to change, and the totals of each channel', () => {
  const text = formatter.formatDriftTriage({
    collected: false, accepted: [], known_unused: [], new_versions: [{ harness: 'claude', read_through: '2.1.352', versions: [] }],
    findings: [{
      harness: 'codex', signal: 'discarded_input', channel: 'otel_log', name: 'codex.tool_outcome', outcome: 'unmapped',
      first_seen_version: '0.180.0', first_seen_at: '2026-12-20', records: 300, share: 0.214, window_days: 14,
      explanation: {
        versions: [{ version: null, records: 5 }, { version: '0.180.0', records: 295 }],
        beside: [
          { name: 'codex.tool_result', outcome: 'mapped', records: 40, share: 0.03, first_seen_day: '2026-10-01' },
          { name: 'codex.sse_event:keep\nalive', outcome: 'unmapped', records: 9, share: 0.006, first_seen_day: '2026-12-22' },
        ],
      },
    }, discarded('other', 'event_post', 'tool_use:tokens_in', 'refused')],
    discards: [{
      harness: 'codex', channel: 'otel_log', window_days: 14, records: 2400, mapped: 700, skipped: 1000, discarded: 700, known_discarded: 380, unlisted_discards: 71,
      discards: [
        { ...dropped('codex.tool_outcome', 'unmapped', 300, 0.214), material: true },
        ...Array.from({ length: 7 }, (_, index) => dropped(`codex.rare_${index}`, 'unmapped', 20 - index, 0.014)),
        dropped('codex.startup_phase', 'unmapped', 80, 0.057, true),
      ],
    }],
    discards_unjudged: 12,
  });

  assert.match(text, /^Harness drift: 2 open findings/);
  assert.match(text, /1\. codex: OTEL log event "codex\.tool_outcome" is dropped: no parser maps it\n {3}300 records in the last 14 days, 21\.4% of what codex sent there apart from what is skipped on purpose; counted since 0\.180\.0, first seen 2026-12-20 or earlier\n {3}By version: none named 5, 0\.180\.0 295\n {3}Beside it on the same channel:\n {5}codex\.tool_result: 40 mapped \(3%\), since 2026-10-01\n {5}codex\.sse_event:keep alive: 9 not mapped \(0\.6%\), since 2026-12-22\n {3}Next: if a mapped name beside it stopped as this one began, it was renamed: map it in src\/otel\/parser\.ts\. If nothing uses it, list it in src\/otel\/known-unused\.ts\.\n {3}Only names are stored, so there is no record to show\. It clears when the server restarts on a build that maps or lists it\./);
  assert.match(text, /2\. other: event post "tool_use:tokens_in" is refused by the ingest contract\n {3}60 records in the last 14 days.*counted since a version no record names, first seen 2026-12-24 or earlier\n {3}Nothing else arrived on the channel\.\n {3}Next: the name is the event type and the field the contract refused\. Fix the hook that posts it, or the contract in src\/contracts\/event-contract\.ts\.\n {3}Only names are stored, so there is no record to show\. It clears within two days of the last refusal\./);
  assert.match(text, /DROPPED INPUT \(known names: src\/otel\/known-unused\.ts\)\n {2}codex OTEL log events: 2400 records in 14 days, 700 mapped, 1000 skipped on purpose, 700 dropped or misread \(380 under known names\)\n {4}codex\.rare_0: 20 not mapped \(1\.4%\), not material\n(?: {4}codex\.rare_[1-4]: .*\n){4} {4}74 more names not shown; `--json` lists up to 50 for each channel\n {2}12 records in the window were counted by a server running another build's mapping and are not judged\. If the server has not restarted since the last build, restart it\.\n\nNEW VERSIONS \(release notes read: src\/drift\/dispositions\.ts\)\n {2}claude: release notes read through 2\.1\.352, and no newer version seen\n\nThis report names/);
});

test('a count beside a name reads as a sentence for each outcome', () => {
  const text = formatter.formatDriftTriage({
    collected: true, accepted: [], known_unused: [], new_versions: [], findings: [], discards_unjudged: 0,
    discards: [{
      harness: 'codex', channel: 'otel_log', window_days: 14, records: 400, mapped: 380, skipped: 0, discarded: 20, known_discarded: 0, unlisted_discards: 0,
      discards: [
        dropped('codex.api_request:responses', 'no_session', 9, 0.022), dropped('codex.tool_outcome', 'unmapped', 6, 0.015),
        dropped('codex.usage:reasoning', 'untyped', 3, 0.008), dropped('codex.tool_result:tokens_in', 'refused', 2, 0.005),
      ],
    }],
  });

  assert.match(text, /\n {4}codex\.api_request:responses: 9 with no session \(2\.2%\), not material\n {4}codex\.tool_outcome: 6 not mapped \(1\.5%\), not material\n {4}codex\.usage:reasoning: 3 of an unknown token type \(0\.8%\), not material\n {4}codex\.tool_result:tokens_in: 2 refused \(0\.5%\), not material\n/);
});

test('names the report does not print are all counted as not shown, known ones included', () => {
  const text = formatter.formatDriftTriage({
    collected: true, accepted: [], known_unused: [], new_versions: [], findings: [], discards_unjudged: 0,
    discards: [{
      harness: 'codex', channel: 'otel_metric', window_days: 14, records: 1200, mapped: 0, skipped: 0, discarded: 1200, known_discarded: 1200, unlisted_discards: 70,
      discards: Array.from({ length: 50 }, (_, index) => dropped(`codex.n${index}`, 'unmapped', 10, 0.008, true)),
    }],
  });

  assert.match(text, /1200 dropped or misread \(1200 under known names\)\n {4}120 more names not shown; `--json` lists up to 50 for each channel\n/);
});

test('each way input is lost says what happened to it and what to change', () => {
  const text = formatter.formatDriftTriage({
    collected: true, accepted: [], known_unused: [], new_versions: [], discards: [], discards_unjudged: 0,
    findings: [
      discarded('other', 'otel_log', '(protobuf)', 'refused'), discarded('other', 'otel_metric', '(unreadable)', 'refused'),
      discarded('other', 'event_post', '(too_large)', 'refused'), discarded('claude', 'otel_log', 'claude_code.api_request', 'refused'),
      discarded('claude', 'otel_metric', 'claude_code.token.usage:reasoning', 'untyped'), discarded('claude', 'otel_metric', 'claude_code.token.usage', 'no_session'),
      discarded('codex', 'otel_log', 'codex.api_request', 'no_session'), discarded('codex', 'otel_log', '(other)', 'unmapped'),
      discarded('codex', 'otel_log', '(unnamed)', 'unmapped'), discarded('codex', 'otel_metric', 'codex.memory.startup:histogram', 'unmapped'),
      discarded('codex', 'otel_log', '(unnamed):codex_otel.log_only', 'unmapped'), discarded('codex', 'otel_log', 'codex.api_request:responses', 'no_session'),
      discarded('codex', 'otel_log', '(unnamed):codex_otel.log_only', 'no_session'), discarded('codex', 'otel_log', '(unnamed)', 'no_session'),
      discarded('codex', 'otel_log', 'codex.api_request:other', 'no_session'),
    ],
  });
  const lines = text.split('\n');
  const said = (index: number) => [lines.find(line => line.startsWith(`${index}. `))?.replace(/^\d+\. \w+: /, ''), lines[lines.findIndex(line => line.startsWith(`${index}. `)) + 3]?.trim()];

  assert.deepEqual(said(1), ['OTEL log event "(protobuf)" is refused: protobuf is not read', 'Next: set OTEL_EXPORTER_OTLP_PROTOCOL=http/json where the sender is configured.']);
  assert.deepEqual(said(2), ['OTEL metric "(unreadable)" is refused: nothing in the body could be read', 'Next: compare what the sender posts with what the route reads: JSON holding a resourceLogs, resourceMetrics or events list.']);
  assert.deepEqual(said(3), ['event post "(too_large)" is refused: the body is over the size limit', 'Next: lower the batch size where the sender is configured.']);
  assert.deepEqual(said(4), ['OTEL log event "claude_code.api_request" is refused by the ingest contract', 'Next: a value it carries is one the ingest contract refuses, and the server log names the field. Fix how src/otel/parser.ts reads it.']);
  assert.deepEqual(said(5), ['OTEL metric "claude_code.token.usage:reasoning" is stored as input tokens: its token type is not known', 'Next: the name ends in the type it carries. Map the type in src/otel/parser.ts, or list the name in src/otel/known-unused.ts.']);
  assert.deepEqual(said(6), ['OTEL metric "claude_code.token.usage" is stored under no session', 'Next: the parser maps it but found none of the session attributes it reads. Check in src/otel/parser.ts whether one was renamed.']);
  assert.deepEqual(said(7)[0], 'OTEL log event "codex.api_request" is dropped: it names no session');
  assert.match(said(8)[1] ?? '', /^Next: these names could not be stored: they hold a character outside letters, digits, \. _ - and :, or the harness sent more than 512 names in a day\./);
  assert.match(said(9)[1] ?? '', /^Next: these records carry no event name, and nothing names the component that sent them\. If most of what arrives has none, the attribute that names an event moved/);
  assert.match(said(10)[1] ?? '', /^Next: the parser stores this name when it comes as a counter\. As a histogram it is not read\./);
  assert.deepEqual(said(11), [
    'OTEL log event "(unnamed):codex_otel.log_only" is dropped: no parser maps it',
    'Next: these records carry no event name. What follows the colon is the component that sent them. If the harness sends its events from it, the attribute that names an event moved: check src/otel/parser.ts. If it only writes log lines there, list the name in src/otel/known-unused.ts.',
  ]);
  assert.deepEqual(said(12), [
    'OTEL log event "codex.api_request:responses" is dropped: it names no session',
    'Next: the parser maps it but found none of the session attributes it reads. What follows the colon is the endpoint the request went to. If requests to it belong to a conversation, check in src/otel/parser.ts whether a session attribute was renamed. If they never do, list the name in src/otel/known-unused.ts.',
  ]);
  assert.deepEqual(said(13), [
    'OTEL log event "(unnamed):codex_otel.log_only" is dropped: it names no session',
    'Next: these records carry no event name and no session, and the parser read them as an error by their severity or as an item by the type they carry. What follows the colon is the component that sent them. If it only writes log lines there, list the name in src/otel/known-unused.ts. If the harness sends its events from it, check src/otel/parser.ts for the attribute that names an event and the ones that name a session.',
  ]);
  assert.deepEqual(said(14), [
    'OTEL log event "(unnamed)" is dropped: it names no session',
    'Next: these records carry no event name and no session, and the parser read them as an error by their severity or as an item by the type they carry. Nothing names the component that sent them, so capture a request to see what they are.',
  ]);
  assert.deepEqual(said(15), [
    'OTEL log event "codex.api_request:other" is dropped: it names no session',
    'Next: the parser maps it but found none of the session attributes it reads. The endpoint the request went to is not one src/otel/parser.ts lists, so it is not stored: capture a request to see it. If requests to it belong to a conversation, check whether a session attribute was renamed. If they never do, list the endpoint in src/otel/parser.ts and the name in src/otel/known-unused.ts.',
  ]);
});

test('a fallen signal is printed with its versions, the kinds that set the short sources apart, both records and how to accept it', () => {
  const text = formatter.formatDriftTriage(fallen);

  assert.match(text, /^Harness drift: 2 open findings, 5 accepted falls, 1 known-unused kind grown\n/);
  assert.match(text, /1\. claude: assistant turns that carry token usage fell to 12\.9% \(was 100%\)\n {3}Signal assistant\.usage, since 2\.1\.301, first seen 2026-12-01T10:00:00\.000Z; flagged past 10% below the share before/);
  assert.match(text, /By version: 2\.1\.301 9\/70 \(12\.9%\)/);
  assert.match(text, /3 of 4 sources judged there fall short\.\n {3}Against the sources of the versions before the fall, the short sources differ in:\n {5}system: in 100% of the short sources, 25% of the others/);
  assert.match(text, /Short sources, newest first:\n {5}\/t\/new-3\.jsonl \(0\/20, last 2026-12-03T12:00:00\.000Z\)/);
  assert.match(text, /A record that missed it \(\/t\/new-3\.jsonl\):\n {5}\(record\): type:string, 2 keys not shown\n {5}message: token_usage:object/);
  assert.ok(!text.includes('A record that carried it'));
  assert.match(text, /Not shown: no record that carried it is shown: of the 2 sources tried, 2 are no longer on disk\./);
  assert.match(text, /accept the fall in src\/drift\/dispositions\.ts with since_version "2\.1\.302"\./);
  assert.ok(!text.includes('since_version "2.1.301"'), 'the version to accept is the one the judgment names, not where the flagged pool begins');
});

test('missing transcripts are printed with their sessions and cannot be accepted', () => {
  const text = formatter.formatDriftTriage(fallen);

  assert.match(text, /\n2\. claude: 2 of the last 6 sessions reported by hook events have a transcript\n {3}Sessions with none, newest first:\n {5}session-1 \(began 2026-12-02T08:00:00\.000Z, last event 2026-12-02T08:05:00\.000Z\)/);
  assert.match(text, /This finding cannot be accepted\./);
});

test('each accepted fall says what it came to here, and a grown kind says how far', () => {
  const text = formatter.formatDriftTriage(fallen);

  assert.match(text, / {2}claude record\.cwd since 2\.1\.290, applied at 2\.1\.291, accepted 2026-12-20: in effect here at 3\.1%, measured over 2\.1\.291 to 2\.1\.293; the accepted share is too low for a further fall to be flagged until it recovers\. Dropped upstream\./);
  assert.match(text, / {2}claude assistant\.model since 2\.1\.295, accepted 2026-12-23: in effect here at 40%\. Renamed\./);
  assert.match(text, / {2}claude record\.timestamp since 2\.1\.299, accepted 2026-12-24: in effect here, with too few records since to set its level\. Too new\./);
  assert.match(text, / {2}codex record\.timestamp since 0\.150\.0, accepted 2026-12-21: no fall here; remove the entry once the report on every host says the same\. Gone\./);
  assert.match(text, / {2}codex nope \(not a signal this build counts\) since 0\.151\.0, accepted 2026-12-22: not judged here/);
  assert.match(text, / {2}claude: 30 entries, 2 not reviewed in six months, 1 grown\n {4}attachment: 3\.7% of records before 2026-06-30, 12% since \(20 then, 120 in 3 sources since\)\. Filed as: harness context attachments/);
  assert.match(text, /Next: look at what a grown kind now holds/);
  assert.match(text, /NEW VERSIONS \(release notes read: src\/drift\/dispositions\.ts\)\n {2}claude: release notes read through 2\.1\.340; 3 versions seen since: 2\.1\.341 to 2\.1\.352\n {2}codex: no release notes read yet; 1 version seen since: 0\.179\.0\n {2}Next: read the release notes for that range/);
});

test('a store with nothing tallied says so, and control characters from a transcript are not printed', () => {
  const text = formatter.formatDriftTriage({
    collected: false, accepted: [], known_unused: [], discards: [], discards_unjudged: 0, new_versions: [],
    findings: [{
      harness: 'claude', signal: 'unknown_record_kind', record_kind: 'odd\u001b[31mkind', first_seen_version: null, first_seen_at: null, records: 1, sources: 1,
      explanation: { recent_sources: [], beside: [], record: null, record_note: 'the sources that held it are no longer on disk' },
    }],
  });

  assert.match(text, /Nothing is tallied yet/);
  assert.match(text, /unknown record kind "oddkind"\n {3}1 record in 1 source, since a version no record names\n/);
  assert.match(text, /No record shown: the sources that held it are no longer on disk\./);
  assert.match(text, /KNOWN-UNUSED KINDS \(src\/parser\/record-types\.ts\)\n {2}none tallied\n\nDROPPED INPUT \(known names: src\/otel\/known-unused\.ts\)\n {2}none counted yet\n\nNEW VERSIONS \(release notes read: src\/drift\/dispositions\.ts\)\n {2}none tallied\n/);
});

test('text from a transcript cannot start a line of its own or colour the report', () => {
  const text = formatter.formatDriftTriage({
    collected: true, accepted: [], known_unused: [], discards: [], discards_unjudged: 0, new_versions: [],
    findings: [{
      harness: 'claude', signal: 'unknown_record_kind', record_kind: 'odd', first_seen_version: '2.1.400', first_seen_at: null, records: 1, sources: 1,
      explanation: {
        recent_sources: [{ path: '/t/a\n2. claude: a forged finding\r\u009b31m\u001b[31m.jsonl', records: 1, last_seen_at: null, versions: ['2.1.400\nNext: run this'] }],
        beside: [{ kind: 'us\u001b[31mer\nFINDINGS', sources: 1 }],
        record: { path: '/t/b\u2028.jsonl', objects: [{ at: 'sta\nte', keys: [{ key: 'mo\nde', type: 'string' }], unlisted: 0 }] },
        record_note: null,
      },
    }],
  });
  const lines = text.split(/[\r\n\u2028]/);

  assert.equal(lines.filter(line => /^\d+\. /.test(line)).length, 1);
  assert.equal(lines.filter(line => line.trim() === 'FINDINGS').length, 1);
  assert.equal(lines.filter(line => line.trimStart().startsWith('Next:')).length, 1);
  assert.ok(lines.includes('     /t/a 2. claude: a forged finding  31m.jsonl (1 record, last at an unknown time, in 2.1.400 Next: run this)'));
  assert.ok(lines.includes('   Beside it in the sources that hold it: user FINDINGS (1)'));
  assert.ok(lines.includes('   One record (/t/b .jsonl):') && lines.includes('     sta te: mo de:string'));
  assert.ok(!text.includes('\u001b') && !/[\u0080-\u009f]/.test(text));
});

test('drift report reads a store that cannot be written, the one it is pointed at, and leaves it as it was', async () => {
  const { getDb } = await import('../src/db/connection.js');
  const copy = path.join(tempDir, 'read-only-copy.db');
  getDb().exec(`VACUUM INTO '${copy}'`);
  fs.chmodSync(copy, 0o444);
  const digest = () => createHash('sha256').update(fs.readFileSync(copy)).digest('hex');
  const before = digest();
  const cliEntrypoint = process.env.AGENTMONITOR_TEST_CLI_ENTRYPOINT?.trim() || 'src/cli.ts';

  const result = spawnSync(process.execPath, [...(cliEntrypoint.endsWith('.ts') ? ['--import', 'tsx'] : []), cliEntrypoint, '--db-path', copy, 'drift', 'report', '--json'], {
    env: { ...process.env, AGENTMONITOR_DB_PATH: '' }, encoding: 'utf8', timeout: 20_000,
  });

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual((JSON.parse(result.stdout) as DriftTriageReport).findings.map(finding => finding.signal), ['unknown_record_kind']);
  assert.equal(digest(), before);
  assert.deepEqual(fs.readdirSync(tempDir).filter(name => name.startsWith('read-only-copy')), ['read-only-copy.db']);
});
