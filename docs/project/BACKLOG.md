# Backlog

Future-only gaps and opportunities worth revisiting. Capture recurring friction,
meaningful risk or cost, unresolved decisions, or concrete revisit triggers.
Fix simple, quick, or blocking issues inline when within the active task's scope.

## Conventions

- **Entry:** state **What** and **Why or evidence**. Add **Next** (a useful first
  action) or **Revisit when** (a concrete gate) where helpful; no fixed template
  is required.
- **Evidence:** date and source volatile claims. Support causal or performance
  claims with measurements, or label them **hypothesis, unmeasured**.
- **Delegation:** agents can execute entries directly. Recording a candidate does
  not expand the active task or select a roadmap priority. Use an issue when
  persistent discussion or coordination helps; no mandatory graduation step.
- **Ownership:** keep cross-repository work with the capability-owning repository.
  If an issue owns the details, retain only a useful linked summary here; avoid
  parallel checklists. Keep private evidence out of public entries and issues.
- **Closure:** reconcile affected entries as work lands. Remove resolved concerns,
  retain unresolved remainders, and preserve durable rationale in its owning
  reference. Roadmap records selected direction; Git and PRs hold routine shipped
  history. Revisit the broader list during prioritization or when stale entries
  impede work.

A past unmeasured Analytics fan-out claim nearly prompted a new endpoint before
a cheap latency probe disproved it. Keep hypotheses visibly separate from facts
so later readers know what still needs checking.

## Open

### Revisit the inherited qs override

- **What**: Qualify a replacement for the `qs@<6.16.0` override that still pins
  one Express dependency path to 6.16.0.
- **Why or evidence**: GitHub reported open moderate advisory
  `GHSA-6pq8-jhm2-2vcw` on 2026-11-27; its first patched version is 6.16.1,
  which another lockfile path already uses. No direct application caller of the
  affected comma-format stringify operation was found in this inspection.
- **Next**: Vet the replacement, update the override and lockfile, then run the
  dependency and application gates. This is separate from context telemetry.

### Claude native context attachments

- **What**: Expose retained native skill-listing and instruction attachments in
  the existing session context view, with bounded metadata and hook reconciliation.
- **Why or evidence**: The 2026-11-27 parser inspection found attachments are
  classified as unused while instruction reach relies on hooks. Missing native
  projection is not evidence that instructions were absent.
- **Next**: Implement the
  [Claude attachment spec](../specs/2026-11-27-claude-native-context-attachments-spec.md)
  after the Codex context-evidence repair. Claude implementation is not part of
  that repair; aggregate exposure changes remain outside this contract.

### Antigravity parity with Claude and Codex

- **What**: Antigravity (the `agy` CLI and IDE, Gemini models) is in growing use.
  Capture, display and usage tracking should reach the level Claude and Codex
  have, and the gaps should be closed.
- **Why or evidence**: Slices 1–5 of the
  [MacBook investigation and design](../specs/2026-11-25-antigravity-parity-investigation.md)
  are now implemented for Antigravity CLI (`~/.gemini/antigravity-cli/`):
  descriptor-pinned generation accounting and timestamp provenance (Slice 1),
  shared WAL-aware snapshot reader and atomic usage repair (Slice 2), real turn
  and tool-receipt projection from `transcript_full.jsonl` / `transcript.jsonl`
  with SQLite summary fallback (Slice 3), verified skill-consultation,
  child-session, and Git attribution evidence (Slice 4), and explicit coverage
  provenance across v2 APIs, UI, and content-free warehouse export plus
  `amon sync sessions --source antigravity` parity (Slice 5). Two slices remain
  open: Antigravity IDE opaque `.pb` persistence (`~/.gemini/antigravity/` /
  `~/.gemini/antigravity-ide/`) and quota-aligned plan comparison.
- **Next**: complete the two remaining slices in the
  [MacBook investigation and design](../specs/2026-11-25-antigravity-parity-investigation.md):
  Slice 6 (investigate current IDE persistence and legacy `.pb` dedupe/fallback
  as an independent slice) and Slice 7 (validate quota-windowed plan economics
  separately once multi-model pool and reset alignment are fixture-tested).

### Codex archived rollout discovery

- **What**: Include archived rollouts in historical import and session-browser
  recovery. Both `discoverCodexLogs` and `discoverCodexSessionFiles`, plus the
  live watcher, currently scope discovery to `$CODEX_HOME/sessions`.
