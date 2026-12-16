# Trace Quality

AgentMonitor provides one lean, inspectable trace per session. It projects detail
from existing local sources on demand and persists a small content-free summary.
This keeps local observability useful without maintaining a second trace warehouse.

The current trace-quality implementation keeps persisted observation/eval storage,
score editing, and prompt management out of the local projection. Deeper export
remains deferred, as described below. These are current subsystem boundaries;
[VISION.md](../project/VISION.md) owns broader product direction and the criteria
for reconsidering scope.

## Model And Ownership

- A **trace** is one agent session.
- An **observation** is an event, generation, tool call/result, reasoning span, or
  session item inside that trace. Parent/child structure is emitted only when a
  source supports it.
- `session_trace_summary` stores one content-free, export-shaped rollup per session:
  counts, tokens, cost, latency, coverage, quality scalar, stable trace identity,
  and project/agent metadata.
- `trace_quality_export_state` is the dormant cursor for deferred Langfuse depth
  export.
- Trace detail and observation trees are projected in memory from events, browsing
  sessions, messages, turns, items, and tool calls. They are never persisted as a
  second content store.

Summary tokens and cost count usage once, by the rule Monitor and Usage apply: an
OTEL usage row stays an observation but adds no tokens or cost when the session's
import already holds usage at or after its time. The OTEL row then only fills the
live tail the import has not reached.

The summary updates on ingest and session synchronization. Startup self-heals stale
summary versions or rows missing stable trace identity. The old trace, observation,
score, prompt, and projection tables are no longer created; operators may reclaim
them through the explicit procedure in [OPERATIONS.md](OPERATIONS.md).

## Coverage And Fidelity

Historical sources expose different evidence. Claude session files may support a
full transcript and tool tree, while Codex OTEL may expose summary usage without
the underlying transcript. Codex rollout transcripts pair each tool call with a
result receipt (arrival time, output size, and a bounded preview under
tool-argument capture), but carry no recorded outcome or reasoning text.
Antigravity sessions combine SQLite generation usage (`cost_source = 'estimated'`
against the dated Gemini registry) with transcript or SQLite step projections,
preserving token counts while keeping unknown models unpriced (`cost_usd = NULL`)
and keeping unattributed generation timestamps separate from exact timestamps.
Trace responses declare transcript, tool, usage (`observed`, `observed_zero`,
`unavailable`), cost (`priced`, `partial`, `unpriced`, `unavailable` plus
`cost_provenance`), timestamp (`exact`, `approximate`, `unavailable`),
tool-outcome (`complete`, `partial`, `unrecorded`, `not_applicable`),
latency (`observed`, `partial`, `unavailable`),
parent/child, projection-source, and confidence coverage rather than inventing
missing structure.

List and detail responses summarize matching traces, included traces, observations
with usage, observations missing usage, and coverage breakdowns across usage,
cost, timestamp, and tool-outcome status over the complete filtered set rather
than the current page alone. Missing evidence remains unavailable, not zero;
measured-zero generations report `usage_coverage = 'observed_zero'` distinctly
from unavailable usage, and usage-only rows never imply `has_full_transcript`.

Tool-call observations resolve results through the same lookup as the skill
invocation ledger: a matching hydrated `session_items` result payload takes
precedence over a message's `tool_result` block linked by `tool_use_id`. Native
Codex receipts on the originating assistant message are supported as well.
A result with a recorded outcome makes the call `error` with error severity when
it carries `is_error: true`, and `success` otherwise. A result marked
`outcome: unrecorded` (Codex rollout receipts, Antigravity running steps) leaves
the call with a null status and info severity, so an unknown outcome is never
reported as a success; the trace's tool-outcome coverage says `unrecorded` or
`partial`. An item-projected call keeps a non-default item status such as
`in_progress` there, but not the `success` that live projection stores on every
item. A message-projected call with no result at all also has a null status; an
item-projected one keeps its stored item status, since a hook-recorded status
and the projection default are not yet told apart.
The result text supplies a stable output hash and the usual bounded summary
under the existing payload policy. A call with no recorded result keeps a null
output hash and summary. A recorded tool result counts
as raw-output coverage, including an empty result, unless its payload is redacted.
Existing content-free summaries refresh through the normal versioned startup
backfill so their error counts and coverage agree with the corrected projection;
no transcript backfill is needed.
Error rollups continue to count observations: an item-backed failure can have
both an error call observation and its linked error result observation.

