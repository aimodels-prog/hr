import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowRight,
  ChevronDown,
  ClipboardCheck,
  ClipboardList,
  Clock3,
  RotateCw,
  Search,
  X,
} from "lucide-react";
import { useCurrentUser } from "@/lib/auth";
import {
  REQUEST_GROUPS,
  REQUEST_MODULES,
  type RequestGroup,
  type TrackedRequest,
} from "@/lib/data/request-tracking";
import {
  getTrackedRequestsFn,
  getApprovalInboxFn,
  getBulkApprovalOptionsFn,
} from "@/lib/server-functions/request-tracking.server";
import {
  BulkApprovalDialog,
  type BulkReviewItem,
} from "@/components/requests/bulk-approval-dialog";
import { BULK_APPROVAL_SELECTION_LIMIT, type BulkApprovalResult } from "@/lib/data/bulk-approval";
import { Checkbox } from "@/components/ui/checkbox";
import { Button } from "@/components/ui/button";
import { PageSections, SectionNavigation, SectionLink } from "@/components/ui/page-sections";
import { approvalActionUrl } from "@/lib/data/approval-links";
import { cn } from "@/lib/utils";
import { DecisionSnapshot } from "@/components/requests/decision-snapshot";
import { toast } from "sonner";

export const Route = createFileRoute("/staff/requests")({
  component: RequestCentre,
  validateSearch: (
    search: Record<string, unknown>,
  ): { view?: "my" | "approvals" | "organisation" | "reviewed" | undefined } => ({
    view:
      search["view"] === "approvals"
        ? "approvals"
        : search["view"] === "organisation"
          ? "organisation"
          : search["view"] === "my"
            ? "my"
            : search["view"] === "reviewed"
              ? "reviewed"
              : undefined,
  }),
});
const date = (value: string) => new Date(value).toLocaleString();
const shortDate = (value: string) =>
  new Date(value).toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
const statusTone: Record<Exclude<RequestGroup, "All">, string> = {
  Waiting: "border-amber-200 bg-amber-50 text-amber-800",
  Returned: "border-rose-200 bg-rose-50 text-rose-800",
  Draft: "border-slate-200 bg-slate-100 text-slate-700",
  Approved: "border-emerald-200 bg-emerald-50 text-emerald-800",
  Closed: "border-slate-200 bg-slate-50 text-slate-600",
  Rejected: "border-rose-200 bg-rose-50 text-rose-800",
  "In progress": "border-sky-200 bg-sky-50 text-sky-800",
};
const APPROVAL_PAGE_SIZE = 20;

