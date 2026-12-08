import "@tanstack/react-start/server-only";
import { verifyDelegatedApproval, type DelegatedApproval } from "../../data/delegated-approval.ts";
import { delegatedReviewer } from "./delegated-approval.repository.server.ts";
import { and, eq, isNull, or, sql, desc, asc, inArray } from "drizzle-orm";
import { getDatabaseClient } from "../client.ts";
import { timeAway } from "../schema/time-away.ts";
import { employees, users, userRoles, roles } from "../schema/employee.ts";
import { auditEvents, notifications } from "../schema/system.ts";
import { appSettings } from "../schema/organisation.ts";
import { hrIndependentReviewAssignments } from "../schema/hr-independent-review.ts";
import {
  actorIsIndependentHrReviewer,
  assignIndependentHrReviewer,
  assignedIndependentHrReviewer,
  independentReviewerForHrEmployee,
} from "./independent-hr-review.repository.server.ts";
import { canRecordTimeAway, timeAwayDate, timeAwayInput } from "../../data/time-away.ts";
import { isAttendanceTracked, readAttendanceTracking } from "../../data/attendance-tracking.ts";
import type { AuditActorContext } from "./master-data.repository.server.ts";

const hr = (actor: AuditActorContext) => actor.activeRole === "HR";
function employeeScope(actor: AuditActorContext) {
  if (hr(actor)) return undefined;
  return or(
    eq(employees.id, actor.employeeId ?? "00000000-0000-0000-0000-000000000000"),
    actor.activeRole === "Line Manager" && actor.employeeId
      ? eq(employees.lineManagerId, actor.employeeId)
      : sql`false`,
  );
}
export async function listTimeAway(org: string, date: string, actor: AuditActorContext) {
  timeAwayDate.parse(date);
  const db = getDatabaseClient();
  const people = await db
    .select({ id: employees.id, name: employees.legalName, email: employees.workEmail })
    .from(employees)
    .where(
      and(eq(employees.organisationId, org), isNull(employees.archivedAt), employeeScope(actor)),
    )
    .orderBy(employees.legalName);
  const rows = await db
    .select({
      record: timeAway,
      name: employees.legalName,
      independentReviewerEmployeeId: hrIndependentReviewAssignments.reviewerEmployeeId,
      independentReviewerName: sql<
        string | null
      >`(SELECT reviewer.legal_name FROM employees reviewer
        WHERE reviewer.id=${hrIndependentReviewAssignments.reviewerEmployeeId}
          AND reviewer.organisation_id=${org}::uuid)`,
    })
    .from(timeAway)
    .innerJoin(
      employees,
      and(eq(employees.id, timeAway.employeeId), eq(employees.organisationId, org)),
    )
    .leftJoin(
      hrIndependentReviewAssignments,
      and(
        eq(hrIndependentReviewAssignments.organisationId, org),
        eq(hrIndependentReviewAssignments.module, "Time Away"),
        eq(hrIndependentReviewAssignments.requestId, timeAway.id),
        isNull(hrIndependentReviewAssignments.archivedAt),
      ),
    )
    .where(
      and(
        eq(timeAway.organisationId, org),
        eq(timeAway.date, date),
        isNull(timeAway.archivedAt),
        hr(actor)
          ? undefined
          : or(
              employeeScope(actor),
              eq(
                hrIndependentReviewAssignments.reviewerEmployeeId,
                actor.employeeId ?? "00000000-0000-0000-0000-000000000000",
              ),
            ),
      ),
    )
    .orderBy(desc(timeAway.createdAt));
  const [settings] = await db
    .select({ additional: appSettings.additionalSettings })
    .from(appSettings)
    .where(eq(appSettings.organisationId, org))
    .limit(1);
  const returns = rows.length
    ? await db
        .select({ entityId: auditEvents.entityId, occurredAt: auditEvents.occurredAt })
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.organisationId, org),
            eq(auditEvents.entityType, "time-away"),
            eq(auditEvents.action, "time-away-return"),
            inArray(
              auditEvents.entityId,
              rows.map(({ record }) => record.id),
            ),
          ),
        )
        .orderBy(asc(auditEvents.occurredAt))
    : [];
  const returnedAtById = new Map<string, string>();
  for (const item of returns)
    if (!returnedAtById.has(item.entityId)) returnedAtById.set(item.entityId, item.occurredAt);
  const tracking = readAttendanceTracking(settings?.additional);
  return {
    people,
    rows: rows.map(({ record, name, independentReviewerEmployeeId, independentReviewerName }) => ({
      ...record,
      name,
      independentReviewerEmployeeId,
      independentReviewerName,
      returnedAt: returnedAtById.get(record.id) ?? null,
      canConfirmOfficeReturn: isAttendanceTracked(tracking, record.employeeId, record.date),
    })),
    selfId: actor.employeeId ?? null,
    canReview:
      hr(actor) ||
      rows.some(
        (row) =>
          row.independentReviewerEmployeeId === actor.employeeId &&
          actor.activeRole !== "Super Admin",
      ),
  };
}

