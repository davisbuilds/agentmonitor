import type { RecordShape } from '../../drift/record-shape.js';
import type { AcceptedDropStatus, DriftTriageReport, KnownUnusedReview, TriagedFinding } from '../../drift/triage.js';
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

function findingLines(finding: TriagedFinding): string[] {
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
    'This report names local transcript paths and session ids. Check it before pasting it anywhere public.',
  ].join('\n');
}
