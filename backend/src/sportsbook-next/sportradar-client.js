import { createQuotaIdempotencyKey } from "./quota-ledger-client.js";

function providerError(code, message, details = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, details);
  return error;
}

function safeProviderError(status, details = {}) {
  return providerError(`SPORTRADAR_HTTP_${status}`, `Sportradar request failed (HTTP ${status})`, { httpStatus: status, ...details });
}

function safeProviderMessage(body, apiKey) {
  if (!body || typeof body !== "object" || typeof body.message !== "string") return null;
  let message = body.message.replace(/[\r\n\t]+/g, " ").trim();
  const key = String(apiKey || "").trim();
  if (key) message = message.split(key).join("[REDACTED]");
  return message.slice(0, 240) || null;
}

export function summarizeRegularV1MarketProbe(payload, requestedEventId = null) {
  const root = payload && typeof payload === "object" ? payload : {};
  const wrapper = root.sport_event_markets && typeof root.sport_event_markets === "object"
    ? root.sport_event_markets
    : root.sport_event_market && typeof root.sport_event_market === "object"
      ? root.sport_event_market : null;
  const event = root.sport_event ?? wrapper?.sport_event ?? null;
  const rawMarkets = root.markets ?? root.market ?? wrapper?.markets ?? wrapper?.market ?? event?.markets ?? event?.market ?? null;
  const markets = Array.isArray(rawMarkets)
    ? rawMarkets
    : rawMarkets && typeof rawMarkets === "object" ? [rawMarkets] : null;
  if (!Array.isArray(markets)) {
    const objectKeys = Object.fromEntries(Object.entries(root)
      .filter(([, value]) => value && typeof value === "object" && !Array.isArray(value))
      .map(([key, value]) => [key, Object.keys(value).slice(0, 40)]));
    const arrayCounts = Object.fromEntries(Object.entries(root)
      .filter(([, value]) => Array.isArray(value))
      .map(([key, value]) => [key, value.length]));
    throw providerError("SPORTRADAR_REGULAR_MARKET_PROBE_SHAPE_INVALID",
      "Regular v1 event markets response does not expose a recognized market collection", {
        topLevelKeys:Object.keys(root).slice(0,40), objectKeys, arrayCounts
      });
  }
  return {
    eventId: typeof event?.id === "string" ? event.id : requestedEventId,
    eventStatus: typeof event?.status === "string" ? event.status : null,
    scheduled: typeof event?.scheduled === "string" ? event.scheduled : null,
    generatedAt: typeof root.generated_at === "string" ? root.generated_at : null,
    marketCount: markets.length,
    markets: markets.map(market => {
      const books = Array.isArray(market?.books) ? market.books : [];
      return {
        marketId: market?.odds_type_id == null ? (market?.id == null ? null : String(market.id)) : String(market.odds_type_id),
        marketName: typeof market?.name === "string" ? market.name : null,
        specifiers: market?.specifiers ?? null,
        removed: market?.removed ?? false,
        bookCount: books.length,
        books: books.map(book => ({
          bookId: book?.id == null ? null : String(book.id),
          bookName: typeof book?.name === "string" ? book.name : null,
          removed: book?.removed ?? false
        })),
        outcomes: books.flatMap(book => (Array.isArray(book?.outcomes) ? book.outcomes : []).map(outcome => ({
          bookId: book?.id == null ? null : String(book.id),
          bookName: typeof book?.name === "string" ? book.name : null,
          outcomeId: outcome?.id ?? outcome?.odds_field_id ?? null,
          type: outcome?.type ?? null,
          name: outcome?.name ?? null,
          oddsFieldId: outcome?.odds_field_id ?? outcome?.field_id ?? null,
          line: outcome?.line ?? outcome?.total ?? outcome?.handicap ?? null,
          specifiers: outcome?.specifiers ?? null,
          oddsPresent: outcome?.odds !== undefined && outcome?.odds !== null,
          removed: outcome?.removed ?? false
        })))
      };
    })
  };
}

export function summarizeRegularV1MarketCoverage(payload) {
  const events=Array.isArray(payload?.sport_events)?payload.sport_events:[];
  const outcomeCounts={home:0,draw:0,away:0};
  const coverage=new Map();
  let htEventCount=0,htMarketCount=0,htBookCount=0,htCompleteBookCount=0;
  for(const item of events){
    const event=item?.sport_event??item;
    const rawMarkets=item?.markets??item?.sport_event_markets?.markets??event?.markets??event?.market??[];
    const markets=Array.isArray(rawMarkets)?rawMarkets:
      rawMarkets&&typeof rawMarkets==="object"?[rawMarkets]:[];
    let hasHtMarket=false;
    const eventCoverageKeys=new Set();
    for(const market of markets){
      if(!market||market.removed===true||String(market.removed||"").trim().toLowerCase()==="true")continue;
      const marketId=market.odds_type_id==null?"":String(market.odds_type_id);
      const marketName=typeof market.name==="string"?market.name:"";
      if(!marketId||!marketName)continue;
      const key=marketId+"|"+marketName;
      const books=Array.isArray(market.books)?market.books:[];
      if(!coverage.has(key))coverage.set(key,{marketId,marketName,eventCount:0,marketCount:0,bookCount:0,outcomeCount:0});
      const itemCoverage=coverage.get(key);
      if(!eventCoverageKeys.has(key)){itemCoverage.eventCount+=1;eventCoverageKeys.add(key);}
      itemCoverage.marketCount+=1;
      itemCoverage.bookCount+=books.filter(book=>book&&!isRemovedProviderValue(book.removed)).length;
      itemCoverage.outcomeCount+=books.reduce((sum,book)=>sum+(Array.isArray(book?.outcomes)
        ?book.outcomes.filter(outcome=>outcome&&!isRemovedProviderValue(outcome.removed)).length:0),0);
      if(marketId!=="102"||marketName!=="1x2_half_time")continue;
      hasHtMarket=true;htMarketCount+=1;
      for(const book of books){
        if(!book||isRemovedProviderValue(book.removed))continue;
        htBookCount+=1;
        const validOutcomes=new Set();
        for(const outcome of Array.isArray(book.outcomes)?book.outcomes:[]){
          if(!outcome||isRemovedProviderValue(outcome.removed)||
             !Number.isFinite(Number(outcome.odds))||Number(outcome.odds)<=1)continue;
          const type=String(outcome.type||"").toLowerCase();
          if(Object.hasOwn(outcomeCounts,type)){outcomeCounts[type]+=1;validOutcomes.add(type);}
        }
        if(validOutcomes.size===3)htCompleteBookCount+=1;
      }
    }
    if(hasHtMarket)htEventCount+=1;
  }
  return {
    eventCount:events.length,htEventCount,htMarketCount,htBookCount,htCompleteBookCount,
    htOutcomeCounts:outcomeCounts,
    marketCoverage:[...coverage.values()].sort((a,b)=>Number(a.marketId)-Number(b.marketId)||a.marketName.localeCompare(b.marketName))
  };
}
function isRemovedProviderValue(value) {
  return value===true||(typeof value==="string"&&value.trim().toLowerCase()==="true");
}

