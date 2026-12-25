import fs from 'node:fs';
import type { HarnessId } from '../harnesses/types.js';
import { resolveAntigravityTranscriptPaths } from '../parser/antigravity-transcript.js';
import { antigravitySqliteStepKind, antigravityTranscriptRecordKind, claudeRecordKind, codexRecordKind } from '../parser/record-types.js';
import { COMPRESSED_ROLLOUT_SUFFIX, readTranscriptFile } from '../util/transcript-file.js';
import { STEP_PAGE_ROWS, readStepPage } from './sources.js';
import { SourceTally, addAntigravityTranscriptLine, addClaudeLine, addCodexLine } from './tally.js';

const MAX_SAMPLE_BYTES = 64 * 1024 * 1024;
const MAX_STEPS_READ = 4096;

export interface SourceLines {
  /** The file read, which for a Codex rollout may be its compressed form. */
  path: string;
  /** The source's lines that are records, in order. */
  lines: string[];
}

function candidateFiles(harness: HarnessId, key: string): string[] {
  if (harness === 'codex') return [key, key.replace(/\.jsonl$/, COMPRESSED_ROLLOUT_SUFFIX)];
  if (harness !== 'antigravity') return [key];
  const { fullPath, compactPath } = resolveAntigravityTranscriptPaths(key);
  return [fullPath, compactPath];
}

/**
 * A stored source's transcript lines as they are on disk now, to show one
 * record of it. Null when no file of the source is left; throws when one is
 * there and cannot be read, or is larger than `maxBytes`.
 */
export function readSourceLines(harness: HarnessId, key: string, maxBytes = MAX_SAMPLE_BYTES): SourceLines | null {
  const files = candidateFiles(harness, key).map(file => ({ file, size: fs.statSync(file, { throwIfNoEntry: false })?.size }));
  const path = (files.find(entry => (entry.size ?? 0) > 0) ?? files.find(entry => entry.size !== undefined))?.file;
  if (!path) return null;
  const lines = readTranscriptFile(path, maxBytes).toString('utf8').split('\n').filter(line => line.trim());
  return { path, lines };
}

export function parseSourceLine(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/** The record kind the tally gives a transcript line of this harness. */
export function sourceLineKind(harness: HarnessId, line: unknown): string | null {
  if (harness === 'claude') return claudeRecordKind(line);
  return harness === 'codex' ? codexRecordKind(line) : antigravityTranscriptRecordKind(line);
}

const ADD_LINE = { claude: addClaudeLine, codex: addCodexLine, antigravity: addAntigravityTranscriptLine } as const;

/**
 * The last line a yield missed on and the first it was read from, as
 * positions in `lines`: in a source that runs across a fall, the last miss
 * is after it. For a yield a later record decides, the line is the one that
 * decided it, or the one left waiting.
 */
export function findYieldLines(harness: HarnessId, lines: readonly string[], yieldId: string): { missed: number | null; carried: number | null } {
  const found: { missed: number | null; carried: number | null } = { missed: null, carried: null };
  const tally = new SourceTally();
  tally.onYield = (id, hit, record) => {
    if (id !== yieldId) return;
    if (hit) found.carried ??= record - 1;
    else found.missed = Math.max(found.missed ?? -1, record - 1);
  };
  for (const raw of lines) ADD_LINE[harness](tally, raw);
  tally.rows();
  return found;
}

/**
 * One step of the kind from an Antigravity conversation store, among its first
 * steps. Null when none is, `gone` when the store is no longer on disk; throws
 * when it is there and cannot be read.
 */
export function findAntigravityStep(dbPath: string, kind: string): Buffer | 'gone' | null {
  if (!fs.statSync(dbPath, { throwIfNoEntry: false })) return 'gone';
  let after = Number.MIN_SAFE_INTEGER;
  for (let read = 0; read < MAX_STEPS_READ; read += STEP_PAGE_ROWS) {
    const page = readStepPage(dbPath, after);
    const step = page.find(row => antigravitySqliteStepKind(row.step_payload, row.step_type) === kind);
    if (step) return step.step_payload;
    if (page.length < STEP_PAGE_ROWS) return null;
    after = page[page.length - 1].position;
  }
  return null;
}
