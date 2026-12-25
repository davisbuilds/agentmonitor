import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateYield, type YieldPoint } from '../src/drift/yields.js';

const FIELD_RULE = { margin: 0.1, minOpportunities: 50 };
const points = (rows: Array<[string, number, number]>): YieldPoint[] => rows.map(([version, opportunities, hits]) => ({ version, opportunities, hits }));
const verdicts = (evaluation: ReturnType<typeof evaluateYield>) => evaluation.pools.map(pool => [pool.from_version, pool.dropped, pool.accepted]);

test('a drop that was accepted at its version is not flagged, and what follows is compared with it', () => {
  const history = points([['1.0', 100, 100], ['1.1', 100, 100], ['1.2', 100, 40], ['1.3', 100, 42], ['1.4', 100, 38]]);
  assert.equal(evaluateYield(history, FIELD_RULE).dropped_since_version, '1.2');

  const accepted = evaluateYield(history, FIELD_RULE, ['1.2']);

  assert.deepEqual([accepted.status, accepted.dropped_since_version], ['ok', null]);
  assert.deepEqual(accepted.accepted, [{ version: '1.2', at_version: '1.2', state: 'in_effect', through_version: '1.2', rate: 0.4 }]);
  assert.deepEqual(verdicts(accepted), [['1.0', false, false], ['1.1', false, false], ['1.2', false, true], ['1.3', false, false], ['1.4', false, false]]);
  assert.deepEqual(accepted.pools.map(pool => pool.baseline_rate), [null, 1, null, 0.4, 0.41]);
});

test('a further fall after an accepted drop is flagged at the version it began', () => {
  const history = points([['1.0', 100, 100], ['1.2', 100, 40], ['1.3', 100, 41], ['1.4', 100, 5]]);

  const accepted = evaluateYield(history, FIELD_RULE, ['1.2']);

  assert.deepEqual([accepted.status, accepted.dropped_since_version], ['dropped', '1.4']);
  assert.deepEqual(accepted.accepted.map(entry => entry.state), ['in_effect']);
});

test('an accepted version begins its own pool, so a small healthy version before it cannot dilute the fall', () => {
  const history = points([['1.1', 50, 50], ['1.2', 50, 50], ['1.3', 30, 30], ['1.4', 30, 0], ['1.5', 60, 0]]);
  const plain = evaluateYield(history, FIELD_RULE);
  assert.deepEqual(plain.pools.map(pool => [pool.from_version, pool.to_version, pool.rate, pool.dropped]), [
    ['1.1', '1.1', 1, false], ['1.2', '1.2', 1, false], ['1.3', '1.4', 0.5, true], ['1.5', '1.5', 0, true],
  ]);

  const accepted = evaluateYield(history, FIELD_RULE, ['1.4']);

  assert.deepEqual([accepted.status, accepted.accepted[0].state], ['ok', 'in_effect']);
  assert.deepEqual(accepted.pools.map(pool => [pool.from_version, pool.to_version, pool.rate, pool.accepted]), [
    ['1.1', '1.1', 1, false], ['1.2', '1.2', 1, false], ['1.4', '1.5', 0, true],
  ]);

  const early = evaluateYield(history.slice(0, 4), FIELD_RULE, ['1.4']);

  assert.deepEqual([early.status, early.accepted[0].state, early.pending_opportunities], ['ok', 'in_effect', 30]);
  assert.deepEqual([early.accepted[0].through_version, early.accepted[0].rate], [null, null]);
  assert.deepEqual(early.pools.map(pool => pool.from_version), ['1.1', '1.2']);
});

test('an accepted fall is in effect when pooling had kept its version inside the margin', () => {
  const history = points([['1.1', 500, 500], ['1.3', 46, 46], ['1.4', 4, 0], ['1.5', 60, 0]]);
  assert.deepEqual(evaluateYield(history, FIELD_RULE).dropped_since_version, '1.5');

  const accepted = evaluateYield(history, FIELD_RULE, ['1.4']);

  assert.deepEqual([accepted.status, accepted.accepted[0].state], ['ok', 'in_effect']);
  assert.deepEqual(accepted.pools.at(-1), { from_version: '1.4', to_version: '1.5', opportunities: 64, rate: 0, baseline_rate: null, dropped: false, accepted: true });
});

