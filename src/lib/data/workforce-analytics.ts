import { isAttendanceTracked, type AttendanceTrackingPolicy } from "./attendance-tracking.ts";
import { approvedLeaveCoversDate } from "./approved-leave.ts";
export interface AnalyticsEmployee {
  id: string;
  startDate: string;
  terminationDate: string | null;
  status: string;
  locationId: string;
  department: string;
}
export interface AnalyticsDay {
  date: string;
  worked: number;
  expected: number;
  attendanceCredit: number;
  attendanceTarget: number;
  recorded: number;
  review: number;
  missing: number;
  leaveDays: number;
}
export interface WorkforceAnalytics {
  workforceHeadcount?: number;
  attendanceTracked?: boolean;
  today: { date: string; headcount: number; recorded: number; onLeave: number };
  dashboardPeople?: {
    current: { id: string; name: string; department: string; office: string }[];
    recorded: { id: string; name: string; department: string; office: string }[];
    onLeave: { id: string; name: string; department: string; office: string }[];
  };
  priorities: {
    leaveYear: number;
    leaveYearStart: string;
    leaveYearEnd: string;
    annualLeave: import("./dashboard-priorities.ts").LeaveChartRow[];
    approvals: { name: string; count: number }[];
    expiries: { name: string; count: number }[];
  };
  scope: "self" | "hr";
  timezone: string;
  startDate: string;
  endDate: string;
  dailyHours: number;
  /** Weekly Attendance dashboard target, separate from contracted and payroll hours. */
  weeklyGoalHours?: number;
  /** Weekly Attendance uses its own standard; do not reuse it for payroll or monthly reports. */
  weeklyAttendanceDays?: AnalyticsDay[];
  weekStartDay?: number;
  workingDays?: number[];
  days: AnalyticsDay[];
  totals: { worked: number; expected: number; review: number; missing: number; leaveDays: number };
  departments: { name: string; count: number }[];
  recruitment: { name: string; count: number }[];
  offices: { name: string; count: number }[];
  employmentStatuses: { name: string; count: number }[];
  leaveQueue: { name: string; count: number }[];
  visits: { name: string; count: number }[];
}

export function completedDateRange(today: string, count: number): string[] {
  return Array.from({ length: count }, (_, index) => {
    const date = new Date(`${today}T12:00:00Z`);
    date.setUTCDate(date.getUTCDate() - count + index);
    return date.toISOString().slice(0, 10);
  });
}

/** Last N calendar days, including the current local day. */
export function attendanceChartDateRange(today: string, count: number): string[] {
  return [...completedDateRange(today, count - 1), today];
}

export type AttendanceView = "daily" | "weekly" | "monthly";

export function attendancePerformanceRows(
  days: AnalyticsDay[],
  view: AttendanceView,
  today: string,
) {
  const rows = new Map<string, { key: string; label: string; credit: number; target: number }>();
  for (const day of days) {
    if (view !== "daily" && day.date === today) continue;
    const date = new Date(`${day.date}T12:00:00Z`);
    const key =
      view === "monthly"
        ? day.date.slice(0, 7)
        : view === "weekly"
          ? (() => {
              date.setUTCDate(date.getUTCDate() - date.getUTCDay());
              return date.toISOString().slice(0, 10);
            })()
          : day.date;
    const label =
      view === "monthly"
        ? new Date(`${key}-01T12:00:00Z`).toLocaleDateString("en", {
            month: "short",
            year: "numeric",
            timeZone: "UTC",
          })
        : view === "weekly"
          ? `Week ${new Date(`${key}T12:00:00Z`).toLocaleDateString("en", { day: "numeric", month: "short", timeZone: "UTC" })}`
          : day.date === today
            ? "Today"
            : day.date.slice(8, 10) + "/" + day.date.slice(5, 7);
    const row = rows.get(key) ?? { key, label, credit: 0, target: 0 };
    row.credit += day.attendanceCredit;
    row.target += day.attendanceTarget;
    rows.set(key, row);
  }
  return [...rows.values()].map((row) => ({
    ...row,
    credit: Math.round(row.credit * 10) / 10,
    target: Math.round(row.target * 10) / 10,
  }));
}

export function attendancePerformanceSummary(days: AnalyticsDay[], today: string) {
  const completed = days.filter((day) => day.date !== today);
  const target = completed.reduce((sum, day) => sum + day.attendanceTarget, 0);
  const credit = completed.reduce((sum, day) => sum + day.attendanceCredit, 0);
  return {
    credit: Math.round(credit * 10) / 10,
    target: Math.round(target * 10) / 10,
    percentage: target > 0 ? Math.min(100, Math.round((credit / target) * 100)) : null,
  };
}

type AttendanceTodayInput = {
  tracking?: AttendanceTrackingPolicy | null;
  date: string;
  now: Date;
  people: AnalyticsEmployee[];
  records: {
    employeeId: string;
    date: string;
    clockInAt: string | null;
    status: string;
    creditedHours?: number;
  }[];
  leave: { employeeId: string; startDate: string; endDate: string; policySnapshot?: unknown }[];
  pendingVisits: { employeeId: string; date: string }[];
};

