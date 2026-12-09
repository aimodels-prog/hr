import "@tanstack/react-start/server-only";
import { officeCredits } from "./office-exception.repository.server.ts";
import { recordedAttendanceHours } from "../../data/recorded-hours.ts";
import { isAttendanceTracked, readAttendanceTracking } from "../../data/attendance-tracking.ts";
import { and, eq, gte, inArray, isNull, lte, sql } from "drizzle-orm";
import { getDatabaseClient } from "../client.ts";
import { employees } from "../schema/employee.ts";
import { departments, locations, publicHolidays } from "../schema/master-data.ts";
import {
  WEEKLY_ATTENDANCE_DAY_HOURS,
  WEEKLY_ATTENDANCE_GOAL_HOURS,
} from "../../data/weekly-goal-message.ts";
import { appSettings } from "../schema/organisation.ts";
import {
  attendancePolicies,
  attendanceRecords,
  siteVisitRequests,
  timesheetSettings,
} from "../schema/time.ts";
import { leaveRequests } from "../schema/leave.ts";
import { candidateApplications, vacancies } from "../schema/recruitment.ts";
import type { AuditActorContext } from "./master-data.repository.server.ts";
import {
  calculateAttendanceAnalytics,
  attendanceTodayEmployeeIds,
  attendanceChartDateRange,
  employedOn,
  type WorkforceAnalytics,
} from "../../data/workforce-analytics.ts";
import { siteVisitLocalNow } from "../../data/site-visit.ts";
import { isAbsenceLeave, isRemoteWorkMarker } from "../../data/approved-leave.ts";
import { dashboardPriorities } from "./dashboard-priorities.repository.server.ts";

