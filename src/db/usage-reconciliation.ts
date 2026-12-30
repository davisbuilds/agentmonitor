import type { Database } from 'better-sqlite3';

const GUARDIAN_OTEL_WINDOW_SECONDS = 5;

export interface GuardianReviewOverlapRow {
  session_id: string;
  client_timestamp?: string | null;
  model?: string | null;
  tokens_in?: number | null;
  tokens_out?: number | null;
  cache_read_tokens?: number | null;
  cache_write_tokens?: number | null;
}

export function isGuardianReviewMetadata(metadata: unknown): boolean {
  if (!metadata) return false;
  if (typeof metadata === 'string') {
    try {
      const parsed: unknown = JSON.parse(metadata);
      return !!parsed && typeof parsed === 'object' && (parsed as Record<string, unknown>)._usage_source === 'guardian_review';
    } catch {
      return false;
    }
  }
  return typeof metadata === 'object' && (metadata as Record<string, unknown>)._usage_source === 'guardian_review';
}

export function usageMetricPresenceCondition(alias: string): string {
  return `(
    COALESCE(${alias}.cost_usd, 0) > 0
    OR COALESCE(${alias}.tokens_in, 0) > 0
    OR COALESCE(${alias}.tokens_out, 0) > 0
    OR COALESCE(${alias}.cache_read_tokens, 0) > 0
    OR COALESCE(${alias}.cache_write_tokens, 0) > 0
  )`;
}

export function usageTimestampExpression(alias: string): string {
  return `datetime(COALESCE(${alias}.client_timestamp, ${alias}.created_at))`;
}

/**
 * Excludes imported rows without a source timestamp so DB import time (`created_at`)
 * is never treated as the event instant while keeping expression indexes active.
 */
export function hasReliableUsageTimestampCondition(alias = ''): string {
  const column = (name: string) => (alias ? `${alias}.${name}` : name);
  return `(${column('client_timestamp')} IS NOT NULL OR ${column('source')} IS NULL OR ${column('source')} != 'import')`;
}

export function nonGuardianReviewUsageCondition(alias: string): string {
  return `(${alias}.agent_type != 'codex' OR COALESCE(CASE WHEN json_valid(${alias}.metadata) THEN json_extract(${alias}.metadata, '$._usage_source') END, '') != 'guardian_review')`;
}

export function crossSessionGuardianOverlapCondition(alias: string): string {
  const window = `${GUARDIAN_OTEL_WINDOW_SECONDS} seconds`;
  return `(
    ${alias}.agent_type = 'codex'
    AND EXISTS (
      SELECT 1
      FROM events imported_usage
      WHERE ${usageTimestampExpression('imported_usage')}
          >= datetime(${usageTimestampExpression(alias)}, '-${window}')
        AND ${usageTimestampExpression('imported_usage')}
          <= datetime(${usageTimestampExpression(alias)}, '+${window}')
        AND (imported_usage.source IS NULL OR imported_usage.source != 'benchmark')
        AND +imported_usage.agent_type = 'codex'
        AND +imported_usage.source = 'import'
        AND imported_usage.session_id != ${alias}.session_id
        AND imported_usage.client_timestamp IS NOT NULL
        AND ${usageMetricPresenceCondition('imported_usage')}
        AND COALESCE(imported_usage.model, '') = COALESCE(${alias}.model, '')
        AND COALESCE(imported_usage.tokens_in, 0) = COALESCE(${alias}.tokens_in, 0)
        AND COALESCE(imported_usage.tokens_out, 0) = COALESCE(${alias}.tokens_out, 0)
        AND COALESCE(imported_usage.cache_read_tokens, 0) = COALESCE(${alias}.cache_read_tokens, 0)
        AND COALESCE(imported_usage.cache_write_tokens, 0) = COALESCE(${alias}.cache_write_tokens, 0)
        AND json_valid(imported_usage.metadata)
        AND json_extract(imported_usage.metadata, '$._usage_source') = 'guardian_review'
    )
  )`;
}

