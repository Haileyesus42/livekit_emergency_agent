import pg from 'pg';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';

const { Pool } = pg;

export const pool = new Pool({
  connectionString: env.DATABASE_URL,
  max: env.DATABASE_POOL_MAX,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

pool.on('error', (err) => {
  // Errors on idle clients — must be handled or the process crashes.
  logger.error({ err }, 'Unexpected error on idle database client');
});

export async function query(text, params) {
  const start = Date.now();
  const result = await pool.query(text, params);
  logger.debug({ text, durationMs: Date.now() - start, rows: result.rowCount }, 'db query');
  return result;
}

export async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function checkDbConnection() {
  await pool.query('SELECT 1');
}
