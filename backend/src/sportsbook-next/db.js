import pg from "pg";
import { shouldUsePostgresSsl, assertSupabaseSessionConnection, normalizeSupabasePgConnectionString, getSupabasePgSslOptions } from "../postgres-ssl.js";

const rawConnectionString = String(process.env.DATABASE_URL || process.env.DATABASE_URL_OVERRIDE || "").trim();
const databaseProvider = String(process.env.DATABASE_PROVIDER || "").trim().toLowerCase();
if (databaseProvider === "supabase") assertSupabaseSessionConnection(rawConnectionString);
const connectionString = normalizeSupabasePgConnectionString(rawConnectionString, databaseProvider);
const pool = new pg.Pool({
  ...(connectionString ? { connectionString } : {}),
  max: 1,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
  ssl: databaseProvider === "supabase"
    ? getSupabasePgSslOptions(process.env)
    : (shouldUsePostgresSsl(connectionString) ? { rejectUnauthorized: true } : undefined),
  application_name: "gasterus-sportsbook-worker"
});
pool.on("error", error => process.stderr.write(JSON.stringify({
  ts: new Date().toISOString(), level: "error",
  message: "Sportsbook v2 PostgreSQL pool error", code: error?.code || "PG_POOL_ERROR"
})+"\n"));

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
export async function closeDatabase() { await pool.end(); }
