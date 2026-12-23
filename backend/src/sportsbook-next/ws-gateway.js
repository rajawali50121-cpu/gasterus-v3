import { WebSocket, WebSocketServer } from "ws";
import { config } from "../config.js";
import { clientIp } from "../http.js";
import { redis } from "../redis.js";
import { logger } from "../logger.js";
import { consumeSportsbookWsTicket } from "./ws-ticket.js";
import {
  readInternalSportsbookSnapshot,
  getInternalSportsbookReadiness,
  combineInternalSportsbookReadiness
} from "./internal-market-service.js";
import { SPORTSBOOK_WS_CHANNEL, SPORTSBOOK_WS_SEQUENCE_KEY, publishSportsbookEvent } from "./odds-publisher.js";
import { readInternalSportsbookLiveSnapshot } from "./live-snapshot-service.js";

const WS_PATH = "/ws/sportsbook";
const HEARTBEAT_MS = 25_000;
const CONNECT_LIMIT = 30;
const CONNECT_WINDOW_SECONDS = 60;
const RESYNC_MIN_INTERVAL_MS = 5_000;
const RATE_LIMIT_SCRIPT = `
  local count = redis.call("INCR", KEYS[1])
  if count == 1 then redis.call("EXPIRE", KEYS[1], ARGV[1]) end
  return count
`;
const MESSAGE_TYPES = new Set(["SNAPSHOT", "ODDS_DELTA", "MARKET_STATUS", "PING"]);

function allowedOrigin(origin) {
  if (!origin) return false;
  const allowed = new Set(["https://gasterus-v3.pages.dev"]);
  for (const value of String(config.allowedMemberOrigin || "").split(",")) {
    if (value.trim()) allowed.add(value.trim());
  }
  return allowed.has(origin);
}

function publicLiveEvents(events = []) {
  if (!Array.isArray(events)) return null;
  return events.map(event => ({
    id: event.id,
    competition: event.competition,
    home: event.home,
    away: event.away,
    scheduled: event.scheduled,
    status: event.status,
    liveScore: event.liveScore && Number.isFinite(event.liveScore.home) && Number.isFinite(event.liveScore.away)
      ? { home: event.liveScore.home, away: event.liveScore.away }
      : null,
    clock: event.clock,
    sourceUpdatedAt: event.sourceUpdatedAt,
    sourceAgeSeconds: event.sourceAgeSeconds,
    stale: event.stale === true,
    betstopActive: event.betstopActive === true,
    timeline: Array.isArray(event.timeline) ? event.timeline.slice(0, 8).map(item => ({
      eventType: item.eventType,
      period: item.period,
      occurredAt: item.occurredAt,
      description: item.description
    })) : []
  }));
}

function publicSnapshot(snapshot, readiness, liveEvents = []) {
  const events = snapshot.events.map(event => ({
    id: event.id,
    sportId: event.sportId,
    competition: event.competition,
    competitionId: event.competitionId,
    scheduled: event.scheduled,
    status: event.status,
    home: event.home,
    away: event.away,
    startTimeConfirmed: event.startTimeConfirmed,
    replacedBy: event.replacedBy,
    betstopActive: event.betstopActive,
    markets: event.markets.map(market => ({
      id: market.id,
      marketCode: market.marketCode,
      key: market.key,
      name: market.name,
      providerProduct: market.providerProduct,
      periodCode: market.periodCode,
      live: market.live,
      isActive: market.isActive,
      internalMarketId: market.internalMarketId,
      lineValue: market.lineValue,
      oddsExpiresAt: market.oddsExpiresAt,
      books: market.books.map(book => ({
        id: book.id,
        name: book.name,
        outcomes: book.outcomes.map(outcome => ({
          selectionKey: outcome.selectionKey,
          type: outcome.type,
          name: outcome.name,
          line: outcome.line,
          oddsDecimal: outcome.oddsDecimal,
          bettable: outcome.bettable === true && readiness.enabled === true,
          internalMarketId: outcome.internalMarketId,
          internalSelectionId: outcome.internalSelectionId,
          version: outcome.version,
          updatedAt: outcome.updatedAt
        }))
      }))
    }))
  }));
  return {
    version: snapshot.version,
    source: snapshot.source,
    fetchedAt: snapshot.fetchedAt,
    complete: snapshot.complete,
    quotaLimited: snapshot.quotaLimited,
    events,
    liveEvents: publicLiveEvents(liveEvents),
    counts: snapshot.counts,
    betAcceptanceEnabled: readiness.enabled === true,
    betAcceptanceReasons: readiness.reasons,
    bettingLimits: readiness.bettingLimits
  };
}

async function readLiveEventsBestEffort() {
  try {
    const snapshot = await readInternalSportsbookLiveSnapshot();
    return publicLiveEvents(snapshot.events);
  } catch (error) {
    logger.warn("Sportsbook live scoreboard snapshot failed", { error: error.message });
    return null;
  }
}

