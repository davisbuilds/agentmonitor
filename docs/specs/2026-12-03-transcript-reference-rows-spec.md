---
date: 2026-12-03
author: Claude
topic: transcript-reference-rows
stage: spec
status: reference
source: conversation
risk_profile: high
readiness: ready
---

# Wave C: Transcript Reference Rows Spec

Shipped as schema v35 (#336, #340, #342 and #343) and rolled out on both
hosts on 2026-12-08. This spec stays the contract for item references: their
resolver versions, the integrity invariant and the reader equivalence rule.
[ARCHITECTURE](../system/ARCHITECTURE.md) summarizes the current storage model.

## Problem

AgentMonitor keeps its own normalized copy of every transcript it ingests, so
history survives after a harness deletes or moves its raw files. On one store,
a quarter of the Claude sessions held in the session browser no longer have a
raw transcript on disk. That copy is `messages`, which full-text search, pins,
and most analytics read. For sessions whose live items are projected from
stored messages, the live projection stores the same content a second time in
`session_items.payload_json`, re-encoded one item per content block. Those
integration modes are `claude-jsonl`, `codex-jsonl`, `antigravity-transcript`,
and `antigravity-sqlite`.

Measured on a snapshot of one store on 2026-12-03:

- `messages` and `session_items` are each about a fifth of the database file.
  For each transcript-backed mode, item payload bytes are within 6% of that
  mode's message bytes.
- A 4,000-item random sample found every string of every transcript-backed
  item payload verbatim in the same session's messages. Two controls returned
  0%: OTEL-only items against their (empty) messages, and Claude items against
  an unrelated session's messages.
- Transcript-backed item payloads are about 15% of the file and about three
  quarters of the `session_items` table. A third of those bytes come from
  sessions started in the last 30 days, so the duplicate grows with use.
- Items with no transcript behind them (OTEL and hook summaries) are under 2%
  of item payload bytes.

## Contract

When this ships:

- A transcript-backed `session_items` row stores its identity, kind, status,
  ordering, and small structured fields inline, plus a versioned reference to
  the message content block its text comes from, instead of a copy of that
  text.
- Every reader receives byte-identical `payload_json` text to what it receives
  today.

It is verified when:

- a differential check over every item of a migrated snapshot shows each
  item's `payload_json`, as `GET /api/v2/live/sessions/:id/items` returns it,
  byte-identical to the pre-migration build's for the same item ID;
- `amon database storage --detailed --json` on that snapshot, after
  `amon database compact`, reports the `session_items` table (excluding its
  indexes) at least 60% smaller and the database file at least 10% smaller;
- `pnpm test` covers the reference integrity invariant, resolver stability, and
  migration and guard behavior.

## Success Criteria

- **SC-01 — Reference rows.** An item projected from a stored message content
  block keeps its row, `id`, `kind`, `status`, `ordinal`, `turn_id`,
  `source_item_id`, and `created_at`. It also keeps inline every structured
  field that readers filter or join on in SQL (for example `call_id`,
  `tool_name`, `is_error`, `item_type`, outcome, receipt timing, output byte
  counts). For its large text (message text, reasoning, instructions, tool
  input, tool output) it records:
  - the message ID;
  - the content block index (stored explicitly, never derived from the item
    ordinal, since empty blocks are filtered and receipts take the turn's item
    count);
  - a resolver version.

  Text shorter than its reference stays inline.
- **SC-02 — Inline payloads where no message backs the item.** These items keep
  their full inline payload exactly as today:
  - items with no source message block (OTEL and hook summaries, status
    changes);
  - items whose source block cannot be identified;
  - items whose resolved text would not reproduce the stored payload
    byte-for-byte;
  - items written while a live capture setting redacted them.

  A later change to the capture settings never reveals content that was
  redacted when the item was written, and never hides content that was
  captured.
- **SC-03 — Reader equivalence.** On a migrated store every consumer returns
  the same result as the pre-migration build on the same snapshot:
  - the live items API (all of `cursor`, `before`, `tail`, `limit`, `kinds`),
    byte-identical `payload_json`;
  - trace-quality observations (`amon artifacts` and the v2 observations
    route), including `input_hash`, `output_hash`, `input_summary`,
    `output_summary`, `redacted`, and coverage flags;
  - `session_trace_summary` rows;
  - Codex tool outcomes per agent;
  - Git tool-call attribution, including its process-ID, yielded-cell, and
    Antigravity non-zero-exit matching over payload text;
  - the skill invocation ledger, including the Antigravity shell-command
    non-zero-exit exclusion;
  - friction signals;
  - the CLI session formatters.

  Storage maintenance previews (`prune-live-bloat`, Codex twin detection,
  including when invoked through `amon database storage --detailed` on a
  read-only connection) keep their counts and digests and continue to report
  stored bytes. Codex twin parity comparison resolves reference-row payloads
  when comparing rollout items against import twins, and read-only openers
  handle both pre-migration and migrated schemas. Resolved bytes appear only
  in the integrity probe.
- **SC-04 — Reference integrity.** On a store this build has written, every
  reference resolves to an existing block of a message in the same session,
  and resolving it with its recorded resolver version reproduces the item's
  stored-payload text. None of these leaves a dangling or mis-resolving
  reference:
  - a transcript re-sync (append, rewrite of a changed tail, full reset);
  - a reset to a foreign projected stream;
  - Codex rollout reconciliation, twin removal, and retired-alias merges;
  - `prune-live-bloat` categories;
  - session deletion paths.

  The `(message_id, block_index)` pointer is a soft reference (consistent with
  `tool_calls.message_id` and `pinned_messages.message_id`), enforced
  transactionally rather than through a SQL `FOREIGN KEY` or `ON DELETE CASCADE`,
  since transcript re-sync deletes replaced `messages` before replacing their
  `session_items` in the same transaction and `prune-live-bloat` asserts exact
  deleted row counts.

  A reference that fails to resolve anyway reads as an explicit unavailable
  payload (`{"unavailable":true,"reason":"source_message_missing"}`), never as
  another message's content and never as a request error.
- **SC-05 — Resolver stability.** A resolver version's output for a given block
  is byte-stable for the life of the stores that use it. Resolver v1 reproduces
  today's stored item payloads, including applying `stripInlineImages`
  (matching `projector.ts`, because the Codex and Antigravity-SQLite parsers do
  not strip inline images when writing `messages.content`) and reading
  Antigravity's `block.thinking` field alongside `block.text`. A change to
  normalization, relabelling (developer or system to instructions), privacy
  transforms, or image stripping that would alter a resolved payload must
  introduce a new resolver version and re-project the affected sessions from
  their stored `messages`, not from raw files, which may no longer exist. The
  old version stays resolvable until no row references it. Golden fixtures pin
  each resolver version's output.
- **SC-06 — One transaction per transcript projection.** A transcript sync
  writes its messages and their reference rows in the same transaction. No
  reader, live SSE update, or concurrent watcher or auto-import sync observes:
  - a reference to an uncommitted message;
  - a committed message whose items still reference replaced blocks.
- **SC-07 — Migration of existing stores.**
  - **Ownership.** One versioned migration converts existing transcript-backed
    items, and only a process that holds runtime ownership of the store runs
    it. A CLI command that finds the migration pending while another process
    owns the store refuses with an error and does not migrate.
  - **Backup.** Under that ownership it first writes an automatic, validated
    rollback backup at the fixed rollback path. If the backup fails, startup
    fails with the reason and the store is untouched.
  - **Verification.** It converts an item only after its resolved payload is
    verified byte-identical to the stored payload; otherwise the item stays
    inline.
  - **Atomicity.** It commits atomically with the schema version: an
    interrupted migration leaves the store on the previous version with every
    payload intact.
  - **Reporting.** It reports converted, left-inline, and failed-verification
    counts and its duration.
  - **Duration.** On the measured snapshot it completes within 5 minutes.
    Health is unavailable during that one boot, as with earlier boot
    migrations, and the duration is recorded in the PR evidence.
  - **No early reference rows.** No writer creates a reference row in a store
    whose schema version is below the reference-row version.
- **SC-08 — Forward schema guard, shipped first.** A build that predates the
  migration and changes no schema version refuses any store whose data schema
  version is newer than it understands, and reports the mismatch. The refusal
  covers server startup, schema initialization for reads and writes, and every
  read-only or maintenance opener. That build is deployed to every host before
  the migration ships, and the migration's release checks each host's
  installed build for the guard.
- **SC-09 — Storage and read cost.**
  - **Table and file.** On a snapshot of a real store, after migration and
    compaction, the `session_items` table pages (excluding indexes, by
    `dbstat`) shrink at least 60% and the database file at least 10%.
  - **Growth.** Over a replayed corpus of real transcripts, newly written item
    payload bytes are under 15% of the newly written message bytes.
  - **Read latency.** A live items page (`tail` and `before`, limit 200) on the
    largest session in the snapshot returns within 300 ms at p95 warm, and no
    slower than twice the pre-migration time.

## Evaluation

- **Differential equivalence.**
  - Take a snapshot immediately before migration and record every SC-03
    consumer output, then migrate the snapshot and record them again.
  - The live items comparison covers every item ID, not a sample, plus a page
    walk in both directions with each cursor form.
  - Outputs must be 100% byte-equal with zero exceptions.
- **Non-degenerate floor.** The differential snapshot must contain:
  - at least one item of every transcript-backed kind;
  - OTEL-only items and items with a NULL `turn_id`;
  - Codex receipts, both with output captured and with it suppressed by the
    capture setting;
  - Antigravity shell calls on both sides of the non-zero-exit check;
  - payload text that the Git process-ID and yielded-cell matchers hit;
  - a capture-disabled fixture whose redacted items stay redacted after
    capture is re-enabled.
- **Edge reference behavior.** Fixtures cover:
  - an empty session;
  - a message whose blocks normalize to no items;
  - two identical blocks in one message (each item resolves to its own block);
  - receipts whose ordinal is not their block index;
  - a transcript whose earlier message changes so the projection resets;
  - a Codex session that holds both OTEL and transcript items;
  - a Codex or Antigravity-SQLite message containing base64 inline image data
    (resolver v1 strips inline images identically to pre-migration output);
  - an Antigravity thinking block using the `thinking` field.
- **Integrity probe.** A repeatable check on a store or snapshot reports:
  - dangling references (expected zero) and stale-resolver references;
  - left-inline counts by reason;
  - stored versus resolved payload bytes.

  It also measures SC-09's growth ratio on a replayed corpus.
- **Storage, latency, and migration timing.** Measure on the same snapshot
  before and after migration plus compaction:
  - `amon database storage --detailed --json`;
  - the live items page latency;
  - the migration's duration.

## Scope

### In Scope

- The forward schema guard (SC-08), as its own earlier release.
- Reference rows for transcript-backed items of all four integration modes,
  on the write path and through a one-time migration of existing stores.
- Read-time resolution with versioned, byte-stable resolvers for every
  consumer in SC-03.
- The reference integrity invariant across re-sync, reset, reconciliation,
  pruning, and deletion.
- Docs: ARCHITECTURE (storage model, reader contract), OPERATIONS (guard,
  migration, rollback, integrity probe), and BACKLOG reconciliation.

### Out of Scope

- Any change to `messages`, its search index, pins, or the
  `/api/v2/sessions/*` transcript contract. `messages` stays the canonical
  transcript copy.
- Codex interruptions (`<turn_aborted>` read-time recognition) and Codex
  inter-agent messages (`response_item/agent_message`). Both are tracked in
  `BACKLOG.md` as separate PRs — interruptions as a small standalone change,
  and inter-agent messages sequenced after Wave C so new inter-agent rows write
  as reference rows without coupling an ordinal-shifting re-sync, pin
  remapping, and UI role changes into this storage migration.
- `tool_calls` storage. Claude and Antigravity `input_json` duplicates message
  blocks, but Codex `input_json` does not, and its readers aggregate it in SQL.
  A later schema migration removes its never-written output columns; results
  remain owned by messages and live item projections.
- Storing transcript content outside the database, or relying on harness raw
  files as the archive.
- Single-parse convergence of event import and transcript sync, Codex archived
  rollout discovery, watcher checkpoint hashing, and Monitor aggregate caching.

## Assumptions And Constraints

- Measurements come from one store. Other hosts' stores are re-measured during
  rollout, and the SC-09 floors are checked on each before apply.
- Items are rebuilt from messages within one transcript sync today, so a
  reference to `(message id, block index)` is stable for the life of that
  projection. A re-sync that rewrites messages rewrites their items in the
  same transaction.
- Capture settings already shape what is stored. Redaction is applied when
  items are written, and the Codex tool-output preview is applied when
  messages are written. This wave does not move redaction to read time.
- Boot migrations run before the server binds, as the pre-v33 migration did.
- The repository is public: evidence in docs and PRs uses ratios and row
  classes, not host-specific absolute sizes or identifiers.

## Open Questions

- None blocking. Whether `messages` should ever stop being the archive (for
  example, if harness retention became guaranteed) is a separate direction
  question, excluded above.

## Authority And Safety

- **Server runtime and watcher.**
  - May: write messages and their reference rows only inside one sync
    transaction coordinated by the sync coordinator.
  - May not: write a reference to a block not written or verified in the same
    transaction; reference a block with a resolver version other than the
    current one; convert an inline redacted or summary item into a reference.
- **Startup migration.** It runs only under runtime ownership of the store.
  - May: rewrite `session_items.payload_json` and the reference fields, only
    after the validated rollback backup succeeds, inside one transaction that
    also advances the schema version, and only for items whose resolved
    payload is byte-identical to the stored payload.
  - May not: delete items or messages; change item IDs, kinds, ordering, or
    timestamps; proceed when the backup fails.
- **CLI commands other than the runtime.** May not run the migration against a
  store another process owns; they refuse with an error.
- **Storage maintenance CLI** (`prune-live-bloat`, Codex twin removal,
  `compact`): keeps its existing ownership and digest rules. Any removal of
  messages also removes or rewrites the items that reference them, in the same
  transaction.
- **Readers.** May resolve references only within the item's own session, with
  the item's recorded resolver version. They never return content from
  another session or block, and they treat an unresolvable reference as the
  explicit unavailable payload.
- **Older builds.** Builds with the guard refuse a migrated store (SC-08).
  Builds that predate the guard are contained by the release check and by the
  documented rollback: restore the pre-migration backup before running an
  older build.
- **Invariant across partial failure, retry, and recovery.** At every
  committed state, each item holds either its full inline payload or a
  reference that resolves, with its recorded resolver version, to text
  byte-identical to that payload.

## Evaluation Scenarios

- **EV-NEG-01 (SC-02).** With prompt, reasoning, or tool-argument capture
  disabled, a transcript sync stores redacted items inline. Re-enabling capture
  and re-reading returns the same redacted payloads.
- **EV-NEG-02 (SC-04).** A reference whose message was removed outside the
  supported paths (fault injection) reads as the explicit unavailable payload.
  The request succeeds, no other content is returned, and the integrity probe
  reports the dangling reference.
- **EV-NEG-03 (SC-07).** A CLI read against a pre-migration store owned by a
  running runtime does not migrate. It refuses or reads without migrating, and
  the runtime keeps serving unchanged items.
- **EV-NEG-04 (SC-05).** A normalizer change that alters a resolved payload
  without a new resolver version fails the golden-fixture tests.
- **EV-REC-01 (SC-07).** Killing the process during migration leaves the store
  on the previous schema version with every payload unchanged from the
  pre-migration state. The next start completes the migration.
- **EV-REC-02 (SC-07).** A failed rollback backup (for example, no space)
  stops startup before any write and reports the reason. The store is
  untouched.
- **EV-REC-03 (SC-06).** A sync that fails after writing messages but before
  its items commit leaves neither in place, and a re-sync converges.
- **EV-CON-01 (SC-06).** While the watcher syncs an actively growing Claude or
  Codex transcript, concurrent auto-import and live item reads in both cursor
  directions never observe a dangling reference. The final stream equals a
  fresh full sync.
- **EV-CON-02 (SC-04).** Repeating the same sync, migration, or prune is
  idempotent: the item set, IDs, and resolved payloads do not change.
- **EV-LEG-01 (SC-07).** A pre-migration store migrates with zero
  failed-verification items on the differential snapshot. Items that cannot be
  verified stay inline and are counted.
- **EV-LEG-02 (SC-08).** The guard build refuses a store whose schema version
  is newer than its own, through server startup, read initialization, and the
  read-only and maintenance openers, without writing. The verification
  harness's own newer-version fixture is updated to expect the refusal.
- **EV-LEG-03 (SC-03).** Codex twin detection and
  `amon database storage --detailed --json` (read-only) produce the same twin
  counts and inventory digests on a migrated store with reference rows as on
  the pre-migration store, and continue to work on pre-migration read-only
  snapshots.

## Readiness Review

- Deterministic validation: passed
- Adversarial critique: complete
- Closure critique: complete
- Blocking findings: none
