import type Database from 'better-sqlite3';
import type { AnalyticsParams } from '../api/v2/types.js';
import { config } from '../config.js';
import {
  ANTIGRAVITY_SKILL_TOOL_NAMES,
  extractAntigravitySkillNamesFromToolCall,
  extractCodexCommandFromInputJson,
  extractCodexSkillReads,
  extractExplicitSkillName,
  fingerprintAntigravitySkillCall,
  fingerprintCodexCommand,
  hasAntigravityNonZeroExit,
  isAntigravityShellTool,
} from './invocation-detection.js';
import { codexOtelSkillReadFailed, codexOtelSkillReads } from '../otel/tool-result-metadata.js';
import { dateParamLowerBound, dateParamUpperExclusive, localDayOf, parseStoredTimestamp } from '../util/local-day.js';
import { browserAgentName } from '../util/agent-identity.js';
import { sqlStringList } from '../util/sql-literals.js';
import { ITEM_REFERENCE_SELECT, resolveItemRows } from '../db/item-references.js';
import { hasCurrentCodexContextEvidence } from './codex-evidence-version.js';

export type SkillInvocationDetectionSource =
  | 'explicit_skill_tool'
  | 'codex_otel'
  | 'codex_jsonl'
  | 'antigravity_transcript';

export interface SkillInvocationOccurrence {
  skillName: string;
  timestamp: string;
  project: string | null;
  harness: string;
  sessionId: string;
  canonicalSessionId: string;
  messageOrdinal: number | null;
  toolUseId: string | null;
  detectionSource: SkillInvocationDetectionSource;
  commandFingerprint: string | null;
  occurrenceIndex: number;
  matchedObservation: {
    id: number;
    sessionId: string;
    ordinal: number;
    projectIdentity: string | null;
  } | null;
  classificationCapability: {
    observable: boolean;
    reason?: string;
  };
}

/** Whether a local day falls inside the requested (local) date range. */
function isDateWithinRange(date: string, params: AnalyticsParams): boolean {
  if (params.date_from && date < params.date_from) return false;
  if (params.date_to && date > params.date_to) return false;
  return true;
}


function assignOccurrenceIndexes(
  occurrences: Omit<
    SkillInvocationOccurrence,
    'occurrenceIndex' | 'matchedObservation' | 'classificationCapability'
  >[],
): SkillInvocationOccurrence[] {
  const indexes = new Map<string, number>();
  return occurrences.map(occurrence => {
    const key = [
      occurrence.canonicalSessionId,
      occurrence.skillName,
      occurrence.commandFingerprint ?? '',
    ].join('\0');
    const occurrenceIndex = indexes.get(key) ?? 0;
    indexes.set(key, occurrenceIndex + 1);
    return {
      ...occurrence,
      occurrenceIndex,
      matchedObservation: null,
      classificationCapability: {
        observable: false,
        reason: 'missing_ordered_session_projection',
      },
    };
  });
}

interface StoredConsultationObservation {
  id: number;
  agent: string;
  session_id: string;
  ordinal: number;
  skill_name: string;
  command_fingerprint: string | null;
  project_identity: string | null;
  codex_call_id: string | null;
  skill_context_capabilities_json: string | null;
}