export function summarizeRegularV1DailyScheduleMarketCoverage(payload, requestedEventId) {
  const events = Array.isArray(payload?.sport_events) ? payload.sport_events : [];
  const requestedMatch = String(requestedEventId || "").match(/^sr:(?:sport_event|match):(\d+)$/);
  const requestedNumericId = requestedMatch?.[1] ?? null;
  const marketCoverage = new Map();
  let target = null;
  for (const item of events) {
    const event = item?.sport_event ?? item;
    const match = String(event?.id || "").match(/^sr:(?:sport_event|match):(\d+)$/);
    if (requestedNumericId && match?.[1] === requestedNumericId) target = item;
    const rawMarkets = item?.markets ?? item?.sport_event_markets?.markets ?? event?.markets ?? event?.market ?? [];
    const markets = Array.isArray(rawMarkets) ? rawMarkets
      : rawMarkets && typeof rawMarkets === "object" ? [rawMarkets] : [];
    for (const market of markets) {
      const marketId = market?.odds_type_id == null ? (market?.id == null ? null : String(market.id)) : String(market.odds_type_id);
      const marketName = typeof market?.name === "string" ? market.name : null;
      if (!marketId || !marketName) continue;
      const key = marketId + "|" + marketName;
      const itemCoverage = marketCoverage.get(key) ?? { marketId, marketName, eventCount:0, bookCount:0, outcomeCount:0 };
      itemCoverage.eventCount += 1;
      const books = Array.isArray(market?.books) ? market.books : [];
      itemCoverage.bookCount += books.length;
      itemCoverage.outcomeCount += books.reduce((sum,book)=>sum+(Array.isArray(book?.outcomes)?book.outcomes.length:0),0);
      marketCoverage.set(key,itemCoverage);
    }
  }
  const event = target?.sport_event ?? target;
  const rawTargetMarkets = target?.markets ?? target?.sport_event_markets?.markets ?? event?.markets ?? event?.market ?? [];
  const targetMarkets = Array.isArray(rawTargetMarkets) ? rawTargetMarkets
    : rawTargetMarkets && typeof rawTargetMarkets === "object" ? [rawTargetMarkets] : [];
  return {
    eventCount:events.length,
    targetEventFound:Boolean(target),
    targetEventId:event?.id ?? null,
    scheduled:typeof event?.scheduled === "string" ? event.scheduled : null,
    targetMarketCount:targetMarkets.length,
    targetMarkets:targetMarkets.map(market => ({
      marketId:market?.odds_type_id == null ? (market?.id == null ? null : String(market.id)) : String(market.odds_type_id),
      marketName:market?.name ?? null,
      removed:market?.removed ?? false,
      bookCount:Array.isArray(market?.books) ? market.books.length : 0,
      outcomeCount:Array.isArray(market?.books)
        ? market.books.reduce((sum,book)=>sum+(Array.isArray(book?.outcomes)?book.outcomes.length:0),0) : 0
    })),
    pageMarketCoverage:[...marketCoverage.values()].sort((a,b)=>Number(a.marketId)-Number(b.marketId)||a.marketName.localeCompare(b.marketName))
  };
}

function decodeXmlValue(value) {
  return String(value ?? "").replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_match, entity) => {
    const normalized = entity.toLowerCase();
    if (normalized === "amp") return "&";
    if (normalized === "lt") return "<";
    if (normalized === "gt") return ">";
    if (normalized === "quot") return '"';
    if (normalized === "apos") return "'";
    const codePoint = normalized.startsWith("#x")
      ? Number.parseInt(normalized.slice(2), 16)
      : Number.parseInt(normalized.slice(1), 10);
    return Number.isFinite(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
      ? String.fromCodePoint(codePoint) : _match;
  });
}

function parseXmlAttributes(source) {
  const attributes = {};
  const pattern = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (const match of source.matchAll(pattern)) {
    attributes[match[1]] = decodeXmlValue(match[2] ?? match[3] ?? "");
  }
  return attributes;
}

