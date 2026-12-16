export function isRedactedPayload(payload: Record<string, unknown> | undefined): boolean {
  if (!payload) return false;
  if (payload.redacted === true || payload.input_redacted === true || payload.output_redacted === true) return true;
  if (typeof payload.reason === 'string' && payload.reason.includes('capture_disabled')) return true;
  const input = payload.input;
  return typeof input === 'object' && input !== null && !Array.isArray(input)
    && (input as Record<string, unknown>).redacted === true;
}
