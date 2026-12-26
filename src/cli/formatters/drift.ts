import type { RecordShape } from '../../drift/record-shape.js';
import { CHANNEL_LABEL, OUTCOME_LABEL } from '../../drift/ingest-labels.js';
import type { HarnessDiscards, IngestChannel, IngestOutcome } from '../../drift/ingest-outcomes.js';
import type { AcceptedDropStatus, DriftTriageReport, KnownUnusedReview, NewVersions, TriagedFinding } from '../../drift/triage.js';
import { sanitizeTerminal } from '../output.js';

const clean = (value: unknown) => sanitizeTerminal(value).replace(/[^\S ]|[\u0080-\u009f]/g, ' ');
const percent = (share: number) => `${Math.round(share * 1000) / 10}%`;
const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const since = (version: string | null, at: string | null) => [
  version === null ? 'a version no record names' : clean(version), ...(at === null ? [] : [`first seen ${clean(at)}`]),
].join(', ');

function shapeLines(title: string, record: RecordShape | null): string[] {
  if (!record) return [];
  return [
    `   ${title} (${clean(record.path)}):`,
    ...record.objects.map(object => {
      const keys = object.keys.map(key => `${clean(key.key)}:${key.type}`);
      const hidden = object.unlisted > 0 ? [`${plural(object.unlisted, 'key')} not shown`] : [];
      return `     ${object.at === '' ? '(record)' : clean(object.at)}: ${[...keys, ...hidden].join(', ') || 'no keys'}`;
    }),
  ];
}

const named = (name: string) => (name === '' ? '(skipped)' : clean(name));

const WHOLE_REQUEST: Record<string, [verdict: string, next: string]> = {
  '(protobuf)': ['is refused: protobuf is not read', 'set OTEL_EXPORTER_OTLP_PROTOCOL=http/json where the sender is configured.'],
  '(unreadable)': ['is refused: nothing in the body could be read', 'compare what the sender posts with what the route reads: JSON holding a resourceLogs, resourceMetrics or events list.'],
  '(too_large)': ['is refused: the body is over the size limit', 'lower the batch size where the sender is configured.'],
};

function discardVerdict(channel: IngestChannel, outcome: IngestOutcome, name: string): string {
  if (outcome === 'refused') return WHOLE_REQUEST[name]?.[0] ?? 'is refused by the ingest contract';
  if (outcome === 'untyped') return 'is stored as input tokens: its token type is not known';
  if (outcome === 'no_session') return channel === 'otel_metric' ? 'is stored under no session' : 'is dropped: it names no session';
  return 'is dropped: no parser maps it';
}

function discardNext(channel: IngestChannel, outcome: IngestOutcome, name: string): string {
  if (outcome === 'refused') {
    if (WHOLE_REQUEST[name]) return WHOLE_REQUEST[name][1];
    return channel === 'event_post'
      ? 'the name is the event type and the field the contract refused. Fix the hook that posts it, or the contract in src/contracts/event-contract.ts.'
      : 'a value it carries is one the ingest contract refuses, and the server log names the field. Fix how src/otel/parser.ts reads it.';
  }
  if (outcome === 'untyped') return 'the name ends in the type it carries. Map the type in src/otel/parser.ts, or list the name in src/otel/known-unused.ts.';
  if (outcome === 'no_session') {
    if (name === '(unnamed)') return 'these records carry no event name and no session, and the parser read them as an error by their severity or as an item by the type they carry. Nothing names the component that sent them, so capture a request to see what they are.';
    if (name.startsWith('(unnamed):')) return 'these records carry no event name and no session, and the parser read them as an error by their severity or as an item by the type they carry. What follows the colon is the component that sent them. If it only writes log lines there, list the name in src/otel/known-unused.ts. If the harness sends its events from it, check src/otel/parser.ts for the attribute that names an event and the ones that name a session.';
    if (name.endsWith(':other')) return 'the parser maps it but found none of the session attributes it reads. The endpoint the request went to is not one src/otel/parser.ts lists, so it is not stored: capture a request to see it. If requests to it belong to a conversation, check whether a session attribute was renamed. If they never do, list the endpoint in src/otel/parser.ts and the name in src/otel/known-unused.ts.';
    return name.includes(':')
      ? 'the parser maps it but found none of the session attributes it reads. What follows the colon is the endpoint the request went to. If requests to it belong to a conversation, check in src/otel/parser.ts whether a session attribute was renamed. If they never do, list the name in src/otel/known-unused.ts.'
      : 'the parser maps it but found none of the session attributes it reads. Check in src/otel/parser.ts whether one was renamed.';
  }
  if (name === '(other)') return 'these names could not be stored: they hold a character outside letters, digits, . _ - and :, or the harness sent more than 512 names in a day. Capture a request to see them.';
  if (name === '(unnamed)') return 'these records carry no event name, and nothing names the component that sent them. If most of what arrives has none, the attribute that names an event moved: check src/otel/parser.ts.';
  if (name.startsWith('(unnamed):')) return 'these records carry no event name. What follows the colon is the component that sent them. If the harness sends its events from it, the attribute that names an event moved: check src/otel/parser.ts. If it only writes log lines there, list the name in src/otel/known-unused.ts.';
  if (name.endsWith(':histogram')) return 'the parser stores this name when it comes as a counter. As a histogram it is not read. Read that shape in src/otel/parser.ts, or list the name in src/otel/known-unused.ts.';
  return 'if a mapped name beside it stopped as this one began, it was renamed: map it in src/otel/parser.ts. If nothing uses it, list it in src/otel/known-unused.ts.';
}

