import "@tanstack/react-start/server-only";
import {
  canUseSelfAttendanceException,
  verifyDelegatedApproval,
  type DelegatedApproval,
} from "../../data/delegated-approval.ts";
import { delegatedReviewer } from "./delegated-approval.repository.server.ts";
import { officeCredits, applyOfficeCredits } from "./office-exception.repository.server.ts";
import { STANDARD_WORKDAY_HOURS } from "../../data/working-hours.ts";
import {
  EFFECTIVE_LEAVE_STATUSES,
  isAbsenceLeave,
  isRemoteWorkMarker,
  approvedLeaveSnapshotIncludesDate,
} from "../../data/approved-leave.ts";
import { leaveDisplayType } from "../../data/leave-presentation.ts";
import { correctionNeedsDirectHrReview } from "../../data/executive-reporting.ts";
import { parseApprovalRoutingSettings } from "../../data/approval-routing-settings.ts";
import { getApprovalRoutingSettingsInDatabase } from "./approval-routing.repository.server.ts";
import {
  attendanceBreakMinutes,
  flexibleAttendanceSchedule as flexibleOfficeSchedule,
  officeBreakWindow,
  VIA_OFFICE_SCHEDULE,
} from "../../data/office-schedule.ts";
import { getAttendanceTrackingPolicy } from "./attendance-tracking.repository.server.ts";
import {
  hasOfficialAttendanceTimes,
  protectsAttendanceFromAutomation,
} from "../../data/attendance-projection-policy.ts";
import { isAttendanceTracked, readAttendanceTracking } from "../../data/attendance-tracking.ts";
import { requireEmployeeSupervisor } from "./supervisor-access.repository.server.ts";
import { enqueueMissingClockoutReminders } from "./missing-clockout.repository.server.ts";
import { syncWorkingHours } from "./working-hours.repository.server.ts";
import { reconcileApprovedLeaveForOfficeWorkDayInDatabase } from "./leave-attendance-reconciliation.repository.server.ts";

import { randomUUID } from "node:crypto";
import {
  canCancelSiteVisit,
  validateSiteVisitPlan,
  type SiteVisitDetails,
  type SiteVisitReturnPlan,
} from "../../data/site-visit.ts";
import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";

import { getDatabaseClient } from "../client.ts";
import { deleteObjectFile, readObjectFile } from "../object-storage.server.ts";
import { employees, users } from "../schema/employee.ts";
import { fileMetadata } from "../schema/documents.ts";
import { locations, positions, publicHolidays } from "../schema/master-data.ts";
import { leaveRequests } from "../schema/leave.ts";
import { appSettings } from "../schema/organisation.ts";
import { timeAway } from "../schema/time-away.ts";
import { auditEvents } from "../schema/system.ts";
import { hrIndependentReviewAssignments } from "../schema/hr-independent-review.ts";
import {
  attendanceCorrections,
  attendancePolicies,
  attendancePunchEvents,
  attendanceRecords,
  attendanceExceptionCases,
  siteVisitRequests,
} from "../schema/time.ts";
import { notifications } from "../schema/system.ts";
import type { AuditActorContext } from "./master-data.repository.server.ts";
import {
  actorIsIndependentHrReviewer,
  assignIndependentHrReviewer,
  assignedIndependentHrReviewer,
  independentReviewerForHrEmployee,
} from "./independent-hr-review.repository.server.ts";

function distanceMeters(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const r = 6371000;
  const rad = (value: number) => (value * Math.PI) / 180;
  const dLat = rad(bLat - aLat);
  const dLon = rad(bLon - aLon);
  const x =
    Math.sin(dLat / 2) ** 2 + Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(dLon / 2) ** 2;
  return 2 * r * Math.asin(Math.sqrt(x));
}

function ipv4InCidr(ip: string, cidr: string): boolean {
  const normalizedIp = ip.startsWith("::ffff:") ? ip.slice(7) : ip;
  const [network, bitsText = "32"] = cidr.split("/");
  const bits = Number(bitsText);
  const asNumber = (value: string) =>
    value.split(".").reduce((total, part) => (total << 8) + Number(part), 0) >>> 0;
  if (
    !network ||
    bits < 0 ||
    bits > 32 ||
    !/^\d+\.\d+\.\d+\.\d+$/.test(normalizedIp) ||
    !/^\d+\.\d+\.\d+\.\d+$/.test(network)
  )
    return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (asNumber(normalizedIp) & mask) === (asNumber(network) & mask);
}

function validIpv4Cidr(value: string): boolean {
  const [network, bitsText = "32"] = value.trim().split("/");
  if (!network || !/^\d+\.\d+\.\d+\.\d+$/.test(network)) return false;
  const octets = network.split(".").map(Number);
  const bits = Number(bitsText);
  return (
    octets.length === 4 &&
    octets.every((part) => part >= 0 && part <= 255) &&
    bits >= 0 &&
    bits <= 32
  );
}

function zonedParts(at: Date, timeZone: string): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((item) => item.type === type)?.value ?? "00";
  return {
    date: `${part("year")}-${part("month")}-${part("day")}`,
    time: `${part("hour")}:${part("minute")}`,
  };
}

function zonedDateTimeToUtc(date: string, time: string, timeZone: string): Date {
  const [year, month, day] = date.split("-").map(Number);
  const [hour, minute] = time.split(":").map(Number);
  const desired = Date.UTC(year!, month! - 1, day!, hour!, minute!);
  let candidate = new Date(desired);
  for (let pass = 0; pass < 2; pass += 1) {
    const actual = zonedParts(candidate, timeZone);
    const [actualYear, actualMonth, actualDay] = actual.date.split("-").map(Number);
    const [actualHour, actualMinute] = actual.time.split(":").map(Number);
    const represented = Date.UTC(
      actualYear!,
      actualMonth! - 1,
      actualDay!,
      actualHour!,
      actualMinute!,
    );
    candidate = new Date(candidate.getTime() + desired - represented);
  }
  return candidate;
}

type AttendanceAdminRow = {
  employeeId: string;
  date: string;
  clockIn?: string | undefined;
  clockOut?: string | undefined;
  breakMinutes: number;
  location?: string | undefined;
  source: "Manual Entry" | "Import" | "Hardware Terminal";
};

function requireAttendanceAdmin(actor: AuditActorContext): void {
  if (actor.activeRole !== "HR" && actor.activeRole !== "Super Admin")
    throw new Error("Only HR or a Super Admin can manage attendance records.");
}

function validateAttendanceAdminRow(input: AttendanceAdminRow): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date) || Number.isNaN(Date.parse(`${input.date}T00:00Z`)))
    throw new Error("Attendance date must use YYYY-MM-DD.");
  const validTime = (value: string | undefined) =>
    value === undefined || /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
  if (!validTime(input.clockIn) || !validTime(input.clockOut))
    throw new Error("Attendance times must use HH:MM.");
  if (input.clockOut && !input.clockIn) throw new Error("Clock-in is required before clock-out.");
  if (!Number.isInteger(input.breakMinutes) || input.breakMinutes < 0 || input.breakMinutes > 360)
    throw new Error("Break minutes must be a whole number between 0 and 360.");
  if (input.location && input.location.trim().length > 300)
    throw new Error("Attendance location is too long.");
}

type AttendanceTx = Parameters<
  Parameters<ReturnType<typeof getDatabaseClient>["transaction"]>[0]
>[0];

async function lockAttendanceDate(
  tx: AttendanceTx,
  orgId: string,
  employeeId: string,
  date: string,
) {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${orgId}:${employeeId}:${date}`}, 0))`,
  );
}

const sameAttendancePunch = (left: string | null, right: string | null) =>
  left === null || right === null ? left === right : Date.parse(left) === Date.parse(right);

function manualEditResolvesCorrection(
  correction: typeof attendanceCorrections.$inferSelect,
  before: Pick<typeof attendanceRecords.$inferSelect, "clockInAt" | "clockOutAt">,
  after: Pick<typeof attendanceRecords.$inferSelect, "clockInAt" | "clockOutAt">,
) {
  const punches = [
    {
      requested: correction.proposedClockIn,
      original: correction.originalClockIn,
      before: before.clockInAt,
      after: after.clockInAt,
    },
    {
      requested: correction.proposedClockOut,
      original: correction.originalClockOut,
      before: before.clockOutAt,
      after: after.clockOutAt,
    },
  ].filter(({ requested }) => requested !== null);
  return (
    punches.some(({ before, after }) => !sameAttendancePunch(before, after)) &&
    punches.every(
      ({ requested, original, after }) =>
        after !== null &&
        (sameAttendancePunch(after, requested) || !sameAttendancePunch(after, original)),
    )
  );
}

function attendanceMetrics(
  input: AttendanceAdminRow,
  policy: typeof attendancePolicies.$inferSelect | undefined,
  timezone: string,
) {
  const clockInAt = input.clockIn
    ? zonedDateTimeToUtc(input.date, input.clockIn, timezone).toISOString()
    : null;
  let clockOutAt = input.clockOut
    ? zonedDateTimeToUtc(input.date, input.clockOut, timezone).toISOString()
    : null;
  if (clockInAt && clockOutAt && clockOutAt < clockInAt) {
    const overnight = new Date(clockOutAt);
    overnight.setUTCDate(overnight.getUTCDate() + 1);
    clockOutAt = overnight.toISOString();
  }
  const deduction =
    input.clockIn && input.clockOut
      ? attendanceBreakMinutes(
          input.clockIn,
          input.clockOut,
          input.breakMinutes,
          policy?.expectedClockIn ?? VIA_OFFICE_SCHEDULE.start,
          policy?.expectedClockOut ?? VIA_OFFICE_SCHEDULE.end,
        )
      : input.breakMinutes;
  const hours =
    clockInAt && clockOutAt
      ? Math.max(
          0,
          (new Date(clockOutAt).getTime() - new Date(clockInAt).getTime()) / 3_600_000 -
            deduction / 60,
        )
      : 0;
  const expectedIn = policy?.expectedClockIn ?? VIA_OFFICE_SCHEDULE.start;
  const expectedOut = policy?.expectedClockOut ?? VIA_OFFICE_SCHEDULE.end;
  const grace = policy?.lateGraceMinutes ?? 0;
  const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
  return {
    clockInAt,
    clockOutAt,
    calculatedHours: String(Math.min(24, hours)),
    breakMinutes: deduction,
    isLate: Boolean(input.clockIn && minutes(input.clockIn) > minutes(expectedIn) + grace),
    isEarlyDeparture: Boolean(input.clockOut && minutes(input.clockOut) < minutes(expectedOut)),
    status: (input.clockIn
      ? minutes(input.clockIn) > minutes(expectedIn) + grace
        ? "Late"
        : "Present"
      : "Absent") as "Late" | "Present" | "Absent",
    expectedIn,
    expectedOut,
    ...(input.clockIn
      ? (() => {
          const flex = flexibleOfficeSchedule(
            input.clockIn,
            input.clockOut,
            Number(policy?.standardDailyHours ?? STANDARD_WORKDAY_HOURS),
            policy,
          );
          return {
            expectedIn: flex.expectedIn,
            expectedOut: flex.expectedOut,
            isLate: false,
            isEarlyDeparture: flex.isEarlyDeparture,
            breakMinutes: flex.breakMinutes,
            calculatedHours: String(flex.calculatedHours),
            status: "Present" as const,
          };
        })()
      : {}),
  };
}

export async function saveAttendanceRecordInDatabase(
  organisationId: string,
  input: AttendanceAdminRow & { recordId?: string; expectedVersion?: number },
  reason: string,
  actor: AuditActorContext,
): Promise<string> {
  requireAttendanceAdmin(actor);
  validateAttendanceAdminRow(input);
  if (reason.trim().length < 5) throw new Error("Explain why this attendance record is changing.");
  const db = getDatabaseClient();
  return db.transaction(async (tx) => {
    const [employee] = await tx
      .select({ id: employees.id, status: employees.status })
      .from(employees)
      .where(and(eq(employees.organisationId, organisationId), eq(employees.id, input.employeeId)))
      .limit(1);
    if (!employee || ["Inactive", "Archived"].includes(employee.status))
      throw new Error("Select an active employee.");
    const [settings] = await tx
      .select({
        timezone: appSettings.timezone,
        additionalSettings: appSettings.additionalSettings,
      })
      .from(appSettings)
      .where(eq(appSettings.organisationId, organisationId))
      .limit(1);
    const [policy] = await tx
      .select()
      .from(attendancePolicies)
      .where(eq(attendancePolicies.organisationId, organisationId))
      .limit(1);
    const timezone = settings?.timezone ?? "UTC";
    await lockAttendanceDate(tx, organisationId, input.employeeId, input.date);
    // The review path locks the correction before attendance. Match that order.
    const pendingCorrections =
      actor.activeRole === "Super Admin" && actor.userId && input.recordId
        ? await tx
            .select()
            .from(attendanceCorrections)
            .where(
              and(
                eq(attendanceCorrections.organisationId, organisationId),
                eq(attendanceCorrections.attendanceRecordId, input.recordId),
                eq(attendanceCorrections.employeeId, input.employeeId),
                inArray(attendanceCorrections.status, ["Pending Manager", "Pending HR"]),
                isNull(attendanceCorrections.archivedAt),
              ),
            )
            .orderBy(attendanceCorrections.id)
            .for("update")
        : [];
    const metrics = attendanceMetrics(input, policy, timezone);
    const existingRows = await tx
      .select()
      .from(attendanceRecords)
      .where(
        and(
          eq(attendanceRecords.organisationId, organisationId),
          input.recordId
            ? eq(attendanceRecords.id, input.recordId)
            : and(
                eq(attendanceRecords.employeeId, input.employeeId),
                eq(attendanceRecords.date, input.date),
              ),
        ),
      )
      .for("update");
    const existing = existingRows[0];
    if (input.recordId && (!existing || existing.archivedAt))
      throw new Error("Attendance record was not found.");
    if (existing && !input.recordId)
      throw new Error("This employee already has an attendance record for the selected date.");
    if (existing && (existing.employeeId !== input.employeeId || existing.date !== input.date))
      throw new Error("An attendance edit cannot change the employee or date.");
    if (existing && input.expectedVersion !== existing.recordVersion)
      throw new Error("Attendance has changed. Refresh and reopen the record before editing.");

    const preserveUnchangedTime = (previous: string | null | undefined, next: string | null) =>
      previous &&
      next &&
      new Date(previous).getTime() - new Date(next).getTime() >= 0 &&
      new Date(previous).getTime() - new Date(next).getTime() < 60_000
        ? previous
        : next;
    const id = input.recordId ?? randomUUID();
    const values = {
      employeeId: input.employeeId,
      date: input.date,
      expectedClockIn: metrics.expectedIn,
      expectedClockOut: metrics.expectedOut,
      clockInAt: preserveUnchangedTime(existing?.clockInAt, metrics.clockInAt),
      clockOutAt: preserveUnchangedTime(existing?.clockOutAt, metrics.clockOutAt),
      breakMinutes: metrics.breakMinutes,
      location: input.location?.trim() || null,
      // A human edit is authoritative, even if the original record came from the terminal.
      source: existing ? ("Manual Entry" as const) : input.source,
      workMode: existing?.workMode ?? "Office",
      status: existing && metrics.clockInAt ? ("Corrected" as const) : metrics.status,
      calculatedHours: metrics.calculatedHours,
      isLate: metrics.isLate,
      isEarlyDeparture: metrics.isEarlyDeparture,
      updatedAt: new Date(),
      updatedBy: actor.userId,
    };
    if (existing)
      await tx
        .update(attendanceRecords)
        .set({ ...values, recordVersion: sql`${attendanceRecords.recordVersion} + 1` })
        .where(eq(attendanceRecords.id, id));
    else
      await tx.insert(attendanceRecords).values({
        id,
        organisationId,
        ...values,
        createdBy: actor.userId!,
      } as typeof attendanceRecords.$inferInsert);
    const correction = pendingCorrections.length === 1 ? pendingCorrections[0] : undefined;
    if (
      correction &&
      existing &&
      actor.userId &&
      manualEditResolvesCorrection(correction, existing, values)
    ) {
      const self =
        actor.employeeId === correction.employeeId || actor.userId === correction.createdBy;
      const selfException =
        self &&
        canUseSelfAttendanceException({
          activeRole: actor.activeRole,
          roles: actor.roles,
          actorEmployeeId: actor.employeeId,
          requestEmployeeId: correction.employeeId,
          allowedEmployeeId: parseApprovalRoutingSettings(
            settings?.additionalSettings["approvalRouting"],
          ).selfAttendanceApproverEmployeeId,
          hrStage: correction.status === "Pending HR",
        });
      if (!self || selfException) {
        const now = new Date();
        const note = `Handled by Super Admin during a manual attendance edit: ${reason.trim()}`;
        await tx
          .update(attendanceCorrections)
          .set({
            status: "Approved",
            approvedClockIn: values.clockInAt,
            approvedClockOut: values.clockOutAt,
            hrReviewedAt: now.toISOString(),
            hrReviewedBy: actor.userId,
            hrNotes: note,
            updatedAt: now,
            updatedBy: actor.userId,
            recordVersion: correction.recordVersion + 1,
          })
          .where(eq(attendanceCorrections.id, correction.id));
        await tx.insert(auditEvents).values({
          organisationId,
          actorUserId: actor.userId,
          actorEmployeeId: actor.employeeId,
          actorDisplayName: actor.displayName,
          activeRole: actor.activeRole,
          actorRoles: actor.roles ?? [],
          action: "approve",
          module: "attendance",
          entityType: "attendance-correction",
          entityId: correction.id,
          beforeSummary: {
            status: correction.status,
            recordVersion: correction.recordVersion,
            requestedClockIn: correction.proposedClockIn,
            requestedClockOut: correction.proposedClockOut,
          },
          afterSummary: {
            status: "Approved",
            decision: "approve",
            method: "manual-attendance-edit",
            attendanceRecordId: id,
            recordVersion: correction.recordVersion + 1,
            appliedClockIn: values.clockInAt,
            appliedClockOut: values.clockOutAt,
            ...(selfException ? { selfApprovalException: true } : {}),
          },
          reason: note,
          riskLevel: "High",
        });
        const [recipient] = await tx
          .select({ id: users.id })
          .from(users)
          .where(
            and(
              eq(users.organisationId, organisationId),
              eq(users.employeeId, correction.employeeId),
              eq(users.status, "Active"),
              isNull(users.archivedAt),
            ),
          )
          .limit(1);
        if (recipient) {
          const notice = {
            title: "Attendance correction approved",
            message: `${actor.displayName} updated your attendance and approved the correction. Open it to see the recorded times.`,
            link: {
              entityType: "attendance-correction",
              entityId: correction.id,
              path: `/staff/request-detail/Attendance%20corrections/${correction.id}`,
            },
            updatedBy: actor.userId,
          };
          // The status trigger already sent a generic receipt. Use its exact row so
          // the employee sees one decision notification, with a link to the correction.
          const [receipt] = await tx
            .update(notifications)
            .set({
              ...notice,
              updatedAt: now,
              recordVersion: sql`${notifications.recordVersion} + 1`,
            })
            .where(
              and(
                eq(notifications.organisationId, organisationId),
                eq(notifications.recipientUserId, recipient.id),
                eq(notifications.type, "workflow.request_update"),
                sql`${notifications.deduplicationKey} = 'workflow-status:attendance_corrections:' || ${correction.id}::text || ':' || txid_current() || ':Approved'`,
              ),
            )
            .returning({ id: notifications.id });
          if (!receipt)
            await tx
              .insert(notifications)
              .values({
                ...notice,
                organisationId,
                recipientUserId: recipient.id,
                type: "attendance.correction",
                priority: "Normal",
                createdBy: actor.userId,
                deduplicationKey: `attendance-correction-${correction.id}-manual-edit-approved`,
              })
              .onConflictDoNothing();
        }
      }
    }
    await tx.insert(auditEvents).values({
      organisationId,
      actorUserId: actor.userId,
      actorEmployeeId: actor.employeeId,
      actorDisplayName: actor.displayName,
      activeRole: actor.activeRole,
      actorRoles: actor.roles ?? [],
      action: existing ? "update" : "create",
      module: "attendance",
      entityType: "attendance-record",
      entityId: id,
      beforeSummary: existing
        ? {
            employeeId: existing.employeeId,
            date: existing.date,
            status: existing.status,
            clockInAt: existing.clockInAt,
            clockOutAt: existing.clockOutAt,
            calculatedHours: existing.calculatedHours,
            source: existing.source,
          }
        : undefined,
      afterSummary: {
        employeeId: input.employeeId,
        date: input.date,
        status: values.status,
        clockInAt: values.clockInAt,
        clockOutAt: values.clockOutAt,
        calculatedHours: values.calculatedHours,
        source: values.source,
      },
      reason: reason.trim(),
      riskLevel: "High",
    } as typeof auditEvents.$inferInsert);
    return id;
  });
}

