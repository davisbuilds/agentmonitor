# Architecture

This document describes AgentMonitor's system shape, data ownership, and durable
invariants. Exact routes, columns, and module exports remain authoritative in
source.

## System Flow

```text
Claude hooks ───────┐
Codex OTLP ─────────┼─> ingest/normalization ─> SQLite ───> v2 reads ──> Svelte /app/
session JSONL/DBs ──┘                         │                 └──────> amon CLI
                                              └─> SSE ─────────> Monitor + live stream
```

1. Claude hooks, Codex OTLP exporters, generic clients, and historical importers
   produce normalized events or session-browser projections.
2. SQLite stores authoritative local event history, parsed session history,
   operational metrics, provider quota snapshots, and small derived summaries.
3. `/api/v2/*` serves the canonical Svelte application and agent-first CLI reads.
4. SSE carries current activity to Monitor and its live stream without making the
   stream an authoritative store.

## Product And Runtime Boundaries

- The Svelte SPA at `/app/` is the canonical web console; `/` redirects to it.
  An optional read-only macOS 15+ SwiftUI menu bar companion (`macos/`) offers
  a glanceable popover over `/api/stream`, `/api/provider-quotas`, `/api/health`,
  and `/api/v2/*` and deep-links into `/app/` for full inspection.
- `/api/v2/*` is the only read contract. V1 remains for event and OTLP ingestion,
  provider quota bridges, health, and shared SSE; it serves no reads.
- `amon` is the preferred local operator command; `agentmonitor` is an equivalent
  executable alias.
- The TypeScript/Node runtime on `127.0.0.1:3141` is the single backend. The removed
  Rust spike is preserved in Git history; product direction lives in
  [VISION.md](../project/VISION.md).
- `amon serve` runs that backend and normally exposes
  `https://agentmonitor.localhost` through the pinned Portless CLI. Hooks, OTLP,
  and direct API clients continue to use the fixed loopback backend.

Core local operation does not depend on Postgres, Langfuse, or a model-provider
API key. External exports and model-assisted features remain optional. The current
runtime and storage boundaries stand independently of the longer-term platform
possibilities described in the vision.

`src/runtime.ts` owns startup and shutdown. It acquires exclusive ownership of the
canonical database path before opening HTTP or starting background work. A second
runtime targeting the same database fails early; separate database paths may run
concurrently. The runtime initializes the schema before binding HTTP, then runs
warmup after the listener opens. It yields between trace backfill batches and
watcher sweep files, and attaches live watchers before the initial sweep. Health
reports warmup progress independently of HTTP liveness. Bind failure and shutdown
stop listeners, timers, SSE clients, watchers, quota work, read workers, and
SQLite before releasing ownership.

The Analytics and Usage routes run their reads on a pool of worker threads
(`src/analytics/read-pool.ts`, `AGENTMONITOR_READ_WORKERS`, default 4). Each worker
opens its own query-only connection, a WAL reader beside the main thread's writer,
and runs the named reads in `src/analytics/read-tasks.ts`. A page's parallel
requests therefore run side by side, and ingestion on the main thread does not
wait behind them. The pool learns how long each named read usually takes: reads
over 100 ms are bulk and hold at most all but one worker, and a free worker takes
the oldest quick read before any queued bulk read, so a page's cheap cards do not
queue behind its slow ones. Workers start on demand and exit after ten idle minutes,
returning their memory (each warm worker holds a few hundred MB). A read task must not write: the worker's connection rejects
it, so the one write these routes need, the skill catalog snapshot refresh,
runs on the main thread before dispatch. Without a running pool (tests, CLI, or
`AGENTMONITOR_READ_WORKERS=0`) the same tasks run inline.

## API And CLI Boundaries

- V1 routes are composed in [`src/api/router.ts`](../../src/api/router.ts).
- V2 routes are composed in [`src/api/v2/router.ts`](../../src/api/v2/router.ts).
- Ingestion, session lifecycle, provider quota, and SSE stats SQL stays in
  `src/db/queries.ts`; v2 reads and aggregates stay in
  `src/db/v2-queries.ts`. Route handlers should coordinate these modules rather
  than embed query logic.
- The external event-ingest contract is defined by
  [`src/contracts/event-contract.ts`](../../src/contracts/event-contract.ts) and
  documented in [event-contract.md](../api/event-contract.md). HTTP ingest
  handlers normalize `cwd` and workspace paths purely as strings
  (`src/util/project-path.ts`) without filesystem probing or implicit Git
  subprocesses; filesystem-based repository resolution stays confined to local
  importers, watchers, and CLI commands (`src/util/project-identity.ts`).
- `/api/provider-quotas/*` enforces a 64 KB JSON body limit, explicitly picks
  and validates accepted snapshot fields, and persists `provider_quotas.raw_payload`
  only through a central per-provider allowlist and 4 KB UTF-8 byte cap
  (`src/provider-quotas/raw-payload.ts`).
- [`src/api/local-origin.ts`](../../src/api/local-origin.ts) guards every `/api`
  request: writes with a foreign `Origin` and, on a loopback bind, any request with
  a non-loopback `Host` are refused. Local clients stay trusted; web pages do not.
  Its error handler answers unhandled errors with a bare 500, never a stack trace.
- `src/cli.ts` is the executable entrypoint. One-shot commands call shared service
  or query modules directly; commands that require live HTTP or SSE contact the
  running server. This keeps CLI and UI reads on the same domain contracts.

Exact endpoint and command inventories change with source. Use the route files
above and `amon --help` rather than copying lists into this document.

## Storage Ownership

SQLite runs in WAL mode. The schema and compatible migrations live in
[`src/db/schema.ts`](../../src/db/schema.ts). The important ownership groups are:

- **Event history:** normalized events, session lifecycle, agent identity, import
  state, and deduplication.
- **Session browser:** browsing sessions, messages, turns, items, tool calls,
  watcher checkpoints, pins, and skill-context evidence derived from local
  transcript sources. A session keeps the directory it started in (`cwd`),
  which names its repository for git activity; it stays local, out of API
  responses and exports.