function findingLines(finding: TriagedFinding): string[] {
  if (finding.signal === 'discarded_input') {
    const explained = finding.explanation;
    return [
      `${finding.harness}: ${CHANNEL_LABEL[finding.channel]} "${named(finding.name)}" ${discardVerdict(finding.channel, finding.outcome, finding.name)}`,
      `   ${plural(finding.records, 'record')} in the last ${finding.window_days} days, ${percent(finding.share)} of what ${finding.harness} sent there apart from what is skipped on purpose; counted since ${since(finding.first_seen_version, finding.first_seen_at)} or earlier`,
      ...(explained.versions.length ? [`   By version: ${explained.versions.map(version => `${version.version === null ? 'none named' : clean(version.version)} ${version.records}`).join(', ')}`] : []),
      ...(explained.beside.length ? [
        '   Beside it on the same channel:',
        ...explained.beside.map(entry => `     ${named(entry.name)}: ${entry.records} ${OUTCOME_LABEL[entry.outcome]} (${percent(entry.share)}), since ${clean(entry.first_seen_day)}`),
      ] : ['   Nothing else arrived on the channel.']),
      `   Next: ${discardNext(finding.channel, finding.outcome, finding.name)}`,
      finding.outcome === 'refused'
        ? '   Only names are stored, so there is no record to show. It clears within two days of the last refusal.'
        : '   Only names are stored, so there is no record to show. It clears when the server restarts on a build that maps or lists it.',
    ];
  }
  if (finding.signal === 'unknown_record_kind') {
    const explained = finding.explanation;
    return [
      `${finding.harness}: unknown record kind "${clean(finding.record_kind)}"`,
      `   ${plural(finding.records, 'record')} in ${plural(finding.sources, 'source')}, since ${since(finding.first_seen_version, finding.first_seen_at)}`,
      '   Held most recently by:',
      ...explained.recent_sources.map(source => (
        `     ${clean(source.path)} (${plural(source.records, 'record')}, last ${clean(source.last_seen_at ?? 'at an unknown time')}${source.versions.length ? `, in ${source.versions.map(clean).join(', ')}` : ''})`
      )),
      ...(explained.beside.length ? [`   Beside it in the sources that hold it: ${explained.beside.map(entry => `${clean(entry.kind)} (${entry.sources})`).join(', ')}`] : []),
      ...shapeLines('One record', explained.record),
      ...(explained.record_note ? [`   No record shown: ${explained.record_note}.`] : []),
      '   Next: check what it holds, then list it in src/parser/record-types.ts as read or known unused.',
    ];
  }
  if (finding.signal === 'yield_drop') {
    const explained = finding.explanation;
    const compared = explained.compared_with === 'baseline_versions' ? 'the sources of the versions before the fall' : 'the other sources in the same versions';
    return [
      `${finding.harness}: ${clean(finding.label)} fell to ${percent(finding.rate)} (was ${percent(finding.baseline_rate)})`,
      `   Signal ${clean(finding.yield)}, since ${since(finding.first_seen_version, finding.first_seen_at)}; flagged past ${percent(explained.margin)} below the share before`,
      ...(explained.versions.length ? [`   By version: ${explained.versions.map(version => `${clean(version.version)} ${version.hits}/${version.opportunities} (${percent(version.rate)})`).join(', ')}`] : []),
      `   ${explained.sources.short} of ${plural(explained.sources.judged, 'source')} judged there ${explained.sources.short === 1 ? 'falls' : 'fall'} short.`,
      ...(explained.kinds.length ? [
        `   Against ${compared}, the short sources differ in:`,
        ...explained.kinds.map(kind => `     ${clean(kind.kind)}: in ${percent(kind.short_share)} of the short sources, ${percent(kind.other_share)} of the others`),
      ] : explained.compared_with ? [`   Against ${compared}, the short sources hold the same record kinds.`] : ['   There are no other sources to compare them with.']),
      ...(explained.recent_short_sources.length ? [
        '   Short sources, newest first:',
        ...explained.recent_short_sources.map(source => `     ${clean(source.path)} (${source.hits}/${source.opportunities}, last ${clean(source.last_seen_at ?? 'at an unknown time')})`),
      ] : []),
      ...shapeLines('A record that missed it', explained.records?.missed ?? null),
      ...shapeLines('A record that carried it', explained.records?.carried ?? null),
      ...(explained.records?.note ? [`   Not shown: ${explained.records.note}.`] : []),
      '   Next: compare the two with the parser that reads the record, then fix the parser and its check in src/drift/yields.ts.',
      `   If the harness dropped it for good and nothing can be read instead, accept the fall in src/drift/dispositions.ts${explained.accept_at_version === null ? '' : ` with since_version "${clean(explained.accept_at_version)}"`}.`,
    ];
  }
  return [
    `${finding.harness}: ${finding.with_transcript} of the last ${plural(finding.sessions, 'session')} reported by ${finding.live_source} events ${finding.with_transcript === 1 ? 'has' : 'have'} a transcript`,
    '   Sessions with none, newest first:',
    ...finding.explanation.sessions.map(session => `     ${clean(session.session_id)} (began ${clean(session.began_at)}, last event ${clean(session.last_event_at)})`),
    '   Next: check where the harness writes its transcripts now and that the watcher reads that directory. This finding cannot be accepted.',
  ];
}

