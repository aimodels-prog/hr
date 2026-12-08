import { createFileRoute, Link } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { PageHeader } from "@/components/ui/page-header";
import { Card, CardContent } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { HistoricalLeaveCalendar } from "@/components/timesheets/historical-leave-calendar";
import { TimesheetService } from "@/lib/data/timesheet-service";
import { LeaveService } from "@/lib/data/leave-service";
import { SettingsService } from "@/lib/data/settings-service";
import { organisationDate } from "@/lib/data/approved-leave";
import {
  countTimesheetRemoteWorkDays,
  meetsTimesheetWorkTarget,
} from "@/lib/data/timesheet-day-display";
import { isConfiguredTimesheetPeriod, timesheetPeriodLabel } from "@/lib/data/timesheet-periods";
import { RequirePermission, useCurrentUser } from "@/lib/auth";
import { useTimesheetReviewRefresh } from "@/components/timesheets/use-timesheet-review-refresh";
import {
  OWN_TIMESHEET_SUMMARIES,
  TIMESHEET_SUMMARY_PAGE_SIZE,
  useOwnTimesheetSummaries,
} from "@/components/timesheets/use-own-timesheet-summaries";

export const Route = createFileRoute("/staff/me/timesheets/")({
  component: TimesheetListRoute,
});

