import { logger } from '../config/logger.js';
import { env } from '../config/env.js';
import { getOutboundCallerId, getSipTrunkId } from '../config/telephony.js';
import { getEmergencyContext } from '../services/emergencyContextService.js';
import { formatCoordinatesFallback, reverseGeocode } from '../services/geocodingService.js';
import { placeOutboundCall } from '../services/outboundCallService.js';
import { withCallSlot } from '../queue/callSlotQueue.js';
import { waitForAmdResult } from '../queue/amdSignal.js';
import { insertCallAttempt, completeCallAttempt, markCallAttemptAnswered } from '../services/callAttemptService.js';
import { sendSmsFallback } from '../services/smsFallbackService.js';
import { appendEventStatus, setEventGeocodedAddress } from '../services/emergencyEventService.js';

const MAX_CONTACT_ATTEMPTS = 3;
const MACHINE_AMD_CATEGORIES = new Set(['machine-ivr', 'machine-vm', 'machine-unavailable']);

// The full SOS pipeline: fetch profile -> geocode -> dial contacts in
// priority order (up to 3) -> SMS fallback if none answer. Runs entirely
// off the webhook's request/response cycle (see routes/emergencyWebhook.js).
// Every step appends to emergency_event_status_log so the whole run is
// reconstructable from the audit trail even if the process dies mid-flight.
export async function handleEmergencyEvent(event) {
  const eventId = event.id;

  try {
    const context = await getEmergencyContext(event.user_id);

    if (!context) {
      await appendEventStatus(eventId, 'cancelled', { reason: 'user no longer active or found' });
      return;
    }

    const location = resolveLocation(event, context);
    const locationDescription = await describeLocation(eventId, location);

    if (context.contacts.length === 0) {
      await appendEventStatus(eventId, 'all_contacts_failed', { reason: 'no active emergency contacts on file' });
      await runSmsFallback(eventId, [], context.fullName, locationDescription);
      return;
    }

    const contactsToTry = context.contacts.slice(0, MAX_CONTACT_ATTEMPTS);
    const reached = await dialContactsInOrder({ eventId, event, context, contactsToTry, locationDescription });

    if (reached) {
      // The call is live; the agent is now handling Q&A with the contact.
      // Final resolution of the event is recorded when LiveKit reports the
      // room finished (step 9), not here.
      return;
    }

    await appendEventStatus(eventId, 'all_contacts_failed', { attemptsMade: contactsToTry.length });
    await runSmsFallback(eventId, contactsToTry, context.fullName, locationDescription);
  } catch (err) {
    logger.error({ err, eventId }, 'Emergency orchestration failed unexpectedly');
    await appendEventStatus(eventId, 'cancelled', { reason: 'internal error', message: err.message }).catch((logErr) => {
      logger.error({ err: logErr, eventId }, 'Failed to even record the cancellation — check DB connectivity');
    });
  }
}

function resolveLocation(event, context) {
  if (event.location_latitude != null && event.location_longitude != null) {
    return {
      latitude: Number(event.location_latitude),
      longitude: Number(event.location_longitude),
      recordedAt: event.location_recorded_at,
    };
  }
  if (context.lastLocation) {
    return {
      latitude: Number(context.lastLocation.latitude),
      longitude: Number(context.lastLocation.longitude),
      recordedAt: context.lastLocation.recordedAt,
    };
  }
  return null;
}

async function describeLocation(eventId, location) {
  if (!location) return null;

  const geocoded = await reverseGeocode(location.latitude, location.longitude);
  await setEventGeocodedAddress(eventId, geocoded);

  return geocoded ?? formatCoordinatesFallback(location.latitude, location.longitude);
}

