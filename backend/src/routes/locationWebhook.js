import { Router } from 'express';
import { verifyHmacSignature } from '../middleware/verifyHmac.js';
import { env } from '../config/env.js';
import { AppError } from '../middleware/errorHandler.js';
import { locationUpdateSchema } from '../schemas/locationUpdate.js';
import { userExistsAndActive } from '../services/userService.js';
import { insertLocationPing } from '../services/locationService.js';

export const locationWebhookRouter = Router();

// Unlike the SOS webhook, this has no expensive downstream work — it's a
// single insert, so it responds synchronously rather than 202+async.
locationWebhookRouter.post(
  '/webhooks/location/update',
  verifyHmacSignature({ secret: env.MOBILE_WEBHOOK_HMAC_SECRET }),
  async (req, res, next) => {
    try {
      const parsed = locationUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError('Invalid payload', 400, parsed.error.flatten());
      }
      const payload = parsed.data;

      const exists = await userExistsAndActive(payload.userId);
      if (!exists) {
        throw new AppError('Unknown or inactive user', 404);
      }

      await insertLocationPing(payload);

      res.status(201).json({ status: 'recorded' });
    } catch (err) {
      next(err);
    }
  }
);