export async function importAttendanceRecordsInDatabase(
  organisationId: string,
  rows: AttendanceAdminRow[],
  reason: string,
  actor: AuditActorContext,
): Promise<string[]> {
  requireAttendanceAdmin(actor);
  if (!rows.length || rows.length > 1000)
    throw new Error("Import between 1 and 1,000 attendance rows.");
  rows.forEach(validateAttendanceAdminRow);
  const keys = rows.map((row) => `${row.employeeId}:${row.date}`);
  if (new Set(keys).size !== keys.length)
    throw new Error("The import contains duplicate employee dates.");
  const db = getDatabaseClient();
  return db.transaction(async (tx) => {
    const employeeIds = [...new Set(rows.map((row) => row.employeeId))];
    const validEmployees = await tx
      .select({ id: employees.id })
      .from(employees)
      .where(and(eq(employees.organisationId, organisationId), inArray(employees.id, employeeIds)));
    if (validEmployees.length !== employeeIds.length)
      throw new Error("The import contains an invalid employee.");
    const conflicts = await tx
      .select({ employeeId: attendanceRecords.employeeId, date: attendanceRecords.date })
      .from(attendanceRecords)
      .where(
        and(
          eq(attendanceRecords.organisationId, organisationId),
          or(
            ...rows.map((row) =>
              and(
                eq(attendanceRecords.employeeId, row.employeeId),
                eq(attendanceRecords.date, row.date),
              ),
            ),
          ),
        ),
      )
      .for("update");
    if (conflicts.length) throw new Error(`Attendance already exists for ${conflicts[0]!.date}.`);
    const [settings] = await tx
      .select({ timezone: appSettings.timezone })
      .from(appSettings)
      .where(eq(appSettings.organisationId, organisationId))
      .limit(1);
    const [policy] = await tx
      .select()
      .from(attendancePolicies)
      .where(eq(attendancePolicies.organisationId, organisationId))
      .limit(1);
    const ids = rows.map(() => randomUUID());
    await tx.insert(attendanceRecords).values(
      rows.map((row, index) => {
        const metrics = attendanceMetrics(row, policy, settings?.timezone ?? "UTC");
        return {
          id: ids[index]!,
          organisationId,
          employeeId: row.employeeId,
          date: row.date,
          expectedClockIn: metrics.expectedIn,
          expectedClockOut: metrics.expectedOut,
          clockInAt: metrics.clockInAt,
          clockOutAt: metrics.clockOutAt,
          breakMinutes: metrics.breakMinutes,
          location: row.location?.trim() || null,
          source: "Import" as const,
          workMode: "Office",
          status: metrics.status,
          calculatedHours: metrics.calculatedHours,
          isLate: metrics.isLate,
          isEarlyDeparture: metrics.isEarlyDeparture,
          createdBy: actor.userId!,
          updatedBy: actor.userId!,
        };
      }),
    );
    await tx.insert(auditEvents).values({
      organisationId,
      actorUserId: actor.userId,
      actorEmployeeId: actor.employeeId,
      actorDisplayName: actor.displayName,
      activeRole: actor.activeRole,
      actorRoles: actor.roles ?? [],
      action: "import",
      module: "attendance",
      entityType: "attendance-record",
      entityId: randomUUID(),
      afterSummary: { count: rows.length, recordIds: ids },
      reason: reason.trim() || "Validated attendance CSV import",
      riskLevel: "High",
    } as typeof auditEvents.$inferInsert);
    return ids;
  });
}

export async function exportAttendanceRecordsFromDatabase(
  organisationId: string,
  date: string,
  actor: AuditActorContext,
  employeeIds?: string[],
) {
  requireAttendanceAdmin(actor);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("Select a valid attendance date.");
  const db = getDatabaseClient();
  const storedRows = await db
    .select({
      employeeId: employees.id,
      employeeNumber: employees.employeeNumber,
      employeeName: employees.preferredName,
      date: attendanceRecords.date,
      status: attendanceRecords.status,
      clockInAt: attendanceRecords.clockInAt,
      clockOutAt: attendanceRecords.clockOutAt,
      breakMinutes: attendanceRecords.breakMinutes,
      calculatedHours: attendanceRecords.calculatedHours,
      location: attendanceRecords.location,
      source: attendanceRecords.source,
      workMode: attendanceRecords.workMode,
    })
    .from(attendanceRecords)
    .innerJoin(employees, eq(employees.id, attendanceRecords.employeeId))
    .where(
      and(
        eq(attendanceRecords.organisationId, organisationId),
        eq(attendanceRecords.date, date),
        ...(employeeIds
          ? [employeeIds.length ? inArray(attendanceRecords.employeeId, employeeIds) : sql`false`]
          : []),
      ),
    )
    .orderBy(employees.preferredName);
  // Export the same saved evidence shown in attendance, irrespective of eligibility.
  const people = await db
    .select({
      id: employees.id,
      employeeNumber: employees.employeeNumber,
      name: employees.preferredName,
    })
    .from(employees)
    .where(eq(employees.organisationId, organisationId));
  const rows: Array<
    (typeof storedRows)[number] & { creditedHours?: number; officeExceptionLabel?: string }
  > = [...storedRows];
  for (const credit of await officeCredits(
    organisationId,
    employeeIds ?? people.map((p) => p.id),
    date,
    date,
  )) {
    const index = rows.findIndex((r) => r.employeeId === credit.employeeId);
    const person = people.find((p) => p.id === credit.employeeId);
    const row = {
      ...(rows[index] ?? {
        employeeId: credit.employeeId,
        employeeNumber: person?.employeeNumber ?? "",
        employeeName: person?.name ?? "",
        date,
        clockInAt: null,
        clockOutAt: null,
        breakMinutes: 0,
        location: null,
        source: "Manual Entry" as const,
        workMode: null,
      }),
      status: "Present" as const,
      calculatedHours: String(credit.hours),
      creditedHours: credit.hours,
      officeExceptionLabel: credit.label,
    };
    if (index >= 0) rows[index] = row;
    else rows.push(row);
  }
  await db.insert(auditEvents).values({
    organisationId,
    actorUserId: actor.userId,
    actorEmployeeId: actor.employeeId,
    actorDisplayName: actor.displayName,
    activeRole: actor.activeRole,
    actorRoles: actor.roles ?? [],
    action: "export",
    module: "attendance",
    entityType: "attendance-record",
    entityId: randomUUID(),
    afterSummary: { date, recordCount: rows.length },
    reason: `Exported attendance records for ${date}`,
    riskLevel: "Medium",
  } as typeof auditEvents.$inferInsert);
  return rows;
}

export async function configureAttendanceOfficeInDatabase(
  organisationId: string,
  input: {
    locationId: string;
    latitude: number;
    longitude: number;
    accuracyMeters: number;
    radiusMeters: number;
  },
  reason: string,
  actor: AuditActorContext,
) {
  requireAttendanceAdmin(actor);
  if (
    !Number.isFinite(input.latitude) ||
    input.latitude < -90 ||
    input.latitude > 90 ||
    !Number.isFinite(input.longitude) ||
    input.longitude < -180 ||
    input.longitude > 180 ||
    !Number.isFinite(input.accuracyMeters) ||
    input.accuracyMeters < 0
  )
    throw new Error("A valid current office location is required.");
  if (
    !Number.isInteger(input.radiusMeters) ||
    input.radiusMeters < 25 ||
    input.radiusMeters > 10_000
  )
    throw new Error("Office radius must be between 25 and 10,000 metres.");
  const db = getDatabaseClient();
  return db.transaction(async (tx) => {
    const [policy] = await tx
      .select({ maximumAccuracy: attendancePolicies.maximumLocationAccuracyMeters })
      .from(attendancePolicies)
      .where(eq(attendancePolicies.organisationId, organisationId))
      .limit(1);
    if (policy && input.accuracyMeters > policy.maximumAccuracy)
      throw new Error(
        `Office location accuracy must be ${policy.maximumAccuracy} metres or better.`,
      );
    const [existing] = await tx
      .select()
      .from(locations)
      .where(and(eq(locations.organisationId, organisationId), eq(locations.id, input.locationId)))
      .for("update")
      .limit(1);
    if (!existing || !existing.isActive) throw new Error("Select an active VIA office location.");
    if (existing.isClockInSite && reason.trim().length < 5)
      throw new Error("Explain why the existing office attendance boundary is changing.");
    reason = reason.trim() || "Office attendance location configured";
    const [updated] = await tx
      .update(locations)
      .set({
        latitude: input.latitude,
        longitude: input.longitude,
        radiusMeters: input.radiusMeters,
        isClockInSite: true,
        updatedAt: new Date(),
        updatedBy: actor.userId,
        recordVersion: sql`${locations.recordVersion} + 1`,
      })
      .where(and(eq(locations.organisationId, organisationId), eq(locations.id, input.locationId)))
      .returning();
    await tx.insert(auditEvents).values({
      organisationId,
      actorUserId: actor.userId,
      actorEmployeeId: actor.employeeId,
      actorDisplayName: actor.displayName,
      activeRole: actor.activeRole,
      actorRoles: actor.roles ?? [],
      action: "configure-office-geofence",
      module: "attendance",
      entityType: "location",
      entityId: input.locationId,
      beforeSummary: {
        latitude: existing.latitude,
        longitude: existing.longitude,
        radiusMeters: existing.radiusMeters,
        isClockInSite: existing.isClockInSite,
      },
      afterSummary: {
        latitude: input.latitude,
        longitude: input.longitude,
        accuracyMeters: input.accuracyMeters,
        radiusMeters: input.radiusMeters,
        isClockInSite: true,
      },
      reason: reason.trim(),
      riskLevel: "High",
    } as typeof auditEvents.$inferInsert);
    return updated!;
  });
}

