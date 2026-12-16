const arr = value => Array.isArray(value) ? value : [];

function cleanProviderName(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function normalizeSpecifiers(value) {
  if (typeof value === "string") return value.trim();
  if (!value || typeof value !== "object" || Array.isArray(value)) return "";
  return Object.entries(value).sort((a,b) => String(a[0]).localeCompare(String(b[0])))
    .map(([key,item]) => `${key}=${String(item)}`).join("&");
}

function competitionMetadata(item, event) {
  const context = item?.sport_event_context ?? event?.sport_event_context ?? {};
  const competition = context.competition ?? item?.competition ?? event?.competition ?? null;
  const tournament = event?.tournament ?? item?.tournament ?? null;
  const category = context.category ?? item?.category ?? event?.category ?? null;
  const competitionName = cleanProviderName(competition?.name) ?? cleanProviderName(tournament?.name);
  const categoryName = cleanProviderName(category?.name);
  const name = competitionName && categoryName && categoryName.toLocaleLowerCase() !== competitionName.toLocaleLowerCase()
    ? `${categoryName} · ${competitionName}`
    : competitionName ?? categoryName ?? "Kompetisi belum tersedia";
  return {
    competition: name,
    competitionId: competition?.id ?? tournament?.id ?? null
  };
}

export function isRemoved(value) {
  return value === true || (typeof value === "string" && value.trim().toLowerCase() === "true");
}

export function normalizeEventMarkets(payload, fetchedAt = new Date().toISOString()) {
  const event = payload?.sport_event;
  const eventId = event?.id;
  if (typeof eventId !== "string" || !eventId.startsWith("sr:sport_event:")) {
    throw new Error("SPORTRADAR_EVENT_ID_INVALID");
  }
  const providerGeneratedAtRaw = payload?.generated_at;
  const providerGeneratedAtValid = typeof providerGeneratedAtRaw === "string" &&
    Number.isFinite(Date.parse(providerGeneratedAtRaw));
  const providerGeneratedAt = providerGeneratedAtValid
    ? new Date(providerGeneratedAtRaw).toISOString() : null;
  const providerGeneratedAtInvalid = providerGeneratedAtRaw != null && !providerGeneratedAtValid;
  const markets = arr(payload?.markets).flatMap(market => {
    const marketId = market?.id;
    if (typeof marketId !== "string" || !/^sr:market:\d+$/.test(marketId)) return [];
    const normalizeOutcome = outcome => {
      const price = outcome?.odds_decimal == null ? null : Number(outcome.odds_decimal);
      const line = outcome.handicap ?? outcome.total ?? outcome.spread ?? outcome.line ?? null;
      const outcomeType = outcome.type ?? null;
      const outcomeName = outcome.name ?? null;
      const outcomeId = outcome.id ?? null;
      const selectionKey = [outcomeId || outcomeType || outcomeName || "unknown", line ?? ""].join("|");
      return {
        id: outcomeId,
        type: outcomeType,
        name: outcomeName,
        selectionKey,
        oddsDecimal: Number.isFinite(price) ? price : null,
        oddsAmerican: outcome.odds_american ?? null,
        oddsFraction: outcome.odds_fraction ?? null,
        openingOddsDecimal: outcome.open_odds_decimal != null && Number.isFinite(Number(outcome.open_odds_decimal)) ? Number(outcome.open_odds_decimal) : null,
        openingOddsAmerican: outcome.open_odds_american ?? null,
        openingOddsFraction: outcome.open_odds_fraction ?? null,
        line,
        openingLine: outcome.open_handicap ?? outcome.open_total ?? outcome.open_spread ?? null,
        fieldId: outcome.field_id ?? null,
        externalOutcomeId: outcome.external_outcome_id ?? null,
        playerId: outcome.player_id ?? null,
        playerName: outcome.player_name ?? null,
        removed: isRemoved(outcome.removed)
      };
    };
    const books = [];
    const removedBooks = [];
    for (const book of arr(market?.books)) {
      if (!book?.id) continue;
      const normalizedOutcomes = arr(book.outcomes).map(normalizeOutcome);
      const normalizedBook = {
        id: book.id, name: book.name ?? null,
        externalMarketId: book.external_market_id ?? null,
        externalSportEventId: book.external_sport_event_id ?? null,
        outcomes: normalizedOutcomes
      };
      if (isRemoved(book.removed)) {
        removedBooks.push({ ...normalizedBook, removed: true });
        continue;
      }
      const activeOutcomes = [];
      const seenSelectionKeys = new Set();
      for (const outcome of normalizedOutcomes) {
        if (isRemoved(outcome.removed) ||
            !Number.isFinite(outcome.oddsDecimal) || outcome.oddsDecimal <= 1) continue;
        const selectionKey = typeof outcome.selectionKey === "string" && outcome.selectionKey
          ? outcome.selectionKey
          : [outcome.type ?? outcome.name ?? outcome.id ?? "unknown", outcome.line ?? ""].join("|");
        if (seenSelectionKeys.has(selectionKey)) continue;
        seenSelectionKeys.add(selectionKey);
        activeOutcomes.push(outcome);
      }
      const removedOutcomes = normalizedOutcomes.filter(outcome => isRemoved(outcome.removed));
      if (activeOutcomes.length || removedOutcomes.length) {
        books.push({ ...normalizedBook, removed: false, outcomes: activeOutcomes, removedOutcomes });
      }
    }
    const name = market.name ?? marketId;
    const specifierKey = normalizeSpecifiers(market.specifiers);
    const marketKey = `${marketId}|${name}${specifierKey ? `|${specifierKey}` : ""}`;
    return [{
      id: marketId, key: marketKey, name,
      specifiers: market.specifiers ?? null,
      removed: isRemoved(market.removed),
      live: typeof market.is_live === "boolean" ? market.is_live : null, books, removedBooks
    }];
  });
  return {
    schemaVersion: 1,
    provider: "sportradar-odds-comparison-prematch-v2",
    fetchedAt,
    providerGeneratedAt,
    providerGeneratedAtInvalid,
    event: {
      id: eventId,
      scheduled: event.start_time ?? null,
      status: event.status ?? "unknown",
      startTimeConfirmed: event.start_time_confirmed === true,
      replacedBy: typeof event.replaced_by === "string" ? event.replaced_by : null,
      resumeTime: typeof event.resume_time === "string" ? event.resume_time : null,
      home: event.competitors?.find(c => c.qualifier === "home")?.name ?? null,
      away: event.competitors?.find(c => c.qualifier === "away")?.name ?? null
    },
    markets
  };
}

export function normalizeDailySportEventMarkets(payload, sportId, fetchedAt = new Date().toISOString()) {
  const rows = arr(payload?.sport_schedule_sport_event_markets ?? payload?.sport_events ?? payload?.events ?? payload?.schedules);
  return rows.flatMap(item => {
    const event = item?.sport_event ?? item;
    const marketsPayload = item?.sport_event_markets ?? item;
    const markets = marketsPayload?.markets ?? item?.markets ?? [];
    if (!Array.isArray(markets)) throw new Error("SPORTRADAR_MARKETS_SHAPE_INVALID");
    const normalized = normalizeEventMarkets({ generated_at: payload?.generated_at, sport_event: event, markets }, fetchedAt);
    return [{
      ...normalized.event,
      providerGeneratedAt: normalized.providerGeneratedAt,
      providerGeneratedAtInvalid: normalized.providerGeneratedAtInvalid,
      sportId,
      ...competitionMetadata(item, event),
      markets: normalized.markets
    }];
  });
}