function enrichWithOrderedObservations(
  db: Database.Database,
  occurrences: SkillInvocationOccurrence[],
  params: AnalyticsParams,
): void {
  const skillNames = [...new Set(occurrences.map(occurrence => occurrence.skillName))];
  if (skillNames.length === 0) return;
  const rows: StoredConsultationObservation[] = [];
  for (let offset = 0; offset < skillNames.length; offset += 500) {
    const chunk = skillNames.slice(offset, offset + 500);
    const filters = [
      "observation.kind = 'consultation'",
      `observation.skill_name IN (${chunk.map(() => '?').join(', ')})`,
    ];
    const values: unknown[] = [...chunk];
    if (params.project) {
      filters.push('session.project = ?');
      values.push(params.project);
    }
    if (params.agent) {
      filters.push('session.agent = ?');
      values.push(browserAgentName(params.agent));
    }
    if (params.date_from) {
      filters.push('datetime(observation.observed_at) >= datetime(?)');
      values.push(dateParamLowerBound(params.date_from));
    }
    const observationToExclusive = params.date_to
      ? dateParamUpperExclusive(params.date_to)
      : null;
    if (observationToExclusive) {
      filters.push('datetime(observation.observed_at) < datetime(?)');
      values.push(observationToExclusive);
    }
    rows.push(...db.prepare(`
      SELECT
        observation.id,
        observation.session_id,
        observation.ordinal,
        observation.skill_name,
        observation.command_fingerprint,
        observation.project_identity,
        CASE WHEN session.agent = 'codex' AND json_valid(observation.metadata_json)
          THEN json_extract(observation.metadata_json, '$.call_id') END AS codex_call_id,
        session.agent,
        session.skill_context_capabilities_json
      FROM session_context_observations observation
      JOIN browsing_sessions session ON session.id = observation.session_id
      WHERE ${filters.join(' AND ')}
      ORDER BY observation.session_id, observation.ordinal, observation.id
    `).all(...values) as StoredConsultationObservation[]);
  }

  const indexes = new Map<string, number>();
  const candidates = new Map<string, StoredConsultationObservation[]>();
  const candidatesByCall = new Map<string, StoredConsultationObservation[]>();
  const currentBySession = new Map<string, boolean>();
  const unverifiedSessions = new Set<string>();
  for (const row of rows) {
    const canonicalSessionId = row.session_id;
    if (row.agent === 'codex') {
      const current = currentBySession.get(row.session_id)
        ?? hasCurrentCodexContextEvidence(row.skill_context_capabilities_json);
      currentBySession.set(row.session_id, current);
      if (!current) {
        unverifiedSessions.add(canonicalSessionId);
        continue;
      }
    }
    const baseKey = [
      canonicalSessionId,
      row.skill_name,
      row.command_fingerprint ?? '',
    ].join('\0');
    const index = indexes.get(baseKey) ?? 0;
    indexes.set(baseKey, index + 1);
    const key = `${baseKey}\0${index}`;
    const group = candidates.get(key) ?? [];
    group.push(row);
    candidates.set(key, group);
    if (row.codex_call_id) {
      const callKey = baseKey + '\0' + row.codex_call_id;
      const calls = candidatesByCall.get(callKey) ?? [];
      calls.push(row);
      candidatesByCall.set(callKey, calls);
    }
  }

  const matchedIds = new Set<number>();
  for (const occurrence of occurrences) {
    const key = [
      occurrence.canonicalSessionId,
      occurrence.skillName,
      occurrence.commandFingerprint ?? '',
      occurrence.occurrenceIndex,
    ].join('\0');
    const callKey = [
      occurrence.canonicalSessionId,
      occurrence.skillName,
      occurrence.commandFingerprint ?? '',
      occurrence.toolUseId,
    ].join('\0');
    const byCall = occurrence.harness === 'codex' && occurrence.toolUseId
      ? candidatesByCall.get(callKey)?.find(row => !matchedIds.has(row.id))
      : undefined;
    const matches = candidates.get(key) ?? [];
    const indexed = matches.length === 1 ? matches[0] : undefined;
    const match = byCall ?? (indexed && !matchedIds.has(indexed.id)
      && (!occurrence.toolUseId || !indexed.codex_call_id) ? indexed : undefined);
    if (!match) {
      if (occurrence.harness === 'codex' && unverifiedSessions.has(occurrence.canonicalSessionId)) {
        occurrence.classificationCapability = { observable: false, reason: 'codex_context_evidence_unverified' };
      }
      continue;
    }
    matchedIds.add(match.id);
    let observable = true;
    let reason: string | undefined;
    try {
      const capabilities = JSON.parse(
        match.skill_context_capabilities_json ?? '{}',
      ) as { orderedConsultations?: { observable?: boolean; reason?: string };
        compactionVisibility?: { observable?: boolean; reason?: string } };
      if (capabilities.orderedConsultations?.observable !== true) {
        observable = false;
        reason = capabilities.orderedConsultations?.reason
          ?? 'consultation_detection_unavailable';
      } else if (capabilities.compactionVisibility?.observable !== true) {
        observable = false;
        reason = capabilities.compactionVisibility?.reason
          ?? 'compaction_visibility_unavailable';
      }
    } catch {
      observable = false;
      reason = 'missing_ordered_session_projection';
    }
    occurrence.matchedObservation = {
      id: match.id,
      sessionId: match.session_id,
      ordinal: match.ordinal,
      projectIdentity: match.project_identity,
    };
    occurrence.classificationCapability = observable
      ? { observable: true }
      : { observable: false, reason };
  }
}

