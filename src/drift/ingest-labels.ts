import type { IngestChannel, IngestOutcome } from './ingest-outcomes.js';

/** How each channel and each dropped outcome reads in a sentence. */
export const CHANNEL_LABEL: Record<IngestChannel, string> = { otel_log: 'OTEL log event', otel_metric: 'OTEL metric', event_post: 'event post' };
export const OUTCOME_LABEL: Record<IngestOutcome, string> = {
  mapped: 'mapped', skipped: 'skipped on purpose', unmapped: 'no parser maps it', no_session: 'names no session',
  untyped: 'token type not known', refused: 'refused',
};
