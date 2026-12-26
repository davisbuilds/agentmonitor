import type { IngestCatalogs } from '../drift/ingest-outcomes.js';

/**
 * The dropped OTEL names that are known and unused. A dropped name that is not
 * here and carries a material share of what its harness sends is a drift
 * finding; `amon drift report` explains it. Close one by mapping the name in
 * `parser.ts` or by listing it here with what it is.
 */
export const KNOWN_UNUSED_INGEST: IngestCatalogs = {
  codex: {
    reviewed: '2026-12-25',
    entries: [
      {
        channel: 'otel_log', outcome: 'unmapped',
        names: ['codex.startup_phase', 'codex.turn_ttft', 'codex.websocket_connect'],
        note: 'How long a startup phase, a first token or a connection took. No view shows it.',
      },
      {
        channel: 'otel_log', outcome: 'unmapped', names: ['codex.guardian_probe_comparison'],
        note: 'The guardian comparing two of its own verdicts. It names a thread, not a conversation, and carries no usage.',
      },
      // WHY: Without the ceiling, an event name that moved to another attribute would turn every
      // record into one of these and raise nothing.
      {
        channel: 'otel_log', outcome: 'unmapped', names: ['(unnamed)'], maxShare: 0.25,
        note: 'Warnings from credential storage, which carry no event name. A tenth of one short run.',
      },
      // WHY: Codex usage is read from its log events, so nothing is taken from its metrics, and it
      // sends over a hundred counter and timing names that change with each release.
      {
        channel: 'otel_metric', outcome: 'unmapped', prefix: 'codex.',
        note: 'Codex internal counters and timings. Its usage is read from log events. A counter that is stored and changes shape is not covered.',
      },
      {
        channel: 'otel_metric', outcome: 'unmapped', prefix: 'exec_server_',
        note: 'Counters of the Codex command server.',
      },
    ],
  },
};