type Invocation = Omit<SkillInvocationOccurrence, 'occurrenceIndex' | 'matchedObservation' | 'classificationCapability'>;

interface CodexRead {
  invocation: Invocation;
  wrapped: boolean;
  failed: boolean;
  linkedToolUseId?: string;
  startedAtMs?: number;
}

function reconcileCodexReads(primary: CodexRead[], fallback: CodexRead[], maxDeltaMs: number): CodexRead[] {
  const key = ({ invocation }: CodexRead) =>
    [invocation.canonicalSessionId, invocation.skillName, invocation.commandFingerprint].join('\0');
  const times = new Map<CodexRead, number>();
  const candidates = new Map<string, CodexRead[]>();
  for (const read of primary) {
    const group = candidates.get(key(read)) ?? [];
    group.push(read);
    candidates.set(key(read), group);
    times.set(read, parseStoredTimestamp(read.invocation.timestamp)?.getTime() ?? NaN);
  }

  const consumed = new Set<CodexRead>();
  const unmatched = new Set(fallback);
  const matchReads = (match: CodexRead, read: CodexRead): void => {
    consumed.add(match);
    unmatched.delete(read);
    if (read.invocation.toolUseId) match.linkedToolUseId = read.invocation.toolUseId;
    if (read.failed && (!read.wrapped || match.wrapped)) match.failed = true;
  };
  for (const read of fallback) {
    const id = read.invocation.toolUseId;
    if (!id) continue;
    const match = candidates.get(key(read))?.find(candidate =>
      !consumed.has(candidate) && (id === candidate.invocation.toolUseId || id === candidate.linkedToolUseId),
    );
    if (match) matchReads(match, read);
  }

  for (const read of unmatched) {
    const instant = parseStoredTimestamp(read.invocation.timestamp)?.getTime() ?? NaN;
    let closest = Infinity;
    let match: CodexRead | undefined;
    for (const candidate of candidates.get(key(read)) ?? []) {
      if (consumed.has(candidate)) continue;
      if (read.wrapped === candidate.wrapped && read.invocation.toolUseId && candidate.invocation.toolUseId) continue;
      const candidateTime = times.get(candidate)!;
      const delta = Math.abs(candidateTime - instant);
      const withinWindow = read.startedAtMs === undefined
        ? delta <= maxDeltaMs : candidateTime >= read.startedAtMs && candidateTime <= instant;
      if (withinWindow && delta < closest) {
        match = candidate;
        closest = delta;
      }
    }
    if (match) matchReads(match, read);
  }
  return [...primary, ...unmatched];
}

/**
 * The windowed Codex skill-event read: exec tool calls whose command touched a
 * SKILL.md. Shared with a plan test, since an agent_type-only seek here reads
 * every Codex event instead of only its exec tool calls.
 */
export function codexSkillEventStatement(params: AnalyticsParams): { sql: string; values: unknown[] } {
  const eventFilters = [
    "agent_type = 'codex'",
    "event_type = 'tool_use'",
    "tool_name IN ('exec_command', 'exec')",
    "(metadata LIKE '%SKILL.md%' OR metadata LIKE '%\"skill_reads\"%')",
  ];
  const eventValues: unknown[] = [];
  if (params.project) {
    eventFilters.push('project = ?');
    eventValues.push(params.project);
  }
  if (params.date_from) {
    eventFilters.push('datetime(COALESCE(client_timestamp, created_at)) >= datetime(?)');
    eventValues.push(dateParamLowerBound(params.date_from));
  }
  const eventToExclusive = params.date_to ? dateParamUpperExclusive(params.date_to) : null;
  if (eventToExclusive) {
    eventFilters.push('datetime(COALESCE(client_timestamp, created_at)) < datetime(?)');
    eventValues.push(eventToExclusive);
  }
  return {
    sql: `
      SELECT
        id,
        session_id,
        project,
        tool_name,
        client_timestamp,
        duration_ms,
        COALESCE(client_timestamp, created_at) AS timestamp,
        metadata
      FROM events
      WHERE ${eventFilters.join(' AND ')}
      ORDER BY timestamp, id
    `,
    values: eventValues,
  };
}

