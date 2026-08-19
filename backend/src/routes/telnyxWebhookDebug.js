import { Router } from 'express';
import { logger } from '../config/logger.js';

// Temporary diagnostic route — Telnyx's connection-level call event webhooks
// carry the real SIP hangup cause, which neither our own logs nor LiveKit's
// webhook (just "CLIENT_INITIATED") expose. Wired up to chase down calls
// that disconnect unprompted around 35-45s into a real conversation, right
// after real bidirectional audio started flowing. No signature verification
// since this is a throwaway local diagnostic, not a permanent endpoint —
// remove once the root cause is found.
export const telnyxWebhookDebugRouter = Router();

telnyxWebhookDebugRouter.post('/webhooks/telnyx-debug', (req, res) => {
  const payload = req.body?.data?.payload ?? {};
  const eventType = req.body?.data?.event_type;
  logger.info(
    {
      eventType,
      callControlId: payload.call_control_id,
      hangupCause: payload.hangup_cause,
      sipHangupCause: payload.sip_hangup_cause,
      hangupSource: payload.hangup_source,
      from: payload.from,
      to: payload.to,
      raw: payload,
    },
    'Telnyx call event'
  );
  res.status(200).json({ received: true });
});