test('a store that skipped the accepted version applies it at the first later one it has seen', () => {
  const history = points([['1.0', 100, 100], ['1.3', 100, 40], ['1.4', 100, 41]]);

  const accepted = evaluateYield(history, FIELD_RULE, ['1.2']);

  assert.deepEqual(accepted.accepted, [{ version: '1.2', at_version: '1.3', state: 'in_effect', through_version: '1.3', rate: 0.4 }]);
  assert.equal(accepted.status, 'ok');
});

test('an accepted version the store has not reached, or has nothing before, is not judged and changes no verdict', () => {
  const history = points([['1.0', 100, 100], ['1.2', 100, 40]]);
  const plain = evaluateYield(history, FIELD_RULE);

  const ahead = evaluateYield(history, FIELD_RULE, ['2.0']);
  const first = evaluateYield(history, FIELD_RULE, ['0.9']);

  assert.deepEqual(ahead.accepted, [{ version: '2.0', at_version: null, state: 'not_judged', through_version: null, rate: null }]);
  assert.deepEqual(first.accepted, [{ version: '0.9', at_version: '1.0', state: 'not_judged', through_version: null, rate: null }]);
  for (const judged of [ahead, first]) assert.deepEqual([judged.status, judged.pools], ['dropped', plain.pools]);
});

test('a few healthy records at the accepted version are too little to say nothing fell', () => {
  const history = points([['1.0', 100, 100], ['1.1', 2, 2]]);

  assert.deepEqual(evaluateYield(history, FIELD_RULE, ['1.1']).accepted, [{ version: '1.1', at_version: '1.1', state: 'not_judged', through_version: null, rate: null }]);
  assert.deepEqual(evaluateYield([...history, ...points([['1.2', 60, 60]])], FIELD_RULE, ['1.1']).accepted[0].state, 'no_fall');
});

test('an accepted version where nothing fell changes no verdict and reads as no fall', () => {
  const history = points([['1.0', 100, 100], ['1.1', 100, 92], ['1.2', 100, 83]]);
  const plain = evaluateYield(history, FIELD_RULE);
  assert.deepEqual([plain.status, plain.dropped_since_version], ['dropped', '1.2']);

  const named = evaluateYield(history, FIELD_RULE, ['1.1']);

  assert.deepEqual(named.accepted, [{ version: '1.1', at_version: '1.1', state: 'no_fall', through_version: null, rate: null }]);
  assert.deepEqual([named.status, named.dropped_since_version, named.pools], ['dropped', '1.2', plain.pools]);
});

test('two accepted falls each begin a pool', () => {
  const history = points([['1.0', 100, 100], ['1.2', 100, 60], ['1.3', 100, 61], ['1.4', 100, 20], ['1.5', 100, 21]]);

  const accepted = evaluateYield(history, FIELD_RULE, ['1.4', '1.2']);

  assert.deepEqual(accepted.accepted.map(entry => [entry.version, entry.state]), [['1.2', 'in_effect'], ['1.4', 'in_effect']]);
  assert.deepEqual([accepted.status, verdicts(accepted).filter(([, , began]) => began).map(([from]) => from)], ['ok', ['1.2', '1.4']]);
});

test('a second accepted version is judged against the level the first one accepted', () => {
  const history = points([['1.0', 100, 100], ['1.2', 100, 60], ['1.3', 100, 55]]);

  const accepted = evaluateYield(history, FIELD_RULE, ['1.2', '1.3']);

  assert.deepEqual(accepted.accepted.map(entry => [entry.version, entry.state]), [['1.2', 'in_effect'], ['1.3', 'no_fall']]);
});

test('a fall names the earliest version at which accepting it clears it, past a small healthy version pooled into it', () => {
  const history = points([['1.1', 50, 50], ['1.2', 50, 50], ['1.3', 30, 30], ['1.4', 30, 0], ['1.5', 60, 0], ['1.6', 60, 0]]);

  const plain = evaluateYield(history, FIELD_RULE);

  assert.deepEqual([plain.status, plain.dropped_since_version, plain.accept_at_version], ['dropped', '1.3', '1.4']);
  assert.deepEqual([evaluateYield(history, FIELD_RULE, ['1.3']).status, evaluateYield(history, FIELD_RULE, ['1.4']).status], ['dropped', 'ok']);
  assert.equal(evaluateYield(history, FIELD_RULE, ['1.4']).accept_at_version, null);
  assert.equal(evaluateYield(history.slice(0, 2), FIELD_RULE).accept_at_version, null);
});

