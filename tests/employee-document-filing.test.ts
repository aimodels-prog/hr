import assert from "node:assert/strict";
import test from "node:test";
import {
  employeeDocumentIsCurrent,
  employeeDocumentUploadStatus,
} from "../src/lib/data/employee-document-filing.ts";
import { requestDecisionOutcome, requestGroup } from "../src/lib/data/request-tracking.ts";

test("only HR uploading their own non-dependant document files it without review", () => {
  const own = { employeeId: "subject", actorEmployeeId: "subject", actorIsHr: true };
  assert.equal(employeeDocumentUploadStatus(own), "On file");
  assert.equal(employeeDocumentUploadStatus({ ...own, actorIsHr: false }), "Pending Verification");
  assert.equal(
    employeeDocumentUploadStatus({ ...own, actorEmployeeId: "other" }),
    "Pending Verification",
  );
  assert.equal(
    employeeDocumentUploadStatus({ ...own, dependantId: "family" }),
    "Pending Verification",
  );
});

test("an HR self-filing counts as present and closed without counting as verification", () => {
  assert.equal(employeeDocumentIsCurrent("On file"), true);
  assert.equal(employeeDocumentIsCurrent("Pending Verification"), false);
  assert.equal(requestGroup("On file"), "Closed");
  assert.equal(requestDecisionOutcome("file-self-upload"), "Filed");
});