export async function captureAttendancePunchInDatabase(
  organisationId: string,
  input: {
    employeeId: string;
    direction: "in" | "out";
    returnFromSiteVisit?: boolean;
    returnFromTimeAwayId?: string;
    latitude: number;
    longitude: number;
    accuracyMeters: number;
    locationId?: string;
    clientIp: string;
  },
  actor: AuditActorContext,
): Promise<string> {
  if (!actor.employeeId || actor.employeeId !== input.employeeId)
    throw new Error("You can only record your own attendance.");
  if (input.returnFromSiteVisit && input.returnFromTimeAwayId)
    throw new Error("Choose one return action.");
  if (
    !Number.isFinite(input.latitude) ||
    !Number.isFinite(input.longitude) ||
    input.accuracyMeters < 0
  )
    throw new Error("A valid current location is required.");
  const db = getDatabaseClient();
  const at = new Date();
  const now = at.toISOString();
  return db.transaction(async (tx) => {
    const [employee] = await tx
      .select({ id: employees.id })
      .from(employees)
      .where(and(eq(employees.organisationId, organisationId), eq(employees.id, input.employeeId)))
      .limit(1);
    if (!employee) throw new Error("Employee not found.");
    const [policy] = await tx
      .select()
      .from(attendancePolicies)
      .where(eq(attendancePolicies.organisationId, organisationId))
      .limit(1);
    const [settings] = await tx
      .select({ timezone: appSettings.timezone, additional: appSettings.additionalSettings })
      .from(appSettings)
      .where(eq(appSettings.organisationId, organisationId))
      .limit(1);
    const date = zonedParts(at, settings?.timezone ?? "UTC").date;
    if (
      !isAttendanceTracked(readAttendanceTracking(settings?.additional), input.employeeId, date)
    ) {
      throw new Error("Biometric attendance is not required. Record your work in My timesheet.");
    }
    if (policy && input.accuracyMeters > policy.maximumLocationAccuracyMeters)
      throw new Error(
        `Location accuracy must be within ${policy.maximumLocationAccuracyMeters} metres.`,
      );
    const enforceNetwork = process.env["VIA_HR_ATTENDANCE_NETWORK_ENFORCEMENT"] === "true";
    const approvedNetwork = Boolean(
      policy?.approvedNetworkCidrs.some((cidr) => ipv4InCidr(input.clientIp, cidr)),
    );
    if (enforceNetwork && (!policy?.approvedNetworkCidrs.length || !approvedNetwork))
      throw new Error("Attendance must be recorded from an approved VIA office network.");
    const sites = await tx
      .select({
        id: locations.id,
        latitude: locations.latitude,
        longitude: locations.longitude,
        radiusMeters: locations.radiusMeters,
        timezone: locations.timezone,
      })
      .from(locations)
      .where(
        and(
          eq(locations.organisationId, organisationId),
          eq(locations.isClockInSite, true),
          eq(locations.isActive, true),
        ),
      );
    const site = input.locationId
      ? sites.find((item) => item.id === input.locationId)
      : sites.find(
          (item) =>
            item.latitude !== null &&
            item.longitude !== null &&
            item.radiusMeters !== null &&
            distanceMeters(input.latitude, input.longitude, item.latitude, item.longitude) <=
              item.radiusMeters + input.accuracyMeters,
        );
    if (
      !site ||
      site.latitude === null ||
      site.longitude === null ||
      site.radiusMeters === null ||
      distanceMeters(input.latitude, input.longitude, site.latitude, site.longitude) >
        site.radiusMeters + input.accuracyMeters
    )
      throw new Error("Attendance can only be recorded inside a configured office location.");
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${organisationId}:${input.employeeId}:${date}`}, 0))`,
    );
    const [existing] = await tx
      .select()
      .from(attendanceRecords)
      .where(
        and(
          eq(attendanceRecords.organisationId, organisationId),
          eq(attendanceRecords.employeeId, input.employeeId),
          eq(attendanceRecords.date, date),
        ),
      )
      .for("update")
      .limit(1);
    const id = existing?.id ?? randomUUID();
    const officialTimes = hasOfficialAttendanceTimes(existing);
    if (officialTimes && !input.returnFromSiteVisit && !input.returnFromTimeAwayId)
      throw new Error(
        "This day's official attendance is already set. Ask HR if a time needs to change.",
      );
    let confirmedTimeAwayId = input.returnFromTimeAwayId;
    if (input.returnFromTimeAwayId) {
      if (input.direction !== "in") throw new Error("A return to office must be a clock-in.");
      const [away] = await tx
        .select()
        .from(timeAway)
        .where(
          and(
            eq(timeAway.id, input.returnFromTimeAwayId),
            eq(timeAway.organisationId, organisationId),
            eq(timeAway.employeeId, input.employeeId),
            eq(timeAway.date, date),
            inArray(timeAway.status, ["Pending HR", "Approved"]),
            isNull(timeAway.archivedAt),
          ),
        )
        .for("update")
        .limit(1);
      if (!away) throw new Error("No current time-away request is awaiting your return.");
      if (zonedParts(at, settings?.timezone ?? "UTC").time <= away.startTime)
        throw new Error("Confirm your return after the recorded departure time.");
      if (
        existing &&
        (protectsAttendanceFromAutomation(existing) ||
          !["Web", "Hardware Terminal", "Multiple Sources"].includes(existing.source))
      )
        throw new Error("This attendance record needs HR review before a return is added.");
      const [priorReturn] = await tx
        .select({ id: auditEvents.id })
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.organisationId, organisationId),
            eq(auditEvents.entityType, "time-away"),
            eq(auditEvents.entityId, away.id),
            eq(auditEvents.action, "time-away-return"),
          ),
        )
        .limit(1);
      if (priorReturn) throw new Error("Your return to office is already recorded.");
      if (existing?.clockOutAt) {
        const priorOut = zonedParts(new Date(existing.clockOutAt), settings?.timezone ?? "UTC");
        if (
          priorOut.date !== date ||
          priorOut.time < away.startTime ||
          priorOut.time > away.endTime
        )
          throw new Error("Attendance has already closed. Ask HR for a correction.");
      }
      // A departure thumb inside the time-away window is not the final exit.
      if (existing?.clockInAt)
        await tx
          .update(attendanceRecords)
          .set({
            clockOutAt: null,
            calculatedHours: "0",
            source: existing.source === "Hardware Terminal" ? "Multiple Sources" : existing.source,
            updatedAt: new Date(),
            updatedBy: actor.userId,
          })
          .where(eq(attendanceRecords.id, id));
      // With no earlier office thumb, the verified return is the first clock-in.
    }
    if (
      input.direction === "in" &&
      !input.returnFromSiteVisit &&
      !confirmedTimeAwayId &&
      !existing?.clockInAt
    ) {
      const [away] = await tx
        .select({ id: timeAway.id })
        .from(timeAway)
        .where(
          and(
            eq(timeAway.organisationId, organisationId),
            eq(timeAway.employeeId, input.employeeId),
            eq(timeAway.date, date),
            inArray(timeAway.status, ["Pending HR", "Approved"]),
            isNull(timeAway.archivedAt),
            sql`${timeAway.startTime} < ${zonedParts(at, settings?.timezone ?? "UTC").time}`,
          ),
        )
        .orderBy(desc(timeAway.startTime))
        .limit(1);
      if (away) {
        const [priorReturn] = await tx
          .select({ id: auditEvents.id })
          .from(auditEvents)
          .where(
            and(
              eq(auditEvents.organisationId, organisationId),
              eq(auditEvents.entityType, "time-away"),
              eq(auditEvents.entityId, away.id),
              eq(auditEvents.action, "time-away-return"),
            ),
          )
          .limit(1);
        if (!priorReturn) confirmedTimeAwayId = away.id;
      }
    }
    if (input.returnFromSiteVisit) {
      if (input.direction !== "in" || existing?.clockOutAt)
        throw new Error("Attendance has already closed. Ask HR for a correction.");
      const activeVisits = await tx
        .select()
        .from(siteVisitRequests)
        .where(
          and(
            eq(siteVisitRequests.organisationId, organisationId),
            eq(siteVisitRequests.employeeId, input.employeeId),
            eq(siteVisitRequests.date, date),
            inArray(siteVisitRequests.status, ["Pending HR", "Approved"]),
          ),
        );
      const activeVisit = activeVisits.find(
        (visit) =>
          !visit.details.finishedAt &&
          !visit.details.returnedAt &&
          at >
            zonedDateTimeToUtc(
              visit.date,
              visit.startTime,
              site.timezone || settings?.timezone || "UTC",
            ),
      );
      if (!activeVisit) throw new Error("No active site visit is awaiting your return.");
      if (activeVisit.origin === "Office" && !existing?.clockInAt)
        throw new Error(
          "An office-origin visit requires the original office clock-in. Ask HR for a correction.",
        );
      await tx
        .update(siteVisitRequests)
        .set({
          details: { ...activeVisit.details, returnedAt: now },
          updatedAt: new Date(),
          updatedBy: actor.userId,
        })
        .where(eq(siteVisitRequests.id, activeVisit.id));
      if (existing?.source === "Site Visit Auto" && !protectsAttendanceFromAutomation(existing))
        await tx
          .update(attendanceRecords)
          .set({ source: "Multiple Sources", updatedAt: new Date(), updatedBy: actor.userId })
          .where(eq(attendanceRecords.id, id));
      // Record an additional verified IN punch, without replacing the day's first clock-in.
    }
    if (
      input.direction === "in" &&
      !(
        (input.returnFromSiteVisit || input.returnFromTimeAwayId) &&
        (existing?.clockInAt || officialTimes)
      )
    ) {
      if (existing?.clockInAt) throw new Error("You are already clocked in today.");
      const leave = await tx
        .select({
          isHalfDay: leaveRequests.isHalfDay,
          policySnapshot: leaveRequests.policySnapshot,
        })
        .from(leaveRequests)
        .where(
          and(
            eq(leaveRequests.organisationId, organisationId),
            eq(leaveRequests.employeeId, input.employeeId),
            inArray(leaveRequests.status, [...EFFECTIVE_LEAVE_STATUSES]),
            isNull(leaveRequests.archivedAt),
            sql`${date} BETWEEN ${leaveRequests.startDate} AND ${leaveRequests.endDate}`,
          ),
        );
      if (
        leave
          .filter(
            (item) =>
              isAbsenceLeave(item) && approvedLeaveSnapshotIncludesDate(item.policySnapshot, date),
          )
          .reduce((sum, item) => sum + (item.isHalfDay ? 0.5 : 1), 0) >= 1
      )
        throw new Error(
          "You are on approved leave today. Ask HR to update the leave if you have returned early.",
        );
      if (existing)
        await tx
          .update(attendanceRecords)
          .set({
            clockInAt: now,
            locationId: site.id,
            capturedLatitude: input.latitude,
            capturedLongitude: input.longitude,
            capturedAccuracyMeters: input.accuracyMeters,
            source: existing.source === "Hardware Terminal" ? "Multiple Sources" : existing.source,
            status: "Present",
            updatedAt: new Date(),
            updatedBy: actor.userId,
          })
          .where(eq(attendanceRecords.id, id));
      else
        await tx.insert(attendanceRecords).values({
          id,
          organisationId,
          employeeId: input.employeeId,
          date,
          locationId: site.id,
          capturedLatitude: input.latitude,
          capturedLongitude: input.longitude,
          capturedAccuracyMeters: input.accuracyMeters,
          clockInAt: now,
          source: "Web",
          ...(() => {
            const flex = flexibleOfficeSchedule(
              zonedParts(at, settings?.timezone ?? "UTC").time,
              null,
              Number(policy?.standardDailyHours ?? STANDARD_WORKDAY_HOURS),
              policy,
            );
            return {
              expectedClockIn: flex.expectedIn,
              expectedClockOut: flex.expectedOut,
              breakMinutes: 0,
              isLate: false,
            };
          })(),
          status: "Present",
          createdBy: actor.userId,
          updatedBy: actor.userId,
        } as typeof attendanceRecords.$inferInsert);
    } else if (input.direction === "out") {
      if (!existing?.clockInAt) throw new Error("Clock in before clocking out.");
      if (existing.clockOutAt) throw new Error("You are already clocked out today.");
      await tx
        .update(attendanceRecords)
        .set({
          clockOutAt: now,
          clockOutLocationId: site.id,
          clockOutCapturedLatitude: input.latitude,
          clockOutCapturedLongitude: input.longitude,
          clockOutCapturedAccuracyMeters: input.accuracyMeters,
          source: existing.source === "Hardware Terminal" ? "Multiple Sources" : existing.source,
          ...(() => {
            const flex = flexibleOfficeSchedule(
              zonedParts(new Date(existing.clockInAt!), settings?.timezone ?? "UTC").time,
              zonedParts(at, settings?.timezone ?? "UTC").time,
              Number(policy?.standardDailyHours ?? STANDARD_WORKDAY_HOURS),
              policy,
            );
            return {
              expectedClockIn: flex.expectedIn,
              expectedClockOut: flex.expectedOut,
              breakMinutes: flex.breakMinutes,
              calculatedHours: String(flex.calculatedHours),
              isEarlyDeparture: flex.isEarlyDeparture,
              isLate: false,
              status: "Present" as const,
            };
          })(),
          updatedAt: new Date(),
          updatedBy: actor.userId,
        })
        .where(eq(attendanceRecords.id, id));
    }
    await tx.insert(auditEvents).values({
      organisationId,
      actorUserId: actor.userId,
      actorEmployeeId: actor.employeeId,
      actorDisplayName: actor.displayName,
      activeRole: actor.activeRole ?? null,
      actorRoles: actor.roles ?? [],
      action: confirmedTimeAwayId
        ? "time-away-return"
        : input.returnFromSiteVisit
          ? "site-visit-return"
          : `clock-${input.direction}`,
      module: "attendance",
      entityType: confirmedTimeAwayId ? "time-away" : "attendance-record",
      entityId: confirmedTimeAwayId ?? id,
      afterSummary: {
        date,
        attendanceRecordId: id,
        locationId: site.id,
        latitude: input.latitude,
        longitude: input.longitude,
      },
      reason: confirmedTimeAwayId
        ? input.returnFromTimeAwayId
          ? "Employee confirmed return from time away using office location verification"
          : "First verified office clock-in after recorded time away"
        : input.returnFromSiteVisit
          ? "Employee confirmed return using office location verification"
          : `Recorded office clock ${input.direction}`,
      riskLevel: "Medium",
    } as typeof auditEvents.$inferInsert);
    await tx.insert(attendancePunchEvents).values({
      id: randomUUID(),
      organisationId,
      attendanceRecordId: id,
      employeeId: input.employeeId,
      direction: input.direction,
      occurredAt: now,
      locationId: site.id,
      latitude: input.latitude,
      longitude: input.longitude,
      accuracyMeters: input.accuracyMeters,
      clientIp: input.clientIp,
      networkVerified: enforceNetwork ? approvedNetwork : true,
      createdBy: actor.userId!,
    });
    return id;
  });
}