async function dialContactsInOrder({ eventId, event, context, contactsToTry, locationDescription }) {
  for (let i = 0; i < contactsToTry.length; i++) {
    const contact = contactsToTry[i];
    const attemptNumber = i + 1;

    await appendEventStatus(eventId, 'calling', {
      attemptNumber,
      contactId: contact.id,
      contactName: contact.fullName,
      priority: contact.priority,
    });

    const attemptRow = await insertCallAttempt({
      eventId,
      contactId: contact.id,
      attemptNumber,
      contactSnapshot: contact,
    });

    const callResult = await attemptCall({
      eventId,
      event,
      context,
      contact,
      attemptNumber,
      attemptId: attemptRow.id,
      locationDescription,
    });

    if (callResult.outcome === 'answered') {
      // Not finished yet — the conversation is ongoing. ended_at/duration
      // are set later by finalizeAnsweredCallAttempt when LiveKit's
      // room_finished webhook reports the call actually ended (step 9).
      await markCallAttemptAnswered(attemptRow.id, {
        sipCallId: callResult.sipCallId,
        livekitRoomName: callResult.roomName,
      });

      // The SIP layer only knows *something* picked up — it can't tell a
      // person from voicemail. Wait for the agent's AMD verdict (reported
      // via POST /webhooks/agent/amd-result) before deciding whether this
      // attempt actually reached someone. No verdict within the timeout
      // (agent crashed, callback lost, etc.) defaults to "assume human" —
      // abandoning a real answer because a signal was slow is worse than
      // occasionally treating an unclassified pickup as reached.
      const amdVerdict = await waitForAmdResult(attemptRow.id, env.AMD_WAIT_TIMEOUT_SECONDS * 1000);
      const isMachine = amdVerdict && MACHINE_AMD_CATEGORIES.has(amdVerdict.category);

      if (!isMachine) {
        await appendEventStatus(eventId, 'contact_reached', {
          attemptNumber,
          contactId: contact.id,
          contactName: contact.fullName,
          amdCategory: amdVerdict?.category ?? 'no_verdict_assumed_human',
        });
        return true;
      }

      // Voicemail/IVR — the agent already ended the call without leaving a
      // message (see agent/main.py). Move on to the next contact.
      await appendEventStatus(eventId, 'escalated_next_contact', {
        attemptNumber,
        contactId: contact.id,
        outcome: 'voicemail_detected',
        amdCategory: amdVerdict.category,
      });
      continue;
    }

    await completeCallAttempt(attemptRow.id, {
      status: callResult.outcome,
      sipCallId: callResult.sipCallId,
      livekitRoomName: callResult.roomName,
      errorDetail: callResult.error?.message ?? null,
    });

    await appendEventStatus(eventId, 'escalated_next_contact', {
      attemptNumber,
      contactId: contact.id,
      outcome: callResult.outcome,
    });
  }

  return false;
}

async function attemptCall({ eventId, event, context, contact, attemptNumber, attemptId, locationDescription }) {
  try {
    const agentMetadata = {
      eventId,
      attemptId,
      attemptNumber,
      user: { fullName: context.fullName },
      emergency: {
        triggerSource: event.trigger_source,
        triggeredAt: event.triggered_at,
        locationDescription,
      },
      medical: context.medical,
      contact: { fullName: contact.fullName, relationship: contact.relationship },
    };

    // The first attempt at a brand-new SOS jumps the 'urgent' lane; escalating
    // to the 2nd/3rd contact on an event already in progress waits behind it.
    return await withCallSlot({
      lane: attemptNumber === 1 ? 'urgent' : 'standard',
      eventId,
      attemptNumber,
      run: () =>
        placeOutboundCall({
          eventId,
          attemptNumber,
          toNumber: contact.phoneNumber,
          agentMetadata,
          sipTrunkId: getSipTrunkId(),
          callerIdNumber: getOutboundCallerId(attemptNumber),
        }),
    });
  } catch (err) {
    // Config/API-level failure (missing trunk, LiveKit unreachable, etc.) —
    // distinct from a normal busy/no-answer outcome, but must not abort the
    // whole chain; the next contact still deserves a try.
    logger.error({ err, eventId, attemptNumber }, 'Outbound call attempt errored before a SIP outcome was reached');
    return { outcome: 'failed', roomName: null, sipCallId: null, error: { message: err.message } };
  }
}

async function runSmsFallback(eventId, contacts, userFullName, locationDescription) {
  if (contacts.length === 0) {
    await appendEventStatus(eventId, 'sms_fallback_sent', { contactCount: 0, note: 'no contacts to notify' });
    return;
  }

  try {
    await sendSmsFallback({ eventId, contacts, userFullName, locationDescription });
  } catch (err) {
    // sendSmsFallback already logs a 'failed' row per contact on error —
    // this only guards against something failing before that, so the
    // status log still reflects reality either way.
    logger.error({ err, eventId }, 'SMS fallback failed unexpectedly');
  }

  await appendEventStatus(eventId, 'sms_fallback_sent', { contactCount: contacts.length });
}