function extractXmlElements(source, name) {
  const qualified = "(?:[A-Za-z_][\\w.-]*:)?";
  const pattern = new RegExp("<" + qualified + name + "\\b([^>]*?)(?:\\/\\s*>|>([\\s\\S]*?)<\\/" + qualified + name + "\\s*>)", "gi");
  return [...String(source ?? "").matchAll(pattern)].map(match => ({
    attributes: parseXmlAttributes(match[1] ?? ""),
    innerXml: match[2] ?? ""
  }));
}

function parseRegularScheduleXml(xml, fallbackGeneratedAt = null) {
  const rootTag = String(xml).match(/<([A-Za-z_][\w:.-]*)\b([^>]*)>/);
  const rootAttributes = rootTag ? parseXmlAttributes(rootTag[2]) : {};
  const generatedAt = rootAttributes.generated_at ?? fallbackGeneratedAt;
  const sportEvents = extractXmlElements(xml, "sport_event").map(({attributes, innerXml}) => {
    const event = {...attributes};
    for (const key of ["start_time_tbd"]) {
      if (event[key] === "true") event[key] = true;
      else if (event[key] === "false") event[key] = false;
    }
    const competitors = extractXmlElements(innerXml, "competitor")
      .map(({attributes}) => attributes)
      .filter(competitor => competitor.id && competitor.name && competitor.qualifier);
    if (competitors.length) event.competitors = competitors;

    const tournament = extractXmlElements(innerXml, "tournament")[0]?.attributes ?? null;
    if (tournament) event.tournament = tournament;

    const contextElement = extractXmlElements(innerXml, "sport_event_context")[0];
    if (contextElement) {
      const context = {};
      for (const name of ["sport", "category", "competition", "season", "stage", "round"]) {
        const value = extractXmlElements(contextElement.innerXml, name)[0]?.attributes;
        if (value) context[name] = value;
      }
      if (Object.keys(context).length) event.sport_event_context = context;
    }

    const markets = extractXmlElements(innerXml, "market").flatMap(({attributes: marketAttributes, innerXml: marketXml}) => {
      const rawOddsTypeId = marketAttributes.odds_type_id;
      if (rawOddsTypeId == null || !/^[0-9]+$/.test(String(rawOddsTypeId))) return [];
      const books = extractXmlElements(marketXml, "book").map(({attributes: bookAttributes, innerXml: bookXml}) => ({
        ...bookAttributes,
        outcomes: extractXmlElements(bookXml, "outcome").map(({attributes: outcomeAttributes}) => ({
          ...outcomeAttributes,
          odds_field_id: Number(outcomeAttributes.odds_field_id)
        }))
      }));
      return [{
        ...marketAttributes,
        odds_type_id: Number(rawOddsTypeId),
        books
      }];
    });
    return {sport_event: event, markets};
  });
  return {sport_events: sportEvents, generated_at: generatedAt};
}

function canonicalRegularEventId(item) {
  const id = item?.sport_event?.id ?? item?.id;
  return typeof id === "string" && /^sr:(?:sport_event|match):\d+$/.test(id)
    ? id.replace(/^sr:match:/, "sr:sport_event:") : null;
}

function mergeRegularContextEntity(existing,recovered) {
  if (!existing) return recovered ?? null;
  if (!recovered) return existing;
  const merged={...recovered,...existing};
  for (const key of ["id","name","competition_id"]) {
    if (existing[key]===null||existing[key]===undefined||existing[key]==="") {
      merged[key]=recovered[key];
    }
  }
  return merged;
}

function regularMarketMergeKey(market) {
  const id=String(market?.odds_type_id??market?.id??"");
  const rawName=String(market?.name??"").toLowerCase();
  const hasDraw=(market?.books??[]).some(book=>
    (book?.outcomes??[]).some(outcome=>String(outcome?.type??"").toLowerCase()==="draw")
  );
  const name=id==="5"&&!hasDraw&&["handicap","asian_handicap"].includes(rawName)
    ?"asian_handicap":rawName;
  const lineField=id==="3"?"total":id==="5"?"handicap":null;
  if(!lineField)return id+"|"+name;
  const values=(Array.isArray(market?.books)?market.books:[])
    .flatMap(book=>Array.isArray(book?.outcomes)?book.outcomes:[])
    .map(outcome=>outcome?.[lineField]??outcome?.line)
    .map(value=>Number(value))
    .filter(Number.isFinite)
    .map(value=>Number((id==="5"?Math.abs(value):value).toFixed(4)));
  return id+"|"+name+"|"+[...new Set(values)].sort((a,b)=>a-b).join(",");
}

function mergeRegularMarketBooks(existingMarket,recoveredMarket) {
  const books=new Map();
  const addBook=(book,preferExisting)=> {
    const key=String(book?.id??book?.name??"");
    if(!key)return;
    const previous=books.get(key);
    if(!previous){
      books.set(key,{...book,outcomes:Array.isArray(book?.outcomes)?[...book.outcomes]:[]});
      return;
    }
    const outcomes=new Map();
    const outcomeKey=outcome=>[
      outcome?.odds_field_id??outcome?.field_id??outcome?.id??"",
      String(outcome?.type??"").toLowerCase(),
      outcome?.total??outcome?.handicap??outcome?.line??""
    ].join("|");
    for(const outcome of previous.outcomes??[])outcomes.set(outcomeKey(outcome),outcome);
    for(const outcome of book?.outcomes??[]){
      const id=outcomeKey(outcome);
      if(preferExisting||!outcomes.has(id))outcomes.set(id,outcome);
    }
    books.set(key,{
      ...(preferExisting?previous:book),
      ...(preferExisting?book:previous),
      outcomes:[...outcomes.values()]
    });
  };
  for(const book of recoveredMarket?.books??[])addBook(book,false);
  for(const book of existingMarket?.books??[])addBook(book,true);
  return {...recoveredMarket,...existingMarket,books:[...books.values()]};
}