export function selectSkillInvocationOccurrences(
  db: Database.Database,
  params: AnalyticsParams = {},
): SkillInvocationOccurrence[] {
  if (params.agent) params = { ...params, agent: browserAgentName(params.agent) };
  const occurrences: Omit<
    SkillInvocationOccurrence,
    'occurrenceIndex' | 'matchedObservation' | 'classificationCapability'
  >[] = [];

  const explicitFilters = [
    "tc.tool_name = 'Skill'",
    'tc.input_json IS NOT NULL',
  ];
  const explicitValues: unknown[] = [];
  if (params.project) {
    explicitFilters.push('bs.project = ?');
    explicitValues.push(params.project);
  }
  if (params.agent) {
    explicitFilters.push('bs.agent = ?');
    explicitValues.push(params.agent);
  }
  if (params.date_from) {
    explicitFilters.push('datetime(COALESCE(m.timestamp, bs.started_at)) >= datetime(?)');
    explicitValues.push(dateParamLowerBound(params.date_from));
  }
  const explicitToExclusive = params.date_to ? dateParamUpperExclusive(params.date_to) : null;
  if (explicitToExclusive) {
    explicitFilters.push('datetime(COALESCE(m.timestamp, bs.started_at)) < datetime(?)');
    explicitValues.push(explicitToExclusive);
  }
  const explicitRows = db.prepare(`
    SELECT
      tc.session_id,
      COALESCE(m.timestamp, bs.started_at) AS timestamp,
      bs.project,
      bs.agent,
      m.ordinal,
      tc.tool_use_id,
      tc.input_json
    FROM tool_calls tc
    JOIN browsing_sessions bs ON bs.id = tc.session_id
    LEFT JOIN messages m ON m.id = tc.message_id
    WHERE ${explicitFilters.join(' AND ')}
    ORDER BY timestamp, tc.id
  `).all(...explicitValues) as Array<{
    session_id: string;
    timestamp: string | null;
    project: string | null;
    agent: string;
    ordinal: number | null;
    tool_use_id: string | null;
    input_json: string | null;
  }>;

  for (const row of explicitRows) {
    if (params.project && row.project !== params.project) continue;
    if (params.agent && row.agent !== params.agent) continue;
    if (!row.timestamp || !isDateWithinRange(localDayOf(row.timestamp) ?? row.timestamp.slice(0, 10), params)) continue;
    const skillName = extractExplicitSkillName(row.input_json);
    if (!skillName) continue;
    occurrences.push({
      skillName,
      timestamp: row.timestamp,
      project: row.project,
      harness: row.agent,
      sessionId: row.session_id,
      canonicalSessionId: row.session_id,
      messageOrdinal: row.ordinal,
      toolUseId: row.tool_use_id,
      detectionSource: 'explicit_skill_tool',
      commandFingerprint: null,
    });
  }

  if (!params.agent || params.agent === 'codex') {
    const statement = codexSkillEventStatement(params);
    const eventRows = db.prepare(statement.sql).all(...statement.values) as Array<{
      session_id: string;
      project: string | null;
      tool_name: string;
      client_timestamp: string | null;
      duration_ms: number | null;
      timestamp: string | null;
      metadata: string | null;
    }>;

    const jsonlFilters = [
      "bs.agent = 'codex'",
      "bs.integration_mode = 'codex-jsonl'",
      "tc.tool_name IN ('exec_command', 'exec')",
      'tc.input_json IS NOT NULL',
      "tc.input_json LIKE '%SKILL.md%'",
    ];
    const jsonlValues: unknown[] = [];
    if (params.project) {
      jsonlFilters.push('bs.project = ?');
      jsonlValues.push(params.project);
    }
    if (params.date_from) {
      jsonlFilters.push('datetime(COALESCE(m.timestamp, bs.started_at)) >= datetime(?)');
      jsonlValues.push(dateParamLowerBound(params.date_from));
    }
    const jsonlToExclusive = params.date_to ? dateParamUpperExclusive(params.date_to) : null;
    if (jsonlToExclusive) {
      jsonlFilters.push('datetime(COALESCE(m.timestamp, bs.started_at)) < datetime(?)');
      jsonlValues.push(jsonlToExclusive);
    }
    const jsonlRows = db.prepare(`
      SELECT
        tc.id,
        bs.id AS session_id,
        bs.project,
        COALESCE(m.timestamp, bs.started_at) AS timestamp,
        m.ordinal,
        tc.tool_name,
        tc.tool_use_id,
        tc.input_json,
        CASE WHEN json_valid(m.content) THEN EXISTS (
          SELECT 1 FROM json_each(m.content) block
          WHERE block.type = 'object'
            AND json_extract(block.value, '$.type') = 'tool_result'
            AND json_extract(block.value, '$.tool_use_id') = tc.tool_use_id
            AND json_extract(block.value, '$.is_error') = 1
        ) ELSE 0 END AS failed
      FROM tool_calls tc
      JOIN browsing_sessions bs ON bs.id = tc.session_id
      LEFT JOIN messages m ON m.id = tc.message_id
      WHERE ${jsonlFilters.join(' AND ')}
      ORDER BY timestamp, tc.id
    `).all(...jsonlValues) as Array<{
      id: number;
      session_id: string;
      project: string | null;
      timestamp: string | null;
      ordinal: number | null;
      tool_name: string;
      tool_use_id: string | null;
      input_json: string | null;
      failed: 0 | 1;
    }>;

    const jsonlReads: CodexRead[] = [];
    const nativeStarts = new Map<string, number>();
    for (const row of jsonlRows) {
      if (params.project && row.project !== params.project) continue;
      if (!row.timestamp || !isDateWithinRange(localDayOf(row.timestamp) ?? row.timestamp.slice(0, 10), params)) continue;
      const command = extractCodexCommandFromInputJson(row.input_json);
      if (!command) continue;
      const canonicalSessionId = row.session_id;
      if (row.tool_use_id) {
        const start = parseStoredTimestamp(row.timestamp)?.getTime();
        if (start !== undefined) nativeStarts.set([canonicalSessionId, row.tool_use_id].join('\0'), start);
      }
      for (const read of extractCodexSkillReads(row.tool_name, command)) {
        const commandFingerprint = fingerprintCodexCommand(read.command);
        for (const skillName of read.skillNames) {
          jsonlReads.push({
            wrapped: read.wrapped,
            failed: row.failed === 1,
            invocation: {
              skillName,
              timestamp: row.timestamp,
              project: row.project,
              harness: 'codex',
              sessionId: row.session_id,
              canonicalSessionId,
              messageOrdinal: row.ordinal,
              toolUseId: row.tool_use_id,
              detectionSource: 'codex_jsonl',
              commandFingerprint,
            },
          });
        }
      }
    }

    const directOtel: CodexRead[] = [];
    const wrappedOtel: CodexRead[] = [];
    for (const row of eventRows) {
      if (params.project && row.project !== params.project) continue;
      if (!row.timestamp || !isDateWithinRange(localDayOf(row.timestamp) ?? row.timestamp.slice(0, 10), params)) continue;
      if (!row.metadata) continue;
      let metadata: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(row.metadata);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
        metadata = parsed as Record<string, unknown>;
      } catch {
        continue;
      }
      const canonicalSessionId = row.session_id;
      const toolUseId = typeof metadata.call_id === 'string' ? metadata.call_id : null;
      const failed = codexOtelSkillReadFailed(metadata);
      const completedAtMs = metadata.otel_event_name === 'codex.tool_result' && row.client_timestamp
        ? parseStoredTimestamp(row.client_timestamp)?.getTime() : undefined;
      const nativeStart = toolUseId ? nativeStarts.get([canonicalSessionId, toolUseId].join('\0')) : undefined;
      const durationMs = row.duration_ms;
      let startedAtMs: number | undefined;
      if (completedAtMs !== undefined) {
        if (nativeStart !== undefined && nativeStart <= completedAtMs) {
          startedAtMs = nativeStart;
        } else if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0) {
          // WHY: The exporter stamps the result after the measured duration and result formatting.
          startedAtMs = completedAtMs - durationMs - 25;
        }
      }
      for (const { skillNames, commandFingerprint, wrapped } of codexOtelSkillReads(row.tool_name, metadata)) {
        const reads = wrapped ? wrappedOtel : directOtel;
        for (const skillName of skillNames) {
          reads.push({
            wrapped,
            failed,
            startedAtMs: wrapped ? startedAtMs : undefined,
            invocation: {
              skillName,
              timestamp: row.timestamp,
              project: row.project,
              harness: 'codex',
              sessionId: row.session_id,
              canonicalSessionId,
              messageOrdinal: null,
              toolUseId,
              detectionSource: 'codex_otel',
              commandFingerprint,
            },
          });
        }
      }
    }

    // WHY: Wrapper and child IDs differ. Match exact nested commands in the recorded execution interval when possible.
    const otelReads = reconcileCodexReads(directOtel, wrappedOtel, 250);
    const reconciled = reconcileCodexReads(otelReads, jsonlReads, 2_000);
    reconciled.sort((left, right) =>
      (parseStoredTimestamp(left.invocation.timestamp)?.getTime() ?? 0)
      - (parseStoredTimestamp(right.invocation.timestamp)?.getTime() ?? 0),
    );
    for (const read of reconciled) {
      if (!read.failed) occurrences.push({
        ...read.invocation,
        toolUseId: read.linkedToolUseId ?? read.invocation.toolUseId,
      });
    }
  }

  if (!params.agent || params.agent === 'antigravity') {
    const agrFilters = [
      "bs.agent = 'antigravity'",
      `tc.tool_name IN (${sqlStringList(ANTIGRAVITY_SKILL_TOOL_NAMES)})`,
      'tc.input_json IS NOT NULL',
      "tc.input_json LIKE '%SKILL.md%'",
      'tc.tool_use_id IS NOT NULL',
      `(
        EXISTS (
          SELECT 1 FROM session_items si
          WHERE si.session_id = tc.session_id
            AND si.kind = 'tool_result'
            AND si.source_item_id = tc.tool_use_id
            AND si.status = 'success'
        )
        OR EXISTS (
          SELECT 1 FROM messages rm
          WHERE rm.session_id = tc.session_id
            AND rm.role = 'user'
            AND rm.content LIKE '%"type":"tool_result"%'
            AND json_valid(rm.content)
            AND EXISTS (
              SELECT 1 FROM json_each(rm.content) block
              WHERE json_extract(block.value, '$.type') = 'tool_result'
                AND json_extract(block.value, '$.tool_use_id') = tc.tool_use_id
                AND COALESCE(json_extract(block.value, '$.is_error'), 0) = 0
                AND COALESCE(json_extract(block.value, '$.outcome'), '') != 'unrecorded'
            )
        )
      )`,
    ];
    const agrValues: unknown[] = [];
    if (params.project) {
      agrFilters.push('bs.project = ?');
      agrValues.push(params.project);
    }
    if (params.date_from) {
      agrFilters.push('datetime(COALESCE(m.timestamp, bs.started_at)) >= datetime(?)');
      agrValues.push(dateParamLowerBound(params.date_from));
    }
    const agrToExclusive = params.date_to ? dateParamUpperExclusive(params.date_to) : null;
    if (agrToExclusive) {
      agrFilters.push('datetime(COALESCE(m.timestamp, bs.started_at)) < datetime(?)');
      agrValues.push(agrToExclusive);
    }
    const agrRows = db.prepare(`
      SELECT
        tc.id,
        bs.id AS session_id,
        bs.project,
        bs.cwd,
        COALESCE(m.timestamp, bs.started_at) AS timestamp,
        m.ordinal,
        tc.tool_name,
        tc.tool_use_id,
        tc.input_json,
        (
          SELECT si.id
          FROM session_items si
          WHERE si.session_id = tc.session_id
            AND si.kind = 'tool_result'
            AND si.source_item_id = tc.tool_use_id
            AND si.status = 'success'
          LIMIT 1
        ) AS item_result_id,
        (
          SELECT json_extract(block.value, '$.content')
          FROM messages rm, json_each(rm.content) block
          WHERE rm.session_id = tc.session_id
            AND rm.role = 'user'
            AND rm.content LIKE '%"type":"tool_result"%'
            AND json_valid(rm.content)
            AND json_extract(block.value, '$.type') = 'tool_result'
            AND json_extract(block.value, '$.tool_use_id') = tc.tool_use_id
            AND COALESCE(json_extract(block.value, '$.is_error'), 0) = 0
            AND COALESCE(json_extract(block.value, '$.outcome'), '') != 'unrecorded'
          LIMIT 1
        ) AS msg_result_content
      FROM tool_calls tc
      JOIN browsing_sessions bs ON bs.id = tc.session_id
      LEFT JOIN messages m ON m.id = tc.message_id
      WHERE ${agrFilters.join(' AND ')}
      ORDER BY timestamp, tc.id
    `).all(...agrValues) as Array<{
      id: number;
      session_id: string;
      project: string | null;
      cwd: string | null;
      timestamp: string | null;
      ordinal: number | null;
      tool_name: string;
      tool_use_id: string | null;
      input_json: string | null;
      item_result_id: number | null;
      msg_result_content: string | null;
    }>;
    const itemResultIds = [...new Set(agrRows.map(row => row.item_result_id).filter((id): id is number => id !== null))];
    const itemResultPayloads = new Map<number, string>();
    for (let start = 0; start < itemResultIds.length; start += 500) {
      const chunk = itemResultIds.slice(start, start + 500);
      const stored = db.prepare(`
        SELECT id, session_id, payload_json, ${ITEM_REFERENCE_SELECT} FROM session_items WHERE id IN (${chunk.map(() => '?').join(', ')})
      `).all(...chunk) as Array<{ id: number; session_id: string; payload_json: string }>;
      for (const item of resolveItemRows(db, stored)) itemResultPayloads.set(item.id, item.payload_json);
    }

    const extractResultText = (itemPayload: string | null, msgContent: string | null): string => {
      if (itemPayload) {
        try {
          const parsed = JSON.parse(itemPayload) as { content?: unknown };
          if (typeof parsed.content === 'string') return parsed.content;
        } catch {
          return itemPayload;
        }
      }
      return msgContent ?? '';
    };

    const seenToolCalls = new Set<string>();
    for (const row of agrRows) {
      if (params.project && row.project !== params.project) continue;
      if (!row.timestamp || !isDateWithinRange(localDayOf(row.timestamp) ?? row.timestamp.slice(0, 10), params)) continue;
      if (isAntigravityShellTool(row.tool_name)) {
        const resultText = extractResultText(
          row.item_result_id === null ? null : itemResultPayloads.get(row.item_result_id) ?? null,
          row.msg_result_content,
        );
        if (hasAntigravityNonZeroExit(resultText)) continue;
      }
      const skillNames = extractAntigravitySkillNamesFromToolCall(row.tool_name, row.input_json, {
        cwd: row.cwd,
        extraRoots: config.skillCatalogDirs,
      });
      if (skillNames.length === 0) continue;
      const commandFingerprint = fingerprintAntigravitySkillCall(row.tool_name, row.input_json, {
        cwd: row.cwd,
      });
      for (const skillName of skillNames) {
        const dedupeKey = `${row.session_id}\0${row.tool_use_id ?? row.id}\0${skillName}`;
        if (seenToolCalls.has(dedupeKey)) continue;
        seenToolCalls.add(dedupeKey);
        occurrences.push({
          skillName,
          timestamp: row.timestamp,
          project: row.project,
          harness: 'antigravity',
          sessionId: row.session_id,
          canonicalSessionId: row.session_id,
          messageOrdinal: row.ordinal,
          toolUseId: row.tool_use_id,
          detectionSource: 'antigravity_transcript',
          commandFingerprint,
        });
      }
    }
  }

  const selected = assignOccurrenceIndexes(occurrences);
  enrichWithOrderedObservations(db, selected, params);
  return selected;
}
