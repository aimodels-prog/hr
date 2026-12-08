import assert from "node:assert/strict";
import test from "node:test";
import {
  leaveCalendarEvent,
  leaveCalendarEventsByDate,
  LEAVE_CALENDAR_LABELS,
  type CalendarLeaveRequest,
} from "../src/lib/data/leave-calendar-labels.ts";

const annual: CalendarLeaveRequest = {
  startDate: "2026-11-19",
  endDate: "2026-11-23",
  status: "Approved",
  isHalfDay: false,
  policySnapshot: {
    name: "Annual Leave — imported history",
    type: "Annual",
    workingDates: ["2026-11-19", "2026-11-22", "2026-11-23"],
  },
};

test("calendar labels preserve the recorded type and separate remote work from leave", () => {
  assert.deepEqual(leaveCalendarEvent(annual), {
    label: "Annual Leave",
    category: "Annual",
    kind: "Leave",
    halfDay: false,
  });
  for (const type of ["Remote", "Sick", "Maternity", "Unpaid", "Emergency"] as const) {
    const label = `${type} leave`;
    assert.deepEqual(
      leaveCalendarEvent({ ...annual, isHalfDay: true, policySnapshot: { name: label, type } }),
      {
        label: type === "Remote" ? "Remote Work" : label,
        category: type,
        kind: type === "Remote" ? "Remote Work" : "Leave",
        halfDay: true,
      },
    );
  }
  assert.equal(
    leaveCalendarEvent({ ...annual, policySnapshot: { name: "Special leave", type: "Other" } })
      ?.category,
    "Special",
  );
  assert.equal(
    leaveCalendarEvent({ ...annual, policySnapshot: { name: "Study day", type: "Other" } })?.label,
    "Study day",
  );
  assert.equal(
    leaveCalendarEvent({
      ...annual,
      isHalfDay: true,
      policySnapshot: { name: "Half-day Leave", type: "Other" },
    })?.category,
    "HalfDay",
  );
  assert.equal(
    leaveCalendarEvent({ ...annual, policySnapshot: { name: "Annual Leave" } })?.category,
    "Annual",
  );
  assert.equal(
    leaveCalendarEvent({ ...annual, policySnapshot: { name: "Last day", type: "Resignation" } }),
    undefined,
  );

  const codes = Object.values(LEAVE_CALENDAR_LABELS).map(({ short }) => short);
  assert.equal(codes.length, new Set(codes).size, "each legend label must have a distinct code");
});

test("calendar uses confirmed dates, keeps overlapping records and ignores pending new requests", () => {
  const events = leaveCalendarEventsByDate(
    [
      annual,
      { ...annual, status: "Amendment Pending HR" },
      { ...annual, status: "Cancellation Approved", policySnapshot: { type: "Sick" } },
      { ...annual, status: "Pending HR", policySnapshot: { type: "Sick" } },
      {
        ...annual,
        status: "Taken",
        startDate: "2026-11-22",
        endDate: "2026-11-22",
        isHalfDay: true,
        policySnapshot: { type: "Remote" },
      },
    ],
    [
      "2026-11-18",
      "2026-11-19",
      "2026-11-20",
      "2026-11-21",
      "2026-11-22",
      "2026-11-23",
      "2026-11-24",
    ],
  );
  assert.deepEqual([...events.keys()], ["2026-11-19", "2026-11-22", "2026-11-23"]);
  assert.deepEqual(
    events.get("2026-11-22")?.map((event) => event.category),
    ["Annual", "Remote"],
  );
  assert.equal(events.get("2026-11-22")?.[1]?.halfDay, true);
});
