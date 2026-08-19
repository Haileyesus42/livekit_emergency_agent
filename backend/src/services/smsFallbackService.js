import AfricasTalking from 'africastalking';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { pool } from '../db/pool.js';

let client;
function getClient() {
  if (!env.AFRICASTALKING_USERNAME || !env.AFRICASTALKING_API_KEY) {
    throw new Error('Missing AFRICASTALKING_USERNAME/AFRICASTALKING_API_KEY — cannot send SMS fallback');
  }
  client ??= AfricasTalking({ username: env.AFRICASTALKING_USERNAME, apiKey: env.AFRICASTALKING_API_KEY });
  return client;
}

// Ethiopia (+251) supports Africa's Talking's "SMS (Bulk)" product but not
// a custom alphanumeric sender ID (that's a Kenya-tier feature) — omitting
// `from` entirely (rather than sending an unsupported sender ID) lets the
// provider fall back to its default shared sender for that corridor.
// AFRICASTALKING_SENDER_ID still applies for corridors where it IS supported.
function buildFallbackMessage({ userFullName, locationDescription }) {
  const parts = [`Umojee SOS: ${userFullName} triggered an emergency alert and could not be reached by phone.`];
  if (locationDescription) {
    parts.push(`Last known location: ${locationDescription}.`);
  }
  parts.push('Please check on them urgently.');
  return parts.join(' ');
}

function normalizePhone(number) {
  return String(number ?? '').replace(/[^\d+]/g, '');
}

// Africa's Talking only confirms carrier acceptance at send time ("Success"
// vs everything else — InvalidPhoneNumber, InsufficientBalance,
// CouldNotRoute, etc.); true delivery confirmation requires a separate
// delivery-report webhook, which is out of scope here — 'sent' means
// accepted for delivery, not confirmed delivered.
function mapProviderStatus(statusText) {
  return statusText === 'Success' ? 'sent' : 'failed';
}

async function logSmsResult(eventId, contact, { status, providerMessageId = null, errorDetail = null }) {
  await pool.query(
    `INSERT INTO sms_fallback_log (event_id, contact_id, contact_snapshot, phone_number, status, provider_message_id, error_detail)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [eventId, contact.id, JSON.stringify(contact), contact.phoneNumber, status, providerMessageId, errorDetail]
  );
}

// Sends one bulk request covering all contacts (Africa's Talking's bulk API
// accepts an array of recipients in a single call and returns a per-number
// Recipients[] result), then logs each contact's outcome individually so
// the audit trail stays per-contact even though the send itself is batched.
export async function sendSmsFallback({ eventId, contacts, userFullName, locationDescription }) {
  const message = buildFallbackMessage({ userFullName, locationDescription });

  let recipients;
  try {
    const result = await getClient().SMS.send({
      to: contacts.map((c) => c.phoneNumber),
      message,
      ...(env.AFRICASTALKING_SENDER_ID ? { from: env.AFRICASTALKING_SENDER_ID } : {}),
    });
    recipients = result?.SMSMessageData?.Recipients ?? [];
  } catch (err) {
    logger.error({ err, eventId }, "Africa's Talking SMS request failed before any per-recipient status was returned");
    await Promise.all(
      contacts.map((contact) => logSmsResult(eventId, contact, { status: 'failed', errorDetail: err.message }))
    );
    return;
  }

  await Promise.all(
    contacts.map((contact) => {
      const recipient = recipients.find((r) => normalizePhone(r.number) === normalizePhone(contact.phoneNumber));

      if (!recipient) {
        return logSmsResult(eventId, contact, {
          status: 'failed',
          errorDetail: 'No delivery status returned by provider for this number',
        });
      }

      const status = mapProviderStatus(recipient.status);
      return logSmsResult(eventId, contact, {
        status,
        providerMessageId: recipient.messageId ?? null,
        errorDetail: status === 'failed' ? (recipient.status ?? 'Unknown provider error') : null,
      });
    })
  );

  logger.info(
    { eventId, contactCount: contacts.length, sent: recipients.filter((r) => r.status === 'Success').length },
    'SMS fallback dispatched'
  );
}