export async function requestAttendanceCorrectionInDatabase(
  organisationId: string,
  input: {
    attendanceRecordId?: string;
    employeeId?: string;
    date?: string;
    proposedClockIn?: string;
    proposedClockOut?: string;
    explanation: string;
    evidenceFileId?: string;
  },
  actor: AuditActorContext,
): Promise<string> {
  if (!actor.employeeId) throw new Error("A verified employee is required.");
  if (input.explanation.trim().length < 5) throw new Error("Explain the attendance correction.");
  const db = getDatabaseClient();
  const id = randomUUID();
  await db.transaction(async (tx) => {
    const independentReviewer = await independentReviewerForHrEmployee(
      organisationId,
      actor.employeeId!,
      tx,
    );
    const [requester] = await tx
      .select({
        lineManagerId: employees.lineManagerId,
        positionName: positions.name,
      })
      .from(employees)
      .innerJoin(positions, eq(positions.id, employees.positionId))
      .where(
        and(
          eq(employees.organisationId, organisationId),
          eq(employees.id, actor.employeeId!),
          inArray(employees.status, ["Active", "Probation", "Notice"]),
          isNull(employees.archivedAt),
        ),
      )
      .limit(1);
    if (!requester) throw new Error("An active employee profile is required.");
    const managerlessExecutive = correctionNeedsDirectHrReview(
      requester.positionName,
      requester.lineManagerId,
    );
    let record: typeof attendanceRecords.$inferSelect | undefined;
    if (input.attendanceRecordId) {
      [record] = await tx
        .select()
        .from(attendanceRecords)
        .where(
          and(
            eq(attendanceRecords.organisationId, organisationId),
            eq(attendanceRecords.id, input.attendanceRecordId),
            eq(attendanceRecords.employeeId, actor.employeeId!),
          ),
        )
        .limit(1);
      if (record) await lockAttendanceDate(tx, organisationId, actor.employeeId!, record.date);
    } else {
      if (!input.employeeId || !input.date)
        throw new Error("The employee and missing attendance date are required.");
      if (input.employeeId !== actor.employeeId)
        throw new Error("Employees can request corrections only for their own attendance.");
      await lockAttendanceDate(tx, organisationId, input.employeeId, input.date);
      // A completely missing record is still a full punch correction, not the HR-only shortcut.
      if (!independentReviewer && !managerlessExecutive)
        await requireEmployeeSupervisor(tx, organisationId, actor.employeeId!, true);
      const [[employee], [settings], [policy]] = await Promise.all([
        tx
          .select({
            id: employees.id,
            locationId: employees.locationId,
            status: employees.status,
            startDate: employees.startDate,
          })
          .from(employees)
          .where(
            and(eq(employees.organisationId, organisationId), eq(employees.id, actor.employeeId!)),
          )
          .limit(1),
        tx
          .select({ timezone: appSettings.timezone, workingDays: appSettings.workingDays })
          .from(appSettings)
          .where(eq(appSettings.organisationId, organisationId))
          .limit(1),
        tx
          .select()
          .from(attendancePolicies)
          .where(eq(attendancePolicies.organisationId, organisationId))
          .limit(1),
      ]);
      if (!employee || ["Inactive", "Archived"].includes(employee.status))
        throw new Error("An active employee profile is required.");
      if (input.date < employee.startDate)
        throw new Error("Attendance cannot be entered before the employee's start date.");
      if (!policy) throw new Error("Attendance settings are not configured.");
      const timezone = settings?.timezone ?? "UTC";
      const workingDays = settings?.workingDays ?? [1, 2, 3, 4, 5];
      const today = zonedParts(new Date(), timezone).date;
      if (input.date > today) throw new Error("Future attendance cannot be corrected.");
      const dayOfWeek = new Date(`${input.date}T12:00:00.000Z`).getUTCDay();
      if (!workingDays.includes(dayOfWeek))
        throw new Error("Rest days cannot be changed through a punch correction.");
      const holidayScope = employee.locationId
        ? or(isNull(publicHolidays.locationId), eq(publicHolidays.locationId, employee.locationId))
        : isNull(publicHolidays.locationId);
      const [[holiday], approvedLeave] = await Promise.all([
        tx
          .select({ id: publicHolidays.id })
          .from(publicHolidays)
          .where(
            and(
              eq(publicHolidays.organisationId, organisationId),
              eq(publicHolidays.holidayDate, input.date),
              eq(publicHolidays.isActive, true),
              isNull(publicHolidays.archivedAt),
              holidayScope,
            ),
          )
          .limit(1),
        tx
          .select({
            isHalfDay: leaveRequests.isHalfDay,
            policySnapshot: leaveRequests.policySnapshot,
          })
          .from(leaveRequests)
          .where(
            and(
              eq(leaveRequests.organisationId, organisationId),
              eq(leaveRequests.employeeId, actor.employeeId!),
              inArray(leaveRequests.status, [...EFFECTIVE_LEAVE_STATUSES]),
              isNull(leaveRequests.archivedAt),
              sql`${leaveRequests.startDate} <= ${input.date}`,
              sql`${leaveRequests.endDate} >= ${input.date}`,
            ),
          ),
      ]);
      if (holiday) throw new Error("Public holidays cannot be changed through a punch correction.");
      if (
        approvedLeave
          .filter(
            (leave) =>
              isAbsenceLeave(leave) &&
              approvedLeaveSnapshotIncludesDate(leave.policySnapshot, input.date!),
          )
          .reduce((sum, leave) => sum + (leave.isHalfDay ? 0.5 : 1), 0) >= 1
      )
        throw new Error("Approved leave days cannot be changed through a punch correction.");
      [record] = await tx
        .insert(attendanceRecords)
        .values({
          organisationId,
          employeeId: actor.employeeId!,
          date: input.date,
          expectedClockIn: policy.expectedClockIn,
          expectedClockOut: policy.expectedClockOut,
          breakMinutes: policy.defaultBreakMinutes,
          source: "Manual Entry",
          workMode: "Office",
          status: "Absent",
          calculatedHours: "0",
          isLate: false,
          isEarlyDeparture: false,
          createdBy: actor.userId,
          updatedBy: actor.userId,
        } as typeof attendanceRecords.$inferInsert)
        .onConflictDoNothing()
        .returning();
      if (!record)
        [record] = await tx
          .select()
          .from(attendanceRecords)
          .where(
            and(
              eq(attendanceRecords.organisationId, organisationId),
              eq(attendanceRecords.employeeId, actor.employeeId!),
              eq(attendanceRecords.date, input.date),
            ),
          )
          .limit(1);
    }
    if (!record) throw new Error("Attendance record not found.");
    // Serialize submissions for the same record, including double taps from a phone.
    await tx.execute(sql`SELECT id FROM attendance_records WHERE id=${record.id}::uuid FOR UPDATE`);
    const [currentRecord] = await tx
      .select()
      .from(attendanceRecords)
      .where(eq(attendanceRecords.id, record.id))
      .limit(1);
    record = currentRecord!;
    const [pendingCorrection] = await tx
      .select({ id: attendanceCorrections.id })
      .from(attendanceCorrections)
      .where(
        and(
          eq(attendanceCorrections.attendanceRecordId, record.id),
          inArray(attendanceCorrections.status, ["Pending Manager", "Pending HR"]),
          isNull(attendanceCorrections.archivedAt),
        ),
      )
      .limit(1);
    if (pendingCorrection) throw new Error("A correction is already pending for this record.");
    // Historical, voluntarily reported work can be reviewed even before biometric tracking
    // became mandatory. This creates no absence for other untracked days and still needs approval.
    if (["On Leave", "Holiday", "Rest Day"].includes(record.status))
      throw new Error(`${record.status} days cannot be changed through a punch correction.`);
    if (!input.proposedClockIn && !input.proposedClockOut)
      throw new Error("Enter at least one corrected attendance time.");
    if (!record.clockOutAt && !input.proposedClockOut)
      throw new Error("Enter the missed clock-out time.");
    const [settings] = await tx
      .select({ timezone: appSettings.timezone })
      .from(appSettings)
      .where(eq(appSettings.organisationId, organisationId))
      .limit(1);
    const timezone = settings?.timezone ?? "UTC";
    const localTimePattern = /^([01]\d|2[0-3]):[0-5]\d$/;
    const clockOutOnly =
      !!record.clockInAt &&
      !record.clockOutAt &&
      !!input.proposedClockOut &&
      record.date < zonedParts(new Date(), timezone).date &&
      (!input.proposedClockIn ||
        input.proposedClockIn === zonedParts(new Date(record.clockInAt), timezone).time ||
        input.proposedClockIn === record.clockInAt);
    if (!clockOutOnly && !independentReviewer && !managerlessExecutive)
      await requireEmployeeSupervisor(tx, organisationId, actor.employeeId!, true);
    let executiveAttendanceReviewer: { employeeId: string; userId: string } | null = null;
    if (managerlessExecutive && !independentReviewer && !clockOutOnly) {
      const reviewerEmployeeId = (await getApprovalRoutingSettingsInDatabase(organisationId, tx))
        .managerlessExecutiveAttendanceReviewerEmployeeId;
      if (reviewerEmployeeId) {
        if (reviewerEmployeeId === actor.employeeId)
          throw new Error(
            "You cannot review your own attendance correction. Ask the administrator to change the reviewer.",
          );
        const [reviewer] = await tx
          .select({ employeeId: employees.id, userId: users.id })
          .from(employees)
          .innerJoin(
            users,
            and(
              eq(users.organisationId, organisationId),
              eq(users.employeeId, employees.id),
              eq(users.status, "Active"),
              isNull(users.archivedAt),
            ),
          )
          .where(
            and(
              eq(employees.organisationId, organisationId),
              eq(employees.id, reviewerEmployeeId),
              eq(employees.status, "Active"),
              isNull(employees.archivedAt),
            ),
          )
          .limit(1);
        if (!reviewer)
          throw new Error(
            "The configured attendance reviewer is unavailable. Ask the administrator to choose an active reviewer.",
          );
        executiveAttendanceReviewer = reviewer;
      }
    }
    const proposedClockIn = clockOutOnly
      ? record.clockInAt!
      : input.proposedClockIn
        ? localTimePattern.test(input.proposedClockIn)
          ? zonedDateTimeToUtc(record.date, input.proposedClockIn, timezone).toISOString()
          : input.proposedClockIn
        : undefined;
    let proposedClockOut = input.proposedClockOut
      ? localTimePattern.test(input.proposedClockOut)
        ? zonedDateTimeToUtc(record.date, input.proposedClockOut, timezone).toISOString()
        : input.proposedClockOut
      : undefined;
    if (proposedClockIn && proposedClockOut && proposedClockOut < proposedClockIn) {
      if (!localTimePattern.test(input.proposedClockOut ?? ""))
        throw new Error("Clock-out cannot be before clock-in.");
      const overnight = new Date(proposedClockOut);
      overnight.setUTCDate(overnight.getUTCDate() + 1);
      proposedClockOut = overnight.toISOString();
    }
    const followingDate = new Date(`${record.date}T12:00:00.000Z`);
    followingDate.setUTCDate(followingDate.getUTCDate() + 1);
    const allowedClockOutDates = [record.date, followingDate.toISOString().slice(0, 10)];
    for (const [kind, proposed] of [
      ["in", proposedClockIn],
      ["out", proposedClockOut],
    ].filter((item): item is [string, string] => Boolean(item[1]))) {
      const proposedAt = new Date(proposed);
      if (Number.isNaN(proposedAt.getTime()) || proposedAt.getTime() > Date.now())
        throw new Error("Corrected attendance times must be valid and cannot be in the future.");
      const proposedDate = zonedParts(proposedAt, timezone).date;
      if (
        (kind === "in" && proposedDate !== record.date) ||
        (kind === "out" && !allowedClockOutDates.includes(proposedDate))
      )
        throw new Error("Corrected times must fall on the attendance record date.");
    }
    if (input.evidenceFileId) {
      const [evidence] = await tx
        .select({ ownerEntityId: fileMetadata.ownerEntityId })
        .from(fileMetadata)
        .where(
          and(
            eq(fileMetadata.organisationId, organisationId),
            eq(fileMetadata.id, input.evidenceFileId),
          ),
        )
        .limit(1);
      if (!evidence || evidence.ownerEntityId !== actor.employeeId)
        throw new Error("The correction evidence does not belong to you.");
    }
    await tx.insert(attendanceCorrections).values({
      id,
      organisationId,
      attendanceRecordId: record.id,
      employeeId: actor.employeeId!,
      correctionType: clockOutOnly ? "Missed Sign-out" : "Punch Correction",
      originalClockIn: record.clockInAt,
      originalClockOut: record.clockOutAt,
      originalStatus: record.status,
      proposedClockIn,
      proposedClockOut,
      explanation: input.explanation.trim(),
      evidenceFileId: input.evidenceFileId,
      status:
        clockOutOnly || independentReviewer || managerlessExecutive
          ? "Pending HR"
          : "Pending Manager",
      createdBy: actor.userId,
      updatedBy: actor.userId,
    } as typeof attendanceCorrections.$inferInsert);
    if (independentReviewer || executiveAttendanceReviewer) {
      const assignedReviewer = independentReviewer ?? executiveAttendanceReviewer!;
      await assignIndependentHrReviewer(
        organisationId,
        "Attendance Correction",
        id,
        actor.employeeId!,
        assignedReviewer.employeeId,
        actor.userId,
        tx,
      );
      await tx
        .insert(notifications)
        .values({
          organisationId,
          recipientUserId: assignedReviewer.userId,
          type: "attendance.correction_submitted",
          title: "Attendance correction awaiting your review",
          message:
            "You are the assigned reviewer. Check the original and proposed attendance times.",
          priority: "Normal",
          status: "Unread",
          deduplicationKey: `attendance-assigned-${id}-${assignedReviewer.userId}`,
          link: {
            entityType: "attendance-correction",
            entityId: id,
            path: "/staff/attendance/corrections",
          },
          createdBy: actor.userId,
          updatedBy: actor.userId,
        } as typeof notifications.$inferInsert)
        .onConflictDoNothing();
    } else if (clockOutOnly || managerlessExecutive)
      await tx.execute(sql`INSERT INTO notifications
      (organisation_id,recipient_user_id,type,title,message,priority,deduplication_key,link,created_by,updated_by)
      SELECT ${organisationId}::uuid,u.id,'attendance.correction_submitted',
        ${clockOutOnly ? "Clock-out awaiting HR approval" : "Attendance correction awaiting HR approval"},
        ${
          clockOutOnly
            ? "An employee submitted a missing clock-out time. Review the original punch and proposed time."
            : "A supervisor-free executive submitted an attendance correction. Review the original and proposed times."
        },
        'Normal','attendance-correction-review-' || ${id} || '-' || u.id,
        jsonb_build_object('entityType','attendance-correction','entityId',${id}::text,'path','/staff/attendance/corrections'),
        ${actor.userId}::uuid,${actor.userId}::uuid
      FROM users u JOIN user_roles ur ON ur.user_id=u.id AND ur.organisation_id=u.organisation_id
      JOIN roles r ON r.id=ur.role_id
      WHERE u.organisation_id=${organisationId}::uuid AND u.status='Active' AND u.archived_at IS NULL
        AND u.employee_id<>${actor.employeeId}::uuid AND r.code='HR'
      ON CONFLICT DO NOTHING`);
    await tx.insert(auditEvents).values({
      organisationId,
      actorUserId: actor.userId,
      actorEmployeeId: actor.employeeId,
      actorDisplayName: actor.displayName,
      activeRole: actor.activeRole ?? null,
      actorRoles: actor.roles ?? [],
      action: "request-correction",
      module: "attendance",
      entityType: "attendance-correction",
      entityId: id,
      afterSummary: { attendanceRecordId: record.id },
      reason: input.explanation.trim(),
      riskLevel: "High",
    } as typeof auditEvents.$inferInsert);
  });
  return id;
}

export async function decideAttendanceCorrectionInDatabase(
  organisationId: string,
  correctionId: string,
  decision: "approve" | "reject",
  notes: string | undefined,
  actor: AuditActorContext,
  expectedVersion: number,
  approvedTimes: { clockIn?: string; clockOut?: string } = {},
  override?: DelegatedApproval,
): Promise<void> {
  if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1)
    throw new Error("Refresh the correction before making a decision.");
  const db = getDatabaseClient();
  await db.transaction(async (tx) => {
    const [correction] = await tx
      .select()
      .from(attendanceCorrections)
      .where(
        and(
          eq(attendanceCorrections.organisationId, organisationId),
          eq(attendanceCorrections.id, correctionId),
          isNull(attendanceCorrections.archivedAt),
        ),
      )
      .limit(1)
      .for("update");
    if (!correction) throw new Error("Attendance correction not found.");
    if (
      correction.recordVersion !== expectedVersion ||
      ["Approved", "Rejected"].includes(correction.status)
    )
      throw new Error(
        "This correction has changed or already been decided. Refresh and review the latest version.",
      );
    const [employee] = await tx
      .select({ lineManagerId: employees.lineManagerId })
      .from(employees)
      .where(eq(employees.id, correction.employeeId))
      .limit(1);
    const managerStage = correction.status === "Pending Manager";
    const hrStage = correction.status === "Pending HR";
    const assignedReviewer = await assignedIndependentHrReviewer(
      organisationId,
      "Attendance Correction",
      correctionId,
      correction.employeeId,
      tx,
    );
    const independentReview = actorIsIndependentHrReviewer(
      actor,
      correction.employeeId,
      assignedReviewer,
    );
    const hrStandIn =
      managerStage &&
      actor.activeRole === "HR" &&
      actor.employeeId === employee?.lineManagerId &&
      actor.employeeId !== correction.employeeId;
    const selfAttendanceException =
      !!override &&
      !!actor.userId &&
      decision === "approve" &&
      hrStage &&
      actor.activeRole === "Super Admin" &&
      actor.employeeId === correction.employeeId &&
      canUseSelfAttendanceException({
        activeRole: actor.activeRole,
        roles: actor.roles,
        actorEmployeeId: actor.employeeId,
        requestEmployeeId: correction.employeeId,
        allowedEmployeeId: (await getApprovalRoutingSettingsInDatabase(organisationId, tx))
          .selfAttendanceApproverEmployeeId,
        hrStage,
      });
    const delegated = verifyDelegatedApproval({
      role: actor.activeRole,
      override,
      comment: notes,
      recordVersion: correction.recordVersion,
      pending: managerStage || hrStage,
      self: correction.employeeId === actor.employeeId || correction.createdBy === actor.userId,
      selfAttendanceException,
    });
    const onBehalfOf = delegated
      ? await delegatedReviewer(
          tx,
          organisationId,
          managerStage ? "Line Manager" : "HR",
          managerStage ? employee?.lineManagerId : assignedReviewer?.employeeId,
          managerStage,
        )
      : undefined;
    if (
      !delegated &&
      ((managerStage &&
        !hrStandIn &&
        (actor.activeRole !== "Line Manager" || actor.employeeId !== employee?.lineManagerId)) ||
        (hrStage && (assignedReviewer ? !independentReview : actor.activeRole !== "HR")) ||
        (!managerStage && !hrStage))
    )
      throw new Error("You are not the assigned correction approver.");
    if (actor.employeeId === correction.employeeId && !selfAttendanceException)
      throw new Error("You cannot approve your own attendance correction.");
    const timesAdjusted = Boolean(approvedTimes.clockIn || approvedTimes.clockOut);
    for (const value of [approvedTimes.clockIn, approvedTimes.clockOut]) {
      if (value && !/^([01]\d|2[0-3]):[0-5]\d$/.test(value))
        throw new Error("Enter an approved time in 24-hour HH:mm format.");
    }
    if (
      timesAdjusted &&
      (decision !== "approve" || actor.activeRole !== "HR" || (managerStage && !hrStandIn))
    )
      throw new Error("Only HR can adjust times while finalising a correction.");
    if (timesAdjusted && (notes?.trim().length ?? 0) < 3)
      throw new Error("Explain why HR changed the requested time.");
    if (decision === "reject" && !notes?.trim())
      throw new Error("Explain why the correction is rejected.");
    let appliedClockInAt: string | null = null;
    let appliedClockOutAt: string | null = null;
    if (decision === "reject") {
      await tx
        .update(attendanceCorrections)
        .set({
          status: "Rejected",
          ...(managerStage
            ? {
                managerNotes: notes?.trim(),
                managerReviewedBy: actor.userId,
                managerReviewedAt: new Date().toISOString(),
              }
            : {
                hrNotes: notes?.trim(),
                hrReviewedBy: actor.userId,
                hrReviewedAt: new Date().toISOString(),
              }),
          updatedAt: new Date(),
          updatedBy: actor.userId,
          recordVersion: sql`${attendanceCorrections.recordVersion} + 1`,
        })
        .where(eq(attendanceCorrections.id, correctionId));
    } else if (managerStage && !hrStandIn) {
      await tx
        .update(attendanceCorrections)
        .set({
          status: "Pending HR",
          managerNotes: notes?.trim(),
          managerReviewedBy: actor.userId,
          managerReviewedAt: new Date().toISOString(),
          updatedAt: new Date(),
          updatedBy: actor.userId,
          recordVersion: sql`${attendanceCorrections.recordVersion} + 1`,
        })
        .where(eq(attendanceCorrections.id, correctionId));
    } else {
      const [record] = await tx
        .select()
        .from(attendanceRecords)
        .where(
          and(
            eq(attendanceRecords.organisationId, organisationId),
            eq(attendanceRecords.id, correction.attendanceRecordId),
          ),
        )
        .for("update")
        .limit(1);
      if (!record)
        throw new Error("The attendance record linked to this correction was not found.");
      if (
        record.archivedAt ||
        record.employeeId !== correction.employeeId ||
        !sameAttendancePunch(record.clockInAt, correction.originalClockIn) ||
        !sameAttendancePunch(record.clockOutAt, correction.originalClockOut) ||
        record.status !== correction.originalStatus
      ) {
        throw new Error(
          "Attendance has changed since this correction was requested. Reject this request and ask the employee to submit an updated correction.",
        );
      }
      const [[settings], [policy]] = await Promise.all([
        tx
          .select({ timezone: appSettings.timezone })
          .from(appSettings)
          .where(eq(appSettings.organisationId, organisationId))
          .limit(1),
        tx
          .select({
            expectedClockIn: attendancePolicies.expectedClockIn,
            expectedClockOut: attendancePolicies.expectedClockOut,
            lateGraceMinutes: attendancePolicies.lateGraceMinutes,
            defaultBreakMinutes: attendancePolicies.defaultBreakMinutes,
            breakStart: attendancePolicies.breakStart,
            standardDailyHours: attendancePolicies.standardDailyHours,
          })
          .from(attendancePolicies)
          .where(eq(attendancePolicies.organisationId, organisationId))
          .limit(1),
      ]);
      const timezone = settings?.timezone ?? "UTC";
      const requestedClockIn = correction.proposedClockIn ?? correction.originalClockIn;
      const requestedClockOut = correction.proposedClockOut ?? correction.originalClockOut;
      const clockInAt = approvedTimes.clockIn
        ? zonedDateTimeToUtc(record.date, approvedTimes.clockIn, timezone).toISOString()
        : requestedClockIn;
      let clockOutAt = approvedTimes.clockOut
        ? zonedDateTimeToUtc(record.date, approvedTimes.clockOut, timezone).toISOString()
        : requestedClockOut;
      if (approvedTimes.clockOut && clockInAt && clockOutAt && clockOutAt <= clockInAt) {
        const overnight = new Date(clockOutAt);
        overnight.setUTCDate(overnight.getUTCDate() + 1);
        clockOutAt = overnight.toISOString();
      }
      if (clockInAt && clockOutAt) {
        const duration = new Date(clockOutAt).getTime() - new Date(clockInAt).getTime();
        if (duration <= 0 || duration > 24 * 60 * 60 * 1000)
          throw new Error("The approved clock-out must follow clock-in within 24 hours.");
      }
      appliedClockInAt = clockInAt;
      appliedClockOutAt = clockOutAt;
      for (const [kind, value] of [
        ["in", clockInAt],
        ["out", clockOutAt],
      ] as const) {
        if (!value) continue;
        const at = new Date(value);
        const localDate = zonedParts(at, timezone).date;
        const nextDate = new Date(`${record.date}T12:00:00.000Z`);
        nextDate.setUTCDate(nextDate.getUTCDate() + 1);
        if (
          Number.isNaN(at.getTime()) ||
          at.getTime() > Date.now() ||
          (kind === "in" && localDate !== record.date) ||
          (kind === "out" &&
            ![record.date, nextDate.toISOString().slice(0, 10)].includes(localDate))
        )
          throw new Error(
            "Approved times must fall on the attendance day and not be in the future.",
          );
      }
      const localClockIn = clockInAt ? zonedParts(new Date(clockInAt), timezone).time : null;
      const localClockOut = clockOutAt ? zonedParts(new Date(clockOutAt), timezone).time : null;
      const expectedClockIn =
        record.expectedClockIn ?? policy?.expectedClockIn ?? VIA_OFFICE_SCHEDULE.start;
      const expectedClockOut =
        record.expectedClockOut ?? policy?.expectedClockOut ?? VIA_OFFICE_SCHEDULE.end;
      const deduction =
        localClockIn && localClockOut
          ? attendanceBreakMinutes(
              localClockIn,
              localClockOut,
              expectedClockIn === VIA_OFFICE_SCHEDULE.start &&
                expectedClockOut === VIA_OFFICE_SCHEDULE.end
                ? (policy?.defaultBreakMinutes ?? 60)
                : record.breakMinutes,
              expectedClockIn,
              expectedClockOut,
            )
          : record.breakMinutes;
      const hours =
        clockInAt && clockOutAt
          ? Math.max(
              0,
              Math.min(
                24,
                (new Date(clockOutAt).getTime() - new Date(clockInAt).getTime()) / 3_600_000 -
                  deduction / 60,
              ),
            )
          : 0;
      const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
      const isLate = Boolean(
        localClockIn &&
        minutes(localClockIn) > minutes(expectedClockIn) + (policy?.lateGraceMinutes ?? 0),
      );
      const isEarlyDeparture = Boolean(
        localClockOut && minutes(localClockOut) < minutes(expectedClockOut),
      );
      await tx
        .update(attendanceRecords)
        .set({
          clockInAt,
          clockOutAt,
          breakMinutes: deduction,
          calculatedHours: String(hours),
          isLate,
          isEarlyDeparture,
          status: "Corrected",
          ...(localClockIn && record.source !== "Site Visit Auto"
            ? (() => {
                const flex = flexibleOfficeSchedule(
                  localClockIn,
                  localClockOut,
                  Number(policy?.standardDailyHours ?? STANDARD_WORKDAY_HOURS),
                  policy,
                );
                return {
                  expectedClockIn: flex.expectedIn,
                  expectedClockOut: flex.expectedOut,
                  breakMinutes: flex.breakMinutes,
                  calculatedHours: String(flex.calculatedHours),
                  isEarlyDeparture: flex.isEarlyDeparture,
                  isLate: false,
                };
              })()
            : {}),
          updatedAt: new Date(),
          updatedBy: actor.userId,
          recordVersion: sql`${attendanceRecords.recordVersion} + 1`,
        })
        .where(eq(attendanceRecords.id, correction.attendanceRecordId));
      await tx
        .update(attendanceCorrections)
        .set({
          status: "Approved",
          approvedClockIn: clockInAt,
          approvedClockOut: clockOutAt,
          ...(hrStandIn
            ? {
                managerNotes: notes?.trim(),
                managerReviewedBy: actor.userId,
                managerReviewedAt: new Date().toISOString(),
              }
            : {}),
          hrNotes: notes?.trim(),
          hrReviewedBy: actor.userId,
          hrReviewedAt: new Date().toISOString(),
          updatedAt: new Date(),
          updatedBy: actor.userId,
          recordVersion: sql`${attendanceCorrections.recordVersion} + 1`,
        })
        .where(eq(attendanceCorrections.id, correctionId));
      if (
        correction.correctionType === "Missed Sign-out" &&
        correction.originalClockIn &&
        !correction.originalClockOut &&
        clockOutAt &&
        record.workMode === "Office" &&
        ["Hardware Terminal", "Multiple Sources"].includes(record.source)
      ) {
        const [completed] = await tx
          .select({ calculatedHours: attendanceRecords.calculatedHours })
          .from(attendanceRecords)
          .where(eq(attendanceRecords.id, record.id))
          .limit(1);
        if (completed) {
          await reconcileApprovedLeaveForOfficeWorkDayInDatabase(tx, {
            organisationId,
            employeeId: correction.employeeId,
            date: record.date,
            attendanceRecordId: record.id,
            observedWorkHours: Number(completed.calculatedHours),
            expectedWorkHours: Number(policy?.standardDailyHours ?? STANDARD_WORKDAY_HOURS),
            explicitOut: false,
            hrApprovedCorrection: true,
          });
        }
      }
    }
    await tx.insert(auditEvents).values({
      organisationId,
      actorUserId: actor.userId,
      actorEmployeeId: actor.employeeId,
      actorDisplayName: actor.displayName,
      activeRole: actor.activeRole ?? null,
      actorRoles: actor.roles ?? [],
      action: decision,
      module: "attendance",
      entityType: "attendance-correction",
      entityId: correctionId,
      beforeSummary: {
        status: correction.status,
        recordVersion: correction.recordVersion,
        requestedClockIn: correction.proposedClockIn,
        requestedClockOut: correction.proposedClockOut,
      },
      afterSummary: {
        stage: correction.status,
        decision,
        ...(onBehalfOf ? { onBehalfOf } : {}),
        ...(selfAttendanceException ? { selfApprovalException: true } : {}),
        status:
          decision === "reject"
            ? "Rejected"
            : managerStage && !hrStandIn
              ? "Pending HR"
              : "Approved",
        ...(hrStandIn ? { hrStandIn: true } : {}),
        recordVersion: correction.recordVersion + 1,
        ...(decision === "approve" && (hrStage || hrStandIn)
          ? {
              appliedClockIn: appliedClockInAt,
              appliedClockOut: appliedClockOutAt,
              hrAdjustedTimes: timesAdjusted,
            }
          : {}),
      },
      reason: notes?.trim() ?? "Attendance correction decision",
      riskLevel: "High",
    } as typeof auditEvents.$inferInsert);
    const [employeeUser] = await tx
      .select({ id: users.id })
      .from(users)
      .where(
        and(eq(users.organisationId, organisationId), eq(users.employeeId, correction.employeeId)),
      )
      .limit(1);
    if (employeeUser)
      await tx
        .insert(notifications)
        .values({
          organisationId,
          recipientUserId: employeeUser.id,
          type: "attendance.correction",
          title:
            decision === "reject"
              ? "Attendance correction declined"
              : managerStage && !hrStandIn
                ? "Attendance correction sent to HR"
                : "Attendance correction approved",
          message:
            notes?.trim() ||
            (managerStage && !hrStandIn
              ? "Your supervisor approved the request. HR will complete the review."
              : `Your attendance correction was ${decision === "approve" ? "approved" : "declined"}.`),
          priority: decision === "reject" ? "High" : "Normal",
          deduplicationKey: `attendance-correction-${correctionId}-${correction.status}-${decision}`,
          link: {
            entityType: "attendance-correction",
            entityId: correctionId,
            path: "/staff/me/attendance",
          },
          createdBy: actor.userId!,
          updatedBy: actor.userId!,
        } as typeof notifications.$inferInsert)
        .onConflictDoNothing();
  });
}

