import { normalizeSportEventId } from "./results.js";

function providerError(code, message, details = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, details);
  return error;
}

export function parseSoccerGeneratedAt(value) {
  if(typeof value!=="string"||!value.trim())throw new TypeError("SOCCER_V4_GENERATED_AT_MISSING");
  const normalized=value.trim();
  if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(normalized)){
    throw new TypeError("SOCCER_V4_GENERATED_AT_INVALID");
  }
  const timestamp=Date.parse(normalized);
  if(!Number.isFinite(timestamp))throw new TypeError("SOCCER_V4_GENERATED_AT_INVALID");
  return new Date(timestamp).toISOString();
}

export function parseSoccerCacheTtlMs(cacheControl) {
  if (typeof cacheControl !== "string") return null;
  const match = cacheControl.match(/(?:^|,)\s*max-age\s*=\s*(\d+)/i);
  return match ? Number(match[1]) * 1000 : null;
}

function parseHeaderInteger(value) {
  if (typeof value !== "string" || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function getSoccerNextPageStart({ start, limit, returned, maxResults, resultCountHeader = null }) {
  if (![start, limit, returned].every(Number.isSafeInteger) || start < 0 || limit < 1 || limit > 200 || returned < 0) {
    throw new TypeError("SOCCER_V4_PAGINATION_INVALID");
  }
  if (maxResults !== null && maxResults !== undefined) {
    if (!Number.isSafeInteger(maxResults) || maxResults < 0) throw new TypeError("SOCCER_V4_PAGINATION_INVALID");
    if (start >= maxResults) return 0;
    if (returned === 0 && start < maxResults) throw new Error("SOCCER_V4_PAGINATION_STALLED");
    const nextStart = start + returned;
    const reported = Number.isSafeInteger(resultCountHeader) ? resultCountHeader : nextStart;
    return reported < maxResults && nextStart < maxResults ? nextStart : 0;
  }
  return returned === limit ? start + returned : 0;
}

export class SoccerV4Client {
  constructor(config, { fetchImpl = fetch, beforeRequest = null, onRateLimit = null, onResponse = null, signal = null } = {}) {
    this.config = config;
    this.fetch = fetchImpl;
    this.beforeRequest = beforeRequest;
    this.onRateLimit = onRateLimit;
    this.onResponse = onResponse;
    this.signal = signal;
    this.cycleCalls = 0;
  }

  async getDailySummaries(date, { start = 0, limit = 200 } = {}) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date + "T00:00:00Z"))) {
      throw new TypeError("SOCCER_V4_DATE_INVALID");
    }
    if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      throw new TypeError("SOCCER_V4_PAGINATION_INVALID");
    }
    if (this.beforeRequest) await this.beforeRequest(this.signal, { purpose: "critical_live_settlement" });
    this.signal?.throwIfAborted();
    const url = this.config.baseUrl + "/schedules/" + encodeURIComponent(date) + "/summaries.json?start=" + start + "&limit=" + limit;
    const timeoutController = new AbortController();
    const timeout = setTimeout(() => timeoutController.abort(), this.config.requestTimeoutMs);
    const signal = this.signal
      ? AbortSignal.any([this.signal, timeoutController.signal])
      : timeoutController.signal;
    this.cycleCalls += 1;
    try {
      const response = await this.fetch(url, {
        method: "GET",
        headers: { "x-api-key": this.config.apiKey, accept: "application/json" },
        signal
      });
      const retryAfter = response.headers.get("retry-after");
      const cacheControl = response.headers.get("cache-control");
      const metadata = {
        httpStatus: response.status,
        retryAfter,
        cacheControl,
        cacheTtlMs: parseSoccerCacheTtlMs(cacheControl),
        etag: response.headers.get("etag"),
        lastModified: response.headers.get("last-modified"),
        maxResults: parseHeaderInteger(response.headers.get("x-max-results")),
        resultCountHeader: parseHeaderInteger(response.headers.get("x-result")),
        pageResultCount: null,
        offset: parseHeaderInteger(response.headers.get("x-offset"))
      };
      this.onResponse?.(metadata);
      if (response.status === 429) {
        try { await this.onRateLimit?.({ retryAfter, httpStatus: 429 }); } catch {}
        throw providerError("SOCCER_V4_RATE_LIMITED", "Sportradar Soccer v4 rate limit reached", {
          httpStatus: 429, retryAfter
        });
      }
      if (!response.ok) {
        throw providerError("SOCCER_V4_HTTP_" + response.status, "Sportradar Soccer v4 request failed (HTTP " + response.status + ")", {
          httpStatus: response.status, retryAfter
        });
      }
      const body = await response.json().catch(() => null);
      if (!body || typeof body !== "object" || !Array.isArray(body.summaries)) {
        throw providerError("SOCCER_V4_RESULTS_SHAPE_INVALID", "Soccer v4 summaries response has an invalid shape");
      }
      metadata.pageResultCount = body.summaries.length;
      body.summaries = body.summaries.flatMap(summary => {
        const id = normalizeSportEventId(summary?.sport_event?.id);
        return id ? [{ ...summary, sport_event: { ...summary.sport_event, id } }] : [];
      });
      return { body, headers: response.headers, metadata };
    } finally {
      clearTimeout(timeout);
    }
  }
  async getSeasonSummaries(seasonId, { start = 0, limit = 100 } = {}) {
    if (typeof seasonId !== "string" || !/^sr:season:\d+$/.test(seasonId)) {
      throw new TypeError("SOCCER_V4_SEASON_ID_INVALID");
    }
    if (!Number.isSafeInteger(start) || start < 0 ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new TypeError("SOCCER_V4_PAGINATION_INVALID");
    }
    if (this.beforeRequest) await this.beforeRequest(this.signal, { purpose: "historical_bulk" });
    this.signal?.throwIfAborted();
    const url = this.config.baseUrl + "/seasons/" + encodeURIComponent(seasonId) +
      "/summaries.json?start=" + start + "&limit=" + limit;
    return this.requestJson(url, "summaries");
  }

  async getDailySchedules(date, { start = 0, limit = 200 } = {}) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date + "T00:00:00Z"))) {
      throw new TypeError("SOCCER_V4_DATE_INVALID");
    }
    if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      throw new TypeError("SOCCER_V4_PAGINATION_INVALID");
    }
    if (this.beforeRequest) await this.beforeRequest(this.signal, { purpose: "schedule_sync" });
    this.signal?.throwIfAborted();
    const url = this.config.baseUrl + "/schedules/" + encodeURIComponent(date) + "/schedules.json?start=" + start + "&limit=" + limit;
    return this.requestJson(url, "schedules");
  }

  async getLiveTimelines() {
    if (this.beforeRequest) await this.beforeRequest(this.signal, { purpose: "critical_live_settlement" });
    this.signal?.throwIfAborted();
    return this.requestJson(this.config.baseUrl + "/schedules/live/timelines.json", "sport_event_timelines");
  }

  async getLiveTimelinesDelta() {
    if (this.beforeRequest) await this.beforeRequest(this.signal, { purpose: "critical_live_settlement" });
    this.signal?.throwIfAborted();
    return this.requestJson(this.config.baseUrl + "/schedules/live/timelines_delta.json", "sport_event_timeline_deltas");
  }

  async requestJson(url, expectedArray) {
    const timeoutController = new AbortController();
    const timeout = setTimeout(() => timeoutController.abort(), this.config.requestTimeoutMs);
    const signal = this.signal
      ? AbortSignal.any([this.signal, timeoutController.signal])
      : timeoutController.signal;
    this.cycleCalls += 1;
    try {
      const response = await this.fetch(url, {
        method: "GET",
        headers: { "x-api-key": this.config.apiKey, accept: "application/json" },
        signal
      });
      const retryAfter = response.headers.get("retry-after");
      const cacheControl = response.headers.get("cache-control");
      const metadata = {
        httpStatus: response.status, retryAfter, cacheControl,
        cacheTtlMs: parseSoccerCacheTtlMs(cacheControl),
        etag: response.headers.get("etag"),
        lastModified: response.headers.get("last-modified"),
        maxResults: parseHeaderInteger(response.headers.get("x-max-results")),
        resultCountHeader: parseHeaderInteger(response.headers.get("x-result")),
        pageResultCount: null,
        offset: parseHeaderInteger(response.headers.get("x-offset"))
      };
      this.onResponse?.(metadata);
      if (response.status === 429) {
        try { await this.onRateLimit?.({ retryAfter, httpStatus: 429 }); } catch {}
        throw providerError("SOCCER_V4_RATE_LIMITED", "Sportradar Soccer v4 rate limit reached", {
          httpStatus: 429, retryAfter
        });
      }
      if (!response.ok) {
        throw providerError("SOCCER_V4_HTTP_" + response.status,
          "Sportradar Soccer v4 request failed (HTTP " + response.status + ")",
          { httpStatus: response.status, retryAfter });
      }
      const body = await response.json().catch(() => null);
      if (!body || typeof body !== "object" || !Array.isArray(body[expectedArray])) {
        throw providerError("SOCCER_V4_" + expectedArray.toUpperCase() + "_SHAPE_INVALID",
          "Soccer v4 response has an invalid " + expectedArray + " collection");
      }
      metadata.pageResultCount = body[expectedArray].length;
      return { body, headers: response.headers, metadata };
    } finally {
      clearTimeout(timeout);
    }
  }
}
