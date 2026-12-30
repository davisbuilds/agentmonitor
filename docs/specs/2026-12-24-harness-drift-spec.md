---
date: 2026-12-24
author: Claude
topic: harness-drift
stage: spec
status: active
source: conversation
risk_profile: routine
readiness: ready
---

# Harness Drift Spec

## Problem

AgentMonitor reads formats no harness documents or versions: Claude Code and
Codex transcripts, Antigravity conversation databases, hook and status line
payloads, OTEL attributes, and model names. The harnesses change them without
notice, and AgentMonitor keeps rendering plausible numbers.

An investigation on 2026-12-24 read six months of merged pull requests, the
parsers, and one installed store:

- **Every upstream change on record was silent.** None raised a parse error or
  a failing test. All test fixtures are synthetic, so tests encode what the
  parsers believe the format is.
- **Change is constant.** One host saw two to three Claude Code versions a
  week. A new transcript record type appears every one to three weeks, and
  the record types the parsers read gain tens of new keys a month. Almost all
  of the new keys are irrelevant to AgentMonitor.
- **The costly changes were mostly not new record types.** About half the
  upstream changes were new models or prices, which are cheap to fix and
  already have a notice. Of the rest, about a third were new record types.
  The others were fields added, removed or reshaped on records the parsers
  already read, values that changed meaning in place, files that moved or
  changed container, and one renamed OTEL event. More than half of that
  non-pricing group needed a data repair or a full re-parse.
- **A new record type is not noise.** Of the six on record that the parsers
  did not read, three changed what the product showed (unbilled compactions,
  wrong session titles, missing inter-agent messages) and two sets were still
  unclassified when this was written.
- **Discovery was accidental.** Format changes were found by a manual audit
  or while investigating something else, one to three months after the
  upstream change where the delay is known.
- **Finding was not the only delay.** Several findings waited three to six
  weeks for a fix. One record type that carried a pricing signal was filed as
  known but unused, which hid it from the unknown list for months.
- **One detector works: the unpriced-model notice.** It runs in the server
  and shows in the app. The record-type tally in `verify probe ingestion`
  works only when someone runs it from a development checkout, reports all
  history with no date or version, and stores nothing, so an old unknown type
  looks the same as one that appeared yesterday.
- **Harness versions are not recorded.** Claude Code writes its version on
  conversation lines and Codex in each rollout's `session_meta`; neither
  reaches the store in a queryable form. The version of a CLI on `PATH` is
  not a substitute: a desktop app can write transcripts with its own bundled
  build.
- **Some input is discarded with no count:** OTEL log events with an unmapped
  name, and event posts the server rejects.

## Contract

AgentMonitor notices an upstream change that degrades what it shows within a
day of the first affected session ending, tells the operator in the app
without being asked, and stays quiet about changes that do not matter.

Three rules shape every signal:

1. **Loss and unclassified input, not novelty.** A finding is something the
   parsers depend on that stopped arriving or stopped reconciling, or a whole
   record kind no one has classified. A new key on a known record is never a
   finding. A new harness version is context for a finding, never a finding
   itself.
2. **Attributed to a harness version.** Every signal is recorded against the
   harness version in effect where the data was written, taken from the data.
3. **In the running server.** Signals are collected and surfaced by the
   installed service. A probe may report them; none requires a probe.

The work lands as the slices below. Each is useful alone and each later
signal joins the same surface.

### D0. Start from a clean catalog

- Every record type a parser branches on is catalogued as read, and the guard
  test covers every parser file that branches on one.
- Every record kind a real store reports as unknown today is classified, on
  all three harnesses, from the structure of real records. One that carries
  something the product should show gets a backlog entry.

Verified when the guard test fails with a branched type removed from the
catalog, and `verify probe ingestion` on an installed store reports no
unknown record kinds apart from Antigravity field kinds.

### D1. Version ledger and stored observations

The server keeps, for each transcript source, counts of what it holds: record
kinds, by harness version, with the first and last record time of each.

- **Source identity.** A source is one transcript, however it is stored. A
  Codex rollout and its compressed form are one source. An Antigravity
  conversation database and its transcript file are one source.
- **Replace, never add.** Counts for a source are replaced whole each time it
  is tallied, so re-reading it, reading it after lines were appended, or
  reading its compressed form never counts a line twice. A read that fails or
  returns no records leaves the stored counts as they were.
- **Outlive the file.** Counts stay after the harness deletes the transcript.
- **Counts are per source, not a product number.** A harness that copies
  history into a new transcript (a resumed Claude session, a Codex subagent)
  is counted in both, so copied records weigh on rates and can carry the
  copy's time.
- **Version attribution.** Most record kinds carry no version of their own.
  A Claude record takes the version of the nearest preceding line that has
  one, else the nearest following, else it is unattributed. Every record in
  a Codex rollout takes the version in the rollout's own header, its first
  `session_meta`: that build wrote the file, copied history included. A
  rollout resumed after an upgrade stays attributed to the older version.
  Record times take the nearest preceding line that has one, else the nearest
  following. Antigravity conversation stores record no version and are
  unattributed.
- **No content.** Only kinds and counts are stored. A kind is a bounded
  string, and one source contributes a bounded number of distinct kinds.
  Lines with no type are counted as untyped.
