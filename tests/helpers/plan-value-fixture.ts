import type Database from 'better-sqlite3';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const iso = (at: number) => new Date(at).toISOString();
const at = (day: number, hour: number, minute = 0) => Date.UTC(2026, 5, day, hour, minute);

interface Reading { at: number; used: number }
interface Cycle { reset: number; readings: Reading[] }

export const PLAN_VALUE_FIXTURE_PRICES = {
  plans: [
    { provider: 'claude', plan: 'Fixture Pro', monthly_usd: 26, effective_from: '2026-05-01', effective_to: '2026-06-10' },
    { provider: 'claude', plan: 'Fixture Max', monthly_usd: 104, effective_from: '2026-06-10' },
    { provider: 'antigravity', plan: 'fixture-plan', monthly_usd: 52, effective_from: '2026-05-01', effective_to: '2026-06-12' },
    { provider: 'antigravity', plan: 'Fixture Ultra', monthly_usd: 104, effective_from: '2026-06-12' },
  ],
};

function insertPool(db: Database.Database, pool: {
  provider: string; bucket_id: string; window_minutes: number; account_key: string | null; plan_type: string | null; cycles: Cycle[];
}) {
  const insert = db.prepare(`INSERT INTO provider_quota_bucket_history
    (provider, bucket_id, source, source_version, account_key, plan_type, used_percent, resets_at, reset_raw, window_minutes,
     disabled, sampled_at, observed_until, start_reason, end_reason)
    VALUES (?, ?, 'fixture-collector', '1', ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`);
  pool.cycles.forEach((cycle, cycleIndex) => {
    cycle.readings.forEach((reading, index) => {
      const lastOfCycle = index === cycle.readings.length - 1;
      const lastOfPool = lastOfCycle && cycleIndex === pool.cycles.length - 1;
      const start = index > 0 ? 'changed' : cycleIndex === 0 ? 'initial' : 'gap';
      const end = lastOfPool ? null : lastOfCycle ? 'gap' : 'changed';
      insert.run(pool.provider, pool.bucket_id, pool.account_key, pool.plan_type, reading.used, iso(cycle.reset),
        JSON.stringify(iso(cycle.reset)), pool.window_minutes, iso(reading.at), iso(reading.at), start, end);
    });
  });
}

/**
 * Seed synthetic quota history and usage for plan value. Claude's weekly pool
 * has four June cycles (one under Fixture Pro, one straddling the declared
 * change to Fixture Max, two under Fixture Max) and records no account, so it
 * rests on the single-account assumption. Its five-hour pool has one June cycle
 * with local usage, one moved with none (used elsewhere) and one cycle open at
 * `now`. Codex reports two accounts and is blocked. Antigravity reports one
 * account on some readings and none on others; its five-hour pool has a third
 * June cycle whose usage is half unpriced (no stored cost), and its weekly pool
 * a window that a new window replaced two days before `now`, beside the open
 * one, with a stale reading of the replaced window after that. Claude's last
 * weekly window also holds a token event whose cost was reported as zero, which
 * is priced. Its 3p-weekly
 * pool records fixture-plan until the declared change to Fixture Ultra on
 * June 12, mid-window, then a new window under Fixture Ultra.
 */
