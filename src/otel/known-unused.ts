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
      // WHY: Codex's events come under another scope, so one that lost its name is still raised.
      {
        channel: 'otel_log', outcome: 'unmapped',
        names: ['(unnamed):codex_otel::auth_storage', '(unnamed):codex_otel::metrics::client'],
        note: 'Log lines from credential storage and from the metrics client, which carry no event name. Every launch writes some.',
      },
      // WHY: A record nothing else maps is read as an error when its severity is error, and as an
      // item when it carries an item type, so the same log lines can be dropped for having no
      // session, not for having no name.
      {
        channel: 'otel_log', outcome: 'no_session',
        names: ['(unnamed):codex_otel::auth_storage', '(unnamed):codex_otel::metrics::client'],
        note: 'The same log lines when the parser reads one as an error or an item, which belong to no conversation.',
      },
      // WHY: The quota poll launches Codex every minute and each launch looks the model list up,
      // so on a host that rarely runs a turn these are most of what arrives.
      {
        channel: 'otel_log', outcome: 'no_session', names: ['codex.api_request:models'],
        note: 'A lookup of the model list, which belongs to no conversation.',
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