export async function getWorkforceAnalytics(
  organisationId: string,
  actor: AuditActorContext,
  scope: "self" | "hr",
  days: 7 | 30 | 90,
  at = new Date(),
  employeeId?: string,
): Promise<WorkforceAnalytics> {
  if (![7, 30, 90].includes(days)) throw new Error("Choose 7, 30 or 90 days.");
  if (scope !== "self" && scope !== "hr") throw new Error("Unknown dashboard scope.");
  if (scope === "hr" && !["HR", "Super Admin"].includes(actor.activeRole ?? ""))
    throw new Error("Only HR can view organisation charts.");
  if (scope === "self" && !actor.employeeId) throw new Error("An employee profile is required.");
  if (employeeId && scope !== "hr") throw new Error("Only HR can select another employee.");
  const individualId = employeeId ?? (scope === "self" ? actor.employeeId : undefined);
  const db = getDatabaseClient();
  const [settingsRows, policyRows, people, timesheetSettingRows] = await Promise.all([
    db
      .select({
        timezone: appSettings.timezone,
        workingDays: appSettings.workingDays,
        dailyHours: appSettings.standardDailyHours,
        yearStart: appSettings.leaveYearStart,
        additionalSettings: appSettings.additionalSettings,
      })
      .from(appSettings)
      .where(eq(appSettings.organisationId, organisationId))
      .limit(1),
    db
      .select({
        dailyHours: attendancePolicies.standardDailyHours,
        breakMinutes: attendancePolicies.defaultBreakMinutes,
      })
      .from(attendancePolicies)
      .where(eq(attendancePolicies.organisationId, organisationId))
      .limit(1),
    db
      .select({
        id: employees.id,
        legalName: employees.legalName,
        preferredName: employees.preferredName,
        startDate: employees.startDate,
        terminationDate: employees.terminationDate,
        status: employees.status,
        locationId: employees.locationId,
        department: departments.name,
        office: locations.name,
        timezone: locations.timezone,
      })
      .from(employees)
      .innerJoin(
        departments,
        and(
          eq(departments.id, employees.departmentId),
          eq(departments.organisationId, organisationId),
        ),
      )
      .innerJoin(
        locations,
        and(eq(locations.id, employees.locationId), eq(locations.organisationId, organisationId)),
      )
      .where(
        and(
          eq(employees.organisationId, organisationId),
          isNull(employees.archivedAt),
          ...(individualId ? [eq(employees.id, individualId)] : []),
        ),
      ),
    db
      .select({ weekStartDay: timesheetSettings.weeklyPeriodStartDay })
      .from(timesheetSettings)
      .where(eq(timesheetSettings.organisationId, organisationId))
      .limit(1),
  ]);
  const settings = settingsRows[0];
  if (!settings)
    throw new Error("HR must configure the working calendar before charts are available.");
  if (individualId && !people.length) throw new Error("Your employee profile was not found.");
  const timezone = (individualId ? people[0]?.timezone : null) || settings.timezone;
  const today = siteVisitLocalNow(timezone, at).date;
  const dates = attendanceChartDateRange(today, days);
  const startDate = dates[0]!;
  const endDate = dates[dates.length - 1]!;
  const ids = people.map((employee) => employee.id);
  const dailyHours = Number(policyRows[0]?.dailyHours ?? settings.dailyHours);
  const currentPeople = people.filter((person) => employedOn(person, today));
  const tracking = readAttendanceTracking(settings.additionalSettings);
  const [
    records,
    leave,
    holidays,
    pendingVisits,
    recruitment,
    leaveQueue,
    visits,
    credits,
    priorities,
  ] = await Promise.all([
    ids.length
      ? db
          .select({
            employeeId: attendanceRecords.employeeId,
            date: attendanceRecords.date,
            clockInAt: attendanceRecords.clockInAt,
            clockOutAt: attendanceRecords.clockOutAt,
            calculatedHours: attendanceRecords.calculatedHours,
            status: attendanceRecords.status,
          })
          .from(attendanceRecords)
          .where(
            and(
              eq(attendanceRecords.organisationId, organisationId),
              inArray(attendanceRecords.employeeId, ids),
              gte(attendanceRecords.date, startDate),
              lte(attendanceRecords.date, today),
              isNull(attendanceRecords.archivedAt),
            ),
          )
      : [],
    ids.length
      ? db
          .select({
            employeeId: leaveRequests.employeeId,
            startDate: leaveRequests.startDate,
            endDate: leaveRequests.endDate,
            isHalfDay: leaveRequests.isHalfDay,
            policySnapshot: leaveRequests.policySnapshot,
          })
          .from(leaveRequests)
          .where(
            and(
              eq(leaveRequests.organisationId, organisationId),
              inArray(leaveRequests.employeeId, ids),
              inArray(leaveRequests.status, [
                "Approved",
                "Taken",
                "Cancellation Pending",
                "Amendment Pending Line Manager",
                "Amendment Pending HR",
              ]),
              lte(leaveRequests.startDate, today),
              gte(leaveRequests.endDate, startDate),
              isNull(leaveRequests.archivedAt),
            ),
          )
      : [],
    db
      .select({
        date: publicHolidays.holidayDate,
        locationId: publicHolidays.locationId,
        creditedHours: publicHolidays.creditedHours,
      })
      .from(publicHolidays)
      .where(
        and(
          eq(publicHolidays.organisationId, organisationId),
          eq(publicHolidays.isActive, true),
          isNull(publicHolidays.archivedAt),
          gte(publicHolidays.holidayDate, startDate),
          lte(publicHolidays.holidayDate, endDate),
        ),
      ),
    ids.length
      ? db
          .select({ employeeId: siteVisitRequests.employeeId, date: siteVisitRequests.date })
          .from(siteVisitRequests)
          .where(
            and(
              eq(siteVisitRequests.organisationId, organisationId),
              inArray(siteVisitRequests.employeeId, ids),
              eq(siteVisitRequests.status, "Pending HR"),
              gte(siteVisitRequests.date, startDate),
              lte(siteVisitRequests.date, today),
              isNull(siteVisitRequests.archivedAt),
            ),
          )
      : [],
    scope === "hr" && !employeeId
      ? db
          .select({ name: candidateApplications.status, count: sql<number>`count(*)::int` })
          .from(candidateApplications)
          .innerJoin(
            vacancies,
            and(
              eq(vacancies.id, candidateApplications.vacancyId),
              eq(vacancies.organisationId, organisationId),
              eq(vacancies.status, "Open"),
              isNull(vacancies.archivedAt),
            ),
          )
          .where(
            and(
              eq(candidateApplications.organisationId, organisationId),
              isNull(candidateApplications.archivedAt),
            ),
          )
          .groupBy(candidateApplications.status)
      : [],
    scope === "hr"
      ? db
          .select({ name: leaveRequests.status, count: sql<number>`count(*)::int` })
          .from(leaveRequests)
          .where(
            and(
              eq(leaveRequests.organisationId, organisationId),
              isNull(leaveRequests.archivedAt),
              ...(employeeId ? [eq(leaveRequests.employeeId, employeeId)] : []),
              inArray(leaveRequests.status, [
                "Pending Line Manager",
                "Pending HR",
                "Cancellation Pending",
                "Amendment Pending Line Manager",
                "Amendment Pending HR",
              ]),
            ),
          )
          .groupBy(leaveRequests.status)
      : [],
    scope === "hr"
      ? db
          .select({ name: siteVisitRequests.status, count: sql<number>`count(*)::int` })
          .from(siteVisitRequests)
          .where(
            and(
              eq(siteVisitRequests.organisationId, organisationId),
              isNull(siteVisitRequests.archivedAt),
              ...(employeeId ? [eq(siteVisitRequests.employeeId, employeeId)] : []),
              gte(siteVisitRequests.date, startDate),
              lte(siteVisitRequests.date, endDate),
            ),
          )
          .groupBy(siteVisitRequests.status)
      : [],
    officeCredits(organisationId, ids, startDate, today),
    dashboardPriorities({
      organisationId,
      scope,
      employeeId,
      today,
      yearStart: settings.yearStart,
      workingDays: settings.workingDays,
      people: scope === "hr" && !employeeId ? currentPeople : people,
      additionalSettings: settings.additionalSettings,
    }),
  ]);
  const effectiveRecords: Array<(typeof records)[number] & { creditedHours?: number }> = [
    ...records,
  ];
  const recordIndexes = new Map<string, number>();
  effectiveRecords.forEach((record, index) => {
    const key = `${record.employeeId}:${record.date}`;
    if (!recordIndexes.has(key)) recordIndexes.set(key, index);
  });
  for (const credit of credits) {
    const key = `${credit.employeeId}:${credit.date}`;
    const index = recordIndexes.get(key);
    const original = index === undefined ? undefined : effectiveRecords[index];
    const row = {
      ...original,
      employeeId: credit.employeeId,
      date: credit.date,
      clockInAt: original?.clockInAt ?? null,
      clockOutAt: original?.clockOutAt ?? null,
      status: "Present" as const,
      calculatedHours: String(credit.hours),
      creditedHours: credit.hours,
    };
    if (index !== undefined) effectiveRecords[index] = row;
    else {
      recordIndexes.set(key, effectiveRecords.length);
      effectiveRecords.push(row);
    }
  }
  const attendanceInput: Parameters<typeof calculateAttendanceAnalytics>[0] = {
    today,
    now: at,
    tracking,
    dates,
    employees: people,
    workingDays: settings.workingDays,
    dailyHours,
    records: effectiveRecords.map((record) => ({
      ...record,
      calculatedHours: recordedAttendanceHours(record),
    })),
    leave: leave.filter(isAbsenceLeave).map((item) => ({
      ...item,
      policySnapshot: (item.policySnapshot ?? null) as NonNullable<
        import("../../data/approved-leave.ts").ApprovedLeaveDates["policySnapshot"]
      > | null,
    })),
    remoteWork: leave.filter(isRemoteWorkMarker),
    holidays,
    pendingVisits,
  };
  const daily = calculateAttendanceAnalytics(attendanceInput);
  const weeklyAttendanceDays =
    scope === "self"
      ? dailyHours === WEEKLY_ATTENDANCE_DAY_HOURS
        ? daily
        : calculateAttendanceAnalytics({
            ...attendanceInput,
            dailyHours: WEEKLY_ATTENDANCE_DAY_HOURS,
          })
      : undefined;
  const departmentCounts = new Map<string, number>();
  const officeCounts = new Map<string, number>();
  const statusCounts = new Map<string, number>();
  if (scope === "hr" && !employeeId)
    for (const employee of currentPeople) {
      departmentCounts.set(
        employee.department,
        (departmentCounts.get(employee.department) ?? 0) + 1,
      );
      officeCounts.set(employee.office, (officeCounts.get(employee.office) ?? 0) + 1);
      statusCounts.set(employee.status, (statusCounts.get(employee.status) ?? 0) + 1);
    }
  const counts = (values: Map<string, number>) =>
    [...values]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  const todayIds = attendanceTodayEmployeeIds({
    date: today,
    now: at,
    people,
    records: effectiveRecords,
    leave: leave.filter(isAbsenceLeave),
    pendingVisits,
    tracking,
  });
  const personSummary = (person: (typeof people)[number]) => ({
    id: person.id,
    name: person.preferredName || person.legalName,
    department: person.department,
    office: person.office,
  });
  const sortedPeople = (rows: typeof people) =>
    rows.map(personSummary).sort((a, b) => a.name.localeCompare(b.name));
  return {
    workforceHeadcount: currentPeople.length,
    attendanceTracked: individualId
      ? isAttendanceTracked(tracking, individualId, today)
      : Boolean(tracking),
    today: {
      date: today,
      headcount: todayIds.current.size,
      recorded: todayIds.recorded.size,
      onLeave: todayIds.onLeave.size,
    },
    ...(scope === "hr" && !employeeId
      ? {
          dashboardPeople: {
            current: sortedPeople(currentPeople),
            recorded: sortedPeople(people.filter((person) => todayIds.recorded.has(person.id))),
            onLeave: sortedPeople(people.filter((person) => todayIds.onLeave.has(person.id))),
          },
        }
      : {}),
    priorities,
    scope,
    timezone,
    startDate,
    endDate,
    dailyHours,
    weeklyGoalHours: WEEKLY_ATTENDANCE_GOAL_HOURS,
    ...(weeklyAttendanceDays ? { weeklyAttendanceDays } : {}),
    weekStartDay: timesheetSettingRows[0]?.weekStartDay ?? 1,
    workingDays: settings.workingDays,
    offices: counts(officeCounts),
    employmentStatuses: counts(statusCounts),
    leaveQueue: leaveQueue.sort((a, b) => a.name.localeCompare(b.name)),
    visits: visits.sort((a, b) => a.name.localeCompare(b.name)),
    days: daily,
    totals: daily
      .filter((day) => day.date !== today)
      .reduce(
        (totals, day) => ({
          worked: totals.worked + day.worked,
          expected: totals.expected + day.expected,
          review: totals.review + day.review,
          missing: totals.missing + day.missing,
          leaveDays: totals.leaveDays + day.leaveDays,
        }),
        { worked: 0, expected: 0, review: 0, missing: 0, leaveDays: 0 },
      ),
    departments: [...departmentCounts]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count),
    recruitment: [
      "New",
      "Shortlisted",
      "On Hold",
      "Interviewing",
      "Offered",
      "Hired",
      "Rejected",
      "Withdrawn",
    ]
      .map((name) => ({ name, count: recruitment.find((row) => row.name === name)?.count ?? 0 }))
      .filter((row) => row.count > 0),
  };
}
