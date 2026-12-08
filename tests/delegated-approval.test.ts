import assert from "node:assert/strict";
import test from "node:test";
import {
  canUseSelfAttendanceException,
  verifyDelegatedApproval,
} from "../src/lib/data/delegated-approval.ts";

const input = {
  role: "Super Admin",
  override: { recordVersion: 4 },
  comment: "Recorded on behalf of the assigned reviewer.",
  recordVersion: 4,
  pending: true,
  self: false,
};

test("delegation requires the explicit, current, commented decision", () => {
  assert.equal(verifyDelegatedApproval(input), true);
  assert.equal(verifyDelegatedApproval({ ...input, override: undefined }), false);
  assert.throws(() => verifyDelegatedApproval({ ...input, comment: "   " }), /comment/i);
  assert.throws(() => verifyDelegatedApproval({ ...input, recordVersion: 5 }), /changed/i);
  assert.throws(() => verifyDelegatedApproval({ ...input, pending: false }), /changed/i);
});

test("delegation cannot bypass active role or self-approval", () => {
  assert.throws(() => verifyDelegatedApproval({ ...input, role: "HR" }), /Super Admin/);
  assert.throws(() => verifyDelegatedApproval({ ...input, self: true }), /own request/);
});

test("own attendance exception is opt-in, limited to its account and the HR step", () => {
  const allowed = {
    activeRole: "Super Admin",
    roles: ["HR", "Super Admin"],
    actorEmployeeId: "allowed",
    allowedEmployeeId: "allowed",
    requestEmployeeId: "allowed",
    hrStage: true,
  };
  assert.equal(canUseSelfAttendanceException(allowed), true);
  for (const variant of [
    { allowedEmployeeId: null },
    { allowedEmployeeId: "someone-else" },
    { activeRole: "HR" },
    { roles: ["HR"] },
    { roles: ["Super Admin"] },
    { actorEmployeeId: undefined },
    { requestEmployeeId: "someone-else" },
    { hrStage: false },
  ])
    assert.equal(canUseSelfAttendanceException({ ...allowed, ...variant }), false);
});

test("an eligible own-request decision still needs delegation, comment, and current version", () => {
  const request = { ...input, self: true, selfAttendanceException: true };
  assert.equal(verifyDelegatedApproval(request), true);
  assert.equal(verifyDelegatedApproval({ ...request, override: undefined }), false);
  assert.throws(() => verifyDelegatedApproval({ ...request, role: "HR" }), /Super Admin/);
  assert.throws(() => verifyDelegatedApproval({ ...request, comment: "" }), /comment/i);
  assert.throws(() => verifyDelegatedApproval({ ...request, recordVersion: 9 }), /changed/i);
});
