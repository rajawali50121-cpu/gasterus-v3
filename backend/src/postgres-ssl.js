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
 * node-postgres 8.16 treats sslmode=require as verify-full unless
 * libpq compatibility is explicitly enabled. Supabase's shared session
 * pooler uses port 5432; normalize its URL to encrypted TLS without the
 * accidental strict-verification mode that causes SELF_SIGNED_CERT_IN_CHAIN.
 *
 * This compatibility mode encrypts traffic but does not authenticate the
 * server certificate. Use the project's downloadable CA certificate and
 * sslmode=verify-full when the CA is provisioned as a trusted runtime secret.
 */
export function normalizeSupabasePgConnectionString(connectionString, provider = process.env.DATABASE_PROVIDER) {
  const raw = String(connectionString || "").trim();
  if (String(provider || "").trim().toLowerCase() !== "supabase") return raw;

  assertSupabaseSessionConnection(raw);
  const parsed = new URL(raw);
  parsed.searchParams.set("sslmode", "require");
  parsed.searchParams.set("uselibpqcompat", "true");
  // Do not allow a stale path from a local filesystem to override driver TLS.
  parsed.searchParams.delete("sslrootcert");
  return parsed.toString();
}
