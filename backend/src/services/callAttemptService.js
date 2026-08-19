import { pool } from '../db/pool.js';

// Written before the call is placed, so an attempt is on the record even if
// the process crashes mid-call.
export async function insertCallAttempt({ eventId, contactId, attemptNumber, contactSnapshot }) {
  const result = await pool.query(
    `INSERT INTO call_attempts (event_id, contact_id, attempt_number, contact_snapshot, status)
     VALUES ($1, $2, $3, $4, 'dialing')
     RETURNING id, started_at`,
    [eventId, contactId, attemptNumber, JSON.stringify(contactSnapshot)]
  );
  return result.rows[0];
}

// For a final, non-answered outcome (busy/no_answer/failed) — the attempt is
// fully over the moment placeOutboundCall returns, so ended_at is set now.
export async function completeCallAttempt(id, { status, sipCallId, livekitRoomName, amdResult, errorDetail }) {
  await pool.query(
    `UPDATE call_attempts
     SET status = $2,
         sip_call_id = $3,
         livekit_room_name = $4,
         amd_result = $5,
         error_detail = $6,
         ended_at = now(),
         duration_seconds = EXTRACT(EPOCH FROM (now() - started_at))::int
     WHERE id = $1`,
    [id, status, sipCallId ?? null, livekitRoomName ?? null, amdResult ?? null, errorDetail ?? null]
  );
}

// `waitUntilAnswered: true` resolves the instant the call is picked up, not
// when it ends — the agent/contact conversation is still ongoing. So an
// answered attempt is NOT finished yet: ended_at/duration stay null until
// LiveKit's room_finished webhook reports the call actually ended (see
// finalizeAnsweredCallAttempt below).
export async function markCallAttemptAnswered(id, { sipCallId, livekitRoomName }) {
  await pool.query(
    `UPDATE call_attempts
     SET status = 'answered', sip_call_id = $2, livekit_room_name = $3
     WHERE id = $1`,
    [id, sipCallId ?? null, livekitRoomName ?? null]
  );
}

// Records the AMD (answering machine detection) verdict reported by the
// voice agent. Deliberately separate from `status` — a voicemail/IVR is
// still a SIP-level 'answered' call, just not a human; the orchestrator
// decides what to do with that distinction, this just persists it.
export async function recordAmdResult(id, amdResult) {
  await pool.query(`UPDATE call_attempts SET amd_result = $2 WHERE id = $1`, [id, amdResult]);
}

// Called from the LiveKit room_finished webhook handler. Matches only a
// still-open ('answered', ended_at IS NULL) attempt for this room, so a
// duplicate webhook delivery is a harmless no-op (WHERE matches nothing the
// second time) rather than double-counting duration.
export async function finalizeAnsweredCallAttempt(livekitRoomName) {
  const result = await pool.query(
    `UPDATE call_attempts
     SET ended_at = now(),
         duration_seconds = EXTRACT(EPOCH FROM (now() - started_at))::int
     WHERE livekit_room_name = $1 AND status = 'answered' AND ended_at IS NULL
     RETURNING id, event_id, duration_seconds`,
    [livekitRoomName]
  );
  return result.rows[0] ?? null;
}
