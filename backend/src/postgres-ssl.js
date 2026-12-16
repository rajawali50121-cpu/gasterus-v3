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
