import { isSentByUser } from '../parser/user-message.js';

export type LiveItemKind =
  | 'user_message'
  | 'assistant_message'
  | 'instructions'
  | 'inter_agent_message'
  | 'reasoning'
  | 'tool_call'
  | 'tool_result'
  | 'command_execution'
  | 'file_change'
  | 'plan_update'
  | 'diff_snapshot'
  | 'status_change';

export interface CanonicalLiveItem {
  kind: LiveItemKind;
  status?: string;
  created_at?: string;
  source_item_id?: string;
  payload: Record<string, unknown>;
}

export interface ClaudeLiveBlock {
  type: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: unknown;
  content?: string;
  is_error?: boolean;
  tool_use_id?: string;
  timestamp?: string;
  output_bytes?: number;
  /** `unrecorded`: the producer states no success or failure for this result. */
  outcome?: 'unrecorded';
}

export interface LivePlanStep {
  id?: string;
  label: string;
  status?: string;
}

export interface CanonicalLivePlanState {
  summary?: string;
  steps: LivePlanStep[];
}

export interface LivePrivacyPolicy {
  capturePrompts: boolean;
  captureReasoning: boolean;
  captureToolArguments: boolean;
  diffPayloadMaxBytes: number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function utf8Size(value: string): number {
  return new TextEncoder().encode(value).length;
}

function truncateUtf8(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  let end = value.length;
  while (end > 0 && utf8Size(value.slice(0, end)) > maxBytes) {
    end -= 1;
  }
  return value.slice(0, end);
}

const TOOL_ARGUMENT_KEYS = [
  'input', 'tool_input', 'arguments', 'command', 'cmd', 'patch',
  'file_path', 'pattern', 'query', 'url',
] as const;

function withoutToolArguments(payload: Record<string, unknown>): Record<string, unknown> {
  const stripped: Record<string, unknown> = { ...payload };
  for (const key of TOOL_ARGUMENT_KEYS) delete stripped[key];
  const nested = stripped.payload;
  if (typeof nested === 'object' && nested !== null && !Array.isArray(nested)) {
    stripped.payload = withoutToolArguments(nested as Record<string, unknown>);
  }
  return stripped;
}

export function applyLivePrivacyPolicy(
  item: CanonicalLiveItem,
  policy: LivePrivacyPolicy,
): CanonicalLiveItem {
  // WHY: Injected instructions can contain private memory, so they obey the same capture policy as
  // user prompts.
  if ((item.kind === 'user_message' || item.kind === 'instructions') && !policy.capturePrompts) {
    const { text } = item.payload;
    const injected = item.kind === 'user_message' && typeof text === 'string' && !isSentByUser([{ type: 'text', text }]);
    return {
      ...item,
      payload: {
        redacted: true,
        reason: 'prompt_capture_disabled',
        ...(injected ? { injected: true } : {}),
      },
    };
  }

  // WHY: One agent's message to another is often the task prompt the recipient runs, which the
  // recipient's own user_message already redacts.
  if (item.kind === 'inter_agent_message' && !policy.capturePrompts) {
    const { author, recipient, message_type, encrypted } = item.payload;
    return {
      ...item,
      payload: {
        author,
        recipient,
        message_type,
        ...(encrypted === true ? { encrypted: true } : {}),
        redacted: true,
        reason: 'prompt_capture_disabled',
      },
    };
  }

  if (item.kind === 'reasoning' && !policy.captureReasoning) {
    return {
      ...item,
      payload: {
        redacted: true,
        reason: 'reasoning_capture_disabled',
      },
    };
  }

  if ((item.kind === 'tool_call' || item.kind === 'command_execution') && !policy.captureToolArguments) {
    return {
      ...item,
      payload: {
        ...withoutToolArguments(item.payload),
        input: { redacted: true },
        input_redacted: true,
      },
    };
  }

  if (item.kind === 'tool_result' && !policy.captureToolArguments) {
    const redacted: Record<string, unknown> = { ...item.payload };
    if ('content' in redacted) redacted.content = '';
    if ('output' in redacted) redacted.output = '';
    if ('content_preview' in redacted) delete redacted.content_preview;
    return {
      ...item,
      payload: {
        ...redacted,
        output_redacted: true,
      },
    };
  }

  if (item.kind === 'diff_snapshot' && policy.diffPayloadMaxBytes > 0) {
    const encoded = JSON.stringify(item.payload);
    if (utf8Size(encoded) <= policy.diffPayloadMaxBytes) return item;

    const preview = truncateUtf8(encoded, policy.diffPayloadMaxBytes);
    return {
      ...item,
      payload: {
        truncated: true,
        reason: 'diff_payload_cap_exceeded',
        original_size_bytes: utf8Size(encoded),
        preview_json: preview,
      },
    };
  }

  return item;
}

export interface InterAgentLiveBlock {
  type: string;
  author?: string;
  recipient?: string;
  message_type?: string;
  text?: string;
  encrypted?: boolean;
}

/** A message one agent sent another: who to whom, its type, and its text unless the harness encrypted it. */
export function normalizeInterAgentBlock(block: InterAgentLiveBlock, createdAt?: string): CanonicalLiveItem | null {
  if (block.type !== 'agent_message' || typeof block.author !== 'string' || typeof block.recipient !== 'string') return null;
  return {
    kind: 'inter_agent_message',
    created_at: createdAt,
    payload: {
      author: block.author,
      recipient: block.recipient,
      message_type: block.message_type ?? 'message',
      ...(typeof block.text === 'string' ? { text: block.text } : block.encrypted ? { encrypted: true } : {}),
    },
  };
}

export function normalizeClaudeBlock(
  role: 'user' | 'assistant',
  block: ClaudeLiveBlock,
  createdAt?: string,
): CanonicalLiveItem | null {
  switch (block.type) {
    case 'text':
      return {
        kind: role === 'user' ? 'user_message' : 'assistant_message',
        created_at: createdAt,
        payload: { text: block.text ?? '' },
      };
    case 'thinking': {
      const text = block.text ?? block.thinking ?? '';
      if (!text.trim()) return null;
      return {
        kind: 'reasoning',
        created_at: createdAt,
        payload: { text },
      };
    }
    case 'tool_use':
      return {
        kind: 'tool_call',
        created_at: createdAt,
        source_item_id: block.id,
        payload: {
          tool_name: block.name ?? 'unknown',
          input: block.input ?? null,
        },
      };
    case 'tool_result':
      // WHY: A result without an outcome records completion but supplies no evidence of success or
      // failure.
      if (block.outcome === 'unrecorded') {
        return {
          kind: 'tool_result',
          status: 'completed',
          created_at: createdAt,
          source_item_id: block.tool_use_id,
          payload: {
            content: block.content ?? '',
            ...(typeof block.output_bytes === 'number' ? { output_bytes: block.output_bytes } : {}),
            outcome: 'unrecorded',
          },
        };
      }
      return {
        kind: 'tool_result',
        status: block.is_error ? 'error' : 'success',
        created_at: createdAt,
        source_item_id: block.tool_use_id,
        payload: {
          content: block.content ?? '',
          is_error: Boolean(block.is_error),
        },
      };
    default:
      return null;
  }
}

export function normalizeCodexItem(input: {
  type: string;
  created_at?: string;
  id?: string;
  status?: string;
  payload?: Record<string, unknown>;
}): CanonicalLiveItem | null {
  const payload = input.payload ?? {};

  switch (input.type) {
    case 'commandExecution':
      return {
        kind: 'command_execution',
        status: input.status ?? (typeof payload.status === 'string' ? payload.status : undefined),
        created_at: input.created_at,
        source_item_id: input.id,
        payload,
      };
    case 'fileChange':
      return {
        kind: 'file_change',
        status: input.status,
        created_at: input.created_at,
        source_item_id: input.id,
        payload,
      };
    case 'mcpToolCall':
      return {
        kind: 'tool_call',
        status: input.status,
        created_at: input.created_at,
        source_item_id: input.id,
        payload,
      };
    case 'tool_result':
      return {
        kind: 'tool_result',
        status: input.status,
        created_at: input.created_at,
        source_item_id: input.id,
        payload,
      };
    case 'plan':
    case 'turn/plan/updated':
      return {
        kind: 'plan_update',
        status: input.status,
        created_at: input.created_at,
        source_item_id: input.id,
        payload,
      };
    case 'diff':
    case 'turn/diff/updated':
      return {
        kind: 'diff_snapshot',
        status: input.status,
        created_at: input.created_at,
        source_item_id: input.id,
        payload,
      };
    case 'reasoning':
      return {
        kind: 'reasoning',
        status: input.status,
        created_at: input.created_at,
        source_item_id: input.id,
        payload,
      };
    case 'assistant_message':
      return {
        kind: 'assistant_message',
        status: input.status,
        created_at: input.created_at,
        source_item_id: input.id,
        payload,
      };
    case 'user_message':
      return {
        kind: 'user_message',
        status: input.status,
        created_at: input.created_at,
        source_item_id: input.id,
        payload,
      };
    case 'status':
      return {
        kind: 'status_change',
        status: input.status,
        created_at: input.created_at,
        source_item_id: input.id,
        payload,
      };
    default:
      return null;
  }
}

export function normalizePlanState(value: unknown): CanonicalLivePlanState {
  const record = asRecord(value);
  const rawSteps = Array.isArray(record?.steps) ? record.steps : [];
  const steps: LivePlanStep[] = [];

  for (const rawStep of rawSteps) {
    const step = asRecord(rawStep);
    if (!step) continue;
    const label = typeof step.label === 'string'
      ? step.label
      : typeof step.step === 'string'
        ? step.step
        : typeof step.title === 'string'
          ? step.title
          : '';
    if (!label) continue;
    steps.push({
      id: typeof step.id === 'string' ? step.id : undefined,
      label,
      status: typeof step.status === 'string' ? step.status : undefined,
    });
  }

  return {
    summary: typeof record?.summary === 'string' ? record.summary : undefined,
    steps,
  };
}