- **Git activity:** commits in those repositories, or for a directory that
  is not one, the repositories directly inside it (`git_commits`, with
  `git_repos` recording each one's last read), read from local git by a
  background child process: hashes, times, authors, subjects, co-author
  trailers and changed paths, never contents. Configured Git directory
  exclusions filter local collection before the log is read, including linked
  worktrees resolved to an excluded common repository. Existing local cache
  rows can be pruned separately using the same exclusions. Merge commits are
  kept with `is_merge` to record merged pull requests. Each commit's `landing` says
  whether it reached a main branch: any remote's default, since a fork's
  `origin` is upstream. GitHub's answer for each pull request sessions opened,
  and for each the signed-in user merged in the last year, is cached in
  `github_pull_requests` (state, times, size, author kind), with its commits in
  `github_pull_request_commits`. A merged or closed state is final: a later
  answer that the pull request no longer exists keeps it; `github_pull_request_search` records which
  months of merges were read, per GitHub login. These are asked read-only through `gh` only with
  `AGENTMONITOR_GITHUB_LOOKUPS=1`, the only git activity that leaves the
  machine, naming only repositories, numbers and merge dates. Without it, a
  local merge commit gives its pull request's commits (`source = 'local'`),
  which GitHub's list replaces when one arrives. Attributing a commit to the
  session that made it, and allocating spend to what it produced (cost per
  outcome), happen at read time; neither is stored.
- **Operational state:** content-free OTEL metrics and provider-native quota
  snapshots. `provider_quota_bucket_history` stores absolute readings per pool;
  continuous equal observations extend `observed_until`, while changes, failures,
  gaps, and collection-context changes split intervals. Bounded
  `provider_quota_collection_state` holds the latest context and public buckets.
  Legacy `provider_quota_samples` remains supported without historical rewrites.
  Codex, Claude, and Antigravity record failed polls as errors and retain the
  last good values with their original read time (`windows_observed_at`).
  Collection state is per provider, so a failure from a collector other than
  the one that produced an available reading records only its error and
  attempt time, leaving that reading's status, source and history intact. On
  macOS, Claude reads its existing Keychain credential for Anthropic's usage
  endpoint and, when that yields no reading and a token file is configured,
  the rate-limit headers of one minimal inference request. Antigravity invokes the bounded native `agy usage --json` command,
  preserving separate model pools without persisting the broad response wrapper.
  Polling and statusline bridges share timestamp ordering. Quota reads
  compute `stale` from refresh status, reported window resets and observation
  age. Operational metrics never enter usage or event-count aggregates.
  Each OTLP point carries the same retry key as usage points, so an exporter
  resend is stored once.
- **Execution receipts:** opt-in host-authored launcher attempts, imported from a
  private spool into a separate ledger. They never create native sessions, usage
  events or trace summaries; see [the contract](../api/execution-receipts.md).
- **Lean trace quality:** one content-free `session_trace_summary` per session and
  `trace_quality_export_state`. Observation trees are projected from source rows on
  demand; the removed trace/observation/score/prompt warehouse is not recreated.
- **Persisted insight output:** generated insights retain the scope and coverage
  evidence used to create them.
- **Insight provider access:** `resolveInsightAccess` (`src/insights/service.ts`) decides
  between a signed-in provider CLI and an API key for both generation and the status the
  app reads. `src/insights/subscription.ts` runs the CLIs so that they leave no session
  behind for the importers to pick up.
- **Model-use rollup:** `model_use_quarter_hours` holds each agent's first use of
  each model per UTC quarter hour, the input to the change markers, folded from
  `events` up to the id recorded in `analytics_rollup_state`
  (`src/db/model-use-rollup.ts`). A read adds the events after that id, so it is
  exact between folds. Triggers on `events` mark it dirty when a folded event that
  counts is deleted, or its agent, model, source or time changes; inserts never
  fire them, because `AUTOINCREMENT` ids always land after the folded range. A
  dirty rollup, a changed definition or a missing trigger makes reads scan every
  event, and the writer's next fold (startup warmup, then every minute) discards
  and rebuilds it in short chunks. Bulk rewrites (data migrations, fragment
  pruning) drop the triggers first with `suspendModelUseRollup`, since any
  trigger on `events` makes each deleted row cost about five times as much.
- **Harness observations:** what each transcript source holds, as counts and
  never content: record kinds by harness version, with the first and last
  record time of each (`harness_observations`, one row set per source in
  `harness_observation_sources`; `src/drift/`). A source is one transcript
  however it is stored: a Codex rollout and its compressed form, or an
  Antigravity conversation store and its transcript file. A Claude Code
  workflow run's `journal.jsonl`, kept under a session's `subagents/workflows/`,
  is not a transcript: sync, import, the file watcher and the tally all leave
  it out (`isClaudeTranscriptFile`), and each sweep drops what an earlier
  build stored for one. The server tallies a
  source in the background once it has changed and gone idle, replacing that
  source's rows whole, so nothing is counted twice. A kind is classified as
  read, known but unused, or unknown when the rows are read, against the
  catalog in `src/parser/record-types.ts`. The same rows hold yield counts
  under their own kind prefixes: how many records could have carried a value
  the parsers take, and how many did (`src/drift/yields.ts`). A yield counted
  once for a whole source, such as whether a Codex rollout the model answered
  in holds a token count, is stored the same way. They are judged
  between harness versions when read. Whether live sessions also left a
  transcript is not stored: `src/drift/arrival.ts` reads it from `events` and
  `browsing_sessions` when the report is built. A fall accepted as the new
  normal is an entry in `src/drift/dispositions.ts`, applied when the rows
  are read, so it is reviewed in the repository and holds on every host.
  `amon drift report` (`src/drift/triage.ts`) explains each finding from the
  same rows, and is the one reader that opens a transcript again: for the key
  names and value types of one record, never a value. Live events give a session a
  row of their own, so only a row with a `file_path` counts as a transcript. Unlike the other derived tables,
  these rows outlive the transcript they came from, so they cannot be rebuilt
  once a harness deletes it. Adding the two tables did not raise the schema
  version: a build from before them still opens the store.
- **What the ingest routes drop** is counted in a third table,
  `harness_ingest_outcomes`: one row per day, harness, harness version,
  channel (OTEL logs, OTEL metrics, event posts), name and outcome. The OTEL
  parsers and the event routes give every record one outcome as they handle
  it (`src/otel/parser.ts`, `src/api/otel.ts`, `src/api/events.ts`, the hook
  spool drain); the counts are held in memory and written every 15 seconds
  and at shutdown (`src/drift/ingest-outcomes.ts`), so ingestion never waits
  on them and a failed write loses no request. Only names are kept, each
  checked against a fixed pattern, with caps on names and versions per day.
  Rows carry a revision: a digest of the parsers' name tables
  (`src/drift/ingest-revision.ts`). An outcome is decided when a record
  arrives and cannot be decided again, so only rows under the running build's
  revision are judged, and a build that maps a name starts a clean count.
  Which dropped names are expected is a reviewed list in
  `src/otel/known-unused.ts`. Rows older than 90 days are deleted. Like the
  tally tables this one cannot be rebuilt, and adding it did not raise the
  schema version; an existing store gains it at the next start.

Source events and parsed session rows remain authoritative. Derived summaries must
be rebuildable and must never silently replace their inputs.

### Database Safety

- Current-schema reads use SQLite's WAL read path while the server may hold the
  writer. Writer initialization uses `PRAGMA user_version` and required schema
  objects to skip redundant migrations on current stores. CLI previews open a
  dedicated read-only connection.
- A build refuses a store whose `PRAGMA user_version` is newer than the data
  schema version it knows. Every opener checks before it reads or writes: server
  startup, schema initialization, the read-only and writable connections, and
  the maintenance writers (repairs, pruning, compaction). Only
  `amon database backup` copies such a store, because a copy does not interpret
  the schema.
- Transcript-backed `session_items` can hold a reference to the message
  content block their payload came from, instead of a second copy of its text
  ([Wave C spec](../specs/2026-12-03-transcript-reference-rows-spec.md)).
  - Schema version 34 adds the `ref_*` columns.
  - Version 35 writes them: `insertProjectedItem` stores a reference
    whenever resolver v1 reproduces the item's payload byte for byte and the
    reference saves at least 64 bytes. Everything else stays inline, including
    hook and OTEL items and items redacted by a capture setting.
  - The v35 upgrade converts existing items the same way, inside the
    migration transaction. It runs only in the process that owns the store:
    `initSchema` claims runtime ownership before it writes the rollback backup.
    The runtime and `initWriteDb` pass `keepRollbackCopy`, which keeps a
    `rollback.db` that still holds the store from before an unfinished parser
    upgrade instead of replacing it.
    A process that finds another owner refuses with
    `ReferenceConversionPendingError`, while CLI reads stay on the
    read-compatible v34 and never convert.
  - Every reader that serves item payloads goes through `resolveItemRows`
    (`src/db/item-references.ts`). It rebuilds the payload from the message
    with a resolver version, and checks the stored SHA-256 prefix and byte
    length.
  - A missing or foreign message, an unknown resolver, or a hash mismatch reads
    as an explicit `{"unavailable":true,...}` payload, never as other content.
  - Resolver v1 (`src/live/item-resolver-v1.ts`) is a frozen copy of the item
    pipeline that imports no project code. A normalizer change that would alter
    resolved bytes needs resolver v2 and a schema version.
  - A reference row keeps the fields SQL readers extract inline in
    `payload_json`: call and tool IDs, outcome, item type, tool name, error flag
    and output bytes.
- Query plans on the installed store are evaluated with `sqlite_stat1` absent.
  Index changes are checked against the recorded query corpus and populated
  fixtures before a schema migration retires any index.
- `amon database backup` uses SQLite's online backup API through a separate
  connection, validates the staged database, and publishes it atomically. Copying
  the live main/WAL/SHM files is not a supported backup procedure. Every online
  copy goes through `copyDatabase` (`src/db/backup.ts`), which holds one read
  transaction for the whole copy: without it SQLite starts the copy again after
  each commit from another connection. The WAL can grow until the copy ends.
- Growth is bounded without rewriting the live file: connections cap the WAL a
  checkpoint leaves behind, and the server merges the FTS index in short steps so
  dead entries from deleted messages do not accumulate. Reclaiming free pages
  (`VACUUM`) is never automatic; `amon database compact` does it only under runtime
  ownership and after a validated backup. See
  [Storage Maintenance](OPERATIONS.md#storage-maintenance).
- Historical live bloat and OTEL metadata maintenance inventory the database
  under a read-only snapshot. Apply acquires runtime ownership, validates the
  opened file identity, and rechecks the inventory digest in one immediate
  transaction. Native Codex import twin pruning preserves event and usage rows
  and recomputes their trace summary on the transaction's write handle.
- Event import state and session-browser watcher state protect different tables.
  Re-importing events cannot reconstruct missing messages or tool calls when
  watcher hashes say files were already parsed. The recovery path is
  `amon sync sessions --source all --force` after preserving the database.

Operational procedures live in [OPERATIONS.md](OPERATIONS.md).

## Ingestion And Session Projection

### Events

Event producers pass through `normalizeIngestEvent` before insertion; that
includes events derived from OTLP logs and usage metrics. The contract
enforces required identifiers, closed event/status/source enums, finite
non-negative usage fields, timestamp normalization, UTF-8-safe payload limits,
and optional `event_id` deduplication. OTLP records get a derived `event_id` so
exporter retries collapse. `created_at` is server receive time;
`client_timestamp` is producer time.

Codex exports one OTLP log per streamed chunk (deltas and lifecycle markers such
as `response.created` or `response.output_item.done`). These records carry no
content, usage or error. The parser drops them on both transports,
`codex.sse_event` and `codex.websocket_event`. It keeps `response.completed`
(usage), `response.failed` (error) and every other response kind.

`insertEvent` writes the agent, session, and event in one transaction, so a
failed insert never leaves a session with no event. Live post-ingest hooks
(`HarnessAdapter.onEventIngested`, covering Codex summary projection and Claude
`claude-hook` projection) run after that commit via the harness registry; if one
fails, the failure is logged and the stored event still stands. Live ingest
boundaries (`POST /api/events`, `POST /api/events/batch`,
`POST /api/otel/v1/logs`, `POST /api/otel/v1/metrics`, and hook-spool drain)
broadcast any resulting live projection update over `liveBroadcaster`
(`/api/v2/live/stream`) for newly stored events only (never on deduplicated
events or offline imports). A summary increment older than the session's
`last_item_at` (a spooled hook drained late) still projects its item but leaves
`live_status`, `ended_at`, and `last_item_at` alone, and the broadcast reports
the stored lifecycle.

### Harness Adapters (`src/harnesses/`)

Each supported local agent harness (`claude`, `codex`, `antigravity`) is
registered once in [`src/harnesses/registry.ts`](../../src/harnesses/registry.ts)
behind the typed `HarnessAdapter` interface in
[`src/harnesses/types.ts`](../../src/harnesses/types.ts). Adapters operate at
the harness lifecycle unit — preserving Codex's cross-file rollout
reconciliation and Antigravity's dual `conversations/` + late-attached `brain/`
watchers without forcing a single-file abstraction:

- Identity and defaults (`id`, `eventAgentType`, `importSource`,
  `importParserVersion`, `watcherParserVersion`, `defaultIntegrationMode`,
  `defaultFidelity`), backing `src/util/agent-identity.ts` and CLI `--source`
  validation.
- Root resolution, discovery, historical import (`importAll`), session-browser
  sync (`syncFile`, `syncAll`, `syncAllAsync`), and optional post-sync
  maintenance (`afterManualSync`).
- Live filesystem watching and late attachment (`createWatchers`,
  `notifyHarnessActivity`, `isSweepBusy`) consumed generically by
  `src/watcher/service.ts`, including missing-projection checks across every
  registered harness.
- Optional post-ingest live projection (`onEventIngested`) dispatched from
  `insertEvent`.

Codex summary projections preserve producer timestamps when present. Their
fallback is the event's database creation time: the known SQLite UTC format is
rendered with an explicit `Z` before projecting sessions, turns and items. That
fallback denotes observation time, not necessarily when work began. Existing
offset-free projections are not rewritten automatically, and arbitrary naive
producer timestamps must not be relabeled UTC based on appearance alone.

### Historical Sources

`src/import/` maps Claude Code JSONL, Codex session JSONL, Antigravity conversation
databases, and explicit benchmark results into the local model. Import hashes and
per-provider `parser_version` columns (`import_state.parser_version` and
`watched_files.parser_version`, sourced from `HarnessAdapter.importParserVersion`
and `watcherParserVersion`) make normal reruns idempotent and version bumps
deterministic; `--force` remains the manual override. A Claude or Codex file whose
size, nanosecond mtime, and `parser_version` match the recorded state is skipped
without a read; a cleared hash or a `parser_version` mismatch forces a full
re-parse (bypassing in-memory watcher checkpoints and forcing live
`session_turns`/`session_items` rebuilds even when `messages.content` is
unchanged). Shared decoders in `src/parser/shared-decoders.ts` and
`src/parser/codex-subagent-boundary.ts` share transcript record interpretation (inherited-history boundary, Codex `token_count`
envelope, paginated-family detection, Codex session-id derivation, and Claude
child-agent identity, project derivation, and mode aggregation) across both `src/parser/`
and `src/import/`. During runtime, the Claude and Codex watcher passes check
`import_state` staleness on every file pass and trigger a throttled per-file
event import via `src/watcher/import-scheduler.ts` (`AGENTMONITOR_IMPORT_THROTTLE_SECONDS`,
default 30s), reusing the bytes or per-member read cache already read by the
watcher while keeping `watched_files` and `import_state` transactions and
parser versions independent. Scheduled periodic auto-import stays as a fallback
via `runImportAsync({ coordinateWithWatcher: true })`, keyed strictly on
`import_state` (with no `watched_files` shortcut so current files perform zero
transcript reads while stale files still recover), yielding between files with
`setImmediate`, honoring `AbortSignal`, and coordinating through
`src/watcher/sync-coordinator.ts` so active/pending watcher files and active
harness sweeps are skipped and watched Antigravity snapshots are not
double-read. A discovered transcript that is gone by the time its turn comes
(deleted, or a Codex rollout replaced by its `.zst`) is reported with an
`error` on that file's result, and the run continues with the remaining files
and harnesses; the next pass picks up whatever replaced it. `amon import` acquires runtime ownership before opening the write
database and refuses while a server owns the store (since the server already
imports transcripts); `amon import --dry-run` and `amon sync sessions --dry-run`
run read-only alongside a running server and preview pending `parser_upgrades`
on a read-only SQLite handle, while `amon sync sessions` remains browse-only.

Imported events carry compact, opaque `source_ref` provenance
(`src/import/source-ref.ts`: `cc:<12hex>:u:<uuid>` or `cc:<12hex>:L<line>` for
Claude Code, `cdx:<12hex>:r:<response_id>`/`L<line>`/`meta`/`end` for Codex, and
`agr:start`/`agr:step:<idx>`/`agr:gen:<idx>` for Antigravity; `NULL` for
`hook`/`otel`/`api`/`benchmark` rows, with no extra index on `events`). Complete
(non-date-scoped, well-formed) imports across all three harnesses reconcile
transactionally per file via `idx_events_session_reconcile`, matching by
`event_id`, then `source_ref`, then one-time legacy fallback when `source_ref` is
`NULL`. Reconciliation updates canonical `event_id` renames and field corrections
in place, deletes stale rows owned by that physical file, refreshes
`session_trace_summary`, and commits `import_state` atomically — while strictly
isolating non-import rows (`source != 'import'`), parent versus `agent-*.jsonl`
child transcripts sharing a `session_id`, and resumed-transcript `event_id`
collisions. Date-scoped or malformed files fall back to append-only without
deleting rows or bumping stored `parser_version`. Which copy of a Claude line
carries its usage, when a resumed transcript repeats its predecessor's lines, is
decided in one place (`src/import/claude-line-lineage.ts`), read by both
`amon costs repair-claude-usage` and the Claude reconcile, so a re-import never
re-bills a copy the repair zeroed; the append-only path never writes usage onto
a row that bills nothing.

Antigravity importer and watcher discover SQLite conversation databases across
both `~/.gemini/antigravity-cli/` and `~/.gemini/antigravity/` (ignoring legacy
`.pb` blobs, with single-root override via `AGENTMONITOR_ANTIGRAVITY_DIR`),
share one read-only SQLite snapshot reader (`src/import/antigravity/snapshot.ts`,
using fast-fail + async backoff requeue on `SQLITE_BUSY` in live watcher passes
and bounded retries in standalone CLI commands), and use composite stat-stamp
fast-skip plus separate WAL-aware hashes (`importHash` over `.db` + non-empty
`.db-wal` + summary row, and `watcherHash` also folding the preferred
transcript), so WAL-only writes update both browser and event/usage projections
without waiting for a checkpoint. The in-memory hash cache behind the fast-skip,
like the Codex rollout header cache, only stores a result once every stamped
file's mtime is more than 2 s older than the stat (`src/util/settled-mtime.ts`),
because a same-size rewrite in the same timestamp tick leaves the stamp
unchanged. The token leaves out `.db-shm` and an empty
`.db-wal`: any reader, the sync included, creates them, and counting them
re-parsed unchanged conversations. It also keeps
`watched_files.parser_version` and `import_state.parser_version` independent so
each pipeline can upgrade without forcing a full re-parse of the other. Antigravity generation events key
by stable identity (`messageId`, then `providerAssignedMessageId`, then
`gen_metadata.idx`) while bridging legacy ordinal `gen:i` IDs against duplicates,
decode native LLM latency (`time_to_first_token` + `streaming_duration`) into
`events.duration_ms`, and `amon costs repair-antigravity-usage` atomically reconciles legacy rows,
`sessions` totals, and `session_trace_summary`. Benchmark
events use `source='benchmark'` and remain excluded from normal activity and usage
aggregates unless a benchmark-aware read explicitly includes them.

Codex's native thread identity (`session_meta.payload.id`) can span several
physical rollout files after pagination or revert. The physical rollout UUID
comes from the filename; a `history_base.thread_id` names that physical UUID,
despite the field's name. Its decoded-byte offset and exclusive ordinal select
an exact ancestor prefix. The shared history resolver validates ownership,
complete-record boundaries and ordinals, rejects cycles and ambiguous or missing
sources, and bounds depth and decoded bytes. Compressed files use decoded bytes
for the same bookmarks. Repeated metadata envelopes remain context: the first
header owns the physical file, and a copied parent's header is accepted only
inside an explicitly marked subagent prefix that names that parent.

The native session owns its `import-cdx-` ledger across all discoverable physical
members. Each member reads its bounded ancestors to initialize counters, request
totals and model context, then emits only its own usage. Positional continuation
ids include the physical rollout identity; native request ids retain their
`response_id`. The ledger preserves requests actually billed in an old rollout's
suffix even when a revert excludes them from the current conversation. An opening
counter that repeats the ancestor total bills nothing anew.
For a full replacement without a bookmark, an exact copied record prefix from
an older same-thread rollout also initializes accounting without being billed
again. This compatibility check preserves timestamps and nested record values;
equal cumulative totals alone do not establish copied history.

A changed family is reconciled once, independently of file discovery order.
Its import rows, summary projection, trace summary, invocation mode and every
owned member's import hash commit in one transaction from the same source reads.
Rows from other producers for the same session are never touched. A date-scoped
import only appends. An ordinary rollout with an unparseable line also takes the
append-only path, because a missing line would make later rows look stale.
Paginated history requires complete source records: malformed records or invalid
or missing references fail before any ledger replacement or successful hash
commit; the last complete stored history remains.
A session projected as a full transcript is left alone.

A `thread_spawn` subagent rollout can open with a copy of its parent's history,
re-stamped at spawn time. The subagent's own activity starts at its first
`turn_context` whose UUIDv7 `turn_id` time is at or after the session id's time.
Copied counters and file edits before that line advance the event index but
emit nothing, so the child's own ids are unchanged. A subagent with no datable
turn is billed as before and flagged `_subagent_boundary: unresolved`.
`amon costs repair-codex-usage` applies both rules to rows stored earlier (see
OPERATIONS).
The session browser uses the same boundary: a subagent's transcript, tool calls
and context observations start at its own first turn, keeping only the
instruction preamble written before the copy; the parent session shows the
copied turns. Only inherited turns or requests mark a copy, so a child's own
compaction before its first surviving turn stays. Plain forks (`forked_from_id` without `thread_spawn`) and
unresolved subagents keep their whole rollout.

The boundary rests on how Codex lays out subagent rollouts and mints turn ids
today. On 2026-09-24 every `thread_spawn` rollout from Codex 0.94.0 to 0.156.1
had a datable turn and a boundary. A layout change would make the parse fall
back to billing the whole rollout. Re-measure when `amon costs
repair-codex-usage` reports `subagent_boundaries_unresolved` above 0, when a
new subagent's import/OTEL ratio leaves 0.95-1.02, or on a Codex minor version
that changes subagent behaviour.

A subagent session records the handle its parent uses to address it in
`browsing_sessions.agent_handle`. That is Claude Code's agent id (the session
is `agent-<id>`), Codex's `agent_path` (`/root/<task>`, nested as
`/root/<task>/<subtask>`), or Antigravity's conversation id. A spawn call
records the handle its result names in `tool_calls.subagent_handle`: the
`toolUseResult.agentId` of a Claude `Agent` call, the `task_name` path a Codex
`spawn_agent` output returns, or the conversation an Antigravity
`invoke_subagent` result names. A Claude subagent's own transcript omits
`toolUseResult`, so there the handle comes from the `agentId:` line that ends
the result text. `insertParsedSession` links a call to the child with the same
parent and the same handle in `tool_calls.subagent_session_id`, whichever of the
two sessions syncs first. A Claude call names its child session (`agent-<id>`)
directly, because Claude records every subagent, nested ones included, under the
root session. A child that names no handle of its own takes the one its parent's
call gives. Links are maintained after insert, so the stored-prefix comparison
does not treat them as part of a tool call.