function TimesheetListRoute() {
  const currentUser = useCurrentUser();
  const tsService = useMemo(() => new TimesheetService(), []);
  const leaveService = useMemo(() => new LeaveService(), []);
  const settingsService = useMemo(() => new SettingsService(), []);
  const queryClient = useQueryClient();
  const [, setRefresh] = useState(0);
  const [pageIndex, setPageIndex] = useState(0);
  useTimesheetReviewRefresh(currentUser.getActorContext(), () => {
    setRefresh((value) => value + 1);
    void queryClient.invalidateQueries({ queryKey: [OWN_TIMESHEET_SUMMARIES, currentUser.id] });
  });

  const settings = tsService.getSettings();
  const actor = currentUser.getActorContext();
  const employeeId = currentUser.employeeId;
  const appSettings = settingsService.getAppSettingsSync();
  const workingDays = appSettings.workingDays;
  const leaveRequests = employeeId
    ? leaveService.getLeaveRequestsForEmployee(employeeId, actor)
    : [];
  const existingTimesheets = employeeId
    ? tsService.getTimesheetsForEmployee(employeeId, actor)
    : [];
  const timesheetByPeriodId = new Map(existingTimesheets.map((ts) => [ts.periodId, ts]));
  const periods = tsService
    .getPeriods()
    .filter(
      (period) =>
        timesheetByPeriodId.has(period.id) ||
        isConfiguredTimesheetPeriod(
          period,
          settings.periodFrequency,
          settings.weeklyPeriodStartDay,
        ),
    );
  const pageCount = Math.max(1, Math.ceil(periods.length / TIMESHEET_SUMMARY_PAGE_SIZE));
  const page = Math.min(pageCount - 1, pageIndex);
  const visiblePeriods = periods.slice(
    page * TIMESHEET_SUMMARY_PAGE_SIZE,
    (page + 1) * TIMESHEET_SUMMARY_PAGE_SIZE,
  );
  const summaryQuery = useOwnTimesheetSummaries(visiblePeriods.map((period) => period.id));
  if (!employeeId) return <div>Employee profile required.</div>;
  const summaries = new Map(summaryQuery.data?.map((row) => [row.periodId, row]));
  const periodRows = visiblePeriods.map((period) => {
    // The list remains read-only: opening the calendar creates an unopened period.
    const existing = timesheetByPeriodId.get(period.id);
    const live = summaries.get(period.id);
    const status = live?.status ?? existing?.status ?? "Not Started";
    const summary =
      live?.summary ??
      (existing &&
      existing.status === status &&
      ["Approved", "Payroll Locked", "Corrected"].includes(existing.status)
        ? tsService.getPeriodSummary(employeeId, period, existing)
        : undefined);
    const isUnder = Boolean(
      summary &&
      summary.workedHours < summary.requiredWorkHours &&
      ["Draft", "Not Started", "Returned"].includes(status),
    );
    const workTargetMet = Boolean(
      summary && meetsTimesheetWorkTarget(summary.workedHours, summary.requiredWorkHours),
    );
    const remoteWorkDays = countTimesheetRemoteWorkDays({
      startDate: period.startDate,
      endDate: period.endDate,
      workingDays,
      leaveRequests,
      entries: existing?.entries ?? [],
    });
    return { period, status, summary, isUnder, workTargetMet, remoteWorkDays };
  });
  const formatHours = (hours?: number) => (hours === undefined ? "—" : `${hours} h`);

  return (
    <RequirePermission permission="timesheet:view_self" resourceName="My Timesheets">
      <div className="flex flex-col gap-6 max-w-[1000px] mx-auto pb-10">
        <PageHeader
          title="My Timesheets"
          description="Review actual work and leave. Extra hours are shown, not treated as overtime. Submit once per month."
        />
        {summaryQuery.isError && !summaryQuery.data && (
          <div role="alert" className="flex items-center gap-3 text-sm">
            Couldn’t load the latest hours.
            <Button variant="outline" size="sm" onClick={() => void summaryQuery.refetch()}>
              Retry
            </Button>
          </div>
        )}

        <section aria-label="Monthly timesheets" className="grid gap-3 sm:grid-cols-2 lg:hidden">
          {periodRows.map(({ period, status, summary, isUnder, workTargetMet, remoteWorkDays }) => (
            <Card key={period.id}>
              <CardContent className="space-y-4 p-4">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <h2 className="font-semibold">{timesheetPeriodLabel(period)}</h2>
                    {period.status === "Closed" && (
                      <Badge variant="outline" className="mt-1">
                        Closed
                      </Badge>
                    )}
                  </div>
                  <Badge
                    variant={
                      status === "Approved" || status === "Payroll Locked"
                        ? "default"
                        : status === "Returned"
                          ? "destructive"
                          : "secondary"
                    }
                  >
                    {status}
                  </Badge>
                </div>
                <dl className="grid grid-cols-2 gap-3 rounded-lg bg-muted/30 p-3 text-sm">
                  <div>
                    <dt className="text-xs text-muted-foreground">Total worked</dt>
                    <dd
                      className={
                        workTargetMet
                          ? "font-semibold text-emerald-700 dark:text-emerald-300"
                          : isUnder
                            ? "font-semibold text-destructive"
                            : "font-semibold"
                      }
                    >
                      {formatHours(summary?.workedHours)}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted-foreground">Required work</dt>
                    <dd className="font-semibold">{formatHours(summary?.requiredWorkHours)}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted-foreground">Paid leave</dt>
                    <dd className="font-semibold">{formatHours(summary?.paidLeaveHours)}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted-foreground">Credited total</dt>
                    <dd className="font-semibold">{formatHours(summary?.creditedHours)}</dd>
                  </div>
                </dl>
                {(remoteWorkDays > 0 || (summary?.unpaidLeaveHours ?? 0) > 0) && (
                  <p className="text-xs text-muted-foreground">
                    {remoteWorkDays > 0 &&
                      `${remoteWorkDays} remote work ${remoteWorkDays === 1 ? "day" : "days"}`}
                    {remoteWorkDays > 0 && summary && summary.unpaidLeaveHours > 0 && " · "}
                    {summary &&
                      summary.unpaidLeaveHours > 0 &&
                      `${summary.unpaidLeaveHours} h unpaid leave (0 credit)`}
                  </p>
                )}
                <Button
                  asChild
                  size="sm"
                  className="w-full"
                  variant={
                    ["Draft", "Returned", "Not Started"].includes(status) ? "default" : "outline"
                  }
                >
                  <Link to="/staff/me/timesheets/$periodId" params={{ periodId: period.id }}>
                    {["Draft", "Returned", "Not Started"].includes(status)
                      ? "Open calendar"
                      : "View calendar"}
                  </Link>
                </Button>
              </CardContent>
            </Card>
          ))}
          {periodRows.length === 0 && (
            <Card>
              <CardContent className="p-5 text-sm text-muted-foreground">
                No timesheet periods have been generated by HR yet.
              </CardContent>
            </Card>
          )}
        </section>

        <Card className="hidden lg:block">
          <CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Period</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Total worked</TableHead>
                  <TableHead>Paid leave</TableHead>
                  <TableHead>Credited total</TableHead>
                  <TableHead>Required work</TableHead>
                  <TableHead className="text-right">Action</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {periodRows.map(
                  ({ period, status, summary, isUnder, workTargetMet, remoteWorkDays }) => {
                    return (
                      <TableRow key={period.id}>
                        <TableCell className="font-medium">
                          {timesheetPeriodLabel(period)}
                          {period.status === "Closed" && (
                            <Badge variant="outline" className="ml-2">
                              Closed
                            </Badge>
                          )}
                        </TableCell>
                        <TableCell>
                          <Badge
                            variant={
                              status === "Approved" || status === "Payroll Locked"
                                ? "default"
                                : status === "Returned"
                                  ? "destructive"
                                  : "secondary"
                            }
                          >
                            {status}
                          </Badge>
                        </TableCell>
                        <TableCell>
                          <span
                            className={
                              workTargetMet
                                ? "font-semibold text-emerald-700 dark:text-emerald-300"
                                : isUnder
                                  ? "text-destructive font-medium"
                                  : ""
                            }
                          >
                            {formatHours(summary?.workedHours)}
                          </span>
                          {remoteWorkDays > 0 && (
                            <span className="block text-xs text-muted-foreground">
                              {remoteWorkDays} remote work {remoteWorkDays === 1 ? "day" : "days"}
                            </span>
                          )}
                        </TableCell>
                        <TableCell>
                          {formatHours(summary?.paidLeaveHours)}
                          {summary && summary.unpaidLeaveHours > 0 && (
                            <span className="block text-xs text-muted-foreground">
                              {summary.unpaidLeaveHours} h unpaid (0 credit)
                            </span>
                          )}
                        </TableCell>
                        <TableCell className="font-medium">
                          {formatHours(summary?.creditedHours)}
                        </TableCell>
                        <TableCell className="text-muted-foreground">
                          {formatHours(summary?.requiredWorkHours)}
                        </TableCell>
                        <TableCell className="text-right">
                          <Link
                            to="/staff/me/timesheets/$periodId"
                            params={{ periodId: period.id }}
                          >
                            <Button
                              variant={
                                status === "Draft" ||
                                status === "Returned" ||
                                status === "Not Started"
                                  ? "default"
                                  : "outline"
                              }
                              size="sm"
                            >
                              {status === "Not Started"
                                ? "Open Calendar"
                                : status === "Draft" || status === "Returned"
                                  ? "Open Calendar"
                                  : "View Calendar"}
                            </Button>
                          </Link>
                        </TableCell>
                      </TableRow>
                    );
                  },
                )}
                {periodRows.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={7} className="text-center py-8 text-muted-foreground">
                      No timesheet periods have been generated by HR yet.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
        {pageCount > 1 && (
          <nav aria-label="Timesheet periods" className="flex items-center justify-end gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={page === 0}
              onClick={() => setPageIndex(page - 1)}
            >
              Newer periods
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={page + 1 >= pageCount}
              onClick={() => setPageIndex(page + 1)}
            >
              Older periods
            </Button>
          </nav>
        )}
        <HistoricalLeaveCalendar
          leaveRequests={leaveRequests}
          periods={periods}
          workingDays={workingDays}
          asOfDate={organisationDate(new Date(), appSettings.timezone)}
        />
      </div>
    </RequirePermission>
  );
}
