---
date: 2026-11-28
author: Antigravity
topic: storage-startup-health
stage: plan
status: implemented
source: conversation
spec: docs/specs/2026-11-28-storage-startup-health-spec.md
risk_profile: high
readiness: ready
---

# Storage, Indexing, and Startup Health Plan

## Goal

Deliver the Wave A storage, indexing, startup-health, read-only CLI preview,
`amon service start`, write-time bloat prevention, and digest-gated database
maintenance contract defined in
[docs/specs/2026-11-28-storage-startup-health-spec.md](../specs/2026-11-28-storage-startup-health-spec.md).
Every `Done When` below traces to one or more `SC-NN` criteria and `EV-*-NN`
scenarios in that specification.

## Scope

### In Scope

- Empirical runtime, WAL read-only, `dbstat`, and `EXPLAIN QUERY PLAN` stop
  gates (Task 0).
- Fast-path `initSchema()` (verifying `user_version` plus required tables and
  critical structural invariants in a single `sqlite_master` read), moving
  unguarded full-table `events` remediation sweeps into versioned
  `runDataMigrations` (`DATA_SCHEMA_VERSION = 31`) while retaining
  `COALESCE(payload_truncated, 0)` in legacy rebuilds, aligning all eight bare
  `created_at` query sites, gating `INDEXED BY idx_events_cost_pending` on
  index existence for legacy read-only safety, retiring the three subsumed Tier 1
  `events` indexes (`idx_events_usage_ts`, `idx_events_created_at`,
  `idx_events_session_cost`), and adding `idx_bs_file_path` +
  `watched_files.file_size` while keeping `sqlite_stat1` absent (Task 1).
- Post-listen asynchronous yielded server warmup (with crash-resumable missing
  and stale `session_trace_summary` detection), deferring `autoImportDelay`
  until `startup.ready === true`, additive `/api/health` `startup` readiness
  fields, watch-before-sweep startup ordering, between-file yielded initial and
  periodic watcher sync with clean `stopWatcher()` drain, and `mtimeNs + size`
  fast-path hashing bypass (Task 2).
- Strictly read-only execution across all CLI preview/dry-run/check commands
  via non-aliasing read-only handles (skipping DB open completely for
  `import benchmark --dry-run`), elimination of all five rollback-based preview
  write transactions, gating `warehouse publish --dry-run` off
  `ensureSessionTraceSummaryBackfill()`, and idempotent `amon service start`
  including `loaded: true, pid: null` kickstart handling (Task 3).
- Write-time suppression of empty turns across Codex, Claude, and Antigravity
  live adapters (fixing ordinal resumption and `settleCheckpoint` total turn
  counts), unconditional suppression of `source = 'import'` Codex browser twins,
  emptied-turn cleanup in `repairStoredLiveReasoning`, and switching
  `insertParsedSession` from `DELETE + INSERT` to
  `INSERT ... ON CONFLICT(id) DO UPDATE` (Task 4).
- Bounded `codex.tool_result` `events.metadata` slimming at OTEL ingest via a
  shared pure transform (`output` capped at `512` chars, duplicate
  `content_preview` dropped, `src/api/transcripts.ts` fallback updated,
  `exec`/`exec_command`/`shell`/`shell_command` `cmd` capped at `1024` chars
  while preserving `SKILL.md` segments, and string + object `apply_patch` bodies
  stripped after extracting counts) (Task 5).
- Strictly read-only `amon database storage --detailed` diagnostics using
  streaming `.iterate()` reads for bloat counts and reclaimable byte estimates
  plus `dbstat` totals and next commands (Task 6).
- Exclusive-owner, SHA-256 digest-gated `amon database prune-live-bloat` (DB-only
  `orphaned-live` digest, zero-reference + parity-gated `codex-import-twins`
  recomputing rather than deleting native-UUID `session_trace_summary`, explicit
  `db` handle passed to `maintainSessionTraceSummary`, pre/post-open
  `(dev, ino)` capture barrier) and streaming `amon database scrub-otel-metadata`
  (Task 7).
- Explicit Tier 2 index benchmark gate and holistic index audit across `events`
  (including `idx_events_session_reconcile` + `idx_events_session_window`
  consolidation, trailing columns on `idx_events_agent_tool_order`, and
  `idx_events_observed_identity`), `session_turns`, and `session_items` (Task 8).
- Documentation updates, built-artifact verification, and full local gate
  closure (Task 9).

### Out of Scope

- Wave B architectural convergence (`events`/`sessions` vs
  `browsing_sessions`/`session_items` unification, formal `HarnessAdapter`
  extraction, `parser_version`/`source_ref` re-ingestion).
- Automatic `ANALYZE` or `PRAGMA optimize` (`sqlite_stat1` must stay absent).
- Automatic `VACUUM` during server startup or prune/scrub commands.
- Production database execution inside automated tests or during planning.

## Assumptions And Constraints

- `better-sqlite3` bundles SQLite with `dbstat` enabled (empirically verified in
  Task 0) and supports `{ readonly: true, fileMustExist: true }` handles that
  read consistent WAL snapshots concurrently beside active writers.
- `package.json:19` runs `"test": "node scripts/test/run-node-tests.mjs tests/*.test.ts tests/codebase/*.test.ts"`,
  so every top-level `tests/<name>.test.ts` file is automatically discovered by
  `pnpm test` and individually executable via
  `node scripts/test/run-node-tests.mjs tests/<name>.test.ts`.
- Built runtime checks (`pnpm build`, `dist/cli.js`, `pnpm test:verify`,
  `pnpm test:parity:ts`, `pnpm test:v2:contract:ts`) are mandatory because
  `pnpm test` executes `src/` directly while installed services run `dist/`.
- Code comment ratchet (`python3 scripts/check_comments.py`) permits zero new
  ordinary comments; non-obvious decision records must start with `WHY:`.
- All fixtures, docs, and tests stay strictly public-safe (no private
  hostnames, personal home paths, sibling private repo paths, or captured
  production UUIDs).

## Map Before You Cut

- **Server boot & warmup path (`src/runtime.ts:40-175`,
  `src/trace-quality/summary.ts:725-755`, `src/watcher/service.ts:360-473`):**
  `startServerBuildWatch()` -> `acquireRuntimeOwnership()` ->
  `startEventLoopWatchdog()` -> `initSchema()` ->
  `ensureSessionTraceSummaryBackfill()` (synchronous, unchunked; short-circuits
  on `total > 0 && incomplete === 0` without checking missing sessions) ->
  `recalculateEventCosts(getDb(), { apply: true, missingOnly: true })` ->
  `getStatsForBroadcast()` -> `createApp()` -> `app.listen()` ->
  `startWatcher()` (synchronous sweeps before chokidar) -> `autoImportDelay`
  (fires after 5 s even if warmup is still running) -> `resyncTimer`
  (synchronous sweeps every 15 m).
  *Thinnest seam:* keep build watch, runtime ownership, watchdog, fast-path
  `initSchema()`, `createApp()`, and `app.listen()` before listening; move cost
  backfill, chunked missing+stale trace-summary backfill, stats warmup, and
  watch-before-sweep yielding initial sync to a tracked post-listen warmup
  coordinator that updates `src/api/health.ts`, defers `autoImportDelay` until
  `startup.ready === true`, uses the yielding sweep in `resyncTimer`, and
  drains cleanly on `close()`.
- **Schema initialization & migrations (`src/db/schema.ts:87-1143`):**
  `initSchema()` always opens `BEGIN IMMEDIATE` and runs `initSchemaLocked()`,
  including two unguarded full-table sweeps at lines `458-463`
  (`payload_truncated IS NULL` and `json_valid(metadata) = 0`), while the
  legacy `events_migrated` rebuild at line `511` copies bare `payload_truncated`
  into a `NOT NULL` column.
  *Thinnest seam:* check `PRAGMA user_version >= DATA_SCHEMA_VERSION` plus a
  single cheap `sqlite_master` read confirming required tables AND critical
  structural invariants (`messages_fts`, `messages_search`, `idx_bs_file_path`,
  `idx_events_cost_pending`, and no legacy FK on `trace_quality_export_state`)
  before taking `BEGIN IMMEDIATE`; move lines `458-463` into
  `runDataMigrations()` (`current < 31`); and change line `511` to
  `COALESCE(payload_truncated, 0)` so pre-rebuild legacy stores never fail
  `NOT NULL`.
- **Pending-cost & Tier 1 index seams (`src/db/schema.ts:146,522,530-630`,
  `src/pricing/recalc.ts:70-85`, `src/db/v2-queries.ts:1821-1826,1886,5868-5883`,
  `src/db/queries.ts:274,937-955,1066,1663,1767,1806`):**
  Without `sqlite_stat1`, SQLite bypasses `idx_events_cost_pending` for
  `idx_events_model` or `idx_events_usage_ts`. Eight query sites still filter
  or order on bare `created_at` (`queries.ts:274,938,942,952,1066,1663,1767,1806`,
  `v2-queries.ts:1821,1825,1886`). Dropping `idx_events_session_reconcile`
  without consolidating against `idx_events_session_window` triggers
  `fewer_index_terms` in `scripts/verify/index-audit.ts`.
  *Thinnest seam:* gate `INDEXED BY idx_events_cost_pending` on per-DB cached
  existence in `sqlite_master` (`WeakMap<Database, boolean>`) so legacy
  read-only DBs degrade safely; align all eight bare `created_at` sites to
  `datetime(created_at)` / `ORDER BY datetime(created_at) DESC, id DESC`; drop
  strictly the three Tier 1 indexes (`idx_events_usage_ts`,
  `idx_events_created_at`, `idx_events_session_cost`) and add `idx_bs_file_path`
  + `watched_files.file_size` in `v31`; evaluate `idx_events_session_reconcile`,
  `idx_events_agent_tool_order`, and `idx_events_observed_identity` in Task 8's
  benchmark/audit gate.
- **Read-only CLI preview, non-aliasing handles & `service start` seams
  (`src/db/connection.ts:31-52`, `src/cli/db.ts:8-17`,
  `src/cli/commands/maintenance.ts:159-710`, `src/cli/commands/warehouse.ts:28-140`,
  `src/db/prune-codex-fragments.ts:49-95`, `src/cli/launchd.ts:313-331`,
  `src/cli/commands/service.ts`):**
  Five repair/recalc helpers (`src/pricing/recalc.ts:43-65`,
  `src/import/claude-usage-repair.ts:219-245`,
  `src/import/antigravity-usage-repair.ts:98,429-433`,
  `src/import/codex-reconcile.ts:49,201-206`,
  `src/import/project-repair.ts:40,178-182,228-232`) roll back write
  transactions on dry-run; `warehouse.ts:89` backfills trace summaries before
  checking `options.dryRun`; `import benchmark --dry-run` unnecessarily opens
  the DB; `prune-codex-fragments.ts:50` calls read-write `getDb()`; `getDb()`
  caches a single handle without tracking read-only vs writable mode; and
  `launchd.ts` must distinguish `loaded: true, pid !== null` (`already-running`)
  from `loaded: true, pid === null` (kickstart without `-k`).
- **Write-time bloat & incremental-checkpoint coupling (`src/live/codex-adapter.ts:399-422,456-515`,
  `src/live/claude-adapter.ts:51-112`, `src/live/antigravity-adapter.ts:82-147`,
  `src/db/queries.ts:802-809`, `src/import/codex-reconcile.ts:176-225`,
  `src/watcher/index.ts:38-132`, `src/parser/claude-code.ts:776-818`):**
  All three transcript-backed live adapters (`claude-adapter.ts`,
  `codex-adapter.ts`, `antigravity-adapter.ts`) currently equate
  `COUNT(*) FROM session_turns` with `startOrdinal` and insert turns before
  normalizing blocks; `readCheckpoint()` (`watcher/index.ts:96`) compares
  `stored.turns === checkpoint.messageCount`, and `settleCheckpoint` must store
  the **total** persisted `session_turns` count (not delta). Skipping
  `syncCodexSummaryLiveEvent` unconditionally for
  `agent_type === 'codex' && source === 'import'` keeps `queries.ts:802-809`
  and `codex-reconcile.ts` deterministic with zero filesystem/DB lookup race.
- **Codex OTEL metadata slimming & consumer closure (`src/otel/parser.ts:780-881`,
  `src/live/codex-adapter.ts:132-163`, `src/api/transcripts.ts:20-33`,
  `src/skills/invocation-ledger.ts:241-247`,
  `src/db/v2-queries.ts:1739-1745,2044-2064`, `tests/otel.test.ts:1768-1831`):**
  Retaining a `512`-char bounded `output` in `events.metadata` while dropping
  duplicate `content_preview` keeps `insertEvent -> syncCodexSummaryLiveEvent`
  OTEL-only live projection and `tests/otel.test.ts:1778,1787` intact without
  sideband plumbing; adding `meta.output` / `meta.arguments?.cmd` fallback to
  `src/api/transcripts.ts:20-33` preserves event-transcript detail; including
  `'exec'` alongside `'exec_command'`, `'shell'`, `'shell_command'` and
  preserving `SKILL.md` path substrings across `1024`-char truncation protects
  `src/skills/invocation-ledger.ts:245-246`; and stripping both string-shaped
  and object-shaped (`{ patch }`) `apply_patch` bodies after extracting
  `file_path`/`lines_added`/`lines_removed` closes the object-payload bypass
  (explicitly updating `tests/otel.test.ts:1790-1831`).

## High-Risk Readiness

### Traceability

