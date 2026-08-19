import express, { Router } from 'express';
import { WebhookReceiver } from 'livekit-server-sdk';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { finalizeAnsweredCallAttempt } from '../services/callAttemptService.js';
import { appendEventStatus } from '../services/emergencyEventService.js';
import { releaseCallSlotForRoom } from '../queue/callSlotQueue.js';

export const livekitWebhookRouter = Router();

let receiver;
function getReceiver() {
  if (!env.LIVEKIT_API_KEY || !env.LIVEKIT_API_SECRET) {
    throw new Error('Missing LIVEKIT_API_KEY/LIVEKIT_API_SECRET — cannot verify LiveKit webhooks');
  }
  receiver ??= new WebhookReceiver(env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET);
  return receiver;
}

// LiveKit sends `Content-Type: application/webhook+json` (not
// application/json) specifically so generic JSON body parsers skip it and
// leave the raw bytes intact — signature verification hashes the exact raw
// body. `type: '*/*'` makes this parser capture the body regardless of
// content-type, independent of the global express.json() parser in app.js.
livekitWebhookRouter.post('/webhooks/livekit', express.raw({ type: '*/*', limit: '64kb' }), async (req, res) => {
  let event;
  try {
    const body = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
    event = await getReceiver().receive(body, req.get('Authorization'));
  } catch (err) {
    logger.warn({ err: err.message }, 'Rejected LiveKit webhook: signature verification failed');
    res.status(401).json({ error: { message: 'Invalid webhook signature' } });
    return;
  }

  // Verified — ack immediately so LiveKit doesn't retry, process async.
  res.status(200).json({ received: true });

  handleLiveKitEvent(event).catch((err) => {
    logger.error({ err, event: event?.event }, 'Unhandled error processing LiveKit webhook');
  });
});

async function handleLiveKitEvent(event) {
  switch (event.event) {
    case 'room_finished':
      await handleRoomFinished(event);
      break;
    default:
      logger.debug({ event: event.event, room: event.room?.name }, 'Ignoring LiveKit webhook event');
  }
}

async function handleRoomFinished(event) {
  const roomName = event.room?.name;
  if (!roomName) return;

  const finalized = await finalizeAnsweredCallAttempt(roomName);
  if (finalized) {
    logger.info(
      { roomName, eventId: finalized.event_id, durationSeconds: finalized.duration_seconds },
      'Emergency call ended'
    );
    await appendEventStatus(finalized.event_id, 'resolved', {
      roomName,
      durationSeconds: finalized.duration_seconds,
    });
  }

  // Frees the global call slot this room was holding (if any) and promotes
  // the next queued attempt — this is the actual queue-draining trigger for
  // calls that were answered and ran a real conversation (see callSlotQueue.js).
  await releaseCallSlotForRoom(roomName);
}
