
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { CatalogObservationEntry } from '../../skills/context-observations.js';
import {
  STEP_FIELDS,
  STEP_PAYLOAD_KINDS,
  USAGE_METADATA_FIELDS,
  GEN_METADATA_WRAPPER_FIELD,
  GENERATOR_METADATA_FIELDS,
  PROMPT_SECTION_FIELDS,
  EXECUTOR_METADATA_FIELDS,
  LOADED_CUSTOMIZATIONS_FIELDS,
  LOADED_CUSTOMIZATION_FIELDS,
  TRAJECTORY_METADATA_FIELDS,
  CHAT_START_METADATA_FIELDS,
  CORTEX_USAGE_FIELDS,
  PLANNER_RESPONSE_FIELDS,
  STEP_METADATA_FIELDS,
  CHAT_TOOL_CALL_FIELDS,
} from './fieldmap.js';

export type WireType = 0 | 1 | 2 | 5;

export interface ProtoField {
  wire: WireType;
  /** present for wire type 0 (varint) */
  value?: number;
  /** present for wire type 2 (length-delimited) */
  bytes?: Buffer;
}

/** Read a base-128 varint as a JS number (safe for the <=2^53 counts we decode). */
function readVarint(buf: Buffer, pos: number): [number, number] {
  let result = 0;
  let shift = 0;
  let p = pos;
  for (;;) {
    if (p >= buf.length) throw new RangeError('varint truncated');
    const byte = buf[p++];
    // WHY: JavaScript shifts truncate to 32 bits; multibyte varints can exceed that width.
    result += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) break;
    shift += 7;
    if (shift > 63) throw new RangeError('varint too long');
  }
  return [result, p];
}

/** Decode a protobuf message into a map of field number -> occurrences. */
export function decodeMessage(buf: Buffer): Map<number, ProtoField[]> {
  const fields = new Map<number, ProtoField[]>();
  let pos = 0;
  while (pos < buf.length) {
    let key: number;
    try {
      [key, pos] = readVarint(buf, pos);
    } catch {
      break;
    }
    const field = Math.floor(key / 8);
    const wire = key & 7;
    let entry: ProtoField;
    if (wire === 0) {
      let value: number;
      try {
        [value, pos] = readVarint(buf, pos);
      } catch {
        break;
      }
      entry = { wire, value };
    } else if (wire === 2) {
      let len: number;
      try {
        [len, pos] = readVarint(buf, pos);
      } catch {
        break;
      }
      if (len < 0 || pos + len > buf.length) break;
      entry = { wire, bytes: buf.subarray(pos, pos + len) };
      pos += len;
    } else if (wire === 5) {
      pos += 4;
      entry = { wire };
    } else if (wire === 1) {
      pos += 8;
      entry = { wire };
    } else {
      break;
    }
    const list = fields.get(field);
    if (list) list.push(entry);
    else fields.set(field, [entry]);
  }
  return fields;
}

/** First varint value for a field, or undefined. */
export function getVarint(
  fields: Map<number, ProtoField[]>,
  field: number,
): number | undefined {
  return fields.get(field)?.[0]?.value;
}

function getBytes(
  fields: Map<number, ProtoField[]>,
  field: number,
): Buffer | undefined {
  return fields.get(field)?.[0]?.bytes;
}

function getString(
  fields: Map<number, ProtoField[]>,
  field: number,
): string | undefined {
  const bytes = getBytes(fields, field);
  if (!bytes || bytes.length === 0) return undefined;
  const text = bytes.toString('utf-8');
  return text.trim().length > 0 ? text : undefined;
}

export interface PlannerResponseIds {
  messageId?: string;
  providerAssignedMessageId?: string;
}

export interface AntigravityChatToolCall {
  id?: string;
  name?: string;
  argumentsJson?: string;
}

export interface StepEnvelope {
  type?: number;
  status?: number;
  kind?: string;
  hasMetadata: boolean;
  hasError: boolean;
  plannerIds?: PlannerResponseIds;
  plannerToolCalls?: AntigravityChatToolCall[];
  metadataToolCall?: AntigravityChatToolCall;
}