Codex `response_item/agent_message` records become `messages` rows with role
`agent`. Each holds one `agent_message` block: `author` and `recipient` agent
paths, a `message_type` (`message`, `final_answer` or `new_task`), and either
`text` or `encrypted: true`. Codex encrypts most message bodies and every
`spawn_agent` and `send_message` `message` argument; the parser replaces each
Fernet token, in tool arguments or quoted in message text, with a size marker.
The Codex adapter projects these blocks as `inter_agent_message` live items.
Prompt capture governs their text: with it off, the item keeps `author`,
`recipient`, `message_type` and `encrypted`, and is marked redacted.
They stay inline: resolver v1 does not resolve an `agent_message` block. A
subagent's copied parent history is cut before parsing, so it adds none.
Agent rows count toward a transcript's length and its activity minimap. They
are not prompts, so user-message counts and daily activity evidence leave them
out.

`src/parser/user-message.ts` decides which user-role messages the user sent
(FEATURES.md → Analytics And Skill Evidence). The parsers, the live adapters and
the per-message queries share it, so a session's `user_message_count` equals the
count over its rows. The Claude parser marks each content block its transcript
records as added (`isMeta`, `isCompactSummary`, a sidechain, or an `origin` other
than `human`) with `injected: true`; the text decides for the rest, which covers
Codex and rows stored before the mark. With prompt capture off, a live
prompt item keeps that mark in place of its text, so a recount still agrees. Schema v44 recounts stored sessions from
their messages, so it needs no transcript. Recognizing old rows by text came
within 1.4% of re-reading the Claude transcripts on one host, and matched every
Codex session still on disk.

