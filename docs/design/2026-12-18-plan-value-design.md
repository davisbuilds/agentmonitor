---
date: 2026-12-18
topic: plan-value
stage: design
status: active
---

# Plan value: what a subscription window yields

Status: design settled and probed with `pnpm --silent verify probe plan-yield`.
Step 1 of the product surface below is built (Analytics → Usage → Plan value,
`GET /api/v2/usage/plan-value`, `amon usage plan-value`). Step 2, quota per
merged pull request, is not; the backlog entry "Harness, model and plan cost
comparison" tracks it.

## Question

Per harness (Claude Code, Codex, Antigravity) and plan: how many tokens and how
many API-rate dollars does a 5-hour or weekly quota window yield, and does that
change over time? Quota history (`provider_quota_bucket_history`) records the
provider's own used percent and reset per pool. Usage events record model,
tokens and API-rate cost (`cost_usd`). Nothing joined the two.

## Survey of existing tools

Surveyed 2026-12-18 from each project's public README and source.

| Tool | Measures | 5-hour and weekly windows | Plan limits | Pricing | License |
| --- | --- | --- | --- | --- | --- |
| [ccusage](https://github.com/ryoppippi/ccusage) | Tokens and cost from local agent logs (Claude Code, Codex and others), by day, week, month, session and 5-hour block | Infers blocks from local activity: a block starts at the first entry's UTC hour, floored, and ends 5 hours later; a new block starts when 5 hours pass since the block start or the last entry. No weekly window | None detected; `--token-limit` is user-supplied, or `max` takes the largest past block | LiteLLM's pricing data, pinned at build time; offline cache | MIT |
| [Claude Code Usage Monitor](https://github.com/Maciek-roboblog/Claude-Code-Usage-Monitor) | Tokens, cost and messages from local Claude Code logs; newer versions also capture the status line's official `rate_limits` and label each number's provenance | Session blocks of 5 hours from the first message, from local logs; weekly percentages only from the status line | Fixed per-plan presets, or "custom": the 90th percentile of token totals of past completed blocks, preferring blocks near a known limit, over the last 8 days | "Current Anthropic pricing" in source; source not named | MIT |
| [par-cc-usage](https://pypi.org/project/par-cc-usage/) | Claude Code tokens, burn rate and projected block totals from local logs | Unified 5-hour blocks from local activity | No plan table: limits auto-raise when exceeded, with an optional 90th-percentile display | Costs from logs, else LiteLLM | MIT |
| [CodexBar](https://github.com/steipete/CodexBar) | Provider-reported session, weekly and monthly windows for many providers, plus local cost scans for Codex and Claude | Provider-reported windows and resets | Reads limits from provider APIs rather than estimating them | Local cost scanning credited to ccusage | MIT |

What they show:

- Tools that infer windows from local logs reconstruct the 5-hour block from
  one machine's activity. That cannot see other machines, cloud tasks or chat
  apps, cannot see weekly windows, and guesses the limit from token totals.
  AgentMonitor already records the provider's own used percent and reset, which
  is the authority these heuristics approximate.
- Percentile limit estimation treats tokens as the quota's unit. Quota is not
  denominated in tokens or API dollars: model mix and cache reads move the
  ratio, so a token "limit" drifts with how the plan is used.
- None joins provider-reported quota movement with the usage that consumed it.

Decision: port nothing. The window heuristics are inferior to the recorded
provider windows, the limit estimators measure a different thing, and
AgentMonitor keeps its own pricing tables (`src/pricing/`). The useful idea,
labelling each number with where it came from and how sure it is, is adopted in
the probe's definitions and limits rather than as code.

## The join

The probe reuses quota-forecast's per-pool segmentation, blockers and account
assumptions (`scripts/verify/quota-analysis.ts`) and adds three layers: each
reading is classified once, fresh readings are chained into runs, and the runs
of one window form a cycle.

**Readings.** Each reading of a pool is classified once, in insertion order and
per account, before runs are built, and nothing later decides window
membership again. A reading is one of:

- *blocked*: its segment fails a blocker the forecast uses (counted under
  `excluded_segments`);
- *stale*: it reports a window that already ended, the current window when it
  was taken at or after that window's end, or a reset of the same length
  earlier than the current window's
  first reset by more than the tolerance (counted under
  `stale_readings`). A status line from an idle session keeps repeating the
  reset of the window it last saw, so readings of a window can arrive after
  its successor's first reading. Staleness is decided before the in-window
  check, and a reading of a window that already ended is stale before any
  idle slide is considered, so no window ever takes an ended window's
  identity;
- *outside its window*: no observation falls in its window's span (counted
  under `outside_window_readings`). A reading of a window that has not started
  is no evidence;
- *fresh*: assigned to exactly one window. That is the current window when its
  reset agrees with that window's within the tolerance, or when that window is
  idle and the reading is an idle slide (see "Idle anchoring"); otherwise a new
  window, which becomes current and ends the previous one.

**Window span.** One rule, shared by the classifier, run building, movement
and the usage join, says which instants belong to a window: from 60 seconds
(the tolerance) before its start, reset minus its length, up to its end,
`ended_at` for a window that ended early and its reset otherwise. A reading's
own observations count only inside the span of the reset it reports, and a
run's observations and usage only inside its window's span, so a reading
that reports the reset a little later than the window's cannot add movement
after the window's end, where the usage join already stopped. A reading the
writer held past the window's end (a repeat that extended its last
observation) is cut at the end instead of dropped: the window was observed
up to its end, and the usage before it is joined.

A stale or outside reading adds no movement, usage, observed span or plan
evidence, does not make an idle window active, starts or ends no window, and
links nothing. It is transparent to runs, with one exception: the collection
boundaries its segment carried (a failure, a gap, unavailability) still break
the run across it, so dropping a reading never joins what the history kept
apart.

**End of a window.** A window ends at the first fresh reading that starts
another window. If that reading arrives before the window's reset, the window
ended early and is dated to that reading (`ended_at`), not to its nominal
reset, which never happened: `superseded`, or `plan_changed` when the reading
also records a different plan or window length. Otherwise the window `reset`.
Only the last current window of an account can be open.

**Idle anchoring.** Some providers report a reset that slides forward while the
window is unused (zero used percent) and anchors when usage starts. While the
current window has no usage, a reading taken before its reset that reports a
later reset moves the window's reset instead of starting another, so the
cycle's movement starts from zero: always when the later reset is within the
tolerance, and beyond it when the reading is within 15 minutes of the window's
last one, the reset moved forward by less than the window and the plan does not
differ. A slower collector can still report a reset the window slid through:
any reset from the window's first reset to its latest, within the tolerance,
belongs to the window, and is neither stale nor another window. A sliding
reset is about now plus the window, often rounded up to the minute, so such a
reading may be taken up to a minute before its own window starts; the window
span's tolerance keeps it, its movement and the usage after it in the run.

**Run.** Fresh readings of the same window are joined into a run when nothing
between them broke the run, they agree on account, plan, window length and
disabled state, and either they are consecutive rows of one history segment
(the writer saw no context change or boundary between them) or the later one
starts within 15 minutes of the previous one's last observation. Dropped
readings in between never stretch that limit: two fresh readings separated by
stale readings are not consecutive rows, so more than 15 minutes apart they
start a new run, and the movement and usage between them are not counted. So a run crosses collector handoffs (source or
source version changed) and reset jitter: two collectors can report the same
reset with timestamps that differ by under a second, and a collector can report
sub-second jitter on every poll. A reset shift of up to 60 seconds is jitter;
real cycles are hours apart. A collection gap, failure, unavailability, missing
bucket or invalid reading on any reading in between, fresh or not, ends the
run, as does an account, plan or window change. Movement is never inferred
between runs.

**Cycle.** A cycle is one window with the runs of that window; it takes its
reset (the reset the window was first seen with, or the latest an idle window
moved to), length and ending from the window. A cycle with no reading above zero is idle and only counted.

**Movement.** Within a cycle, a high-water mark of used percent rises between
consecutive readings of a run, and each rise is movement. A run's first reading
only sets the level, so nothing is counted across a break, and a reading below
a level an earlier run reached adds nothing. A decrease is a reset or a
correction: it is counted under decreases and never subtracted. Collectors that
cache a reading (a status line from an idle session) report stale lower values
between fresh ones, which a sum of positive steps would re-count as usage.

**Usage.** The store's usage events (`usageRowsStatement`: benchmark and
overlapping OTEL rows excluded, imported rows by source time) for the
provider's harness, inside each run's observed span and inside the window
span.

**Yield.** API-rate dollars × 100 / the movement this store's usage explains
(see below), per cycle, when that movement is at least 5 points: most
collectors report whole percents, so smaller movements carry up to a point of
error. Summaries give count, median and range across the cycles included,
never a single number.

**Observed fraction.** Time covered by runs inside the window over the span
the window lasted: start to reset, to `ended_at` for a window that ended
early, or to now while open. Dividing a window that was cut short by its full
nominal length would read as poor coverage when the window was simply shorter.
Usage outside runs is excluded together with the movement it caused, so both
sides of the ratio cover the same span.

## Invariants

`tests/plan-yield-invariants.test.ts` generates seeded timelines of raw
observations and usage events: a poll and a status-line collector, idle
sliding and anchoring on minute-rounded resets, natural rollover, early
replacement, plan changes, window-length changes (including a change and
back, with the new idle window reporting a reset below the original's), poll
failures and collection gaps, mixed with stale repeats of ended windows
(including long stale stretches and repeats of the original window after a
length change), repeats the writer holds past a window's end, status readings
that lag a reset and report it a little later, readings of windows that have
not started, readings of earlier resets, and usage that moves no quota just
before a window anchored from elsewhere. It writes them through
the product's quota writer (`upsertProviderQuotaSnapshot` and
`recordQuotaObservation`) into a temporary store, so the analysis reads the
rows and boundary reasons the product would have written. An oracle computes
each window's expected figures from the generator's own ground truth (its
windows, which observations are fresh, its failures and gaps), never from the
history rows, and the analysis must match it for every window: whether it has
a cycle and its reset, movement, unexplained movement, usage events and
dollars, ending kind and time, and which window is open. Windows and cycles
are matched one to one: a reset with two cycles fails as surely as a window
with none. The test runs 150 seeds in about five seconds.

The oracle encodes these invariants:

1. Every eligible reading belongs to exactly one window or is stale (or is
   outside its window); a segment never spans two windows, because membership
   is assigned per reading by one rule everywhere.
2. At most one window is open, and it is the account's current one.
3. No two cycles share provider, pool, account, length and reset within the
   tolerance; each cycle's reset is its true window's.
4. Movement and usage are never counted across a boundary of the unfiltered
   history: a failure, more than 15 minutes between fresh observations, or
   unavailability; and never outside the window span.
5. The result does not depend on stale or outside readings, except through
   the boundaries they carried: the oracle never looks at them.

## Conditions the join needs

- **Window.** A reset and a window length on every reading; readings outside
  `[reset − window, reset)` are dropped. Pools with no reset (count-only) and
  disabled pools are excluded and counted by reason.
- **Identity.** Quota is per account. A known account key separates cycles; an
  unknown one blocks the pool unless `--assume-single-account` names the
  provider and no other identity was observed, as in quota-forecast. Account
  keys are never emitted.
- **Pool.** Each bucket is analyzed separately, and usage joins only the pool
  that meters its model. Antigravity meters Gemini models in its `gemini-*`
  pools and Claude and GPT models in its `3p-*` pools; an Antigravity pool the
  probe does not recognize gets no usage and no yield. Models sharing a pool share
  one movement, so the probe reports each cycle's model mix and does not
  estimate per-model yield: the mix changes the ratio, and with one movement
  per cycle there is no observation that separates models.
- **Plan.** An observed `plan_type` wins. Where it is missing, a declared
  period from the [plan price file](../system/plan-prices.md) supplies the
  plan. A cycle with two plans, observed or declared, or only partly covered by
  a declaration, is listed but left out of summaries. A conflict between an
  observed and a declared plan is reported, and the cycle gets no price.
  Declared periods are matched against the nominal window of a window that
  reset or is open, and against the span its readings cover for one that ended
  early. A plan change ends the old plan's window early, but its nominal reset
  falls after the change: matched against the nominal window, a window whose
  readings all record the old plan would conflict with the new plan's
  declaration, or straddle it, and lose its price.
- **Price.** Declared only. A 7-day window's yield is compared with the
  weekly price, monthly × 12 / 52.

The plan stored with Claude Code's sign-in is a snapshot taken when the
sign-in was written: after an upgrade, one machine's sign-in can still name the
old plan while another names the new one. The Claude collector therefore
records the plan Anthropic's profile endpoint reports for the sign-in, carries
the last recorded plan for up to 24 hours when that check fails, and falls
back to the stored plan only after that. Claude history recorded before the
profile check can carry a stale plan; a declared period over such a cycle
shows up as a conflict.

## Movement no local usage explains

Quota is account-wide and the store is one machine's. Other machines with their
own stores, cloud tasks and chat apps move the same quota. Each rise in the
high-water mark is a step between two readings. A step is unexplained when the
store holds no usage for the harness from 5 minutes before the earlier reading
to the later reading (the lag absorbs reporting delay), inside the window span:
usage the join leaves out explains nothing, so usage before an idle window's
anchored start cannot make a rise explained with no dollars joined to it, which
would put a zero yield in the median. Unexplained points are
a lower bound on movement from elsewhere: a step that had any local usage counts
as explained even if another source also contributed.

Two yields are reported. The headline yield divides local dollars by
explained movement; it is a lower estimate when others used the account during
steps with local usage. The floor divides by all movement and is lower still
whenever another source used the account. Measuring the other machines' usage
over the same days, through their own AgentMonitor read API, tells whether
they account for the gap.

The first version led with the floor and took its median over every window
with movement. On a real store that dragged a plan's median toward zero: an
account used from several machines has windows this store barely touched, and
each such window contributed a yield near $0 to the median. Those windows say
nothing about what the plan yields; they say the account was used elsewhere.

**Used elsewhere.** A window with at least the minimum movement of which more
than half is unexplained is used elsewhere: it has no headline yield and is
counted apart, never as a low-yield window. The rule is one half because
"explained" is generous: a step counts as explained when any local usage fell
in it, so once unexplained movement is the majority, other sources were
active through the window and likely contributed to the explained steps too,
and the explained yield can fall arbitrarily low (a few cents of local usage
"explaining" ten points). Below one half the explained steps are mostly local.
On a real multi-machine store most used-elsewhere windows were wholly or
almost wholly unexplained, with little or no local spend. Windows a quarter to
a half unexplained mostly fell inside the range of fully explained windows of
the same plan, one well below it, and moving the threshold to one quarter
barely changed any median. One half is kept as the plain reading of "mostly";
the range beside each median shows a partly explained outlier.

A pool whose models are unknown (`pool_models_unknown`) has no attributable
usage, so its movement is not unexplained but unattributable:
`unexplained_points` and `unexplained_share` are null and it is never used
elsewhere.

Being used elsewhere and having unpriced usage are properties of a window,
counted in `used_elsewhere_cycles` and `unpriced_cycles` whatever its
`excluded_reason`; a window that straddles a plan change and was used
elsewhere is excluded for the plan change and still counted as used
elsewhere. `excluded` counts each left-out window once, by its first reason.

**Partly explained windows.** A window at most half unexplained supports a
yield when its explained movement alone meets the 5-point minimum, the same
reading-error bound as for all movement. Otherwise it is left out as
`movement_below_minimum`.

**Unpriced usage.** An event with tokens and no stored cost counts as $0 but
still explains movement, so it lowers the yield silently. "Unpriced" means the
cost is missing (`cost_usd` is null), never that it is zero. `cost_source` is
`reported`, `estimated` or null: a reported or estimated cost of $0 is a price
(Claude's OTEL token metric stores `reported` $0 because its dollars arrive on
a separate cost metric, and a model priced at zero estimates $0), and a null
`cost_source` beside a stored cost is a legacy row whose cost is still a
price. Both read paths select `cost_usd IS NULL` beside the coalesced cost;
the column is in the usage covering index, while `cost_source` is not. A
window is flagged
`unpriced_usage`, its yield shown but left out of the summary, when unpriced
events carry at least 5% of its tokens or make up at least a quarter of its
token-bearing calls. The token share bounds the dollar shortfall when unpriced
models cost about as much per token as priced ones, and 5% keeps it within the
error already accepted from whole-percent readings (one point in a typical
window of 20 or more points). The call share guards that assumption: when a
quarter of the calls have no price, the priced calls no longer represent what
the window used, and a low token share proves little. A lower call threshold
was tried and rejected: on a real store a frequent unpriced helper model (a
review pass with small calls) reached 5% of calls at about 1% of tokens in
otherwise ordinary windows, and flagging those removed sound windows from the
median.

## Proposed product surface

1. **Plan value in Analytics → Usage.** A section per provider, pool and plan:
   median and range of API-rate dollars per window, observed fraction,
   unexplained share, model mix, and with a configured price the multiple of
   the plan price per 7-day window. Served by a v2 endpoint
   (`GET /api/v2/usage/plan-value`) and an `amon usage plan-value` command
   over the same read. The probe's analysis moves into `src/` for it, with the
   probe kept as the verification path over the installed store.
2. **Quota per merged pull request.** In the Git sub-view, beside cost per pull
   request: the quota points spent per merged pull request, allocated the way
   cost per outcome allocates dollars, per plan. It needs the movement per run
   from step 1 and inherits its unexplained-movement caveat.

Before either ships: the Claude collector records no plan, so Claude cycles
need declared periods until it does, and multi-machine accounts need either
per-machine stores combined or the unexplained share shown beside every figure.

As built, step 1 leads with the headline yield and its price multiple, then
the windows used elsewhere with the unexplained share of all movement, then the
floor. The product treats each provider as one account unless two identities
are observed in the history it reads: readings with no account join the one
observed, and a provider with two is left out with the reason shown. The read
is bounded to the requested days plus an eight-day lead on each side.

## Limits

- One store sees one machine. Windows used elsewhere are counted, not
  attributed; the headline yield is a lower estimate whenever another source
  used the account during steps with local usage.
- A window that ended early is dated to the first reading of its successor, so
  a collection gap before that reading lengthens it and lowers its observed
  fraction rather than hiding the gap.
- Order decides which of two disagreeing resets is real. A reset earlier than
  the current window's is dropped as stale; a reset later by more than the
  tolerance is read as a successor and ends the current window. A collector
  that reports a wrong later reset would therefore end a window early. A
  window's identity is its range of resets, so a new window of the same length
  whose reset falls within the tolerance of an ended window's range reads as
  a stale repeat of it; that needs the two to anchor within about a minute of
  each other.
- Status line readings can be stale: an idle session keeps reporting the value
  of its last response, so a status line source can alternate between stale
  values while the provider poll climbs. Movement counts only rises in the
  high-water mark, so stale lower values add nothing and current figures hold,
  but stale readings split history into many short segments and inflate
  `decreases`. The backlog entry "Stale status line readings fragment quota
  history" tracks preferring the poll's readings within a window.
