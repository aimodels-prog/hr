import "@tanstack/react-start/server-only";
import { sql } from "drizzle-orm";
import {
  staffCancellationAvailable,
  type StaffCancellationModule,
} from "../../data/request-cancellation.ts";
import { getDatabaseClient } from "../client.ts";
import { auditEvents } from "../schema/system.ts";
import { cancelSiteVisitInDatabase } from "./attendance.repository.server.ts";
import { requestLeaveChangeInDatabase } from "./leave.repository.server.ts";
import type { AuditActorContext } from "./master-data.repository.server.ts";
import { decideTimeAway } from "./time-away.repository.server.ts";
import { withdrawTrainingRequestInDatabase } from "./training.repository.server.ts";
import { withdrawTravelRequestInDatabase } from "./travel.repository.server.ts";

const records = {
  Timesheets: { table: "timesheets", module: "timesheets", entity: "timesheet" },
  "Attendance corrections": {
    table: "attendance_corrections",
    module: "attendance",
    entity: "attendance-correction",
  },
  Overtime: { table: "overtime_claims", module: "overtime", entity: "overtime-claim" },
  "Profile updates": {
    table: "profile_change_requests",
    module: "core-hr",
    entity: "profile-change-request",
  },
} as const;

export async function cancelOwnPendingRequestInDatabase(
  org: string,
  module: StaffCancellationModule,
  id: string,
  version: number,
  actor: AuditActorContext,
) {
  if (!actor.userId || !actor.employeeId) throw new Error("A verified employee is required.");
  const reason = "Cancelled by the requester before final approval";
  switch (module) {
    case "Leave":
      return requestLeaveChangeInDatabase(
        org,
        id,
        { kind: "withdraw", expectedVersion: version },
        actor,
      );
    case "Time Away":
      await decideTimeAway(
        org,
        { id, version, action: "Cancel", note: reason, ownCancellation: true },
        actor,
      );
      return;
    case "Visits":
      return cancelSiteVisitInDatabase(org, id, reason, actor, version);
    case "Travel":
      return withdrawTravelRequestInDatabase(org, id, actor, version);
    case "Training":
      return withdrawTrainingRequestInDatabase(org, id, reason, actor, version);
  }
  const source = records[module];
  const table = sql.identifier(source.table);
  await getDatabaseClient().transaction(async (tx) => {
    const target = sql`organisation_id = ${org} AND id = ${id} AND employee_id = ${actor.employeeId} AND archived_at IS NULL`;
    const [row] = await tx.execute<{ status: string; version: number }>(
      sql`select status::text as status, record_version as version from ${table} where ${target} for update`,
    );
    if (!row || row.version !== version || !staffCancellationAvailable(module, row.status))
      throw new Error("This request is no longer pending or has changed. Refresh and try again.");

    // Keep all draft and daily entry data; only the submitted review cycle is reset.
    const status = module === "Timesheets" ? "Draft" : "Cancelled";
    await tx.execute(sql`
      update ${table} set status = ${status}, updated_by = ${actor.userId},
        updated_at = now(), record_version = record_version + 1
        ${
          module === "Timesheets"
            ? sql`, submitted_at = null, supervisor_reviewed_at = null, supervisor_reviewed_by = null, manager_notes = null`
            : sql``
        }
      where ${target}
    `);
    await tx.insert(auditEvents).values({
      organisationId: org,
      actorUserId: actor.userId,
      actorEmployeeId: actor.employeeId,
      actorDisplayName: actor.displayName,
      activeRole: actor.activeRole,
      actorRoles: actor.roles ?? [],
      action: module === "Timesheets" ? "cancel-submission" : "cancel",
      module: source.module,
      entityType: source.entity,
      entityId: id,
      beforeSummary: { status: row.status },
      afterSummary: { status },
      reason,
      riskLevel: "Medium",
    });
  });
}
