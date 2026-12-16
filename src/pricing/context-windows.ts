
import { classifyModel } from './model-classification.js';

export const CLAUDE_DEFAULT_CONTEXT_WINDOW = 1_000_000;
export const CODEX_DEFAULT_CONTEXT_WINDOW = 256_000;
export const ANTIGRAVITY_DEFAULT_CONTEXT_WINDOW = 1_048_576;

const CLAUDE_200K_CONTEXT_WINDOW = 200_000;
const OPENAI_1050K_CONTEXT_WINDOW = 1_050_000;
const WINDOW_TIERS = [128_000, 200_000, 256_000, 400_000, 1_000_000, 1_048_576, 2_000_000] as const;

const CLAUDE_1M_NATIVE = /^claude[- ](?:opus|sonnet|haiku|fable)[- ](?:4[-.](?:[6-9]|\d{2,})|(?:[5-9]|\d{2,})(?:[-. ]|$))/;

function inferModelContextWindow(model: string | null | undefined): number | null {
  const trimmed = model?.trim();
  if (!trimmed) return null;

  if (/\[1m\]$/i.test(trimmed)) return CLAUDE_DEFAULT_CONTEXT_WINDOW;

  const classification = classifyModel(trimmed);
  const canonical = classification.canonical_model.toLowerCase();

  if (classification.provider === 'google' || classification.family === 'gemini') {
    return ANTIGRAVITY_DEFAULT_CONTEXT_WINDOW;
  }

  if (classification.provider === 'anthropic' || classification.family === 'claude') {
    return CLAUDE_1M_NATIVE.test(canonical) ? CLAUDE_DEFAULT_CONTEXT_WINDOW : CLAUDE_200K_CONTEXT_WINDOW;
  }

  if (
    classification.provider === 'openai'
    || classification.family === 'gpt'
    || classification.family === 'codex'
    || classification.family === 'reasoning'
  ) {
    if (/^gpt[- ]4o(?:-|$| )/.test(canonical)) return 128_000;
    if (/^o\d(?:-|$| )/.test(canonical)) return 200_000;
    if (/^gpt[- ]4\.1(?:-|$| )/.test(canonical)) return 1_000_000;
    if (/^gpt[- ](?:5\.4-(?:mini|nano)|5(?:\.[1-3])?(?:-|$| ))/.test(canonical)) return 400_000;
    if (/^gpt[- ](?:5\.[4-9]|6(?:\.\d+)?)(?:-|$| )/.test(canonical)) return OPENAI_1050K_CONTEXT_WINDOW;
    return CODEX_DEFAULT_CONTEXT_WINDOW;
  }

  return null;
}

function isClaudeAgent(agent: string): boolean {
  const a = agent.toLowerCase();
  return a === 'claude_code' || a === 'claude' || a.startsWith('claude');
}

function isCodexAgent(agent: string): boolean {
  return agent.toLowerCase() === 'codex';
}

function isAntigravityAgent(agent: string): boolean {
  return agent.toLowerCase() === 'antigravity';
}

function isPositiveFinite(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function nextTierAtLeast(value: number): number | null {
  for (const tier of WINDOW_TIERS) {
    if (tier >= value) return tier;
  }
  return null;
}

export interface ResolveContextWindowInput {
  agent: string;
  model?: string | null;
  /** First-party window when the source reports one (e.g. Codex model_context_window). */
  reportedWindow?: number | null;
  /** Latest occupancy numerator, used only for the >100% guard. */
  observedTokens?: number | null;
  /** Config-supplied Codex default; falls back to the module constant. */
  codexDefaultWindow?: number;
}

/**
 * Resolve the context-window size for a session, or `null` when the agent has no
 * known window (occupancy is then unavailable rather than wrong).
 */
export function resolveContextWindow(input: ResolveContextWindowInput): number | null {
  let base: number | null;

  if (isPositiveFinite(input.reportedWindow)) {
    base = input.reportedWindow;
  } else if (
    isCodexAgent(input.agent)
    && isPositiveFinite(input.codexDefaultWindow)
    && input.codexDefaultWindow !== CODEX_DEFAULT_CONTEXT_WINDOW
  ) {
    base = input.codexDefaultWindow;
  } else {
    const modelWindow = inferModelContextWindow(input.model);
    if (modelWindow !== null) {
      base = modelWindow;
    } else if (isCodexAgent(input.agent)) {
      base = isPositiveFinite(input.codexDefaultWindow)
        ? input.codexDefaultWindow
        : CODEX_DEFAULT_CONTEXT_WINDOW;
    } else if (isClaudeAgent(input.agent)) {
      base = CLAUDE_DEFAULT_CONTEXT_WINDOW;
    } else if (isAntigravityAgent(input.agent)) {
      base = ANTIGRAVITY_DEFAULT_CONTEXT_WINDOW;
    } else {
      base = null;
    }
  }

  if (base === null) return null;

  if (isPositiveFinite(input.observedTokens) && input.observedTokens > base) {
    base = nextTierAtLeast(input.observedTokens) ?? input.observedTokens;
  }

  return base;
}

export interface Occupancy {
  used: number;
  window: number;
  pct: number;
}

/**
 * Turn a used-token count and a resolved window into an occupancy reading, or
 * `null` when either input is missing/invalid (unavailable, not `0%`).
 */
export function computeOccupancy(input: {
  usedTokens?: number | null;
  window?: number | null;
}): Occupancy | null {
  const used = input.usedTokens;
  const window = input.window;
  if (typeof used !== 'number' || !Number.isFinite(used) || used < 0) return null;
  if (!isPositiveFinite(window)) return null;
  const pct = Math.min(100, Math.round((used / window) * 100));
  return { used, window, pct };
}

/** Resolve the window and compute occupancy in one step. `null` when unavailable. */
export function computeSessionOccupancy(input: ResolveContextWindowInput & {
  usedTokens?: number | null;
}): Occupancy | null {
  const window = resolveContextWindow(input);
  if (window === null) return null;
  return computeOccupancy({ usedTokens: input.usedTokens, window });
}
