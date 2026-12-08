---
date: 2026-12-04
author: Claude
topic: transcript-reference-rows
stage: plan
status: complete
source: conversation
spec: docs/specs/2026-12-03-transcript-reference-rows-spec.md
risk_profile: high
readiness: ready
---

# Wave C: Transcript Reference Rows Plan

## Goal

Deliver the contract in the
[Wave C spec](../specs/2026-12-03-transcript-reference-rows-spec.md):
transcript-backed `session_items` rows hold a versioned reference to their
message content block instead of a second copy of its text. Every reader keeps
returning byte-identical output, the store shrinks by the SC-09 floors, and
existing stores migrate only under runtime ownership, behind a rollback backup
and the forward schema guard. Every `Done When` below traces to that spec's
`SC-NN` and `EV-*-NN` IDs.

## Scope

### In Scope

- Rolling out the forward schema guard (SC-08) to both hosts before anything
  else lands.
- A differential probe that runs a baseline build and a candidate build on
  separate copies of one read-only snapshot.
- An additive schema version for the reference columns. It also adds a frozen
  resolver v1, a JavaScript read seam that every payload reader uses, and an
  integrity probe. It exercises references on real data before any production
  writer creates one.
- Reference-row writers, the conversion migration, and its two-host rollout.

### Out of Scope

- The spec's Out of Scope list. Codex interruptions ship separately as #337;
  Codex inter-agent messages follow this plan.

## Assumptions And Constraints

