import type { Database } from 'better-sqlite3';
import { discoverClaudeCodeLogs, parseClaudeCodeFile } from './claude-code.js';
import { maintainSessionTraceSummary } from '../trace-quality/summary.js';
import { eventSpeedExpr } from '../db/event-speed.js';
import { pricingRegistry, type UsageSpeed } from '../pricing/index.js';
import { attributeCostSources, previewCostSourceAttributions } from '../pricing/cost-provenance.js';
import { bucketsBill, ClaudeLineIndex, duplicateLineRows, ZERO_BUCKETS, type Buckets } from './claude-line-lineage.js';

export interface ClaudeUsageRepairOptions {
  /** Root of the Claude installation holding `projects/`. Defaults to `~/.claude`. */
  claudeDir?: string;
  /** Write corrections. When false (the default) the scan only reports. */
  apply?: boolean;
  excludePatterns?: string[];
}

export type ClaudeUsageRepairReport = {
  apply: boolean;
  files_scanned: number;
  rows_matched: number;
  rows_corrected: number;
  /** Of `rows_corrected`: rows zeroed because another row already bills the same producer line. */
  rows_deduplicated: number;
  /** Of `rows_corrected`: rows whose 1-hour cache-write part was filled in or changed. */
  rows_split_1h: number;
  rows_ambiguous: number;
  rows_without_transcript: number;
  sessions_resummarized: number;
  tokens_reclaimed: number;
  /** Net cost removed; negative when billing 1-hour cache writes at their rate raises it. */
  cost_reclaimed_usd: number;
};

interface StoredRow {
  id: number;
  event_id: string;
  session_id: string;
  tokens_in: number;
  tokens_out: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cache_write_1h_tokens: number;
  speed: UsageSpeed | null;
  cost_usd: number | null;
  cost_source: string | null;
  model: string | null;
  client_timestamp: string | null;
}

/**
 * Correct imported Claude Code rows that were billed once per content block
 * rather than once per assistant turn, and fill in the 1-hour part of their
 * cache writes where the transcript records it (rows imported before it was
 * read bill those writes at the 5-minute rate).
 *
 * The transcript is the authority: each file is re-parsed with the corrected
 * parser and the stored row for a given `event_id` is aligned to what that line
 * should have contributed. Rows are never deleted — a repeat line of a turn
 * keeps its event and loses only the usage it double-counted — so transcripts,
 * event history and tool-call projections are unaffected.
 *
 * A producer line is billed once however many rows hold it: a line stored
 * under both its uuid id and its positional id, or copied into a resumed
 * session's transcript, keeps one billing row and the rest are zeroed
 * (`rows_deduplicated`).
 *
 * Two classes of row are reported rather than touched, because neither has an
 * unambiguous source to repair from:
 *
 * - `rows_without_transcript`: the file they came from is gone. Event history
 *   outlives its transcripts, and a missing source is not evidence of anything.
 * - `rows_ambiguous`: transcripts disagree on what the `event_id` holds. A
 *   child-agent transcript embeds its parent's `sessionId`, and positional ids
 *   derive from (session, line index), so parent and child collide on the same
 *   line number. The id is the parent's once the child's line has a row of its
 *   own; until then the row may be the child's only record, and correcting it
 *   from the parent would drop the child's tokens.
 */
