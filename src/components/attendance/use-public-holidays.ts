import { useQuery } from "@tanstack/react-query";
import { useCurrentUser } from "@/lib/auth";
import { getPublicHolidayCalendarFn } from "@/lib/server-functions/public-holiday-calendar.server";

export function usePublicHolidays() {
  const { id, workspaceEmail } = useCurrentUser();
  return useQuery({
    queryKey: ["public-holiday-calendar", id, workspaceEmail],
    queryFn: () =>
      getPublicHolidayCalendarFn({
        data: { actorId: id, ...(workspaceEmail ? { actorEmail: workspaceEmail } : {}) },
      }),
    enabled: typeof window !== "undefined" && Boolean(id),
    refetchOnMount: "always",
    refetchInterval: 60_000,
    staleTime: 15_000,
  });
}