function mergeRegularXmlEvents(jsonRows, xmlRows) {
  const merged = [...jsonRows];
  const jsonIndexes = new Map();
  for (let index = 0; index < merged.length; index += 1) {
    const id = canonicalRegularEventId(merged[index]);
    if (id && !jsonIndexes.has(id)) jsonIndexes.set(id, index);
  }
  const seenXmlIds = new Set();
  for (const xmlEvent of xmlRows) {
    const id = canonicalRegularEventId(xmlEvent);
    const recoveredRow = id
      ? (xmlEvent.sport_event
        ? {...xmlEvent, sport_event:{...xmlEvent.sport_event,id}}
        : {...xmlEvent,id})
      : xmlEvent;
    if (id && seenXmlIds.has(id)) {
      merged.push(recoveredRow);
      continue;
    }
    if (id) seenXmlIds.add(id);
    const existingIndex = id ? jsonIndexes.get(id) : undefined;
    if (existingIndex === undefined) {
      if (id) jsonIndexes.set(id, merged.length);
      merged.push(recoveredRow);
      continue;
    }
    const existing = merged[existingIndex];
    const existingEvent = existing.sport_event ?? existing;
    const recoveredEvent = recoveredRow.sport_event ?? recoveredRow;
    const existingContext = existingEvent.sport_event_context ?? {};
    const recoveredContext = recoveredEvent.sport_event_context ?? {};
    const mergedContext = {...recoveredContext,...existingContext};
    for (const key of ["sport","category","competition","season","stage","round"]) {
      if (existingContext[key] || recoveredContext[key]) {
        mergedContext[key] = mergeRegularContextEntity(
          existingContext[key],recoveredContext[key]
        );
      }
    }
    const competitorsByIdentity = new Map();
    for (const competitor of [
      ...(Array.isArray(recoveredEvent.competitors) ? recoveredEvent.competitors : []),
      ...(Array.isArray(existingEvent.competitors) ? existingEvent.competitors : [])
    ]) {
      const identity = String(competitor?.qualifier || competitor?.id || "");
      if (!identity) continue;
      const previous=competitorsByIdentity.get(identity);
      if (!previous) {
        competitorsByIdentity.set(identity,competitor);
        continue;
      }
      const mergedCompetitor={...previous,...competitor};
      for (const key of ["id","name","qualifier"]) {
        if (competitor?.[key]===null||competitor?.[key]===undefined||competitor[key]==="") {
          mergedCompetitor[key]=previous[key];
        }
      }
      competitorsByIdentity.set(identity,mergedCompetitor);
    }
    const existingScheduled=typeof existingEvent.scheduled==="string"&&
      Number.isFinite(Date.parse(existingEvent.scheduled))?existingEvent.scheduled:null;
    const recoveredScheduled=typeof recoveredEvent.scheduled==="string"&&
      Number.isFinite(Date.parse(recoveredEvent.scheduled))?recoveredEvent.scheduled:null;
    const combinedEvent = {
      ...recoveredEvent,
      ...existingEvent,
      scheduled: existingScheduled ?? recoveredScheduled,
      start_time_tbd: existingEvent.start_time_tbd ?? recoveredEvent.start_time_tbd,
      start_time_confirmed: existingEvent.start_time_confirmed ?? recoveredEvent.start_time_confirmed,
      date_confirmed: existingEvent.date_confirmed ?? recoveredEvent.date_confirmed,
      replaced_by: existingEvent.replaced_by ?? recoveredEvent.replaced_by,
      tournament: mergeRegularContextEntity(existingEvent.tournament,recoveredEvent.tournament),
      sport_event_context: Object.keys(mergedContext).length ? mergedContext : undefined,
      competitors: [...competitorsByIdentity.values()]
    };
    const existingMarkets = Array.isArray(existing.markets) ? [...existing.markets] : [];
    for (const recoveredMarket of recoveredRow.markets ?? []) {
      const recoveredId = String(recoveredMarket?.odds_type_id ?? recoveredMarket?.id ?? "");
      const recoveredName = String(recoveredMarket?.name ?? "");
      if (!/^[0-9]+$/.test(recoveredId) || !recoveredName) continue;
      const recoveredKey=regularMarketMergeKey(recoveredMarket);
      const marketIndex = existingMarkets.findIndex(market =>
        regularMarketMergeKey(market)===recoveredKey
      );
      if (marketIndex < 0) existingMarkets.push(recoveredMarket);
      else existingMarkets[marketIndex]=mergeRegularMarketBooks(
        existingMarkets[marketIndex],recoveredMarket
      );
    }
    merged[existingIndex] = existing.sport_event
      ? {...existing, sport_event: combinedEvent, markets: existingMarkets}
      : {...combinedEvent, markets: existingMarkets};
  }
  return merged;
}

function encodeUrnPathSegment(value) {
  // Sportradar examples use colon-delimited URNs as literal path segments.
  // Keep the separators intact while still escaping any other unsafe chars.
  return encodeURIComponent(String(value)).replace(/%3A/gi, ":");
}

