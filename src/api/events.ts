import { Router, type Request, type Response } from 'express';
import { insertEvent } from '../db/queries.js';
import { broadcaster } from '../sse/emitter.js';
import { broadcastLiveProjection } from './v2/live-stream.js';
import { normalizeIngestEvent } from '../contracts/event-contract.js';
import { coerceJsonLikeBody } from './json-body.js';
import { safelyMaintainTraceSummaryForEvent } from '../trace-quality/service.js';
import { UNREADABLE_NAME, countIngestOutcomes, eventPostOutcome, type IngestOutcomeEntry } from '../drift/ingest-outcomes.js';

export const eventsRouter = Router();

eventsRouter.post('/', (req: Request, res: Response) => {
  const body = coerceJsonLikeBody(req.body);
  const parsed = normalizeIngestEvent(body);
  if (!parsed.ok) {
    countIngestOutcomes([eventPostOutcome(body, parsed.errors)]);
    res.status(400).json({
      error: 'Invalid event payload',
      details: parsed.errors,
    });
    return;
  }

  const event = insertEvent(parsed.event, { onLiveProjection: broadcastLiveProjection });
  countIngestOutcomes([eventPostOutcome(body, null)]);

  if (!event) {
    res.status(200).json({ received: 0, ids: [], duplicates: 1 });
    return;
  }

  broadcaster.broadcast('event', event as unknown as Record<string, unknown>);
  safelyMaintainTraceSummaryForEvent(event.id, 'api event ingest');
  res.status(201).json({ received: 1, ids: [event.id], duplicates: 0 });
});

eventsRouter.post('/batch', (req: Request, res: Response) => {
  const body = coerceJsonLikeBody(req.body);
  const { events } = (body && typeof body === 'object') ? body as { events?: unknown } : {};

  if (!Array.isArray(events)) {
    countIngestOutcomes([{ agentType: undefined, channel: 'event_post', name: UNREADABLE_NAME, outcome: 'refused' }]);
    res.status(400).json({ error: 'Expected { events: [...] }' });
    return;
  }
  const outcomes: IngestOutcomeEntry[] = [];

  const ids: number[] = [];
  let duplicates = 0;
  const rejected: Array<{ index: number; errors: string[] }> = [];

  for (let i = 0; i < events.length; i += 1) {
    const parsed = normalizeIngestEvent(events[i]);
    outcomes.push(eventPostOutcome(events[i], parsed.ok ? null : parsed.errors));
    if (!parsed.ok) {
      rejected.push({
        index: i,
        errors: parsed.errors.map(err => `${err.field}: ${err.message}`),
      });
      continue;
    }

    const event = insertEvent(parsed.event, { onLiveProjection: broadcastLiveProjection });
    if (event) {
      ids.push(event.id);
      broadcaster.broadcast('event', event as unknown as Record<string, unknown>);
      safelyMaintainTraceSummaryForEvent(event.id, 'api batch event ingest');
    } else {
      duplicates += 1;
    }
  }

  countIngestOutcomes(outcomes);
  res.status(201).json({
    received: ids.length,
    ids,
    duplicates,
    rejected,
  });
});
