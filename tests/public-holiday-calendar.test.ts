import assert from "node:assert/strict";
import test from "node:test";
import { nextPublicHoliday, publicHolidayOn } from "../src/lib/data/public-holiday-calendar.ts";

const holidays = [
  { id: "custom", date: "2026-11-25", name: "Site holiday", location: "Head Office" },
  { id: "general", date: "2026-11-25", name: "National Day", location: null },
  { id: "other", date: "2026-11-24", name: "Site holiday", location: "Salalah" },
];

test("an office holiday takes precedence locally, not in another office", () => {
  assert.equal(publicHolidayOn(holidays, "2026-11-25", " head office ")?.id, "custom");
  assert.equal(publicHolidayOn(holidays, "2026-11-25", "Ibri")?.id, "general");
  assert.equal(publicHolidayOn(holidays, "2026-11-24"), undefined);
});

test("the upcoming holiday must apply to the staff member's office", () => {
  assert.equal(nextPublicHoliday(holidays, "2026-11-24", "Head Office")?.id, "custom");
  assert.equal(nextPublicHoliday(holidays, "2026-11-24", "Salalah")?.id, "other");
  assert.equal(nextPublicHoliday(holidays, "2026-11-26", "Salalah"), undefined);
});