export class SportradarClient {
  constructor(config, { fetchImpl = fetch, now = () => Date.now(), beforeRequest = null, onOutcome = null, requireQuota = true, onResponse = null, onRateLimit = null, onWarning = null, signal = null, cycleId = null } = {}) {
    this.config = config;
    this.fetch = fetchImpl;
    this.now = now;
    this.beforeRequest = beforeRequest;
    this.onOutcome = onOutcome;
    this.requireQuota = requireQuota;
    this.onResponse = onResponse;
    this.onRateLimit = onRateLimit;
    this.onWarning = onWarning;
    this.signal = signal;
    this.calls = [];
    this.cycleId = cycleId;
  }

  async request(baseUrl, path, query = {}, { purpose = "routine" } = {}) {
    const url = new URL(`${baseUrl}/${String(path).replace(/^\/+/, "")}.json`);
    for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    const idempotencyKey = createQuotaIdempotencyKey(
      "REGULAR_V1",
      this.cycleId || new Date(Math.floor(this.now() / 60_000) * 60_000).toISOString(),
      url.toString()
    );
    let reservation = null;
    if (this.requireQuota && (typeof this.beforeRequest !== "function" || typeof this.onOutcome !== "function")) {
      throw providerError("SPORTRADAR_QUOTA_GUARD_REQUIRED", "PostgreSQL quota reservation hooks are required");
    }
    if (this.beforeRequest) {
      reservation = await this.beforeRequest(this.signal, {
        method: "GET", url: url.toString(), purpose, idempotencyKey
      });
    }
    if (this.requireQuota && (!reservation || !Array.isArray(reservation.reservationIds) || reservation.reservationIds.length !== 3)) {
      throw providerError("SPORTRADAR_QUOTA_RESERVATION_INVALID", "Three committed PostgreSQL quota reservations are required");
    }
    this.signal?.throwIfAborted();
    const timeoutController = new AbortController();
    const timeout = setTimeout(() => timeoutController.abort(), this.config.requestTimeoutMs);
    const requestSignal = this.signal
      ? AbortSignal.any([this.signal, timeoutController.signal])
      : timeoutController.signal;
    this.calls.push(this.now());
    try {
      let response;
      try {
        response = await this.fetch(url, {
          method: "GET",
          headers: { "x-api-key": this.config.apiKey, accept: "application/json" },
          signal: requestSignal
        });
      } catch (error) {
        if (this.requireQuota) await this.onOutcome({ reservation, status: "HTTP_FAILED", httpStatus: null });
        throw error;
      }
      if (this.requireQuota) await this.onOutcome({ reservation, status: response.ok ? "COMPLETED" : "HTTP_FAILED", httpStatus: response.status });
      const body = await response.json().catch(() => null);
      const topLevelKeys = body && typeof body === "object" && !Array.isArray(body)
        ? Object.keys(body).sort()
        : [];
      const arrayCounts = Object.fromEntries(topLevelKeys
        .filter(key => Array.isArray(body[key]))
        .map(key => [key, body[key].length]));
      const scheduleRows = Array.isArray(body?.sport_events) ? body.sport_events : [];
      const scheduleEventId = event => event?.sport_event?.id ?? event?.id ?? null;
      const eventBoundaryIds = scheduleRows.length
        ? { first: scheduleEventId(scheduleRows[0]), last: scheduleEventId(scheduleRows[scheduleRows.length - 1]) }
        : null;
      const providerMessage = response.ok ? null : safeProviderMessage(body, this.config.apiKey);
      const originId = response.headers.get("x-origin-id");
      const retryAfterHeader = response.headers.get("retry-after");
      try {
        this.onResponse?.({
          httpStatus: response.status,
          requestPath: path,
          requestPagination: { start: query.start ?? null, limit: query.limit ?? null },
          contentType: response.headers.get("content-type"),
          contentLength: response.headers.get("content-length"),
          providerMessage,
          originId,
          retryAfter: retryAfterHeader,
          cacheControl: response.headers.get("cache-control"),
          topLevelKeys,
          arrayCounts,
          providerGeneratedAt: typeof body?.generated_at === "string" ? body.generated_at : null,
          eventBoundaryIds,
          regularMarketCoverage: path.endsWith("/schedule")
            ? summarizeRegularV1MarketCoverage(body)
            : null,
          marketIdCounts: summarizeMarketIds(body),
          marketNameCounts: summarizeMarketNames(body),
          pagination: {
            maxResults: response.headers.get("x-max-results"),
            offset: response.headers.get("x-offset"),
            result: response.headers.get("x-result")
          }
        });
      } catch {
        // Diagnostic logging must never change provider request behavior.
      }
      if (response.status === 429) {
        const retryAfter = retryAfterHeader;
        try { await this.onRateLimit?.({ retryAfter, httpStatus: 429 }); } catch { /* retain original provider error */ }
        throw providerError("SPORTRADAR_RATE_LIMITED", "Sportradar rate limit reached (HTTP 429)", {
          httpStatus: 429, retryAfter, providerMessage, originId
        });
      }
      if (!response.ok) throw safeProviderError(response.status, { providerMessage, originId });
      if (!body || typeof body !== "object") {
        throw providerError("SPORTRADAR_INVALID_JSON", "Sportradar returned invalid JSON");
      }
      return { body, headers: response.headers };
    } finally {
      clearTimeout(timeout);
    }
  }

  getRegularSportEventMarkets(eventId) {
    const match = typeof eventId === "string"
      ? eventId.match(/^sr:(?:sport_event|match):(\d+)$/)
      : null;
    if (!match) {
      throw providerError("SPORTRADAR_REGULAR_EVENT_ID_INVALID", "Regular v1 requires a valid Sportradar match or sport_event identifier");
    }
    // GASTERUS stores the canonical sr:sport_event URN internally.
    // Regular V1's event-markets feed uses the provider sr:match URN.
    const providerEventId = `sr:match:${match[1]}`;
    return this.request(this.config.regularBaseUrl, `sport_events/${encodeUrnPathSegment(providerEventId)}/markets`);
  }