/** Read-only attendance overlay; approval permissions remain in decideTimeAway. */
export async function listTimeAwayMonth(org: string, month: string, actor: AuditActorContext) {
  if (!/^(?:19|20)\d{2}-(?:0[1-9]|1[0-2])$/.test(month)) throw new Error("Choose a valid month.");
  if (!["HR", "Super Admin"].includes(actor.activeRole))
    throw new Error("Only HR can view organisation time-away totals.");
  const start = `${month}-01`;
  const next = new Date(`${start}T12:00:00Z`);
  next.setUTCMonth(next.getUTCMonth() + 1);
  const end = next.toISOString().slice(0, 10);
  return getDatabaseClient()
    .select({
      id: timeAway.id,
      employeeId: timeAway.employeeId,
      date: timeAway.date,
      startTime: timeAway.startTime,
      endTime: timeAway.endTime,
      category: timeAway.category,
      treatment: timeAway.treatment,
    })
    .from(timeAway)
    .where(
      and(
        eq(timeAway.organisationId, org),
        sql`${timeAway.date} >= ${start}::date AND ${timeAway.date} < ${end}::date`,
        eq(timeAway.status, "Approved"),
        isNull(timeAway.archivedAt),
      ),
    );
}
/** Staff can see their own approved day treatment without gaining HR review access. */
export async function listOwnApprovedTimeAwayMonth(
  org: string,
  month: string,
  actor: AuditActorContext,
) {
  if (!/^(?:19|20)\d{2}-(?:0[1-9]|1[0-2])$/.test(month)) throw new Error("Choose a valid month.");
  if (!actor.employeeId) throw new Error("An employee profile is required.");
  const start = `${month}-01`;
  const next = new Date(`${start}T12:00:00Z`);
  next.setUTCMonth(next.getUTCMonth() + 1);
  const end = next.toISOString().slice(0, 10);
  return getDatabaseClient()
    .select({
      id: timeAway.id,
      date: timeAway.date,
      startTime: timeAway.startTime,
      endTime: timeAway.endTime,
      treatment: timeAway.treatment,
    })
    .from(timeAway)
    .where(
      and(
        eq(timeAway.organisationId, org),
        eq(timeAway.employeeId, actor.employeeId),
        sql`${timeAway.date} >= ${start}::date AND ${timeAway.date} < ${end}::date`,
        eq(timeAway.status, "Approved"),
        isNull(timeAway.archivedAt),
      ),
    );
}
export async function recordTimeAway(org: string, raw: unknown, actor: AuditActorContext) {
  const input = timeAwayInput.parse(raw);
  if (!actor.userId) throw new Error("Sign in before recording time away.");
  return getDatabaseClient().transaction(async (tx) => {
    // Serialises creation for a person/day, including concurrent duplicate submissions.
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${org + input.employeeId + input.date + ":time-away"},0))`,
    );
    const [person] = await tx
      .select()
      .from(employees)
      .where(
        and(
          eq(employees.organisationId, org),
          eq(employees.id, input.employeeId),
          isNull(employees.archivedAt),
        ),
      );
    if (
      !person ||
      !canRecordTimeAway(actor.activeRole, actor.employeeId, person.id, person.lineManagerId)
    )
      throw new Error("You can record time away only for yourself or your authorised team.");
    const [overlap] = await tx
      .select({ id: timeAway.id })
      .from(timeAway)
      .where(
        and(
          eq(timeAway.organisationId, org),
          eq(timeAway.employeeId, input.employeeId),
          eq(timeAway.date, input.date),
          isNull(timeAway.archivedAt),
          inArray(timeAway.status, ["Pending HR", "Approved"]),
          sql`${timeAway.startTime} < ${input.endTime} AND ${timeAway.endTime} > ${input.startTime}`,
        ),
      );
    if (overlap) throw new Error("Time away is already recorded for part of this period.");
    const [record] = await tx
      .insert(timeAway)
      .values({ ...input, organisationId: org, createdBy: actor.userId!, updatedBy: actor.userId! })
      .returning();
    if (!record) throw new Error("Time away could not be saved.");
    const independentReviewer = await independentReviewerForHrEmployee(org, input.employeeId, tx);
    if (independentReviewer?.userId === actor.userId)
      throw new Error(
        "The assigned reviewer cannot record this request on the employee's behalf. Ask another authorised person to record it.",
      );
    if (independentReviewer)
      await assignIndependentHrReviewer(
        org,
        "Time Away",
        record.id,
        input.employeeId,
        independentReviewer.employeeId,
        actor.userId,
        tx,
      );
    const reviewers = independentReviewer
      ? [{ id: independentReviewer.userId }]
      : await tx
          .selectDistinct({ id: users.id })
          .from(users)
          .innerJoin(
            userRoles,
            and(eq(userRoles.userId, users.id), eq(userRoles.organisationId, org)),
          )
          .innerJoin(roles, eq(roles.id, userRoles.roleId))
          .where(
            and(
              eq(users.organisationId, org),
              eq(users.status, "Active"),
              eq(roles.code, "HR"),
              sql`${users.id} <> ${actor.userId}::uuid`,
              sql`${users.employeeId} IS DISTINCT FROM ${input.employeeId}::uuid`,
            ),
          );
    for (const reviewer of reviewers)
      await tx
        .insert(notifications)
        .values({
          organisationId: org,
          recipientUserId: reviewer.id,
          type: "time_away.submitted",
          title: independentReviewer ? "Time away needs your review" : "Time away needs HR review",
          message: `${person.legalName}: ${input.date}, ${input.startTime}–${input.endTime}. Review the record and choose how this time should be treated.`,
          link: {
            entityType: "time-away",
            entityId: record.id,
            path: `/staff/time-away?date=${input.date}&review=${record.id}`,
          },
          deduplicationKey: `time-away:${record.id}:review`,
          createdBy: actor.userId!,
          updatedBy: actor.userId!,
        })
        .onConflictDoNothing();
    const owners = await tx
      .select({ id: users.id })
      .from(users)
      .where(
        and(
          eq(users.organisationId, org),
          eq(users.employeeId, input.employeeId),
          eq(users.status, "Active"),
        ),
      );
    const [reviewerPerson] = independentReviewer
      ? await tx
          .select({ name: employees.legalName })
          .from(employees)
          .where(
            and(
              eq(employees.organisationId, org),
              eq(employees.id, independentReviewer.employeeId),
            ),
          )
          .limit(1)
      : [];
    for (const owner of owners)
      await tx
        .insert(notifications)
        .values({
          organisationId: org,
          recipientUserId: owner.id,
          type: "time_away.request_recorded",
          title: "Your time away is awaiting review",
          message: `${input.date}, ${input.startTime}–${input.endTime} was recorded for you. ${reviewerPerson ? `${reviewerPerson.name} will review it.` : "HR will review it."} No pay or leave deduction has been made.`,
          link: {
            entityType: "time-away",
            entityId: record.id,
            path: `/staff/time-away?date=${input.date}&review=${record.id}`,
          },
          deduplicationKey: `time-away:${record.id}:receipt`,
          createdBy: actor.userId!,
          updatedBy: actor.userId!,
        })
        .onConflictDoNothing();
    await tx.insert(auditEvents).values({
      organisationId: org,
      actorUserId: actor.userId,
      actorEmployeeId: actor.employeeId,
      actorDisplayName: actor.displayName,
      activeRole: actor.activeRole,
      actorRoles: actor.roles ?? [],
      action: "time-away-recorded",
      module: "attendance",
      entityType: "time-away",
      entityId: record.id,
      reason: "Recorded time away for HR review",
      riskLevel: "Low",
    });
    return record.id;
  });
}
export async function decideTimeAway(
  org: string,
  input: {
    id: string;
    version: number;
    action: "Approve" | "Reject" | "Cancel";
    ownCancellation?: boolean;
    note: string;
    override?: DelegatedApproval | undefined;
  },
  actor: AuditActorContext,
) {
  if (!actor.userId) throw new Error("Sign in to continue.");
  return getDatabaseClient().transaction(async (tx) => {
    const [record] = await tx
      .select()
      .from(timeAway)
      .where(
        and(
          eq(timeAway.organisationId, org),
          eq(timeAway.id, input.id),
          isNull(timeAway.archivedAt),
        ),
      )
      .for("update");
    if (!record) throw new Error("Time-away record not found.");
    if (record.recordVersion !== input.version || record.status !== "Pending HR")
      throw new Error("This record has already changed. Refresh before continuing.");
    const delegated = verifyDelegatedApproval({
      role: actor.activeRole,
      override: input.override,
      comment: input.note,
      recordVersion: record.recordVersion,
      pending: input.action !== "Cancel",
      self: record.employeeId === actor.employeeId || record.createdBy === actor.userId,
    });
    let onBehalfOf: Awaited<ReturnType<typeof delegatedReviewer>> | undefined;
    if (input.action === "Cancel") {
      if (input.ownCancellation && record.employeeId !== actor.employeeId)
        throw new Error("You can only cancel your own request.");
      if (!hr(actor) && record.employeeId !== actor.employeeId) {
        const [person] = await tx
          .select({ manager: employees.lineManagerId })
          .from(employees)
          .where(and(eq(employees.organisationId, org), eq(employees.id, record.employeeId)));
        if (
          record.createdBy !== actor.userId ||
          actor.activeRole !== "Line Manager" ||
          person?.manager !== actor.employeeId
        )
          throw new Error("You cannot cancel this record.");
      }
    } else {
      const independentReviewer = await assignedIndependentHrReviewer(
        org,
        "Time Away",
        record.id,
        record.employeeId,
        tx,
      );
      if (delegated)
        onBehalfOf = await delegatedReviewer(tx, org, "HR", independentReviewer?.employeeId);
      if (independentReviewer) {
        if (
          !delegated &&
          !actorIsIndependentHrReviewer(actor, record.employeeId, independentReviewer)
        )
          throw new Error("Only the assigned independent reviewer can decide this time away.");
      } else {
        if (await independentReviewerForHrEmployee(org, record.employeeId, tx))
          throw new Error(
            "This HR request needs an independent reviewer assignment before a decision.",
          );
        if (!delegated && !hr(actor)) throw new Error("Only HR can review time away.");
      }
      if (record.employeeId === actor.employeeId || record.createdBy === actor.userId)
        throw new Error("Another HR reviewer must review your own record.");
      if (input.action === "Reject" && !input.note.trim())
        throw new Error("Tell the employee what needs correcting.");
    }
    const status =
      input.action === "Approve"
        ? "Approved"
        : input.action === "Reject"
          ? "Rejected"
          : "Cancelled";
    await tx
      .update(timeAway)
      .set({
        status,
        treatment: input.action === "Approve" ? "Paid time" : null,
        reviewNote: input.note,
        reviewedBy: actor.userId!,
        updatedBy: actor.userId!,
        updatedAt: new Date(),
        recordVersion: record.recordVersion + 1,
      })
      .where(eq(timeAway.id, record.id));
    await tx
      .update(notifications)
      .set({ status: "Dismissed", dismissedAt: new Date().toISOString(), updatedAt: new Date() })
      .where(
        and(
          eq(notifications.organisationId, org),
          eq(notifications.deduplicationKey, `time-away:${record.id}:review`),
        ),
      );
    const recipients = await tx
      .select({ id: users.id })
      .from(users)
      .where(
        and(
          eq(users.organisationId, org),
          eq(users.status, "Active"),
          or(eq(users.employeeId, record.employeeId), eq(users.id, record.createdBy)),
        ),
      );
    for (const person of recipients)
      await tx
        .insert(notifications)
        .values({
          organisationId: org,
          recipientUserId: person.id,
          type: "time_away.decision",
          title: `Time away ${status.toLowerCase()}`,
          message: `${record.date}, ${record.startTime}–${record.endTime}: ${status} by ${actor.displayName}.${input.action === "Approve" ? " Approved time away counts toward paid daily hours and appears separately in attendance and the monthly timesheet." : ""} Open the record for details.`,
          link: {
            entityType: "time-away",
            entityId: record.id,
            path: `/staff/time-away?date=${record.date}`,
          },
          deduplicationKey: `time-away:${record.id}:${status}`,
          createdBy: actor.userId!,
          updatedBy: actor.userId!,
        })
        .onConflictDoNothing();
    await tx.insert(auditEvents).values({
      organisationId: org,
      actorUserId: actor.userId,
      actorEmployeeId: actor.employeeId,
      actorDisplayName: actor.displayName,
      activeRole: actor.activeRole,
      actorRoles: actor.roles ?? [],
      action: `time-away-${status.toLowerCase()}`,
      module: "attendance",
      entityType: "time-away",
      entityId: record.id,
      afterSummary: { status, ...(onBehalfOf ? { onBehalfOf } : {}) },
      reason: input.note.trim() || "HR time-away workflow updated",
      riskLevel: "Low",
    });
  });
}
