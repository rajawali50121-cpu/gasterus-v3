import { redis } from "../redis.js";
import { logger } from "../logger.js";

export const SPORTSBOOK_WS_CHANNEL = "sportsbook:ws:events:v1";
export const SPORTSBOOK_WS_SEQUENCE_KEY = "sb:ws:seq";
const MESSAGE_TYPES = new Set(["SNAPSHOT", "ODDS_DELTA", "MARKET_STATUS", "PING"]);

export async function publishSportsbookEvent(type, data, { redisClient = redis } = {}) {
  if (!MESSAGE_TYPES.has(type)) throw new TypeError("Unsupported sportsbook WebSocket message type");
  try {
    const seq = await redisClient.incr(SPORTSBOOK_WS_SEQUENCE_KEY);
    const message = { type, seq, ts: Date.now(), data };
    await redisClient.publish(SPORTSBOOK_WS_CHANNEL, JSON.stringify(message));
    return message;
  } catch (error) {
    logger.error("Sportsbook realtime publish failed", { type, error: error.message });
    return null;
  }
}