## Privacy And Payload Policy

Summary rows and aggregate warehouse rows are content-free. Raw prompts, reasoning,
tool arguments, and transcript text are not copied into them.

On-demand observations obey existing capture/redaction controls and carry a payload
policy such as summary-only, hash-only, source-reference, or raw-allowed. Prefer
summaries, hashes, and source references whenever raw payload is unnecessary.

## Product Surface

The v2 trace-quality family provides session-level lists, trace detail, and
paginated observation trees. The CLI exposes the same reads under `amon quality`.
Exact routes and flags live in source and CLI help.

The Svelte Quality view sits under Analytics. It presents coverage badges, aggregate
stats, and an expandable observation tree. Deep links from Usage, Analytics, Live,
and Sessions (including its search results) scope the explorer to the relevant
session or trace.

Local score editing, prompt rollups, persisted findings, and aggregate eval
dashboards were removed with the old warehouse.

## Aggregate Warehouse Export

`amon warehouse publish` writes the content-free session summary to
`agentmonitor.runs` with one row per `(account, session_id)` and records invocation
lineage in `agentmonitor.publish_run`. Sessions backed by `source = 'benchmark'`
events are excluded (matching the local trace-quality list), and `agent_type` is
normalized to canonical harness spellings (`claude`, `codex`, `antigravity`). The
schema stays separate from medallion's bronze/silver/gold ownership and should remain
excluded from adoption KPIs unless a medallion-owned view explicitly models personal
coding-agent usage.

Before publication, mapped keys must match the `WarehouseRunRow` allowlist,
coverage provenance enums (`usage_coverage`, `cost_coverage`, `cost_provenance`,
`timestamp_coverage`, `tool_outcome_coverage`, `latency_coverage`,
`has_full_transcript`) must match their closed sets, unavailable usage exports
`NULL` token and cost fields rather than fabricated zeros, unavailable latency
exports `latency_ms = NULL` rather than a fabricated zero, unpriced usage preserves
token counts with `cost_usd = NULL`, and text-like values must satisfy bounded field
shapes. Token counts (`input_tokens`, `output_tokens`, `cache_read_tokens`,
`cache_write_tokens`) and `latency_ms` use Postgres `bigint` so high-volume sessions
exceeding 32-bit signed integers publish cleanly. Schema initialization runs
idempotent `ALTER TABLE` upgrades (`ALTER COLUMN latency_ms DROP NOT NULL`,
`ADD COLUMN IF NOT EXISTS latency_coverage`, and a guarded `TYPE bigint` upgrade
when any of those five columns is not yet `bigint`); if downstream Postgres views
depend on `agentmonitor.runs`, drop and recreate them around the one-time `bigint`
upgrade, and re-publish the desired window to backfill historical `latency_ms`,
`latency_coverage`, and normalized `agent_type` values. Dry-run performs no network
connection. Live publication is opt-in, idempotent for the account/session key, and
does not retract rows when local sessions are later removed. It publishes one
summary per session and deletes the account's rows for session ids a summary
it publishes supersedes, such as a Codex rollout alias published before aliases
were collapsed; an alias whose replacement a date window or minimum batch leaves
out stays until a publish includes it. A minimum batch is an
operator guard, not a privacy mechanism.

Configuration and recovery procedures live in [OPERATIONS.md](OPERATIONS.md).

## Deferred Depth Export

The trace/observation/eval depth export remains deferred. A future implementation
may forward the on-demand projection through `trace_quality_export_state` for users
who want Langfuse-style eval and trace tooling. It must remain optional,
redaction-aware, and independent of local operation and the aggregate warehouse
export.