| Contract ID | Task | Proof |
| --- | --- | --- |
| SC-01 | Task 1, Task 2 | `node scripts/test/run-node-tests.mjs tests/schema-fast-path.test.ts tests/startup-readiness.test.ts` |
| SC-02 | Task 2 | `node scripts/test/run-node-tests.mjs tests/startup-readiness.test.ts tests/service-health.test.ts` |
| SC-03 | Task 1, Task 2 | `node scripts/test/run-node-tests.mjs tests/watcher-service-live.test.ts tests/startup-readiness.test.ts tests/events-indexes.test.ts` |
| SC-04 | Task 0, Task 3 | `node scripts/test/run-node-tests.mjs tests/storage-startup-stop-gates.test.ts tests/cli-readonly-dry-run.test.ts tests/project-repair-lock.test.ts` |
| SC-05 | Task 3 | `node scripts/test/run-node-tests.mjs tests/launchd-service.test.ts tests/service-health.test.ts` |
| SC-06 | Task 0, Task 1 | `node scripts/test/run-node-tests.mjs tests/storage-startup-stop-gates.test.ts tests/events-indexes.test.ts tests/unpriced-models.test.ts` |
| SC-07 | Task 1, Task 8 | `node scripts/test/run-node-tests.mjs tests/events-indexes.test.ts tests/monitor-agent-filter-index-upgrade.test.ts tests/index-audit.test.ts` |
| SC-08 | Task 4 | `node scripts/test/run-node-tests.mjs tests/write-time-bloat-prevention.test.ts tests/codex-adapter.test.ts tests/live-claude-adapter.test.ts tests/live-reasoning-repair-migration.test.ts tests/antigravity-sync.test.ts` |
| SC-09 | Task 5 | `node scripts/test/run-node-tests.mjs tests/otel-tool-result-slimming.test.ts tests/otel.test.ts tests/codex-tool-evidence.test.ts` |
| SC-10 | Task 6 | `node scripts/test/run-node-tests.mjs tests/db-storage-maintenance.test.ts` |
| SC-11 | Task 7 | `node scripts/test/run-node-tests.mjs tests/prune-live-bloat.test.ts` |
| SC-12 | Task 7 | `node scripts/test/run-node-tests.mjs tests/scrub-otel-metadata.test.ts` |
| EV-NEG-01 | Task 0, Task 3, Task 6, Task 7 | `node scripts/test/run-node-tests.mjs tests/storage-startup-stop-gates.test.ts tests/cli-readonly-dry-run.test.ts tests/db-storage-maintenance.test.ts` |
| EV-NEG-02 | Task 7 | `node scripts/test/run-node-tests.mjs tests/prune-live-bloat.test.ts tests/scrub-otel-metadata.test.ts` |
| EV-NEG-03 | Task 1, Task 3, Task 5, Task 7 | `node scripts/test/run-node-tests.mjs tests/launchd-service.test.ts tests/events-indexes.test.ts tests/otel-tool-result-slimming.test.ts tests/scrub-otel-metadata.test.ts` |
| EV-REC-01 | Task 2 | `node scripts/test/run-node-tests.mjs tests/startup-readiness.test.ts tests/watcher-service-live.test.ts` |
| EV-REC-02 | Task 7 | `node scripts/test/run-node-tests.mjs tests/prune-live-bloat.test.ts tests/scrub-otel-metadata.test.ts` |
| EV-CON-01 | Task 2, Task 3 | `node scripts/test/run-node-tests.mjs tests/startup-readiness.test.ts tests/cli-readonly-dry-run.test.ts tests/launchd-service.test.ts` |
| EV-CON-02 | Task 4, Task 7 | `node scripts/test/run-node-tests.mjs tests/write-time-bloat-prevention.test.ts tests/prune-live-bloat.test.ts` |
| EV-LEG-01 | Task 1 | `node scripts/test/run-node-tests.mjs tests/schema-fast-path.test.ts tests/monitor-agent-filter-index-upgrade.test.ts tests/events-indexes.test.ts` |
| EV-LEG-02 | Task 6, Task 7, Task 9 | `node scripts/test/run-node-tests.mjs tests/db-storage-maintenance.test.ts tests/prune-live-bloat.test.ts tests/scrub-otel-metadata.test.ts` |

### Capability And Authority Map

| Actor | Allowed | Forbidden | Effective-runtime proof |
| --- | --- | --- | --- |
| Read-only / preview CLI (`--dry-run`, `storage --detailed`, `prune-*` preview, `scrub-*` preview, `check-*`) | Open a dedicated non-singleton DB handle with `{ readonly: true, fileMustExist: true }` (or skip DB open for `import benchmark --dry-run`), stream `dbstat` and source transcripts, emit JSON/human diffs and SHA-256 preview digests | Alias a cached writable singleton, create missing DB files, run `initSchema()`, acquire `BEGIN IMMEDIATE`, mutate pragmas/WAL, run `DRY_RUN_ROLLBACK` write transactions, run `ensureSessionTraceSummaryBackfill()` or `attributeCostSources()` writes | `node scripts/test/run-node-tests.mjs tests/storage-startup-stop-gates.test.ts tests/cli-readonly-dry-run.test.ts` (asserts exit `0` while second process holds `BEGIN IMMEDIATE` write lock, asserts DB mtime/change-counter unchanged, asserts pre-DB `import benchmark --dry-run`, and proves non-aliasing + `SQLITE_READONLY` refusal) |
| Destructive maintenance CLI (`prune-live-bloat --apply`, `scrub-otel-metadata --apply`, `compact`) | Call `assertTestDbIsIsolated(canonicalPath)`, acquire exclusive `RuntimeOwnership` on `fs.realpathSync.native(dbPath)`, verify `(stat.dev, stat.ino)` pre-open and post-open plus WAL sidecar path, re-compute DB-only SHA-256 digest inside `BEGIN IMMEDIATE`, pass the open `db` handle to `maintainSessionTraceSummary(sessionId, db)`, commit atomic updates | Run while server holds runtime lock, call default `getDb()` during transaction (self-deadlock), apply without matching `--expect-digest`, follow symlink/inode swap between preview and apply, hash external `fs.existsSync()` into DB digest, delete OTEL-only or pinned/referenced sessions, delete event-backed native-UUID `session_trace_summary`, modify usage/cost columns | `node scripts/test/run-node-tests.mjs tests/prune-live-bloat.test.ts tests/scrub-otel-metadata.test.ts` (tests missing/bad/stale digest, symlink/inode swap, active runtime lock refusal, fault injection mid-transaction rollback, pinned/referenced & OTEL-only protection, and zero self-deadlock) |
| Server runtime (`startAgentMonitorRuntime`) | Fast-path read check on current `user_version` + critical `sqlite_master` invariants, serialized `BEGIN IMMEDIATE` upgrade for legacy DBs, bind HTTP before background warmup, yielded chunked missing+stale trace-summary backfill and between-file watcher sync, start `autoImportDelay` after `startup.ready === true` | Run automatic `ANALYZE`/`PRAGMA optimize` (`sqlite_stat1`), run automatic `VACUUM`, run full-table `events` sweeps on steady-state boot, fire `autoImportDelay` before warmup finishes, block `/api/health` on warmup | `node scripts/test/run-node-tests.mjs tests/schema-fast-path.test.ts tests/startup-readiness.test.ts` (asserts `/api/health` `< 1000 ms`, `sqlite_stat1` absent, yielded warmup from empty summary table, deferred auto-import, clean SIGTERM shutdown & resume) |
| Service lifecycle CLI (`amon service start`) | Bootstrap installed stopped macOS launchd plist (or `launchctl kickstart <domain>/<label>` without `-k` when `loaded: true, pid: null`) after verifying no `RuntimeOwnership` conflict; return `'already-running'` when `loaded: true, pid !== null` | Kill/kickstart `-k` a live service PID, start when another PID owns `dbPath`, invoke real `launchctl` against user `$HOME` under `NODE_TEST_CONTEXT` | `node scripts/test/run-node-tests.mjs tests/launchd-service.test.ts` (injected `LaunchdHost` verifying stopped `bootstrap`, `loaded+pid` `'already-running'`, `loaded+null pid` `kickstart` without `-k`, and `RuntimeOwnership` refusal) |

### Side Effects And Failure Windows

| Effect | Before | After | Recovery |
| --- | --- | --- | --- |
| Schema migration `v30 -> v31` (`initSchemaLocked` + `runDataMigrations`) | `user_version = 30`, three Tier 1 redundant indexes present, `idx_bs_file_path` absent, `watched_files.file_size` absent, optional legacy null `payload_truncated` / invalid JSON metadata (including pre-rebuild `events` tables) | `user_version = 31`, `idx_events_usage_ts`/`idx_events_created_at`/`idx_events_session_cost` dropped, `idx_bs_file_path` + `watched_files.file_size` created, legacy rows repaired atomically (`COALESCE(payload_truncated, 0)` on rebuild) | Single `BEGIN IMMEDIATE ... COMMIT` SQLite transaction; crash before commit rolls back DDL + data + `user_version`, so next boot retries cleanly |
| Background chunked trace-summary backfill (`ensureSessionTraceSummaryBackfillChunked`) | `startup.trace_backfill_pending = true`; `session_trace_summary` may be empty, missing sessions, or hold stale `projection_version` / null `trace_id` | Chunks of 50–100 missing or stale sessions committed per transaction with `projection_version = SESSION_TRACE_SUMMARY_VERSION`; `trace_backfill_pending = false` when 0 missing and 0 stale sessions remain | Durable progress ledger is the set of `session_trace_summary` rows at current `projection_version` joined against `browsing_sessions` + `events`; `SIGTERM` or crash mid-run preserves committed chunks, releases ownership, and next boot detects and finishes all remaining missing/stale rows idempotently |
| Watch-before-sweep startup & periodic resync (`startWatcher`) | Chokidar watchers not yet attached; `startup.watcher_synced = false` | Watchers attached first; between-file yielded sweep processes Claude, Codex, Antigravity files; `startup.watcher_synced = true`; `autoImportDelay` armed after `startup.ready === true` | Files modified during sweep trigger debounced watcher events; `stopWatcher()` sets abort flag, cancels pending `setImmediate` sweep step and timers, awaits active sweep drain, and closes watchers before `closeDb()` and `ownership.release()` |
| `prune-live-bloat --apply` (capture barrier + atomic executor) | Read-only preview computed canonical path + DB-only SHA-256 over sorted `(category, target_id)` inventory; server stopped | Capture barrier: `assertTestDbIsIsolated(canonicalPath)`, acquire `RuntimeOwnership` on `canonicalPath`, record pre-open `(stat.dev, stat.ino)`, open writable `db` on `canonicalPath`, re-verify post-open `(stat.dev, stat.ino)` + `realpathSync.native(db.name) === canonicalPath` + WAL path, enter `BEGIN IMMEDIATE`, re-run exact DB-only inventory + zero-reference & parity check (aborting with 0 writes on mismatch), delete selected rows + refresh bounds and `maintainSessionTraceSummary(sessionId, db)` on the same handle (recomputing, never deleting, event-backed native-UUID summaries), `COMMIT` | SQLite WAL rollback journal is the durable atomic executor: any mid-transaction error rolls back all deletes and summary updates; `finally` closes `db` and releases runtime ownership; operator re-previews and retries |
| `scrub-otel-metadata --apply` (capture barrier + atomic executor) | Read-only streaming `.iterate()` preview computed canonical path + SHA-256 over sorted `(event_id, before_sha256, after_sha256)` rows | Same capture barrier (`assertTestDbIsIsolated`, exclusive `RuntimeOwnership`, pre/post-open `(dev, ino)` + WAL check, `BEGIN IMMEDIATE`, in-transaction streaming re-digest verification), atomic batch `UPDATE events SET metadata = ? WHERE id = ?`, `COMMIT` | Single-transaction SQLite rollback restores every `events.metadata` row on fault; `finally` closes `db` and releases runtime ownership |
| `insertParsedSession` in-place upsert (`src/parser/claude-code.ts`) | Existing `browsing_sessions` row + child `messages`/`tool_calls`/`session_turns` | `INSERT INTO browsing_sessions ... ON CONFLICT(id) DO UPDATE` updates row in place inside `db.transaction()` without firing a transient `DELETE` | Single-transaction rollback on failure; eliminates delete-window visibility gaps and prepares safe FK semantics |

### Evidence Lifecycle

| Evidence | Trusted producer | Created | Claim | Consumers | Freshness |
| --- | --- | --- | --- | --- | --- |
| Task 0 runtime & planner stop-gate report | `tests/storage-startup-stop-gates.test.ts` | Task 0 (before Task 1+) | Current Node/SQLite runtime supports concurrent WAL `readonly: true` reads, `dbstat` under `readonly: true`, and `idx_events_cost_pending` seeks with `sqlite_stat1` absent | Tasks 1–8 execution decisions | Invalidated if Node, `better-sqlite3`, or SQLite compile options change |
| `prune-live-bloat` / `scrub-otel-metadata` preview SHA-256 digest | `src/db/prune-live-bloat.ts`, `src/db/scrub-otel-metadata.ts` (read-only preview) | Operator preview invocation before `--apply` | Exact sorted DB-only target set (and before/after metadata hashes for scrub) bound to canonical `dbPath` and requested categories at preview time | Same module's `--apply` inside `BEGIN IMMEDIATE` under exclusive `RuntimeOwnership` + `(dev, ino)` check | Invalidated by any DB row mutation affecting target inventory, category list change, or DB path/symlink/inode swap |
| `codex-import-twins` differential parity & zero-reference verdict | Verifier inside `src/db/prune-live-bloat.ts` + `tests/prune-live-bloat.test.ts` | Preview & inside `--apply` transaction | Every candidate native-UUID `codex-import` row has a live `rollout-*` twin with full browsing/search/usage parity AND zero rows in `pinned_messages`, `messages`, `tool_calls`, `session_context_observations`, or `session_expected_skill_realizations` referencing that native UUID | `prune-live-bloat --category codex-import-twins` | Re-evaluated live inside `--apply` transaction before any row is deleted; failing sessions are excluded |
| `/api/health` `startup` status object | In-process warmup coordinator in `src/runtime.ts` | Updated live during server lifecycle | Current process liveness (`status: "ok"`) plus whether post-listen warmup (`ready`), watcher initial sync (`watcher_synced`), and missing+stale trace-summary backfill (`trace_backfill_pending`) have finished | `src/cli/service-health.ts`, `src/cli/commands/service.ts`, `src/cli/commands/runtime.ts`, integration tests | Process-scoped in memory; reset to initial non-ready state on every restart |
| Tier 2 index benchmark report | Task 8 benchmark harness + `scripts/verify/index-audit.ts` | Task 8 (after Tasks 1–7) | Measured latency and `EXPLAIN QUERY PLAN` parity for `idx_events_session_reconcile`/`idx_events_session_window`, `idx_events_agent_tool_order`, `listObservedSessions` (`idx_events_observed_identity`), `session_turns`, and `session_items` | Task 8 drop/consolidate/retain decisions | Re-measured whenever schema or queried SQL changes |