test('a fall after an accepted one names the version to accept next, with the first entry kept', () => {
  const history = points([['1.0', 100, 100], ['1.2', 100, 40], ['1.3', 40, 40], ['1.4', 100, 0]]);

  const accepted = evaluateYield(history, FIELD_RULE, ['1.2']);

  assert.deepEqual([accepted.status, accepted.dropped_since_version, accepted.accept_at_version], ['dropped', '1.3', '1.4']);
  assert.equal(evaluateYield(history, FIELD_RULE, ['1.2', '1.4']).status, 'ok');
});

test('with nothing after it yet, a healthy version pooled into a fall is still not the one to accept', () => {
  const history = points([['1.1', 50, 50], ['1.2', 50, 50], ['1.3', 30, 30], ['1.4', 30, 0]]);

  const plain = evaluateYield(history, FIELD_RULE);

  assert.deepEqual([plain.dropped_since_version, plain.accept_at_version], ['1.3', '1.4']);
  assert.equal(evaluateYield(history, FIELD_RULE, ['1.3']).status, 'ok');
});

test('a fall no version of its own falls short in names the earliest version that clears it', () => {
  const history = points([['1.0', 100, 100], ['1.1', 30, 26], ['1.2', 30, 26], ['1.3', 30, 26]]);
  const loose = { margin: 0.1, minOpportunities: 90 };

  const plain = evaluateYield(history, loose);

  assert.deepEqual([plain.status, plain.dropped_since_version], ['dropped', '1.1']);
  assert.equal(plain.accept_at_version, '1.1');
});

test('a fall is compared with the three pools before it that were not flagged, and never with one from before an accepted fall', () => {
  const steady = points([['1.0', 50, 50], ['1.1', 50, 50], ['1.2', 50, 10], ['1.3', 50, 50], ['1.4', 50, 50], ['1.5', 50, 50], ['1.6', 50, 5]]);
  assert.deepEqual(evaluateYield(steady, FIELD_RULE).baseline_versions, [
    { from_version: '1.3', to_version: '1.3' }, { from_version: '1.4', to_version: '1.4' }, { from_version: '1.5', to_version: '1.5' },
  ]);
  assert.deepEqual(evaluateYield(steady.slice(0, 6), FIELD_RULE).baseline_versions, []);

  const afterAccepted = evaluateYield(points([['1.0', 50, 50], ['1.2', 50, 30], ['1.3', 50, 0]]), FIELD_RULE, ['1.2']);

  assert.deepEqual([afterAccepted.status, afterAccepted.pools.at(-1)?.baseline_rate], ['dropped', 0.6]);
  assert.deepEqual(afterAccepted.baseline_versions, [{ from_version: '1.2', to_version: '1.2' }]);
});

test('the level an entry accepts is its first full pool, which takes in later versions when the accepted one is small', () => {
  const history = points([['1.0', 100, 100], ['1.2', 10, 6], ['1.3', 100, 0], ['1.4', 100, 0]]);

  const accepted = evaluateYield(history, FIELD_RULE, ['1.2']);

  assert.equal(accepted.status, 'ok');
  assert.deepEqual(accepted.accepted, [{ version: '1.2', at_version: '1.2', state: 'in_effect', through_version: '1.3', rate: 6 / 110 }]);
});

test('a fall in two steps names the version whose acceptance leaves nothing flagged', () => {
  const history = points([['1.0', 100, 100], ['1.1', 100, 50], ['1.2', 100, 0]]);

  const plain = evaluateYield(history, FIELD_RULE);

  assert.deepEqual([plain.dropped_since_version, plain.accept_at_version], ['1.1', '1.2']);
  assert.deepEqual([evaluateYield(history, FIELD_RULE, ['1.1']).status, evaluateYield(history, FIELD_RULE, ['1.2']).status], ['dropped', 'ok']);
});

test('a fall that partly recovered names the version at the level it is now, so a later fall from there is still seen', () => {
  const history = points([['1.0', 100, 100], ['1.1', 100, 0], ['1.2', 100, 85]]);

  const plain = evaluateYield(history, FIELD_RULE);

  assert.deepEqual([plain.status, plain.dropped_since_version, plain.accept_at_version], ['dropped', '1.1', '1.2']);
  const later = [...history, ...points([['1.3', 100, 40]])];
  assert.deepEqual([evaluateYield(later, FIELD_RULE, ['1.1']).status, evaluateYield(later, FIELD_RULE, ['1.2']).status], ['ok', 'dropped']);
  assert.equal(evaluateYield(later, FIELD_RULE, ['1.2']).dropped_since_version, '1.3');
});
