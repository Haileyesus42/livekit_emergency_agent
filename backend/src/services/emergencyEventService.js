import { pool, withTransaction } from '../db/pool.js';

export async function createEmergencyEvent({ userId, triggerSource, triggeredAt, location, rawPayload }) {
  return withTransaction(async (client) => {
    const eventResult = await client.query(
      `INSERT INTO emergency_events
         (user_id, trigger_source, triggered_at, location_latitude, location_longitude, location_recorded_at, raw_payload)
       VALUES ($1, $2, COALESCE($3, now()), $4, $5, $6, $7)
       RETURNING id, user_id, trigger_source, triggered_at,
                 location_latitude, location_longitude, location_recorded_at`,
      [
        userId,
        triggerSource,
        triggeredAt ?? null,
        location?.latitude ?? null,
        location?.longitude ?? null,
        location?.recordedAt ?? null,
        JSON.stringify(rawPayload),
      ]
    );

    const event = eventResult.rows[0];

    await client.query(
      `INSERT INTO emergency_event_status_log (event_id, status, detail) VALUES ($1, 'triggered', $2)`,
      [event.id, JSON.stringify({ triggerSource })]
    );

    return event;
  });
}

// One-time backfill permitted by the restricted trigger from migration 002.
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
