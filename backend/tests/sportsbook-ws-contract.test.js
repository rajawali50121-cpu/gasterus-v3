import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = path => readFile(new URL(path, import.meta.url), "utf8");

test("WebSocket tickets are short-lived, one-time, and bound to the active member session", async () => {
  const [ticket, auth] = await Promise.all([
    read("../src/sportsbook-next/ws-ticket.js"),
    read("../src/auth.js")
  ]);
  assert.match(ticket, /randomBytes\(24\)/);
  assert.match(ticket, /EX: TICKET_TTL_SECONDS/);
  assert.match(ticket, /redis\.eval\(CONSUME_TICKET_SCRIPT/);
  assert.match(ticket, /isMemberSessionBindingActive\(binding\)/);
  assert.match(auth, /session:member:/);
  assert.match(auth, /active\.userId===binding\.userId/);
  assert.match(auth, /active\?\.channel==="MEMBER"/);
});

test("WebSocket messages use one Redis-wide sequence and a strict public event contract", async () => {
  const [publisher, gateway] = await Promise.all([
    read("../src/sportsbook-next/odds-publisher.js"),
    read("../src/sportsbook-next/ws-gateway.js")
  ]);
  assert.match(publisher, /redis\.incr\(SPORTSBOOK_WS_SEQUENCE_KEY\)/);
  assert.match(publisher, /redis\.publish\(SPORTSBOOK_WS_CHANNEL/);
  assert.match(gateway, /new WebSocketServer\(\{ noServer: true/);
  assert.match(gateway, /HEARTBEAT_MS = 25_000/);
  assert.match(gateway, /bettable: outcome\.bettable === true && readiness\.enabled === true/);
  assert.match(gateway, /MARKET_STATUS/);
  assert.match(gateway, /readInternalSportsbookLiveSnapshot/);
  assert.match(gateway, /publicLiveEvents/);
  assert.doesNotMatch(gateway, /sessionToken|Authorization/);
});

test("Cloudflare proxy preserves the WebSocket upgrade and frontend uses sequence/fallback guards", async () => {
  const [worker, frontend] = await Promise.all([
    read("../../frontend/_worker.js"),
    read("../../frontend/js/sportsbook-v2.js")
  ]);
  assert.match(worker, /pathname === '\/ws\/sportsbook'/);
  assert.match(worker, /new Request\(backendOrigin \+ url\.pathname \+ url\.search/);
  assert.match(frontend, /message\.seq<=realtimeSequence/);
  assert.match(frontend, /socket\.send\("RESYNC"\)/);
  assert.match(frontend, /readyState!==WebSocket\.OPEN/);
  assert.match(frontend, /selectedLegsNeedReview\(\)/);
  assert.match(frontend, /priceSuspended/);
  assert.match(frontend, /message\.type==="PING".*applyLiveEvents/);
  assert.doesNotMatch(frontend, /searchParams\.set\(["']token["']/);
});