async function createSnapshotMessage({ broadcast = true } = {}) {
  const [snapshot, baseReadiness, liveEvents] = await Promise.all([
    readInternalSportsbookSnapshot({publicOnly:true}),
    getInternalSportsbookReadiness({ redis }),
    readLiveEventsBestEffort()
  ]);
  const readiness = combineInternalSportsbookReadiness(baseReadiness, snapshot);
  const data = publicSnapshot(snapshot, readiness, liveEvents);
  if (broadcast) {
    const message = await publishSportsbookEvent("SNAPSHOT", data);
    if (!message) throw new Error("Unable to publish synchronized sportsbook snapshot");
    return message;
  }
  const seq = await redis.incr(SPORTSBOOK_WS_SEQUENCE_KEY);
  return { type: "SNAPSHOT", seq, ts: Date.now(), data };
}

function send(client, message) {
  if (client.readyState !== WebSocket.OPEN) return;
  client.send(JSON.stringify(message));
}

export async function attachSportsbookWebSocket(server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false });
  const subscriber = redis.duplicate();
  await subscriber.connect();
  let publishQueue = Promise.resolve();
  let lastBroadcastSeq = 0;
  await subscriber.subscribe(SPORTSBOOK_WS_CHANNEL, raw => {
    publishQueue = publishQueue.then(async () => {
      let message;
      try { message = JSON.parse(raw); } catch { return; }
      if (!message || !MESSAGE_TYPES.has(message.type) || !Number.isSafeInteger(message.seq) ||
        message.seq <= lastBroadcastSeq) return;
      if (message.type === "SNAPSHOT" && message.data && Array.isArray(message.data.events)) {
        const [baseReadiness, liveEvents] = await Promise.all([
          getInternalSportsbookReadiness({ redis }),
          Array.isArray(message.data.liveEvents)
            ? Promise.resolve(publicLiveEvents(message.data.liveEvents))
            : readLiveEventsBestEffort()
        ]);
        const readiness = combineInternalSportsbookReadiness(baseReadiness, message.data);
        message = { ...message, data: publicSnapshot(message.data, readiness, liveEvents) };
      }
      lastBroadcastSeq = message.seq;
      for (const client of wss.clients) send(client, message);
    }).catch(error => logger.error("Sportsbook WebSocket subscriber failed", { error: error.message }));
  });

  const upgradeHandler = async (request, socket, head) => {
    let url;
    try { url = new URL(request.url || "/", "http://localhost"); } catch { socket.destroy(); return; }
    if (url.pathname !== WS_PATH) return;
    const origin = String(request.headers.origin || "");
    if (!allowedOrigin(origin)) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const ticket = url.searchParams.get("ticket");
    let member;
    try {
      const ip = clientIp(request);
      const rateKey = "sportsbook:ws:connect:" + ip;
      const count = Number(await redis.eval(RATE_LIMIT_SCRIPT, {
        keys: [rateKey],
        arguments: [String(CONNECT_WINDOW_SECONDS)]
      }));
      if (count > CONNECT_LIMIT) {
        socket.write("HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      member = await consumeSportsbookWsTicket(ticket);
    } catch (error) {
      logger.warn("Sportsbook WebSocket authentication failed", { error: error.message });
    }
    if (!member) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(request, socket, head, async client => {
      client.userId = member.userId;
      client.isAlive = true;
      client.on("pong", () => { client.isAlive = true; });
      client.lastResyncAt = 0;
      client.on("message", async raw => {
        if (String(raw) !== "RESYNC") return;
        const now = Date.now();
        if (now - client.lastResyncAt < RESYNC_MIN_INTERVAL_MS) return;
        client.lastResyncAt = now;
        try {
          const count = Number(await redis.eval(RATE_LIMIT_SCRIPT, {
            keys: ["sportsbook:ws:resync:" + client.userId],
            arguments: [String(Math.ceil(RESYNC_MIN_INTERVAL_MS / 1000))]
          }));
          if (count > 1) return;
          send(client, await createSnapshotMessage({ broadcast: false }));
        } catch (error) { logger.warn("Sportsbook WebSocket resync failed", { code: error?.code || "SPORTSBOOK_WS_RESYNC_FAILED" }); }
      });
      client.on("error", error => logger.warn("Sportsbook WebSocket client error", { error: error.message }));
      try { send(client, await createSnapshotMessage({ broadcast: false })); }
      catch (error) {
        logger.error("Sportsbook WebSocket initial snapshot failed", { error: error.message });
        client.close(1011, "Snapshot unavailable");
      }
    });
  };

  server.on("upgrade", upgradeHandler);
  const heartbeat = setInterval(async () => {
    for (const client of wss.clients) {
      if (!client.isAlive) { client.terminate(); continue; }
      client.isAlive = false;
      client.ping();
    }
    if (!subscriber.isReady) {
      for (const client of wss.clients) client.close(1011, "Realtime subscriber unavailable");
      return;
    }
    if (wss.clients.size === 0) return;
    try {
      await createSnapshotMessage();
    } catch (error) {
      logger.error("Sportsbook WebSocket readiness snapshot failed", { code: error?.code || "SPORTSBOOK_WS_SNAPSHOT_FAILED" });
      for (const client of wss.clients) client.close(1011, "Realtime snapshot unavailable");
      return;
    }
  }, HEARTBEAT_MS);
  heartbeat.unref?.();

  return async function closeSportsbookWebSocket() {
    clearInterval(heartbeat);
    server.off("upgrade", upgradeHandler);
    for (const client of wss.clients) client.close(1001, "Server shutting down");
    await new Promise(resolve => wss.close(resolve));
    if (subscriber.isOpen) await subscriber.quit();
  };
}
