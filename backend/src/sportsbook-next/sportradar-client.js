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

export function summarizeMarketNames(payload) {
  const counts = {};
  const visit = value => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!value || typeof value !== "object") return;
    if (typeof value.id === "string" && /^sr:market:\d+$/.test(value.id) && typeof value.name === "string") {
      const key = `${value.id}|${value.name}`;
      counts[key] = (counts[key] || 0) + 1;
    }
    for (const child of Object.values(value)) visit(child);
  };
  visit(payload);
  return Object.fromEntries(Object.entries(counts).sort(([left], [right]) => left.localeCompare(right)));
}

export function summarizeRegularV1MarketCoverage(payload) {
  const events = Array.isArray(payload?.sport_events) ? payload.sport_events : [];
  const outcomeCounts = { home:0, draw:0, away:0 };
  let htEventCount = 0;
  let htMarketCount = 0;
  let htBookCount = 0;
  let htCompleteBookCount = 0;

  for (const event of events) {
    const markets = Array.isArray(event?.markets) ? event.markets : [];
    let hasHtMarket = false;
    for (const market of markets) {
      if (Number(market?.odds_type_id) !== 102 ||
          market?.name !== "1x2_half_time" ||
          market?.removed === true ||
          String(market?.removed || "").trim().toLowerCase() === "true") continue;
      hasHtMarket = true;
      htMarketCount += 1;
      for (const book of Array.isArray(market.books) ? market.books : []) {
        if (!book || book.removed === true ||
            String(book.removed || "").trim().toLowerCase() === "true") continue;
        htBookCount += 1;
        const validOutcomes = new Set();
        for (const outcome of Array.isArray(book.outcomes) ? book.outcomes : []) {
          if (!outcome || outcome.removed === true ||
              String(outcome.removed || "").trim().toLowerCase() === "true" ||
              !Number.isFinite(Number(outcome.odds)) || Number(outcome.odds) <= 1) continue;
          const type = String(outcome.type || "").toLowerCase();
          if (Object.hasOwn(outcomeCounts, type)) {
            outcomeCounts[type] += 1;
            validOutcomes.add(type);
          }
        }
        if (validOutcomes.size === 3) htCompleteBookCount += 1;
      }
    }
    if (hasHtMarket) htEventCount += 1;
  }

  return { eventCount:events.length, htEventCount, htMarketCount, htBookCount, htCompleteBookCount, htOutcomeCounts:outcomeCounts };
}
export function summarizeMarketIds(payload) {
  const counts = {};
  const visit = value => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!value || typeof value !== "object") return;
    if (typeof value.id === "string" && /^sr:market:\d+$/.test(value.id)) {
      counts[value.id] = (counts[value.id] || 0) + 1;
    }
    for (const child of Object.values(value)) visit(child);
  };
  visit(payload);
  return Object.fromEntries(Object.entries(counts).sort(([left], [right]) => left.localeCompare(right)));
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
    const markets = extractXmlElements(innerXml, "market").flatMap(({attributes: marketAttributes, innerXml: marketXml}) => {
      const oddsTypeId = Number(marketAttributes.odds_type_id);
      if (oddsTypeId !== 102) return [];
      const books = extractXmlElements(marketXml, "book").map(({attributes: bookAttributes, innerXml: bookXml}) => ({
        ...bookAttributes,
        outcomes: extractXmlElements(bookXml, "outcome").map(({attributes: outcomeAttributes}) => ({
          ...outcomeAttributes,
          odds_field_id: Number(outcomeAttributes.odds_field_id)
        }))
      }));
      return [{
        ...marketAttributes,
        odds_type_id: 102,
        name: marketAttributes.name ?? "1x2_half_time",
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
    const combinedEvent = {
      ...existingEvent,
      scheduled: existingEvent.scheduled ?? recoveredEvent.scheduled
    };
    const existingMarkets = Array.isArray(existing.markets) ? [...existing.markets] : [];
    for (const recoveredMarket of recoveredRow.markets ?? []) {
      const marketIndex = existingMarkets.findIndex(market =>
        Number(market?.odds_type_id) === 102 || String(market?.id) === "102"
      );
      if (marketIndex < 0) existingMarkets.push(recoveredMarket);
      else if (!(existingMarkets[marketIndex]?.books?.length) && recoveredMarket.books?.length) {
        existingMarkets[marketIndex] = recoveredMarket;
      }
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
  constructor(config, { fetchImpl = fetch, now = () => Date.now(), beforeRequest = null, onResponse = null, onRateLimit = null, onWarning = null } = {}) {
    this.config = config;
    this.fetch = fetchImpl;
    this.now = now;
    this.beforeRequest = beforeRequest;
    this.onResponse = onResponse;
    this.onRateLimit = onRateLimit;
    this.onWarning = onWarning;
    this.calls = [];
  }

  get callsUsed30Days() {
    const cutoff = this.now() - 30 * 24 * 60 * 60 * 1000;
    this.calls = this.calls.filter(at => at >= cutoff);
    return this.config.initialCallsUsed30Days + this.calls.length;
  }

  async request(baseUrl, path, query = {}) {
    // In production, beforeRequest reserves quota atomically in Redis across all workers.
    // The local counter is only a fallback for standalone client use without that hook.
    if (!this.beforeRequest && this.callsUsed30Days >= this.config.maxCallsPer30Days) {
      throw providerError("SPORTRADAR_30_DAY_QUOTA_EXHAUSTED", "SPORTRADAR_30_DAY_QUOTA_EXHAUSTED", {
        quotaScope: "30_days", quotaUsed: this.callsUsed30Days, quotaLimit: this.config.maxCallsPer30Days
      });
    }
    const url = new URL(`${baseUrl}/${String(path).replace(/^\/+/, "")}.json`);
    for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    if (this.beforeRequest) await this.beforeRequest();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.config.requestTimeoutMs);
    this.calls.push(this.now());
    try {
      const response = await this.fetch(url, {
        method: "GET",
        headers: { "x-api-key": this.config.apiKey, accept: "application/json" },
        signal: controller.signal
      });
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

  getSports() { return this.request(this.config.prematchBaseUrl, "sports"); }
  getBooks() { return this.request(this.config.prematchBaseUrl, "books"); }
  getCompetitions(sportId) { return this.request(this.config.prematchBaseUrl, `sports/${encodeUrnPathSegment(sportId)}/competitions`); }
  getDailySportEventMarkets(sportId, date, { start = 0, limit = 50 } = {}) {
    return this.request(this.config.prematchBaseUrl,
      `sports/${encodeUrnPathSegment(sportId)}/schedules/${encodeURIComponent(date)}/sport_event_markets`, { start, limit });
  }
  async getAllDailySportEventMarkets(sportId, date, { pageSize = 50, maxPages = 1000 } = {}) {
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || !Number.isSafeInteger(maxPages) || maxPages < 1) {
      throw new TypeError("SPORTRADAR_PAGINATION_CONFIG_INVALID");
    }
    const items = [];
    let start = 0;
    let pages = 0;
    let reportedTotal = null;
    let providerGeneratedAt = null;
    let complete = false;
    let oneShortPageRetryUsed = false;
    while (pages < maxPages) {
      const result = await this.getDailySportEventMarkets(sportId, date, { start, limit: pageSize });
      pages += 1;
      if (typeof result.body?.generated_at === "string") providerGeneratedAt = result.body.generated_at;
      const rows = result.body?.sport_schedule_sport_event_markets ?? result.body?.sport_events ?? result.body?.events ?? result.body?.schedules;
      if (!Array.isArray(rows)) {
        throw providerError("SPORTRADAR_BULK_MARKETS_SHAPE_INVALID", "Sportradar Prematch Daily Sport Event Markets response is missing a documented event array");
      }

      const offsetHeader = result.headers.get("x-offset");
      const offset = offsetHeader === null ? start : Number(offsetHeader);
      if (!Number.isSafeInteger(offset) || offset !== start) {
        throw providerError("SPORTRADAR_MARKET_PAGINATION_OFFSET_MISMATCH", "X-Offset does not match the requested page offset");
      }

      const totalHeader = result.headers.get("x-max-results");
      const resultHeader = result.headers.get("x-result");
      const total = totalHeader === null ? null : Number(totalHeader);
      const returned = resultHeader === null ? rows.length : Number(resultHeader);
      if ((totalHeader !== null && (!Number.isSafeInteger(total) || total < 0)) ||
          (resultHeader !== null && (!Number.isSafeInteger(returned) || returned < 0))) {
        throw providerError("SPORTRADAR_MARKET_PAGINATION_HEADER_INVALID", "Invalid Odds Comparison pagination header");
      }
      if (returned !== rows.length || returned > pageSize) {
        throw providerError("SPORTRADAR_MARKET_PAGINATION_COUNT_MISMATCH", "X-Result does not match the requested page size or returned event array");
      }
      if (total !== null) {
        if (reportedTotal !== null && reportedTotal !== total) {
          throw providerError("SPORTRADAR_MARKET_PAGINATION_TOTAL_CHANGED", "X-Max-Results changed during pagination");
        }
        reportedTotal = total;
      }

      const nextStart = start + returned;
      if (reportedTotal !== null && (nextStart > reportedTotal || items.length + returned > reportedTotal)) {
        throw providerError("SPORTRADAR_MARKET_PAGINATION_TOTAL_MISMATCH", "Returned event count exceeds X-Max-Results");
      }
      items.push(...rows);

      const hasMore = reportedTotal !== null
        ? nextStart < reportedTotal
        : returned >= pageSize;
      if (reportedTotal !== null && hasMore && returned < pageSize) {
        throw providerError("SPORTRADAR_MARKET_PAGINATION_SHORT_PAGE", "X-Result ended a page before X-Max-Results was reached");
      }
      if (hasMore && returned === 0) {
        throw providerError("SPORTRADAR_MARKET_PAGINATION_STALLED", "Empty page before X-Max-Results");
      }
      if (!hasMore) {
        complete = true;
        break;
      }
      start = nextStart;
    }

    if (reportedTotal !== null && complete && items.length !== reportedTotal) {
      throw providerError("SPORTRADAR_MARKET_PAGINATION_TOTAL_MISMATCH", "Completed page count does not equal X-Max-Results");
    }
    if (!complete && pages >= maxPages) {
      throw providerError("SPORTRADAR_MARKET_PAGINATION_GUARD_REACHED", "Daily Sport Event Markets pagination exceeded the safety guard before completion");
    }
    return {
      body: { sport_events: items, generated_at: providerGeneratedAt },
      pagination: { pages, received: items.length, total: reportedTotal, complete }
    };
  }
  getSportEventMarkets(eventId, { live = false } = {}) {
    return this.request(this.config.prematchBaseUrl, `sport_events/${encodeUrnPathSegment(eventId)}/sport_event_markets`, { live });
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

  async requestXmlProbe(baseUrl, path, query = {}) {
    if (!this.beforeRequest && this.callsUsed30Days >= this.config.maxCallsPer30Days) {
      throw providerError("SPORTRADAR_30_DAY_QUOTA_EXHAUSTED", "SPORTRADAR_30_DAY_QUOTA_EXHAUSTED", {
        quotaScope:"30_days",quotaUsed:this.callsUsed30Days,quotaLimit:this.config.maxCallsPer30Days
      });
    }
    const url = new URL(String(baseUrl) + "/" + String(path).replace(/^\/+/, "") + ".xml");
    for (const [key,value] of Object.entries(query)) if (value !== undefined && value !== null) url.searchParams.set(key,String(value));
    if (this.beforeRequest) await this.beforeRequest();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(),this.config.requestTimeoutMs);
    this.calls.push(this.now());
    try {
      const response = await this.fetch(url,{
        method:"GET",
        headers:{"x-api-key":this.config.apiKey,accept:"application/xml"},
        signal:controller.signal
      });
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
          throw providerError(
            "SPORTRADAR_REGULAR_PAGINATION_HEADER_INVALID",
            "Regular v1 XML fallback pagination headers conflict with the JSON page",
            {offset:probeStart,resultHeader:returned,xmlResultHeader:xmlResult,maxResultsHeader:total,xmlMaxResultsHeader:xmlTotal}
          );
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
          throw providerError(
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
