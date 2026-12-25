import fs from 'node:fs';
import { getHarnessAdapter } from '../harnesses/registry.js';
import type { HarnessDiscoveryOptions, HarnessId } from '../harnesses/types.js';
import { LIVE_SQLITE_READ_OPTIONS, openReadOnlySqliteWithRetry } from '../import/antigravity/sqlite.js';
import { resolveAntigravityTranscriptPaths } from '../parser/antigravity-transcript.js';
import { isClaudeTranscriptFile } from '../util/file-discovery.js';
import { COMPRESSED_ROLLOUT_SUFFIX, readTranscriptFileAsync } from '../util/transcript-file.js';
import {
  SourceTally, addAntigravityStep, addAntigravityTranscriptLine, addClaudeLine, addCodexLine,
} from './tally.js';

/** How a tally shares the event loop: it works in slices and waits for files outside them. */
export interface TallySlices {
  /** A promise to wait on when the current slice has run long enough, else nothing. */
  boundary(): Promise<void> | undefined;
  /** Wait for work that leaves the event loop free, such as a file read, outside any slice. */
  outside<T>(work: Promise<T>): Promise<T>;
}

/**
 * One transcript, however a harness stores it. A Codex rollout and its
 * compressed form share a key, as do an Antigravity conversation database and
 * its transcript file.
 */
export interface DriftSource {
  key: string;
  harness: HarnessId;
  /** Changes whenever any file of the source does. */
  fingerprint: string;
  /** When any file of the source last changed, in epoch milliseconds. */
  changedAtMs: number;
  /** Throws when the source cannot be read. */
  tally(slices: TallySlices): Promise<SourceTally>;
}

const MAX_TRANSCRIPT_BYTES = 1024 * 1024 * 1024;
export const STEP_PAGE_ROWS = 256;
const NEWLINE = 0x0a;

interface FileStamp {
  stamp: string;
  size: number;
  mtimeMs: number;
}

function stampFile(filePath: string, skipEmpty = false): FileStamp | null {
  try {
    const stat = fs.statSync(filePath, { bigint: true });
    if (!stat.isFile() || (skipEmpty && stat.size === 0n)) return null;
    return { stamp: `${stat.size}:${stat.mtimeNs}`, size: Number(stat.size), mtimeMs: Number(stat.mtimeMs) };
  } catch {
    return null;
  }
}

async function tallyLines(
  tally: SourceTally,
  content: Buffer,
  addLine: (tally: SourceTally, raw: string) => void,
  slices: TallySlices,
): Promise<void> {
  let start = 0;
  while (start < content.length) {
    let end = content.indexOf(NEWLINE, start);
    if (end === -1) end = content.length;
    addLine(tally, content.toString('utf8', start, end));
    start = end + 1;
    const pause = slices.boundary();
    if (pause) await pause;
  }
}

function jsonlSource(
  harness: HarnessId,
  filePath: string,
  key: string,
  addLine: (tally: SourceTally, raw: string) => void,
): DriftSource | null {
  const file = stampFile(filePath);
  if (!file) return null;
  return {
    key,
    harness,
    fingerprint: file.stamp,
    changedAtMs: file.mtimeMs,
    async tally(slices) {
      const tally = new SourceTally();
      await tallyLines(tally, await slices.outside(readTranscriptFileAsync(filePath, MAX_TRANSCRIPT_BYTES)), addLine, slices);
      return tally;
    },
  };
}

export interface StepRow {
  position: number;
  step_type: number;
  step_payload: Buffer;
}

/**
 * Up to a page of an Antigravity conversation store's steps after a position, oldest first.
 * Throws when the store cannot be read.
 */
// WHY: A busy store fails at once and is read on the next sweep; the default retries sleep on the event loop.
export function readStepPage(dbPath: string, after: number): StepRow[] {
  const page = openReadOnlySqliteWithRetry(dbPath, conversation => {
    if (!conversation.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'").get()) return [];
    return conversation.prepare(`
      SELECT rowid AS position, step_type, step_payload FROM steps WHERE rowid > ? ORDER BY rowid LIMIT ?
    `).all(after, STEP_PAGE_ROWS) as StepRow[];
  }, LIVE_SQLITE_READ_OPTIONS);
  if (page === null) throw new Error('Antigravity conversation store could not be read');
  return page;
}

function antigravitySource(dbPath: string): DriftSource | null {
  const db = stampFile(dbPath);
  if (!db) return null;
  const { fullPath, compactPath } = resolveAntigravityTranscriptPaths(dbPath);
  // WHY: Any reader of a write-ahead-log database, this one included, leaves an empty -wal behind;
  // counting it would make every tally look like a change to the source.
  const parts = [db, stampFile(`${dbPath}-wal`, true), stampFile(fullPath), stampFile(compactPath)];
  return {
    key: dbPath,
    harness: 'antigravity',
    fingerprint: parts.map(part => part?.stamp ?? '-').join('|'),
    changedAtMs: Math.max(...parts.map(part => part?.mtimeMs ?? 0)),
    async tally(slices) {
      const tally = new SourceTally();
      let after: number | null = db.size > 0 ? Number.MIN_SAFE_INTEGER : null;
      while (after !== null) {
        const page = readStepPage(dbPath, after);
        for (const step of page) addAntigravityStep(tally, step);
        after = page.length === STEP_PAGE_ROWS ? page[page.length - 1].position : null;
        const pause = slices.boundary();
        if (pause) await pause;
      }
      // WHY: The full transcript supersedes the compact one; reading both would count each entry twice.
      for (const transcriptPath of [fullPath, compactPath]) {
        if (!stampFile(transcriptPath, true)) continue;
        await tallyLines(tally, await slices.outside(fs.promises.readFile(transcriptPath)), addAntigravityTranscriptLine, slices);
        break;
      }
      return tally;
    },
  };
}

function codexSourceKey(filePath: string): string {
  return filePath.endsWith(COMPRESSED_ROLLOUT_SUFFIX) ? filePath.slice(0, -'.zst'.length) : filePath;
}

function discover(harness: HarnessId, options: HarnessDiscoveryOptions): string[] {
  return getHarnessAdapter(harness)?.discoverSessionFiles(options) ?? [];
}

/**
 * Whether a stored source key still names something discovery would call a
 * transcript, on disk or not. False for a key stored before its kind of file
 * was left out of discovery.
 */
export function isDriftSourceKey(harness: HarnessId, key: string): boolean {
  return harness !== 'claude' || isClaudeTranscriptFile(key);
}

/** Every transcript source the harness adapters discover, under the same exclude patterns as sync. */
export function discoverDriftSources(options: HarnessDiscoveryOptions = {}): DriftSource[] {
  const sources = [
    ...discover('claude', options).map(file => jsonlSource('claude', file, file, addClaudeLine)),
    ...discover('codex', options).map(file => jsonlSource('codex', file, codexSourceKey(file), addCodexLine)),
    ...discover('antigravity', options).map(antigravitySource),
  ];
  return sources.filter((source): source is DriftSource => source !== null);
}
