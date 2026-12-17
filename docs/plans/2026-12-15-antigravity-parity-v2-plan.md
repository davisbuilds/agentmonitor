---
date: 2026-12-15
author: Antigravity
topic: antigravity-parity-v2
stage: plan
status: completed
source: codebase-audit
risk_profile: high
readiness: completed
---

# Antigravity Parity v2 Plan

## Execution Status

All waves (Waves 1–5) are implemented, and all five maintainer decisions
(D1–D5) were resolved as **Option A** (with D3 also applying the 8,192-character
head+tail tool-output preview cap to Codex):

| Wave | Task | Scope | Status / PR |
| --- | --- | --- | --- |
| Wave 1 | 1.1 | Compacted-step pairing, error/step classification, SQLite fallback | Shipped (#420) |
| Wave 1 | 1.2 | Live Stream PascalCase args, UI parity polish, `pack-smoke` guard | Shipped (#418) |
| Wave 1 | 1.3 | Import DB-handle integrity, repair `source_ref`, `sync sessions`/`--no-import`, config, Insights fix | Shipped (#421) |
| Wave 1 | 1.4 | Background `run_command` Git attribution, live status/`cwd`/`trace_coverage`, Analytics/Skills SQL parity | Shipped (#422) |
| Wave 2 | 2.1 | Quota collector hardening & dual-collector continuity (D1 Option A) | Shipped (#430) |
| Wave 2 | 2.2 | Undated generation timestamp isolation (D2 Option A) | Shipped (#431) |
| Wave 2 | 2.3 | Pricing registry refresh, 3P/case-insensitive classification, model-aware context windows | Shipped (#429) |
| Wave 3 | 3.1 | Composite stat-stamp fast-skip, `.db-shm` filtering, batched summary lookup, summary watching | Shipped (#433) |
| Wave 3 | 3.2 | Fast-fail `SQLITE_BUSY` async backoff & active Antigravity sync throttling | Shipped (#438) |
| Wave 3 | 3.3 | Bounded 8,192-char head+tail tool outputs for Antigravity & Codex (D3 Option A) | Shipped (#444) |
| Wave 4 | 4.1 | `Antigravity.app` 2.36+ multi-root SQLite discovery (Slice 6, D4 Option A) | Shipped (#439) |
| Wave 4 | 4.2 | Native LLM latency, `swarm`/inter-agent messages, run-state, trace-quality & tool-timing parity | Shipped (#445) |
| Wave 4 | 4.3 | CLI setup & maintenance parity (`repair-projects`, `doctor`, statusline bridge) | Shipped (#440) |
| Wave 4 | 4.4 | Start-up context evidence (rules, skill catalog, memory) | Implemented (PR #447) |
| Wave 5 | 5.1 | V2 contract suite & built-browser `verify run antigravity-live` scenario | Shipped (#437) |
| Wave 5 | 5.2 | Probe parity (`record-types`, `pipelines`, `resync`, `plans`, `hotspots`) | Shipped (#441) |
| Wave 5 | 5.3 | Warehouse export hardening & Postgres `bigint`/nullable latency upgrade (D5 Option A) | Shipped (#435) |
| Wave 5 | 5.4 | Documentation reconciliation | Implemented (reconciliation PR) |

## Goal

Close the remaining correctness, performance, coverage, and verification gaps
between Antigravity (`agy` CLI and desktop app) and the Claude Code and Codex
harnesses after Slices 1–5 of
`docs/specs/2026-11-25-antigravity-parity-investigation.md` landed.

This plan targets six observable outcomes:

1. **Accurate tool, subagent, error, and Git evidence** — including compacted
   Antigravity sessions where SQLite `planner_response` strips field 7
   (`toolCalls`), background `run_command` executions, and PascalCase tool
   arguments in the Live Stream.
2. **Safe, consistent write-path and CLI contracts** — `ingestAntigravitySnapshot`
   respecting caller DB handles, `antigravity-usage-repair` converging
   `import_state`, and `amon sync sessions` / `--no-import` matching Claude and
   Codex browse-only and lock semantics without interrupting live server
   Antigravity event ingestion.
3. **Continuous, forecast-ready quotas and current pricing** — stopping
   dual-collector context thrashing between `antigravity-cli-usage` and
   `antigravity-statusline`, excluding undated generations from import-time
   fallback without defeating covering expression indexes, updating
   `gemini.json` and 3P/case-insensitive model classification, and unblocking
   Slice 7.
4. **Low-overhead watching and bounded storage** — eliminating main-thread
   `Atomics.wait` stalls via fast-fail timer retries, adding a multi-file
   stat-stamp fast-skip with consistent hash keys across watcher/import/probes,
   stopping `.db-shm` self-triggered re-hashes, batching
   `conversation_summaries.db` reads, throttling active-session re-imports, and
   bounding tool outputs while preserving tail-based exit-code and Git proofs.
5. **Desktop app discovery (Slice 6) and telemetry depth** — discovering
   SQLite conversations written by `Antigravity.app` 2.36+ under
   `~/.gemini/antigravity/` alongside `~/.gemini/antigravity-cli/` with
   override-safe test isolation, decoding native `time_to_first_token` /
   `streaming_duration` latency, and closing Analytics, Skills, CLI
   (`repair-projects`, `doctor`, statusline bridge), and Warehouse gaps.
6. **Built-app contract and verification parity** — adding Antigravity to
   `tests/parity/v2/`, `verify run`, `pipelines`, `plans`/`hotspots`, and
   `src/parser/record-types.ts`, and reconciling stale docs.

## Grounded Evidence (2026-12-15, HEAD `cbdcef33`)

Observed on a macOS arm64 host running `agy` 1.5.31 and `Antigravity.app`
2.36.0 against the installed store via read-only `verify probe` runs and
source inspection:

- **`verify probe subagent-links`:** Antigravity call-level link coverage is
  **3.23%** (1/31 subagents linked; 5/35 `invoke_subagent` calls named) versus
  **99.07%** for Claude and **97.96%** for Codex. Root cause: in compacted
  conversations, `agy` strips `planner_response` field 7 (`toolCalls`) from
  older SQLite steps while retaining `metadata.toolCall` (`id`, `name`,
  `argumentsJson`) on `GENERIC` result steps and `tool_calls` in
  `transcript_full.jsonl`. `takeMatchingPendingCall`
  (`src/parser/antigravity-transcript.ts`) sees `sqliteStepCall.id`, looks for
  an exact `nativeId` match against synthetic-ID pending calls, and returns
  `undefined` without falling back to name/argument matching.
- **`verify probe quota-forecast`:** Over 5 days, alternating
  `antigravity-cli-usage` (`account: null`, `plan_type: null`, formatted label)
  and `antigravity-statusline` (account + plan + raw bucket ID) produced 80
  `context_changed` segment breaks and left 509/557 `gemini-5h` and 82/125
  `gemini-weekly` segments blocked on `unknown_account`. Running
  `agy usage --json` directly confirmed `command.data` exposes only
  `description` and `groups` (no account or plan fields).
- **`verify probe ingestion`:** Discovered 124 CLI conversation DBs (122
  parsed, 2 skipped, 0 errors, 0 missing browser projections). Antigravity has
  no `record_types` unknown-type tally in `src/parser/record-types.ts`.
- **`Antigravity.app` 2.36.0 (`~/.gemini/antigravity/`):** Writes the same
  7-table SQLite conversation DB schema (`step_format = 0`),
  `conversation_summaries.db`, and
  `brain/<id>/.system_generated/logs/transcript_full.jsonl` as `agy` CLI,
  alongside legacy opaque `.pb` blobs from May 2026. `Antigravity IDE.app`
  remains on 2.1.1 with May 2026 `.pb` blobs.
- **Code audit findings:** Confirmed across `src/parser/`, `src/import/`,
  `src/harnesses/`, `src/watcher/`, `src/live/`, `src/provider-quotas/`,
  `src/pricing/`, `src/db/`, `src/trace-quality/`, `src/warehouse/`,
  `src/skills/`, `src/cli/`, `scripts/verify/`, and `frontend/src/`.

## Scope, Constraints & Recovery Strategy

- **Public repository:** Keep all tracked docs, tests, fixtures, and PR
  descriptions free of private identifiers, session IDs, personal paths, or
  raw telemetry.
- **Worktree isolation:** Never build, switch branches, or run
  `pnpm test:verify` in the checkout that runs the login service; use a
  separate git worktree outside the login service's checkout.
- **Verification gate per PR:** Every code PR passes the local gate:
  `python3 scripts/check_comments.py && pnpm lint && pnpm frontend:check && pnpm frontend:test && pnpm build && pnpm test && pnpm test:parity:ts && pnpm test:v2:contract:ts`.
  PRs touching UI, build output, or verification CLI also run
  `pnpm test:browser-runtime`, relevant Playwright Chromium specs,
  `pnpm verify:skill-context-built`, and `pnpm test:verify` (serially in a
  worktree).
- **Telemetry measurement:** PRs changing ingestion, normalization, retention,
  projection, or analytics compare baseline and candidate on a representative
  disposable fixture or snapshot copy and record deltas and limits in the PR.
- **Parser versioning, backfill & rollback strategy:**
  - `antigravityHarnessAdapter.watcherParserVersion` (currently `2`,
    `src/harnesses/antigravity.ts`) is **not** bumped in Wave 1.1 so Wave 1
    stays strictly non-overlapping and low-risk; Task 1.1 fixes apply
    immediately to newly synced/forced conversations (`amon sync sessions
    --source antigravity --force`). A single coordinated
    `watcherParserVersion` bump (`2 -> 3`) lands once parser output changes in
    Wave 1.1 and Wave 3.3 (if D3 changes stored previews) settle, triggering
    `ensureParserUpgradeRollback` (`data/backups/rollback.db`) automatically
    on first startup, with rollback verification and cleanup per
    `docs/system/OPERATIONS.md#manual-backup-retention`.
  - `antigravityHarnessAdapter.importParserVersion` (currently `1`) bumps
    (`1 -> 2`) only in Wave 4.2 when `events.duration_ms` (and step metadata)
    changes imported rows, so historical Antigravity events backfill once via
    standard `import_state` upgrade handling.
  - `SESSION_TRACE_SUMMARY_VERSION` (`src/trace-quality/summary.ts`) bumps
    in Wave 4.2 when `projection_confidence` and `error_count` semantics
    change, triggering rebuild of `session_trace_summary` (which is derived
    and rebuildable).
  - `model-use-rollup.ts` `DEFINITION` bumps in Wave 2.2 when `USES` changes
    so persisted `model_use_quarter_hours` rows invalidate and rebuild cleanly.
- **Merge authority:** PRs that bump a parser version, alter migrations/schema,
  change CLI/API contracts, or modify scheduled/service behavior wait for
  maintainer approval even after CI and Codex review pass.

## Cross-Wave Dependencies

- Wave 1 tasks (`1.1`–`1.4`) own disjoint file sets and can ship in parallel;
  end-to-end activation of `files_edited` for Antigravity requires both Task
  1.3 (`file_path` in `src/import/antigravity.ts`) and Task 1.4 (`v2-queries.ts`
  SQL); end-to-end activation of Monitor live `traceCoverage` requires both
  Task 1.2 (UI props) and Task 1.4 (`getLiveSession()`).
- Wave 3 (`3.1`, `3.2`) depends on Task `1.3`'s sync/import contract.
- Wave 4 (`4.2` live status consumer) consumes the `conversation_summaries`
  run-state fields added in Task `1.4`; Task `4.3` (`repair-projects`,
  `doctor`) depends on Task `4.1`'s multi-root discovery helper. Task `4.4`
  (start-up context evidence) follows Task `4.2`, which owns the same
  `fieldmap.ts` / `proto.ts` / `antigravity-transcript.ts` files.
- Wave 5 (`5.2` `ingestion` probe) depends on Tasks `3.1` (hash contract) and
  `4.1` (multi-root discovery).

## Maintainer Decisions (Resolved)

All five gated decisions (D1–D5) were resolved as **Option A** and implemented:

1. **D1 — Dual quota-collector continuity (Wave 2, Task 2.1 — Resolved: Option A, shipped in #430):**
   `agy usage --json` omits account and plan identity while statusline
   supplies both. Standardized canonical bucket labels across both collectors
   and carried recent statusline account/plan identity across bounded intervals
   in `recordQuotaObservation` without fabricating identity when no statusline
   exists.
2. **D2 — Undated generation timestamp handling (Wave 2, Task 2.2 — Resolved: Option A, shipped in #431):**
   Excluded imported events with `client_timestamp IS NULL` from date-bounded
   usage queries, outcome attribution, and `model-use-rollup.ts` while
   preserving covering expression indexes and routing undated spend into the
   explicit undated bucket.
3. **D3 — `transcript_full.jsonl` tool-output cap (Wave 3, Task 3.3 — Resolved: Option A, shipped in #444):**
   Adopted the bounded 8,192-character head+tail preview cap across both
   Antigravity and Codex (after extracting exit codes, subagent IDs, and skill
   reads from full output) so trailing exit codes, commit SHAs, and PR URLs
   survive while keeping `src/live/item-resolver-v1.ts` frozen.
4. **D4 — `Antigravity.app` multi-root discovery default (Wave 4, Task 4.1 — Resolved: Option A, shipped in #439):**
   Enabled default multi-root SQLite discovery across
   `~/.gemini/antigravity-cli/` and `~/.gemini/antigravity/` (ignoring legacy
   `.pb` blobs, deduplicating by conversation ID, and preserving single-root
   override isolation via `AGENTMONITOR_ANTIGRAVITY_DIR` / `--antigravity-dir`).
5. **D5 — Warehouse Postgres schema upgrade (Wave 5, Task 5.3 — Resolved: Option A, shipped in #435):**
   Upgraded `runs.{input,output,cache_read,cache_write}_tokens` and
   `latency_ms` to `bigint` with nullable `latency_ms` and `latency_coverage`
   in the optional Postgres sink alongside benchmark exclusion and normalized
   `agent_type`.

---

## Execution Waves

### Wave 1 — High-ROI Correctness Fixes (Disjoint File Ownership, Parallelizable)

#### Task 1.1: Compacted-step tool pairing, error/step classification, and SQLite fallback fixes
- **Branch:** `fix/antigravity-compacted-pairing-and-classification`
- **Files:**
  - `src/parser/antigravity-transcript.ts`
  - `src/parser/antigravity-sessions.ts`
  - `src/parser/session-title.ts`
  - `src/live/antigravity-adapter.ts`
  - `src/skills/invocation-detection.ts`
  - Unit tests under `tests/` (verifying read-only compatibility with frozen
    `src/live/item-resolver-v1.ts`)
- **Changes:**
  - **Compacted-step pairing:** In `takeMatchingPendingCall`, when
    `explicitCallId` (from `sqliteStepCall?.id`) is absent from `pending`
    because `planner_response` stripped field 7 (`toolCalls`), fall back to
    matching against synthetic-ID pending calls (`!call.nativeId`) by
    `sqliteStepCall.name` + normalized `argumentsJson` (exact args match, then
    unique name match, then single pending call for `GENERIC`). Keep the
    matched call's `id` on `tool_result.tool_use_id` so `tool_use` and
    `tool_result` always join. Retain native-ID pending calls across
    `PLANNER_RESPONSE` in a bounded exact-ID map so late async receipts with
    native IDs still pair.
  - **`ERROR_MESSAGE` projection (consumer-safe):** Keep the `messages` block
    as `{ type: 'text', text }` (so `MessageBlock.svelte` and
    `normalizeClaudeBlock` never silently drop it), distinguish `ERROR_MESSAGE`
    from `SYSTEM_MESSAGE` so `antigravity-adapter.ts` projects it as
    `kind: 'status_change'` (`status: 'error'`) instead of
    `kind: 'instructions'` (preventing prompt-capture redaction from hiding
    runtime errors), and keep frozen `src/live/item-resolver-v1.ts` untouched
    (verified by test so `status_change` remains inline without reference
    mismatches). (Follow-up UI enhancement: let `live-stream-rows.ts`
    `rowBody` render `findText(payload)` for `status_change` rows when text is
    present.)
  - **Non-tool JSONL step types:** Dispatch `PLAN_INPUT`, `ASK_QUESTION`,
    `NOTIFY_USER`, `DIRECTORY_RULES`, `TASK_BOUNDARY`, and
    `SUGGESTED_RESPONSES` explicitly so they do not fall through to
    `tool_result`.
  - **Shell exit-code helper:** Add a dedicated `isAntigravityShellExitTool()`
    helper in `src/skills/invocation-detection.ts` covering `run_command`,
    `shell_exec`, `command_status`, and `send_command_input` for exit-code
    error checking without widening `ANTIGRAVITY_SHELL_TOOLS` in skill-read
    detection.
  - **SQLite-only fallback & titles (`src/parser/antigravity-sessions.ts`):**
    Emit `tool_use` / `toolCalls` for `file_change` and `git_commit`, honor
    `step.toolCall` on typed steps, emit `tool_result` outcomes from
    `steps.status` (`DONE`/`ERROR`), prevent trailing SQLite `generic` result
    steps from duplicating `tool_use`, use `summary.agentName` as fallback
    title when `summary.title` is empty (preserving UUID `subagent_session_id`
    matching in `syncSubagentLinks`), and strip Antigravity XML harness tags
    (`src/parser/session-title.ts`) from fallback titles.
  - **Foreign stream guard:** Add `hasForeignProjectedStream` in
    `src/live/antigravity-adapter.ts` matching Claude and Codex.
  - **Parser version:** Keep `watcherParserVersion` at `2` in this PR (defer
    bump to coordinated parser-upgrade PR after Wave 3.3 settles).
- **Proof:** Red/green unit tests covering compacted planner steps (stripped
  field 7 + populated `stepToolCall`) with parallel `invoke_subagent` calls,
  `ERROR_MESSAGE` with `capturePrompts: false` through both adapter and
  `item-resolver-v1`, non-tool JSONL types, `command_status` non-zero exit,
  and SQLite-only `file_change`/result steps; full local gate + disposable
  replay comparing Antigravity `subagent-links` coverage before/after.

#### Task 1.2: Live Stream PascalCase tool arguments, UI parity polish, and `pack-smoke` pricing guard *(shipped in PR #418)*
- **Branch:** `fix/antigravity-live-stream-and-ui-parity`
- **Files:**
  - `frontend/src/lib/live-stream-rows.ts` & `live-stream-rows.test.ts`
  - `frontend/src/lib/components/sessions/SessionsPage.svelte`
  - `frontend/src/lib/session-capabilities.ts` & `tests/session-capabilities.test.ts`
  - `frontend/src/lib/components/live/ItemStream.svelte`
  - `frontend/src/lib/components/live/InspectorPanel.svelte`
  - `scripts/test/pack-smoke.mjs`
- **Changes:**
  - Match `toolArgument()` keys case-insensitively and include Antigravity's
    PascalCase keys (`CommandLine`, `Path`, `TargetFile`, `AbsolutePath`,
    `DirectoryPath`, `SearchPath`, `Query`, `Pattern`, `Url`, `Description`,
    `Prompt`, `Task`, `Recipient`, `Role`).
  - Format `SessionsPage.svelte` agent filter options via `agentName()` (keeping
    raw values for filtering) and update the empty-state copy to cover Claude
    Code, Codex, and Antigravity.
  - Label `'antigravity-sqlite'` as `'Antigravity SQLite'` in
    `session-capabilities.ts`.
  - Pass `traceCoverage={session.trace_coverage ?? null}` into
    `<SessionCoverage>` in `frontend/src/lib/components/live/ItemStream.svelte`
    and `InspectorPanel.svelte` (backed end-to-end by Task 1.4 attaching
    `trace_coverage` in `getLiveSession()`).
  - Assert `dist/pricing/data/gemini.json` and `openrouter.json` in
    `scripts/test/pack-smoke.mjs` and drop the nonexistent
    `AGENTMONITOR_CODEX_QUOTA_POLL_ENABLED` env var.
- **Proof:** Red/green vitest (`live-stream-rows.test.ts`) +
  `tests/session-capabilities.test.ts`, full local gate, `pnpm test:pack`, and
  Playwright Chromium specs (`e2e/antigravity-live.spec.ts`,
  `e2e/filter-bar.spec.ts`, `e2e/monitor-stream.spec.ts`).

#### Task 1.3: Import DB-handle integrity, repair `source_ref`, `sync sessions` / `--no-import` contract, config, and Insights scan fix
- **Branch:** `fix/antigravity-import-integrity-and-sync-contract`
- **Files:**
  - `src/import/antigravity.ts`
  - `src/import/antigravity-usage-repair.ts`
  - `src/harnesses/antigravity.ts`
  - `src/watcher/index.ts`
  - `src/watcher/service.ts`
  - `src/cli/commands/maintenance.ts`
  - `src/config.ts`
  - `src/insights/service.ts`
  - `scripts/verify/probe.integration.test.ts`
  - `tests/rollback-copy-guards.test.ts` and Antigravity sync/reconcile unit
    tests under `tests/`
- **Changes:**
  - Pass `{ gitBranch, db }` to `insertEvent` in `ingestAntigravitySnapshot`
    (`src/import/antigravity.ts`) and emit `file_path` in `events.metadata` for
    Antigravity file-edit steps (`write_to_file`, `edit_file`, `write_file`,
    `replace_file_content`, `multi_replace_file_content`, `file_change`,
    `code_action`) when `step.toolCall?.argumentsJson` carries a path key, so
    Task 1.4's `files_edited` query counts real Antigravity edits.
  - Write `source_ref` and pass `antigravityHarnessAdapter.importParserVersion`
    in `src/import/antigravity-usage-repair.ts`, and verify non-LLM
    `storedOther` rows do not prevent `importerWouldChangeNothing` from
    advancing `import_state`.
  - Gate `ingestAntigravitySnapshot` in `syncAntigravitySessionFileDetailed` on
    `options.importParserVersion !== undefined`, AND explicitly pass
    `importParserVersion: adapter.importParserVersion` from
    `src/watcher/service.ts` whenever `adapter.watcherImportsEvents` is true
    and auto-import is enabled (so live Antigravity event imports stay active
    even while `ImportScheduler` handles only `['claude', 'codex']` until Wave
    3.2). Update `importUpgradeActive` (`service.ts:260`) and
    `maintenance.ts:306` so `--no-import` and browse-only `amon sync sessions`
    neither import events nor take spurious import rollback copies.
  - Broadcast SSE events when `watcherUpToDate && !importUpToDate` ingests new
    events (`src/watcher/service.ts`), include `importVersionMismatch` in
    `parserUpgrade`, avoid writing `import_state` for skipped empty sessions,
    and forward `options.onOutcome` in `syncAllAntigravityFiles*`.
  - Derive Antigravity builtin skills from `resolveAntigravityDir(env, cwd)` in
    `src/config.ts` `parseSkillCatalogDirs()` and expose `antigravityDir` on
    `createConfig()`.
  - Inline perf fix: pass already-fetched `usageRows` into the 6 `getUsage*`
    calls in `src/insights/service.ts`.
- **Proof:** Red/green unit tests with an isolated non-singleton `db` handle,
  repair-then-import convergence test, live watcher auto-import ON (imports
  events) vs `--no-import` & `amon sync sessions` (browse-only), SSE broadcast
  on `watcherUpToDate && !importUpToDate`, `config` env-override test, and
  `insights` equivalence test; explicitly update
  `scripts/verify/probe.integration.test.ts` (seeding `import_state` via
  `amon import --source antigravity` alongside `sync sessions`),
  `tests/rollback-copy-guards.test.ts` (asserting the new browse-only /
  `--no-import` rollback contract plus rollback coverage when auto-import is
  enabled), and any Antigravity unit tests asserting combined sync writes;
  run the full local gate **plus** `pnpm test:verify` serially in the worktree.

#### Task 1.4: Background `run_command` Git attribution, live status/`cwd`/`trace_coverage`, and Analytics/Skills SQL parity
- **Branch:** `fix/antigravity-git-background-and-analytics-parity`
- **Files:**
  - `src/db/v2-queries.ts`
  - `src/api/provider-quotas.ts`
  - `src/live/projector.ts`
  - `src/import/antigravity/summary.ts`
  - `src/skills/session-skill-context.ts`
  - `src/skills/invocation-ledger.ts`
  - Unit tests under `tests/`
- **Changes:**
  - Add Antigravity async poll stitching to `gitToolCalls`
    (`src/db/v2-queries.ts`), linking backgrounded `run_command` commits/PRs to
    subsequent `command_status`, `manage_task`, or `<SYSTEM_MESSAGE>` task
    completions while preserving strict non-error / non-empty proof rules.
  - Attach `trace_coverage: lookupSessionTraceCoverage(id)` in
    `getLiveSession()` (`src/db/v2-queries.ts:687-691`) so Task 1.2's Monitor
    `<SessionCoverage>` popovers display live coverage provenance.
  - Persist `cwd` from Antigravity statusline payloads
    (`src/api/provider-quotas.ts` → `src/live/projector.ts`); in
    `upsertProjectedSessionSnapshot` (`src/live/projector.ts:249-250`), protect
    **both** `last_item_at` (`MAX`) and `live_status` (preserving existing
    `live_status` only when `browsing_sessions.last_item_at >
    excluded.last_item_at` or `excluded.last_item_at IS NULL`) so a lagging
    DB/transcript sync never downgrades a fresher statusline `'live'` session
    without permanently pinning it once newer activity arrives.
  - Select optional `status`, `notFullyIdle`, and `killed` columns from
    `conversation_summaries` in `src/import/antigravity/summary.ts` (consumed
    by Wave 4.2 live-status projection).
  - Close parallel SQL switches: add Antigravity edit tools to **both**
    `listMonitorSessions` (`:1657-1662`) and `getMonitorSessionWithEvents`
    (`:1954-1970`) `files_edited`; add `GEMINI.md` to
    `getAnalyticsChangeMarkers`; add `'antigravity-transcript'` to
    `analyticsFidelityExpr`/`analyticsCapabilityExpr` and
    `projectionCapabilityFallback` (`src/live/projector.ts:150`); exclude
    synthetic `antigravity-sqlite` summary rows from `transcriptSessionKeys`.
  - Surface Antigravity `diagnostics` in `src/skills/session-skill-context.ts`
    and match `metadata.toolUseId` in `src/skills/invocation-ledger.ts`.
- **Proof:** Red/green fixture tests for backgrounded `git commit`/`gh pr
  create`, `getLiveSession().trace_coverage`, statusline `cwd` + monotonic
  `last_item_at` + timestamp-guarded `live_status`, synthetic SQLite exclusion
  from `transcript_available`, `GEMINI.md` change marker, both
  `listMonitorSessions` and `getMonitorSessionWithEvents` `files_edited`, and
  Antigravity `diagnostics` + `toolUseId`; full local gate.

---

### Wave 2 — Quota Continuity, Pricing Refresh, and Timestamp Isolation (Unblocks Slice 7)

#### Task 2.1: Antigravity quota collector hardening & continuity **[Decision-Gated: D1]**
- **Files:** `src/provider-quotas/antigravity.ts`, `src/api/provider-quotas.ts`,
  `src/provider-quotas/service.ts` (if Option B),
  `src/provider-quotas/raw-payload.ts`, `src/db/queries.ts`,
  `src/db/quota-history.ts`
- **Changes:**
  - Implement chosen D1 strategy to stop `context_changed` segment thrashing
    and harmonize bucket labels across `antigravity-cli-usage` and
    `antigravity-statusline`.
  - Exclude `bucket.disabled === true` from the `stale` check in
    `getProviderQuotas` (`src/db/queries.ts`).
  - Skip individual malformed buckets in `parseBuckets` instead of failing the
    entire snapshot, avoid cross-collector error `updated_at` clobbering, and
    expand `sanitizeAntigravity` in `raw-payload.ts` beyond the 4 hardcoded
    bucket keys.
- **Proof:** Unit tests + `verify probe quota-forecast` on a disposable
  snapshot copy confirming reduced `context_changed` breaks and non-stale
  snapshots with disabled pools.

#### Task 2.2: Undated generation timestamp isolation **[Decision-Gated: D2]**
- **Files:** `src/db/v2-queries.ts`, `src/db/usage-reconciliation.ts`,
  `src/db/model-use-rollup.ts`, `src/db/schema.ts` (only if index update needed)
- **Changes:** Measure undated `antigravity` imported rows on a snapshot copy;
  under D2, preserve the indexed `datetime(COALESCE(client_timestamp,
  created_at))` expression so `idx_events_usage_covering`,
  `idx_events_usage_matching_covering`, `idx_events_import_usage_session_ts`,
  and `idx_events_session_window` stay matched, and add an explicit predicate
  `NOT (e.source = 'import' AND e.client_timestamp IS NULL)` on date-bounded
  usage queries, outcome attribution, and `model-use-rollup.ts` (`USES` +
  `counts()` trigger predicate + `DEFINITION` version bump).
- **Proof:** Red/green fixture test verifying undated generations stay out of
  import-day / quota windows and land in `undatedUsd`, plus `EXPLAIN QUERY
  PLAN` / `verify probe plans` confirming no covering-index regression.

#### Task 2.3: Pricing registry refresh, 3P/case-insensitive classification, and model-aware context windows
- **Files:** `src/pricing/data/gemini.json`, `src/pricing/index.ts`,
  `src/pricing/model-classification.ts`, `src/pricing/context-windows.ts`
- **Changes:**
  - Refresh `gemini.json` (`2026-12-15`) for current Gemini 4 models/aliases
    (`orchestrator`, `flash`, `pro`, `-xhigh` on `carbon`/`argon`, and
    long-context `tiers` for `gemini-4-hydrogen-tiered-*` after verifying
    published pricing).
  - Normalize `models/` prefixes and Antigravity display/effort wrappers for
    3P Claude/GPT models in `normalizeModelId`; make `inferProvider`/`inferFamily`
    case-insensitive.
  - Honor `input.model` in `resolveContextWindow` when no reported context
    window is available so 3P models inside Antigravity do not inherit 1M.
- **Proof:** Unit tests for each alias/tier/3P wrapper/context window +
  `node scripts/check-pricing-dist.mjs` + full local gate.

---

### Wave 3 — Watcher Performance & Storage Hygiene (Depends on Task 1.3)

#### Task 3.1: Composite stat-stamp fast-skip, `.db-shm` filtering, batched summary lookup, and summary watching
- **Files:** `src/import/antigravity/snapshot.ts`,
  `src/import/antigravity/summary.ts`, `src/harnesses/antigravity.ts`,
  `src/watcher/index.ts`, `src/import/antigravity.ts`,
  `src/import/antigravity-usage-repair.ts`,
  `scripts/verify/probe-worker.ts`, `src/db/schema.ts` (if new stamp column)
- **Changes:**
  - Persist a composite stat stamp (`.db` + `.db-wal` +
    `conversation_summaries.db`/`-wal` + preferred transcript `mtimeNs:size`,
    stored either in an explicit stamp column via schema migration or
    in-memory per-process cache with hash confirmation on cold start) to skip
    byte reads on steady-state passes.
  - Define explicit `importHash` (DB + WAL + summary row) vs `watcherHash`
    (DB + WAL + summary row + preferred transcript only, omitting redundant
    `transcript.jsonl` when `transcript_full.jsonl` exists) and align
    `watched_files.file_hash`, `import_state.file_hash`,
    `src/import/antigravity-usage-repair.ts` (`importHash`), and
    `scripts/verify/probe-worker.ts` so hashes never diverge or trigger
    infinite re-import loops; reuse already-read summary/transcript bytes
    instead of reading twice.
  - Ignore `.db-shm` in `resolveAntigravityDbPath` to stop self-triggered
    re-hash loops; watch `conversation_summaries.db` (and `-wal`); batch-load
    summaries in one SQLite open during sweeps.
- **Proof:** Steady-state benchmark comparing SQLite opens, bytes read, and
  wall time across a 100+ DB sweep before/after; unit tests for WAL-only
  updates, summary-only updates, `.db-shm`-only touches, repair-to-import/probe
  hash parity (`antigravity-usage-repair` writes `importHash`), and
  `verify probe ingestion` reporting `changed_since_import = 0` after
  steady-state sync.

#### Task 3.2: Eliminate main-thread `Atomics.wait` stalls & throttle active Antigravity syncs
- **Files:** `src/import/antigravity/sqlite.ts`, `src/harnesses/antigravity.ts`,
  `src/watcher/import-scheduler.ts`, `src/watcher/service.ts`,
  `src/watcher/index.ts`, `src/import/antigravity/snapshot.ts`
- **Changes:**
  - Choose the non-invasive fast-fail design on the synchronous live
    `syncFile` / `withFileSync` call chain: run zero-sleep fast-fail
    (`retryDelaysMs: []`, minimal `busyTimeoutMs`) inside live watcher calls
    and re-queue retryable `SQLITE_BUSY` errors onto an async timer with
    exponential backoff (retaining bounded retries only for standalone CLI
    commands, never `Atomics.wait` on the live server event loop).
  - Add Antigravity to `ImportScheduler` (or equivalent per-file throttle +
    exponential backoff + partial-JSONL deferral) so active 1s-step sessions
    do not re-parse the full DB/transcript every second.
- **Proof:** Fake-clock throttle/backoff and `SQLITE_BUSY` requeue tests +
  `monitorEventLoopDelay` measurement under simulated WAL contention and
  active appends.

#### Task 3.3: Bound `transcript_full.jsonl` tool outputs **[Decision-Gated: D3]**
- **Files:** `src/parser/antigravity-transcript.ts`, `src/parser/claude-code.ts`,
  `src/live/antigravity-adapter.ts`, `src/live/normalize.ts`,
  `src/live/item-resolver-v2.ts` (new, if changing recorded `tool_result`
  payload shape; `src/live/item-resolver-v1.ts` stays **frozen/unmodified**),
  `src/db/item-references.ts`, `src/harnesses/antigravity.ts` (coordinated
  `watcherParserVersion` `2 -> 3` bump once D3 + Wave 1.1 settle)
- **Changes:** Run exit-code, subagent-ID, and skill-read extraction on full
  `resultText` **before** truncation; apply the D3 cap using head+tail
  retention so trailing `Command exited with code N`, commit SHAs, and PR URLs
  survive in stored previews; keep frozen `src/live/item-resolver-v1.ts`
  untouched — either keep recorded `tool_result` payloads on the v1
  `{ content, is_error }` shape (storing `output_bytes`/`full_output_uri`
  only on `ContentBlock` / `messages`) or introduce `item-resolver-v2.ts`
  (`RESOLVER_V2 = 2`) with `ref_resolver` 1/2 dispatch in
  `src/db/item-references.ts` and `full_output_uri` in `INLINE_PAYLOAD_KEYS`
  without reading spill files; enforce `captureToolArguments` gating
  consistently across normal and unrecorded tool results.
- **Proof:** Red/green fixture tests with >10 KB shell output whose exit code
  and commit SHA appear at the tail, plus privacy-redaction, existing v1
  reference-row preservation, and resolver round-trip tests.

---

### Wave 4 — Desktop App Discovery (Slice 6), Latency, Subagents/Inter-Agent, and CLI Ergonomics

#### Task 4.1: `Antigravity.app` 2.36+ multi-root SQLite discovery **[Decision-Gated: D4]**
- **Files:** `src/history-roots.ts`, `src/import/antigravity.ts`,
  `src/harnesses/types.ts`, `src/harnesses/antigravity.ts`,
  `src/watcher/service.ts`, `src/monitor/session-tool-timing.ts`,
  `src/cli/doctor.ts`
- **Changes:**
  - Support multi-root discovery (`~/.gemini/antigravity-cli/` and
    `~/.gemini/antigravity/`) **only** when no explicit `antigravityDir`
    override is supplied (preserving strict test isolation when tests pass a
    temp directory override).
  - Ignore legacy `.pb` blobs; resolve each DB's sibling
    `conversation_summaries.db` and `brain/` from its own root; define
    deterministic dedup precedence by conversation ID (preferring the DB with
    the newer `(wal_or_db_mtime, step_count)`, tie-breaking CLI over desktop)
    and handle `watched_files`/`import_state` recovery cleanly if the winning
    path switches; update `session-tool-timing.ts` to search all resolved roots.
- **Proof:** Multi-root fixture test with CLI DB, desktop DB, duplicate ID,
  legacy `.pb` file, and explicit single-root override isolation check.

#### Task 4.2: Native LLM latency, `swarm` / inter-agent messages, live run-state, and trace-quality / tool-timing parity
- **Files:** `src/import/antigravity/{fieldmap,proto}.ts`,
  `src/import/antigravity.ts`, `src/harnesses/antigravity.ts` (`importParserVersion`
  `1 -> 2`), `src/parser/subagent-spawn-tools.ts`,
  `src/parser/antigravity-transcript.ts`, `src/parser/antigravity-sessions.ts`,
  `src/live/antigravity-adapter.ts`,
  `src/trace-quality/{constants,summary,projection}.ts`,
  `src/monitor/{tool-timing,session-tool-timing}.ts`
- **Changes:**
  - Decode `ChatModelMetadata` fields 11 (`time_to_first_token`) and 12
    (`streaming_duration`) into `events.duration_ms` (validating protobuf
    duration units on real DBs first) and wire `duration_ms` through
    `antigravityRowMatches` and `updateFullRow` (`src/import/antigravity.ts`)
    with `importParserVersion` bump (`1 -> 2`).
  - Consume `summary.{status, notFullyIdle, killed}` (from Task 1.4) in
    `antigravity-adapter.ts` for accurate running/idle/killed live status.
  - Add `swarm` to `SUBAGENT_SPAWN_TOOLS`; project outbound `send_message` and
    inbound `<SYSTEM_MESSAGE>` `[Message] sender=...` as
    `inter_agent_message` (with prompt-capture redaction).
  - In `src/trace-quality/summary.ts` (both `deriveSessionTraceSummary` and
    incremental `updateSessionTraceSummaryOnEvent`) and
    `src/trace-quality/projection.ts`, upgrade `projection_confidence` when
    `browsing_sessions.fidelity === 'full'` (removing the Grade C `0.72` cap),
    reconcile `session_items` shell errors into `error_count`, and bump
    `SESSION_TRACE_SUMMARY_VERSION` so summaries rebuild cleanly.
  - In `src/monitor/tool-timing.ts`, skip `gen_metadata` decoding, align call
    ID validation with `antigravity-transcript.ts`, and add SQLite-only step
    timestamp fallback.
- **Proof:** Unit tests per surface + baseline-vs-candidate trace-quality
  score and latency delta measurement on a disposable snapshot copy.

#### Task 4.3: CLI setup & maintenance parity (`repair-projects`, `doctor`, statusline bridge) (Depends on Task 4.1)
- **Files:** `src/import/project-repair.ts`, `src/cli/commands/maintenance.ts`,
  `src/cli/doctor.ts`, `src/cli/commands/hooks.ts`, `src/cli/hook-install.ts`,
  `hooks/antigravity/`
- **Changes:**
  - Add `--antigravity-dir` and Antigravity `conversation_summaries.db`
    scanning to `amon sessions repair-projects`.
  - Upgrade `amon doctor` to check `conversations/` under each resolved
    Antigravity root and report `agy` CLI availability / `>= 1.5.22`
    quota-polling readiness.
  - Ship `hooks/antigravity/statusline_bridge.sh` +
    `amon hooks install antigravity-statusline` (`--dry-run`, `--force`,
    `--uninstall`) matching Claude's bridge workflow.
- **Proof:** CLI unit tests in `tests/` + `amon doctor` / `repair-projects` /
  `hooks install --dry-run` checks.

#### Task 4.4: Start-up context evidence (rules, skill catalog, memory) (Depends on Task 4.2; added 2026-12-16)
- **Why:** The session context view shows which instructions and skill catalog
  a Claude Code or Codex session received. For Antigravity it has no start-up
  evidence: `expected` is `null` in `src/skills/session-skill-context.ts`, and
  nothing records which rule files, skill catalog, or memory the harness loaded
  before the first request. That first request is not small (about 13k–14k
  prompt tokens at the median across 25 top-level `agy` CLI sessions in the 30
  days to 2026-12-15), so the gap blocks any per-agent comparison of how much
  of a session's context is the user's own instructions. Whether the native
  store holds this evidence is **unverified**, not known to be absent.
- **Files:** `src/import/antigravity/{fieldmap,proto}.ts`,
  `src/parser/antigravity-transcript.ts`, `src/skills/session-skill-context.ts`,
  `docs/specs/baselines/antigravity-proto-fieldmap.md`,
  `docs/system/FEATURES.md`
- **Changes:**
  - **Investigate first, read-only, on a snapshot copy.** Check the candidate
    native sources and record what each holds in the field-map baseline: the
    `directory_rules` (156), `ephemeral_message` (103) and
    `conversation_history` (111) step kinds, the `ChatStartMetadata` fields
    other than `created_at` (4) and `context_window_metadata` (10), and
    whether `SYSTEM_MESSAGE` transcript steps before the first `USER_INPUT`
    carry loaded rules. Record kinds, counts, paths and byte sizes only.
  - **If a source identifies what was loaded:** project it into the existing
    session context view (`instructions`, `catalog`) as content-free evidence
    (source path or kind, byte size, first occurrence) with observed versus
    unavailable provenance, matching the Claude and Codex shapes. Store no
    rule or prompt text beyond what the transcript projection already keeps.
  - **If none does:** return an explicit unavailable reason for Antigravity
    start-up context instead of an empty result, and say so in
    `docs/system/FEATURES.md`. Missing evidence must never read as "no
    instructions loaded".
- **Proof:** Fixture tests for each decoded source and for the unavailable
  path; a v2 contract assertion for the session context response; and a
  before/after count, on a snapshot copy, of Antigravity sessions with
  start-up evidence.

---

### Wave 5 — Built-App Verification, Warehouse Hardening, and Documentation Reconciliation

#### Task 5.1: V2 contract suite & built-browser `verify run` scenario for Antigravity
- **Files:** `tests/parity/v2/antigravity-contract.test.ts`,
  `scripts/test/seed-v2-antigravity-fixture.mjs`, `package.json`,
  `scripts/verify/{contracts,run,host}.ts`
- **Changes:** Add an Antigravity v2 HTTP contract suite (run by
  `pnpm test:v2:contract:ts`) and a compiled-`dist/` `verify run` browser
  scenario covering live WAL updates across list, detail, search, Live, and
  Usage (closing the Contract requirement from the 2026-11-25 spec).
- **Proof:** `pnpm test:v2:contract:ts`, `pnpm --silent verify run <scenario>
  --json`, and `pnpm test:verify` in a worktree.

#### Task 5.2: Probe parity (`record-types`, `pipelines`, `resync`, `plans`, `hotspots`) (Depends on Tasks 3.1 & 4.1)
- **Files:** `src/parser/record-types.ts`,
  `scripts/verify/{probe-worker,pipeline-differential,probe}.ts`
- **Changes:** Add `ANTIGRAVITY_RECORD_TYPES` (SQLite step kinds + JSONL entry
  types/fields such as `exit_code` and `media`) to `ingestion` probe; add
  Antigravity to `pipelines`, `resync`, `plans`, and `hotspots`.
- **Proof:** `pnpm test:verify` + running `verify probe ingestion --json` and
  confirming non-empty Antigravity `record_types` counts.

#### Task 5.3: Warehouse export hardening **[Decision-Gated: D5 for Postgres DDL]**
- **Files:** `src/warehouse/{types,source,runs-export,postgres-sink}.ts`,
  `src/trace-quality/summary.ts`
- **Changes:** Exclude `source = 'benchmark'` sessions in
  `listWarehouseSessionTraceSummaries` (matching `on-demand.ts`); normalize
  `agent_type` consistently in `session_trace_summary`; under D5, update
  `WarehouseRunRow` (`src/warehouse/types.ts`), `RUN_COLUMNS`
  (`src/warehouse/postgres-sink.ts`), and column/validation lists in
  `src/warehouse/runs-export.ts` (`assertNumber('latency_ms', ...)`) to
  migrate Postgres token/latency columns to `bigint` with nullable
  `latency_ms` + `latency_coverage` (documenting idempotent `ALTER TABLE` DDL
  and backfill).
- **Proof:** Warehouse unit tests covering benchmark exclusion, consistent
  `agent_type`, and >2^31 token counts.

#### Task 5.4: Documentation reconciliation
- **Files:** `AGENTS.md`, `docs/system/{FEATURES,OPERATIONS}.md`,
  `hooks/antigravity/README.md`, `src/cli/commands/maintenance.ts`,
  `docs/specs/2026-11-25-antigravity-parity-investigation.md`,
  `docs/project/BACKLOG.md`
- **Changes:** Update stale two-agent copy, add `### Antigravity` under
  `OPERATIONS.md` Integration Setup, update `hooks/antigravity/README.md` to
  use `amon` commands and document live watching/statusline/quota polling, and
  record Slices 1–5 completion + v2 plan pointer in the 2026-11-25 spec and
  `BACKLOG.md`. (PRs touching `AGENTS.md` require Codex review and wait for
  maintainer merge.)
- **Proof:** Link check and doc accuracy check against shipped CLI/source.

---

## Readiness Review

- Deterministic validation (`validate_plan.py`): passed (`2026-12-15`)
- Independent review round 1 (`2026-12-15`): 11 blocking findings raised and
  folded into Tasks 1.1–5.3 and Scope/Recovery Strategy.
- Independent review round 2 (`2026-12-15`): 3 blocking findings raised
  (frozen `item-resolver-v1.ts` in Task 3.3, `antigravity-usage-repair.ts` in
  Task 3.1 hash split, and `probe.integration.test.ts` +
  `rollback-copy-guards.test.ts` in Task 1.3) and folded into the revision.
- Independent review round 3 (`2026-12-15`): `READY`, 0 blocking findings.
- Task 4.4 was added on `2026-12-16`, after these rounds, and has not had an
  independent review. Its first step is an investigation that may end in the
  unavailable path.