  async requestXmlProbe(baseUrl, path, query = {}, { purpose = "routine" } = {}) {
    const url = new URL(String(baseUrl) + "/" + String(path).replace(/^\/+/, "") + ".xml");
    for (const [key,value] of Object.entries(query)) if (value !== undefined && value !== null) url.searchParams.set(key,String(value));
    const idempotencyKey = createQuotaIdempotencyKey(
      "REGULAR_V1",
      this.cycleId || new Date(Math.floor(this.now() / 60_000) * 60_000).toISOString(),
      url.toString()
    );
    let reservation = null;
    if (this.requireQuota && (typeof this.beforeRequest !== "function" || typeof this.onOutcome !== "function")) {
      throw providerError("SPORTRADAR_QUOTA_GUARD_REQUIRED", "PostgreSQL quota reservation hooks are required");
    }
    if (this.beforeRequest) {
      reservation = await this.beforeRequest(this.signal, {
        method: "GET", url: url.toString(), purpose, idempotencyKey
      });
    }
    if (this.requireQuota && (!reservation || !Array.isArray(reservation.reservationIds) || reservation.reservationIds.length !== 3)) {
      throw providerError("SPORTRADAR_QUOTA_RESERVATION_INVALID", "Three committed PostgreSQL quota reservations are required");
    }
    this.signal?.throwIfAborted();
    const timeoutController = new AbortController();
    const timeout = setTimeout(() => timeoutController.abort(),this.config.requestTimeoutMs);
    const requestSignal = this.signal
      ? AbortSignal.any([this.signal, timeoutController.signal])
      : timeoutController.signal;
    this.calls.push(this.now());
    try {
      let response;
      try {
        response = await this.fetch(url,{
          method:"GET",
          headers:{"x-api-key":this.config.apiKey,accept:"application/xml"},
          signal:requestSignal
        });
      } catch (error) {
        if (this.requireQuota) await this.onOutcome({ reservation, status: "HTTP_FAILED", httpStatus: null });
        throw error;
      }
      if (this.requireQuota) await this.onOutcome({ reservation, status: response.ok ? "COMPLETED" : "HTTP_FAILED", httpStatus: response.status });
      const body = await response.text().catch(()=>null);
      const tags = typeof body === "string" ? [...body.matchAll(/<sport_event(?=[\s/>])[^>]*>/gi)].map(match => match[0]) : [];
      const ids = tags.map(tag => tag.match(/\bid=["\x27]([^"\x27]+)["\x27]/i)?.[1] ?? null);
      const headers = response.headers;
      const diagnostics = {
        responseFormat:"xml",
        xmlEventCount:tags.length,
        xmlBoundaryIds:{first:ids.find(Boolean) ?? null,last:[...ids].reverse().find(Boolean) ?? null},
        rawTextLength:typeof body === "string" ? body.length : null,
        contentType:headers.get("content-type"),
        cacheControl:headers.get("cache-control"),
        etag:headers.get("etag"),
        responseDate:headers.get("date"),
        xCache:headers.get("x-cache"),
        pagination:{
          maxResults:headers.get("x-max-results"),
          offset:headers.get("x-offset"),
          result:headers.get("x-result")
        }
      };
      try {
        this.onResponse?.({
          httpStatus:response.status,requestPath:path,
          requestPagination:{start:query.start ?? null,limit:query.limit ?? null},
          ...diagnostics
        });
      } catch { /* diagnostics must not alter request behavior */ }
      if (response.status === 429) {
        const retryAfter = headers.get("retry-after");
        try { await this.onRateLimit?.({retryAfter,httpStatus:429}); } catch { /* retain original error */ }
        throw providerError("SPORTRADAR_RATE_LIMITED","Sportradar rate limit reached (HTTP 429)",{
          httpStatus:429,retryAfter,originId:headers.get("x-origin-id")
        });
      }
      if (!response.ok) throw safeProviderError(response.status,{originId:headers.get("x-origin-id")});
      if (typeof body !== "string" || body.length === 0) {
        throw providerError("SPORTRADAR_INVALID_XML","Sportradar returned an empty or unreadable XML response");
      }
      return {body,headers,diagnostics};
    } finally {
      clearTimeout(timeout);
    }
  }

  getRegularDailySchedule(sportId, date, { start = 0, limit = 99 } = {}) {
    if (typeof sportId !== "string" || !/^sr:sport:\d+$/.test(sportId) ||
        typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
        !Number.isSafeInteger(start) || start < 0 ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new TypeError("SPORTRADAR_REGULAR_DAILY_SCHEDULE_ARGS_INVALID");
    }
    return this.request(this.config.regularBaseUrl,
      "sports/" + encodeUrnPathSegment(sportId) + "/" + encodeURIComponent(date) + "/schedule",
      { start, limit });
  }

  async getAllRegularDailySchedule(sportId, date, { pageSize = 99, maxPages = 12 } = {}) {
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100 ||
        !Number.isSafeInteger(maxPages) || maxPages < 1) {
      throw new TypeError("SPORTRADAR_REGULAR_PAGINATION_CONFIG_INVALID");
    }
    const sportEvents = [];
    let start = 0;
    let pages = 0;
    let complete = false;
    let generatedAt = null;
    let reportedTotal = null;
    let headerCountMismatches = 0;
    let cursorEnd = 0;
    const seenEventIds = new Map();

    for (let page = 0; page < maxPages; page += 1) {
      const response = await this.getRegularDailySchedule(sportId, date, { start, limit: pageSize });
      pages += 1;
      if (typeof response.body?.generated_at === "string") generatedAt = response.body.generated_at;
      if (!Array.isArray(response.body?.sport_events)) {
        throw providerError("SPORTRADAR_REGULAR_DAILY_SCHEDULE_SHAPE_INVALID",
          "Regular v1 Daily Sport Schedule must contain the documented sport_events array");
      }

      let rows = response.body.sport_events;
      const getHeader = name => response.headers && typeof response.headers.get === "function"
        ? response.headers.get(name) : null;
      const offsetHeader = getHeader("x-offset");
      const offset = offsetHeader == null ? start : Number(offsetHeader);
      if (!Number.isSafeInteger(offset) || offset !== start) {
        throw providerError("SPORTRADAR_REGULAR_PAGINATION_OFFSET_MISMATCH",
          "Regular v1 X-Offset does not match the requested page offset");
      }

      const totalHeader = getHeader("x-max-results");
      const resultHeader = getHeader("x-result");
      const total = totalHeader == null ? null : Number(totalHeader);
      let returned = resultHeader == null ? rows.length : Number(resultHeader);
      if ((totalHeader != null && (!Number.isSafeInteger(total) || total < 0)) ||
          (resultHeader != null && (!Number.isSafeInteger(returned) || returned < 0))) {
        throw providerError("SPORTRADAR_REGULAR_PAGINATION_HEADER_INVALID",
          "Regular v1 returned invalid pagination headers");
      }
      if (rows.length > pageSize || returned > pageSize) {
        throw providerError(
          "SPORTRADAR_REGULAR_PAGINATION_COUNT_MISMATCH",
          "Regular v1 page count exceeds its requested limit",
          {
            offset:start,
            limit:pageSize,
            pageEventCount:rows.length,
            resultHeader:returned,
            maxResultsHeader:total
          }
        );
      }
      if (returned !== rows.length) {
        const probeStart = start;
        const xmlProbe = await this.requestXmlProbe(this.config.regularBaseUrl,
          "sports/" + encodeUrnPathSegment(sportId) + "/" + encodeURIComponent(date) + "/schedule",
          {start:probeStart,limit:pageSize});
        const xmlHeaders = xmlProbe.headers;
        const xmlOffsetHeader = xmlHeaders?.get?.("x-offset");
        const xmlOffset = xmlOffsetHeader == null ? probeStart : Number(xmlOffsetHeader);
        const xmlResultHeader = xmlHeaders?.get?.("x-result");
        const xmlResult = xmlResultHeader == null ? null : Number(xmlResultHeader);
        const xmlTotalHeader = xmlHeaders?.get?.("x-max-results");
        const xmlTotal = xmlTotalHeader == null ? null : Number(xmlTotalHeader);
        const xmlPayload = parseRegularScheduleXml(xmlProbe.body, response.body?.generated_at ?? null);
        const combinedRows = mergeRegularXmlEvents(rows, xmlPayload.sport_events);
        if (!Number.isSafeInteger(xmlOffset) || xmlOffset !== probeStart) {
          throw providerError(
            "SPORTRADAR_REGULAR_PAGINATION_OFFSET_MISMATCH",
            "Regular v1 XML fallback X-Offset does not match the requested JSON page offset",
            {offset:probeStart,xmlOffset}
          );
        }
        if ((xmlResult != null && (!Number.isSafeInteger(xmlResult) || xmlResult !== returned)) ||
            (xmlTotalHeader != null && (!Number.isSafeInteger(xmlTotal) || (total != null && xmlTotal !== total)))) {
          const partialIds=combinedRows.map(canonicalRegularEventId);
          const partialUniqueIds=new Set(partialIds.filter(Boolean));
          const partialPageSafe=partialIds.length>0&&partialIds.every(Boolean)&&
            partialUniqueIds.size===combinedRows.length&&
            !partialIds.some(id=>seenEventIds.has(id))&&
            partialUniqueIds.size>=Math.floor(Math.max(returned,rows.length)*0.5);
          const error=providerError(
            "SPORTRADAR_REGULAR_PAGINATION_HEADER_INVALID",
            "Regular v1 XML fallback pagination headers conflict with the JSON page",
            {offset:probeStart,resultHeader:returned,xmlResultHeader:xmlResult,maxResultsHeader:total,xmlMaxResultsHeader:xmlTotal}
          );
          // Header disagreement keeps the date incomplete, but validated
          // event rows remain safe for a non-reconciling partial upsert.
          error.partialEvents=partialPageSafe?[...sportEvents,...combinedRows]:[...sportEvents];
          error.partialGeneratedAt=generatedAt;
          error.partialEventCount=error.partialEvents.length;
          error.partialPageOffset=probeStart;
          throw error;
        }
        const eventIds = combinedRows.map(canonicalRegularEventId);
        if (eventIds.some(id => id === null)) {
          const invalidIndex = eventIds.findIndex(id => id === null);
          throw providerError(
            "SPORTRADAR_REGULAR_EVENT_ID_INVALID",
            "Regular v1 XML fallback contains an event without a canonical provider identity",
            {offset:start,pageItemIndex:invalidIndex}
          );
        }
        const uniqueIds = new Set(eventIds);
        const duplicateIdsPresent = uniqueIds.size !== eventIds.length;
        const missingCount = returned - uniqueIds.size;
        const providerFiltered = xmlResult === returned &&
          !duplicateIdsPresent &&
          missingCount > 0 &&
          missingCount <= Math.ceil(returned * 0.2) &&
          uniqueIds.size >= Math.floor(returned * 0.8);
        if (duplicateIdsPresent || uniqueIds.size > returned || (!providerFiltered && uniqueIds.size !== returned)) {
          const duplicateAcrossPages=eventIds.some(id=>seenEventIds.has(id));
          const partialPageSafe=!duplicateIdsPresent&&!duplicateAcrossPages&&
            uniqueIds.size>=Math.floor(returned*0.5);
          const error=providerError(
            "SPORTRADAR_REGULAR_PAGINATION_COUNT_MISMATCH",
            "Regular v1 JSON/XML page unique event count does not match X-Result",
            {
              offset:start,
              limit:pageSize,
              pageEventCount:rows.length,
              resultHeader:returned,
              maxResultsHeader:total,
              xmlProbe:{
                ...xmlProbe.diagnostics,
                requestStart:probeStart,
                recoveredEventCount:xmlPayload.sport_events.length,
                uniqueCombinedEventCount:uniqueIds.size,
                offsetHeader:xmlOffset,
                resultHeader:xmlResult,
                maxResultsHeader:xmlTotal
              }
            }
          );
          // The full date remains incomplete. Preserve only validated unique
          // event rows so the worker can upsert them without reconciling the
          // missing portion of the date scope.
          error.partialEvents=partialPageSafe?[...sportEvents,...combinedRows]:[...sportEvents];
          error.partialGeneratedAt=generatedAt;
          error.partialEventCount=error.partialEvents.length;
          error.partialPageOffset=start;
          throw error;
        }
        if (providerFiltered) {
          try {
            this.onWarning?.({
              code:"SPORTRADAR_REGULAR_PAGINATION_PROVIDER_FILTERED",
              offset:start,
              limit:pageSize,
              resultHeader:returned,
              mergedUniqueCount:uniqueIds.size,
              filteredCount:missingCount,
              xmlEventCount:xmlPayload.sport_events.length
            });
          } catch { /* diagnostics must never alter provider pagination */ }
        }
        rows = combinedRows;
        headerCountMismatches += 1;
      }
      if (total != null) {
        if (reportedTotal != null && reportedTotal !== total) {
          throw providerError("SPORTRADAR_REGULAR_PAGINATION_TOTAL_CHANGED",
            "Regular v1 X-Max-Results changed while paging");
        }
        reportedTotal = total;
      }

      for (let index = 0; index < rows.length; index += 1) {
        const rawEventId = rows[index]?.sport_event?.id ?? rows[index]?.id;
        if (typeof rawEventId !== "string" || !/^sr:(?:sport_event|match):\d+$/.test(rawEventId)) {
          const row = rows[index];
          const sportEvent = row?.sport_event;
          throw providerError("SPORTRADAR_REGULAR_EVENT_ID_INVALID",
            "Regular v1 page contains an event without a canonical provider identity",
            {
              offset:start,
              pageItemIndex:index,
              eventRowKeys:row && typeof row === "object" ? Object.keys(row).sort().slice(0,20) : [],
              sportEventType:Array.isArray(sportEvent) ? "array" : typeof sportEvent,
              sportEventKeys:sportEvent && typeof sportEvent === "object" && !Array.isArray(sportEvent)
                ? Object.keys(sportEvent).sort().slice(0,30) : [],
              sportEventIdType:Array.isArray(rawEventId) ? "array" : typeof rawEventId,
              sportEventIdPreview:typeof rawEventId === "string" ? rawEventId.slice(0,48) : null,
              sportEventIdLength:typeof rawEventId === "string" ? rawEventId.length : null
            });
        }
        const canonicalEventId = rawEventId.replace(/^sr:match:/, "sr:sport_event:");
        const firstSeen = seenEventIds.get(canonicalEventId);
        if (firstSeen) {
          throw providerError("SPORTRADAR_REGULAR_PAGINATION_DUPLICATE_EVENT",
            "Regular v1 pagination returned a duplicate event identity",
            {
              offset:start,
              pageItemIndex:index,
              duplicateEventId:canonicalEventId,
              firstOffset:firstSeen.offset,
              firstPageItemIndex:firstSeen.pageItemIndex
            });
        }
        seenEventIds.set(canonicalEventId,{offset:start,pageItemIndex:index});
      }

      const nextStart = start + returned;
      cursorEnd = nextStart;
      if (reportedTotal != null && nextStart > reportedTotal) {
        throw providerError("SPORTRADAR_REGULAR_PAGINATION_TOTAL_MISMATCH",
          "Regular v1 returned more events than X-Max-Results");
      }
      sportEvents.push(...rows);

      const hasMore = reportedTotal != null
        ? nextStart < reportedTotal
        : returned >= pageSize;
      if (reportedTotal != null && hasMore && returned < pageSize) {
        throw providerError("SPORTRADAR_REGULAR_PAGINATION_SHORT_PAGE",
          "Regular v1 ended a page before X-Max-Results was reached");
      }
      if (hasMore && returned === 0) {
        throw providerError("SPORTRADAR_REGULAR_PAGINATION_STALLED",
          "Regular v1 returned an empty page before its advertised end");
      }
      if (!hasMore) {
        complete = true;
        break;
      }
      start = nextStart;
    }

    if (reportedTotal != null && complete && cursorEnd !== reportedTotal) {
      throw providerError("SPORTRADAR_REGULAR_PAGINATION_TOTAL_MISMATCH",
        "Regular v1 completed pages do not match X-Max-Results");
    }

    return {
      body: { sport_events: sportEvents, generated_at: generatedAt },
      pagination: { pages, received: sportEvents.length, total: reportedTotal, headerCountMismatches, complete }
    };
  }
}
