import { pool } from '../db/pool.js';

export async function insertLocationPing({ userId, latitude, longitude, recordedAt, accuracyMeters }) {
  await pool.query(
    `INSERT INTO location_history (user_id, latitude, longitude, accuracy_meters, recorded_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [userId, latitude, longitude, accuracyMeters ?? null, recordedAt]
  );
}
