# Backlog

Future-only gaps and opportunities worth revisiting. Capture recurring friction,
meaningful risk or cost, unresolved decisions, or concrete revisit triggers.
Fix simple, quick, or blocking issues inline when within the active task's scope.

[Open](#open) · [Deferred](#deferred) · [Roadmap](ROADMAP.md)

## Conventions

- **Entry** — State **What** and **Why or evidence**. Add the fields that help
  someone pick up the work.
  - **Next** — A concrete action an assigned agent can take.
  - **Decision needed** — A choice the maintainer must make before a specific
    stage can proceed. State the question, when it matters, the recommendation
    if supported, and the consequences.
  - **Revisit when** — A documented future condition for reconsidering the work.
  - **Done when** — An observable stopping point for selected work whose scope
    leaves that unclear.
- **Evidence:** date and source volatile claims. Support causal or performance
  claims with measurements, or label them **hypothesis, unmeasured**.
- **Delegation:** agents can execute entries directly. Recording a candidate does
  not expand the active task or select a roadmap priority. Use an issue when
  persistent discussion or coordination helps; no mandatory graduation step.
- **Before starting** — Verify that the concern and its premises still apply.
- **Ownership:** keep cross-repository work with the capability-owning repository.
  If an issue owns the details, retain only a useful linked summary here; avoid
  parallel checklists. Keep private evidence out of public entries and issues.
- **Closure:** reconcile affected entries as work lands. Remove resolved concerns,
  retain unresolved remainders, and preserve durable rationale in its owning
  reference. Roadmap records selected direction; Git and PRs hold routine shipped
  history. Revisit the broader list during prioritization or when stale entries
  impede work.
- **Queue marker:** a line `Queue: ready (verified <short-sha>, YYYY-MM-DD)` in an
  entry means the maintainer approved it for unattended agent work after its
  premise was verified at that commit. Only the maintainer's triage adds it;
  agents never add it on their own. Remove it when the premise changes or the
  entry needs a decision.

A past unmeasured Analytics fan-out claim nearly prompted a new endpoint before
a cheap latency probe disproved it. Keep hypotheses visibly separate from facts
so later readers know what still needs checking.

## Open

### Claude native context attachments

- **What**: Expose retained native skill-listing and instruction attachments in
  the existing session context view, with bounded metadata and hook reconciliation.
- **Why or evidence**: The 2026-11-27 parser inspection found attachments are
  classified as unused while instruction reach relies on hooks. Missing native
  projection is not evidence that instructions were absent.
- **Next**: Implement the
  [Claude attachment spec](../specs/2026-11-27-claude-native-context-attachments-spec.md).
  The Codex context-evidence repair has shipped in [#310](https://github.com/davisbuilds/agentmonitor/pull/310).

### Codex archived rollout discovery

- **What**: Include archived rollouts in historical import and session-browser
  recovery. Both `discoverCodexLogs` and `discoverCodexSessionFiles`, plus the
  live watcher, currently scope discovery to `$CODEX_HOME/sessions`.
- **Why or evidence**: source inspection on 2026-12-09 confirmed that bulk
  discovery and watch roots omit `$CODEX_HOME/archived_sessions`. Tool timing
  and explicit-path rollout sibling lookup already search both roots. OpenAI's
  [desktop troubleshooting reference](https://learn.chatgpt.com/docs/reference/troubleshooting#feedback-and-logs)
  documents both roots. Sessions archived before their first ingestion, or
  before rebuilding a lost projection, can therefore be missed. This is a
  discovery gap, not evidence that previously ingested sessions are deleted.
  A parser upgrade does not re-read archived sessions either, so a correction
  like the Fast-mode repricing needs the manual step in OPERATIONS.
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

### Persisted stat stamps trust same-tick rewrites

- **What** — Claude and Codex files whose recorded size and nanosecond mtime
  match `import_state` or `watched_files` are skipped without a read
  (`isUnchangedOnDisk` in `src/import/shared.ts`, `canSkipFileRead` in
  `src/watcher/index.ts`, and the paginated Codex `codexRolloutDependencyStamp`
  suffix). A same-size rewrite in the same timestamp tick as the recorded stat
  keeps both, so it is skipped until the file changes again; for a finished
  file that survives restarts. The in-memory Claude line-lineage fingerprint
  (`src/import/claude-line-lineage.ts`) has the same shape.
- **Why or evidence** — The in-memory Codex header and Antigravity hash caches
  had this shape, and a rollout-inventory test failed intermittently on Linux,
  where mtime advances in 1 ms ticks (2026-12-20). Those caches now store only
  settled files (`src/util/settled-mtime.ts`). Claude and Codex transcripts are
  normally appended, which changes size and heals the persisted skip; how often a
  final same-size rewrite happens is a **hypothesis, unmeasured**.
- **Next** — Record a stamp whose mtime is within the settled window of its stat
  as unverified (for example a null `file_mtime`) in every writer of both tables,
  so the next pass reads and hashes that file once, and cover it with a
  forced-mtime fixture like the one in `tests/codex-rollout-history.test.ts`.

### Guard emptied or truncated transcripts against deleting imported events

- **What** — An emptied (0-byte) or truncated transcript still reconciles to
  deleting its owned rows in `events`, whereas a missing (`ENOENT`) transcript
  retains its historical events.
- **Why or evidence** — During Stage A convergence (2026-12-09), keeping
  existing per-file reconciliation behavior on empty/truncated files was
  required for zero-difference parity (`SC-03`, plan critique finding N-A). A
  transient atomic rewrite or accidental truncation on disk can therefore strip
  previously imported usage rows if a reconcile runs while the file is empty or
  short.
- **Next** — Decide whether zero-byte or abruptly shortened transcripts should
  defer or skip destructive reconciliation (distinct from intentional parser
  rewrites), then add a targeted guard with fixtures covering atomic editor
  rewrites, intentional re-parses, and true log deletion.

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

### Codex aborts that leave no transcript record

- **What**: friction and misfire boundaries count a Codex interruption from the
  `<turn_aborted>` element Codex writes into the transcript (a user-role marker
  or a developer-role notice). Some aborts leave only an
  `event_msg/turn_aborted` lifecycle record, which the parser drops, so they
  are not counted.
- **Why or evidence**: a read-only scan of the rollouts still on disk on
  2026-12-04 found about 1 in 10 `event_msg/turn_aborted` records with neither
  element before them. Every element record sat directly before a lifecycle
  record, and no abort had both forms.
- **Next**: if the gap matters, persist `event_msg/turn_aborted` in the Codex
  parser as an interruption record (needs a re-sync) and count it once with the
  element it accompanies. Misfire eligibility is a separate choice:
  `buildAnalyticsSkillsHealth` assesses only `explicit_skill_tool`
  occurrences, so Codex reads stay misfire-ineligible.

### Messages counted as the user's that nobody typed

- **What**: a session's user-message count, and the Analytics totals built on
  it, count every user-role line that is not a tool result. Claude Code also
  uses that role for task notifications, compaction summaries, injected
  instructions, local commands and interruption markers.
- **Why or evidence**: on one host on 2026-12-30, about half of the lines
  counted (51%) were one of those: 25% task notifications, 11% injected
  instructions, 10% local commands, 4% compaction summaries, 1% interruption
  markers. Half of the sessions held at least one other than a local command.
- **Next**: count a line as the user's by what Claude Code records about it
  (`origin`, `promptSource`, `isMeta`, `isCompactSummary`), with the text as a
  fallback for older transcripts. Stored sessions need a re-sync to change, and
  message ordinals must not move. Check the Codex and Antigravity counts for the
  same gap.
- **Decision needed**: whether a local command counts as a user message. The
  visible totals would drop by about half on that host.

### Claude subagent links the transcripts cannot supply

- **What:** after schema v38, every Claude subagent whose spawn the store records
  is linked (`verify probe subagent-links`: `linkable_coverage` 1.0 on both
  hosts, 2026-12-09). Raw coverage stays lower because of spawns no transcript
  records:
  - Remote-synced parent transcripts (records without `version`, with
    `derived-from` and `data-flow-incomplete` records) that do not contain the
    Agent calls their subagents name: up to 29% of a host's Claude
    subagents.
  - Transcripts deleted before v36 from Claude Code builds that did not yet append
    the `agentId:` line: up to 9%.
  - Skills forked by a slash command. The launch is a `system/local_command`
    record (`<forked-skill-launch>`), not a tool call: up to 2%.
  - Parents absent from the store: up to 4%.
- **Why:** these children still attach to their parent through
  `parent_session_id`. Only the call-level link is missing.
- **Next:** read the subagent's `agent-<id>.meta.json` sidecar, which carries
  `toolUseId` and, for a nested agent, `parentAgentId`. That would link the
  spawns whose result errored. It would also let a nested Claude subagent name
  its spawning agent as its parent, as Codex does, instead of the root session.
  Decide whether forked skills should get a synthetic link from their launch
  record.

### Inter-agent text stored before prompt capture covered it

- **What:** with prompt capture off, Codex `inter_agent_message` live items now
  drop their text and keep their routing, as prompts and instructions do. Items
  projected before that change keep the text they were stored with, so a store
  that ran with prompt capture off can still hold inter-agent text in
  `session_items.payload_json`. Nothing removes it.
- **Why or evidence:** the redaction applies when an item is written; source
  inspection on 2026-12-14 found no pass that re-applies the policy to stored
  items. A Codex rollout re-projects under the current policy only when the
  watcher's Codex parser version changes or a re-sync rewrites messages it
  already projected.
- **Decision needed:** whether to scrub, before relying on prompt capture being
  off for stores that ran an earlier build. A scrub must decide:
  - Mechanism: an in-place rewrite of `inter_agent_message` payloads that lack
    `redacted` (keeping `author`, `recipient`, `message_type`, `encrypted`), or
    a Codex parser-version bump that re-projects every rollout (about a minute
    and a half on a 3 GB store) and also rebuilds items no longer matching the
    current normalizers.
  - Trigger: run only while prompt capture is off, and whether a later switch
    back on should restore text (re-projection would; an in-place rewrite would
    not).
  - Safety: an in-place rewrite is destructive, so it needs the validated
    rollback copy and its removal after verification.
  - Scope: the transcript (`messages`), its search index, and session and live
    turn titles keep prompt text with capture off for every prompt kind. Decide
    whether the scrub stays within live items or the setting should reach those
    stores too.
- **Revisit when:** a store is expected to hold no prompt text under prompt
  capture off, or the live-item policy next changes.

### Provider quota readings can't be refreshed on demand

A local consumer that gates work on quota can only wait for the next poll, and a
Claude reading stays stale while the Keychain token is expired, because the poller
skips silently and never renews it (unless the token file fallback is configured). **Next:** add
`POST /api/provider-quotas/:provider/refresh` (and an `amon` command) that runs the
provider's poll now and answers `refreshed` or `skipped` with a reason code
(`credential-expired`, `credential-missing`, `provider-error`, `timeout`), never
credential fields.

### Quota burn rate

- **What**: project when each provider's 5-hour and weekly windows run out at
  the current pace, from per-pool `provider_quota_bucket_history`.
- **Why or evidence**: the Monitor's quota pill shows only the latest reading.
  Legacy history started 2026-10-30 but could suppress changes within five minutes
  and bridge collection gaps. Schema 37 retains every changed reading and
  compresses only continuous equal observations, with distinct AGY quota pools.
  It does not reconstruct missing historical observations or infer cycles from
  shifting reset estimates.
- **Next**: use `pnpm --silent verify probe quota-forecast --json` to inspect
  per-pool coverage and compare conditional pace methods on eligible observed
  outcomes. Keep legacy evidence separate from schema-37 collection continuity.
  Inspect source and identity transitions: alternating native/statusline collectors
  or known/unknown account metadata can repeatedly split healthy collection before
  the recent-hour method reaches its required 45-minute span. Selected-provider
  single-account assumptions remove missing-identity blockers without joining
  those boundaries; more elapsed collection time alone may not solve this.
- **Revisit when**: the new history has enough observed coverage across weekly
  resets. Compare held-out forecasts against a simple pace baseline, report
  eligible coverage, and withhold estimates across unknown gaps or identities.
  Elapsed time alone is not evidence of usable training history.

### Stale status line readings fragment quota history

- **What**: the `claude-statusline` source interleaves stale readings with the
  `claude-oauth-usage` poll. A long-idle session keeps pushing the reading from
  its last response, so the same old values can alternate for days while the
  poll climbs.
- **Why or evidence**: observed on a real store, 2026-12-18. Plan value and
  quota forecasts count only rises in the high-water mark, so stale lower
  values add no movement and current figures hold, but the readings split
  history into thousands of short segments and inflate `decreases`.
- **Next**: within a window where both sources report, prefer the poll's
  readings and treat the status line as a fallback for spans the poll does not
  cover, either when segmenting history for analysis or when recording it.

### Ingestion

#### Record kinds filed as unused that carry something amon could use
- **What**: on 2026-12-24 every transcript record kind a store reported as
  unknown was classified from the structure of real records. Most are harness
  bookkeeping. These are filed as known but unused although each carries
  something the product does not have:
  - Codex `response_item/web_search_call` (search, open and find actions) and
    `tool_search_call` with its `tool_search_output`: tool activity the
    session browser and tool analytics never show.
  - Claude `session-owner`: the account and organization a session ran under.
    `quota-forecast` and `plan-yield` need an explicit single-account
    assumption when the account is unknown.
  - Claude `derived-from`: the sessions a transcript was derived from, and
    how. Lineage for resumed and remote-synced transcripts is inferred from
    copied lines today. It now also names the session that started this one
    (`subprocess`, first seen in 2.1.330, and `launch`, in 2.1.348). On
    2026-12-30 those were 34% of such links on one host and 65% on another.
    amon links none of these sessions to the one that started them. Some
    `launch` links have the type `unknown` and name an id no transcript on
    the host has.
  - Claude `fork-context-ref`: the parent session of a forked subagent, one
    of the links [the transcripts cannot supply](#claude-subagent-links-the-transcripts-cannot-supply).
  - Claude `call-started`: when a tool call began, written before its result
    exists. Tool timing starts from the assistant line, and a call with no
    result has no record of having started.
  - Claude `system/subagent_file_changes` and the `bashEditDiff` key on tool
    results (2.1.358): the files a shell command or a subagent changed, with
    lines added and removed. File changes are read from edit and write calls
    only, so a file changed through the shell is not counted.
- **Why or evidence**: structure only, from one host's transcripts; no
  consumer was built or measured. `call-started` first appeared in
  mid-December 2026 and `session-owner` in early November.
- **Next**: pick by consumer. The Codex search calls are the only ones that
  are missing product content, not a better source for something inferred.
- **Revisit when**: quota attribution has to tell accounts apart, or a
  lineage or subagent-link gap is traced to inference.

#### Codex skill use reported by its own log record
- **What**: Codex logs `codex.skill_invocation` for each skill use, with the
  turn, the skill's name and scope, and whether a person asked for it or Codex
  inferred it from a command. Nothing reads it. Skill counts come from reads of
  `SKILL.md`, so a skill placed directly in the prompt with no read is missed.
- **Why or evidence**: read from the Codex source at `rust-v0.180.0`
  (`core/src/skills.rs`); the name reached a store on 2026-12-28. Inferred uses
  are reported once per turn. How often a requested skill has no matching read
  is unmeasured, because the drift tally keeps names only.
- **Next**: replay one requested skill and one repeated read on a disposable
  store, and match on turn and skill name. Counting the record as another read
  would count the same use twice.

#### Extend native Codex tool-outcome coverage
- **What** — Native Codex result receipts carry call linkage, a timestamp,
  output size, and a bounded preview when capture is enabled. General native
  outcomes remain `unrecorded`. The transcript parser marks verified failed
  reads, and linked OTEL results contribute outcomes to Analytics and trace
  coverage when available.
- **Why or evidence**: 2026-10-26, local rollouts from Codex 0.154 to 0.163.
  - Tool outputs are free text (for example "Script completed", or a wall time).
  - The `item_completed` records that do carry `exit_code` and `status` use
    their own ids. Only a small share of them match a call's `call_id`.
  - Inferring an outcome from the output text would guess.
- **Next** — Recheck current rollouts for structured outcomes before expanding
  transcript-only coverage. Require linkage to `call_id` and keep unknown
  outcomes explicit. The preview can help a human investigate a call.

#### Claude import dry run over-reports re-keys across resumed transcripts
- **What**: `amon import --dry-run` can report more refreshed Claude events than
  the import then makes. A resumed transcript processed first re-keys its
  positional copies to their uuid ids; the original processed later then
  finds those ids taken and leaves its own rows alone. The dry run writes
  nothing, so the original still looks re-keyable and is counted as refreshed.
- **Why or evidence**: 2026-12-14, a disposable fixture of two resumed
  families after `costs repair-claude-usage`: a forced re-read previewed 10
  refreshed events and made 8, identically before and after the repaired-copy
  re-bill fix. The extra refreshes are id re-keys only; no usage is involved.
- **Next**: let a dry run carry the ids an earlier file in the same run would
  take into later files' collision checks.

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

#### A Claude transcript with a malformed line never records its import
- **What**: `importClaudeBytes` (`src/harnesses/claude.ts`) writes
  `import_state` only when the parse found no malformed line. A transcript
  with one malformed line anywhere, not only a partial last line, takes the
  insert-only path instead, so its import state is never committed.
- **Why or evidence**: source inspection, 2026-12-14. Such a file is re-read
  and re-parsed on every auto-import and sweep, the import scheduler logs
  "did not commit import_state; backing off" for it on every attempt
  indefinitely, and a parser upgrade is never recorded for it. How many
  stored transcripts carry a malformed interior line is unmeasured.
- **Decision needed**: whether a transcript whose malformed lines are all
  before its last line should commit its import state (and reconcile, which
  can delete rows the bad line no longer produces) or keep the insert-only
  path while recording that it was seen, so the scheduler stops retrying.
  Distinguish it from a partial last line, which is still being written.

### Pricing

#### Verify historical GPT-5.6 Sol pricing
- **What** — GPT-5.6 Sol has no promotional interval in its rate schedule in
  `src/pricing/data/codex.json`.
- **Why or evidence** — A 2026-11-20 check of the OpenAI pricing page recorded a
  temporary Sol promotion. The current public table does not establish its dates
  or rates, so usage inside that interval may be overstated.
  [OpenAI API pricing](https://developers.openai.com/api/docs/pricing)
- **Next** — Verify the promotion's effective dates and rates before encoding a
  schedule, and measure the effect with a read-only recalculation.

#### Codex rollout import ignores cache-write tokens
- **What** — `src/import/codex.ts` never reads `cache_write_input_tokens`, so a
  nonzero value would be billed as uncached input instead of at the cache-write
  rate. The OTEL path already separates cache writes.
- **Why or evidence** — No effect as of 2026-12-14: every usage record in one
  host's retained rollouts (February to December 2026) carries the field, and
  every value is zero.
- **Next** — Carry cache writes through the importer's usage accounting if Codex
  starts reporting nonzero values.

#### Fast-mode pricing rests on the requested tier
- **What**: A Codex request is priced Fast when its thread asked for that tier.
  Whether OpenAI billed every such request as Fast is unverified. Batch and Flex
  are priced at standard, and Codex OTEL exports carry no tier, so the live tail
  of a Fast session reads low until import.
- **Why it matters**: OpenAI's Fast rates are twice Standard on the GPT-5.6 and
  GPT-6 models, so a request billed at another tier is wrong by that factor.
- **Next**: Compare a Fast-mode period with OpenAI's own usage or billing figures
  if they become available per request or per day. Read the tier from OTEL if
  Codex starts exporting it.

#### Claude re-pricing of undated rows disagrees with recalc
- **What** — The Claude import reconcile (`src/import/claude-reconcile.ts`), the
  import usage refresh (`refreshImportedUsage` in `src/db/queries.ts`) and the
  Claude usage repair (`src/import/claude-usage-repair.ts`) price a stored row
  at its `client_timestamp` alone. A row with no client timestamp is priced at
  the current time, while `amon costs recalc`, cost provenance and the
  Antigravity importer and repair price it at the row's stored `created_at`
  through `storedEventPricingInstant`.
- **Why or evidence** — Across a dated rate change, such a row's estimate
  flips between two rates depending on which path last touched it. This is the
  same defect fixed for Antigravity on 2026-12-14. Claude transcript lines
  normally carry a timestamp, so the affected set is expected to be small
  (**hypothesis, unmeasured**).
- **Next** — Once the fix that stops re-imports from re-billing Claude copies
  zeroed by the usage repair has landed (it rewrites the same three paths),
  price these rows with `storedEventPricingInstant`, loading `created_at`
  with the stored row. Add a test per path that stores an undated row before a
  dated rate change and checks that re-import, refresh or repair and a recalc
  agree.

#### Imported Claude cost runs below Claude Code's own running cost, inside the main models
- **What** — The 2026-10-27 comparison measured a few percent less imported
  cost than the harness reports on the main models with matching rates.
  Compactions explained about two fifths of the observed gap. The source of
  the remainder and current coverage are unverified.
- **Why or evidence**:
  - **History.** After the 2026-09-27 repair, sessions read about 10-15% below
    the harness. Billing 1-hour cache writes at their own rate (2026-10-04)
    closed about half of that. On 2026-10-26 imported cost was 0.962 of the
    harness's, weighted by cost.
  - **Rates agree on the main models (2026-10-27).** Pricing each checkpoint's
    own tokens at amon's rates reproduces the harness's cost to within 0.1% on
    Opus 5.5, Opus 4.8, Opus 5, Sonnet 5 and Fable 5.1. `costs check-sessions`
    now reports this as `coverage` beside the ratio.
  - **Sonnet 5.5 pricing differed in the October comparison.** Claude Code
    (2.1.311) billed cache reads at 0.1x base input. AgentMonitor used 0.05x
    from Anthropic's published rate at the time, so those sessions read low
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

### Reliability And Observability

#### Harness drift: detect upstream changes that degrade what amon shows
- **What**: notice, in the running server and attributed to a harness
  version, when Claude Code, Codex or Antigravity changes a format the
  parsers depend on. The contract and its slices (D0 to D8) are in the
  [harness drift spec](../specs/2026-12-24-harness-drift-spec.md).
- **Why or evidence**: a 2026-12-24 review of six months of merged pull
  requests found every upstream change silent, and format changes found one
  to three months late by manual audit. A 2026-12-15 audit alone uncovered an
  Antigravity storage move, new Antigravity transcript keys, a collapse in
  Antigravity subagent-link coverage, and unknown record types on all three
  harnesses. Two more unknown Claude record types appeared in the two days
  after it. Detectors exist (`verify probe ingestion`, `subagent-links`,
  `costs check-sessions`), but nothing runs them, keeps their history, or
  ties a result to a harness version.
- **Next**: work the spec's slices in its stated order. Its open questions
  say which slice each one blocks and which are the maintainer's to decide.
- **Decision needed**: who runs `amon drift report` each week, and where
  that task lives. The report explains each finding and proposes nothing on
  its own; a finding is closed by a commit (a catalog entry, a parser fix, or
  an accepted fall). Each host has its own store, so the task runs on every
  host. Until it is decided the header notice is the only prompt.

#### Codex changes seen in its source and not yet in any rollout
- **What**: three changes found by reading Codex's source from 0.172.0 to
  0.180.0, ahead of the data.
  1. **A reviewer's usage in the parent's rollout (0.175.0).** Codex persists
     `event_msg/raw_response_completed` when it carries a `guardian` value:
     the tokens an approval review used, kept apart from the thread's own
     totals. Nothing reads it. For a review that keeps no rollout it is the
     only record of that usage outside OpenTelemetry. The kind is left out of
     the catalog on purpose, so the notice reports it when it first arrives.
  2. **A grouped skill catalog (0.178.0).** A second layout, with the heading
     `### Available plugins and skills` and bracketed paths, which
     `src/skills/codex-catalog.ts` does not accept. It is off by default and
     a model's catalog entry can turn it on. Until it is read, those
     catalogs report as an unsupported format, not as wrong data.
  3. **Each usage record names its model (0.174.0).** The import prices a
     request with the turn's model and drops the record's own. They agreed on
     every record one host holds, so nothing is wrong today. They could
     differ if Codex switches models inside a turn, which is off by default.
- **Why or evidence**: read from the source at the release tags. On
  2026-12-28 neither of two hosts' rollouts held a record of the first two.
- **Next**: for 1, import the usage under the reviewer's model. A reviewer
  that keeps its own rollout writes the same request there under the same
  `response_id`, and an import's event id includes the session, so match on
  the response id or both are counted. For 3, take the record's model and
  fall back to the turn's.
- **Revisit when**: the header notice names the kind in 1, or a skill catalog
  reports an unsupported format.

#### Antigravity data seen in 1.6 and not read
- **What**: three things found by reading the 1.5.31 to 1.6.6 release notes
  and the descriptors in the 1.6.6 binary.
  1. **How a conversation was launched.** `CortexTrajectoryMetadata` field 25,
     `interaction_mode`, is 1 for interactive and 2 for non-interactive. amon
     sets an invocation mode for Claude Code and Codex sessions and none for
     Antigravity.
  2. **A `config` step.** The 1.6.0 notes say some conversations record a
     configuration step before the first prompt. The importer files a step of
     unknown kind as a response, so one would add a response nobody wrote. The
     kind is left out of the catalog so the drift notice reports the first.
  3. **The quota that governs the selected model.** Since 1.6.5 the status
     line names it in `model.quota_bucket`. The bridge receives and ignores it.
- **Why or evidence**: on 2026-12-30 every conversation one host kept from
  December carried 1. On another host every one carried 2, and those whose
  log was still there had started in print mode. No conversation on either
  host holds a `config` step.
- **Next**: for 1, read the field in the importer and set the session's mode;
  stored sessions need a re-import. Check what a subagent of a non-interactive
  run carries first. For 2, map field 160 to no event once a real one shows
  its shape.
- **Revisit when**: the header notice names `sqlite/field:160`, or a view
  splits interactive from headless work.

#### What the dropped-input counts left open
- **What**: four things the drift spec's D4 slice counts or found and does
  not fix.
  1. **Claude Code's OpenTelemetry mapping is unmeasured.** No host measured
     exports Claude Code telemetry, so `src/otel/known-unused.ts` has no
     Claude entries and the Claude name tables were checked against fixtures
     only. The first host that turns the export on may raise findings for
     names that are expected. An `api_request` whose reply stopped early
     (`request_status` of `cancelled` or `failed`, 2.1.349) is stored as a
     success; its cost and tokens are right, though the output count can be an
     estimate.
  2. **A token count of unknown type is still stored as input tokens.** It is
     now counted and raised as a finding, and the stored value is unchanged.
     Whether to drop it, store it untyped, or keep adding it to input is a
     product decision about what the totals mean.
  3. **Trace spans are not counted.** `/api/otel/v1/traces` stores spans for
     trace quality and gives no outcome to a span it does not use.
  4. **The quota poll's own Codex launch sends telemetry back to the server.**
     `src/provider-quotas/codex.ts` starts `codex app-server` every minute
     under the user's Codex configuration, so each launch exports a model-list
     lookup, log lines and operational metrics to the OTEL routes. None of it
     is stored and the known list covers it, but on a host that rarely runs a
     turn it is nearly all the Codex input the counts see.
- **Why or evidence**: measured 2026-12-25 on one real Codex run and both
  hosts' server logs. Every dropped metric name in those logs was Codex's.
- **Next**: for 1, turn the export on for one session on a test store and
  run `amon drift report`; list what is expected. For 3, count spans by name
  the way log records are, once a view depends on a span name. For 4, start
  the poll's process with telemetry export off, after checking which
  configuration override the installed Codex honours.
- **Decision needed**: 2.

#### Coverage gaps found while measuring harness drift
- **What**: five things the 2026-12-24 to 2026-12-25 drift measurements
  turned up that no slice of the drift spec owns.
  1. **Guardian threads.** Codex Desktop writes a three-line stub rollout
     for each guardian thread. On one host about three quarters of the Codex
     rollouts hold no model output. The guardian's token use does reach the
     store, over OpenTelemetry under the model `codex-auto-review`, and is
     stored with no cost because that alias has no public rate (checked
     2026-12-26; under 1% of one host's Codex tokens in three weeks). What a
     stub holds was not read.
  2. **Short Claude Code sessions.** Fewer than half of the sessions that
     reported under five hook events have a transcript, and 4% of those with
     five or more have none. The first is expected of sessions that never ran
     a turn; the second is unexplained.
  3. **No cross-host view.** Drift findings, like every other read, cover one
     host's store. Three false findings on one host were invisible from the
     other until someone opened its app.
  4. **Remote-control transcripts.** One host holds transcripts nested under
     a `remote-control/` directory inside a session. Whether they are linked
     to that session was not checked.
  5. **Fixture transcripts in a real projects folder.** Four `parity-*.jsonl`
     files sit under a real Claude projects directory and are read as
     transcripts. They look like test output; what wrote them is unconfirmed.
- **Why or evidence**: measured on two hosts' stores and transcript
  directories while setting the drift signals' thresholds. Each is a gap in
  what the store holds, not a format change, so the drift signals do not
  cover it.
- **Next**: for 5, find the writer (a parity test or script given a real
  Claude directory) and make it use a temporary one. For 1, 2 and 4, add a
  `verify probe` that counts each on a snapshot before deciding whether any
  is a defect.

#### The rollback guards infer what `rollback.db` was taken for
- **What**: the parser-upgrade guard and the schema upgrade decide whether an
  existing `rollback.db` is the pre-upgrade copy by comparing parse timestamps
  in `watched_files` and `import_state` with the copy. Nothing records which
  upgrade took the copy. Two cases still keep or replace the wrong copy:
  1. A second parser upgrade arriving while the first sweep is unfinished
     replaces the first sweep's copy. The files the first sweep rewrote are
     stale for the second and newer than the copy, which is the same signal as
     a copy left from an earlier upgrade.
  2. A sweep whose import phase stays pending for a long time (auto-import off
     for a Claude or Codex import upgrade, then turned back on) counts as
     resuming and keeps its first copy, which predates the writes made since.
- **Why or evidence**: traced while fixing the leftover-copy and
  schema-overwrite cases, 2026-12-14. Both need back-to-back upgrades or
  non-default settings; neither was observed on a real store. On 2026-12-17,
  #445 and #447 raised the Antigravity watcher version (to 4, then 5) and merged
  31 minutes apart, and a multi-GB store was upgraded for each in turn. Whether
  the second upgrade started during the first sweep was not recorded.
  OPERATIONS.md now says to upgrade once, after the last such change.
- **Decision needed**: whether to record the copy's purpose (the schema or
  parser targets it protects, and the copy's size and mtime) in a sidecar file
  beside `rollback.db` or in a table, which needs a schema version. Either
  changes the documented cleanup in OPERATIONS.md (Manual Backup Retention).
  Recommendation: wait for one of the cases to occur.
- **Revisit when**: a release raises a parser version less than a day after
  another one did, or an operator reports a rollback copy older than expected.

#### Warn on stale `data/backups/rollback.db` after startup upgrades settle
- **What**: add a non-destructive `amon doctor` check (and optional `/api/health`
  notice) when `data/backups/rollback.db` remains on disk after
  `startup.ready === true` and `watcher_synced === true`, reporting its size and
  age and pointing to `docs/system/OPERATIONS.md#manual-backup-retention`
  without auto-deleting it.
- **Why or evidence**: observed 2026-12-17 across multi-GB parser-upgrade
  rollouts. Each schema or parser upgrade copies the full SQLite store (hundreds
  of MB to multiple GB) to `data/backups/rollback.db`; because removal is
  manual, copies from earlier upgrades can linger unnoticed for days.
- **Next**: surface `rollback.db` presence, size, and mtime in `amon doctor`
  once no upgrade or backfill is pending, keeping deletion explicit so operators
  verify service health and upgraded data first.

#### Move `verify:skill-context-built` Playwright output out of the checkout
- **What**: write `pnpm verify:skill-context-built` browser artifacts to
  `os.tmpdir()` (and clean them up on exit) instead of leaving files under
  `output/playwright/` inside the repository or worktree root.
- **Why or evidence**: observed 2026-12-17 while verifying PR #447. Running
  `pnpm verify:skill-context-built` (`scripts/verify-skill-context-built.mjs`)
  left 3 disposable files (~185 KB) under `output/playwright/`, outside the
  standard `test-results/` and `playwright-report/` paths, which blocked clean
  worktree teardown until removed manually.
- **Next**: update `scripts/verify-skill-context-built.mjs` to create a temp
  directory under `os.tmpdir()` and remove it in a `finally` block, matching the
  temp-dir cleanup invariant enforced by `pnpm test`.

#### Test hygiene and fixture alignment from Antigravity Parity V2
- **What**: address four recurring test-maintenance traps observed across the
  Antigravity Parity V2 PRs:
  1. **Read-path assertions:** test projected browsing/live columns through v2
     readers (`getLiveSession`, `listLiveSessions`, `getSessionSkillContext`)
     rather than only raw `browsing_sessions` SQL, so read-time normalization
     (such as `effectiveLiveStatus`) cannot silently negate write-time values.
  2. **Single parser-version pin:** keep exact `importParserVersion` and
     `watcherParserVersion` equality checks in `tests/harness-registry.test.ts`
     only; use `>= N` or dynamic `adapter.*ParserVersion` in feature tests so
     stacked parser-bumping PRs do not break unrelated tests.
  3. **Shared E2E seed helper:** extract a small fixture helper for synthetic
     `events` and `browsing_sessions` inserts across `e2e/*.spec.ts` so
     invariants (such as `client_timestamp` on `source = 'import'` events)
     update in one place instead of multiple specs.
  4. **Linear delimiter / exact-line checks:** prefer index-based delimiters and
     exact-line equality over permissive regexes or `.includes('https://...')`
     URL checks in parsers and tests to avoid dropping parenthesized workspace
     paths and triggering CodeQL `js/incomplete-url-substring-sanitization`
     alerts.
- **Why or evidence**: each trap caused a CI or review round-trip during
  2026-12-16–2026-12-17 (PRs #431, #444, #445, and #447).
- **Next**: add a shared `e2e/` insert helper, convert remaining hardcoded
  exact parser-version assertions outside `tests/harness-registry.test.ts` to
  `>= N` or dynamic adapter references, and enforce v2 read-path assertions on
  new browsing/live projection tests.

#### `CODEX_HOME` resolution and the doctor's Codex OTEL check
- **What**: the Codex importer, watcher, and tool-timing reader use `CODEX_HOME`
  as given, while `amon doctor` expands a leading `~` and resolves it against the
  working directory, and `amon service install` records it as an absolute path.
  The doctor's Codex OTEL check also passes on any `config.toml` that contains
  `[otel` and mentions `agentmonitor` anywhere.
- **Why or evidence**: found 2026-12-14 while giving `AGENTMONITOR_CLAUDE_DIR`
  and `AGENTMONITOR_ANTIGRAVITY_DIR` one resolver (`src/history-roots.ts`) and
  making the Claude hooks check read what `amon hooks install claude` writes.
  A `~` or relative `CODEX_HOME` makes the doctor inspect a directory the
  runtime never reads.
- **Decision needed**: Codex itself reads `CODEX_HOME`, so whether AgentMonitor
  should expand `~` the way Codex does or use the value exactly as given is a
  question of matching Codex, not of matching `AGENTMONITOR_*` settings. Decide
  that first, then add a `resolveCodexHome` beside the other resolvers and parse
  the `[otel]` table in the doctor rather than matching substrings.

#### A failed operational insert fails the request after usage is stored
- **What**: the OTLP metrics route stores usage events before operational
  points; if the operational insert throws, the request returns 500 after the
  usage events were written. The exporter then retries the whole batch.
- **Why or evidence**: noted 2026-10-09 while adding operational retry dedup.
  Usage events and operational points both dedup resends now, so a retry
  should not double-count; whether the partial write leaves anything else
  inconsistent is unchecked.
- **Next** — Check whether a failed operational insert leaves any other state
  inconsistent after usage is stored.
- **Revisit when**: an operational insert failure shows up in the logs, or the
  metrics route gains another write. Then wrap both writes in one transaction.

#### Operational metrics UI surface (follow-up to the shipped ingestion)
- **What**: operational OTEL metrics now ingest into `otel_metrics` and read via
  `GET /api/v2/metrics` (shipped 2026-09-04; see `src/api/v2/router.ts` and
  `src/db/otel-metrics.ts`), but there is no `/app/`
  surface yet — no Codex consolidation-health panel or rate-limit-skip view.
- **Why it matters**: the data is queryable but an operator still has to hit the
  API by hand. A small Monitor/Analytics panel ("is memory consolidation running,
  and which states is it hitting?") is the payoff that motivated the ingestion.
- **Next** — Build Codex operational observability into the console using the
  existing metrics read (name×attrs → occurrences/last-seen). Noted 2026-09-04.

#### CLI repairs that read before they write can fail as locked beside the server
- **What**: a deferred transaction that has read cannot wait for another
  writer: SQLite fails its first write as "database is locked" at once,
  regardless of the 30 s busy timeout. Commands run while the server writes hit
  this. `amon sessions repair-projects` was fixed (2026-11-07, `.immediate()`,
  `tests/project-repair-lock.test.ts`). Wave A corrected preview and dry-run
  paths. Codex and Antigravity usage repair now acquire exclusive runtime
  ownership on apply. Remaining candidates include Claude usage repair and
  the manual sync title backfill in `src/harnesses/claude.ts`.
- **Why or evidence**: on the live store, 2 of 5 timed `repair-projects`
  previews failed in 0.6 s with the server running; a standalone probe (read,
  then write while another process holds the write lock) fails in 0 ms
  deferred and succeeds after the other commit with `.immediate()`. Wave A's
  read-only preview matrix does not establish apply-path behavior.
- **Next** — Exercise the remaining write paths with a child writer. Establish
  whether each command should wait for a writer or require exclusive ownership.
  Verify that writes and summary updates use the caller's database handle and
  roll back together on failure. Claude and Codex import coordination shipped
  in Stage A (`amon import` acquires exclusive runtime ownership and refuses
  while a server owns the store).

#### The live items API orders by row id, not transcript order
- **What**: `getSessionItems` (`src/db/v2-queries.ts`) pages and orders
  session items by `id`, while the other item readers (trace quality, Git
  result lookups) order by `ordinal, id`. An item inserted after a later one,
  for example a live row written before an import fills an earlier gap, is
  shown out of transcript order in the session viewer.
- **Why or evidence**: source inspection, 2026-12-14. The `cursor` and
  `before` values are item ids, and the client reads new items with `cursor`
  as "after the newest id held". Ordering by `ordinal` under an id cursor
  would skip or repeat items across pages. How often stored ids and ordinals
  disagree is unmeasured.
- **Decision needed**: whether to change the live items cursor contract to a
  composite `(ordinal, id)` cursor (the frontend store and the `readers`
  verification walk change with it), or keep id order and accept the
  out-of-order display. Matters before any change that inserts items out of
  ordinal order more often.

#### `codex-import-twins` can no longer select anything
- **What**: `prune-live-bloat --category codex-import-twins` finds a twin only
  through a `rollout-` keyed browser row. The Codex native-identity migration
  renamed or merged those rows into native-UUID sessions, so the category
  selects nothing and `database storage --detailed` always reports zero
  twins.
- **Why or evidence**: source inspection of `src/db/live-bloat-codex-twins.ts`
  and `src/db/migrations/codex-native-identity.ts`, 2026-12-14. A rollout row
  the migration could not resolve keeps its `rollout-` id but also yields no
  native identity, so it cannot form a twin either.
- **Decision needed**: remove the category (and its storage report field and
  CLI suggestion), or redefine it for whatever duplicate shape remains after
  the migration, if one is measured on a real store.

#### `database compact --backup` cannot write to the fixed rollback path
- **What**: Manual backup retention in `docs/system/OPERATIONS.md` says to
  point `amon database compact --backup` at the fixed rollback path, but
  compact always refuses an existing backup file, and its error tells the
  operator to pass `--replace`, a flag compact does not accept.
- **Why or evidence**: source inspection of `src/db/compact.ts` (`replace:
  false`) and `src/db/backup.ts`, 2026-12-14.
- **Decision needed**: add `--replace` to `compact` (matching `database
  backup`), or change the documented procedure to remove the previous
  rollback copy first, and make compact's refusal message name the remedy that
  applies to it. Update the rollback section of OPERATIONS.md with the choice.

### Cost per outcome

Cost per outcome counts a pull request once it lands on main. The controlled
agent comparison (`verify probe outcome-comparison`,
`GET /api/v2/analytics/outcome-comparison`, `amon analytics outcome-comparison`,
and the Git sub-view panel) is implemented.
[Revert detection](#whether-merged-work-stayed-merged) remains deferred.

#### Harness, model and plan cost comparison
- **What**: answer, per harness (Claude Code, Codex, Antigravity) and plan: how
  many tokens and how much API-equivalent cost a subscription plan yields per
  5-hour and weekly window; whether that yield changes over time (plan or
  limit changes); and quota consumed per merged outcome. Requested by the
  maintainer on 2026-11-25.
- **Why or evidence** — Design and investigation are done (2026-12-18): the
  [plan value design](../design/2026-12-18-plan-value-design.md) records the
  survey (nothing ported), the quota-to-usage join, its window, identity, pool
  and plan conditions, and the unexplained-movement measure. The first stage is
  built: Analytics → Usage → Plan value, `GET /api/v2/usage/plan-value` and
  `amon usage plan-value` serve per-plan yield over the movement local usage
  explains, with its range, windows used elsewhere, a floor over all movement,
  and the observed fraction, from the analysis in `src/usage/plan-yield.ts`,
  which `pnpm --silent verify probe plan-yield` also runs. Per-model yield is
  not estimable from one movement per cycle; only the model mix is reported.
  Quota is account-wide while a store is one machine's, so windows of accounts
  used on several machines are counted as used elsewhere rather than given a
  yield.
- **Next**: add quota per merged pull request in the Git sub-view beside cost
  per pull request, allocated the way cost per outcome allocates dollars, from
  the movement per run the analysis already computes.
- **Done when** — the Git sub-view shows quota per merged pull request.

#### A merged pull request reported missing never gets its details
- **What**: a merged pull request stored before its size and commits were read
  stays due for them. If GitHub then answers `NOT_FOUND` (a transferred
  repository, lost access), `syncPullRequestStates` keeps the merged state but
  sets `details_at`, so its details are never asked for again, even if access
  returns.
- **Why or evidence**: fixture run, 2026-12-14: after one `NOT_FOUND` answer
  the row reads `MERGED` with `details_at` set, and no lookup is made over the
  next 30 days. Setting `details_at` was deliberate (a merged row is not asked
  about on every pass), and a partial answer is retried on the next pass by
  design; the store cannot tell the two apart, since both leave a merged row
  awaiting details.
- **Decision needed**: retry a merged row awaiting details only after
  `PULL_REQUEST_RECHECK_MS` (no schema change, but partial answers would also
  wait an hour instead of retrying on the next pass), or record why details
  are missing in a new column so `NOT_FOUND` waits for the recheck interval
  while a partial answer retries at once. Recommendation: the recheck interval
  for both, unless partial answers are common.

### Implicit state machines (audit 2026-11-11)

An audit for lifecycle state encoded as loose strings, nullable column
combinations or independent flags. Fixed in the same change: the Monitor
session sweep (now broadcast with its transitions), the named live-status sets,
the compressed-rollout reparse marker, and the request races in the live
stream, Monitor reload, Quality detail and session viewer
(`frontend/src/lib/stores/latest-request.ts`). What remains, from source
tracing on 2026-11-11; each was traced but not reproduced unless it says so.

#### Available quota rows overload `error_message`
- **What**: `POST /api/provider-quotas/:provider` now validates `status` against
  `'available' | 'unavailable' | 'error'`, but Codex's app-server adapter still
  stores `rateLimitReachedType` in `error_message` on available rows, which the
  pill never shows. An available row's `error_message` also records a failed
  refresh from the provider's other collector (Claude OAuth poll, Antigravity CLI
  poll). Consumers tell the two apart only by `updated_at` being later than
  `windows_observed_at`.
- **Why or evidence**: quota collection state is one row per provider. The
  other collector's failure is kept only until the reading's own collector next
  writes, so a statusline that pushes often hides a poll that keeps failing.
- **Next**: decide whether `rateLimitReachedType` belongs in its own field or
  should only surface when quota is exhausted.
- **Decision needed**: whether to keep collection state per (provider, source),
  so each collector's last attempt, status and error persist and are reported
  separately. It needs a schema change and a response field.

#### Runtime lock: stale-lock removal can race (hypothesis, unmeasured)
- **What**: in `src/runtime-ownership.ts`, a contender that read a stale lock
  unlinks it without re-checking the token. A second contender may have
  replaced it in the meantime. A reused PID after a reboot also reads as alive,
  since `startedAt` is never compared with the process start.
- **Next** — Extend `tests/runtime-ownership.test.ts` to race contenders against
  a pre-seeded stale lock. Require stale-owner recovery to keep a newer owner's
  lock intact under that interleaving.

#### Live item and turn statuses mix vocabularies
- **What**: `session_items.status` and `session_turns.status` hold event
  statuses, `completed`, raw vendor statuses and event types
  (`src/live/codex-adapter.ts`). The tool-outcome tallies in
  `src/db/v2-queries.ts` count only `status IN ('success', 'error')`. That
  leaves `timeout` results out of both the numerator and the denominator; it
  is not clear whether that is intended.
- **Next**: list the stored values per producer with a read-only probe before
  choosing a normalized vocabulary.

#### Projected tool calls without a result default to `success`
- **What**: the live adapters store `status = 'success'` on every projected
  item that the source gave no status, including transcript `tool_call` items.
  The trace projection now ignores that default when the call's result says
  `outcome: unrecorded`, but an item-projected call with no result at all (a
  Codex call that never returned, for example) still reports `success`. A
  Claude hook `tool_call` item stores the hook event's real status in the same
  column, so the projection cannot drop the default without dropping that
  evidence. The message projection already reports such calls as unknown.
- **Why or evidence**: 2026-12-14, on a disposable Codex rollout fixture of 8
  calls, the 5 item-projected calls with no result kept `success` while the
  messages-only projection of the same sessions reported all 8 as unknown. Trace tool-outcome coverage
  already says `unrecorded` for those calls.
- **Decision needed**: whether projected `tool_call` items without a source
  status should store null instead of `success`. That changes stored rows and
  the live item API, so it needs a reprojection plan and a check of every
  `session_items.status` reader (see the entry above).

#### Watcher error rows retry silently
- **What** — A `watched_files` row with `status = 'error'` is eligible for retry
  on each resync. `amon sync sessions --json` and `verify probe ingestion`
  expose aggregate error counts. They do not identify files that fail
  repeatedly or record attempt counts.
- **Next** — Add a local per-file diagnostic with the last failure and retry
  count so operators can distinguish persistent errors from intermittent ones.

#### Frontend: remaining stale-slice and shared-flag sites
- **What**:
  - **Sessions list:** shows the old filter's rows next to a load error, and its
    Retry reloads from the first page.
  - **Insights:** one `error` field is shared by load, generate and delete.
  - **SSE connection state:** `sse.ts` and `live-sse.ts` duplicate the
    connection state and the backoff.
  - **Smaller races:** collapsing a subagent row while it loads can re-expand
    it when the request resolves. `pins.loadAll` has no request guard.
  - **Hand-rolled counters:** parts of Analytics, Usage facets, Insights, Search,
    Benchmarks, and the sessions list still use their own latest-request counters.
- **Next**: tag each slice's data with the query that produced it, as
  `analytics.changeMarkersSlice` does. Move a store's counter to
  `latestRequest()` when the store is next changed for another reason.

### Interaction patterns not adopted (UI audit 2026-12-16)

An audit of `/app/` against common interaction patterns shipped popover and
disclosure motion, 24px pointer targets, and literal search fallback. These
remain, each needing a decision or more than a small change:

- **Pin waits on the server and fails silently.** The button shows "Saving…"
  until the request returns, and a failure only logs to the console before the
  button reverts to "Pin". **Next:** report the failure beside the button; an
  optimistic flip with rollback is optional on a loopback server, where the
  round trip is already short (**hypothesis, unmeasured** on large stores).
- **Opening a Monitor card replaces the page.** The session view does not grow
  from the card that opened it. **Decision needed:** whether to animate the card
  into the session view with the browser's View Transitions API (no
  dependency); the alternative is leaving navigation instant.
- **No press acknowledgement on confirm actions** (Pin, Export CSV, Refresh).
  The usual pulse overshoots, which DESIGN.md's "no bounce" rule forbids.
  **Decision needed:** allow a non-overshooting press scale, or keep the label
  change as the only acknowledgement.
- **Narrow and touch screens.** At 390px the header shows only the Monitor tab;
  the other tabs scroll out of view with no cue. The per-message Pin button
  appears only on hover, so a touch screen never shows it, and targets are
  sized for a mouse rather than 44px for touch. **Decision needed:** whether
  touch use of a loopback dashboard matters enough to adapt the header and
  per-row actions.
- **Search does not say when it read a query literally.** A query that is not
  valid search syntax is matched word by word without telling the reader.
  **Decision needed:** add a field to the `/api/v2/search` response and a note
  in the results, which changes the response contract.

## Deferred

These follow-ups have a recorded revisit condition or an explicit place in
[Roadmap Later](ROADMAP.md#later).

### Tier 2 index consolidation

- **Decision** — Retain `idx_events_session_reconcile`,
  `idx_events_session_window`, `idx_events_observed_identity`, and the trailing
  columns of `idx_events_agent_tool_order`. Keep the audited live turn and item
  indexes.
- The 2026-11-29 Wave A audit of `events`, `session_turns`, and `session_items`
  matched 715 SQL shapes, including 188 writers, to a catalog with `sqlite_stat1`
  absent. It proposed zero drops.
- Seven paired runs on a synthetic 300,000-event store confirmed the plan
  regressions. A single merged session index raised the warm usage count
  from 0.270 ms to 0.689 ms and lost two time-search terms. Dropping
  observed identity changed a covering scan to a non-covering scan and
  raised the unfiltered warm read from 393 ms to 481 ms. A summary-only
  replacement undercounted observed sessions on a partially projected store.
  Narrowing the tool index lost covering Monitor reads. Dropping both trailing columns raised
  the warm agent/tool count from 1.35 ms to 34.95 ms.
- **Revisit when** — A candidate maintains output parity, keeps every audited
  plan's coverage, and stays within the plan's latency threshold.
  [Index verification procedure](../system/OPERATIONS.md#probing-the-installed-service)

### Subsecond startup on cold, multi-gigabyte stores

- The 2026-11-29 Wave A matched-copy test measured median HTTP 200 times of 6.70 s
  and 6.72 s. Its cause remains unresolved; later measurements use a different
  store and cache conditions.
- On 2026-12-09, build `324c9dc9` on macOS/arm64 with Node 24.22.3 opened
  fresh copies of a 2.98 GB current-schema `verify probe snapshot`.
  Three `node dist/cli.js serve --no-portless --no-watch --no-import` launches
  had median bind/first HTTP 200/readiness times of 119/309/447 ms.
- With watchers enabled against existing Claude/Codex transcripts, three
  launches had medians of 110/281/3,179 ms across 1,149 files (6 parsed,
  1,143 skipped, no errors). The Codex sweep took 2.33–2.71 s; health polls
  stayed successful, with a worst observed latency of 681 ms. Each run used
  an isolated database, HOME and spools, with native provider collection
  disabled or unavailable. Source files were read without modification but
  could change concurrently.
- Fresh-process/SQLite caches do not establish cold-disk performance: the OS
  file cache was uncontrolled and potentially warm. Antigravity, parser upgrades,
  and summary-version backfills were not measured. No optimization was justified
  by this sample.
- **Revisit when** — A current-schema store is reproducibly slow. Preserve its
  input and runtime/cache conditions. Measure launch-to-bind, first HTTP 200,
  `startup.ready`, and `startup.watcher_synced` separately, first with collectors
  disabled and then with representative sources.
  [Startup readiness contract](../api/README.md#startup-health-and-readiness)

### Mini and MacBook activity live in separate stores

- **What**: since 2026-11-11 the mini runs its own amon login service, so its
  hooks, Codex OTEL and transcripts are recorded, in a store of its own. Neither
  dashboard shows the other host's sessions.
- **Revisit when**: deferred by the maintainer (2026-11-20): a cross-host view
  is not wanted for now. Revisit when it is, or when a total or comparison
  (Usage spend, cost per outcome) must cover work done on both hosts. Options
  then: forward the mini's OTEL and hooks to the MacBook (ingestion is
  loopback-only today), or a periodic export from one store into the other.

### Explicit provenance for unresolved historical timestamps

- **What**: the conservative timestamp repair leaves fields without matching
  event/turn lineage unchanged. Current integration-mode labels alone cannot
  establish whether those timestamps denote producer time or observation time.
- **Why or evidence**: the repair's `unresolvedFields` counter and refusal cases
  in `tests/repair-summary-timestamps.test.ts` make this limitation explicit.
- **Revisit when**: a consumer needs those excluded historical dates. Establish
  stronger source evidence or expose unknown provenance explicitly; do not loosen
  the repair predicates merely to drive the unresolved count to zero.

### Preserve pricing route evidence for unpriced benchmark comparators
- **What** — `laguna-s-2.1` and `nemotron-3-ultra` are absent from the rate
  registry as of 2026-12-09. Benchmark imports with usage and an unknown rate
  keep cost null and report an error.
- **Why or evidence** — OpenRouter's model listing on 2026-10-09 offered both
  paid and free routes for the candidate models. A canonical model label
  does not identify the billed route, and the mapping from `nemotron-3-ultra`
  to the 550B variant remains unverified.
- **Revisit when** — A run uses either comparator and needs cost data. Verify
  the exact routed model, route and effective rate from run evidence before
  adding pricing. Keep different routes distinguishable in the import.

### The warehouse export still buckets UTC days
- **What**: every user-facing day is now a local day in the reporting zone
  (2026-09-23), but `src/warehouse/*` still derives its `day` column from the
  UTC date, so an exported day and the same day in the app can hold different
  rows near midnight.
- **Why or evidence**: kept deliberately. The export writes into a persisted
  Postgres table, so switching its basis would leave earlier rows on UTC days
  and new rows on local days in one table, a mismatch no reader could detect.
- **Revisit when** — A warehouse consumer compares daily totals against
  the app. Then decide between re-exporting history on local days and recording
  the zone per row; either needs a migration of the existing table, not just a
  code change.

### Whether merged work stayed merged
- **What**: a merged pull request counts as an outcome even if it was
  reverted or rewritten soon after.
- **Why or evidence**: "landed" was chosen as the bar (2026-11-03); revert
  and follow-up detection was deferred as a second step.
- **Revisit when**: the trend is used to judge a change in how agents work,
  and a reverted pull request would distort it. A first check: count reverts
  (`Revert "…"` subjects, or a later commit undoing most of a PR's lines)
  among merged pull requests in a range.

### Skill trigger health (2026-07-09)

Follow-ups deferred from skill trigger health's first phase.

#### Version attribution only reaches skills in the installed catalog
- **What** — Version lookup uses snapshots of the configured skill catalog
  roots. In the 2026-07-09 sample, 23 of 73 invoked skills resolved to a version.
  Renames and project-local or plugin skills outside the configured roots can
  remain unresolved.
- **Why it matters**: version-over-version comparison is the core of the feedback
  loop. Snapshot timing marks attribution outside observed version intervals as
  approximate. Current catalog coverage has not been measured.
- **Next**: phase-2 catalog discovery for project-local `.claude/skills` and
  plugin catalogs; treat name+version identity carefully across sources.

#### Validate (and likely widen) the misfire heuristic before consumers depend on it
- **What** — Validate the existing interrupt-based signal before using it to
  rank skills by misfire rate.
- **Why or evidence** — The first-phase review on 2026-07-09 found 0 misfires
  across 639 recorded invocations. Current eligibility is limited to explicit
  `Skill` calls. The old count cannot establish today's rate or eligibility.
- **Why it matters**: phase 2 wants to rank skills by misfire rate; a metric
  that's structurally near-zero can't. `misfireEligible` now exposes the
  denominator so a min-sample guard is possible, but the signal itself needs
  validation.
- **Who interrupted**: the signal reads the transcript text
  `[Request interrupted by user`, which Claude Code also writes when another
  session stopped the turn. On one host on 2026-12-30 about one marker in ten
  was that case. Claude Code's `Interrupt` hook (2.1.335) says whether a person,
  another session or the system did it; no hook here handles it.
- **Next**: widen to interrupt anywhere in the invoking assistant span, or add
  lexical negation in the next prompt (both already scoped out of phase 1);
  measure against real sessions before building ranking on top. Leave out
  interruptions a person did not make, from the hook or the marker's own text.

#### Windowed Codex skill-event scan still reads its candidate rows
- **What**: the skill health/daily Codex leg (`codexSkillEventStatement`) now
  seeks an agent-ordered composite (agent with its tool or event type), so it
  reads only Codex tool calls rather than every Codex event. It still looks up
  each of those rows to test the window and look for `SKILL.md` or structured
  `skill_reads` in metadata, then sorts.
- **Why or evidence**: on a 2026-10-01 snapshot of a local store the old
  agent_type-only seek took about 3 s warm; the new plan takes about 0.15-0.25 s
  warm (1.3-1.8 s cold). Cost now grows with retained Codex tool calls, not all
  Codex events. `tests/monitor-agent-filter-plans.test.ts` pins the seek.
- Wave A (2026-11-29) also exposed a correctness dependency on command text.
  Capping a shell preview preserved its `SKILL.md` path but changed the
  fingerprint used to match an ordered transcript consultation. The shipped
  fix retains the original command fingerprint, covered by
  `tests/codex-tool-evidence.test.ts`.
- **Revisit when**: skill health latency becomes noticeable again. A LIKE on
  metadata cannot be indexed, so the next step would be recording SKILL.md
  reads as a column or a narrow table at ingest rather than another index.
  When designing that representation, persist the original command fingerprint
  and extracted skill evidence independently of display previews. Verify
  ordered consultation matches when changing ingestion or historical scrubbing.

### Performance follow-ups

#### Usage overview derived store remains a measured fallback
- **What**: the event-derived `/api/v2/usage/overview` still folds matching usage
  rows in JavaScript for its exact rollups, but the 2026-09-13 source-count
  optimization removed the dominant full-window grouping cost. The earlier
  150 ms warm figure was a local revisit trigger, not a product SLO.
- **Why it matters / evidence**: on the 2026-09-13 697K-event, 60-day snapshot, the
  final source-level overview improved from a 309.32 ms warm median to 220.99 ms;
  the built HTTP path measured 227.14 ms over seven warm runs. The earlier repair
  had already reduced a 6.6 second cold read and stopped Monitor from issuing
  redundant per-panel reads. Recompute the baseline before using these latency
  figures to justify a derived store.
  Re-measured 2026-10-02 on a snapshot over HTTP, 30-day window: an agent filter
  had pushed the overview to 8-10 s for Codex (agent-led index plus a row lookup
  per event) and the top sessions' event count cost about 3.7 s unfiltered; with
  the window leading those reads and a session-window index, the overview takes
  0.1-0.3 s warm, filtered or not. The matching-population count (about 0.6 s,
  index-only) is now its largest statement.
- **Revisit when** — Representative user-facing latency becomes a recurring
  problem or retained history materially changes the curve. Then evaluate a
  session-grained `(day, agent, model, project, session_id)` derived store. Require
  exact overview parity, bounded write/storage cost, and explicit rebuild/recovery;
  keep source events authoritative. When evaluating the design, compare a
  rebuildable sibling database with rollups maintained in the primary store.

#### The Git view computes commit attribution once per card
- **What**: `/analytics/git-activity`, `/analytics/outcomes` and
  `/analytics/outcome-comparison` each read the range's git tool calls and
  attribute every commit; outcomes and the comparison compute identical
  attribution when no agent filter is set. Since the read workers they run side
  by side, so the view takes about as long as its slowest card (about 1.2 s
  warm on the 2026-12-11 snapshot) rather than the sum.
- **Why or evidence**: caching the attribution exactly would need change
  counters (agentsview's `internal/db/usage_changes.go` pattern) on every input it
  reads: tool calls, tool results, messages and session spans, Codex OTEL
  result events, and the git tables. On 2026-12-11 a new tool call landed in
  about a third of all minutes over six hours, so such a cache would often be
  invalid while agents work, and a missed input would show stale attribution
  without any error. Decided 2026-12-11: skip it for now.
- **Revisit when**: the Git view's first load or revisits feel slow again. Then
  prefer agentsview's per-session memo (`activityreport_memo.go`: results kept
  per session and keyed on that session's revision) over one global counter.

#### History-wide reads on the Overview
- **What**: headlines remains the Overview's slowest card. Its Codex tool
  outcomes now seek `idx_events_codex_tool_results`, a partial index over Codex
  OTEL tool results, instead of reading every Codex OTEL event's metadata, and
  deduplicate per session. What remains is mostly the range's usage rows, the
  active-minutes message scan and folding them in JavaScript. Change markers
  read the model-use rollup (see ARCHITECTURE, Storage Ownership).
- **Why or evidence**: measured 2026-12-14 on a snapshot, 30-day range:
  headlines about 285 ms warm (from about 545 ms), about 320 ms on a fresh
  process (from about 580 ms).
- **Revisit when**: Overview cold loads become a recurring problem, or a rollup
  store is built for these reads (see the usage overview entry above).

#### Read workers: cancellation and warming
- **What**: two measured follow-ups to the Analytics read workers, not built.
  The quick-read lane shipped (see DECISIONS, 2026-12-14).
  - Cancel superseded reads: a filter change starts new reads while the old ones
    run to completion. The frontend would abort superseded fetches and the pool
    would drop reads still queued when their client disconnects; a running read
    cannot be interrupted.
  - Warm the store after startup or a long idle, as agentsview prepares daily
    usage totals after each sync.
- **Why or evidence**: measured 2026-12-14 on a snapshot with compiled servers.
  With the quick-read lane, an Overview load issued 150 ms after another one
  finished 40-140 ms later than alone, which bounds what cancellation could save
  for an interaction that is itself occasional. On fresh workers with a warm OS
  page cache, first reads cost 25-95% more than repeats on a handful of routes
  (headlines 0.81 s against 0.65 s). The several-second first loads seen after a
  while came from OS page cache evicted under memory pressure. Warming the
  workers does not restore that cache; restoring it means re-running the reads
  periodically, which costs CPU and keeps worker memory resident.
- **Revisit when**: filter changes or tab switches feel sluggish in use, or first
  loads after a while become a recurring complaint. Then build cancellation
  first; for warming, measure a first load after an idle hour on the live
  service before choosing a trigger.

#### Analytics read wide event rows and filter on wrapped timestamps
- **What**: two structural costs behind cold reads.
  - `events.metadata` (JSON, sometimes large) is stored before the columns
    analytics reads (`model`, `cost_usd`, the cache columns, `source`). A row
    whose payload spills onto overflow pages makes reading those later columns
    walk the overflow chain. Moving the payload to its own table would shrink
    the pages analytics touches.
  - Several range filters wrap the column in `julianday()` (`gitToolCalls`,
    change markers), so no index can narrow the range. An epoch-millisecond
    column normalized at ingest would let one.
- **Why or evidence**: SQLite's file format places a column after an
  overflowing value on its overflow chain (https://www.sqlite.org/fileformat2.html).
  Langfuse moved off row storage for scan-heavy traces for the same reason. The
  effect on this store is a **hypothesis, unmeasured**.
- **Next**: on a snapshot, count rows with `length(metadata) > 4000` and the
  overflow pages `dbstat` reports for `events`, then decide. The payload split
  rewrites the whole database and touches every reader of `metadata`; check the
  epoch column against the open entry on unresolved historical timestamps.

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
- **Revisit when** — Appends to large Codex rollouts reproducibly affect server
  latency. Measure again after watcher/import convergence. Compare incremental
  summaries and a checkpoint with a trailing-anchor check, with full periodic
  hashing as a backstop for a changed prefix.

### Context occupancy

#### Start-up split for Claude Code (and Antigravity memory)
- **What**: Split Claude Code's start-up in the Context Size panel into the
  harness's share and the user's instruction files, skill list and memory (as
  Codex already does, and as Antigravity does for `instructions` and `skills`
  via PR #447), and add Antigravity `memory` once Antigravity emits it.
- **Why or evidence**: Claude Code transcripts, as imported, hold no block for
  those parts, so the panel draws start-up as not split. Antigravity's latest
  `gen_metadata` row records `user_rules` and `skills` prompt sections (PR #447),
  but `memory_snapshot` and memory steps are absent in current databases, so
  `memory` remains `null`.
- **Next**: For Claude Code, the native attachments in the
  [Claude attachment spec](../specs/2026-11-27-claude-native-context-attachments-spec.md)
  carry the skill listing and instruction loads; size them once they are
  projected. For Antigravity memory, revisit if `CortexTrajectoryMetadata.memory_snapshot`
  or memory steps begin appearing in local databases.

#### Context composition at the peak request
- **What**: Estimate what filled the context at a session's largest request
  from the messages in the window before it, not from the whole session.
- **Why or evidence**: The panel shares out every message block a session
  stored from its first reply on. After a compaction the context holds a
  summary and only the later messages, and the harness may send instructions
  again, which the panel counts as notices. **Hypothesis, unmeasured**: the
  whole-session shares are close to the peak window's for most sessions.
- **Revisit when**: The per-session chart below is built, which needs the same
  windows.

#### Codex compactions inside the cumulative counter
- **What**: Tell a compaction request apart from a work request in Codex
  sessions whose usage comes from the cumulative counter, so Context Size can
  leave it out as it does where the rollout records each request.
- **Why or evidence**: The import marks a compaction only when it stores it as
  its own row. One already inside the counter becomes an ordinary
  `llm_response`, so the read counts it as a request and may take it as the
  peak. On the maintainer's store on 2026-12-16, 20 started Codex sessions on
  the counter had a recorded compaction, none of them started in the previous
  90 days. In two sessions whose rollout records each request, the marked
  compaction requests were 0.1% and 0.4% larger than the session's largest own
  request.
- **Next**: Mark the counter row that follows a `compacted` line at import;
  existing rows need a re-import.
- **Revisit when**: Codex sessions on the counter with compactions appear in
  recent ranges, or a peak is found to be a compaction.

#### Context occupancy over the session lifetime
- **What**: session-lifetime occupancy fill over time with compaction drop-offs,
  in the detail/inspector surface.
- **Why it matters** — A current reading cannot show whether and when a
  compaction decreased occupancy.
- **Evidence** — For sessions with a transcript, the import already stores
  every request's prompt size, and the session view charts them (the Context
  strip, `sessions/:id/context`). What remains is the live case: a session
  with no transcript import has no rows to chart. The sample buffer below is
  for those.
- **Next** — When selected, design a bounded sample buffer in the projection
  and determine its retention.
- **Revisit when** — The context occupancy trajectory in
  [Roadmap Later](ROADMAP.md#later) is selected.

### Reliability follow-ups

The [2026-11-11 audit](#implicit-state-machines-audit-2026-11-11) traced the
Monitor status and server-state entries in source. Both await runtime
reproduction.

#### Cumulative OTLP baselines live only in memory
- **What**: `computeDelta` in `src/otel/parser.ts` converts cumulative counters
  to deltas against an in-memory baseline, and counts a series' full value the
  first time it sees it. After an amon restart, the next export of every
  cumulative series is counted in full again, for usage (tokens and cost) and
  operational metrics alike. A zero-change export also stores no retry key, so
  a resend that arrives after a restart is not caught either.
- **Why or evidence** — On 2026-10-09, the Codex exporter used delta temporality
  and the sampled installation left Claude Code metrics off. The route still
  supports cumulative points and keeps the baseline in memory. Current producer
  settings are installation-specific.
- **Revisit when**: a producer that exports cumulative temporality is
  connected (a Claude Code metrics export, or a Codex change). Then persist
  the baseline per series (keyed as `computeDelta` keys it today) so a restart
  diffs against the last stored value, and treat a series first seen after a
  restart as a baseline rather than a delta.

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

#### The statusline bridge pays the user's login profile on every render

- **What** — `hooks/claude-code/statusline_bridge.sh` runs the forwarded
  statusline command through `bash -lc`, so each render sources the user's
  login profile.
- **Why or evidence** — Measured 2026-12-15 on a hosted CI runner, whose
  profile loads nvm: about 140 ms idle and up to 514 ms inside the four-worker
  test shard, against 5 to 9 ms through `bash -c`. This was the cause of the
  old 600 ms statusline test failures; PR #415 replaced that budget with a
  check that the hook closes its output while its POST is still open. A plain
  `-c` would lose whatever `PATH` and environment the login profile provides.
- **Decision needed** — Keep the login shell, switch to `bash -c`, or make it
  configurable. It matters to anyone whose login profile is slow.

#### `amon serve` loads the runtime before checking database ownership

- **What** — The refusal path for a second `serve` on the same database imports
  `runtime.js` in `src/cli/commands/runtime.ts` before
  `acquireRuntimeOwnership` runs.
- **Why or evidence** — Measured 2026-12-15: the refusal takes 152 to 188 ms
  alone, of which the import is about 60%, and 2.1 to 2.6 s at about ten times
  CPU oversubscription. PR #416 made the tests wait on the child's own events,
  so they no longer depend on it.
- **Next** — Refuse first with a read-only check through `readRuntimeOwner`
  against `resolveDbPath()`, then load the runtime. The gain for a person is
  about 0.1 s.

#### Shutdown waits for an in-flight Codex quota request

- **What** — `stopProviderQuotaPolling` awaits `codexQuotaRefreshInFlight`,
  and the Codex request has no abort, so `serve` can take up to that request's
  10 s timeout to exit after SIGTERM. Antigravity's request is aborted.
- **Why or evidence** — Measured 2026-12-15 against a stub that replies after
  1 s: about 900 ms of the 0.9 to 1.0 s between the signal and exit was this
  wait; every other shutdown step took 5 ms or less.
- **Next** — Abort the Codex request on shutdown as Antigravity does. The
  SSE-reconnect test in `tests/cli-runtime.test.ts` uses that wait to hold
  shutdown open and would need another way to do so.

#### The Codex quota collector decides on `exit`, before stdout is drained

- **What** — `fetchCodexQuotaSnapshot` in `src/provider-quotas/codex.ts`
  settles on the child's `exit` event. Node allows stdout data to be unread
  when `exit` fires, so output a peer writes just before exiting could be
  missed.
- **Why or evidence** — 0 occurrences in 2,500 real-peer runs under CPU
  contention on 2026-12-15, so the risk is **hypothesis, unmeasured** in
  practice. Switching to `close` would make the report wait while a grandchild
  holds the pipes open and would put post-exit stderr in the message.
- **Revisit when** — A quota snapshot reports `error` while the peer's output
  contained a usable rate-limit response.

#### Live transcript events can be lost on macOS
- **What**: the Claude Code, Codex, and Antigravity brain watchers use
  chokidar's native backend (FSEvents on macOS). An event that FSEvents drops
  never reaches the service, so the file waits for the next 15-minute sweep.
- **Why or evidence**: measured 2026-12-16 on the Mac mini with chokidar 6.0.0
  and Node 24.24.0, writing one JSONL file per trial and waiting 8 seconds for
  its event:
  - Idle host, two watchers in one process, write immediately after both
    report `ready`: 9 of 10 missed. One watcher: 0 of 10. Two watchers with a
    100 ms wait: 0 of 10. A newly attached watcher, such as a late Antigravity
    `brain/` watcher, may briefly blind the others; that libuv rebuilds one
    shared FSEventStream per process is **hypothesis, unmeasured**.
  - Four processes creating and deleting files in a loop: one watcher, write
    3 s after `ready`, missed 4 of 12. The polling backend, writing
    immediately after `ready`, missed 0 of 20.
  - The parallel test suite produced the same loss.
    `tests/watcher-service-live.test.ts` failed 6 of 6 runs under that load;
    it now forces polling with `CHOKIDAR_USEPOLLING`, so it no longer covers
    the native backend.
- **Decision needed**: whether faster recovery is worth its cost. Options are
  polling for the JSONL roots (a stat of every watched file per interval), a
  shorter reconciliation sweep, or a follow-up sweep after each watcher
  attaches (covers only the attach window). Keep the 15-minute sweep as the
  recovery path until missed live updates are noticed in use.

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
- **Revisit when** — Either surface changes. Then return one named state with
  the accompanying detail, so `--json` consumers branch on it rather than on flag
  combinations.

#### Service CLI tests fail on Node 26
- **What**: the service-CLI tests in `tests/launchd-service.test.ts` and
  `tests/systemd-service.test.ts` collect output with a single
  `PassThrough.read()`. On Node 26 that call returns only the first buffered
  chunk, and `writeStdout` writes the trailing newline as a second chunk. Both
  tests then fail, for example `'Started the AgentMonitor service.'` against
  the expected text plus `\n`.
- **Why or evidence**: reproduced on 2026-12-16 with Node v26.13.1. The same
  two-write `PassThrough` returns `"a"` on Node 26 and `"a\n"` on 24.24.0. CI
  and `.nvmrc` pin 24.24.0, but `engines` allows `>=22.22.0`.
- **Next**: drain the stream (read until `null`, or collect `data` chunks) in
  both helpers.

### Frontend testing

#### Cover component behavior (mount + reactivity)
- **What** — Playwright covers browser flows and the Vitest harness already
  compiles Svelte runes in store tests. As of 2026-12-09, there are no focused
  component mount tests in that harness.
- **Why it matters**: component tests are the larger lift and only pay off
  where a component holds real logic rather than markup over tested helpers.
- **Revisit when** — A component-local interaction or reactive timing defect
  needs a focused regression check. Try the existing Svelte/Vitest setup first.

#### The edited-file cap test runs at the edge of Vitest's 5 s timeout
- **What**: `caps the sessions it tracks, dropping the least recently edited`
  (`frontend/src/lib/stores/monitor.svelte.test.ts`) feeds
  `EDITED_FILE_SESSION_CAP + 1` sessions through the store one event at a time.
- **Why or evidence**: on 2026-12-16 it took 0.8 s in CI on `main`. On a
  local macOS host it took 5.1–6.8 s: every run on Node 24.24.0 timed out,
  and Node 26 passed when run alone. Its 34 sibling tests are unaffected.
- **Next**: profile the per-event cost of `handleEventForSession` at that
  session count. Shrink the fixture if the store exposes a smaller cap seam, or
  give the test an explicit timeout if the cost is inherent.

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
- **Revisit when** — The UI restructure moves or renames one of these modules.
  Move its tests into a colocated Vitest file in the same change. Merge the
  duplicated suites at the same time.
