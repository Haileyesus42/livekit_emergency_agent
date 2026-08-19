import { Router } from 'express';
import { verifyHmacSignature } from '../middleware/verifyHmac.js';
import { env } from '../config/env.js';
import { AppError } from '../middleware/errorHandler.js';
import { emergencySosSchema } from '../schemas/emergencyWebhook.js';
import { userExistsAndActive } from '../services/userService.js';
import { createEmergencyEvent } from '../services/emergencyEventService.js';
import { handleEmergencyEvent } from '../orchestrator/handleEmergency.js';

export const emergencyWebhookRouter = Router();

emergencyWebhookRouter.post(
  '/webhooks/emergency/sos',
  verifyHmacSignature({ secret: env.MOBILE_WEBHOOK_HMAC_SECRET }),
  async (req, res, next) => {
    try {
      const parsed = emergencySosSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError('Invalid payload', 400, parsed.error.flatten());
      }
      const payload = parsed.data;

      const exists = await userExistsAndActive(payload.userId);
      if (!exists) {
        throw new AppError('Unknown or inactive user', 404);
      }

      // The event row + initial status log entry are written synchronously —
      // this is the audit record and must exist before we tell the mobile
      // app we accepted the SOS. Everything after this (fetching the full
      // profile, calling contacts) happens off the request/response cycle.
      const event = await createEmergencyEvent({
        userId: payload.userId,
        triggerSource: payload.triggerSource,
        triggeredAt: payload.triggeredAt,
        location: payload.location,
        rawPayload: payload,
      });

      res.status(202).json({ eventId: event.id, status: 'accepted' });

      handleEmergencyEvent(event).catch((err) => {
        req.log.error({ err, eventId: event.id }, 'Unhandled orchestrator error');
      });
    } catch (err) {
      next(err);
    }
  }
);
