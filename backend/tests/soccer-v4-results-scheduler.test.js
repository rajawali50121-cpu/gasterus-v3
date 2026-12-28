import test from "node:test";
import assert from "node:assert/strict";
import {
  buildSoccerResultCandidateGroups,
  selectOldestDueSoccerResultDate
} from "../src/sportsbook-next/results-repository.js";

const now = Date.parse("2026-12-28T12:00:00.000Z");
const interval = 60 * 60 * 1000;
const date = "2026-12-27";
const event = (patch = {}) => ({
  providerEventId: "sr:sport_event:quota-scheduler-test",
  scheduledAt: "2026-12-27T08:00:00.000Z",
  ...patch
});

test("complete date without OPEN ticket or correction watch is not reselected", () => {
  const candidates = buildSoccerResultCandidateGroups([
    event({ hasOpenTicket: false, correctionWatch: false, modelTraining: true })
  ], { now });
  assert.deepEqual(candidates.dates, [date]);
  assert.deepEqual(candidates.recheckDates, []);
  assert.equal(selectOldestDueSoccerResultDate(
    candidates.dates, { [date]: now - interval * 3 }, now, interval, {}, null, null,
    candidates.recheckDates
  ), null);
});

test("complete date with an OPEN ticket remains eligible for polling", () => {
  const candidates = buildSoccerResultCandidateGroups([
    event({ hasOpenTicket: true, correctionWatch: false })
  ], { now });
  assert.deepEqual(candidates.recheckDates, [date]);
  assert.equal(selectOldestDueSoccerResultDate(
    candidates.dates, { [date]: now - interval * 2 }, now, interval, {}, null, null,
    candidates.recheckDates
  ), date);
});

test("complete date inside correction watch remains eligible for polling", () => {
  const candidates = buildSoccerResultCandidateGroups([
    event({ hasOpenTicket: false, correctionWatch: true, resultStatus: "closed", resultVerified: true })
  ], { now });
  assert.deepEqual(candidates.recheckDates, [date]);
  assert.equal(selectOldestDueSoccerResultDate(
    candidates.dates, { [date]: now - interval * 2 }, now, interval, {}, null, null,
    candidates.recheckDates
  ), date);
});

test("incomplete date with a pagination cursor is selected and resumes at that cursor", () => {
  const cursors = { [date]: 200 };
  const selected = selectOldestDueSoccerResultDate(
    [date], {}, now, interval, cursors, null, null, []
  );
  assert.equal(selected, date);
  assert.equal(cursors[selected], 200);
});
