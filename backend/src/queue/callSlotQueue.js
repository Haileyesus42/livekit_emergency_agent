import { randomUUID } from 'node:crypto';
import { redis } from './redisClient.js';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';

// Redis-backed distributed semaphore: caps outbound emergency calls at
// MAX_CONCURRENT_CALLS across however many backend instances share this
// Redis, with two priority lanes so a brand-new SOS's first call attempt
// never sits behind another event's retry/escalation attempts.
//
// A "slot" is held for the entire duration a call attempt occupies a LiveKit
// room + SIP leg — from dial to hangup — not just while placing the call.

const ACTIVE_KEY = 'umojee:call-slots:active'; // ZSET: member=slotId, score=leaseExpiresAtMs
const URGENT_KEY = 'umojee:call-queue:urgent'; // ZSET: member=waiterId, score=enqueuedAtMs
const STANDARD_KEY = 'umojee:call-queue:standard'; // ZSET: member=waiterId, score=enqueuedAtMs
const NOTIFY_PREFIX = 'umojee:call-queue:wait:'; // LIST per waiter, used to signal promotion
const ROOM_INDEX_KEY = 'umojee:call-slots:room-index'; // HASH: field=roomName, value=slotId

const MAX_SLOTS = env.MAX_CONCURRENT_CALLS;
const LEASE_MS = env.CALL_SLOT_LEASE_SECONDS * 1000;
const WAIT_TIMEOUT_MS = env.CALL_QUEUE_WAIT_TIMEOUT_SECONDS * 1000;
const NOTIFY_TTL_SECONDS = env.CALL_QUEUE_WAIT_TIMEOUT_SECONDS + 30;

// KEYS: [active, urgent, standard]  ARGV: [nowMs, maxSlots, leaseMs, waiterId, lane]
// Atomically: reclaim expired leases, then either take a free slot now or
// join the requested priority lane. One round trip, no check-then-act race.
const ACQUIRE_OR_ENQUEUE_SCRIPT = `
  redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
  local activeCount = redis.call('ZCARD', KEYS[1])
  if activeCount < tonumber(ARGV[2]) then
    redis.call('ZADD', KEYS[1], tonumber(ARGV[1]) + tonumber(ARGV[3]), ARGV[4])
    return 1
  end
  local laneKey = KEYS[2]
  if ARGV[5] == 'standard' then
    laneKey = KEYS[3]
  end
  redis.call('ZADD', laneKey, ARGV[1], ARGV[4])
  return 0
`;

// KEYS: [active, urgent, standard]
// ARGV: [nowMs, maxSlots, leaseMs, notifyPrefix, notifyTtlSeconds, slotIdToRelease]
// Atomically: release the finishing slot (if any), reclaim expired leases,
// then promote waiters — urgent lane first — into any freed capacity,
// notifying each one via its own list. Also doubles as the crash-recovery
// sweep when called with an empty slotIdToRelease.
const RELEASE_AND_PROMOTE_SCRIPT = `
  if ARGV[6] ~= '' then
    redis.call('ZREM', KEYS[1], ARGV[6])
  end
  redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
  local maxSlots = tonumber(ARGV[2])
  local promoted = {}
  while true do
    local activeCount = redis.call('ZCARD', KEYS[1])
    if activeCount >= maxSlots then break end
    local nextWaiter = redis.call('ZPOPMIN', KEYS[2], 1)
    if #nextWaiter == 0 then
      nextWaiter = redis.call('ZPOPMIN', KEYS[3], 1)
    end
    if #nextWaiter == 0 then break end
    local waiterId = nextWaiter[1]
    redis.call('ZADD', KEYS[1], tonumber(ARGV[1]) + tonumber(ARGV[3]), waiterId)
    local notifyKey = ARGV[4] .. waiterId
    redis.call('RPUSH', notifyKey, 'go')
    redis.call('EXPIRE', notifyKey, tonumber(ARGV[5]))
    table.insert(promoted, waiterId)
  end
  return promoted
`;

redis.defineCommand('acquireOrEnqueue', { numberOfKeys: 3, lua: ACQUIRE_OR_ENQUEUE_SCRIPT });
redis.defineCommand('releaseAndPromote', { numberOfKeys: 3, lua: RELEASE_AND_PROMOTE_SCRIPT });

async function acquireOrEnqueue(waiterId, lane) {
  const result = await redis.acquireOrEnqueue(
    ACTIVE_KEY,
    URGENT_KEY,
    STANDARD_KEY,
    Date.now(),
    MAX_SLOTS,
    LEASE_MS,
    waiterId,
    lane
  );
  return result === 1;
}

async function releaseAndPromote(slotIdToRelease = '') {
  return redis.releaseAndPromote(
    ACTIVE_KEY,
    URGENT_KEY,
    STANDARD_KEY,
    Date.now(),
    MAX_SLOTS,
    LEASE_MS,
    NOTIFY_PREFIX,
    NOTIFY_TTL_SECONDS,
    slotIdToRelease
  );
}

async function waitForPromotion(waiterId, timeoutMs) {
  const notifyKey = `${NOTIFY_PREFIX}${waiterId}`;
  // BLPOP occupies the connection for the duration of the block, so it
  // needs its own connection rather than sharing the shared client.
  const blockingConn = redis.duplicate();
  try {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const remainingSeconds = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
      const reply = await blockingConn.blpop(notifyKey, remainingSeconds);
      if (reply) return true;

      // BLPOP's own timeout elapsed without a message. Rare boundary case:
      // the promoting RPUSH could have landed the instant after BLPOP gave
      // up. Check directly before looping (or giving up) instead of missing
      // a legitimately granted slot.
      const score = await redis.zscore(ACTIVE_KEY, waiterId);
      if (score !== null) return true;
    }
    return false;
  } finally {
    blockingConn.disconnect();
  }
}