A pin names a message by ordinal. When a re-sync rewrites the tail of a
transcript, `insertParsedSession` moves each pin in that range to its message's
new ordinal, matched by role, content and timestamp.

Codex 0.154+ writes a `token_usage_record` per API request, with the
request's usage and the thread's running total. When a rollout's own records
cover its usage from the resolved ancestor baseline (zero for an original
rollout), the import bills one row per record, as the Claude import bills one row
per assistant message. A continuation's first request can therefore be billed
before its next cumulative counter arrives:

- each row is keyed by the request's `response_id`;
- it is priced one request at a time with the model its own record names
  (Codex 0.174+), or its turn's model when the record names none;
- its `_usage_source` is `compaction` when a `compacted` line names it by
  `compaction_response_id`, and `request` otherwise.

Counter lines then bill nothing but keep their place in the event index, so
file-change ids do not move. This covers the requests the cumulative
`token_count` leaves out (compactions, and requests of turns later aborted), so
the rows add up to Codex's own total for that physical member's span. Across a
reverted family, the ledger is checked against the sum of those spans, which can
exceed the current leaf's conversation total.

A rollout without records, or whose records start mid-thread (a session begun
before 0.154), bills from the cumulative counter instead. So does one whose
records may be incomplete: their usage does not add up to the last record's
thread total, the counter grows past that total (it leaves requests out but
adds none), or a line with lines after it does not parse (a partial last line
is a write still in progress). On that path a
compaction is billed as its own row when both of these hold:
- the named record is this thread's own;
- the counter's gap to the thread total grew by exactly that record's usage
  since the previous counter.

