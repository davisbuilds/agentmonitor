---
date: 2026-11-28
author: Antigravity
topic: storage-startup-health
stage: spec
status: implemented
source: conversation
risk_profile: high
readiness: ready
---

# Storage, Indexing, and Startup Health Spec

## Problem

On multi-gigabyte local stores with hundreds of thousands of events and thousands
of sessions, starting AgentMonitor stalls HTTP liveness behind unguarded boot-time
full-table event sweeps, synchronous trace-summary backfills, unindexed pending-cost
scans, and blocking initial transcript hashing. CLI preview, dry-run, cost-check,
and database-diagnostic commands also trigger schema initialization or
rollback-based write transactions, taking SQLite write locks or mutating stored
summaries and failing with lock errors alongside a running server. At the same
time, redundant event indexes, item-less and orphaned live-projection rows,
duplicate Codex import browser twins, and redundant `codex.tool_result` metadata
inflate database size continuously, while operators lack an idempotent
`amon service start` command and read-only storage bloat diagnostics paired with
safe, digest-gated cleanup.

## Contract

When this ships, AgentMonitor boots to HTTP `200` liveness on `GET /api/health`
within `1000 ms` on an already-migrated multi-gigabyte store, reports additive
warmup readiness state while background warmup yields to the event loop, runs
every preview, dry-run, cost-check, and database-diagnostic CLI command with
zero SQLite write locks and zero mutations, provides an idempotent
`amon service start` lifecycle command, keeps `sqlite_stat1` absent while fixing
pending-cost seeks (`>= 100x` faster on large event tables) and retiring subsumed
Tier 1 event indexes without query-plan regressions, stops write-time
live-projection and Codex OTEL tool-result metadata bloat, and provides read-only
detailed storage diagnostics plus exclusive-owner, SHA-256 digest-gated pruning
and metadata scrubbing.

Verify through `pnpm build`, `pnpm test`, `pnpm test:parity:ts`,
`pnpm test:v2:contract:ts`, and `pnpm test:verify`, plus focused isolated
verification suites exercising multi-session startup latency, concurrent write-lock
read-only CLI previews, `EXPLAIN QUERY PLAN` assertions with `sqlite_stat1`
absent, write-time bloat suppression, and digest-gated prune/scrub atomicity.
Positive controls must seed non-trivial multi-session fixtures (including
pending-cost rows, legacy bloat across every target category, and `SKILL.md` plus
`apply_patch` OTEL records) and assert exact before/after row counts and byte
reductions; an empty database cannot satisfy this contract.

## Success Criteria

- **SC-01 — Fast steady-state boot and non-blocking HTTP liveness.** On an
  already-migrated database whose schema version and required structural objects
  are current, server startup skips redundant DDL and never runs full-table
  event remediation sweeps, binding its HTTP listener and answering
  `GET /api/health` with HTTP `200` and `status: "ok"` in under `1000 ms` while
  deferring cost backfill, trace-summary backfill, stats warmup, initial watcher
  sync, and scheduled auto-import to yielded post-listen execution.
- **SC-02 — Additive startup-readiness health contract and crash-resumable
  warmup.** `GET /api/health` preserves HTTP `200` and `status: "ok"`
  immediately upon bind and includes an additive `startup` object
  (`{ ready: boolean, watcher_synced: boolean, trace_backfill_pending: boolean }`).
  Background trace-summary backfill detects both stale summaries and sessions
  missing a summary row altogether, commits bounded batches of 50 to 100
  sessions yielded between chunks via the event loop, transitions
  `trace_backfill_pending` to `false`, `watcher_synced` to `true`, and `ready`
  to `true` only after post-listen warmup finishes (deferring scheduled
  auto-import until `ready` is `true`), without tripping the event-loop watchdog
  or stalling concurrent API requests.
- **SC-03 — Non-blocking watcher attachment and fast incremental sync.** Live
  file watchers attach before initial sweep work finishes, initial and periodic
  sweeps yield strictly between files (never mid-file), unchanged transcript
  files bypass SHA-256 rehashing via high-resolution modification-time and
  byte-size checks (while honoring explicit force flags, paginated rollout
  ancestry, context-evidence refreshes, and WAL-backed snapshot sources such as
  Antigravity), shutdown cancels pending sweep steps before releasing storage
  ownership, and missing-projection detection resolves via an indexed transcript
  path lookup instead of an O(N×M) scan.
