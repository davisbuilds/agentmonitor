import path from 'node:path';
import type { Database } from 'better-sqlite3';
import {
  eventIdExists,
  insertEvent,
  markStatsDirty,
  resolveEventGitBranch,
  truncateEventMetadata,
} from '../db/queries.js';
import type { CostSource } from '../pricing/cost-provenance.js';
import { eventSpeedExpr } from '../db/event-speed.js';
import { pricingRegistry, type UsageSpeed } from '../pricing/index.js';
import { maintainSessionTraceSummary } from '../trace-quality/summary.js';
import { decodeClaudeChildAgent } from '../parser/shared-decoders.js';
import type { ParsedImportEvent } from './claude-code.js';
import { sameCost } from './codex-reconcile.js';
import { bucketsBill, claudeCopiesBilledElsewhere, isUuidId, usageBuckets } from './claude-line-lineage.js';
import { applySessionModes, getImportState, setImportState } from './shared.js';
import { claudeFileSourcePrefix } from './source-ref.js';

interface StoredClaudeRow {
  id: number;
  event_id: string | null;
  session_id: string;
  source_ref: string | null;
  event_type: string;
  tool_name: string | null;
  status: string;
  tokens_in: number;
  tokens_out: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cache_write_1h_tokens: number;
  speed: UsageSpeed | null;
  model: string | null;
  cost_usd: number | null;
  cost_source: CostSource | null;
  project: string | null;
  branch: string | null;
  duration_ms: number | null;
  client_timestamp: string | null;
  metadata: string;
}

export interface ClaudeReconcileOptions {
  fileHash: string;
  fileSize: number;
  fileMtime: string | null;
  parserVersion: number;
  dryRun?: boolean;
  ownsLegacyIdentity?: boolean;
  excludePatterns?: string[];
}

export interface ClaudeReconcileResult {
  imported: number;
  refreshed: number;
  removed: number;
  duplicates: number;
}

function effectiveCost(
  event: ParsedImportEvent,
  existing?: StoredClaudeRow,
): { costUsd: number | null; costSource: CostSource | null } {
  if (event.cost_usd !== undefined && event.cost_usd !== null) {
    return { costUsd: event.cost_usd, costSource: event.cost_source ?? 'reported' };
  }
  if (existing?.cost_source === 'reported' && existing.cost_usd !== null) {
    return { costUsd: existing.cost_usd, costSource: 'reported' };
  }
  const hasUsage = event.tokens_in > 0
    || event.tokens_out > 0
    || (event.cache_read_tokens ?? 0) > 0
    || (event.cache_write_tokens ?? 0) > 0;
  if (event.model && hasUsage) {
    const estimated = pricingRegistry.calculate(event.model, {
      input: event.tokens_in,
      output: event.tokens_out,
      cacheRead: event.cache_read_tokens,
      cacheWrite: event.cache_write_tokens,
      cacheWrite1h: event.cache_write_1h_tokens,
      speed: event.speed,
    }, event.client_timestamp);
    if (estimated !== null) return { costUsd: estimated, costSource: 'estimated' };
  }
  return { costUsd: null, costSource: null };
}

function claudeRowMatches(
  row: StoredClaudeRow,
  event: ParsedImportEvent,
  metadataValue: string,
  cost: { costUsd: number | null; costSource: CostSource | null },
  nextProject: string | null,
  nextBranch: string | null,
): boolean {
  return row.event_id === (event.event_id ?? row.event_id)
    && row.source_ref === (event.source_ref ?? null)
    && row.event_type === event.event_type
    && row.tool_name === (event.tool_name ?? null)
    && row.status === event.status
    && row.tokens_in === event.tokens_in
    && row.tokens_out === event.tokens_out
    && row.cache_read_tokens === (event.cache_read_tokens ?? 0)
    && row.cache_write_tokens === (event.cache_write_tokens ?? 0)
    && row.cache_write_1h_tokens === (event.cache_write_1h_tokens ?? 0)
    && row.speed === (event.speed ?? null)
    && row.model === (event.model ?? null)
    && sameCost(row.cost_usd, cost.costUsd)
    && row.cost_source === cost.costSource
    && row.project === nextProject
    && row.branch === nextBranch
    && row.duration_ms === (event.duration_ms ?? null)
    && row.client_timestamp === (event.client_timestamp ?? null)
    && row.metadata === metadataValue;
}