export async function readAttendanceCorrectionEvidenceInDatabase(
  organisationId: string,
  correctionId: string,
  actor: AuditActorContext,
  reason: string,
) {
  const db = getDatabaseClient();
  const [row] = await db
    .select({
      evidenceFileId: attendanceCorrections.evidenceFileId,
      employeeId: attendanceCorrections.employeeId,
      lineManagerId: employees.lineManagerId,
    })
    .from(attendanceCorrections)
    .innerJoin(employees, eq(employees.id, attendanceCorrections.employeeId))
    .where(
      and(
        eq(attendanceCorrections.organisationId, organisationId),
        eq(attendanceCorrections.id, correctionId),
      ),
    )
    .limit(1);
  if (!row?.evidenceFileId) throw new Error("No evidence is attached to this correction.");
  const [independentAssignment] = await db
    .select({
      reviewerEmployeeId: hrIndependentReviewAssignments.reviewerEmployeeId,
    })
    .from(hrIndependentReviewAssignments)
    .where(
      and(
        eq(hrIndependentReviewAssignments.organisationId, organisationId),
        eq(hrIndependentReviewAssignments.module, "Attendance Correction"),
        eq(hrIndependentReviewAssignments.requestId, correctionId),
        isNull(hrIndependentReviewAssignments.archivedAt),
      ),
    )
    .limit(1);
  const permitted =
    actor.employeeId === row.employeeId ||
    (actor.activeRole !== "Super Admin" &&
      actor.employeeId === independentAssignment?.reviewerEmployeeId) ||
    actor.employeeId === row.lineManagerId ||
    actor.activeRole === "HR" ||
    actor.activeRole === "Super Admin";
  if (!permitted) throw new Error("You do not have permission to open this attendance evidence.");
  return readObjectFile(organisationId, row.evidenceFileId, actor, reason);
}

export async function deleteUnattachedAttendanceEvidenceInDatabase(
  organisationId: string,
  fileId: string,
  actor: AuditActorContext,
): Promise<void> {
  if (!actor.employeeId) throw new Error("A verified employee is required.");
  const db = getDatabaseClient();
  const [settings] = await db
    .select({ timezone: appSettings.timezone })
    .from(appSettings)
    .where(eq(appSettings.organisationId, organisationId))
    .limit(1);
  const timezone = settings?.timezone ?? "UTC";
  const [file] = await db
    .select({ ownerEntityId: fileMetadata.ownerEntityId })
    .from(fileMetadata)
    .where(and(eq(fileMetadata.organisationId, organisationId), eq(fileMetadata.id, fileId)))
    .limit(1);
  if (!file || file.ownerEntityId !== actor.employeeId)
    throw new Error("The evidence file does not belong to you.");
  const [attached] = await db
    .select({ id: attendanceCorrections.id })
    .from(attendanceCorrections)
    .where(
      and(
        eq(attendanceCorrections.organisationId, organisationId),
        eq(attendanceCorrections.evidenceFileId, fileId),
      ),
    )
    .limit(1);
  if (attached) throw new Error("Evidence attached to a correction cannot be removed here.");
  await deleteObjectFile(
    organisationId,
    fileId,
    actor,
    "Attendance correction submission did not complete",
  );
}

export async function requestSiteVisitInDatabase(
  organisationId: string,
  input: {
    employeeId: string;
    date: string;
    startTime: string;
    endTime: string;
    origin: "Office" | "Home";
    destination: string;
    purpose: string;
    projectId?: string;
    returnPlan?: SiteVisitReturnPlan;
    expectedReturnTime?: string;
  },
  actor: AuditActorContext,
): Promise<string> {
  if (!actor.employeeId || actor.employeeId !== input.employeeId)
    throw new Error("You can only request your own site visit.");
  const details: SiteVisitDetails = input.returnPlan
    ? {
        returnPlan: input.returnPlan,
        ...(input.returnPlan === "Time" && input.expectedReturnTime
          ? { expectedReturnTime: input.expectedReturnTime }
          : {}),
      }
    : {};
  validateSiteVisitPlan(input.startTime, details);
  const attendanceEnd = input.returnPlan ? "17:00" : input.endTime;
  if (
    !/^([01]\d|2[0-3]):[0-5]\d$/.test(input.startTime) ||
    !/^([01]\d|2[0-3]):[0-5]\d$/.test(input.endTime) ||
    input.startTime >= attendanceEnd
  )
    throw new Error("Enter a valid site-visit start and end time.");
  if (input.destination.trim().length < 3 || input.purpose.trim().length < 5)
    throw new Error("Enter the visit destination and business purpose.");
  const db = getDatabaseClient();
  const id = randomUUID();
  await db.transaction(async (tx) => {
    const [employee] = await tx
      .select({
        id: employees.id,
        lineManagerId: employees.lineManagerId,
        locationId: employees.locationId,
      })
      .from(employees)
      .where(
        and(
          eq(employees.organisationId, organisationId),
          eq(employees.id, input.employeeId),
          inArray(employees.status, ["Active", "Probation", "Notice"]),
        ),
      )
      .limit(1);
    if (!employee) throw new Error("The employee is not active.");
    const [office] = await tx
      .select({ timezone: locations.timezone })
      .from(locations)
      .where(
        and(eq(locations.id, employee.locationId), eq(locations.organisationId, organisationId)),
      )
      .limit(1);
    const [settings] = await tx
      .select({ timezone: appSettings.timezone })
      .from(appSettings)
      .where(eq(appSettings.organisationId, organisationId))
      .limit(1);
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(input.date) ||
      input.date < zonedParts(new Date(), office?.timezone || settings?.timezone || "UTC").date
    )
      throw new Error(
        "Site visits cannot be requested for a past date. Ask HR for an attendance correction.",
      );
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${organisationId}:${input.employeeId}:${input.date}`}, 0))`,
    );
    const [existingVisit] = await tx
      .select({ id: siteVisitRequests.id })
      .from(siteVisitRequests)
      .where(
        and(
          eq(siteVisitRequests.organisationId, organisationId),
          eq(siteVisitRequests.employeeId, input.employeeId),
          eq(siteVisitRequests.date, input.date),
          isNull(siteVisitRequests.archivedAt),
          inArray(siteVisitRequests.status, ["Pending HR", "Approved", "Completed"]),
        ),
      )
      .limit(1);
    if (existingVisit)
      throw new Error(
        "A quick visit is already recorded for this day. Ask HR to record any additional duty so attendance hours remain accurate.",
      );
    await tx.insert(siteVisitRequests).values({
      id,
      organisationId,
      employeeId: input.employeeId,
      date: input.date,
      startTime: input.startTime,
      endTime: attendanceEnd,
      details,
      origin: input.origin,
      destination: input.destination.trim(),
      purpose: input.purpose.trim(),
      projectId: input.projectId,
      status: "Pending HR",
      requestedAt: new Date().toISOString(),
      createdBy: actor.userId!,
      updatedBy: actor.userId!,
    } as typeof siteVisitRequests.$inferInsert);
    const independentReviewer = await independentReviewerForHrEmployee(
      organisationId,
      input.employeeId,
      tx,
    );
    if (independentReviewer)
      await assignIndependentHrReviewer(
        organisationId,
        "Visit",
        id,
        input.employeeId,
        independentReviewer.employeeId,
        actor.userId,
        tx,
      );
    const hrUsers = independentReviewer
      ? [{ id: independentReviewer.userId }]
      : await tx
          .select({ id: users.id })
          .from(users)
          .where(
            and(
              eq(users.organisationId, organisationId),
              eq(users.status, "Active"),
              sql`EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = ${users.id} AND ur.organisation_id = ${organisationId} AND r.code='HR')`,
            ),
          );
    for (const hr of hrUsers) {
      if (hr.id === actor.userId) continue;
      await tx
        .insert(notifications)
        .values({
          organisationId,
          recipientUserId: hr.id,
          type: "attendance.site_visit",
          title: independentReviewer
            ? "Site visit needs your review"
            : "Site visit awaiting review",
          message: `${actor.displayName} requested a ${input.origin.toLowerCase()}-origin site visit to ${input.destination.trim()}.`,
          priority: "Normal",
          deduplicationKey: `site-visit-review-${id}`,
          link: {
            entityType: "site-visit",
            entityId: id,
            path: independentReviewer
              ? `/staff/independent-visit-reviews#review=${id}`
              : `/staff/attendance#section=site-visits&visit=${id}`,
          },
          createdBy: actor.userId!,
          updatedBy: actor.userId!,
        } as typeof notifications.$inferInsert)
        .onConflictDoNothing();
    }
    if (independentReviewer) {
      const [reviewerPerson] = await tx
        .select({ name: employees.legalName })
        .from(employees)
        .where(
          and(
            eq(employees.organisationId, organisationId),
            eq(employees.id, independentReviewer.employeeId),
          ),
        )
        .limit(1);
      await tx
        .insert(notifications)
        .values({
          organisationId,
          recipientUserId: actor.userId!,
          type: "attendance.site_visit",
          title: "Your site visit is awaiting review",
          message: `${reviewerPerson?.name ?? "Your assigned reviewer"} will review your visit to ${input.destination.trim()}.`,
          priority: "Normal",
          deduplicationKey: `site-visit-receipt-${id}`,
          link: { entityType: "site-visit", entityId: id, path: "/staff/me/attendance" },
          createdBy: actor.userId!,
          updatedBy: actor.userId!,
        } as typeof notifications.$inferInsert)
        .onConflictDoNothing();
    }
    if (employee.lineManagerId) {
      const [manager] = await tx
        .select({ id: users.id })
        .from(users)
        .where(
          and(
            eq(users.organisationId, organisationId),
            eq(users.employeeId, employee.lineManagerId),
            eq(users.status, "Active"),
          ),
        )
        .limit(1);
      if (manager && !hrUsers.some((user) => user.id === manager.id)) {
        await tx
          .insert(notifications)
          .values({
            organisationId,
            recipientUserId: manager.id,
            type: "attendance.site_visit",
            title: "Team member going on a site visit",
            message: `${actor.displayName}: ${input.destination.trim()}, ${input.date} from ${input.startTime}. Awaiting HR confirmation; no approval action is required from you.`,
            priority: "Normal",
            deduplicationKey: `site-visit-manager-${id}`,
            link: { entityType: "site-visit", entityId: id, path: "/staff" },
            createdBy: actor.userId!,
            updatedBy: actor.userId!,
          } as typeof notifications.$inferInsert)
          .onConflictDoNothing();
      }
    }
    await tx.insert(auditEvents).values({
      organisationId,
      actorUserId: actor.userId,
      actorEmployeeId: actor.employeeId,
      actorDisplayName: actor.displayName,
      activeRole: actor.activeRole,
      actorRoles: actor.roles ?? [],
      action: "submit",
      module: "attendance",
      entityType: "site-visit",
      entityId: id,
      afterSummary: {
        date: input.date,
        origin: input.origin,
        destination: input.destination.trim(),
      },
      reason: input.purpose.trim(),
      riskLevel: "Medium",
    } as typeof auditEvents.$inferInsert);
  });
  return id;
}