function decodeChatToolCall(bytes: Buffer): AntigravityChatToolCall | undefined {
  const fields = decodeMessage(bytes);
  const id = getString(fields, CHAT_TOOL_CALL_FIELDS.id);
  const name = getString(fields, CHAT_TOOL_CALL_FIELDS.name);
  const argumentsJson = getString(fields, CHAT_TOOL_CALL_FIELDS.argumentsJson);
  if (id === undefined && name === undefined && argumentsJson === undefined) return undefined;
  return {
    ...(id !== undefined ? { id } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(argumentsJson !== undefined ? { argumentsJson } : {}),
  };
}

export function decodeStepToolCall(metadata: Buffer): AntigravityChatToolCall | undefined {
  const raw = getBytes(decodeMessage(metadata), STEP_METADATA_FIELDS.toolCall);
  return raw ? decodeChatToolCall(raw) : undefined;
}

export function decodeStepEnvelope(stepPayload: Buffer): StepEnvelope {
  const f = decodeMessage(stepPayload);
  let kind: string | undefined;
  let kindField: number | undefined;
  for (const [num, name] of Object.entries(STEP_PAYLOAD_KINDS)) {
    const fieldNum = Number(num);
    if (f.has(fieldNum)) {
      kind = name;
      kindField = fieldNum;
      break;
    }
  }
  let plannerIds: PlannerResponseIds | undefined;
  let plannerToolCalls: AntigravityChatToolCall[] | undefined;
  if (kind === 'planner_response' && kindField !== undefined) {
    const plannerBytes = getBytes(f, kindField);
    if (plannerBytes) {
      const pf = decodeMessage(plannerBytes);
      const messageId = getString(pf, PLANNER_RESPONSE_FIELDS.messageId);
      const providerAssignedMessageId = getString(pf, PLANNER_RESPONSE_FIELDS.providerAssignedMessageId);
      if (messageId !== undefined || providerAssignedMessageId !== undefined) {
        plannerIds = { messageId, providerAssignedMessageId };
      }
      const rawCalls = pf.get(PLANNER_RESPONSE_FIELDS.toolCalls) ?? [];
      const decodedCalls: AntigravityChatToolCall[] = [];
      for (const entry of rawCalls) {
        if (!entry.bytes) continue;
        const decoded = decodeChatToolCall(entry.bytes);
        if (decoded) decodedCalls.push(decoded);
      }
      if (decodedCalls.length > 0) plannerToolCalls = decodedCalls;
    }
  }
  const envelopeMeta = getBytes(f, STEP_FIELDS.metadata);
  const metadataToolCall = envelopeMeta ? decodeStepToolCall(envelopeMeta) : undefined;
  return {
    type: getVarint(f, STEP_FIELDS.type),
    status: getVarint(f, STEP_FIELDS.status),
    kind,
    hasMetadata: f.has(STEP_FIELDS.metadata),
    hasError: f.has(STEP_FIELDS.error),
    ...(plannerIds ? { plannerIds } : {}),
    ...(plannerToolCalls ? { plannerToolCalls } : {}),
    ...(metadataToolCall ? { metadataToolCall } : {}),
  };
}

function decodeProtoTimestampMs(stamp: Buffer): number | undefined {
  const fields = decodeMessage(stamp);
  const secs = getVarint(fields, 1);
  // WHY: A plausible integer from an unknown field need not be a timestamp.
  if (secs === undefined || secs < 1_000_000_000 || secs > 4_000_000_000) return undefined;
  const nanos = getVarint(fields, 2) ?? 0;
  const ms = nanos >= 0 && nanos < 1_000_000_000 ? Math.floor(nanos / 1_000_000) : 0;
  return secs * 1000 + ms;
}

export function decodeStepTimestampMs(metadata: Buffer): number | undefined {
  const inner = getBytes(decodeMessage(metadata), STEP_METADATA_FIELDS.createdAt);
  if (!inner) return undefined;
  return decodeProtoTimestampMs(inner);
}

export interface GoogleUsage {
  promptTokenCount: number;
  candidatesTokenCount: number;
  totalTokenCount: number;
  cachedContentTokenCount: number;
  toolUsePromptTokenCount: number;
  thoughtsTokenCount: number;
}

/**
 * Decode a google.cloud.aiplatform.master.UsageMetadata message.
 *
 * NOTE: in shipped Antigravity conversation DBs this schema appears as the
 * request generation *config* (e.g. max_output_tokens), not the persisted
 * response usage — the real per-turn accounting is the private
 * CortexGeneratorMetadata message (fields num_input_tokens / num_output_tokens /
 * thinking_output_tokens), whose field numbers are not yet descriptor-pinned.
 * See the baseline doc "Real token accounting" section. This decoder is kept
 * because the schema is authoritative; wiring the cost-bearing source is Task 3.
 */
export function decodeGoogleUsage(bytes: Buffer): GoogleUsage {
  const f = decodeMessage(bytes);
  return {
    promptTokenCount: getVarint(f, USAGE_METADATA_FIELDS.promptTokenCount) ?? 0,
    candidatesTokenCount: getVarint(f, USAGE_METADATA_FIELDS.candidatesTokenCount) ?? 0,
    totalTokenCount: getVarint(f, USAGE_METADATA_FIELDS.totalTokenCount) ?? 0,
    cachedContentTokenCount: getVarint(f, USAGE_METADATA_FIELDS.cachedContentTokenCount) ?? 0,
    toolUsePromptTokenCount: getVarint(f, USAGE_METADATA_FIELDS.toolUsePromptTokenCount) ?? 0,
    thoughtsTokenCount: getVarint(f, USAGE_METADATA_FIELDS.thoughtsTokenCount) ?? 0,
  };
}

export interface CortexUsage {
  modelEnum: number;
  inputTokens: number;
  outputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  thinkingTokens: number;
  answerTokens: number;
}

const MAX_DURATION_SECONDS = 86_400 * 7;

function decodeProtoDurationMs(bytes: Buffer): number | undefined {
  if (bytes.length === 0) return 0;
  const fields = decodeMessage(bytes);
  if (!fields.has(1) && !fields.has(2)) return undefined;
  const secEntry = fields.get(1)?.[0];
  if (secEntry && (secEntry.wire !== 0 || secEntry.value === undefined)) return undefined;
  const nanoEntry = fields.get(2)?.[0];
  if (nanoEntry && (nanoEntry.wire !== 0 || nanoEntry.value === undefined)) return undefined;
  const secs = secEntry?.value ?? 0;
  const nanos = nanoEntry?.value ?? 0;
  if (!Number.isSafeInteger(secs) || secs < 0 || secs > MAX_DURATION_SECONDS) return undefined;
  if (!Number.isSafeInteger(nanos) || nanos < 0 || nanos >= 1_000_000_000) return undefined;
  const ms = secs * 1000 + nanos / 1_000_000;
  return Number.isFinite(ms) && ms >= 0 ? ms : undefined;
}

export interface GeneratorMetadata {
  model?: string;
  usage?: CortexUsage;
  timestampMs?: number;
  messageId?: string;
  providerAssignedMessageId?: string;
  timeToFirstTokenMs?: number;
  streamingDurationMs?: number;
  durationMs?: number;
}

export function decodeGeneratorMetadata(blob: Buffer): GeneratorMetadata {
  const wrapper = decodeMessage(blob);
  const gmBytes = getBytes(wrapper, GEN_METADATA_WRAPPER_FIELD);
  if (!gmBytes) return {};
  const gm = decodeMessage(gmBytes);

  const model =
    getString(gm, GENERATOR_METADATA_FIELDS.model) ??
    getString(gm, GENERATOR_METADATA_FIELDS.modelFull) ??
    getString(gm, GENERATOR_METADATA_FIELDS.modelDisplay);

  const usageBytes = getBytes(gm, GENERATOR_METADATA_FIELDS.usage);
  let usage: CortexUsage | undefined;
  let messageId: string | undefined;
  let providerAssignedMessageId: string | undefined;
  if (usageBytes) {
    const u = decodeMessage(usageBytes);
    usage = {
      modelEnum: getVarint(u, CORTEX_USAGE_FIELDS.modelEnum) ?? 0,
      inputTokens: getVarint(u, CORTEX_USAGE_FIELDS.inputTokens) ?? 0,
      outputTokens: getVarint(u, CORTEX_USAGE_FIELDS.outputTokens) ?? 0,
      cacheWriteTokens: getVarint(u, CORTEX_USAGE_FIELDS.cacheWriteTokens) ?? 0,
      cacheReadTokens: getVarint(u, CORTEX_USAGE_FIELDS.cacheReadTokens) ?? 0,
      thinkingTokens: getVarint(u, CORTEX_USAGE_FIELDS.thinkingTokens) ?? 0,
      answerTokens: getVarint(u, CORTEX_USAGE_FIELDS.answerTokens) ?? 0,
    };
    messageId = getString(u, CORTEX_USAGE_FIELDS.messageId);
    providerAssignedMessageId = getString(u, CORTEX_USAGE_FIELDS.providerAssignedMessageId);
  }
  const ttftBytes = getBytes(gm, GENERATOR_METADATA_FIELDS.timeToFirstToken);
  const streamingBytes = getBytes(gm, GENERATOR_METADATA_FIELDS.streamingDuration);
  const rawTtftMs = ttftBytes !== undefined ? decodeProtoDurationMs(ttftBytes) : undefined;
  const rawStreamingMs = streamingBytes !== undefined ? decodeProtoDurationMs(streamingBytes) : undefined;
  const timeToFirstTokenMs = rawTtftMs !== undefined ? Math.round(rawTtftMs) : undefined;
  const streamingDurationMs = rawStreamingMs !== undefined ? Math.round(rawStreamingMs) : undefined;
  const durationMs = rawTtftMs !== undefined || rawStreamingMs !== undefined
    ? Math.round((rawTtftMs ?? 0) + (rawStreamingMs ?? 0))
    : undefined;

  return {
    model,
    usage,
    timestampMs: decodeGenerationTimestampMs(gm),
    ...(messageId !== undefined ? { messageId } : {}),
    ...(providerAssignedMessageId !== undefined ? { providerAssignedMessageId } : {}),
    ...(timeToFirstTokenMs !== undefined ? { timeToFirstTokenMs } : {}),
    ...(streamingDurationMs !== undefined ? { streamingDurationMs } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

function decodeGenerationTimestampMs(gm: Map<number, ProtoField[]>): number | undefined {
  const chatStart = getBytes(gm, GENERATOR_METADATA_FIELDS.chatStartMetadata);
  const stamp = chatStart && getBytes(decodeMessage(chatStart), CHAT_START_METADATA_FIELDS.createdAt);
  if (!stamp) return undefined;
  return decodeProtoTimestampMs(stamp);
}

export interface BillingTokens {
  tokensIn: number;
  tokensOut: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  thoughtsTokens: number;
}

export function deriveBillingTokens(u: CortexUsage): BillingTokens {
  return {
    tokensIn: u.inputTokens,
    tokensOut: u.outputTokens,
    cacheWriteTokens: u.cacheWriteTokens,
    cacheReadTokens: u.cacheReadTokens,
    thoughtsTokens: u.thinkingTokens,
  };
}

const CUSTOMIZATION_TYPE_RULE = 1;
const CUSTOMIZATION_TYPE_SKILL = 3;
const CUSTOMIZATION_SCOPE_BUILTIN = 1;
const CUSTOMIZATION_SCOPE_GLOBAL = 2;
const CUSTOMIZATION_SCOPE_WORKSPACE = 3;
const CUSTOMIZATION_STATUS_TRUNCATED = 3;
const CUSTOMIZATION_STATUS_DEMOTED = 6;
const CUSTOMIZATION_USER_GLOBAL = 1;
const CUSTOMIZATION_USER_PERSONAL = 2;
const CUSTOMIZATION_WORKSPACE = 3;
const CUSTOMIZATION_REPO_SHARED = 4;
const CUSTOMIZATION_ORG_RECOMMENDED = 5;
const CUSTOMIZATION_ORG_REQUIRED = 6;
const PROMPT_TOKEN_TYPE_RULES = 3;
const PROMPT_TOKEN_TYPE_SKILLS = 5;

export interface LoadedCustomization {
  type?: number;
  name?: string;
  path?: string;
  scope?: number;
  status?: number;
  customizationScope?: number;
}

export interface AntigravityInstructionLoadEvidence {
  ruleId: string;
  filePath: string | null;
  memoryType: string;
  scope: string | null;
  utf8Bytes: number;
}

export interface AntigravitySkillCatalogEvidence {
  entries: CatalogObservationEntry[];
  utf8Bytes: number;
  truncation: 'observed' | 'not_observed' | 'unknown';
  observedAt: string | null;
  model: string | null;
}

export interface AntigravityStartupContextEvidence {
  source: 'prompt_sections' | 'system_prompt_fallback';
  observedAt: string | null;
  model: string | null;
  hasUserRulesSection: boolean;
  hasSkillsSection: boolean;
  userRulesUtf8Bytes: number;
  instructionLoads: AntigravityInstructionLoadEvidence[];
  skillCatalog: AntigravitySkillCatalogEvidence | null;
  hasMemorySnapshot: boolean;
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function isAbsoluteRulePath(value: string): boolean {
  return value.startsWith('/') || /^[A-Za-z]:[/\\]/.test(value);
}

function resolveCustomizationScopeLabel(item: LoadedCustomization | undefined): string | null {
  if (!item) return null;
  if (item.scope === CUSTOMIZATION_SCOPE_BUILTIN) return 'builtin';
  if (item.scope === CUSTOMIZATION_SCOPE_GLOBAL) return 'global';
  if (item.scope === CUSTOMIZATION_SCOPE_WORKSPACE) return 'workspace';
  if (item.customizationScope === CUSTOMIZATION_USER_GLOBAL || item.customizationScope === CUSTOMIZATION_USER_PERSONAL) {
    return 'global';
  }
  if (item.customizationScope === CUSTOMIZATION_WORKSPACE || item.customizationScope === CUSTOMIZATION_REPO_SHARED) {
    return 'workspace';
  }
  if (item.customizationScope === CUSTOMIZATION_ORG_RECOMMENDED || item.customizationScope === CUSTOMIZATION_ORG_REQUIRED) {
    return 'org';
  }
  return null;
}

export function decodeExecutorLoadedCustomizations(blob: Buffer): LoadedCustomization[] | undefined {
  const fields = decodeMessage(blob);
  const containerBytes = getBytes(fields, EXECUTOR_METADATA_FIELDS.loadedCustomizations);
  if (!containerBytes) return undefined;
  const container = decodeMessage(containerBytes);
  const rawItems = container.get(LOADED_CUSTOMIZATIONS_FIELDS.items) ?? [];
  const items: LoadedCustomization[] = [];
  for (const entry of rawItems) {
    if (!entry.bytes) continue;
    const f = decodeMessage(entry.bytes);
    const type = getVarint(f, LOADED_CUSTOMIZATION_FIELDS.type);
    const name = getString(f, LOADED_CUSTOMIZATION_FIELDS.name);
    const itemPath = getString(f, LOADED_CUSTOMIZATION_FIELDS.path);
    const scope = getVarint(f, LOADED_CUSTOMIZATION_FIELDS.scope);
    const status = getVarint(f, LOADED_CUSTOMIZATION_FIELDS.status);
    const customizationScope = getVarint(f, LOADED_CUSTOMIZATION_FIELDS.customizationScope);
    items.push({
      ...(type !== undefined ? { type } : {}),
      ...(name !== undefined ? { name } : {}),
      ...(itemPath !== undefined ? { path: itemPath } : {}),
      ...(scope !== undefined ? { scope } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(customizationScope !== undefined ? { customizationScope } : {}),
    });
  }
  return items;
}

export function hasTrajectoryMemorySnapshot(blob: Buffer): boolean {
  const fields = decodeMessage(blob);
  const snapshotBytes = getBytes(fields, TRAJECTORY_METADATA_FIELDS.memorySnapshot);
  return Boolean(snapshotBytes && snapshotBytes.length > 0);
}

function parseUserRulesSection(
  sectionContent: string,
  loadedCustomizations: readonly LoadedCustomization[] | undefined,
): AntigravityInstructionLoadEvidence[] {
  const rawRules: Array<{ ruleId: string; utf8Bytes: number }> = [];
  const rulePattern = /<RULE\[([^\]]+)\]>[\s\S]*?<\/RULE\[\1\]>/g;
  let match: RegExpExecArray | null;
  while ((match = rulePattern.exec(sectionContent)) !== null) {
    const ruleId = match[1]?.trim() ?? '';
    if (!ruleId) continue;
    rawRules.push({
      ruleId,
      utf8Bytes: Buffer.byteLength(match[0], 'utf8'),
    });
  }

  const ruleCustomizations = (loadedCustomizations ?? []).filter(item => item.type === CUSTOMIZATION_TYPE_RULE);
  const ruleByPath = new Map<string, LoadedCustomization>();
  for (const item of ruleCustomizations) {
    if (item.path) ruleByPath.set(item.path, item);
  }

  const explicitRulePaths = new Set(
    rawRules
      .map(rule => rule.ruleId)
      .filter(ruleId => ruleId !== 'user_global' && isAbsoluteRulePath(ruleId)),
  );
  const unclaimedGlobalCandidates = ruleCustomizations.filter(item =>
    Boolean(item.path)
    && !explicitRulePaths.has(item.path!)
    && (item.scope === CUSTOMIZATION_SCOPE_GLOBAL || item.customizationScope === CUSTOMIZATION_USER_GLOBAL),
  );
  const globalCustomization = unclaimedGlobalCandidates.find(item => item.scope === CUSTOMIZATION_SCOPE_GLOBAL)
    ?? unclaimedGlobalCandidates[0];

  return rawRules.map(rule => {
    if (rule.ruleId === 'user_global') {
      return {
        ruleId: rule.ruleId,
        filePath: globalCustomization?.path ?? null,
        memoryType: 'user_global',
        scope: resolveCustomizationScopeLabel(globalCustomization),
        utf8Bytes: rule.utf8Bytes,
      };
    }
    if (isAbsoluteRulePath(rule.ruleId)) {
      const matched = ruleByPath.get(rule.ruleId);
      const basename = path.posix.basename(rule.ruleId.replaceAll('\\', '/'));
      return {
        ruleId: rule.ruleId,
        filePath: rule.ruleId,
        memoryType: basename || rule.ruleId,
        scope: resolveCustomizationScopeLabel(matched),
        utf8Bytes: rule.utf8Bytes,
      };
    }
    return {
      ruleId: rule.ruleId,
      filePath: null,
      memoryType: rule.ruleId,
      scope: null,
      utf8Bytes: rule.utf8Bytes,
    };
  });
}

function parseSkillCatalogLine(line: string): {
  name: string;
  sourceLocation: string;
  description: string | null;
} | null {
  if (!line.startsWith('- ')) return null;
  let pos = 2;
  while (pos < line.length && !/\s/.test(line[pos]!) && line[pos] !== '(') pos += 1;
  const name = line.slice(2, pos);
  if (!name) return null;
  const wsStart = pos;
  while (pos < line.length && (line[pos] === ' ' || line[pos] === '\t')) pos += 1;
  if (pos === wsStart || line[pos] !== '(') return null;
  const closeSep = line.indexOf('):', pos + 1);
  if (closeSep < 0) return null;
  const sourceLocation = line.slice(pos + 1, closeSep).trim();
  if (!sourceLocation) return null;
  const rawDescription = line.slice(closeSep + 2).trim();
  return {
    name,
    sourceLocation,
    description: rawDescription.length > 0 ? rawDescription : null,
  };
}

function parseSkillsSection(
  sectionContent: string,
  options: {
    observedAt: string | null;
    model: string | null;
    loadedCustomizations: readonly LoadedCustomization[] | undefined;
  },
): AntigravitySkillCatalogEvidence {
  const utf8Bytes = Buffer.byteLength(sectionContent, 'utf8');
  const skillCustomizations = (options.loadedCustomizations ?? []).filter(
    item => item.type === CUSTOMIZATION_TYPE_SKILL,
  );
  const byPath = new Map<string, LoadedCustomization>();
  const byName = new Map<string, LoadedCustomization>();
  for (const item of skillCustomizations) {
    if (item.path) byPath.set(item.path, item);
    if (item.name) byName.set(item.name, item);
  }

  const truncation: 'observed' | 'not_observed' | 'unknown' = skillCustomizations.length === 0
    ? 'unknown'
    : skillCustomizations.some(
        item => item.status === CUSTOMIZATION_STATUS_TRUNCATED || item.status === CUSTOMIZATION_STATUS_DEMOTED,
      )
      ? 'observed'
      : 'not_observed';

  const marker = 'Available skills:';
  const markerIndex = sectionContent.indexOf(marker);
  const entries: CatalogObservationEntry[] = [];
  if (markerIndex >= 0) {
    const afterMarker = sectionContent.slice(markerIndex + marker.length);
    const closingIndex = afterMarker.indexOf('</skills>');
    const body = closingIndex >= 0 ? afterMarker.slice(0, closingIndex) : afterMarker;
    for (const line of body.split(/\r?\n/)) {
      const parsed = parseSkillCatalogLine(line);
      if (!parsed) continue;
      const { name, sourceLocation, description } = parsed;
      const customization = byPath.get(sourceLocation) ?? byName.get(name);
      entries.push({
        name,
        description,
        descriptionFingerprint: description === null ? null : sha256(description),
        sourceLocation,
        scope: resolveCustomizationScopeLabel(customization),
      });
    }
  }

  return {
    entries,
    utf8Bytes,
    truncation,
    observedAt: options.observedAt,
    model: options.model,
  };
}

/**
 * Extract content-free start-up context evidence (rules and skill catalog metadata) from a
 * serialized `CortexStepGeneratorMetadata` row without retaining raw prompt or rule bodies.
 */
export function extractAntigravityStartupContext(
  genBlob: Buffer,
  options: {
    observedAt: string | null;
    model: string | null;
    loadedCustomizations?: readonly LoadedCustomization[];
    hasMemorySnapshot: boolean;
  },
): AntigravityStartupContextEvidence | null {
  const wrapper = decodeMessage(genBlob);
  const gmBytes = getBytes(wrapper, GEN_METADATA_WRAPPER_FIELD);
  if (!gmBytes) return null;
  const gm = decodeMessage(gmBytes);

  const rawSections = gm.get(GENERATOR_METADATA_FIELDS.promptSections) ?? [];
  let source: 'prompt_sections' | 'system_prompt_fallback';
  let userRulesContent: string | undefined;
  let skillsContent: string | undefined;

  if (rawSections.length > 0) {
    source = 'prompt_sections';
    for (const entry of rawSections) {
      if (!entry.bytes) continue;
      const sf = decodeMessage(entry.bytes);
      const title = getString(sf, PROMPT_SECTION_FIELDS.title);
      const contentBytes = getBytes(sf, PROMPT_SECTION_FIELDS.content);
      const tokenType = getVarint(sf, PROMPT_SECTION_FIELDS.tokenType);
      if (contentBytes === undefined) continue;
      if (title === 'user_rules' || (title === undefined && tokenType === PROMPT_TOKEN_TYPE_RULES)) {
        userRulesContent = contentBytes.toString('utf8');
      } else if (title === 'skills' || (title === undefined && tokenType === PROMPT_TOKEN_TYPE_SKILLS)) {
        skillsContent = contentBytes.toString('utf8');
      }
    }
  } else {
    const sysPromptBytes = getBytes(gm, GENERATOR_METADATA_FIELDS.systemPrompt);
    if (!sysPromptBytes || sysPromptBytes.length === 0) return null;
    source = 'system_prompt_fallback';
    const sysPrompt = sysPromptBytes.toString('utf8');
    const userRulesMatch = /<user_rules>[\s\S]*?<\/user_rules>/.exec(sysPrompt);
    if (userRulesMatch) userRulesContent = userRulesMatch[0];
    const skillsMatch = /<skills>[\s\S]*?<\/skills>/.exec(sysPrompt);
    if (skillsMatch) skillsContent = skillsMatch[0];
  }

  const hasUserRulesSection = userRulesContent !== undefined;
  const hasSkillsSection = skillsContent !== undefined;
  const instructionLoads = hasUserRulesSection
    ? parseUserRulesSection(userRulesContent!, options.loadedCustomizations)
    : [];
  const skillCatalog = hasSkillsSection
    ? parseSkillsSection(skillsContent!, {
        observedAt: options.observedAt,
        model: options.model,
        loadedCustomizations: options.loadedCustomizations,
      })
    : null;

  return {
    source,
    observedAt: options.observedAt,
    model: options.model,
    hasUserRulesSection,
    hasSkillsSection,
    userRulesUtf8Bytes: hasUserRulesSection ? Buffer.byteLength(userRulesContent!, 'utf8') : 0,
    instructionLoads,
    skillCatalog,
    hasMemorySnapshot: options.hasMemorySnapshot,
  };
}