- **SC-04 — Strictly read-only CLI previews, dry-runs, and checks.** Every
  dry-run, preview, cost-check, and database-diagnostic CLI command
  (`import --dry-run`, `import benchmark --dry-run`,
  `costs repair-claude-usage` preview, `costs repair-antigravity-usage` preview,
  `costs repair-codex-usage` preview, `sessions repair-projects` preview,
  `costs recalc --dry-run`, `costs check-sessions`,
  `costs check-claude-sessions`, `warehouse publish --dry-run`,
  `database storage`, and all `database prune-*` / `database scrub-*` previews)
  opens a dedicated read-only connection (or skips opening the database entirely
  when no database state is needed, as in `import benchmark --dry-run`), executes
  zero database writes, never takes a SQLite write lock or write-and-rollback
  transaction, never triggers trace-summary backfill or cost-provenance writes,
  and succeeds with exit code `0` concurrently alongside an active writing server
  with zero `SQLITE_BUSY` or `database is locked` failures.
- **SC-05 — Idempotent `amon service start` command.** `amon service start`
  starts an installed, stopped login service, returns a distinct
  `already-running` outcome without terminating or restarting an already-loaded
  service that has a live process ID, kicks an installed loaded service whose
  process is not running (returning `started`) after verifying no runtime-lock
  conflict, refuses to start while another process owns the target database's
  runtime ownership lock, and aligns `service stop` and `service status`
  operator hints to reference `amon service start`.
- **SC-06 — Deterministic query plans without `sqlite_stat1` and repaired
  pending-cost seeks.** Automatic statistics collection (`sqlite_stat1` /
  automatic `PRAGMA optimize`) remains absent so schema-only query-plan audits
  stay deterministic with live databases. Pending-cost recalculation
  (`missingOnly`) and recent-unpriced-model reads resolve through the partial
  pending-cost index (verified by `EXPLAIN QUERY PLAN`), achieving at least a
  `100x` speedup on large populated event tables compared to a full scan, while
  degrading safely on pre-index legacy databases opened read-only rather than
  failing with a missing-index error.
- **SC-07 — Versioned index restructuring and gated Tier 2 evaluation.** A
  versioned schema migration adds an indexed transcript-path lookup for browsing
  sessions and retires the three subsumed Tier 1 event indexes (redundant event
  timestamp, unnormalized creation-time, and redundant per-session cost indexes)
  after aligning all affected event-time queries, producing zero query-plan
  regressions across audited statements. Any Tier 2 index retirement or
  consolidation (reconciliation/window indexes, trailing tool-order columns, or
  observed-identity index retirement) occurs only after an explicit recorded
  benchmark and audit gate demonstrates zero latency or plan regression.
- **SC-08 — Write-time elimination of live-projection bloat and in-place session
  upserts.** Codex summary live projection does not create a turn row when an
  event yields no live item (stopping empty `llm_request` and content-free
  `response` turns); imported Codex events (`source = 'import'`) unconditionally
  skip duplicate native-UUID browser/live projection (retaining usage events and
  preserving live OTEL-only projection); transcript-backed live projection across
  Claude, Codex, and Antigravity skips creating turn rows for messages that
  normalize to zero live items, resumes incrementally without equating turn
  counts to message ordinals, and deletes turns left item-less during reasoning
  repair; and parsed session persistence updates existing session rows in place
  via conflict upsert rather than delete-then-insert.
- **SC-09 — Bounded Codex OTEL `codex.tool_result` metadata at ingest.** Newly
  ingested `codex.tool_result` event metadata omits duplicate `content_preview`,
  retains a strictly capped `output` preview (`<= 512` characters) so OTEL-only
  live tool-result items and event transcript fallbacks remain functional without
  unbounded storage growth, slims shell tool `arguments` (across `exec`,
  `exec_command`, `shell`, and `shell_command`) to a bounded command string
  (`<= 1024` characters) that explicitly preserves any `SKILL.md` path segment
  when truncating long commands, and strips raw `apply_patch` bodies (both
  string-shaped and object-shaped patch payloads) after extracting `file_path`,
  `lines_added`, and `lines_removed`, while preserving `otel_event_name`,
  `call_id`, `success`, decision metadata, and MCP server provenance.
