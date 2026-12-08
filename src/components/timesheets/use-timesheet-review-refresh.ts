import { useEffect, useRef } from "react";
import type { ActorContext } from "@/lib/data/types";
import { AttendanceService } from "@/lib/data/attendance-service";
import { LeaveService } from "@/lib/data/leave-service";
import { TimesheetService } from "@/lib/data/timesheet-service";

/** Reviews can happen in another session. Refresh only while the workspace is visible. */
export function useTimesheetReviewRefresh(context: ActorContext, onRefresh: () => void) {
  const latest = useRef({ context, onRefresh });
  const { userId, employeeId, activeRole } = context.actor;
  useEffect(() => {
    latest.current = { context, onRefresh };
  }, [context, onRefresh]);
  useEffect(() => {
    if (!employeeId) return;
    let active = true;
    let inFlight = false;
    const refresh = async () => {
      if (!active || inFlight || document.hidden) return;
      inFlight = true;
      const { context: actor } = latest.current;
      try {
        await Promise.all([
          new TimesheetService().hydrateCompatibilityCache(actor, () => active),
          new AttendanceService().hydrateFromDatabase(actor, () => active),
          new LeaveService().hydrateCompatibilityCache(actor, () => active),
        ]);
        if (active) latest.current.onRefresh();
      } catch {
        // Keep the current view if a background refresh fails. Retry on focus or the next tick.
      } finally {
        inFlight = false;
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 60_000);
    const onVisible = () => void refresh();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [userId, employeeId, activeRole]);
}
