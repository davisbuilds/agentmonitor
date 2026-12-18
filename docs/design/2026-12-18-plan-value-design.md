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
assumptions (`scripts/verify/quota-analysis.ts`) and adds three layers.

**Run.** Consecutive eligible segments of the same window of the pool's
succession (see "End of a window") are joined into a run only across a
collector handoff (source or source version changed), or reset jitter, and only
when the next reading starts within 15 minutes of the previous one. Two
collectors can report the same reset with timestamps that differ by under a
second, and a collector can report sub-second jitter on every poll, so exact
reset equality would split one window into many. A reset shift of up to 60
seconds is jitter; real cycles are hours apart. A run ends at a collection gap,
failure, unavailability, a missing bucket, an account, plan or window change,
or an invalid reading. Movement is never inferred between runs.

**Idle anchoring.** Some providers report a reset that slides forward while the
window is unused (zero used percent) and anchors when usage starts. While a
window has no usage, a reading within 15 minutes of its last one whose reset
moved forward by less than the window moves the window's reset instead of
starting another, so the cycle's movement starts from zero. A slower collector
can still report a reset the window slid through; that reading belongs to the
window, not to a new one and not as stale. A sliding reset is about now plus
the window, so such a reading may be taken a second before its own window
starts; a reading within the tolerance of its window's start counts as inside
it for the succession. Runs still join only across handoffs, so a gap or a
failure between idle readings splits the run but not the window.

**Cycle.** A cycle is one window of the pool's succession, with the runs of
that window; it takes its reset, length and ending from the window. A cycle with no reading above zero is idle
and only counted.

**Movement.** Within a cycle, a high-water mark of used percent rises between
consecutive readings of a run, and each rise is movement. A run's first reading
only sets the level, so nothing is counted across a break, and a reading below
a level an earlier run reached adds nothing. A decrease is a reset or a
correction: it is counted under decreases and never subtracted. Collectors that
cache a reading (a status line from an idle session) report stale lower values
between fresh ones, which a sum of positive steps would re-count as usage.

**Usage.** The store's usage events (`usageRowsStatement`: benchmark and
overlapping OTEL rows excluded, imported rows by source time) for the
provider's harness, inside each run's observed span and inside the window.

**Yield.** API-rate dollars × 100 / the movement this store's usage explains
(see below), per cycle, when that movement is at least 5 points: most
collectors report whole percents, so smaller movements carry up to a point of
error. Summaries give count, median and range across the cycles included,
never a single number.

**End of a window.** A window is open only while it is its pool's current
window. Each pool's succession of windows is read once, per account, before
cycles are built, from eligible readings: those that pass the blockers the
runs use and fall inside their own window (a reading of a window that has not
started is no evidence). A window ends at the first eligible reading that
starts a later window, before its reset: a reset later by more than the
tolerance (`superseded`), or that and a different plan, or a different window
length (`plan_changed`). It is dated to that reading (`ended_at`), not to its
nominal reset, which never happened. A reading with an earlier reset does not
end a window. A status line from an idle session keeps repeating the reset of
the window it last saw, so readings of a window can arrive after its
successor's first reading. Any reading that reports an ended window, or the
current window after its reset, is stale and dropped for every purpose before
runs are built, whether or not it falls inside that window: it adds no
movement, usage, observed span or plan evidence, does not make an idle window
active, cannot reopen its window, and is no evidence about any other window,
so a stale reading of an old plan cannot close the window that replaced it or
make an ended window straddle a plan change. Staleness is decided before the
in-window check; only starting a window needs a reading inside it. A reading
with an earlier reset than the current window that matches no ended window,
or a reading of a window that has not started, is not stale: it forms its own
window outside the succession, ends nothing, and its plan reaches only that
window; a reading of a not-yet-started window becomes the current window's
successor once a reading inside it arrives.

The succession is the only place window membership is decided. Runs join only
segments of the same window, and each cycle is one window, taking its reset,
length and ending from it; no later step compares resets again. A window
keeps the reset it was first seen with, within the tolerance, so resets that
drift by more than the tolerance start a new window. The one exception is an
idle window, whose reset can slide (see "Idle anchoring").

**Observed fraction.** Time covered by runs inside the window over the span
the window lasted: start to reset, to `ended_at` for a window that ended
early, or to now while open. Dividing a window that was cut short by its full
nominal length would read as poor coverage when the window was simply shorter.
Usage outside runs is excluded together with the movement it caused, so both
sides of the ratio cover the same span.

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
to the later reading (the lag absorbs reporting delay). Unexplained points are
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
- Status line readings can be stale: an idle session keeps reporting the value
  of its last response, so a status line source can alternate between stale
  values while the provider poll climbs. Movement counts only rises in the
  high-water mark, so stale lower values add nothing and current figures hold,
  but stale readings split history into many short segments and inflate
  `decreases`. The backlog entry "Stale status line readings fragment quota
  history" tracks preferring the poll's readings within a window.
