import assert from "node:assert/strict";
import test from "node:test";
import { specialLeaveSupervisorRouting } from "../src/lib/data/special-leave-routing.ts";

test("different people keep the supervisor, country manager, and HR stages", () => {
  assert.deepEqual(
    specialLeaveSupervisorRouting({
      supervisorId: "manager",
      countryManagerId: "country",
      hrReviewerIds: ["hr"],
    }),
    { skipSupervisor: false },
  );
});
test("a supervisor who is also the only HR reviewer waits for the HR step", () => {
  assert.deepEqual(
    specialLeaveSupervisorRouting({
      supervisorId: "hr",
      countryManagerId: "country",
      hrReviewerIds: ["hr", "hr"],
    }),
    { skipSupervisor: true },
  );
});
test("a supervisor who is also country manager reviews only once at the country manager step", () => {
  assert.deepEqual(
    specialLeaveSupervisorRouting({
      supervisorId: "country",
      countryManagerId: "country",
      hrReviewerIds: ["hr"],
    }),
    { skipSupervisor: true },
  );
});
test("an additional HR reviewer preserves the normal path without making the supervisor review twice", () => {
  assert.deepEqual(
    specialLeaveSupervisorRouting({
      supervisorId: "hr",
      countryManagerId: "country",
      hrReviewerIds: ["hr", "different-hr"],
    }),
    { skipSupervisor: false, excludedHrReviewerEmployeeId: "hr" },
  );
});
