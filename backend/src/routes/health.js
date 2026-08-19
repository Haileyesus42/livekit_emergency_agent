import { Router } from 'express';
import { checkDbConnection } from '../db/pool.js';
import { checkRedisConnection } from '../queue/redisClient.js';
import { getQueueStats } from '../queue/callSlotQueue.js';

export const healthRouter = Router();

// Liveness — process is up. Used by orchestrators for restart decisions.
healthRouter.get('/health', (req, res) => {
  res.json({ status: 'ok' });
});

// Readiness — dependencies are reachable. Used by load balancers before routing traffic.
healthRouter.get('/health/ready', async (req, res) => {
  const [dbResult, redisResult] = await Promise.allSettled([checkDbConnection(), checkRedisConnection()]);

  const dbOk = dbResult.status === 'fulfilled';
  const redisOk = redisResult.status === 'fulfilled';

  if (!dbOk) req.log.error({ err: dbResult.reason }, 'Readiness check failed: database unreachable');
  if (!redisOk) req.log.error({ err: redisResult.reason }, 'Readiness check failed: redis unreachable');

  const status = dbOk && redisOk ? 200 : 503;
  res.status(status).json({
    status: status === 200 ? 'ok' : 'unavailable',
    db: dbOk ? 'ok' : 'unreachable',
    redis: redisOk ? 'ok' : 'unreachable',
  });
});

// Call queue occupancy — useful for dashboards/alerts on overflow.
healthRouter.get('/health/call-queue', async (req, res, next) => {
  try {
    res.json(await getQueueStats());
  } catch (err) {
    next(err);
  }
});
