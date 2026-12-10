/** Milliseconds encoded in a UUIDv7's leading 48 bits, or null for anything else. */
function uuidV7Millis(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match = /^([0-9a-f]{8})-([0-9a-f]{4})-7[0-9a-f]{3}-/i.exec(value);
  return match ? parseInt(match[1] + match[2], 16) : null;
}

export interface SubagentBoundaryLine {
  type?: string;
  payload?: Record<string, unknown>;
}

export interface InheritedSubagentSpan {
  start: number;
  end: number;
}

export type SubagentBoundary =
  | { kind: 'none'; inheritedSpan: null }
  | { kind: 'resolved'; line: number; inheritedSpan: InheritedSubagentSpan | null }
  | { kind: 'unresolved'; inheritedSpan: null };

function isInheritedSpanStart(entry: SubagentBoundaryLine | null | undefined): boolean {
  return entry?.type === 'turn_context'
    || entry?.type === 'compacted'
    || entry?.type === 'token_usage_record'
    || (entry?.type === 'event_msg' && entry.payload?.['type'] === 'token_count');
}

function isInheritedSpanEvidence(entry: SubagentBoundaryLine | null | undefined): boolean {
  return entry?.type === 'turn_context'
    || entry?.type === 'token_usage_record'
    || (entry?.type === 'event_msg' && entry.payload?.['type'] === 'token_count');
}

export function isInheritedSubagentLine(
  boundary: SubagentBoundary,
  lineIndex: number,
  paginatedOwnFrom = 0,
): boolean {
  if (lineIndex < paginatedOwnFrom) return true;
  const span = boundary.inheritedSpan;
  return span !== null && lineIndex >= span.start && lineIndex < span.end;
}

/**
 * Where a `thread_spawn` subagent's own activity starts in its rollout.
 *
 * Codex can open a subagent rollout with a copy of the parent's history, token
 * counters included, re-stamped with the spawn time, so timestamps cannot mark
 * where the copy ends. Turn ids are UUIDv7: the child's own first turn is the
 * first `turn_context` issued at or after the rollout's own session id. A
 * subagent without such a turn is `unresolved`, and callers keep the whole
 * rollout rather than guess.
 */
export function findSubagentBoundary(
  lines: ReadonlyArray<SubagentBoundaryLine | null>,
  knownSubagent = false,
): SubagentBoundary {
  const meta = lines.find(line => line?.type === 'session_meta')?.payload;
  const source = meta?.['source'] as Record<string, unknown> | undefined;
  const subagent = source && typeof source === 'object' ? source['subagent'] as Record<string, unknown> | undefined : undefined;
  if (!knownSubagent && (!subagent || typeof subagent !== 'object' || !('thread_spawn' in subagent))) {
    return { kind: 'none', inheritedSpan: null };
  }
  const spawnedAt = uuidV7Millis(meta?.['id']);
  if (spawnedAt === null) return { kind: 'unresolved', inheritedSpan: null };
  const line = lines.findIndex(entry => {
    if (entry?.type !== 'turn_context') return false;
    const issuedAt = uuidV7Millis(entry.payload?.['turn_id']);
    return issuedAt !== null && issuedAt >= spawnedAt;
  });
  if (line < 0) return { kind: 'unresolved', inheritedSpan: null };
  const preBoundary = lines.slice(0, line);
  const copyStart = preBoundary.findIndex(isInheritedSpanStart);
  const hasEvidence = copyStart >= 0 && preBoundary.slice(copyStart).some(isInheritedSpanEvidence);
  const inheritedSpan = hasEvidence ? { start: copyStart, end: line } : null;
  return { kind: 'resolved', line, inheritedSpan };
}