### Consumer Closure

- **`/api/health` consumers:** `src/api/health.ts` (producer), `src/runtime.ts`
  (startup state provider), `src/cli/service-health.ts` (reads HTTP 200 and
  surfaces optional warmup detail), `src/cli/commands/service.ts` (formats
  `service status`), `src/cli/commands/runtime.ts:106,128`,
  `scripts/test/run-parity-ts.sh:52`, `scripts/verify/probe-worker.ts:46`,
  `scripts/verify-skill-context-built.mjs:589`, `tests/service-health.test.ts`,
  `tests/unpriced-models.test.ts`.
- **Database open & schema consumers:** `src/db/connection.ts` (`getDb`,
  `openReadOnlyDb`), `src/db/schema.ts` (`initSchema`, `ensureSchemaForRead`),
  `src/cli/db.ts` (`initReadDb`, `initReadOnlyDb`),
  `src/cli/commands/maintenance.ts` (all 11 `initSchema()` call sites;
  `import benchmark --dry-run` skips DB open completely),
  `src/cli/commands/warehouse.ts:31,89`, `src/cli/commands/database.ts`,
  `src/db/prune-codex-fragments.ts:50`, `src/db/prune-git-cache.ts:55`.
  `src/cli/commands/reporting.ts:306` and `src/cli/commands/artifacts.ts:71`
  (`quality traces|trace|observations`) remain read-only safe when summaries
  are current and inherit the fixed missing+stale check in
  `ensureSessionTraceSummaryBackfill()`.
- **Index & query-plan consumers:** `src/db/schema.ts`,
  `src/db/queries.ts:274,937-955,1066,1663,1767,1806` (all six bare
  `created_at` sites), `src/db/v2-queries.ts:433-477,1821-1826,1886,5868-5883`
  (both bare `created_at` sites + `listObservedSessions` +
  `recentUnpricedUsageStatement`), `src/pricing/recalc.ts:70-85`,
  `src/watcher/index.ts:199-219`, `scripts/verify/index-audit.ts`,
  `scripts/verify/probe-worker.ts:685`, `scripts/storage-bench.ts`,
  `tests/events-indexes.test.ts`, `tests/unpriced-models.test.ts`,
  `tests/monitor-agent-filter-index-upgrade.test.ts`,
  `tests/monitor-agent-filter-plans.test.ts`, `tests/verification-cli.test.ts`.
- **Live-projection & incremental-sync consumers:** `src/live/codex-adapter.ts`
  (`syncCodexSummaryLiveEvent`, `syncCodexLiveSession`),
  `src/live/claude-adapter.ts` (`syncClaudeLiveSession`),
  `src/live/antigravity-adapter.ts:82-147` (`syncAntigravityLiveSession`),
  `src/db/queries.ts:802-809` (`insertEvent`),
  `src/import/codex-reconcile.ts:176-225`,
  `src/watcher/index.ts:38-132,170-192` (`ParseCheckpoint`, `readCheckpoint`,
  `settleCheckpoint`, `watched_files`),
  `src/parser/claude-code.ts:776-818` (`insertParsedSession`),
  `src/db/schema.ts:1334-1404` (`repairStoredLiveReasoning`),
  `src/db/repair-summary-timestamps.ts:15`.
- **`codex.tool_result` `events.metadata` consumers:**
  `src/otel/tool-result-metadata.ts` (shared pure transform),
  `src/otel/parser.ts:780-881` (producer),
  `src/live/codex-adapter.ts:61,116,135-163` (reads bounded `output`),
  `src/api/transcripts.ts:20-33` (`extractDetail` falls back to `meta.output` /
  `meta.arguments?.cmd`), `src/skills/invocation-ledger.ts:241-247`
  (`tool_name IN ('exec_command', 'exec')` + `metadata LIKE '%SKILL.md%'`),
  `src/skills/invocation-detection.ts:151,489,514`,
  `src/db/queries.ts:245-269` & `src/db/v2-queries.ts:1739-1745,2044-2064`
  (`lines_added`, `lines_removed`, `content_preview` / `output`),
  `src/trace-quality/projection.ts:227,870,943`,
  `src/trace-quality/summary.ts:603`.
- **Topology-first ordering:** Task 6 (`storage --detailed` observability) lands
  before Task 7 (destructive `prune-live-bloat` and `scrub-otel-metadata`), all
  eight bare `created_at` query alignments land inside Task 1 before dropping
  `idx_events_created_at`, and Task 8 benchmarks Tier 2 indexes before any Tier
  2 drop.

### Lifecycle And Compatibility

- **Legacy databases (`user_version <= 30` and pre-rebuild `events`):** Opening
  via `initSchema()` or writable `ensureSchemaForRead()` runs `v31` once inside
  `BEGIN IMMEDIATE`, dropping the three Tier 1 indexes, adding
  `idx_bs_file_path` and `watched_files.file_size`, using
  `COALESCE(payload_truncated, 0)` on pre-rebuild `events_migrated` copies, and
  running the legacy `payload_truncated` / `json_valid(metadata)` sweeps before
  advancing `user_version = 31`. Read-only CLI commands running against a
  pre-`v31` (or pre-`idx_events_cost_pending`) store work without mutating
  `user_version`, gating `INDEXED BY idx_events_cost_pending` on per-handle
  `sqlite_master` existence.
- **First-boot `watched_files.file_size = NULL` backfill:** After upgrading from
  `v30` to `v31`, existing `watched_files` rows have `file_size = NULL` and
  ISO `file_mtime` strings rather than nanosecond `mtimeNs`. The first post-upgrade
  sync falls through to full hash once per unchanged file and writes exact
  `mtimeNs` + `file_size`, activating the zero-read fast-path on every
  subsequent startup and periodic resync.
- **Partial rollout / built `dist/` skew:** Read-only CLI previews open
  dedicated non-singleton read-only handles and never contend with a running
  older server; destructive commands (`prune-live-bloat --apply`,
  `scrub-otel-metadata --apply`, `compact`) refuse via `RuntimeOwnershipError`
  until the server is stopped (`amon service stop`), then restarted with
  `amon service start`.
- **Retries and duplicates:** Watcher `mtimeNs + size` fast-path falls back to
  full hashing whenever `file_size IS NULL`, `file_mtime` differs from
  `stat.mtimeNs.toString()`, `file_size !== Number(stat.size)`, `force` is
  true, `reparseRequested()` is true, `status === 'error'`, paginated rollout
  ancestry applies, `refreshContext` is needed, or the source is WAL-backed
  Antigravity. Re-running `prune-live-bloat` or `scrub-otel-metadata` after a
  committed apply produces a zero-row preview and deterministic empty digest.

### Execution Hooks

- `initSchema()` runs at server startup before `app.listen()`: moving full-table
  sweeps behind `user_version < 31` and checking `user_version` + critical
  `sqlite_master` invariants read-only prevents steady-state boot stalls.
- `ensureTraceQualityExportStateFkFree(db)` toggles `PRAGMA foreign_keys = OFF`
  outside a transaction only when legacy FK SQL matches; fast-path boot checks
  this read-only via `sqlite_master` without acquiring a write lock when clean.
- `messages_fts_insert`/`delete`/`update` triggers fire only on `messages`
  table writes, NOT on `browsing_sessions` `ON CONFLICT DO UPDATE` upserts.
- macOS `launchd` plist sets `KeepAlive.SuccessfulExit = false` and
  `ThrottleInterval = 10`: `amon service start` checks `readServiceState` and
  `readRuntimeOwner` before `bootstrap` or `kickstart` (without `-k`) to
  prevent a 10-second crash loop.
- `pnpm build` copies `src/pricing/data` into `dist/pricing/data` and runs
  `scripts/check-pricing-dist.mjs`; new CLI subcommands are verified through
  built `dist/cli.js` as well as source tests.
- `NODE_TEST_CONTEXT` guards in `src/db/connection.ts:21-29` and
  `src/cli/launchd.ts:211-213` remain active for all new read-only helpers,
  `prune-live-bloat`, `scrub-otel-metadata`, and `startService()`.

### Capability Stop Gates

Task 0 empirically probes and records runtime evidence before any production
code is edited:

1. **Runtime fingerprint:** Record `node -v`, SQLite version
   (`SELECT sqlite_version()`), and `PRAGMA compile_options` (confirming
   `ENABLE_DBSTAT_VTAB` and `ENABLE_FTS5`).
2. **WAL read-only concurrency & non-aliasing probe:** Open a temporary WAL
   database with Writer A holding an uncommitted `BEGIN IMMEDIATE` + `INSERT`;
   confirm Reader B opened with `{ readonly: true, fileMustExist: true }`
   executes `SELECT`, `dbstat`, and `EXPLAIN QUERY PLAN` with exit `0` and zero
   `SQLITE_BUSY`, while an attempted write on Reader B throws `SQLITE_READONLY`
   (fail-closed).
3. **Planner & `sqlite_stat1` absence probe:** On a populated temporary store
   (>= 20,000 events, ~5 pending-cost rows, `sqlite_stat1` confirmed absent),
   verify `EXPLAIN QUERY PLAN` for `recalculateEventCosts` (`missingOnly`) and
   `recentUnpricedUsageStatement` with `INDEXED BY idx_events_cost_pending`,
   confirming `SCAN events USING INDEX idx_events_cost_pending` and measuring
   `>= 100x` speedup vs unindexed scan; verify aligned `datetime(created_at)`
   queries use `idx_events_created_at_order`; verify
   `findMissingSessionProjections` uses `idx_bs_file_path` once added.
4. **Stop condition:** If `dbstat` is unavailable on read-only handles, or if
   `readonly: true` blocks on a WAL writer, or if SQLite rejects
   `INDEXED BY idx_events_cost_pending`, STOP and revise the affected design
   before starting Task 1.

### Readiness Review

- Deterministic validation: passed
- Adversarial critique: complete
- Closure critique: complete
- Blocking findings: none

## Task Breakdown

### Task 0: Empirical Runtime & Planner Stop Gates

**Objective**

Prove SQLite WAL read-only concurrency, `dbstat` availability under
`readonly: true`, `sqlite_stat1` absence, and exact `EXPLAIN QUERY PLAN`
behavior for `idx_events_cost_pending`, `idx_events_created_at_order`, and
`idx_bs_file_path` on the current runtime before editing production code.

**Files**

- Create: `tests/storage-startup-stop-gates.test.ts`

**Dependencies**

None

**Implementation Steps**

1. Create `tests/storage-startup-stop-gates.test.ts` using an isolated temp
   directory cleaned up in `after()` (setting `AGENTMONITOR_DB_PATH` before
   dynamic imports).
2. Assert runtime fingerprint invariants: `SELECT sqlite_version()` returns a
   semver string, `PRAGMA compile_options` includes `ENABLE_DBSTAT_VTAB`, and
   `sqlite_master` contains zero `sqlite_stat1` entries after `initSchema()`.
3. Seed a WAL database, hold an active `BEGIN IMMEDIATE` write transaction on
   Connection A, open Connection B with `{ readonly: true, fileMustExist: true }`,
   and assert Connection B reads `events`, `dbstat`, and `EXPLAIN QUERY PLAN`
   without `SQLITE_BUSY` while throwing `SQLITE_READONLY` on any write attempt
   (`EV-NEG-01`).
4. Seed >= 20,000 synthetic `events` rows (with 5 pending-cost rows) and assert
   `EXPLAIN QUERY PLAN` for `INDEXED BY idx_events_cost_pending` reports
   `USING INDEX idx_events_cost_pending` and runs at least `100x` faster than an
   unindexed full scan (`SC-06`), while `sqlite_stat1` stays absent.
5. Run the stop-gate test suite and record observed output; halt subsequent
   tasks if any stop gate fails.

**Verification**

- Run: `node scripts/test/run-node-tests.mjs tests/storage-startup-stop-gates.test.ts`
- Expect: All stop-gate assertions pass with exit code `0`, `dbstat` works on
  `readonly: true`, WAL read-only reads succeed beside `BEGIN IMMEDIATE`, and
  `idx_events_cost_pending` seek confirms `>= 100x` speedup with `sqlite_stat1`
  absent.

**Test Discovery Verified**

- Runner/discovery evidence: `package.json:19` defines
  `"test": "node scripts/test/run-node-tests.mjs tests/*.test.ts tests/codebase/*.test.ts"`,
  which automatically discovers `tests/storage-startup-stop-gates.test.ts`.
- Planned literal command after creation:
  `node scripts/test/run-node-tests.mjs tests/storage-startup-stop-gates.test.ts`.

**Done When**

- All four Task 0 stop-gate probes pass on the active Node/`better-sqlite3`
  runtime (`SC-04`, `SC-06`, `EV-NEG-01`) with `sqlite_stat1` confirmed absent
  and `>= 100x` pending-cost seek speedup measured on a >= 20,000-row fixture.

### Task 1: Fast-Path `initSchema()`, Versioned Index Restructuring (Tier 1 + `idx_bs_file_path`), and Pending-Cost Planner Fixes

**Objective**

Eliminate steady-state boot DDL/table-scan overhead in `initSchema()`, repair
the `idx_events_cost_pending` planner bypasses (with safe legacy read-only
fallback), align all eight bare `created_at` query sites, retire the three
subsumed Tier 1 `events` indexes (`idx_events_usage_ts`,
`idx_events_created_at`, `idx_events_session_cost`), and add `idx_bs_file_path`
+ `watched_files.file_size` in migration `DATA_SCHEMA_VERSION = 31` while
keeping `sqlite_stat1` absent.

**Files**

- Modify: `src/db/schema.ts`
- Modify: `src/db/queries.ts`
- Modify: `src/db/v2-queries.ts`
- Modify: `src/pricing/recalc.ts`
- Modify: `tests/events-indexes.test.ts`
- Modify: `tests/unpriced-models.test.ts`
- Modify: `tests/monitor-agent-filter-index-upgrade.test.ts`
- Create: `tests/schema-fast-path.test.ts`

