import "@tanstack/react-start/server-only";

import { randomUUID } from "node:crypto";
import { and, asc, eq, isNull } from "drizzle-orm";
import { getDatabaseClient } from "../client.ts";
import { locations } from "../schema/master-data.ts";
import {
  candidateApplications,
  candidates,
  recruitmentDocuments,
  vacancies,
} from "../schema/recruitment.ts";
import { auditEvents } from "../schema/system.ts";
import type { AuditActorContext } from "./master-data.repository.server.ts";

function requireRecruitmentEditor(actor: AuditActorContext) {
  if (!actor.userId || !["HR", "Super Admin"].includes(actor.activeRole)) {
    throw new Error("Only HR or a Super Admin can add candidates to vacancies.");
  }
  return actor.userId;
}

function vacancyEligibility(candidate: typeof candidates.$inferSelect | undefined) {
  if (
    !candidate ||
    candidate.archivedAt ||
    candidate.mergedIntoId ||
    ["Archived", "Withdrawn", "Hired"].includes(candidate.stage)
  )
    return "This candidate is not available for a vacancy.";
  if (candidate.doNotContact) return "This candidate is marked Do Not Contact.";
  if (candidate.consentStatus !== "Confirmed")
    return "The candidate’s consent must be confirmed before adding them to a vacancy.";
  if (!candidate.cvFileId) return "This candidate has no CV on file.";
  return null;
}

export async function listVacanciesForPoolCandidate(
  organisationId: string,
  candidateId: string,
  actor: AuditActorContext,
) {
  requireRecruitmentEditor(actor);
  const db = getDatabaseClient();
  const [candidate] = await db
    .select()
    .from(candidates)
    .where(and(eq(candidates.organisationId, organisationId), eq(candidates.id, candidateId)))
    .limit(1);
  const reason = vacancyEligibility(candidate);
  if (reason) return { reason, vacancies: [] };
  const openings = await db
    .select({
      id: vacancies.id,
      title: vacancies.title,
      location: locations.name,
      existingApplicationId: candidateApplications.id,
    })
    .from(vacancies)
    .leftJoin(
      locations,
      and(eq(locations.id, vacancies.locationId), eq(locations.organisationId, organisationId)),
    )
    .leftJoin(
      candidateApplications,
      and(
        eq(candidateApplications.vacancyId, vacancies.id),
        eq(candidateApplications.candidateId, candidateId),
        eq(candidateApplications.organisationId, organisationId),
      ),
    )
    .where(
      and(
        eq(vacancies.organisationId, organisationId),
        eq(vacancies.status, "Open"),
        isNull(vacancies.archivedAt),
      ),
    )
    .orderBy(asc(vacancies.title), asc(locations.name), asc(vacancies.id));
  return { reason: null, vacancies: openings };
}

export async function addPoolCandidateToVacancy(
  organisationId: string,
  input: { vacancyId: string; candidateId: string },
  actor: AuditActorContext,
) {
  const userId = requireRecruitmentEditor(actor);
  return getDatabaseClient().transaction(async (tx) => {
    // Use the same vacancy → candidate lock order as shortlist changes.
    const [vacancy] = await tx
      .select({ title: vacancies.title })
      .from(vacancies)
      .where(
        and(
          eq(vacancies.organisationId, organisationId),
          eq(vacancies.id, input.vacancyId),
          eq(vacancies.status, "Open"),
          isNull(vacancies.archivedAt),
        ),
      )
      .for("update")
      .limit(1);
    if (!vacancy) throw new Error("That vacancy is no longer open.");
    const [candidate] = await tx
      .select()
      .from(candidates)
      .where(
        and(eq(candidates.organisationId, organisationId), eq(candidates.id, input.candidateId)),
      )
      .for("update")
      .limit(1);
    const reason = vacancyEligibility(candidate);
    if (!candidate || reason || !candidate.cvFileId)
      throw new Error(reason ?? "This candidate has no CV on file.");

    const [existing] = await tx
      .select({ id: candidateApplications.id })
      .from(candidateApplications)
      .where(
        and(
          eq(candidateApplications.organisationId, organisationId),
          eq(candidateApplications.vacancyId, input.vacancyId),
          eq(candidateApplications.candidateId, candidate.id),
        ),
      )
      .limit(1);
    if (existing)
      return { applicationId: existing.id, vacancyTitle: vacancy.title, alreadyAdded: true };
    const [cv] = await tx
      .select({ id: recruitmentDocuments.id })
      .from(recruitmentDocuments)
      .where(
        and(
          eq(recruitmentDocuments.id, candidate.cvFileId),
          eq(recruitmentDocuments.organisationId, organisationId),
          isNull(recruitmentDocuments.archivedAt),
        ),
      )
      .limit(1);
    if (!cv)
      throw new Error("The CV on file is no longer available. Check the candidate’s documents.");

    const id = randomUUID();
    const [created] = await tx
      .insert(candidateApplications)
      .values({
        id,
        organisationId,
        vacancyId: input.vacancyId,
        candidateId: candidate.id,
        cvFileId: cv.id,
        referenceId: `APP-${new Date().getUTCFullYear()}-${id.slice(0, 8).toUpperCase()}`,
        status: "New",
        noticePeriod: candidate.noticePeriod ?? "To be confirmed",
        source: "Candidate Pool",
        consentGiven: true,
        consentedAt: candidate.consentUpdatedAt ?? new Date().toISOString(),
        createdBy: userId,
        updatedBy: userId,
      })
      .onConflictDoNothing({
        target: [candidateApplications.candidateId, candidateApplications.vacancyId],
      })
      .returning({ id: candidateApplications.id });
    if (!created) {
      const [concurrent] = await tx
        .select({ id: candidateApplications.id })
        .from(candidateApplications)
        .where(
          and(
            eq(candidateApplications.organisationId, organisationId),
            eq(candidateApplications.vacancyId, input.vacancyId),
            eq(candidateApplications.candidateId, candidate.id),
          ),
        )
        .limit(1);
      if (!concurrent) throw new Error("The application could not be added. Please try again.");
      return { applicationId: concurrent.id, vacancyTitle: vacancy.title, alreadyAdded: true };
    }
    if (candidate.stage === "Sourced") {
      await tx
        .update(candidates)
        .set({
          stage: "Applied",
          updatedAt: new Date(),
          updatedBy: userId,
          recordVersion: candidate.recordVersion + 1,
        })
        .where(and(eq(candidates.id, candidate.id), eq(candidates.organisationId, organisationId)));
    }
    await tx.insert(auditEvents).values({
      organisationId,
      actorUserId: userId,
      actorEmployeeId: actor.employeeId,
      actorDisplayName: actor.displayName,
      activeRole: actor.activeRole,
      actorRoles: actor.roles ?? [],
      action: "add-from-candidate-pool",
      module: "recruitment",
      entityType: "candidate-application",
      entityId: created.id,
      afterSummary: {
        candidateId: candidate.id,
        vacancyId: input.vacancyId,
        status: "New",
        source: "Candidate Pool",
      },
    });
    return { applicationId: created.id, vacancyTitle: vacancy.title, alreadyAdded: false };
  });
}
