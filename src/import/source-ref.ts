import crypto from 'node:crypto';
import path from 'node:path';

export function fileSourceKey(filePath: string): string {
  return crypto.createHash('sha256').update(path.resolve(filePath)).digest('hex').slice(0, 12);
}

export function claudeFileSourcePrefix(filePath: string): string {
  return `cc:${fileSourceKey(filePath)}:`;
}

export function claudeLineSourceRef(fileKey: string, lineIndex: number, uuid?: string): string {
  return uuid ? `cc:${fileKey}:u:${uuid}` : `cc:${fileKey}:L${lineIndex}`;
}

export function codexMetaSourceRef(fileKey: string): string {
  return `cdx:${fileKey}:meta`;
}

export function codexEndSourceRef(fileKey: string): string {
  return `cdx:${fileKey}:end`;
}

export function codexLineSourceRef(fileKey: string, lineIndex: number): string {
  return `cdx:${fileKey}:L${lineIndex}`;
}

export function codexResponseSourceRef(fileKey: string, responseId: string): string {
  return `cdx:${fileKey}:r:${responseId}`;
}

export const ANTIGRAVITY_START_SOURCE_REF = 'agr:start';

export function antigravityStepSourceRef(stepIdx: number): string {
  return `agr:step:${stepIdx}`;
}

export function antigravityGenSourceRef(genIdx: number): string {
  return `agr:gen:${genIdx}`;
}