**Dependencies**

Task 0

**Assumptions Verified**

- `src/db/schema.ts:458-463` executes two unguarded full-table `UPDATE events`
  sweeps (`payload_truncated IS NULL` and `json_valid(metadata) = 0`) on every
  `initSchema()` call, and line `511` copies bare `payload_truncated` inside
  the legacy `events_migrated` rebuild `INSERT ... SELECT`.
- `src/db/schema.ts:1003-1010,1080` currently sets `DATA_SCHEMA_VERSION = 30`
  and always invokes `db.transaction(() => initSchemaLocked(db)).immediate()`.
- `src/db/schema.ts:146,522,547-552,628-629` creates `idx_events_created_at`,
  `idx_events_session_cost`, `idx_events_session_reconcile` (kept until Task 8),
  and `idx_events_usage_ts`; `src/db/schema.ts:655-663,723-725` omits
  `idx_bs_file_path`; `src/db/schema.ts:974-980` defines `watched_files`
  without `file_size`.
- Eight bare `created_at` query sites exist at:
  `src/db/queries.ts:274` (`getSessionWithEvents`),
  `src/db/queries.ts:938,942,952` (`getEvents`),
  `src/db/queries.ts:1066` (`getStats`),
  `src/db/queries.ts:1663` (`getToolAnalytics`),
  `src/db/queries.ts:1767` (`getCostOverTime`),
  `src/db/queries.ts:1806` (`getTokenUsage`),
  `src/db/v2-queries.ts:1821,1825` (`monitorEventsStatements`), and
  `src/db/v2-queries.ts:1886` (`monitorStatsStatements`).
- `src/pricing/recalc.ts:70-85` and `src/db/v2-queries.ts:5868-5883` do not pin
  `idx_events_cost_pending`; `tests/unpriced-models.test.ts:80` currently
  asserts `idx_events_usage_ts`, `tests/events-indexes.test.ts:88-119` asserts
  the dropped Tier 1 indexes, and
  `tests/monitor-agent-filter-index-upgrade.test.ts:35,51,64,82,97` asserts
  `user_version === 30`.

**Implementation Steps**

1. Write failing tests first in `tests/schema-fast-path.test.ts` proving:
   (a) a `v30` database (and a pre-rebuild legacy `events` table with `CHECK
   (event_type IN ...)` and `payload_truncated IS NULL`) upgrades to `v31`
   without `NOT NULL` errors, repairs null `payload_truncated` and invalid JSON
   metadata, drops `idx_events_usage_ts`, `idx_events_created_at`, and
   `idx_events_session_cost`, keeps `idx_events_session_reconcile` intact for
   Task 8, and creates `idx_bs_file_path` + `watched_files.file_size`
   (`EV-LEG-01`);
   (b) on a `v31` database, `initSchema()` executes zero `UPDATE events` writes
   and returns in `< 50 ms` (`SC-01`), while a tampered `v31` database missing
   `messages_fts` or `idx_bs_file_path` falls back to full `initSchemaLocked()`;
   (c) calling `recalculateEventCosts({ missingOnly: true, apply: false })` and
   `listRecentUnpricedModels()` against a pre-index legacy DB lacking
   `idx_events_cost_pending` degrades gracefully without `SQLITE_ERROR`
   (`EV-NEG-03`).
2. In `src/db/schema.ts`:
   - Bump `DATA_SCHEMA_VERSION` from `30` to `31`.
   - Add a read-only fast-path check at the start of `initSchema()`: when
     `PRAGMA user_version >= DATA_SCHEMA_VERSION`, run one `sqlite_master`
     query verifying all required core tables AND critical structural
     invariants (`messages_fts`, `messages_search`, `idx_bs_file_path`,
     `idx_events_cost_pending`, and no legacy FK on `trace_quality_export_state`);
     return immediately without acquiring `BEGIN IMMEDIATE` when intact.
   - Change line `511` in the `events_migrated` rebuild `INSERT ... SELECT`
     from `payload_truncated` to `COALESCE(payload_truncated, 0)`.
   - Move lines `458-463` (`payload_truncated IS NULL` and
     `json_valid(metadata) = 0`) out of `initSchemaLocked()` into
     `runDataMigrations()` guarded by `current < 31`.
   - Add `file_size INTEGER` to `watched_files` (`CREATE TABLE` + additive
     `ALTER TABLE` guard).
   - Add `CREATE INDEX IF NOT EXISTS idx_bs_file_path ON browsing_sessions(file_path) WHERE file_path IS NOT NULL`.
   - Drop strictly the three Tier 1 indexes (`idx_events_usage_ts`,
     `idx_events_created_at`, `idx_events_session_cost`) across `initSchemaLocked`
     (including inside `events_migrated`) and `current < 31` migration; retain
     `idx_events_session_reconcile` until Task 8's benchmark/audit gate.
   - Confirm `PRAGMA optimize` and `ANALYZE` are never called.
3. Align ALL eight bare `created_at` query sites so none depends on
   `idx_events_created_at`:
   - `src/db/queries.ts:274` (`getSessionWithEvents`):
     `ORDER BY datetime(created_at) DESC, id DESC`
   - `src/db/queries.ts:938,942,952` (`getEvents`):
     `datetime(created_at) >= datetime(?)`, `datetime(created_at) <= datetime(?)`,
     `ORDER BY datetime(created_at) DESC, id DESC`
   - `src/db/queries.ts:1066` (`getStats`), `1663` (`getToolAnalytics`),
     `1767` (`getCostOverTime`), `1806` (`getTokenUsage`):
     `datetime(created_at) >= datetime(?)` (or `datetime(e.created_at) >= datetime(?)`)
   - `src/db/v2-queries.ts:1821,1825` (`monitorEventsStatements`) and `1886`
     (`monitorStatsStatements`): `datetime(created_at) >= datetime(?)` /
     `datetime(created_at) <= datetime(?)` / `datetime(e.created_at) >= datetime(?)`.
4. Add a small helper (cached per `Database` handle via `WeakMap<Database, boolean>`)
   that checks `sqlite_master` for `idx_events_cost_pending`, and use
   `FROM events INDEXED BY idx_events_cost_pending` when present (falling back
   to unhinted `FROM events` on pre-index legacy DBs opened read-only) in both
   `src/pricing/recalc.ts:70-85` (`missingOnly: true`) and
   `src/db/v2-queries.ts:5868-5883` (`recentUnpricedUsageStatement`).
5. Update `tests/events-indexes.test.ts`, `tests/unpriced-models.test.ts`, and
   `tests/monitor-agent-filter-index-upgrade.test.ts` to assert
   `user_version = 31`, absence of `idx_events_usage_ts`/`idx_events_created_at`/
   `idx_events_session_cost`, retention of `idx_events_session_reconcile` until
   Task 8, presence of `idx_bs_file_path`, `idx_events_cost_pending` plans for
   both pending-cost queries, `idx_events_created_at_order` across aligned
   `created_at` queries, zero `fewer_index_terms` regressions in `index-audit`,
   and absence of `sqlite_stat1`.

**Verification**

- Run: `node scripts/test/run-node-tests.mjs tests/schema-fast-path.test.ts tests/events-indexes.test.ts tests/unpriced-models.test.ts tests/monitor-agent-filter-index-upgrade.test.ts tests/schema-migrations.test.ts tests/schema-concurrency.test.ts`
- Expect: All tests pass with exit code `0`, `user_version = 31`, the three
  Tier 1 indexes absent, `idx_events_cost_pending` and `idx_bs_file_path`
  active in `EXPLAIN QUERY PLAN`, legacy read-only fallback clean, and
  `sqlite_stat1` absent.

**Test Discovery Verified**

- Runner/discovery evidence: `package.json:19` globs `tests/*.test.ts`,
  covering `tests/schema-fast-path.test.ts` and the three modified existing
  tests.
- Planned literal command:
  `node scripts/test/run-node-tests.mjs tests/schema-fast-path.test.ts tests/events-indexes.test.ts tests/unpriced-models.test.ts tests/monitor-agent-filter-index-upgrade.test.ts`.

**Done When**

- Steady-state `initSchema()` checks `user_version` + critical structural
  invariants in one `sqlite_master` read, executes zero `UPDATE events`
  statements, and returns in `< 50 ms`; legacy `v30` and pre-rebuild upgrades
  commit cleanly to `v31` with `COALESCE(payload_truncated, 0)`, dropping
  `idx_events_usage_ts`, `idx_events_created_at`, and `idx_events_session_cost`
  and adding `idx_bs_file_path` + `watched_files.file_size`; all eight
  `created_at` sites align; both pending-cost queries seek
  `idx_events_cost_pending` (degrading safely on pre-index legacy DBs); and
  `sqlite_stat1` remains absent (`SC-01`, `SC-03`, `SC-06`, `SC-07`,
  `EV-LEG-01`, `EV-NEG-03`).

### Task 2: Non-Blocking Startup, `/api/health` Readiness Contract, and Yielding Watcher Sync

**Objective**

Bind HTTP immediately after fast-path `initSchema()`, expose additive
`startup: { ready, watcher_synced, trace_backfill_pending }` on
`GET /api/health`, run post-listen warmup asynchronously in yielded chunks
(detecting missing AND stale trace summaries across crashes, deferring
`autoImportDelay` until `ready === true`), and attach chokidar watchers before
between-file yielded `mtimeNs + size` fast-path initial and periodic sync.

**Files**

- Modify: `src/runtime.ts`
- Modify: `src/api/health.ts`
- Modify: `src/trace-quality/summary.ts`
- Modify: `src/watcher/index.ts`
- Modify: `src/watcher/service.ts`
- Modify: `src/cli/service-health.ts`
- Modify: `tests/service-health.test.ts`
- Modify: `tests/watcher-service-live.test.ts`
- Create: `tests/startup-readiness.test.ts`

**Dependencies**

Task 1

**Assumptions Verified**

- `src/runtime.ts:121-162` runs `ensureSessionTraceSummaryBackfill()`,
  `recalculateEventCosts(..., { apply: true, missingOnly: true })`, and
  `getStatsForBroadcast()` synchronously before `app.listen()`, calls
  `startWatcher()` synchronously, and schedules `autoImportDelay =
  setTimeout(autoImportAll, 5_000)` unconditionally.
- `src/trace-quality/summary.ts:725-755` short-circuits on
  `if (total > 0 && incomplete === 0) return 0;` without detecting sessions
  missing from `session_trace_summary` (so a crash after partial chunk commits
  would permanently skip remaining missing sessions).
- `src/api/health.ts:22-30` returns `{ status: 'ok', uptime, db_size_bytes,
  sse_clients, build, pricing, hook_spool }` without a `startup` field.
- `src/watcher/service.ts:360-473` runs full synchronous Claude, Codex, and
  Antigravity sweeps before calling `watch(watchTargets, ...)` and also runs
  synchronous sweeps inside `resyncTimer`.
- `src/watcher/index.ts:245-257,360-384,474-481` reads and SHA-256 hashes every
  plain `.jsonl` file on startup sync; `src/import/index.ts:109-112` already
  uses `fs.statSync(filePath, { bigint: true }).mtimeNs.toString()` + `size`.
- `src/cli/service-health.ts:29-34` checks `response.statusCode === 200` on
  `/api/health` and discards the body.

**Implementation Steps**

1. Add an in-memory startup-readiness state holder (exported from
   `src/api/health.ts` or a dedicated runtime-status seam) tracking
   `{ ready: boolean, watcher_synced: boolean, trace_backfill_pending: boolean }`
   and resetting cleanly on runtime start/close; include `startup` in
   `GET /api/health` while preserving HTTP `200`, `status: 'ok'`, and all
   existing fields.
2. In `src/trace-quality/summary.ts`, fix BOTH `ensureSessionTraceSummaryBackfill()`
   and new `hasPendingSessionTraceSummaryBackfill(db)` /
   `listPendingSessionTraceSummaryIds(db)` so they detect:
   - stale or incomplete summary rows (`projection_version IS NOT ? OR trace_id IS NULL`), AND
   - missing sessions present in `browsing_sessions` or `events` with
     `NOT EXISTS (SELECT 1 FROM session_trace_summary s WHERE s.session_id = ...)`.
   Implement async `ensureSessionTraceSummaryBackfillChunked({ db, chunkSize = 75,
   shouldStop, yieldTurn })` that commits each 50–100 session batch in an
   explicit transaction and yields via `setImmediate` strictly between chunks,
   honoring `shouldStop()`.
3. In `src/watcher/index.ts`, store `file_size` and nanosecond `mtimeNs`
   (`fs.statSync(filePath, { bigint: true })` -> `mtimeNs.toString()`,
   `Number(stat.size)`, matching `src/import/index.ts:109-112`) in
   `watched_files` (`upsertWatchedFile` / `getWatchedFileState`). Add a
   fast-path skip before reading/hashing plain Claude/Codex transcripts when
   `!options.force`, `!reparseRequested(existing)`, `existing.status !== 'error'`,
   `!paginated`, `!refreshContext`, `existing.file_size !== null`,
   `existing.file_mtime === mtimeNs`, and `existing.file_size === size`. Keep
   Antigravity WAL-sidecar-aware hashing (`hashAntigravityDb`) intact so
   `.db-wal` changes are never skipped by base `.db` mtime. Add async yielding
   variants (`syncAllFilesAsync`, `syncAllCodexFilesAsync`,
   `syncAllAntigravityFilesAsync`) that yield via `setImmediate` strictly
   **between** files (never mid-file) and stop cleanly when `shouldStop()` is
   true.
4. In `src/watcher/service.ts`:
   - Attach `watcher` (Claude/Codex chokidar) and `ensureAntigravityWatcher`
     BEFORE starting the between-file yielded initial sweep.
   - Use the same between-file yielded async sweep inside `resyncTimer`
     (guarded against overlapping sweeps).
   - Track the active sweep promise and abort signal; in `stopWatcher()`, set
     the abort flag, cancel any pending `setImmediate` / timer / debounce
     callbacks, await the active sweep promise to drain cleanly, and close all
     watchers before returning.
