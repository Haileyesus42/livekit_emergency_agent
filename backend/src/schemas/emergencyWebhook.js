import { z } from 'zod';

export const emergencySosSchema = z.object({
  userId: z.string().uuid(),
  triggerSource: z.enum(['wake_word', 'button', 'manual']),
  triggeredAt: z.string().datetime().optional(),
  location: z
    .object({
      latitude: z.number().min(-90).max(90),
      longitude: z.number().min(-180).max(180),
      recordedAt: z.string().datetime(),
      accuracyMeters: z.number().positive().optional(),
    })
    .optional(),
});
