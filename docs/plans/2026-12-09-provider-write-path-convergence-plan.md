---
date: 2026-12-09
author: Claude
topic: provider-write-path-convergence
stage: plan
status: draft
source: conversation
spec: docs/specs/2026-12-09-provider-write-path-convergence-spec.md
risk_profile: high
readiness: ready
---

# Provider Write-Path Convergence Plan

## Goal

Deliver the [convergence spec](../specs/2026-12-09-provider-write-path-convergence-spec.md),
in two stages:

- **Stage A.** A watcher pass brings the event import up to date from what it
  read. The import is throttled per file, staleness is checked on every pass,
  `amon import` refuses while a server owns the store, and the interval import
  stays as a fallback. Output is identical to today.
- **Stage B.** Each duplicated record interpretation becomes one shared
  function, shipped one PR at a time and proven by the pipeline differential.

The maintainer chose the staged path, A then B, on 2026-12-09.

## Scope

### In Scope

- The pipeline differential probe, built before any pipeline change.
- Claude and Codex stage A (spec SC-01 to SC-07).
- The stage B decoders (SC-08).
- Docs and rollout on both hosts, per PR.

### Out of Scope

- Antigravity's existing path.
- OTEL and hook ingestion.
- Claude child-agent usage attribution.
- An incremental import reconcile. Task 0 can make it a prerequisite for one
  provider.
- Option C (a single unified parser).

## Assumptions And Constraints

- No schema change in stage A.
- A stage B extraction that changes stored output bumps that side's parser
  version. Version checks are equality checks (`hasImportParserUpgrade`,
  `hasWatcherParserUpgrade`), so rolling back across a bump re-parses that
  side again.
- Each task ships as its own PR with the full local gate. Pipeline PRs also
  run Playwright and `pnpm verify:skill-context-built`.
- Merge waits for the maintainer on PRs that bump a parser version, change
  import scheduling, or change CLI behavior (Task 5).
- Node test discovery is `tests/*.test.ts` (`package.json` `test`). New test
  files go directly under `tests/`.

## Map Before You Cut

- **Claude import.** `processClaudeFile` (`src/harnesses/claude.ts:117`) runs:
  1. A stamp check.
  2. `hashClaudeFile`.
  3. `parseClaudeCodeFile(filePath)`, which reads the file itself
     (`src/import/claude-code.ts:82-87`).
  4. `reconcileClaudeImportFile`.

  When lines are malformed or the import is date-scoped, it takes the
  insert-only `importEvents` path instead (`src/harnesses/claude.ts:139,163-168`).
  That path writes no `import_state`, and each row commits on its own
  (`src/import/shared.ts:239-258`).
- **Codex import.** `processCodexFile` (`src/harnesses/codex.ts:131`) reads
  through `readCodexRollout`.
  - For a paginated family, it checks a lineage hash on every member
    (`:145-152`). The hash is written as `lineage-v2:<member hash>:<stamp>`
    (`src/import/codex-rollout.ts:63`).
  - Every member's history is resolved from per-file reads
    (`src/import/codex-session.ts:42-61`).
  - `appendCodexEvents` with `recordState=false` writes no state
    (`src/harnesses/codex.ts:193-202`).
- **Watcher.**
  - `syncSessionFileDetailed` (`src/watcher/index.ts:388`) and
    `syncCodexSessionFileDetailed` (`:541`) return early on three conditions:
    a matching stamp (`:402`, `:582`), a matching hash (`:409-412`,
    `:587-590`), and `message_count === 0` (`:423`, `:604`).
  - For a paginated family, Codex hashes the resolved history (`:583`) and
    writes that hash to its siblings' `watched_files` (`:651-654`).
- **Triggers.**
  - `handleFileChange` (`src/watcher/service.ts:27-53`) debounces at 500 ms
    with `debounceMap`. Its timers are cleared in `stopWatcher` (`:314-317`).
  - `autoImportAll` (`src/runtime.ts:78`) runs at startup plus 5 s and then
    every `autoImportIntervalMinutes` (`src/config.ts:272`; 0 disables).
  - `isFileBusyForImport` is true during a harness sweep or for a pending or
    syncing file (`src/watcher/sync-coordinator.ts:109-110`).