- **Classified on read.** Read, known but unused, or unknown is decided from
  the current catalog when the data is read. Cataloguing a kind changes its
  class without another tally. Antigravity top-level transcript keys are
  stored as field kinds for parity with the probe and never raise a finding.
- **Collection.** The server tallies in the background, in slices that return
  to the event loop, a source that changed and has since been idle, or that
  has waited several hours. It honours the sync exclude patterns and does not
  run when the watcher is off. Existing history is tallied the same way after
  upgrade. A source is tallied again when the tally logic's own version
  rises; counts for a transcript already deleted then stay at the older
  logic.
- **Read.** A v2 read returns, per harness, the versions seen with first and
  last seen times, and each record kind with its class, count, and the
  version and time it first appeared. A store that has not been tallied yet
  reads as not collected, not as empty.

Verified when, on fixtures with non-zero expected counts:

- tallying a corpus twice gives the counts of tallying it once, and appending
  lines then re-tallying counts each line once;
- an unknown kind with no version or time of its own, placed after the second
  of two versions, reports that version and the preceding line's time as
  first seen; the same kind placed before any versioned line takes the
  following version;
- a Codex rollout with its own header, then a copied header from an older
  version, then an unknown kind reports the rollout's own version;
- tallying a rollout, compressing it, removing the plain file and tallying
  again leaves the totals unchanged;
- a source that becomes unreadable or empty keeps its counts, and a deleted
  source's counts are still returned;
- per-harness totals over a corpus equal the `verify probe ingestion`
  record-type tally over the same corpus, untyped lines included;
- a record whose `type` is an oversized string is counted under one bounded
  overflow kind;
- a store at the current schema version without the new tables gains them on
  the next server start, and a build from before this change still opens it;
- on a snapshot of an installed store, the full first tally is timed, and no
  slice holds the event loop longer than a stated limit.

### D2. Loss signals

For each harness, a small set of yields is tracked per harness version.

- **Field yields:** the share of records of a kind that carry what the
  parsers take from them. The first set comes from past incidents: assistant
  turns with usage, cache writes with their duration split, tool calls with a
  paired result, spawn calls that resolve to a child session, and records
  with a usable timestamp.
- **Presence yields:** the share of sources that hold at least one record of
  each kind the parsers need (a usage record, a session header), and the
  share of lines with no type. These catch a renamed kind or a renamed `type`
  key, where a field yield only loses its denominator.
- **Arrival:** hooks, OTEL or the status line reporting activity for a
  harness while no transcript arrives. This catches files that moved or
  changed container.

A yield is flagged when it falls below the rate of the most recent versions
that were not themselves flagged, by more than a stated margin. Consecutive
versions with too few records are pooled until there are enough; a pool that
is still too small reports insufficient data.

The numbers were set from one host's transcripts, about six months and more
than sixty versions of each of Claude Code and Codex. Field yields and the
typed share stayed between 97% and 100% in every version; presence yields
ranged from 74% to 100%. So a pool holds at least 50 opportunities (20
transcripts for a presence yield), is compared with the last three pools that
were not flagged, and is flagged when it is more than 10 points below them
(50 for presence). On that history no yield is flagged. A fall smaller than
the margin is not detected.

Versions are ordered by their numbers, not by first-seen time: Codex copies
older records into a rollout written by a newer version.

Two Codex presence yields, for token counts and for turn contexts, are
counted out of the rollouts the model answered in and not out of every
rollout. Codex also writes a rollout for conversations that run no turn of
their own: a three-line stub for each guardian thread, and the parent of a
review. A review's turns run in a child thread, which writes a rollout of
its own that names its parent and holds the token counts; the parent's
holds the items that enter and leave review mode, with the findings, and no
token count. Counted over every rollout the
two yields followed how Codex was used. On a second host, whose first tally
this was, a version in which four rollouts in five were stubs read 20%
against a 78% baseline and was flagged; on the first host the most recent
pool had fallen to 74% through reviews alone. Counted over answered rollouts
with reviews left out, both yields read 100% in every pool on both hosts. A
review's token use is read from the child's rollout, which is imported as a
subagent of the parent's session. When the run kept no session files (see
the arrival signal below) it reaches amon only over OTEL.

The same first tally reported one unknown Claude Code record kind that was
not drift either: a workflow run's journal, which Claude Code keeps under the
session's subagents directory, had been discovered as a transcript. It is
left out of discovery.

The arrival signal is not compared between versions, because hook and OTEL
events are matched to a transcript by session and name no version reliably.
It judges the ten most recent sessions of the last 14 days that reported at
least five live events and have been quiet for an hour, and is flagged when
at least five are judged and fewer than half have an imported transcript. A
session row that live events created on their own is not a transcript: only
a row that names its transcript file counts. On one host's store 96% of such
Claude Code sessions have a transcript, and the rule raises nothing as of any
of the last 28 days. Sessions of fewer than five events are left out because
fewer than half of those have a transcript. A transcript on disk that the
sync exclude patterns hide is not judged.

