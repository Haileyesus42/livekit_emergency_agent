import { Router } from 'express';
import { verifyTrustedHeaders } from '../middleware/verifyTrustedHeaders.js';
import { env } from '../config/env.js';
import { AppError } from '../middleware/errorHandler.js';
import { dispatchRequestSchema } from '../schemas/dispatchRequest.js';
import { createEmergencyEvent } from '../services/emergencyEventService.js';
import { handleEmergencyEvent } from '../orchestrator/handleEmergency.js';

export const dispatchRouter = Router();

// The one entry point into this service. Intended caller: backend-main's
// services/ai-concierge, from emergency_routes.py::_send_voice(), as a new
// EMERGENCY_VOICE_PROVIDER=livekit branch — see docs/INTEGRATION.md for the
// full contract this is meant to satisfy on their side.
dispatchRouter.post(
  '/dispatch',
  verifyTrustedHeaders({ secret: env.INTERNAL_EVENT_TOKEN }),
  async (req, res, next) => {
    try {
      const parsed = dispatchRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError('Invalid payload', 400, parsed.error.flatten());
      }
      const payload = parsed.data;

      if (payload.userId !== req.trustedUserId) {
        throw new AppError('Dispatch user identity mismatch', 403);
      }

      // The event row (with its user/medical/contacts snapshot) + initial
      // status log entry are written synchronously — this is the audit
      // record and must exist before we ack the caller. Everything after
      // this (geocoding, calling contacts) happens off the request/response
      // cycle. ON CONFLICT on requestId makes a retried dispatch a safe
      // no-op instead of a second, parallel call chain.
      const { event, isDuplicate } = await createEmergencyEvent({
        externalUserId: payload.userId,
        externalRequestId: payload.requestId,
        triggerSource: payload.triggerSource,
        triggeredAt: payload.triggeredAt,
        location: payload.location,
        user: payload.user,
        medical: payload.medical,
        contacts: payload.contacts,
        rawPayload: payload,
      });

      res.status(202).json({ eventId: event.id, status: isDuplicate ? 'already_accepted' : 'accepted' });

      if (!isDuplicate) {
        handleEmergencyEvent(event).catch((err) => {
          req.log.error({ err, eventId: event.id }, 'Unhandled orchestrator error');
        });
      }
    } catch (err) {
      next(err);
    }
  }
);
