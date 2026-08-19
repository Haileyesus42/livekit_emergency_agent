import { redis } from './redisClient.js';

// Cross-process notification channel: the orchestrator (any backend
// instance) blocks waiting for an answering-machine-detection verdict that
// the Python voice agent reports via POST /webhooks/agent/amd-result,
// possibly from a different process entirely. Same BLPOP-based pattern as
// the call slot queue (callSlotQueue.js), reused here for a different signal.

const AMD_RESULT_PREFIX = 'umojee:amd-result:';
const RESULT_TTL_SECONDS = 60; // covers the case where nobody's waiting yet

export async function publishAmdResult(attemptId, verdict) {
  const key = `${AMD_RESULT_PREFIX}${attemptId}`;
  await redis.rpush(key, JSON.stringify(verdict));
  await redis.expire(key, RESULT_TTL_SECONDS);
}

// Returns the verdict object, or null if no report arrives within timeoutMs.
export async function waitForAmdResult(attemptId, timeoutMs) {
  const key = `${AMD_RESULT_PREFIX}${attemptId}`;
  const blockingConn = redis.duplicate();
  try {
    const timeoutSeconds = Math.max(1, Math.ceil(timeoutMs / 1000));
    const reply = await blockingConn.blpop(key, timeoutSeconds);
    if (!reply) return null;
    try {
      return JSON.parse(reply[1]);
    } catch {
      return null;
    }
  } finally {
    blockingConn.disconnect();
  }
}
