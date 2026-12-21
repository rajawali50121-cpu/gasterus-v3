const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);
const FALSE_VALUES = new Set(["0", "false", "no", "off"]);

export function shouldUsePostgresSsl(connectionString, override = process.env.DATABASE_SSL) {
  if (override !== undefined && override !== null && String(override).trim() !== "") {
    const normalized = String(override).trim().toLowerCase();
    if (TRUE_VALUES.has(normalized)) return true;
    if (FALSE_VALUES.has(normalized)) return false;
    throw new Error("DATABASE_SSL must be a boolean value");
  }

  try {
    const host = new URL(String(connectionString)).hostname.toLowerCase();
    return host === "supabase.co" ||
      host.endsWith(".supabase.co") ||
      host.endsWith(".pooler.supabase.com");
  } catch {
    return false;
  }
}

export function assertSupabaseSessionConnection(connectionString) {
  let parsed;
  try {
    parsed = new URL(String(connectionString));
  } catch {
    throw new Error("DATABASE_URL is not a valid PostgreSQL connection URL");
  }

  const host = parsed.hostname.toLowerCase();
  const isDirect = host.endsWith(".supabase.co");
  const isPooler = host.endsWith(".pooler.supabase.com");
  if (!isDirect && !isPooler) {
    throw new Error("DATABASE_PROVIDER=supabase requires a Supabase direct or session-pooler hostname");
  }

  const sslMode = String(parsed.searchParams.get("sslmode") || "").trim().toLowerCase();
  if (["disable", "allow", "prefer"].includes(sslMode)) {
    throw new Error("Supabase DATABASE_URL must not request a non-verifying or optional TLS mode");
  }

  const port = parsed.port || "5432";
  if (port !== "5432") {
    throw new Error("Supabase transaction-mode pooler is incompatible with session advisory-lock migrations; use direct or session pooler on port 5432");
  }

  if (!shouldUsePostgresSsl(connectionString)) {
    throw new Error("Supabase PostgreSQL requires TLS; DATABASE_SSL=false is not allowed");
  }

  return Object.freeze({ host, port, mode: isPooler ? "session-pooler" : "direct", tls: true });
}

/**
 * Supabase PostgreSQL connections must encrypt traffic and authenticate the
 * server certificate. Supply the project's downloaded root CA as base64 in
 * DATABASE_SSL_CA_CERT_BASE64; never silently downgrade to sslmode=require.
 */
export function resolveSupabasePgSslOptions(caBase64 = process.env.DATABASE_SSL_CA_CERT_BASE64) {
  const encoded = String(caBase64 || "").trim();
  if (!encoded) {
    throw new Error("DATABASE_SSL_CA_CERT_BASE64 is required for verified Supabase PostgreSQL TLS");
  }
  const ca = Buffer.from(encoded, "base64").toString("utf8").trim();
  if (!ca.startsWith("-----BEGIN CERTIFICATE-----") ||
      !ca.includes("-----END CERTIFICATE-----")) {
    throw new Error("DATABASE_SSL_CA_CERT_BASE64 must contain a valid PEM CA certificate");
  }
  return Object.freeze({ rejectUnauthorized: true, ca });
}

export function normalizeSupabasePgConnectionString(connectionString, provider = process.env.DATABASE_PROVIDER) {
  const raw = String(connectionString || "").trim();
  if (!raw) return raw;
  const parsed = new URL(raw);
  const host = parsed.hostname.toLowerCase();
  const supabaseHost = host.endsWith(".supabase.co") || host.endsWith(".pooler.supabase.com");
  const supabaseProvider = String(provider || "").trim().toLowerCase() === "supabase";
  if (supabaseHost && !supabaseProvider) {
    throw new Error("Supabase DATABASE_URL requires DATABASE_PROVIDER=supabase");
  }
  if (!supabaseProvider) return raw;

  assertSupabaseSessionConnection(raw);
  // TLS verification is configured with an explicit SSL object in pg.Pool.
  // Strip URL SSL parameters so pg-connection-string cannot override it.
  for (const parameter of ["sslmode","sslrootcert","sslcert","sslkey","uselibpqcompat"]) {
    parsed.searchParams.delete(parameter);
  }
  return parsed.toString();
}
