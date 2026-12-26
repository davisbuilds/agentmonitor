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
their own: a three-line stub for each guardian thread, and a review, whose
turns run in a thread that keeps no rollout. Counted over every rollout the
two yields followed how Codex was used. On a second host, whose first tally
this was, a version in which four rollouts in five were stubs read 20%
against a 78% baseline and was flagged; on the first host the most recent
pool had fallen to 74% through reviews alone. Counted over answered rollouts
with reviews left out, both yields read 100% in every pool on both hosts. A
review's token use is therefore still not read from its rollout; it reaches
amon only over OTEL.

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
including one-shot runs and its own review conversations, and keeps no
rollout for those: on the same store 44% of three weeks of Codex sessions
have no transcript, none of them has a thread in Codex's own index, and
every session that does have one is in the store. The same rule would have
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
  metric data points of every shape, and event posts are counted by the day
  the server received them, the harness and harness version they name, the
  channel (`otel_log`, `otel_metric`, `event_post`), a name and an outcome:
  - `mapped`: the parser made something of it. The name is the OTEL event or
    metric name, or the event type of a post.
  - `skipped`: dropped on purpose, such as a streaming fragment, a metric
    that would double-count usage the logs already carry, or a duration.
    These are counted as one total with no name.
  - `unmapped`: no parser maps the name. A log record with no event name is
    counted under `(unnamed)`.
  - `no_session`: the name is mapped and the record names no session. A log
    record is dropped; a usage data point is stored under the session
    `unknown`.
  - `untyped`: a token count whose type the parser does not know. It is
    stored as input tokens, as before.
  - `refused`: the ingest contract refused it. The name is the metric, the
    first field a post failed on, or `(contract)` for an OTEL log record.
- **Only names are stored.** A name is kept when it is made of letters,
  digits, `.`, `_`, `-` and `:` and is at most 96 long; any other is counted
  as `(other)`. A harness may add at most 256 names to a channel in a day and
  16 versions; the rest are counted as `(other)` and as no version. Counts
  older than 90 days are deleted. No attribute value or body is stored: the
  records carry account identifiers and prompts.
- **A dropped name is a finding when it is material and not known.** Over
  the last 14 days, an `unmapped`, `no_session`, `untyped` or `refused` name
  is a finding when it is not listed as known and unused, at least 50
  records carry it, and they are at least 5% of what that harness sent on
  that channel. The share is of everything received, skipped records
  included. The finding joins the summary the header notice, `/api/health`
  and `amon doctor` share, and `amon drift report` explains it with its
  counts by version, the day it first appeared, and the names that arrive
  beside it on that channel with their outcomes, so a name that took the
  place of a mapped one shows next to the one that stopped.
- **The known and unused names are a list in code** with the date it was
  last checked against real input, beside the parser. A finding is closed by
  mapping the name or by listing it. The list starts from what was measured:
  the names that made up at least 1% of the dropped metric points in either
  host's server log, and the log event names one real Codex run dropped.
- **Rejected event posts are counted in the server.** The hook scripts keep
  treating a rejection as delivered: spooling a payload the server will
  reject again would fill the spool's `rejected/` directory without bound if
  a harness changed its hook payload.
- **An untyped token count keeps its storage.** Counting it apart from
  `mapped` is the measurement: storing it elsewhere changes totals, and no
  host here sends a token metric to measure that on. The change waits for a
  store that shows such a count.

Measured on one real Codex run captured to disk and on both hosts' server
logs: a third of the run's log records were mapped; one name, a startup
timing, was 40% of them and unmapped; one mapped name arrived once with no
session and was a model-list lookup, not a conversation request, so it is
listed as known. None of the run's metric points is stored, by design, and
two thirds of its metric names are histograms, which were not counted as
dropped before. Every record names the Codex version. Six names made up
about three quarters of the dropped metric points in the server logs, out of
several dozen names seen and several hundred the Codex binary can send,
which is why the rule is a share and the list is short.

Limits. A mapped name that is renamed is caught only when it carries a
material share: the events that open a session or carry a prompt are under
1% of a long session's records, and their loss raises nothing here. The run
measured is a one-shot command-line run, so names only the desktop app sends
are not on the list and may raise a finding once counted. Neither host
exports Claude Code OTEL, so its list starts empty and is unmeasured. A
known name is not resurfaced when its share grows.

Verified when a replayed OTEL batch with one unmapped event name, one
unmapped metric name, one histogram and one skipped name stores a count for
the first three under their names and counts the fourth only in the skipped
total; a rejected event post is counted under the field it failed on; a name
with a character outside the pattern is counted as `(other)`; an unmapped
name carried by enough records at a material share is a finding, and is none
when it is listed as known, when it is under the share, or when too few
records carry it; and the captured run, replayed through the build before
and the build after, stores the same events.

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
  telemetry is a judgment. Instead the report lists, for each harness, the
  versions first seen since its catalog was last reviewed, so whoever runs
  triage reads the notes for exactly that range and looks for changes to
  hooks, telemetry, token accounting, sessions and subagents. For Codex the
  source diff between those versions (D8) says more than its notes. Most
  format changes are expected to go unmentioned, and how many do has not
  been measured. Antigravity names no version, so it has no range.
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
then held steady are not; and a version first seen after its harness's
catalog was reviewed is listed as new, while one first seen before is not.

### D7. Canary session

`verify run` gains a scenario per harness that drives the real, installed
harness through a tiny scripted session of known shape (one prompt, one tool
call, one subagent) and asserts that AgentMonitor's projection of it has that
shape. It checks the paths it exercises against the installed harness version
in one run; compaction, resume, forks and Fast mode are not among them.

### D8. Upstream sources

Where a harness's format is readable ahead of time, diff it: Codex's rollout
types between release tags, and Antigravity's protobuf descriptors against
`src/import/antigravity/fieldmap.ts` on each `agy` upgrade. Feasibility is
unverified; the first step is to establish it.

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
- D1 adds tables and no schema version. A build from before D1 still opens
  the store and ignores them, so the upgrade can be reversed by running the
  older build. Reads and CLI commands treat missing tables as not collected.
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
  persists from one it does not. Codex's own thread index names the ones it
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
  are read.
- **Canary trigger and quota (D7).** Each run spends provider quota. Whether
  it runs when a version is first seen or only on request is the maintainer's
  decision.

## Order

D0, then D1, then the D5 notice for unknown kinds, then D2, then D6, then D3,
D4, D7 and D8. D6 moved ahead of D3 and D4 once the first findings showed
that explaining a finding was the cost. D2 and D3 depend on D1's per-version attribution. D7 and D8
are independent of the rest.

Done: D0, D1, D5 for unknown record kinds, D6, and D2's field, presence and typed
yields for Claude Code and Codex and its arrival signal for Claude Code. D5's scenario runs the tally from the
fixture host, so D1's schedule is covered by its own tests only. Each later
signal adds its finding to the same summary.

Left in D2: comparing Antigravity yields, which waits on a version source, and
judging Codex arrival, which waits on a reference for the sessions it keeps.