/** The dashboard counts and drill-down lists must use exactly the same eligibility rules. */
export function attendanceTodayEmployeeIds(input: AttendanceTodayInput) {
  const recordedPeople = new Set(
    input.records
      .filter(
        (record) =>
          record.date === input.date &&
          (record.creditedHours !== undefined ||
            (!!record.clockInAt && Date.parse(record.clockInAt) <= input.now.getTime())) &&
          !["Absent", "Correction Pending"].includes(record.status) &&
          (record.creditedHours !== undefined ||
            !input.pendingVisits.some(
              (visit) => visit.employeeId === record.employeeId && visit.date === input.date,
            )),
      )
      .map((record) => record.employeeId),
  );
  const current = new Set(
    input.people
      .filter(
        (person) =>
          employedOn(person, input.date) &&
          (input.tracking === undefined ||
            isAttendanceTracked(input.tracking, person.id, input.date) ||
            recordedPeople.has(person.id)),
      )
      .map((person) => person.id),
  );
  const pending = new Set(
    input.pendingVisits
      .filter((visit) => visit.date === input.date)
      .map((visit) => visit.employeeId),
  );
  const recorded = new Set(
    input.records
      .filter(
        (record) =>
          record.date === input.date &&
          current.has(record.employeeId) &&
          recordedPeople.has(record.employeeId) &&
          (record.creditedHours !== undefined || !pending.has(record.employeeId)),
      )
      .map((record) => record.employeeId),
  );
  const onLeave = new Set(
    input.leave
      .filter(
        (request) =>
          input.people.some(
            (person) => person.id === request.employeeId && employedOn(person, input.date),
          ) && approvedLeaveCoversDate(request, input.date),
      )
      .map((request) => request.employeeId),
  );
  return { current, recorded, onLeave };
}

/** Today's snapshot is separate from completed-day trends; a missing punch is not absence. */
export function attendanceToday(input: AttendanceTodayInput) {
  const ids = attendanceTodayEmployeeIds(input);
  return {
    date: input.date,
    headcount: ids.current.size,
    recorded: ids.recorded.size,
    onLeave: ids.onLeave.size,
  };
}

export function employedOn(employee: AnalyticsEmployee, date: string): boolean {
  if (employee.startDate > date || (employee.terminationDate && employee.terminationDate < date))
    return false;
  return (
    ["Active", "Probation", "Notice", "Onboarding"].includes(employee.status) ||
    !!employee.terminationDate
  );
}

