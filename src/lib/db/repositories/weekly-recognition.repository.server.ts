import "@tanstack/react-start/server-only";
import {
  and,
  arrayOverlaps,
  eq,
  gte,
  inArray,
  isNull,
  lte,
  or,
  type SQLWrapper,
} from "drizzle-orm";
import {
  approvedLeaveCoversDate,
  approvedLeaveFraction,
  EFFECTIVE_LEAVE_STATUSES,
  isScheduledCreditDay,
  isApprovedRemoteWork,
  type ApprovedLeaveDates,
} from "../../data/approved-leave.ts";
import { siteVisitLocalNow } from "../../data/site-visit.ts";
import {
  approvedProgrammeDurationMs,
  creditedAttendanceDay,
  hasVerifiedOfficeAttendance,
  leaderboardCoverage,
  leaderboardWindow,
  rankAttendanceLeaderboard,
  readLeaderboardSettings,
  readLeaderboardStartDate,
  recognitionAward,
  recognitionDayMs,
  recognitionHasMaternityLeave,
  recognitionOfficeInterval,
  recognitionPaidLeaveMs,
  recognitionPersonalInterval,
  recognitionTotalMs,
  recognitionWindows,
  shiftRecognitionDate,
  RECOGNITION_MS_PER_MINUTE,
  type LeaderboardPeriod,
  type CreditedAttendance,
  type RecognitionDay,
  type RecognitionInterval,
} from "../../data/weekly-recognition.ts";
import { getDatabaseClient } from "../client.ts";
import { employees } from "../schema/employee.ts";
import { leavePolicies, leaveRequests } from "../schema/leave.ts";
import { locations, publicHolidays } from "../schema/master-data.ts";
import { appSettings } from "../schema/organisation.ts";
import { auditEvents } from "../schema/system.ts";
import { attendanceRecords, officeExceptions, siteVisitRequests } from "../schema/time.ts";
import { timeAway } from "../schema/time-away.ts";
import { travelRequests } from "../schema/travel-payroll.ts";
import { employedOn } from "../../data/workforce-analytics.ts";
import { STANDARD_WORKDAY_HOURS } from "../../data/working-hours.ts";

function localTimestamp(date: string, time: string, timezone: string): number {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return NaN;
  const desired = Date.parse(`${date}T${time}:00Z`);
  let timestamp = desired;
  for (let i = 0; i < 2; i++) {
    const local = siteVisitLocalNow(timezone, new Date(timestamp));
    timestamp += desired - Date.parse(`${local.date}T${local.time}:00Z`);
  }
  return timestamp;
}

function groupByDay<T extends { employeeId: string; date: string }>(rows: readonly T[]) {
  const map = new Map<string, T[]>();
  for (const row of rows) {
    const key = `${row.employeeId}:${row.date}`;
    const group = map.get(key) ?? [];
    group.push(row);
    map.set(key, group);
  }
  return map;
}

type RecognitionViewer =
  | { scope: "self"; id: string }
  | { scope: "team"; id: string; hr: boolean; period: LeaderboardPeriod; month?: string };

function groupByEmployee<T extends { employeeId: string }>(rows: readonly T[]) {
  const map = new Map<string, T[]>();
  for (const row of rows) {
    const group = map.get(row.employeeId) ?? [];
    group.push(row);
    map.set(row.employeeId, group);
  }
  return map;
}

