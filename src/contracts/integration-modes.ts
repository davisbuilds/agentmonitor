export const INTEGRATION_MODES = [
  'claude-jsonl',
  'claude-hook',
  'claude-statusline',
  'codex-jsonl',
  'codex-otel',
  'codex-summary',
  'antigravity-sqlite',
  'antigravity-transcript',
  'antigravity-statusline',
] as const;
export type IntegrationMode = (typeof INTEGRATION_MODES)[number];

// WHY: Databases written by earlier versions still hold these modes, and the API returns them.
export const RETIRED_INTEGRATION_MODES = ['codex-import'] as const;
