const UUID_EXACT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FIRST_UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const CODEX_ROLLOUT_ID_RE = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:_[0-9a-f-]{36})?$/i;

export function isCodexUuid(value: string): boolean {
  return UUID_EXACT_RE.test(value);
}

export function extractCodexRolloutUuid(sessionId: string): string | null {
  const match = CODEX_ROLLOUT_ID_RE.exec(sessionId);
  return match ? match[1].toLowerCase() : null;
}

export function extractCanonicalCodexSessionId(sessionId: string): string {
  const rolloutUuid = extractCodexRolloutUuid(sessionId);
  if (rolloutUuid) return rolloutUuid;
  const match = FIRST_UUID_RE.exec(sessionId);
  return match ? match[1].toLowerCase() : sessionId;
}

export function normalizeCodexSessionId(sessionId: string): string {
  const rolloutUuid = extractCodexRolloutUuid(sessionId);
  if (rolloutUuid) return rolloutUuid;
  return isCodexUuid(sessionId) ? sessionId.toLowerCase() : sessionId;
}
