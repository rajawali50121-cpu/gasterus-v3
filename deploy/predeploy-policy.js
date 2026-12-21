// Database writes during a Railway deploy are opt-in. Readiness checks remain mandatory.
export function deployDatabaseMutationsAllowed(env = process.env) {
  return String(env.ALLOW_DEPLOY_DATABASE_MUTATIONS || "").trim().toLowerCase() === "true";
}