function TrackedRequestRow({
  row,
  view,
}: {
  row: TrackedRequest;
  view: "my" | "organisation" | "reviewed";
}) {
  const nextStep =
    view === "organisation" && ["Draft", "Returned"].includes(row.group)
      ? "The employee needs to complete or correct this request before submitting it."
      : row.nextStep;
  return (
    <article className="px-4 py-4 transition-colors hover:bg-muted/25 sm:px-5">
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1.4fr)_minmax(12rem,0.65fr)_auto] lg:items-center">
        <div className="flex min-w-0 gap-3">
          <span className="mt-0.5 flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
            <ClipboardList className="size-5" aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
              <span className="font-semibold uppercase tracking-wide text-primary">
                {row.module}
              </span>
              <span aria-hidden="true">·</span>
              <time dateTime={row.updatedAt}>Updated {shortDate(row.updatedAt)}</time>
            </div>
            <h3 className="mt-1 truncate text-base font-semibold text-foreground">
              {view === "my" ? row.title : row.employeeName}
            </h3>
            {view !== "my" && row.title !== row.module && (
              <p className="truncate text-sm text-muted-foreground">{row.title}</p>
            )}
            {row.correctedByName ? (
              <p className="mt-1 text-sm font-medium text-emerald-700">
                Corrected by {row.correctedByName}
              </p>
            ) : (
              row.approvedBy.length > 0 && (
                <p
                  className={cn(
                    "mt-1 text-sm font-medium",
                    row.group === "Approved" || row.group === "Waiting"
                      ? "text-emerald-700"
                      : "text-muted-foreground",
                  )}
                >
                  {row.group === "Approved"
                    ? "Approved by "
                    : row.group === "Waiting"
                      ? "Approved so far by "
                      : "Earlier approval by "}
                  {row.approvedBy.join(", ")}
                </p>
              )
            )}
            {row.group !== "Waiting" && row.group !== "Approved" && (
              <p className="mt-1 line-clamp-2 text-sm text-muted-foreground">{nextStep}</p>
            )}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 lg:block">
          <span
            className={cn(
              "inline-flex max-w-full items-center rounded-full border px-2.5 py-1 text-xs font-semibold",
              statusTone[row.group],
            )}
          >
            {row.status}
          </span>
          {row.group === "Waiting" ? (
            <p className="text-xs text-muted-foreground lg:mt-2">
              Next: <span className="font-medium text-foreground">{row.waitingFor}</span>
              {row.waitingForRole && <span className="block">{row.waitingForRole}</span>}
            </p>
          ) : row.waitingFor !== "No approval pending" ? (
            <p className="text-xs text-muted-foreground lg:mt-2">With {row.waitingFor}</p>
          ) : null}
        </div>
        <Button asChild variant="outline" size="sm" className="w-full sm:w-auto">
          <Link
            to="/staff/request-detail/$module/$requestId"
            params={{ module: row.module, requestId: row.id }}
            search={{ from: view }}
          >
            View request <ArrowRight aria-hidden="true" />
          </Link>
        </Button>
      </div>
      <details className="group mt-3 border-t border-border/60 pt-2 lg:ml-[3.25rem]">
        <summary className="flex min-h-9 w-fit cursor-pointer list-none items-center gap-2 text-xs font-medium text-muted-foreground hover:text-primary [&::-webkit-details-marker]:hidden">
          <Clock3 className="size-3.5" aria-hidden="true" />
          Approval history and next step
          <ChevronDown
            className="size-3.5 transition-transform group-open:rotate-180"
            aria-hidden="true"
          />
        </summary>
        <ol className="ml-1 mt-2 space-y-3 border-l border-border pl-4 pb-1">
          {row.events.map((event, index) => (
            <li key={`${event.at}-${index}`} className="text-sm">
              <p className="font-medium">{event.label}</p>
              <time dateTime={event.at} className="text-xs text-muted-foreground">
                {date(event.at)}
              </time>
              {event.comment && <p className="mt-1 whitespace-pre-wrap">{event.comment}</p>}
              <DecisionSnapshot snapshot={event.snapshot} unavailable={event.snapshotUnavailable} />
            </li>
          ))}
          <li className="text-sm font-medium">
            Current: {row.waitingForRole ? row.waitingFor : row.status}
            {row.waitingForRole && (
              <span className="block text-xs font-normal text-muted-foreground">
                {row.waitingForRole} · awaiting decision
              </span>
            )}
          </li>
        </ol>
      </details>
    </article>
  );
}

