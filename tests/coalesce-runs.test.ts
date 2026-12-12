import assert from 'node:assert/strict';
import test from 'node:test';
import { coalesceRuns } from '../src/util/coalesce-runs.js';

test('a task that finishes without awaiting still runs again on the next call', async () => {
  let calls = 0;
  const runs = coalesceRuns(async () => { calls += 1; });
  await runs.run();
  await runs.run();
  await runs.run();
  assert.equal(calls, 3);
  assert.equal(runs.current(), undefined);
});

test('calls while a run is in flight share it, and a later call starts a new one', async () => {
  let calls = 0;
  let release!: () => void;
  const runs = coalesceRuns(async () => {
    calls += 1;
    await new Promise<void>(resolve => { release = resolve; });
  });
  const first = runs.run();
  const second = runs.run();
  assert.equal(second, first);
  assert.equal(runs.current(), first);
  release();
  await first;
  assert.equal(runs.current(), undefined);
  const third = runs.run();
  assert.notEqual(third, first);
  release();
  await third;
  assert.equal(calls, 2);
});

test('a failed run rejects its callers and does not block the next run', async () => {
  let calls = 0;
  const runs = coalesceRuns(async () => {
    calls += 1;
    if (calls === 1) throw new Error('fold failed');
  });
  await assert.rejects(runs.run(), /fold failed/);
  await runs.run();
  assert.equal(calls, 2);
});