Codex is counted and not judged. It reports every conversation over OTEL,
whether or not it keeps a rollout for it, and nothing it sends says which.
It keeps none for a run started with `--ephemeral`, nor for the review or
subagent threads such a run starts; for its own title, catch-up and
memory-consolidation threads, which are always ephemeral; or for an approval
reviewer whose parent is ephemeral or that runs beside another. An ordinary
one-shot run keeps its rollout. On the same store 44% of three weeks of
Codex sessions have no transcript, none of them has a thread in Codex's own
index, and every session that does have one is in the store. Most of their
tokens were reviews that agents ran with `--ephemeral`, each reported as two
sessions, the parent and the review. Run twice on a throwaway repository on
2026-12-26, the same review wrote two rollouts without the option and none
with it, and reported two sessions over OTEL both times; the two rollouts
were imported as a session and its subagent. An earlier version of this
section said a review's turns and a one-shot run keep no rollout, which
holds only for ephemeral runs. The same rule would have
flagged Codex on most recent days. Judging Codex needs a reference for which
sessions it persisted (see Open Questions). Antigravity reports no live
sessions, so it has no arrival signal; the status line's quota reports name
no session to match.

D2 lands in parts. Field, presence and typed yields with their findings come
first. The arrival signal follows on its own. Antigravity yields are counted
and reported but not compared, because its records name no version (see Open
Questions); the creation-time incident is therefore reproduced on a harness
that does.

Verified when a fixture in which the second version omits a field is flagged
at that version and stays flagged over later versions that also omit it; the
same fixture with only new, unread keys added is not flagged, for each
harness; a fixture whose usage record kind is renamed is flagged by its
presence yield, and one whose `type` key is renamed by its untyped share;
hook or OTEL activity with no transcript is flagged, while a transcript hidden
by the sync exclude patterns is not; and fixtures reproducing three past
incidents (the cache-write duration split absent, a spawn result that changed
shape, a creation time that stopped arriving) are each flagged.

### D3. Reconciliation against the harness's own totals

`amon costs check-sessions` and `amon costs check-claude-sessions` already
compare AgentMonitor's figures for a session with the totals the harness
itself recorded. The comparison runs for finished sessions and its result is
kept by harness version. A finding is raised when a version's result (cost
coverage for Claude, the token ratio for Codex) leaves a stated band.
Antigravity records no total and is reported as uncovered.

Verified when a fixture session whose transcript drops part of its usage is
flagged, and a session still being written is not.

### D4. Count what is discarded

Nothing stored says what the ingest paths drop. An OTEL log record with a
name no parser maps returns nothing, a metric name nothing maps is written
to the server log and forgotten, a histogram metric is not looked at, and a
rejected event post is answered and not remembered.

- **Every record is given one outcome and counted.** OTEL log records, OTEL
  metric data points of every shape, and event posts, whether posted or
  drained from the hook spool, are counted by the UTC day the server stored
  the count, the harness and harness version they name, the channel
  (`otel_log`, `otel_metric`, `event_post`), a name and an outcome. Where
  more than one outcome fits, the first in this order is the one counted:
  - `refused`: the ingest contract refused it. The name is the OTEL name,
    or for a post its event type and the first field it failed on, as
    `tool_use:tokens_in`; a post whose type is not a plain word is counted
    under the field alone. A request nothing could be read from is one
    record: protobuf as `(protobuf)`; a body that is not JSON, a post that
    is not an object, and JSON that holds none of the lists the route reads
    while holding something else, as `(unreadable)`; and a body over the
    route's size limit as `(too_large)`. An empty object posted to an OTEL
    route is a valid empty batch and is not counted. The response to each is unchanged.
  - `skipped`: dropped on purpose, such as a streaming fragment, a metric
    that would double-count usage the logs already carry, or a duration or
    size. These are counted as one total with no name.
  - `unmapped`: nothing is made of it. That is a name no parser maps, a log
    record with no event name (`(unnamed)`), a metric shape the parser does
    not read, whatever its name, and a mapped name in a form nothing maps,
    counted under the name and the form as `codex.sse_event:keepalive`, so
    listing one form as known does not hide the next. A metric the parser
    stores when it comes as a counter and that comes in a shape it does not
    read is counted under the name and `histogram`, for the same reason. A
    log record is counted under the attribute the parser reads its name
    from, else under the event name field OTLP itself defines when that
    reads as a name, so an event name that moved there is counted by name;
    mapping is unchanged. Codex fills that field with a source location on
    the records it gives no name, a tenth of the measured run, and those
    stay unnamed: counted as names that cannot be stored they would
    raise a finding on ordinary traffic. An unnamed record is counted
    under the instrumentation scope it came under, as
    `(unnamed):codex_otel::auth_storage`, and as plain `(unnamed)` when it
    has none or the scope does not read as a name. Codex sends its events
    under one scope and its log lines under others, so the scope tells a
    warning that never had a name from an event that lost one.
  - `no_session`: a mapped log record that names no session and is dropped,
    or a usage data point stored under the session `unknown`. Operational
    counters are not judged this way: Codex sends none with a session. A
    log record is counted under its name and the endpoint it names, as
    `codex.api_request:models`, because a request is a loss only when it
    belongs to a conversation. The endpoint is kept only when it is one of
    the routes listed beside the parser, `/models` and `/responses`; any
    other value, which could hold an id or a name, is counted as `other`,
    and a record that names no endpoint keeps its plain name. A record
    nothing else maps is read as an error when its severity is error, and
    a Codex record as an item when it carries an item type, so an unnamed
    one with no session is counted here, under its scope.
  - `untyped`: a token count whose type is absent or not one the parser
    knows, counted under the metric and the type. It is stored as input
    tokens, as before.
  - `mapped`: the parser made something of it, including a duplicate and a
    cumulative point that added nothing since the last, so the count does
    not depend on how busy a counter was.
