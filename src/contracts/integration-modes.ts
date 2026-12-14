/** Every `browsing_sessions.integration_mode` a current writer stores. */
export const INTEGRATION_MODES = [
  'claude-jsonl',
  'claude-hook',
  'codex-jsonl',
  'codex-otel',
  'codex-summary',
  'antigravity-sqlite',
  'antigravity-transcript',
  'antigravity-statusline',
] as const;
export type IntegrationMode = (typeof INTEGRATION_MODES)[number];

/** Modes earlier versions stored, which existing databases still hold and the API still returns. */
export const RETIRED_INTEGRATION_MODES = ['codex-import'] as const;
