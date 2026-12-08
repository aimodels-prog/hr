import "@tanstack/react-start/server-only";

import {
  and,
  asc,
  count,
  eq,
  exists,
  isNotNull,
  isNull,
  notExists,
  sql,
  type SQLWrapper,
} from "drizzle-orm";
import { getDatabaseClient } from "../client.ts";
import {
  candidateApplications,
  candidates,
  candidateShortlistFolders,
  candidateShortlistPoolMembers,
  vacancies,
} from "../schema/recruitment.ts";
import { auditEvents } from "../schema/system.ts";
import type { AuditActorContext } from "./master-data.repository.server.ts";

function requireRecruiter(actor: AuditActorContext): string {
  if (!actor.userId || !["HR", "Super Admin"].includes(actor.activeRole)) {
    throw new Error("Only HR or a Super Admin can manage candidate review.");
  }
  return actor.userId;
}

export async function listShortlistFolders(organisationId: string, actor: AuditActorContext) {
  requireRecruiter(actor);
  return getDatabaseClient()
    .select({ id: candidateShortlistFolders.id, name: candidateShortlistFolders.name })
    .from(candidateShortlistFolders)
    .where(
      and(
        eq(candidateShortlistFolders.organisationId, organisationId),
        isNull(candidateShortlistFolders.archivedAt),
      ),
    )
    .orderBy(asc(candidateShortlistFolders.name), asc(candidateShortlistFolders.id));
}

export async function getShortlistFolderOverview(
  organisationId: string,
  actor: AuditActorContext,
  folderId?: string,
) {
  requireRecruiter(actor);
  const db = getDatabaseClient();
  const members = db
    .select({
      applicationId: candidateApplications.id,
      folderId: candidateApplications.shortlistFolderId,
      candidateId: candidateApplications.candidateId,
      firstName: candidates.firstName,
      lastName: candidates.lastName,
      vacancyTitle: vacancies.title,
      status: candidateApplications.status,
      referenceId: candidateApplications.referenceId,
      cvFileId: candidateApplications.cvFileId,
      firstViewedAt: candidates.firstViewedAt,
    })
    .from(candidateApplications)
    .innerJoin(
      candidates,
      and(
        eq(candidates.id, candidateApplications.candidateId),
        eq(candidates.organisationId, candidateApplications.organisationId),
        isNull(candidates.archivedAt),
        isNull(candidates.mergedIntoId),
      ),
    )
    .innerJoin(
      vacancies,
      and(
        eq(vacancies.id, candidateApplications.vacancyId),
        eq(vacancies.organisationId, candidateApplications.organisationId),
        isNull(vacancies.archivedAt),
      ),
    )
    .where(
      and(
        eq(candidateApplications.organisationId, organisationId),
        isNull(candidateApplications.archivedAt),
        isNotNull(candidateApplications.shortlistFolderId),
      ),
    )
    .as("visible_shortlist_members");
  // If this person also has an application filed here, show that richer row once.
  // Keep the pool bookmark so it reappears if the application is moved or unshortlisted.
  const pool = db
    .select({
      membershipId: candidateShortlistPoolMembers.id,
      folderId: candidateShortlistPoolMembers.folderId,
      candidateId: candidateShortlistPoolMembers.candidateId,
      firstName: candidates.firstName,
      lastName: candidates.lastName,
      cvFileId: candidates.cvFileId,
      firstViewedAt: candidates.firstViewedAt,
      doNotContact: candidates.doNotContact,
    })
    .from(candidateShortlistPoolMembers)
    .innerJoin(
      candidates,
      and(
        eq(candidates.id, candidateShortlistPoolMembers.candidateId),
        eq(candidates.organisationId, organisationId),
        isNull(candidates.archivedAt),
        isNull(candidates.mergedIntoId),
      ),
    )
    .where(
      and(
        eq(candidateShortlistPoolMembers.organisationId, organisationId),
        notExists(
          db
            .select({ id: members.applicationId })
            .from(members)
            .where(
              and(
                eq(members.folderId, candidateShortlistPoolMembers.folderId),
                eq(members.candidateId, candidateShortlistPoolMembers.candidateId),
              ),
            ),
        ),
      ),
    )
    .as("visible_shortlist_pool_members");

  const viewed = (
    viewedAt: SQLWrapper,
    cvFileId: SQLWrapper,
  ) => sql<boolean>`(${viewedAt} IS NOT NULL OR EXISTS (
    SELECT 1 FROM ${auditEvents} WHERE ${auditEvents.organisationId} = ${organisationId}
      AND ${auditEvents.entityId} = ${cvFileId} AND ${auditEvents.module} = 'recruitment'
      AND ${auditEvents.action} = 'candidate_cv_opened' AND ${auditEvents.entityType} = 'recruitment-document'
  ))`;

  const [applicationFolders, poolCounts] = await Promise.all([
    db
      .select({
        id: candidateShortlistFolders.id,
        name: candidateShortlistFolders.name,
        applicationCount: count(members.applicationId),
      })
      .from(candidateShortlistFolders)
      .leftJoin(members, eq(members.folderId, candidateShortlistFolders.id))
      .where(
        and(
          eq(candidateShortlistFolders.organisationId, organisationId),
          isNull(candidateShortlistFolders.archivedAt),
        ),
      )
      .groupBy(candidateShortlistFolders.id, candidateShortlistFolders.name)
      .orderBy(asc(candidateShortlistFolders.name), asc(candidateShortlistFolders.id)),
    db
      .select({ folderId: pool.folderId, poolCount: count(pool.membershipId) })
      .from(pool)
      .groupBy(pool.folderId),
  ]);
  const countByFolder = new Map(poolCounts.map((item) => [item.folderId, item.poolCount]));
  const folders = applicationFolders.map((folder) => ({
    ...folder,
    poolCount: countByFolder.get(folder.id) ?? 0,
  }));
  const selectedFolder = folderId
    ? (folders.find((folder) => folder.id === folderId) ?? null)
    : null;
  const [applications, poolCandidates] = selectedFolder
    ? await Promise.all([
        db
          .select({
            applicationId: members.applicationId,
            candidateId: members.candidateId,
            firstName: members.firstName,
            lastName: members.lastName,
            vacancyTitle: members.vacancyTitle,
            status: members.status,
            referenceId: members.referenceId,
            viewed: viewed(members.firstViewedAt, members.cvFileId),
          })
          .from(members)
          .where(eq(members.folderId, selectedFolder.id))
          .orderBy(
            asc(members.firstName),
            asc(members.lastName),
            asc(members.vacancyTitle),
            asc(members.applicationId),
          ),
        db
          .select({
            membershipId: pool.membershipId,
            candidateId: pool.candidateId,
            firstName: pool.firstName,
            lastName: pool.lastName,
            doNotContact: pool.doNotContact,
            viewed: viewed(pool.firstViewedAt, pool.cvFileId),
          })
          .from(pool)
          .where(eq(pool.folderId, selectedFolder.id))
          .orderBy(asc(pool.firstName), asc(pool.lastName), asc(pool.membershipId)),
      ])
    : [[], []];
  return { folders, selectedFolder, applications, poolCandidates };
}