function RequestCentre() {
  const user = useCurrentUser();
  const queryClient = useQueryClient();
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const hr = user.activeRole === "HR";
  const canViewOrganisation = ["HR", "Super Admin"].includes(user.activeRole);
  const canViewReviewed = ["HR", "Line Manager", "Accounts", "Travel Admin", "Employee"].includes(
    user.activeRole,
  );
  const view =
    search.view ??
    (["Employee", "Travel Admin", "IT"].includes(user.activeRole)
      ? "my"
      : user.activeRole === "Super Admin"
        ? "organisation"
        : "approvals");
  useEffect(() => {
    if (hr && !search.view) {
      void navigate({ search: { view: "approvals" }, replace: true });
    }
  }, [hr, navigate, search.view]);
  const actor = {
    actorId: user.id,
    ...(user.workspaceEmail ? { actorEmail: user.workspaceEmail } : {}),
    activeRole: user.activeRole,
  };
  const [query, setQuery] = useState("");
  const [serverQuery, setServerQuery] = useState("");
  const [module, setModule] = useState<"All" | (typeof REQUEST_MODULES)[number]>("All");
  const [group, setGroup] = useState<RequestGroup>(view === "organisation" ? "Waiting" : "All");
  const [page, setPage] = useState(1);
  const [approvalModule, setApprovalModule] = useState("All");
  const [selection, setSelection] = useState<Record<string, number>>({});
  const [bulkReview, setBulkReview] = useState<readonly BulkReviewItem[] | null>(null);
  const [bulkResult, setBulkResult] = useState("");
  const [bulkOnly, setBulkOnly] = useState(false);
  const [individualVersions, setIndividualVersions] = useState<Record<string, number>>({});
  useEffect(() => {
    const timeout = window.setTimeout(() => setServerQuery(query), 250);
    return () => window.clearTimeout(timeout);
  }, [query]);
  useEffect(() => {
    setPage(1);
    setQuery("");
    setModule("All");
    setGroup(view === "organisation" ? "Waiting" : "All");
    setApprovalModule("All");
    setSelection({});
    setBulkOnly(false);
    setBulkReview(null);
    setBulkResult("");
    setIndividualVersions({});
  }, [view, user.activeRole, user.id]);
  const requestQuery = useQuery({
    queryKey: ["request-tracker", actor, view, serverQuery, module, group, page],
    queryFn: () =>
      getTrackedRequestsFn({
        data: {
          actor,
          scope: view === "organisation" ? "organisation" : view === "reviewed" ? "reviewed" : "my",
          page,
          query: serverQuery,
          module,
          group,
        },
      }),
    enabled:
      typeof window !== "undefined" &&
      view !== "approvals" &&
      (view !== "organisation" || canViewOrganisation) &&
      (view !== "reviewed" || canViewReviewed),
    refetchInterval: 60_000,
    staleTime: 15_000,
  });
  const inbox = useQuery({
    queryKey: ["approval-inbox", actor],
    queryFn: () => getApprovalInboxFn({ data: { actor } }),
    enabled: typeof window !== "undefined" && user.activeRole !== "Super Admin",
    refetchOnMount: "always",
    refetchInterval: 60_000,
    staleTime: 15_000,
  });
  const bulkOptions = useQuery({
    queryKey: ["approval-bulk-options", actor],
    queryFn: () => getBulkApprovalOptionsFn({ data: { actor } }),
    enabled:
      typeof window !== "undefined" &&
      view === "approvals" &&
      ["HR", "Line Manager"].includes(user.activeRole) &&
      Boolean(inbox.data?.length),
    staleTime: 15_000,
    refetchOnMount: "always",
    refetchInterval: 60_000,
  });
  const availableOptions = new Map(
    (bulkOptions.isError || inbox.isError ? [] : (bulkOptions.data ?? []))
      .filter((item) => individualVersions[item.taskId] !== item.version)
      .map((item) => [item.taskId, item]),
  );
  const active = view === "approvals" ? inbox : requestQuery;
  const visibleApprovals = (inbox.data ?? []).filter(
    (task) =>
      (approvalModule === "All" || task.module === approvalModule) &&
      (!bulkOnly || availableOptions.has(task.id)) &&
      [task.title, task.description, task.subjectName ?? "", task.module]
        .join(" ")
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  const eligibleApprovals: BulkReviewItem[] = visibleApprovals.flatMap((task) => {
    const option = availableOptions.get(task.id);
    return option && option.version === task.sourceVersion ? [{ task, option }] : [];
  });
  const selectedApprovals = eligibleApprovals.filter(
    ({ option }) => selection[option.taskId] === option.version,
  );
  const finishedBulk = (results: readonly BulkApprovalResult[], interrupted: boolean) => {
    const recorded = results.filter((result) => result.outcome === "recorded").length;
    const changed = results.filter((result) => result.outcome === "changed").length;
    const individual = results.length - recorded - changed;
    if (individual) {
      const selectedVersions = new Map(
        bulkReview?.map(({ option }) => [option.taskId, option.version]),
      );
      setIndividualVersions((current) => {
        const next = { ...current };
        for (const result of results) {
          const version = selectedVersions.get(result.taskId);
          if (result.outcome === "review" && version !== undefined) next[result.taskId] = version;
        }
        return next;
      });
      setBulkOnly(false);
    }
    const message = [
      `${recorded} ${recorded === 1 ? "approval recorded" : "approvals recorded"}.`,
      changed ? `${changed} changed or are no longer assigned to you.` : "",
      individual ? `${individual} need individual review.` : "",
      interrupted
        ? "The batch was interrupted. Check the refreshed queue before trying again."
        : "",
    ]
      .filter(Boolean)
      .join(" ");
    setBulkResult(message);
    setSelection({});
    setBulkReview(null);
    void Promise.all([
      queryClient.invalidateQueries({ queryKey: ["approval-inbox"] }),
      queryClient.invalidateQueries({ queryKey: ["approval-bulk-options"] }),
      queryClient.invalidateQueries({ queryKey: ["request-tracker"] }),
    ]);
  };
  const approvalPageCount = Math.max(1, Math.ceil(visibleApprovals.length / APPROVAL_PAGE_SIZE));
  const approvalPage = Math.min(page, approvalPageCount);
  const pagedApprovals = visibleApprovals.slice(
    (approvalPage - 1) * APPROVAL_PAGE_SIZE,
    approvalPage * APPROVAL_PAGE_SIZE,
  );
  const hasFilters =
    query.trim().length > 0 ||
    (view === "approvals"
      ? approvalModule !== "All" || bulkOnly
      : module !== "All" || group !== "All");
  const clearFilters = () => {
    setQuery("");
    setModule("All");
    setGroup("All");
    setApprovalModule("All");
    setSelection({});
    setBulkOnly(false);
    setPage(1);
  };
  const resultCount = view === "approvals" ? visibleApprovals.length : requestQuery.data?.total;
  const approvalCounts = new Map<string, number>();
  for (const task of inbox.data ?? [])
    approvalCounts.set(task.module, (approvalCounts.get(task.module) ?? 0) + 1);
  const featuredApprovalTypes = ["Leave", "Attendance", "Timesheets", "Documents"];
  const approvalTypes = [
    "All",
    ...new Set([
      ...featuredApprovalTypes.filter((name) => (approvalCounts.get(name) ?? 0) > 0),
      ...[...approvalCounts.keys()].filter((name) => !featuredApprovalTypes.includes(name)).sort(),
    ]),
  ];
  const resultNoun =
    view === "approvals"
      ? "to review"
      : view === "reviewed"
        ? resultCount === 1
          ? "decision"
          : "decisions"
        : resultCount === 1
          ? "request"
          : "requests";
  const copyHrApprovalList = async () => {
    const tasks = inbox.data ?? [];
    if (!hr || tasks.length === 0) return;
    const lines = tasks.map(
      (task, index) =>
        `${index + 1}. ${task.module} | ${task.subjectName ?? "Employee"} | ${task.title} | ${approvalActionUrl(task)} | ID: ${task.id}`,
    );
    try {
      await navigator.clipboard.writeText(
        `VIA HR approvals awaiting review (${tasks.length})\n\n${lines.join("\n")}`,
      );
      toast.success("Numbered approval list copied for HR review.");
    } catch {
      toast.error("Could not copy the list. Check browser clipboard permission.");
    }
  };
  return (
    <main className="mx-auto min-w-0 max-w-[1440px] space-y-6 pb-8">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight sm:text-3xl">
            {view === "approvals"
              ? hr
                ? "HR Approvals"
                : "Approvals"
              : view === "reviewed"
                ? "My decisions"
                : view === "organisation"
                  ? "Employee Requests"
                  : "My Requests"}
          </h1>
          {view === "reviewed" && (
            <p className="mt-1 text-sm text-muted-foreground">
              Decisions you made, including requests still waiting for someone else.
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {view === "approvals" && hr && Boolean(inbox.data?.length) && (
            <Button variant="outline" size="sm" onClick={() => void copyHrApprovalList()}>
              Copy numbered list
            </Button>
          )}
          <Button
            variant="outline"
            size="sm"
            disabled={active.isFetching}
            onClick={() => active.refetch()}
          >
            <RotateCw className={cn(active.isFetching && "animate-spin")} aria-hidden="true" />
            Refresh
          </Button>
        </div>
      </header>
      <PageSections
        value={view}
        onValueChange={(value) => {
          void navigate({
            search: { view: value as "my" | "approvals" | "organisation" | "reviewed" },
          });
        }}
      >
        <SectionNavigation restoreHash={false}>
          {(
            [
              ...(["HR", "Line Manager", "Accounts"].includes(user.activeRole) ||
              Boolean(inbox.data?.length) ||
              view === "approvals"
                ? [["approvals", `Waiting for me${inbox.data ? ` (${inbox.data.length})` : ""}`]]
                : []),
              ...(canViewReviewed ? [["reviewed", "My decisions"]] : []),
              ...(canViewOrganisation ? [["organisation", "All employee requests"]] : []),
              ["my", "My requests"],
            ] as Array<["my" | "approvals" | "organisation" | "reviewed", string]>
          ).map(([value, label]) => (
            <SectionLink key={value} value={value} onClick={(event) => event.preventDefault()}>
              {label}
            </SectionLink>
          ))}
        </SectionNavigation>
        <div className="min-w-0 space-y-4">
          {(view === "approvals" && user.activeRole === "Super Admin") ||
          (view === "organisation" && !canViewOrganisation) ||
          (view === "reviewed" && !canViewReviewed) ? (
            <p role="alert" className="rounded-xl border bg-card p-5 text-sm">
              This request view is not available in your current role.
            </p>
          ) : (
            <>
              <section
                aria-label="Filter requests"
                className="rounded-2xl border bg-card p-4 shadow-sm sm:p-5"
              >
                <div className="mb-3 flex items-center justify-between gap-3">
                  <h2 className="text-sm font-semibold">
                    {view === "approvals" ? "Find an approval" : "Find a request"}
                  </h2>
                  {hasFilters && (
                    <button
                      type="button"
                      onClick={clearFilters}
                      className="inline-flex min-h-9 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-primary hover:bg-primary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <X className="size-3.5" aria-hidden="true" /> Clear filters
                    </button>
                  )}
                </div>
                <div
                  className={cn(
                    "grid gap-3",
                    view === "approvals" && hr
                      ? "sm:grid-cols-1"
                      : view === "approvals"
                        ? "sm:grid-cols-2"
                        : "sm:grid-cols-3",
                  )}
                >
                  <label className="min-w-0 text-xs font-medium text-muted-foreground">
                    Search
                    <span className="relative mt-1.5 block">
                      <Search
                        className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
                        aria-hidden="true"
                      />
                      <input
                        type="search"
                        maxLength={160}
                        value={query}
                        onChange={(event) => {
                          setQuery(event.target.value);
                          setSelection({});
                          setPage(1);
                        }}
                        placeholder={
                          view === "approvals" ? "Employee or request" : "Name, email or reference"
                        }
                        className="h-10 w-full rounded-lg border border-input bg-background pl-9 pr-3 text-sm text-foreground outline-none transition-colors placeholder:text-muted-foreground focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/20"
                      />
                    </span>
                  </label>
                  {!(view === "approvals" && hr) && (
                    <label className="min-w-0 text-xs font-medium text-muted-foreground">
                      Request type
                      <select
                        value={view === "approvals" ? approvalModule : module}
                        onChange={(event) => {
                          if (view === "approvals") {
                            setApprovalModule(event.target.value);
                            setSelection({});
                          } else setModule(event.target.value as typeof module);
                          setPage(1);
                        }}
                        className="mt-1.5 h-10 w-full rounded-lg border border-input bg-background px-3 text-sm text-foreground outline-none focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/20"
                      >
                        {view === "approvals" ? (
                          <>
                            <option value="All">All types</option>
                            {[...new Set([...featuredApprovalTypes, ...approvalCounts.keys()])]
                              .sort()
                              .map((name) => (
                                <option key={name} value={name}>
                                  {name.replaceAll("-", " ")} ({approvalCounts.get(name) ?? 0})
                                </option>
                              ))}
                          </>
                        ) : (
                          [
                            "All",
                            ...REQUEST_MODULES.filter(
                              (value) => value !== "Payroll" || user.activeRole === "Accounts",
                            ),
                          ].map((value) => (
                            <option key={value} value={value}>
                              {value === "All" ? "All types" : value}
                            </option>
                          ))
                        )}
                      </select>
                    </label>
                  )}
                  {view !== "approvals" && (
                    <label className="min-w-0 text-xs font-medium text-muted-foreground">
                      Status
                      <select
                        value={group}
                        onChange={(event) => {
                          setGroup(event.target.value as RequestGroup);
                          setPage(1);
                        }}
                        className="mt-1.5 h-10 w-full rounded-lg border border-input bg-background px-3 text-sm text-foreground outline-none focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/20"
                      >
                        {REQUEST_GROUPS.map((value) => (
                          <option key={value} value={value}>
                            {value === "All" ? "All statuses" : value}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                </div>
                {view === "approvals" && hr && (
                  <nav
                    aria-label="HR approval types"
                    className="mt-4 flex gap-2 overflow-x-auto border-t pt-4 sm:flex-wrap"
                  >
                    {approvalTypes.map((name) => {
                      const count =
                        name === "All"
                          ? (inbox.data ?? []).length
                          : (approvalCounts.get(name) ?? 0);
                      return (
                        <button
                          key={name}
                          type="button"
                          aria-pressed={approvalModule === name}
                          onClick={() => {
                            setApprovalModule(name);
                            setSelection({});
                            setPage(1);
                          }}
                          className={cn(
                            "min-h-10 shrink-0 rounded-lg border px-4 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                            approvalModule === name
                              ? "border-primary bg-primary text-primary-foreground"
                              : "bg-card text-muted-foreground hover:border-primary/40 hover:text-foreground",
                          )}
                        >
                          {name === "All"
                            ? "All approvals"
                            : name === "Attendance"
                              ? "Visits & attendance"
                              : name}{" "}
                          <span className="ml-1 tabular-nums">{count}</span>
                        </button>
                      );
                    })}
                  </nav>
                )}
              </section>
              {active.isPending && (
                <p
                  role="status"
                  className="rounded-xl border bg-card p-4 text-sm text-muted-foreground"
                >
                  Loading requests…
                </p>
              )}
              {active.isError && (
                <p
                  role="alert"
                  className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800"
                >
                  Requests could not be refreshed. Please try again. Previously loaded information
                  may be out of date.
                </p>
              )}
              {view === "approvals" && bulkResult && (
                <p role="status" className="rounded-xl border bg-card px-4 py-3 text-sm">
                  {bulkResult}
                </p>
              )}
              <section
                aria-label={view === "approvals" ? "Approval queue" : "Request results"}
                className="overflow-hidden rounded-2xl border bg-card shadow-sm"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-4 sm:px-5">
                  <h2 className="text-sm font-semibold">
                    {resultCount !== undefined && !active.isPending
                      ? `${resultCount} ${hasFilters ? "matching " : ""}${resultNoun}`
                      : view === "approvals"
                        ? "Requests to review"
                        : "Requests"}
                  </h2>
                  {active.isFetching && !active.isPending && (
                    <span className="text-xs text-muted-foreground">Updating…</span>
                  )}
                </div>
                {view === "approvals" && (availableOptions.size > 0 || bulkOnly) && (
                  <div className="space-y-2 border-b bg-muted/25 px-4 py-3 sm:px-5">
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        variant="outline"
                        size="sm"
                        aria-pressed={bulkOnly}
                        onClick={() => {
                          setBulkOnly((old) => !old);
                          setSelection({});
                          setPage(1);
                        }}
                      >
                        {bulkOnly ? "Show all approvals" : "Show bulk-eligible only"}
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={!eligibleApprovals.length || bulkOptions.isFetching}
                        onClick={() =>
                          setSelection(
                            Object.fromEntries(
                              eligibleApprovals
                                .slice(0, BULK_APPROVAL_SELECTION_LIMIT)
                                .map(({ option }) => [option.taskId, option.version]),
                            ),
                          )
                        }
                      >
                        {eligibleApprovals.length > BULK_APPROVAL_SELECTION_LIMIT
                          ? `Select first ${BULK_APPROVAL_SELECTION_LIMIT} eligible`
                          : `Select all eligible (${eligibleApprovals.length})`}
                      </Button>
                      {selectedApprovals.length > 0 && (
                        <Button variant="ghost" size="sm" onClick={() => setSelection({})}>
                          Clear selection
                        </Button>
                      )}
                      <Button
                        size="sm"
                        disabled={!selectedApprovals.length || bulkOptions.isFetching}
                        onClick={() => setBulkReview(selectedApprovals)}
                      >
                        <ClipboardCheck aria-hidden="true" /> Bulk approve
                        {selectedApprovals.length ? ` (${selectedApprovals.length})` : ""}
                      </Button>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      Selection includes matching eligible requests across pages. Requests without a
                      checkbox need individual review.
                    </p>
                  </div>
                )}
                <div className="divide-y">
                  {view === "approvals" ? (
                    visibleApprovals.length ? (
                      pagedApprovals.map((task) => (
                        <article
                          key={task.id}
                          className="px-4 py-4 transition-colors hover:bg-muted/25 sm:px-5"
                        >
                          <div className="grid gap-4 lg:grid-cols-[minmax(11rem,0.8fr)_minmax(16rem,1.4fr)_auto_auto] lg:items-center">
                            <div className="flex min-w-0 items-center gap-3">
                              {(() => {
                                const option = availableOptions.get(task.id);
                                if (!option || option.version !== task.sourceVersion) return null;
                                const checked = selection[task.id] === option.version;
                                return (
                                  <Checkbox
                                    className="size-5"
                                    aria-label={`Select ${task.title} for ${task.subjectName ?? "employee"}, ${option.date}`}
                                    checked={checked}
                                    disabled={
                                      !checked &&
                                      selectedApprovals.length >= BULK_APPROVAL_SELECTION_LIMIT
                                    }
                                    onCheckedChange={(next) =>
                                      setSelection((old) => {
                                        const updated = { ...old };
                                        if (next === true) updated[task.id] = option.version;
                                        else delete updated[task.id];
                                        return updated;
                                      })
                                    }
                                  />
                                );
                              })()}
                              <span
                                className="flex size-10 shrink-0 items-center justify-center rounded-full bg-primary/10 text-sm font-semibold text-primary"
                                aria-hidden="true"
                              >
                                {task.subjectName ? (
                                  task.subjectName
                                    .trim()
                                    .split(/\s+/)
                                    .slice(0, 2)
                                    .map((part) => part[0]?.toUpperCase())
                                    .join("")
                                ) : (
                                  <ClipboardList className="size-5" />
                                )}
                              </span>
                              <div className="min-w-0">
                                <h3 className="truncate text-sm font-semibold">
                                  {task.subjectName ?? task.module.replaceAll("-", " ")}
                                </h3>
                                {task.subjectName && (
                                  <p className="truncate text-xs text-muted-foreground">
                                    {task.module.replaceAll("-", " ")}
                                  </p>
                                )}
                              </div>
                            </div>
                            <div className="min-w-0">
                              <p className="text-sm font-medium">{task.title}</p>
                              {task.description && (
                                <p className="mt-0.5 line-clamp-1 text-xs text-muted-foreground">
                                  {task.description}
                                </p>
                              )}
                              {availableOptions.get(task.id)?.version === task.sourceVersion &&
                                availableOptions.has(task.id) && (
                                  <p className="mt-1 text-xs font-medium text-foreground">
                                    {availableOptions.get(task.id)?.date} ·{" "}
                                    {availableOptions.get(task.id)?.summary}
                                  </p>
                                )}
                            </div>
                            <div className="flex flex-wrap items-center gap-2">
                              <span
                                className={cn(
                                  "inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-semibold",
                                  task.state === "Overdue"
                                    ? "border-rose-200 bg-rose-50 text-rose-800"
                                    : "border-amber-200 bg-amber-50 text-amber-800",
                                )}
                              >
                                {task.state}
                              </span>
                              {task.dueDate && (
                                <span className="text-xs text-muted-foreground">
                                  Due {task.dueDate}
                                </span>
                              )}
                            </div>
                            <Button asChild size="sm" className="w-full sm:w-auto">
                              <Link to={approvalActionUrl(task)}>
                                {task.actionLabel} <ArrowRight aria-hidden="true" />
                              </Link>
                            </Button>
                          </div>
                        </article>
                      ))
                    ) : (
                      !inbox.isPending &&
                      !inbox.isError && (
                        <div className="px-5 py-12 text-center">
                          <ClipboardList
                            className="mx-auto mb-3 size-8 text-muted-foreground/60"
                            aria-hidden="true"
                          />
                          <p className="font-medium">
                            {inbox.data?.length
                              ? "No approvals match your search"
                              : "Nothing waiting for your decision"}
                          </p>
                          <p className="mt-1 text-sm text-muted-foreground">
                            {inbox.data?.length
                              ? "Try a different name or request type."
                              : "New requests will appear here when they need you."}
                          </p>
                        </div>
                      )
                    )
                  ) : (
                    <>
                      {requestQuery.data?.rows.map((row) => (
                        <TrackedRequestRow key={`${row.module}:${row.id}`} row={row} view={view} />
                      ))}
                      {requestQuery.data && !requestQuery.data.total && (
                        <div className="px-5 py-12 text-center">
                          <Search
                            className="mx-auto mb-3 size-8 text-muted-foreground/60"
                            aria-hidden="true"
                          />
                          <p className="font-medium">No requests found</p>
                          <p className="mt-1 text-sm text-muted-foreground">
                            {hasFilters
                              ? "Try clearing a filter or searching for another name."
                              : "Requests will appear here as they are created."}
                          </p>
                        </div>
                      )}
                    </>
                  )}
                </div>
                {view === "approvals" && visibleApprovals.length > APPROVAL_PAGE_SIZE && (
                  <div className="flex flex-wrap items-center justify-between gap-3 border-t px-4 py-3 sm:px-5">
                    <p className="text-sm text-muted-foreground">
                      Showing {(approvalPage - 1) * APPROVAL_PAGE_SIZE + 1}–
                      {Math.min(approvalPage * APPROVAL_PAGE_SIZE, visibleApprovals.length)} of{" "}
                      {visibleApprovals.length}
                    </p>
                    <div className="flex items-center gap-2">
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={approvalPage === 1}
                        onClick={() => setPage(approvalPage - 1)}
                      >
                        Previous
                      </Button>
                      <span className="min-w-16 text-center text-sm tabular-nums">
                        {approvalPage} of {approvalPageCount}
                      </span>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={approvalPage === approvalPageCount}
                        onClick={() => setPage(approvalPage + 1)}
                      >
                        Next
                      </Button>
                    </div>
                  </div>
                )}
                {view !== "approvals" && requestQuery.data && requestQuery.data.total > 30 && (
                  <div className="flex flex-wrap items-center justify-between gap-3 border-t px-4 py-3 sm:px-5">
                    <p className="text-sm text-muted-foreground">
                      Showing {(page - 1) * 30 + 1}–{Math.min(page * 30, requestQuery.data.total)}{" "}
                      of {requestQuery.data.total}
                    </p>
                    <div className="flex items-center gap-2">
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={page === 1 || requestQuery.isFetching}
                        onClick={() => setPage(page - 1)}
                      >
                        Previous
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={page * 30 >= requestQuery.data.total || requestQuery.isFetching}
                        onClick={() => setPage(page + 1)}
                      >
                        Next
                      </Button>
                    </div>
                  </div>
                )}
              </section>
            </>
          )}
        </div>
      </PageSections>
      {bulkReview && (
        <BulkApprovalDialog
          items={bulkReview}
          approverName={user.displayName}
          actor={actor}
          onClose={() => setBulkReview(null)}
          onComplete={finishedBulk}
        />
      )}
    </main>
  );
}
