---
date: 2026-12-09
author: Claude
topic: provider-write-path-convergence
stage: spec
status: draft
source: conversation
risk_profile: high
readiness: ready
---

# Provider Write-Path Convergence Spec

## Problem

Claude Code and Codex session files each feed two independent pipelines:

- **Import** (`src/harnesses/{claude,codex}.ts` `importAll*`, `src/import/`).
  It reads every discovered file on a 10-minute interval (`runtime.ts`
  `autoImportAll`) and on `amon import`, and writes `events`, `sessions` and
  `import_state`.
- **Watcher** (`src/watcher/index.ts`, `src/parser/`). It reads a file on each
  change and writes `browsing_sessions`, `messages`, `tool_calls`,
  `session_turns`, `session_items` and `watched_files`.

Each pipeline has its own parser, trigger, state table and parser-version
counter. Antigravity's watcher already runs its import from the same snapshot
(`syncAntigravitySessionFileDetailed`). It is a partial precedent only: it
hashes on every pass with no stamp shortcut, and its interval import is off
while the harness is watched.

Measured on a snapshot of one live store (2026-12-09):

- **Claude usage reached that store only through the import.** No hook or OTEL
  row carried Claude tokens or cost in the last 14 days. The code can ingest
  Claude OTEL usage (`src/otel/parser.ts`); this store's setup does not send
  it. Claude cost there reaches Monitor and Usage up to 10 minutes after the
  transcript records it. Codex OTEL fills its live tail.
- **Record interpretation is duplicated within each provider**, and the copies
  already disagree:
  - Claude: child-agent identity and project source.
  - Codex: inherited-history trimming, session-id derivation, and
    `token_count` (total vs last usage).
- **No test compares the two pipelines' output.**
- **A full import parse costs O(file).** The largest local Claude transcript,
  about 140 MB, parses in about 400 ms before any database work. The watcher
  resumes from a checkpoint.

OTEL ingest is a third source and is not part of this convergence.

## Contract

When stage A ships:

- A watcher pass over a Claude or Codex transcript also brings the event
  import up to date. It hands the import what it already read, and is
  throttled per file.
- Recovery after a crash or a missed import does not depend on the interval
  import.
- `amon import` refuses while a server owns the store.
- Every row both pipelines write is identical to what today's pipelines write
  for the same bytes.

When stage B ships:

- Each listed drift candidate has one interpretation function, called by both
  parsers.
- Any change in stored output is declared, measured and shipped with its
  parser-version bump.

It is verified when:

- `pnpm --silent verify probe pipelines --db <snapshot> --corpus <frozen-dir> --json`
  (plan Task 1), run on the baseline and the candidate build, reports zero
  undeclared differing rows in all of these tables, over at least 50 sessions
  per provider, in all three modes (clean replay, incremental replay and
  steady state), and the seeded-difference control reports exactly its one row:
  - `events`, `sessions` and `import_state`;
  - `browsing_sessions`, `messages`, `tool_calls`, `session_turns` and
    `session_items`;
  - `watched_files` and `session_trace_summary`.
- `pnpm test` covers the throttle, crash recovery, version independence, the
  refusal and retention.

## Success Criteria

- **SC-01 — Shared read.** When a watcher pass syncs a changed Claude file or
  a non-paginated Codex file, the import receives the pass's bytes and their
  full-file SHA-256, and does not read the file again in that pass.
  - For a paginated Codex family, the pass hands the import its per-file read
    cache (bytes and frozen stamp per member). The import computes its own
    lineage hash from that cache, and the watcher's history hash is never
    written to `import_state`.
  - A member outside the leaf's ancestry that the cache lacks is read once by
    the import.
  - A trailing import that runs after the pass, under the freshness rule below, reads the file once,
    itself.
- **SC-02 — Bounded event freshness.**
  - While a transcript grows, its imported events lag its complete lines by at
    most the import throttle window (default 30 s, configurable), plus one
    pass.
  - Within one window after the file goes quiet, the import covers every
    complete line.
  - A partial final line defers the import for at most one window. Once the
    file's stamp has held for a full window, it imports as today, through the
    insert-only path when lines are malformed.
  - Watcher-triggered imports are never date-bounded.
- **SC-03 — Output parity.** For every transcript in the frozen corpus, the
  candidate produces the same rows as the baseline in every table listed in
  the Contract.
  - Comparison key: `event_id` for events. For rows without one, use session
    plus ordinal plus content digest.
  - Ignored columns: row ids, `imported_at`, `last_parsed_at`, `updated_at`,
    and `events.created_at` for imported rows.
  - Stage B changes are allowed only where they are declared per field and
    measured.
- **SC-04 — Bounded cost.**
  - Each file gets at most one import attempt per throttle window. An attempt
    fails when it throws or leaves `import_state` unwritten (the insert-only
    path). A failure backs off, doubling and capped at 10 windows.
  - The maximum event-loop delay, measured with `perf_hooks.monitorEventLoopDelay`
    during an incremental replay of the largest corpus transcript, exceeds
    the baseline's by at most 500 ms.
  - When many imports are due at once, they drain through one queue that
    yields between files.
- **SC-05 — Independent versions.** Each side keeps its own counter. Raising
  the import parser version re-imports without re-projecting, and the reverse.
  `amon sync sessions` (with or without `--force`) stays browse-only and never
  imports; `amon import --force` remains the forced re-import.
- **SC-06 — Retention.** No converged path removes `events` or `sessions`
  rows because a transcript is missing or unreadable. A file deleted before
  its trailing import is skipped. Events of deleted transcripts stay readable
  in Monitor and Usage. Files that still exist but are empty or truncated
  reconcile as they do today, on every path. Changing that behavior is out of
  scope; it is recorded in the backlog.