When the gap check fails, nothing is billed: for example, the counter already
includes the compaction, it reset, or other unrecorded usage landed in the same
window. The miss is counted on `session_end` as `_compactions_unbilled`.
`session_end` names the instrument used in `_usage_instrument` (`request` or
`counter`), and carries Codex's `total_thread_tokens`, which the repair checks
against.

Codex import event ids are positional: `src/import/codex.ts` derives them from a
counter over *emitted* events, so skipped, malformed and zero-delta lines do not
shift them, and rewritten rollout content is reconciled under the same ids.
Changing which events are emitted, or their order, re-keys every stored row; the
next import would stop matching them and duplicate the history. Unlike the
Claude importer, Codex import has no legacy-id bridge to absorb such a change.
Compaction rows are keyed by the request's `response_id` and advance no counter.
A switch to the producer's `ordinal` was evaluated and rejected on 2026-09-22:
the counter and the ordinal agreed across 120 real rollouts, and no rollout
shared a `session_meta` id, so it would have re-keyed every stored row for no
measured gain. Tests in `tests/import.test.ts` (`pins the Codex event-id
derivation against accidental re-keying`, `skipped, malformed and zero-delta
lines do not shift later event ids`) and `tests/codex-import-usage.test.ts`
(`counter rows keep the ids they had before compactions were billed`) pin this.
A derivation change needs a legacy-id bridge first, mirroring
`src/import/index.ts`'s ownership rule; do not simply update the pinned
expectation.

### Session Browser And Live

`src/watcher/` discovers and reparses supported local session files. Parsed session
history is persisted independently from event import so transcripts, turns, tool
calls, search, and skill analytics can be rebuilt from their source files. A
re-sync keeps the stored messages and tool calls that match the new parse and
rewrites from the first difference, so an appended transcript writes only its new
rows while a rewritten or truncated one is still replaced where it changed.
Claude, Codex, and Antigravity create turns only for transcript messages that
produce live items. Live projection resumes after the highest stored message
ordinal and rebuilds from the start when an earlier projected message changes.

