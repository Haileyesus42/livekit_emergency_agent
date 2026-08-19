import { z } from 'zod';

// Full context arrives in the request body — this service has no local
// users/contacts/medical table of its own (backend-main's ClientUser/Wisper
// in MongoDB is the source of truth). See docs/INTEGRATION.md for the exact
// contract this is meant to match on the caller's (ai-concierge's) side.
export const dispatchRequestSchema = z.object({
  requestId: z.string().min(1),
  userId: z.string().min(1),
  triggerSource: z.string().min(1),
  triggeredAt: z.string().datetime().optional(),
  location: z
    .object({
      latitude: z.number().min(-90).max(90),
      longitude: z.number().min(-180).max(180),
      recordedAt: z.string().datetime().optional(),
    })
    .optional(),
  user: z.object({
    fullName: z.string().min(1),
    preferredLanguage: z.string().optional(),
  }),
  medical: z
    .object({
      bloodType: z.string().optional(),
      allergies: z.array(z.string()).optional(),
      medications: z.array(z.string()).optional(),
      conditions: z.array(z.string()).optional(),
      emergencyNotes: z.string().optional(),
    })
    .optional(),
  contacts: z.array(
    z.object({
      id: z.string().optional(), // caller's own contact id, if it has one — not used as a local FK, kept only for their cross-referencing
      fullName: z.string().min(1),
      phoneNumber: z.string().min(1),
      relationship: z.string().optional(),
      priority: z.number().int().positive().optional(),
    })
  ),
});