- **A harness is one of four.** Claude Code, Codex and Antigravity are told
  by the service or agent type a record names; any other sender, and a post
  that names none, is `other`. The version is the resource's
  `service.version`, else the record's; event posts name none.
- **Only names are stored, and only a known harness's.** What is kept from a
  record is its event or metric name, the form it came in (an event kind, a
  token type, the word `histogram`, or one of the listed endpoints), an
  event post's type and the name of the field the contract refused, the
  instrumentation scope of a log record with no name, at most 80 long, and
  the version. Each is kept only as text
  made of letters, digits, `.`, `_`, `-` and `:` (a version: letters, digits,
  `.`, `_`, `+`, `-`) and at most 96 long (a version: 40); any other name is
  counted as `(other)` and any other version as none. A slash is left out on
  purpose: it would let a path through. The pattern does not make a name
  safe by itself, since a sender can put anything that fits it where a name
  goes, so a sender that is no known harness has its names counted as
  `(other)`. What it had refused is counted under the contract's own field
  name, without the event type it sent, or under one of the fixed names
  above. A harness may add at most 512
  names to a channel in a day and 16 versions; the rest are counted as
  `(other)` and as no version. Counts older than 90 days are deleted. No
  attribute value other than these and no body is stored: the records carry
  account identifiers and prompts.