export function reconcileClaudeImportFile(
  db: Database,
  filePath: string,
  events: ParsedImportEvent[],
  options: ClaudeReconcileOptions,
): ClaudeReconcileResult {
  const dryRun = options.dryRun === true;
  const sourcePrefix = claudeFileSourcePrefix(filePath);
  const sourceLike = `${sourcePrefix}%`;
  const fileBasename = path.basename(filePath, '.jsonl');
  const isChildAgent = decodeClaudeChildAgent(fileBasename) !== null;
  const ownsLegacyIdentity = options.ownsLegacyIdentity
    ?? (events.length > 0 && !isChildAgent && fileBasename === events[0].session_id);

  const uniqueEvents: ParsedImportEvent[] = [];
  const seenEventIds = new Set<string>();
  const sessionIds = new Set<string>();
  for (const event of events) {
    if (event.event_id) {
      if (seenEventIds.has(event.event_id)) continue;
      seenEventIds.add(event.event_id);
    }
    uniqueEvents.push(event);
    sessionIds.add(event.session_id);
  }
  if (sessionIds.size === 0 && !isChildAgent) {
    sessionIds.add(fileBasename);
  }

  const branchByKey = new Map<string, string | null>();
  if (!dryRun) {
    for (const event of uniqueEvents) {
      if (event.branch || !event.project) continue;
      const key = `${event.project}\0${event.client_timestamp ?? ''}`;
      if (!branchByKey.has(key)) {
        branchByKey.set(key, resolveEventGitBranch(event));
      }
    }
  }

  const hasEventsTable = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'events'",
  ).get() !== undefined;
  if (!hasEventsTable) {
    return { imported: uniqueEvents.length, refreshed: 0, removed: 0, duplicates: 0 };
  }

  const hasSourceRef = db.prepare(
    "SELECT 1 FROM pragma_table_info('events') WHERE name = 'source_ref'",
  ).get() !== undefined;
  const sourceRefExpr = hasSourceRef ? 'source_ref' : 'NULL AS source_ref';

  if (uniqueEvents.length === 0 && hasSourceRef) {
    const hasImportStateTable = db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'import_state'",
    ).get() !== undefined;
    const previouslyImported = !hasImportStateTable || getImportState(filePath, db) !== undefined;
    if (previouslyImported) {
      const priorSessions = db.prepare(`
        SELECT DISTINCT session_id
        FROM events
        WHERE agent_type = 'claude_code' AND source = 'import' AND source_ref LIKE ?
      `).all(sourceLike) as Array<{ session_id: string }>;
      for (const row of priorSessions) {
        sessionIds.add(row.session_id);
      }
    }
  }

  const selectSessionRows = db.prepare(`
    SELECT id, event_id, session_id, ${sourceRefExpr}, event_type, tool_name, status,
           COALESCE(tokens_in, 0) AS tokens_in,
           COALESCE(tokens_out, 0) AS tokens_out,
           COALESCE(cache_read_tokens, 0) AS cache_read_tokens,
           COALESCE(cache_write_tokens, 0) AS cache_write_tokens,
           COALESCE(cache_write_1h_tokens, 0) AS cache_write_1h_tokens,
           ${eventSpeedExpr(db)} AS speed, model, cost_usd, cost_source, project, branch, duration_ms,
           client_timestamp, metadata
    FROM events
    WHERE session_id = ? AND agent_type = 'claude_code' AND source = 'import'
  `);
  const findGlobalEventById = db.prepare(
    `SELECT id, session_id, ${sourceRefExpr} FROM events WHERE event_id = ?`,
  );

  const runBody = (): ClaudeReconcileResult => {
    const ownedRows: StoredClaudeRow[] = [];
    const legacyRows: StoredClaudeRow[] = [];
    for (const sessionId of sessionIds) {
      const rows = selectSessionRows.all(sessionId) as StoredClaudeRow[];
      for (const row of rows) {
        if (row.source_ref !== null) {
          if (row.source_ref.startsWith(sourcePrefix)) ownedRows.push(row);
        } else {
          legacyRows.push(row);
        }
      }
    }

    const ownedByEventId = new Map<string, StoredClaudeRow>();
    const ownedBySourceRef = new Map<string, StoredClaudeRow>();
    for (const row of ownedRows) {
      if (row.event_id) ownedByEventId.set(row.event_id, row);
      if (row.source_ref) ownedBySourceRef.set(row.source_ref, row);
    }
    const legacyByEventId = new Map<string, StoredClaudeRow>();
    for (const row of legacyRows) {
      if (row.event_id) legacyByEventId.set(row.event_id, row);
    }

    const claimedRowIds = new Set<number>();
    const matchedByEvent = new Map<ParsedImportEvent, StoredClaudeRow>();

    for (const event of uniqueEvents) {
      if (!event.event_id) continue;
      const hit = ownedByEventId.get(event.event_id) ?? legacyByEventId.get(event.event_id);
      if (hit && !claimedRowIds.has(hit.id)) {
        claimedRowIds.add(hit.id);
        matchedByEvent.set(event, hit);
      }
    }

    for (const event of uniqueEvents) {
      if (matchedByEvent.has(event) || !event.source_ref) continue;
      const hit = ownedBySourceRef.get(event.source_ref);
      if (hit && !claimedRowIds.has(hit.id)) {
        claimedRowIds.add(hit.id);
        matchedByEvent.set(event, hit);
      }
    }

    if (ownsLegacyIdentity) {
      for (const event of uniqueEvents) {
        if (matchedByEvent.has(event) || !event.legacy_event_id) continue;
        const hit = legacyByEventId.get(event.legacy_event_id);
        if (hit && !claimedRowIds.has(hit.id)) {
          claimedRowIds.add(hit.id);
          matchedByEvent.set(event, hit);
        }
      }
    }

    const restoring = [...matchedByEvent]
      .filter(([event, row]) => isUuidId(event.event_id)
        && bucketsBill(usageBuckets(event))
        && !bucketsBill(usageBuckets(row)))
      .map(([event]) => event.event_id!);
    // WHY: The usage repair zeroes a copy of a line another row already bills, and leaves copies it
    // cannot rank as stored; writing parsed usage onto either would bill the line twice.
    const billedElsewhere = claudeCopiesBilledElsewhere(db, filePath, events, restoring, options.excludePatterns);

    const staleRows = ownedRows.filter(row => !claimedRowIds.has(row.id));
    const staleRowIds = new Set(staleRows.map(row => row.id));
    const touchedSessions = new Set<string>();

    if (!dryRun && staleRows.length > 0) {
      const deleteRow = db.prepare(`
        DELETE FROM events
        WHERE id = ? AND session_id = ? AND agent_type = 'claude_code' AND source = 'import'
          AND source_ref LIKE ?
      `);
      for (const row of staleRows) {
        deleteRow.run(row.id, row.session_id, sourceLike);
        touchedSessions.add(row.session_id);
      }
    }

    const updateRow = dryRun ? undefined : db.prepare(`
      UPDATE events
      SET event_id = @eventId,
          source_ref = @sourceRef,
          event_type = @eventType,
          tool_name = @toolName,
          status = @status,
          tokens_in = @tokensIn,
          tokens_out = @tokensOut,
          cache_read_tokens = @cacheRead,
          cache_write_tokens = @cacheWrite,
          cache_write_1h_tokens = @cacheWrite1h,
          speed = @speed,
          model = @model,
          cost_usd = @costUsd,
          cost_source = @costSource,
          project = @project,
          branch = @branch,
          duration_ms = @durationMs,
          client_timestamp = @clientTimestamp,
          metadata = @metadata,
          payload_truncated = @truncated
      WHERE id = @id AND session_id = @sessionId AND agent_type = 'claude_code' AND source = 'import'
    `);

    let imported = 0;
    let refreshed = 0;
    const removed = staleRows.length;
    let duplicates = 0;

    const hasForeignCollision = (eventId: string, ignoreRowId?: number): boolean => {
      const found = findGlobalEventById.get(eventId) as { id: number; session_id: string; source_ref: string | null } | undefined;
      if (!found) return false;
      if (ignoreRowId !== undefined && found.id === ignoreRowId) return false;
      if (dryRun && staleRowIds.has(found.id)) return false;
      return true;
    };

    for (const event of uniqueEvents) {
      const existing = matchedByEvent.get(event);
      if (existing) {
        if (event.event_id && event.event_id !== existing.event_id && hasForeignCollision(event.event_id, existing.id)) {
          duplicates++;
          continue;
        }
        const keepUsage = existing.event_id !== null && billedElsewhere.has(existing.event_id);
        const target: ParsedImportEvent = keepUsage ? {
          ...event,
          tokens_in: existing.tokens_in,
          tokens_out: existing.tokens_out,
          cache_read_tokens: existing.cache_read_tokens,
          cache_write_tokens: existing.cache_write_tokens,
          cache_write_1h_tokens: existing.cache_write_1h_tokens,
        } : event;
        const meta = truncateEventMetadata(event.metadata);
        const cost = keepUsage
          ? { costUsd: existing.cost_usd, costSource: existing.cost_source }
          : effectiveCost(event, existing);
        const nextProject = event.project ?? existing.project;
        const nextBranch = event.branch ?? existing.branch;
        if (!claudeRowMatches(existing, target, meta.value, cost, nextProject, nextBranch)) {
          if (!dryRun) {
            updateRow!.run({
              id: existing.id,
              sessionId: existing.session_id,
              eventId: event.event_id ?? existing.event_id,
              sourceRef: event.source_ref ?? null,
              eventType: event.event_type,
              toolName: event.tool_name ?? null,
              status: event.status,
              tokensIn: target.tokens_in,
              tokensOut: target.tokens_out,
              cacheRead: target.cache_read_tokens ?? 0,
              cacheWrite: target.cache_write_tokens ?? 0,
              cacheWrite1h: target.cache_write_1h_tokens ?? 0,
              speed: event.speed ?? null,
              model: event.model ?? null,
              costUsd: cost.costUsd,
              costSource: cost.costSource,
              project: nextProject,
              branch: nextBranch,
              durationMs: event.duration_ms ?? null,
              clientTimestamp: event.client_timestamp ?? null,
              metadata: meta.value,
              truncated: meta.truncated ? 1 : 0,
            });
            touchedSessions.add(existing.session_id);
          }
          refreshed++;
        }
        duplicates++;
        continue;
      }

      if (event.event_id && hasForeignCollision(event.event_id)) {
        duplicates++;
        continue;
      }
      if (ownsLegacyIdentity && event.legacy_event_id && eventIdExists(event.legacy_event_id, db)) {
        duplicates++;
        continue;
      }
      if (dryRun) {
        imported++;
        continue;
      }
      const branchKey = event.project ? `${event.project}\0${event.client_timestamp ?? ''}` : '';
      const gitBranch = event.branch ? null : (branchByKey.get(branchKey) ?? null);
      const inserted = insertEvent(event, { gitBranch, db });
      if (inserted) {
        imported++;
        touchedSessions.add(event.session_id);
      } else {
        duplicates++;
      }
    }

    if (!dryRun) {
      for (const sessionId of touchedSessions) {
        maintainSessionTraceSummary(sessionId, db);
      }
      applySessionModes(uniqueEvents, db);
      setImportState(
        filePath,
        options.fileHash,
        options.fileSize,
        options.fileMtime,
        'claude-code',
        imported,
        db,
        options.parserVersion,
      );
    }

    return { imported, refreshed, removed, duplicates };
  };

  const result = dryRun ? runBody() : db.transaction(runBody)();
  if (!dryRun && (result.imported > 0 || result.refreshed > 0 || result.removed > 0)) {
    markStatsDirty();
  }
  return result;
}