- **SC-10 — Read-only detailed storage diagnostics.** `amon database storage`
  preserves its fast default output and adds `--detailed` (strictly read-only,
  supporting `--json`), reporting table-versus-index page and byte totals, top
  tables and indexes, streamed row counts and reclaimable byte estimates for
  each bloat category (dangling Codex event turns, empty turns, orphaned live
  turns/items, `codex-import` twins, oversized `codex.tool_result` metadata),
  and actionable next-command hints.
- **SC-11 — Digest-gated live-bloat pruning.** `amon database prune-live-bloat`
  supports category selection (`--category <list>`), emits a deterministic
  SHA-256 database-only inventory digest in read-only preview mode, and requires
  `--apply --expect-digest <sha256>` under exclusive runtime ownership (with
  canonical file-identity verification across open) to atomically remove selected
  categories (`dangling-codex-turns`, `empty-turns`, `orphaned-live` using
  database-only predicates, and explicit opt-in `codex-import-twins` only when
  differential parity confirms a rollout twin holds full browsing, API, search,
  and usage coverage AND zero pinned messages, transcript messages, tool calls,
  or skill-context records reference the native-UUID row), recomputing affected
  session bounds and trace summaries (never deleting event-backed native-UUID
  summaries) on the same write handle and hinting
  `amon database compact --backup <path>` for page reclamation.
- **SC-12 — Digest-gated historical OTEL metadata scrubbing.** `amon database
  scrub-otel-metadata` streams candidates in read-only preview mode, emits a
  deterministic SHA-256 inventory digest, and requires
  `--apply --expect-digest <sha256>` under exclusive runtime ownership (with
  canonical file-identity verification) to atomically apply the identical
  `codex.tool_result` slimming transform (`<= 512`-character `output`, no
  `content_preview`, `<= 1024`-character shell command preserving `SKILL.md`
  paths, stripped `apply_patch` bodies) to historical event rows, preserving
  `file_path`, `lines_added`, `lines_removed`, `call_id`, outcome/decision
  fields, MCP server provenance, and `SKILL.md` command evidence without
  altering token counts, costs, or non-target rows, and hinting
  `amon database compact --backup <path>`.

## Evaluation

Evaluate against sanitized synthetic fixtures in temporary SQLite stores (never
against an installed local store), covering:

- **Startup latency and crash-resumable warmup:** Seed an already-migrated
  synthetic store with tens of thousands of events (including pending-cost rows)
  and hundreds of sessions starting from an empty summary table; start the
  runtime and assert `GET /api/health` returns HTTP `200` in under `1000 ms`
  with `startup.ready: false` while warmup runs, then transitions to
  `startup.ready: true` after chunked backfill and watcher sync finish, with
  concurrent HTTP reads succeeding throughout and scheduled auto-import deferred
  until ready. Interrupt mid-backfill with `SIGTERM` after partial chunks commit
  and assert restart finishes all remaining missing sessions cleanly.
- **Read-only preview lock proof:** Hold an active exclusive write transaction
  from a second connection (or open against an immutable read-only copy) and run
  every dry-run, preview, cost-check, and database-diagnostic CLI command (plus
  `import benchmark --dry-run` with no database present); assert exit code `0`,
  zero bytes written, zero `SQLITE_BUSY` failures, and exact parity with the
  diff applied on a writable copy.
- **Query plan and index audit parity:** With `sqlite_stat1` verified absent,
  run `EXPLAIN QUERY PLAN` on pending-cost recalculation, recent unpriced
  models, all aligned event-time queries, missing-projection lookup, and the
  audited statement corpus; assert pending-cost and transcript-path index seeks,
  absence of the three retired Tier 1 indexes, zero plan regressions, graceful
  degradation on pre-index legacy stores opened read-only, and a `>= 100x`
  pending-cost query latency improvement over an unindexed scan on a populated
  event fixture.