const ACCEPTED_STATE: Record<AcceptedDropStatus['state'], string> = {
  in_effect: 'in effect here',
  not_judged: 'not judged here: this store has no version from that one on, no baseline before it, or too few records since',
  no_fall: 'no fall here; remove the entry once the report on every host says the same',
};

function acceptedLine(entry: AcceptedDropStatus): string {
  const applied = entry.at_version !== null && entry.at_version !== entry.since_version ? `, applied at ${clean(entry.at_version)}` : '';
  const floor = entry.can_fall_again === false ? '; the accepted share is too low for a further fall to be flagged until it recovers' : '';
  const unknown = entry.label === null ? ' (not a signal this build counts)' : '';
  const over = entry.through_version !== null && entry.through_version !== entry.at_version
    ? `, measured over ${clean(entry.at_version ?? entry.since_version)} to ${clean(entry.through_version)}` : '';
  const level = entry.state !== 'in_effect' ? ''
    : entry.rate === null ? ', with too few records since to set its level' : ` at ${percent(entry.rate)}${over}`;
  return `  ${entry.harness} ${clean(entry.yield)}${unknown} since ${clean(entry.since_version)}${applied}, accepted ${clean(entry.accepted_on)}: ${ACCEPTED_STATE[entry.state]}${level}${floor}. ${clean(entry.reason)}`;
}

function knownUnusedLines(review: KnownUnusedReview): string[] {
  return [
    `  ${review.harness}: ${plural(review.known_unused, 'entry', 'entries')}, ${review.not_reviewed_in_six_months} not reviewed in six months, ${review.grown.length} grown`,
    ...review.grown.map(kind => (
      `    ${clean(kind.kind)}: ${percent(kind.share_before)} of records before ${clean(kind.reviewed)}, ${percent(kind.share_after)} since`
      + ` (${kind.records_before} then, ${kind.records_after} in ${plural(kind.sources_after, 'source')} since). Filed as: ${clean(kind.note)}`
    )),
  ];
}