export async function setPoolCandidateFolderMembership(
  organisationId: string,
  input: { folderId: string; candidateId: string; action: "save" | "remove" },
  actor: AuditActorContext,
) {
  const userId = requireRecruiter(actor);
  return getDatabaseClient().transaction(async (tx) => {
    const [folder] = await tx
      .select({ id: candidateShortlistFolders.id, name: candidateShortlistFolders.name })
      .from(candidateShortlistFolders)
      .where(
        and(
          eq(candidateShortlistFolders.organisationId, organisationId),
          eq(candidateShortlistFolders.id, input.folderId),
          isNull(candidateShortlistFolders.archivedAt),
        ),
      )
      .limit(1);
    if (!folder) throw new Error("That folder is no longer available.");
    const filters = and(
      eq(candidateShortlistPoolMembers.organisationId, organisationId),
      eq(candidateShortlistPoolMembers.folderId, folder.id),
      eq(candidateShortlistPoolMembers.candidateId, input.candidateId),
    );
    if (input.action === "save") {
      const [candidate] = await tx
        .select({
          stage: candidates.stage,
          doNotContact: candidates.doNotContact,
          consentStatus: candidates.consentStatus,
        })
        .from(candidates)
        .where(
          and(
            eq(candidates.organisationId, organisationId),
            eq(candidates.id, input.candidateId),
            isNull(candidates.archivedAt),
            isNull(candidates.mergedIntoId),
          ),
        )
        .for("update")
        .limit(1);
      if (
        !candidate ||
        ["Archived", "Withdrawn", "Hired"].includes(candidate.stage) ||
        candidate.doNotContact ||
        candidate.consentStatus === "Refused" ||
        candidate.consentStatus === "Expired"
      ) {
        throw new Error("This candidate is not available to save for future recruitment.");
      }
    }
    const [membership] =
      input.action === "save"
        ? await tx
            .insert(candidateShortlistPoolMembers)
            .values({
              organisationId,
              folderId: folder.id,
              candidateId: input.candidateId,
              createdBy: userId,
            })
            .onConflictDoNothing()
            .returning({ id: candidateShortlistPoolMembers.id })
        : await tx
            .delete(candidateShortlistPoolMembers)
            .where(filters)
            .returning({ id: candidateShortlistPoolMembers.id });
    if (membership)
      await tx.insert(auditEvents).values({
        organisationId,
        actorUserId: userId,
        actorEmployeeId: actor.employeeId,
        actorDisplayName: actor.displayName,
        activeRole: actor.activeRole,
        actorRoles: actor.roles ?? [],
        action: input.action === "save" ? "save-pool-candidate" : "remove-pool-candidate",
        module: "recruitment",
        entityType: "candidate-shortlist-folder",
        entityId: folder.id,
        afterSummary: { candidateId: input.candidateId, poolBookmark: input.action === "save" },
      });
    return { id: folder.id, name: folder.name };
  });
}

