export function selectDueSoccerFixtureDate({
  candidates, lastPolls, cursors, currentDate, now, currentPollMs, futurePollMs, forceDate = null
}) {
  if (!Array.isArray(candidates) || !lastPolls || typeof lastPolls !== "object" ||
      !cursors || typeof cursors !== "object" ||
      typeof currentDate !== "string" || !Number.isFinite(now) ||
      !Number.isFinite(currentPollMs) || currentPollMs < 1 ||
      !Number.isFinite(futurePollMs) || futurePollMs < 1) {
    throw new TypeError("SOCCER_V4_FIXTURE_SCHEDULER_INPUT_INVALID");
  }
  if(forceDate!==null){
    if(typeof forceDate!=="string"||!candidates.includes(forceDate)){
      throw new TypeError("SOCCER_V4_FIXTURE_FORCE_DATE_INVALID");
    }
    const partialDate=candidates.filter(date=>Number(cursors[date]||0)>0)
      .sort((a,b)=>Number(lastPolls[a]||0)-Number(lastPolls[b]||0)||a.localeCompare(b))[0];
    return partialDate??forceDate;
  }
  return candidates.filter(date => {
    const cursor = Number(cursors[date] || 0);
    const lastPoll = Number(lastPolls[date] || 0);
    const interval = date === currentDate ? currentPollMs : futurePollMs;
    return cursor > 0 || !lastPoll || now - lastPoll >= interval;
  }).sort((a, b) => {
    const aCursor = Number(cursors[a] || 0) > 0;
    const bCursor = Number(cursors[b] || 0) > 0;
    if (aCursor !== bCursor) return aCursor ? -1 : 1;
    return Number(lastPolls[a] || 0) - Number(lastPolls[b] || 0) || a.localeCompare(b);
  })[0] ?? null;
}

export function listPartialSoccerFixtureDates(candidates, cursors) {
  if (!Array.isArray(candidates) || !cursors || typeof cursors !== "object") {
    throw new TypeError("SOCCER_V4_FIXTURE_CURSOR_INPUT_INVALID");
  }
  return candidates.filter(date => Number(cursors[date] || 0) > 0);
}
