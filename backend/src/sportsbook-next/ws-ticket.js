import { randomBytes } from "node:crypto";
import { redis } from "../redis.js";
import { isMemberSessionBindingActive, memberSessionBinding } from "../auth.js";

const TICKET_PREFIX = "sportsbook:ws:ticket:";
const TICKET_TTL_SECONDS = 30;
const CONSUME_TICKET_SCRIPT = `
  local value = redis.call("GET", KEYS[1])
  if value then redis.call("DEL", KEYS[1]) end
  return value
`;

export async function issueSportsbookWsTicket(session) {
  const binding = memberSessionBinding(session);
  const ticket = randomBytes(24).toString("hex");
  const stored = await redis.set(
    TICKET_PREFIX + ticket,
    JSON.stringify({ ...binding, issuedAt: Date.now() }),
    { EX: TICKET_TTL_SECONDS, NX: true }
  );
  if (stored !== "OK") throw new Error("Unable to issue sportsbook WebSocket ticket");
  return { ticket, expiresIn: TICKET_TTL_SECONDS };
}

export async function consumeSportsbookWsTicket(ticket) {
  if (typeof ticket !== "string" || !/^[a-f0-9]{48}$/.test(ticket)) return null;
  const raw = await redis.eval(CONSUME_TICKET_SCRIPT, {
    keys: [TICKET_PREFIX + ticket],
    arguments: []
  });
  if (typeof raw !== "string") return null;
  let binding;
  try { binding = JSON.parse(raw); } catch { return null; }
  if (!binding || typeof binding.userId !== "string" || typeof binding.tokenHash !== "string") return null;
  if (!await isMemberSessionBindingActive(binding)) return null;
  return { userId: binding.userId };
}
