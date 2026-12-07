const BASE_URL = "https://api.sportradar.com/toolkit/production/v2/en";
const DEFAULT_TIMEOUT_MS = 15_000;
const GAME_ID_RE = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function toolkitError(code, status, message) {
  const error = new Error(message || code);
  error.code = code;
  error.status = status;
  return error;
}

function assertDate(value, name) {
  if (typeof value !== "string" || !DATE_RE.test(value) ||
      !Number.isFinite(Date.parse(value + "T00:00:00Z")) ||
      new Date(value + "T00:00:00Z").toISOString().slice(0, 10) !== value) {
    throw toolkitError("SPORTRADAR_AI_TOOLKIT_DATE_INVALID", 400, name + " must be a valid YYYY-MM-DD date");
  }
}

export function createAiToolkitClient(env = process.env, {
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS
} = {}) {
  // Deliberately dedicated: never fall back to SPORTRADAR_API_KEY or
  // SPORTRADAR_SOCCER_API_KEY, because this must consume AI Toolkit quota.
  const apiKey = String(env.SPORTRADAR_AI_TOOLKIT_API_KEY || "").trim();
  if (!apiKey) {
    throw toolkitError(
      "SPORTRADAR_AI_TOOLKIT_KEY_MISSING",
      503,
      "SPORTRADAR_AI_TOOLKIT_API_KEY is not configured on the API service"
    );
  }
  if (typeof fetchImpl !== "function") {
    throw toolkitError("SPORTRADAR_AI_TOOLKIT_FETCH_UNAVAILABLE", 503, "HTTP client is unavailable");
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 60_000) {
    throw toolkitError("SPORTRADAR_AI_TOOLKIT_TIMEOUT_INVALID", 500, "AI Toolkit timeout configuration is invalid");
  }

  async function get(path, params) {
    const url = new URL(BASE_URL + "/" + path);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
    }

    let response;
    try {
      response = await fetchImpl(url, {
        method: "GET",
        headers: { "x-api-key": apiKey, "accept": "application/json" },
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (cause) {
      const timedOut = cause?.name === "TimeoutError" || cause?.name === "AbortError";
      throw toolkitError(
        timedOut ? "SPORTRADAR_AI_TOOLKIT_TIMEOUT" : "SPORTRADAR_AI_TOOLKIT_NETWORK_ERROR",
        503,
        timedOut ? "Sportradar AI Toolkit request timed out" : "Sportradar AI Toolkit could not be reached"
      );
    }

    let payload;
    try {
      const text = await response.text();
      if (text.length > 2_000_000) {
        throw toolkitError("SPORTRADAR_AI_TOOLKIT_RESPONSE_TOO_LARGE", 502, "AI Toolkit response exceeded the safety limit");
      }
      payload = JSON.parse(text);
    } catch (cause) {
      if (cause?.code) throw cause;
      throw toolkitError("SPORTRADAR_AI_TOOLKIT_RESPONSE_INVALID", 502, "Sportradar AI Toolkit returned invalid JSON");
    }

    if (!response.ok) {
      if (response.status === 403) {
        throw toolkitError(
          "SPORTRADAR_AI_TOOLKIT_NOT_ENTITLED",
          403,
          "AI Toolkit key is not entitled to the requested Soccer data; do not retry this request"
        );
      }
      if (response.status === 429) {
        const error = toolkitError(
          "SPORTRADAR_AI_TOOLKIT_RATE_LIMITED",
          429,
          "Sportradar AI Toolkit rate limit reached; slow down before retrying"
        );
        error.retryAfter = response.headers?.get?.("retry-after") || null;
        throw error;
      }
      if (response.status === 503) {
        throw toolkitError(
          "SPORTRADAR_AI_TOOLKIT_UNAVAILABLE",
          503,
          "Sportradar AI Toolkit data feed is temporarily unavailable"
        );
      }
      throw toolkitError(
        "SPORTRADAR_AI_TOOLKIT_HTTP_ERROR",
        502,
        "Sportradar AI Toolkit returned HTTP " + response.status
      );
    }
    return payload;
  }

  return Object.freeze({
    async searchSoccerSchedule({ league = "Premier League", startDate, endDate, timezone = "Asia/Pontianak", limit = 20 } = {}) {
      assertDate(startDate, "startDate");
      assertDate(endDate, "endDate");
      if (startDate > endDate) {
        throw toolkitError("SPORTRADAR_AI_TOOLKIT_DATE_RANGE_INVALID", 400, "startDate must not be after endDate");
      }
      const spanDays = Math.floor((Date.parse(endDate + "T00:00:00Z") - Date.parse(startDate + "T00:00:00Z")) / 86_400_000);
      if (spanDays > 30) {
        throw toolkitError("SPORTRADAR_AI_TOOLKIT_DATE_RANGE_TOO_WIDE", 400, "AI Toolkit schedule audit is limited to 30 days per request");
      }
      const leagueName = String(league || "").trim();
      if (!leagueName || leagueName.length > 100) {
        throw toolkitError("SPORTRADAR_AI_TOOLKIT_LEAGUE_INVALID", 400, "A valid soccer league name is required");
      }
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
        throw toolkitError("SPORTRADAR_AI_TOOLKIT_LIMIT_INVALID", 400, "Schedule limit must be between 1 and 50");
      }
      const result = await get("schedule", {
        sport: "soccer", league: leagueName, startDate, endDate, timezone, limit
      });
      if (!Array.isArray(result?.results)) {
        throw toolkitError("SPORTRADAR_AI_TOOLKIT_SCHEDULE_SHAPE_INVALID", 502, "AI Toolkit schedule response did not contain a results array");
      }
      return result;
    },

    async getSoccerGameSummary({ gameId, timezone = "Asia/Pontianak" } = {}) {
      const id = String(gameId || "").trim();
      if (!GAME_ID_RE.test(id)) {
        throw toolkitError("SPORTRADAR_AI_TOOLKIT_GAME_ID_INVALID", 400, "gameId must be an ID returned by AI Toolkit /schedule");
      }
      const result = await get("game", { gameId: id, timezone });
      if (!result?.game || !Array.isArray(result?.teams)) {
        throw toolkitError("SPORTRADAR_AI_TOOLKIT_GAME_SHAPE_INVALID", 502, "AI Toolkit game response is missing game or teams data");
      }
      if (result.game.sport && String(result.game.sport).toLowerCase() !== "soccer") {
        throw toolkitError("SPORTRADAR_AI_TOOLKIT_GAME_NOT_SOCCER", 502, "AI Toolkit returned a game that is not soccer");
      }
      return result;
    }
  });
}

export const __aiToolkitClient = { BASE_URL, DEFAULT_TIMEOUT_MS, GAME_ID_RE, DATE_RE };