/**
 * Runs `run()` only once a global call slot is available, queuing behind a
 * priority lane if all MAX_SLOTS are in use.
 *
 * @param {'urgent'|'standard'} lane - 'urgent' for a brand-new SOS's first
 *   contact attempt; 'standard' for escalation to the next contact on an
 *   event already in progress. Urgent always drains first.
 * @param {() => Promise<any>} run - the actual call placement; only invoked
 *   once the slot is held.
 *
 * Never throws for capacity/timeout reasons — if the queue wait exceeds
 * CALL_QUEUE_WAIT_TIMEOUT_SECONDS, returns a synthesized failed outcome so
 * the caller can log it and move to the next contact instead of hanging.
 *
 * IMPORTANT: `run()` (placeOutboundCall) resolves as soon as the call is
 * *answered* (waitUntilAnswered: true), not when it ends — the agent's
 * conversation with the contact is still ongoing at that point. So if the
 * outcome is 'answered', the slot is deliberately NOT released here. It
 * stays held (protected by the lease TTL as a crash safety net) until
 * releaseCallSlotForRoom() is called from the LiveKit room_finished webhook
 * handler (see routes/livekitWebhook.js). Every other outcome (busy,
 * no_answer, failed) is genuinely finished the moment run() returns, so it
 * releases immediately.
 */
export async function withCallSlot({ lane, eventId, attemptNumber, run }) {
  const waiterId = randomUUID();
  const queuedAt = Date.now();

  let acquired = await acquireOrEnqueue(waiterId, lane);

  if (!acquired) {
    logger.info({ eventId, attemptNumber, lane, waiterId }, 'All call slots busy — queued');
    acquired = await waitForPromotion(waiterId, WAIT_TIMEOUT_MS);
  }

  if (!acquired) {
    // Clean up any leftover queue entry — harmless no-op if we were
    // promoted and removed from the lane in the same instant.
    await Promise.all([redis.zrem(URGENT_KEY, waiterId), redis.zrem(STANDARD_KEY, waiterId)]);
    logger.error({ eventId, attemptNumber, lane, waiterId }, 'Timed out waiting for a free call slot');
    return {
      outcome: 'failed',
      roomName: null,
      sipCallId: null,
      error: { message: 'Timed out waiting for a free outbound call slot' },
    };
  }

  const waitedMs = Date.now() - queuedAt;
  if (waitedMs > 250) {
    logger.info({ eventId, attemptNumber, lane, waiterId, waitedMs }, 'Call slot acquired after queueing');
  }

  let result;
  try {
    result = await run();
  } catch (err) {
    await releaseAndPromote(waiterId).catch((releaseErr) => {
      logger.error({ err: releaseErr, waiterId }, 'Failed to release call slot after a run() error — it will self-expire via lease TTL');
    });
    throw err;
  }

  if (result?.outcome === 'answered' && result?.roomName) {
    await redis.hset(ROOM_INDEX_KEY, result.roomName, waiterId);
    logger.info({ eventId, attemptNumber, roomName: result.roomName, waiterId }, 'Call answered — slot held until room_finished');
  } else {
    await releaseAndPromote(waiterId).catch((err) => {
      logger.error({ err, waiterId }, 'Failed to release call slot — it will self-expire via lease TTL');
    });
  }

  return result;
}

/**
 * Called from the LiveKit room_finished webhook handler once an answered
 * call's room actually closes. Frees the slot that call was holding and
 * promotes the next queued attempt. Safe to call for a room that was never
 * registered (e.g. a call that was never answered, whose slot already
 * released immediately) — logs at debug and no-ops.
 */
export async function releaseCallSlotForRoom(roomName) {
  const waiterId = await redis.hget(ROOM_INDEX_KEY, roomName);
  if (!waiterId) {
    logger.debug({ roomName }, 'room_finished for a room with no held call slot (never answered, or already released)');
    return false;
  }
  await redis.hdel(ROOM_INDEX_KEY, roomName);
  await releaseAndPromote(waiterId);
  logger.info({ roomName, waiterId }, 'Call slot released after room_finished');
  return true;
}

// Crash-recovery safety net: reclaims leases from processes that died
// mid-call (never hit the `finally` above) and promotes any stranded
// waiters. Runs independently of any single call's lifecycle.
let sweepInterval;
export function startQueueSweeper(intervalMs = 15_000) {
  if (sweepInterval) return;
  sweepInterval = setInterval(() => {
    releaseAndPromote('').catch((err) => {
      logger.error({ err }, 'Call queue sweep failed');
    });
  }, intervalMs);
  sweepInterval.unref();
}

export function stopQueueSweeper() {
  clearInterval(sweepInterval);
  sweepInterval = undefined;
}

export async function getQueueStats() {
  const now = Date.now();
  const [activeCount, urgentQueued, standardQueued] = await Promise.all([
    redis.zcount(ACTIVE_KEY, now, '+inf'),
    redis.zcard(URGENT_KEY),
    redis.zcard(STANDARD_KEY),
  ]);
  return { activeCount, maxSlots: MAX_SLOTS, urgentQueued, standardQueued };
}
