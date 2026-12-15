import { extractCodexSkillPathMatches, extractCodexSkillReads, fingerprintCodexCommand } from '../skills/invocation-detection.js';
import { isFailedCodexToolResult } from '../util/codex-tool-result.js';
import { sliceWithoutSplittingSurrogates } from '../util/text.js';

const SHELL_TOOLS = new Set(['exec', 'exec_command', 'shell', 'shell_command']);
const MAX_OUTPUT_LENGTH = 512;
const MAX_COMMAND_LENGTH = 1024;

export interface PatchMeta {
  file_path: string;
  lines_added: number;
  lines_removed: number;
}

export function parsePatchMeta(input: string): PatchMeta | null {
  const fileMatch = input.match(/\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)/);
  if (!fileMatch) return null;

  const filePath = fileMatch[1].trim();
  let added = 0;
  let removed = 0;

  for (const line of input.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) added++;
    else if (line.startsWith('-') && !line.startsWith('---')) removed++;
  }

  return { file_path: filePath, lines_added: added, lines_removed: removed };
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function decodeToolInput(value: unknown): unknown {
  if (typeof value !== 'string' || !/^\s*[{"]/.test(value)) return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

function findPatchMeta(inputs: readonly unknown[]): PatchMeta | null {
  for (const value of inputs) {
    const input = decodeToolInput(value);
    const patch = asString(input) ?? asString(asRecord(input)?.patch);
    if (!patch) continue;
    const stats = parsePatchMeta(patch);
    if (stats) return stats;
  }
  return null;
}

function parsePlainTextPatchBody(value: unknown): PatchMeta | null {
  if (typeof value !== 'string' || !/^\s*\*\*\*\s+(?:Begin Patch\b|(?:Update|Add|Delete) File:)/.test(value)) {
    return null;
  }
  return parsePatchMeta(value);
}

function findCommand(inputs: readonly unknown[]): string | undefined {
  for (const value of inputs) {
    const input = decodeToolInput(value);
    const record = asRecord(input);
    const command = asString(input) ?? asString(record?.cmd) ?? asString(record?.command);
    if (command !== undefined) return command;
  }
  return undefined;
}

export function isCodexToolResultShellTool(toolName: string | undefined): boolean {
  return toolName !== undefined && SHELL_TOOLS.has(toolName);
}

export function extractCodexToolResultCommand(metadata: Record<string, unknown>): string | undefined {
  const payload = asRecord(metadata.payload);
  return findCommand([
    metadata.arguments, metadata.input, payload?.arguments, payload?.input,
    metadata.cmd, metadata.command, payload?.cmd, payload?.command,
  ]);
}

export interface CodexSkillReadEvidence {
  commandFingerprint: string;
  skillNames: string[];
  wrapped: boolean;
}

function skillReads(toolName: string, command: string): CodexSkillReadEvidence[] {
  return extractCodexSkillReads(toolName, command).map(read => ({
    commandFingerprint: fingerprintCodexCommand(read.command),
    skillNames: read.skillNames,
    wrapped: read.wrapped,
  }));
}

function isSkillReadEvidence(value: unknown): value is CodexSkillReadEvidence {
  const record = asRecord(value);
  return record !== undefined && typeof record.commandFingerprint === 'string'
    && /^[a-f0-9]{64}$/.test(record.commandFingerprint)
    && typeof record.wrapped === 'boolean' && Array.isArray(record.skillNames)
    && record.skillNames.every(name => typeof name === 'string' && name.length > 0);
}

export function codexOtelSkillReads(toolName: string, metadata: Record<string, unknown>): CodexSkillReadEvidence[] {
  if (Array.isArray(metadata.skill_reads) && metadata.skill_reads.every(isSkillReadEvidence)) {
    return metadata.skill_reads;
  }
  const command = extractCodexToolResultCommand(metadata);
  if (!command?.includes('SKILL.md')) return [];
  const fingerprint = metadata.command_fingerprint;
  if (typeof fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(fingerprint)) {
    return skillReads(toolName, command);
  }
  const clipped = command.indexOf('…');
  if (clipped === -1) return [];
  const prefix = command.slice(0, clipped);
  const complete = prefix.slice(0, Math.max(prefix.lastIndexOf('\n'), prefix.lastIndexOf(' ')) + 1);
  return skillReads(toolName, complete).map(read =>
    read.wrapped ? read : { ...read, commandFingerprint: fingerprint },
  );
}

export function codexOtelSkillReadFailed(metadata: Record<string, unknown>): boolean {
  const payload = asRecord(metadata.payload);
  return isFailedCodexToolResult(metadata) || (payload !== undefined && isFailedCodexToolResult(payload));
}

function boundedCommand(command: string): string {
  if (command.length <= MAX_COMMAND_LENGTH) return command;
  const prefix = (max: number) => sliceWithoutSplittingSurrogates(command, max - 1) + '…';
  const preview = prefix(MAX_COMMAND_LENGTH);
  if (!command.includes('SKILL.md')) return preview;

  const paths = new Set(extractCodexSkillPathMatches(command).map(match => match.fullPath));
  const previewPaths = new Set(extractCodexSkillPathMatches(preview).map(match => match.fullPath));
  if ([...paths].every(path => previewPaths.has(path))) return preview;

  const retained: string[] = [];
  let retainedLength = 0;
  for (const path of paths) {
    const length = path.length + (retained.length === 0 ? 0 : 1);
    if (retainedLength + length > MAX_COMMAND_LENGTH) continue;
    retained.push(path);
    retainedLength += length;
  }
  if (retained.length === 0) return preview;

  const remaining = MAX_COMMAND_LENGTH - retainedLength;
  const evidence = retained.join('\n');
  return remaining >= 2 ? `${prefix(remaining - 1)}\n${evidence}` : evidence;
}

export function slimCodexToolResultMetadata(
  metadata: Record<string, unknown>,
  toolName: string | undefined,
): Record<string, unknown> {
  const slimmed = { ...metadata };
  const payload = asRecord(metadata.payload);
  const retainedPayload = payload && { ...payload };
  const output = asString(metadata.output)
    ?? asString(payload?.output)
    ?? asString(metadata.content_preview)
    ?? asString(payload?.content_preview);

  delete slimmed.content_preview;
  if (output !== undefined) slimmed.output = sliceWithoutSplittingSurrogates(output, MAX_OUTPUT_LENGTH);
  else delete slimmed.output;
  if (retainedPayload) {
    delete retainedPayload.output;
    delete retainedPayload.content_preview;
  }

  if (toolName === 'apply_patch') {
    const bodyStats = parsePlainTextPatchBody(metadata.message);
    const payloadBodyStats = parsePlainTextPatchBody(payload?.message);
    const stats = findPatchMeta([
      metadata.input, metadata.arguments, metadata.patch,
      payload?.input, payload?.arguments, payload?.patch,
    ]) ?? bodyStats ?? payloadBodyStats;
    if (stats) {
      slimmed.file_path ??= stats.file_path;
      slimmed.lines_added ??= stats.lines_added;
      slimmed.lines_removed ??= stats.lines_removed;
    }
    delete slimmed.arguments;
    delete slimmed.input;
    delete slimmed.patch;
    if (bodyStats) delete slimmed.message;
    if (retainedPayload) {
      delete retainedPayload.arguments;
      delete retainedPayload.input;
      delete retainedPayload.patch;
      if (payloadBodyStats) delete retainedPayload.message;
    }
  } else if (isCodexToolResultShellTool(toolName)) {
    const command = extractCodexToolResultCommand(metadata);
    if (command !== undefined) {
      const preview = boundedCommand(command);
      slimmed.arguments = { cmd: preview };
      if (preview !== command && command.includes('SKILL.md') && !metadata.command_fingerprint
        && !Array.isArray(metadata.skill_reads) && (toolName === 'exec' || toolName === 'exec_command')) {
        const evaluated = skillReads(toolName, command);
        const reads: CodexSkillReadEvidence[] = [];
        let bytes = 2;
        for (const read of evaluated) {
          bytes += Buffer.byteLength(JSON.stringify(read)) + 1;
          if (bytes > MAX_COMMAND_LENGTH) break;
          reads.push(read);
        }
        if (evaluated.length === 0 || reads.length > 0) slimmed.skill_reads = reads;
      }
      if (preview !== command && (toolName === 'exec' || toolName === 'exec_command')
        && extractCodexSkillPathMatches(preview).length > 0) {
        slimmed.command_fingerprint = fingerprintCodexCommand(command);
      }
    } else {
      delete slimmed.arguments;
    }
    delete slimmed.input;
    delete slimmed.cmd;
    delete slimmed.command;
    if (retainedPayload) {
      delete retainedPayload.arguments;
      delete retainedPayload.input;
      delete retainedPayload.cmd;
      delete retainedPayload.command;
    }
  }

  if (retainedPayload) {
    if (Object.keys(retainedPayload).length > 0) slimmed.payload = retainedPayload;
    else delete slimmed.payload;
  }
  return slimmed;
}
