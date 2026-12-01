# Event Contract (v1)

Canonical ingest contract for `POST /api/events` and `POST /api/events/batch`.

## Required Fields

- `session_id` (string, non-empty)
- `agent_type` (string, non-empty)
- `event_type` (enum):
  - `tool_use`
  - `session_start`
  - `turn_end`
  - `session_end`
  - `error`
  - `llm_request`
  - `llm_response`
  - `response`
  - `file_change`
  - `git_commit`
  - `plan_step`
  - `user_prompt`
  - `instruction_load`

## Optional Fields

- `event_id` (string)
- `tool_name` (string)
- `status` (enum): `success`, `error`, `timeout`
  - default: `success`
  - default for `event_type=error`: `error`
- `tokens_in` (non-negative integer, default `0`)
- `tokens_out` (non-negative integer, default `0`)
- `cache_read_tokens` (non-negative integer, default `0`)
- `cache_write_tokens` (non-negative integer, default `0`)
- `cache_write_1h_tokens` (non-negative integer, default `0`, at most
  `cache_write_tokens`). The part of `cache_write_tokens` written to Claude's
  1-hour cache, which bills at a higher rate than the 5-minute cache. It is a
  share of the cache-write total, not a further bucket. Without it, an estimated
  cost prices every cache write at the 5-minute rate.
- `model` (string)
- `cost_usd` (finite non-negative number). A supplied cost is stored as the
  producer's figure (`cost_source: "reported"`) and a later recalc never
  rewrites it. Without one, the server estimates it from its pricing tables
  when the model is known (`cost_source: "estimated"`).
- `branch` (string)
- `project` (string)
- `cwd` (string). The producer's working directory. At the HTTP boundary, `cwd`
  is normalized purely as a string and never triggers server-side filesystem
  probing or Git execution: scratch roots (for example `/tmp`, `/var/folders`,
  `~/Library`, or bare worktree containers) suppress `project`, and for all
  other valid paths a caller-supplied `project` (such as a hook-resolved linked
  worktree repository) is preserved ahead of pure string derivation (which folds
  `.../<repo>/.(claude|codex)/worktrees/<run>` to `<repo>` or otherwise uses
  the final path segment). The directory itself is not stored.
- `duration_ms` (non-negative integer)
- `metadata` (any JSON value or string)
- `client_timestamp` (ISO timestamp string)
- `source` (enum): `api`, `hook`, `otel`, `import`, `benchmark`

String values are trimmed. Empty optional strings become absent; empty required
strings are rejected. Unknown enum values and negative numeric values are
rejected with field-specific validation errors.

## Timestamp Semantics

- `created_at`: server receive timestamp (set by API at ingest time)
- `client_timestamp`: optional client-provided timestamp (normalized to ISO-8601 UTC)

Both are persisted on events so ingestion latency and client-vs-server ordering can be analyzed later.

## Lifecycle Semantics (`turn_end` vs `session_end`)

Lifecycle transitions apply uniformly across all agents and depend only on `event_type` and `source`:

- `turn_end`: marks the end of a turn while the session remains open (for example Claude Code's `Stop` hook or an Antigravity `finish` step). Live (`source != 'import'`) events transition the session to `idle` without setting `ended_at`; subsequent activity reactivates it. Imported (`source = 'import'`) events do not alter live status on their own.
- `session_end`: marks the end of the session itself (for example Claude Code's `SessionEnd` hook or a historical rollout close). Live (`source != 'import'`) and historical import events transition the session to `ended` and stamp `ended_at`. Recent (`source = 'import'`) snapshots do not force an active session to `ended`.

## Batch Semantics

`POST /api/events/batch` returns:

- `received`: number of inserted events
- `ids`: inserted DB ids
- `duplicates`: count of dropped duplicate `event_id` items
- `rejected`: validation failures with source index and error list

## Deduplication

- `event_id` is optional.
- If provided, it is unique.
- Duplicate `event_id` records are acknowledged and skipped (idempotent ingest).
- Claude hooks send a fresh random `event_id` per event, so a spooled event the
  server also received is stored once. It is never derived from the event's
  content: two `InstructionsLoaded` loads of the same file get different ids and
  remain separate observations.

## Payload Truncation

- Metadata is capped by `AGENTMONITOR_MAX_PAYLOAD_KB` (default 10KB).
- Truncation is UTF-8 byte-safe.
- `payload_truncated` is stored on events (`0` or `1`).
- For large object metadata, key fields (for example `command`, `file_path`) are preserved in a compact summary.

## OTLP Ingestion

Events derived from OTLP logs and usage metrics are held to this same contract
before they are stored. A record that fails it (for example a negative token
count or a non-finite cost) is dropped on its own, and the rest of the batch is
stored. A usage metric datapoint with a negative or non-finite value is refused
the same way, before cumulative-to-delta conversion, so it never becomes the
baseline the next sample is diffed against. The reply is OTLP's partial-success shape, e.g.
`{"partialSuccess":{"rejectedLogRecords":1,"errorMessage":"..."}}` for logs or
`rejectedDataPoints` for metrics, and `{}` when nothing was refused. A
fractional OTLP latency is rounded to whole milliseconds rather than refused.

Spans are not ingested. `POST /api/otel/v1/traces` refuses every span it
receives with `{"partialSuccess":{"rejectedSpans":N,"errorMessage":"..."}}`, so
an exporter sees them discarded rather than stored; an empty batch gets `{}`.

Exporters resend a batch on timeout or reset, so each OTLP log record and usage
data point gets a derived `event_id` (`otel-log-…`/`otel-metric-…`, a hash of the
record with its resource and instrumentation scope, keys sorted) and a resend is stored once. A record
with no time at all (no `timeUnixNano`, `observedTimeUnixNano`, or
`event.timestamp` attribute) gets no key, because a retry and a genuine repeat
would be indistinguishable. Operational metric points, which are stored outside
`events`, take the same per-point key, so a resend counts once in
`GET /api/v2/metrics` occurrences. Points that differ in time, value, attributes,
or session stay distinct; a cumulative series' next export differs by time.
Operational rows stored before the key existed have none and are not
retroactively collapsed.

For new Codex `codex.tool_result` events, `metadata.output` holds up to 512
UTF-16 code units of preview text. The event stores a single output preview.
Shell tools (`exec`, `exec_command`, `shell`, and `shell_command`) store their
command preview under `arguments.cmd`, capped at 1,024 UTF-16 code units.
When a long command would lose detectable `SKILL.md` paths, the preview
prioritizes whole paths that fit, in their original order. For truncated
`exec` and `exec_command` previews that retain skill evidence, the event
also stores the original command's SHA-256 fingerprint so Codex OTEL skill
reads can match ordered rollout observations. `apply_patch` inputs
are reduced to the extracted `file_path`, `lines_added`, and `lines_removed`
when available. Call IDs, outcomes, decisions, and MCP provenance are retained
within the general metadata payload limit.

## Browser Requests

Ingest clients (hooks, OTLP exporters, the CLI) send no `Origin` header. A write
to any `/api` route that carries a foreign `Origin`, or the opaque `null` origin,
is refused with `403 {"error":"forbidden","reason":"origin"}`, so a web page
cannot forge events. The app's own page (loopback or `*.localhost`, or the
server's own host when bound beyond loopback) is allowed. A loopback-bound server
also refuses any request whose `Host` is not a loopback name
(`"reason":"host"`), which defeats DNS rebinding.

## Canonical Examples

### Claude Code Example

```json
{
  "event_id": "e0d43a5f-2c9a-4e2a-b145-334fa6f0b51f",
  "session_id": "claude-session-001",
  "agent_type": "claude_code",
  "event_type": "tool_use",
  "tool_name": "Bash",
  "status": "success",
  "tokens_in": 118,
  "tokens_out": 460,
  "cache_read_tokens": 82,
  "cache_write_tokens": 12,
  "cache_write_1h_tokens": 8,
  "model": "claude-sonnet-4-6",
  "cost_usd": 0.0045,
  "project": "myapp",
  "branch": "feature/auth",
  "source": "hook",
  "duration_ms": 840,
  "client_timestamp": "2026-02-18T18:06:41.231Z",
  "metadata": {
    "command": "pnpm test"
  }
}
```

### Codex Example

```json
{
  "event_id": "c0618b2c-6a5d-4de5-a69a-98f90f1b1550",
  "session_id": "codex-session-008",
  "agent_type": "codex",
  "event_type": "response",
  "status": "success",
  "tokens_in": 640,
  "tokens_out": 2104,
  "model": "gpt-5.6-sol",
  "project": "frontend",
  "branch": "redesign-nav",
  "source": "otel",
  "client_timestamp": "2026-02-18T18:06:45.019Z",
  "metadata": {
    "type": "turn_complete"
  }
}
```

### Claude Instruction-Load Example

```json
{
  "session_id": "claude-session-001",
  "agent_type": "claude_code",
  "event_type": "instruction_load",
  "status": "success",
  "project": "myapp",
  "source": "hook",
  "metadata": {
    "file_path": "/Users/me/Dev/myapp/CLAUDE.md",
    "memory_type": "Project",
    "load_reason": "session_start"
  }
}
```

Instruction-load metadata may also contain `globs`, `trigger_file_path`, and
`parent_file_path` when Claude supplies them. The hook never reads or emits the
instruction file's contents. Delivery is asynchronous and best-effort; a
configured SessionStart marker without any received load event does not prove
an observed-empty instruction set.
