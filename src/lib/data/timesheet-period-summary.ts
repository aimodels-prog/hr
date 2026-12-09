import type {
  TimesheetAttendanceReconciliation,
  TimesheetEntry,
  TimesheetPeriodSummary,
} from "./timesheet-types.ts";

/** Shared by live reconciliation and the frozen historical view. Leave is credit, not work. */
export function summarizeTimesheetPeriod(
  reconciliation: Pick<TimesheetAttendanceReconciliation, "days">,
  entries: readonly Pick<
    TimesheetEntry,
    "hours" | "total" | "isLeave" | "isUnpaidLeave" | "isHoliday"
  >[],
  dailyTarget: number,
  workedHours: number,
  requiredWorkHours: number,
): TimesheetPeriodSummary {
  const round = (hours: number) => Number(hours.toFixed(2));
  const sum = (selected: typeof entries) =>
    round(selected.reduce((total, entry) => total + entry.total, 0));
  const paidLeaveHours = sum(entries.filter((entry) => entry.isLeave && !entry.isUnpaidLeave));
  const unpaidLeave = entries.filter((entry) => entry.isLeave && entry.isUnpaidLeave);
  const unpaidLeaveHours = sum(unpaidLeave);
  const holidayHours = sum(entries.filter((entry) => entry.isHoliday));
  const unpaidByDate = new Map<string, number>();
  for (const entry of unpaidLeave) {
    for (const [date, hours] of Object.entries(entry.hours)) {
      unpaidByDate.set(date, (unpaidByDate.get(date) ?? 0) + hours);
    }
  }
  const creditedHours = reconciliation.days.length
    ? round(
        reconciliation.days.reduce((total, day) => {
          const work = day.timesheetWorkHours;
          const paidAbsence =
            Math.max(0, day.leaveHours - (unpaidByDate.get(day.date) ?? 0)) + day.holidayHours;
          return (
            total +
            work +
            Math.min(paidAbsence, Math.max(0, Math.max(dailyTarget, paidAbsence) - work))
          );
        }, 0),
      )
    : round(workedHours + paidLeaveHours + holidayHours);
  return {
    workedHours,
    paidLeaveHours,
    unpaidLeaveHours,
    holidayHours,
    creditedHours,
    requiredWorkHours,
  };
}