- **The CLI refusal has a precedent.** `costs repair-antigravity-usage`
  handles `RuntimeOwnershipError` (`src/cli/commands/maintenance.ts:391-414`).
  `amon import` calls `runImport` with no ownership check (`:98-109`).
- **Consumer closure.** These sites must stay consistent:
  - `isUnchangedOnDisk`, `isUnchanged` and its mtime-only writer
    (`src/import/shared.ts:117-146`);
  - `hasImportParserUpgrade` and the reparse markers (`src/db/schema.ts`
    reparse sites, `src/db/migrations/codex-native-identity.ts`);
  - `verify probe freshness` (`MAX(imported_at)`, `scripts/verify/probe-worker.ts`);
  - `scripts/verify-skill-context-built.mjs`;
  - `amon sync sessions` and its `--force` and dry-run counts
    (`src/cli/commands/maintenance.ts:224-231`);
  - `afterManualSync`;
  - `ensureParserUpgradeRollback`, which is watcher-only (`src/watcher/index.ts:265-293`);
  - `syncFile`, which passes no `importParserVersion` (`src/harnesses/claude.ts:236-241`);
  - the `--no-import` users: `scripts/verify/host.ts`, `scripts/verify/probe.ts`,
    the parity runner, and `scripts/verify-skill-context-built.mjs`.
- **Research Context.** `scripts/verify/probe.ts` (`readers`) and
  `readers-compare` (`scripts/verify/cli.ts`) already run one probe from two
  checkouts on one snapshot and diff the evidence.

## Task Breakdown

### Task 0: Cost gate and throttle choice

**Objective**

Measure the cost of an import parse plus reconcile on the largest
transcripts. Set the throttle window, or stop a provider before Task 3 or
Task 4.

**Files**

- Create: scratch measurement script outside the repo (not committed)

**Dependencies**

None

**Implementation Steps**

1. On a snapshot copy, time `processClaudeFile` and `processCodexFile` for
   the 5 largest Claude and Codex transcripts. Cover three cases: unchanged,
   one appended turn, and a full re-import.
2. Record each file's wall time. Record the maximum
   `perf_hooks.monitorEventLoopDelay` during each run as well.

**Verification**

- Run: the scratch script, 3 repetitions per case.
- Expect: a table of median times and delays per file and case.

**Done When**

- The throttle default is set between 10 and 60 s and recorded in the spec.
- For each provider, the event-loop delay of one appended turn's import is
  within 500 ms of the watcher sync's. Otherwise, that provider's stage A
  task is blocked behind an incremental-reconcile plan.

### Task 1: Pipeline differential probe

**Objective**

Add `verify probe pipelines` and `verify pipelines-compare` (SC-03).

**Files**

- Create: `scripts/verify/pipeline-differential.ts`
- Modify: `scripts/verify/probe.ts`
- Modify: `scripts/verify/cli.ts`
- Modify: `docs/system/OPERATIONS.md`
- Test: `scripts/verify/probe.integration.test.ts`

**Dependencies**

None

**Assumptions Verified**

- `scripts/verify/probe.ts` registers the `readers` probe on a snapshot copy
  and points `AGENTMONITOR_DB_PATH` at it.
- `scripts/verify/cli.ts` handles `readers-compare`.

**Implementation Steps**

1. Freeze the inputs:
   - copy the corpus (synthetic fixtures plus transcripts copied from the
     local roots) into the evidence directory;
   - set a fixed `projectsDir`;
   - pin the clock (`Date.now`) and the Codex `config.toml`;
   - turn off git branch resolution.
2. Clean replay: on a snapshot copy, clear the corpus sessions' owned rows and
   state rows, then sync and import with the build under test.
