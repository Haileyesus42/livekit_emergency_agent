import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { env } from '../config/env.js';
import { AppError } from '../middleware/errorHandler.js';
import { recordAmdResult } from '../services/callAttemptService.js';
import { publishAmdResult } from '../queue/amdSignal.js';

export const agentCallbackRouter = Router();

const amdResultSchema = z.object({
  attemptId: z.string().uuid(),
  category: z.enum(['human', 'machine-ivr', 'machine-vm', 'machine-unavailable', 'uncertain']),
  reason: z.string().optional(),
  transcript: z.string().optional(),
});

function verifyBearerToken(req) {
  const header = req.get('Authorization') || '';
  const [scheme, token] = header.split(' ');
  if (scheme !== 'Bearer' || !token) return false;

  const expected = Buffer.from(env.AGENT_CALLBACK_SECRET);
  const provided = Buffer.from(token);
  return expected.length === provided.length && crypto.timingSafeEqual(expected, provided);
}

// Internal callback: the Python voice agent (routes/../../agent/main.py)
// reports its answering-machine-detection verdict here once it classifies
// the callee's greeting, so the orchestrator (which is blocked waiting on
// waitForAmdResult) knows whether to treat this as a real, human answer or
// escalate to the next contact.
agentCallbackRouter.post('/webhooks/agent/amd-result', async (req, res, next) => {
  try {
    if (!verifyBearerToken(req)) {
      throw new AppError('Invalid or missing agent callback credentials', 401);
    }

    const parsed = amdResultSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError('Invalid payload', 400, parsed.error.flatten());
    }
    const { attemptId, category, reason, transcript } = parsed.data;

    await recordAmdResult(attemptId, category);
    await publishAmdResult(attemptId, { category, reason, transcript });

    res.status(200).json({ received: true });
  } catch (err) {
    next(err);
  }
});
