import { isInjectedContextText } from '../parser/session-title.js';
import type { ContextComposition } from '../api/v2/types.js';

/** One content block of a stored message, sized in characters. */
export interface ContextBlock {
  ordinal: number;
  role: string;
  type: string;
  chars: number;
  /** The block's text, for the user and developer text that needs classifying. */
  text: string | null;
}

/** Optional observed start-up byte sizes recorded outside message blocks. */
export interface ContextStartupBytes {
  instructions?: number | null;
  skills?: number | null;
  memory?: number | null;
}

/** One session's blocks, in message order, and the prompt tokens of its first request. */
export interface ContextSessionBlocks {
  startupTokens: number;
  blocks: ContextBlock[];
  startupBytes?: ContextStartupBytes;
}

const CHARS_PER_TOKEN = 4;
const STARTUP_PARTS = ['instructions', 'skills', 'memory', 'prompt'] as const;
const GROWTH_KINDS = ['user', 'assistant', 'tool_calls', 'tool_output', 'harness'] as const;
type StartupPart = typeof STARTUP_PARTS[number];
type GrowthKind = typeof GROWTH_KINDS[number];

const isPromptRole = (role: string) => role === 'user' || role === 'developer' || role === 'system';

/**
 * Which start-up part a block of text before the first reply is; null for the harness's own.
 * WHY: Codex writes the skill list and memory as developer messages and the instruction files as a
 * user message, each under a fixed opening. Other harnesses' transcripts do not record them.
 */
function startupPart(block: ContextBlock): StartupPart | null {
  const text = (block.text ?? '').trimStart();
  if (text.startsWith('# AGENTS.md instructions')) return 'instructions';
  if (block.role !== 'user') {
    if (text.startsWith('<skills_instructions')) return 'skills';
    if (text.startsWith('## Memory')) return 'memory';
    return null;
  }
  return isInjectedContextText(text) ? null : 'prompt';
}

function growthKind(block: ContextBlock): GrowthKind | null {
  if (block.type === 'tool_use') return 'tool_calls';
  if (block.type === 'tool_result') return 'tool_output';
  if (block.type !== 'text' && block.type !== 'thinking' && block.type !== 'agent_message') return null;
  if (!isPromptRole(block.role)) return 'assistant';
  return block.role === 'user' && !isInjectedContextText(block.text ?? '') ? 'user' : 'harness';
}

const zeros = <K extends string>(keys: readonly K[]) => Object.fromEntries(keys.map(key => [key, 0])) as Record<K, number>;

/**
 * The mean make-up of the sessions' start-up and of what they added after it. Sessions without
 * stored messages are left out; null when none has any.
 */
export function contextComposition(sessions: ContextSessionBlocks[]): ContextComposition | null {
  const startup = zeros(STARTUP_PARTS);
  const recorded = { instructions: false, skills: false, memory: false };
  const growth = zeros(GROWTH_KINDS);
  let counted = 0;
  let grew = 0;
  let rest = 0;

  for (const session of sessions) {
    if (session.blocks.length === 0 || session.startupTokens <= 0) continue;
    counted += 1;
    const firstReply = session.blocks.find(block => !isPromptRole(block.role))?.ordinal ?? Infinity;
    const tokens = zeros(STARTUP_PARTS);
    const chars = zeros(GROWTH_KINDS);
    for (const block of session.blocks) {
      if (block.ordinal < firstReply) {
        const part = block.type === 'text' ? startupPart(block) : null;
        if (!part) continue;
        tokens[part] += block.chars / CHARS_PER_TOKEN;
        if (part !== 'prompt') recorded[part] = true;
      } else {
        const kind = growthKind(block);
        if (kind) chars[kind] += block.chars;
      }
    }
    if (session.startupBytes) {
      for (const part of ['instructions', 'skills', 'memory'] as const) {
        const bytes = session.startupBytes[part];
        if (tokens[part] === 0 && typeof bytes === 'number' && Number.isFinite(bytes) && bytes >= 0) {
          tokens[part] += bytes / CHARS_PER_TOKEN;
          recorded[part] = true;
        }
      }
    }
    const identified = STARTUP_PARTS.reduce((sum, part) => sum + tokens[part], 0);
    const whole = Math.max(session.startupTokens, identified);
    for (const part of STARTUP_PARTS) startup[part] += tokens[part] / whole;
    rest += (whole - identified) / whole;
    const added = GROWTH_KINDS.reduce((sum, kind) => sum + chars[kind], 0);
    if (added > 0) {
      grew += 1;
      for (const kind of GROWTH_KINDS) growth[kind] += chars[kind] / added;
    }
  }

  if (counted === 0) return null;
  return {
    sessions: counted,
    startup: {
      instructions: recorded.instructions ? startup.instructions / counted : null,
      skills: recorded.skills ? startup.skills / counted : null,
      memory: recorded.memory ? startup.memory / counted : null,
      prompt: startup.prompt / counted,
      rest: rest / counted,
    },
    growth: grew === 0 ? null : Object.fromEntries(GROWTH_KINDS.map(kind => [kind, growth[kind] / grew])) as Record<GrowthKind, number>,
  };
}