3. Incremental replay: append each transcript in chunks, including a split
   final line, through the file-change handler with a fake clock. End with
   one import run on both sides, since the baseline has no scheduler.
4. Steady state: after one priming pass, which settles mtimes and source keys
   for the copied paths, run a pass with no change and assert zero writes
   (`total_changes`).
5. Dump normalized rows of every table in the spec's Contract. Use
   `event_id` as the key where present, otherwise session plus ordinal plus
   content digest. Leave out the ignored columns.
6. `pipelines-compare` reports the differing rows per table and field, and
   fails on any undeclared difference.

**Verification**

- Run: `pnpm --silent verify probe pipelines --db <snapshot> --corpus <dir> --json`
  twice from one checkout, then `pnpm --silent verify pipelines-compare A B --json`.
- Expect: zero differences, with at least 50 sessions per provider compared.
- Run: the same with one fixture's token value edited.
- Expect: exactly that row reported.

**Test Discovery Verified**

- `scripts/verify/probe.integration.test.ts` runs in `pnpm test:verify`,
  which must run in a worktree.

**Done When**

- The seeded-difference control fires.
- Two runs of one checkout show zero differences in all three modes, over at
  least 50 sessions per provider.

### Task 2: Import seams that accept what was already read

**Objective**

Let the import run from bytes, a hash and a stamp supplied by the caller, or
for Codex from a per-file read cache, with no change in output.

**Files**

- Modify: `src/import/claude-code.ts`
- Modify: `src/harnesses/claude.ts`
- Modify: `src/harnesses/codex.ts`
- Modify: `src/import/codex-session.ts`
- Test: `tests/import-shared-bytes.test.ts`

**Dependencies**

Task 1

**Assumptions Verified**

- `src/import/claude-code.ts:82-87`: `parseClaudeCodeFile` reads by path.
- `src/import/codex.ts:113-120`: `parseCodexFile` already takes `content`.
- `src/import/codex-session.ts:42-61`: family members are resolved by
  per-file reads.

**Implementation Steps**

1. `parseClaudeCodeFile` takes optional `content`.
2. Split `processClaudeFile` into `importClaudeBytes(db, filePath, {bytes, hash, stamp})`
   and the path wrapper.
3. `processCodexFile` and the family resolution take an optional
   `Map<path, CodexRolloutRead>` cache. Each member's lineage hash is still
   computed from its own entry.
4. Red test: a spy on `fs.readFileSync` shows no second read when bytes or the
   cache are given. It fails before steps 1 and 3.

**Verification**

- Run: `node --import tsx --test tests/import-shared-bytes.test.ts`
- Run: the full gate, then Task 1's compare of baseline vs candidate.
- Expect: zero differences.

**Test Discovery Verified**

- `package.json` `test` covers `tests/*.test.ts`.

**Done When**

- Both entry points produce identical rows.
- No extra read happens when bytes or the cache are given.

### Task 3: Claude watcher pass runs the throttled import

**Objective**

Deliver SC-01, SC-02, SC-04, SC-05 and SC-06 for Claude, plus the recovery
invariant.

**Files**

- Create: `src/watcher/import-scheduler.ts`
- Modify: `src/watcher/index.ts`
- Modify: `src/watcher/service.ts`
- Modify: `src/harnesses/claude.ts`
- Modify: `src/config.ts`
- Modify: `src/runtime.ts`
- Test: `tests/watcher-import-convergence.test.ts`

**Dependencies**

Task 0 (Claude within budget), Task 2

**Assumptions Verified**

- `src/watcher/index.ts:388-470`: the browse transaction commits with
  `fileHash` in hand. The early returns sit at `:402`, `:409-412` and `:423`.
- `src/watcher/service.ts:25-53,314-317`: the 500 ms `debounceMap` and how it
  is cleared on stop.

**Implementation Steps**

1. Before each early return, `syncSessionFileDetailed` checks import
   staleness with `isUnchangedOnDisk` and the import version. A stale result
   puts `importDue` in the outcome. This also covers the stamp-skip path, so
   the startup sweep recovers EV-REC-01 on its own.
