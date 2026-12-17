function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function sliceHeadSafe(text: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  let end = Math.min(maxLen, text.length);
  if (end > 0 && end < text.length && isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) {
    end -= 1;
  }
  return text.slice(0, end);
}

function sliceTailSafe(text: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  let start = Math.max(0, text.length - maxLen);
  if (start > 0 && start < text.length && isLowSurrogate(text.charCodeAt(start)) && isHighSurrogate(text.charCodeAt(start - 1))) {
    start += 1;
  }
  return text.slice(start);
}

function truncationMarker(omitted: number): string {
  return `\n… [truncated ${omitted} chars] …\n`;
}

/** Maximum characters retained in a stored tool-output preview across head and tail. */
export const TOOL_OUTPUT_PREVIEW_CHARS = 8_192;

/**
 * Bound a tool output preview to `maxChars` UTF-16 code units by retaining the
 * leading and trailing slices around a truncation marker without splitting
 * UTF-16 surrogate pairs.
 */
export function truncateToolOutputHeadTail(
  text: string,
  maxChars = TOOL_OUTPUT_PREVIEW_CHARS,
): string {
  const limit = Math.floor(maxChars);
  if (!Number.isFinite(limit) || limit <= 0) return '';
  if (text.length <= limit) return text;

  const maxMarkerLen = truncationMarker(text.length).length;
  if (limit <= maxMarkerLen) {
    return sliceHeadSafe(text, limit);
  }

  const available = limit - maxMarkerLen;
  const headBudget = Math.floor(available / 2);
  const tailBudget = available - headBudget;
  const head = sliceHeadSafe(text, headBudget);
  const tail = sliceTailSafe(text, tailBudget);
  const omitted = text.length - head.length - tail.length;
  return `${head}${truncationMarker(omitted)}${tail}`;
}