5. In `src/runtime.ts`:
   - Keep `startServerBuildWatch()`, `acquireRuntimeOwnership()`,
     `startEventLoopWatchdog()`, fast-path `initSchema()`, `createApp()`, and
     `app.listen()` + `await once(server, 'listening')` before returning
     liveness.
   - Launch the tracked background warmup pipeline via `setImmediate`:
     1. `recalculateEventCosts(getDb(), { apply: true, missingOnly: true })`
     2. `ensureSessionTraceSummaryBackfillChunked(...)` (clearing
        `trace_backfill_pending` when 0 missing and 0 stale rows remain)
     3. `getStatsForBroadcast()`
     4. `startWatcher(...)` (setting `watcher_synced: true` when initial sweep
        finishes, or `true` immediately when `options.noWatch` is set)
     5. Set `ready: true`, and ONLY then schedule `autoImportDelay` (5 s) +
        `autoImportTimer` so auto-import cannot contend with startup warmup.
   - In `close()`, cancel the warmup coordinator and await its drain +
     `stopWatcher()` before `closeDb()` and `ownership.release()`.
6. Update `src/cli/service-health.ts` (additive, backward-compatible) so
   `probeServiceHealth` still treats HTTP `200` as `responding: true` and
   optionally surfaces `warming up` detail when `startup.ready === false`.
7. Add `tests/startup-readiness.test.ts` and update
   `tests/service-health.test.ts` and `tests/watcher-service-live.test.ts` to
   verify:
   - `< 1000 ms` `/api/health` HTTP `200` on a seeded multi-hundred-session
     store starting from an **empty** `session_trace_summary` table (`SC-01`,
     `SC-02`, `EV-CON-01`),
   - `startup` flags transitioning `false -> true` with `autoImportDelay`
     deferred until `ready === true`,
   - `SIGTERM` interruption mid-backfill starting from an **empty**
     `session_trace_summary` table where chunk 1 commits, pending sweep steps
     cancel and drain cleanly before `closeDb()`, and restart detects and
     finishes all remaining missing sessions (`EV-REC-01`),
   - watch-before-sweep live detection and `mtimeNs + size` fast-path skip vs
     first-boot `file_size = NULL` backfill / `--force` / WAL rehash (`SC-03`).

**Verification**

- Run: `node scripts/test/run-node-tests.mjs tests/startup-readiness.test.ts tests/service-health.test.ts tests/watcher-service-live.test.ts tests/cli-runtime.test.ts`
- Expect: All tests pass with exit code `0`, `/api/health` responds in
  `< 1000 ms`, `startup` flags transition accurately, `autoImportDelay` waits
  for `ready`, and mid-backfill `SIGTERM` from an empty summary table resumes
  all missing sessions cleanly.

**Test Discovery Verified**

- Runner/discovery evidence: `package.json:19` globs `tests/*.test.ts`,
  discovering `tests/startup-readiness.test.ts` and existing modified tests.
- Planned literal command:
  `node scripts/test/run-node-tests.mjs tests/startup-readiness.test.ts tests/service-health.test.ts tests/watcher-service-live.test.ts`.

**Done When**

- On a seeded multi-hundred-session store starting from an empty
  `session_trace_summary` table, `GET /api/health` returns HTTP `200` with
  `status: "ok"` in `< 1000 ms`, reports accurate `startup` booleans while
  deferring `autoImportDelay` until `ready === true`, recovers all remaining
  missing summaries after mid-backfill `SIGTERM` with clean watcher drain, and
  attaches live watchers before between-file yielded `mtimeNs + size` sweeps
  (`SC-01`, `SC-02`, `SC-03`, `EV-REC-01`, `EV-CON-01`).

### Task 3: Strictly Read-Only CLI Previews & Dry-Runs + `amon service start`

**Objective**

Eliminate write locks and database mutations from every CLI preview, dry-run,
and cost-check command via non-aliasing read-only handles (skipping DB open for
`import benchmark --dry-run`, replacing all five rollback-based preview write
transactions, and gating `warehouse publish --dry-run`), and add idempotent
`amon service start` including `loaded: true, pid: null` kickstart support.

**Files**

- Modify: `src/db/connection.ts`
- Modify: `src/db/schema.ts`
- Modify: `src/cli/db.ts`
- Modify: `src/cli/commands/maintenance.ts`
- Modify: `src/cli/commands/warehouse.ts`
- Modify: `src/db/prune-codex-fragments.ts`
- Modify: `src/pricing/cost-provenance.ts`
- Modify: `src/pricing/recalc.ts`
- Modify: `src/import/claude-usage-repair.ts`
- Modify: `src/import/antigravity-usage-repair.ts`
- Modify: `src/import/codex-reconcile.ts`
- Modify: `src/import/project-repair.ts`
- Modify: `src/cli/launchd.ts`
- Modify: `src/cli/commands/service.ts`
- Modify: `tests/launchd-service.test.ts`
- Modify: `tests/project-repair-lock.test.ts`
- Create: `tests/cli-readonly-dry-run.test.ts`

**Dependencies**

Task 0, Task 1

**Assumptions Verified**

- `src/db/connection.ts:31-52` caches a single writable `db` handle and runs
  write pragmas (`journal_mode = WAL`, `synchronous = NORMAL`,
  `journal_size_limit`) unconditionally.
- `src/cli/commands/warehouse.ts:31,89` calls `initSchema()` unconditionally
  and calls `ensureSessionTraceSummaryBackfill()` before `if (options.dryRun)`.
- `src/cli/commands/maintenance.ts` calls `initSchema()` at lines `159`, `210`,
  `382`, `422`, `475`, `537`, `619`, `675`, and `710` even for `--dry-run`,
  preview (no `--apply`), and read-only `check-sessions` /
  `check-claude-sessions`.
- `src/db/prune-codex-fragments.ts:49-95` calls read-write `getDb()` in preview
  mode instead of `{ readonly: true, fileMustExist: true }`.
- All five rollback-based previews exist at: `src/pricing/recalc.ts:43-65`,
  `src/import/claude-usage-repair.ts:219-245`,
  `src/import/antigravity-usage-repair.ts:98,429-433`,
  `src/import/codex-reconcile.ts:49,201-206`, and
  `src/import/project-repair.ts:40,178-182,228-232`.
- `src/cli/launchd.ts:313-331` implements `restartService()` with inline
  plist/ownership checks and `bootstrap`, and `src/cli/commands/service.ts`
  registers `install`, `restart`, `stop`, `status`, `uninstall` without `start`.

**Implementation Steps**

1. In `src/db/connection.ts` and `src/cli/db.ts`:
   - Add `openReadOnlyDb(dbPath?)` (returns a fresh, dedicated non-singleton
     `new Database(target, { readonly: true, fileMustExist: true, timeout:
     SQLITE_BUSY_TIMEOUT_MS })` with `busy_timeout`, `query_only = ON`, and
     `assertTestDbIsIsolated(target)` — skipping `journal_mode`, `synchronous`,
     and `journal_size_limit` write pragmas).
   - If `getDb({ readonly: true })` is called, enforce strict mode consistency
     (never return a cached writable singleton; either track the singleton's
     mode and refuse cross-mode aliasing or route CLI read-only commands
     through `initReadOnlyDb()` which opens/binds a dedicated read-only handle
     and closes it in `finally`). Ensure `initSchema()` fails closed if given a
     read-only handle.
2. Switch all preview, dry-run, and cost-check CLI paths off `initSchema()`:
   - `import benchmark --dry-run` (`src/cli/commands/maintenance.ts:210`): skip
     opening the database completely when `--dry-run` is passed (preserving
     pre-DB usage where no database file exists yet!).
   - `import --dry-run` (`maintenance.ts:159`), `costs repair-claude-usage`
     preview (`382`), `costs repair-antigravity-usage` preview (`422`),
     `costs check-sessions` (`475`), `costs check-claude-sessions` (`537`),
     `costs repair-codex-usage` preview (`619`), `sessions repair-projects`
     preview (`675`), `costs recalc --dry-run` (`710`): open via
     `initReadOnlyDb()`.
   - `warehouse publish --dry-run` (`src/cli/commands/warehouse.ts:31,89`): open
     via `initReadOnlyDb()` AND skip `ensureSessionTraceSummaryBackfill()` when
     `options.dryRun` is true (emit a non-blocking stderr/JSON note if
     `hasPendingSessionTraceSummaryBackfill(db)` is true).
   - `pruneCodexStreamFragments` preview (`src/db/prune-codex-fragments.ts:49-95`):
     open dedicated `{ readonly: true, fileMustExist: true }` like
     `prune-git-cache.ts:55`.
3. Eliminate all five `DRY_RUN_ROLLBACK` / `PREVIEW_ROLLBACK` write
   transactions by computing previews strictly in memory over read queries:
   - `src/pricing/cost-provenance.ts`: add pure read-only
     `previewCostSourceAttributions(db)` returning the count and per-row
     inferred `CostSource` map without `UPDATE` statements.
   - `src/pricing/recalc.ts`: when `!options.apply`, use
     `previewCostSourceAttributions(db)` and compute candidate cost diffs and
     affected session counts in memory with zero SQL writes.
   - `src/import/claude-usage-repair.ts`: when `!apply`, merge in-memory
     inferred `cost_source` labels from `previewCostSourceAttributions(db)` onto
     read rows and compute repair counts without opening a write transaction.
   - `src/import/antigravity-usage-repair.ts`: when `!apply`, compute insert,
     update, delete, and lifecycle diffs purely in memory without writes.
   - `src/import/codex-reconcile.ts`: when `!options.apply`, compute stale
     deletes, inserts, updates, and unchanged counts purely in memory without
     calling `deleteImportedCodexRows`, `insertEvent`, or
     `updateImportedCodexRow`.
   - `src/import/project-repair.ts`: when `!options.apply`, compute per-table
     affected row counts (`SELECT COUNT(*)`) and rename tallies purely in memory
     for both `repairProjectNames` and `renameStoredProjects`.
4. In `src/cli/launchd.ts` and `src/cli/commands/service.ts`:
   - Extract shared `ensureNoConflictingOwner(host, plist, commandName)` and
     `bootstrapStoppedService(host, commandName)` helpers.
   - Add `startService(host): 'started' | 'already-running'`:
     - Read `const state = readServiceState(host)`.
     - If `state.loaded && state.pid !== null`: return `'already-running'`
       without killing or kickstarting.
     - If `state.loaded && state.pid === null`: read the installed plist,
       verify no `RuntimeOwnership` conflict on its `dbPath`, run
       `launchctl kickstart <domain>/<label>` (WITHOUT `-k`), and return
       `'started'`.
     - Otherwise (`!state.loaded`): call `bootstrapStoppedService(host, 'amon service start')`
       and return `'started'`.
   - Register `amon service start` (supporting `--json` and human output) and
     update `service stop` and `service status` hints to point to
     `amon service start`.
5. Create `tests/cli-readonly-dry-run.test.ts` testing EVERY preview/dry-run/check
   command against a temporary WAL store while a second connection holds an
   active `BEGIN IMMEDIATE` write lock (plus `import benchmark --dry-run` with
   no DB file, non-aliasing read-only handle proof, zero DB mutations, and exact
   report parity with `--apply`), and extend `tests/launchd-service.test.ts`
   (including `loaded: true, pid: null` kickstart without `-k`!) and
   `tests/project-repair-lock.test.ts`.

**Verification**

- Run: `node scripts/test/run-node-tests.mjs tests/cli-readonly-dry-run.test.ts tests/launchd-service.test.ts tests/project-repair-lock.test.ts tests/cost-recalc.test.ts tests/claude-import-usage-repair.test.ts tests/antigravity-usage-repair.test.ts tests/codex-usage-repair.test.ts tests/warehouse-runs-export.test.ts tests/prune-codex-fragments.test.ts`
- Expect: All tests pass with exit code `0`, zero `DRY_RUN_ROLLBACK` or
  `PREVIEW_ROLLBACK` symbols remain in `src/`, every dry-run/preview succeeds
  concurrently beside an active `BEGIN IMMEDIATE` lock, `import benchmark
  --dry-run` works with no DB file, and `startService` passes stopped,
  `loaded+pid`, `loaded+null pid`, and ownership-conflict cases.

**Test Discovery Verified**

- Runner/discovery evidence: `package.json:19` globs `tests/*.test.ts`,
  discovering `tests/cli-readonly-dry-run.test.ts` and all modified test files.
- Planned literal command:
  `node scripts/test/run-node-tests.mjs tests/cli-readonly-dry-run.test.ts tests/launchd-service.test.ts tests/project-repair-lock.test.ts`.

**Done When**

- Zero rollback-based preview transactions remain in `src/`, read-only handles
  never alias cached writable connections, `import benchmark --dry-run` opens
  zero database files, every preview/dry-run/cost-check CLI command (including
  `warehouse publish --dry-run`) succeeds beside an active SQLite write lock
  with exit code `0` and zero DB mutations, and `amon service start` handles
  stopped, running (`loaded+pid`), loaded-without-PID (`kickstart` without
  `-k`), uninstalled, and runtime-owner-conflict states cleanly (`SC-04`,
  `SC-05`, `EV-NEG-01`, `EV-NEG-03`, `EV-CON-01`).

### Task 4: Write-Time Live-Projection Bloat Prevention & In-Place Session Upsert

**Objective**

Stop write-time creation of empty turns across Codex, Claude, and Antigravity
live adapters (fixing incremental ordinal resumption and `settleCheckpoint`
total turn counts), unconditionally stop projecting `source = 'import'` Codex
events into duplicate native-UUID browser twins, remove turns emptied by
`repairStoredLiveReasoning`, and replace `DELETE + INSERT` in
`insertParsedSession` with `INSERT ... ON CONFLICT(id) DO UPDATE`.

**Files**

