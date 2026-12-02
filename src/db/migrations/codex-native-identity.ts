import fs from 'node:fs';
import path from 'node:path';
import type { Database } from 'better-sqlite3';
import { isOpenLiveStatus } from '../../contracts/session-lifecycle.js';
import { sessionTraceId } from '../../trace-quality/summary.js';
import { createCodexRolloutInventory } from '../../util/codex-rollout-history.js';
import {
  extractCodexRolloutUuid,
  isCodexUuid,
  normalizeCodexSessionId,
} from '../../util/codex-session-id.js';
import { parseStoredTimestamp } from '../../util/local-day.js';

export interface CodexIdentityMigrationStats {
  rolloutsMergedIntoTwin: number;
  rolloutsRenamed: number;
  duplicateRolloutsRemoved: number;
  rolloutsSkipped: number;
  eventsDeleted: number;
  eventsRekeyed: number;
  sessionsDeleted: number;
  sessionsRekeyed: number;
  summariesInvalidated: number;
}

interface BrowsingSessionMigrationRow {
  id: string;
  project: string | null;
  agent: string;
  first_message: string | null;
  title: string | null;
  cwd: string | null;
  started_at: string | null;
  ended_at: string | null;
  message_count: number;
  user_message_count: number;
  parent_session_id: string | null;
  relationship_type: string | null;
  live_status: string | null;
  last_item_at: string | null;
  integration_mode: string | null;
  fidelity: string | null;
  capabilities_json: string | null;
  file_path: string | null;
  file_size: number | null;
  file_hash: string | null;
  context_used_tokens: number | null;
  context_window_tokens: number | null;
  project_identity: string | null;
  skill_context_capabilities_json: string | null;
}

interface RolloutEventRow {
  id: number;
  session_id: string;
  event_type: string;
  tokens_in: number | null;
  tokens_out: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  cost_usd: number | null;
}

interface RolloutSessionRow {
  id: string;
  status: string;
  started_at: string | null;
  ended_at: string | null;
  last_event_at: string | null;
}

function hasTable(db: Database, name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

function hasColumn(db: Database, table: string, column: string): boolean {
  return db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column) !== undefined;
}

