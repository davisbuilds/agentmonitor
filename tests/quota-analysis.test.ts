import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import { projectQuota, readQuotaWindows, type QuotaWindow } from '../scripts/verify/quota-analysis.js';

const hour = 3_600_000;
const reset = Date.parse('2026-12-10T00:00:00Z');
const at = reset - 9 * hour;
const window = (points: Array<[number, number]>): QuotaWindow => ({
  provider: 'codex', slot: 'secondary', plan: 'pro', reset, minutes: 10080,
  rows: points.length, points: points.map(([offset, used]) => ({ at: at + offset * hour, used })),
});

test('recent pace projects usage and exhaustion while whole-window pace uses elapsed quota time', () => {
  const samples = window([[-1, 60], [-0.5, 65], [0, 70]]);
  assert.deepEqual(projectQuota(samples, at, 'recent_hour'), {
    rate_per_hour: 10, reset_used_percent: 160, exhausts_at: new Date(at + 3 * hour).toISOString(),
  });
  const whole = projectQuota(samples, at, 'whole_window')!;
  assert.equal(whole.rate_per_hour, 70 / 159);
  assert.equal(whole.reset_used_percent, 70 + 70 / 159 * 9);
  assert.equal(whole.exhausts_at, null);
});

test('future points cannot alter a historical projection', () => {
  const before = window([[-1, 60], [0, 70]]);
  const after = window([[-1, 60], [0, 70], [1, 100]]);
  assert.deepEqual(projectQuota(after, at, 'recent_hour'), projectQuota(before, at, 'recent_hour'));
  assert.equal(projectQuota(after, at, 'recent_hour')!.reset_used_percent, 160);
});

test('insufficient span, stale observations, resets, and falling usage do not produce a rate', () => {
  assert.equal(projectQuota(window([[0, 70]]), at, 'recent_hour'), null);
  assert.equal(projectQuota(window([[-0.2, 60], [0, 70]]), at, 'recent_hour'), null);
  assert.equal(projectQuota(window([[-2, 60], [-1, 70]]), at, 'recent_hour'), null);
  assert.equal(projectQuota(window([[-1, 70], [0, 60]]), at, 'recent_hour'), null);
  assert.equal(projectQuota(window([[-1, 60], [0, 70]]), reset, 'whole_window'), null);
  assert.equal(projectQuota(window([[-1, 70], [0, 60]]), at, 'whole_window'), null);
});

test('an observed flat hour gives a conditional flat projection', () => {
  assert.deepEqual(projectQuota(window([[-1, 70], [0, 70]]), at, 'recent_hour'), {
    rate_per_hour: 0, reset_used_percent: 70, exhausts_at: null,
  });
});

test('window reader separates plans, resets and slots and preserves held endpoints without inventing observations', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`CREATE TABLE provider_quota_samples (
      id INTEGER PRIMARY KEY, provider TEXT, sampled_at TEXT, observed_until TEXT, plan_type TEXT,
      primary_used_percent REAL, primary_window_minutes INTEGER, primary_resets_at TEXT,
      secondary_used_percent REAL, secondary_window_minutes INTEGER, secondary_resets_at TEXT
    )`);
    const insert = db.prepare('INSERT INTO provider_quota_samples VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    insert.run(1, 'codex', new Date(at - hour).toISOString(), new Date(at + hour).toISOString(), 'pro', 10, 300, new Date(at + 2 * hour).toISOString(), 70, 10080, new Date(reset).toISOString());
    insert.run(2, 'codex', new Date(at + 2 * hour).toISOString(), new Date(at + 2 * hour).toISOString(), 'other', null, null, null, 5, 10080, new Date(reset).toISOString());
    const windows = readQuotaWindows(db);
    assert.equal(windows.length, 3);
    const weekly = windows.find(w => w.slot === 'secondary' && w.plan === 'pro')!;
    assert.deepEqual(weekly.points, [{ at: at - hour, used: 70 }, { at: at + hour, used: 70 }]);
    assert.equal(projectQuota(weekly, at, 'recent_hour'), null, 'the future held endpoint must not establish freshness at the cutoff');
  } finally { db.close(); }
});

test('paired backtests score only observed outcomes and account for every excluded reset key', async () => {
  const { analyzeQuotaWindows } = await import('../scripts/verify/quota-analysis.js');
  const good = window([[-1, 60], [0, 70], [8.9, 80]]);
  const missing = window([[-1, 60], [0, 70]]);
  const corrected = window([[-1, 60], [0, 70], [8.9, 50]]);
  const results = analyzeQuotaWindows([good, missing, corrected], reset + hour)[0];
  const nine = results.backtests.find(b => b.horizon_hours === 9)!;
  assert.equal(nine.paired_windows, 1);
  assert.equal(nine.mean_absolute_error_points.recent_hour, 20);
  assert.equal(nine.excluded.missing_near_reset_observation, 1);
  assert.equal(nine.excluded.nonmonotonic_window, 1);
  assert.equal(nine.eligible_reset_keys, nine.paired_windows + Object.values(nine.excluded).reduce((a, b) => a + b, 0));
  assert.equal(nine.pairs[0].recent_hour.reset_used_percent, 160, 'the later outcome cannot affect the prediction');
});