- Modify: `src/live/codex-adapter.ts`
- Modify: `src/live/claude-adapter.ts`
- Modify: `src/live/antigravity-adapter.ts`
- Modify: `src/db/queries.ts`
- Modify: `src/import/codex-reconcile.ts`
- Modify: `src/db/schema.ts`
- Modify: `src/parser/claude-code.ts`
- Modify: `src/watcher/index.ts`
- Modify: `tests/codex-adapter.test.ts`
- Modify: `tests/codex-usage-repair.test.ts`
- Modify: `tests/live-claude-adapter.test.ts`
- Modify: `tests/live-reasoning-repair-migration.test.ts`
- Modify: `tests/antigravity-sync.test.ts`
- Create: `tests/write-time-bloat-prevention.test.ts`

**Dependencies**

Task 1, Task 3

**Assumptions Verified**

- `src/live/codex-adapter.ts:399-422` unconditionally calls
  `ensureProjectedTurn(...)` even when `buildCodexSummaryLiveItem()` returns
  `null`.
- `src/db/queries.ts:802-809` calls `syncCodexSummaryLiveEvent(db, row)` for
  every non-benchmark Codex event, including `source = 'import'`;
  `src/import/codex-reconcile.ts:191-225` calls `syncCodexSummaryLiveEvent` on
  updated import rows and checks turns/items in `assertProjectionFollowsRows`.
- `src/live/claude-adapter.ts:51-112`, `src/live/codex-adapter.ts:456-515`, and
  `src/live/antigravity-adapter.ts:82-147` all compute
  `startOrdinal = existingTurnCount` (`COUNT(*) FROM session_turns`) and insert
  turns before normalizing blocks.
- `src/watcher/index.ts:38-132` (`readCheckpoint` line `96` and
  `settleCheckpoint` line `121`) compares `stored.turns === checkpoint.messageCount`.
- `src/db/schema.ts:1358-1404` (`repairStoredLiveReasoning`) deletes empty
  reasoning `session_items` without deleting turns that now have zero items.
- `src/parser/claude-code.ts:776-818` executes
  `DELETE FROM browsing_sessions WHERE id = ?` followed by `INSERT INTO
  browsing_sessions (...)`.

**Implementation Steps**

1. In `src/live/codex-adapter.ts:399-422`, guard `ensureProjectedTurn(...)`
   inside `if (item) { ... }` so events whose `buildCodexSummaryLiveItem()`
   returns `null` create zero `session_turns` rows.
2. In `src/db/queries.ts:802-809` (and aligned in
   `src/import/codex-reconcile.ts:176-225`), unconditionally skip
   `syncCodexSummaryLiveEvent` whenever `row.agent_type === 'codex' &&
   row.source === 'import'` (all Codex imports originate from rollout files
   owned by watcher/sync; keep `events`/`sessions` intact and keep
   `source === 'otel'` live projection active until Wave B). Update
   `assertProjectionFollowsRows` in `src/import/codex-reconcile.ts` and
   import-projection expectations in `tests/codex-adapter.test.ts` and
   `tests/codex-usage-repair.test.ts`.
3. Across ALL three transcript-backed live adapters (`src/live/claude-adapter.ts`,
   `src/live/codex-adapter.ts`, and `src/live/antigravity-adapter.ts:82-147`):
   - Normalize all message blocks into an array first and skip
     `insertProjectedTurn` whenever zero items are produced.
   - Derive resumption `startOrdinal` from the highest persisted turn's
     `<prefix>-message:<ordinal>` (`maxOrdinal + 1`, defaulting to `0`) and
     `options.keptMessages` (triggering reset when `parsed.metadata.message_count <
     startOrdinal` or `options.keptMessages < startOrdinal`) rather than
     `COUNT(*) FROM session_turns` so skipped empty messages or pruned turns
     never cause duplicate re-projection or spurious resets.
4. In `src/watcher/index.ts:38-132`, add `turnCount` to `ParseCheckpoint`,
   compute `turnCount` in `settleCheckpoint` from the **total** stored
   `SELECT COUNT(*) FROM session_turns WHERE session_id = ?` (NOT the
   incremental `inserted_turns` delta), and compare `stored.turns ===
   checkpoint.turnCount` in `readCheckpoint()` so appending zero-item messages
   preserves valid incremental checkpoints.
5. In `src/db/schema.ts:1334-1404` (`repairStoredLiveReasoning`), delete any
   `session_turns` row touched by reasoning-item deletion that now has zero
   remaining `session_items`.
6. In `src/parser/claude-code.ts:776-818`, replace `DELETE FROM
   browsing_sessions WHERE id = ?` + `INSERT INTO browsing_sessions` with
   `INSERT INTO browsing_sessions (...) VALUES (...) ON CONFLICT(id) DO UPDATE
   SET ...`, preserving `live_status`, `last_item_at`, `integration_mode`,
   `fidelity`, and `capabilities_json` columns owned by live adapters until
   updated by the subsequent live sync step.
7. Create `tests/write-time-bloat-prevention.test.ts` and update
   `tests/codex-adapter.test.ts`, `tests/codex-usage-repair.test.ts`,
   `tests/live-claude-adapter.test.ts`, `tests/live-reasoning-repair-migration.test.ts`,
   and `tests/antigravity-sync.test.ts` covering empty-turn suppression across
   all three harnesses, incremental appends after zero-item messages (verifying
   `settleCheckpoint` total `turnCount`), unconditional `codex-import` twin
   suppression alongside OTEL-only preservation, and in-place
   `browsing_sessions` upsert stability (`EV-CON-02`).

**Verification**

- Run: `node scripts/test/run-node-tests.mjs tests/write-time-bloat-prevention.test.ts tests/codex-adapter.test.ts tests/codex-usage-repair.test.ts tests/live-claude-adapter.test.ts tests/live-reasoning-repair-migration.test.ts tests/antigravity-sync.test.ts tests/watcher-resume-parse.test.ts`
- Expect: All tests pass with exit code `0`, zero item-less turns created on
  new Claude/Codex/Antigravity writes, zero `codex-import` twins created,
  OTEL-only Codex projection preserved, incremental checkpoints resume cleanly
  across zero-item appends, and `browsing_sessions` updates in place.

**Test Discovery Verified**

- Runner/discovery evidence: `package.json:19` globs `tests/*.test.ts`,
  discovering `tests/write-time-bloat-prevention.test.ts` and all modified
  tests.
- Planned literal command:
  `node scripts/test/run-node-tests.mjs tests/write-time-bloat-prevention.test.ts tests/codex-adapter.test.ts tests/live-claude-adapter.test.ts tests/antigravity-sync.test.ts`.

**Done When**

- New Codex `llm_request`/empty-response events and zero-item Claude, Codex,
  and Antigravity messages insert `0` empty `session_turns`; incremental
  resumption and `settleCheckpoint` track max ordinal and total stored turns
  with zero duplicate re-projections; `source = 'import'` Codex events insert
  `0` duplicate native-UUID browser twins while OTEL-only Codex sessions retain
  live projection; `repairStoredLiveReasoning` leaves `0` emptied turns behind;
  and `insertParsedSession` preserves the existing `browsing_sessions` row in
  place (`SC-08`, `EV-CON-02`).

### Task 5: Bounded Codex OTEL `codex.tool_result` Metadata at Ingest

**Objective**

Extract a shared pure slimming transform for `codex.tool_result` event metadata
and apply it in `src/otel/parser.ts` (with `src/api/transcripts.ts` fallback
alignment) so new OTEL rows drop duplicate `content_preview`, cap `output` at
`512` chars, cap shell `arguments.cmd` at `1024` chars across `exec`,
`exec_command`, `shell`, and `shell_command` while preserving `SKILL.md` path
segments, and strip both string-shaped and object-shaped `apply_patch` bodies
after extracting `file_path`, `lines_added`, and `lines_removed`.

**Files**

- Create: `src/otel/tool-result-metadata.ts`
- Modify: `src/otel/parser.ts`
- Modify: `src/live/codex-adapter.ts`
- Modify: `src/api/transcripts.ts`
- Modify: `tests/otel.test.ts`
- Modify: `tests/codex-tool-evidence.test.ts`
- Create: `tests/otel-tool-result-slimming.test.ts`

**Dependencies**

Task 4

**Assumptions Verified**

- `src/otel/parser.ts:780-805` stores raw `meta.arguments`, raw `meta.output`,
  and a 500-char `meta.content_preview` duplicate on `codex.tool_result`.
- `src/otel/parser.ts:861-881` calls `parsePatchMeta(patchInput)` on string
  `meta.input` / `meta.arguments` / `bodyJson?.input` for `apply_patch` after
  line `799` assigns `meta.arguments`; `tests/otel.test.ts:1790-1831` exercises
  object-shaped `{ patch: '...' }` `apply_patch` payloads, and
  `tests/otel.test.ts:1778,1787` asserts `meta.output` and live item `output`.
- `src/skills/invocation-ledger.ts:245-246` queries
  `tool_name IN ('exec_command', 'exec')` and `metadata LIKE '%SKILL.md%'`.
- `src/api/transcripts.ts:20-33` (`extractDetail`) checks `meta.content_preview`
  before `meta.command`/`meta.file_path` and has no `meta.output` or
  `meta.arguments?.cmd` fallback.

**Implementation Steps**

