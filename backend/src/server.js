import { createApp } from './app.js';
import { env } from './config/env.js';
import { logger } from './config/logger.js';
import { pool } from './db/pool.js';
import { redis } from './queue/redisClient.js';
import { startQueueSweeper, stopQueueSweeper } from './queue/callSlotQueue.js';

const app = createApp();

startQueueSweeper();

const server = app.listen(env.PORT, () => {
  logger.info({ port: env.PORT, env: env.NODE_ENV }, 'Umojee backend listening');
});

async function shutdown(signal) {
  logger.info({ signal }, 'Shutting down gracefully');
  stopQueueSweeper();
  server.close(async () => {
    await pool.end();
    redis.disconnect();
    logger.info('Shutdown complete');
    process.exit(0);
  });

  // Force-exit if graceful shutdown hangs (e.g. a stuck in-flight request).
  setTimeout(() => {
    logger.error('Graceful shutdown timed out, forcing exit');
    process.exit(1);
  }, 10_000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('unhandledRejection', (reason) => {
  logger.error({ reason }, 'Unhandled promise rejection');
});
