import { AgentDispatchClient, RoomServiceClient, SipClient } from 'livekit-server-sdk';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';

function requireLiveKitEnv() {
  const missing = ['LIVEKIT_URL', 'LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET'].filter((k) => !env[k]);
  if (missing.length) {
    throw new Error(`Missing LiveKit configuration: ${missing.join(', ')}`);
  }
}

let sipClient;
let agentDispatchClient;
let roomServiceClient;

function getSipClient() {
  requireLiveKitEnv();
  sipClient ??= new SipClient(env.LIVEKIT_URL, env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET);
  return sipClient;
}

function getAgentDispatchClient() {
  requireLiveKitEnv();
  agentDispatchClient ??= new AgentDispatchClient(env.LIVEKIT_URL, env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET);
  return agentDispatchClient;
}

function getRoomServiceClient() {
  requireLiveKitEnv();
  roomServiceClient ??= new RoomServiceClient(env.LIVEKIT_URL, env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET);
  return roomServiceClient;
}

export function buildRoomName(eventId, attemptNumber) {
  return `emergency-${eventId}-${attemptNumber}`;
}

// Maps a LiveKit SipCallError's SIP response code to our call_attempts.status
// enum. Reference: RFC 3261 §21 (SIP response codes) and Telnyx's usage of them.
export function mapSipErrorToStatus(sipCallError) {
  const code = sipCallError?.sipStatusCode;

  if (code === 486 || code === 600) return 'busy'; // Busy Here / Busy Everywhere
  if (code === 480 || code === 487 || code === 408) return 'no_answer'; // Temporarily Unavailable / Request Terminated / Timeout
  if (code === 603) return 'no_answer'; // Decline
  // Anything else (invalid number, trunk/auth failure, 5xx, no SIP code at all) is an infra/config failure.
  return 'failed';
}

/**
 * Dispatches the voice agent into a fresh room, THEN places the outbound SIP
 * call into that same room. Order matters: the agent must already be present
 * and ready before the callee's phone starts ringing, so it can speak the
 * instant the call connects — never dial first and dispatch second.
 *
 * Resolves once the call is answered, or the callee doesn't pick up / the
 * trunk rejects the call (waitUntilAnswered: true — this never fires and
 * forgets). Never throws for call-outcome failures (busy/no-answer/etc.) —
 * only for LiveKit API/config errors, which the caller should treat as a
 * bug, not a normal "try the next contact" case.
 */
export async function placeOutboundCall({
  eventId,
  attemptNumber,
  toNumber,
  agentMetadata,
  sipTrunkId,
  callerIdNumber,
  ringingTimeoutSeconds = 30,
  maxCallDurationSeconds = 600,
}) {
  const roomName = buildRoomName(eventId, attemptNumber);
  const dispatchClient = getAgentDispatchClient();
  const sip = getSipClient();

  logger.info({ roomName, attemptNumber, eventId, toNumber }, 'Dispatching voice agent ahead of outbound call');

  await dispatchClient.createDispatch(roomName, env.LIVEKIT_AGENT_NAME, {
    metadata: JSON.stringify(agentMetadata),
  });

  try {
    const participant = await sip.createSipParticipant(sipTrunkId, toNumber, roomName, {
      participantIdentity: `contact-attempt-${attemptNumber}`,
      participantName: 'Emergency contact',
      fromNumber: callerIdNumber,
      waitUntilAnswered: true,
      ringingTimeout: ringingTimeoutSeconds,
      maxCallDuration: maxCallDurationSeconds,
    });

    logger.info({ roomName, attemptNumber, eventId }, 'Outbound call answered');
    return { outcome: 'answered', roomName, sipCallId: participant.sipCallId ?? null };
  } catch (err) {
    const status = mapSipErrorToStatus(err);
    logger.warn(
      { roomName, attemptNumber, eventId, sipStatusCode: err?.sipStatusCode, sipStatus: err?.sipStatus, message: err?.message },
      'Outbound call did not connect'
    );

    // No callee ever joined — nothing for the dispatched agent to do. Tear
    // the room down so it doesn't linger with an idle agent participant.
    await getRoomServiceClient()
      .deleteRoom(roomName)
      .catch((cleanupErr) => {
        logger.warn({ err: cleanupErr, roomName }, 'Failed to clean up room after failed call attempt');
      });

    return {
      outcome: status,
      roomName,
      sipCallId: null,
      error: { message: err.message, sipStatusCode: err?.sipStatusCode ?? null, sipStatus: err?.sipStatus ?? null },
    };
  }
}
