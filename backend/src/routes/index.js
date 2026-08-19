import { Router } from 'express';
import { healthRouter } from './health.js';
import { emergencyWebhookRouter } from './emergencyWebhook.js';
import { livekitWebhookRouter } from './livekitWebhook.js';
import { agentCallbackRouter } from './agentCallback.js';
import { locationWebhookRouter } from './locationWebhook.js';
import { telnyxWebhookDebugRouter } from './telnyxWebhookDebug.js';

export const apiRouter = Router();

apiRouter.use(healthRouter);
apiRouter.use(emergencyWebhookRouter);
apiRouter.use(livekitWebhookRouter);
apiRouter.use(agentCallbackRouter);
apiRouter.use(locationWebhookRouter);
apiRouter.use(telnyxWebhookDebugRouter);
