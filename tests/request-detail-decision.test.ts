import assert from "node:assert/strict";
import test from "node:test";
import { matchingRequestApprovalTask } from "../src/lib/data/request-detail-decision.ts";
import type { AppTask } from "../src/lib/data/task-service.ts";
import { toTrackedRequest } from "../src/lib/data/request-tracking.ts";

const task: AppTask = {
  id: "leave-manager-request",
  module: "Leave",
  title: "Review leave",
  description: "",
  priority: "Normal",
  state: "Open",
  actionLabel: "Review",
  actionUrl: "/staff/leave-approvals",
  sourceType: "leave-request",
  sourceId: "request",
  sourceVersion: 4,
  subjectEmployeeId: "requester",
};

test("the detail action requires the viewer's current decision task for the exact request", () => {
  assert.equal(matchingRequestApprovalTask([task], "Leave", "request", "supervisor"), task);
  assert.equal(
    matchingRequestApprovalTask([task], "Leave", "another-request", "supervisor"),
    undefined,
  );
  assert.equal(matchingRequestApprovalTask([task], "Visits", "request", "supervisor"), undefined);
  assert.equal(matchingRequestApprovalTask([task], "Leave", "request", "requester"), undefined);
  assert.equal(
    matchingRequestApprovalTask(
      [{ ...task, sourceVersion: undefined }],
      "Leave",
      "request",
      "supervisor",
    ),
    undefined,
  );
  assert.equal(
    matchingRequestApprovalTask(
      [{ ...task, id: "leave-reminder" }],
      "Leave",
      "request",
      "supervisor",
    ),
    undefined,
  );
});

test("an independent reviewer who is also the supervisor is labelled independent reviewer", () => {
  const request = toTrackedRequest({
    id: "request",
    module: "Leave",
    title: "Annual Leave",
    employee_id: "requester",
    employee_name: "Employee",
    manager_name: "Riccardo",
    status: "Pending HR",
    created_at: "2026-12-07T10:00:00Z",
    updated_at: "2026-12-07T10:00:00Z",
    action_url: "/staff/leave-admin",
    metadata: { independentReviewerName: "Riccardo", chain: [{ role: "HR", status: "Pending" }] },
  });
  assert.equal(request.waitingFor, "Riccardo");
  assert.equal(request.waitingForRole, "Independent reviewer");
});

test("travel stage, reimbursement and each arrangement use exact task identities", () => {
  const travel = { ...task, id: "travel-manager-request", sourceType: "travel-request" };
  assert.equal(matchingRequestApprovalTask([travel], "Travel", "request", "supervisor"), travel);
  const closure = { ...travel, id: "travel-close-request" };
  const booking1 = { ...travel, id: "travel-booking-accounts-1" };
  const booking2 = { ...travel, id: "travel-booking-accounts-2" };
  assert.equal(matchingRequestApprovalTask([closure], "Travel", "request", "finance"), closure);
  assert.equal(
    matchingRequestApprovalTask([booking1, booking2], "Travel", "request", "finance", booking2.id),
    booking2,
  );
  assert.equal(
    matchingRequestApprovalTask([booking1], "Travel", "request", "finance", booking2.id),
    undefined,
  );
});

test("document approval belongs to the HR verification task, not a past independent assignment", () => {
  const doc = { ...task, id: "document-verify-request", sourceType: "employee-document" };
  assert.equal(matchingRequestApprovalTask([doc], "Documents", "request", "hr"), doc);
  assert.equal(matchingRequestApprovalTask([doc], "Documents", "request", "requester"), undefined);
  assert.equal(
    matchingRequestApprovalTask(
      [{ ...doc, id: "independent-hr-review-Document-request" }],
      "Documents",
      "request",
      "reviewer",
    ),
    undefined,
  );
});

test("subjectless approvals do not require the approver to have a linked employee profile", () => {
  const payroll = {
    ...task,
    id: "payroll-request",
    title: "Approve payroll period",
    sourceType: "payroll-period",
    subjectEmployeeId: undefined,
  };
  assert.equal(matchingRequestApprovalTask([payroll], "Payroll", "request"), payroll);
  assert.equal(
    matchingRequestApprovalTask(
      [{ ...payroll, title: "Prepare payroll inputs" }],
      "Payroll",
      "request",
    ),
    undefined,
  );
});