const SHOWN_UNLISTED = 5;

function discardLines(group: HarnessDiscards): string[] {
  const open = group.discards.filter(entry => !entry.known && !entry.material);
  const shown = Math.min(open.length, SHOWN_UNLISTED) + group.discards.filter(entry => entry.material).length;
  const more = group.discards.length + group.unlisted_discards - shown;
  return [
    `  ${group.harness} ${CHANNEL_LABEL[group.channel]}s: ${plural(group.records, 'record')} in ${group.window_days} days, ${group.mapped} mapped, ${group.skipped} skipped on purpose, ${group.discarded} dropped or misread (${group.known_discarded} under known names)`,
    ...open.slice(0, SHOWN_UNLISTED).map(entry => `    ${named(entry.name)}: ${entry.records} ${OUTCOME_LABEL[entry.outcome]} (${percent(entry.share)}), not material`),
    ...(more > 0 ? [`    ${plural(more, 'more name')} not shown; \`--json\` lists up to 50 for each channel`] : []),
  ];
}

function newVersionLine(entry: NewVersions): string {
  const read = entry.read_through === null ? 'no release notes read yet' : `release notes read through ${clean(entry.read_through)}`;
  if (entry.versions.length === 0) return `  ${entry.harness}: ${read}, and no newer version seen`;
  const range = entry.versions.length === 1 ? clean(entry.versions[0]) : `${clean(entry.versions[0])} to ${clean(entry.versions[entry.versions.length - 1])}`;
  return `  ${entry.harness}: ${read}; ${plural(entry.versions.length, 'version')} seen since: ${range}`;
}

/** The triage report as text for a terminal. */
export function formatDriftTriage(report: DriftTriageReport): string {
  const grown = report.known_unused.reduce((sum, review) => sum + review.grown.length, 0);
  return [
    `Harness drift: ${plural(report.findings.length, 'open finding')}, ${plural(report.accepted.length, 'accepted fall')}, ${plural(grown, 'known-unused kind')} grown`,
    ...(report.collected ? [] : ['Nothing is tallied yet: the server tallies transcripts ten minutes after it starts. No finding from them means not looked, not clean.']),
    '',
    'FINDINGS',
    ...(report.findings.length === 0 ? ['  none'] : report.findings.flatMap((finding, index) => {
      const [first, ...rest] = findingLines(finding);
      return [...(index === 0 ? [] : ['']), `${index + 1}. ${first}`, ...rest];
    })),
    '',
    'ACCEPTED FALLS (src/drift/dispositions.ts)',
    ...(report.accepted.length === 0 ? ['  none'] : report.accepted.map(acceptedLine)),
    '',
    'KNOWN-UNUSED KINDS (src/parser/record-types.ts)',
    ...(report.known_unused.length === 0 ? ['  none tallied'] : report.known_unused.flatMap(knownUnusedLines)),
    ...(grown > 0 ? ['  Next: look at what a grown kind now holds, then give it a date in reviewedKinds, or mark it read.'] : []),
    '',
    'DROPPED INPUT (known names: src/otel/known-unused.ts)',
    ...(report.discards.length === 0 ? ['  none counted yet'] : report.discards.flatMap(discardLines)),
    ...(report.discards_unjudged > 0
      ? [`  ${plural(report.discards_unjudged, 'record')} in the window ${report.discards_unjudged === 1 ? 'was' : 'were'} counted by a server running another build's mapping and ${report.discards_unjudged === 1 ? 'is' : 'are'} not judged. If the server has not restarted since the last build, restart it.`] : []),
    '',
    'NEW VERSIONS (release notes read: src/drift/dispositions.ts)',
    ...(report.new_versions.length === 0 ? ['  none tallied'] : report.new_versions.map(newVersionLine)),
    ...(report.new_versions.some(entry => entry.versions.length > 0)
      ? ['  Next: read the release notes for that range for changes to hooks, telemetry, token accounting, sessions and subagents, then raise the version read.'] : []),
    '',
    'This report names local transcript paths and session ids. Check it before pasting it anywhere public.',
  ].join('\n');
}