export function repairClaudeImportUsage(
  db: Database,
  options: ClaudeUsageRepairOptions = {},
): ClaudeUsageRepairReport {
  const apply = options.apply === true;
  const report: ClaudeUsageRepairReport = {
    apply,
    files_scanned: 0,
    rows_matched: 0,
    rows_corrected: 0,
    rows_deduplicated: 0,
    rows_split_1h: 0,
    rows_ambiguous: 0,
    rows_without_transcript: 0,
    sessions_resummarized: 0,
    tokens_reclaimed: 0,
    cost_reclaimed_usd: 0,
  };

  // WHY: Collect all candidate IDs first so record order cannot decide which transcript owns an
  // event.
  const index = new ClaudeLineIndex();
  for (const filePath of discoverClaudeCodeLogs(options.claudeDir, {
    excludePatterns: options.excludePatterns,
  })) {
    report.files_scanned++;
    let parsed;
    try {
      parsed = parseClaudeCodeFile(filePath);
    } catch {
      continue; // WHY: An unreadable transcript cannot establish that its stored rows are wrong.
    }
    index.add(filePath, parsed);
  }

  const rows = readStoredRows(db, apply);
  const storedRows = new Map(rows.map(row => [row.event_id, row]));
  const corrections = index.corrections(storedRows);
  const { duplicates, unresolved } = duplicateLineRows(index, storedRows, corrections);

  const pending: Array<{ row: StoredRow; corrected: Buckets; cost: number | null }> = [];
  const touchedSessions = new Set<string>();

  for (const row of rows) {
    const hasUsage = rowHasUsage(row);
    if (unresolved.has(row.event_id)) {
      if (hasUsage) report.rows_ambiguous++;
      continue;
    }
    const duplicate = duplicates.has(row.event_id);
    const corrected = duplicate ? ZERO_BUCKETS : corrections.get(row.event_id);
    if (corrected === undefined) {
      if (hasUsage) report.rows_without_transcript++;
      continue;
    }
    if (corrected === null) {
      if (hasUsage) report.rows_ambiguous++;
      continue;
    }
    report.rows_matched++;

    const stored: Buckets = [
      row.tokens_in, row.tokens_out, row.cache_read_tokens, row.cache_write_tokens, row.cache_write_1h_tokens,
    ];
    if (corrected.every((value, index) => value === stored[index])) continue;

    const zeroed = corrected.every(value => value === 0);
    const cost = zeroed ? 0 : correctedCost(row, corrected);

    report.rows_corrected++;
    if (duplicate) report.rows_deduplicated++;
    if (corrected[4] !== stored[4]) report.rows_split_1h++;
    // WHY: The hour-long writes are already part of the total cache-write bucket.
    report.tokens_reclaimed += stored.slice(0, 4).reduce((sum, value, index) => sum + (value - corrected[index]), 0);
    report.cost_reclaimed_usd += (row.cost_usd ?? 0) - (cost ?? 0);
    pending.push({ row, corrected, cost });
    touchedSessions.add(row.session_id);
  }

  report.sessions_resummarized = touchedSessions.size;
  report.cost_reclaimed_usd = Math.round(report.cost_reclaimed_usd * 1e10) / 1e10;

  if (apply && pending.length > 0) {
    const updateRow = db.prepare(`
      UPDATE events
      SET tokens_in = ?, tokens_out = ?, cache_read_tokens = ?, cache_write_tokens = ?, cache_write_1h_tokens = ?,
          cost_usd = ?
      WHERE id = ?
    `);
    const run = db.transaction(() => {
      for (const { row, corrected, cost } of pending) {
        updateRow.run(corrected[0], corrected[1], corrected[2], corrected[3], corrected[4], cost, row.id);
      }
    });
    run();

    // WHY: Trace summaries cache token and cost totals and must reflect the same repair.
    for (const sessionId of touchedSessions) {
      maintainSessionTraceSummary(sessionId, db);
    }
  }

  return report;
}

function readStoredRows(db: Database, apply: boolean): StoredRow[] {
  return db.transaction(() => {
    // WHY: Infer the label before changing usage, while a legacy estimate still matches its rate.
    if (apply) attributeCostSources(db);
    const inferred = apply ? undefined : previewCostSourceAttributions(db).byRowId;
    const rows = db.prepare(`
      SELECT id, event_id, session_id, tokens_in, tokens_out, cache_read_tokens,
             cache_write_tokens, cache_write_1h_tokens, ${eventSpeedExpr(db)} AS speed, cost_usd, cost_source, model, client_timestamp
      FROM events
      WHERE source = 'import' AND agent_type = 'claude_code' AND event_id IS NOT NULL
    `).all() as StoredRow[];
    if (inferred) {
      for (const row of rows) row.cost_source ??= inferred.get(row.id) ?? null;
    }
    return rows;
  })();
}

function correctedCost(row: StoredRow, corrected: Buckets): number | null {
  if (row.cost_source !== 'estimated' || !row.model) return row.cost_usd;
  return pricingRegistry.calculate(row.model, {
    input: corrected[0],
    output: corrected[1],
    cacheRead: corrected[2],
    cacheWrite: corrected[3],
    cacheWrite1h: corrected[4],
    speed: row.speed,
  }, row.client_timestamp) ?? row.cost_usd;
}

function rowHasUsage(row: StoredRow): boolean {
  return bucketsBill([row.tokens_in, row.tokens_out, row.cache_read_tokens, row.cache_write_tokens, row.cache_write_1h_tokens]);
}
