import pg from 'pg';
import { config } from './config.js';
import { logger } from './logger.js';
import { configurePostgresTypeParsers } from './postgres-types.js';
import { shouldUsePostgresSsl, assertSupabaseSessionConnection, normalizeSupabasePgConnectionString, getSupabasePgSslOptions } from './postgres-ssl.js';
const { Pool, types } = pg;
// BIGINT values are safe here because all configured limits remain below Number.MAX_SAFE_INTEGER.
types.setTypeParser(20, value => Number(value));
// Keep PostgreSQL DATE values as YYYY-MM-DD strings. DATE is a calendar value, not an instant.
configurePostgresTypeParsers(types);
const databaseProvider = String(process.env.DATABASE_PROVIDER || "").trim().toLowerCase();
const rawConnectionString = process.env.DATABASE_URL_OVERRIDE || config.databaseUrl;
if (databaseProvider === "supabase") assertSupabaseSessionConnection(rawConnectionString);
const connectionString = normalizeSupabasePgConnectionString(rawConnectionString, databaseProvider);
export const pool = new Pool({
  connectionString,
  max: config.pgPoolMax,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
  ssl: databaseProvider === 'supabase'
    ? getSupabasePgSslOptions(process.env)
    : (shouldUsePostgresSsl(connectionString) ? { rejectUnauthorized: true } : undefined),
  application_name: String(process.env.PGAPPNAME || 'gasterus-core').trim().slice(0, 63) || 'gasterus-core'
});
pool.on('error', error => logger.error('Unexpected PostgreSQL pool error', { error: error.message }));
export const query = (text, values = []) => pool.query(text, values);
export async function probeDatabaseRuntime(probeName) {
  const allowed = new Set(['api_staging', 'worker_staging']);
  if (!allowed.has(probeName)) throw new Error('Unsupported database runtime probe');
  const marker = `probe_${probeName}`;
  // The marker is both a literal value (visible in pg_stat_activity) and an identifier
  // (retained by pg_stat_statements even when literal constants are normalized).
  await pool.query(`SELECT '${marker}'::text AS ${marker}`);
  logger.info('PostgreSQL runtime probe executed', { probe: marker });
}
export async function tx(fn, { isolation = 'READ COMMITTED' } = {}) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET TRANSACTION ISOLATION LEVEL ${isolation}`);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
export async function checkDatabase() {
  const started = performance.now();
  const result = await query('SELECT now() AS now, current_database() AS database');
  return { ok: true, latencyMs: Math.round((performance.now()-started)*100)/100, ...result.rows[0] };
}
export async function closeDatabase() { await pool.end(); }