/** Only call with an authenticated employee. Team results are anonymised for non-HR access. */
export async function getWeeklyRecognition(
  organisationId: string,
  viewer: RecognitionViewer,
  at = new Date(),
) {
  const db = getDatabaseClient();
  const [[settings], people, offices] = await Promise.all([
    db
      .select({
        timezone: appSettings.timezone,
        additional: appSettings.additionalSettings,
        workingDays: appSettings.workingDays,
      })
      .from(appSettings)
      .where(eq(appSettings.organisationId, organisationId))
      .limit(1),
    db
      .select({
        id: employees.id,
        name: employees.legalName,
        preferredName: employees.preferredName,
        startDate: employees.startDate,
        terminationDate: employees.terminationDate,
        status: employees.status,
        locationId: employees.locationId,
        timezone: locations.timezone,
      })
      .from(employees)
      .leftJoin(
        locations,
        and(eq(locations.organisationId, organisationId), eq(locations.id, employees.locationId)),
      )
      .where(
        and(
          eq(employees.organisationId, organisationId),
          isNull(employees.archivedAt),
          ...(viewer.scope === "self" ? [eq(employees.id, viewer.id)] : []),
        ),
      ),
    db
      .select({ id: locations.id })
      .from(locations)
      .where(and(eq(locations.organisationId, organisationId), eq(locations.isClockInSite, true))),
  ]);
  if (!settings) throw new Error("The working calendar is not configured.");
  const visibility = readLeaderboardSettings(settings.additional);
  if (!visibility.enabled) return { scope: "disabled" as const };
  const hiddenIds = new Set(visibility.hiddenEmployeeIds);
  const { timezone } = settings;
  const today = siteVisitLocalNow(timezone, at).date;
  // Team rankings are live; personal awards belong to the last completed week.
  const startsOn = readLeaderboardStartDate(settings.additional);
  const personalWindow = recognitionWindows(today).last;
  const requestedWindow =
    viewer.scope === "self"
      ? personalWindow
      : leaderboardWindow(today, viewer.period, viewer.month);
  const coverage = leaderboardCoverage(requestedWindow, today, startsOn);
  const { window, evidence } = coverage;
  const evidenceStart = evidence?.start ?? window.start;
  const through = window.end < today ? window.end : today;
  const evidenceEnd = evidence?.end ?? through;
  // The competitive cutoff does not erase anyone's own approved credits earlier in the year.
  const hasEarlierOwnHistory = viewer.scope === "team" && requestedWindow.start < evidenceStart;
  const personalCreditStart = hasEarlierOwnHistory ? requestedWindow.start : evidenceStart;
  const fromRankOrOwnCreditPeriod = (dateColumn: SQLWrapper, employeeColumn: SQLWrapper) =>
    hasEarlierOwnHistory
      ? or(
          gte(dateColumn, evidenceStart),
          and(eq(employeeColumn, viewer.id), gte(dateColumn, personalCreditStart)),
        )
      : gte(dateColumn, evidenceStart);
  const staff = people.filter(
    (person) =>
      (evidence !== null || (viewer.scope === "team" && person.id === viewer.id)) &&
      (!hiddenIds.has(person.id) || (viewer.scope === "team" && person.id === viewer.id)) &&
      (viewer.scope === "self" ||
        (["Active", "Probation", "Notice", "Onboarding"].includes(person.status) &&
          employedOn({ ...person, department: "" }, through))),
  );
  const ids = staff.map((person) => person.id);
  const [attendance, visits, personal, leave, approvedExceptions, travel, holidays] = ids.length
    ? await Promise.all([
        db
          .select({
            employeeId: attendanceRecords.employeeId,
            date: attendanceRecords.date,
            start: attendanceRecords.clockInAt,
            end: attendanceRecords.clockOutAt,
            status: attendanceRecords.status,
            source: attendanceRecords.source,
            workMode: attendanceRecords.workMode,
            locationId: attendanceRecords.locationId,
          })
          .from(attendanceRecords)
          .where(
            and(
              eq(attendanceRecords.organisationId, organisationId),
              inArray(attendanceRecords.employeeId, ids),
              isNull(attendanceRecords.archivedAt),
              fromRankOrOwnCreditPeriod(attendanceRecords.date, attendanceRecords.employeeId),
              lte(attendanceRecords.date, evidenceEnd),
            ),
          ),
        db
          .select({
            employeeId: siteVisitRequests.employeeId,
            date: siteVisitRequests.date,
            startTime: siteVisitRequests.startTime,
            endTime: siteVisitRequests.endTime,
            details: siteVisitRequests.details,
            status: siteVisitRequests.status,
          })
          .from(siteVisitRequests)
          .where(
            and(
              eq(siteVisitRequests.organisationId, organisationId),
              inArray(siteVisitRequests.employeeId, ids),
              inArray(siteVisitRequests.status, ["Approved", "Completed", "Pending HR"]),
              isNull(siteVisitRequests.archivedAt),
              fromRankOrOwnCreditPeriod(siteVisitRequests.date, siteVisitRequests.employeeId),
              lte(siteVisitRequests.date, evidenceEnd),
            ),
          ),
        db
          .select({
            id: timeAway.id,
            employeeId: timeAway.employeeId,
            date: timeAway.date,
            startTime: timeAway.startTime,
            endTime: timeAway.endTime,
            treatment: timeAway.treatment,
            status: timeAway.status,
          })
          .from(timeAway)
          .where(
            and(
              eq(timeAway.organisationId, organisationId),
              inArray(timeAway.employeeId, ids),
              inArray(timeAway.status, ["Approved", "Pending HR"]),
              isNull(timeAway.archivedAt),
              fromRankOrOwnCreditPeriod(timeAway.date, timeAway.employeeId),
              lte(timeAway.date, evidenceEnd),
            ),
          ),
        db
          .select({
            employeeId: leaveRequests.employeeId,
            startDate: leaveRequests.startDate,
            endDate: leaveRequests.endDate,
            isHalfDay: leaveRequests.isHalfDay,
            policySnapshot: leaveRequests.policySnapshot,
            policyType: leavePolicies.type,
          })
          .from(leaveRequests)
          .leftJoin(
            leavePolicies,
            and(
              eq(leavePolicies.organisationId, leaveRequests.organisationId),
              eq(leavePolicies.id, leaveRequests.policyId),
            ),
          )
          .where(
            and(
              eq(leaveRequests.organisationId, organisationId),
              inArray(leaveRequests.employeeId, ids),
              inArray(leaveRequests.status, EFFECTIVE_LEAVE_STATUSES),
              isNull(leaveRequests.archivedAt),
              fromRankOrOwnCreditPeriod(leaveRequests.endDate, leaveRequests.employeeId),
              lte(leaveRequests.startDate, evidenceEnd),
            ),
          ),
        db
          .select({
            employeeIds: officeExceptions.employeeIds,
            startDate: officeExceptions.startDate,
            endDate: officeExceptions.endDate,
            kind: officeExceptions.kind,
            dailyHours: officeExceptions.dailyHours,
          })
          .from(officeExceptions)
          .where(
            and(
              eq(officeExceptions.organisationId, organisationId),
              isNull(officeExceptions.archivedAt),
              inArray(officeExceptions.kind, [
                "Approved remote work",
                "Company programme",
                "Training",
              ]),
              eq(officeExceptions.countAsWorked, true),
              arrayOverlaps(officeExceptions.employeeIds, ids),
              gte(officeExceptions.endDate, personalCreditStart),
              lte(officeExceptions.startDate, evidenceEnd),
            ),
          ),
        db
          .select({
            employeeId: travelRequests.employeeId,
            startDate: travelRequests.startDate,
            endDate: travelRequests.endDate,
            participants: travelRequests.participants,
          })
          .from(travelRequests)
          .where(
            and(
              eq(travelRequests.organisationId, organisationId),
              isNull(travelRequests.archivedAt),
              inArray(travelRequests.status, [
                "Pre-authorised",
                "Pending Super Admin Closure",
                "Closed",
              ]),
              gte(travelRequests.endDate, personalCreditStart),
              lte(travelRequests.startDate, evidenceEnd),
            ),
          ),
        db
          .select({
            date: publicHolidays.holidayDate,
            locationId: publicHolidays.locationId,
            hours: publicHolidays.creditedHours,
          })
          .from(publicHolidays)
          .where(
            and(
              eq(publicHolidays.organisationId, organisationId),
              eq(publicHolidays.isActive, true),
              isNull(publicHolidays.archivedAt),
              gte(publicHolidays.holidayDate, personalCreditStart),
              lte(publicHolidays.holidayDate, evidenceEnd),
            ),
          ),
      ])
    : ([[], [], [], [], [], [], []] as const);
  const confirmedReturns = personal.length
    ? await db
        .selectDistinctOn([auditEvents.entityId], {
          requestId: auditEvents.entityId,
          occurredAt: auditEvents.occurredAt,
        })
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.organisationId, organisationId),
            eq(auditEvents.module, "attendance"),
            eq(auditEvents.entityType, "time-away"),
            eq(auditEvents.action, "time-away-return"),
            lte(auditEvents.occurredAt, at.toISOString()),
            inArray(
              auditEvents.entityId,
              personal.map(({ id }) => id),
            ),
          ),
        )
        .orderBy(auditEvents.entityId, auditEvents.occurredAt)
    : [];
  const returnByRequest = new Map(confirmedReturns.map((row) => [row.requestId, row.occurredAt]));
  const attendanceByDay = groupByDay(attendance);
  const visitsByDay = groupByDay(visits);
  const personalByDay = groupByDay(personal);
  const leaveByPerson = groupByEmployee(
    leave.filter((row) => {
      const snapshot = row.policySnapshot as { type?: string } | null;
      return snapshot?.type !== "Resignation";
    }),
  );
  const visitsByPerson = groupByEmployee(visits);
  const attendanceByPerson = groupByEmployee(attendance);
  const travelByPerson = groupByEmployee(
    travel.flatMap(({ employeeId, participants, ...dates }) =>
      [
        ...new Set([
          employeeId,
          ...participants.filter((p) => p.status === "Approved").map((p) => p.employeeId),
        ]),
      ].map((id) => ({ ...dates, employeeId: id })),
    ),
  );
  const exceptionsByPerson = groupByEmployee(
    approvedExceptions.flatMap(({ employeeIds, ...dates }) =>
      employeeIds.map((employeeId) => ({ ...dates, employeeId })),
    ),
  );
  const officeIds = new Set(offices.map(({ id }) => id));
  const holidaysByDate = new Map<string, Map<string | null, number>>();
  for (const { date, locationId, hours } of holidays) {
    const appliesTo = holidaysByDate.get(date) ?? new Map<string | null, number>();
    appliesTo.set(locationId, Number(hours ?? STANDARD_WORKDAY_HOURS));
    holidaysByDate.set(date, appliesTo);
  }
  const nowMs = at.getTime();
  const hourMs = 60 * RECOGNITION_MS_PER_MINUTE;
  const credited: CreditedAttendance = { workMs: 0, paidLeaveMs: 0, otherCreditMs: 0, totalMs: 0 };
  const results = staff.flatMap((person) => {
    const days: RecognitionDay[] = [];
    const visitZone = person.timezone || timezone;
    const personLeave = (leaveByPerson.get(person.id) ?? []) as Array<
      ApprovedLeaveDates & { policyType?: string | null }
    >;
    const leaveFor = (date: string) =>
      personLeave.filter((row) => approvedLeaveCoversDate(row, date));
    const creditForViewer = viewer.scope === "team" && person.id === viewer.id;
    const dates = new Set([
      ...(attendanceByPerson.get(person.id) ?? []).map(({ date }) => date),
      ...(visitsByPerson.get(person.id) ?? []).map(({ date }) => date),
    ]);
    const exceptions = exceptionsByPerson.get(person.id) ?? [];
    if (!creditForViewer) {
      for (const programme of exceptions) {
        if (programme.kind === "Approved remote work") continue;
        const start = programme.startDate > evidenceStart ? programme.startDate : evidenceStart;
        const end = programme.endDate < evidenceEnd ? programme.endDate : evidenceEnd;
        for (let date = start; date <= end; date = shiftRecognitionDate(date, 1)) dates.add(date);
      }
    }
    // Only the viewer's own credited totals need days with no attendance evidence.
    if (creditForViewer)
      for (
        let date = personalCreditStart;
        date <= evidenceEnd;
        date = shiftRecognitionDate(date, 1)
      )
        dates.add(date);
    for (const date of dates) {
      if (
        date < (creditForViewer ? personalCreditStart : evidenceStart) ||
        date > evidenceEnd ||
        !employedOn({ ...person, department: "" }, date)
      )
        continue;
      const absence = leaveFor(date);
      const leaveFraction = approvedLeaveFraction(absence, date);
      const fullAbsence = leaveFraction >= 1 || recognitionHasMaternityLeave(absence, date);
      const dayExceptions = exceptions.filter((row) => approvedLeaveCoversDate(row, date));
      const approvedDuty =
        (travelByPerson.get(person.id) ?? []).some((row) => approvedLeaveCoversDate(row, date)) ||
        dayExceptions.some((row) => row.kind === "Approved remote work");
      const remoteFraction = Math.max(
        0,
        ...absence
          .filter((row) => isApprovedRemoteWork(row, date))
          .map((row) => (row.isHalfDay ? 0.5 : 1)),
      );
      const fullOffsite = approvedDuty || remoteFraction >= 1;
      if (!creditForViewer && (fullAbsence || fullOffsite)) continue;
      const key = `${person.id}:${date}`;
      const visitRows = visitsByDay.get(key) ?? [];
      const hasPendingVisit = visitRows.some(({ status }) => status === "Pending HR");
      const office: RecognitionInterval[] =
        fullAbsence || fullOffsite
          ? []
          : (attendanceByDay.get(key) ?? []).flatMap(
              ({ start, end, status, source, workMode, locationId }) => {
                const knownOffice = Boolean(locationId && officeIds.has(locationId));
                const officeEvidence =
                  workMode === "Office" ||
                  (knownOffice && (!workMode || workMode === "Approved Site Visit"));
                if (
                  !start ||
                  !officeEvidence ||
                  source === "Site Visit Auto" ||
                  !["Present", "Late", "Corrected"].includes(status)
                )
                  return [];
                const liveToday = viewer.scope === "team" && date === today && !hasPendingVisit;
                const interval = recognitionOfficeInterval(start, end, nowMs, liveToday);
                return interval ? [interval] : [];
              },
            );
      const work = [...office];
      for (const visit of fullAbsence ? [] : visitRows) {
        if (visit.status === "Pending HR") continue;
        const start = localTimestamp(date, visit.startTime, visitZone);
        const end = localTimestamp(date, visit.endTime, visitZone);
        const knownEndings = [visit.details.returnedAt, visit.details.finishedAt]
          .flatMap((value) => (value ? [Date.parse(value)] : []))
          .filter((timestamp) => Number.isFinite(timestamp) && timestamp > start);
        work.push([start, Math.min(end, ...knownEndings)]);
      }
      const personalRows = personalByDay.get(key) ?? [];
      const personalWithEvidence = personalRows.flatMap((item) => {
        const returnedAt = returnByRequest.get(item.id);
        const returnedOnRequestDay =
          returnedAt && siteVisitLocalNow(timezone, new Date(returnedAt)).date === date;
        const interval = recognitionPersonalInterval(
          localTimestamp(date, item.startTime, timezone),
          localTimestamp(date, item.endTime, timezone),
          returnedOnRequestDay ? Date.parse(returnedAt) : undefined,
          nowMs,
        );
        return interval ? [{ item, interval }] : [];
      });
      const personalIntervals = personalWithEvidence.map(({ interval }) => interval);
      const personalMs = recognitionDayMs(
        personalIntervals.map(([start, end]) => [start, Math.min(end, nowMs)]),
        [],
        nowMs,
      );
      const holidaysForDay = holidaysByDate.get(date);
      const holidayHours = holidaysForDay?.get(person.locationId) ?? holidaysForDay?.get(null);
      const workday = isScheduledCreditDay(date, through, settings.workingDays);
      const programmeMs = approvedProgrammeDurationMs({
        eligible: workday && holidayHours === undefined && !fullAbsence,
        approvedHours: dayExceptions
          .filter((row) => row.kind !== "Approved remote work")
          .map((row) => Number(row.dailyHours)),
        leaveFraction,
        personalMs,
      });
      const verifiedWorkMs = Math.max(
        programmeMs,
        recognitionDayMs(work, personalIntervals, nowMs),
      );
      if (evidence && date >= evidenceStart && !fullAbsence && !fullOffsite)
        days.push({
          date,
          durationMs: verifiedWorkMs,
          officeDurationMs: recognitionDayMs(office, personalIntervals, nowMs),
        });
      if (creditForViewer) {
        const paidPersonalMs = fullAbsence
          ? 0
          : recognitionDayMs(
              personalWithEvidence
                .filter(({ item }) => item.status === "Approved" && item.treatment === "Paid time")
                .map(({ interval: [start, end] }) => [start, Math.min(end, nowMs)]),
              [],
              nowMs,
            );
        const approvedOffsiteWorkMs =
          workday && holidayHours === undefined && !fullAbsence
            ? Math.max(
                0,
                STANDARD_WORKDAY_HOURS *
                  hourMs *
                  Math.min(1 - leaveFraction, approvedDuty ? 1 : remoteFraction) -
                  personalMs,
              )
            : 0;
        const day = creditedAttendanceDay({
          verifiedWorkMs,
          approvedOffsiteWorkMs,
          paidLeaveMs: recognitionPaidLeaveMs({
            date,
            through,
            workingDays: settings.workingDays,
            holiday: holidayHours !== undefined,
            leave: absence,
          }),
          paidPersonalMs,
          holidayMs: workday ? (holidayHours ?? 0) * hourMs : 0,
        });
        credited.workMs += day.workMs;
        credited.paidLeaveMs += day.paidLeaveMs;
        credited.otherCreditMs += day.otherCreditMs;
        credited.totalMs += day.totalMs;
      }
    }
    return [
      {
        id: person.id,
        name:
          viewer.scope === "team" && viewer.hr ? person.preferredName || person.name : person.name,
        days,
      },
    ];
  });
  if (viewer.scope === "self") {
    const days = results[0]?.days ?? [];
    const durationMs = hasVerifiedOfficeAttendance(days, window)
      ? recognitionTotalMs(days, window.start, window.end)
      : 0;
    const minutes = durationMs / RECOGNITION_MS_PER_MINUTE;
    return {
      scope: "self" as const,
      last: {
        ...window,
        minutes: Math.round(minutes),
        durationMs,
        award: recognitionAward(minutes),
      },
    };
  }
  return {
    scope: "team" as const,
    period: viewer.period,
    currentMonth: today.slice(0, 7),
    earliestMonth: startsOn?.slice(0, 7),
    through,
    creditedWindow: requestedWindow,
    credited,
    leaderboard: rankAttendanceLeaderboard(
      window,
      results.filter((person) => !hiddenIds.has(person.id)),
      viewer,
    ),
  };
}
