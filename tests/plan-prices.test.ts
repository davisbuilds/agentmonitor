import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { loadPlanPrices, parsePlanPrices, periodsOverlapping, planKey, weeklyPriceUsd } from '../src/usage/plan-prices.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-prices-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const day = (value: string) => Date.parse(`${value}T00:00:00Z`);

test('an absent file means no prices and no error', () => {
  const result = loadPlanPrices(path.join(dir, 'missing.json'));
  assert.deepEqual({ present: result.present, valid: result.valid, errors: result.errors, periods: result.periods },
    { present: false, valid: true, errors: [], periods: [] });
  assert.deepEqual(loadPlanPrices(null).periods, []);
});

test('malformed JSON and invalid entries are reported, never thrown, and yield no periods', () => {
  const file = path.join(dir, 'broken.json');
  fs.writeFileSync(file, '{ "plans": [');
  const broken = loadPlanPrices(file);
  assert.equal(broken.present, true);
  assert.equal(broken.valid, false);
  assert.match(broken.errors[0], /Failed to parse plan price JSON/);
  assert.deepEqual(broken.periods, []);

  for (const [raw, pattern] of [
    [[], /root must be an object/],
    [{ plans: {} }, /plans must be an array/],
    [{ plans: [null] }, /plans\[0\] must be an object/],
    [{ plans: [{ provider: 'other', plan: 'pro', monthly_usd: 20, effective_from: '2026-01-01' }] }, /provider must be claude, codex, or antigravity/],
    [{ plans: [{ provider: 'claude', plan: ' ', monthly_usd: 20, effective_from: '2026-01-01' }] }, /plan must be a non-empty string/],
    [{ plans: [{ provider: 'claude', plan: 'pro', monthly_usd: -1, effective_from: '2026-01-01' }] }, /monthly_usd must be a non-negative number/],
    [{ plans: [{ provider: 'claude', plan: 'pro', monthly_usd: '20', effective_from: '2026-01-01' }] }, /monthly_usd must be a non-negative number/],
    [{ plans: [{ provider: 'claude', plan: 'pro', monthly_usd: 20, effective_from: '2026-02-30' }] }, /effective_from must be/],
    [{ plans: [{ provider: 'claude', plan: 'pro', monthly_usd: 20, effective_from: '2026-03-01', effective_to: '2026-03-01' }] }, /effective_to must be after effective_from/],
    [{ plans: [
      { provider: 'claude', plan: 'pro', monthly_usd: 20, effective_from: '2026-01-01', effective_to: '2026-03-01' },
      { provider: 'claude', plan: 'max', monthly_usd: 100, effective_from: '2026-02-15' },
    ] }, /plans\[1\] overlaps plans\[0\] for claude/],
  ] as const) {
    const parsed = parsePlanPrices(raw);
    assert.ok(parsed.errors.some(error => pattern.test(error)), `${JSON.stringify(raw)} -> ${JSON.stringify(parsed.errors)}`);
    const file = path.join(dir, 'invalid.json');
    fs.writeFileSync(file, JSON.stringify(raw));
    const loaded = loadPlanPrices(file);
    assert.equal(loaded.valid, false);
    assert.deepEqual(loaded.periods, []);
  }
});

test('valid periods parse with exclusive ends and per-provider overlap lookup', () => {
  const file = path.join(dir, 'valid.json');
  fs.writeFileSync(file, JSON.stringify({ plans: [
    { provider: 'claude', plan: 'Fixture Low', monthly_usd: 20, effective_from: '2026-01-01', effective_to: '2026-02-01' },
    { provider: 'claude', plan: 'Fixture High', monthly_usd: 100, effective_from: '2026-02-01T00:00:00Z' },
    { provider: 'codex', plan: 'fixture', monthly_usd: 0, effective_from: '2026-01-15' },
  ] }));
  const loaded = loadPlanPrices(file);
  assert.equal(loaded.valid, true, loaded.errors.join('; '));
  assert.equal(loaded.periods.length, 3);
  assert.equal(loaded.periods[0].effective_from, '2026-01-01T00:00:00.000Z');
  assert.equal(loaded.periods[1].effective_to, null);
  assert.deepEqual(periodsOverlapping(loaded.periods, 'claude', day('2026-01-20'), day('2026-01-27')).map(period => period.plan), ['Fixture Low']);
  assert.deepEqual(periodsOverlapping(loaded.periods, 'claude', day('2026-01-28'), day('2026-02-04')).map(period => period.plan), ['Fixture Low', 'Fixture High']);
  assert.deepEqual(periodsOverlapping(loaded.periods, 'claude', day('2026-02-01'), day('2026-02-08')).map(period => period.plan), ['Fixture High']);
  assert.deepEqual(periodsOverlapping(loaded.periods, 'codex', day('2026-01-01'), day('2026-01-08')), []);
  assert.equal(planKey('  Fixture   High '), planKey('fixture high'));
  assert.notEqual(planKey('fixture high'), planKey('fixture'));
  assert.equal(weeklyPriceUsd(52), 12);
});

test('the committed example parses', () => {
  const example = loadPlanPrices(path.join(import.meta.dirname, '..', 'config', 'plan-prices.example.json'));
  assert.equal(example.valid, true, example.errors.join('; '));
  assert.ok(example.periods.length > 0);
});