export async function createShortlistFolder(
  organisationId: string,
  name: string,
  actor: AuditActorContext,
) {
  const userId = requireRecruiter(actor);
  const cleanName = name.trim();
  if (!cleanName || cleanName.length > 80)
    throw new Error("Enter a folder name (up to 80 characters).");
  return getDatabaseClient().transaction(async (tx) => {
    const [folder] = await tx
      .insert(candidateShortlistFolders)
      .values({ organisationId, name: cleanName, createdBy: userId, updatedBy: userId })
      .onConflictDoNothing()
      .returning({ id: candidateShortlistFolders.id, name: candidateShortlistFolders.name });
    if (!folder) throw new Error("A shortlist folder with that name already exists.");
    await tx.insert(auditEvents).values({
      organisationId,
      actorUserId: userId,
      actorEmployeeId: actor.employeeId,
      actorDisplayName: actor.displayName,
      activeRole: actor.activeRole,
      actorRoles: actor.roles ?? [],
      action: "create",
      module: "recruitment",
      entityType: "candidate-shortlist-folder",
      entityId: folder.id,
      afterSummary: { name: folder.name },
    });
    return folder;
  });
}

/** Mark the first human view only; profile reads and cache hydration do not count. */
export async function markCandidateViewed(
  organisationId: string,
  candidateId: string,
  actor: AuditActorContext,
  applicationId?: string,
) {
  const userId = requireRecruiter(actor);
  return getDatabaseClient().transaction(async (tx) => {
    const viewedAt = new Date().toISOString();
    const [changed] = await tx
      .update(candidates)
      .set({ firstViewedAt: viewedAt })
      .where(
        and(
          eq(candidates.id, candidateId),
          eq(candidates.organisationId, organisationId),
          isNull(candidates.archivedAt),
          isNull(candidates.mergedIntoId),
          isNull(candidates.firstViewedAt),
          applicationId
            ? exists(
                tx
                  .select({ id: candidateApplications.id })
                  .from(candidateApplications)
                  .where(
                    and(
                      eq(candidateApplications.id, applicationId),
                      eq(candidateApplications.organisationId, organisationId),
                      eq(candidateApplications.candidateId, candidateId),
                      isNull(candidateApplications.archivedAt),
                    ),
                  ),
              )
            : undefined,
        ),
      )
      .returning({ id: candidates.id });
    if (!changed) return;
    await tx.insert(auditEvents).values({
      organisationId,
      actorUserId: userId,
      actorEmployeeId: actor.employeeId,
      actorDisplayName: actor.displayName,
      activeRole: actor.activeRole,
      actorRoles: actor.roles ?? [],
      action: "first-view",
      module: "recruitment",
      entityType: "candidate",
      entityId: changed.id,
      afterSummary: {
        source: applicationId ? "application-preview" : "profile",
        ...(applicationId ? { applicationId } : {}),
      },
    });
  });
}