2. Write `import-scheduler.ts`:
   - A per-file record holds `lastAttemptAt`, `failures` and `backoffUntil`,
     in its own map, separate from `debounceMap`.
   - `requestImport(file)` runs now, inside the same `withFileSync`, when the
     window has elapsed and the bytes end in a newline. Otherwise it schedules
     one trailing attempt at the window edge.
   - A partial final line defers for at most one window. Once the stamp has
     held for a full window, the import runs as today.
   - Outside the runtime (CLI sync), `importDue` is ignored.
   - Due attempts drain through one queue that yields with `setImmediate`
     between files and waits while a harness sweep is busy.
   - `stop()` clears the timers and the queue, and attempts check
     `signal.aborted`.
3. The pass hands the import its bytes, hash and stamp. A trailing attempt
   reads the file once. A file that is missing (ENOENT) is skipped, and no
   owned row is removed. Empty and truncated files reconcile as they do today.
4. An attempt fails when it throws, or when it leaves `import_state`
   unwritten (the insert-only path). Errors are logged, and failures drive
   the backoff (doubling, capped at 10 windows). A change in the file's stamp
   resets the failure count, so a growing file is never held past SC-02's
   bound.
5. Add the `AGENTMONITOR_IMPORT_THROTTLE_SECONDS` setting to `src/config.ts`.
   `--no-import` and an interval of 0 disable the scheduler in `src/runtime.ts`.
6. `amon sync sessions`, with or without `--force`, stays browse-only. A test
   asserts that it writes no `events` and no `import_state`.
7. Write the red tests first, with a fake clock:
   - freshness within the window;
   - one attempt per window during rapid appends;
   - a partial tail defers for exactly one window, then imports;
   - an import that keeps failing (malformed lines leave no `import_state`)
     backs off;
   - a crash between the transactions is recovered by the startup sweep with
     the interval off;
   - version independence;
   - a file deleted before its trailing attempt keeps its events;
   - `amon sync sessions` writes no events;
   - stop cancels pending attempts.

**Verification**

- Run: `node --import tsx --test tests/watcher-import-convergence.test.ts`
- Run: the full gate, `pnpm verify:skill-context-built`, and Playwright.
- Run: Task 1 compare in all three modes.
- Expect: zero differences.

**Test Discovery Verified**

- `package.json` `test` covers `tests/*.test.ts`.

**Done When**

- Every listed test passes, and each one was watched failing first.
- The differential is clean over at least 50 Claude sessions in all modes.
- Event-loop delay during the incremental replay of the largest transcript
  is within 500 ms of the baseline's.

### Task 4: Codex watcher pass runs the throttled import

**Objective**

The same as Task 3 for Codex, including paginated families.

**Files**

- Modify: `src/watcher/index.ts`
- Modify: `src/harnesses/codex.ts`
- Test: `tests/watcher-import-convergence.test.ts`

**Dependencies**

Task 3

**Assumptions Verified**

- `src/watcher/index.ts:541-700`: the watcher resolves the history with a
  per-file read and returns early at `:582`, `:587-590` and `:604`.
- `src/harnesses/codex.ts:145-152`: paginated freshness uses the lineage hash.

**Implementation Steps**

1. Add the same staleness check before each early return. For a paginated
   family it uses the lineage rule across all members.
2. Call `resolveCodexRolloutHistory` with a `readFile` that stats each member
   before reading it, as `src/import/codex-session.ts:45-49` does. Pass the
   resulting cache, with frozen stamps, to the import. Never write the
   watcher's history hash to `import_state`.
3. Tests:
   - a paginated family imports once per change, with resolved ancestors;
   - a change to a sibling does not double-import;
   - `import_state` hashes stay lineage hashes;
   - OTEL rows are untouched (`tests/parser-versioning.test.ts:442` covers
     the reconcile).

**Verification**

