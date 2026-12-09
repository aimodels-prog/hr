import assert from "node:assert/strict";
import test from "node:test";
import { attendanceLeaveOnDate } from "../src/lib/data/attendance-leave.ts";

const date = "2026-12-08";
const row = {
  id: "annual",
  employeeId: "a",
  startDate: "2026-12-07",
  endDate: "2026-12-09",
  isHalfDay: true,
  status: "Taken",
  policySnapshot: { name: "Annual Leave", type: "Annual", isPaid: true },
};

test("the roster receives only effective leave and remote work covering its selected date", () => {
  assert.deepEqual(
    attendanceLeaveOnDate(
      [
        row,
        {
          ...row,
          id: "special",
          status: "Cancellation Pending",
          policySnapshot: {
            name: "Special Leave",
            specialRequest: { unpaidByDate: [{ date, days: 0.25 }] },
          },
        },
        {
          ...row,
          id: "remote",
          employeeId: "b",
          status: "Approved",
          policySnapshot: { type: "Remote" },
        },
        { ...row, employeeId: "c", status: "Pending HR" },
        { ...row, employeeId: "d", policySnapshot: { workingDates: [row.startDate] } },
        { ...row, employeeId: "e", policySnapshot: { type: "Resignation" } },
        { ...row, employeeId: "f", endDate: row.startDate },
        {
          ...row,
          id: "unpaid",
          employeeId: "g",
          isHalfDay: false,
          policySnapshot: { name: "Unpaid Leave", isPaid: false },
        },
      ],
      date,
    ),
    [
      {
        employeeId: "a",
        leaveFraction: 1,
        paidLeaveFraction: 0.75,
        remote: false,
        requests: [
          { id: "annual", label: "Annual Leave" },
          { id: "special", label: "Special Leave" },
        ],
      },
      { employeeId: "b", leaveFraction: 0, paidLeaveFraction: 0, remote: true, requests: [] },
      {
        employeeId: "g",
        leaveFraction: 1,
        paidLeaveFraction: 0,
        remote: false,
        requests: [{ id: "unpaid", label: "Unpaid Leave" }],
      },
    ],
  );
});