- **SC-07 — Fallback and exclusivity.**
  - The interval import still imports files no watcher pass has reached. Its
    skip rule stays keyed on `import_state`, never on `watched_files`.
  - `amon import` refuses with an error while a server owns the store, using
    the precedent in `costs repair-antigravity-usage`.
  - `--no-import` and `AGENTMONITOR_AUTO_IMPORT_MINUTES=0` disable the
    watcher's import as well as the interval.
- **SC-08 — Stage B drift closure.** Each drift candidate has one function
  used by both parsers, and the pipeline differential stays at zero
  unexplained differences after each extraction. The candidates are:
  - Claude: child-agent identity and handle, project source, mode;
  - Codex: inherited-history boundary, session-id derivation, token-count
    selection.

## Evaluation

- **Differential:** `verify probe pipelines` against a frozen corpus copy with
  a fixed clock and a fixed Codex config, baseline vs candidate. It runs three
  modes: clean replay, incremental replay (chunked appends, including split
  lines, through the file-change handler with a fake clock), and steady state
  (after one priming pass, a pass with no file change must write nothing).
  Incremental mode ends with one import run on both sides. It covers SC-01,
  SC-03 and SC-08.
- **Unit tests:**
  - SC-02 and SC-04: throttle, backoff and a partial tail, with a fake clock.
  - EV-REC-01: a crash between the transactions.
  - SC-05: version independence.
  - SC-06: deleted files.
  - SC-07: the CLI refusal.
- **Timing:** event-loop delay during the incremental replay of the largest
  corpus transcript, baseline vs candidate (SC-04).
- **Rollout on both hosts:**
  - `/api/health` is ready;
  - the Monitor cost total for a closed window is unchanged;
  - Claude cost appears within the throttle window for an active session;
  - startup re-imports nothing.

## Scope

### In Scope

- Claude and Codex: the shared read, the throttled import in the watcher
  pass, import-staleness recovery, the CLI refusal, the interval as fallback,
  and the pipeline differential probe.
- Stage B: shared decoders for the candidates listed in SC-08.

### Out of Scope

- A single unified parser emitting both stores (option C), deferred until
  stage B lands.
- Changing whether Claude child-agent activity is billed to the parent
  session in `events`. Stage B unifies how the identity is detected, not
  where usage is attributed.
- OTEL and hook ingestion.
- Antigravity's existing path.
- An incremental (append-only) import reconcile. It is a candidate if SC-04
  fails for a provider.

## Assumptions And Constraints

- **Hashes:** `import_state.file_hash` and `watched_files.file_hash` are both
  SHA-256 of the full file bytes for Claude and non-paginated Codex. Paginated
  Codex import state uses a lineage hash
  (`lineage-v2:<member hash>:<dependency stamp>`, `src/import/codex-rollout.ts`).
- **Partial failures:** the insert-only import path (malformed lines,
  date-scoped imports) writes rows one at a time and records no
  `import_state`. The throttle must not rely on `import_state` alone.
- **Coordination:** the sync coordinator is in-process. The CLI import has no
  coordinator, and under WAL its read-then-write reconcile can fail with
  `SQLITE_BUSY_SNAPSHOT` against the server. Hence the refusal in SC-07.
- **Ownership:** import reconcilers own only their rows (`source='import'`,
  Claude `source_ref`, Codex `import-cdx-%`). That ownership is unchanged.
- **Publication:** the repository is public, so evidence in PRs is ratios and
  row classes.

## Open Questions

- None blocking stage A. Plan Task 0 sets the throttle default within
  SC-02's bound. The CLI refusal (SC-07) changes a CLI behavior and is called
  out for the maintainer in its PR.

## Authority And Safety

- **Watcher pass (server runtime).**
  - May: write browse tables and `watched_files` in one transaction; then, in
    a separate transaction, run the import reconcile for the same read and
    update `import_state`.
  - May not:
    - delete or rewrite rows the import does not own;
    - remove events for a missing or unreadable file;
    - write the watcher's history hash into `import_state`.
- **Interval import.** May import a file whose `import_state` does not match
  it, inside `syncCoordinator.withFileSync`.
- **`amon import` (CLI).** May run only when no server owns the store.
- **Readers.** Unchanged.
- **Invariant across partial failure.**
  - Each store reflects some version of the file. The browse store matches
    the bytes recorded in `watched_files`, and the event store matches the
    bytes recorded in `import_state`, or a prefix of them when the import
    took the insert-only path.
  - Every watcher pass checks import staleness before any early return. A
    lagging event store is therefore caught up by the next pass or the
    startup sweep, without the interval import.

## Evaluation Scenarios

- **EV-NEG-01 (SC-06).** Deleting a transcript, including between a pass
  and its trailing import, removes no `events` or `sessions` rows, and Monitor
  and Usage still show them.
- **EV-NEG-02 (SC-04).** An import parse error is logged. `import_state` is
  unchanged, the committed browse projection stays, and the file backs off
  before its next attempt.
- **EV-REC-01 (invariant).** The process is killed after the browse
  transaction and before the import commits. The browse store is then
  current and the event store is stale. On restart the startup sweep's
  staleness check imports the file once, without waiting for the interval
  import, even though the browse side is skipped as current. Events are
  neither duplicated nor lost.
- **EV-CON-01 (SC-07).** `amon import` refuses with an error while the
  server runs, and writes nothing. With the server stopped, it imports as
  today. `amon sync sessions` never imports, so it adds no import race.
- **EV-LEG-01 (SC-05).** On a store written by today's build, the first start
  of the candidate re-imports nothing whose hash or lineage stamp and import
  version already match, and re-projects nothing whose watcher version
  matches.

## Readiness Review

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