- Run: the new tests, the full gate and Playwright.
- Run: Task 1 compare in all modes.
- Expect: zero differences over at least 50 Codex sessions, including
  paginated ones.

**Test Discovery Verified**

- `package.json` `test` covers `tests/*.test.ts`. These tests extend
  `tests/watcher-import-convergence.test.ts` from Task 3.

**Done When**

- Codex imports through the watcher pass with zero differential differences.
- Lineage state is preserved.

### Task 5: Exclusive CLI import and the interval fallback

**Objective**

Deliver SC-07.

**Files**

- Modify: `src/cli/commands/maintenance.ts`
- Modify: `docs/system/ARCHITECTURE.md`
- Modify: `docs/system/OPERATIONS.md`
- Modify: `docs/project/BACKLOG.md`
- Test: `tests/cli-import-ownership.test.ts`

**Dependencies**

Task 4

**Assumptions Verified**

- `src/cli/commands/maintenance.ts:98-109`: `amon import` runs `runImport`
  with no ownership check.
- `:391-414`: the `RuntimeOwnershipError` refusal precedent.
- `src/import/shared.ts:117-130`: the interval's skip rule keys on
  `import_state` stamps.

**Implementation Steps**

1. `amon import` acquires runtime ownership, or refuses with the existing
   error shape while a server owns the store. Red test with a held ownership
   lock.
2. Leave the interval's skip rule keyed on `import_state`, and add no
   `watched_files` shortcut. Measure one interval run's transcript reads on a
   warmed copy; expected: none for current files.
3. Update the docs. Replace the BACKLOG entry with stage B's remaining items,
   plus a new entry: an emptied or truncated transcript still reconciles to
   deleting its owned events.

**Verification**

- Run: `node --import tsx --test tests/cli-import-ownership.test.ts`
- Run: an interval run on a warmed copy with read counting.
- Expect: the refusal while owned, and zero reads of current files.

**Test Discovery Verified**

- `package.json` `test` covers `tests/*.test.ts`.

**Done When**

- The refusal is tested, and the interval reads no current file.
- The docs describe the single trigger, the fallback and the refusal.

### Task 6: Rollout on both hosts

**Objective**

Ship stage A, with no data change, and verify it on both hosts.

**Files**

- Modify: `docs/plans/2026-12-09-provider-write-path-convergence-plan.md`

**Dependencies**

Task 5

**Assumptions Verified**

- Tasks 2-5 change no schema and no parser version, so EV-LEG-01 predicts no
  re-import and no re-projection at startup.

**Implementation Steps**

1. Before the restart, record the Monitor cost total for a closed window on
   each host.
2. Restart each host.
3. Confirm startup re-imports nothing.
4. Confirm Claude cost appears within the window for an active session.
5. Confirm the closed-window total is unchanged.

**Verification**

- Run: `curl -s 127.0.0.1:3141/api/health` and `/api/v2/monitor/stats` with
  the closed window, on each host, before and after.
- Expect: `startup.ready`, an identical closed-window total, and fresh Claude
  cost.

**Done When**

- Both hosts pass, and the plan status is updated.

### Task 7: Stage B decoders, one PR each

**Objective**

Deliver SC-08. Ordered by drift risk:

1. The Codex inherited-history boundary.
2. Codex `token_count` selection.
3. Claude child-agent identity and handle.
4. Project source.
5. Mode.
6. Codex session-id derivation.

**Files**

- Create: `src/parser/shared-decoders.ts`
- Modify: `src/import/claude-code.ts`
- Modify: `src/parser/claude-code.ts`
- Modify: `src/import/codex.ts`
- Modify: `src/import/codex-session.ts`
- Modify: `src/parser/codex-sessions.ts`

**Dependencies**

Task 1. Tasks 3-6 are preferred but not required.

**Assumptions Verified**

- Duplicated sites, from the 2026-12-09 writer map:
  - Claude: `src/import/claude-code.ts:95,207` vs `src/parser/claude-code.ts:482,726`.
  - Codex: `src/import/codex.ts:154-155` vs `src/parser/codex-sessions.ts:322-333`.

