import type { IngestCatalogs } from '../drift/ingest-outcomes.js';

/**
 * The dropped OTEL names that are known and unused. A dropped name that is not
 * here and carries a material share of what its harness sends is a drift
 * finding; `amon drift report` explains it. Close one by mapping the name in
 * `parser.ts` or by listing it here with what it is.
 */
export const KNOWN_UNUSED_INGEST: IngestCatalogs = {
  codex: {
    reviewed: '2026-12-30',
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
      {
        channel: 'otel_log', outcome: 'unmapped', names: ['codex.agent_communication'],
        note: 'One line when an agent sends another a message and one when it arrives. The session browser reads the message from the rollout.',
      },
      {
        channel: 'otel_log', outcome: 'unmapped', names: ['codex.skill_invocation'],
        note: 'A skill the prompt named, or one Codex saw being read, once per turn. Skills counts the reads themselves.',
      },
      {
        channel: 'otel_log', outcome: 'unmapped', names: ['codex.sandbox_outcome'],
        note: 'What the sandbox made of a tool call and how long each try took. How the call ended comes from its result.',
      },
      {
        channel: 'otel_log', outcome: 'unmapped', names: ['codex.plugins.archive_verification'],
        note: 'The signature check on a downloaded plugin. It names no conversation and carries no usage.',
      },
      // WHY: Codex's events come under another scope, so one that lost its name is still raised.
      {
        channel: 'otel_log', outcome: 'unmapped',
        names: ['(unnamed):codex_otel::auth_storage', '(unnamed):codex_otel::metrics::client', '(unnamed):codex_otel::provider'],
        note: 'Log lines from credential storage, the metrics client and exporter setup, which carry no event name. Every launch writes some.',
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
