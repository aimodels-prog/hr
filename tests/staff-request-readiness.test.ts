import assert from "node:assert/strict";
import test from "node:test";
import {
  hasRequiredPersonalDetails,
  statusWhenReadyForStaffRequests,
} from "../src/lib/data/staff-request-readiness.ts";

const profile = {
  dateOfBirth: "1990-01-01",
  gender: "Male",
  nationality: "Omani",
  maritalStatus: "Single",
  phone: "12345678",
  address: "Muscat",
  emergencyContacts: [{ name: "Emergency Contact", relationship: "Sibling", phone: "87654321" }],
};
const employee = {
  status: "Onboarding" as const,
  employmentConfirmationStatus: "Confirmed",
  startDate: "2026-11-18",
  probationEndDate: "2027-02-18",
};

test("completed personal and HR details allow staff requests before document or bank setup", () => {
  assert.equal(hasRequiredPersonalDetails(profile), true);
  assert.equal(statusWhenReadyForStaffRequests(employee, true, "2026-12-02"), "Probation");
  assert.equal(statusWhenReadyForStaffRequests(employee, true, "2027-02-18"), "Active");
});

test("partial information, future joining and inactive accounts do not activate", () => {
  assert.equal(hasRequiredPersonalDetails({ ...profile, address: " " }), false);
  assert.equal(hasRequiredPersonalDetails({ ...profile, emergencyContacts: [] }), false);
  assert.equal(statusWhenReadyForStaffRequests(employee, false, "2026-12-02"), undefined);
  assert.equal(statusWhenReadyForStaffRequests(employee, true, "2026-11-17"), undefined);
  assert.equal(
    statusWhenReadyForStaffRequests({ ...employee, status: "Inactive" }, true, "2026-12-02"),
    undefined,
  );
  assert.equal(
    statusWhenReadyForStaffRequests(
      { ...employee, employmentConfirmationStatus: "Pending HR Review" },
      true,
      "2026-12-02",
    ),
    undefined,
  );
});
