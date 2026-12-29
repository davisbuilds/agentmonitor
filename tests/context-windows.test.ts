import assert from 'node:assert/strict';
import test from 'node:test';
import {
  resolveContextWindow,
  deriveEffectiveContextWindow,
  computeOccupancy,
  computeSessionOccupancy,
  CLAUDE_DEFAULT_CONTEXT_WINDOW,
  CODEX_DEFAULT_CONTEXT_WINDOW,
  ANTIGRAVITY_DEFAULT_CONTEXT_WINDOW,
} from '../src/pricing/context-windows.js';

test('resolveContextWindow: Claude defaults to 1M', () => {
  assert.equal(
    resolveContextWindow({ agent: 'claude_code', model: 'claude-opus-4-8' }),
    CLAUDE_DEFAULT_CONTEXT_WINDOW,
  );
  assert.equal(CLAUDE_DEFAULT_CONTEXT_WINDOW, 1_000_000);
});

test('resolveContextWindow: Codex uses reported window when present', () => {
  assert.equal(
    resolveContextWindow({ agent: 'codex', reportedWindow: 272_000 }),
    272_000,
  );
});

test('resolveContextWindow: Codex falls back to configurable default', () => {
  assert.equal(resolveContextWindow({ agent: 'codex' }), CODEX_DEFAULT_CONTEXT_WINDOW);
  assert.equal(CODEX_DEFAULT_CONTEXT_WINDOW, 256_000);
  assert.equal(
    resolveContextWindow({ agent: 'codex', codexDefaultWindow: 400_000 }),
    400_000,
  );
});

test('resolveContextWindow: over-window guard bumps to the next tier, never below observed', () => {
  const window = resolveContextWindow({
    agent: 'claude_code',
    observedTokens: 1_200_000,
  });
  assert.ok(window !== null && window >= 1_200_000, `expected >= observed, got ${window}`);
});

test('resolveContextWindow: Antigravity defaults to 1 MiB (1,048,576) and honors observedTokens without jumping past 1 MiB prematurely', () => {
  assert.equal(ANTIGRAVITY_DEFAULT_CONTEXT_WINDOW, 1_048_576);
  assert.equal(resolveContextWindow({ agent: 'antigravity' }), ANTIGRAVITY_DEFAULT_CONTEXT_WINDOW);
  assert.equal(resolveContextWindow({ agent: 'antigravity', observedTokens: 1_000_001 }), 1_048_576);
  assert.equal(resolveContextWindow({ agent: 'antigravity', observedTokens: 1_048_576 }), 1_048_576);
  assert.equal(resolveContextWindow({ agent: 'antigravity', observedTokens: 1_050_000 }), 2_000_000);
  assert.equal(resolveContextWindow({ agent: 'antigravity', reportedWindow: 200_000, observedTokens: 50_000 }), 200_000);
});

test('resolveContextWindow: Antigravity uses model-appropriate windows for 3P Claude and GPT models', () => {
  assert.equal(resolveContextWindow({ agent: 'antigravity', model: 'claude-sonnet-4-5' }), 200_000);
  assert.equal(resolveContextWindow({ agent: 'antigravity', model: 'Claude Sonnet 4.5 (Thinking)' }), 200_000);
  assert.equal(resolveContextWindow({ agent: 'antigravity', model: 'claude-opus-4-5' }), 200_000);
  assert.equal(resolveContextWindow({ agent: 'antigravity', model: 'claude-haiku-4-5-20251001' }), 200_000);
  assert.equal(resolveContextWindow({ agent: 'antigravity', model: 'claude-sonnet-4-5[1m]' }), 1_000_000);
  assert.equal(resolveContextWindow({ agent: 'antigravity', model: 'Claude Opus 5.5 (High)' }), 1_000_000);
  assert.equal(resolveContextWindow({ agent: 'antigravity', model: 'claude-sonnet-5-5-thinking' }), 1_000_000);
  assert.equal(resolveContextWindow({ agent: 'antigravity', model: 'claude-opus-4-6' }), 1_000_000);

  assert.equal(resolveContextWindow({ agent: 'antigravity', model: 'gpt-5.4' }), 1_050_000);
  assert.equal(resolveContextWindow({ agent: 'antigravity', model: 'gpt-5.4-pro' }), 1_050_000);
  assert.equal(resolveContextWindow({ agent: 'antigravity', model: 'gpt-5.6-sol-xhigh' }), 1_050_000);
  assert.equal(resolveContextWindow({ agent: 'antigravity', model: 'GPT-5.6 Sol (XHigh)' }), 1_050_000);
  assert.equal(resolveContextWindow({ agent: 'antigravity', model: 'gpt-6.2-sol' }), 1_050_000);
  assert.deepEqual(
    computeSessionOccupancy({ agent: 'antigravity', model: 'gpt-5.4-pro', usedTokens: 200_000 }),
    { used: 200_000, window: 1_050_000, pct: 19 },
  );
  assert.equal(resolveContextWindow({ agent: 'antigravity', model: 'gpt-5.4-mini' }), 400_000);
  assert.equal(resolveContextWindow({ agent: 'antigravity', model: 'o3' }), 200_000);
  assert.equal(resolveContextWindow({ agent: 'antigravity', model: 'gpt-4o' }), 128_000);
  assert.equal(resolveContextWindow({ agent: 'antigravity', model: 'gpt-4.1' }), 1_000_000);
  assert.equal(resolveContextWindow({ agent: 'antigravity', model: 'gpt-99-unknown' }), CODEX_DEFAULT_CONTEXT_WINDOW);

  assert.equal(resolveContextWindow({ agent: 'antigravity', model: 'gemini-4-neon' }), ANTIGRAVITY_DEFAULT_CONTEXT_WINDOW);
  assert.equal(resolveContextWindow({ agent: 'antigravity', model: 'models/gemini-4-neon' }), ANTIGRAVITY_DEFAULT_CONTEXT_WINDOW);
  assert.equal(resolveContextWindow({ agent: 'antigravity', model: 'Gemini 4 Orchestrator (High)' }), ANTIGRAVITY_DEFAULT_CONTEXT_WINDOW);
  assert.equal(resolveContextWindow({ agent: 'antigravity', model: 'unrecognized-model' }), ANTIGRAVITY_DEFAULT_CONTEXT_WINDOW);

  assert.equal(
    resolveContextWindow({ agent: 'antigravity', model: 'claude-sonnet-4-5', reportedWindow: 512_000 }),
    512_000,
  );
  const bumped = resolveContextWindow({ agent: 'antigravity', model: 'claude-sonnet-4-5', observedTokens: 250_000 });
  assert.ok(bumped !== null && bumped >= 250_000, `expected >= 250_000, got ${bumped}`);
});

