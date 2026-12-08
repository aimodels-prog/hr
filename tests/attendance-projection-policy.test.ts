import assert from "node:assert/strict";
import test from "node:test";
import {
  hasOfficialAttendanceTimes,
  protectsAttendanceFromAutomation,
} from "../src/lib/data/attendance-projection-policy.ts";

test("manual edits and approved corrections preserve the entire official daily record", () => {
  for (const record of [
    { source: "Manual Entry", status: "Corrected" },
    { source: "Manual Entry", status: "Absent" },
    { source: "Hardware Terminal", status: "Corrected" },
    { source: "Site Visit Auto", status: "Corrected" },
  ]) {
    assert.equal(hasOfficialAttendanceTimes(record), true);
    assert.equal(protectsAttendanceFromAutomation(record), true);
  }
});

test("unchanged hardware and web records still support normal automation", () => {
  assert.equal(protectsAttendanceFromAutomation(undefined), false);
  assert.equal(protectsAttendanceFromAutomation({ source: "Web", status: "Present" }), false);
  assert.equal(
    protectsAttendanceFromAutomation({ source: "Hardware Terminal", status: "Late" }),
    false,
  );
  const pending = { source: "Hardware Terminal", status: "Correction Pending" };
  assert.equal(protectsAttendanceFromAutomation(pending), true);
  assert.equal(hasOfficialAttendanceTimes(pending), false);
});