export async function updateSiteVisitProgressInDatabase(
  organisationId: string,
  visitId: string,
  input: { action: "finish" | "extend"; endTime?: string | undefined; reason?: string | undefined },
  actor: AuditActorContext,
  at = new Date(),
): Promise<void> {
  const db = getDatabaseClient();
  await db.transaction(async (tx) => {
    const [visit] = await tx
      .select()
      .from(siteVisitRequests)
      .where(
        and(
          eq(siteVisitRequests.id, visitId),
          eq(siteVisitRequests.organisationId, organisationId),
          eq(siteVisitRequests.employeeId, actor.employeeId!),
          isNull(siteVisitRequests.archivedAt),
        ),
      )
      .for("update")
      .limit(1);
    if (!visit || !["Pending HR", "Approved"].includes(visit.status))
      throw new Error(
        "This visit cannot be updated. Ask HR for an attendance correction if it has closed.",
      );
    if (!visit.details.returnPlan || visit.details.finishedAt || visit.details.returnedAt)
      throw new Error("This visit has already ended or uses the previous scheduled-visit flow.");
    const [employee] = await tx
      .select({ timezone: locations.timezone })
      .from(employees)
      .leftJoin(locations, eq(locations.id, employees.locationId))
      .where(and(eq(employees.id, visit.employeeId), eq(employees.organisationId, organisationId)))
      .limit(1);
    const [settings] = await tx
      .select({ timezone: appSettings.timezone })
      .from(appSettings)
      .where(eq(appSettings.organisationId, organisationId))
      .limit(1);
    const local = zonedParts(at, employee?.timezone || settings?.timezone || "UTC");
    if (local.date !== visit.date || local.time < visit.startTime)
      throw new Error("Update the visit on its date, after it starts.");
    const details = { ...visit.details };
    if (input.action === "finish") {
      details.finishedAt = at.toISOString();
    } else {
      if (
        !input.endTime ||
        !/^([01]\d|2[0-3]):[0-5]\d$/.test(input.endTime) ||
        input.endTime <= visit.endTime ||
        input.endTime <= local.time ||
        (input.reason?.trim().length ?? 0) < 5
      )
        throw new Error("Choose a later finish time and explain the extension.");
      if (details.extension?.status === "Pending")
        throw new Error("An extension is already awaiting HR confirmation.");
      details.extension = {
        endTime: input.endTime,
        reason: input.reason!.trim(),
        status: "Pending",
        requestedAt: at.toISOString(),
      };
      const [savedAssignment] = await tx
        .select({ id: hrIndependentReviewAssignments.id })
        .from(hrIndependentReviewAssignments)
        .where(
          and(
            eq(hrIndependentReviewAssignments.organisationId, organisationId),
            eq(hrIndependentReviewAssignments.module, "Visit"),
            eq(hrIndependentReviewAssignments.requestId, visitId),
            isNull(hrIndependentReviewAssignments.archivedAt),
          ),
        )
        .limit(1);
      let independentReviewer: { employeeId: string; userId: string } | null = null;
      let reviewerUnavailable = false;
      if (savedAssignment) {
        try {
          independentReviewer = await assignedIndependentHrReviewer(
            organisationId,
            "Visit",
            visitId,
            visit.employeeId,
            tx,
          );
          if (!independentReviewer)
            throw new Error(
              "This visit has an invalid reviewer assignment. Ask an administrator to correct it.",
            );
        } catch (error) {
          if (!(error instanceof Error) || !/inactive|no longer active/.test(error.message))
            throw error;
          reviewerUnavailable = true;
        }
      } else {
        independentReviewer = await independentReviewerForHrEmployee(
          organisationId,
          visit.employeeId,
          tx,
        );
      }
      if (independentReviewer)
        await assignIndependentHrReviewer(
          organisationId,
          "Visit",
          visitId,
          visit.employeeId,
          independentReviewer.employeeId,
          actor.userId,
          tx,
        );
      const reviewers = reviewerUnavailable
        ? []
        : independentReviewer
          ? [{ id: independentReviewer.userId }]
          : await tx
              .select({ id: users.id })
              .from(users)
              .where(
                and(
                  eq(users.organisationId, organisationId),
                  eq(users.status, "Active"),
                  sql`EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id=ur.role_id WHERE ur.user_id=${users.id} AND ur.organisation_id=${organisationId} AND r.code='HR')`,
                ),
              );
      for (const reviewer of reviewers) {
        if (reviewer.id === actor.userId) continue;
        await tx
          .insert(notifications)
          .values({
            organisationId,
            recipientUserId: reviewer.id,
            type: "attendance.site_visit",
            title: "Site visit extension awaiting review",
            message: `${actor.displayName} requested duty until ${input.endTime}: ${input.reason!.trim()}. This does not approve overtime.`,
            priority: "Normal",
            deduplicationKey: `site-visit-extension-${visitId}-${at.toISOString()}`,
            link: {
              entityType: "site-visit",
              entityId: visitId,
              path: independentReviewer
                ? `/staff/independent-visit-reviews#review=${visitId}`
                : `/staff/attendance#section=site-visits&visit=${visitId}`,
            },
            createdBy: actor.userId!,
            updatedBy: actor.userId!,
          } as typeof notifications.$inferInsert)
          .onConflictDoNothing();
      }
      if (independentReviewer || reviewerUnavailable) {
        const [reviewerPerson] = independentReviewer
          ? await tx
              .select({ name: employees.legalName })
              .from(employees)
              .where(
                and(
                  eq(employees.organisationId, organisationId),
                  eq(employees.id, independentReviewer.employeeId),
                ),
              )
              .limit(1)
          : [];
        await tx
          .insert(notifications)
          .values({
            organisationId,
            recipientUserId: actor.userId!,
            type: "attendance.site_visit",
            title: reviewerUnavailable
              ? "Your visit extension needs reviewer reassignment"
              : "Your visit extension is awaiting review",
            message: reviewerUnavailable
              ? "Your assigned reviewer is no longer active. An administrator needs to reassign this review before a decision can be made."
              : `${reviewerPerson?.name ?? "Your assigned reviewer"} will review your request to extend the visit until ${input.endTime}.`,
            priority: "Normal",
            deduplicationKey: `site-visit-extension-receipt-${visitId}-${at.toISOString()}`,
            link: { entityType: "site-visit", entityId: visitId, path: "/staff/me/attendance" },
            createdBy: actor.userId!,
            updatedBy: actor.userId!,
          } as typeof notifications.$inferInsert)
          .onConflictDoNothing();
      }
    }
    await tx
      .update(siteVisitRequests)
      .set({ details, updatedAt: new Date(), updatedBy: actor.userId })
      .where(eq(siteVisitRequests.id, visitId));
    await tx.insert(auditEvents).values({
      organisationId,
      actorUserId: actor.userId,
      actorEmployeeId: actor.employeeId,
      actorDisplayName: actor.displayName,
      activeRole: actor.activeRole,
      actorRoles: actor.roles ?? [],
      action: `site-visit-${input.action}`,
      module: "attendance",
      entityType: "site-visit",
      entityId: visitId,
      beforeSummary: { details: visit.details },
      afterSummary: { details },
      reason: input.reason?.trim() || "Employee recorded actual duty finish",
      riskLevel: "Medium",
    } as typeof auditEvents.$inferInsert);
  });
}

export async function decideSiteVisitInDatabase(
  organisationId: string,
  visitId: string,
  decision: "approve" | "reject",
  notes: string | undefined,
  actor: AuditActorContext,
  override?: DelegatedApproval,
  expectedVersion?: number,
): Promise<void> {
  if (decision === "reject" && !notes?.trim())
    throw new Error("Explain why the site visit is rejected.");
  const db = getDatabaseClient();
  await db.transaction(async (tx) => {
    const [visit] = await tx
      .select()
      .from(siteVisitRequests)
      .where(
        and(
          eq(siteVisitRequests.organisationId, organisationId),
          eq(siteVisitRequests.id, visitId),
          isNull(siteVisitRequests.archivedAt),
        ),
      )
      .for("update")
      .limit(1);
    const extensionReview =
      visit?.details.extension?.status === "Pending" &&
      ["Approved", "Completed"].includes(visit.status);
    if (!visit || (visit.status !== "Pending HR" && !extensionReview))
      throw new Error("This site visit is no longer awaiting review.");
    if (expectedVersion !== undefined && visit.recordVersion !== expectedVersion)
      throw new Error("The visit changed. Refresh and review it again.");
    const independentReviewer = await assignedIndependentHrReviewer(
      organisationId,
      "Visit",
      visitId,
      visit.employeeId,
      tx,
    );
    const selfAttendanceException =
      !!override &&
      !!actor.userId &&
      decision === "approve" &&
      visit.status === "Pending HR" &&
      visit.details.extension?.status !== "Pending" &&
      actor.activeRole === "Super Admin" &&
      actor.employeeId === visit.employeeId &&
      canUseSelfAttendanceException({
        activeRole: actor.activeRole,
        roles: actor.roles,
        actorEmployeeId: actor.employeeId,
        requestEmployeeId: visit.employeeId,
        allowedEmployeeId: (await getApprovalRoutingSettingsInDatabase(organisationId, tx))
          .selfAttendanceApproverEmployeeId,
        hrStage: true,
      });
    const delegated = verifyDelegatedApproval({
      role: actor.activeRole,
      override,
      comment: notes,
      recordVersion: visit.recordVersion,
      pending: true,
      self: visit.employeeId === actor.employeeId || visit.createdBy === actor.userId,
      selfAttendanceException,
    });
    const onBehalfOf = delegated
      ? await delegatedReviewer(tx, organisationId, "HR", independentReviewer?.employeeId)
      : undefined;
    if (independentReviewer) {
      if (!delegated && !actorIsIndependentHrReviewer(actor, visit.employeeId, independentReviewer))
        throw new Error("Only the assigned independent reviewer can decide this site visit.");
    } else {
      if (
        !selfAttendanceException &&
        (await independentReviewerForHrEmployee(organisationId, visit.employeeId, tx))
      )
        throw new Error(
          "This HR visit needs an independent reviewer assignment before a decision.",
        );
      if (!delegated && actor.activeRole !== "HR")
        throw new Error("Only HR can review site visits.");
    }
    if (visit.employeeId === actor.employeeId && !selfAttendanceException)
      throw new Error("You cannot approve your own site visit.");
    await tx
      .update(siteVisitRequests)
      .set({
        status: extensionReview
          ? decision === "approve"
            ? "Approved"
            : visit.status
          : decision === "approve"
            ? "Approved"
            : "Rejected",
        ...(visit.details.extension?.status === "Pending"
          ? {
              details: {
                ...visit.details,
                extension: {
                  ...visit.details.extension,
                  status: decision === "approve" ? ("Approved" as const) : ("Rejected" as const),
                  reviewedAt: new Date().toISOString(),
                  reviewedBy: actor.userId!,
                },
              },
              ...(decision === "approve" ? { endTime: visit.details.extension.endTime } : {}),
            }
          : {}),
        hrReviewedBy: actor.userId,
        hrReviewedAt: new Date().toISOString(),
        hrNotes: notes?.trim(),
        updatedAt: new Date(),
        updatedBy: actor.userId,
        recordVersion: sql`${siteVisitRequests.recordVersion} + 1`,
      })
      .where(and(eq(siteVisitRequests.id, visitId), eq(siteVisitRequests.status, visit.status)));
    const [employeeUser] = await tx
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.organisationId, organisationId), eq(users.employeeId, visit.employeeId)))
      .limit(1);
    if (employeeUser)
      await tx
        .insert(notifications)
        .values({
          organisationId,
          recipientUserId: employeeUser.id,
          type: "attendance.site_visit",
          title: `Site visit${extensionReview ? " extension" : ""} ${decision === "approve" ? "approved" : "declined"}`,
          message: `Your site visit${extensionReview ? " extension" : ""} to ${visit.destination} on ${visit.date} was ${decision === "approve" ? "approved" : "declined"} by ${actor.displayName}.${notes?.trim() ? ` HR note: ${notes.trim()}` : ""}`,
          priority: decision === "reject" ? "High" : "Normal",
          deduplicationKey: `site-visit-${visitId}-${decision}${extensionReview ? `-extension-${visit.recordVersion}` : ""}`,
          link: { entityType: "site-visit", entityId: visitId, path: "/staff/me/attendance" },
          createdBy: actor.userId!,
          updatedBy: actor.userId!,
        } as typeof notifications.$inferInsert)
        .onConflictDoNothing();
    await tx.insert(auditEvents).values({
      organisationId,
      actorUserId: actor.userId,
      actorEmployeeId: actor.employeeId,
      actorDisplayName: actor.displayName,
      activeRole: actor.activeRole,
      actorRoles: actor.roles ?? [],
      action: extensionReview ? `extension-${decision}` : decision,
      module: "attendance",
      entityType: "site-visit",
      entityId: visitId,
      beforeSummary: { status: visit.status },
      afterSummary: {
        status: decision === "approve" ? "Approved" : "Rejected",
        ...(onBehalfOf ? { onBehalfOf } : {}),
        ...(selfAttendanceException ? { selfApprovalException: true } : {}),
      },
      reason: notes?.trim() ?? "Site visit approved",
      riskLevel: "High",
    } as typeof auditEvents.$inferInsert);
  });
}

/** A narrow review inbox; it never exposes the general HR attendance roster. */
export async function listAssignedIndependentSiteVisitsInDatabase(
  organisationId: string,
  actor: AuditActorContext,
) {
  if (!actor.employeeId || actor.activeRole === "Super Admin") return [];
  const db = getDatabaseClient();
  return db
    .select({
      id: siteVisitRequests.id,
      employeeId: siteVisitRequests.employeeId,
      employeeName: employees.legalName,
      date: siteVisitRequests.date,
      startTime: siteVisitRequests.startTime,
      endTime: siteVisitRequests.endTime,
      origin: siteVisitRequests.origin,
      destination: siteVisitRequests.destination,
      purpose: siteVisitRequests.purpose,
      status: siteVisitRequests.status,
      details: siteVisitRequests.details,
      hrNotes: siteVisitRequests.hrNotes,
      recordVersion: siteVisitRequests.recordVersion,
    })
    .from(siteVisitRequests)
    .innerJoin(
      hrIndependentReviewAssignments,
      and(
        eq(hrIndependentReviewAssignments.organisationId, organisationId),
        eq(hrIndependentReviewAssignments.module, "Visit"),
        eq(hrIndependentReviewAssignments.requestId, siteVisitRequests.id),
        eq(hrIndependentReviewAssignments.reviewerEmployeeId, actor.employeeId),
        isNull(hrIndependentReviewAssignments.archivedAt),
      ),
    )
    .innerJoin(
      employees,
      and(
        eq(employees.id, siteVisitRequests.employeeId),
        eq(employees.organisationId, organisationId),
      ),
    )
    .where(
      and(
        eq(siteVisitRequests.organisationId, organisationId),
        isNull(siteVisitRequests.archivedAt),
      ),
    )
    .orderBy(desc(siteVisitRequests.date), desc(siteVisitRequests.createdAt))
    .limit(200);
}

