import assert from "node:assert/strict";
import test from "node:test";
import { isScheduledCreditDay, timesheetAbsences } from "../src/lib/data/approved-leave.ts";
import { attendanceDayCredit } from "../src/lib/data/attendance-day-credit.ts";

test("an approved month accrues paid leave at nine hours only on elapsed workdays", () => {
  const dates = Array.from(
    { length: 31 },
    (_, index) => `2026-12-${String(index + 1).padStart(2, "0")}`,
  );
  const workingDays = [0, 1, 2, 3, 4];
  const through = "2026-12-09";
  const leave = {
    startDate: dates[0]!,
    endDate: dates[30]!,
    isHalfDay: false,
    status: "Approved",
    policySnapshot: { name: "Special Leave", type: "Annual", isPaid: true },
  };
  const holidays = new Set(["2026-12-03"]);
  const absences = timesheetAbsences({
    dates,
    workingDays,
    through,
    dailyHours: 8,
    holidays,
    leave: [leave],
  });
  const paid = absences.entries.find((entry) => entry.isLeave && !entry.isUnpaidLeave)!;
  assert.equal(absences.expectedWorkHours, 0, "future leave still informs the planned schedule");
  assert.equal(paid.total, 54);
  for (const date of dates) {
    const eligible = isScheduledCreditDay(date, through, workingDays, holidays.has(date));
    assert.equal(paid.hours[date] ?? 0, eligible ? 9 : 0, date);
    const attendance = attendanceDayCredit({
      actualWorkHours: 0,
      standardDailyHours: 8,
      paidLeaveFraction: eligible ? 1 : 0,
    });
    assert.equal(attendance.creditedHours, eligible ? 9 : 0, date);
  }
});
