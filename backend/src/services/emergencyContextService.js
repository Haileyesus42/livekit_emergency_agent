import { pool } from '../db/pool.js';

// One round trip: user identity, medical profile, active contacts (priority
// order), and last known location, assembled server-side with jsonb so the
// orchestrator never has to issue follow-up queries or joins in JS.
const EMERGENCY_CONTEXT_QUERY = `
  SELECT
    u.id AS user_id,
    u.full_name,
    u.phone_number,
    u.preferred_language,
    jsonb_build_object(
      'bloodType', mp.blood_type,
      'allergies', COALESCE(mp.allergies, '{}'),
      'medications', COALESCE(mp.medications, '{}'),
      'conditions', COALESCE(mp.conditions, '{}'),
      'emergencyNotes', mp.emergency_notes
    ) AS medical,
    (
      SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
          'id', ec.id,
          'fullName', ec.full_name,
          'phoneNumber', ec.phone_number,
          'relationship', ec.relationship,
          'priority', ec.priority
        ) ORDER BY ec.priority
      ), '[]'::jsonb)
      FROM emergency_contacts ec
      WHERE ec.user_id = u.id AND ec.is_active
    ) AS contacts,
    (
      SELECT jsonb_build_object(
        'latitude', lh.latitude,
        'longitude', lh.longitude,
        'accuracyMeters', lh.accuracy_meters,
        'recordedAt', lh.recorded_at
      )
      FROM location_history lh
      WHERE lh.user_id = u.id
      ORDER BY lh.recorded_at DESC
      LIMIT 1
    ) AS last_location
  FROM users u
  LEFT JOIN medical_profiles mp ON mp.user_id = u.id
  WHERE u.id = $1 AND u.is_active
`;

// Returns null if the user doesn't exist or is inactive. Contacts and
// lastLocation may be empty/null — callers (the orchestrator) decide how to
// react, e.g. going straight to SMS fallback if there are no active contacts.
export async function getEmergencyContext(userId) {
  const result = await pool.query(EMERGENCY_CONTEXT_QUERY, [userId]);

  if (result.rowCount === 0) {
    return null;
  }

  const row = result.rows[0];

  return {
    userId: row.user_id,
    fullName: row.full_name,
    phoneNumber: row.phone_number,
    preferredLanguage: row.preferred_language,
    medical: {
      bloodType: row.medical.bloodType,
      allergies: row.medical.allergies,
      medications: row.medical.medications,
      conditions: row.medical.conditions,
      emergencyNotes: row.medical.emergencyNotes,
    },
    contacts: row.contacts,
    lastLocation: row.last_location,
  };
}