/**
 * An OTEL usage row the session's import already covers: the import holds
 * usage for the same session and agent at or after the row's time (excluding
 * parent-attached guardian sidecar rows, which never cover the parent's own
 * thread requests), or a cross-session parent guardian_review row matches this
 * Codex OTEL row. Import is authoritative for every source that has one
 * (Claude transcripts, Codex rollouts); OTEL fills the live tail the import
 * has not reached yet. A Codex OTEL row is dated at its request, and a metric
 * row at the start of the interval it covers, so a point exported after the
 * last imported request is still covered when its interval began before it.
 */
export function overlappingOtelUsageCondition(alias: string): string {
  return `(
    ${alias}.source = 'otel'
    AND ${usageMetricPresenceCondition(alias)}
    AND (
      EXISTS (
        SELECT 1
        FROM events imported_usage
        WHERE imported_usage.session_id = ${alias}.session_id
          AND imported_usage.agent_type = ${alias}.agent_type
          AND imported_usage.source = 'import'
          AND imported_usage.client_timestamp IS NOT NULL
          AND ${usageMetricPresenceCondition('imported_usage')}
          AND ${usageTimestampExpression('imported_usage')} >= ${usageTimestampExpression(alias)}
          AND ${nonGuardianReviewUsageCondition('imported_usage')}
      )
      OR ${crossSessionGuardianOverlapCondition(alias)}
    )
  )`;
}

export function findCrossSessionGuardianOtelSessions(
  db: Database,
  row: GuardianReviewOverlapRow,
): string[] {
  if (!row.client_timestamp) return [];
  const tokensIn = row.tokens_in ?? 0;
  const tokensOut = row.tokens_out ?? 0;
  const cacheRead = row.cache_read_tokens ?? 0;
  const cacheWrite = row.cache_write_tokens ?? 0;
  if (tokensIn <= 0 && tokensOut <= 0 && cacheRead <= 0 && cacheWrite <= 0) return [];
  const window = `${GUARDIAN_OTEL_WINDOW_SECONDS} seconds`;
  const matches = db.prepare(`
    SELECT DISTINCT o.session_id
    FROM events o
    WHERE ${usageTimestampExpression('o')} >= datetime(@timestamp, '-${window}')
      AND ${usageTimestampExpression('o')} <= datetime(@timestamp, '+${window}')
      AND (o.source IS NULL OR o.source != 'benchmark')
      AND +o.agent_type = 'codex'
      AND +o.source = 'otel'
      AND o.session_id != @session_id
      AND ${usageMetricPresenceCondition('o')}
      AND COALESCE(o.model, '') = COALESCE(@model, '')
      AND COALESCE(o.tokens_in, 0) = @tokens_in
      AND COALESCE(o.tokens_out, 0) = @tokens_out
      AND COALESCE(o.cache_read_tokens, 0) = @cache_read_tokens
      AND COALESCE(o.cache_write_tokens, 0) = @cache_write_tokens
  `).all({
    session_id: row.session_id,
    timestamp: row.client_timestamp,
    model: row.model ?? '',
    tokens_in: tokensIn,
    tokens_out: tokensOut,
    cache_read_tokens: cacheRead,
    cache_write_tokens: cacheWrite,
  }) as Array<{ session_id: string }>;
  return matches.map(m => m.session_id);
}

export function excludeOverlappingOtelUsageCondition(alias: string): string {
  return `NOT ${overlappingOtelUsageCondition(alias)}`;
}

/**
 * Keep batch-imported benchmark rows (source='benchmark') out of an event-level
 * aggregate. A NULL source predates the column default and is never a benchmark
 * row, so it is retained. Used by the Monitor stats aggregates, which — unlike
 * the v2 usage layer's buildUsageFilterState — have no opt-in and always exclude
 * benchmark, because the Monitor is the live-activity view.
 */
export function excludeBenchmarkUsageCondition(alias: string): string {
  return `(${alias}.source IS NULL OR ${alias}.source != 'benchmark')`;
}
