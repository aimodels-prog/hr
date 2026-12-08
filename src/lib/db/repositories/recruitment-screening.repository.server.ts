import "@tanstack/react-start/server-only";

import { randomUUID } from "node:crypto";
import { sourcesForCvFilter, type CvSourceFilter } from "../../recruitment/cv-source-filter.ts";
import { latestPreparationPerCandidate } from "../../data/current-preparation.ts";
import { validateInterviewRound } from "../../recruitment/interview-round.ts";
import {
  currentPreliminaryRules,
  PRELIMINARY_RULES_VERSION,
} from "../../recruitment/preliminary-evidence.ts";

import { and, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";

import {
  CV_PROCESSOR_VERSION,
  calculateCvSemanticSimilarities,
  calculateCvSemanticSimilarity,
} from "../../integrations/cv-processing.server.ts";
import {
  assessCandidateWithConfiguredAi,
  configuredAiMode,
  type DetailedCandidateAssessmentResult,
} from "../../integrations/gemini-ai.server.ts";
import { getDatabaseClient } from "../client.ts";
import { decryptSensitiveJson } from "../encryption.server.ts";
import { locations } from "../schema/master-data.ts";
import {
  candidateApplications,
  candidateAssessmentBatches,
  candidateAssessmentInclusions,
  candidateCvExtractions,
  candidateCvRecords,
  candidateInterviewRecommendations,
  candidateContacts,
  interviews,
  candidatePreparationRuns,
  candidateRecommendations,
  candidateShortlistFolders,
  candidateScoreRuns,
  candidateVacancyMatches,
  candidates,
  recruitmentDocuments,
  shortlistSnapshots,
  vacancies,
} from "../schema/recruitment.ts";
import { auditEvents } from "../schema/system.ts";
import {
  buildCandidatePreliminaryAssessment,
  buildCvSemanticTexts,
} from "./candidate-cv-intake.repository.server.ts";
import type { AuditActorContext } from "./master-data.repository.server.ts";

/** Never fall back to an old successful run while the current CV is pending or failed. */
function currentPreparationPredicate(requireCurrentRules = true) {
  return sql`${candidatePreparationRuns.archivedAt} IS NULL
    AND (${!requireCurrentRules} OR ${candidatePreparationRuns.rankingModel} LIKE ${`${PRELIMINARY_RULES_VERSION} | %`})
    AND EXISTS (SELECT 1 FROM candidate_applications a JOIN candidate_cv_records cv
      ON cv.id=${candidatePreparationRuns.cvRecordId} AND cv.organisation_id=a.organisation_id
      WHERE a.id=${candidatePreparationRuns.applicationId} AND a.organisation_id=${candidatePreparationRuns.organisationId}
      AND a.candidate_id=${candidatePreparationRuns.candidateId} AND a.vacancy_id=${candidatePreparationRuns.vacancyId}
      AND a.cv_file_id=${candidatePreparationRuns.cvFileId} AND cv.file_id=a.cv_file_id
      AND cv.archived_at IS NULL AND cv.processing_status='Ready' AND a.archived_at IS NULL
      AND a.status NOT IN ('Rejected', 'Withdrawn'))
    AND NOT EXISTS (SELECT 1 FROM candidate_preparation_runs newer
      WHERE newer.organisation_id=${candidatePreparationRuns.organisationId}
      AND newer.application_id=${candidatePreparationRuns.applicationId}
      AND newer.vacancy_record_version=${candidatePreparationRuns.vacancyRecordVersion}
      AND newer.cv_file_id=${candidatePreparationRuns.cvFileId} AND newer.archived_at IS NULL
      AND (newer.created_at, newer.id) > (${candidatePreparationRuns.createdAt}, ${candidatePreparationRuns.id}))`;
}

function recruiter(actor: AuditActorContext): void {
  if (actor.activeRole !== "HR" && actor.activeRole !== "Super Admin")
    throw new Error("Only HR or a Super Admin can manage candidate screening.");
  if (!actor.userId) throw new Error("A verified VIA user is required.");
}

function unique(ids: string[]): string[] {
  return [...new Set(ids)];
}

const UNSUITABLE_PREFIX = "Not suitable: ";

/** An HR shortlist is a separate, reviewable step; it does not schedule or invite anyone. */
export async function shortlistCandidateApplicationInDatabase(
  organisationId: string,
  vacancyId: string,
  candidateId: string,
  actor: AuditActorContext,
  folderId?: string,
): Promise<void> {
  recruiter(actor);
  const actorUserId = actor.userId!;
  await getDatabaseClient().transaction(async (tx) => {
    const [vacancy] = await tx
      .select({ id: vacancies.id, status: vacancies.status, archivedAt: vacancies.archivedAt })
      .from(vacancies)
      .where(and(eq(vacancies.organisationId, organisationId), eq(vacancies.id, vacancyId)))
      .for("update")
      .limit(1);
    if (!vacancy || vacancy.archivedAt || vacancy.status !== "Open")
      throw new Error("Select an open vacancy.");
    const [application] = await tx
      .select()
      .from(candidateApplications)
      .where(
        and(
          eq(candidateApplications.organisationId, organisationId),
          eq(candidateApplications.vacancyId, vacancyId),
          eq(candidateApplications.candidateId, candidateId),
        ),
      )
      .for("update")
      .limit(1);
    if (!application || application.archivedAt) throw new Error("Application not found.");
    if (
      application.status === "Shortlisted" &&
      (!folderId || application.shortlistFolderId === folderId)
    )
      return;
    if (!["New", "On Hold", "Shortlisted"].includes(application.status))
      throw new Error("This application cannot be shortlisted from its current stage.");
    if (!application.consentGiven)
      throw new Error("Candidate consent is required before shortlisting.");
    const [candidate] = await tx
      .select()
      .from(candidates)
      .where(and(eq(candidates.organisationId, organisationId), eq(candidates.id, candidateId)))
      .for("update")
      .limit(1);
    if (
      !candidate ||
      candidate.archivedAt ||
      candidate.mergedIntoId ||
      candidate.stage === "Archived"
    )
      throw new Error("This candidate is not available for shortlisting.");
    if (candidate.doNotContact) throw new Error("This candidate is marked Do Not Contact.");
    const [folder] = folderId
      ? await tx
          .select({ id: candidateShortlistFolders.id, name: candidateShortlistFolders.name })
          .from(candidateShortlistFolders)
          .where(
            and(
              eq(candidateShortlistFolders.organisationId, organisationId),
              eq(candidateShortlistFolders.id, folderId),
              isNull(candidateShortlistFolders.archivedAt),
            ),
          )
          .limit(1)
      : [];
    if (folderId && !folder)
      throw new Error("That shortlist folder is no longer available. Choose another folder.");
    await tx
      .update(candidateApplications)
      .set({
        status: "Shortlisted",
        shortlistFolderId: folder?.id ?? null,
        updatedAt: new Date(),
        updatedBy: actorUserId,
        recordVersion: sql`${candidateApplications.recordVersion} + 1`,
      })
      .where(eq(candidateApplications.id, application.id));
    if (!["Shortlisted", "Interview", "Offer", "Hired"].includes(candidate.stage))
      await tx
        .update(candidates)
        .set({
          stage: "Shortlisted",
          updatedAt: new Date(),
          updatedBy: actorUserId,
          recordVersion: sql`${candidates.recordVersion} + 1`,
        })
        .where(eq(candidates.id, candidateId));
    await tx.insert(auditEvents).values({
      organisationId,
      actorUserId,
      actorEmployeeId: actor.employeeId,
      actorDisplayName: actor.displayName,
      activeRole: actor.activeRole,
      actorRoles: actor.roles ?? [],
      action: application.status === "Shortlisted" ? "move-shortlist-folder" : "shortlist",
      module: "recruitment",
      entityType: "candidate-application",
      entityId: application.id,
      beforeSummary: {
        status: application.status,
        shortlistFolderId: application.shortlistFolderId,
      },
      afterSummary: {
        status: "Shortlisted",
        shortlistFolderId: folder?.id ?? null,
        shortlistFolderName: folder?.name ?? null,
      },
      reason:
        application.status === "Shortlisted"
          ? "Moved shortlisted application to another folder"
          : "HR shortlisted the application for this vacancy",
      riskLevel: "Medium",
    });
  });
}

/** Undo a shortlist decision without rejecting the candidate or erasing their CV. */
export async function unshortlistCandidateApplicationInDatabase(
  organisationId: string,
  vacancyId: string,
  candidateId: string,
  actor: AuditActorContext,
): Promise<void> {
  recruiter(actor);
  const actorUserId = actor.userId;
  if (!actorUserId) throw new Error("A verified VIA user is required.");
  await getDatabaseClient().transaction(async (tx) => {
    const [vacancy] = await tx
      .select({ id: vacancies.id, status: vacancies.status, archivedAt: vacancies.archivedAt })
      .from(vacancies)
      .where(and(eq(vacancies.organisationId, organisationId), eq(vacancies.id, vacancyId)))
      .for("update")
      .limit(1);
    if (!vacancy || vacancy.archivedAt || vacancy.status !== "Open")
      throw new Error("Choose an open vacancy.");
    const [application] = await tx
      .select()
      .from(candidateApplications)
      .where(
        and(
          eq(candidateApplications.organisationId, organisationId),
          eq(candidateApplications.vacancyId, vacancyId),
          eq(candidateApplications.candidateId, candidateId),
        ),
      )
      .for("update")
      .limit(1);
    if (!application || application.archivedAt) throw new Error("Application not found.");
    if (application.status !== "Shortlisted")
      throw new Error("Only a shortlisted application can be returned to review.");
    const [selection] = await tx
      .select({ id: candidateInterviewRecommendations.id })
      .from(candidateInterviewRecommendations)
      .where(
        and(
          eq(candidateInterviewRecommendations.organisationId, organisationId),
          eq(candidateInterviewRecommendations.applicationId, application.id),
          inArray(candidateInterviewRecommendations.status, [
            "Ready to Schedule",
            "Interview Scheduled",
          ]),
        ),
      )
      .limit(1);
    if (selection)
      throw new Error("Unselect this candidate for interview before removing the shortlist.");
    const [interview] = await tx
      .select({ id: interviews.id })
      .from(interviews)
      .where(
        and(
          eq(interviews.organisationId, organisationId),
          eq(interviews.vacancyId, vacancyId),
          eq(interviews.candidateId, candidateId),
          inArray(interviews.status, ["Proposed", "Awaiting Candidate", "Scheduled"]),
        ),
      )
      .limit(1);
    if (interview) throw new Error("Cancel the scheduled interview before removing the shortlist.");
    const [candidate] = await tx
      .select()
      .from(candidates)
      .where(and(eq(candidates.organisationId, organisationId), eq(candidates.id, candidateId)))
      .for("update")
      .limit(1);
    if (!candidate || candidate.archivedAt) throw new Error("Candidate not found.");
    await tx
      .update(candidateApplications)
      .set({
        status: "New",
        shortlistFolderId: null,
        hrInterviewRecommendationId: null,
        updatedAt: new Date(),
        updatedBy: actorUserId,
        recordVersion: sql`${candidateApplications.recordVersion} + 1`,
      })
      .where(eq(candidateApplications.id, application.id));
    if (candidate.stage === "Shortlisted") {
      const otherApplications = await tx
        .select({ status: candidateApplications.status })
        .from(candidateApplications)
        .where(
          and(
            eq(candidateApplications.organisationId, organisationId),
            eq(candidateApplications.candidateId, candidateId),
            ne(candidateApplications.id, application.id),
            isNull(candidateApplications.archivedAt),
          ),
        );
      const statuses = new Set(otherApplications.map((item) => item.status));
      const nextStage = statuses.has("Hired")
        ? "Hired"
        : statuses.has("Offered")
          ? "Offer"
          : statuses.has("Interviewing")
            ? "Interview"
            : statuses.has("Shortlisted")
              ? "Shortlisted"
              : "Applied";
      if (nextStage !== candidate.stage)
        await tx
          .update(candidates)
          .set({
            stage: nextStage,
            updatedAt: new Date(),
            updatedBy: actorUserId,
            recordVersion: sql`${candidates.recordVersion} + 1`,
          })
          .where(eq(candidates.id, candidateId));
    }
    await tx.insert(auditEvents).values({
      organisationId,
      actorUserId,
      actorEmployeeId: actor.employeeId,
      actorDisplayName: actor.displayName,
      activeRole: actor.activeRole,
      actorRoles: actor.roles ?? [],
      action: "unshortlist",
      module: "recruitment",
      entityType: "candidate-application",
      entityId: application.id,
      beforeSummary: { status: application.status },
      afterSummary: { status: "New", interviewSelected: false },
      reason: "HR returned the application to review",
      riskLevel: "Medium",
    });
  });
}

/** HR can progress an application to interview without CV extraction or AI scoring. */
export async function selectCandidateForInterviewInDatabase(
  organisationId: string,
  vacancyId: string,
  candidateId: string,
  firstRound: {
    method: "Phone" | "In-Person" | "Waived" | "Scheduled";
    remark: string;
    date?: string | undefined;
  },
  actor: AuditActorContext,
): Promise<void> {
  recruiter(actor);
  if (actor.activeRole !== "HR") throw new Error("Only HR can record a first-round decision.");
  const { remark } = validateInterviewRound("first", firstRound);
  const actorUserId = actor.userId;
  if (!actorUserId) throw new Error("A verified VIA user is required.");
  const db = getDatabaseClient();
  await db.transaction(async (tx) => {
    const [vacancy] = await tx
      .select()
      .from(vacancies)
      .where(and(eq(vacancies.organisationId, organisationId), eq(vacancies.id, vacancyId)))
      .for("update")
      .limit(1);
    if (!vacancy || vacancy.archivedAt || vacancy.status !== "Open")
      throw new Error("Select an open vacancy.");
    const [application] = await tx
      .select()
      .from(candidateApplications)
      .where(
        and(
          eq(candidateApplications.organisationId, organisationId),
          eq(candidateApplications.vacancyId, vacancyId),
          eq(candidateApplications.candidateId, candidateId),
        ),
      )
      .for("update")
      .limit(1);
    if (!application || application.archivedAt) throw new Error("Application not found.");
    if (!["Shortlisted", "Interviewing"].includes(application.status))
      throw new Error("Add the candidate to the first shortlist before recording its outcome.");
    if (!application.consentGiven)
      throw new Error("Candidate consent is required before selection.");
    const [candidate] = await tx
      .select()
      .from(candidates)
      .where(and(eq(candidates.organisationId, organisationId), eq(candidates.id, candidateId)))
      .for("update")
      .limit(1);
    if (
      !candidate ||
      candidate.archivedAt ||
      candidate.mergedIntoId ||
      candidate.stage === "Archived"
    )
      throw new Error("This candidate is not available for interview selection.");
    if (candidate.doNotContact) throw new Error("This candidate is marked Do Not Contact.");
    const [existing] = await tx
      .select()
      .from(candidateInterviewRecommendations)
      .where(
        and(
          eq(candidateInterviewRecommendations.organisationId, organisationId),
          eq(candidateInterviewRecommendations.applicationId, application.id),
          sql`${candidateInterviewRecommendations.status} <> 'Withdrawn'`,
        ),
      )
      .for("update")
      .limit(1);
    if (existing?.screeningDecision === "First interview pending") {
      if (firstRound.method !== "Scheduled")
        throw new Error("Complete or cancel the scheduled first interview before deciding.");
      const [completedInterview] = await tx
        .select({ id: interviews.id })
        .from(interviews)
        .where(
          and(
            eq(interviews.organisationId, organisationId),
            eq(interviews.vacancyId, vacancyId),
            eq(interviews.candidateId, candidateId),
            eq(interviews.status, "Completed"),
          ),
        )
        .orderBy(desc(interviews.createdAt))
        .limit(1);
      if (!completedInterview)
        throw new Error("Mark the first interview completed before recording its outcome.");
      await tx
        .update(candidateInterviewRecommendations)
        .set({
          status: "Ready to Schedule",
          screeningDecision: "First round complete",
          reason: `${existing.reason}\nFirst interview outcome: ${remark}`,
          updatedAt: new Date(),
          updatedBy: actorUserId,
          recordVersion: sql`${candidateInterviewRecommendations.recordVersion} + 1`,
        })
        .where(eq(candidateInterviewRecommendations.id, existing.id));
      await tx
        .update(candidateApplications)
        .set({
          status: "Shortlisted",
          updatedAt: new Date(),
          updatedBy: actorUserId,
          recordVersion: sql`${candidateApplications.recordVersion} + 1`,
        })
        .where(eq(candidateApplications.id, application.id));
      await tx
        .update(candidates)
        .set({
          stage: "Shortlisted",
          updatedAt: new Date(),
          updatedBy: actorUserId,
          recordVersion: sql`${candidates.recordVersion} + 1`,
        })
        .where(eq(candidates.id, candidateId));
      await tx.insert(auditEvents).values({
        organisationId,
        actorUserId,
        actorEmployeeId: actor.employeeId,
        actorDisplayName: actor.displayName,
        activeRole: actor.activeRole,
        actorRoles: actor.roles ?? [],
        action: "first_interview_completed",
        module: "recruitment",
        entityType: "candidate-application",
        entityId: application.id,
        beforeSummary: { status: application.status, interviewId: completedInterview.id },
        afterSummary: { status: "Shortlisted", stage: "Second shortlist" },
        reason: remark,
        riskLevel: "Medium",
      });
      return;
    }
    if (existing?.status === "Ready to Schedule" || existing?.status === "Interview Scheduled")
      return;
    if (application.status !== "Shortlisted")
      throw new Error("This application is already in an interview stage.");
    const recommendationId = existing?.id ?? randomUUID();
    const nextScreeningDecision =
      firstRound.method === "Scheduled" ? "First interview pending" : "First round complete";
    if (existing) {
      await tx
        .update(candidateInterviewRecommendations)
        .set({
          status: "Ready to Schedule",
          reason: `First round ${firstRound.method}: ${remark}`,
          screeningDecision: nextScreeningDecision,
          updatedAt: new Date(),
          updatedBy: actorUserId,
          recordVersion: sql`${candidateInterviewRecommendations.recordVersion} + 1`,
        })
        .where(eq(candidateInterviewRecommendations.id, existing.id));
    } else {
      await tx.insert(candidateInterviewRecommendations).values({
        id: recommendationId,
        organisationId,
        candidateId,
        vacancyId,
        applicationId: application.id,
        recommendedByUserId: actorUserId,
        reason: `First round ${firstRound.method}: ${remark}`,
        screeningDecision: nextScreeningDecision,
        status: "Ready to Schedule",
        createdBy: actorUserId,
        updatedBy: actorUserId,
      });
    }
    await tx
      .update(candidateApplications)
      .set({
        status: "Shortlisted",
        hrInterviewRecommendationId: recommendationId,
        updatedAt: new Date(),
        updatedBy: actorUserId,
        recordVersion: sql`${candidateApplications.recordVersion} + 1`,
      })
      .where(eq(candidateApplications.id, application.id));
    if (!["Interview", "Offer", "Hired"].includes(candidate.stage)) {
      await tx
        .update(candidates)
        .set({
          stage: "Shortlisted",
          updatedAt: new Date(),
          updatedBy: actorUserId,
          recordVersion: sql`${candidates.recordVersion} + 1`,
        })
        .where(eq(candidates.id, candidateId));
    }
    if (firstRound.method !== "Waived" && firstRound.method !== "Scheduled") {
      const contactDate = firstRound.date!;
      await tx.insert(candidateContacts).values({
        organisationId,
        candidateId,
        vacancyId,
        channel: firstRound.method,
        date: contactDate,
        contactedByUserId: actorUserId,
        outcome: "Interested",
        notes: `First-round interview: ${remark}`,
        createdBy: actorUserId,
        updatedBy: actorUserId,
      });
      if (!candidate.lastContactAt || contactDate >= candidate.lastContactAt.slice(0, 10)) {
        await tx
          .update(candidates)
          .set({
            lastContactAt: `${contactDate}T12:00:00.000Z`,
            updatedAt: new Date(),
            updatedBy: actorUserId,
            recordVersion: sql`${candidates.recordVersion} + 1`,
          })
          .where(eq(candidates.id, candidateId));
      }
    }
    await tx.insert(auditEvents).values({
      organisationId,
      actorUserId,
      actorEmployeeId: actor.employeeId,
      actorDisplayName: actor.displayName,
      activeRole: actor.activeRole,
      actorRoles: actor.roles ?? [],
      action: "select_for_interview",
      module: "recruitment",
      entityType: "candidate-application",
      entityId: application.id,
      beforeSummary: { status: application.status },
      afterSummary: {
        status: "Shortlisted",
        recommendationId,
        firstRoundMethod: firstRound.method,
        assessmentRequired: false,
      },
      reason: remark,
      riskLevel: "Medium",
    });
  });
}

export async function unselectCandidateForInterviewInDatabase(
  organisationId: string,
  vacancyId: string,
  candidateId: string,
  actor: AuditActorContext,
): Promise<void> {
  recruiter(actor);
  const actorUserId = actor.userId;
  if (!actorUserId) throw new Error("A verified VIA user is required.");
  const db = getDatabaseClient();
  await db.transaction(async (tx) => {
    const [application] = await tx
      .select()
      .from(candidateApplications)
      .where(
        and(
          eq(candidateApplications.organisationId, organisationId),
          eq(candidateApplications.vacancyId, vacancyId),
          eq(candidateApplications.candidateId, candidateId),
        ),
      )
      .for("update")
      .limit(1);
    if (!application || application.archivedAt) throw new Error("Application not found.");
    const [recommendation] = await tx
      .select()
      .from(candidateInterviewRecommendations)
      .where(
        and(
          eq(candidateInterviewRecommendations.organisationId, organisationId),
          eq(candidateInterviewRecommendations.applicationId, application.id),
          inArray(candidateInterviewRecommendations.status, [
            "Ready to Schedule",
            "Interview Scheduled",
          ]),
        ),
      )
      .for("update")
      .limit(1);
    if (!recommendation) throw new Error("This candidate is not awaiting interview scheduling.");
    const [interview] = await tx
      .select({ id: interviews.id })
      .from(interviews)
      .where(
        and(
          eq(interviews.organisationId, organisationId),
          eq(interviews.vacancyId, vacancyId),
          eq(interviews.candidateId, candidateId),
          inArray(interviews.status, ["Proposed", "Awaiting Candidate", "Scheduled"]),
        ),
      )
      .limit(1);
    if (interview)
      throw new Error("An interview already exists. Cancel it before changing the selection.");
    await tx
      .update(candidateInterviewRecommendations)
      .set({
        status: "Withdrawn",
        updatedAt: new Date(),
        updatedBy: actorUserId,
        recordVersion: sql`${candidateInterviewRecommendations.recordVersion} + 1`,
      })
      .where(eq(candidateInterviewRecommendations.id, recommendation.id));
    await tx
      .update(candidateApplications)
      .set({
        status: "Shortlisted",
        hrInterviewRecommendationId: null,
        updatedAt: new Date(),
        updatedBy: actorUserId,
        recordVersion: sql`${candidateApplications.recordVersion} + 1`,
      })
      .where(eq(candidateApplications.id, application.id));
    await tx.insert(auditEvents).values({
      organisationId,
      actorUserId,
      actorEmployeeId: actor.employeeId,
      actorDisplayName: actor.displayName,
      activeRole: actor.activeRole,
      actorRoles: actor.roles ?? [],
      action: "unselect_for_interview",
      module: "recruitment",
      entityType: "candidate-application",
      entityId: application.id,
      beforeSummary: { status: application.status, recommendationId: recommendation.id },
      afterSummary: { status: "Shortlisted", interviewSelected: false },
      reason: "HR moved the candidate back to the shortlist before scheduling",
      riskLevel: "Medium",
    });
  });
}

export async function setCandidateCvSuitabilityInDatabase(
  organisationId: string,
  vacancyId: string,
  candidateId: string,
  decision: "not-suitable" | "restore",
  remark: string,
  actor: AuditActorContext,
): Promise<void> {
  recruiter(actor);
  const reason = remark.trim();
  if (decision === "not-suitable") {
    if (reason.length < 5 || reason.length > 500)
      throw new Error("Add a brief, job-related reason (5–500 characters).");
    if (/\b(?:too old|too young|age|aged|years old|date of birth|dob)\b/i.test(reason))
      throw new Error("Use the job requirements, not a person's age, as the review reason.");
  }
  const db = getDatabaseClient();
  await db.transaction(async (tx) => {
    const [vacancy] = await tx
      .select({ id: vacancies.id })
      .from(vacancies)
      .where(and(eq(vacancies.organisationId, organisationId), eq(vacancies.id, vacancyId)))
      .for("update")
      .limit(1);
    if (!vacancy) throw new Error("Vacancy not found.");
    const [application] = await tx
      .select()
      .from(candidateApplications)
      .where(
        and(
          eq(candidateApplications.organisationId, organisationId),
          eq(candidateApplications.vacancyId, vacancyId),
          eq(candidateApplications.candidateId, candidateId),
        ),
      )
      .for("update")
      .limit(1);
    if (!application || application.archivedAt) throw new Error("Application not found.");
    if (decision === "not-suitable") {
      if (!["New", "On Hold", "Rejected"].includes(application.status))
        throw new Error("This application has passed preliminary review.");
      if (
        application.status === "Rejected" &&
        !application.screeningDecision?.startsWith(UNSUITABLE_PREFIX)
      )
        throw new Error("This application was rejected through another workflow.");
      const [activeBatch] = await tx
        .select({ selectedCandidateIds: candidateAssessmentBatches.selectedCandidateIds })
        .from(candidateAssessmentBatches)
        .where(
          and(
            eq(candidateAssessmentBatches.organisationId, organisationId),
            eq(candidateAssessmentBatches.vacancyId, vacancyId),
            inArray(candidateAssessmentBatches.status, ["Draft", "Assessment Completed"]),
          ),
        )
        .orderBy(desc(candidateAssessmentBatches.createdAt))
        .limit(1);
      if (activeBatch?.selectedCandidateIds.includes(candidateId))
        throw new Error("Remove this CV from the assessment group before marking it not suitable.");
    } else if (
      application.status !== "Rejected" ||
      !(
        application.screeningDecision?.startsWith(UNSUITABLE_PREFIX) ||
        application.screeningDecision?.startsWith("HR review: ")
      )
    ) {
      throw new Error("Only an HR not-suitable decision can be restored.");
    }
    const newStatus = decision === "not-suitable" ? "Rejected" : "New";
    const newDecision = decision === "not-suitable" ? `${UNSUITABLE_PREFIX}${reason}` : null;
    await tx
      .update(candidateApplications)
      .set({
        status: newStatus,
        screeningDecision: newDecision,
        updatedAt: new Date(),
        updatedBy: actor.userId!,
        recordVersion: sql`${candidateApplications.recordVersion} + 1`,
      })
      .where(eq(candidateApplications.id, application.id));
    if (decision === "restore") {
      const [candidate] = await tx
        .select({ stage: candidates.stage })
        .from(candidates)
        .where(and(eq(candidates.organisationId, organisationId), eq(candidates.id, candidateId)))
        .for("update")
        .limit(1);
      if (candidate?.stage === "Not Selected")
        await tx
          .update(candidates)
          .set({
            stage: "Applied",
            updatedAt: new Date(),
            updatedBy: actor.userId!,
            recordVersion: sql`${candidates.recordVersion} + 1`,
          })
          .where(
            and(eq(candidates.organisationId, organisationId), eq(candidates.id, candidateId)),
          );
    }
    await tx.insert(auditEvents).values({
      organisationId,
      actorUserId: actor.userId!,
      actorEmployeeId: actor.employeeId,
      actorDisplayName: actor.displayName,
      activeRole: actor.activeRole,
      actorRoles: actor.roles ?? [],
      action: decision === "not-suitable" ? "reject" : "restore",
      module: "recruitment",
      entityType: "candidate-application",
      entityId: application.id,
      beforeSummary: { status: application.status },
      afterSummary: { status: newStatus, screeningDecision: newDecision },
      reason:
        decision === "not-suitable"
          ? reason
          : application.screeningDecision?.startsWith("HR review: ")
            ? "Restored HR review decision to application review"
            : "Restored CV to preliminary review",
      riskLevel: "Medium",
    });
  });
}

/** A vacancy-specific HR decision after a call or interview; the CV and profile remain intact. */
export async function declineFirstShortlistInDatabase(
  organisationId: string,
  vacancyId: string,
  candidateId: string,
  remark: string,
  actor: AuditActorContext,
): Promise<void> {
  recruiter(actor);
  const reason = remark.trim();
  if (reason.length < 5 || reason.length > 500)
    throw new Error("Add a brief, job-related reason (5–500 characters).");
  if (/\b(?:too old|too young|age|aged|years old|date of birth|dob)\b/i.test(reason))
    throw new Error("Use the job requirements, not a person's age, as the review reason.");
  await getDatabaseClient().transaction(async (tx) => {
    const [application] = await tx
      .select()
      .from(candidateApplications)
      .where(
        and(
          eq(candidateApplications.organisationId, organisationId),
          eq(candidateApplications.vacancyId, vacancyId),
          eq(candidateApplications.candidateId, candidateId),
        ),
      )
      .for("update")
      .limit(1);
    if (!application || application.archivedAt) throw new Error("Application not found.");
    if (application.status !== "Shortlisted")
      throw new Error("Only shortlisted candidates can be closed here.");
    const [activeInterview] = await tx
      .select({ id: interviews.id })
      .from(interviews)
      .where(
        and(
          eq(interviews.organisationId, organisationId),
          eq(interviews.vacancyId, vacancyId),
          eq(interviews.candidateId, candidateId),
          ne(interviews.status, "Cancelled"),
        ),
      )
      .limit(1);
    if (activeInterview) throw new Error("An interview exists for this candidate.");
    const [selection] = await tx
      .select()
      .from(candidateInterviewRecommendations)
      .where(
        and(
          eq(candidateInterviewRecommendations.organisationId, organisationId),
          eq(candidateInterviewRecommendations.applicationId, application.id),
          inArray(candidateInterviewRecommendations.status, [
            "Ready to Schedule",
            "Interview Scheduled",
          ]),
        ),
      )
      .for("update")
      .limit(1);
    if (selection)
      await tx
        .update(candidateInterviewRecommendations)
        .set({
          status: "Withdrawn",
          updatedAt: new Date(),
          updatedBy: actor.userId!,
          recordVersion: sql`${candidateInterviewRecommendations.recordVersion} + 1`,
        })
        .where(eq(candidateInterviewRecommendations.id, selection.id));
    await tx
      .update(candidateApplications)
      .set({
        status: "Rejected",
        screeningDecision: `HR review: ${reason}`,
        hrInterviewRecommendationId: null,
        updatedAt: new Date(),
        updatedBy: actor.userId!,
        recordVersion: sql`${candidateApplications.recordVersion} + 1`,
      })
      .where(eq(candidateApplications.id, application.id));
    const [anotherActiveApplication] = await tx
      .select({ id: candidateApplications.id })
      .from(candidateApplications)
      .where(
        and(
          eq(candidateApplications.organisationId, organisationId),
          eq(candidateApplications.candidateId, candidateId),
          ne(candidateApplications.id, application.id),
          inArray(candidateApplications.status, [
            "New",
            "Shortlisted",
            "On Hold",
            "Interviewing",
            "Offered",
          ]),
        ),
      )
      .limit(1);
    if (!anotherActiveApplication)
      await tx
        .update(candidates)
        .set({
          stage: "Not Selected",
          updatedAt: new Date(),
          updatedBy: actor.userId!,
          recordVersion: sql`${candidates.recordVersion} + 1`,
        })
        .where(and(eq(candidates.organisationId, organisationId), eq(candidates.id, candidateId)));
    await tx.insert(auditEvents).values({
      organisationId,
      actorUserId: actor.userId!,
      actorEmployeeId: actor.employeeId,
      actorDisplayName: actor.displayName,
      activeRole: actor.activeRole,
      actorRoles: actor.roles ?? [],
      action: "reject",
      module: "recruitment",
      entityType: "candidate-application",
      entityId: application.id,
      beforeSummary: { status: application.status },
      afterSummary: {
        status: "Rejected",
        reviewStage: selection ? "Second Shortlist" : "First Shortlist",
      },
      reason,
      riskLevel: "Medium",
    });
  });
}

/** Reuse the original extraction, but never reuse a score from obsolete screening rules. */
export async function refreshPreliminaryScreeningInDatabase(
  organisationId: string,
  vacancyId: string,
  actor: AuditActorContext,
): Promise<number> {
  recruiter(actor);
  const db = getDatabaseClient();
  const [vacancy] = await db
    .select()
    .from(vacancies)
    .where(and(eq(vacancies.organisationId, organisationId), eq(vacancies.id, vacancyId)))
    .limit(1);
  if (!vacancy || vacancy.archivedAt || ["Archived", "Closed"].includes(vacancy.status))
    throw new Error("Select an available vacancy to refresh screening.");
  const rows = await db
    .select({
      run: candidatePreparationRuns,
      candidate: candidates,
      cv: candidateCvRecords,
      semanticTextEncrypted: candidateCvExtractions.semanticTextEncrypted,
      textQuality: candidateCvExtractions.textQuality,
    })
    .from(candidatePreparationRuns)
    .innerJoin(
      candidates,
      and(
        eq(candidates.id, candidatePreparationRuns.candidateId),
        eq(candidates.organisationId, organisationId),
      ),
    )
    .innerJoin(
      candidateCvRecords,
      and(
        eq(candidateCvRecords.id, candidatePreparationRuns.cvRecordId),
        eq(candidateCvRecords.organisationId, organisationId),
      ),
    )
    .innerJoin(
      recruitmentDocuments,
      and(
        eq(recruitmentDocuments.id, candidateCvRecords.fileId),
        eq(recruitmentDocuments.organisationId, organisationId),
      ),
    )
    .leftJoin(
      candidateCvExtractions,
      and(
        eq(candidateCvExtractions.organisationId, organisationId),
        eq(candidateCvExtractions.checksum, recruitmentDocuments.checksum),
        eq(candidateCvExtractions.processorVersion, CV_PROCESSOR_VERSION),
      ),
    )
    .where(
      and(
        eq(candidatePreparationRuns.organisationId, organisationId),
        eq(candidatePreparationRuns.vacancyId, vacancyId),
        eq(candidatePreparationRuns.vacancyRecordVersion, vacancy.recordVersion),
        inArray(candidatePreparationRuns.status, ["Ready", "Needs Review"]),
        currentPreparationPredicate(false),
      ),
    );
  const stale = rows.filter((row) => !currentPreliminaryRules(row.run.rankingModel));
  if (!stale.length) return 0;
  const inputs = stale.map((row) => {
    const cvText = row.semanticTextEncrypted
      ? decryptSensitiveJson<string>(row.semanticTextEncrypted)
      : undefined;
    const texts = buildCvSemanticTexts(
      row.candidate,
      vacancy,
      row.cv.extractedFields as Record<string, unknown>,
    );
    return { ...row, cvText, texts };
  });
  const semanticScores = new Map<string, { score: number; model: string }>();
  // Same private semantic service as the CV worker; no external calls inside database locks.
  for (let offset = 0; offset < inputs.length; offset += 500) {
    const chunk = inputs.slice(offset, offset + 500);
    const scored = await calculateCvSemanticSimilarities({
      vacancyText: chunk[0]!.texts.vacancyText,
      candidates: chunk.map((row) => ({
        candidateId: row.run.id,
        candidateText: row.cvText ?? row.texts.candidateText,
      })),
    });
    for (const item of scored.results)
      semanticScores.set(item.candidateId, { score: item.score, model: scored.model });
  }
  return db.transaction(async (tx) => {
    const [lockedVacancy] = await tx
      .select()
      .from(vacancies)
      .where(and(eq(vacancies.id, vacancyId), eq(vacancies.organisationId, organisationId)))
      .for("update")
      .limit(1);
    if (!lockedVacancy || lockedVacancy.recordVersion !== vacancy.recordVersion)
      throw new Error("The vacancy changed. Refresh candidate preparation again.");
    for (const row of inputs) {
      const [application] = await tx
        .select()
        .from(candidateApplications)
        .where(
          and(
            eq(candidateApplications.id, row.run.applicationId),
            eq(candidateApplications.organisationId, organisationId),
          ),
        )
        .for("update")
        .limit(1);
      const [candidate] = await tx
        .select()
        .from(candidates)
        .where(
          and(eq(candidates.id, row.candidate.id), eq(candidates.organisationId, organisationId)),
        )
        .for("update")
        .limit(1);
      const [cv] = await tx
        .select()
        .from(candidateCvRecords)
        .where(
          and(
            eq(candidateCvRecords.id, row.cv.id),
            eq(candidateCvRecords.organisationId, organisationId),
          ),
        )
        .for("update")
        .limit(1);
      const [stillCurrent] = await tx
        .select({ id: candidatePreparationRuns.id })
        .from(candidatePreparationRuns)
        .where(and(eq(candidatePreparationRuns.id, row.run.id), currentPreparationPredicate(false)))
        .limit(1);
      if (
        !application ||
        application.cvFileId !== row.run.cvFileId ||
        application.archivedAt ||
        !stillCurrent ||
        !candidate ||
        candidate.recordVersion !== row.candidate.recordVersion ||
        candidate.archivedAt ||
        candidate.mergedIntoId ||
        !cv ||
        cv.recordVersion !== row.cv.recordVersion ||
        cv.processingStatus !== "Ready"
      )
        throw new Error("A candidate or CV changed. Refresh candidate preparation again.");
      const semantic = semanticScores.get(row.run.id);
      if (!semantic) throw new Error("A candidate's semantic assessment is missing. Try again.");
      const prepared = buildCandidatePreliminaryAssessment(
        candidate,
        vacancy,
        cv.extractedFields as Record<string, unknown>,
        semantic,
        row.textQuality === null ? undefined : Number(row.textQuality),
        row.cvText,
      );
      const id = randomUUID();
      await tx.insert(candidatePreparationRuns).values({
        id,
        organisationId,
        vacancyId,
        vacancyRecordVersion: vacancy.recordVersion,
        candidateId: candidate.id,
        applicationId: application.id,
        cvRecordId: cv.id,
        cvFileId: cv.fileId,
        cvChecksum: row.run.cvChecksum,
        ...prepared,
        preliminaryScore: String(prepared.preliminaryScore),
        preparationMethod: row.run.preparationMethod,
        documentRoute: "Reuse Prepared CV",
        fieldConfidence: cv.fieldConfidence,
        warnings: cv.extractionWarnings,
        reusedFromPreparationRunId: row.run.id,
        startedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
        createdBy: actor.userId!,
        updatedBy: actor.userId!,
      });
      await tx
        .update(candidateApplications)
        .set({
          preparationRunId: id,
          preparationStatus: prepared.status,
          updatedAt: new Date(),
          updatedBy: actor.userId!,
          recordVersion: sql`${candidateApplications.recordVersion}+1`,
        })
        .where(eq(candidateApplications.id, application.id));
      await tx.insert(auditEvents).values({
        organisationId,
        actorUserId: actor.userId,
        actorEmployeeId: actor.employeeId,
        actorDisplayName: actor.displayName,
        activeRole: actor.activeRole,
        actorRoles: actor.roles ?? [],
        action: "create",
        module: "recruitment",
        entityType: "candidate-preparation",
        entityId: id,
        afterSummary: {
          previousRunId: row.run.id,
          rankingModel: prepared.rankingModel,
          status: prepared.status,
        },
        reason: "Reassessed the current CV using updated preliminary screening rules",
        riskLevel: "Medium",
      });
    }
    return inputs.length;
  });
}

interface PreparedAiAssessment {
  candidateRecordVersion: number;
  applicationRecordVersion: number;
  preparationRecordVersion: number;
  result: DetailedCandidateAssessmentResult;
}

async function prepareGeminiAssessments(
  organisationId: string,
  batchId: string,
): Promise<Map<string, PreparedAiAssessment> | null> {
  if (configuredAiMode() === "local") return null;
  const db = getDatabaseClient();
  const [batch] = await db
    .select()
    .from(candidateAssessmentBatches)
    .where(
      and(
        eq(candidateAssessmentBatches.organisationId, organisationId),
        eq(candidateAssessmentBatches.id, batchId),
      ),
    )
    .limit(1);
  if (!batch || batch.status !== "Draft") throw new Error("Assessment group is not available.");
  if (assessmentGroupIncomplete(batch.selectedCandidateIds, batch.targetSize)) {
    throw new Error("The assessment group is incomplete.");
  }
  const [vacancyResult, candidateRows, applicationRows, runRows] = await Promise.all([
    db
      .select({ vacancy: vacancies, locationName: locations.name })
      .from(vacancies)
      .innerJoin(locations, eq(locations.id, vacancies.locationId))
      .where(and(eq(vacancies.organisationId, organisationId), eq(vacancies.id, batch.vacancyId)))
      .limit(1),
    db
      .select()
      .from(candidates)
      .where(
        and(
          eq(candidates.organisationId, organisationId),
          inArray(candidates.id, batch.selectedCandidateIds),
        ),
      ),
    db
      .select()
      .from(candidateApplications)
      .where(
        and(
          eq(candidateApplications.organisationId, organisationId),
          eq(candidateApplications.vacancyId, batch.vacancyId),
          inArray(candidateApplications.candidateId, batch.selectedCandidateIds),
        ),
      ),
    db
      .select()
      .from(candidatePreparationRuns)
      .where(
        and(
          eq(candidatePreparationRuns.organisationId, organisationId),
          eq(candidatePreparationRuns.vacancyId, batch.vacancyId),
          inArray(candidatePreparationRuns.id, batch.preparationRunIds),
          currentPreparationPredicate(),
          inArray(candidatePreparationRuns.candidateId, batch.selectedCandidateIds),
        ),
      ),
  ]);
  const vacancy = vacancyResult[0];
  if (!vacancy || vacancy.vacancy.recordVersion !== batch.vacancyRecordVersion) {
    throw new Error("The vacancy changed. Create a new assessment group.");
  }
  const candidateById = new Map(candidateRows.map((row) => [row.id, row]));
  const applicationByCandidate = new Map(applicationRows.map((row) => [row.candidateId, row]));
  const runByCandidate = new Map(runRows.map((row) => [row.candidateId, row]));
  const prepared = new Map<string, PreparedAiAssessment>();
  const concurrency = 3;
  for (let offset = 0; offset < batch.selectedCandidateIds.length; offset += concurrency) {
    const candidateIds = batch.selectedCandidateIds.slice(offset, offset + concurrency);
    const results = await Promise.all(
      candidateIds.map(async (candidateId) => {
        const candidate = candidateById.get(candidateId);
        const application = applicationByCandidate.get(candidateId);
        const run = runByCandidate.get(candidateId);
        if (!candidate || !application || !run || !["Ready", "Needs Review"].includes(run.status)) {
          throw new Error("A selected candidate is no longer ready for assessment.");
        }
        const result = await assessCandidateWithConfiguredAi({
          vacancy: {
            title: vacancy.vacancy.title,
            location: vacancy.locationName,
            education: vacancy.vacancy.education,
            minimumExperience: vacancy.vacancy.minimumExperience,
            requiredSkills: vacancy.vacancy.skills.required,
            preferredSkills: vacancy.vacancy.skills.preferred,
            certifications: vacancy.vacancy.certifications,
            languages: vacancy.vacancy.languages,
            mandatoryCriteria: vacancy.vacancy.mandatoryCriteria ?? [],
          },
          candidate: {
            currentTitle: candidate.currentTitle,
            location: candidate.location,
            yearsOfExperience: candidate.yearsOfExperience,
            skills: candidate.skills ?? [],
            education: candidate.education ?? [],
            certifications: candidate.certifications ?? [],
            languages: candidate.languages ?? [],
            workEligibility: candidate.workEligibility,
          },
          application: { screeningAnswers: application.screeningAnswers },
          preparation: {
            preliminaryScore: Number(run.preliminaryScore ?? 0),
            band: run.band ?? "Needs HR Review",
            compulsoryChecks: run.compulsoryChecks as Array<{
              criterion: string;
              status: string;
              evidence?: string;
            }>,
            matchedSkills: run.matchedSkills,
            missingRequiredSkills: run.missingRequiredSkills,
            evidence: run.evidence,
            warnings: run.warnings,
          },
        });
        if (!result) throw new Error("The configured AI provider did not return an assessment.");
        return {
          candidateId,
          assessment: {
            candidateRecordVersion: candidate.recordVersion,
            applicationRecordVersion: application.recordVersion,
            preparationRecordVersion: run.recordVersion,
            result,
          },
        };
      }),
    );
    for (const item of results) prepared.set(item.candidateId, item.assessment);
  }
  return prepared;
}

function assessmentGroupIncomplete(selectedCandidateIds: string[], targetSize: number): boolean {
  return selectedCandidateIds.length !== targetSize;
}

export async function includeCandidateInAssessmentInDatabase(
  organisationId: string,
  input: {
    vacancyId: string;
    candidateId: string;
    cvRecordId: string;
    source: "Recommended" | "HR Added";
    reason: string;
  },
  actor: AuditActorContext,
): Promise<string> {
  recruiter(actor);
  if (input.reason.trim().length < 5) throw new Error("Explain why this candidate is being added.");
  const db = getDatabaseClient();
  return db.transaction(async (tx) => {
    const [[vacancy], [candidate], [cv]] = await Promise.all([
      tx
        .select()
        .from(vacancies)
        .where(and(eq(vacancies.organisationId, organisationId), eq(vacancies.id, input.vacancyId)))
        .limit(1),
      tx
        .select()
        .from(candidates)
        .where(
          and(eq(candidates.organisationId, organisationId), eq(candidates.id, input.candidateId)),
        )
        .limit(1),
      tx
        .select()
        .from(candidateCvRecords)
        .where(
          and(
            eq(candidateCvRecords.organisationId, organisationId),
            eq(candidateCvRecords.id, input.cvRecordId),
            eq(candidateCvRecords.candidateId, input.candidateId),
          ),
        )
        .limit(1),
    ]);
    if (!vacancy || vacancy.status === "Archived" || vacancy.status === "Closed")
      throw new Error("The vacancy is not available for screening.");
    if (!candidate || candidate.archivedAt || candidate.mergedIntoId)
      throw new Error("The candidate is not available.");
    if (candidate.doNotContact) throw new Error("This candidate is marked Do Not Contact.");
    if (!cv || cv.processingStatus !== "Ready")
      throw new Error("Select a CV that HR has reviewed and confirmed.");
    let [application] = await tx
      .select()
      .from(candidateApplications)
      .where(
        and(
          eq(candidateApplications.organisationId, organisationId),
          eq(candidateApplications.vacancyId, input.vacancyId),
          eq(candidateApplications.candidateId, input.candidateId),
        ),
      )
      .limit(1);
    if (!application) {
      const applicationId = randomUUID();
      await tx.insert(candidateApplications).values({
        id: applicationId,
        organisationId,
        referenceId: `APP-${new Date().getFullYear()}-${applicationId.slice(0, 8).toUpperCase()}`,
        candidateId: input.candidateId,
        vacancyId: input.vacancyId,
        status: "New",
        cvFileId: cv.fileId,
        noticePeriod: candidate.noticePeriod ?? "To be confirmed",
        screeningAnswers: [],
        source: input.source === "Recommended" ? "Recommendation" : "Candidate Pool",
        consentGiven: candidate.consentStatus === "Confirmed",
        consentedAt: candidate.consentUpdatedAt ?? new Date().toISOString(),
        createdBy: actor.userId!,
        updatedBy: actor.userId!,
      });
      [application] = await tx
        .select()
        .from(candidateApplications)
        .where(eq(candidateApplications.id, applicationId))
        .limit(1);
    }
    if (!application) throw new Error("The vacancy application could not be created.");
    if (["Rejected", "Withdrawn"].includes(application.status))
      throw new Error("Restore this candidate's application before adding the CV to screening.");
    if (application.cvFileId !== cv.fileId) {
      await tx
        .update(candidateApplications)
        .set({
          cvFileId: cv.fileId,
          preparationRunId: null,
          assessmentScoreId: null,
          preparationStatus: "Pending",
          updatedAt: new Date(),
          updatedBy: actor.userId,
          recordVersion: sql`${candidateApplications.recordVersion}+1`,
        })
        .where(
          and(
            eq(candidateApplications.id, application.id),
            eq(candidateApplications.organisationId, organisationId),
          ),
        );
    }
    let [preparation] = await tx
      .select()
      .from(candidatePreparationRuns)
      .where(
        and(
          eq(candidatePreparationRuns.organisationId, organisationId),
          eq(candidatePreparationRuns.vacancyId, input.vacancyId),
          eq(candidatePreparationRuns.candidateId, input.candidateId),
          eq(candidatePreparationRuns.cvRecordId, input.cvRecordId),
          eq(candidatePreparationRuns.vacancyRecordVersion, vacancy.recordVersion),
        ),
      )
      .orderBy(desc(candidatePreparationRuns.createdAt))
      .limit(1);
    if (
      !preparation ||
      !["Ready", "Needs Review"].includes(preparation.status) ||
      !currentPreliminaryRules(preparation.rankingModel)
    ) {
      const [savedMatch] = await tx
        .select()
        .from(candidateVacancyMatches)
        .where(
          and(
            eq(candidateVacancyMatches.organisationId, organisationId),
            eq(candidateVacancyMatches.vacancyId, input.vacancyId),
            eq(candidateVacancyMatches.vacancyRecordVersion, vacancy.recordVersion),
            eq(candidateVacancyMatches.candidateId, input.candidateId),
            eq(candidateVacancyMatches.cvRecordId, input.cvRecordId),
          ),
        )
        .limit(1);
      let result: ReturnType<typeof buildCandidatePreliminaryAssessment>;
      if (savedMatch && currentPreliminaryRules(savedMatch.rankingModel)) {
        const extractedFields = cv.extractedFields as Record<string, unknown>;
        const extractedSkills = Array.isArray(extractedFields["skills"])
          ? extractedFields["skills"].filter((item): item is string => typeof item === "string")
          : [];
        result = {
          extractedProfile: {
            ...extractedFields,
            skills: [...new Set([...(candidate.skills ?? []), ...extractedSkills])],
          },
          rankingModel: savedMatch.rankingModel,
          preliminaryScore: Number(savedMatch.preliminaryScore),
          band: savedMatch.band,
          compulsoryChecks: savedMatch.compulsoryChecks as ReturnType<
            typeof buildCandidatePreliminaryAssessment
          >["compulsoryChecks"],
          matchedSkills: savedMatch.matchedSkills,
          missingRequiredSkills: savedMatch.missingRequiredSkills,
          evidence: savedMatch.evidence,
          status:
            savedMatch.band === "Strong Match" || savedMatch.band === "Potential Match"
              ? "Ready"
              : "Needs Review",
        };
      } else {
        const semanticTexts = buildCvSemanticTexts(
          candidate,
          vacancy,
          cv.extractedFields as Record<string, unknown>,
        );
        const [document] = await tx
          .select({ checksum: recruitmentDocuments.checksum })
          .from(recruitmentDocuments)
          .where(
            and(
              eq(recruitmentDocuments.organisationId, organisationId),
              eq(recruitmentDocuments.id, cv.fileId),
            ),
          )
          .limit(1);
        const documentChecksum = document?.checksum;
        const [cached] = documentChecksum
          ? await tx
              .select({ semanticTextEncrypted: candidateCvExtractions.semanticTextEncrypted })
              .from(candidateCvExtractions)
              .where(
                and(
                  eq(candidateCvExtractions.organisationId, organisationId),
                  eq(candidateCvExtractions.checksum, documentChecksum),
                  eq(candidateCvExtractions.processorVersion, CV_PROCESSOR_VERSION),
                ),
              )
              .limit(1)
          : [];
        const cvText = cached?.semanticTextEncrypted
          ? decryptSensitiveJson<string>(cached.semanticTextEncrypted)
          : undefined;
        const semanticMatch = await calculateCvSemanticSimilarity({
          ...semanticTexts,
          ...(cvText ? { candidateText: cvText } : {}),
        });
        result = buildCandidatePreliminaryAssessment(
          candidate,
          vacancy,
          cv.extractedFields as Record<string, unknown>,
          semanticMatch,
          undefined,
          cvText,
        );
      }
      const preparationId = randomUUID();
      await tx.insert(candidatePreparationRuns).values({
        id: preparationId,
        organisationId,
        vacancyId: input.vacancyId,
        vacancyRecordVersion: vacancy.recordVersion,
        candidateId: input.candidateId,
        applicationId: application.id,
        cvRecordId: cv.id,
        cvFileId: cv.fileId,
        status: result.status,
        documentRoute: cv.documentRoute,
        preparationMethod: "Python Service",
        rankingModel: result.rankingModel,
        extractedProfile: result.extractedProfile,
        fieldConfidence: cv.fieldConfidence,
        preliminaryScore: String(result.preliminaryScore),
        band: result.band,
        compulsoryChecks: result.compulsoryChecks,
        matchedSkills: result.matchedSkills,
        missingRequiredSkills: result.missingRequiredSkills,
        evidence: result.evidence,
        warnings: cv.extractionWarnings,
        startedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
        createdBy: actor.userId!,
        updatedBy: actor.userId!,
      });
      [preparation] = await tx
        .select()
        .from(candidatePreparationRuns)
        .where(eq(candidatePreparationRuns.id, preparationId))
        .limit(1);
      await tx
        .update(candidateApplications)
        .set({
          preparationRunId: preparationId,
          preparationStatus: result.status,
          updatedAt: new Date(),
          updatedBy: actor.userId,
          recordVersion: sql`${candidateApplications.recordVersion} + 1`,
        })
        .where(eq(candidateApplications.id, application.id));
    }
    const [existing] = await tx
      .select()
      .from(candidateAssessmentInclusions)
      .where(
        and(
          eq(candidateAssessmentInclusions.organisationId, organisationId),
          eq(candidateAssessmentInclusions.vacancyId, input.vacancyId),
          eq(candidateAssessmentInclusions.candidateId, input.candidateId),
          eq(candidateAssessmentInclusions.active, true),
        ),
      )
      .for("update")
      .limit(1);
    const id = existing?.id ?? randomUUID();
    if (existing)
      await tx
        .update(candidateAssessmentInclusions)
        .set({
          cvRecordId: cv.id,
          source: input.source,
          reason: input.reason.trim(),
          updatedAt: new Date(),
          updatedBy: actor.userId,
          recordVersion: sql`${candidateAssessmentInclusions.recordVersion} + 1`,
        })
        .where(eq(candidateAssessmentInclusions.id, id));
    else
      await tx.insert(candidateAssessmentInclusions).values({
        id,
        organisationId,
        vacancyId: input.vacancyId,
        candidateId: input.candidateId,
        cvRecordId: cv.id,
        source: input.source,
        reason: input.reason.trim(),
        active: true,
        createdBy: actor.userId!,
        updatedBy: actor.userId!,
      });
    await tx
      .update(candidateVacancyMatches)
      .set({
        status: "Added to Screening",
        addedAt: new Date().toISOString(),
        addedByUserId: actor.userId,
        updatedAt: new Date(),
        updatedBy: actor.userId,
        recordVersion: sql`${candidateVacancyMatches.recordVersion} + 1`,
      })
      .where(
        and(
          eq(candidateVacancyMatches.organisationId, organisationId),
          eq(candidateVacancyMatches.vacancyId, input.vacancyId),
          eq(candidateVacancyMatches.candidateId, input.candidateId),
          eq(candidateVacancyMatches.status, "Suggested"),
        ),
      );
    await tx.insert(auditEvents).values({
      organisationId,
      actorUserId: actor.userId,
      actorEmployeeId: actor.employeeId,
      actorDisplayName: actor.displayName,
      activeRole: actor.activeRole,
      actorRoles: actor.roles ?? [],
      action: existing ? "update" : "include",
      module: "recruitment",
      entityType: "candidate-assessment-inclusion",
      entityId: id,
      afterSummary: { ...input, applicationId: application.id, preparationRunId: preparation?.id },
      reason: input.reason.trim(),
      riskLevel: "High",
    });
    return id;
  });
}

export async function createAssessmentBatchInDatabase(
  organisationId: string,
  vacancyId: string,
  targetSize: number,
  actor: AuditActorContext,
  sourceFilter: CvSourceFilter = "all",
): Promise<string> {
  recruiter(actor);
  if (!Number.isInteger(targetSize) || targetSize < 1)
    throw new Error("Choose at least one candidate.");
  const db = getDatabaseClient();
  return db.transaction(async (tx) => {
    const [vacancy] = await tx
      .select()
      .from(vacancies)
      .where(and(eq(vacancies.organisationId, organisationId), eq(vacancies.id, vacancyId)))
      .for("update")
      .limit(1);
    if (!vacancy) throw new Error("Vacancy not found.");
    const runs = await tx
      .select()
      .from(candidatePreparationRuns)
      .where(
        and(
          eq(candidatePreparationRuns.organisationId, organisationId),
          eq(candidatePreparationRuns.vacancyId, vacancyId),
          eq(candidatePreparationRuns.vacancyRecordVersion, vacancy.recordVersion),
          inArray(candidatePreparationRuns.status, ["Ready", "Needs Review"]),
          currentPreparationPredicate(),
        ),
      )
      .orderBy(desc(candidatePreparationRuns.createdAt), desc(candidatePreparationRuns.id));
    const allowedSources = sourcesForCvFilter(sourceFilter);
    const allowedCvs = allowedSources
      ? await tx
          .select({ id: candidateCvRecords.id })
          .from(candidateCvRecords)
          .where(
            and(
              eq(candidateCvRecords.organisationId, organisationId),
              inArray(candidateCvRecords.source, allowedSources),
            ),
          )
      : null;
    const allowedIds = allowedCvs ? new Set(allowedCvs.map((cv) => cv.id)) : null;
    // Pick the current preparation first. Never fall back to an older CV to match a source.
    const latest = new Map(
      [...latestPreparationPerCandidate(runs)].filter(
        ([, run]) => !allowedIds || allowedIds.has(run.cvRecordId),
      ),
    );
    const ranked = [...latest.values()].sort(
      (a, b) => Number(b.preliminaryScore ?? -1) - Number(a.preliminaryScore ?? -1),
    );
    if (ranked.length < targetSize)
      throw new Error(
        `Only ${ranked.length} candidates have current screening results. Use Prepare candidates to refresh older assessments.`,
      );
    const inclusions = await tx
      .select()
      .from(candidateAssessmentInclusions)
      .where(
        and(
          eq(candidateAssessmentInclusions.organisationId, organisationId),
          eq(candidateAssessmentInclusions.vacancyId, vacancyId),
          eq(candidateAssessmentInclusions.active, true),
        ),
      );
    const recommended = unique(
      inclusions.filter((item) => item.source === "Recommended").map((item) => item.candidateId),
    ).filter((id) => latest.has(id));
    const hrAdded = unique(
      inclusions.filter((item) => item.source === "HR Added").map((item) => item.candidateId),
    ).filter((id) => latest.has(id));
    const { pinned, selected } = selectCandidateAssessmentGroup(
      ranked.map((run) => run.candidateId),
      hrAdded,
      targetSize,
    );
    const [draft] = await tx
      .select()
      .from(candidateAssessmentBatches)
      .where(
        and(
          eq(candidateAssessmentBatches.organisationId, organisationId),
          eq(candidateAssessmentBatches.vacancyId, vacancyId),
          eq(candidateAssessmentBatches.status, "Draft"),
        ),
      )
      .for("update")
      .limit(1);
    const id = draft?.id ?? randomUUID();
    const values = {
      vacancyRecordVersion: vacancy.recordVersion,
      targetSize,
      rankedCandidateIds: ranked.map((run) => run.candidateId),
      selectedCandidateIds: selected,
      recommendedCandidateIds: recommended.filter((id) => selected.includes(id)),
      hrAddedCandidateIds: hrAdded.filter((id) => selected.includes(id)),
      preparationRunIds: selected.map((id) => latest.get(id)!.id),
      detailedScoreIds: [],
      status: "Draft",
      updatedAt: new Date(),
      updatedBy: actor.userId!,
    };
    if (draft)
      await tx
        .update(candidateAssessmentBatches)
        .set({ ...values, recordVersion: sql`${candidateAssessmentBatches.recordVersion} + 1` })
        .where(eq(candidateAssessmentBatches.id, id));
    else
      await tx.insert(candidateAssessmentBatches).values({
        id,
        organisationId,
        vacancyId,
        ...values,
        createdBy: actor.userId!,
      });
    await tx.insert(auditEvents).values({
      organisationId,
      actorUserId: actor.userId,
      actorEmployeeId: actor.employeeId,
      actorDisplayName: actor.displayName,
      activeRole: actor.activeRole,
      actorRoles: actor.roles ?? [],
      action: draft ? "update" : "create",
      module: "recruitment",
      entityType: "candidate-assessment-batch",
      entityId: id,
      afterSummary: {
        targetSize,
        sourceFilter,
        selectedCandidateIds: selected,
        pinnedCandidateIds: pinned,
      },
      reason: "Selected the group for detailed assessment",
      riskLevel: "High",
    });
    return id;
  });
}

export function selectCandidateAssessmentGroup(
  rankedCandidateIds: string[],
  hrAddedCandidateIds: string[],
  targetSize: number,
): { pinned: string[]; selected: string[] } {
  if (!Number.isInteger(targetSize) || targetSize < 1)
    throw new Error("Choose at least one candidate.");
  const ranked = unique(rankedCandidateIds);
  if (ranked.length < targetSize)
    throw new Error(`Only ${ranked.length} prepared candidates are available.`);
  const available = new Set(ranked);
  const pinned = unique(hrAddedCandidateIds).filter((id) => available.has(id));
  if (pinned.length > targetSize)
    throw new Error(`${pinned.length} pinned candidates require a larger assessment group.`);
  return {
    pinned,
    selected: [...pinned, ...ranked.filter((id) => !pinned.includes(id))].slice(0, targetSize),
  };
}

export async function updateAssessmentSelectionInDatabase(
  organisationId: string,
  batchId: string,
  candidateIds: string[],
  reason: string,
  actor: AuditActorContext,
): Promise<void> {
  recruiter(actor);
  if (reason.trim().length < 5) throw new Error("Explain why the assessment group is changing.");
  const selected = unique(candidateIds);
  const db = getDatabaseClient();
  await db.transaction(async (tx) => {
    const [batch] = await tx
      .select()
      .from(candidateAssessmentBatches)
      .where(
        and(
          eq(candidateAssessmentBatches.organisationId, organisationId),
          eq(candidateAssessmentBatches.id, batchId),
        ),
      )
      .for("update")
      .limit(1);
    if (!batch || batch.status !== "Draft") throw new Error("Only a draft group can be changed.");
    if (selected.length !== batch.targetSize)
      throw new Error(`Choose exactly ${batch.targetSize} candidates.`);
    if (selected.some((id) => !batch.rankedCandidateIds.includes(id)))
      throw new Error("Every selected candidate must have a completed preliminary assessment.");
    const inclusions = await tx
      .select({ candidateId: candidateAssessmentInclusions.candidateId })
      .from(candidateAssessmentInclusions)
      .where(
        and(
          eq(candidateAssessmentInclusions.organisationId, organisationId),
          eq(candidateAssessmentInclusions.vacancyId, batch.vacancyId),
          eq(candidateAssessmentInclusions.active, true),
          eq(candidateAssessmentInclusions.source, "HR Added"),
        ),
      );
    const pinned = unique(inclusions.map((item) => item.candidateId));
    if (pinned.some((id) => !selected.includes(id)))
      throw new Error("Candidates explicitly added by HR must remain selected.");
    const runs = await tx
      .select()
      .from(candidatePreparationRuns)
      .where(
        and(
          eq(candidatePreparationRuns.organisationId, organisationId),
          eq(candidatePreparationRuns.vacancyId, batch.vacancyId),
          eq(candidatePreparationRuns.vacancyRecordVersion, batch.vacancyRecordVersion),
          inArray(candidatePreparationRuns.candidateId, selected),
          inArray(candidatePreparationRuns.status, ["Ready", "Needs Review"]),
          currentPreparationPredicate(),
        ),
      )
      .orderBy(desc(candidatePreparationRuns.createdAt));
    const runIds = selected.map((candidateId) => {
      const run = runs.find((item) => item.candidateId === candidateId);
      if (!run) throw new Error("A selected candidate is no longer ready for assessment.");
      return run.id;
    });
    await tx
      .update(candidateAssessmentBatches)
      .set({
        selectedCandidateIds: selected,
        preparationRunIds: runIds,
        recommendedCandidateIds: batch.recommendedCandidateIds.filter((id) =>
          selected.includes(id),
        ),
        hrAddedCandidateIds: batch.hrAddedCandidateIds.filter((id) => selected.includes(id)),
        updatedAt: new Date(),
        updatedBy: actor.userId,
        recordVersion: sql`${candidateAssessmentBatches.recordVersion} + 1`,
      })
      .where(eq(candidateAssessmentBatches.id, batch.id));
    await tx.insert(auditEvents).values({
      organisationId,
      actorUserId: actor.userId,
      actorEmployeeId: actor.employeeId,
      actorDisplayName: actor.displayName,
      activeRole: actor.activeRole,
      actorRoles: actor.roles ?? [],
      action: "update-selection",
      module: "recruitment",
      entityType: "candidate-assessment-batch",
      entityId: batch.id,
      beforeSummary: { selectedCandidateIds: batch.selectedCandidateIds },
      afterSummary: { selectedCandidateIds: selected, pinnedCandidateIds: pinned },
      reason: reason.trim(),
      riskLevel: "High",
    });
  });
}

export async function runDetailedAssessmentInDatabase(
  organisationId: string,
  batchId: string,
  actor: AuditActorContext,
): Promise<string> {
  recruiter(actor);
  const db = getDatabaseClient();
  // External assessment happens before the transaction. This avoids holding row locks while
  // waiting for a network provider. The transaction below rechecks every relevant version before
  // committing the immutable score snapshots.
  const preparedAiAssessments = await prepareGeminiAssessments(organisationId, batchId);
  return db.transaction(async (tx) => {
    const [batch] = await tx
      .select()
      .from(candidateAssessmentBatches)
      .where(
        and(
          eq(candidateAssessmentBatches.organisationId, organisationId),
          eq(candidateAssessmentBatches.id, batchId),
        ),
      )
      .for("update")
      .limit(1);
    if (!batch || batch.status !== "Draft") throw new Error("Assessment group is not available.");
    if (batch.selectedCandidateIds.length !== batch.targetSize)
      throw new Error("The assessment group is incomplete.");
    const [vacancy] = await tx
      .select({ vacancy: vacancies, locationName: locations.name })
      .from(vacancies)
      .innerJoin(locations, eq(locations.id, vacancies.locationId))
      .where(and(eq(vacancies.organisationId, organisationId), eq(vacancies.id, batch.vacancyId)))
      .limit(1);
    if (!vacancy || vacancy.vacancy.recordVersion !== batch.vacancyRecordVersion)
      throw new Error("The vacancy changed. Create a new assessment group.");
    const inclusions = await tx
      .select({ candidateId: candidateAssessmentInclusions.candidateId })
      .from(candidateAssessmentInclusions)
      .where(
        and(
          eq(candidateAssessmentInclusions.organisationId, organisationId),
          eq(candidateAssessmentInclusions.vacancyId, batch.vacancyId),
          eq(candidateAssessmentInclusions.active, true),
          eq(candidateAssessmentInclusions.source, "HR Added"),
        ),
      );
    const pinned = unique(inclusions.map((item) => item.candidateId));
    if (pinned.some((id) => !batch.selectedCandidateIds.includes(id)))
      throw new Error("The group is missing a candidate explicitly added by HR.");
    const scoreIds: string[] = [];
    const ranked: Array<{ candidateId: string; score: number }> = [];
    for (const candidateId of batch.selectedCandidateIds) {
      const [[candidate], [application], [run]] = await Promise.all([
        tx
          .select()
          .from(candidates)
          .where(and(eq(candidates.organisationId, organisationId), eq(candidates.id, candidateId)))
          .limit(1),
        tx
          .select()
          .from(candidateApplications)
          .where(
            and(
              eq(candidateApplications.organisationId, organisationId),
              eq(candidateApplications.vacancyId, batch.vacancyId),
              eq(candidateApplications.candidateId, candidateId),
            ),
          )
          .limit(1),
        tx
          .select()
          .from(candidatePreparationRuns)
          .where(
            and(
              eq(candidatePreparationRuns.organisationId, organisationId),
              eq(candidatePreparationRuns.vacancyId, batch.vacancyId),
              eq(candidatePreparationRuns.candidateId, candidateId),
              inArray(candidatePreparationRuns.id, batch.preparationRunIds),
              currentPreparationPredicate(),
            ),
          )
          .limit(1),
      ]);
      if (!candidate || !application || !run || !["Ready", "Needs Review"].includes(run.status))
        throw new Error("A selected candidate is no longer ready for assessment.");
      const aiAssessment = preparedAiAssessments?.get(candidateId);
      if (
        preparedAiAssessments &&
        (!aiAssessment ||
          candidate.recordVersion !== aiAssessment.candidateRecordVersion ||
          application.recordVersion !== aiAssessment.applicationRecordVersion ||
          run.recordVersion !== aiAssessment.preparationRecordVersion)
      ) {
        throw new Error(
          "Candidate information changed during assessment. Run the detailed assessment again.",
        );
      }
      const preliminary = Number(run.preliminaryScore ?? 0);
      const confirmed = (run.compulsoryChecks as Array<{ status?: string }>).filter(
        (item) => item.status === "Confirmed",
      ).length;
      const totalCriteria = (run.compulsoryChecks as unknown[]).length;
      const deterministicExperience = Math.min(100, Math.max(0, preliminary));
      const deterministicLocation = candidate.location
        .toLowerCase()
        .includes(vacancy.locationName.toLowerCase())
        ? 100
        : 60;
      const deterministicProfile = totalCriteria
        ? Math.round((confirmed / totalCriteria) * 100)
        : preliminary;
      const deterministicOverall = Math.round(
        deterministicExperience * 0.55 + deterministicProfile * 0.35 + deterministicLocation * 0.1,
      );
      const overall = aiAssessment?.result.overallScore ?? deterministicOverall;
      const categoryScores = aiAssessment?.result.categoryScores ?? {
        Experience: deterministicExperience,
        Location: deterministicLocation,
        Profile: deterministicProfile,
      };
      const confirmedCriteria = (
        run.compulsoryChecks as Array<{ criterion: string; status: string }>
      )
        .filter((item) => item.status === "Confirmed")
        .map((item) => `Confirmed: ${item.criterion}.`);
      const unconfirmedCriteria = (
        run.compulsoryChecks as Array<{ criterion: string; status: string }>
      )
        .filter((item) => item.status !== "Confirmed")
        .map((item) => `Compulsory criterion needs review: ${item.criterion}.`);
      const scoreId = randomUUID();
      scoreIds.push(scoreId);
      ranked.push({ candidateId, score: overall });
      await tx.insert(candidateScoreRuns).values({
        id: scoreId,
        organisationId,
        vacancyId: batch.vacancyId,
        candidateId,
        applicationId: application.id,
        cvRecordId: run.cvRecordId,
        cvFileId: run.cvFileId,
        vacancyRecordVersion: batch.vacancyRecordVersion,
        assessmentBatchId: batch.id,
        timestamp: new Date().toISOString(),
        modelRulesVersion: aiAssessment?.result.modelRulesVersion ?? "VIA-DETERMINISTIC-1",
        vacancyVersion: String(batch.vacancyRecordVersion),
        overallScore: String(overall),
        categoryScores,
        strengths: [
          ...(aiAssessment?.result.strengths ?? []),
          ...(run.matchedSkills.length ? [`Matched skills: ${run.matchedSkills.join(", ")}.`] : []),
          ...confirmedCriteria,
        ],
        risks: [
          ...(aiAssessment?.result.risks ?? []),
          ...run.missingRequiredSkills.map((skill) => `Required skill not confirmed: ${skill}.`),
          ...unconfirmedCriteria,
        ],
        missingData: [...(aiAssessment?.result.missingData ?? []), ...run.warnings],
        evidence:
          [aiAssessment?.result.evidence, ...run.evidence].filter(Boolean).join(" ") ||
          "Assessment is based on the confirmed application and prepared CV profile.",
        createdBy: actor.userId!,
        updatedBy: actor.userId!,
      });
      await tx
        .update(candidateApplications)
        .set({
          assessmentScoreId: scoreId,
          updatedAt: new Date(),
          updatedBy: actor.userId,
          recordVersion: sql`${candidateApplications.recordVersion} + 1`,
        })
        .where(eq(candidateApplications.id, application.id));
      await tx
        .update(candidates)
        .set({
          ...(!["Shortlisted", "Interview", "Offer", "Hired"].includes(candidate.stage)
            ? { stage: "Screened" as const }
            : {}),
          aiScoreRange: `${overall}/100`,
          updatedAt: new Date(),
          updatedBy: actor.userId,
          recordVersion: sql`${candidates.recordVersion} + 1`,
        })
        .where(eq(candidates.id, candidate.id));
      await tx
        .update(candidateInterviewRecommendations)
        .set({
          assessmentScoreId: scoreId,
          assessmentSource: "Automatic Assessment",
          status: "Ready to Schedule",
          updatedAt: new Date(),
          updatedBy: actor.userId,
          recordVersion: sql`${candidateInterviewRecommendations.recordVersion} + 1`,
        })
        .where(
          and(
            eq(candidateInterviewRecommendations.organisationId, organisationId),
            eq(candidateInterviewRecommendations.vacancyId, batch.vacancyId),
            eq(candidateInterviewRecommendations.candidateId, candidateId),
            eq(candidateInterviewRecommendations.status, "Ready for Assessment"),
          ),
        );
    }
    ranked.sort((a, b) => b.score - a.score);
    await tx
      .update(candidateAssessmentBatches)
      .set({
        status: "Assessment Completed",
        detailedScoreIds: scoreIds,
        updatedAt: new Date(),
        updatedBy: actor.userId,
        recordVersion: sql`${candidateAssessmentBatches.recordVersion} + 1`,
      })
      .where(eq(candidateAssessmentBatches.id, batch.id));
    const shortlistId = randomUUID();
    await tx.insert(shortlistSnapshots).values({
      id: shortlistId,
      organisationId,
      vacancyId: batch.vacancyId,
      targetSize: batch.targetSize,
      rankedCandidateIds: ranked.map((item) => item.candidateId),
      selectedCandidateIds: batch.selectedCandidateIds,
      pinnedCandidateIds: pinned,
      unselectedAction: null,
      overrides: [],
      status: "Draft",
      createdBy: actor.userId!,
      updatedBy: actor.userId!,
    });
    await tx.insert(auditEvents).values({
      organisationId,
      actorUserId: actor.userId,
      actorEmployeeId: actor.employeeId,
      actorDisplayName: actor.displayName,
      activeRole: actor.activeRole,
      actorRoles: actor.roles ?? [],
      action: "complete-assessment",
      module: "recruitment",
      entityType: "candidate-assessment-batch",
      entityId: batch.id,
      afterSummary: {
        scoreIds,
        rankedCandidateIds: ranked.map((item) => item.candidateId),
        shortlistId,
        assessmentProvider: preparedAiAssessments ? "Gemini" : "VIA deterministic",
      },
      reason: preparedAiAssessments
        ? "Completed Gemini assessment for the HR-selected group"
        : "Completed deterministic assessment for the HR-selected group",
      riskLevel: "High",
    });
    return shortlistId;
  });
}

export async function saveShortlistDraftInDatabase(
  organisationId: string,
  input: {
    vacancyId: string;
    targetSize: number;
    selectedCandidateIds: string[];
    overrideReasons: Array<{ candidateId: string; reason: string }>;
  },
  actor: AuditActorContext,
): Promise<string> {
  recruiter(actor);
  const selected = unique(input.selectedCandidateIds);
  if (!Number.isInteger(input.targetSize) || input.targetSize < 1)
    throw new Error("Choose at least one candidate.");
  if (selected.length !== input.targetSize)
    throw new Error(`Choose exactly ${input.targetSize} candidates.`);
  const db = getDatabaseClient();
  return db.transaction(async (tx) => {
    const [batch] = await tx
      .select()
      .from(candidateAssessmentBatches)
      .where(
        and(
          eq(candidateAssessmentBatches.organisationId, organisationId),
          eq(candidateAssessmentBatches.vacancyId, input.vacancyId),
          eq(candidateAssessmentBatches.status, "Assessment Completed"),
        ),
      )
      .orderBy(desc(candidateAssessmentBatches.createdAt))
      .limit(1);
    if (!batch || batch.targetSize !== input.targetSize)
      throw new Error("Complete the current detailed assessment group first.");
    const scores = await tx
      .select({
        candidateId: candidateScoreRuns.candidateId,
        score: candidateScoreRuns.overallScore,
      })
      .from(candidateScoreRuns)
      .where(
        and(
          eq(candidateScoreRuns.organisationId, organisationId),
          eq(candidateScoreRuns.assessmentBatchId, batch.id),
        ),
      )
      .orderBy(desc(candidateScoreRuns.overallScore));
    const ranked = scores.map((item) => item.candidateId);
    if (selected.some((id) => !ranked.includes(id)))
      throw new Error("Only assessed candidates can be shortlisted.");
    const pinned = unique(batch.hrAddedCandidateIds);
    if (pinned.some((id) => !selected.includes(id)))
      throw new Error("Candidates explicitly added by HR must remain shortlisted.");
    const top = ranked.slice(0, input.targetSize);
    const reasons = new Map(
      input.overrideReasons.map((item) => [item.candidateId, item.reason.trim()]),
    );
    const overrides: Array<{
      candidateId: string;
      type: "excluded_top" | "included_low";
      reason: string;
    }> = [];
    for (const id of top)
      if (!selected.includes(id))
        overrides.push({ candidateId: id, type: "excluded_top", reason: reasons.get(id) ?? "" });
    for (const id of selected)
      if (!top.includes(id))
        overrides.push({ candidateId: id, type: "included_low", reason: reasons.get(id) ?? "" });
    if (overrides.some((item) => item.reason.length < 5))
      throw new Error("A clear reason is required for every ranking override.");
    const [draft] = await tx
      .select()
      .from(shortlistSnapshots)
      .where(
        and(
          eq(shortlistSnapshots.organisationId, organisationId),
          eq(shortlistSnapshots.vacancyId, input.vacancyId),
          eq(shortlistSnapshots.status, "Draft"),
        ),
      )
      .for("update")
      .limit(1);
    const id = draft?.id ?? randomUUID();
    const values = {
      targetSize: input.targetSize,
      rankedCandidateIds: ranked,
      selectedCandidateIds: selected,
      pinnedCandidateIds: pinned,
      overrides,
      updatedAt: new Date(),
      updatedBy: actor.userId!,
    };
    if (draft)
      await tx
        .update(shortlistSnapshots)
        .set({ ...values, recordVersion: sql`${shortlistSnapshots.recordVersion} + 1` })
        .where(eq(shortlistSnapshots.id, id));
    else
      await tx.insert(shortlistSnapshots).values({
        id,
        organisationId,
        vacancyId: input.vacancyId,
        ...values,
        unselectedAction: null,
        status: "Draft",
        createdBy: actor.userId!,
      });
    await tx.insert(auditEvents).values({
      organisationId,
      actorUserId: actor.userId,
      actorEmployeeId: actor.employeeId,
      actorDisplayName: actor.displayName,
      activeRole: actor.activeRole,
      actorRoles: actor.roles ?? [],
      action: "save-draft",
      module: "recruitment",
      entityType: "shortlist",
      entityId: id,
      beforeSummary: draft ? { selectedCandidateIds: draft.selectedCandidateIds } : undefined,
      afterSummary: { selectedCandidateIds: selected, pinnedCandidateIds: pinned, overrides },
      reason: "Saved shortlist draft",
      riskLevel: "High",
    });
    return id;
  });
}

export async function finaliseShortlistInDatabase(
  organisationId: string,
  shortlistId: string,
  unselectedAction: "On Hold" | "Not Selected",
  actor: AuditActorContext,
): Promise<void> {
  recruiter(actor);
  const db = getDatabaseClient();
  await db.transaction(async (tx) => {
    const [snapshot] = await tx
      .select()
      .from(shortlistSnapshots)
      .where(
        and(
          eq(shortlistSnapshots.organisationId, organisationId),
          eq(shortlistSnapshots.id, shortlistId),
        ),
      )
      .for("update")
      .limit(1);
    if (!snapshot || snapshot.status !== "Draft")
      throw new Error("Shortlist is not available for finalisation.");
    if (snapshot.selectedCandidateIds.length !== snapshot.targetSize)
      throw new Error("The shortlist is incomplete.");
    const inclusions = await tx
      .select({ candidateId: candidateAssessmentInclusions.candidateId })
      .from(candidateAssessmentInclusions)
      .where(
        and(
          eq(candidateAssessmentInclusions.organisationId, organisationId),
          eq(candidateAssessmentInclusions.vacancyId, snapshot.vacancyId),
          eq(candidateAssessmentInclusions.active, true),
          eq(candidateAssessmentInclusions.source, "HR Added"),
        ),
      );
    const pinned = unique(inclusions.map((item) => item.candidateId));
    if (pinned.some((id) => !snapshot.selectedCandidateIds.includes(id)))
      throw new Error("A candidate explicitly added by HR is missing from the shortlist.");
    const applications = await tx
      .select()
      .from(candidateApplications)
      .where(
        and(
          eq(candidateApplications.organisationId, organisationId),
          eq(candidateApplications.vacancyId, snapshot.vacancyId),
        ),
      )
      .for("update");
    const selectedForInterview = await tx
      .select({ applicationId: candidateInterviewRecommendations.applicationId })
      .from(candidateInterviewRecommendations)
      .where(
        and(
          eq(candidateInterviewRecommendations.organisationId, organisationId),
          eq(candidateInterviewRecommendations.vacancyId, snapshot.vacancyId),
          inArray(candidateInterviewRecommendations.status, [
            "Ready to Schedule",
            "Interview Scheduled",
          ]),
        ),
      );
    const protectedApplications = new Set(selectedForInterview.map((item) => item.applicationId));
    for (const application of applications) {
      if (
        ["Hired", "Offered", "Withdrawn"].includes(application.status) ||
        protectedApplications.has(application.id) ||
        (application.status === "Rejected" &&
          (application.screeningDecision?.startsWith(UNSUITABLE_PREFIX) ||
            application.screeningDecision?.startsWith("HR review: ")))
      )
        continue;
      const selected = snapshot.selectedCandidateIds.includes(application.candidateId);
      const applicationStatus = selected
        ? "Shortlisted"
        : unselectedAction === "On Hold"
          ? "On Hold"
          : "Rejected";
      await tx
        .update(candidateApplications)
        .set({
          status: applicationStatus,
          updatedAt: new Date(),
          updatedBy: actor.userId,
          recordVersion: sql`${candidateApplications.recordVersion} + 1`,
        })
        .where(eq(candidateApplications.id, application.id));
      if (selected)
        await tx
          .update(candidates)
          .set({
            stage: "Shortlisted",
            updatedAt: new Date(),
            updatedBy: actor.userId,
            recordVersion: sql`${candidates.recordVersion} + 1`,
          })
          .where(eq(candidates.id, application.candidateId));
      else {
        const [otherActive] = await tx
          .select({ id: candidateApplications.id })
          .from(candidateApplications)
          .where(
            and(
              eq(candidateApplications.organisationId, organisationId),
              eq(candidateApplications.candidateId, application.candidateId),
              ne(candidateApplications.vacancyId, snapshot.vacancyId),
              inArray(candidateApplications.status, [
                "New",
                "Shortlisted",
                "Interviewing",
                "Offered",
              ]),
            ),
          )
          .limit(1);
        if (!otherActive)
          await tx
            .update(candidates)
            .set({
              stage: unselectedAction,
              updatedAt: new Date(),
              updatedBy: actor.userId,
              recordVersion: sql`${candidates.recordVersion} + 1`,
            })
            .where(eq(candidates.id, application.candidateId));
      }
    }
    await tx
      .update(shortlistSnapshots)
      .set({
        status: "Finalized",
        unselectedAction,
        updatedAt: new Date(),
        updatedBy: actor.userId,
        recordVersion: sql`${shortlistSnapshots.recordVersion} + 1`,
      })
      .where(eq(shortlistSnapshots.id, snapshot.id));
    await tx.insert(auditEvents).values({
      organisationId,
      actorUserId: actor.userId,
      actorEmployeeId: actor.employeeId,
      actorDisplayName: actor.displayName,
      activeRole: actor.activeRole,
      actorRoles: actor.roles ?? [],
      action: "finalise",
      module: "recruitment",
      entityType: "shortlist",
      entityId: snapshot.id,
      beforeSummary: { status: snapshot.status },
      afterSummary: {
        status: "Finalized",
        selectedCandidateIds: snapshot.selectedCandidateIds,
        unselectedAction,
      },
      reason: "Finalised shortlist and updated vacancy application stages atomically",
      riskLevel: "Critical",
    });
  });
}
