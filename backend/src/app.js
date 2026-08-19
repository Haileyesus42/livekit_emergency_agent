import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import { pinoHttp } from 'pino-http';
import { logger } from './config/logger.js';
import { apiRouter } from './routes/index.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';

export function createApp() {
  const app = express();

  app.use(helmet());
  app.use(cors());
  app.use(pinoHttp({ logger, autoLogging: { ignore: (req) => req.url === '/health' } }));

  // Webhook routes that send Content-Type: application/json (the mobile app)
  // need the raw request body to verify HMAC signatures, so capture it
  // alongside the parsed JSON — re-serializing req.body later is not
  // guaranteed to byte-match what was signed. This parser only touches
  // requests whose content-type actually matches 'application/json'; it's a
  // no-op passthrough for anything else (e.g. LiveKit's webhook uses
  // application/webhook+json and brings its own raw-body parser — see
  // routes/livekitWebhook.js).
  app.use(
    express.json({
      limit: '256kb',
      verify: (req, res, buf) => {
        req.rawBody = buf;
      },
    })
  );

  app.use(apiRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
