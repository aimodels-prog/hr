import { useQuery } from "@tanstack/react-query";
import { useCurrentUser } from "@/lib/auth";
import { getOwnTimesheetPeriodSummariesFn } from "@/lib/server-functions/timesheet.server";

export const OWN_TIMESHEET_SUMMARIES = "own-timesheet-period-summaries";
export const TIMESHEET_SUMMARY_PAGE_SIZE = 6;

export function useOwnTimesheetSummaries(periodIds: readonly string[]) {
  const user = useCurrentUser();
  const ids = Array.from(new Set(periodIds)).sort();
  return useQuery({
    queryKey: [OWN_TIMESHEET_SUMMARIES, user.id, user.employeeId, user.activeRole, ids],
    queryFn: () =>
      getOwnTimesheetPeriodSummariesFn({
        data: {
          actor: { actorId: user.id, actorEmail: user.workspaceEmail, activeRole: user.activeRole },
          periodIds: ids,
        },
      }),
    enabled: typeof window !== "undefined" && Boolean(user.employeeId && ids.length),
    staleTime: 20_000,
    refetchInterval: 60_000,
  });
}
