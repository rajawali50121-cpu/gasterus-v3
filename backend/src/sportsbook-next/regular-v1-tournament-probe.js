const PROBE_KEY_PREFIX = "sportsbook:regular-v1:tournament-probe:v1:";
const PROBE_TTL_SECONDS = 30 * 24 * 60 * 60;

function isValidTournamentId(value) {
  return typeof value === "string" && /^sr:tournament:\d+$/.test(value);
}

function getEvent(row) {
  return row?.sport_event && typeof row.sport_event === "object"
    ? row.sport_event
    : row;
}

function getMarkets(row) {
  const event = getEvent(row);
  const markets = Array.isArray(row?.markets) ? row.markets
    : Array.isArray(event?.markets) ? event.markets
      : [];
  return markets;
}

function marketId(market) {
  if (Number.isInteger(market?.odds_type_id)) return String(market.odds_type_id);
  if (typeof market?.id === "string") {
    const match = market.id.match(/^sr:market:(\d+)$/);
    if (match) return match[1];
  }
  return null;
}

/**
 * Makes exactly one read-only Tournament Schedule request for a configured
 * tournament. An NX Redis key prevents repeated requests during worker restarts.
 * It never persists a snapshot or changes event, market, ticket or ledger rows.
 */
export async function runRegularV1TournamentScheduleProbe({
  redisClient,
  client,
  logger,
  tournamentId,
  now = Date.now()
} = {}) {
  if (tournamentId == null || tournamentId === "") return { skipped: "not_configured" };
  if (!isValidTournamentId(tournamentId)) {
    logger?.warn?.("Regular v1 tournament schedule probe skipped: invalid tournament ID", {
      code: "SPORTRADAR_REGULAR_TOURNAMENT_ID_INVALID"
    });
    return { skipped: "invalid_tournament_id" };
  }
  if (!redisClient || typeof redisClient.set !== "function" ||
      !client || typeof client.getRegularTournamentSchedule !== "function") {
    logger?.warn?.("Regular v1 tournament schedule probe skipped: dependencies unavailable", {
      code: "SPORTRADAR_REGULAR_TOURNAMENT_PROBE_DEPENDENCY_INVALID"
    });
    return { skipped: "dependencies_unavailable" };
  }

  const key = PROBE_KEY_PREFIX + tournamentId;
  const claimed = await redisClient.set(key, new Date(now).toISOString(), {
    NX: true,
    EX: PROBE_TTL_SECONDS
  });
  if (claimed !== "OK" && claimed !== true) return { skipped: "already_attempted" };

  try {
    const body = await client.getRegularTournamentSchedule(tournamentId, {
      start: 0,
      limit: 100
    });
    const rows = Array.isArray(body?.sport_events) ? body.sport_events : [];
    const entries = rows.map(row => {
      const event = getEvent(row);
      const markets = getMarkets(row);
      const htMarkets = markets.filter(market =>
        marketId(market) === "102" ||
        String(market?.name || "").toLowerCase() === "1x2_half_time"
      );
      return {
        eventId: typeof event?.id === "string" ? event.id : null,
        scheduled: typeof event?.scheduled === "string" ? event.scheduled : null,
        marketCount: markets.length,
        htMarketCount: htMarkets.length,
        htBookCount: htMarkets.reduce((sum, market) =>
          sum + (Array.isArray(market?.books) ? market.books.length : 0), 0)
      };
    });
    const htMarketCount = entries.reduce((sum, row) => sum + row.htMarketCount, 0);
    const summary = {
      tournamentId,
      generatedAt: typeof body?.generated_at === "string" ? body.generated_at : null,
      returnedEvents: rows.length,
      firstEventId: entries[0]?.eventId ?? null,
      lastEventId: entries.at(-1)?.eventId ?? null,
      eventsWithMarkets: entries.filter(row => row.marketCount > 0).length,
      htMarketCount,
      htEvents: entries.filter(row => row.htMarketCount > 0).length,
      htBookCount: entries.reduce((sum, row) => sum + row.htBookCount, 0),
      firstEvents: entries.slice(0, 5)
    };
    logger?.info?.("Regular v1 tournament schedule one-time probe completed", summary);
    return { ...summary, completeProbe: true };
  } catch (error) {
    const code = typeof error?.code === "string"
      ? error.code
      : "SPORTRADAR_REGULAR_TOURNAMENT_PROBE_FAILED";
    logger?.warn?.("Regular v1 tournament schedule one-time probe failed", {
      tournamentId,
      code
    });
    return { tournamentId, completeProbe: false, code };
  }
}

export const __regularV1TournamentProbe = {
  PROBE_KEY_PREFIX,
  PROBE_TTL_SECONDS,
  isValidTournamentId,
  getMarkets,
  marketId
};
