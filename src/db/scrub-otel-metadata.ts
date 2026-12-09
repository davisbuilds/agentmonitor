import { createHash, type Hash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type Database from 'better-sqlite3';
import {
  codexOtelSkillReadFailed,
  codexOtelSkillReads,
  extractCodexToolResultCommand,
  isCodexToolResultShellTool,
  slimCodexToolResultMetadata,
} from '../otel/tool-result-metadata.js';
import {
  extractCodexCommandFromEventMetadata,
  extractCodexEventCommandFingerprint,
  extractCodexSkillNamesFromCommand,
  extractCodexSkillPathMatches,
  fingerprintCodexCommand,
} from '../skills/invocation-detection.js';
import { runDatabaseMaintenance } from './database-maintenance.js';
import { markCodexOtelCiphertext } from '../util/encrypted-content.js';

const MIN_ROW_ID = -(2n ** 63n);
const MAX_ROW_ID = 2n ** 63n - 1n;
const WRITE_BATCH_BYTES = 1024 * 1024;
const WRITE_BATCH_ROWS = 128;
const COMPACT_COMMAND = 'amon database compact --backup <path>';
const STRUCTURED_FIELDS = [
  'file_path', 'lines_added', 'lines_removed', 'call_id', 'success', 'outcome',
  'decision', 'decision_source', 'mcp_server', 'mcp_server_origin',
];

export interface OtelMetadataScrubStats {
  rows: number;
  bytes_before: number;
  bytes_after: number;
  bytes_reclaimable: number;
  skipped: {
    invalid_metadata: number;
    skill_evidence: number;
    structured_metadata: number;
  };
}

interface OtelMetadataScrubPlan extends OtelMetadataScrubStats {
  db_path: string;
  digest: string;
  next_commands: string[];
}

export interface OtelMetadataScrubReport extends OtelMetadataScrubPlan {
  applied: boolean;
}

type SkipReason = keyof OtelMetadataScrubStats['skipped'];

interface CandidateRow {
  id: bigint;
  tool_name: string | null;
  metadata: unknown;
}

interface MetadataChange {
  id: bigint;
  before: string;
  after: string;
}

function candidateRows(db: Database.Database): Database.Statement<[bigint], CandidateRow> {
  return db.prepare<[bigint], CandidateRow>(`
    SELECT id, tool_name, metadata FROM events
    WHERE id >= ? AND agent_type = 'codex' AND source = 'otel' AND event_type IN ('tool_use', 'user_prompt', 'response')
    ORDER BY id
  `).safeIntegers();
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function pathsIn(command: string | undefined): Set<string> {
  return new Set(command?.includes('SKILL.md')
    ? extractCodexSkillPathMatches(command).map(({ fullPath }) => fullPath)
    : []);
}

function ledgerEvidence(metadata: string): { skills: Set<string>; fingerprint: string } | undefined {
  if (!metadata.includes('SKILL.md')) return undefined;
  const command = extractCodexCommandFromEventMetadata(metadata);
  if (!command) return undefined;
  const skills = new Set(extractCodexSkillNamesFromCommand(command));
  if (!skills.size) return undefined;
  return { skills, fingerprint: extractCodexEventCommandFingerprint(metadata) ?? fingerprintCodexCommand(command) };
}

function preservesStructuredMetadata(
  before: Record<string, unknown>,
  slimmed: Record<string, unknown>,
  tool: string | undefined,
): boolean {
  const payload = asRecord(before.payload);
  const retainedPayload = asRecord(slimmed.payload);
  for (const [original, retained] of [[before, slimmed], [payload, retainedPayload]] as const) {
    if (!original) continue;
    for (const field of ['output', 'content_preview']) {
      const value = original[field];
      if (value != null && typeof value !== 'string') return false;
    }
    const preview = original.content_preview;
    if (typeof preview === 'string' && preview.length > 0) {
      const output = slimmed.output;
      if (typeof output !== 'string' || !output || (!preview.startsWith(output) && !output.startsWith(preview))) {
        return false;
      }
    }
    for (const field of ['arguments', 'input', 'patch']) {
      const previousInput = asRecord(original[field]);
      const nextInput = asRecord(retained?.[field]);
      if (previousInput && STRUCTURED_FIELDS.some(key =>
        key in previousInput && !isDeepStrictEqual(previousInput[key], nextInput?.[key]),
      )) return false;
    }
  }
  if (tool !== 'apply_patch') return true;
  const removesPatchInput = [before, payload].some(record =>
    record && ['arguments', 'input', 'patch'].some(key => record[key] != null),
  );
  return !removesPatchInput || (typeof slimmed.file_path === 'string' && slimmed.file_path.length > 0
    && Number.isSafeInteger(slimmed.lines_added) && Number.isSafeInteger(slimmed.lines_removed));
}

function inspectRow(row: CandidateRow): MetadataChange | SkipReason | undefined {
  const before = row.metadata;
  if (typeof before !== 'string') return 'invalid_metadata';
  let metadata: Record<string, unknown> | undefined;
  try {
    metadata = asRecord(JSON.parse(before));
  } catch {
    return 'invalid_metadata';
  }
  if (!metadata) return 'invalid_metadata';

  const tool = row.tool_name ?? undefined;
  const toolResult = metadata.otel_event_name === 'codex.tool_result';
  const unmarked = toolResult ? slimCodexToolResultMetadata(metadata, tool) : metadata;
  const slimmed = markCodexOtelCiphertext(unmarked);
  if (isDeepStrictEqual(metadata, slimmed)) return undefined;
  if (toolResult && !preservesStructuredMetadata(metadata, unmarked, tool)) return 'structured_metadata';

  let after: string;
  try {
    after = JSON.stringify(slimmed);
  } catch {
    return 'invalid_metadata';
  }
  if (isCodexToolResultShellTool(tool)) {
    if (!isDeepStrictEqual(pathsIn(extractCodexToolResultCommand(metadata)), pathsIn(extractCodexToolResultCommand(slimmed)))) {
      return 'skill_evidence';
    }
    if ((tool === 'exec' || tool === 'exec_command')
      && (!isDeepStrictEqual(ledgerEvidence(before), ledgerEvidence(after))
        || !isDeepStrictEqual(codexOtelSkillReads(tool, metadata), codexOtelSkillReads(tool, slimmed))
        || codexOtelSkillReadFailed(metadata) !== codexOtelSkillReadFailed(slimmed))) {
      return 'skill_evidence';
    }
  }
  return { id: row.id, before, after };
}

function inventoryStats(
  db: Database.Database,
  hash?: Hash,
): OtelMetadataScrubStats {
  const stats: OtelMetadataScrubStats = {
    rows: 0,
    bytes_before: 0,
    bytes_after: 0,
    bytes_reclaimable: 0,
    skipped: { invalid_metadata: 0, skill_evidence: 0, structured_metadata: 0 },
  };
  for (const row of candidateRows(db).iterate(MIN_ROW_ID)) {
    const change = inspectRow(row);
    if (typeof change === 'string') {
      stats.skipped[change]++;
      continue;
    }
    if (!change) continue;
    const beforeBytes = Buffer.byteLength(change.before);
    const afterBytes = Buffer.byteLength(change.after);
    if (!hash && afterBytes >= beforeBytes) continue;
    stats.rows++;
    stats.bytes_before += beforeBytes;
    stats.bytes_after += afterBytes;
    if (hash) {
      const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');
      hash.update(JSON.stringify([String(change.id), sha256(change.before), sha256(change.after)]) + '\n');
    }
  }
  stats.bytes_reclaimable = stats.bytes_before - stats.bytes_after;
  return stats;
}

export function readOtelMetadataScrubStats(db: Database.Database): OtelMetadataScrubStats {
  return inventoryStats(db);
}

function planScrub(db: Database.Database, dbPath: string): OtelMetadataScrubPlan {
  const hash = createHash('sha256').update(JSON.stringify(['otel-metadata-scrub-v1', dbPath]) + '\n');
  const stats = inventoryStats(db, hash);
  return {
    db_path: dbPath,
    digest: hash.digest('hex'),
    ...stats,
    next_commands: stats.rows > 0 ? [COMPACT_COMMAND] : [],
  };
}

function applyScrub(db: Database.Database, plan: OtelMetadataScrubPlan): void {
  if (!plan.rows) return;
  const select = candidateRows(db);
  const update = db.prepare('UPDATE events SET metadata = ? WHERE id = ? AND metadata = ?');
  const changes = db.prepare<[], { n: number }>('SELECT total_changes() AS n');
  const beforeChanges = changes.get()!.n;
  let lowerBound = MIN_ROW_ID;
  let written = 0;
  while (lowerBound <= MAX_ROW_ID) {
    const batch: MetadataChange[] = [];
    let bufferedBytes = 0;
    let done = true;
    for (const row of select.iterate(lowerBound)) {
      lowerBound = row.id + 1n;
      const change = inspectRow(row);
      if (!change || typeof change === 'string') continue;
      batch.push(change);
      bufferedBytes += Buffer.byteLength(change.before) + Buffer.byteLength(change.after);
      if (batch.length >= WRITE_BATCH_ROWS || bufferedBytes >= WRITE_BATCH_BYTES) {
        done = false;
        break;
      }
    }
    // WHY: better-sqlite3 disallows writes on a connection with an open iterator.
    for (const { id, before, after } of batch) {
      if (update.run(after, id, before).changes !== 1) throw new Error('OTEL metadata changed during scrub; preview again.');
      written++;
    }
    if (done) break;
  }
  // WHY: total_changes includes trigger writes that SQLite omits from update.run().changes.
  if (written !== plan.rows || changes.get()!.n - beforeChanges !== written) {
    throw new Error('OTEL metadata changed during scrub; preview again.');
  }
}

export function scrubOtelMetadata(options: { dbPath: string; expectDigest?: string }): OtelMetadataScrubReport {
  return runDatabaseMaintenance(options, planScrub, applyScrub);
}