1. Create `src/otel/tool-result-metadata.ts` exporting pure, deterministic,
   idempotent `slimCodexToolResultMetadata(meta, toolName)` (shared by ingest
   and Task 7's historical scrubber):
   - For `toolName === 'apply_patch'`: extract `file_path`, `lines_added`, and
     `lines_removed` via `parsePatchMeta` from either string-shaped
     (`meta.input` / `meta.arguments`) OR object-shaped
     (`meta.arguments.patch` / `meta.input.patch`) patch payloads BEFORE
     stripping raw patch bodies (`arguments` / `input` removed once patch body
     is stripped).
   - Delete duplicate `content_preview` on `codex.tool_result` rows.
   - Retain `output` strictly capped at `512` characters (using
     `sliceWithoutSplittingSurrogates(output, 512)`) so OTEL-only live
     `session_items` projection (`src/live/codex-adapter.ts:144`) and
     `tests/otel.test.ts:1778,1787` work with zero sideband plumbing while
     bounding storage.
   - For shell tools (`toolName` in `exec`, `exec_command`, `shell`,
     `shell_command`), extract the command string (`cmd` / `command`) and slim
     `arguments` to `{ cmd: boundedCmd }` capped at `1024` characters without
     splitting surrogate pairs; if the full command exceeds `1024` characters
     and contains any `SKILL.md` path segment, construct the `<= 1024`-char
     window so every `SKILL.md` path/segment stays intact for
     `metadata LIKE '%SKILL.md%'` and `src/skills/invocation-detection.ts`.
   - Always preserve `otel_event_name`, `call_id`, `success`, `decision`,
     `decision_source`, `mcp_server`, `mcp_server_origin`, `file_path`,
     `lines_added`, and `lines_removed`.
2. Wire `slimCodexToolResultMetadata` into `src/otel/parser.ts` after
   `parsePatchMeta` runs for `codex.tool_result` rows (removing the duplicate
   `meta.content_preview` write on `codex.tool_result`), and verify
   `src/live/codex-adapter.ts:135-150` projects bounded `output` cleanly.
3. Update `src/api/transcripts.ts:20-33` (`extractDetail`) to fall back to
   `meta.output` and `meta.arguments?.cmd` (when `typeof === 'string'`) when
   `meta.content_preview` is absent.
4. Update `tests/otel.test.ts:1790-1831` explicitly to assert that
   object-shaped `{ patch: '...' }` `apply_patch` payloads extract `file_path`/
   `lines_added`/`lines_removed` and strip the raw patch body (never retaining
   raw patch text in `events.metadata`), while verifying
   `tests/otel.test.ts:1778,1787` stays green with `<= 512`-char `output`.
5. Create `tests/otel-tool-result-slimming.test.ts` and update
   `tests/codex-tool-evidence.test.ts` with positive controls covering:
   - string-shaped AND object-shaped multi-kilobyte `apply_patch` payloads;
   - `exec` and `exec_command` shell calls > `1024` chars carrying a `SKILL.md`
     path past byte 1024 (asserting `cmd.length <= 1024`, `SKILL.md` detected
     by `invocation-ledger`, `output.length <= 512`, `content_preview` absent);
   - `/api/transcripts` `extractDetail` returning bounded `output` /
     `arguments.cmd` when `content_preview` is absent;
   - idempotency: applying `slimCodexToolResultMetadata` twice yields identical
     output.

**Verification**

- Run: `node scripts/test/run-node-tests.mjs tests/otel-tool-result-slimming.test.ts tests/otel.test.ts tests/codex-tool-evidence.test.ts tests/skill-ledger-codex-overlap.test.ts tests/skills-health.test.ts`
- Expect: All tests pass with exit code `0`, slimmed `codex.tool_result`
  metadata drops `content_preview` and both string/object patch bodies, caps
  `output <= 512` and `cmd <= 1024`, and all downstream transcript, line-edit,
  tool-outcome, and `SKILL.md` checks pass unchanged.

**Test Discovery Verified**

- Runner/discovery evidence: `package.json:19` globs `tests/*.test.ts`,
  discovering `tests/otel-tool-result-slimming.test.ts` and existing modified
  tests.
- Planned literal command:
  `node scripts/test/run-node-tests.mjs tests/otel-tool-result-slimming.test.ts tests/otel.test.ts tests/codex-tool-evidence.test.ts`.

**Done When**

- Newly ingested `codex.tool_result` events omit `content_preview` and raw
  string/object `apply_patch` bodies, cap `output <= 512` chars and shell
  `arguments.cmd <= 1024` chars across `exec`/`exec_command`/`shell`/`shell_command`
  while preserving `SKILL.md` segments beyond offset 1024, preserve 100% of
  `file_path`/`lines_added`/`lines_removed`/`call_id`/`success`/decision/MCP
  provenance and transcript detail fallback, and the shared transform is
  idempotent (`SC-09`, `EV-NEG-03`).

### Task 6: Read-Only `amon database storage --detailed`

**Objective**

Upgrade `amon database storage` with a strictly read-only `--detailed` mode
(preserving fast default output) that uses `dbstat` and streaming `.iterate()`
reads to report table-vs-index totals, largest objects, live-bloat and
oversized `codex.tool_result` counts with reclaimable byte estimates, and
actionable next-command hints.

**Files**

- Modify: `src/db/storage.ts`
- Modify: `src/cli/commands/database.ts`
- Modify: `tests/db-storage-maintenance.test.ts`

**Dependencies**

Task 0, Task 1, Task 5

**Assumptions Verified**

- `src/db/storage.ts:25-42` already queries `dbstat` (`SELECT COALESCE(SUM(pgsize), 0) AS bytes FROM dbstat WHERE name = ?`)
  and returns `{ database_bytes, wal_bytes, page_size, free_pages, free_bytes,
  search_index_bytes }`.
- `src/cli/commands/database.ts:54-83` opens the database via
  `new Database(resolveDbPath(process.env), { readonly: true, fileMustExist: true })`
  and parses options with `parseOptionSet(args, new Set(), new Set())`.

**Implementation Steps**

1. In `src/db/storage.ts`, keep `readStorageReport(db)` fast and unchanged for
   default output, and add `readDetailedStorageReport(db)` (strictly read-only,
   streaming candidate `events` rows with `.iterate()`, NEVER `.all()`):
   - Query `dbstat` joined with `sqlite_master` to compute `table_pages`,
     `table_bytes`, `index_pages`, `index_bytes`, and ranked top tables & top
     indexes (`name`, `type`, `tbl_name`, `pages`, `bytes`).
   - Compute DB-only live-bloat category counts and reclaimable byte estimates:
     - `dangling_codex_turns` (`codex-event:*` turns whose event no longer
       exists or is item-less)
     - `empty_turns` (`session_turns` with zero `session_items`)
     - `orphaned_live` (`session_turns` and `session_items` with no owning
       `browsing_sessions` row)
     - `codex_import_twins` (eligible native-UUID `codex-import`
       `browsing_sessions` having a `rollout-*` twin and zero user/transcript
       references)
     - `oversized_otel_tool_results` (streamed via `.iterate()` over
       `codex.tool_result` rows whose `metadata` shrinks under
       `slimCodexToolResultMetadata`, reporting exact row count and reclaimable
       JSON bytes)
   - Generate deterministic `next_commands` hints (e.g.,
     `amon database prune-live-bloat`, `amon database scrub-otel-metadata`,
     `amon database compact --backup <path>`) when corresponding counts or
     `free_bytes` are non-zero.
2. In `src/cli/commands/database.ts:54-83`, add `--detailed` flag to
   `database storage` (preserving `--json` and fast default behavior) and format
   the detailed breakdown cleanly for human and JSON consumers.
3. Extend `tests/db-storage-maintenance.test.ts` to verify default output
   backward compatibility, `--detailed` human and `--json` schemas against a
   seeded bloat fixture, exact non-zero counts and byte estimates for every
   bloat category, actionable hints, and zero writes / concurrent
   `BEGIN IMMEDIATE` compatibility (`EV-NEG-01`, `EV-LEG-02`).

**Verification**

- Run: `node scripts/test/run-node-tests.mjs tests/db-storage-maintenance.test.ts`
- Expect: All tests pass with exit code `0`, default `storage` output stays
  unchanged, `--detailed` reports exact seeded bloat counts and `dbstat` totals
  while another connection holds a write lock.

**Test Discovery Verified**

- Runner/discovery evidence: `package.json:19` globs `tests/*.test.ts`,
  discovering `tests/db-storage-maintenance.test.ts`.
- Planned literal command:
  `node scripts/test/run-node-tests.mjs tests/db-storage-maintenance.test.ts`.

**Done When**

- `amon database storage --detailed [--json]` opens strictly read-only, streams
  metadata candidates with `.iterate()`, runs cleanly beside a `BEGIN IMMEDIATE`
  write lock, reports table-vs-index totals, top objects, exact counts and
  reclaimable byte estimates for all five bloat classes, and emits actionable
  next-command hints while default `amon database storage` remains unchanged
  (`SC-10`, `EV-NEG-01`, `EV-LEG-02`).

### Task 7: Digest-Gated `amon database prune-live-bloat` & `amon database scrub-otel-metadata`

**Objective**

Implement exclusive-owner, SHA-256 digest-gated `amon database prune-live-bloat`
and streaming `amon database scrub-otel-metadata` commands with pre/post-open
`(dev, ino)` capture barriers, DB-only digests, explicit write-handle summary
refresh (zero self-deadlock), zero-reference + parity-gated
`codex-import-twins`, and atomic rollback.

**Files**

- Create: `src/db/prune-live-bloat.ts`
- Create: `src/db/scrub-otel-metadata.ts`
- Modify: `src/cli/commands/database.ts`
- Create: `tests/prune-live-bloat.test.ts`
- Create: `tests/scrub-otel-metadata.test.ts`

**Dependencies**

Task 5, Task 6

**Assumptions Verified**

- `src/db/prune-git-cache.ts:46-76` demonstrates the canonical pattern:
  `realpathSync.native(options.dbPath)`, `{ fileMustExist: true, readonly: !applied }`,
  `acquireRuntimeOwnership(dbPath)` on apply, and `BEGIN IMMEDIATE` with
  re-computed SHA-256 digest check.
- `src/trace-quality/summary.ts:716` (`maintainSessionTraceSummary(sessionId,
  db = getDb())`) accepts an explicit `db` handle — omitting it would open the
  singleton `getDb()` and self-deadlock under `BEGIN IMMEDIATE`!
- `src/db/connection.ts:21-29` exports `assertTestDbIsIsolated(dbPath)` to
  prevent tests from ever touching the installed store.
- `src/cli/commands/database.ts:214-225` provides `parsePruneArgs` validating
  `--apply` + 64-hex `--expect-digest` pairing.

**Implementation Steps**

1. Create a shared capture-barrier helper (used by both `prune-live-bloat.ts`
   and `scrub-otel-metadata.ts`):
   - Resolve `canonicalPath = fs.realpathSync.native(options.dbPath)` and call
     `assertTestDbIsIsolated(canonicalPath)`.
   - On `--apply`: acquire `acquireRuntimeOwnership(canonicalPath)`, record
     `preStat = fs.statSync(canonicalPath)` (`dev`, `ino`), open
     `new Database(canonicalPath, { fileMustExist: true, readonly: false,
     timeout: 30_000 })`, verify `postStat = fs.statSync(canonicalPath)` has
     identical `(dev, ino)`, `fs.realpathSync.native(db.name) === canonicalPath`,
     and WAL sidecar path (`${canonicalPath}-wal`) is not a symlink to another
     target before entering `BEGIN IMMEDIATE`.
2. Create `src/db/prune-live-bloat.ts`:
   - Support `--category <comma-list>` over:
     - `dangling-codex-turns` (default set)
     - `empty-turns` (default set)
     - `orphaned-live` (default set: **strictly DB-only** — orphaned
       `session_turns` & `session_items` with no owning `browsing_sessions` row;
       NEVER calls external-filesystem `fs.existsSync()` inside the DB digest!)
     - `codex-import-twins` (explicit opt-in; excluded from default set):
       include a native-UUID `codex-import` `browsing_sessions` row ONLY when
       (a) a matching `rollout-*` twin passes differential parity verification
       (full browsing, message/search, and usage coverage) AND
       (b) zero rows in `pinned_messages`, `messages`, `tool_calls`,
       `session_context_observations`, or `session_expected_skill_realizations`
       reference that native UUID. Explicitly exclude OTEL-only Codex sessions
       lacking a verified rollout twin and report excluded counts.
   - Preview mode opens `{ readonly: true, fileMustExist: true }` on
     `canonicalPath` and computes a deterministic SHA-256 digest over
     `['live-bloat-prune-v1', canonicalPath, sortedCategories]` plus sorted
     target row IDs per category.
   - Apply mode uses the capture barrier, enters `BEGIN IMMEDIATE`, re-runs
     inventory + parity/zero-reference checks, aborts with 0 writes if
     `plan.digest !== expectDigest`, deletes target rows atomically (for
     `codex-import-twins`: deletes child `session_turns` + `session_items` +
     native-UUID `browsing_sessions`), runs `recountProjectedSummaryMessages(db,
     sessionId)`, `restoreProjectedSessionBounds(db, sessionId)`, and
     **explicitly passes `db`** into `maintainSessionTraceSummary(sessionId, db)`
     (recomputing — never deleting — event-backed native-UUID
     `session_trace_summary` rows!), commits, and emits the
     `amon database compact --backup <path>` hint.
3. Create `src/db/scrub-otel-metadata.ts`:
   - Uses `slimCodexToolResultMetadata` from `src/otel/tool-result-metadata.ts`
     and streams candidate `codex.tool_result` rows with `.iterate()` (NEVER
     `.all()`) in both preview and apply!
   - Preview mode opens `{ readonly: true, fileMustExist: true }` on
     `canonicalPath`, streams `codex.tool_result` rows whose serialized
     metadata changes under the transform, computes exact `bytes_before`,
     `bytes_after`, `bytes_reclaimable`, and SHA-256 digest over
     `['otel-metadata-scrub-v1', canonicalPath]` plus sorted
     `(id, sha256(before), sha256(after))` entries.
   - Apply mode enforces the identical capture barrier (`assertTestDbIsIsolated`,
     exclusive `RuntimeOwnership`, pre/post-open `(dev, ino)` + WAL check,
     `BEGIN IMMEDIATE`, in-transaction streaming re-digest verification),
     updates `events.metadata` in one atomic transaction (touching zero
     usage/token/cost columns and zero non-target rows), verifies preserved
     `file_path`/`lines_added`/`lines_removed`/`call_id` and `SKILL.md`
     evidence, and emits the `compact --backup` hint.
4. Wire `database prune-live-bloat` and `database scrub-otel-metadata` into
   `src/cli/commands/database.ts` (reusing digest validation, supporting
   `--category`, `--apply --expect-digest <sha256>`, and `--json`).
5. Create `tests/prune-live-bloat.test.ts` and `tests/scrub-otel-metadata.test.ts`
   covering:
   - read-only preview beside active `BEGIN IMMEDIATE` write lock (`EV-NEG-01`);
   - refusal on omitted/malformed/stale digest, symlink/inode swap, active
     runtime ownership lock, OTEL-only `codex-import-twins`, and pinned/referenced
     native-UUID `codex-import` sessions (`EV-NEG-02`);
   - mid-transaction fault injection rolling back all deletions/rewrites and
     releasing runtime ownership with zero `SQLITE_BUSY` self-deadlock on
     `maintainSessionTraceSummary(sessionId, db)` (`EV-REC-02`);
   - concurrent `--apply` contention serialized by runtime ownership (`EV-CON-02`);
   - full legacy fixture cleanup + differential parity across browsing API,
     event transcripts, search, `SKILL.md` invocations (including `> 1024`-char
     `exec` commands), `lines_added`/`lines_removed`, pinned messages,
     recomputed native-UUID `session_trace_summary`, and usage/cost totals
     (`EV-LEG-02`, `EV-NEG-03`).

**Verification**

- Run: `node scripts/test/run-node-tests.mjs tests/prune-live-bloat.test.ts tests/scrub-otel-metadata.test.ts`
- Expect: All negative, recovery, concurrency, and legacy differential-parity
  tests pass with exit code `0`.

**Test Discovery Verified**

- Runner/discovery evidence: `package.json:19` globs `tests/*.test.ts`,
  discovering both `tests/prune-live-bloat.test.ts` and
  `tests/scrub-otel-metadata.test.ts`.
- Planned literal command:
  `node scripts/test/run-node-tests.mjs tests/prune-live-bloat.test.ts tests/scrub-otel-metadata.test.ts`.

**Done When**

- Both `amon database prune-live-bloat` and `amon database scrub-otel-metadata`
  enforce read-only previews (streaming `.iterate()` for scrub), DB-only
  digests, pre/post-open `(dev, ino)` capture barriers, exclusive runtime
  ownership, in-transaction SHA-256 re-verification, explicit `db`-handle
  `maintainSessionTraceSummary` calls (recomputing never deleting event-backed
  summaries), atomic rollback on fault, OTEL-only and zero-reference
  protection, differential parity on preserved metrics and `SKILL.md` signals,
  and `compact --backup` hints (`SC-11`, `SC-12`, `EV-NEG-01`, `EV-NEG-02`,
  `EV-NEG-03`, `EV-REC-02`, `EV-CON-02`, `EV-LEG-02`).

### Task 8: Tier 2 Index Benchmark Gate & Holistic Index Audit

**Objective**

Benchmark `listObservedSessions` and audit `events`, `session_turns`, and
`session_items` index coverage holistically via `scripts/verify/index-audit.ts`
— explicitly evaluating consolidating `idx_events_session_reconcile` +
`idx_events_session_window`, narrowing trailing columns on
`idx_events_agent_tool_order`, and retiring/replacing
`idx_events_observed_identity` — executing Tier 2 schema changes if and when
benchmark and plan-audit gates confirm zero regressions.

**Files**

- Modify: `scripts/verify/index-audit.ts`
- Modify: `scripts/verify/probe-worker.ts`
- Modify: `src/db/schema.ts`
- Modify: `tests/index-audit.test.ts`
- Modify: `tests/events-indexes.test.ts`
- Modify: `tests/monitor-agent-filter-plans.test.ts`

**Dependencies**

Task 1, Task 7

**Assumptions Verified**

- `scripts/verify/index-audit.ts:140-194` (`auditIndexes`) already evaluates
  candidate drop sets per table against `EXPLAIN QUERY PLAN` with `sqlite_stat1`
  absent and flags `fewer_index_terms`, `loses_search_column`,
  `automatic_index`, `statement_fails`, and `loses_partial_filter`.
- `src/db/schema.ts:551-552,626-627` holds both `idx_events_session_reconcile
  ON events(session_id, agent_type, source)` and `idx_events_session_window ON
  events(session_id, datetime(COALESCE(client_timestamp, created_at)), source)`.
- `src/db/v2-queries.ts:433-477` (`listObservedSessions`) reads `events` via
  `observedSessionsCte`, currently covered by `idx_events_observed_identity`
  (`src/db/schema.ts:601-606`).
- `src/db/schema.ts:624-625` defines `idx_events_agent_tool_order` with
  trailing `model, source` columns (`tests/monitor-agent-filter-plans.test.ts:100`,
  `tests/verification-cli.test.ts:48`).

**Implementation Steps**

1. Extend `scripts/verify/probe-worker.ts` / `scripts/verify/index-audit.ts` so
   holistic index audits cover `events`, `session_turns`, and `session_items`
   together against the real audited query corpus (with `sqlite_stat1` absent).
2. Run a reproducible synthetic benchmark (populated multi-hundred-thousand-event
   temp fixture) measuring warm/cold latency and `EXPLAIN QUERY PLAN` for:
   - consolidating `idx_events_session_reconcile` + `idx_events_session_window`
     (verifying zero `fewer_index_terms` warnings in `auditIndexes`);
   - `listObservedSessions` (unfiltered, agent-filtered, date-windowed) with vs
     without `idx_events_observed_identity` (comparing
     `idx_events_usage_matching_covering` and `session_trace_summary` paths);
   - `idx_events_agent_tool_order` with vs without trailing `model, source`
     columns against skill-ledger and monitor queries;
   - `session_turns` and `session_items` index coverage after bloat elimination.
3. **Decision gate:**
   - For each Tier 2 candidate whose benchmark shows zero plan regressions,
     zero `auditIndexes` warnings, and no latency regression (> 10% slowdown),
     apply the versioned drop/consolidation in `src/db/schema.ts` and update
     `tests/events-indexes.test.ts`, `tests/monitor-agent-filter-plans.test.ts`,
     and `tests/index-audit.test.ts` together.
   - Retain any Tier 2 candidate that fails the benchmark or audit gate and
     record the measured evidence in `docs/project/BACKLOG.md`.

**Verification**

- Run: `node scripts/test/run-node-tests.mjs tests/index-audit.test.ts tests/events-indexes.test.ts tests/monitor-agent-filter-plans.test.ts tests/verification-cli.test.ts`
- Expect: All index-audit and query-plan tests pass with exit code `0`,
  `sqlite_stat1` remains absent, and every Tier 2 retain/drop/consolidation
  decision is backed by recorded benchmark numbers.

**Test Discovery Verified**

- Runner/discovery evidence: `package.json:19` globs `tests/*.test.ts`,
  discovering all four existing test files listed above.
- Planned literal command:
  `node scripts/test/run-node-tests.mjs tests/index-audit.test.ts tests/events-indexes.test.ts tests/monitor-agent-filter-plans.test.ts tests/verification-cli.test.ts`.

**Done When**

- Holistic index audit covers `events`, `session_turns`, and `session_items`
  with zero plan regressions; every Tier 2 index decision
  (`idx_events_session_reconcile`/`idx_events_session_window`,
  `idx_events_observed_identity`, `idx_events_agent_tool_order` trailing
  columns) is backed by benchmark + `EXPLAIN QUERY PLAN` proof with
  `sqlite_stat1` absent (`SC-07`).

### Task 9: Documentation, Built-Artifact & Full Gate Closure

**Objective**

Update canonical operator and architecture docs to match the new startup
health, read-only CLI, `amon service start`, and `amon database` maintenance
contracts, reconcile `docs/project/BACKLOG.md`, and pass the full compiled and
source verification gates.

**Files**

- Modify: `docs/system/OPERATIONS.md`
- Modify: `docs/system/ARCHITECTURE.md`
- Modify: `docs/api/README.md`
- Modify: `docs/project/BACKLOG.md`

**Dependencies**

Task 2, Task 3, Task 4, Task 5, Task 6, Task 7, Task 8

**Assumptions Verified**

- `docs/system/OPERATIONS.md` documents `amon service`, `amon database`, and
  storage maintenance commands; `docs/system/ARCHITECTURE.md` documents startup
  lifecycle, schema/index invariants, and live projection; `docs/api/README.md`
  documents `/api/health`; `docs/project/BACKLOG.md` tracks open Wave A/B work.
- `AGENTS.md:49-56` defines the required local gate and built-artifact checks.

**Implementation Steps**

1. Update `docs/system/OPERATIONS.md` with `amon service start`,
   `amon database storage --detailed`, `amon database prune-live-bloat`,
   `amon database scrub-otel-metadata`, and read-only `--dry-run` guarantees.
2. Update `docs/system/ARCHITECTURE.md` and `docs/api/README.md` to reflect
   non-blocking post-listen warmup, additive `/api/health` `startup` fields,
   `v31` index layout (keeping `sqlite_stat1` absent), in-place
   `browsing_sessions` upserts, and bounded `codex.tool_result` metadata.
3. Reconcile `docs/project/BACKLOG.md`, removing resolved Wave A items and
   retaining any Tier 2 / Wave B follow-ups with dated evidence.
4. Run the full required local gate and built-artifact verification in the
   worktree (including `tests/codebase/publication-hygiene.test.ts` and
   `pnpm test:verify`).

**Verification**

- Run: `python3 scripts/check_comments.py && pnpm lint && pnpm frontend:check && pnpm frontend:test && pnpm build && pnpm test && pnpm test:parity:ts && pnpm test:v2:contract:ts && pnpm test:verify`
- Expect: Every check passes with exit code `0`, zero comment-ratchet
  regressions, zero publication-hygiene failures, and built `dist/cli.js`
  passes all verification scenarios.

**Done When**

- Canonical docs reflect shipped Wave A behavior, all local and built-artifact
  gates pass with exit code `0`, and `tests/codebase/publication-hygiene.test.ts`
  reports zero hygiene violations (`SC-01`–`SC-12`, `EV-LEG-02`).

## Implementation Status

Wave A adds the diagnostics and maintenance commands in the
[storage maintenance guide](../system/OPERATIONS.md#storage-maintenance).
The Tier 2 benchmark and joint plan audit retained the current indexes.
See the [measured decision](../project/BACKLOG.md#tier-2-index-consolidation)
for the affected reads. Each installation adopts the new-write behavior
through its ordinary rebuild and restart. Historical cleanup has its own
preview and apply workflow. Rehearsals confirmed liveness and readiness on
a disposable copy. The
[cold-start timing follow-up](../project/BACKLOG.md#subsecond-startup-on-cold-multi-gigabyte-stores)
tracks the one-second target for large cold stores.

## Risks And Mitigations

- **Risk:** Upstream Codex or Claude releases emit new `codex.tool_result`
  argument shapes or OTEL fields not yet handled by `slimCodexToolResultMetadata`.
  **Signal:** `amon database storage --detailed` shows renewed growth in
  `events` bytes or oversized `codex.tool_result` metadata.
  **Mitigation:** Keep unrecognized keys conservatively bounded without raising
  ingest errors, preserve all known telemetry/provenance keys, and extend the
  shared pure transform + idempotent `scrub-otel-metadata` pass when new shapes
  appear.
- **Risk:** Existing tests or parity scripts assume initial watcher sync or
  trace-summary backfill finished synchronously before `startAgentMonitorRuntime`
  returns.
  **Signal:** Race failures in `tests/cli-runtime.test.ts`, `tests/parity/*`,
  or `pnpm test:verify` immediately after server bind.
  **Mitigation:** Poll `/api/health` `startup.ready === true` in tests that
  specifically assert post-warmup state, while liveness callers continue
  relying on HTTP `200` / `status: 'ok'`.
- **Risk:** Dropping or consolidating Tier 2 indexes
  (`idx_events_session_reconcile`, `idx_events_observed_identity`, or trailing
  columns on `idx_events_agent_tool_order`) degrades latency on large real
  event histories even when schema-only plans appear equivalent.
  **Signal:** Task 8 benchmark shows > 10% latency regression or any
  `index-audit.ts` warning.
  **Mitigation:** Tier 2 changes are strictly gated behind Task 8's empirical
  benchmark and audit gate; failing candidates are retained rather than dropped.
- **Risk:** `codex-import-twins` pruning could remove a session whose rollout
  lacks some usage/browsing detail or whose native UUID holds pinned messages
  or skill-context records.
  **Signal:** Differential parity or zero-reference check flags a candidate.
  **Mitigation:** Keep `codex-import-twins` opt-in (excluded from default
  `prune-live-bloat`), run both differential parity and zero-reference checks
  (`pinned_messages`, `messages`, `tool_calls`, `session_context_observations`,
  `session_expected_skill_realizations`) inside `--apply`'s `BEGIN IMMEDIATE`
  transaction, recompute rather than delete native-UUID `session_trace_summary`,
  and refuse any failing candidate.

## Verification Matrix

| Requirement | Proof command | Expected signal |
| --- | --- | --- |
| Task 0 stop gates (`SC-04`, `SC-06`, `EV-NEG-01`) | `node scripts/test/run-node-tests.mjs tests/storage-startup-stop-gates.test.ts` | Exit `0`; WAL `readonly: true` succeeds beside `BEGIN IMMEDIATE`, write throws `SQLITE_READONLY`, `dbstat` works, `idx_events_cost_pending` seek `>= 100x` faster, `sqlite_stat1` absent |
| Fast-path boot, `v31` index migration & planner fixes (`SC-01`, `SC-03`, `SC-06`, `SC-07`, `EV-LEG-01`, `EV-NEG-03`) | `node scripts/test/run-node-tests.mjs tests/schema-fast-path.test.ts tests/events-indexes.test.ts tests/unpriced-models.test.ts tests/monitor-agent-filter-index-upgrade.test.ts` | Exit `0`; `0` steady-state `events` writes, `user_version = 31`, 3 Tier 1 indexes absent, all 8 `created_at` sites aligned, `idx_bs_file_path` + `idx_events_cost_pending` in `EXPLAIN QUERY PLAN` (with legacy read-only fallback), `sqlite_stat1` absent |
| Non-blocking startup, `/api/health` readiness & watcher sync (`SC-01`, `SC-02`, `SC-03`, `EV-REC-01`, `EV-CON-01`) | `node scripts/test/run-node-tests.mjs tests/startup-readiness.test.ts tests/service-health.test.ts tests/watcher-service-live.test.ts` | Exit `0`; `/api/health` HTTP `200` in `< 1000 ms`, `startup` transitions `false -> true`, `autoImportDelay` deferred until ready, mid-backfill `SIGTERM` from empty summary table resumes all missing rows cleanly, watch-before-sweep and `mtimeNs + size` fast-path pass |
| Read-only CLI dry-runs & `amon service start` (`SC-04`, `SC-05`, `EV-NEG-01`, `EV-NEG-03`, `EV-CON-01`) | `node scripts/test/run-node-tests.mjs tests/cli-readonly-dry-run.test.ts tests/launchd-service.test.ts tests/project-repair-lock.test.ts` | Exit `0`; non-aliasing read-only handles succeed beside active `BEGIN IMMEDIATE` lock with `0` writes, `import benchmark --dry-run` works with no DB, and `startService` handles stopped, `loaded+pid`, `loaded+null pid` (`kickstart` without `-k`), and ownership conflict |
| Write-time bloat prevention & in-place upsert (`SC-08`, `EV-CON-02`) | `node scripts/test/run-node-tests.mjs tests/write-time-bloat-prevention.test.ts tests/codex-adapter.test.ts tests/codex-usage-repair.test.ts tests/live-claude-adapter.test.ts tests/live-reasoning-repair-migration.test.ts tests/antigravity-sync.test.ts` | Exit `0`; `0` empty turns created across Claude/Codex/Antigravity, `0` `codex-import` twins created, OTEL-only projection intact, `settleCheckpoint` total turn count and `browsing_sessions` in-place upsert pass |
| Bounded `codex.tool_result` metadata at ingest (`SC-09`, `EV-NEG-03`) | `node scripts/test/run-node-tests.mjs tests/otel-tool-result-slimming.test.ts tests/otel.test.ts tests/codex-tool-evidence.test.ts tests/skill-ledger-codex-overlap.test.ts` | Exit `0`; `content_preview` and string/object patch bodies absent, `output <= 512`, `cmd <= 1024` preserving `SKILL.md` across `exec`/`exec_command`/`shell`/`shell_command`, transcript detail fallback and `file_path`/`lines_added`/`lines_removed`/`call_id` preserved |
| Detailed read-only storage report (`SC-10`, `EV-NEG-01`, `EV-LEG-02`) | `node scripts/test/run-node-tests.mjs tests/db-storage-maintenance.test.ts` | Exit `0`; default output unchanged, `--detailed` streams with `.iterate()` and reports exact `dbstat` totals, all 5 bloat counts/estimates, and next commands beside active write lock |
| Digest-gated prune & scrub (`SC-11`, `SC-12`, `EV-NEG-02`, `EV-REC-02`, `EV-CON-02`, `EV-LEG-02`) | `node scripts/test/run-node-tests.mjs tests/prune-live-bloat.test.ts tests/scrub-otel-metadata.test.ts` | Exit `0`; digest/lock/`(dev,ino)`-swap/OTEL-only/zero-reference refusals pass, explicit `db` summary refresh has zero self-deadlock, fault injection rolls back atomically, differential parity holds |
| Tier 2 index audit & benchmark gate (`SC-07`) | `node scripts/test/run-node-tests.mjs tests/index-audit.test.ts tests/events-indexes.test.ts tests/monitor-agent-filter-plans.test.ts tests/verification-cli.test.ts` | Exit `0`; zero plan regressions across `events`, `session_turns`, `session_items` |
| Full local, built-artifact & public-hygiene gate (`SC-01`–`SC-12`) | `python3 scripts/check_comments.py && pnpm lint && pnpm frontend:check && pnpm frontend:test && pnpm build && pnpm test && pnpm test:parity:ts && pnpm test:v2:contract:ts && pnpm test:verify` | Exit `0`; all source, built, contract, verify, and `publication-hygiene` checks pass |

## Handoff

Keep `readiness: draft` on both the spec and this plan until closure critique
confirms `Blocking findings: none`. Once both artifacts reach
`readiness: ready`, execute Tasks 0 through 9 sequentially in isolated branches
or a dedicated implementation worktree, stopping if any Task 0 or Task 8 gate
fails.
