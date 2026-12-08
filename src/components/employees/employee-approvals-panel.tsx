import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, ClipboardCheck } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useCurrentUser } from "@/lib/auth";
import { approvalActionUrl } from "@/lib/data/approval-links";
import {
  isProfileDecisionModule,
  type ProfileDecisionModule,
  type TrackedRequest,
} from "@/lib/data/request-tracking";
import {
  decideStaffProfileRequestFn,
  getApprovalInboxFn,
  getTrackedRequestDetailFn,
  getTrackedRequestsFn,
} from "@/lib/server-functions/request-tracking.server";

export function EmployeeApprovalsPanel({ employeeId }: { employeeId: string }) {
  const user = useCurrentUser();
  const queryClient = useQueryClient();
  const actor = {
    actorId: user.id,
    activeRole: user.activeRole,
    ...(user.workspaceEmail ? { actorEmail: user.workspaceEmail } : {}),
  };
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<
    (TrackedRequest & { module: ProfileDecisionModule; decisionVersion: number }) | null
  >(null);
  const [comment, setComment] = useState("");
  const [saving, setSaving] = useState(false);
  const delegated = user.activeRole === "Super Admin";
  const tracked = useQuery({
    queryKey: ["request-tracker", "employee-approvals", actor, employeeId, page],
    queryFn: () =>
      getTrackedRequestsFn({
        data: { actor, scope: "organisation", employeeId, page, group: "Waiting" },
      }),
    refetchOnMount: "always",
    refetchInterval: 30_000,
  });
  const assigned = useQuery({
    queryKey: ["approval-inbox", actor, employeeId],
    queryFn: () => getApprovalInboxFn({ data: { actor, employeeId } }),
    enabled: user.activeRole === "HR",
    refetchOnMount: "always",
    refetchInterval: 30_000,
  });
  const tasks = assigned.data ?? [];
  const taskIds = new Set(tasks.map((task) => task.sourceId));
  const remaining = (tracked.data?.rows ?? []).filter((row) => !taskIds.has(row.id));
  const details = useQuery({
    queryKey: ["request-tracker", "staff-review-detail", actor, selected?.module, selected?.id],
    queryFn: () =>
      getTrackedRequestDetailFn({
        data: { actor, module: selected!.module, requestId: selected!.id, staffProfile: true },
      }),
    enabled: Boolean(selected),
    refetchOnMount: "always",
    staleTime: 0,
  });
  const decisionRow = (
    row?: TrackedRequest,
  ): (TrackedRequest & { module: ProfileDecisionModule; decisionVersion: number }) | null =>
    row && isProfileDecisionModule(row.module) && row.decisionVersion
      ? { ...row, module: row.module, decisionVersion: row.decisionVersion }
      : null;
  const startReview = (row: NonNullable<typeof selected>) => {
    setComment("");
    setSelected(row);
  };
  const currentDetails = details.data?.request;
  const selfApproval = selected?.selfAttendanceApprovalAvailable === true;
  const ready =
    currentDetails &&
    currentDetails.decisionVersion === selected?.decisionVersion &&
    (!selfApproval || currentDetails.selfAttendanceApprovalAvailable === true) &&
    !details.isFetching;
  const recordDecision = async (decision: "approve" | "reject") => {
    if (
      !selected ||
      !ready ||
      saving ||
      (selfApproval && decision !== "approve") ||
      ((delegated || decision === "reject") && comment.trim().length < 5)
    )
      return;
    setSaving(true);
    try {
      await decideStaffProfileRequestFn({
        data: {
          actor,
          module: selected.module,
          requestId: selected.id,
          version: selected.decisionVersion,
          decision,
          comment,
        },
      });
      toast.success(
        delegated
          ? "Decision recorded under your name."
          : decision === "approve"
            ? "Approval recorded."
            : selected.module === "Timesheets"
              ? "Timesheet returned."
              : "Request declined.",
      );
      setSelected(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["request-tracker"] }),
        queryClient.invalidateQueries({ queryKey: ["approval-inbox"] }),
      ]);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "The decision could not be saved.");
    } finally {
      setSaving(false);
    }
  };
  return (
    <section
      className="space-y-4 rounded-2xl border bg-card p-4 sm:p-5"
      aria-label="Pending staff approvals"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-lg font-semibold">
          <ClipboardCheck className="size-5 text-primary" aria-hidden="true" /> Pending approvals
        </h2>
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            void tracked.refetch();
            if (user.activeRole === "HR") void assigned.refetch();
          }}
        >
          Refresh
        </Button>
      </div>
      {(tracked.isError || assigned.isError) && (
        <p role="alert" className="text-sm text-destructive">
          Some requests could not be loaded. Try Refresh.
        </p>
      )}
      {(tracked.isPending || (user.activeRole === "HR" && assigned.isPending)) && (
        <p role="status" className="text-sm text-muted-foreground">
          Loading pending requests…
        </p>
      )}
      {tasks.length > 0 && (
        <div className="space-y-2">
          <h3 className="text-sm font-semibold">
            Ready for your decision <Badge variant="secondary">{tasks.length}</Badge>
          </h3>
          {tasks.map((task) => {
            const row = decisionRow(
              tracked.data?.rows.find((request) => request.id === task.sourceId),
            );
            return (
              <div
                key={task.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-primary/5 p-3"
              >
                <div className="min-w-0">
                  <p className="text-xs font-medium text-primary">{task.module}</p>
                  <p className="font-medium">{task.title}</p>
                </div>
                {row ? (
                  <Button size="sm" onClick={() => startReview(row)}>
                    Review &amp; decide
                  </Button>
                ) : (
                  <Button asChild size="sm">
                    <a href={approvalActionUrl(task)}>
                      Review &amp; decide <ArrowUpRight aria-hidden="true" />
                    </a>
                  </Button>
                )}
              </div>
            );
          })}
        </div>
      )}
      {remaining.length > 0 && (
        <div className="space-y-2">
          <h3 className="text-sm font-semibold">
            {user.activeRole === "HR" ? "Waiting on another step" : "Waiting for a decision"}
          </h3>
          {remaining.map((request) => {
            const ownRequest =
              request.employeeId === (user.currentEmployee?.databaseId ?? user.employeeId);
            const row =
              delegated && (!ownRequest || request.selfAttendanceApprovalAvailable)
                ? decisionRow(request)
                : null;
            return (
              <div
                key={`${request.module}:${request.id}`}
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border p-3"
              >
                <div className="min-w-0">
                  <p className="text-xs text-muted-foreground">{request.module}</p>
                  <p className="font-medium">{request.title}</p>
                  <p className="text-xs text-muted-foreground">
                    Waiting for {request.waitingFor}
                    {request.waitingForRole ? ` · ${request.waitingForRole}` : ""}
                  </p>
                </div>
                {row ? (
                  <Button size="sm" variant="outline" onClick={() => startReview(row)}>
                    {request.selfAttendanceApprovalAvailable
                      ? "Review my request"
                      : "Review on behalf"}
                  </Button>
                ) : (
                  <Button asChild size="sm" variant="outline">
                    <a
                      href={
                        delegated && !ownRequest && request.module === "Leave"
                          ? `/staff/leave-approvals#review=${request.id}`
                          : request.actionUrl
                      }
                    >
                      {delegated && !ownRequest && request.module === "Leave"
                        ? "Review on behalf"
                        : "Open request"}{" "}
                      <ArrowUpRight aria-hidden="true" />
                    </a>
                  </Button>
                )}
              </div>
            );
          })}
        </div>
      )}
      {tracked.isSuccess &&
        (user.activeRole !== "HR" || assigned.isSuccess) &&
        tasks.length === 0 &&
        tracked.data.total === 0 && (
          <p className="rounded-xl border border-dashed p-5 text-sm text-muted-foreground">
            No pending approvals for this employee.
          </p>
        )}
      {tracked.data && tracked.data.total > tracked.data.pageSize && (
        <div className="flex items-center justify-end gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={page === 1}
            onClick={() => setPage(page - 1)}
          >
            Previous
          </Button>
          <span className="text-xs text-muted-foreground">Page {page}</span>
          <Button
            variant="outline"
            size="sm"
            disabled={page * tracked.data.pageSize >= tracked.data.total}
            onClick={() => setPage(page + 1)}
          >
            Next
          </Button>
        </div>
      )}
      <Dialog
        open={Boolean(selected)}
        onOpenChange={(open) => {
          if (!open && !saving) setSelected(null);
        }}
      >
        <DialogContent className="max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{selected?.title}</DialogTitle>
            <DialogDescription>
              {selfApproval
                ? "You are approving your own request using the configured exception. The decision and comment are recorded under your name."
                : delegated
                  ? `Deciding on behalf of ${selected?.waitingFor ?? "the assigned reviewer"}. The decision and comment are recorded under your name.`
                  : `Review ${selected?.employeeName ?? "the employee"}'s request before deciding.`}
            </DialogDescription>
          </DialogHeader>
          {details.isFetching && (
            <p role="status" className="text-sm">
              Loading request details…
            </p>
          )}
          {details.isError && (
            <p role="alert" className="text-sm text-destructive">
              Request details could not be loaded.
            </p>
          )}
          {currentDetails && !ready && !details.isFetching && (
            <p role="alert" className="text-sm text-destructive">
              The request has changed. Close this window and refresh the list.
            </p>
          )}
          {ready && currentDetails && (
            <dl className="space-y-2 text-sm">
              {Object.entries(currentDetails.details)
                .filter(([, value]) => value)
                .map(([key, value]) => (
                  <div key={key} className="rounded-md bg-muted/50 px-2.5 py-1.5">
                    <dt className="text-xs font-medium text-muted-foreground">{key}</dt>
                    <dd className="max-h-40 overflow-auto whitespace-pre-wrap">{value}</dd>
                  </div>
                ))}
            </dl>
          )}
          {selected && (
            <a
              href={`/staff/request-detail/${encodeURIComponent(selected.module)}/${selected.id}`}
              className="text-sm font-medium text-primary underline"
            >
              Open full request and history
            </a>
          )}
          <div className="space-y-2">
            <Label htmlFor="profile-approval-comment">
              Decision comment {delegated ? "(required)" : "(required to decline or return)"}
            </Label>
            <Textarea
              id="profile-approval-comment"
              value={comment}
              onChange={(event) => setComment(event.target.value)}
              maxLength={500}
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setSelected(null)} disabled={saving}>
              Cancel
            </Button>
            {!selfApproval && (
              <Button
                variant="outline"
                disabled={!ready || saving || comment.trim().length < 5}
                onClick={() => void recordDecision("reject")}
              >
                {selected?.module === "Timesheets" ? "Return" : "Decline"}
              </Button>
            )}
            <Button
              disabled={!ready || saving || (delegated && comment.trim().length < 5)}
              onClick={() => void recordDecision("approve")}
            >
              {selfApproval ? "Approve my request" : delegated ? "Approve on behalf" : "Approve"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
