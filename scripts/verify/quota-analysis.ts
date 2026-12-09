import type Database from 'better-sqlite3';

export interface QuotaPoint { at: number; used: number }
export interface QuotaWindow {
  provider: string; slot: 'primary' | 'secondary'; plan: string | null;
  reset: number; minutes: number; points: QuotaPoint[]; rows: number;
}
export interface Projection {
  rate_per_hour: number; reset_used_percent: number; exhausts_at: string | null;
}
const hour = 3_600_000;
const freshness = hour / 4;
const iso = (time: number) => new Date(time).toISOString();
const decreases = (window: QuotaWindow) => window.points.some((point, i) => i > 0 && point.used < window.points[i - 1].used);

export function projectQuota(window: QuotaWindow, at: number, method: 'recent_hour' | 'whole_window'): Projection | null {
  const start = window.reset - window.minutes * 60_000;
  const known = window.points.filter(point => point.at <= at && point.at >= start);
  const last = known.at(-1);
  if (!last || at >= window.reset || at - last.at > freshness || last.at <= start) return null;
  if (known.some((point, index) => index > 0 && point.used < known[index - 1].used)) return null;
  let rate: number;
  if (method === 'whole_window') rate = last.used / ((last.at - start) / hour);
  else {
    const recent = known.filter(point => point.at >= last.at - hour);
    const first = recent[0];
    if (recent.length < 2 || last.at - first.at < hour * 0.75) return null;
    rate = (last.used - first.used) / ((last.at - first.at) / hour);
  }
  const projected = last.used + rate * ((window.reset - last.at) / hour);
  const exhaustion = last.used >= 100 ? last.at : rate > 0 ? last.at + (100 - last.used) / rate * hour : Infinity;
  return {
    rate_per_hour: rate, reset_used_percent: projected,
    exhausts_at: exhaustion < window.reset ? iso(exhaustion) : null,
  };
}

type Sample = {
  provider: string; sampled_at: string; observed_until: string; plan_type: string | null;
} & Record<`${'primary' | 'secondary'}_${'used_percent' | 'window_minutes'}`, number | null>
  & Record<`${'primary' | 'secondary'}_resets_at`, string | null>;

function readQuotaRows(db: Database.Database): Sample[] {
  return db.prepare(`SELECT provider, sampled_at, observed_until, plan_type,
    primary_used_percent, primary_window_minutes, primary_resets_at,
    secondary_used_percent, secondary_window_minutes, secondary_resets_at
    FROM provider_quota_samples ORDER BY sampled_at, id`).all() as Sample[];
}

export function readQuotaWindows(db: Database.Database): QuotaWindow[] {
  return groupQuotaWindows(readQuotaRows(db));
}

function groupQuotaWindows(rows: Sample[]): QuotaWindow[] {
  const windows = new Map<string, QuotaWindow>();
  for (const row of rows) {
    for (const slot of ['primary', 'secondary'] as const) {
      const used = row[`${slot}_used_percent`];
      const minutes = row[`${slot}_window_minutes`];
      const reset = Date.parse(row[`${slot}_resets_at`] ?? '');
      const sampled = Date.parse(row.sampled_at);
      const until = Date.parse(row.observed_until);
      if (used === null || minutes === null || !Number.isFinite(used) || used < 0 || used > 100
        || !Number.isFinite(minutes) || minutes <= 0 || !Number.isFinite(reset) || !Number.isFinite(sampled)
        || sampled >= reset || sampled < reset - minutes * 60_000) continue;
      const key = JSON.stringify([row.provider, slot, row.plan_type, reset, minutes]);
      let window = windows.get(key);
      if (!window) {
        window = { provider: row.provider, slot, plan: row.plan_type, reset, minutes, points: [], rows: 0 };
        windows.set(key, window);
      }
      window.rows++;
      window.points.push({ at: sampled, used });
      if (until > sampled && until < reset) window.points.push({ at: until, used });
    }
  }
  for (const window of windows.values()) window.points.sort((a, b) => a.at - b.at);
  return [...windows.values()];
}

