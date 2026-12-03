import { Router } from 'express';
import { eventsRouter } from './events.js';
import { streamRouter } from './stream.js';
import { healthRouter } from './health.js';
import { otelRouter } from './otel.js';
import { providerQuotasRouter } from './provider-quotas.js';
import { v2Router } from './v2/router.js';

export const apiRouter = Router();

apiRouter.use('/events', eventsRouter);
apiRouter.use('/stream', streamRouter);
apiRouter.use('/health', healthRouter);
apiRouter.use('/otel', otelRouter);
apiRouter.use('/provider-quotas', providerQuotasRouter);
apiRouter.use('/v2', v2Router);