test('resolveContextWindow: Claude Code differentiates 200k vs 1M models and Codex honors custom default override', () => {
  assert.equal(resolveContextWindow({ agent: 'claude_code', model: 'claude-haiku-4-5-20251001' }), 200_000);
  assert.equal(resolveContextWindow({ agent: 'claude_code', model: 'claude-sonnet-4-5[1m]' }), 1_000_000);
  assert.equal(
    resolveContextWindow({ agent: 'codex', model: 'gpt-5.6-sol', codexDefaultWindow: 400_000 }),
    400_000,
  );
});

test('resolveContextWindow: unknown agent is unavailable (null), not a wrong default', () => {
  assert.equal(resolveContextWindow({ agent: 'unknown_agent' }), null);
});

test('computeOccupancy: percent is rounded and capped at 100', () => {
  assert.deepEqual(
    computeOccupancy({ usedTokens: 500_000, window: 1_000_000 }),
    { used: 500_000, window: 1_000_000, pct: 50 },
  );
  assert.equal(computeOccupancy({ usedTokens: 2_000_000, window: 1_000_000 })?.pct, 100);
});

test('computeOccupancy: missing or invalid inputs are unavailable (null)', () => {
  assert.equal(computeOccupancy({ usedTokens: null, window: 1_000_000 }), null);
  assert.equal(computeOccupancy({ usedTokens: 100, window: 0 }), null);
  assert.equal(computeOccupancy({ usedTokens: 100, window: null }), null);
});

test('computeSessionOccupancy: end-to-end Codex with reported window', () => {
  assert.deepEqual(
    computeSessionOccupancy({
      agent: 'codex',
      usedTokens: 64_000,
      reportedWindow: 256_000,
    }),
    { used: 64_000, window: 256_000, pct: 25 },
  );
});

test('computeSessionOccupancy: no usable numerator yet is unavailable (null)', () => {
  assert.equal(computeSessionOccupancy({ agent: 'claude_code', usedTokens: null }), null);
});

test('resolveContextWindow: first-party reported window is not bumped when observed tokens overshoot compaction ceiling', () => {
  assert.equal(
    resolveContextWindow({
      agent: 'antigravity',
      model: 'gemini-4-neon',
      reportedWindow: 515_000,
      observedTokens: 535_804,
    }),
    515_000,
  );
  assert.equal(
    resolveContextWindow({
      agent: 'claude',
      model: 'claude-opus-4-6',
      reportedWindow: 400_000,
      observedTokens: 412_000,
    }),
    400_000,
  );
  assert.equal(
    resolveContextWindow({
      agent: 'codex',
      reportedWindow: 258_400,
      observedTokens: 265_000,
    }),
    258_400,
  );
});

test('deriveEffectiveContextWindow: derives compaction ceiling from float and integer used_percentage without jitter', () => {
  assert.deepEqual(
    deriveEffectiveContextWindow({
      usedTokens: 535_804,
      reportedWindow: 1_048_576,
      usedPercentage: (535_804 / 515_000) * 100,
    }),
    { window: 515_000, authoritative: true },
  );

  assert.deepEqual(
    deriveEffectiveContextWindow({
      usedTokens: 3_000,
      reportedWindow: 1_048_576,
      usedPercentage: (3_000 / 515_000) * 100,
    }),
    { window: 515_000, authoritative: true },
  );

  assert.deepEqual(
    deriveEffectiveContextWindow({
      usedTokens: 355_910,
      reportedWindow: 1_048_576,
      usedPercentage: 33.942222595214844,
    }),
    { window: 1_048_576, authoritative: true },
  );

  assert.deepEqual(
    deriveEffectiveContextWindow({
      usedTokens: 200_000,
      reportedWindow: 1_000_000,
      usedPercentage: 50,
    }),
    { window: 400_000, authoritative: true },
  );

  assert.deepEqual(
    deriveEffectiveContextWindow({
      usedTokens: 412_000,
      reportedWindow: 1_000_000,
      usedPercentage: 103,
    }),
    { window: 400_000, authoritative: true },
  );

  assert.deepEqual(
    deriveEffectiveContextWindow({
      usedTokens: 15_500,
      reportedWindow: 200_000,
      usedPercentage: 8,
    }),
    { window: 200_000, authoritative: true },
  );

  assert.deepEqual(
    deriveEffectiveContextWindow({
      usedTokens: 5_000,
      reportedWindow: 1_000_000,
      usedPercentage: 1,
    }),
    { window: 1_000_000, authoritative: false },
  );

  assert.deepEqual(
    deriveEffectiveContextWindow({
      usedTokens: 180_000,
      reportedWindow: 1_048_576,
      usedPercentage: null,
    }),
    { window: 1_048_576, authoritative: false },
  );
});
