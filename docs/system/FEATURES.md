# Features

This document describes AgentMonitor's observable product behavior and the limits
that users and agents must preserve. Exact endpoints and response types live in
the v2 route/query source and [API index](../api/README.md).

## Canonical Product Surface

- The Svelte SPA at `/app/` is the sole human-facing surface; `/` redirects there.
- Monitor, Analytics, and Sessions are the primary workflows. Sessions holds
  full-text search and pinned messages; the live stream is Monitor's drill-in
  rather than a tab of its own.
- Analytics contains Overview, Usage, Skills, Git, Insights, and Quality sub-views under
  one shared date/project/agent filter context. Insights appears once an LLM
  provider is reachable or an insight is saved.
- Monitor, Analytics, and Sessions each lay their filters out in one bar under the
  command bar, in the same order: the page's scope (Analytics' sub-views or the
  Sessions search box), then Project and Agent, then the page's own filters, with
  Clear and the page's actions at the end. Each tab keeps its own selection;
  switching tabs does not carry a filter over.
- Deep links preserve the active view and selected session, message, or trace where
  applicable.

Every page's header carries the notices that mean a view is quietly wrong:
models with no rate card (see [Usage And Cost](#usage-and-cost)), a server that
needs a restart to load a rebuilt artifact, and harness changes. The
**harness changes** notice appears for four things. One is a record kind no
parser knows: the notice names the kind, the harness and version it first
appeared in, the date, and how many records hold it. The other is a record
the parsers do read that carries something less often than it did in earlier
versions, such as assistant turns without token usage or subagent spawns
whose result no longer names the child: the notice gives the share now, the
share before, and the version the fall began. Claude Code and Codex are
compared between versions; Antigravity records name no version, so its
shares are reported by `GET /api/v2/harness-drift` but raise no notice. These two follow the background tally,
so they appear 15 to 30 minutes after the transcript was last written, or
within about 6 hours for one written without a pause. A known record that
only gains keys does not raise it. The third is Claude Code sessions that
reported activity through hooks while they ran and left no transcript: the
notice says how many of the recent sessions have one. It appears once fewer
than half of the last ten finished sessions do, which is how a harness that
moved or renamed its transcript files shows up. Sessions the sync exclude
patterns hide are not counted, and without hooks installed there is nothing
to compare. Codex is not covered: it reports conversations over OpenTelemetry
that it keeps no rollout for (a run started with `--ephemeral`, and its own
background threads), so a Codex session with no transcript is normal. The fourth is input a harness sends to the server that is dropped or
misread on the way in: an OpenTelemetry event or metric name no parser maps,
a token count of a type no parser knows (stored as input tokens), or a hook
post the ingest contract refuses. The notice names it, says what became of it
and how much of what the harness sent over that route it is. It appears once
a name not listed as known makes up at least 5% of two weeks of that route's
records, or for a refusal, once 50 were refused and one was in the last two
days. Only names are counted, so the notice cannot show what a record held.
Trace spans are not counted.

`amon drift report` explains each finding: the transcripts involved, the
record kinds that set them apart, and the key names of a record that lost a
value beside one that carried it. For dropped input it gives the versions that
sent the name and what else arrives on the same route, which is how a renamed
event shows. It also lists the harness versions the store has seen whose
release notes nobody has read yet. It prints no value from a transcript. A
fall that is the harness's new normal is accepted in the repository, not
dismissed in the app, so the notice has no dismiss control.

The app can open while the server is still processing history and rebuilding
trace summaries. Sessions, Analytics Overview, and Trace Quality can show partial
results during startup. Each refreshes automatically if it is open when warmup
succeeds.

## Agent-First CLI

`amon` exposes the same local data needed by automated consumers: runtime health,
sessions, live activity, search, analytics, usage, insights, benchmarks, trace
quality, operational metrics, budgets, tier feedback, database maintenance, and
imports. `agentmonitor` is an executable alias.

Read commands default to concise human output and provide stable `--json` output
for agents. Filter semantics and data-selection rules are shared with v2 wherever
the command represents a UI read. Use `amon --help` and subcommand help as the
current command contract.

## Monitor And The Live Stream

Monitor provides current sessions as agent cards, recent events, aggregate stats,
provider-native quota snapshots, and context-window occupancy. It consumes the v2
Monitor reads and the shared SSE stream. Cards show the agent's icon or a generic
terminal glyph, the session's title (the harness title, else its opening prompt,
when the session browser has a row for it), and label idle or ended sessions. A card folds repeated recent
events into one row with a count. The header's quota pill uses provider icons
with accessible names and shows what is left of each provider's most-used window.
The last known reading stays visible in a muted style when a refresh fails,
any window passes its reported reset time, or the reading ages past its
source's freshness limit. The popover shows when the reading was taken and
includes the refresh error when one occurred. When the other collector for the
same provider fails (the Claude OAuth poll beside a statusline reading, or the
Antigravity CLI poll beside its statusline), the reading stays current and the
popover notes that another refresh source failed, with its error.
Codex reads local `codex app-server`. On macOS, Claude plan quota is polled by
default using Claude Code's existing sign-in, and the popover shows the
subscription plan Anthropic currently reports for that sign-in (for example
`max_5x`). When that check fails, the plan last observed stays for up to 24
hours before the plan stored with the sign-in, which can predate an upgrade,
is used. When that sign-in has expired, an optional
[token file](OPERATIONS.md#claude-token-file-fallback) from `claude setup-token`
supplies quota from one minimal inference request per poll instead. The statusline
bridge supplies quota readings as a fallback on every platform; it reports no
plan, so its readings show the plan the poll last read, for up to 24 hours.
Antigravity polls native `agy usage --json` on CLI 1.5.22 or later and also
accepts its statusline bridge. Its Gemini and Claude/GPT pools remain separate
in the popover. Count quotas show their remaining amount; disabled pools do not
affect the header percentage or staleness. Alternating `antigravity-cli-usage`
polls and `antigravity-statusline` pushes share canonical bucket labels and
carry recent statusline account/plan identity across bounded intervals so
healthy readings maintain history continuity without splitting segments.
A provider without a reading shows quota as unavailable. Repeated equal readings
extend compressed history intervals; collection failures and gaps break continuity.
See [Operations](OPERATIONS.md#provider-quota-polling) for polling settings.

Model IDs read one way everywhere: as the vendor names the model, without a
routing prefix, a long-context suffix, a Bedrock wrapper, or a release date
stamp. The unpriced-models notice keeps the exact ID, since that is what a rate
card must match.

Clicking an agent card opens that session in place, at `#monitor?session=<id>`;
old `#live` links land on Monitor. A strip above it keeps the card's figures in
view and current: agent and model, invocation mode, branch, start time, events,
tokens, files and lines edited, and cost. The session's live stream sits beside
an inspector whose Events view lists the session's recent Monitor events, newest
first, with what each did (prompt, command, file or error) and how long it took
where the source reports a duration. A session with no live record, and every
session when the live view is turned off (`AGENTMONITOR_ENABLE_LIVE_TAB=false`, a
name kept for compatibility), shows those events in place of the stream.

Use `amon monitor tools --session-id <id>` to inspect the local native transcript for
one Claude Code, Codex, or Antigravity session. The report orders paired calls by elapsed time.
Elapsed time runs from the call record to its result record. A separate reported
duration identifies its source in JSON. Recognized timers include Codex Code Mode
and shell wrapper wall time and Claude Code's tool-specific WebFetch duration.
Other tool calls can have elapsed time and an unknown reported duration. The session total
counts overlapping elapsed intervals once. A background call ends at its handoff.
A delayed result, a human prompt, and an explicit timer can all occupy an interval.

The report shows source coverage and the number of calls with timers. It reads
the currently retained history. Missing or rewritten records limit historical
comparisons. A Codex session can be addressed by its native ID or browser alias.
A filename-only lookup has partial coverage because it can miss a replacement
rollout. Use `--limit` and `--offset` to page the calls. Totals cover all pairs.

When you know the recording machine, add `--power-host <short-hostname>` on that
Mac to annotate overlaps with recorded system sleep. This explicitly identifies
the transcript's source host. Copied transcripts can have the same paths on two
machines. Missing history yields unknown coverage, and partial history reports
only the observed portion. Remote work can continue during system sleep. These
measurements describe time in tool calls. Estimating recoverable delay also
requires knowing when the last prerequisite for the next action finished.

Monitor filters by agent only, the one filter every Monitor read honors: the stats,
the cards, their recent events, live updates, and the cost windows. Project and the
event-level filters live in Sessions and Analytics, whose reads support them.

Monitor's cost figures name their window: today and the last 30 days. Both come
from the Usage summary with the window of Usage's 30D range, so Monitor and Usage
show the same 30-day cost. Monitor carries no cost or tool breakdown of its own;
those live in Analytics.

The Monitor's token headline counts every bucket (uncached input, output, cache
reads and cache writes), which is how Claude's `/stats` and Codex's `/usage`
count tokens. Its breakdown splits the buckets and each agent. It covers the
usage recorded on this machine: a harness's account-wide total can include
other machines and cloud tasks that no local source records.

The live stream exposes a session's normalized turns and items, updated over a
dedicated live SSE stream. Its newest item is at the top. New items appear there
while you are at the top; scrolled further down, the rows you are reading stay
put as they arrive. Scrolling to the bottom loads the page before. A tool call
shows how long it took, from the call to its result.
Instructions a harness injects for the model (Codex's developer-role messages:
permissions, skills, memory) read as Instructions rather than as the assistant,
and the prompt capture setting governs them as it does prompts. It governs Codex and Antigravity messages between agents too: with prompt capture off, such an item keeps
its sender, recipient and type and reads as redacted. Its fidelity is
explicit:

- Claude session files provide `full`-fidelity transcript-capable live detail.
  Before the first JSONL flush (or for hook-only sessions), Claude Code hooks
  project a `claude-hook` (`summary`-fidelity) live session that upgrades
  cleanly in place once `claude-jsonl` arrives. Reasoning appears only where the
  transcript recorded its text; Claude Code often records a thinking block with
  the text left out, and such a block projects no item. The stream and the trace
  tree fold each tool result into its call's row and state a status only when it
  is not a routine success.
- Codex OTEL provides summary-oriented live activity, including response-completion
  token and cost data. New OTEL tool results retain up to 512 characters of output.
  Stored shell commands are capped at 1,024 characters with room prioritized for
  skill paths. Patch results retain file and line-count metadata. Historical
  Codex JSONL import adds usage events, and the watcher builds browsing history
  from the rollout. The new-write limits take effect on deployment. Older data
  can be measured and cleaned separately through the
  [storage maintenance commands](OPERATIONS.md#storage-maintenance).
- Codex rollout transcripts link each tool call to its output by Codex's call id.
  The output becomes a receipt on the call's message, so no message moves. The
  receipt carries:
  - when the output arrived, so the stream shows how long the call took;
  - the output's size;
  - a bounded head+tail preview of at most 8,192 characters, kept only while tool-argument capture
    is on (`AGENTMONITOR_LIVE_CAPTURE_TOOL_ARGUMENTS`).

  Codex records no exit code or success flag linked to the call, so receipts
  state neither: the result projects as `completed` with
  `outcome: unrecorded`, never as a success. Codex rollouts (`codex-jsonl`)
  project at `full` fidelity and parse non-empty reasoning summaries
  (`response_item` reasoning and legacy `agent_reasoning`, skipping
  encrypted-only records without text) into thinking blocks and live reasoning
  items; `codex-otel` and `codex-summary` stay `summary` fidelity.
- Codex encrypts the message a parent sends with `spawn_agent` or
  `send_message`; the call is kept with an `{"encrypted": true, "bytes": N}`
  marker in place of the ciphertext, which is also replaced wherever message
  text quotes it. Codex OTEL tool events and prompts get the same markers at
  ingest, and `amon database scrub-otel-metadata` marks rows stored earlier.
- Antigravity conversation files are discovered and watched live across both CLI
  (`~/.gemini/antigravity-cli/`) and Desktop App 2.36+ (`~/.gemini/antigravity/`)
  roots (ignoring legacy `.pb` blobs) and feed an `antigravity-transcript`
  projection when `transcript_full.jsonl` (preferred) or the bounded
  `transcript.jsonl` mirror is present alongside the conversation database
  (exposing prompts, reasoning, assistant responses, tool calls, bounded
  8,192-character head+tail tool outputs gated by tool-argument capture,
  `swarm` spawns, `send_message` / `<SYSTEM_MESSAGE>` inter-agent messages, and
  full-text search). Untruncated logs project at `full` fidelity; bounded
  mirrors with `truncated_fields` mark truncated fields visibly
  (`[truncated: ...]`) and stay at `summary` fidelity
  (`has_full_transcript=false`). Sessions without a parseable transcript fall
  back to a `summary`-fidelity projection (`antigravity-sqlite`) from SQLite
  `steps`, and trailing unflushed SQLite steps ahead of a lagging transcript
  preserve `ended_at` and activity until flushed. Native LLM latency
  (`time_to_first_token` + `streaming_duration` -> `duration_ms`) is imported
  from `gen_metadata`, and authoritative run-state (`status`, `not_fully_idle`,
  `killed`) from `conversation_summaries.db` drives live status. Trace
  summaries upgrade `projection_confidence` to `high` when `fidelity` is `full`,
  reconcile shell errors from `session_items` into `error_count`, and together
  with session detail coverage popovers and warehouse exports surface explicit
  provenance for observed vs measured-zero vs unavailable usage, priced vs
  partial vs unpriced cost (preserving exact token buckets when a model lacks a
  rate card), exact vs approximate/unavailable timestamps, and complete vs
  partial vs unrecorded tool outcomes.

Context occupancy is absent when the source cannot support it. Its numerator is
the latest request's prompt size, so compaction can lower the displayed value,
and its denominator aligns with each harness's active compaction ceiling when
reported (Codex `model_context_window`, and Claude Code / Antigravity
statusline `used_percentage`), falling back to the full model window when no
statusline ceiling is available. Percentages cap at `100%` if a turn briefly
overshoots before compaction fires; the product never substitutes a misleading
`0%` for missing evidence.

## Sessions, Search, And Pins

- Session browsing provides incremental transcript loading, child-session context,
  tool calls, metadata, and an activity minimap for long sessions. Codex's
  injected developer-role messages are labelled Instructions, with their own
  entry in the author filter. Codex and Antigravity messages between agents read as their own
  turns, filtered as Agents. Each shows who it came from or went to, its type
  (message, final answer, new task) and a link to that agent's session.
  Codex encrypts most of them, so a run of encrypted messages folds into one
  line ("3 encrypted messages from /root/review, /root/tests") that expands,
  while final answers and Antigravity inter-agent messages show in full. A session that met friction shows it above the
  transcript, and each signal jumps to the message where it starts. Beside it,
  the commits the session proved it made and the pull requests it opened, each
  linked to GitHub and marked when merged.
- A session whose transcript import recorded request sizes shows a Context
  strip above the transcript: the prompt tokens of each of its own requests, in
  order, so the context can be seen filling and dropping. It reads the same
  rows as Analytics → Context Size (a Claude subagent's requests and a Codex
  compaction's own request are left out) and groups a long session into at most
  90 bars, each its run's largest request. A square marks the bar a recorded
  compaction follows, and a diamond the bar holding a friction signal. A bar
  opens the transcript at the latest message before its first request; a bar
  older than the session's first stored message says it has none to open. The
  strip folds to its summary line (requests, start-up, peak, compactions) and
  stays folded across sessions. A compaction the transcript does not record
  shows only as the drop. `amon sessions context <id> --json` returns the
  series.
- A session is titled by the name you gave it (a Claude Code rename), else the
  name its harness gave it (Claude Code's own title, or a subagent's task), else
  by its first prompt, skipping the context harnesses
  inject ahead of it (Codex AGENTS.md and environment blocks, Claude Code command
  wrappers, Antigravity XML harness tags) and text the user pasted beside their
  own words, else "Untitled <agent> session". Every page uses the same title.
- Session lists nest a subagent under its parent whenever the parent is stored,
  and hide internal jobs: the Codex app's own background threads and its
  approval reviews.
- Full-text search lives in the Sessions list: while a query is entered, matching
  messages replace the list, with recency or relevance ordering and the list's
  project and agent filters; clearing the query returns to the list. A result
  opens its session at the matching ordinal, and closing the viewer returns to
  the results. The query rides the `#sessions?q=…` link, and starting a search
  adds one history entry, so Back returns to the list. Old `#search?…` links
  redirect there without adding a history entry.
- A query that is not valid search syntax, such as a hyphenated file name, a
  branch name or an unmatched quote, matches its words as typed instead of
  failing. Operators (`AND`, `OR`, `NOT`), quoted phrases and `prefix*` keep their
  meaning.
- Search matches what a message says (its text, thinking, tool names, tool
  inputs and tool results), not the JSON it is stored as, so snippets read as
  text and a block key such as "type" matches only messages that use the word.
- Inline images (pasted images, screenshots in tool results) are stored as a
  descriptor with their SHA-256 and size, not their base64 data, so they are
  neither shown nor searchable. AgentMonitor keeps no copy: once a source
  transcript is gone, so are its images.
- Pinned transcript moments use session-plus-ordinal identity so they survive
  re-imports that replace internal row IDs. A message's Pin button appears on
  hover or keyboard focus; a pinned message always shows Pinned. Pinned is a filter on the Sessions
  list (`#sessions?pinned=1`): it lists pinned messages under the same project
  and agent filters, and a query then narrows them by the words they show
  rather than searching every transcript. Old `#pinned` and
  `#sessions?view=pinned` links redirect to it.
- The global `Cmd/Ctrl+K` palette searches recent sessions and transcript matches
  from any tab. It keeps keyboard focus inside the dialog; dismissing it returns
  focus to the invoking control. Arrow keys and Enter select results while the
  search field is focused; focused buttons retain their normal keyboard actions.
- A session reads as live while it was active in the last five minutes and as
  active within fifteen, whatever status was last stored; before 2026-10-16 a
  session whose producer went quiet, such as one known only from telemetry,
  stayed live indefinitely and counted in every recent Skills window.
- Sessions lists and Analytics count recognized Codex rollout/UUID aliases once
  and prefer JSONL history; before 2026-10-16 Analytics counted such a session,
  and its messages, twice. Existing detail links remain valid. A browser session is a
  projected conversation or child-agent history, not a turn, API call, billing
  block, or duration. Resuming the same native conversation does not itself make
  a new conversation. Browser coverage and event-derived usage-session coverage
  are different populations; totals should not be compared as equivalent.

Invocation mode describes the launch surface, independently of session lineage.
Claude Desktop Code is interactive even though it sends prompts through SDK
transport; `claude -p` and `codex exec` are headless. Subagents may retain an
interactive originator from their harness. Their `subagent` relationship, rather
than invocation mode, identifies delegated work; internal jobs are tracked
separately as well. Mode does not establish direct human participation in a turn.

## Analytics And Skill Evidence

Analytics Overview opens on five headlines, each against the equal-length
period just before and with a daily trend: cost (counted as Usage counts it,
with cost per session over the usage sessions that have a transcript), prompts
(the user messages defined below), sessions started (with the share of delegated work), tool error rate, and active
hours. Tool error rates stay per agent, each from that agent's own record of
failures (Claude Code transcripts, Codex telemetry, Antigravity transcripts and
SQLite steps), and are never pooled.
A user message is one a person sent, or a client that calls the harness for
them: a prompt, an image, or a typed command, whether it runs a skill or, like
`/model` or a `!` shell command, never reaches the model. Harnesses file other
text under the user role too, and it does not count: tool results, task
notifications, compaction summaries, injected instructions, a command's
printed output, interruption markers, and every message in a subagent or one
of Codex's own threads. The same rule sets a session's count, the Analytics
totals, hour-of-week and the session activity map. All of these messages stay
in the transcript and in message totals.
A message typed while Claude Code is still working counts too. It sits where
Claude received it, after a tool result, and keeps the time it was typed, so it
can show an earlier time than the turn above it.
Active hours are inferred from message times on one timeline across sessions,
each gap counting up to 15 minutes, so parallel sessions add no time. Below
them, Overview covers activity over time, projects, agents, tools,
hour-of-week patterns, session depth, and context size. Session depth reads compactions as
depth (a session that outgrew its context), not trouble: per agent, since each
compacts at its own context window, over the started sessions whose transcript
records compactions, with the share that compacted, their spread, messages per
session at the median and p90, and the deepest sessions. Sessions that can't
show compactions (telemetry only, or a transcript with malformed records) are
counted apart. Context Size, below it, shows how much those sessions held in
context, in the prompt tokens each agent reported per request (input plus
cache reads and writes) as the transcript import stored them. Start-up is a
session's first request: the system prompt, tool definitions, instructions,
memory and skill list, before any work. Peak is its largest request. Per agent
and never pooled, it gives the median of each over the started sessions with
three or more requests, the middle half of their peaks, the three sessions
that grew largest, and the median start-up by the day sessions started, under
the same change markers as the timelines, with an agent's own model changes
only. A day far above the rest (past Tukey's upper fence over the charted
days) is drawn at the top of the scale in a neutral colour and keeps its true
value in the tooltip, so one session that inherited a large context cannot
flatten the chart. A Claude subagent's requests, filed under its parent, and
the Codex compaction requests the import stores as their own rows are not
counted as the session's. A compaction that Codex folded into its cumulative
counter is stored as an ordinary request and is counted: its prompt is the
context it summarized, so it adds a request and can lift a peak slightly.
Sessions
with fewer than three requests, and sessions with no stored request size
(telemetry only), are counted apart. The bars are coloured by an estimate of
what fills them, from the measured sessions' stored messages. From a
session's first reply on, its message blocks are shared out by length in
characters into the user's messages and the agent's replies, tool calls, tool
output, and notices the harness adds (developer messages and injected
context, which includes instructions it sends again after a compaction);
those shares split the growth from start-up to peak. A Codex tool result is
sized by the full output size its receipt records, not by the stored preview;
an Antigravity field its own transcript clipped counts at the clipped length.
At start-up, the user's
instruction files, skill list and memory are sized at four characters a token
against the first request where the harness records them: Codex's rollout records
all three as blocks, and Antigravity's latest `gen_metadata` row records the
`user_rules` and `skills` prompt sections (with `memory` remaining unrecorded as
`null`). The remainder is the harness's own prompt and tool definitions, which
no transcript records. Claude Code transcripts do not record those blocks, so
its start-up is drawn hatched as not split, apart from the first prompt. Each
share is the mean of the
sessions' own shares, applied to the median sizes; hidden reasoning and
images have no stored text and count for nothing. `amon analytics context --json` returns
the same read. Friction counts the started sessions where the agent got stuck,
by two signals that do not grow with how long a session ran: three or more
tool calls failing in a row (in the order their outcomes arrived, across a
Codex session's rollout and UUID rows), and the user interrupting the agent.
A Claude interruption is its transcript's `[Request interrupted by user` marker.
A Codex interruption, recognized at read time, is a message holding only a
`<turn_aborted>` element: a user-role marker or a developer-role notice to the
model. A notice next to a marker is the same interruption and counts once.
User-role markers are not user messages either, and daily conversation
activity leaves them out too. A Codex abort that leaves neither record is not counted. Counts of
failed calls or of edits
to one file were tried and left out: on the maintainer's store every session
they flagged was long, at ordinary error rates. Friction lists the latest such
sessions, and each signal opens the session where it starts. Activity charts sessions per day by the
day each started, across every day of the range, idle days included. Delegated
Work, below it, stacks each day's sessions, messages or cost into the work
someone started and the work it delegated: subagents, and Codex's own threads.
Sessions and messages count by the day a session started, as Activity does, and
cost by the day it was spent, as Usage does, so each measure adds up to its own
panel. Claude records a subagent's usage under its parent session, marked with
the subagent's id, which is how its cost is told apart. Both timelines mark
changes to how agents work, to read a trend before and after: the day an agent
first used a model it then used on three or more local days (by the events' own
times; benchmark runs, Codex's internal auto-review model, and Claude Code's
own error and rate-limit notices are left out), and,
with a project selected, the days that project's commits changed an
AGENTS.md, CLAUDE.md, or GEMINI.md at any depth (merges left out, one mark per day).
Across all projects those land on most days, so they are counted under the
chart instead of drawn. Per-day
averages in Analytics and Usage divide by the days of the selected range, or,
without one, by the first to the last active day. Session counts
and per-session averages count the sessions someone started: a subagent, and a
Codex app job or approval review, is not a session of its own, but its messages and tool calls
count toward the range. Top sessions appear once, in
Usage, ranked by cost; all skill evidence lives in Skills, which shows daily
skill invocation volume above the consultation explorer and exports both as CSV.
Overview, Usage, and Skills enable CSV export after the data included in the file
has loaded successfully for the selected filters.
The shared date, project, and agent filters scope both Skills panels; the
explorer's harness, name, signal, and sort controls narrow only the explorer.
A project is the git repository a session's
working directory belongs to, named after the repository root: subdirectories
and worktrees in a worktree area (`.worktrees/`, `*-worktrees/`,
`.claude/worktrees/`, `.codex/worktrees/`) count as their repository, also once
removed. A directory outside any repository is named after itself, except scratch space (below); sessions that
record no working directory (Codex OTEL-only, Antigravity conversations without a workspace summary) have no project. The
shared agent filter holds Claude as `claude`, as the session browser does;
events call it `claude_code`, and every Analytics, Usage, Skills, and Quality
read accepts either spelling, so one filter value narrows every sub-view. The
UI calls the harness Claude Code. Accessible quota labels call the provider
Claude. Sessions run in scratch space, a temp directory, an app-support
folder, or a worktree container that no repository holds, have no project;
Usage lists their usage under No project. `amon sessions repair-projects
--apply` clears the names older rows still carry. A user
message is a prompt: Claude Code returns each tool result to the model as a
user-role transcript line, and those are counted as messages but not as user
messages, as Codex already counts them. Hour Of Week places each message at the hour it was
sent, within the selected dates, so a resumed session counts in every hour it
was active; a session with no message times counts at its start. Capability metadata distinguishes all-session
aggregates from tool or transcript analysis that excludes unsupported sources.

Skill analytics combine explicit Claude `Skill` calls, concrete Codex reads of
`SKILL.md`, and verified Antigravity file-read/command reads of `SKILL.md` under
recognized skill roots (`~/.gemini/config/skills`,
`~/.gemini/antigravity-cli/builtin/skills`, `~/.agents/skills`, `~/.claude/skills`,
`~/.codex/skills`, configured catalog directories, and repo-local skill roots).
Shell variables, glob paths, prose mentions, edits, and known failed reads do
not count as Codex consultations. Qualified shell reads can be observed in
OTEL or in a native rollout. An OTEL wrapper and its matching shell execution
count once, as does a read reported by both OTEL and the rollout. Distinct
executions of the same command can count separately. When a shell command is
capped, the stored row records the reads found in the full command, including
an explicit none, so the clipped preview is never re-read. Historical clipped
commands stored before that record need enough retained read evidence or a
readable native rollout.
Skills
health distinguishes first reads, post-compaction rehydration, repeats without
compaction, and unclassifiable observations by harness. Cross-harness evidence
is not pooled as directly comparable because the observation mechanisms differ.

Invocation, presentation, project breadth, and version attribution are screening
evidence. They do not by themselves prove skill value, correct placement, or a
reason to remove a skill. Missing denominators remain unavailable with a reason
rather than becoming zero. A skill's current files on disk are not treated as
evidence of what a past session loaded.

Git activity starts with **My work**, which counts commits authored with your
configured Git emails and commits a monitored session proved it created.
**All contributors** includes every author in the tracked repositories. The
scope applies to the commit chart and project totals. See OPERATIONS for Git
identities, repository discovery, and coverage. A commit is an agent's only
when one of its sessions proves it:
the commit's hash in a commit call's output, or its subject in that call or in
a call the session made in the 15 minutes before. Timing alone proves nothing,
and evidence pointing at two sessions proves neither, so every other commit
counts as made outside a session. This includes work done by hand, on another
machine, or through a session no longer on disk. The Git sub-view charts each
day's commits by agent with the outside ones on top, says how many outside
commits were only close in time to a
session's commit or carry a Claude co-author trailer with no session here, and
lists commits and pull requests by agent and project. Pull requests are the
links `gh pr create` printed, including those a Codex call printed after it
returned, in later polls of its process, those an Antigravity backgrounded
`run_command` / `shell_exec` printed in subsequent `command_status`,
`manage_task`, or `<SYSTEM_MESSAGE>` completions (when confirmed non-error),
and the `url` a GitHub tool's `create_pull_request` returned (an MCP server or
a Codex app). One is merged
when local git has its merge commit or, with GitHub lookups on, GitHub says so. Merge commits are not
counted as anyone's work. A repository renamed after its pull requests were
opened is asked about under the name the link used, which GitHub follows to the
renamed repository unless another repository has since taken that name.

Cost per outcome, in the Git sub-view, infers what the spend produced, with
landing on a main branch as the bar. Each minute of spend goes to the next
milestone of the session it belongs to (a subagent's goes to the session that
started it): a commit the session proved, counted as its pull request's when
one lists it, or a pull request it opened. An amended commit is placed when the
session amended it. A milestone landed through a merged pull request, by a push
to a main branch, or another way, or not at all. Spend with no milestone after
it is "nothing after it": work no commit followed, such as questions or reviews,
not waste. Spend in a session with no tool calls stored, or with no transcript,
cannot be followed. A pull request merged in the range costs the spend allocated
to it, from up to 30 days before the range; the range's own dollars are
Usage's. The section shows the median and all-in cost per merged pull request,
a weekly trend with tokens per pull request and dollars per million tokens
beside it (quantity apart from price), cost by size and by project, and what
the figures rest on. A project's typical cost is pulled toward the overall
figure, further the fewer pull requests it has, since cost varies far more
between pull requests than between projects. Coverage says how much spend could
be followed and, with GitHub lookups on and no project or agent filter, how many
of the pull requests the signed-in user merged on GitHub the spend reached.
With lookups off, a pull request's commits come from local merge commits only,
so a squash-merged branch's commits read as not landed. Splitting the same work
into more, smaller pull requests cannot be told apart from doing it for less:
size accounts for lines changed, not scope. Landing reflects each repository's
last fetch. When no single-agent filter is active, the section also includes a
controlled agent comparison (`GET /api/v2/analytics/outcome-comparison` and
`amon analytics outcome-comparison`) that matches single-agent merged pull
requests inside `(project, size_bucket)` cells meeting the minimum sample
threshold (default 3 per agent), separates mixed-agent and unknown-size pull
requests, and reports insufficient overlap explicitly rather than comparing raw
medians across different project mixes. Its coverage is computed by the same
rules as the section's, so it reports no GitHub merged count while lookups are
off, even when rows from earlier lookups remain. The Git view counts only the
selected pair's unknown-size pull requests among its uncompared work.

External profile authorities may attach bounded, immutable expected-realization
evidence to a compatible session. The session view then compares desired context
with observed consultation and instruction evidence without rewriting history.
Codex context retains validated full and incremental catalog emissions and shows
what can currently be reconstructed for each catalog source. Updates identify
skills by resolved locator. A same-name entry at an unfamiliar locator is
ambiguous until a fresh full listing resolves it. Copied compaction history
cannot add another presentation, and rollback makes the affected reconstruction
unknown until fresh full evidence arrives. An instruction block can establish
AGENTS.md presence even when its file path is unavailable. Antigravity start-up
context evidence decodes `user_rules` and `skills` from the latest `gen_metadata`
row's `prompt_sections` (falling back to `system_prompt` on older databases) and
enriches rule paths (`user_global`), skill scopes (`builtin`, `global`, `workspace`),
and catalog truncation/demotion status from `executor_metadata.loaded_customizations`
when present. Because Antigravity trims prior `gen_metadata` rows, start-up
observations reflect the latest retained generation rather than an immutable turn-0
snapshot; raw prompt and `<RULE>` bodies are never stored. Antigravity memory
remains explicitly unavailable (`null` in context composition) because neither
`memory_snapshot` nor memory steps are emitted in current databases.

## Usage And Cost

Usage is event-derived and includes totals, one daily chart split by the top
models (each day carries its cost, tokens, events, and sessions, and clicking it
narrows the page to that day), one breakdown table that switches between model,
project, agent, and tier (each row's share of the range's cost and its change
against the equal-length period before; a project or agent row narrows the
page), and top sessions. The shared filters cover date, project,
and agent; Usage adds model, provider, and provider-neutral tier behind the bar's
Filters button. The total cost names its date range, so it reads apart from
Monitor's today and 30-day figures.

- Stored `cost_usd` remains the authoritative event cost. Cache savings are an
  estimate from current pricing metadata and disclose incomplete pricing coverage.
  The cache hit rate is cache reads over every prompt token: uncached input,
  cache reads, and cache writes.
- Input, output, cache-read, and cache-write tokens remain separate. Model views can
  show all four buckets.
- Claude cache writes are priced by cache lifetime: the 1-hour part a transcript
  records bills at its own rate, the rest at the 5-minute rate. Transcripts began
  recording the split in mid-2026. An estimated cost on an earlier row, on a row
  whose transcript is gone, or on a token-only OTEL export prices every cache
  write at the 5-minute rate; Claude Code's own reported cost already includes
  the 1-hour price. The cache savings estimate charges each write the premium
  its stored split implies, the same way.
- Fast mode is priced at the provider's published Fast rates, per request. Codex
  rollouts record the thread's requested service tier from July 2026 on, and
  Claude transcripts record each response's speed. Usage with no recorded speed
  is priced at standard: earlier Codex rollouts, OTEL rows (so a live Codex
  session in Fast mode reads low until its rollout is imported), and any model or
  prompt size with no published Fast rate. The figure assumes OpenAI billed the
  tier the thread asked for.
- Unknown and deprecated models stay visible. A persistent warning identifies
  unpriced use or known pricing that has not yet been applied to zero-cost history.
  Every page's header also names models whose last week of usage has no rate
  card, so a newly released model does not pile up at $0 unnoticed. Codex's
  `codex-auto-review` routing alias has no public rate; it stays unpriced and
  outside that notice.
- Bedrock model IDs (`us.anthropic.claude-…-v1:0`) and Claude Code's `[1m]`
  long-context suffix price as their Anthropic model at list rates. Bedrock's
  regional-endpoint premium is not modeled.
- Claude Code token and cost figures are **per API response**: each assistant
  turn is billed once, with the usage its last transcript line records. That is
  what Anthropic bills and what Claude Code's live counters (statusline,
  `/cost`) add up. Before 2.1.354, Claude Code's `/stats` summed every
  transcript line instead, and a turn is written as one line per content
  block, so its totals read two to three times too high. `amon costs check-claude-sessions` compares imported cost with
  Claude Code's own running cost for each session the statusline bridge has
  reported; expect a ratio a little under 1, because the harness also pays for
  requests that never reach a transcript, such as compaction. Its `coverage`
  prices the harness's own tokens at amon's rates, so it separates usage amon
  does not hold from a disagreement about rates (see BACKLOG for the measured
  split).
  `amon costs check-sessions` runs the same comparison for every source against
  its harness's own total: Claude's `cost-state` checkpoint in dollars, Codex's
  thread total in tokens. Antigravity is reported as recording none.
- Claude cost from before mid-July 2026 likely reads high, by an unmeasured
  amount. Until 2026-09-22 the importer billed a turn once per content-block
  line. `amon costs repair-claude-usage` corrected the rows whose transcript
  survives, but none survive from before mid-July, so those rows stay as
  stored. Where transcripts did survive, the repeat lines were between a third
  and a half of a month's imported cost. See DECISIONS for why they are left
  as is.
- Imported transcript usage (Claude JSONL, Codex rollouts) wins over overlapping
  live OTEL usage of the same session in aggregates, including a Monitor card's
  and session detail's token and cost totals; raw events remain available in
  session and monitor history.
- Benchmark events are excluded from normal usage, analytics, the Monitor's
  totals, event feed, and session list, and Quality's trace list.
  Benchmark-aware reads can opt into them explicitly. Usage and analytics reads
  reject an unparseable `date_from`/`date_to` with a 400 rather than reporting
  an empty window.
- Every user-facing day is a local day in the reporting zone (the host's, or
  `AGENTMONITOR_TIMEZONE`): a bare `date_from`/`date_to` selects local calendar
  days, and daily charts, active-day counts, the Hour-of-Week heatmap, skill
  and trace-quality windows, and budget periods all bucket the same way. The
  aggregate warehouse export is the exception and keeps UTC days.
- Usage responses disclose when matching events lack token or cost data.

Plan value, at the foot of the page, shows what each subscription quota window
yielded: this machine's usage in the window at API rates, per 100% of the
provider's quota meter movement that this machine's usage explains, per
provider, pool and plan. Every median carries its range and the number of
windows behind it. Beside it: the windows counted of those seen, the multiple
of the weekly plan price, the windows used elsewhere (more than half their
movement had no local usage at the time, so other machines, cloud tasks or
chat apps used them; they are counted apart, not as low yields) with the
unexplained share of all movement, a floor that divides by all movement, and
the observed fraction. Each row opens its windows. A window is open only while
it is its pool's current window; one that a new window or a plan change
replaced before its reset says so and is dated to when that was seen; later
readings that still report it (an idle status line) are dropped. A window
that straddles a plan change, or whose usage is materially unpriced (its
stored cost is missing; a cost reported as zero is a price), is listed but
not counted. With a [plan price file](plan-prices.md) it adds the multiple
of the weekly plan price for 7-day windows; without one, the section says how
to add it. It reads only
the date range, never the project, agent or model filters, because quota is
account-wide. Each provider is treated as one account unless two accounts are
observed for it, and then it is left out with the reason shown; the section
names the providers that rest on that assumption. Per-model yield is not
estimated: one meter movement per window cannot separate models. Served by
`GET /api/v2/usage/plan-value` and `amon usage plan-value`; the
[plan value design](../design/2026-12-18-plan-value-design.md) records the join.

Read-only budgets use an optional local JSON configuration and report alert state
without blocking agents or hooks. See [usage-budgets.md](usage-budgets.md).

Tier feedback derives deterministic findings from usage totals, model attribution,
top sessions, and content-free browsing metadata. It never reads message content,
changes models, edits prompts, enforces budgets, or modifies agent policy. Its
findings always require human review before any routing or policy change.

## Insights

Insights are generated on demand and persisted with their exact date, project, and
agent scope plus the analytics/usage coverage used to produce them. OpenAI,
Anthropic, and Gemini providers are optional; local monitoring works without any
of them. Generated text remains visibly attached to its scope and evidence
limits.

OpenAI and Anthropic insights can run on a ChatGPT or Claude plan through the
signed-in Codex CLI or Claude Code, or on an API key. Gemini needs an API key. The
page names the access the next insight would use, and
[Operations](OPERATIONS.md#insight-generation) covers how it is chosen.

The Insights sub-view is offered once at least one provider is reachable or
any insight is saved. Saved insights stay readable without provider access,
including when the current filters select none of them; generating a new one
stays disabled until the selected provider is reachable. A link to
`#analytics?view=insights` on a server with neither opens Overview instead.

## Trace Quality

Quality presents one lean trace per session from the content-free session summary,
named by the session's title.
Observation trees are projected on demand from local source rows and are not stored
as a second trace warehouse. List and detail views disclose usage and telemetry
coverage over the full filtered set. Drill-ins from Usage's top sessions, the
live stream's inspector, and Sessions (the viewer and its search results) can
open the relevant trace.
A Codex session summarized under its native UUID and one or more rollout files
lists once, as the event-backed UUID summary when there is one, and a drill-in
by any of its ids opens it.

Deep scoring, prompt management, and persisted observation/eval storage remain
outside the local product boundary. See [trace-quality.md](trace-quality.md).

## Benchmarks And Operational Metrics

Imported benchmark studies remain segregated from personal activity and usage
totals. Benchmark reads expose study arms, cost/quality evidence, eligibility, and
Pareto comparisons without promoting estimated or incomplete evidence to a stronger
grade. Each arm reports its Pareto verdict, mean score, cost per trial with its cost
basis, the imported `native` flag, and honesty counts (excluded and no-op trials). OpenBench's own
usage-evidence verdict (`usage_evidence_grade`, tri-state `ranking_eligible`, and
`ranking_exclusion_reason`) is passed through as recorded, never re-derived.

Operational OTEL metrics are stored separately from events and exposed to the CLI
and v2 API as name-and-attribute aggregates. They carry no tokens or cost and never
enter activity or usage totals.

## Privacy And Capture Controls

- Live prompt, reasoning, and tool-argument capture can each be disabled.
- These settings govern live items only. With prompt capture off, live prompts,
  injected instructions, and the text of messages one agent sends another are
  redacted; an inter-agent item keeps its sender, recipient, type, and encrypted
  flag. The transcript and its search index still hold the text the session
  file recorded, prompts and inter-agent messages alike, and session and live
  turn titles can quote a prompt. Turning capture off redacts items written from
  then on; it does not remove items already stored.
- Tool names and structural evidence can remain visible while sensitive arguments
  are redacted. With tool-argument capture off, live tool calls and command
  executions keep no copy of their arguments anywhere in the item, including the
  flattened `command`/`file_path`/`pattern`/`query`/`url` fields the Claude hooks
  send and nested OTEL payload arguments.
- Instruction-load telemetry records file identity and provider metadata; the hook
  does not read or emit instruction contents.
- Trace-quality list rows and aggregate warehouse exports are content-free.
- Insight generation is the sole product path that sends an analysis request to a
  configured external model provider, directly or through its signed-in CLI. The
  request carries the selected scope's
  analytics and usage rollups. These include project, model, and tool names plus
  selected top-session titles and opening prompts. It does not carry
  full transcripts.
- With `AGENTMONITOR_GITHUB_LOOKUPS=1`, git activity asks GitHub, through `gh`,
  for the state of pull requests sessions opened, and searches the pull
  requests the signed-in user merged in the last year for their size and
  commits, naming only repositories, numbers and merge dates. It is off by
  default.
- Session sync copies transcript text, tool calls, and usage from local history
  files into the local database for search and analysis; it never modifies those
  files. `AGENTMONITOR_SYNC_EXCLUDE_PATTERNS` skips matching paths.

## Historical Import And Recovery

Claude Code, Codex, Antigravity, and benchmark sources can be imported through the
CLI. Hash tracking makes normal reruns idempotent; date filters, dry runs, and
forced recovery are available where appropriate.

Event import and session-browser reconstruction are separate. Losing browser tables
requires a forced session sync from source files; event import alone cannot restore
messages, tool calls, or inferred-skill history. Detailed procedures live in
[OPERATIONS.md](OPERATIONS.md).

## Compatibility Boundary

V1 remains active for ingestion, provider quotas, health, and shared SSE. It serves
no reads; product, CLI, and external read clients use `/api/v2/*` (the Monitor
reads live under `/api/v2/monitor/*`).
