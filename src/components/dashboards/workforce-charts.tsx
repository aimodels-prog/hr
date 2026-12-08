import { useEffect, useState, type ReactNode } from "react";
import { DashboardInfo, PulseStrip } from "./dashboard-kit";
import { useQuery } from "@tanstack/react-query";
import { Link, useLocation, useNavigate } from "@tanstack/react-router";
import {
  Pie,
  PieChart,
  Cell,
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  Label,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { DoorOpen, RefreshCw } from "lucide-react";
import { useCurrentUser } from "@/lib/auth";
import { getWorkforceAnalyticsFn } from "@/lib/server-functions/workforce-analytics.server";
import { ChartContainer } from "@/components/ui/chart";
import { Button } from "@/components/ui/button";
import { WorkforceKpiDetails, type WorkforceKpi } from "./workforce-kpi-details";
import { approvalDestination } from "@/lib/data/approval-destinations";
import type { LeaveChartRow } from "@/lib/data/dashboard-priorities";
import {
  attendancePerformanceRows,
  attendancePerformanceSummary,
  type AttendanceView,
} from "@/lib/data/workforce-analytics";
import type { DashboardChartsProps } from "./dashboard-charts";

const colors = {
  recorded: "#0d9488",
  credit: "#0d9488",
  target: "#2563eb",
  review: "#d97706",
  missing: "#94a3b8",
  leaveDays: "#6366f1",
  count: "#2563eb",
};
const chartConfig = Object.fromEntries(
  Object.entries(colors).map(([key, color]) => [key, { color }]),
);
const shortDate = (date: string) => `${date.slice(8, 10)}/${date.slice(5, 7)}`;
const donutColors = [
  "#0d9488",
  "#2563eb",
  "#6366f1",
  "#d97706",
  "#64748b",
  "#0891b2",
  "#a855f7",
  "#be185d",
  "#78716c",
];
const hours = (value: number) => value.toLocaleString(undefined, { maximumFractionDigits: 1 });
const attendanceDetailAnchors = [
  "attendance-performance",
  "attendance-hours-breakdown",
  "attendance-review-days",
] as const;
type AttendanceDetailAnchor = (typeof attendanceDetailAnchors)[number];
const reviewDateLabel = new Intl.DateTimeFormat("en", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

function Panel({
  id,
  title,
  description,
  link,
  children,
}: {
  id?: string;
  title: string;
  description: string;
  link?: string;
  children: ReactNode;
}) {
  return (
    <section
      id={id}
      tabIndex={id ? -1 : undefined}
      className="min-w-0 scroll-mt-24 rounded-xl border border-border/70 bg-card p-5 sm:p-6"
      style={{
        order:
          title === "Attendance trend" ||
          title === "Recorded attendance vs expected" ||
          title === "Recorded attendance"
            ? 0
            : title === "Approvals waiting"
              ? 1
              : title.toLowerCase().includes("leave")
                ? 2
                : title === "Workforce distribution"
                  ? 3
                  : title === "Recruitment pipeline"
                    ? 4
                    : 5,
      }}
      aria-label={title}
    >
      <div className="mb-4 flex items-start justify-between gap-3">
        <div>
          <h3 className="font-semibold">{title}</h3>
        </div>
        <div className="flex items-center gap-2">
          <DashboardInfo label={`About ${title}`}>{description}</DashboardInfo>
          {link && (
            <Link to={link} className="shrink-0 text-xs font-medium text-primary hover:underline">
              View details
            </Link>
          )}
        </div>
      </div>
      {children}
    </section>
  );
}

function CountChart({
  data,
  label,
  donut = false,
  centerLabel = "Employees",
  rowHref,
}: {
  data: { name: string; count: number }[];
  label: string;
  donut?: boolean;
  centerLabel?: string;
  rowHref?: (name: string) => string;
}) {
  if (!data.length)
    return (
      <p className="flex h-52 items-center justify-center text-sm text-muted-foreground">
        No records to display.
      </p>
    );
  return (
    <>
      {donut && data.some((row) => row.count > 0) ? (
        <>
          <ChartContainer
            config={chartConfig}
            className="h-56 w-full aspect-auto"
            role="img"
            aria-label={label}
          >
            <PieChart>
              <Tooltip />
              <Pie
                data={data}
                dataKey="count"
                nameKey="name"
                innerRadius={55}
                outerRadius={85}
                isAnimationActive={false}
              >
                <Label
                  position="center"
                  content={({ viewBox }) => {
                    if (!viewBox || !("cx" in viewBox) || !("cy" in viewBox)) return null;
                    return (
                      <text x={viewBox.cx} y={viewBox.cy} textAnchor="middle">
                        <tspan
                          x={viewBox.cx}
                          dy="-2"
                          className="fill-foreground text-2xl font-semibold"
                        >
                          {hours(data.reduce((sum, row) => sum + row.count, 0))}
                        </tspan>
                        <tspan x={viewBox.cx} dy="22" className="fill-muted-foreground text-xs">
                          {centerLabel}
                        </tspan>
                      </text>
                    );
                  }}
                />
                {data.map((row, index) => (
                  <Cell key={row.name} fill={donutColors[index % donutColors.length]} />
                ))}
              </Pie>
            </PieChart>
          </ChartContainer>
          <ul
            className="flex flex-wrap justify-center gap-x-4 gap-y-2 text-xs"
            aria-label={`${label} legend`}
          >
            {data.map((row, index) => (
              <li key={row.name} className="flex items-center gap-2">
                <span
                  aria-hidden="true"
                  className="h-3 w-3 rounded-full"
                  style={{
                    backgroundColor: donutColors[index % donutColors.length],
                  }}
                />
                {row.name}: {row.count}
              </li>
            ))}
          </ul>
        </>
      ) : (
        <ChartContainer
          config={chartConfig}
          className="w-full aspect-auto"
          style={{ height: Math.max(256, data.length * 32) }}
          role="img"
          aria-label={label}
        >
          <BarChart
            data={data}
            layout="vertical"
            margin={{ left: 0, right: 20 }}
            accessibilityLayer
          >
            <CartesianGrid horizontal={false} />
            <XAxis type="number" allowDecimals={false} />
            <YAxis
              dataKey="name"
              type="category"
              width={150}
              tick={{ fontSize: 11 }}
              tickFormatter={(name: string) => (name.length > 25 ? `${name.slice(0, 24)}…` : name)}
              tickLine={false}
              axisLine={false}
            />
            <Tooltip />
            <Bar
              dataKey="count"
              name="Count"
              fill={colors.count}
              radius={[0, 4, 4, 0]}
              isAnimationActive={false}
            />
          </BarChart>
        </ChartContainer>
      )}
      <details className="mt-3 text-xs">
        <summary className="cursor-pointer text-muted-foreground">View chart data</summary>
        <table className="mt-2 w-full text-left">
          <caption className="sr-only">{label}</caption>
          <thead>
            <tr>
              <th scope="col">Category</th>
              <th scope="col">Count</th>
            </tr>
          </thead>
          <tbody>
            {data.map((item) => (
              <tr key={item.name}>
                <th scope="row" className="py-1 font-normal">
                  {rowHref ? (
                    <Link
                      to={rowHref(item.name)}
                      className="inline-flex min-h-8 items-center text-primary underline-offset-2 hover:underline"
                    >
                      {item.name}
                    </Link>
                  ) : (
                    item.name
                  )}
                </th>
                <td>{item.count}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </>
  );
}

function LeaveChart({ rows, donut = false }: { rows: LeaveChartRow[]; donut?: boolean }) {
  if (!rows.length)
    return (
      <p className="py-10 text-sm text-muted-foreground">
        No annual leave balance has been recorded for this leave year. HR can confirm the
        entitlement.
      </p>
    );
  return (
    <>
      {donut && rows.every((row) => row.remaining >= 0 && row.used >= 0 && row.booked >= 0) ? (
        <CountChart
          donut
          centerLabel="Days"
          label="Annual leave used booked and remaining"
          data={[
            { name: "Remaining", count: rows.reduce((sum, row) => sum + row.remaining, 0) },
            { name: "Used", count: rows.reduce((sum, row) => sum + row.used, 0) },
            { name: "Booked", count: rows.reduce((sum, row) => sum + row.booked, 0) },
          ]}
        />
      ) : (
        <ChartContainer
          config={chartConfig}
          className="h-64 w-full aspect-auto"
          role="img"
          aria-label="Annual leave used booked remaining and carryover"
        >
          <BarChart data={rows} margin={{ left: -18, right: 8 }} accessibilityLayer>
            <CartesianGrid vertical={false} />
            <XAxis dataKey="name" />
            <YAxis />
            <Tooltip />
            <Legend />
            <Bar
              stackId="leave"
              dataKey="used"
              name="Used days"
              fill="#2563eb"
              isAnimationActive={false}
            />
            <Bar
              stackId="leave"
              dataKey="booked"
              name="Booked days"
              fill="#6366f1"
              isAnimationActive={false}
            />
            <Bar
              stackId="leave"
              dataKey="remaining"
              name="Remaining days"
              fill="#0d9488"
              isAnimationActive={false}
            />
          </BarChart>
        </ChartContainer>
      )}
      <p className="mt-3 text-sm text-muted-foreground">
        Carryover estimate: {hours(rows.reduce((sum, row) => sum + row.carry, 0))} days
      </p>
      <details className="mt-3 overflow-x-auto">
        <summary className="cursor-pointer text-xs text-muted-foreground">
          View leave figures
        </summary>
        <table className="w-full text-left text-xs">
          <caption className="sr-only">Annual leave figures in days</caption>
          <thead>
            <tr>
              {["Leave", "Used", "Booked", "Remaining", "Carryover estimate"].map((name) => (
                <th key={name} scope="col" className="p-1">
                  {name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.name}>
                <th scope="row" className="p-1 font-normal">
                  {row.name}
                </th>
                {[row.used, row.booked, row.remaining, row.carry].map((value, index) => (
                  <td key={index} className="p-1">
                    {hours(value)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </>
  );
}

export default function WorkforceCharts({
  scope,
  employeeId,
  profileId,
  toolbar,
}: DashboardChartsProps) {
  const user = useCurrentUser();
  const [distribution, setDistribution] = useState<"department" | "office">("department");
  const [dashboardDetail, setDashboardDetail] = useState<WorkforceKpi | null>(null);
  const location = useLocation();
  const navigate = useNavigate();
  const requestedDays = Number((location.search as { days?: number }).days);
  const days: 7 | 30 | 90 =
    requestedDays === 7 ? 7 : requestedDays === 90 && (scope === "self" || employeeId) ? 90 : 30;
  const setDays = (value: 7 | 30 | 90) => {
    void navigate({ to: ".", search: (previous) => ({ ...previous, days: value }), replace: true });
  };
  const query = useQuery({
    queryKey: [
      "workforce-analytics",
      user.id,
      user.workspaceEmail,
      user.activeRole,
      scope,
      days,
      employeeId,
    ],
    queryFn: () =>
      getWorkforceAnalyticsFn({
        data: {
          actorId: user.id,
          ...(user.workspaceEmail ? { actorEmail: user.workspaceEmail } : {}),
          activeRole: user.activeRole,
          scope,
          days,
          employeeId,
        },
      }),
    enabled: typeof window !== "undefined",
    staleTime: 60_000,
    refetchInterval: 60_000,
    retry: 2,
    retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 5000),
  });
  const data = query.data;
  const attendanceView: AttendanceView = days === 7 ? "daily" : days === 90 ? "monthly" : "weekly";
  const performance = data ? attendancePerformanceSummary(data.days, data.today.date) : null;
  const performanceRows = data
    ? attendancePerformanceRows(data.days, attendanceView, data.today.date)
    : [];
  const reviewDays = data?.days.filter((day) => day.review > 0 || day.missing > 0) ?? [];
  const attendanceDetailOpen = (attendanceDetailAnchors as readonly string[]).includes(
    location.hash,
  );
  const attendanceDetail = (hash: AttendanceDetailAnchor) =>
    profileId
      ? { to: "." as const, search: true as const, hash }
      : { to: "/staff/me/attendance" as const, search: { days }, hash };
  const dashboardDataReady = Boolean(data);
  useEffect(() => {
    if (!dashboardDataReady || !attendanceDetailOpen) return;
    // The chart is lazy-loaded; the router may have tried its hash before the section existed.
    const target = document.getElementById(location.hash);
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: "start" });
  }, [attendanceDetailOpen, dashboardDataReady, location.hash, days]);
  const label =
    scope === "self" ? "My working hours" : employeeId ? "Employee insights" : "HR insights";
  const detail = (section: string, fallback: string) =>
    profileId
      ? `/staff/employees/${encodeURIComponent(profileId)}?days=${days}&from=${data?.startDate ?? ""}&until=${data?.endDate ?? ""}#${section}`
      : fallback;
  const departmentData =
    data?.departments.length && data.departments.length > 8
      ? [
          ...data.departments.slice(0, 8),
          {
            name: "Other departments",
            count: data.departments.slice(8).reduce((sum, row) => sum + row.count, 0),
          },
        ]
      : (data?.departments ?? []);
  return (
    <section className="min-w-0 space-y-4" aria-label={label}>
      <div className="flex flex-wrap items-center justify-end gap-3">
        {toolbar && <div className="min-w-0 basis-full sm:basis-auto sm:flex-1">{toolbar}</div>}
        {scope === "hr" && !employeeId && data && (
          <Button asChild variant="outline" className="mr-auto">
            <Link to="/staff/attendance" search={{ date: data.today.date, status: "All" }}>
              <DoorOpen className="mr-2 size-4" /> Today's attendance
            </Link>
          </Button>
        )}
        <div className="flex items-center gap-2">
          <h2 className="sr-only">{label}</h2>
          <DashboardInfo label="Reporting period and timezone">
            {data
              ? `${data.startDate} to ${data.endDate} · ${data.timezone}`
              : "Completed days only; today is excluded"}
          </DashboardInfo>
        </div>
        <div className="flex items-center gap-2">
          <label className="sr-only" htmlFor={`chart-period-${scope}`}>
            Chart period
          </label>
          <select
            id={`chart-period-${scope}`}
            value={days}
            onChange={(event) => setDays(Number(event.target.value) as 7 | 30 | 90)}
            className="h-9 rounded-md border bg-background px-2 text-sm"
          >
            <option value={7}>
              {scope === "self" || employeeId ? "Daily · 7 days" : "Last 7 days"}
            </option>
            <option value={30}>
              {scope === "self" || employeeId ? "Weekly · 30 days" : "Last 30 days"}
            </option>
            {(scope === "self" || employeeId) && <option value={90}>Monthly · 90 days</option>}
          </select>
          <Button
            variant="outline"
            size="icon"
            aria-label={`Refresh ${label}`}
            disabled={query.isFetching}
            onClick={() => query.refetch()}
          >
            <RefreshCw className={`h-4 w-4 ${query.isFetching ? "animate-spin" : ""}`} />
          </Button>
        </div>
      </div>
      {query.isPending && (
        <p role="status" className="rounded-xl border p-6 text-sm text-muted-foreground">
          Loading attendance charts…
        </p>
      )}
      {query.isError && !data && (
        <div role="alert" className="space-y-3 rounded-xl border p-4 text-sm">
          <p>Charts are temporarily unavailable. Your attendance records have not been changed.</p>
          <p className="text-muted-foreground">
            Try again. If this page was open during an update, reload it to use the latest version.
            If your session has expired, you will be asked to sign in again.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" disabled={query.isFetching} onClick={() => query.refetch()}>
              {query.isFetching ? "Retrying…" : "Try again"}
            </Button>
            <Button variant="outline" onClick={() => window.location.reload()}>
              Reload page
            </Button>
          </div>
        </div>
      )}
      {query.isError && data && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4 text-sm"
        >
          <p>
            The latest refresh did not complete. Showing the last loaded figures
            {query.dataUpdatedAt
              ? ` (${new Date(query.dataUpdatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })})`
              : ""}
            .
          </p>
          <Button variant="outline" disabled={query.isFetching} onClick={() => query.refetch()}>
            {query.isFetching ? "Retrying…" : "Retry refresh"}
          </Button>
        </div>
      )}
      {data && (
        <>
          <PulseStrip
            compact
            metrics={
              scope === "hr" && !employeeId
                ? [
                    {
                      label: "Current employees",
                      value: String(data.workforceHeadcount ?? data.today.headcount),
                      note: "Current workforce",
                      onClick: () => setDashboardDetail("current"),
                    },
                    {
                      label: "Attendance recorded today",
                      value: String(data.today.recorded),
                      onClick: () => setDashboardDetail("recorded"),
                      note: `${data.today.date} · Clock-in or approved duty`,
                    },
                    {
                      label: "On leave today",
                      value: String(data.today.onLeave),
                      note: "Approved full or partial leave",
                      onClick: () => setDashboardDetail("leave"),
                    },
                    {
                      label: "Pending across company",
                      onClick: () => setDashboardDetail("approvals"),
                      value: String(
                        data.priorities.approvals.reduce((sum, item) => sum + item.count, 0),
                      ),
                      note: "All reviewers and teams, not only HR",
                    },
                  ]
                : [
                    {
                      label: "Attendance completion",
                      link: attendanceDetail("attendance-performance"),
                      value: performance?.percentage === null ? "—" : `${performance?.percentage}%`,
                      note: "Completed days; paid leave and remote work count",
                    },
                    {
                      label: "Credited / expected",
                      link: attendanceDetail("attendance-hours-breakdown"),
                      value: performance?.target
                        ? `${hours(performance.credit)} / ${hours(performance.target)} h`
                        : "—",
                      note: "Today is in progress and excluded",
                    },
                    {
                      label: "Annual leave remaining",
                      link: profileId
                        ? { to: ".", search: true, hash: "section=leave" }
                        : { to: "/staff/me/leave-balances" },
                      value: `${hours(data.priorities.annualLeave.reduce((sum, row) => sum + row.remaining, 0))} days`,
                      note: "Recorded leave-year balance",
                    },
                    {
                      label: "Days needing review",
                      link: attendanceDetail("attendance-review-days"),
                      value: String(data.totals.review + data.totals.missing),
                      note: "Missing or incomplete records",
                    },
                  ]
            }
          />
          {scope === "hr" && !employeeId && dashboardDetail && (
            <WorkforceKpiDetails
              key={dashboardDetail}
              kind={dashboardDetail}
              data={data}
              onClose={() => setDashboardDetail(null)}
            />
          )}
          {data.totals.review + data.totals.missing > 0 && (
            <div className="flex items-center gap-1 text-xs text-muted-foreground">
              <span>Attendance needs review</span>
              <DashboardInfo label="About incomplete attendance">
                Missing punches or pending records make this comparison incomplete. Differences are
                not confirmed absence or salary deductions.
              </DashboardInfo>
            </div>
          )}
          {(scope === "self" || employeeId) && location.hash === "attendance-review-days" && (
            <section
              id="attendance-review-days"
              tabIndex={-1}
              aria-labelledby="attendance-review-title"
              className="scroll-mt-24 rounded-xl border border-border/70 bg-card p-5 sm:p-6"
            >
              <h3 id="attendance-review-title" className="font-semibold">
                Days needing review
              </h3>
              {reviewDays.length === 0 ? (
                <p className="mt-2 text-sm text-muted-foreground">
                  No days need review in this period.
                </p>
              ) : (
                <ul className="mt-2 divide-y">
                  {reviewDays.map((day) => {
                    const label = reviewDateLabel.format(new Date(`${day.date}T12:00:00Z`));
                    const status = day.review > 0 ? "Needs review" : "No attendance recorded";
                    const content = (
                      <>
                        <span className="font-medium">{label}</span>
                        <span className="text-muted-foreground">{status}</span>
                      </>
                    );
                    const className =
                      "flex flex-wrap items-center justify-between gap-x-3 rounded-md px-2 py-3 text-sm text-primary hover:bg-muted hover:underline focus-visible:outline focus-visible:outline-primary";
                    return (
                      <li key={day.date}>
                        {profileId ? (
                          <Link
                            to="/staff/employees/$employeeId"
                            params={{ employeeId: profileId }}
                            search={{ days, from: day.date, until: day.date }}
                            hash="section=attendance"
                            className={className}
                          >
                            {content}
                          </Link>
                        ) : (
                          <Link
                            to="/staff/me/attendance"
                            search={{ days, day: day.date }}
                            hash="attendance-record"
                            className={className}
                          >
                            {content}
                          </Link>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          )}
          <div className="grid min-w-0 gap-5 xl:grid-cols-2" data-testid="primary-dashboard-charts">
            {(scope === "self" || employeeId) && (
              <Panel
                id="attendance-performance"
                title={scope === "self" ? "My attendance vs expected" : "Attendance vs expected"}
                description="Attendance includes the scheduled break. Paid leave, approved remote work and duty count. Today is in progress."
                link={detail(
                  "attendance",
                  scope === "hr" ? "/staff/attendance" : "/staff/me/attendance",
                )}
              >
                <div className="mb-4 flex flex-wrap items-end justify-between gap-2 rounded-xl bg-primary/[0.045] px-4 py-3">
                  <div>
                    <p className="text-xs font-medium text-muted-foreground">
                      Attendance completion
                    </p>
                    <p
                      className={`text-3xl font-semibold tabular-nums ${performance?.percentage !== null && performance && performance.percentage < 90 ? "text-amber-700" : "text-primary"}`}
                    >
                      {performance?.percentage === null ? "—" : `${performance?.percentage}%`}
                    </p>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {performance?.target
                      ? `${hours(performance.credit)} of ${hours(performance.target)} expected hours`
                      : "No scheduled hours in this period"}
                  </p>
                </div>
                <ChartContainer
                  config={chartConfig}
                  className="h-64 w-full aspect-auto"
                  role="img"
                  aria-label={`${attendanceView} attendance credit compared with expected hours`}
                >
                  <BarChart
                    data={performanceRows}
                    margin={{ left: -18, right: 8 }}
                    accessibilityLayer
                  >
                    <CartesianGrid vertical={false} />
                    <XAxis dataKey="label" interval="preserveStartEnd" minTickGap={20} />
                    <YAxis />
                    <Tooltip />
                    <Legend />
                    <Bar
                      name="Credited hours"
                      dataKey="credit"
                      fill={colors.credit}
                      radius={[3, 3, 0, 0]}
                      isAnimationActive={false}
                    />
                    <Bar
                      name="Expected hours"
                      dataKey="target"
                      fill={colors.target}
                      radius={[3, 3, 0, 0]}
                      isAnimationActive={false}
                    />
                  </BarChart>
                </ChartContainer>
                {location.hash === "attendance-hours-breakdown" && (
                  <section
                    id="attendance-hours-breakdown"
                    tabIndex={-1}
                    aria-labelledby="attendance-hours-title"
                    className="mt-4 scroll-mt-24 border-t pt-4"
                  >
                    <h4 id="attendance-hours-title" className="font-semibold">
                      Credited and expected hours
                    </h4>
                    <table className="mt-2 w-full text-sm tabular-nums">
                      <thead className="text-muted-foreground">
                        <tr>
                          <th scope="col" className="py-2 text-left font-medium">
                            Period
                          </th>
                          <th scope="col" className="px-2 py-2 text-right font-medium">
                            Credited
                          </th>
                          <th scope="col" className="py-2 text-right font-medium">
                            Expected
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y">
                        {performanceRows
                          .filter((row) => row.key !== data.today.date)
                          .map((row) => (
                            <tr key={row.key}>
                              <th scope="row" className="py-2 text-left font-medium">
                                {row.label}
                              </th>
                              <td className="px-2 py-2 text-right">{hours(row.credit)} h</td>
                              <td className="py-2 text-right">{hours(row.target)} h</td>
                            </tr>
                          ))}
                      </tbody>
                    </table>
                  </section>
                )}
                {!performance?.target && (
                  <p className="mt-2 text-xs text-muted-foreground">
                    No scheduled attendance hours in this period.
                  </p>
                )}
              </Panel>
            )}
            <Panel
              title={scope === "hr" ? "Leave usage and carryover" : "My annual leave balance"}
              description={`Leave year from ${data.priorities.leaveYearStart}. Remaining already includes approved bookings.`}
              link={detail("leave", scope === "hr" ? "/staff/leave-admin" : "/staff/leave")}
            >
              <LeaveChart
                rows={data.priorities.annualLeave}
                donut={scope === "self" || Boolean(employeeId)}
              />
              <DashboardInfo label="About carryover and eligibility">
                Used means approved days before today; booked means approved days from today onward.
                Carried days are included in remaining leave and used first. HR sets their expiry.
                These figures do not change balances or grant eligibility.
              </DashboardInfo>
            </Panel>
            {scope === "hr" && (
              <>
                <Panel
                  title="Attendance trend"
                  description="Recorded, pending review and missing records by day. Today is still in progress."
                  link={detail("attendance", "/staff/attendance")}
                >
                  <div className="mb-3 flex items-baseline gap-2 text-sm">
                    <span className="text-muted-foreground">Overall attendance</span>
                    <strong className="text-xl tabular-nums text-primary">
                      {performance?.percentage === null ? "—" : `${performance?.percentage}%`}
                    </strong>
                    <span className="text-xs text-muted-foreground">completed days</span>
                  </div>
                  <ChartContainer
                    config={chartConfig}
                    className="h-64 w-full aspect-auto"
                    role="img"
                    aria-label="Daily employee attendance coverage"
                  >
                    <BarChart data={data.days} margin={{ left: -18, right: 8 }} accessibilityLayer>
                      <CartesianGrid vertical={false} />
                      <XAxis
                        dataKey="date"
                        tickFormatter={(date) =>
                          date === data.today.date ? `${shortDate(date)} Today` : shortDate(date)
                        }
                        interval="preserveStartEnd"
                        minTickGap={24}
                      />
                      <YAxis allowDecimals={false} />
                      <Tooltip
                        labelFormatter={(date) =>
                          date === data.today.date ? `${date} · Today (in progress)` : String(date)
                        }
                      />
                      <Legend />
                      <Bar
                        name="Recorded"
                        dataKey="recorded"
                        stackId="attendance"
                        fill={colors.recorded}
                        isAnimationActive={false}
                      />
                      <Bar
                        name="Pending review"
                        dataKey="review"
                        stackId="attendance"
                        fill={colors.review}
                        isAnimationActive={false}
                      />
                      <Bar
                        name="No confirmed record"
                        dataKey="missing"
                        stackId="attendance"
                        fill={colors.missing}
                        isAnimationActive={false}
                      />
                    </BarChart>
                  </ChartContainer>
                  {!data.days.some((day) => day.recorded || day.review || day.missing) && (
                    <p className="mt-2 text-xs text-muted-foreground">
                      No attendance records or required attendance days in this period.
                    </p>
                  )}
                </Panel>
                <Panel
                  title="Approvals waiting"
                  description="Requests waiting for a decision across the app."
                  link={
                    employeeId
                      ? detail("overview", "/staff/requests")
                      : "/staff/requests?view=organisation"
                  }
                >
                  <CountChart
                    data={data.priorities.approvals}
                    label="Outstanding decisions by responsible role"
                    rowHref={approvalDestination}
                  />
                  <nav
                    aria-label="Approval details"
                    className="mt-3 flex flex-wrap gap-3 text-xs text-primary underline"
                  >
                    <Link to={detail("leave", "/staff/leave-admin")}>Leave</Link>
                    <Link to={detail("attendance", "/staff/overtime-approvals")}>Overtime</Link>
                    <Link to={detail("travel", "/staff/travel-hr-approvals")}>Travel</Link>
                    <Link to={detail("training", "/staff/training")}>Training</Link>
                    <Link to={detail("attendance", "/staff/attendance")}>Visits</Link>
                    <Link to={detail("timesheets", "/staff/timesheet-approvals")}>Timesheets</Link>
                    <Link to={detail("documents", "/staff/employees")}>Documents</Link>
                  </nav>
                </Panel>
                <Panel
                  title="Upcoming document expiries"
                  description={
                    employeeId
                      ? "This employee's documents due within 90 days or overdue."
                      : "Employee, dependant and company documents due within 90 days or overdue."
                  }
                  link={detail("documents", "/staff/document-expiry")}
                >
                  <CountChart
                    data={data.priorities.expiries}
                    label="Documents overdue or expiring within 90 days"
                  />
                  {!employeeId && (
                    <Link
                      to="/staff/company-library"
                      className="mt-3 inline-block text-xs text-primary underline"
                    >
                      View company documents
                    </Link>
                  )}
                </Panel>
                {!employeeId && (
                  <Panel
                    title="Recruitment pipeline"
                    description="Applications for open roles, grouped by current stage."
                    link="/staff/vacancies"
                  >
                    <CountChart
                      data={data.recruitment}
                      label="Applications by recruitment status"
                    />
                  </Panel>
                )}
              </>
            )}
            {scope === "hr" && !employeeId && (
              <Panel
                title="Workforce distribution"
                description="Current employees by department or office."
                link="/staff/employees"
              >
                <label className="mb-4 flex items-center justify-between gap-3 text-sm">
                  Group employees by
                  <select
                    aria-label="Workforce grouping"
                    value={distribution}
                    onChange={(event) =>
                      setDistribution(event.target.value as "department" | "office")
                    }
                    className="min-h-11 rounded-lg border bg-background px-3"
                  >
                    <option value="department">Department</option>
                    <option value="office">Office</option>
                  </select>
                </label>
                <CountChart
                  donut
                  data={distribution === "department" ? departmentData : data.offices}
                  label={
                    distribution === "department"
                      ? "Current employees by department"
                      : "Current employees by office"
                  }
                />
              </Panel>
            )}
          </div>
          <details className="group text-xs">
            <summary className="ml-auto w-fit cursor-pointer rounded-lg px-2 py-1.5 font-medium text-muted-foreground hover:bg-muted hover:text-foreground">
              How these figures are calculated
            </summary>
            <div className="mt-3 rounded-xl border bg-card p-4">
              <p className="mb-3 text-muted-foreground">
                Expected attendance uses the current policy ({hours(data.dailyHours)} h/day
                including scheduled breaks where applicable), working week, holidays, service dates
                and approved leave. Open punches, pending corrections and unconfirmed site visits do
                not count as completed hours. These charts are not payroll deductions or overtime
                approval. Today shows live hours, including breaks, and is excluded from
                completed-day totals and absence checks. HR totals count employee-days, not unique
                employees.
              </p>
              <div className="overflow-x-auto">
                <table className="w-full text-left">
                  <caption className="sr-only">Daily hours and attendance figures</caption>
                  <thead>
                    <tr>
                      {[
                        "Date",
                        "Attendance h",
                        "Expected attendance h",
                        "Recorded days",
                        "Pending review",
                        "No record",
                        "Leave days",
                      ].map((title) => (
                        <th scope="col" className="whitespace-nowrap px-2 py-1" key={title}>
                          {title}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {data.days.map((day) => (
                      <tr key={day.date} className="border-t">
                        <th scope="row" className="whitespace-nowrap px-2 py-1 font-normal">
                          {day.date}
                        </th>
                        {[
                          day.worked,
                          day.expected,
                          day.recorded,
                          day.review,
                          day.missing,
                          day.leaveDays,
                        ].map((value, index) => (
                          <td key={index} className="px-2 py-1 tabular-nums">
                            {hours(value)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </details>
        </>
      )}
    </section>
  );
}