export function analyzeQuotaWindows(windows: QuotaWindow[], now: number) {
  const methods = ['recent_hour', 'whole_window'] as const;
  const groups = new Map<string, QuotaWindow[]>();
  for (const window of windows) {
    const key = JSON.stringify([window.provider, window.slot, window.plan, window.minutes]);
    groups.set(key, [...(groups.get(key) ?? []), window]);
  }
  return [...groups.values()].map(series => {
    const first = series[0];
    const completed = series.filter(window => window.reset <= now);
    const horizons = (first.minutes >= 1440 ? [1, 3, 9, 24] : [1, 3]).filter(h => h * 60 < first.minutes);
    const backtests = horizons.map(horizon => {
      const excluded = { nonmonotonic_window: 0, missing_near_reset_observation: 0, missing_recent_pace: 0, missing_whole_window_pace: 0 };
      const pairs = completed.flatMap(window => {
        const outcome = window.points.at(-1)!;
        const cutoff = window.reset - horizon * hour;
        const recent = projectQuota(window, cutoff, 'recent_hour');
        const whole = projectQuota(window, cutoff, 'whole_window');
        if (decreases(window)) { excluded.nonmonotonic_window++; return []; }
        if (window.reset - outcome.at > freshness) { excluded.missing_near_reset_observation++; return []; }
        if (!recent) { excluded.missing_recent_pace++; return []; }
        if (!whole) { excluded.missing_whole_window_pace++; return []; }
        return [{ reset_at: iso(window.reset), cutoff_at: iso(cutoff), observed_at: iso(outcome.at),
          observed_used_percent: outcome.used, recent_hour: recent, whole_window: whole }];
      });
      return { horizon_hours: horizon, eligible_reset_keys: completed.length, paired_windows: pairs.length, excluded,
        mean_absolute_error_points: Object.fromEntries(methods.map(method => [method, pairs.length
          ? pairs.reduce((sum, pair) => sum + Math.abs(Math.min(100, pair[method].reset_used_percent) - pair.observed_used_percent), 0) / pairs.length : null])),
        pairs,
      };
    });
    const current = series.filter(window => window.reset > now && window.points[0].at <= now)
      .sort((a, b) => b.points.at(-1)!.at - a.points.at(-1)!.at)[0];
    const latest = current?.points.filter(point => point.at <= now).at(-1);
    const models = current ? Object.fromEntries(methods.map(method => [method, projectQuota(current, now, method)])) : null;
    return {
      provider: first.provider, slot: first.slot, plan: first.plan, window_minutes: first.minutes,
      coverage: { distinct_reset_keys: series.length, expired_reset_keys: completed.length, rows: series.reduce((sum, window) => sum + window.rows, 0),
        first_observed_at: iso(Math.min(...series.map(window => window.points[0].at))),
        last_observed_at: iso(Math.max(...series.map(window => window.points.at(-1)!.at))),
        windows_with_decreases: series.filter(decreases).length,
        longest_observed_span_hours: Math.max(...series.map(window => (window.points.at(-1)!.at - window.points[0].at) / hour)),
      },
      current: current && latest ? { reset_at: iso(current.reset), observed_at: iso(latest.at),
        used_percent: latest.used, observation_age_minutes: (now - latest.at) / 60_000,
        state: models?.recent_hour && models?.whole_window ? 'conditional_projection' : 'insufficient_data',
        models,
      } : null,
      backtests,
    };
  });
}

function resetTransitions(rows: Sample[]) {
  const series = new Map<string, { provider: string; slot: string; last: number; changes: number; backwards: number; within_minute: number; within_hour: number; within_day: number; larger: number }>();
  for (const row of rows) {
    for (const slot of ['primary', 'secondary'] as const) {
      const reset = Date.parse(row[`${slot}_resets_at`] ?? '');
      if (!Number.isFinite(reset)) continue;
      const key = JSON.stringify([row.provider, slot]);
      let entry = series.get(key);
      if (!entry) {
        entry = { provider: row.provider, slot, last: reset, changes: 0, backwards: 0, within_minute: 0, within_hour: 0, within_day: 0, larger: 0 };
        series.set(key, entry);
      }
      const delta = reset - entry.last;
      if (delta !== 0) {
        entry.changes++;
        if (delta < 0) entry.backwards++;
        const size = Math.abs(delta);
        if (size <= 60_000) entry.within_minute++;
        else if (size <= hour) entry.within_hour++;
        else if (size <= 24 * hour) entry.within_day++;
        else entry.larger++;
      }
      entry.last = reset;
    }
  }
  return [...series.values()].map(({ last: _last, ...counts }) => counts);
}

export function analyzeQuotaDatabase(db: Database.Database, now = Date.now()) {
  const rows = readQuotaRows(db);
  return {
    measurements: { sample_rows: rows.length, reset_transitions: resetTransitions(rows), series: analyzeQuotaWindows(groupQuotaWindows(rows), now) },
    observations: { analyzed_at: iso(now), freshness_minutes: 15, recent_minimum_span_minutes: 45,
      outcome_tolerance_minutes: 15, projection_units: 'percent of allowance demanded at unchanged pace; values above 100 exceed the allowance', scoring: 'paired windows; capped-at-100 reset usage mean absolute error in percentage points',
      interpretation: 'Conditional constant-pace scenarios, not calibrated forecasts. No model is selected automatically.',
      coverage_limits: [
        'Distinct reset keys are not independent completed cycles; reset timestamps can move and are not merged heuristically.',
        'Retained endpoints select observable cutoffs, often active periods. Compressed holds lose intermediate polling times and can span observation gaps.',
        'The near-reset observation is a proxy for final usage, not an observed reset-time total. Exhaustion timing is not scored.',
        'History does not identify accounts or limit IDs; even monotonic same-plan readings may cross accounts.',
        'Whole-window pace assumes a fixed-duration allowance starting at zero at reset minus duration.',
      ],
    },
  };
}
