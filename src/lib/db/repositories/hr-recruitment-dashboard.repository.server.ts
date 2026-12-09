import "@tanstack/react-start/server-only";
import { and, eq, inArray, isNull, notInArray, sql } from "drizzle-orm";
import {
  countDashboardInterviews,
  type HrRecruitmentSummary,
} from "../../data/hr-recruitment-dashboard.ts";
import { getDatabaseClient } from "../client.ts";
import {
  candidateApplications,
  candidates,
  interviews,
  jobOffers,
  vacancies,
} from "../schema/recruitment.ts";

/** HR dashboard counters only; never load CVs, applicant profiles or financial offer details. */
export async function getHrRecruitmentSummary(
  organisationId: string,
  now = new Date(),
): Promise<HrRecruitmentSummary> {
  const db = getDatabaseClient();
  const [[open], [applications], [offers], scheduled] = await Promise.all([
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(vacancies)
      .where(
        and(
          eq(vacancies.organisationId, organisationId),
          eq(vacancies.status, "Open"),
          isNull(vacancies.archivedAt),
        ),
      ),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(candidateApplications)
      .innerJoin(
        candidates,
        and(
          eq(candidates.id, candidateApplications.candidateId),
          eq(candidates.organisationId, organisationId),
          isNull(candidates.archivedAt),
        ),
      )
      .where(
        and(
          eq(candidateApplications.organisationId, organisationId),
          isNull(candidateApplications.archivedAt),
          notInArray(candidateApplications.status, ["Rejected", "Withdrawn", "Hired"]),
        ),
      ),
    db
      .select({
        active: sql<number>`(count(*) filter (where ${jobOffers.status} in ('Draft', 'Pending Approval', 'Approved', 'Ready to Send', 'Sent')))::int`,
        awaiting: sql<number>`(count(*) filter (where ${jobOffers.status} = 'Sent'))::int`,
      })
      .from(jobOffers)
      .where(and(eq(jobOffers.organisationId, organisationId), isNull(jobOffers.archivedAt))),
    db
      .select({
        status: interviews.status,
        startTime: sql<string | null>`${interviews.confirmedSlot}->>'startTime'`,
        templateId: interviews.templateId,
        scorecardsComplete: sql<boolean>`
          exists (
            select 1 from interview_panelists p
            where p.interview_id = ${interviews.id} and p.organisation_id = ${interviews.organisationId}
          ) and not exists (
            select 1 from interview_panelists p
            where p.interview_id = ${interviews.id} and p.organisation_id = ${interviews.organisationId}
              and not exists (
                select 1 from interview_scorecards s
                where s.interview_id = p.interview_id and s.organisation_id = p.organisation_id
                  and s.panel_user_id = p.user_id and s.archived_at is null and s.status = 'Submitted'
              )
          )`,
      })
      .from(interviews)
      .where(
        and(
          eq(interviews.organisationId, organisationId),
          isNull(interviews.archivedAt),
          inArray(interviews.status, ["Scheduled", "Completed"]),
        ),
      ),
  ]);
  return {
    openVacancies: open?.count ?? 0,
    activeApplications: applications?.count ?? 0,
    activeOffers: offers?.active ?? 0,
    offersAwaitingResponse: offers?.awaiting ?? 0,
    ...countDashboardInterviews(scheduled, now),
  };
}
