import assert from "node:assert/strict";
import test from "node:test";
import { bulkApprovalRule, isCurrentBulkSelection } from "../src/lib/data/bulk-approval.ts";
import type { AppTask } from "../src/lib/data/task-service.ts";

const correction: AppTask = {
  id: "attendance-hr-request-1",
  sourceId: "request-1",
  sourceType: "attendance-correction",
  sourceVersion: 4,
  subjectEmployeeId: "employee",
  module: "Attendance",
  state: "Open",
  title: "Review attendance correction",
  description: "",
  priority: "Normal",
  actionLabel: "Review",
  actionUrl: "/staff/attendance/corrections",
};

test("bulk decisions only expose routine, assigned stages for HR and the line manager", () => {
  assert.equal(bulkApprovalRule(correction, "HR", "reviewer")?.stage, "Pending HR");
  assert.equal(bulkApprovalRule(correction, "Line Manager", "reviewer"), null);
  assert.equal(bulkApprovalRule(correction, "Super Admin", "reviewer"), null);
  assert.equal(
    bulkApprovalRule(
      { ...correction, id: "attendance-manager-request-1" },
      "Line Manager",
      "reviewer",
    )?.stage,
    "Pending Manager",
  );
  assert.equal(bulkApprovalRule(correction, "HR", "employee"), null);
  assert.equal(bulkApprovalRule(correction, "HR", undefined), null);
  const leave = { ...correction, sourceType: "leave-request", id: "leave-hr-request-1" };
  assert.equal(bulkApprovalRule(leave, "HR", "reviewer")?.stage, "Pending HR");
  assert.equal(bulkApprovalRule(leave, "Line Manager", "reviewer"), null);
  for (const task of [
    { ...correction, state: "Blocked" as const },
    { ...correction, sourceVersion: undefined },
    { ...correction, id: "independent-hr-review-Attendance-request-1" },
    { ...correction, sourceType: "employee-document" },
    { ...leave, id: "leave-country-manager-request-1" },
    { ...correction, sourceType: "travel-request", id: "travel-hr-request-1" },
  ])
    assert.equal(bulkApprovalRule(task, "HR", "reviewer"), null);
});

test("the exact reviewed task and version are required", () => {
  const option = {
    taskId: correction.id,
    version: 4,
    date: "2026-12-01",
    summary: "Clock in at 08:00",
  };
  assert.equal(isCurrentBulkSelection(option, { taskId: option.taskId, version: 4 }), true);
  assert.equal(isCurrentBulkSelection(option, { taskId: option.taskId, version: 3 }), false);
  assert.equal(isCurrentBulkSelection(option, { taskId: "another-task", version: 4 }), false);
  assert.equal(isCurrentBulkSelection(undefined, option), false);
});
