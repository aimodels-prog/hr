import "@tanstack/react-start/server-only";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { readLeaderboardSettings } from "../../data/weekly-recognition.ts";
import { getDatabaseClient } from "../client.ts";
import { employees } from "../schema/employee.ts";
import { appSettings } from "../schema/organisation.ts";
import { auditEvents } from "../schema/system.ts";
import type { VerifiedActor } from "../utils.server.ts";

type SettingsActor = Pick<
  VerifiedActor,
  "userId" | "employeeId" | "displayName" | "roles" | "activeRole"
>;

function assertCanManage(actor: SettingsActor) {
  if (!["HR", "Super Admin"].includes(actor.activeRole))
    throw new Error("Only HR and Super Admin can manage leaderboard visibility.");
}

export async function getAttendanceLeaderboardSettings(
  organisationId: string,
  actor: SettingsActor,
) {
  assertCanManage(actor);
  const db = getDatabaseClient();
  const [row] = await db
    .select({ additional: appSettings.additionalSettings })
    .from(appSettings)
    .where(eq(appSettings.organisationId, organisationId))
    .limit(1);
  if (!row) throw new Error("Organisation settings are not configured.");
  const settings = readLeaderboardSettings(row.additional);
  const people = await db
    .select({ id: employees.id, name: employees.legalName })
    .from(employees)
    .where(
      and(
        eq(employees.organisationId, organisationId),
        settings.hiddenEmployeeIds.length
          ? or(isNull(employees.archivedAt), inArray(employees.id, settings.hiddenEmployeeIds))
          : isNull(employees.archivedAt),
      ),
    )
    .orderBy(employees.legalName);
  return { settings, people };
}

export async function saveAttendanceLeaderboardSettings(
  organisationId: string,
  input: { enabled: boolean; hiddenEmployeeIds: string[]; revision: number },
  actor: SettingsActor,
) {
  assertCanManage(actor);
  return getDatabaseClient().transaction(async (tx) => {
    const [row] = await tx
      .select({ id: appSettings.id, additional: appSettings.additionalSettings })
      .from(appSettings)
      .where(eq(appSettings.organisationId, organisationId))
      .limit(1)
      .for("update");
    if (!row) throw new Error("Organisation settings are not configured.");
    const before = readLeaderboardSettings(row.additional);
    if (before.revision !== input.revision)
      throw new Error("Leaderboard settings changed. Refresh and try again.");
    const hiddenEmployeeIds = [...new Set(input.hiddenEmployeeIds)].sort();
    if (hiddenEmployeeIds.length) {
      const matched = await tx
        .select({ id: employees.id })
        .from(employees)
        .where(
          and(
            eq(employees.organisationId, organisationId),
            inArray(employees.id, hiddenEmployeeIds),
          ),
        );
      if (matched.length !== hiddenEmployeeIds.length)
        throw new Error("One of the selected employees is not in this organisation.");
    }
    const settings = { enabled: input.enabled, hiddenEmployeeIds, revision: input.revision + 1 };
    await tx
      .update(appSettings)
      .set({
        additionalSettings: sql`${appSettings.additionalSettings} || ${JSON.stringify({ attendanceLeaderboard: settings })}::jsonb`,
        updatedAt: new Date(),
        updatedBy: actor.userId,
        recordVersion: sql`${appSettings.recordVersion} + 1`,
      })
      .where(and(eq(appSettings.id, row.id), eq(appSettings.organisationId, organisationId)));
    await tx.insert(auditEvents).values({
      organisationId,
      actorUserId: actor.userId,
      actorEmployeeId: actor.employeeId,
      actorDisplayName: actor.displayName,
      actorRoles: actor.roles,
      activeRole: actor.activeRole,
      action: "update",
      module: "attendance",
      entityType: "attendance-leaderboard",
      entityId: row.id,
      beforeSummary: before,
      afterSummary: settings,
      reason: "Changed attendance leaderboard visibility",
      riskLevel: "Medium",
    });
    return settings;
  });
}
