import { Router } from 'express';
import { healthRouter } from './health.js';
import { dispatchRouter } from './dispatch.js';
import { livekitWebhookRouter } from './livekitWebhook.js';
import { agentCallbackRouter } from './agentCallback.js';
import { telnyxWebhookDebugRouter } from './telnyxWebhookDebug.js';

export const apiRouter = Router();

apiRouter.use(healthRouter);
apiRouter.use(dispatchRouter);
apiRouter.use(livekitWebhookRouter);
apiRouter.use(agentCallbackRouter);
apiRouter.use(telnyxWebhookDebugRouter);
