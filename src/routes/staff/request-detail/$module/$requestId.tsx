import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import { ArrowLeft, ArrowUpRight, Clock3, FileText, Paperclip } from "lucide-react";
import { useCurrentUser } from "@/lib/auth";
import { REQUEST_MODULES } from "@/lib/data/request-tracking";
import {
  cancelOwnPendingRequestFn,
  getTrackedRequestDetailFn,
} from "@/lib/server-functions/request-tracking.server";
import { isStaffCancellationModule } from "@/lib/data/request-cancellation";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { readLeaveAttachmentFn } from "@/lib/server-functions/leave.server";
import { fileOwnPendingHrDocumentsFn } from "@/lib/server-functions/core-hr-lifecycle.server";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { DecisionSnapshot } from "@/components/requests/decision-snapshot";
import { RequestDecisionActions } from "@/components/requests/request-decision-actions";

export const Route = createFileRoute("/staff/request-detail/$module/$requestId")({
  component: RequestDetailPage,
  validateSearch: (
    search: Record<string, unknown>,
  ): { from?: "my" | "organisation" | "reviewed" } => {
    const from = search["from"];
    return from === "my" || from === "organisation" || from === "reviewed" ? { from } : {};
  },
});

function RequestDetailPage() {
  const { module, requestId } = Route.useParams();
  const { from } = Route.useSearch();
  const user = useCurrentUser();
  const [openingEvidence, setOpeningEvidence] = useState(false);
  const [filingOwn, setFilingOwn] = useState(false);
  const [confirmCancellation, setConfirmCancellation] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const queryClient = useQueryClient();
  const validModule = REQUEST_MODULES.find((item) => item === module);
  const query = useQuery({
    queryKey: ["request-detail", module, requestId, user?.id, user?.activeRole],
    queryFn: () =>
      getTrackedRequestDetailFn({
        data: {
          actor: {
            actorId: user!.id,
            ...(user!.workspaceEmail ? { actorEmail: user!.workspaceEmail } : {}),
            activeRole: user!.activeRole,
          },
          module: validModule!,
          requestId,
        },
      }),
    enabled: Boolean(user && validModule && typeof window !== "undefined"),
    staleTime: 15_000,
  });

  if (!validModule)
    return (
      <p role="alert" className="mx-auto max-w-3xl p-6">
        Unknown request type.
      </p>
    );
  if (query.isPending)
    return <p className="mx-auto max-w-3xl p-6 text-muted-foreground">Loading request…</p>;
  if (query.isError || !query.data)
    return (
      <p role="alert" className="mx-auto max-w-3xl p-6 text-destructive">
        This request could not be opened. It may no longer be available to your account.
      </p>
    );

  const { request, canOpenOriginal, decision, bookingDecisions, canFileOwnDocument } = query.data;
  const cancellationLabel =
    request.cancellationKind === "submission"
      ? "Withdraw submission"
      : request.cancellationKind === "change"
        ? "Withdraw change request"
        : "Cancel request";
  const cancelOwn = async () => {
    if (!request.cancellationVersion || !isStaffCancellationModule(request.module) || cancelling)
      return;
    setCancelling(true);
    try {
      await cancelOwnPendingRequestFn({
        data: {
          actor: { actorId: user.id, actorEmail: user.workspaceEmail, activeRole: user.activeRole },
          module: request.module,
          requestId,
          version: request.cancellationVersion,
        },
      });
      toast.success(
        request.cancellationKind === "submission"
          ? "Timesheet returned to Draft"
          : request.cancellationKind === "change"
            ? "Change request withdrawn"
            : "Request cancelled",
      );
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["request-detail"] }),
        queryClient.invalidateQueries({ queryKey: ["request-tracker"] }),
        queryClient.invalidateQueries({ queryKey: ["approval-inbox"] }),
        queryClient.invalidateQueries({ queryKey: ["approval-bulk-options"] }),
      ]);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "The request could not be cancelled.");
      await query.refetch();
    } finally {
      setCancelling(false);
      setConfirmCancellation(false);
    }
  };
  const fileOwn = async () => {
    if (filingOwn) return;
    setFilingOwn(true);
    try {
      const count = await fileOwnPendingHrDocumentsFn({
        data: {
          actor: { actorId: user.id, actorEmail: user.workspaceEmail, activeRole: user.activeRole },
          documentId: requestId,
        },
      });
      if (count) toast.success("Document marked On file.");
      await Promise.all([
        query.refetch(),
        queryClient.invalidateQueries({ queryKey: ["request-tracker"] }),
      ]);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "The document could not be filed.");
    } finally {
      setFilingOwn(false);
    }
  };
  const returnView =
    from ??
    (request.employeeId === user.employeeId
      ? "my"
      : user.activeRole === "HR" || user.activeRole === "Super Admin"
        ? "organisation"
        : "reviewed");
  const details = Object.entries({ ...request.details, ...decision?.reviewDetails }).filter(
    ([, value]) => typeof value === "string" && value.trim().length > 0,
  );
  const downloadLeaveEvidence = async () => {
    if (openingEvidence || !user) return;
    setOpeningEvidence(true);
    try {
      const result = await readLeaveAttachmentFn({
        data: {
          actor: {
            actorId: user.id,
            ...(user.workspaceEmail ? { actorEmail: user.workspaceEmail } : {}),
            activeRole: user.activeRole,
          },
          requestId,
        },
      });
      const blob = new Blob([Uint8Array.from(result.bytes)], { type: result.metadata.mimeType });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = result.metadata.name;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Supporting evidence could not be opened.",
      );
    } finally {
      setOpeningEvidence(false);
    }
  };
  return (
    <main className="mx-auto max-w-4xl space-y-5 pb-10">
      <Button asChild variant="ghost" size="sm">
        <Link to="/staff/requests" search={{ view: returnView }}>
          <ArrowLeft aria-hidden="true" /> Back to requests
        </Link>
      </Button>
      <header className="rounded-2xl border bg-card p-5 sm:p-7">
        <p className="text-xs font-semibold uppercase tracking-widest text-primary">
          {request.module}
        </p>
        <div className="mt-2 flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">{request.title}</h1>
            <p className="mt-1 text-sm text-muted-foreground">For {request.employeeName}</p>
          </div>
          <span className="rounded-full border bg-muted px-3 py-1 text-sm font-medium">
            {canFileOwnDocument
              ? "Ready to file"
              : request.module === "Documents" && request.status === "Valid"
                ? "Verified"
                : request.status}
          </span>
        </div>
        <div className="mt-5 grid gap-3 border-t pt-4 text-sm sm:grid-cols-2">
          {request.submittedByName && (
            <p>
              <span className="text-muted-foreground">Submitted by</span>
              <br />
              {request.submittedByName}
            </p>
          )}
          {request.createdByName && request.createdByName !== request.submittedByName && (
            <p>
              <span className="text-muted-foreground">Created by</span>
              <br />
              {request.createdByName}
            </p>
          )}
          {!canFileOwnDocument && request.waitingFor !== "No approval pending" && (
            <p>
              <span className="text-muted-foreground">Next</span>
              <br />
              <strong>{request.waitingFor}</strong>
              {request.waitingForRole && (
                <span className="block text-xs text-muted-foreground">
                  {request.waitingForRole} · awaiting decision
                </span>
              )}
            </p>
          )}
          {request.correctedByName ? (
            <p>
              <span className="text-muted-foreground">Corrected by</span>
              <br />
              {request.correctedByName}
            </p>
          ) : (
            request.approvedBy.length > 0 && (
              <p>
                <span className="text-muted-foreground">
                  {request.group === "Approved" ? "Approved by" : "Approved earlier by"}
                </span>
                <br />
                {request.approvedBy.join(", ")}
              </p>
            )
          )}
          {request.archivedAt && (
            <p>
              <span className="text-muted-foreground">Archived on</span>
              <br />
              {new Date(request.archivedAt).toLocaleString()}
            </p>
          )}
        </div>
        {decision && (
          <RequestDecisionActions
            key={request.id}
            request={request}
            available={decision}
            refreshing={query.isFetching}
          />
        )}
        {request.cancellationVersion && (
          <div className="mt-5 border-t pt-4">
            <AlertDialog
              open={confirmCancellation}
              onOpenChange={(open) => !cancelling && setConfirmCancellation(open)}
            >
              <AlertDialogTrigger asChild>
                <Button variant="outline" disabled={query.isFetching}>
                  {cancellationLabel}
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>{cancellationLabel}?</AlertDialogTitle>
                  <AlertDialogDescription>
                    {request.cancellationKind === "submission"
                      ? "Your entries are kept. You can edit and submit your timesheet again."
                      : request.cancellationKind === "change"
                        ? "The original approval stays in place. Only the pending change is withdrawn."
                        : "This stops any remaining approvals. The request stays in your history."}
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel disabled={cancelling}>Keep it</AlertDialogCancel>
                  <Button
                    variant="destructive"
                    disabled={cancelling}
                    onClick={() => void cancelOwn()}
                  >
                    {cancelling ? "Saving…" : cancellationLabel}
                  </Button>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </div>
        )}
        {canFileOwnDocument && (
          <div className="mt-5 flex flex-wrap items-center gap-3 border-t pt-4">
            <Button
              type="button"
              disabled={filingOwn || query.isFetching}
              onClick={() => void fileOwn()}
            >
              {filingOwn ? "Filing…" : "File this upload"}
            </Button>
            <p className="text-sm text-muted-foreground">
              Files your own upload without marking it verified.
            </p>
          </div>
        )}
      </header>

      <section
        className="rounded-2xl border bg-card p-5 sm:p-7"
        aria-labelledby="request-details-title"
      >
        <div className="flex items-center gap-2">
          <FileText className="size-5 text-primary" aria-hidden="true" />
          <h2 id="request-details-title" className="text-lg font-semibold">
            Request details
          </h2>
        </div>
        {details.length ? (
          <dl className="mt-4 grid gap-x-8 gap-y-4 sm:grid-cols-2">
            {details.map(([label, value]) => (
              <div key={label} className="min-w-0 border-t pt-3">
                <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
                <dd className="mt-1 whitespace-pre-wrap break-words text-sm">{value}</dd>
              </div>
            ))}
          </dl>
        ) : (
          <p className="mt-4 text-sm text-muted-foreground">
            No further details were saved for this record.
          </p>
        )}
        {bookingDecisions.length > 0 && (
          <div className="mt-5 space-y-3">
            <h3 className="font-semibold">Arrangements to review</h3>
            {bookingDecisions.map(
              (item) =>
                item.travelBooking && (
                  <section
                    key={item.travelBooking.id}
                    id={`booking-${item.travelBooking.id}`}
                    className="scroll-mt-20 rounded-xl border p-4"
                  >
                    <h4 className="font-medium">{item.travelBooking.name}</h4>
                    <p className="mt-1 text-sm">{item.travelBooking.details}</p>
                    <p className="mt-1 text-sm text-muted-foreground">
                      Estimated cost: {item.travelBooking.estimate} {item.travelBooking.currency}
                    </p>
                    <RequestDecisionActions
                      request={request}
                      available={item}
                      refreshing={query.isFetching}
                    />
                  </section>
                ),
            )}
          </div>
        )}
        {canOpenOriginal && (
          <Button asChild variant="outline" className="mt-5">
            <Link to={request.actionUrl}>
              Open in {request.module} <ArrowUpRight aria-hidden="true" />
            </Link>
          </Button>
        )}
        {!request.archivedAt &&
          request.module === "Leave" &&
          request.details["Supporting evidence"] === "Attached" && (
            <Button
              type="button"
              variant="outline"
              className="mt-5"
              disabled={openingEvidence}
              onClick={() => void downloadLeaveEvidence()}
            >
              <Paperclip aria-hidden="true" />
              {openingEvidence ? "Opening evidence..." : "Download supporting evidence"}
            </Button>
          )}
      </section>

      <section
        className="rounded-2xl border bg-card p-5 sm:p-7"
        aria-labelledby="decision-history-title"
      >
        <div className="flex items-center gap-2">
          <Clock3 className="size-5 text-primary" aria-hidden="true" />
          <h2 id="decision-history-title" className="text-lg font-semibold">
            Approval history
          </h2>
        </div>
        <ol className="mt-5 space-y-4 border-l pl-5">
          {request.events.map((event, index) => (
            <li key={`${event.at}-${index}`}>
              <p className="text-sm font-medium">{event.label}</p>
              <time dateTime={event.at} className="text-xs text-muted-foreground">
                {new Date(event.at).toLocaleString()}
              </time>
              {event.comment && <p className="mt-1 whitespace-pre-wrap text-sm">{event.comment}</p>}
              <DecisionSnapshot snapshot={event.snapshot} unavailable={event.snapshotUnavailable} />
            </li>
          ))}
        </ol>
        {request.events.length <= 1 &&
          ["Approved", "Closed", "Rejected"].includes(request.group) && (
            <p className="mt-4 text-sm text-muted-foreground">
              The original decision details were not recorded for this older request.
            </p>
          )}
      </section>
    </main>
  );
}