- **Differential parity for bloat suppression, twins, and metadata scrub:**
  Compare browsing API responses, event transcript details, search results,
  skill-invocation detection (`SKILL.md` including commands exceeding `1024`
  characters and `exec` tool calls), line-edit aggregates (`lines_added`,
  `lines_removed`, `file_path`), tool-outcome coverage, pinned messages, and
  usage/cost totals before and after applying `prune-live-bloat` (including
  `codex-import-twins` on rollout-backed vs OTEL-only vs pinned/referenced
  sessions) and `scrub-otel-metadata`. Include ties, duplicate event IDs,
  empty/null metadata, malformed JSON metadata, string-shaped and object-shaped
  `apply_patch` payloads, OTEL-only sessions without rollouts, and sessions
  whose last turn is empty.
- **Built-artifact parity:** Run compiled CLI and server verification after
  `pnpm build` so packaged runtime behavior matches source tests.

## Scope

### In Scope

- Fast-path schema initialization and migration of unguarded boot-time event
  remediation sweeps into versioned data migrations.
- Post-listen asynchronous yielded server warmup (with crash-resumable missing
  and stale summary detection), deferred auto-import, and additive `/api/health`
  `startup` readiness fields.
- Watcher startup ordering (watch-before-sweep), between-file yielded initial
  and periodic sync, high-resolution modification-time plus size fast-path
  hashing bypass, and indexed transcript-path lookup.
- Strictly read-only execution for all dry-run, preview, cost-check, and
  database-diagnostic CLI commands, eliminating all five rollback-based preview
  write transactions and fixing `warehouse publish --dry-run`.
- Idempotent `amon service start` subcommand (handling stopped, running,
  loaded-without-PID, and ownership-conflict states) and aligned operator hints.
- Pending-cost partial-index planner fixes (with legacy read-only fallback),
  Tier 1 event index retirement after full query alignment, keeping
  `sqlite_stat1` absent, and an explicit Tier 2 index benchmark gate.
- Write-time suppression of empty turns across Codex, Claude, and Antigravity
  live adapters, unconditional suppression of duplicate `codex-import` browser
  twins, in-place session conflict upserts, and bounded `codex.tool_result`
  event metadata (`<= 512`-character `output`, no `content_preview`,
  `<= 1024`-character shell command preserving `SKILL.md`, stripped
  `apply_patch` bodies).
- Read-only `amon database storage --detailed` diagnostics and digest-gated
  `amon database prune-live-bloat` and `amon database scrub-otel-metadata`
  commands.

### Out of Scope

- Wave B architectural unification (converging v1 event/session tables and v2
  browsing/live projection stores, formal harness-adapter extraction, or
  versioned parser re-ingestion infrastructure).
- Enabling automatic `ANALYZE` or `PRAGMA optimize` (creating `sqlite_stat1`).
- Automatic `VACUUM` or page compaction during server startup or prune/scrub
  commands (compaction remains an explicit operator step via
  `amon database compact --backup <path>`).
- Adding new behavior to v1 read HTTP endpoints beyond aligning internal SQL
  date filters and ordering to retained indexes.
- Mutating any installed local database during automated tests.

## Assumptions And Constraints

- SQLite operates in WAL mode with a single-writer lock; dedicated read-only
  connections must read consistent snapshots concurrently while a server holds
  write transactions, and must never alias a cached writable connection.
- `sqlite_stat1` must stay absent so schema-only `EXPLAIN QUERY PLAN` audits
  match live store query plans deterministically.
- Destructive database maintenance requires exclusive runtime ownership (the
  server must be stopped) so in-memory caches, SSE state, and concurrent writers
  cannot drift from disk mutations.
- Tests must isolate database paths to temporary directories, clean up all
  temporary directories on exit, and never invoke real macOS `launchctl` against
  the user's home directory.
- This repository is public; all specifications, plans, fixtures, tests, and
  documentation must remain free of private hostnames, personal paths, sibling
  private repository paths, and captured production session identifiers.
- **Irreducible future uncertainty:** Upstream Codex or Claude releases may add
  new `codex.tool_result` attribute shapes or OTEL event variants. Signal:
  unknown tool-result metadata keys or unexpected payload sizes observed in
  `amon database storage --detailed`. Containment: slimming transforms preserve
  all recognized telemetry/provenance keys, cap unknown/oversized command or
  output blobs conservatively without raising ingest errors, and never drop
  usage or cost columns.

## Open Questions