- **Why or evidence**: source inspection on 2026-11-05 confirmed that
  `$CODEX_HOME/archived_sessions` is omitted. OpenAI's
  [desktop troubleshooting reference](https://learn.chatgpt.com/docs/reference/troubleshooting#feedback-and-logs)
  documents both roots. Sessions archived before their first ingestion, or
  before rebuilding a lost projection, can therefore be missed. This is a
  discovery gap, not evidence that previously ingested sessions are deleted.
- **Next**: cover both roots in event import, browser sync and verification
  discovery; test archive-before-first-import, moves between roots, compressed
  rollouts, exclusions and duplicate identity. Preserve existing session links.

### Desktop source coverage validation

- **What**: Establish repeatable coverage checks for local desktop coding
  sessions, and add Claude Cowork/chat as another source. Cowork/chat is in
  scope (decided by the maintainer, 2026-11-20).
- **Why or evidence**: investigation on 2026-11-05 verified message readback
  through the running v2 API for existing explicitly desktop-originated Codex
  rollouts, including compressed files. Installed Claude Desktop 1.32885.1's
  transcript resolver accepts both per-session app-data `.claude/projects`
  roots and the global Claude projects root for Code. Only the latter is
  discovered today. A controlled local Code session later on 2026-11-05
  (Desktop 4.23118.0, Claude Code 2.1.317) wrote to the global projects root
  and appeared automatically in v2 session/message/activity reads. Imported
  input/output/cache usage matched its transcript, and hook lifecycle events
  arrived. It made no tool calls; live SSE delivery was not observed. A separate desktop
  session-list registry is not itself a separate transcript store; see the
  [desktop reference](https://code.claude.com/docs/en/desktop#coming-from-the-cli).
  Legacy local Cowork transcripts and audit JSONLs under the desktop app's
  `local-agent-mode-sessions` directory fall outside the current Claude
  `<claudeDir>/projects` discovery root. Cloud and remote execution must be
  evaluated separately from the desktop interface used to start them.
- **Next**: extend the local Desktop check with a tool call and observe live
  SSE delivery; this needs an interactive Desktop session, so it cannot run
  unattended. Record app/harness versions and effective roots; add
  descriptor-aware discovery with session-ID deduplication only when a selected
  execution mode writes outside the configured root. For Cowork, inspect
  current cloud/export support and design an explicit source adapter; prefer
  nested transcripts over duplicate audit records. Do not claim full desktop
  coverage from local coding samples alone.

### Consistent session identity and parent/child coverage across read surfaces

- **What**: Sessions lists and child lookups reconcile known Codex rollout/UUID
  aliases, and Claude subagents link to the parent session their transcript
  records (2026-10-13). Quality, Analytics and the warehouse export count a
  Codex session once (2026-10-16). Search and projection storage still have
  distinct identity semantics, and only the Sessions list hides internal jobs
  (Codex compaction, memory and app background threads). Consumers that stored
  earlier reads keep their duplicates: a downstream store of the session list
  from before 2026-10-13 can hold a Codex session under both ids.
- **Why or evidence**: the Codex watcher keys a session by its rollout basename,
  whereas the summary adapter uses event session IDs, so a Codex session can hold
  a trace summary under each. On 2026-10-13 every Codex session in a 15-row
  Quality sample was listed twice, once per id, now under the same title. Event
  history can outlive the source transcripts and browser projections; forcing a
  file resync cannot recover absent files. See `tests/v2-session-identity.test.ts`
  and `tests/session-title-queries.test.ts` for the bounded list guarantees, not
  a claim that all read surfaces are reconciled.
- **Write-side root (2026-10-26)**: in a 30-day sample, every rollout-backed
  Codex session also held a native-UUID browser row. The alias CTEs in
  `src/db/v2-queries.ts` exist because the watcher names rollout rows by file
  basename. Keying those rows by `session_meta.id` when writing would retire
  most of them, but it is an identity migration of stored rows, links and
  summaries in its own right.
- **Continuation writes (2026-11-11)**: paginated and reverted Codex files now
  resolve the selected leaf's bounded history and write the browser projection
  under the original root rollout identity. Synthetic import and watcher
  regressions validate stable root writes, complete-history recovery and retained
  billed costs for discarded requests. Preexisting continuation aliases remain
  stored; this change does not migrate their pins, links, messages or summaries.
- **Next**: define persisted provider-native identity plus child-agent identity
  and coverage provenance; migrate existing aliases only with an explicit mapping
  that preserves links and pins.
  Expose usage-only versus browsable coverage explicitly without fabricating
  transcripts, and audit each aggregate before calling its count conversations.

### Converge v1 (`events`/`sessions`) and v2 (`browsing_sessions`/`session_items`) live projections

- **What**: Eliminate the dual-store projection split where each harness
  maintains two separate ingestion pipelines (`import_state` -> `events`/`sessions`
  and `watched_files` -> `browsing_sessions`/`session_items`), a third
  reconciliation layer (`session_trace_summary`), and separate UI readers
  (Monitor Active Agents on v1 versus Live on v2).
- **Why or evidence**: observed during the 2026-11-27 Antigravity parity work
  (complementing "Consistent session identity and parent/child coverage across
  read surfaces" above). Maintaining parallel write paths per provider creates
  cross-store drift, forces metadata-preservation guards to prevent one
  pipeline from clobbering fields owned by the other, and multiplies the work
  required to add or update any harness.
- **Next**: converge Monitor Active Agents onto the v2 live projection, or
  enforce a single unified write path per provider snapshot that updates every
  derived read surface atomically.

### Formal `HarnessAdapter` boundary and `turn_end` vs `session_end` lifecycle semantics

- **What**: Separate per-turn `turn_end` from conversation-level `session_end`
  in the shared event model and formalize a single `HarnessAdapter` contract
  covering discovery, change tokens, snapshot reading, lifecycle mapping, and
  late-watcher attachment.
- **Why or evidence**: observed during the 2026-11-27 Antigravity parity work.
  Onboarding a new provider touched roughly 15–20 core files with
  provider-specific branches across import, watcher, quotas, trace quality, and
  the frontend; in particular, `frontend/src/lib/stores/monitor.svelte.ts`
  required an Antigravity-specific guard because per-turn `finish` steps mapped
  onto `session_end`.
- **Next**: introduce an explicit `turn_end` event type distinct from
  `session_end` across backend and frontend consumers, and extract a typed
  `HarnessAdapter` interface registered in one place rather than branching on
  agent names throughout core modules.

### Storage, indexing, read-only `--dry-run`, startup readiness, and `amon service start` (Wave A)

- **What**: Deliver fast steady-state server startup with non-blocking
  post-listen warmup and `/api/health` `startup` readiness, strictly read-only
  CLI previews/dry-runs, idempotent `amon service start`, Tier 1 `events` index
  restructuring (keeping `sqlite_stat1` absent) plus pending-cost planner fixes
  and a gated Tier 2 index benchmark, write-time live-projection and Codex OTEL
  tool-result metadata bloat prevention, and read-only `database storage --detailed`
  paired with digest-gated `database prune-live-bloat` and
  `database scrub-otel-metadata`.
- **Why or evidence**: observed during the 2026-11-27 Antigravity parity work
  and expanded by a 2026-11-28 storage/startup audit of large multi-gigabyte
  local databases and source inspection:
  - **Unguarded boot-time table scans**: `initSchema()` (`src/db/schema.ts:458-463`)
    runs two unguarded full-table `UPDATE events` sweeps (`payload_truncated IS
    NULL` and `json_valid(metadata) = 0`) under `BEGIN IMMEDIATE` on every boot,
    and `src/runtime.ts:121-148` runs synchronous trace-summary backfill,
    pending-cost recalculation, stats warmup, and initial watcher hashing before
    HTTP `/api/health` is ready.
  - **Read-only/preview write locks and unintended dry-run mutations**: all five
    `DRY_RUN_ROLLBACK` / `PREVIEW_ROLLBACK` previews (`src/pricing/recalc.ts`,
    `src/import/claude-usage-repair.ts`, `src/import/antigravity-usage-repair.ts`,
    `src/import/codex-reconcile.ts`, `src/import/project-repair.ts`) take write
    locks; `amon warehouse publish --dry-run` (`src/cli/commands/warehouse.ts:89`)
    calls `ensureSessionTraceSummaryBackfill()` unconditionally before checking
    `options.dryRun`; `prune-codex-fragments` preview opens a read-write handle;
    and preview/check commands in `src/cli/commands/maintenance.ts` call
    `initSchema()`.
  - **Planner bypasses and missing/redundant indexes**: without `sqlite_stat1`,
    `recalculateEventCosts(..., { missingOnly: true })` (`src/pricing/recalc.ts:70-72`)
    and `recentUnpricedUsageStatement` (`src/db/v2-queries.ts:5871`) bypass
    partial index `idx_events_cost_pending`; `findMissingSessionProjections()`
    (`src/watcher/index.ts:199-219`) performs an O(N×M) scan because
    `browsing_sessions(file_path)` lacks a partial index; and three Tier 1
    `events` indexes (`idx_events_usage_ts`, `idx_events_created_at`,
    `idx_events_session_cost`) are redundant once all eight bare `created_at`
    query sites and unpriced reads are aligned (with `idx_events_session_reconcile`,
    `idx_events_agent_tool_order`, and `idx_events_observed_identity` evaluated
    by the Task 8 benchmark/audit gate).
  - **Write-time live-projection bloat, delete-then-insert session rewrites, and
    OTEL metadata duplication**: `syncCodexSummaryLiveEvent` creates empty turns
    when `buildCodexSummaryLiveItem()` returns `null`; `insertEvent` projects
    `source = 'import'` Codex events into duplicate native-UUID browser twins;
    Claude, Codex, and Antigravity transcript-backed live adapters create empty
    turns for zero-item messages and equate `COUNT(*)` to resumption ordinals,
    while `repairStoredLiveReasoning` leaves emptied turns behind;
    `insertParsedSession` (`src/parser/claude-code.ts:776`) uses `DELETE FROM
    browsing_sessions` + `INSERT` instead of `ON CONFLICT(id) DO UPDATE`,
    blocking cascading foreign keys and safe child cleanup (preparing Wave B);
    and `codex.tool_result` `events.metadata` duplicates `output` into
    `content_preview` and stores unbounded outputs and raw `apply_patch` bodies.
  - **Missing service symmetry**: `amon service` exposes `stop` and `restart`
    without an idempotent `start` subcommand.
- **Next**: Execute the formal Wave A
  [Storage, Indexing, and Startup Health Spec](../specs/2026-11-28-storage-startup-health-spec.md)
  and
  [Execution Plan](../plans/2026-11-28-storage-startup-health-plan.md) once
  high-risk review closure marks both artifacts `readiness: ready`. Wave B
  convergence (v1/v2 live-projection unification, `HarnessAdapter`, and
  `parser_version`/`source_ref`) remains tracked in its dedicated entries above
  and below.

### Versioned parsers (`parser_version`) and persisted `source_ref` for deterministic re-ingestion

- **What**: Persist a `parser_version` alongside `import_state` and
  `watched_files` and store a structured `source_ref` on imported events so
  decoder fixes or ID migrations can re-project affected rows deterministically.
- **Why or evidence**: observed during the 2026-11-27 Antigravity parity work.
  Because `import_state` hashes source files and `events` deduplicates via
  `INSERT OR IGNORE`, changing decoder logic or canonical event IDs (such as
  Antigravity enum accounting fixes and ordinal-to-canonical ID migration)
  currently requires bespoke `repair-*` CLI commands with fragile row-pairing
  heuristics.
- **Next**: add `parser_version` tracking to ingestion state tables and record
  stable `source_ref` provenance on imported events so bumping a parser version
  cleanly replaces superseded projections without one-off repair scripts.

### Separate pure string path normalization from filesystem-probing resolvers at HTTP boundaries

- **What**: Split pure string path/project-identity normalization from
  filesystem-probing helpers across `src/util/`, and enforce a central field
  allowlist and payload size cap on `provider_quotas.raw_payload` for all
  providers.
- **Why or evidence**: observed during the 2026-11-27 Antigravity parity work.
  Passing untrusted HTTP `req.body` paths into filesystem-probing helpers such
  as `src/util/project-identity.ts` creates path-taint risks at API boundaries,
  and raw statusline payloads can store large unvalidated blobs in
  `provider_quotas.raw_payload`.
- **Next**: audit `src/util/` helpers called from HTTP routes so route handlers
  only invoke pure string normalizers (leaving filesystem probing strictly to
  local importers/watchers), and apply a shared allowlist and byte cap before
  persisting `provider_quotas.raw_payload`.

### Codex thread names and app-job detection

- **What**: Codex sessions are titled by their first real prompt, or a subagent
  by its task name. The Codex app's own generated thread names are not read. Its
  background threads (thread naming, catch-up summaries, memory consolidation)
  are recognized by their prompt's opening words, and approval reviews by their
  reviewer model; a thread with no prompt event and no reviewer model still
  counts as a session someone started.
- **Why or evidence**: the names live in Codex's internal state database, not in
  rollouts or telemetry, and on one host on 2026-10-13 fewer than a tenth of
  threads had one; reading it would couple amon to that schema. The background
  threads leave no rollout, so a reworded prompt would list them as ordinary
  sessions again (`CODEX_APP_JOB_PREFIXES` in `src/parser/session-title.ts`).
  Until 2026-10-29 a prompt over the metadata cap lost its opening words, and
  the reviews were never recognized; together they were most of the Codex
  "sessions" in a 30-day window on one host, and data migration v24 marked the
  stored ones internal (by model exactly, by a cut-away prompt and no rollout
  heuristically). Thread-opening events now keep Codex's `originator`,
  `terminal_type`, and `app_version`.
- **Next**: once a few weeks of `originator` values are stored, check whether
  they tell the app's own threads apart (including the prompt-less ones) and,
  if so, classify by originator rather than by prompt text.
- **Revisit when**: Codex writes thread names or a job marker into rollouts or
  telemetry, or Codex app jobs reappear in the Sessions list.

### Codex interruptions are not recorded

- **What**: Friction counts a Claude session's interruptions from the marker in
  its transcript, but the Codex parser drops the rollout's
  `event_msg` `turn_aborted` (`reason: "interrupted"`), so no Codex session
  shows one.
- **Why or evidence**: on 2026-10-30 a rollout with two aborted turns had no
  trace of them in the store.
- **Next**: have the parser keep aborted turns (a `status_change` item needs no
  schema change), read them in `frictionSignals`, and re-sync stored rollouts
  with `amon sync sessions --source codex --force`.

### Mini and MacBook activity live in separate stores

- **What**: since 2026-11-11 the mini runs its own amon login service, so its
  hooks, Codex OTEL and transcripts are recorded, in a store of its own. Neither
  dashboard shows the other host's sessions.
- **Revisit when**: deferred by the maintainer (2026-11-20): a cross-host view
  is not wanted for now. Revisit when it is, or when a total or comparison
  (Usage spend, cost per outcome) must cover work done on both hosts. Options
  then: forward the mini's OTEL and hooks to the MacBook (ingestion is
  loopback-only today), or a periodic export from one store into the other.

### Quota burn rate

- **What**: project when each provider's 5-hour and weekly windows run out at
  the current pace, from `provider_quota_samples`.
- **Why or evidence**: the Monitor's quota pill shows only the latest reading.
  History collection started 2026-10-30, at most one row per five minutes while
  a reading moves.
- **Revisit when**: two weeks of samples exist, enough to cover two weekly
  resets. Then check whether the pace over the last hour or the window so far
  predicts the reset-time reading better before choosing one.

### Explicit provenance for unresolved historical timestamps

- **What**: the conservative timestamp repair leaves fields without matching
  event/turn lineage unchanged. Current integration-mode labels alone cannot
  establish whether those timestamps denote producer time or observation time.
- **Why or evidence**: the repair's `unresolvedFields` counter and refusal cases
  in `tests/repair-summary-timestamps.test.ts` make this limitation explicit.
- **Revisit when**: a consumer needs those excluded historical dates. Establish
  stronger source evidence or expose unknown provenance explicitly; do not loosen
  the repair predicates merely to drive the unresolved count to zero.

### Ingestion

#### Codex tool outcomes are not recorded per call
- **What**: rollout-parsed Codex tool calls carry call linkage and a result
  receipt (2026-10-26): arrival time, output size, and a bounded preview under
  tool-argument capture. They state no exit code or success.
- **Why or evidence**: 2026-10-26, local rollouts from Codex 0.154 to 0.163.
  - Tool outputs are free text (for example "Script completed", or a wall time).
  - The `item_completed` records that do carry `exit_code` and `status` use
    their own ids. Only a small share of them match a call's `call_id`.
  - Inferring an outcome from the output text would guess.
- **Next**: when Codex links a structured outcome to `call_id`, add it to the
  receipt. Until then, a downstream reader that needs an outcome should read
  the preview, knowing it is absent when capture is off.

#### Codex inter-agent messages are not projected
- **What**: Codex rollouts record messages between agents as
  `response_item/agent_message`, each with an author and recipient, beside
  `inter_agent_communication_metadata`. The session browser shows neither, so a
  parent's transcript omits what it sent to and heard from its subagents.
- **Why or evidence**: 2026-10-26 inventory of local rollouts; the types are
  listed as known-unused in `src/parser/record-types.ts`, so the ingestion probe
  reports them under `known_unused`.
- **Next**: decide whether these are transcript content (an author/recipient
  message kind) or lineage metadata. Then project them like other messages, and
  check how the subagent boundary treats them.

#### Long-context tier is chosen per row, not per request
- **What**: pricing picks the long-context tier from the size of one row's
  token change. A Codex import row that spans several requests can therefore
  cross the tier threshold when no single request did.
- **Why or evidence**: after the subagent boundary fix, such rows are rare.
  Measured on 2026-09-24, they are about half of 1% of that fix's cost
  correction.
- **Next**: price a multi-request span with the tier of its largest request,
  once `last_token_usage` per request is read. Otherwise leave as is. Since
  2026-10-27 this applies only to the counter path: rollouts from before Codex
  0.154, whose records start mid-thread, or whose records look incomplete (see
  ARCHITECTURE, Historical Sources). A rollout recorded per request from its
  first request is billed one request at a time. The counter path also still
  leaves aborted-turn requests unbilled.

#### Some openbench comparator models are unpriced (`laguna-s-2.1`, `nemotron-3-ultra`)
- **What**: `import benchmark` prices the paid bake-off targets (glm-5.3-flash,
  deepseek-v4-flash-0731, minimax-m3) and the codex/claude daily drivers, but
  surfaces `laguna-s-2.1` and `nemotron-3-ultra` as unpriced (billed null, loud
  non-zero exit) in current runs.
- **Why it matters / evidence**: `laguna-s-2.1` is routed `:free` in
  the comparator harness's own bridge config yet its root `prices.json` lists
  0.1/0.2, so free-vs-paid is genuinely ambiguous and a rate was **not** guessed.
  A live `openrouter.ai/api/v1/models` pull on 2026-10-09 lists both a paid and a
  `:free` ($0) route for each: `poolside/laguna-s-2.1` at $0.09/$0.18 (cache read
  $0.009) and `nvidia/nemotron-3-ultra-550b-a55b` at $0.50/$2.20 (cache read
  $0.10). The imported `canonical_model` drops the route, so the pull cannot say
  which one a run used, and `nemotron-3-ultra` mapping to the 550B model is
  itself an assumption. Still not priced.
- **Next / Revisit when**: these models re-enter a run whose costs matter. Read
  the run's actual route (`:free` or paid) from the harness config, then add
  entries to `src/pricing/data/openrouter.json` from a fresh pull. Noted
  2026-09-02, rechecked 2026-10-09.

### Skill trigger health (2026-07-09)

Follow-ups deferred from skill trigger health's first phase.

#### Version attribution only reaches skills in the installed catalog
- **What**: version resolution matched ~1/3 of invoked skills on the live DB (23
  of 73). The rest resolve to `null` — renamed skills (`writing-plans` →
  `write-plan`), non-dojo skills (`yeet`), and project-local / plugin skills that
  aren't in `~/.claude/skills` or `~/.codex/skills`.
- **Why it matters**: version-over-version comparison is the core of the feedback
  loop, so this coverage is the ceiling on phase-1 usefulness. Also:
  `versionApproximate` is ~always true today because snapshots are stamped with
  `now`; it only gains signal once the catalog is observed across a real bump.
- **Next**: phase-2 catalog discovery for project-local `.claude/skills` and
  plugin catalogs; treat name+version identity carefully across sources.

#### Validate (and likely widen) the misfire heuristic before consumers depend on it
- **What**: the interrupt-based misfire signal was 0 across all 639 real
  invocations. Plausible (a genuine interrupt right after a skill fires is rare)
  and the heuristic deliberately under-counts, but combined the signal may be too
  sparse to drive anything.
- **Why it matters**: phase 2 wants to rank skills by misfire rate; a metric
  that's structurally near-zero can't. `misfireEligible` now exposes the
  denominator so a min-sample guard is possible, but the signal itself needs
  validation.
- **Next**: widen to interrupt anywhere in the invoking assistant span, or add
  lexical negation in the next prompt (both already scoped out of phase 1);
  measure against real sessions before building ranking on top.

#### Windowed Codex skill-event scan still reads its candidate rows
- **What**: the skill health/daily Codex leg (`codexSkillEventStatement`) now
  seeks an agent-ordered composite (agent with its tool or event type), so it
  reads only Codex tool calls rather than every Codex event. It still looks up
  each of those rows to test `metadata LIKE '%SKILL.md%'` and the window, then
  sorts.
- **Why or evidence**: on a 2026-10-01 snapshot of a local store the old
  agent_type-only seek took about 3 s warm; the new plan takes about 0.15-0.25 s
  warm (1.3-1.8 s cold). Cost now grows with retained Codex tool calls, not all
  Codex events. `tests/monitor-agent-filter-plans.test.ts` pins the seek.
- **Revisit when**: skill health latency becomes noticeable again. A LIKE on
  metadata cannot be indexed, so the next step would be recording SKILL.md
  reads as a column or a narrow table at ingest rather than another index.

#### Usage overview derived store remains a measured fallback
- **What**: the event-derived `/api/v2/usage/overview` still folds matching usage
  rows in JavaScript for its exact rollups, but the 2026-09-13 source-count
  optimization removed the dominant full-window grouping cost. The earlier
  150 ms warm figure was a local revisit trigger, not a product SLO.
- **Why it matters / evidence**: on the named 697K-event, 60-day snapshot, the
  final source-level overview improved from a 309.32 ms warm median to 220.99 ms;
  the built HTTP path measured 227.14 ms over seven warm runs. The earlier repair
  had already reduced a 6.6 second cold read and stopped Monitor from issuing
  redundant per-panel reads. Current latency is usable, while the query remains a
  plausible scaling target if observed CLI/UI latency rises with retained history.
  Re-measured 2026-10-02 on a snapshot over HTTP, 30-day window: an agent filter
  had pushed the overview to 8-10 s for Codex (agent-led index plus a row lookup
  per event) and the top sessions' event count cost about 3.7 s unfiltered; with
  the window leading those reads and a session-window index, the overview takes
  0.1-0.3 s warm, filtered or not. The matching-population count (about 0.6 s,
  index-only) is now its largest statement.
- **Next / Revisit when**: revisit a session-grained `(day, agent, model, project,
  session_id)` derived store when representative user-facing latency becomes a
  recurring problem or retained history materially changes the curve. Require
  exact overview parity, bounded write/storage cost, and explicit rebuild/recovery;
  keep source events authoritative. Updated 2026-09-14. **Reference implementation**:
  a cross-repo clone-mining report flagged that `agentsview` ships this exact
  pattern — a *disposable sibling* SQLite DB (`usage-cache-vX.db`) holding unpriced
  message facts + timezone-aware daily rollups + narrow dedup exceptions, giving
  sub-15ms overview queries without touching the authoritative archive (report
  pattern 2, held outside this repository; agentsview
  `internal/db/usage_cache_schema.go`). Worth a look when
  building the derived store — the disposable-sibling framing (rebuildable, never
  authoritative) directly addresses the rebuild/recovery and parity concerns above.

#### Monitor session list parses every event of the listed sessions
- **What**: `listMonitorSessions` pages the sessions cheaply, then aggregates
  every event of those sessions, including `json_extract` over `metadata` for
  files edited and lines added or removed. Its cost grows with the events in the
  listed sessions, not with the page size.
- **Why or evidence**: re-measured 2026-10-02 on the live server after compaction.
  The Monitor page's own request (live sessions only) took 65 ms at the median and
  70 ms at p90 over 40 samples, with one 0.49 s outlier; the earlier 1.8 s sample
  was such an outlier, not the norm. The default 50-session list takes about
  0.15 s warm, and a 200-session list about 0.3 s: roughly linear in the events
  of the listed sessions. Keeping the aggregates on the `sessions` row would mean
  every event write path (insert, cost recalc, repairs, dedup, deletes) has to
  keep them right, to save 50-150 ms.
- **Revisit when**: the Monitor page's request passes about 0.3 s at the median,
  or a consumer needs the full list often. Then keep the per-session aggregates
  on the `sessions` row as events are written, with a one-time backfill.

### Context occupancy

#### Trajectory sparkline (occupancy gauge Task 8)
- **What**: session-lifetime occupancy fill over time with compaction drop-offs,
  in the detail/inspector surface.
- **Why it matters**: gauge + pill shipped first; this is the fast-follow.
- **Next**: needs a bounded sample buffer in the projection and a retention
  decision.

### Pricing

#### Some stored rates disagree with the vendors' live pricing pages
- **What**: no model with recent usage is unpriced. Claude Haiku 5.5
  (prompt-length tiered at 100K) and `gpt-5.6-cyber` were priced 2026-10-09 from
  the vendors' live pages, and Sonnet 5.5 cache reads were corrected to
  $0.10/MTok; a full `costs recalc --dry-run` on 2026-10-27 changed no row, so the
  stored estimates already carry it. On 2026-10-27 the OpenAI page added GPT-5.4
  mini and nano (Codex had used mini, billed $0 as unpriced), GPT-6.1 Terra, and
  the >272K tier of GPT-5.5, GPT-5.5 Pro, GPT-5.4 and GPT-5.4 Pro, which had been
  priced flat. Open items:
  - **GPT-5.6 cache writes**: the OpenAI page (checked 2026-09-23, again
    2026-10-09) lists a 1.25x cache-write column for every GPT-5.6 and GPT-6
    model, while `codex.json` bills GPT-5.6 Sol, Terra and Luna cache writes at
    the input rate (commit `84db40b`'s reading). `gpt-5.6-cyber` uses the page's
    $15.625, so the GPT-5.6 rows now disagree among themselves. No effect today,
    since Codex emits no cache-write tokens.
  - **GPT-5.6 Sol promo**: the OpenAI page (checked 2026-11-20) lists $4/$20
    and says Sol's "promotional pricing is available until November 30, 2026",
    later than the 2026-11-21 it showed before; aggregators list $5/$30. We
    kept list ($5/$30); a `schedule` entry could encode the promo period.
- **Why it matters**: a wrong rate is as silent as a missing one: the dashboard
  stays plausible.
- **Next**: reconcile the GPT-5.6 cache-write column before Codex starts
  emitting cache-write tokens. To find what bills $0, list stored models that
  `pricingRegistry.calculate` cannot price; on 2026-10-27 the only ones with
  usage were `codex-auto-review` (no public rate) and benchmark ids carrying an
  effort suffix, which `import benchmark` strips before pricing.

#### Processing-service tier is not captured with usage events
- **What**: cost estimation uses standard synchronous API rates. Event rows do not
  record OpenAI Standard, Priority, Batch, or other processing-service tiers, so
  the registry cannot select service-tier-specific pricing.
- **Why it matters**: GPT-5.6 Priority prices differ from standard rates
  (OpenAI renamed Priority processing Fast mode on 2026-07-30). Standard
  pricing remains the honest default until ingestion exposes the billed service
  tier; do not infer it from the model ID.
- **Evidence (2026-11-20)**: Codex 0.163 rollouts record the thread's requested
  tier as `thread_settings.service_tier` in `event_msg/thread_settings_applied`
  (all 24 November rollouts on one host, every value `default`). The parser
  lists that record as known-unused (`src/parser/record-types.ts`). Whether the
  requested setting is the billed tier is unverified.

#### Imported Claude cost runs below Claude Code's own running cost, inside the main models
- **What**: imported Claude cost reads a few percent below Claude Code's own
  figure. On the main models the rates agree, so the shortfall is usage the
  transcripts never record. About two fifths of it is compactions; the rest is
  unidentified.
- **Why or evidence**:
  - **History.** After the 2026-09-27 repair, sessions read about 10-15% below
    the harness. Billing 1-hour cache writes at their own rate (2026-10-04)
    closed about half of that. On 2026-10-26 imported cost was 0.962 of the
    harness's, weighted by cost.
  - **Rates agree on the main models (2026-10-27).** Pricing each checkpoint's
    own tokens at amon's rates reproduces the harness's cost to within 0.1% on
    Opus 5.5, Opus 4.8, Opus 5, Sonnet 5 and Fable 5.1. `costs check-sessions`
    now reports this as `coverage` beside the ratio.
  - **Where the rates disagree, the harness is the outlier.** Claude Code
    (2.1.311) bills Sonnet 5.5 cache reads at 0.1x base input. Anthropic's
    pricing page says 0.05x, which amon uses, so Sonnet 5.5 sessions read low
    at full coverage. Side-model rates cannot be compared this way: amon holds
    no rows to give their cache-write TTL, and a tiered model's session totals
    cannot be repriced (see OPERATIONS).
  - **Side models are never in a transcript.** Haiku requests, for example
    WebFetch summarizing a page, have near-zero coverage. They are a fraction
    of a percent of cost in long sessions, but up to about a third in a short
    one.
  - **Main-model coverage is about 0.96, weighted by cost.** Pricing each
    compaction in the window as a request that reads `preTokens` from cache
    and writes `postTokens` of output explains about 42% of the main-model gap.
    That covers about 91% of the missing output, but only about 19% of the
    missing cache reads. Sessions with no compaction still read 1-3.6% low.
  - **Auto mode's permission classifier is a candidate, unconfirmed.** Sessions
    mostly in auto mode keep a 3-4% residual after compactions. Sessions that
    bypass permissions range from 0 to 3.4%. A headless `claude -p` run in auto
    mode logged only `sdk` requests, all of them in its transcript, so it
    neither confirms nor rules this out for interactive sessions.
  - **Retracted.** The earlier "0.05 resumed session" reading and a 3-19x
    reading on 2026-10-26 were both window errors. `cost-state` totals restart
    when a process does not restore the session's cost state, and its
    `startTime` says when.
- **Next**: identify the unrecorded main-model requests. Export one
  interactive session's OTEL logs to a scratch collector, not the live amon,
  and compare its `api_request` records per `query_source` with the
  transcript; the `repl_main_thread` records should match it one for one. If
  compactions or a named source account for the rest, decide whether to
  estimate them with explicit provenance or to disclose the gap.
- **Revisit when**: weighted coverage drifts outside about 0.9-1.0, or a
  decision rests on the absolute size of Claude cost.

#### The warehouse export still buckets UTC days
- **What**: every user-facing day is now a local day in the reporting zone
  (2026-09-23), but `src/warehouse/*` still derives its `day` column from the
  UTC date, so an exported day and the same day in the app can hold different
  rows near midnight.
- **Why or evidence**: kept deliberately. The export writes into a persisted
  Postgres table, so switching its basis would leave earlier rows on UTC days
  and new rows on local days in one table, a mismatch no reader could detect.
- **Next / Revisit when**: a warehouse consumer compares daily totals against
  the app. Then decide between re-exporting history on local days and recording
  the zone per row; either needs a migration of the existing table, not just a
  code change.

### Reliability And Observability

#### Cumulative OTLP baselines live only in memory
- **What**: `computeDelta` in `src/otel/parser.ts` converts cumulative counters
  to deltas against an in-memory baseline, and counts a series' full value the
  first time it sees it. After an amon restart, the next export of every
  cumulative series is counted in full again, for usage (tokens and cost) and
  operational metrics alike. A zero-change export also stores no retry key, so
  a resend that arrives after a restart is not caught either.
- **Why or evidence**: latent today. Checked 2026-10-09: Codex hardcodes
  delta temporality for its OTLP metric exporter (`codex-rs/otel/src/metrics/
  client.rs`), and Claude Code is not configured to export metrics to amon, so
  no cumulative series arrives. Raised by review of the operational retry dedup.
- **Revisit when**: a producer that exports cumulative temporality is
  connected (a Claude Code metrics export, or a Codex change). Then persist
  the baseline per series (keyed as `computeDelta` keys it today) so a restart
  diffs against the last stored value, and treat a series first seen after a
  restart as a baseline rather than a delta.

#### A failed operational insert fails the request after usage is stored
- **What**: the OTLP metrics route stores usage events before operational
  points; if the operational insert throws, the request returns 500 after the
  usage events were written. The exporter then retries the whole batch.
- **Why or evidence**: noted 2026-10-09 while adding operational retry dedup.
  Usage events and operational points both dedup resends now, so a retry
  should not double-count; whether the partial write leaves anything else
  inconsistent is unchecked.
- **Revisit when**: an operational insert failure shows up in the logs, or the
  metrics route gains another write. Then wrap both writes in one transaction.

#### OTLP spans are refused, not ingested
- **What**: `POST /api/otel/v1/traces` stores nothing. Since 2026-10-29 it
  reports every span as rejected in OTLP's partial-success reply and logs a
  throttled warning; before that it answered `200 {}` and an exporter saw no
  error.
- **Why or evidence**: checked 2026-10-22 on the Mac mini: Codex exports only
  logs and metrics to amon (`~/.codex/config.toml`), and Claude Code has no
  OTEL exporter configured, so no spans arrive. Claude Code 2.1.300 added
  GenAI semantic-convention span attributes (`gen_ai.conversation.id`,
  `gen_ai.tool.name`, `error.type`), which makes enabling its traces tempting.
- **Revisit when**: deferred by the maintainer (2026-11-20) under the
  DECISIONS.md record "Leave Claude Code OTEL export off" (2026-10-27): Claude
  Code export stays off, so no spans arrive. Revisit on that record's triggers:
  Claude runs where its transcripts do not reach this machine, or active-time
  or edit-decision metrics are wanted.
- **Next** (once revisited): capture a sanitized Claude Code 2.1.301+ trace
  export and compare its spans with the events hooks, session files, and OTEL
  logs already produce. Ingest only what spans add, and deduplicate against
  those sources.

#### Operational metrics UI surface (follow-up to the shipped ingestion)
- **What**: operational OTEL metrics now ingest into `otel_metrics` and read via
  `GET /api/v2/metrics` (shipped 2026-09-04; see `src/api/v2/router.ts` and
  `src/db/otel-metrics.ts`), but there is no `/app/`
  surface yet — no Codex consolidation-health panel or rate-limit-skip view.
- **Why it matters**: the data is queryable but an operator still has to hit the
  API by hand. A small Monitor/Analytics panel ("is memory consolidation running,
  and which states is it hitting?") is the payoff that motivated the ingestion.
- **Next / Revisit when**: building Codex operational observability into the
  console. The read shape (name×attrs → occurrences/last-seen) is already there;
  this is a frontend consumer. Noted 2026-09-04.

#### `serve launches the runtime through Portless` flakes on shutdown under load
- **What**: `tests/cli-runtime.test.ts` sends the Portless-backed `serve` child
  SIGTERM and waits 5 s; in a full `pnpm test`, the child sometimes has not
  exited by then and the test fails on `exitCode` null.
- **Why or evidence**: 1 of 4 full local runs on 2026-11-03, on a branch that
  changed only GitHub sync code; it passed alone and on the other runs.
  Whether shutdown is slow under load or something holds the process open is
  **hypothesis, unmeasured**.
- **Next**: on the next failure, record how long the child takes to exit after
  SIGTERM (and what it is doing, e.g. `sample` on macOS), before raising the
  wait.

#### CLI repairs that read before they write can fail as locked beside the server
- **What**: a deferred transaction that has read cannot wait for another
  writer: SQLite fails its first write as "database is locked" at once,
  regardless of the 30 s busy timeout. Commands run while the server writes hit
  this. `amon sessions repair-projects` was fixed (2026-11-07, `.immediate()`,
  `tests/project-repair-lock.test.ts`). These still read first in a deferred
  transaction: `costs recalc`'s preview (`src/pricing/recalc.ts`), the Claude
  usage repair (`src/import/claude-usage-repair.ts`, the attribution pass),
  `reconcileCodexSession` (`src/import/codex-reconcile.ts`), and
  `backfillStaleSessionTitles` (`src/cli/commands/maintenance.ts`).
- **Why or evidence**: on the live store, 2 of 5 timed `repair-projects`
  previews failed in 0.6 s with the server running; a standalone probe (read,
  then write while another process holds the write lock) fails in 0 ms
  deferred and succeeds after the other commit with `.immediate()`. The four
  sites above were read, not run, for this pattern.
- **Next**: preview/dry-run paths for `recalc.ts`, `claude-usage-repair.ts`,
  `antigravity-usage-repair.ts`, `codex-reconcile.ts`, and `project-repair.ts`
  are moving off rollback write transactions onto strictly read-only opens in
  the Wave A [Storage, Indexing, and Startup Health Plan](../plans/2026-11-28-storage-startup-health-plan.md)
  (Task 3). For the remaining `--apply` write paths and
  `backfillStaleSessionTitles`, give each `.immediate()` with a child-writer
  test; for reconcile, check first whether the server's own import calls it,
  where the lock holder is usually itself.

### Cost per outcome

Cost per outcome counts a pull request once it lands on main; these
refinements were left out by decision. The Claude vs Codex comparison has
since been selected (2026-11-20).

#### Harness, model and plan cost comparison
- **What**: answer, per harness (Claude Code, Codex, Antigravity) and model:
  how many tokens and how much API-equivalent cost a subscription plan yields
  per 5-hour and weekly window; whether that yield changes over time (plan or
  limit changes); and cost and tokens per task or merged outcome between
  models. Requested by the maintainer on 2026-11-25. Design and investigation
  come first.
- **Why or evidence**: the pieces exist separately. `provider_quota_samples`
  records quota readings since 2026-10-30; usage events carry tokens and
  API-equivalent cost per model; cost per outcome allocates cost to merged pull
  requests. Nothing joins quota consumed to the usage that consumed it, and
  "Claude vs Codex cost per outcome" below covers two agents, not models or
  plans. Antigravity has no usage instrument yet (see Antigravity parity).
- **Next**: survey projects that already measure this, such as `ccusage` and
  Claude Code Usage Monitor, for window accounting, plan-limit estimation and
  pricing logic worth porting, recording license and provenance. Then design
  the joins: quota deltas per window against usage in the same window, per
  model and plan, with the uncertainty from five-minute sampling and shared
  windows. Treat "Claude vs Codex cost per outcome" as the first slice and
  "Quota as the unit" as the allocation question this answers.

#### Whether merged work stayed merged
- **What**: a merged pull request counts as an outcome even if it was
  reverted or rewritten soon after.
- **Why or evidence**: "landed" was chosen as the bar (2026-11-03); revert
  and follow-up detection was deferred as a second step.
- **Revisit when**: the trend is used to judge a change in how agents work,
  and a reverted pull request would distort it. A first check: count reverts
  (`Revert "…"` subjects, or a later commit undoing most of a PR's lines)
  among merged pull requests in a range.

#### Claude vs Codex cost per outcome
- **What**: the agent filter narrows the section to one agent, but no view
  compares the two side by side.
- **Decision**: wanted (maintainer, 2026-11-20; deferred on 2026-11-03), as a
  controlled comparison rather than raw medians side by side.
- **Why or evidence**: Codex's share of merged pull requests rose from 0.17 to
  0.42 over June to October, so a comparison needs the mix and size
  controlled, not raw medians.
- **Next**: a first slice is a read-only `verify probe` on the installed store,
  before any API or UI. For merged pull requests in a range, group by agent
  within each (project, size bucket) cell, using the attribution and
  `SIZE_BUCKETS` that `getAnalyticsOutcomes` already applies, and report per
  cell each agent's count and median allocated cost, plus a mix-weighted
  difference over only the cells both agents have. Report separately the pull
  requests whose milestones came from both agents' sessions, and the cells too
  small to compare. Its output says whether there is enough overlap for a
  comparison to mean anything; decide the API and UI shape from it.

#### Quota as the unit
- **What**: cost per outcome is in API-rate dollars, not in the plan quota
  the work used.
- **Why or evidence**: dollars were chosen (2026-11-03) because quota history
  was too short to allocate.
- **Revisit when**: `provider_quota_samples` holds a few months, and a plan's
  limits, rather than API rates, are what bounds the work.

### Implicit state machines (audit 2026-11-11)

An audit for lifecycle state encoded as loose strings, nullable column
combinations or independent flags. Fixed in the same change: the Monitor
session sweep (now broadcast with its transitions), the named live-status sets,
the compressed-rollout reparse marker, and the request races in the live
stream, Monitor reload, Quality detail and session viewer
(`frontend/src/lib/stores/latest-request.ts`). What remains, from source
tracing on 2026-11-11; each was traced but not reproduced unless it says so.

#### Provider quota status is an open string
- **What**: `POST /api/provider-quotas/:provider` stores any `status` string,
  and readers cast it to `'available' | 'unavailable' | 'error'`. An
  `available` snapshot from a statusline that stopped posting never turns
  stale; only `updated_at` gives its age. A failed refresh now keeps the last
  good windows marked stale (2026-11-11). `error_message` also carries Codex's
  `rateLimitReachedType` on available rows, which the pill never shows.
- **Next**: validate `status` against a constant vocabulary on the POST route,
  and decide whether an old `available` reading should also read as stale.

#### Runtime lock: stale-lock removal can race (hypothesis, unmeasured)
- **What**: in `src/runtime-ownership.ts`, a contender that read a stale lock
  unlinks it without re-checking the token. A second contender may have
  replaced it in the meantime. A reused PID after a reboot also reads as alive,
  since `startedAt` is never compared with the process start.
- **Next**: re-read and compare the token before unlinking. Extend
  `tests/runtime-ownership.test.ts` to race contenders against a pre-seeded
  stale lock.

#### A merged pull request can be recorded as nonexistent (hypothesis)
- **What**: `src/git/github.ts` re-queries a `MERGED` row whose `details_at`
  is null. A `null` answer (repo transferred, access lost) upserts
  `state = NULL`, undoing a final state that outcome attribution reads.
- **Next**: keep `MERGED`/`CLOSED` when a later lookup finds nothing, with a
  test beside the partial-to-full case in `tests/github-pull-requests.test.ts`.

#### Live item and turn statuses mix vocabularies
- **What**: `session_items.status` and `session_turns.status` hold event
  statuses, `completed`, raw vendor statuses and event types
  (`src/live/codex-adapter.ts`). The tool-outcome tallies in
  `src/db/v2-queries.ts` count only `status IN ('success', 'error')`. That
  leaves `timeout` results out of both the numerator and the denominator; it
  is not clear whether that is intended.
- **Next**: list the stored values per producer with a read-only probe before
  choosing a normalized vocabulary.

#### Watcher error rows retry silently
- **What**: a `watched_files` row with `status = 'error'` is retried on every
  resync with no attempt count. Its failure appears only on stderr, so no CLI,
  API or `--json` surface shows a file that keeps failing. The reparse request
  is still the empty-hash marker (`src/db/reparse-marker.ts`), not a status.
- **Next**: surface error rows through `amon` and a verify probe; add an
  attempt count if they turn out to recur.

#### Monitor status is swept on read
- **What**: `sessions.status` advances when the sweep runs, and Monitor reads
  run it too. A sweep run by a separate `amon` process is not broadcast. An
  open Monitor still idles those cards by the server's timeout on its next
  `idle_check`, but a session that process ended stays listed until a reload.
- **Revisit when**: agents poll `amon monitor` often enough for this to be
  noticed. At that point, derive the status at read time as live status does,
  rather than storing it.

#### Server state assembled from independent flags
- **What**: `src/build-fingerprint.ts` reports `{tracked, stale, started,
  current}`, which can express impossible pairs. A build in progress reads the
  same as a finished one. `amon service status` now asks `/api/health` (since
  2026-11-11), but still combines `installed`, `loaded`, the launchd state and
  the PID without asking the runtime lock. A crash loop caused by another owner
  therefore shows only as an exit code, and an unreadable plist reads as
  installed.
- **Next**: when either surface changes, return one named state (with the
  detail alongside), so `--json` consumers branch on it rather than on flag
  combinations.

#### Synchronous reads of session paths in the ingest path (hypothesis)
- **What**: `projectNameFromCwd` (`src/util/project-identity.ts`) stats and
  reads git files under a session's working directory synchronously, on every
  hook event and import. Under the launchd service, a directory macOS guards
  with a privacy prompt could block it as `opendir` blocked the git poller on
  2026-11-11.
- **Why or evidence**: not observed. The mini's service imported transcripts
  whose working directories sit in `~/Documents` and kept answering, which
  suggests `stat` does not wait on the prompt; `opendir` did. The watchdog now
  restarts a server stuck that way.
- **Next**: if a `[watchdog]` restart appears in the service log, take a stack
  sample before it fires (`sample <pid> 2`) and check whether it is here.

#### Frontend: remaining stale-slice and shared-flag sites
- **What**:
  - **Sessions list:** shows the old filter's rows next to a load error, and its
    Retry reloads from the first page.
  - **Analytics and Usage CSV exports:** write the previous slice's figures
    under the current filter header while a fetch is in flight or after one
    fails.
  - **Insights:** one `error` field is shared by load, generate and delete.
  - **SSE connection state:** `sse.ts` and `live-sse.ts` duplicate the
    connection state and the backoff.
  - **Smaller races:** collapsing a subagent row while it loads re-expands it,
    and `pins.loadAll` and `refreshOccupancy` have no guard.
  - **Hand-rolled counters:** the stores with their own latest-request counter
    (analytics, usage, insights, search, benchmarks, session list) are correct
    today.
- **Next**: tag each slice's data with the query that produced it, as
  `analytics.changeMarkersSlice` does. Move a store's counter to
  `latestRequest()` when the store is next changed for another reason.

### Frontend testing

#### Cover component behavior (mount + reactivity)
- **What**: every pure `frontend/src/lib` module now has mutation-checked unit
  tests (2026-10-09). Not covered: component mounting and `$derived`/`$effect`
  reactivity, which needs `@testing-library/svelte` plus
  `flushSync`/`$effect.root`.
- **Why it matters**: component tests are the larger lift and only pay off
  where a component holds real logic rather than markup over tested helpers.
- **Next / Revisit when**: stand up `@testing-library/svelte` the first time a
  component's behavior (not just its markup) needs a regression guard. No
  coverage threshold is enforced yet; add one only once the surface is broad
  enough that a number is meaningful. Noted 2026-09-11, narrowed 2026-10-09.

#### Frontend pure-module tests are split across two runners
- **What**: most `frontend/src/lib` helper tests (`frontier-geometry`, chart
  `scales`, `monitor-analytics`, `route-state`, the `*-state.ts` helpers,
  `session-roles`, `session-capabilities`, `skill-consultation-view`, usage
  `model-colors` and `unpriced-usage`) are root `node:test` files under
  `tests/` and run in `pnpm test`. The Vitest harness (`pnpm frontend:test`)
  holds the store tests plus `session-text`, `format`, `quota-pill`, and chart
  `layout`. `monitor-session-merge` and `monitor-token-totals` have a suite in
  each (`format`'s two were merged into Vitest on 2026-10-15).
- **Why or evidence**: the split hid existing coverage. The 2026-09-11
  coverage entry listed the root-tested modules as untested.
- **Next**: when the UI restructure moves or renames one of these modules, move
  its tests into a colocated Vitest file in the same change. Merge the
  duplicated suites at the same time.

### Cross-repo pattern-mining candidates (agentsview, 2026-09-13)

Flagged by a clone-mining report comparing `agentsview` (a Go/Svelte local
AI-agent session aggregator — same archetype as agentmonitor) against this repo.
The report is held outside this repository and is agent-generated. All three
items were checked against current code and a local store on 2026-10-01; the
entries below record what was measured, not the report's claims.

#### Codex OTEL `llm_request` events project item-less turns (selected for Wave A cleanup)
- **What**: `syncCodexSummaryLiveEvent` creates one projected turn for every
  Codex OTEL event, including `llm_request` and content-free `response` events
  that yield no item.
- **Decision**: revisit trigger met (maintainer, 2026-11-28) — superseded by the
  Wave A [Storage, Indexing, and Startup Health Spec](../specs/2026-11-28-storage-startup-health-spec.md)
  and [Execution Plan](../plans/2026-11-28-storage-startup-health-plan.md).
  Write-time creation is skipped when `buildCodexSummaryLiveItem()` returns
  `null`, and historical empty/dangling turns are removed via the
  preview/digest/ownership-gated `amon database prune-live-bloat` command while
  preserving session bounds and trace summaries.
- **Why or evidence**: on a local store on 2026-11-25 there were 2,790
  item-less Codex turns, about 5% of Codex turns, all titled `llm request` and
  mapping one-to-one to `llm_request` events, which carry no tokens or cost,
  and subsequent 2026-11-28 storage inspection showed empty/dangling
  `session_turns` plus orphaned live rows compounding `session_turns` growth.
  Turn creation had been unconditional since March. A read-only audit on
  disposable fixtures showed that removing empty turns must recompute
  `last_item_at`/`ended_at` and refresh `session_trace_summary` atomically,
  which Wave A enforces inside `prune-live-bloat`.
- **Next**: remove this entry once Wave A Tasks 4 and 7 land.

#### Watcher re-sync still reads, hashes and summarizes the whole session
- **What**: since 2026-10-07 a re-sync parses only the appended lines (see
  ARCHITECTURE, Session Browser And Live), but every sync still reads and hashes
  the whole file, and the trace summary of a session without events (mostly
  Codex) still projects its full transcript.
- **Why or evidence**: measured 2026-10-07 with `verify probe resync` on the
  largest local transcripts, a 10-line append: the parse went from about 0.19 s
  (Claude) and 0.33 s (Codex) to under 0.1 ms. What remains on the Codex
  transcript, about 0.14 s end to end, is mostly read and hash (about 0.06 s)
  and the trace summary (about 0.065 s). A Claude session with events
  summarizes in about 12 ms on the live store.
- **Next**: if appends to large Codex rollouts still block the server, derive the
  trace summary for event-less sessions incrementally, then hash only the bytes
  after a checkpoint, as `agentsview` does (`internal/sync/checkpoint.go`) with a
  trailing-anchor check; the periodic resync's full hash would remain the
  backstop for a changed prefix.
