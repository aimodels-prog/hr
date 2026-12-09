export interface HrRecruitmentSummary {
  openVacancies: number;
  activeApplications: number;
  upcomingInterviews: number;
  interviewsAwaitingScorecards: number;
  activeOffers: number;
  offersAwaitingResponse: number;
}

export function countDashboardInterviews(
  interviews: readonly {
    status: string;
    startTime: string | null;
    templateId: string | null;
    scorecardsComplete: boolean;
  }[],
  now: Date,
): Pick<HrRecruitmentSummary, "upcomingInterviews" | "interviewsAwaitingScorecards"> {
  let upcomingInterviews = 0;
  let interviewsAwaitingScorecards = 0;
  const nowMs = now.getTime();
  for (const interview of interviews) {
    const startMs = interview.startTime ? Date.parse(interview.startTime) : NaN;
    const scheduled = interview.status === "Scheduled";
    if (scheduled && startMs >= nowMs) upcomingInterviews++;
    if (
      interview.templateId &&
      (interview.status === "Completed" || (scheduled && startMs <= nowMs)) &&
      !interview.scorecardsComplete
    ) {
      interviewsAwaitingScorecards++;
    }
  }
  return { upcomingInterviews, interviewsAwaitingScorecards };
}
