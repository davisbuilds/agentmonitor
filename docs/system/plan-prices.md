# Plan Prices

A subscription's price cannot be observed, and some providers' quota history
records no plan. An optional local JSON file declares both: which plan each
provider was on over which dates, and what it cost per month. It is read by
Analytics → Usage → Plan value, `GET /api/v2/usage/plan-value` and
`amon usage plan-value` on every request, so an edit needs no restart, and by
`pnpm --silent verify probe plan-yield` (OPERATIONS.md → Probing the installed
service).

[`src/usage/plan-prices.ts`](../../src/usage/plan-prices.ts) owns parsing and
validation. This document owns the file's shape and meaning.

Default path, relative to the install directory for the login service:

```text
./config/plan-prices.json
```

Override it with `AGENTMONITOR_PLAN_PRICES_PATH=/path/to/plan-prices.json`.
`config/plan-prices.json` is gitignored; start from
[`config/plan-prices.example.json`](../../config/plan-prices.example.json) and
never commit a real file.

## Shape

```json
{
  "plans": [
    { "provider": "claude", "plan": "Example Pro", "monthly_usd": 20, "effective_from": "2026-01-01", "effective_to": "2026-06-01" },
    { "provider": "claude", "plan": "Example Max", "monthly_usd": 100, "effective_from": "2026-06-01" }
  ]
}
```

Each entry is one subscription period:

- `provider`: `claude`, `codex` or `antigravity`.
- `plan`: the plan's name. When the history records a plan, use the provider's
  own name for it (compared ignoring case and repeated spaces).
- `monthly_usd`: the price per month, zero or more.
- `effective_from`: when the plan started, as `YYYY-MM-DD` (midnight UTC) or an
  ISO 8601 time with a zone.
- `effective_to`: optional and exclusive. Omit it for the current plan.

A provider has one plan at a time: overlapping periods for the same provider
are an error.

## Meaning

- **Observed wins.** A `plan_type` recorded in the quota history is the plan. A
  declared period only fills cycles whose readings record none. When both exist
  and differ, the observed plan is used, the cycle gets no price, and the
  conflict is reported rather than resolved.
- **Plan changes.** A quota window is judged over its nominal window when it
  ran to its reset or is still open, and over the span its readings cover when
  it ended early (a plan change or a new window replaced it before its reset).
  A window whose readings all record one plan, taken while that plan's declared
  period was in effect, takes that plan's price even if its nominal reset falls
  after a declared change; a conflict is reported only when the declared plan
  for the time the readings were taken differs from the recorded one. A window
  whose judged span overlaps two declared plans, or that a declared period
  covers only in part, is reported on its own and left out of per-plan
  summaries.
- **Weekly comparison.** A weekly figure is compared with a monthly price at
  monthly × 12 / 52 (52 weeks in 12 months). Only 7-day windows are priced.
- **Errors.** An absent file means no prices. A file that is not valid JSON or
  has an invalid entry is reported with every error found and contributes no
  periods; it is never thrown.