function compareTimestamp(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  const aMs = parseStoredTimestamp(a)?.getTime();
  const bMs = parseStoredTimestamp(b)?.getTime();
  if (aMs !== undefined && bMs !== undefined && aMs !== bMs) {
    return aMs < bMs ? -1 : 1;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

function earliestTimestamp(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return compareTimestamp(a, b) <= 0 ? a : b;
}

function latestTimestamp(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return compareTimestamp(a, b) >= 0 ? a : b;
}

function isLaterTimestamp(candidate: string | null, baseline: string | null): boolean {
  if (candidate === null) return false;
  if (baseline === null) return true;
  return compareTimestamp(candidate, baseline) > 0;
}

function compareRolloutWinner(a: BrowsingSessionMigrationRow, b: BrowsingSessionMigrationRow): number {
  if (a.message_count !== b.message_count) return b.message_count - a.message_count;
  const aLatest = a.ended_at ?? a.last_item_at ?? a.started_at;
  const bLatest = b.ended_at ?? b.last_item_at ?? b.started_at;
  const timeCmp = compareTimestamp(bLatest, aLatest);
  if (timeCmp !== 0) return timeCmp;
  const aReplacement = a.id.includes('_') ? 1 : 0;
  const bReplacement = b.id.includes('_') ? 1 : 0;
  if (aReplacement !== bReplacement) return aReplacement - bReplacement;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function normalizeParentId(parentId: string | null): string | null {
  if (parentId === null) return null;
  return normalizeCodexSessionId(parentId);
}

function isTranscriptBacked(row: BrowsingSessionMigrationRow): boolean {
  return row.integration_mode === 'codex-jsonl' || row.file_path !== null;
}

function resolveRolloutNativeUuid(row: BrowsingSessionMigrationRow): string | null {
  if (row.file_path && fs.existsSync(row.file_path)) {
    try {
      const entry = createCodexRolloutInventory([row.file_path]).byFilePath.get(path.resolve(row.file_path));
      if (entry?.sessionId && isCodexUuid(entry.sessionId)) {
        return entry.sessionId.toLowerCase();
      }
    } catch {
      // WHY: Unreadable or malformed archived transcripts must still fall back to filename identity.
    }
  }
  return extractCodexRolloutUuid(row.id);
}

function hasNonCanonicalId(rows: ReadonlyArray<{ id: string | null }>): boolean {
  for (const row of rows) {
    if (row.id && normalizeCodexSessionId(row.id) !== row.id) return true;
  }
  return false;
}

export function hasCodexIdentityRowsToMigrate(db: Database): boolean {
  if (hasTable(db, 'browsing_sessions')) {
    const browsingIds = db.prepare(`
      SELECT id FROM browsing_sessions
      WHERE agent = 'codex' AND (id LIKE 'rollout-%' OR id != lower(id))
    `).all() as Array<{ id: string }>;
    if (hasNonCanonicalId(browsingIds)) return true;

    if (hasColumn(db, 'browsing_sessions', 'parent_session_id')) {
      const parentIds = db.prepare(`
        SELECT parent_session_id AS id FROM browsing_sessions
        WHERE agent = 'codex' AND parent_session_id IS NOT NULL
          AND (parent_session_id LIKE 'rollout-%' OR parent_session_id != lower(parent_session_id))
      `).all() as Array<{ id: string | null }>;
      if (hasNonCanonicalId(parentIds)) return true;
    }
  }
  if (hasTable(db, 'tool_calls') && hasColumn(db, 'tool_calls', 'subagent_session_id')) {
    const subagentIds = db.prepare(`
      SELECT subagent_session_id AS id FROM tool_calls
      WHERE subagent_session_id IS NOT NULL
        AND (subagent_session_id LIKE 'rollout-%' OR subagent_session_id != lower(subagent_session_id))
    `).all() as Array<{ id: string | null }>;
    if (hasNonCanonicalId(subagentIds)) return true;
  }
  if (hasTable(db, 'events')) {
    const eventIds = db.prepare(`
      SELECT DISTINCT session_id AS id FROM events
      WHERE agent_type = 'codex' AND (session_id LIKE 'rollout-%' OR session_id != lower(session_id))
    `).all() as Array<{ id: string }>;
    if (hasNonCanonicalId(eventIds)) return true;
  }
  if (hasTable(db, 'sessions')) {
    const sessionIds = db.prepare(`
      SELECT id FROM sessions
      WHERE agent_type = 'codex' AND (id LIKE 'rollout-%' OR id != lower(id))
    `).all() as Array<{ id: string }>;
    if (hasNonCanonicalId(sessionIds)) return true;
  }
  if (hasTable(db, 'session_trace_summary')) {
    const summaryIds = db.prepare(`
      SELECT session_id AS id FROM session_trace_summary
      WHERE agent_type = 'codex' AND (session_id LIKE 'rollout-%' OR session_id != lower(session_id))
    `).all() as Array<{ id: string }>;
    if (hasNonCanonicalId(summaryIds)) return true;
  }
  return false;
}

export function migrateCodexRolloutIdentity(db: Database): CodexIdentityMigrationStats {
  const stats: CodexIdentityMigrationStats = {
    rolloutsMergedIntoTwin: 0,
    rolloutsRenamed: 0,
    duplicateRolloutsRemoved: 0,
    rolloutsSkipped: 0,
    eventsDeleted: 0,
    eventsRekeyed: 0,
    sessionsDeleted: 0,
    sessionsRekeyed: 0,
    summariesInvalidated: 0,
  };

  const tables = {
    browsing: hasTable(db, 'browsing_sessions'),
    messages: hasTable(db, 'messages'),
    toolCalls: hasTable(db, 'tool_calls'),
    turns: hasTable(db, 'session_turns'),
    items: hasTable(db, 'session_items'),
    observations: hasTable(db, 'session_context_observations'),
    pins: hasTable(db, 'pinned_messages'),
    realizations: hasTable(db, 'session_expected_skill_realizations'),
    exportState: hasTable(db, 'trace_quality_export_state'),
    summaries: hasTable(db, 'session_trace_summary'),
    events: hasTable(db, 'events'),
    sessions: hasTable(db, 'sessions'),
    watchedFiles: hasTable(db, 'watched_files'),
    retiredAliases: hasTable(db, 'retired_session_aliases'),
  };

  const run = db.transaction(() => {
    const insertRetiredAlias = tables.retiredAliases
      ? db.prepare('INSERT OR IGNORE INTO retired_session_aliases (legacy_session_id, canonical_session_id) VALUES (?, ?)')
      : null;
    const resolvedAliases = new Map<string, string>();
    const recordRetiredAlias = (legacySessionId: string, canonicalSessionId: string): void => {
      if (legacySessionId === canonicalSessionId) return;
      resolvedAliases.set(legacySessionId, canonicalSessionId);
      insertRetiredAlias?.run(legacySessionId, canonicalSessionId);
    };
    const invalidatedSummaries = new Set<string>();
    const markSummaryStale = (sessionId: string): void => {
      if (!tables.summaries || invalidatedSummaries.has(sessionId)) return;
      const changes = db.prepare(`
        UPDATE session_trace_summary
        SET projection_version = 'stale:v33'
        WHERE session_id = ? AND projection_version != 'stale:v33'
      `).run(sessionId).changes;
      if (changes > 0) {
        invalidatedSummaries.add(sessionId);
        stats.summariesInvalidated += changes;
      }
    };

    if (tables.browsing && hasColumn(db, 'browsing_sessions', 'parent_session_id')) {
      const selectBrowserById = db.prepare('SELECT * FROM browsing_sessions WHERE id = ?');
      const selectWinnerMessageByOrdinal = tables.messages
        ? db.prepare('SELECT id FROM messages WHERE session_id = ? AND ordinal = ?')
        : null;
      const selectPinsBySession = tables.pins
        ? db.prepare('SELECT id, message_ordinal, created_at FROM pinned_messages WHERE session_id = ?')
        : null;
      const hasPinAtOrdinal = tables.pins
        ? db.prepare('SELECT 1 FROM pinned_messages WHERE session_id = ? AND message_ordinal = ? LIMIT 1')
        : null;
      const insertPinOrIgnore = tables.pins
        ? db.prepare('INSERT OR IGNORE INTO pinned_messages (session_id, message_id, message_ordinal, created_at) VALUES (?, ?, ?, ?)')
        : null;
      const deletePinById = tables.pins
        ? db.prepare('DELETE FROM pinned_messages WHERE id = ?')
        : null;
      const hasRealization = tables.realizations
        ? db.prepare('SELECT 1 FROM session_expected_skill_realizations WHERE session_id = ? LIMIT 1')
        : null;

      const rekeyChildTables = (fromId: string, toId: string): void => {
        if (tables.messages) {
          db.prepare('UPDATE messages SET session_id = ? WHERE session_id = ?').run(toId, fromId);
        }
        if (tables.toolCalls) {
          db.prepare('UPDATE tool_calls SET session_id = ? WHERE session_id = ?').run(toId, fromId);
          db.prepare('UPDATE tool_calls SET subagent_session_id = ? WHERE subagent_session_id = ?').run(toId, fromId);
        }
        db.prepare('UPDATE browsing_sessions SET parent_session_id = ? WHERE parent_session_id = ?')
          .run(toId, fromId);
        if (tables.turns) {
          db.prepare('UPDATE session_turns SET session_id = ? WHERE session_id = ?').run(toId, fromId);
        }
        if (tables.items) {
          db.prepare('UPDATE session_items SET session_id = ? WHERE session_id = ?').run(toId, fromId);
        }
        if (tables.observations) {
          db.prepare('UPDATE session_context_observations SET session_id = ? WHERE session_id = ?').run(toId, fromId);
        }
        if (tables.pins) {
          db.prepare('UPDATE OR IGNORE pinned_messages SET session_id = ? WHERE session_id = ?').run(toId, fromId);
          db.prepare('DELETE FROM pinned_messages WHERE session_id = ?').run(fromId);
        }
        if (tables.realizations) {
          db.prepare('UPDATE OR IGNORE session_expected_skill_realizations SET session_id = ? WHERE session_id = ?')
            .run(toId, fromId);
          db.prepare('DELETE FROM session_expected_skill_realizations WHERE session_id = ?').run(fromId);
        }
        if (tables.exportState) {
          db.prepare('UPDATE trace_quality_export_state SET local_trace_id = ? WHERE local_trace_id = ?')
            .run(sessionTraceId(toId), sessionTraceId(fromId));
        }
        if (tables.summaries) {
          db.prepare('DELETE FROM session_trace_summary WHERE session_id = ?').run(fromId);
          markSummaryStale(toId);
        }
      };

      const mergeSourceIntoTarget = (
        source: BrowsingSessionMigrationRow,
        target: BrowsingSessionMigrationRow,
        earliestStart: string | null,
      ): void => {
        const sourceWins = isTranscriptBacked(source) && !isTranscriptBacked(target)
          ? true
          : !isTranscriptBacked(source) && isTranscriptBacked(target)
            ? false
            : compareRolloutWinner(source, target) < 0;
        const primary = sourceWins ? source : target;
        const secondary = sourceWins ? target : source;
        const mergedStartedAt = earliestTimestamp(earliestStart, target.started_at);
        const mergedLastItemAt = latestTimestamp(primary.last_item_at, secondary.last_item_at);
        const keepSecondaryLive = secondary.live_status === 'live'
          && secondary.last_item_at !== null
          && isLaterTimestamp(secondary.last_item_at, primary.last_item_at);
        const mergedLiveStatus = keepSecondaryLive ? 'live' : primary.live_status;
        const mergedEndedAt = keepSecondaryLive
          ? null
          : (isOpenLiveStatus(primary.live_status) && primary.ended_at === null)
            ? null
            : latestTimestamp(primary.ended_at, secondary.ended_at);

        db.prepare(`
          UPDATE browsing_sessions SET
            integration_mode = ?,
            fidelity = ?,
            capabilities_json = ?,
            file_path = ?,
            file_size = ?,
            file_hash = ?,
            message_count = ?,
            user_message_count = ?,
            first_message = ?,
            title = ?,
            cwd = ?,
            project = ?,
            project_identity = ?,
            parent_session_id = ?,
            relationship_type = ?,
            context_used_tokens = ?,
            context_window_tokens = ?,
            skill_context_capabilities_json = ?,
            started_at = ?,
            last_item_at = ?,
            live_status = ?,
            ended_at = ?
          WHERE id = ?
        `).run(
          primary.integration_mode,
          primary.fidelity,
          primary.capabilities_json,
          primary.file_path,
          primary.file_size,
          primary.file_hash,
          primary.message_count,
          primary.user_message_count,
          primary.first_message ?? secondary.first_message,
          primary.title ?? secondary.title,
          primary.cwd ?? secondary.cwd,
          primary.project ?? secondary.project,
          primary.project_identity ?? secondary.project_identity,
          normalizeParentId(primary.parent_session_id ?? secondary.parent_session_id),
          primary.relationship_type ?? secondary.relationship_type,
          primary.context_used_tokens ?? secondary.context_used_tokens,
          primary.context_window_tokens ?? secondary.context_window_tokens,
          primary.skill_context_capabilities_json ?? secondary.skill_context_capabilities_json,
          mergedStartedAt,
          mergedLastItemAt,
          mergedLiveStatus,
          mergedEndedAt,
          target.id,
        );

        if (sourceWins) {
          if (tables.items) db.prepare('DELETE FROM session_items WHERE session_id = ?').run(target.id);
          if (tables.turns) db.prepare('DELETE FROM session_turns WHERE session_id = ?').run(target.id);
          if (tables.messages && db.prepare('SELECT 1 FROM messages WHERE session_id = ? LIMIT 1').get(source.id)) {
            if (tables.toolCalls) db.prepare('DELETE FROM tool_calls WHERE session_id = ?').run(target.id);
            db.prepare('DELETE FROM messages WHERE session_id = ?').run(target.id);
          }
          db.prepare('DELETE FROM browsing_sessions WHERE id = ?').run(source.id);
          rekeyChildTables(source.id, target.id);
        } else {
          if (selectPinsBySession && hasPinAtOrdinal && insertPinOrIgnore && deletePinById) {
            const sourcePins = selectPinsBySession.all(source.id) as Array<{
              id: number;
              message_ordinal: number;
              created_at: string;
            }>;
            for (const pin of sourcePins) {
              if (!hasPinAtOrdinal.get(target.id, pin.message_ordinal)) {
                const targetMsg = selectWinnerMessageByOrdinal?.get(target.id, pin.message_ordinal) as { id: number } | undefined;
                insertPinOrIgnore.run(target.id, targetMsg?.id ?? null, pin.message_ordinal, pin.created_at);
              }
              deletePinById.run(pin.id);
            }
          }
          if (tables.items) db.prepare('DELETE FROM session_items WHERE session_id = ?').run(source.id);
          if (tables.turns) db.prepare('DELETE FROM session_turns WHERE session_id = ?').run(source.id);
          if (tables.messages) {
            if (tables.toolCalls) db.prepare('DELETE FROM tool_calls WHERE session_id = ?').run(source.id);
            db.prepare('DELETE FROM messages WHERE session_id = ?').run(source.id);
          }
          if (tables.observations) db.prepare('DELETE FROM session_context_observations WHERE session_id = ?').run(source.id);
          db.prepare('DELETE FROM browsing_sessions WHERE id = ?').run(source.id);
          rekeyChildTables(source.id, target.id);
        }
      };

      const uppercaseNativeRows = db.prepare(`
        SELECT * FROM browsing_sessions
        WHERE agent = 'codex' AND id NOT LIKE 'rollout-%' AND id != lower(id)
        ORDER BY id
      `).all() as BrowsingSessionMigrationRow[];
      for (const row of uppercaseNativeRows) {
        if (!isCodexUuid(row.id)) continue;
        const targetUuid = row.id.toLowerCase();
        const existingLower = selectBrowserById.get(targetUuid) as BrowsingSessionMigrationRow | undefined;
        if (existingLower) {
          mergeSourceIntoTarget(row, existingLower, row.started_at);
          stats.rolloutsMergedIntoTwin += 1;
        } else {
          db.prepare(`
            UPDATE browsing_sessions
            SET id = ?, parent_session_id = ?
            WHERE id = ?
          `).run(targetUuid, normalizeParentId(row.parent_session_id), row.id);
          rekeyChildTables(row.id, targetUuid);
          stats.rolloutsRenamed += 1;
        }
        recordRetiredAlias(row.id, targetUuid);
      }

      const rolloutRows = db.prepare(`
        SELECT * FROM browsing_sessions
        WHERE agent = 'codex' AND id LIKE 'rollout-%'
        ORDER BY id
      `).all() as BrowsingSessionMigrationRow[];

      const groups = new Map<string, BrowsingSessionMigrationRow[]>();
      for (const row of rolloutRows) {
        const targetUuid = resolveRolloutNativeUuid(row);
        if (!targetUuid) {
          stats.rolloutsSkipped += 1;
          continue;
        }
        const bucket = groups.get(targetUuid) ?? [];
        bucket.push(row);
        groups.set(targetUuid, bucket);
      }

      for (const [targetUuid, members] of groups) {
        members.sort(compareRolloutWinner);
        const winner = members[0]!;
        let earliestStart = winner.started_at;

        for (const loser of members.slice(1)) {
          earliestStart = earliestTimestamp(earliestStart, loser.started_at);

          if (selectPinsBySession && hasPinAtOrdinal && insertPinOrIgnore && deletePinById) {
            const loserPins = selectPinsBySession.all(loser.id) as Array<{
              id: number;
              message_ordinal: number;
              created_at: string;
            }>;
            for (const pin of loserPins) {
              if (!hasPinAtOrdinal.get(winner.id, pin.message_ordinal)) {
                const winnerMsg = selectWinnerMessageByOrdinal?.get(winner.id, pin.message_ordinal) as { id: number } | undefined;
                insertPinOrIgnore.run(targetUuid, winnerMsg?.id ?? null, pin.message_ordinal, pin.created_at);
              }
              deletePinById.run(pin.id);
            }
          }

          if (tables.realizations && hasRealization && hasRealization.get(loser.id)) {
            if (!hasRealization.get(winner.id) && !hasRealization.get(targetUuid)) {
              db.prepare('UPDATE session_expected_skill_realizations SET session_id = ? WHERE session_id = ?')
                .run(targetUuid, loser.id);
            } else {
              db.prepare('DELETE FROM session_expected_skill_realizations WHERE session_id = ?').run(loser.id);
            }
          }

          db.prepare('UPDATE browsing_sessions SET parent_session_id = ? WHERE parent_session_id = ?')
            .run(targetUuid, loser.id);
          if (tables.toolCalls) {
            db.prepare('UPDATE tool_calls SET subagent_session_id = ? WHERE subagent_session_id = ?')
              .run(targetUuid, loser.id);
            db.prepare('DELETE FROM tool_calls WHERE session_id = ?').run(loser.id);
          }
          if (tables.messages) {
            db.prepare('DELETE FROM messages WHERE session_id = ?').run(loser.id);
          }
          if (tables.items) {
            db.prepare('DELETE FROM session_items WHERE session_id = ?').run(loser.id);
          }
          if (tables.turns) {
            db.prepare('DELETE FROM session_turns WHERE session_id = ?').run(loser.id);
          }
          if (tables.observations) {
            db.prepare('DELETE FROM session_context_observations WHERE session_id = ?').run(loser.id);
          }
          if (tables.exportState) {
            db.prepare('UPDATE trace_quality_export_state SET local_trace_id = ? WHERE local_trace_id = ?')
              .run(sessionTraceId(targetUuid), sessionTraceId(loser.id));
          }
          if (tables.summaries) {
            db.prepare('DELETE FROM session_trace_summary WHERE session_id = ?').run(loser.id);
          }
          if (tables.watchedFiles && loser.file_path && loser.file_path !== winner.file_path) {
            db.prepare("UPDATE watched_files SET status = 'skipped' WHERE file_path = ? AND status = 'parsed'")
              .run(loser.file_path);
          }
          db.prepare('DELETE FROM browsing_sessions WHERE id = ?').run(loser.id);
          recordRetiredAlias(loser.id, targetUuid);
          stats.duplicateRolloutsRemoved += 1;
        }

        const nativeTwin = selectBrowserById.get(targetUuid) as BrowsingSessionMigrationRow | undefined;
        if (nativeTwin) {
          const mergedStartedAt = earliestTimestamp(earliestStart, nativeTwin.started_at);
          const mergedLastItemAt = latestTimestamp(winner.last_item_at, nativeTwin.last_item_at);
          const keepNativeLive = nativeTwin.live_status === 'live'
            && nativeTwin.last_item_at !== null
            && isLaterTimestamp(nativeTwin.last_item_at, winner.last_item_at);
          const mergedLiveStatus = keepNativeLive ? 'live' : winner.live_status;
          const mergedEndedAt = keepNativeLive
            ? null
            : (isOpenLiveStatus(winner.live_status) && winner.ended_at === null)
              ? null
              : latestTimestamp(winner.ended_at, nativeTwin.ended_at);

          db.prepare(`
            UPDATE browsing_sessions SET
              integration_mode = ?,
              fidelity = ?,
              capabilities_json = ?,
              file_path = ?,
              file_size = ?,
              file_hash = ?,
              message_count = ?,
              user_message_count = ?,
              first_message = ?,
              title = ?,
              cwd = ?,
              project = ?,
              project_identity = ?,
              parent_session_id = ?,
              relationship_type = ?,
              context_used_tokens = ?,
              context_window_tokens = ?,
              skill_context_capabilities_json = ?,
              started_at = ?,
              last_item_at = ?,
              live_status = ?,
              ended_at = ?
            WHERE id = ?
          `).run(
            winner.integration_mode,
            winner.fidelity,
            winner.capabilities_json,
            winner.file_path,
            winner.file_size,
            winner.file_hash,
            winner.message_count,
            winner.user_message_count,
            winner.first_message ?? nativeTwin.first_message,
            winner.title ?? nativeTwin.title,
            winner.cwd ?? nativeTwin.cwd,
            winner.project ?? nativeTwin.project,
            winner.project_identity ?? nativeTwin.project_identity,
            normalizeParentId(winner.parent_session_id ?? nativeTwin.parent_session_id),
            winner.relationship_type ?? nativeTwin.relationship_type,
            winner.context_used_tokens ?? nativeTwin.context_used_tokens,
            winner.context_window_tokens ?? nativeTwin.context_window_tokens,
            winner.skill_context_capabilities_json ?? nativeTwin.skill_context_capabilities_json,
            mergedStartedAt,
            mergedLastItemAt,
            mergedLiveStatus,
            mergedEndedAt,
            targetUuid,
          );

          if (tables.items) {
            db.prepare('DELETE FROM session_items WHERE session_id = ?').run(targetUuid);
          }
          if (tables.turns) {
            db.prepare('DELETE FROM session_turns WHERE session_id = ?').run(targetUuid);
          }
          if (tables.messages && db.prepare('SELECT 1 FROM messages WHERE session_id = ? LIMIT 1').get(winner.id)) {
            if (tables.toolCalls) {
              db.prepare('DELETE FROM tool_calls WHERE session_id = ?').run(targetUuid);
            }
            db.prepare('DELETE FROM messages WHERE session_id = ?').run(targetUuid);
          }
          db.prepare('DELETE FROM browsing_sessions WHERE id = ?').run(winner.id);
          stats.rolloutsMergedIntoTwin += 1;
        } else {
          db.prepare(`
            UPDATE browsing_sessions
            SET id = ?, started_at = ?, parent_session_id = ?
            WHERE id = ?
          `).run(targetUuid, earliestStart, normalizeParentId(winner.parent_session_id), winner.id);
          stats.rolloutsRenamed += 1;
        }

        if (tables.messages) {
          db.prepare('UPDATE messages SET session_id = ? WHERE session_id = ?').run(targetUuid, winner.id);
        }
        if (tables.toolCalls) {
          db.prepare('UPDATE tool_calls SET session_id = ? WHERE session_id = ?').run(targetUuid, winner.id);
          db.prepare('UPDATE tool_calls SET subagent_session_id = ? WHERE subagent_session_id = ?').run(targetUuid, winner.id);
        }
        db.prepare('UPDATE browsing_sessions SET parent_session_id = ? WHERE parent_session_id = ?')
          .run(targetUuid, winner.id);
        if (tables.turns) {
          db.prepare('UPDATE session_turns SET session_id = ? WHERE session_id = ?').run(targetUuid, winner.id);
        }
        if (tables.items) {
          db.prepare('UPDATE session_items SET session_id = ? WHERE session_id = ?').run(targetUuid, winner.id);
        }
        if (tables.observations) {
          db.prepare('UPDATE session_context_observations SET session_id = ? WHERE session_id = ?').run(targetUuid, winner.id);
        }
        if (tables.pins) {
          db.prepare('UPDATE OR IGNORE pinned_messages SET session_id = ? WHERE session_id = ?').run(targetUuid, winner.id);
          db.prepare('DELETE FROM pinned_messages WHERE session_id = ?').run(winner.id);
        }
        if (tables.realizations) {
          db.prepare('UPDATE OR IGNORE session_expected_skill_realizations SET session_id = ? WHERE session_id = ?')
            .run(targetUuid, winner.id);
          db.prepare('DELETE FROM session_expected_skill_realizations WHERE session_id = ?').run(winner.id);
        }
        if (tables.exportState) {
          db.prepare('UPDATE trace_quality_export_state SET local_trace_id = ? WHERE local_trace_id = ?')
            .run(sessionTraceId(targetUuid), sessionTraceId(winner.id));
        }
        if (tables.summaries) {
          db.prepare('DELETE FROM session_trace_summary WHERE session_id = ?').run(winner.id);
          markSummaryStale(targetUuid);
        }
        recordRetiredAlias(winner.id, targetUuid);
      }

      const codexParents = db.prepare(`
        SELECT id, parent_session_id FROM browsing_sessions
        WHERE agent = 'codex' AND parent_session_id IS NOT NULL
          AND (parent_session_id LIKE 'rollout-%' OR parent_session_id != lower(parent_session_id))
      `).all() as Array<{ id: string; parent_session_id: string }>;
      const updateParent = db.prepare('UPDATE browsing_sessions SET parent_session_id = ? WHERE id = ?');
      for (const row of codexParents) {
        const normalized = normalizeParentId(row.parent_session_id);
        if (normalized && normalized !== row.parent_session_id) {
          updateParent.run(normalized, row.id);
        }
      }
      if (tables.toolCalls && hasColumn(db, 'tool_calls', 'subagent_session_id')) {
        const subagentRows = db.prepare(`
          SELECT DISTINCT subagent_session_id FROM tool_calls
          WHERE subagent_session_id IS NOT NULL
            AND (subagent_session_id LIKE 'rollout-%' OR subagent_session_id != lower(subagent_session_id))
        `).all() as Array<{ subagent_session_id: string }>;
        const updateSubagent = db.prepare('UPDATE tool_calls SET subagent_session_id = ? WHERE subagent_session_id = ?');
        for (const row of subagentRows) {
          const normalized = normalizeCodexSessionId(row.subagent_session_id);
          if (normalized !== row.subagent_session_id) {
            updateSubagent.run(normalized, row.subagent_session_id);
          }
        }
      }
    }

    if (tables.events) {
      const deleteEvent = db.prepare('DELETE FROM events WHERE id = ?');
      const rekeyEvent = db.prepare('UPDATE events SET session_id = ? WHERE id = ?');

      const uppercaseEvents = db.prepare(`
        SELECT id, session_id
        FROM events
        WHERE agent_type = 'codex' AND session_id NOT LIKE 'rollout-%' AND session_id != lower(session_id)
        ORDER BY id
      `).all() as Array<{ id: number; session_id: string }>;
      for (const row of uppercaseEvents) {
        if (!isCodexUuid(row.session_id)) continue;
        const targetUuid = row.session_id.toLowerCase();
        rekeyEvent.run(targetUuid, row.id);
        stats.eventsRekeyed += 1;
        markSummaryStale(targetUuid);
      }

      const rolloutEvents = db.prepare(`
        SELECT id, session_id, event_type, tokens_in, tokens_out, cache_read_tokens, cache_write_tokens, cost_usd
        FROM events
        WHERE agent_type = 'codex' AND session_id LIKE 'rollout-%'
        ORDER BY id
      `).all() as RolloutEventRow[];

      const hasImportByTarget = new Map<string, boolean>();
      const checkImport = db.prepare(`
        SELECT 1 FROM events
        WHERE session_id = ? AND agent_type = 'codex' AND source = 'import'
        LIMIT 1
      `);

      for (const row of rolloutEvents) {
        const targetUuid = resolvedAliases.get(row.session_id) ?? extractCodexRolloutUuid(row.session_id);
        if (!targetUuid) continue;
        let hasImport = hasImportByTarget.get(targetUuid);
        if (hasImport === undefined) {
          hasImport = checkImport.get(targetUuid) !== undefined;
          hasImportByTarget.set(targetUuid, hasImport);
        }
        const zeroUsage = (row.tokens_in ?? 0) === 0
          && (row.tokens_out ?? 0) === 0
          && (row.cache_read_tokens ?? 0) === 0
          && (row.cache_write_tokens ?? 0) === 0
          && (row.cost_usd ?? 0) === 0;
        if (hasImport && row.event_type === 'response' && zeroUsage) {
          deleteEvent.run(row.id);
          stats.eventsDeleted += 1;
        } else {
          rekeyEvent.run(targetUuid, row.id);
          stats.eventsRekeyed += 1;
          markSummaryStale(targetUuid);
        }
      }
    }

    if (tables.sessions) {
      const nonCanonicalSessions = db.prepare(`
        SELECT id, status, started_at, ended_at, last_event_at
        FROM sessions
        WHERE agent_type = 'codex' AND (id LIKE 'rollout-%' OR id != lower(id))
        ORDER BY id
      `).all() as RolloutSessionRow[];
      const getSession = db.prepare('SELECT id, status, started_at, ended_at, last_event_at FROM sessions WHERE id = ?');
      const updateMergedSession = db.prepare(`
        UPDATE sessions SET status = ?, started_at = ?, last_event_at = ?, ended_at = ? WHERE id = ?
      `);
      const deleteSession = db.prepare('DELETE FROM sessions WHERE id = ?');
      const rekeySession = db.prepare('UPDATE sessions SET id = ? WHERE id = ?');

      for (const row of nonCanonicalSessions) {
        const targetUuid = resolvedAliases.get(row.id) ?? normalizeCodexSessionId(row.id);
        if (targetUuid === row.id) continue;
        const existing = getSession.get(targetUuid) as RolloutSessionRow | undefined;
        if (existing) {
          const startedAt = earliestTimestamp(existing.started_at, row.started_at);
          const lastEventAt = latestTimestamp(existing.last_event_at, row.last_event_at);
          const existingLatest = existing.last_event_at ?? existing.ended_at ?? existing.started_at;
          const rowLatest = row.last_event_at ?? row.ended_at ?? row.started_at;
          const cmp = compareTimestamp(rowLatest, existingLatest);
          const rowIsFresher = cmp > 0 || (cmp === 0 && row.status !== 'ended' && existing.status === 'ended');
          const status = rowIsFresher ? row.status : existing.status;
          const endedAt = status === 'ended'
            ? latestTimestamp(existing.ended_at, row.ended_at)
            : null;
          updateMergedSession.run(status, startedAt, lastEventAt, endedAt, targetUuid);
          deleteSession.run(row.id);
          stats.sessionsDeleted += 1;
        } else {
          rekeySession.run(targetUuid, row.id);
          stats.sessionsRekeyed += 1;
        }
      }
    }

    if (tables.summaries) {
      const remainingSummaries = db.prepare(`
        SELECT session_id FROM session_trace_summary
        WHERE agent_type = 'codex' AND (session_id LIKE 'rollout-%' OR session_id != lower(session_id))
        ORDER BY observation_count DESC, updated_at DESC, session_id ASC
      `).all() as Array<{ session_id: string }>;
      const hasSummary = db.prepare('SELECT 1 FROM session_trace_summary WHERE session_id = ? LIMIT 1');
      const hasBrowsing = tables.browsing
        ? db.prepare('SELECT 1 FROM browsing_sessions WHERE id = ? LIMIT 1')
        : null;
      const hasEvents = tables.events
        ? db.prepare('SELECT 1 FROM events WHERE session_id = ? LIMIT 1')
        : null;
      const deleteSummary = db.prepare('DELETE FROM session_trace_summary WHERE session_id = ?');
      const rekeySummary = db.prepare('UPDATE session_trace_summary SET session_id = ?, trace_id = ? WHERE session_id = ?');
      for (const row of remainingSummaries) {
        const targetUuid = resolvedAliases.get(row.session_id) ?? normalizeCodexSessionId(row.session_id);
        if (targetUuid === row.session_id) continue;
        recordRetiredAlias(row.session_id, targetUuid);
        const rebuildable = Boolean(hasBrowsing?.get(targetUuid) || hasEvents?.get(targetUuid));
        if (hasSummary.get(targetUuid)) {
          deleteSummary.run(row.session_id);
          if (rebuildable) markSummaryStale(targetUuid);
        } else if (rebuildable) {
          deleteSummary.run(row.session_id);
        } else {
          rekeySummary.run(targetUuid, sessionTraceId(targetUuid), row.session_id);
        }
      }
    }
  });

  run();
  return stats;
}