- The PR sequence is strict. Each PR's proof uses the one before it.
- Merges that wait for the maintainer:
  - the guard (#336), because it changes startup behaviour;
  - Task 2, because it is a schema version;
  - Task 3, because it is a data migration.
- Task 1 is developer tooling and merges under standing authority.
- Version numbers:
  - v34 (Task 2) adds only nullable columns;
  - v35 (Task 3) converts items.

  Every later change to the resolver also bumps `DATA_SCHEMA_VERSION`, so the
  guard protects older builds from references they can't resolve.
- Each host's store is migrated from that host's own installed build. Store
  sizes and real identifiers stay out of committed files and PR text; evidence
  is given as ratios.
- One measurement snapshot, S, is taken with
  `pnpm --silent verify probe snapshot --json` after Task 0. S is never opened
  for writing:
  - every probe run works on its own copy of S;
  - S is moved out of the temp directory into a private evidence directory, so
    macOS cannot purge it during the multi-day hold;
  - S is deleted after Task 3's differential passes.
- Hooks spool events while the server is down, but OTEL exports sent during a
  boot migration are lost. Restoring `rollback.db` also drops every event
  received after the migration. Task 4 states and accepts both losses.

## Map Before You Cut

Observed on `main` at `733d6bd` (2026-12-04), and checked again by the
adversarial review.

- **Where transcript items come from.** All three adapters build items from
  the same `message.content` string that `messages.content` stores:
  - `parseMessageBlocks` in `src/live/claude-adapter.ts:56`,
    `src/live/codex-adapter.ts:455` and `src/live/antigravity-adapter.ts:25`
    calls `JSON.parse(message.content)`;
  - each block goes through a per-harness normalizer (for example
    `normalizeClaudeBlock`, `src/live/normalize.ts:145`), which drops empty
    blocks;
  - then `applyLivePrivacyPolicy`;
  - then `insertProjectedItem` writes
    `stripInlineImages(JSON.stringify(item.payload))`
    (`src/live/projector.ts:478-497`).

  The item's `ordinal` is its index after empty blocks are dropped
  (`claude-adapter.ts:395`), so the block index has to be stored separately.
  The review confirmed that every payload field of every item the current code
  writes comes from blocks stored in `messages.content`, including receipts'
  `output_bytes`, `outcome` and `is_error`. Receipt blocks are appended to
  their message in the same transaction (`src/parser/claude-code.ts:871-882`).
  The open risk is items that older code wrote.
- **Resolver v1 is a frozen copy, not shared code.** It reimplements the
  pipeline above as of this plan:
  - the block parsing;
  - the per-harness normalization;
  - the relabelling;
  - `stripInlineImages`.

  Sharing that code would let the writer's check always pass, and a later
  normalizer change would silently change every stored reference.
- **One transaction per sync already holds for the watcher.**
  `src/watcher/index.ts:400-411` runs `insertParsedSession` and
  `sync*LiveSession` inside one `db.transaction`. The Codex (`:603`) and
  Antigravity (`:776`) paths have the same shape. `insertParsedSession` has no
  other callers.
- **What deletes or moves messages and items together:**
  - `clearWatchedSessionProjection` (`src/watcher/index.ts:338`);
  - the tail rewrite (`src/parser/claude-code.ts:778`), followed by the item
    reset in the same transaction;
  - `clearProjectedSessionStream` and `removeProjectedSourceEvent`
    (`src/live/projector.ts:173-187`);
  - `prune-live-bloat` (`src/db/prune-live-bloat.ts:181`);
  - `prune-codex-fragments` (`src/db/prune-codex-fragments.ts:113`);
  - Codex reconcile (`src/import/codex-reconcile.ts`);
  - the v33 identity migration, which runs only below v33.

  The review found no other path, no other `insertProjectedItem` caller, and
  no rebuild of the `session_items` table. References are soft (SC-04).
- **Readers of `payload_json`**, the full set behind SC-03:
  - **Readers that need resolution:**
    - `getSessionItems` (`src/db/v2-queries.ts:702`, `SELECT *`), which
      serves the live items API and the CLI session formatter
      (`src/cli/formatters/sessions.ts:98`);
    - trace-quality source rows (`v2-queries.ts:757`, `SELECT *`), which feed
      `src/trace-quality/projection.ts:627,1107`;
    - `gitToolCalls` (`v2-queries.ts:2926`, explicit columns);
    - the invocation ledger's scalar subquery
      (`src/skills/invocation-ledger.ts:655`);
    - Codex twin detection (`src/db/live-bloat-codex-twins.ts:155`, explicit
      columns).
  - **Readers that `json_extract` small fields on the base table**, which stay
    inline:
    - `src/trace-quality/summary.ts:347-352`;
    - Codex tool outcomes in `getAnalyticsHeadlines` (`v2-queries.ts:2689`),
      served by `/analytics/headlines`.
  - **Readers of no payload:** friction (`v2-queries.ts:3807`) and the ledger's
    `EXISTS` filter (`invocation-ledger.ts:607`).
  - **Readers of stored bytes:** `prune-live-bloat`'s inventory.
  - **Live updates:** SSE `item_delta` sends counts only
    (`src/api/v2/live-stream.ts:196-202`), and the frontend refetches through
    the API.
- **The schema fast paths.**
  - `initSchema` returns early when `hasCurrentSchema` is true
    (`src/db/schema.ts:1045`).
  - `hasCurrentSchema` checks structures it lists by name (`:1149-1169`), for
    example the `source_ref` regex.
  - `ensureSchemaForRead` skips on `user_version` alone (`:1179`).

  New columns therefore need a version bump plus a `hasCurrentSchema` check.
- **Ownership.**
  - `initSchema` does not check ownership. CLI reads reach it through
    `src/cli/db.ts:16`.
  - The pre-transaction hooks `ensureTraceQualityExportStateFkFree` and
    `ensurePreV33RollbackBackup` run before the locked transaction
    (`schema.ts:1046-1052`).
  - `acquireRuntimeOwnership` refuses a process that already holds ownership
    (`src/runtime-ownership.ts:136-142`). `costs repair-codex-usage --apply`
    calls `initWriteDb` and then acquires ownership
    (`src/cli/commands/maintenance.ts:579-580`).
  - `amon database compact` always acquires ownership (`src/db/compact.ts:58`).
- **Probes run startup migrations on their target**
  (`scripts/verify/probe-worker.ts:372-375`). The raw probe connections
  (`probe-worker.ts:443,495,666`, `scripts/verify/readonly.ts:8`) replay
  recorded SQL. With a JavaScript seam they never need a registered function.

## Task Breakdown

### Task 0: Roll the forward schema guard out to both hosts

**Objective**

Satisfy SC-08 on every host before any later PR merges.

**Files**

- Modify: none. PR #336 (head f5ad442) carries the code; this task is
  deployment.

**Dependencies**

None.

**Assumptions Verified**

- In PR #336 `src/db/schema-version.ts`, `assertSchemaVersionSupported` throws
  `DatabaseSchemaTooNewError` when `user_version > DATA_SCHEMA_VERSION`, and
  `src/cli.ts` maps that error to exit 3.
- `tests/schema-forward-guard.test.ts` passes 7 of 7. Five of those cases
  were red before the guard existed. The CLI and maintenance cases also go
  red with the exit-code fix reverted.

**Implementation Steps**

1. After the maintainer merges #336, do the following on each host, checking
   `hostname -s` first:
   1. `git pull --ff-only` in the installed checkout;
   2. `pnpm build`;
   3. `amon service restart`.
2. Check the installed `dist/` on each host:
   1. in a `mktemp -d` directory, create a scratch store with
      `AGENTMONITOR_DB_PATH=<scratch> node dist/cli.js usage overview --json`
      and expect exit 0;
   2. set `PRAGMA user_version = 99` with the `sqlite3` CLI;
   3. rerun the command and expect exit 3;
   4. delete the directory.

**Verification**

- Run: `curl -s http://127.0.0.1:3141/api/health`
- Expect `startup.ready: true`, `build.stale: false` and `startup.error: null`
  on both hosts, plus exit 0 then exit 3 from the scratch check.

**Done When**

- Both hosts serve the guard build, and the scratch check behaves as expected
  on both.

### Task 1: Differential probe

**Objective**

Build the instrument that proves SC-03. It compares two builds on separate
copies of one read-only snapshot, so the result can be repeated and doesn't
depend on when the baseline was taken.

**Files**

- Create: `scripts/verify/reader-differential.ts`
- Modify: `scripts/verify/probe.ts` (register the readers probe and a
  readers-compare command in `scripts/verify/cli.ts`)
- Modify: `scripts/verify/probe-worker.ts`
- Test: `scripts/verify/probe.integration.test.ts`
- Modify: `docs/system/OPERATIONS.md` (Verification section)

**Dependencies**

Task 0.

**Assumptions Verified**

- `scripts/verify/probe.ts:76-86`: `hotspots` and `plans` already run the
  compiled app on a snapshot. `probe.ts:177` limits writes to CLI-made
  snapshots, and `probe-worker.ts:372-375` runs startup migrations on the
  target. That is why each run needs its own copy.

**Implementation Steps**

1. `verify probe readers --db <S>` copies S into its evidence directory and
   starts the compiled build of the checkout it runs from on the copy. To
   compare builds, run it from each build's worktree. It refuses a source with
   an uncheckpointed WAL and fails if S changed during the run. Requests carry
   explicit `date_from` and `date_to` parameters taken from S, so runs at
   different times compare equal; request-time `asOf` fields are left out. It records the SHA-256 and
   byte length of each output below. Raw outputs stay in the private evidence
   directory.
   - **Live items API.** For every session with items, call
     `GET /api/v2/live/sessions/:id/items`:
     - a forward walk with `cursor` at limits 1, 200 and 500;
     - a backward walk with `before`;
     - `tail`;
     - one call per `kinds` value.

     Record per-item digests keyed by item ID.
   - **Trace quality.** For every trace:
     - `GET /api/v2/trace-quality/traces`, `/traces/:id` and
       `/traces/:id/observations`, all pages.
   - **Trace summaries.** `session_trace_summary` rows, recorded before and
     after a forced rebuild of every session's summary on the copy.
   - **Analytics.**
     - `/analytics/headlines` (Codex tool outcomes), `/analytics/tools`,
       `/analytics/git-activity`, `/analytics/outcomes`,
       `/analytics/skills/health`, `/analytics/skills/daily` and
       `/analytics/friction`.
     - Per-session `/sessions/:id/git` and `/sessions/:id/friction`.
   - **CLI formatters.** The CLI session items output for a fixed sample of
     sessions, one per harness and kind mix.
   - **Maintenance previews.** Counts, digests and stored bytes from
     `amon database storage --detailed --json`, and the live-bloat inventory
     for all categories, taken with a fixed path so its digest compares across
     copies.
   - **Cost.** Live items `tail` and `before` latency, plus observations
     latency (p50 and p95 over 20 warm runs), on the largest session. Resync
     timing comes from the existing `verify probe resync`, run separately with
     each build.
2. `verify readers-compare <evidence-a> <evidence-b>` reports every mismatching
   output and item ID and exits non-zero on any mismatch. Stored bytes are the
   one allowed difference, and only in maintenance previews. It prints the
   latency ratio; SC-09's 2× cap is checked against it.
3. Integration test:
   - two runs of the same build compare equal;
   - a copy with one item's payload changed by a single byte is reported by
     item ID;
   - S's digest is unchanged after both runs.
4. Smoke run: on S, run the guard build against itself and expect zero
   mismatches. This also checks that the probe is deterministic.

**Verification**

- Run: `node --import tsx --test scripts/verify/probe.integration.test.ts`
- Expect the self-compare, the one-byte mutation case, and the unchanged
  digest of S to pass.

**Test Discovery Verified**

- `package.json:42` (`test:verify`) runs `scripts/verify/probe.integration.test.ts`
  by name, so the new cases there run in `pnpm test:verify`. If the probe gets
  its own test file, it must be added to that list. Execution is planned, not
  yet observed.

**Done When**

- A self-compare on S reports zero mismatches across 100% of item IDs and
  every listed consumer.
- The mutation test goes red without the comparer's item-level check.

### Task 2: v34 reference columns, frozen resolver v1, read seam, integrity probe

**Objective**

Before any production writer creates a reference:
- give every payload reader a resolution seam;
- pin resolver v1;
- convert a copy of S and prove reader equivalence on real data.

Covers SC-03, SC-04 (read side), SC-05 and EV-NEG-02/04.

**Files**

- Create: `src/live/item-resolver-v1.ts`. A self-contained frozen copy of
  block parsing, per-harness normalization, relabelling and inline-image
  stripping. Also `resolveItemRows(db, rows)` and the unavailable payloads.
- Create: `tests/codebase/item-resolver-frozen.test.ts`. Asserts that the
  resolver has no value imports (type-only imports are allowed) from
  `src/live/` (other than its own file), from `src/parser/`, or from
  `src/util/inline-images.ts`.
- Modify: `src/db/schema.ts`. Add the nullable columns ref_message_id,
  ref_block_index, ref_resolver, ref_payload_sha256 and ref_payload_bytes
  under the v34 step of `initSchemaLocked`, plus a `hasCurrentSchema` check
  for them. No rows are rewritten and no backup is needed (AGENTS.md:
  additive).
- Modify: `src/db/v2-queries.ts` (getSessionItems and the trace-quality
  source rows move to explicit pre-change column lists, plus the ref columns,
  then `resolveItemRows`; `gitToolCalls`), `src/skills/invocation-ledger.ts`
  (the correlated subquery keeps its exact filter and LIMIT 1 but returns
  si.id, whose ref columns are then fetched and resolved; a join would
  duplicate occurrences when two tool_result items share a tool_use_id,
  because idx_si_source_item_id is not unique) and
  `src/db/live-bloat-codex-twins.ts`.
- Modify: `scripts/verify/probe.ts` and `scripts/verify/probe-worker.ts`. Add
  `item-integrity`, with a `--convert-copy` mode.
- Test:
  - `tests/item-resolver.test.ts` (golden fixtures);
  - `tests/item-resolution-readers.test.ts`;
  - `tests/v2-live-schema.test.ts` (column list);
  - `tests/schema-migrations.test.ts`;
  - every test that hard-codes `user_version` 33 switches to
    `DATA_SCHEMA_VERSION` (for example `tests/cli-e2e.test.ts` and
    `tests/cost-backfill.test.ts`).

**Dependencies**

Task 1.

**Assumptions Verified**

- See Map Before You Cut for the schema fast paths and the reader sites.
- `src/live/projector.ts:495` applies `stripInlineImages`, and
  `src/live/normalize.ts:158` reads `block.thinking`. Resolver v1 copies both
  (SC-05).

**Implementation Steps**

1. **Resolver v1.**
   - Signature: `(message row, block index, kind)` → payload string.
   - It reproduces today's pipeline with capture on.
   - Unavailable payloads:
     - `source_message_missing` when the message is absent or in another
       session;
     - `unknown_resolver` when `ref_resolver` is not one this build knows;
     - `payload_mismatch` when the resolved bytes don't match
       `ref_payload_sha256` (first 16 hex characters of the SHA-256) and
       `ref_payload_bytes`.
2. **Read seam.** `resolveItemRows` takes rows that carry the ref columns:
   - inline rows (`ref_message_id IS NULL`) pass through untouched;
   - for the rest, it fetches the referenced messages and replaces
     `payload_json`. Whole-session readers fetch by `session_id`; other
     readers chunk their ID lists below SQLite's bound-parameter limit. The
     cache lives only for that call;
   - it never drops or reorders rows, so `getSessionItems` paging (a `total`
     from the base table, cursors as item IDs) is unchanged;
   - it strips the ref columns from what it returns, so API row shapes don't
     change.

   Readers that `json_extract` on the base table keep doing so. The fields
   kept inline in every reference row are: `call_id`, `tool_use_id`,
   `outcome`, `otel_event_name`, `item_type`, `tool_name`, `is_error`,
   `output_bytes`.
3. **v34.** Add the columns and the `hasCurrentSchema` check. Both
   `ensureSchemaForRead` and `initSchema` bring a v33 store to v34 through the
   existing path, so a CLI read in the deploy window works. It may upgrade
   the store while a guard-build server keeps running. That's harmless: the
   change is additive, and the guard checks only at open. The old server's
   `SELECT *` responses gain NULL ref fields until it restarts.
   - Rolling back to the guard build, documented in OPERATIONS, requires both
     of these:
     - `user_version = 34`;
     - `SELECT COUNT(*) FROM session_items WHERE ref_message_id IS NOT NULL`
       returns 0.

     Only then does `PRAGMA user_version = 33` make the store readable by the
     guard build again. Otherwise the procedure refuses and points to
     restoring `rollback.db`, because the guard build would serve partial
     inline payloads as if they were whole.
4. **Golden fixtures** pin resolver v1's output for:
   - every transcript-backed kind;
   - two identical blocks in one message;
   - a dropped empty block before a kept one;
   - a receipt whose ordinal differs from its block index;
   - Codex and Antigravity-SQLite inline base64 images;
   - an Antigravity `thinking` block.

   A further test checks that `json_extract` of each inline key on a reference
   row's base payload equals the same key on its resolved payload.
5. **`item-integrity`**, read-only. For every transcript-backed item it finds
   the source block, runs resolver v1, and reports:
   - the would-convert count;
   - the left-inline count by reason: no block, mismatch, redacted, below the
     size threshold;
   - the removable share of payload bytes.

   With `--convert-copy <dir>` it copies S and writes verified references
   into that copy at v34.
6. **Real-data equivalence.** Run `readers` with the Task 2 build on a
   converted copy, and with the guard build on a plain copy, then compare.
   This exercises the seam on every reference-eligible item before Task 3
   exists.

**Verification**

- Run:
  `node --import tsx --test tests/item-resolver.test.ts tests/item-resolution-readers.test.ts tests/codebase/item-resolver-frozen.test.ts tests/v2-live-schema.test.ts`
- Expect the golden fixtures and the frozen-import check to pass, and every
  reader to return the inline bytes for a synthetic reference row.
- Run: `pnpm --silent verify probe item-integrity --db <copy of S> --json`
- Expect the removable share to meet SC-09's table floor. This is the stop
  gate.
- Run: `pnpm --silent verify readers-compare <merge-base-plain> <task2-converted>`
- Expect zero mismatches.

**Test Discovery Verified**

- `package.json:19` runs `tests/*.test.ts tests/codebase/*.test.ts`, so the
  new files fall under those globs. Execution is planned, not yet observed.

**Done When**

- The converted copy's differential reports zero mismatches over 100% of item
  IDs.
- Each failure case returns its unavailable payload with HTTP 200:
  - a missing message (EV-NEG-02);
  - an unknown resolver version;
  - a hash mismatch.
- A temporary mutation inside `src/live/item-resolver-v1.ts` fails the golden
  fixtures (EV-NEG-04).
- A one-time parity test runs the current adapters and resolver v1 over the
  golden corpus and asserts byte equality, which proves the frozen copy was
  transcribed faithfully. It is expected to break when the adapters change
  later; resolver v2 then replaces it.
- `item-integrity` meets the SC-09 table floor. Otherwise stop and revisit the
  design with the maintainer.

### Task 3: Reference-row writers and the v35 conversion

**Objective**

Write new transcript items as reference rows, convert existing items once
under runtime ownership, and keep references intact through every path that
deletes or moves data. Covers SC-01, SC-02, SC-04, SC-06, SC-07 and SC-09.

**Files**

- Depends on: src/db/schema-version.ts from #336, where DATA_SCHEMA_VERSION
  becomes 35
- Modify: `src/db/schema.ts`:
  - the ownership gate;
  - `ensurePreV35RollbackBackup`;
  - the v35 conversion at the end of `runDataMigrations`;
  - `ensureSchemaForRead` reading a v34 store without converting it.
- Modify: `src/runtime-ownership.ts` (a check that this process already holds
  ownership)
- Modify: `src/live/projector.ts` (insertProjectedItem takes an optional
  reference) and the three adapters (pass the message ID and block index)
- Modify: the deletion and move paths listed in the map, only where a test
  shows a reference can dangle
- Modify: `docs/system/ARCHITECTURE.md`, `docs/system/OPERATIONS.md` and
  `docs/project/BACKLOG.md`
- Test:
  - `tests/reference-rows-writers.test.ts`;
  - `tests/reference-rows-migration.test.ts`;
  - `tests/helpers/migration-kill-child.ts`;
  - `tests/schema-forward-guard.test.ts`.

**Dependencies**

Task 2 merged and deployed, with its stop gate passed.

**Assumptions Verified**

- See Map Before You Cut for the ownership and hook order, and for the single
  watcher transaction.

**Implementation Steps**

1. **Writers.** When `user_version >= 35`, the adapter passes
   `(message id, block index)`. Message IDs are looked up by
   `(session_id, ordinal)` after `insertParsedSession` in the same
   transaction. `insertProjectedItem` runs resolver v1 on the block and
   compares its output with the adapter's own payload:
   - **Equal**, with capture on for the item's field: keep the inline keys in
     `payload_json`, and set the ref columns and the payload hash and length.
   - **Otherwise:** write the item inline. Mismatches are counted, which
     signals normalizer drift that needs resolver v2.
2. **Ownership gate.** The order inside `initSchema` when a v35 conversion is
   pending:
   1. **Gate.** If this process already holds ownership, proceed. If another
      live owner exists, refuse with an error saying the server will migrate
      (EV-NEG-03). Otherwise acquire ownership.
   2. Write and validate the rollback backup (EV-REC-02).
   3. Run the locked transaction.
   4. Release ownership in `finally`, if the gate acquired it.

   Exceptions:
   - `:memory:` stores and stores with no transcript items skip both the gate
     and the backup.
   - A store below v33 takes one backup only, not one per version.
   - `initSchema` and `runDataMigrations` take a target version.
     `ensureSchemaForRead` returns early at v34 or above, and otherwise
     upgrades only to v34. CLI reads therefore never convert, even on a v33
     store with no owner. Test: a CLI read on a v33 store with no owner ends
     at v34 and writes no `rollback.db`.
3. **Conversion.** Inside `runDataMigrations`, after every older step:
   1. convert each item whose resolver v1 output matches its stored payload
      byte-for-byte;
   2. count converted, left-inline and failed items, and print the counts and
      the duration;
   3. set `user_version = 35`.
4. **Integrity paths (SC-04).** For each path in the map, write a test that
   runs it on a session holding reference rows, then asserts that
   `item-integrity` finds zero dangling references and zero hash mismatches:
   - append;
   - tail rewrite;
   - full reset;
   - a reset to a foreign stream;
   - Codex reconcile and twin removal;
   - each `prune-live-bloat` category;
   - `prune-codex-fragments`;
   - session clear.

   Fix only the paths that fail.
5. **Test mechanisms.**
   - **EV-REC-01:** a child process runs the migration. A TEMP trigger on the
     `session_items` update calls a registered function that sends SIGKILL to
     the child after N rows. The parent then reopens the store and asserts
     that it is at v34 with every payload unchanged.
   - **EV-CON-01:** a child process runs the watcher on a growing transcript
     while the parent reads in both cursor directions over a separate
     connection.
   - **Growth ratio:** run `verify probe resync` on a fixed sample of raw
     transcripts per harness into a scratch store with each build, then
     compare new item bytes with new message bytes.
6. **Measurement.** On a copy of S, run:
   - the migration, recording its duration;
   - `readers` against the merge-base baseline on a plain copy. That build
     includes Task 2, which is a valid pre-conversion baseline because a
     plain copy holds no references;
   - `amon database compact`;
   - `amon database storage --detailed --json`;
   - `item-integrity`.

**Verification**

- Run:
  `node --import tsx --test tests/reference-rows-writers.test.ts tests/reference-rows-migration.test.ts`
- Expect EV-REC-01/02/03, EV-CON-01/02, EV-LEG-01/03 and EV-NEG-01..03 to
  pass, along with the gate's own tests:
  - a refused CLI leaves `rollback.db` untouched;
  - `initWriteDb` followed by repair `--apply` works on a v34 store;
  - `initSchema` on `:memory:` creates no lock file.
- Run: `pnpm --silent verify readers-compare <merge-base-plain> <task3-migrated>`
- Expect zero mismatches, and a latency ratio of 2 or less.
- Run: `pnpm --silent verify probe item-integrity --db <migrated copy> --json`
- Expect zero dangling references, zero hash mismatches and zero failed
  verifications.

**Test Discovery Verified**

- Same globs as Task 2. Execution is planned.

**Done When**

- On a copy of S, after migration and compaction:
  - `session_items` table pages are at least 60% smaller and the file at
    least 10% smaller;
  - the migration takes 5 minutes or less;
  - live items `tail` and `before` pages take 300 ms or less at p95 and no
    more than 2× the baseline, and resync timing stays within 2× of the
    baseline;
  - new item bytes stay under 15% of new message bytes;
  - the differential reports zero mismatches.
- The Task 2 build refuses a v35 store (EV-LEG-02).

### Task 4: Roll out the migration on each host

**Objective**

Migrate each host's store safely and confirm the result.

**Files**

- Modify: none. This is operations work, and its evidence goes in Task 3's PR.

**Dependencies**

Task 3 merged by the maintainer. Task 0 and Task 2 deployed on both hosts.

**Implementation Steps**

1. Per host, checking `hostname -s` first:
   1. check that at least 3× the store size is free;
   2. take a snapshot and run `item-integrity` on it, confirming the store
      meets the SC-09 floor;
   3. delete the snapshot.
2. Run the rollout while no harness sessions are active; OTEL exports during
   the boot migration are lost.
3. `git pull`, `pnpm build`, `amon service restart`. Watch stderr for the
   counts and the duration.
4. Check `/api/health`, run `item-integrity` read-only on the installed store,
   and spot-check one session per harness in `/app/`.
5. Compact:
   1. `amon service stop`;
   2. `amon database compact --backup <private path>`;
   3. `amon service start`.
6. Delete `backups/rollback.db` and the compact backup once health and data
   are verified.

**Verification**

- Run: `curl -s http://127.0.0.1:3141/api/health`
- Expect ready, not stale, and no error.
- Run: `pnpm --silent verify probe item-integrity --json`
- Expect zero dangling references and zero hash mismatches.

**Done When**

- Both hosts are on v35 with zero dangling references and zero mismatches,
  and their rollback copies are removed.

## Risks And Mitigations

- **Items written by older code may not match resolver v1 often enough to
  reach the floor.**
  - Signal: Task 2's `item-integrity` share of removable bytes.
  - Mitigation: Task 2 stops before any writer or conversion exists. Options
    then are a resolver v0 for the older shapes, or re-projecting those
    sessions from their stored messages.
- **Resolving at read time may push readers over budget**, including the
  trace summary rebuild after every sync.
  - Signal: the Task 3 latency and resync ratios.
  - Mitigation: batched message fetches, with a cache scoped to one call. If
    still over budget, store references only above a size threshold.
- **A later normalizer change may diverge from frozen resolver v1.**
  - Signal: the writer's mismatch count, and `item-integrity` showing
    left-inline items with reason "mismatch".
  - Mitigation: those items stay inline, so they cost space, not correctness.
    Add resolver v2 with a `DATA_SCHEMA_VERSION` bump.
- **A future writer may bypass `insertProjectedItem`.**
  - Signal: `item-integrity` reports dangling references or hash mismatches.
  - Mitigation: the per-row hash turns any wrong content into an explicit
    unavailable payload.
- **v35 is one-way.**
  - Signal: a post-deploy defect.
  - Mitigation: restore `backups/rollback.db` (losing events received since)
    and reinstall the Task 2 build.

## Verification Matrix

| Requirement | Proof command | Expected signal |
| --- | --- | --- |
| Guard on every host (SC-08) | Task 0 scratch-store check | Exit 0, then exit 3, on both hosts |
| Readers equivalent (SC-03) | `pnpm --silent verify readers-compare <baseline> <candidate>` | Zero mismatches in Task 2 (converted copy) and Task 3 (migrated copy) |
| Resolver stable (SC-05) | `node --import tsx --test tests/item-resolver.test.ts tests/codebase/item-resolver-frozen.test.ts` | Golden fixtures pass; mutations fail them; no shared imports |
| Integrity (SC-04) | `pnpm --silent verify probe item-integrity --json` | Zero dangling references and zero hash mismatches |
| Migration safety (SC-07) | `node --import tsx --test tests/reference-rows-migration.test.ts` | EV-REC-01/02, EV-NEG-03, EV-LEG-01 and the gate tests pass |
| Storage and cost (SC-09) | `amon database storage --detailed --json` and the `readers-compare` latency ratio | At least 60% fewer table pages; at least 10% smaller file; 300 ms p95 or less; 2× or less |

## High-Risk Readiness

### Traceability

| Contract ID | Task | Proof |
| --- | --- | --- |
| SC-01 | Task 3 | `node --import tsx --test tests/reference-rows-writers.test.ts` |
| SC-02 | Task 3 | `node --import tsx --test tests/reference-rows-writers.test.ts` |
| SC-03 | Task 1, Task 2, Task 3 | `pnpm --silent verify readers-compare <baseline> <candidate>` |
| SC-04 | Task 2, Task 3 | `pnpm --silent verify probe item-integrity --json` |
| SC-05 | Task 2 | `node --import tsx --test tests/item-resolver.test.ts` |
| SC-06 | Task 3 | `node --import tsx --test tests/reference-rows-writers.test.ts` |
| SC-07 | Task 3, Task 4 | `node --import tsx --test tests/reference-rows-migration.test.ts` |
| SC-08 | Task 0 | `node --import tsx --test tests/schema-forward-guard.test.ts` plus the Task 0 host check |
| SC-09 | Task 2, Task 3, Task 4 | `amon database storage --detailed --json` on the migrated copy |
| EV-NEG-01 | Task 3 | `node --import tsx --test tests/reference-rows-writers.test.ts` |
| EV-NEG-02 | Task 2 | `node --import tsx --test tests/item-resolution-readers.test.ts` |
| EV-NEG-03 | Task 3 | `node --import tsx --test tests/reference-rows-migration.test.ts` |
| EV-NEG-04 | Task 2 | `node --import tsx --test tests/item-resolver.test.ts` |
| EV-REC-01 | Task 3 | `node --import tsx --test tests/reference-rows-migration.test.ts` |
| EV-REC-02 | Task 3 | `node --import tsx --test tests/reference-rows-migration.test.ts` |
| EV-REC-03 | Task 3 | `node --import tsx --test tests/reference-rows-writers.test.ts` |
| EV-CON-01 | Task 3 | `node --import tsx --test tests/reference-rows-writers.test.ts` |
| EV-CON-02 | Task 3 | `node --import tsx --test tests/reference-rows-migration.test.ts` |
| EV-LEG-01 | Task 3 | `node --import tsx --test tests/reference-rows-migration.test.ts` |
| EV-LEG-02 | Task 0, Task 3 | `node --import tsx --test tests/schema-forward-guard.test.ts` |
| EV-LEG-03 | Task 2, Task 3 | `pnpm --silent verify readers-compare <baseline> <candidate>` |

### Capability And Authority Map

| Actor | Allowed | Forbidden | Effective-runtime proof |
| --- | --- | --- | --- |
| Server runtime (owner) | Takes the rollback backup and runs the v35 conversion at boot | Converting without a validated backup | `tests/reference-rows-migration.test.ts` (EV-REC-02), and the boot stderr on each host |
| CLI process while a server owns the store | Reads v34 without converting | Converting, or writing `rollback.db` | `tests/reference-rows-migration.test.ts` (EV-NEG-03, the refused CLI leaves `rollback.db` untouched) |
| CLI write with no live owner | Acquires ownership, backs up, converts, releases | Converting without ownership | `tests/reference-rows-migration.test.ts` |
| CLI repair that already holds ownership | Proceeds without acquiring again | Refusing itself | The `initWriteDb` plus repair `--apply` test |
| Older build (guard or Task 2) | Copying a newer store with `database backup` | Opening it for reads or writes | `tests/schema-forward-guard.test.ts` and the Task 0 host check |
| Verify probes | Writing to their own copies of S; reading the installed store read-only | Writing S or the installed store | The Task 1 test that S's digest is unchanged; `item-integrity` uses `openReadOnlyDb` |

### Side Effects And Failure Windows

| Effect | Before | After | Recovery |
| --- | --- | --- | --- |
| v34 columns | v33 | v34 with NULL ref columns, in one transaction | Additive. To roll back: `PRAGMA user_version = 33` (documented) |
| Gate and rollback backup | v34, ownership not held | Ownership held, validated `rollback.db` | A failure before the transaction leaves the store untouched; ownership is released in `finally` |
| v35 conversion | v34 with inline payloads | v35 with reference rows, in one transaction | A crash rolls back to v34; the next owner boot retries (EV-REC-01) |
| Transcript sync | Old messages and items | New messages and items, in one transaction | A failure leaves neither; the next sync converges (EV-REC-03) |
| Host compaction | Migrated store, service stopped | Compacted store | `amon database compact` takes its own validated backup |

### Evidence Lifecycle

| Evidence | Trusted producer | Created | Claim | Consumers | Freshness |
| --- | --- | --- | --- | --- | --- |
| Snapshot S | `verify probe snapshot` | After Task 0 | The installed store at one point in time | Every `readers` and `item-integrity` run, through copies | Never written; its digest is checked by the Task 1 test; deleted after Task 3 |
| Baseline run | `verify probe readers` with the candidate's merge-base with `main`, built in its own worktree, on a fresh copy of S | Each compare, with no stored baseline | Pre-change consumer outputs and latency | `readers-compare` | Rerun beside every candidate, so builds merged in between appear on both sides |
| `item-integrity` report | `verify probe item-integrity` | Task 2, Task 3, Task 4 | Removable share, dangling count, mismatch count | The Task 2 stop gate, Task 4 rollout | Valid for that store only |

### Consumer Closure

- The new ref columns:
  - **Producers:** `insertProjectedItem` (Task 3), the v35 conversion, and
    `item-integrity --convert-copy` (copies only).
  - **Readers:** `resolveItemRows` and `item-integrity`.
  - **Readers deliberately on the base table:** `prune-live-bloat`'s
    inventory and the `json_extract` readers (inline keys listed in Task 2).
  - **Must not leak:** `resolveItemRows` strips the ref columns, and the
    former `SELECT *` readers use explicit column lists.
- **Transitional invariant between Task 2 and Task 3:** on production stores
  the ref columns are always NULL, so every reader passes inline payloads
  through.

### Lifecycle And Compatibility

| Build | v33 store | v34 store | v35 store |
| --- | --- | --- | --- |
| Guard build | Normal | Refused (documented rollback: set the version to 33) | Refused |
| Task 2 build | Upgrades to v34 (additive) | Normal | Refused |
| Task 3 build | Upgrades to v34; converts to v35 under the gate | Owner converts; CLI reads read as v34 | Normal |

- **Partial rollout:** each host stays on its current build until its own
  task. Hosts never share a store.

### Execution Hooks

- `initSchema` runs on every boot and from CLI write commands.
  `ensureSchemaForRead` reaches it below v34.
- The order inside `initSchema`:
  1. the guard (#336);
  2. `ensureTraceQualityExportStateFkFree`;
  3. the v35 ownership gate;
  4. one rollback backup, covering pre-v33 or pre-v35 work;
  5. the locked transaction;
  6. release.

  The gate runs before the backup, so a refused process never writes
  `rollback.db`.

### Capability Stop Gates

- Task 0: each host's installed `dist/` refuses the scratch store.
- Task 2: the removable share on S meets the SC-09 table floor, and the
  converted-copy differential is zero, before writers or the conversion are
  built.

### Readiness Review

- Deterministic validation: passed
- Adversarial critique: complete
- Closure critique: complete
- Blocking findings: none

The adversarial critique raised 16 findings, 4 of them blocking. The closure
critique confirmed those 4 closed, then raised 1 new blocking finding (the
ledger subquery must not become a join) and 5 non-blocking ones. All are
addressed above.

## Outcome

Complete on 2026-12-08. Tasks 0 to 3 shipped as #336, #340, #342 and #343;
Task 4 ran on both hosts the day #343 merged.

- Every reference resolves on both stores after the upgrade and again after
  compaction: zero unresolved and zero hash mismatches.
- The boot conversion took a few seconds on each host. Item payload bytes fell
  96% and 95%; after compaction the database files were 18% and 24% smaller.
- Between 0.002% and 0.005% of items stay inline because resolver v1 does not
  reproduce them (`mismatch` and `no_block`).
- The integrity probe could not find the installed store behind a pnpm 11
  `amon` shim; it now reads the shim's `cmd-shim-target` line.