- **Counting cannot fail ingestion.** Outcomes are added up in memory,
  bounded, and written by a timer every 15 seconds and at shutdown, so no
  request waits on the write and a crash loses at most that interval. The
  write is one short transaction and holds the store's write lock like any
  other. A name, version or count of the wrong type is counted as `(other)`,
  as no version, or not at all, so one malformed record cannot block the
  writes behind it. An attribute with no value reads as absent. Before D4 one
  in a place the parser reads (a name, a session, a body entry, an
  operational metric's attributes) failed the whole batch with a server
  error, and counting reads more of them; such a record is now handled like
  any other. An error while writing is logged, the
  counts are kept for the next attempt, and the response and what is stored
  do not change. A retried batch is counted again; that barely moves a
  share.
- **A dropped name is a finding when it is material and not known.** Over
  the last 14 days:
  - a `refused` name is a finding when at least 50 records carry it and it
    was last counted today or yesterday, by UTC day. A working sender is
    never refused, so no share is asked for; and a refusal is closed by
    fixing the sender, which changes no mapping, so without the two days
    the finding would stay for the whole window after the fix;
  - an `unmapped`, `no_session` or `untyped` name is a finding when at
    least 50 records carry it and they are at least 5% of what that harness
    sent on that channel, with what is skipped on purpose left out of the
    total, so chatter that is dropped deliberately cannot hide it.
  Neither applies to a name listed as known. `(other)` is judged like any
  name for a known harness: names that cannot be stored arriving in bulk
  mean the harness changed how it names things. A sender that is no known
  harness raises only what was refused, which covers a hook post that lost
  its agent type and an exporter left on protobuf, whichever program it is.
  The finding joins the summary the header notice, `/api/health` and
  `amon doctor` share, whether or not a transcript has been tallied, and
  `GET /api/v2/harness-drift` gives the counts for each harness and channel.
  `amon drift report` explains it with its counts by version, the day it was
  first counted or the oldest day retained, and the names that arrive beside
  it on that channel with their outcomes, so a name that took the place of a
  mapped one shows next to the one that stopped.
- **A finding closes when its cause does.** An outcome is decided when the
  record arrives, so counts are kept under a revision of the mapping: a
  digest of the parser's name tables and patterns, and a number raised by
  hand when what is read from a record or a post changes some other way.
  Only counts made under the running revision are judged. Mapping a name
  changes the revision, so its finding is gone when the server restarts on
  that build, and every other name starts counting again from that restart.
  Listing a name is read from the code and needs no new counts.
- **The known and unused names are a list in code** beside the parser, each
  entry for one outcome on one channel and either the names given or every
  name with a prefix, with the date the list was last checked against real
  input. A finding is closed by mapping the name or by listing it. The list
  starts from what was measured: the log event names one real Codex run
  dropped, and Codex's metric names as a whole, by prefix. An entry must not
  be able to hide a loss, so a prefix never covers a name in a form,
  with one exception: a `:histogram` name is covered when no retained count
  shows that name stored as a counter. The parser tells a stored counter by
  patterns in its name, and a name that fits one can be a timing the harness
  only ever sends as a histogram, which is not a change of shape. The
  measured run holds no such name; the rule keeps the first one from raising
  a finding.
  Records with no name are listed by the scope that sends them: the two
  scopes Codex writes log lines under, and not the one its events come
  under, so an event name that moved somewhere the parser does not look is
  raised on the ordinary rule. The same two scopes are listed for records
  dropped for having no session, which is what the parser makes of a log
  line of error severity or one that carries an item type; no such line was
  in the measured input, so that entry follows from how the parser reads
  an unnamed record. A lookup of the
  model list is listed too. An
  earlier list knew unnamed records up to a quarter of the channel and did
  not know the lookup. Both were raised on a host that only launches Codex:
  the quota poll launches it every minute, each launch sends a lookup and
  log lines and no event, and with nothing mapped beside them they were all
  of the channel.
- **The report shows what is close to a finding, and what it left out.**
  For each harness and channel it gives the totals, how much of what was
  dropped is under known names (added up before the list is cut), and the
  names in the order material, not known, known. It says how many names it
  did not list, and how many records in the window were counted under
  another build's mapping and so are not judged. That number is expected
  for 14 days after an upgrade that changed the mapping; without one it is
  what a server that was rebuilt and not restarted looks like.
- **Rejected event posts are counted in the server.** The hook scripts keep
  treating a rejection as delivered: spooling a payload the server will
  reject again would fill the spool's `rejected/` directory without bound if
  a harness changed its hook payload. A spooled post is counted once it has
  been stored or set aside, not each time a drain meets a file it cannot
  move.
- **An untyped token count keeps its storage.** Counting it apart from
  `mapped` is the measurement: storing it elsewhere changes totals, and no
  host here sends a token metric to measure that on. The change waits for a
  store that shows such a count.
- **The table is additive.** It is created if missing and no schema version
  changes, as in D1, so an older build opens the store and ignores it, and a
  store without it reports no discards. It is one of the tables the schema
  check requires, so a store that already holds the current schema gains it
  at the next start.

Measured on one real one-shot Codex command-line run captured to disk, and
on both hosts' server logs. The capture holds account identifiers and prompt
text and is not kept in the repository, so these figures cannot be rerun
from it; `amon drift report` on a store that has received Codex telemetry is
the surface that reproduces them. A third of the run's log records were mapped.
One name, a startup timing, was 40% of them and unmapped. One mapped name
arrived once with no session and was a model-list lookup, not a
conversation request; it is under both thresholds and is not listed, so a
lost session id on real requests would still be raised. None of the run's
metric points is stored: the sums by design, since Codex usage is read from
its logs, and the histograms, two thirds of its metric names, because the
parser never read that shape and did not count it as dropped. Every record
names the Codex version. The server logs name several dozen dropped metric
names with a few carrying most of the points, but they keep only the top
names of each minute, so those shares are overstated. With over a hundred
metric names in one run and nothing taken from any of them, Codex's metric
names are listed by prefix, not one by one. The captured run and a
synthetic batch (cumulative usage sent twice, an operational counter, an
untyped token count, a refused value and rejected posts) were replayed
through the build before and the build after: the responses, the stored
events and operational metrics, and the row count of every other table were
identical.

Limits. A mapped name that is renamed is caught only when it carries a
material share: on one host's store, the events that open a Codex session
and those that carry a prompt are each under 1% of its stored OTEL events,
so their loss raises nothing here. A rename spread over many names, each
under the share, raises nothing, and so does a lost session id spread over
endpoints or a lost event name spread over scopes, since each form is
judged alone; nor does a mapped name that just stops, or
one that still maps while a value inside it is gone. Codex's metric names
are listed as a whole, so a new one worth reading raises nothing. The run
measured is a one-shot command-line run, so log event names only the desktop
app sends are not on the list and may raise a finding once counted. Neither
host exports Claude Code OTEL, so its list starts empty and is unmeasured. A
known name is not resurfaced when its share grows. An unnamed record is
told apart only by its scope: one from a scope the list knows is never
raised, so an event Codex began to send under one of those two scopes with
no name would be hidden. A request to an endpoint the list
knows is never raised either, so a model-list lookup that ought to carry a
session would not be. A sessionless request to a route the parser does not
list is raised as `other`, without saying which. A scoped unnamed name
counts toward the 512 names of its day, so on a day a harness sends more
names than that the listed ones are counted as `(other)` and can be raised.
The scopes and the endpoint were measured on the
command-line client and on the launch the quota poll makes, not on the
desktop app. A counter that turns into a histogram
is told from a name that was always one by a retained count of the counter,
so one that changes shape more than 90 days after it was last stored, or
before this build first counted it, is covered by its prefix. Trace spans are not counted. After 90 days the day a name was
first counted is the oldest day retained. A refusal that recurs less often
than every two days, however many records it loses each time, is a finding
only on the days it happens. A process that is killed loses up to 15
seconds of counts.

Verified when, through the HTTP routes on a fixture store:

- an OTEL log batch stores the same events as before and counts a mapped
  name, an unmapped name, a record with no name, a mapped name with no
  session and a streaming fragment, the last only in the skipped total;
- an OTEL metric batch counts a histogram once for each of its points, a
  duration only in the skipped total, a token count of an unknown type as
  untyped under its type, and a point the contract refuses as refused and
  not as mapped;
- a rejected event post is counted under its event type and the field it
  failed on, alone, in a batch and from the spool, and a spooled post that
  cannot be set aside is counted once, when it is;
- a protobuf request, a body that is not JSON, JSON with none of the lists
  the route reads, and a body over the size limit are each counted as one
  refused record on every route that takes them, an empty object is not
  counted, and each response is what it was;
- a batch holding an attribute with no value, or a version that is not
  text, is answered as a success, stores its well-formed records, and does
  not stop a later batch's counts from being written;
- a material unmapped name appears in `/api/health` and in
  `GET /api/v2/harness-drift` on a store with no transcript tallied, and a
  listed name sent with it does not;
- with the list as shipped, what a launch of Codex sends with no turn (a
  model-list lookup and unnamed log lines from the two listed scopes,
  whichever way the parser drops them) raises nothing when it is all of the channel, while unnamed
  records from the scope Codex's events come under, a sessionless request
  to another endpoint or to none, and a stored counter arriving as a
  histogram are each raised;
- an endpoint that is not text, or is a path the parser does not list, is
  counted as `other`, and the request it came in is answered as before with
  its other records stored.

On a real server process: counts posted to it are in the store after it is
stopped with a signal. With the clock mocked: counts are written 15 seconds
after they are made and not before, with no request in between.

And on the stored counts: a store that already holds the current schema
and lacks the table gains it when the schema is checked; a name with a
character outside the pattern is counted as `(other)`, as is one that is
not text, and an unknown sender's names; the limits on names and versions
hold across a restart; counts older than 90 days are deleted; a write that
fails keeps its counts and throws nothing; an unmapped name is a finding at
the count and the share and is none when it is listed, just under the
share, under the count, or sent by an unknown sender; `(other)` is a
finding for a known harness on the same rule; an unnamed record is counted
under its scope, and under none when the scope is absent, not text or not
a name; counts held after a write that fails are stored later under the
names they had; a prefix does not cover a name in a form, except a
histogram of a name never stored as a counter; an unknown sender's refused
post is counted under the field alone; a refused
name is a finding on its count while it was last counted today or
yesterday and is none the day after; a cumulative point that adds nothing
is still counted; counts made under another revision are not judged and
are reported as a number; the revision is the digest of the hand-raised
number and the parser's tables, and those tables hold the event maps, the
skip lists and the usage and cost metric names; and with more names than
the report lists, the known total covers all of them and an unlisted name
is not pushed out by known ones.

### D5. Surface

- The app header shows a notice beside the unpriced-model notice when there
  is an open finding. It rides the same server state the unpriced notice
  does. `/api/health` carries the same summary, and `amon doctor` reports it.
- A finding names the harness, the version it first appeared in, when, and
  what the operator can do. It clears when its cause does: the kind is
  catalogued, or the yield recovers or its fall is accepted (D6).
- The notice ships with the first signal that can raise a finding: unknown
  record kinds from D1, after D0 has cleared the existing ones. Field kinds
  never raise it.

Verified by a `verify run` scenario per harness: a fixture transcript with an
uncatalogued record kind produces the notice in a real browser, and the
notice is absent for a fixture that only adds keys to known records.

### D6. Triage that fits one person's attention

The first real findings set the shape of this slice. All three ended in a
code change, and the cost was working out what the affected transcripts had
in common, by hand and on another host. So triage is a report that carries
that evidence, with every disposition made in the repository.

- **`amon drift report`** reads the local store and prints the open findings
  with what explains each, the loss signals that were accepted, and the
  known-unused kinds whose share of records has grown. `--json` gives the
  same content. It reads only.
- **An unknown kind is explained by** how many records and sources hold it,
  the paths of the sources that held it most recently, the other kinds those
  sources hold, and the key names and value types of one record of that
  kind, read from the most recent of those sources still on disk in either
  of its forms.
- **A loss signal is explained by** the rate of each version in the flagged
  run; how many of the sources judged there fall short, where a source falls
  short when its own rate is below the baseline by more than the signal's
  margin; the kinds the short sources hold beside the kinds the others hold;
  and the paths of the most recent short sources. The others are the rest of
  the sources in those versions, or when every source falls short, the
  sources of the versions the baseline came from. For a signal read from a
  record's fields the stored counts cannot show a renamed field, so the
  report also gives the key names of one record that missed beside one that
  carried it, re-read from disk. When it can show none it says how many of
  the sources it tried are gone, could not be read, or no longer hold such a
  record; it tries the newest few of each group. The record
  that missed is the last whole one in its source, so a transcript that runs
  across the fall shows a record from after it, and a line cut off mid-write
  is passed over. Where a
  later record decides the signal, the record shown is the one the signal
  counts: the tool call for a missing result, the result for a missing child
  link.
- **Missing transcripts are explained by** the judged sessions that have
  none and when each began.
- **Key names are printed only where they read as field names.** Listed are
  a record's top-level keys, the keys of each object on the path to the field
  a signal reads as far as that path exists, and
  for an unknown kind one level below the top where an object's keys are few
  and all field names. A field name is a plain identifier with at most three
  digits in it. Any other key is counted, not printed: transcripts use file
  paths, prose, ids and digests as keys. The rule stops paths, prose and
  most ids and digests. It cannot tell a field name from a short word used
  as a map key, such as a person's name or a bare filename, or from an id
  that happens to hold few digits, so the report says to check it before it
  is pasted anywhere public. No value is printed. An Antigravity
  conversation-store step has no key names, so its field numbers and wire
  types are given.
- **A loss signal that is the new normal is accepted in code.** An entry in
  `src/drift/dispositions.ts` names the harness, the signal, the first
  version whose own rate fell, the reason and the date. The report names
  that version: the first from the fall on whose own rate falls short,
  whose acceptance leaves nothing flagged, and whose accepted level is the
  level the signal is at now. That is not always where the flagged pool
  begins, since a small healthy version can be pooled into the fall after
  it, and not always its lowest version, since a fall can partly recover.
  Where no version meets all three, the level condition is dropped, then the
  own-rate condition. A version holding a handful of records can still be
  named ahead of the one meant; the level the report then prints for the
  entry shows it. A store applies it
  at that version, or at the first later one it has seen. The entry is in
  effect when the records from there on, up to a full pool, fall short of
  the baseline before them by more than the margin. That version then begins
  a new pool with nothing before it as a baseline, so pooling cannot mix it
  with the healthy versions before it, and later versions are compared with
  the accepted level: a fall past the margin from there is flagged again.
  The accepted level is the rate of that first pool. When the accepted
  version holds too few records to fill a pool, the pool takes in the
  versions after it, and a further fall inside that pool is not told apart
  from the accepted one, including one that began after an accepted version
  that was itself healthy on this host: the pool is the unit every verdict
  is made in. So
  the report gives each entry's accepted level and the versions it was
  measured over. A later fall is explained against the sources from the
  accepted level on, never those from before it.
  Records of the versions just before it that do not fill a pool are left
  unjudged. A presence signal accepted at or
  below its 50-point margin cannot fall that far, and the report says so.
  The header notice, `/api/health`, `amon doctor` and
  `GET /api/v2/harness-drift` all follow: the signal reads `ok`, with the
  accepted version named. An unknown kind keeps its existing exit, a catalog
  entry, and missing transcripts cannot be accepted. A dismissal stored in
  the database was not chosen: stores are per host, so it would be made on
  each one and reviewed on none.
- **The report gives each accepted entry one of three states,** because a
  store only knows its own host: in effect here; not judged here, when this
  store has seen no version from that one on, has no baseline before it, or
  holds less than a pool from it on without a fall; and no fall here, which
  changes no verdict. Only the last suggests removing the entry, and only
  after the other hosts say the same.
- **Known-unused kinds are resurfaced on change, not on age.** Each catalog
  records the date its entries were last checked against real transcripts,
  and a kind checked later records its own. A known-unused kind is listed
  when its share of the harness's records after that date is at least three
  times its share between its own first appearance and that date, with a
  minimum number of its records on both sides and of sources after; without
  those it has no baseline and is not judged. A source's counts for one
  version are placed together, at the time of the earliest record among
  them, so a session that runs across the review date is not split kind from
  kind. A rollout that begins with history Codex copied into it is placed at
  the copied time, and counts with no time are left out. Field kinds are
  left out. Entries not checked for six months are counted in the report,
  not listed as due. The numbers are set from the stores, as for D2.
- **New versions are read against their release notes at triage.** The
  data checks see a change only once it is in the input AgentMonitor reads.
  They do not see a value whose meaning changed while its shape held, data
  written to a place nothing reads, or a new capability worth supporting. A
  parser for release notes is not built: deciding whether a note bears on
  telemetry is a judgment. Instead `src/drift/dispositions.ts` records, for
  each harness, the newest version whose release notes were read, and the
  report lists the versions the store has seen above it, by version number.
  The versions are those transcripts name: a version seen only over
  OpenTelemetry, with no transcript yet tallied, is not listed.
  Whoever runs triage reads the notes for that range, looking for changes to
  hooks, telemetry, token accounting, sessions and subagents, then raises
  the version. The marker is its own value: the date a record catalog was
  reviewed means its entries were checked against transcripts and sets the
  growth baseline, and a version's first-seen time can predate that date
  when Codex copies older records into a newer rollout. A harness with no
  entry has had none read, and all its versions are listed. For Codex the
  source diff between those versions (D8) says more than its notes.
  Antigravity's transcripts name no version, so its range comes from the
  `agy` version stored with each quota reading. That is the installed
  version, not the one that wrote a given conversation, so it sets what to
  read next and attributes no record.
- **What the first read found (2026-12-28).** It covered Claude Code 2.1.329
  to 2.1.358 and Codex 0.173.0 to 0.180.0; earlier notes were not read. One
  reader took the notes without seeing any transcript, and what it reported
  was compared with the record kinds and keys that first appeared in one
  host's transcripts over the same month. Claude Code's notes named none of
  the 75 that did. They are not a source for format changes. They did show
  what the data checks cannot: automatic compaction moved to a point well
  below the window occupancy is measured against, `/stats` stopped counting
  a response more than once, and connector downloads are now saved beside the
  transcripts. About 2% of some 2,700 entries bore on AgentMonitor at all.
  Codex's notes pointed at areas and rarely said what changed on disk; its
  source diff did, and found a usage record neither host's rollouts hold
  yet.
- D6 adds no finding to the header notice and no dismissal to the app.

Verified when, on a fixture store: an unknown kind's explanation names its
source path, the kinds beside it and its record's key names, and prints
neither a value from the record nor a nested key that is a path or a
sentence; a flagged loss signal's explanation separates the kinds the short
sources hold from the kinds the others hold, and when every source falls
short compares them with the baseline's sources; a field signal's
explanation, on a fixture where the object that held the field was renamed,
shows the new name among the keys of a record that missed beside one that
carried the field; a record that cannot be shown says whether its source is
gone, unreadable or no longer holds one; the version the report says to
accept clears the finding where the flagged pool's first version would not;
an accepted entry removes the finding from the summary, whether passed in or
read from the repository list, and reads
as in effect with its level, including when an underfilled healthy version sits just before
the fall, a fall past the margin after it is flagged again and is compared
only with sources from the accepted level on, an entry for a
version the store has not reached, or holds only a few healthy records of,
reads as not judged, and one where nothing fell
reads as no fall and changes no verdict; and a known-unused kind whose share
tripled after its review date is listed, while a steady one, one reviewed
after the growth, and one that first appeared just before its review and
then held steady are not; and the versions a store has seen above the one
whose release notes were read are listed, whatever the time of their first
record, while that version and those below it are not.

### D7. Canary session

`verify run` gains a scenario per harness that drives the real, installed
harness through a tiny scripted session of known shape (one prompt, one tool
call, one subagent) and asserts that AgentMonitor's projection of it has that
shape. It checks the paths it exercises against the installed harness version
in one run; compaction, resume, forks and Fast mode are not among them.

### D8. Upstream sources

Where a harness's format is readable ahead of time, diff it: Codex's rollout
types between release tags, and Antigravity's protobuf descriptors against
`src/import/antigravity/fieldmap.ts` on each `agy` upgrade.

For Codex this is feasible and was done once by hand, from 0.172.0 to 0.180.0
(2026-12-28). The files that define what amon reads change by about 90 lines
a stable release: `protocol/src/protocol.rs` and `account.rs`,
`history/src/lib.rs` and `rollout_payload.rs`, `rollout/src/policy.rs`
(which records are persisted), `otel/src/events/session_telemetry.rs`,
`otel/src/subagent.rs` and `app-server-protocol/src/protocol/v2/account.rs`,
all under `codex-rs/`. Two additions are needed beside them:
`features/src/lib.rs`, which tells a change that is on by default from one
that is not, and a search of the whole tree for new `event.name` strings,
because some events are declared elsewhere. The skill catalog is a separate
group of files under `ext/skills/src/`.

For Antigravity it is feasible too, and was done once by hand from 1.6.4 to
1.6.6 (2026-12-30). The `agy` binary embeds its descriptors, and reading
them takes seconds; the
[field map baseline](baselines/antigravity-proto-fieldmap.md) names a tool.
Two patch releases changed a handful of fields, none of which amon reads,
and every message field number in `fieldmap.ts` still holds in 1.6.6. The
comparison also found a step payload the map lacks, `config`. An updater may
keep the previous binary beside the new one, which gives the older side of
the diff.

## Scope

### In Scope

- Claude Code, Codex and Antigravity transcripts and conversation stores, and
  the OTEL, hook and status line inputs.
- Detection, attribution to a version, and an operator-visible finding.

### Out of Scope

- Alerts on new keys, new content-block types, or a version change alone.
- Repairing a parser automatically.
- Price changes for an already priced model. The unpriced-model notice covers
  missing rates; a wrong rate needs a vendor price source and is a separate
  problem.
- Combining stores from more than one host. Each store reports its own drift.

## Assumptions And Constraints

- Tallying reads each changed transcript a second time. Waiting for a source
  to go idle keeps a live transcript from being re-read on every change.
- D1 and D4 add tables and no schema version. A build from before them
  still opens the store and ignores them, so the upgrade can be reversed by
  running the older build. Reads and CLI commands treat missing tables as
  not collected.
- Schema changes are merged by the maintainer.
- New public surface (a v2 read, a health field, a CLI command) is documented
  in `docs/api/` and OPERATIONS.md as it lands.
- A harness can change faster than findings are triaged. The containment is
  that findings accumulate with their first-seen version and date, so a late
  triage still knows how much history is affected.

## Open Questions

- **Antigravity version source.** Whether the status line's reported version,
  joined by time, is accurate enough to attribute conversation rows. Until it
  is settled, Antigravity yields have a rate and no comparison, so a loss
  there raises no finding.
- **A reference for Codex arrival.** OTEL cannot tell a conversation Codex
  persists from one it does not: an ephemeral run reports the same events as
  a kept one. Codex's own thread index names the ones it
  kept, with their rollout paths, and matched the store exactly on one host,
  but it is another undocumented format to depend on. Whether to read it is
  open; until then a Codex rollout that moved raises no finding.
- **The coverage band (D3).** Set from the per-version spread measured on a
  real store. D2's margins and pool sizes were set the same way and are
  stated under D2.
- **Who schedules triage (D6).** This repository provides the report. Whether
  a weekly task consumes it, and where that task lives, is the maintainer's
  decision. Each host has its own store and transcripts, so the task runs on
  each. The task is also where the release notes for the newly seen versions
  are read. The first read (see D6) says what to expect of it: changes in
  what a value means and in where files are written, and for Codex the source
  diff in place of the notes.
- **Canary trigger and quota (D7).** Each run spends provider quota. Whether
  it runs when a version is first seen or only on request is the maintainer's
  decision.

## Order

D0, then D1, then the D5 notice for unknown kinds, then D2, then D6, then D4,
then D3, D7 and D8. D6 moved ahead of D3 and D4 once the first findings
showed that explaining a finding was the cost. D2 and D3 depend on D1's
per-version attribution. D7 and D8 are independent of the rest.

Done: D0, D1, D5 for unknown record kinds, D6, D4, and D2's field, presence and typed
yields for Claude Code and Codex and its arrival signal for Claude Code. D5's scenario runs the tally from the
fixture host, so D1's schedule is covered by its own tests only. Each later
signal adds its finding to the same summary.

Left in D2: comparing Antigravity yields, which waits on a version source, and
judging Codex arrival, which waits on a reference for the sessions it keeps.
