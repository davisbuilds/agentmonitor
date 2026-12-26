import { createHash } from 'node:crypto';
import { otelMappingSignature } from '../otel/parser.js';

// WHY: An outcome is decided when a record arrives, so counts made before a fix would keep its
// finding open for the whole window. Raise this by hand when what is read from a record or an event
// post changes without a change to the name tables, which the signature already covers.
const READ_REVISION = 2;

/** The mapping the running build counts ingest outcomes under. Counts under another are not judged. */
export const INGEST_MAPPING_REVISION = createHash('sha256').update(`${READ_REVISION}\n${otelMappingSignature()}`).digest('hex').slice(0, 12);
