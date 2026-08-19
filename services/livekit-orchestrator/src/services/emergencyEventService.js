import { pool, withTransaction } from '../db/pool.js';

// Every field the orchestrator needs (user, medical, contacts) is snapshotted
// directly from the dispatch request — backend-main's ClientUser/Wisper
// (MongoDB) is the source of truth for that data, this service has no local
// copy of it. `externalRequestId` is the caller's own idempotency key
// (backend-main's x-idempotency-key/request_id) — the unique index on it is
// what makes a retried dispatch a safe no-op instead of a duplicate call chain.
export async function createEmergencyEvent({
  externalUserId,
  externalRequestId,
  triggerSource,
  triggeredAt,
  location,
  user,
  medical,
  contacts,
  rawPayload,
}) {
  return withTransaction(async (client) => {
    const eventResult = await client.query(
      `INSERT INTO emergency_events
         (external_user_id, external_request_id, trigger_source, triggered_at,
          location_latitude, location_longitude, location_recorded_at,
          user_snapshot, medical_snapshot, contacts_snapshot, raw_payload)
       VALUES ($1, $2, $3, COALESCE($4, now()), $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (external_request_id) DO NOTHING
       RETURNING id, external_user_id, trigger_source, triggered_at,
                 location_latitude, location_longitude, location_recorded_at,
                 user_snapshot, medical_snapshot, contacts_snapshot`,
      [
        externalUserId,
        externalRequestId,
        triggerSource,
        triggeredAt ?? null,
        location?.latitude ?? null,
        location?.longitude ?? null,
        location?.recordedAt ?? null,
        JSON.stringify(user),
        JSON.stringify(medical ?? {}),
        JSON.stringify(contacts ?? []),
        JSON.stringify(rawPayload),
      ]
    );

    // Conflict on external_request_id — a retried dispatch. Return the
    // existing row instead of starting a second call chain for it.
    if (eventResult.rowCount === 0) {
      const existing = await client.query(
        `SELECT id, external_user_id, trigger_source, triggered_at,
                location_latitude, location_longitude, location_recorded_at,
                user_snapshot, medical_snapshot, contacts_snapshot
         FROM emergency_events WHERE external_request_id = $1`,
        [externalRequestId]
      );
      return { event: existing.rows[0], isDuplicate: true };
    }

    const event = eventResult.rows[0];

    await client.query(
      `INSERT INTO emergency_event_status_log (event_id, status, detail) VALUES ($1, 'triggered', $2)`,
      [event.id, JSON.stringify({ triggerSource })]
    );

    return { event, isDuplicate: false };
  });
}

// One-time backfill permitted by the restricted trigger in the schema.
// Silently does nothing if already set (WHERE clause won't match, so the
// trigger's "already set" guard never fires) or if geocoding produced nothing.
export async function setEventGeocodedAddress(eventId, geocodedAddress) {
  if (!geocodedAddress) return;
  await pool.query(
    `UPDATE emergency_events SET geocoded_address = $2 WHERE id = $1 AND geocoded_address IS NULL`,
    [eventId, geocodedAddress]
  );
}

export async function appendEventStatus(eventId, status, detail = {}) {
  await pool.query(
    `INSERT INTO emergency_event_status_log (event_id, status, detail) VALUES ($1, $2, $3)`,
    [eventId, status, JSON.stringify(detail)]
  );
}