export async function cancelSiteVisitInDatabase(
  organisationId: string,
  visitId: string,
  reason: string,
  actor: AuditActorContext,
  expectedPendingVersion?: number,
): Promise<void> {
  if (!actor.employeeId) throw new Error("A verified employee is required.");
  if (reason.trim().length < 5) throw new Error("Explain why the site visit is cancelled.");
  const db = getDatabaseClient();
  await db.transaction(async (tx) => {
    const [visit] = await tx
      .select()
      .from(siteVisitRequests)
      .where(
        and(
          eq(siteVisitRequests.organisationId, organisationId),
          eq(siteVisitRequests.id, visitId),
          eq(siteVisitRequests.employeeId, actor.employeeId!),
          isNull(siteVisitRequests.archivedAt),
        ),
      )
      .for("update")
      .limit(1);
    if (!visit) throw new Error("Site visit request was not found.");
    if (expectedPendingVersion !== undefined && visit.recordVersion !== expectedPendingVersion)
      throw new Error("This request has changed. Refresh and try again.");
    if (
      expectedPendingVersion !== undefined &&
      ["Approved", "Completed"].includes(visit.status) &&
      visit.details.extension?.status === "Pending"
    ) {
      const { extension, ...details } = visit.details;
      await tx
        .update(siteVisitRequests)
        .set({
          details,
          updatedAt: new Date(),
          updatedBy: actor.userId,
          recordVersion: visit.recordVersion + 1,
        })
        .where(eq(siteVisitRequests.id, visitId));
      await tx.insert(auditEvents).values({
        organisationId,
        actorUserId: actor.userId,
        actorEmployeeId: actor.employeeId,
        actorDisplayName: actor.displayName,
        activeRole: actor.activeRole,
        actorRoles: actor.roles ?? [],
        action: "extension-cancel",
        module: "attendance",
        entityType: "site-visit",
        entityId: visitId,
        beforeSummary: { status: "Extension Pending", extension },
        afterSummary: { status: visit.status },
        reason: "Withdrew the extension; the original visit is unchanged",
        riskLevel: "Medium",
      });
      return;
    }
    if (expectedPendingVersion !== undefined && visit.status !== "Pending HR")
      throw new Error("This request has changed. Refresh and try again.");
    if (visit.status !== "Pending HR" && visit.status !== "Approved")
      throw new Error("This site visit can no longer be cancelled.");
    const [office] = await tx
      .select({ timezone: locations.timezone })
      .from(employees)
      .leftJoin(
        locations,
        and(eq(locations.id, employees.locationId), eq(locations.organisationId, organisationId)),
      )
      .where(and(eq(employees.organisationId, organisationId), eq(employees.id, visit.employeeId)))
      .limit(1);
    const [settings] = await tx
      .select({ timezone: appSettings.timezone })
      .from(appSettings)
      .where(eq(appSettings.organisationId, organisationId))
      .limit(1);
    if (
      !canCancelSiteVisit(
        visit.status,
        visit.date,
        visit.startTime,
        office?.timezone || settings?.timezone || "UTC",
      )
    )
      throw new Error("An approved site visit cannot be cancelled after it starts. Contact HR.");
    const pendingExtension =
      visit.details.extension?.status === "Pending" ? visit.details.extension : null;
    const remainingDetails = { ...visit.details };
    if (pendingExtension) delete remainingDetails.extension;
    await tx
      .update(siteVisitRequests)
      .set({
        status: "Cancelled",
        ...(pendingExtension ? { details: remainingDetails } : {}),
        updatedAt: new Date(),
        updatedBy: actor.userId,
        recordVersion: sql`${siteVisitRequests.recordVersion} + 1`,
      })
      .where(eq(siteVisitRequests.id, visitId));
    await tx.insert(auditEvents).values({
      organisationId,
      actorUserId: actor.userId,
      actorEmployeeId: actor.employeeId,
      actorDisplayName: actor.displayName,
      activeRole: actor.activeRole,
      actorRoles: actor.roles ?? [],
      action: "cancel",
      module: "attendance",
      entityType: "site-visit",
      entityId: visitId,
      beforeSummary: {
        status: visit.status,
        ...(pendingExtension ? { extension: pendingExtension } : {}),
      },
      afterSummary: { status: "Cancelled" },
      reason: reason.trim(),
      riskLevel: "Medium",
    } as typeof auditEvents.$inferInsert);
  });
}

export async function saveAttendancePolicyInDatabase(
  organisationId: string,
  input: {
    standardDailyHours: number;
    expectedClockIn: string;
    expectedClockOut: string;
    defaultBreakMinutes: number;
    breakStart?: string | undefined;
    lateGraceMinutes: number;
    maximumLocationAccuracyMeters: number;
    signOutReminderOffsetsMinutes: number[];
    punchDeduplicationMinutes: number;
    approvedNetworkCidrs: string[];
  },
  reason: string,
  actor: AuditActorContext,
): Promise<void> {
  if (actor.activeRole !== "HR" && actor.activeRole !== "Super Admin")
    throw new Error("Only HR or a Super Admin can change attendance policy.");
  if (reason.trim().length < 5) throw new Error("Explain why the attendance policy is changing.");
  if (
    input.standardDailyHours <= 0 ||
    input.standardDailyHours > 24 ||
    input.defaultBreakMinutes < 0 ||
    input.defaultBreakMinutes > 1439 ||
    input.lateGraceMinutes < 0 ||
    input.maximumLocationAccuracyMeters < 1 ||
    !Number.isInteger(input.punchDeduplicationMinutes) ||
    input.punchDeduplicationMinutes < 0 ||
    input.punchDeduplicationMinutes > 15
  )
    throw new Error("Attendance policy values are outside the permitted range.");
  const reminders = [...new Set(input.signOutReminderOffsetsMinutes)].sort((a, b) => a - b);
  if (reminders.length !== 3 || reminders.some((offset) => !Number.isInteger(offset) || offset < 0))
    throw new Error("Configure exactly three non-negative sign-out reminders.");
  const cidrs = [
    ...new Set(input.approvedNetworkCidrs.map((value) => value.trim()).filter(Boolean)),
  ];
  if (!cidrs.length || cidrs.some((value) => !validIpv4Cidr(value)))
    throw new Error("Configure at least one valid approved office IPv4 network.");
  const db = getDatabaseClient();
  await db.transaction(async (tx) => {
    await syncWorkingHours(tx, organisationId, input.standardDailyHours, actor, "attendance");
    const [before] = await tx
      .select()
      .from(attendancePolicies)
      .where(eq(attendancePolicies.organisationId, organisationId))
      .for("update")
      .limit(1);
    officeBreakWindow({
      breakStart: input.breakStart ?? before?.breakStart,
      defaultBreakMinutes: input.defaultBreakMinutes,
    });
    const values = {
      standardDailyHours: String(input.standardDailyHours),
      expectedClockIn: input.expectedClockIn,
      expectedClockOut: input.expectedClockOut,
      defaultBreakMinutes: input.defaultBreakMinutes,
      ...(input.breakStart !== undefined ? { breakStart: input.breakStart } : {}),
      lateGraceMinutes: input.lateGraceMinutes,
      maximumLocationAccuracyMeters: input.maximumLocationAccuracyMeters,
      signOutReminderOffsetsMinutes: reminders,
      punchDeduplicationMinutes: input.punchDeduplicationMinutes,
      antiSpoofingMode: "Approved Network",
      approvedNetworkCidrs: cidrs,
      updatedAt: new Date(),
      updatedBy: actor.userId!,
      recordVersion: before ? sql`${attendancePolicies.recordVersion} + 1` : 1,
    } as const;
    if (before)
      await tx.update(attendancePolicies).set(values).where(eq(attendancePolicies.id, before.id));
    else
      await tx.insert(attendancePolicies).values({
        organisationId,
        ...values,
        createdBy: actor.userId!,
      } as typeof attendancePolicies.$inferInsert);
    await tx.insert(auditEvents).values({
      organisationId,
      actorUserId: actor.userId,
      actorEmployeeId: actor.employeeId,
      actorDisplayName: actor.displayName,
      activeRole: actor.activeRole,
      actorRoles: actor.roles ?? [],
      action: before ? "update" : "create",
      module: "attendance",
      entityType: "attendance-policy",
      entityId: before?.id ?? organisationId,
      beforeSummary: before
        ? {
            ...before,
            approvedNetworkCidrs: before.approvedNetworkCidrs.length ? ["Configured"] : [],
          }
        : undefined,
      afterSummary: { ...input, approvedNetworkCidrs: ["Configured"] },
      reason: reason.trim(),
      riskLevel: "Critical",
    } as typeof auditEvents.$inferInsert);
  });
}

export async function getMyLiveAttendance(organisationId: string, actor: AuditActorContext) {
  if (!actor.employeeId) throw new Error("A verified employee is required.");
  const db = getDatabaseClient();
  const [settingsRows, policyRows, employeeRows] = await Promise.all([
    db
      .select({
        timezone: appSettings.timezone,
        workingDays: appSettings.workingDays,
        hours: appSettings.standardDailyHours,
      })
      .from(appSettings)
      .where(eq(appSettings.organisationId, organisationId))
      .limit(1),
    db
      .select()
      .from(attendancePolicies)
      .where(eq(attendancePolicies.organisationId, organisationId))
      .limit(1),
    db
      .select({ locationId: employees.locationId })
      .from(employees)
      .where(and(eq(employees.organisationId, organisationId), eq(employees.id, actor.employeeId)))
      .limit(1),
  ]);
  const settings = settingsRows[0];
  const policy = policyRows[0];
  const timezone = settings?.timezone ?? "UTC";
  const now = new Date();
  const date = zonedParts(now, timezone).date;
  const [record] = await db
    .select({
      clockInAt: attendanceRecords.clockInAt,
      clockOutAt: attendanceRecords.clockOutAt,
      breakMinutes: attendanceRecords.breakMinutes,
      expectedClockIn: attendanceRecords.expectedClockIn,
      expectedClockOut: attendanceRecords.expectedClockOut,
      source: attendanceRecords.source,
      status: attendanceRecords.status,
    })
    .from(attendanceRecords)
    .where(
      and(
        eq(attendanceRecords.organisationId, organisationId),
        eq(attendanceRecords.employeeId, actor.employeeId),
        eq(attendanceRecords.date, date),
      ),
    )
    .limit(1);
  const [holiday] = await db
    .select({ id: publicHolidays.id })
    .from(publicHolidays)
    .where(
      and(
        eq(publicHolidays.organisationId, organisationId),
        eq(publicHolidays.holidayDate, date),
        eq(publicHolidays.isActive, true),
        isNull(publicHolidays.archivedAt),
        employeeRows[0]?.locationId
          ? or(
              isNull(publicHolidays.locationId),
              eq(publicHolidays.locationId, employeeRows[0].locationId),
            )
          : isNull(publicHolidays.locationId),
      ),
    )
    .limit(1);
  const approvedLeave = await db
    .select({
      isHalfDay: leaveRequests.isHalfDay,
      endDate: leaveRequests.endDate,
      policySnapshot: leaveRequests.policySnapshot,
    })
    .from(leaveRequests)
    .where(
      and(
        eq(leaveRequests.organisationId, organisationId),
        eq(leaveRequests.employeeId, actor.employeeId),
        inArray(leaveRequests.status, [...EFFECTIVE_LEAVE_STATUSES]),
        isNull(leaveRequests.archivedAt),
        sql`${leaveRequests.startDate} <= ${date}`,
        sql`${leaveRequests.endDate} >= ${date}`,
      ),
    );
  let targetMinutes = Math.round(
    Number(policy?.standardDailyHours ?? settings?.hours ?? STANDARD_WORKDAY_HOURS) * 60,
  );
  const coveredLeave = approvedLeave.filter((leave) =>
    approvedLeaveSnapshotIncludesDate(leave.policySnapshot, date),
  );
  const absenceLeave = coveredLeave.filter(isAbsenceLeave);
  const remoteWorkApproved = coveredLeave.some(isRemoteWorkMarker);
  const leaveFraction = Math.min(
    1,
    absenceLeave.reduce((sum, leave) => sum + (leave.isHalfDay ? 0.5 : 1), 0),
  );
  targetMinutes = Math.round(targetMinutes * (1 - leaveFraction));
  const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
  if (
    holiday ||
    (settings && !settings.workingDays.includes(weekday)) ||
    (record && ["Holiday", "Rest Day"].includes(record.status))
  )
    targetMinutes = 0;
  const tracking = await getAttendanceTrackingPolicy(organisationId);
  const flexible =
    record?.clockInAt && record.source !== "Site Visit Auto"
      ? flexibleOfficeSchedule(
          zonedParts(new Date(record.clockInAt), timezone).time,
          null,
          Number(policy?.standardDailyHours ?? settings?.hours ?? STANDARD_WORKDAY_HOURS),
          policy,
        )
      : null;
  const [credit] = await officeCredits(organisationId, [actor.employeeId], date, date);
  const liveRecord = credit
    ? {
        ...record,
        clockInAt: record?.clockInAt ?? null,
        clockOutAt: record?.clockOutAt ?? null,
        breakMinutes: record?.breakMinutes ?? 0,
        creditedHours: credit.hours,
        officeExceptionLabel: credit.label,
      }
    : record
      ? { ...record, creditedHours: undefined, officeExceptionLabel: undefined }
      : null;
  return {
    tracked: Boolean(credit) || isAttendanceTracked(tracking, actor.employeeId, date),
    date,
    timezone,
    serverNow: now.toISOString(),
    targetMinutes,
    approvedLeaveFraction: leaveFraction,
    remoteWorkApproved,
    leaveType: absenceLeave.length
      ? leaveDisplayType({
          policySnapshot: absenceLeave[0]!.policySnapshot as { name?: string } | null,
        })
      : null,
    leaveEndDate: absenceLeave.length
      ? absenceLeave
          .map((leave) => leave.endDate)
          .sort()
          .at(-1)!
      : null,
    expectedDeparture: credit || leaveFraction > 0 ? null : (flexible?.expectedOut ?? null),
    departureDayOffset: flexible?.departureDayOffset ?? 0,
    record: liveRecord
      ? {
          ...liveRecord,
          ...(flexible
            ? {
                breakStartAt: zonedDateTimeToUtc(
                  date,
                  officeBreakWindow(policy).start,
                  timezone,
                ).toISOString(),
                breakEndAt: zonedDateTimeToUtc(
                  date,
                  officeBreakWindow(policy).end,
                  timezone,
                ).toISOString(),
              }
            : {}),
        }
      : null,
  };
}

export async function listAttendanceForActor(organisationId: string, actor: AuditActorContext) {
  if (!actor.employeeId) throw new Error("A verified employee is required.");
  const db = getDatabaseClient();
  const [attendanceSettings] = await db
    .select({ timezone: appSettings.timezone })
    .from(appSettings)
    .where(eq(appSettings.organisationId, organisationId))
    .limit(1);
  const timezone = attendanceSettings?.timezone ?? "UTC";
  const tracking = await getAttendanceTrackingPolicy(organisationId);
  let employeeIds = [actor.employeeId];
  if (actor.activeRole === "HR" || actor.activeRole === "Super Admin") {
    employeeIds = (
      await db
        .select({ id: employees.id })
        .from(employees)
        .where(eq(employees.organisationId, organisationId))
    ).map((row) => row.id);
  } else if (actor.activeRole === "Line Manager") {
    employeeIds = (
      await db
        .select({ id: employees.id })
        .from(employees)
        .where(
          and(
            eq(employees.organisationId, organisationId),
            or(eq(employees.id, actor.employeeId), eq(employees.lineManagerId, actor.employeeId)),
          ),
        )
    ).map((row) => row.id);
  } else if (!["Employee", "Accounts", "IT", "Travel Admin"].includes(actor.activeRole ?? "")) {
    throw new Error("You do not have attendance access.");
  }
  const privileged = actor.activeRole === "HR" || actor.activeRole === "Super Admin";
  const correctionAssignments = await db
    .select({
      requestId: hrIndependentReviewAssignments.requestId,
      reviewerEmployeeId: hrIndependentReviewAssignments.reviewerEmployeeId,
    })
    .from(hrIndependentReviewAssignments)
    .where(
      and(
        eq(hrIndependentReviewAssignments.organisationId, organisationId),
        eq(hrIndependentReviewAssignments.module, "Attendance Correction"),
        ...(!privileged
          ? [eq(hrIndependentReviewAssignments.reviewerEmployeeId, actor.employeeId)]
          : []),
        isNull(hrIndependentReviewAssignments.archivedAt),
      ),
    );
  const assignedCorrectionIds = correctionAssignments.map((item) => item.requestId);
  const assignedRecords = assignedCorrectionIds.length
    ? await db
        .select({ attendanceRecordId: attendanceCorrections.attendanceRecordId })
        .from(attendanceCorrections)
        .where(
          and(
            eq(attendanceCorrections.organisationId, organisationId),
            inArray(attendanceCorrections.id, assignedCorrectionIds),
          ),
        )
    : [];
  const assignedRecordIds = assignedRecords.map((item) => item.attendanceRecordId);
  if (!employeeIds.length)
    return {
      timezone,
      tracking,
      employeeIds: [],
      records: [],
      corrections: [],
      siteVisits: [],
      exceptions: [],
      policy: null,
    };
  const [records, corrections, visits, exceptions, policy] = await Promise.all([
    db
      .select()
      .from(attendanceRecords)
      .where(
        and(
          eq(attendanceRecords.organisationId, organisationId),
          or(
            inArray(attendanceRecords.employeeId, employeeIds),
            ...(assignedRecordIds.length ? [inArray(attendanceRecords.id, assignedRecordIds)] : []),
          ),
        ),
      )
      .orderBy(desc(attendanceRecords.date)),
    db
      .select()
      .from(attendanceCorrections)
      .where(
        and(
          eq(attendanceCorrections.organisationId, organisationId),
          or(
            inArray(attendanceCorrections.employeeId, employeeIds),
            ...(assignedCorrectionIds.length
              ? [inArray(attendanceCorrections.id, assignedCorrectionIds)]
              : []),
          ),
        ),
      )
      .orderBy(desc(attendanceCorrections.createdAt)),
    db
      .select()
      .from(siteVisitRequests)
      .where(
        and(
          eq(siteVisitRequests.organisationId, organisationId),
          inArray(siteVisitRequests.employeeId, employeeIds),
        ),
      )
      .orderBy(desc(siteVisitRequests.date)),
    db
      .select()
      .from(attendanceExceptionCases)
      .where(
        and(
          eq(attendanceExceptionCases.organisationId, organisationId),
          inArray(attendanceExceptionCases.employeeId, employeeIds),
        ),
      )
      .orderBy(desc(attendanceExceptionCases.date)),
    db
      .select()
      .from(attendancePolicies)
      .where(eq(attendancePolicies.organisationId, organisationId))
      .limit(1),
  ]);
  return {
    timezone,
    employeeIds,
    tracking: tracking
      ? {
          ...tracking,
          assignments: tracking.assignments.filter((item) => employeeIds.includes(item.employeeId)),
        }
      : null,
    records: applyOfficeCredits(records, await officeCredits(organisationId, employeeIds)),
    corrections: corrections.map((item) => ({
      ...item,
      ...(correctionAssignments.find((row) => row.requestId === item.id)
        ? {
            independentReviewerEmployeeId: correctionAssignments.find(
              (row) => row.requestId === item.id,
            )!.reviewerEmployeeId,
          }
        : {}),
    })),
    siteVisits: visits,
    exceptions,
    policy: policy[0] ?? null,
  };
}