export function calculateAttendanceAnalytics(input: {
  today?: string;
  now?: Date;
  tracking?: AttendanceTrackingPolicy | null;
  dates: string[];
  employees: AnalyticsEmployee[];
  workingDays: number[];
  dailyHours: number;
  holidays: { date: string; locationId: string | null; creditedHours?: string | number | null }[];
  leave: {
    employeeId: string;
    startDate: string;
    endDate: string;
    isHalfDay: boolean;
    policySnapshot?: {
      isPaid?: boolean;
      specialRequest?: { unpaidByDate?: Array<{ date: string; days: number }> };
    } | null;
  }[];
  remoteWork?: {
    employeeId: string;
    startDate: string;
    endDate: string;
    isHalfDay?: boolean;
    policySnapshot?: unknown;
  }[];
  records: {
    employeeId: string;
    date: string;
    clockInAt: string | null;
    clockOutAt: string | null;
    calculatedHours: string | number;
    creditedHours?: number;
    status: string;
  }[];
  pendingVisits: { employeeId: string; date: string }[];
}): AnalyticsDay[] {
  const records = new Map(
    input.records.map((record) => [`${record.employeeId}:${record.date}`, record]),
  );
  const pendingVisits = new Set(
    input.pendingVisits.map((visit) => `${visit.employeeId}:${visit.date}`),
  );
  const leaveByEmployee = new Map<string, typeof input.leave>();
  for (const leave of input.leave)
    leaveByEmployee.set(leave.employeeId, [
      ...(leaveByEmployee.get(leave.employeeId) ?? []),
      leave,
    ]);
  const holidays = new Set(
    input.holidays.map((holiday) => `${holiday.locationId ?? "all"}:${holiday.date}`),
  );
  return input.dates.map((date) => {
    const day: AnalyticsDay = {
      date,
      worked: 0,
      expected: 0,
      attendanceCredit: 0,
      attendanceTarget: 0,
      recorded: 0,
      review: 0,
      missing: 0,
      leaveDays: 0,
    };
    const workingDay = input.workingDays.includes(new Date(`${date}T12:00:00Z`).getUTCDay());
    for (const employee of input.employees) {
      if (!employedOn(employee, date)) continue;
      const tracked =
        input.tracking === undefined || isAttendanceTracked(input.tracking, employee.id, date);
      const remoteWork = input.remoteWork?.some(
        (request) => request.employeeId === employee.id && approvedLeaveCoversDate(request, date),
      );
      const scheduled =
        tracked &&
        !remoteWork &&
        workingDay &&
        !holidays.has(`all:${date}`) &&
        !holidays.has(`${employee.locationId}:${date}`);
      const leaveFraction = Math.min(
        1,
        (leaveByEmployee.get(employee.id) ?? [])
          .filter((leave) => approvedLeaveCoversDate(leave, date))
          .reduce((sum, leave) => sum + (leave.isHalfDay ? 0.5 : 1), 0),
      );
      const paidLeaveFraction = Math.min(
        1,
        (leaveByEmployee.get(employee.id) ?? [])
          .filter((leave) => approvedLeaveCoversDate(leave, date))
          .reduce((sum, leave) => {
            const fraction = leave.isHalfDay ? 0.5 : 1;
            const unpaidByDate = leave.policySnapshot?.specialRequest?.unpaidByDate?.find(
              (entry) => entry.date === date,
            )?.days;
            const unpaid = leave.policySnapshot?.specialRequest
              ? Math.min(fraction, Math.max(0, unpaidByDate ?? 0))
              : leave.policySnapshot?.isPaid === false
                ? fraction
                : 0;
            return sum + fraction - unpaid;
          }, 0),
      );
      const remoteFraction = Math.min(
        1,
        (input.remoteWork ?? [])
          .filter(
            (request) =>
              request.employeeId === employee.id && approvedLeaveCoversDate(request, date),
          )
          .reduce((sum, request) => sum + (request.isHalfDay ? 0.5 : 1), 0),
      );
      const scheduledWorkday =
        tracked &&
        workingDay &&
        !holidays.has(`all:${date}`) &&
        !holidays.has(`${employee.locationId}:${date}`);
      const holiday =
        workingDay && tracked
          ? (input.holidays.find(
              (item) => item.date === date && item.locationId === employee.locationId,
            ) ?? input.holidays.find((item) => item.date === date && item.locationId === null))
          : undefined;
      if (holiday) {
        const hours =
          holiday.creditedHours == null ? input.dailyHours : Number(holiday.creditedHours);
        day.attendanceTarget += hours;
        day.attendanceCredit += hours;
      }
      if (scheduledWorkday) {
        // Approved paid leave and remote work satisfy the day's attendance target.
        // Unpaid leave is authorised but excluded from both sides of the comparison.
        const unpaidFraction = Math.max(0, leaveFraction - paidLeaveFraction);
        day.attendanceTarget += input.dailyHours * (1 - unpaidFraction);
        day.attendanceCredit +=
          input.dailyHours * Math.min(1 - unpaidFraction, paidLeaveFraction + remoteFraction);
      }
      const expected = scheduled ? input.dailyHours * (1 - leaveFraction) : 0;
      day.expected += expected;
      if (scheduled) day.leaveDays += leaveFraction;
      const record = records.get(`${employee.id}:${date}`);
      const pendingVisit =
        record?.creditedHours === undefined && pendingVisits.has(`${employee.id}:${date}`);
      if (date === input.today && input.now) {
        // Today's unfinished shift is live evidence, never a missing-punch/absence finding.
        day.expected -= expected;
        if (record && !pendingVisit && !["Correction Pending", "Absent"].includes(record.status)) {
          const start = record.clockInAt ? Date.parse(record.clockInAt) : NaN;
          const end = Math.min(
            input.now.getTime(),
            record.clockOutAt ? Date.parse(record.clockOutAt) : input.now.getTime(),
          );
          const liveHours = record.creditedHours ?? (end - start) / 3_600_000;
          if (Number.isFinite(liveHours) && liveHours >= 0 && liveHours <= 24) {
            day.worked += liveHours;
            if (scheduledWorkday)
              day.attendanceCredit += Math.min(
                liveHours,
                Math.max(0, input.dailyHours * (1 - leaveFraction - remoteFraction)),
              );
            day.recorded += 1;
          }
        }
        continue;
      }
      const hours = Number(record?.calculatedHours ?? 0);
      const closed =
        !!record &&
        (record.creditedHours !== undefined || (!!record.clockInAt && !!record.clockOutAt)) &&
        !["Correction Pending", "Absent"].includes(record.status) &&
        Number.isFinite(hours) &&
        hours >= 0 &&
        hours <= 24;
      if (closed && !pendingVisit) day.worked += hours;
      if (scheduledWorkday && closed && !pendingVisit)
        day.attendanceCredit += Math.min(
          hours,
          Math.max(0, input.dailyHours * (1 - leaveFraction - remoteFraction)),
        );
      // Actual evidence remains visible even before tracking is configured or on
      // non-working days. Only infer a missing record when work was expected.
      const leaveWithoutPunches =
        leaveFraction >= 1 &&
        !record?.clockInAt &&
        !record?.clockOutAt &&
        record?.creditedHours === undefined &&
        record?.status !== "Correction Pending";
      if (!leaveWithoutPunches && (pendingVisit || (record && !closed))) day.review += 1;
      else if (closed) day.recorded += 1;
      else if (expected > 0) day.missing += 1;
    }
    day.worked = Math.round(day.worked * 100) / 100;
    day.expected = Math.round(day.expected * 100) / 100;
    day.attendanceCredit = Math.round(day.attendanceCredit * 100) / 100;
    day.attendanceTarget = Math.round(day.attendanceTarget * 100) / 100;
    return day;
  });
}