- None blocking. All scope, safety, and verification decisions for this contract
  are settled. Tier 2 index retirement/consolidation is explicitly governed by
  an empirical benchmark and audit gate during execution and cannot weaken any
  criterion above; `codex-import-twins` pruning remains opt-in and gated by
  differential parity and zero-reference safety checks.

## Authority And Safety

- **Preview, dry-run, cost-check, and database-diagnostic CLI actors (SC-04,
  SC-10, SC-11/SC-12 preview)** may read the target SQLite database via a
  dedicated read-only handle and read configured local transcript directories.
  They are forbidden from creating a missing database file, aliasing a writable
  connection, mutating SQLite pragmas or WAL state, acquiring write locks,
  executing rollback-based write transactions, backfilling trace summaries, or
  writing cost-provenance attributions — even indirectly through shared helper
  functions.
- **Destructive maintenance CLI actors** (`prune-live-bloat --apply`,
  `scrub-otel-metadata --apply`, `compact`) may mutate only the canonicalized
  target database path and only after acquiring exclusive runtime ownership,
  verifying canonical file identity (device and inode) across open, and
  confirming inside an immediate write transaction that the live database-only
  inventory's SHA-256 digest matches `--expect-digest`. They are forbidden from
  running while a server owns the database, bypassing digest verification,
  opening a second connection that can self-deadlock during summary refresh,
  following a path or symlink swap between preview and apply, hashing mutable
  external filesystem state into a database snapshot digest, modifying
  token/cost accounting, deleting event-backed native-UUID trace summaries, or
  deleting an OTEL-only or user-referenced Codex session.
- **Server runtime actor** owns serialized schema upgrades, post-listen
  background warmup, and live ingestion. It is forbidden from running automatic
  `ANALYZE`/`PRAGMA optimize`, running automatic `VACUUM`, running full-table
  event remediation sweeps on steady-state boots, firing scheduled auto-import
  before warmup finishes, or blocking HTTP liveness behind unchunked warmup.
- **Service lifecycle CLI actor (`amon service start`)** may bootstrap an
  installed stopped launchd agent — or kick an installed loaded agent that has
  no live process ID — only when no other process owns the configured database's
  runtime lock. It is forbidden from killing or restarting a service that has a
  live process ID or targeting the real user launchd domain under test
  execution.
- **Partial failure, retry, and recovery invariants:** Every destructive prune or
  scrub commits all row removals/rewrites, session-bound recalculations, and
  trace-summary updates in a single atomic transaction on one handle so any
  fault rolls back completely and releases runtime ownership. Background chunked
  trace-summary backfill detects both missing and stale sessions and commits
  per-chunk progress atomically so interruption from an empty or partially
  populated summary table converges cleanly on restart without duplicating or
  corrupting summaries. Versioned schema migrations advance the schema version
  only inside the committing migration transaction.

## Evaluation Scenarios

- **EV-NEG-01 (SC-04).** While a separate process holds an active SQLite write
  lock (or against an immutable read-only database copy), every dry-run,
  preview, cost-check, and database-diagnostic CLI command — including
  `warehouse publish --dry-run`, `costs recalc --dry-run`, all three provider
  usage-repair previews, `sessions repair-projects` preview, `import --dry-run`,
  `import benchmark --dry-run` (also verified with no database file present),
  `database storage --detailed`, and `database prune-*` / `scrub-*` previews —
  exits `0` with zero write locks, zero `SQLITE_BUSY` errors, and zero database
  mutations; any attempted write through a read-only handle fails closed and
  never aliases a cached writable handle.
- **EV-NEG-02 (SC-11, SC-12).** Invoking `prune-live-bloat --apply` or
  `scrub-otel-metadata --apply` with an omitted digest, malformed digest, stale
  digest after an intervening row change, symlink/inode swap between preview
  and apply, or while a server holds the runtime ownership lock fails with a
  non-zero exit code and leaves zero rows modified. Invoking
  `prune-live-bloat --category codex-import-twins` against a store containing an
  OTEL-only Codex session with no rollout twin — or a native-UUID session
  referenced by pinned messages, transcript messages, tool calls, or
  skill-context observations — refuses to delete those sessions while isolating
  eligible rollout-backed twins and never deleting event-backed native-UUID
  trace summaries.
