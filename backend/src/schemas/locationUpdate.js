import { z } from 'zod';

export const locationUpdateSchema = z.object({
  userId: z.string().uuid(),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  recordedAt: z.string().datetime(),
  accuracyMeters: z.number().positive().optional(),
});
