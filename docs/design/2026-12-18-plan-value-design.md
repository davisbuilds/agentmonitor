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

**Run.** Consecutive eligible segments are joined into a run only across a
collector handoff (source or source version changed), or reset jitter, and only
when the next reading starts within 15 minutes of the previous one. Two
collectors can report the same reset with timestamps that differ by under a
second, and a collector can report sub-second jitter on every poll, so exact
reset equality would split one window into many. A reset shift of up to 60
seconds is jitter; real cycles are hours apart. A run ends at a collection gap,
failure, unavailability, a missing bucket, an account, plan or window change,
or an invalid reading. Movement is never inferred between runs.

**Idle anchoring.** Some providers report a reset that slides forward while the
window is unused (zero used percent) and anchors when usage starts. A run whose
readings are all zero links to the next segment when the reset moved forward by
less than the window, so the cycle's movement starts from zero.

**Cycle.** Runs of one pool, account and window length whose resets agree
within the tolerance form a cycle. A cycle with no reading above zero is idle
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

**Yield.** API-rate dollars × 100 / movement, per cycle, when movement is at
least 5 points: most collectors report whole percents, so smaller movements
carry up to a point of error. Summaries give count, median and range across
cycles, never a single number.

**Observed fraction.** Time covered by runs inside the window over the window
length. Usage outside runs is excluded together with the movement it caused,
so both sides of the ratio cover the same span.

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

The probe reports two yields. The all-movement yield divides local dollars by
all movement, and is a lower estimate of local yield whenever another source
used the account. The explained yield divides by movement in explained steps
only; it is closer to the local yield and still a lower estimate when others
used the account during steps with local usage. When the two diverge, the
account is shared and neither is the plan's yield. Measuring the other
machines' usage over the same days, through their own AgentMonitor read API,
tells whether they account for the gap.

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

As built, step 1 shows the unexplained share beside every figure, and the
product treats each provider as one account unless two identities are
observed in the history it reads: readings with no account join the one
observed, and a provider with two is left out with the reason shown. The read
is bounded to the requested days plus an eight-day lead on each side.