- **EV-NEG-03 (SC-05, SC-06, SC-09).** Invoking `amon service start` while
  another PID holds the target database runtime lock fails without starting
  launchd. After server boot and maintenance commands, `sqlite_stat1` remains
  absent. Reading a pre-index legacy database read-only does not fail on a
  missing pending-cost index. Ingesting or scrubbing `codex.tool_result` rows
  with string-shaped or object-shaped `apply_patch` bodies, large tool outputs,
  and long (`> 1024`-character) `exec`/`exec_command` `SKILL.md` commands never
  persists duplicate `content_preview`, raw patch bodies, or `> 512`-character
  `output`, and never loses `file_path`, `lines_added`, `lines_removed`,
  `call_id`, `success`, MCP server provenance, transcript detail fallback, or
  `SKILL.md` invocation matches.
- **EV-REC-01 (SC-01, SC-02, SC-03).** Starting from an empty trace-summary
  table and terminating the server (`SIGTERM`) midway through chunked background
  trace-summary backfill or between-file yielded initial watcher sync preserves
  already-committed summary chunks, cancels pending sweep steps, releases
  runtime ownership cleanly, and upon restart detects and finishes all remaining
  missing summary rows and file syncs idempotently without losing files appended
  during shutdown.
- **EV-REC-02 (SC-11, SC-12).** Injecting a failure mid-transaction during
  `prune-live-bloat --apply` or `scrub-otel-metadata --apply` (using the same
  write handle for summary refresh without self-deadlock) rolls back every
  deletion, metadata rewrite, session-bound adjustment, and trace-summary update
  atomically, leaves the store logically unchanged, and releases the runtime
  ownership lock so a subsequent preview/apply succeeds cleanly.
- **EV-CON-01 (SC-01, SC-02, SC-04, SC-05).** Starting the server on a populated
  store requiring background warmup while concurrently polling `GET /api/health`
  and running read-only CLI previews succeeds: `/api/health` returns HTTP `200`
  in under `1000 ms` reporting `startup.ready: false` during warmup (with
  scheduled auto-import deferred) and transitioning to `startup.ready: true`
  once finished; concurrent CLI previews suffer zero lock errors; calling
  `amon service start` against a running service with a live PID returns
  `already-running` without killing the PID; and calling `amon service start`
  against a loaded service with no PID kicks it cleanly and returns `started`.
- **EV-CON-02 (SC-08, SC-11).** Repeated or concurrent transcript reparses of an
  active session update the browsing session row in place via conflict upsert
  without deleting and recreating the parent row or duplicating turns after
  empty-block messages across Claude, Codex, and Antigravity, and two concurrent
  `prune-live-bloat --apply` processes serialize through runtime ownership so at
  most one mutates while the contender exits cleanly with an ownership refusal.
- **EV-LEG-01 (SC-01, SC-06, SC-07).** Opening a pre-migration legacy database
  containing the three retired Tier 1 event indexes, lacking the transcript-path
  browsing index, and holding legacy malformed event metadata and null
  truncation flags (including pre-rebuild legacy event tables) upgrades cleanly
  once atomically without failing NOT NULL constraints, drops the three retired
  indexes, adds the transcript-path index, repairs the legacy rows, and
  preserves all existing usage and session records; subsequent restarts take the
  fast path with zero full-table event scans.
- **EV-LEG-02 (SC-08, SC-09, SC-11, SC-12).** On a legacy fixture seeded with
  pre-existing dangling Codex event turns, empty Claude/Codex/Antigravity turns,
  orphaned live turns/items, rollout-backed `codex-import` twins alongside an
  OTEL-only Codex session and a pinned native-UUID session, and historical
  unslimmed `codex.tool_result` rows, `amon database storage --detailed` reports
  exact non-zero bloat counts via streaming reads, `prune-live-bloat` and
  `scrub-otel-metadata` clean eligible legacy bloat under digest verification,
  and differential read checks confirm unchanged usage/cost totals, search
  results, transcript details, `SKILL.md` invocations, line-edit totals, pinned
  messages, and OTEL-only session visibility.

## Readiness Review

- Deterministic validation: passed
- Adversarial critique: complete
- Closure critique: complete
- Blocking findings: none