**Implementation Steps**

1. Per candidate, write a red test on a fixture where the two copies disagree
   today.
2. Extract one function and point both parsers at it.
3. Run the differential and declare each changed field with its ratio.
4. Bump only the version whose output changed. An import bump also needs a
   rollback copy, because `ensureParserUpgradeRollback` covers only the
   watcher. Extend it in the first PR that bumps the import version.

**Verification**

- Run: the full gate and Task 1 compare, per PR.
- Expect: only declared differences.

**Done When**

- Every SC-08 candidate has one implementation.
- The differential is clean apart from declared, measured changes.

## Risks And Mitigations

- **Many imports due at once** after a sweep or branch switch.
  - Signal: the event-loop delay from Task 0's measurement, rerun after
    rollout.
  - Mitigation: one drain queue that yields between files and waits for
    sweeps. The interval stays as a backstop.
- **The corpus misses a record shape seen in production.**
  - Signal: a post-rollout mismatch in the closed-window cost.
  - Mitigation: the corpus includes copies of real transcripts from both
    hosts. Rollback is a revert with no data change.
- **A stage B decoder changes billing for history already imported.**
  - Signal: a usage-total difference in the differential.
  - Mitigation: declare and measure it, and hold the merge for the
    maintainer.
- **The CLI refusal surprises a script** that runs `amon import` next to the
  server.
  - Signal: a non-zero exit with the ownership error.
  - Mitigation: an error message that names the running server and says the
    server already imports. Called out in the PR.

## Verification Matrix

| Requirement | Proof command | Expected signal |
| --- | --- | --- |
| SC-01 shared read | `node --import tsx --test tests/import-shared-bytes.test.ts` | no second read; lineage hash preserved |
| SC-02 freshness | `node --import tsx --test tests/watcher-import-convergence.test.ts` | events within the window; partial tail defers once |
| SC-03 parity | `pnpm --silent verify pipelines-compare BASE CAND --json` | zero undeclared differences in 3 modes, at least 50 sessions per provider |
| SC-04 cost | Task 0 and Task 3 event-loop-delay runs | within 500 ms of baseline; one attempt per window |
| SC-05 versions | `tests/watcher-import-convergence.test.ts` | each bump re-runs only its side |
| SC-06 retention | `tests/watcher-import-convergence.test.ts` | deleted files keep their events |
| SC-07 fallback and exclusivity | `node --import tsx --test tests/cli-import-ownership.test.ts` | refusal while owned; zero reads of current files |
| SC-08 decoders | Task 7 compare per PR | declared differences only |

## High-Risk Readiness

### Traceability

| Contract ID | Task | Proof |
| --- | --- | --- |
| SC-01 | Task 2, Task 3, Task 4 | `tests/import-shared-bytes.test.ts` |
| SC-02 | Task 3, Task 4 | `tests/watcher-import-convergence.test.ts` |
| SC-03 | Task 1, Task 2, Task 3, Task 4 | `pnpm --silent verify pipelines-compare` |
| SC-04 | Task 0, Task 3 | event-loop delay runs |
| SC-05 | Task 3 | `tests/watcher-import-convergence.test.ts` |
| SC-06 | Task 3 | `tests/watcher-import-convergence.test.ts` |
| SC-07 | Task 3, Task 5 | `tests/cli-import-ownership.test.ts` |
| SC-08 | Task 7 | `pnpm --silent verify pipelines-compare` |
| EV-NEG-01 | Task 3 | deleted-file test |
| EV-NEG-02 | Task 3 | parse-error and backoff test |
| EV-REC-01 | Task 3 | crash test with the interval off |
| EV-CON-01 | Task 5 | ownership refusal test |
| EV-LEG-01 | Task 6 | restart shows no re-import or re-projection |

### Capability And Authority Map

