import pg from "pg";
import { shouldUsePostgresSsl, assertSupabaseSessionConnection, normalizeSupabasePgConnectionString, getSupabasePgSslOptions } from "../postgres-ssl.js";

const rawConnectionString = String(process.env.DATABASE_URL || process.env.DATABASE_URL_OVERRIDE || "").trim();
const databaseProvider = String(process.env.DATABASE_PROVIDER || "").trim().toLowerCase();
if (databaseProvider === "supabase") assertSupabaseSessionConnection(rawConnectionString);
const connectionString = normalizeSupabasePgConnectionString(rawConnectionString, databaseProvider);
const poolOptions = {
  ...(connectionString ? { connectionString } : {}),
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
  ssl: databaseProvider === "supabase"
    ? getSupabasePgSslOptions(process.env)
    : (shouldUsePostgresSsl(connectionString) ? { rejectUnauthorized: true } : undefined)
};
const pool = new pg.Pool({
  ...poolOptions,
  max: 1,
  application_name: "gasterus-sportsbook-worker"
});
// Quota reservations use an independent pool so the main worker's single
// connection cannot serialize or starve quota transactions.
export const quotaLedgerPool = new pg.Pool({
  ...poolOptions,
  max: 5,
  application_name: "gasterus-sportradar-quota-ledger"
});
const reportPoolError = message => error => process.stderr.write(JSON.stringify({
  ts: new Date().toISOString(), level: "error",
  message, code: error?.code || "PG_POOL_ERROR"
})+"\\n"));
pool.on("error", reportPoolError("Sportsbook v2 PostgreSQL pool error"));
quotaLedgerPool.on("error", reportPoolError("Sportradar quota ledger PostgreSQL pool error"));

export async function tx(fn) {
  if (!connectionString) throw new Error("DATABASE_URL is required for the sportsbook worker");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
export async function closeDatabase() { await Promise.all([pool.end(), quotaLedgerPool.end()]); }
