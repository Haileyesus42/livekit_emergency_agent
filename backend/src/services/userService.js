import { pool } from '../db/pool.js';

// Cheap existence check used by the webhook handler before it accepts an
// event. The full profile fetch (contacts, medical info, location) is a
// separate, heavier query used by the orchestrator, not here.
export async function userExistsAndActive(userId) {
  const result = await pool.query('SELECT id FROM users WHERE id = $1 AND is_active', [userId]);
  return result.rowCount > 0;
}