A session's live status says how recently it was active: live within five
minutes, active within fifteen, ended after that (`src/live/live-status.ts`).
Writers store the status they derive, but a row that stops receiving writes
keeps it, so a producer that goes quiet (most often a session known only from
telemetry) would read as live indefinitely. Readers (session rows, the live
list's filters, the skill-context `active` flag, Skills date windows) re-derive
a stored live or active status from the last activity; an explicit end, or any
other stored status, is read as stored. The SQL and TypeScript readings agree,
and both read an offset-free activity time as UTC, as SQLite does.

Search indexes the text of the stored content blocks. The FTS5 index's content
table is the `messages_search` view, which extracts every string value except
block bookkeeping keys outside a tool's input with `json_tree`, and the
`messages` triggers derive the same text, so no text is stored twice and any
writer keeps the index current. The schema guard rebuilds the index whenever
the stored view differs from the current rule.
FTS5 cannot scan that view from inside the index, so its `rebuild` command and
rank-1 `integrity-check` fail; `rebuildMessageSearchIndex` refills the index, and
the tests compare it with one built from the view.

The server also parses only what was appended. After each Claude or Codex parse
it keeps an in-memory checkpoint with the bytes parsed, their hash, the parser's
running state, and separate counts for transcript messages and stored turns.
The next sync hashes the file and continues from the checkpoint only when the
file still starts with exactly those bytes and the stored session still matches
what that parse wrote. Otherwise, after a restart, under `--force`,
or when the file ends inside a line, it parses the whole file. A Codex parse
leaves no checkpoint while a later line could still change what it produced:
before `session_meta`, before a subagent's own first turn, or after a catalog
recorded a model or window that only a later line would give.

For paginated Codex history, the watcher selects the newest unreferenced leaf by
its creation timestamp, resolves its bounded ancestors, and writes the current
conversation under the native thread UUID (`session_meta.payload.id`). Syncing an old
physical file still selects that current leaf; it cannot restore a reverted
conversation tail. Missing or invalid dependencies preserve the previous browser
projection and report an error. This conversation projection intentionally differs
from the usage ledger, which keeps the costs of discarded requests.

Codex browser history, event history, Live projections, Search, Analytics, and
`session_trace_summary` all share the lowercased native thread UUID
(`session_meta.payload.id`, falling back to the first UUID in the rollout
basename, or the basename unchanged if none is present). OTEL and API or hook
events write summary projections directly onto that native UUID; transcript
sync upgrades the same row in place to `codex-jsonl`, and subsequent OTEL/import
events avoid overwriting transcript-backed live turns or items. Schema `v33`
(`src/db/migrations/codex-native-identity.ts`) runs an idempotent transactional
migration that deduplicates multi-rollout groups (including double-UUID
replacement basenames), merges legacy `rollout-*` rows into their native UUID
twins across all child tables (messages, tool calls, turns, items, context
observations, pins, expected skill realizations, export state, events, and
Monitor sessions), and invalidates affected `session_trace_summary` rows for
unified re-derivation. Read surfaces query `browsing_sessions` and
`session_trace_summary` directly with no SQL alias CTEs; `/api/v2/sessions/:id*`,
`/api/v2/live/sessions/:id*`, `/api/v2/monitor/sessions/:id*`, and
`amon monitor tools` retain a lightweight route/parameter fallback so old
`rollout-*` links resolve transparently to their native UUID.
Summary-only sessions stay listed unless a caller passes `exclude_empty=true`.
List totals are not usage-session totals: usage counts distinct usage-bearing
event session IDs in the event-time window, while browser history can include
subagents and omit transcripts that were never projected.

The additive `/api/v2/activity/sessions` read joins ordinary event evidence with
browser identities by native session ID without requiring a transcript. It
normalizes the known `claude_code` event / `claude` browser labels and exposes
usage, event, browser and readable-transcript evidence separately. No new
persistent summary is created. It preserves projected browser starts where
present; otherwise it uses first timed event evidence. Unknown timezone evidence
remains unresolved. This observed inventory includes subagents and does not
claim complete capture, execution counts, or billing completeness.

Daily activity is a separate aggregate read, not another session inventory.
It uses dated work on each local day and keeps native conversations, delegated
agents, internal jobs and unclassified evidence distinct. Codex parsing retains
native source/parent lineage and honors creation time despite inherited fork
history. Positive user-message evidence is required for conversation
classification; telemetry-only identities stay unclassified. Unknown timestamp
counts and capture limitations travel with the response. The bounded daily read
does not change billing, delete projections, or export content.

Live adapters under `src/live/` normalize current sessions and declare fidelity:

- Claude hooks project a `claude-hook` (`summary`-fidelity) live row before the
  first JSONL flush and upgrade seamlessly in place when `claude-jsonl` (`full`
  fidelity) arrives, protecting transcript rows from later hook regressions.
- Codex rollouts (`codex-jsonl`, `watcherParserVersion: 2`) project at `full`
  fidelity including non-empty reasoning summaries (`response_item` reasoning
  and legacy `agent_reasoning`), while `codex-otel` and `codex-summary` remain
  `summary`-oriented.
- Antigravity's watcher sync uses the shared snapshot reader to project
  `antigravity-transcript` from
  `brain/<uuid>/.system_generated/logs/transcript_full.jsonl` (preferred, `full`
  fidelity when complete with no `truncated_fields`) or `transcript.jsonl`
  (marking `truncated_fields` visibly at `summary` fidelity), correlating
  parallel tool calls with native SQLite `ChatToolCall` IDs (`planner_response`
  field 7 and `steps.metadata` field 4, with compacted-step fallback matching),
  bounding stored tool outputs to 8,192 head+tail characters (after extracting
  exit codes, subagent IDs, and skill reads on full text), preserving any
  trailing unflushed SQLite `steps`, and falling back to `summary`-fidelity
  (`antigravity-sqlite`) from SQLite `steps` when absent. Authoritative
  run-state (`status`, `not_fully_idle`, `killed`) from
  `conversation_summaries.db` drives live status. Verified skill-file reads
  under recognized skill roots and `CHECKPOINT` compactions feed
  `session_context_observations` and the skill invocation ledger;
  parent/subagent lineage combines `conversation_summaries.db`
  (`parent_conversation_id`, `nesting_depth`, `agent_name`) with explicitly
  correlated `invoke_subagent` and `swarm` result `conversationId` fields;
  outbound `send_message` and inbound `<SYSTEM_MESSAGE>` `[Message]` frames
  project as `inter_agent_message` live items; and Antigravity Git/PR commands
  (including backgrounded `run_command` / `shell_exec` results stitched from
  `command_status`, `manage_task`, or `<SYSTEM_MESSAGE>` completions) enter Git
  attribution only with confirming correlated results. The same sync also
  ingests Antigravity `events` (promoting `generic` steps with SQLite
  `ChatToolCall` metadata to named `tool_use` / `file_change` events) and
  reconciles `sessions` (`active` within the activity timeout window, `ended`
  otherwise) so active root and subagent conversations reach **Monitor -> Active
  Agents** live and follow standard `active -> idle -> ended` sweep transitions.
  When a `full`-fidelity transcript exists alongside ingested events,
  `session_trace_summary` preserves `has_full_transcript` coverage, upgrades
  `projection_confidence` to `high`, reconciles `session_items` shell errors
  into `error_count`, and records explicit `usage_coverage`, `cost_coverage`,
  `cost_provenance`, `timestamp_coverage`, and `tool_outcome_coverage` signals
  (rebuilt atomically on import, sync, usage repair, and cost recalculation,
  and carried into the content-free warehouse export). `amon sync sessions`
  supports `--source claude|codex|antigravity|all` with `--antigravity-dir`.
- The Antigravity and Claude Code statusline bridges create summary-fidelity
  rows (`antigravity-statusline` and `claude-statusline`) for sessions seen
  before a conversation file sync, and update live occupancy on existing rows
  without downgrading transcript fidelity.

`src/contracts/integration-modes.ts` lists every integration mode a writer
stores, plus retired modes that older databases still hold. The projection
contract and harness adapters are typed against it, and
`tests/session-capabilities.test.ts` fails when a listed mode has no source
label in the app.

Context occupancy uses the latest request's prompt size, so it may drop after
compaction. Its denominator (`context_window_tokens`) tracks the active
compaction window when reported: Codex uses its reported `model_context_window`
(otherwise a configured default), while Claude Code and Antigravity derive the
active auto-compaction ceiling from statusline `context_window.used_percentage`
and preserve it across transcript/SQLite syncs and brief pre-compaction
overshoots (see [DECISIONS.md](../project/DECISIONS.md)). When no statusline
compaction ceiling is available (such as historical transcripts or subagents),
occupancy falls back to the model-aware or agent default window (1M for Claude,
1 MiB / 1,048,576 tokens for Antigravity). `context_pct` is capped at `100`, and
missing evidence renders as unavailable, not zero.

## Usage, Pricing, And Analytics

Stored `cost_usd` is authoritative for an event, and `cost_source` says whose
figure it is: `reported` by the producer, which a recalc never rewrites, or
`estimated` from pricing metadata, which a recalc re-derives when rates change.
Pricing metadata supplies estimates at ingestion/recalculation time and supports
model aliases, date-aware schedules, prompt-size tiers, and Fast-mode rates. A
dated rate applies at the event's `client_timestamp`, or at its stored
`created_at` when the producer gave none. Recalc, cost provenance, and the
Antigravity importer and usage repair take that instant from
`storedEventPricingInstant`, so an Antigravity estimate does not depend on which
of them last priced it. Rates load once from
the build, and startup prices any usage rows stored while their model had no
rate. Claude Code reports cost on its own cost metric, so a token-metric row whose
export also carries that cost gets a reported zero rather than a second,
estimated cost. A token-only export is still estimated. The build must copy pricing data into `dist/`; the built
asset check protects this source-versus-runtime boundary.

The token-bucket invariant is load-bearing: `tokens_in` stores uncached prompt
tokens, while `cache_read_tokens` and `cache_write_tokens` are separate additive
buckets. Codex sources that report cache-inclusive input are normalized before
storage to prevent cached tokens from being billed twice. `cache_write_1h_tokens`
is not a further bucket: it is the share of `cache_write_tokens` written to
Anthropic's 1-hour cache, which bills at 2x input rather than 1.25x, so adding it
to the other buckets counts those tokens twice.

`events.speed` is `fast` on a request that ran in Fast mode, and null on one that
ran at standard speed or did not record it. Every estimate must pass it to the
pricing registry: a recalculation without it would silently halve a Fast cost.
Only importers set it. A Codex request takes the tier its own thread's latest
`thread_settings_applied` record put in force; settings in copied parent history
belong to the parent.

Claude and Codex can each produce both live OTEL usage and later imported
transcript usage for the same session. Usage and stats reconcile that overlap at
read time, by one rule for every source:
- an OTEL usage row is excluded from rollups (the Monitor's per-session token
  and cost totals among them) when the session's import holds usage of the same
  agent at or after the row's time;
- OTEL usage the import has not reached yet, the live tail, still counts;
- raw rows remain available to monitoring and session history.

The rule matches rows by session id. Claude Code names the session on each
metric point and log record (`session.id`), not on the resource, so the parser
reads it there before falling back to the resource; a metric with neither is
stored under `unknown`, which no import can cover.

A Codex OTEL row is dated at its request. A metric usage row, such as Claude
Code's cost and token metrics, is dated at the start of the interval it covers:
a delta point's start time, a cumulative point's previous point. The first
point amon sees of a cumulative series is dated at its own time, since the
series may have started long before (amon restarted). A point exported after a
transcript's last request is therefore still covered when its interval began
before that request. Dating shifts a metric row earlier by at most one export
interval; a row whose interval straddles the import's latest row is left out
whole until the next import bills the rest, rather than counting the imported
part twice.

Usage, analytics, skill health, budgets, tier feedback, benchmarks, and insights
are derived from shared v2 query/service boundaries. Responses carry coverage
metadata when a provider or source cannot support the full requested analysis.

## Trace Quality And Export

Trace quality is a lean view over existing event and session-browser rows. It
persists a content-free session summary, projects observations on demand, and
labels source coverage so summary telemetry cannot masquerade as a complete trace.
The optional aggregate warehouse export publishes allowlisted summary fields to
AgentMonitor's own Postgres schema. Deeper trace/eval export remains deferred.

See [trace-quality.md](trace-quality.md) for the semantic and privacy contract.

## Streaming

The shared SSE broadcaster carries `event`, `stats`, `session_update`, and
`startup_ready` messages. See the
[startup health contract](../api/README.md#startup-health-and-readiness).
The live stream (Monitor's drill-in) has a separate v2 SSE stream. Both enforce connection limits,
heartbeats, disconnect cleanup, and backpressure behavior; neither replaces stored
state. Exact stream routes and payload wiring live in their route and emitter
modules.

A watcher-triggered or periodic auto-import that changes anything sends a
`session_update` of `{ type: 'auto_import', imported, refreshed, removed }`.
Those fields count the rows it inserted, rewrote, and removed because their
transcript no longer produces them. The app's Monitor store treats it as a
refresh signal, not as a delta to apply.

The server owns the Monitor's session lifecycle (`sessions.status`: `active`,
`idle`, `ended`; vocabulary in `src/contracts/session-lifecycle.ts`). The idle
sweep runs every minute and before Monitor reads, and every sweep that moves a
session sends `{ type: 'idle_check', idled, ended, transitions, timeout_minutes }`,
where each transition names a session and the status it was left in. The
Monitor applies those statuses and drops ended sessions, as its reload would.
A sweep run by a separate `amon` process is not broadcast, so on each
`idle_check` the Monitor also idles any active card quiet past
`timeout_minutes`; a session that process ended stays listed until a reload.

## Frontend (`/app/`)

Paths are relative to `frontend/`. Source is authoritative when this map drifts;
`frontend/AGENTS.md` holds the working rules for the app.

- `src/lib/components/monitor/`: Monitor tab (real-time dashboard). Monitor session rows (`GET /api/v2/monitor/sessions` and `/:id`) join their `browsing_sessions` row by primary key and carry its `title`, `first_message`, context occupancy (`context_used_tokens`, `context_window_tokens`, `context_pct`), `integration_mode`, `fidelity`, and `parent_session_id`, null when the session has no browsing row; cards and `SessionSummary` read title and occupancy from the row (`lib/monitor-session-view.ts`), with no side-fetch of the Live list. An agent card opens `MonitorStream` at `#monitor?session=…`: `SessionSummary` (the card's figures, from the Monitor store's row merged with the session's own `GET /api/v2/monitor/sessions/:id` read via `followedSessionSummary`), then the live stream (`components/live/ItemStream` + `InspectorPanel`, `stores/live.svelte.ts`). The Inspector's Events view and the no-live-record / live-view-off fallback both render `SessionEvents` (`sessionRecentEvents` in `lib/monitor-session-view.ts` merges that read with live SSE events). Legacy `#live` redirects to Monitor. `MonitorPage` renders its own `ui/FilterBar` (the Agent select, the only Monitor filter, beside `StatsBar`); `monitor.svelte.ts` applies the agent filter to live SSE events too (`applyLiveEvent`). The live stream opens at its newest page (`tail`), loads earlier pages as you reach the bottom (`before`), and reads new items after the newest one held (`cursor`); `ItemStream` renders newest first and, while you are scrolled down, pins the first visible row by its layout offset (not total height: a result folds into its call's row, which may sit above or below you), so the rows you are reading stay put (browser scroll anchoring is off on its scroller). `MonitorStream` holds the followed session's live events itself, since the Monitor's global feed keeps only its newest 200.
- `src/lib/components/sessions/`: Sessions tab. `SessionsPage` owns the `#sessions?…` hash (`q`, `sort`, `project`, `agent`, `pinned`, `session`, `message`) and shows the `SessionViewer`, or one of three list bodies picked by `sessionsListMode` (`lib/sessions-browse.ts`): the session list, a `ui/DataTable` laid out like the Benchmarks studies table (a row opens its session; the title stays a button, and a parent's subagents open in the table's `detail` row); `SearchResults` (FTS5 message search via a page-local `createSearchStore`) while a query is entered; `PinnedMessages` while the Pinned filter is on (pins filtered client-side by `filterPinnedMessages`). The Search tab and the Pinned sub-view folded in here: legacy `#search?…`, `#pinned` and `#sessions?view=pinned` links redirect via `canonicalizeLegacy*Hash` in `route-state.ts`.
- `src/lib/components/analytics/`: Analytics tab. `AnalyticsShell.svelte` hosts the tab's `ui/FilterBar` (SubTabs, date range with quick ranges, Project, Agent, and Usage's facets behind `MoreFilters`) and renders five sub-views — Overview, Usage (`components/usage/`), Skills (the filterable consultation evidence ledger), Insights (`components/insights/`), and Quality (`components/trace-quality/`). Overview holds activity panels only: top sessions live in Usage (by cost), and every skill panel (daily invocation volume + the consultation explorer) lives in Skills. Insights is listed once a provider key is configured or any insight is saved (`analytics-views.ts`, fed by `insights.availability`; an empty filtered slice does not hide it); an Insights deep link with neither renders Overview, and generating stays disabled without a key. Shared filter state + the `#analytics?view=…` hash live in `stores/analytics-filters.svelte.ts`, which the shell seeds from the URL (`attachHash`) before its first render so a sub-view deep link mounts only that view; the `analytics`/`usage`/`insights`/`trace-quality` data stores read filters from it and subscribe for refetch.
- `src/lib/components/trace-quality/`: lean Quality sub-view (one trace per session, summary-backed list + on-demand detail). `TraceQualityPage` (list + inspector), `TraceTree` (recursive observation tree, read straight from the loaded detail), `TraceCoverageBadge`, `TraceDrillInLink` (session drill-in from Usage's top sessions, the live stream's inspector, and Sessions: viewer and search results). Backed by `stores/trace-quality.svelte.ts`; `?session=`/`?trace=` ride the analytics hash. The persisted eval/dashboard depth (scores, findings, prompt rollups, score trends) was removed in the trace-quality reframe. Current local projection and deferred export boundaries live in `docs/system/trace-quality.md`; broader direction lives in `docs/project/VISION.md`.
- `src/lib/components/benchmarks/`: Benchmarks tab (segregated bake-off comparison). `BenchmarksPage.svelte` renders the studies list → study detail (arm ladder with verdict Badges + auto-generated honesty panel). Selected study rides `#benchmarks?study=<study_id>`; data via `stores/benchmarks.svelte.ts` off `GET /api/v2/benchmarks[/:studyId]`. Study detail also renders `BenchmarkFrontier.svelte` — a cost×score Pareto scatter on the shared `ui/chart/` primitives (`scales.ts`, `layout.ts`, `PlotFrame.svelte`) with pure geometry in `frontier-geometry.ts`; markers click-drill to the matching ladder row.
- `src/lib/api/client.ts`: typed client for the v2 endpoints; the v1 SSE stream is opened in `src/lib/stores/sse.ts`.
- `src/lib/stores/`: Svelte 5 reactive state (runes). Superseding async loads follow the `latestRequest()` rule in `frontend/AGENTS.md`.

## Source Layout

```text
src/cli.ts            CLI entrypoint for `amon` and `agentmonitor`
src/cli/              CLI command modules, help, output, launchd and Portless wrappers
src/runtime.ts        Long-running startup/shutdown shared by `amon serve` and `pnpm start`
src/runtime-ownership.ts  Per-database runtime lock
src/app.ts            Express app: `/api`, the `/` redirect, and the `/app/` static build
src/api/              v1 and v2 route handlers and the local-origin guard
src/contracts/        Event-ingest contract types and validation
src/db/               Schema, migrations, v1/v2 queries, connection, storage maintenance
src/harnesses/        Typed HarnessAdapter implementations and single harness registry
src/drift/            Per-source tallies of transcript record kinds and parser yields by harness version; live sessions with no transcript
src/import/           Claude Code, Codex, Antigravity, and benchmark importers
src/watcher/          Session-file discovery and session-browser projection
src/live/             Live session adapters and normalization
src/otel/             OTLP JSON parsing
src/pricing/          Pricing tables (copied into `dist/` by the build) and cost math
src/provider-quotas/  Provider-native quota polling and bridges
src/sse/              SSE client management and fan-out
frontend/             Svelte 5 `/app/` (map above; rules in frontend/AGENTS.md); static files in frontend/public/
macos/                Optional native SwiftUI macOS 15+ menu bar companion (`AgentMonitorBarCore` + `AgentMonitorBar`)
hooks/                Claude Code, Codex, and Antigravity integration setup
scripts/              Package-script tools, the verification CLI, and test runners
tests/, e2e/          Node test suite and Playwright end-to-end tests
```

The remaining `src/` directories hold the domain services behind the v2 reads they
are named for (`analytics/`, `usage/`, `insights/`, `skills/`, `trace-quality/`,
`warehouse/`), plus shared transcript parsing (`parser/`) and helpers (`util/`).
Source is authoritative when this map drifts.

## Runtime Path Resolution

- The default database follows the package installation, so invoking `amon` from a
  different working directory does not silently select a new database.
- `AGENTMONITOR_DB_PATH` explicitly selects another database. CLI reads and data
  repairs refuse one that does not exist; only the server, imports, and syncs create a
  store (`src/cli/db.ts`).
- `AGENTMONITOR_PROJECTS_DIR` controls the workspace root used for git identity.
- `AGENTMONITOR_CLAUDE_DIR` and `AGENTMONITOR_ANTIGRAVITY_DIR` control Claude and
  Antigravity discovery and import independently; `src/history-roots.ts` resolves
  both for the server, importers, and `amon doctor`.

Current configuration parsing and defaults live in
[`src/config.ts`](../../src/config.ts); common operator settings are explained in
[OPERATIONS.md](OPERATIONS.md).
