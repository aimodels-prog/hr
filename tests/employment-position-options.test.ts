import assert from "node:assert/strict";
import test from "node:test";
import {
  employmentPositionIssue,
  getEmploymentPositionOptions,
} from "../src/lib/data/employment-position-options.ts";

const design = { id: "legacy-design", databaseId: "db-design", name: "Design", isActive: true };
const structural = { id: "structural", name: "Structural Department", isActive: true };
const engineer = {
  id: "engineer",
  name: "Structural Engineer",
  departmentId: design.databaseId,
  isActive: true,
};
const shared = { id: "shared", name: "Coordinator", isActive: true };

test("employment forms show only active positions assigned to the selected department or shared", () => {
  const positions = [
    engineer,
    shared,
    { ...engineer, id: "inactive", isActive: false },
    { ...shared, id: "archived", archivedAt: "2026-11-01" },
    { ...shared, id: "placeholder", code: "SELF-SETUP" },
  ];
  assert.deepEqual(getEmploymentPositionOptions(positions, undefined), []);
  assert.deepEqual(getEmploymentPositionOptions(positions, design), [engineer, shared]);
  assert.deepEqual(getEmploymentPositionOptions(positions, structural), [shared]);
  assert.deepEqual(getEmploymentPositionOptions([engineer], structural), []);
});

test("existing mismatches name both departments before confirmation", () => {
  assert.equal(
    employmentPositionIssue(structural, engineer, [design, structural]),
    "Structural Engineer is listed under Design, not Structural Department. Change the department or choose another position.",
  );
  assert.equal(employmentPositionIssue(design, engineer, [design, structural]), undefined);
  assert.equal(employmentPositionIssue(structural, shared, [design, structural]), undefined);
});
