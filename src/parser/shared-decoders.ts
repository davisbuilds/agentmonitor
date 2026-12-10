export interface CodexTokenUsageFields {
  input_tokens?: number;
  cached_input_tokens?: number;
  output_tokens?: number;
  reasoning_output_tokens?: number;
  total_tokens?: number;
}

export interface DecodedCodexTokenCount {
  total?: CodexTokenUsageFields;
  last?: CodexTokenUsageFields;
  modelContextWindow?: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function decodeCodexTokenUsage(value: unknown): CodexTokenUsageFields | undefined {
  if (!isPlainRecord(value)) return undefined;
  const input = finiteNumber(value['input_tokens']);
  const cached = finiteNumber(value['cached_input_tokens']);
  const output = finiteNumber(value['output_tokens']);
  const reasoning = finiteNumber(value['reasoning_output_tokens']);
  const total = finiteNumber(value['total_tokens']);
  if (
    input === undefined
    && cached === undefined
    && output === undefined
    && reasoning === undefined
    && total === undefined
  ) {
    return undefined;
  }
  return {
    ...(input !== undefined ? { input_tokens: input } : {}),
    ...(cached !== undefined ? { cached_input_tokens: cached } : {}),
    ...(output !== undefined ? { output_tokens: output } : {}),
    ...(reasoning !== undefined ? { reasoning_output_tokens: reasoning } : {}),
    ...(total !== undefined ? { total_tokens: total } : {}),
  };
}

export function decodeCodexTokenCount(
  line: { type?: unknown; payload?: unknown } | null | undefined,
): DecodedCodexTokenCount | null {
  if (line?.type !== 'event_msg' || !isPlainRecord(line.payload) || line.payload['type'] !== 'token_count') {
    return null;
  }
  const info = isPlainRecord(line.payload['info']) ? line.payload['info'] : undefined;
  if (!info) return {};
  const total = decodeCodexTokenUsage(info['total_token_usage']);
  const last = decodeCodexTokenUsage(info['last_token_usage']);
  const modelContextWindow = finiteNumber(info['model_context_window']);
  return {
    ...(total !== undefined ? { total } : {}),
    ...(last !== undefined ? { last } : {}),
    ...(modelContextWindow !== undefined ? { modelContextWindow } : {}),
  };
}