export async function resolveAttendanceExceptionInDatabase(
  organisationId: string,
  exceptionId: string,
  resolution: string,
  actor: AuditActorContext,
): Promise<void> {
  if (actor.activeRole !== "HR" && actor.activeRole !== "Super Admin")
    throw new Error("Only HR or a Super Admin can resolve attendance exceptions.");
  if (resolution.trim().length < 5) throw new Error("Record the exception resolution.");
  const db = getDatabaseClient();
  const [updated] = await db
    .update(attendanceExceptionCases)
    .set({
      status: "Resolved",
      resolutionNotes: resolution.trim(),
      resolvedBy: actor.userId,
      resolvedAt: new Date().toISOString(),
      updatedAt: new Date(),
      updatedBy: actor.userId,
    })
    .where(
      and(
        eq(attendanceExceptionCases.organisationId, organisationId),
        eq(attendanceExceptionCases.id, exceptionId),
        sql`${attendanceExceptionCases.status} <> 'Resolved'`,
      ),
    )
    .returning({ id: attendanceExceptionCases.id });
  if (!updated) throw new Error("The exception was not found or is already resolved.");
  await db.insert(auditEvents).values({
    organisationId,
    actorUserId: actor.userId,
    actorEmployeeId: actor.employeeId,
    actorDisplayName: actor.displayName,
    activeRole: actor.activeRole,
    actorRoles: actor.roles ?? [],
    action: "resolve",
    module: "attendance",
    entityType: "attendance-exception",
    entityId: exceptionId,
    afterSummary: { status: "Resolved" },
    reason: resolution.trim(),
    riskLevel: "High",
  } as typeof auditEvents.$inferInsert);
}

export async function updateAttendanceExceptionInvestigationInDatabase(
  organisationId: string,
  exceptionId: string,
  input: { assignToActor?: boolean; investigationNotes?: string },
  actor: AuditActorContext,
): Promise<void> {
  if (actor.activeRole !== "HR" && actor.activeRole !== "Super Admin")
    throw new Error("Only HR or a Super Admin can investigate attendance exceptions.");
  if (!input.assignToActor && !input.investigationNotes?.trim())
    throw new Error("Assign the case or enter investigation notes.");
  const db = getDatabaseClient();
  await db.transaction(async (tx) => {
    const [before] = await tx
      .select()
      .from(attendanceExceptionCases)
      .where(
        and(
          eq(attendanceExceptionCases.organisationId, organisationId),
          eq(attendanceExceptionCases.id, exceptionId),
        ),
      )
      .for("update")
      .limit(1);
    if (!before || before.status === "Resolved")
      throw new Error("The exception was not found or is already resolved.");
    await tx
      .update(attendanceExceptionCases)
      .set({
        status: "Investigating",
        ...(input.assignToActor ? { ownerId: actor.userId } : {}),
        ...(input.investigationNotes?.trim()
          ? { investigationNotes: input.investigationNotes.trim() }
          : {}),
        updatedAt: new Date(),
        updatedBy: actor.userId,
        recordVersion: sql`${attendanceExceptionCases.recordVersion} + 1`,
      })
      .where(eq(attendanceExceptionCases.id, exceptionId));
    await tx.insert(auditEvents).values({
      organisationId,
      actorUserId: actor.userId,
      actorEmployeeId: actor.employeeId,
      actorDisplayName: actor.displayName,
      activeRole: actor.activeRole,
      actorRoles: actor.roles ?? [],
      action: input.assignToActor ? "assign" : "update-investigation",
      module: "attendance",
      entityType: "attendance-exception",
      entityId: exceptionId,
      beforeSummary: { status: before.status, ownerId: before.ownerId },
      afterSummary: {
        status: "Investigating",
        assignedToActor: Boolean(input.assignToActor),
        notesUpdated: Boolean(input.investigationNotes?.trim()),
      },
      reason: input.investigationNotes?.trim() ?? "Attendance exception assigned for investigation",
      riskLevel: "High",
    } as typeof auditEvents.$inferInsert);
  });
}

export async function processAttendanceScheduledWork(
  at = new Date(),
): Promise<{ reminders: number; siteVisits: number; exceptions: number; reconciled: number }> {
  const db = getDatabaseClient();
  const now = at.toISOString();
  let reminders = 0;
  let siteVisits = 0;
  let exceptions = 0;
  const reconciled = 0;
  const organisations = await db
    .selectDistinct({ organisationId: attendancePolicies.organisationId })
    .from(attendancePolicies);
  for (const organisation of organisations)
    await db.transaction(async (tx) => {
      const [policy] = await tx
        .select()
        .from(attendancePolicies)
        .where(eq(attendancePolicies.organisationId, organisation.organisationId))
        .limit(1);
      if (!policy) return;
      const [settings] = await tx
        .select({ timezone: appSettings.timezone })
        .from(appSettings)
        .where(eq(appSettings.organisationId, organisation.organisationId))
        .limit(1);
      const timezone = settings?.timezone ?? "UTC";
      const date = zonedParts(at, timezone).date;
      // Missing clock-out emails run after duty reconciliation, never at departure time.
      const tracking = await getAttendanceTrackingPolicy(organisation.organisationId);
      const visits = await tx
        .select()
        .from(siteVisitRequests)
        .where(
          and(
            eq(siteVisitRequests.organisationId, organisation.organisationId),
            eq(siteVisitRequests.status, "Approved"),
            sql`${siteVisitRequests.date} <= ${date}`,
          ),
        )
        .orderBy(siteVisitRequests.employeeId, siteVisitRequests.date, siteVisitRequests.id);
      for (const selectedVisit of visits) {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${organisation.organisationId}:${selectedVisit.employeeId}:${selectedVisit.date}`}, 0))`,
        );
        // Another worker or HR may have completed/cancelled the visit while we waited.
        const [visit] = await tx
          .select()
          .from(siteVisitRequests)
          .where(
            and(
              eq(siteVisitRequests.id, selectedVisit.id),
              eq(siteVisitRequests.organisationId, organisation.organisationId),
              eq(siteVisitRequests.status, "Approved"),
            ),
          )
          .for("update")
          .limit(1);
        if (!visit) continue;
        let [record] = await tx
          .select()
          .from(attendanceRecords)
          .where(
            and(
              eq(attendanceRecords.organisationId, organisation.organisationId),
              eq(attendanceRecords.employeeId, visit.employeeId),
              eq(attendanceRecords.date, visit.date),
            ),
          )
          .limit(1)
          .for("update");
        const [employeeOffice] = await tx
          .select({ timezone: locations.timezone })
          .from(employees)
          .leftJoin(
            locations,
            and(
              eq(locations.id, employees.locationId),
              eq(locations.organisationId, organisation.organisationId),
            ),
          )
          .where(
            and(
              eq(employees.id, visit.employeeId),
              eq(employees.organisationId, organisation.organisationId),
            ),
          )
          .limit(1);
        const visitTimezone = employeeOffice?.timezone || timezone;
        const start = zonedDateTimeToUtc(visit.date, visit.startTime, visitTimezone);
        const end = zonedDateTimeToUtc(visit.date, visit.endTime, visitTimezone);
        if (!isAttendanceTracked(tracking, visit.employeeId, visit.date)) {
          if ((visit.details.finishedAt && new Date(visit.details.finishedAt) <= at) || end <= at) {
            await tx
              .update(siteVisitRequests)
              .set({
                status: "Completed",
                updatedAt: new Date(),
                recordVersion: sql`${siteVisitRequests.recordVersion} + 1`,
              })
              .where(eq(siteVisitRequests.id, visit.id));
            siteVisits += 1;
          }
          continue;
        }
        const scheduledClose =
          visit.origin === "Office" && !visit.details.returnPlan
            ? zonedDateTimeToUtc(visit.date, "17:00", visitTimezone)
            : end;
        const closeAt = visit.details.finishedAt
          ? new Date(
              Math.min(new Date(visit.details.finishedAt).getTime(), scheduledClose.getTime()),
            )
          : scheduledClose;
        const [returnPunch] =
          record && (visit.origin === "Office" || visit.details.returnPlan)
            ? await tx
                .select({ id: attendancePunchEvents.id })
                .from(attendancePunchEvents)
                .where(
                  and(
                    eq(attendancePunchEvents.organisationId, organisation.organisationId),
                    eq(attendancePunchEvents.attendanceRecordId, record.id),
                    eq(attendancePunchEvents.direction, "in"),
                    sql`${attendancePunchEvents.occurredAt} > ${start.toISOString()}`,
                    ...(visit.origin === "Office"
                      ? [sql`${attendancePunchEvents.occurredAt} > ${record.clockInAt}`]
                      : []),
                    sql`${attendancePunchEvents.occurredAt} <= ${now}`,
                  ),
                )
                .limit(1)
            : [];
        const hasReturned = !!returnPunch || !!visit.details.returnedAt;
        if (hasReturned && !visit.details.returnedAt) {
          await tx
            .update(siteVisitRequests)
            .set({ details: { ...visit.details, returnedAt: now } })
            .where(eq(siteVisitRequests.id, visit.id));
        }
        if (
          visit.details.returnPlan &&
          visit.origin === "Home" &&
          hasReturned &&
          record?.clockInAt &&
          !protectsAttendanceFromAutomation(record) &&
          new Date(record.clockInAt) > start
        ) {
          // Keep raw office punches; the confirmed home-origin duty supplies the earlier duty start.
          const hours = record.clockOutAt
            ? Math.max(
                0,
                (new Date(record.clockOutAt).getTime() - start.getTime()) / 3_600_000 -
                  Number(record.breakMinutes ?? 0) / 60,
              )
            : 0;
          await tx
            .update(attendanceRecords)
            .set({
              clockInAt: start.toISOString(),
              calculatedHours: String(hours),
              workMode: "Approved Site Visit",
              siteVisitId: visit.id,
              updatedAt: new Date(),
              updatedBy: visit.updatedBy,
            })
            .where(eq(attendanceRecords.id, record.id));
          record = { ...record, clockInAt: start.toISOString() };
          await tx.insert(auditEvents).values({
            organisationId: organisation.organisationId,
            actorDisplayName: "VIA background worker",
            actorRoles: [],
            action: "site-visit-start-confirmed",
            module: "attendance",
            entityType: "attendance-record",
            entityId: record.id,
            afterSummary: { clockInAt: start.toISOString(), siteVisitId: visit.id },
            reason: "HR confirmed home-origin duty before verified office return",
            riskLevel: "Medium",
          } as typeof auditEvents.$inferInsert);
        }
        if (
          record?.clockOutAt &&
          !protectsAttendanceFromAutomation(record) &&
          visit.details.extension?.status === "Approved" &&
          !hasReturned &&
          new Date(record.clockOutAt) < closeAt
        ) {
          const [automaticClose] = await tx
            .select({ id: auditEvents.id })
            .from(auditEvents)
            .where(
              and(
                eq(auditEvents.organisationId, organisation.organisationId),
                eq(auditEvents.entityId, record.id),
                eq(auditEvents.action, "site-visit-auto-clock-out"),
                sql`(${auditEvents.afterSummary}->>'clockOutAt')::timestamptz = ${record.clockOutAt}::timestamptz`,
              ),
            )
            .limit(1);
          if (automaticClose) {
            await tx
              .update(attendanceRecords)
              .set({
                clockOutAt: null,
                calculatedHours: "0",
                updatedAt: new Date(),
                updatedBy: visit.updatedBy,
              })
              .where(eq(attendanceRecords.id, record.id));
            record = { ...record, clockOutAt: null };
          }
        }
        if (visit.origin === "Home" && at >= start && !record) {
          const id = randomUUID();
          const hours =
            at >= closeAt && !hasReturned
              ? Math.max(0, (closeAt.getTime() - start.getTime()) / 3_600_000)
              : 0;
          await tx.insert(attendanceRecords).values({
            id,
            organisationId: organisation.organisationId,
            employeeId: visit.employeeId,
            date: visit.date,
            clockInAt: start.toISOString(),
            clockOutAt: null,
            source: "Site Visit Auto",
            workMode: "Approved Site Visit",
            siteVisitId: visit.id,
            status: "Present",
            calculatedHours: String(hours),
            createdBy: visit.createdBy,
            updatedBy: visit.updatedBy,
          } as typeof attendanceRecords.$inferInsert);
          record = (
            await tx.select().from(attendanceRecords).where(eq(attendanceRecords.id, id)).limit(1)
          )[0];
          siteVisits += 1;
          await tx.insert(auditEvents).values({
            organisationId: organisation.organisationId,
            actorDisplayName: "VIA background worker",
            activeRole: "Super Admin",
            actorRoles: ["Super Admin"],
            action: "auto-create",
            module: "attendance",
            entityType: "attendance-record",
            entityId: id,
            afterSummary: { siteVisitId: visit.id, source: "Site Visit Auto" },
            reason: "Approved home-origin site visit schedule",
            riskLevel: "Medium",
          } as typeof auditEvents.$inferInsert);
        }
        if (
          record?.clockInAt &&
          !protectsAttendanceFromAutomation(record) &&
          at >= closeAt &&
          closeAt >= start &&
          !record.clockOutAt &&
          !hasReturned &&
          new Date(record.clockInAt) < closeAt
        ) {
          const hours = Math.max(
            0,
            Math.min(
              24,
              (closeAt.getTime() - new Date(record.clockInAt).getTime()) / 3_600_000 -
                Number(record.breakMinutes ?? 0) / 60,
            ),
          );
          await tx
            .update(attendanceRecords)
            .set({
              clockOutAt: closeAt.toISOString(),
              calculatedHours: String(hours),
              updatedAt: new Date(),
              updatedBy: visit.updatedBy,
            })
            .where(and(eq(attendanceRecords.id, record.id), isNull(attendanceRecords.clockOutAt)));
          await tx.insert(auditEvents).values({
            organisationId: organisation.organisationId,
            actorDisplayName: "VIA background worker",
            activeRole: "Super Admin",
            actorRoles: ["Super Admin"],
            action: "site-visit-auto-clock-out",
            module: "attendance",
            entityType: "attendance-record",
            entityId: record.id,
            afterSummary: {
              siteVisitId: visit.id,
              clockOutAt: closeAt.toISOString(),
              calculatedHours: hours,
            },
            reason:
              visit.origin === "Office"
                ? "Approved office-origin duty: actual finish or automatic approved end; no return recorded"
                : "Approved home-origin duty: actual finish or automatic approved end",
            riskLevel: "Medium",
          } as typeof auditEvents.$inferInsert);
          await tx
            .update(siteVisitRequests)
            .set({
              details: {
                ...visit.details,
                attendanceClosedAt: closeAt.toISOString(),
                attendanceCloseKind:
                  visit.details.finishedAt && new Date(visit.details.finishedAt) <= scheduledClose
                    ? "Reported finish"
                    : "Automatic",
              },
            })
            .where(eq(siteVisitRequests.id, visit.id));
          siteVisits += 1;
        }
        if (
          visit.origin === "Office" &&
          at >= (visit.details.returnPlan ? closeAt : end) &&
          !record
        ) {
          const id = randomUUID();
          const created = await tx
            .insert(attendanceExceptionCases)
            .values({
              id,
              organisationId: organisation.organisationId,
              employeeId: visit.employeeId,
              type: "Site Visit No Clock-In",
              siteVisitId: visit.id,
              date: visit.date,
              destination: visit.destination,
              status: "Open",
              createdBy: visit.createdBy,
              updatedBy: visit.updatedBy,
            } as typeof attendanceExceptionCases.$inferInsert)
            .onConflictDoNothing()
            .returning({ id: attendanceExceptionCases.id });
          exceptions += created.length;
          if (created.length)
            await tx.insert(auditEvents).values({
              organisationId: organisation.organisationId,
              actorDisplayName: "VIA background worker",
              activeRole: "Super Admin",
              actorRoles: ["Super Admin"],
              action: "open-exception",
              module: "attendance",
              entityType: "attendance-exception",
              entityId: id,
              afterSummary: { siteVisitId: visit.id, status: "Open" },
              reason: "Office-origin site visit ended without an office clock-in",
              riskLevel: "High",
            } as typeof auditEvents.$inferInsert);
        }
        if (
          (at >= closeAt || hasReturned) &&
          (visit.origin !== "Office" ||
            at >= closeAt ||
            !!returnPunch ||
            !!record?.clockOutAt ||
            !record)
        )
          await tx
            .update(siteVisitRequests)
            .set({
              status: "Completed",
              ...(record ? { attendanceRecordId: record.id } : {}),
              updatedAt: new Date(),
              updatedBy: visit.updatedBy,
            })
            .where(eq(siteVisitRequests.id, visit.id));
      }
    });
  reminders += await enqueueMissingClockoutReminders(at);
  return { reminders, siteVisits, exceptions, reconciled };
}
