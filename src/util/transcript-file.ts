import fs from 'fs';
import path from 'path';
import { promisify } from 'util';
import { zstdDecompress, zstdDecompressSync } from 'zlib';

const zstdDecompressAsync = promisify(zstdDecompress);

/** Codex compresses a finished rollout to `<name>.jsonl.zst`; both forms are one rollout. */
export const COMPRESSED_ROLLOUT_SUFFIX = '.jsonl.zst';

/** A transcript's bytes, decompressed when the file is a compressed rollout. */
export function readTranscriptFile(filePath: string, maxBytes?: number): Buffer {
  if (maxBytes !== undefined) {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > maxBytes) throw new Error('Transcript exceeds read budget or is not a regular file');
  }
  const bytes = fs.readFileSync(filePath);
  if (maxBytes !== undefined && bytes.length > maxBytes) throw new Error('Transcript exceeds read budget');
  return filePath.endsWith(COMPRESSED_ROLLOUT_SUFFIX)
    ? zstdDecompressSync(bytes, { maxOutputLength: maxBytes })
    : bytes;
}

/** `readTranscriptFile` for a caller that must not hold the event loop while a large transcript is read. */
export async function readTranscriptFileAsync(filePath: string, maxBytes: number): Promise<Buffer> {
  const stat = await fs.promises.stat(filePath);
  if (!stat.isFile() || stat.size > maxBytes) throw new Error('Transcript exceeds read budget or is not a regular file');
  const bytes = await fs.promises.readFile(filePath);
  if (bytes.length > maxBytes) throw new Error('Transcript exceeds read budget');
  return filePath.endsWith(COMPRESSED_ROLLOUT_SUFFIX)
    ? zstdDecompressAsync(bytes, { maxOutputLength: maxBytes })
    : bytes;
}

/** A transcript's name without its extension, which is its session id, compressed or not. */
export function transcriptBaseName(filePath: string): string {
  const name = path.basename(filePath);
  return name.endsWith(COMPRESSED_ROLLOUT_SUFFIX)
    ? name.slice(0, -COMPRESSED_ROLLOUT_SUFFIX.length)
    : path.basename(name, '.jsonl');
}