export function seedPlanValueFixture(db: Database.Database, now: number): void {
  insertPool(db, {
    provider: 'claude', bucket_id: 'secondary', window_minutes: 10080, account_key: null, plan_type: null,
    cycles: [
      { reset: at(8, 0), readings: [{ at: at(1, 1), used: 0 }, { at: at(1, 2), used: 10 }, { at: at(1, 3), used: 30 }, { at: at(1, 4), used: 40 }] },
      { reset: at(15, 0), readings: [{ at: at(8, 1), used: 0 }, { at: at(8, 2), used: 20 }] },
      { reset: at(22, 0), readings: [{ at: at(15, 1), used: 0 }, { at: at(15, 2), used: 25 }, { at: at(15, 3), used: 50 }] },
      { reset: at(29, 0), readings: [{ at: at(22, 1), used: 0 }, { at: at(22, 2), used: 20 }] },
    ],
  });
  insertPool(db, {
    provider: 'claude', bucket_id: 'primary', window_minutes: 300, account_key: null, plan_type: null,
    cycles: [
      { reset: at(15, 5), readings: [{ at: at(15, 1), used: 0 }, { at: at(15, 2), used: 30 }, { at: at(15, 3), used: 60 }] },
      { reset: at(16, 5), readings: [{ at: at(16, 1), used: 0 }, { at: at(16, 2), used: 40 }] },
      { reset: now + 3 * HOUR, readings: [{ at: now - 90 * 60_000, used: 0 }, { at: now - 30 * 60_000, used: 15 }] },
    ],
  });
  for (const [account, day] of [['fixture-account-a', 2], ['fixture-account-b', 9]] as const) {
    insertPool(db, {
      provider: 'codex', bucket_id: 'primary', window_minutes: 300, account_key: account, plan_type: 'fixture-plan',
      cycles: [{ reset: at(day, 5), readings: [{ at: at(day, 1), used: 0 }, { at: at(day, 2), used: 40 }] }],
    });
  }
  for (const [account, day] of [['fixture-account-c', 3], [null, 4], ['fixture-account-c', 5]] as const) {
    insertPool(db, {
      provider: 'antigravity', bucket_id: 'gemini-5h', window_minutes: 300, account_key: account, plan_type: 'fixture-plan',
      cycles: [{ reset: at(day, 5), readings: [{ at: at(day, 1), used: 0 }, { at: at(day, 2), used: 20 }] }],
    });
  }
  const replacedAt = now - 2 * DAY;
  insertPool(db, {
    provider: 'antigravity', bucket_id: 'gemini-weekly', window_minutes: 10080, account_key: 'fixture-account-c', plan_type: 'Fixture Ultra',
    cycles: [
      { reset: now + 3 * DAY, readings: [{ at: replacedAt - 3 * HOUR, used: 0 }, { at: replacedAt - 2 * HOUR, used: 10 }] },
      { reset: replacedAt + 7 * DAY, readings: [{ at: replacedAt, used: 0 }, { at: replacedAt + HOUR, used: 8 }] },
      { reset: now + 3 * DAY, readings: [{ at: replacedAt + 2 * HOUR, used: 10 }, { at: replacedAt + 3 * HOUR, used: 30 }] },
    ],
  });
  for (const [plan, reset, readings] of [
    ['fixture-plan', at(15, 0), [{ at: at(11, 21), used: 0 }, { at: at(11, 22), used: 10 }, { at: at(11, 23), used: 20 }]],
    ['Fixture Ultra', at(19, 0), [{ at: at(12, 1), used: 0 }, { at: at(12, 2), used: 10 }]],
  ] as const) {
    insertPool(db, {
      provider: 'antigravity', bucket_id: '3p-weekly', window_minutes: 10080, account_key: 'fixture-account-c', plan_type: plan,
      cycles: [{ reset, readings: [...readings] }],
    });
  }
  const usage = db.prepare(`INSERT INTO events (session_id, agent_type, event_type, model, project, tokens_in, tokens_out, cost_usd, client_timestamp, source)
    VALUES (?, ?, 'llm_response', ?, 'fixture-project', 1000, 100, ?, ?, 'import')`);
  for (const [when, cost, model] of [
    [at(1, 1, 30), 4, 'claude-opus-4-1'], [at(1, 2, 30), 6, 'claude-sonnet-4-5'],
    [at(8, 1, 30), 8, 'claude-opus-4-1'],
    [at(15, 1, 30), 30, 'claude-opus-4-1'], [at(15, 2, 30), 45, 'claude-opus-4-1'],
    [at(22, 1, 30), 20, 'claude-sonnet-4-5'],
    [now - 60 * 60_000, 9, 'claude-opus-4-1'],
  ] as const) usage.run('fixture-claude', 'claude_code', model, cost, iso(when));
  usage.run('fixture-codex', 'codex', 'gpt-5.4', 12, iso(at(2, 1, 30)));
  for (const day of [3, 4]) usage.run('fixture-antigravity', 'antigravity', 'gemini-3-pro', 5, iso(at(day, 1, 30)));
  usage.run('fixture-antigravity', 'antigravity', 'gemini-3-pro', 1, iso(at(5, 1, 30)));
  usage.run('fixture-antigravity', 'antigravity', 'gemini-fixture-unpriced', null, iso(at(5, 1, 40)));
  db.prepare(`INSERT INTO events (session_id, agent_type, event_type, model, project, tokens_in, tokens_out, cost_usd, cost_source, client_timestamp, source)
    VALUES ('fixture-claude', 'claude_code', 'llm_response', 'claude-sonnet-4-5', 'fixture-project', 5000, 500, 0, 'reported', ?, 'import')`)
    .run(iso(at(22, 1, 40)));
  for (const when of [replacedAt - 2.5 * HOUR, replacedAt + 0.5 * HOUR]) usage.run('fixture-antigravity', 'antigravity', 'gemini-3-pro', 4, iso(when));
  for (const when of [at(11, 21, 30), at(11, 22, 30), at(12, 1, 30)]) usage.run('fixture-antigravity', 'antigravity', 'claude-sonnet-4-5', 6, iso(when));
}