| Actor | Allowed | Forbidden | Effective-runtime proof |
| --- | --- | --- | --- |
| Watcher pass and scheduler | browse write, then import write for the same read | deleting events for a missing file; writing a history hash to `import_state` | EV-NEG-01 test and the rollout restart |
| Interval import | import stale files under the coordinator | skipping on `watched_files` | Task 5 read count |
| `amon import` (CLI) | importing with no server running | importing while a server owns the store | EV-CON-01 test |
| `amon sync sessions` (CLI) | browse sync | any import | browse-only test in Task 3 |

### Side Effects And Failure Windows

| Effect | Before | After | Recovery |
| --- | --- | --- | --- |
| Browse transaction | old projection and `watched_files` | new projection and hash | atomic |
| Import reconcile transaction | old events and `import_state` | reconciled events and hash | atomic. A crash before it leaves `import_state` stale, and the next pass or the startup sweep's staleness check re-imports once (EV-REC-01) |
| Insert-only import (malformed or date-scoped) | some rows | more rows, no `import_state` | not atomic. Rows are keyed by `event_id`, so a retry inserts only what is missing. The scheduler's backoff bounds the retries |
| Scheduled trailing attempt | in memory | import done | lost on shutdown. Startup recovers it through the staleness check |

### Evidence Lifecycle

| Evidence | Trusted producer | Created | Claim | Consumers | Freshness |
| --- | --- | --- | --- | --- | --- |
| Pipeline evidence directory | `verify probe pipelines` from a named checkout | Tasks 1-7 | row hashes per table for one frozen corpus and snapshot | `pipelines-compare`, PR evidence | invalid after the snapshot, corpus, clock or config changes; both sides read the same frozen copy |
| Task 0 timings | scratch script | Task 0 | per-file cost and loop delay per case | throttle choice, the SC-04 gate | re-measure if the import code changes before Task 3 |

### Consumer Closure

- `import_state` gains a producer, the watcher pass and scheduler. Every
  consumer listed in Map Before You Cut reads the same columns with unchanged
  meaning. One exception: `verify probe freshness` sees `imported_at` advance
  within the window instead of within 10 minutes, which is the intended
  change.
- `amon import` gains a refusal. The verification harnesses that pass
  `--no-import` to the server are unaffected, and none of them runs
  `amon import` against a store a server owns.

### Lifecycle And Compatibility

- **Legacy store:** hashes and lineage stamps match, so there is no work
  (EV-LEG-01).
- **Rollback to an older build:** works, because the state tables are
  unchanged in stage A.
- **Stage B bumps:** these re-parse that side in both directions, as with any
  version bump.
- **Partial rollout:** each host is independent.

### Execution Hooks

- Startup runs `ensureParserUpgradeRollback` and the watcher sweep. The sweep
  now runs the staleness check, then the scheduler starts. The scheduler stops
  before the database closes (`stopWatcher`).

### Capability Stop Gates

- Task 0: a provider over the cost budget blocks its stage A task.
- Task 1: the known-positive control must fire before any pipeline PR relies
  on a zero-difference result.

### Readiness Review

- Deterministic validation: passed
- Adversarial critique: complete
- Closure critique: complete
- Blocking findings: none

Critique record (2026-12-09, independent reviewer):

- **First pass:** 6 blocking and 7 non-blocking findings: the paginated hash,
  the recovery path, a throttle that relied on `import_state`, the
  cross-process CLI race, differential fidelity, and timer mechanics; plus run
  modes, consumer closure, factual corrections, the SC-04 metric, retention,
  version skew and the test glob. All are folded in.
- **Closure pass:** B1, B2 and B6 closed. B3 and B5 closed after wording
  fixes, and B4 closed for `amon import`. It raised three new findings, now
  resolved:
  - N-A: the retention guard broke parity. Today's reconcile is kept on
    every path.
  - N-B: `amon sync sessions` would have started importing. It stays
    browse-only.
  - N-C: a permanently partial tail would never import. It now defers for
    one window at most.

## Handoff

Next, the maintainer reviews the spec and plan. On approval, Task 0 and Task 1 run first; neither changes
product behavior.
