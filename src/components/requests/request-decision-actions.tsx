import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Check, Paperclip, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useCurrentUser } from "@/lib/auth";
import type { RequestDetailDecision } from "@/lib/data/request-detail-decision";
import type { TrackedRequest } from "@/lib/data/request-tracking";
import { decideStaffProfileRequestFn } from "@/lib/server-functions/request-tracking.server";
import { readEmployeeDocumentFn } from "@/lib/server-functions/core-hr-lifecycle.server";
import { readTrainingCertificateFn } from "@/lib/server-functions/training.server";

export function RequestDecisionActions({
  request,
  available,
  refreshing,
}: {
  request: TrackedRequest;
  available: RequestDetailDecision;
  refreshing: boolean;
}) {
  const user = useCurrentUser();
  const queryClient = useQueryClient();
  const [intent, setIntent] = useState<"approve" | "reject" | null>(null);
  const [version, setVersion] = useState(0);
  const [comment, setComment] = useState("");
  const [pay, setPay] = useState<"Paid" | "Unpaid" | "">("");
  const [daysByBalance, setDaysByBalance] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [opening, setOpening] = useState(false);
  const [documentAnswers, setDocumentAnswers] = useState<Record<string, string>>({});
  const self = available.mode === "self-attendance";
  const delegated = available.mode === "delegated";
  const requireComment = self || delegated || intent === "reject" || available.module === "Offers";
  const document = available.document;
  const certificate = available.module === "Training certificates";
  const evidenceLabel = certificate ? "View certificate" : "View document";
  const actor = {
    actorId: user.id,
    activeRole: user.activeRole,
    ...(user.workspaceEmail ? { actorEmail: user.workspaceEmail } : {}),
  };
  const openEvidence = async () => {
    if (opening || (!document && !certificate)) return;
    // Open synchronously from the click so browser popup protection doesn't block the preview.
    const tab = window.open("about:blank", "_blank");
    if (tab) tab.opener = null;
    setOpening(true);
    try {
      const result = document
        ? await readEmployeeDocumentFn({
            data: { actor, fileId: document.fileId, reason: "Reviewing the submitted document" },
          })
        : await readTrainingCertificateFn({ data: { actor, recordId: request.id } });
      const canPreview = ["application/pdf", "image/jpeg", "image/png"].includes(
        result.metadata.mimeType,
      );
      const url = URL.createObjectURL(
        new Blob([Uint8Array.from(result.bytes)], {
          type: canPreview ? result.metadata.mimeType : "application/octet-stream",
        }),
      );
      if (tab && canPreview) {
        tab.location.href = url;
      } else {
        tab?.close();
        const link = window.document.createElement("a");
        link.href = url;
        link.download = result.metadata.name;
        link.click();
      }
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (error) {
      tab?.close();
      toast.error(error instanceof Error ? error.message : "The file could not be opened.");
    } finally {
      setOpening(false);
    }
  };
  const allocation = intent === "approve" ? available.allocation : undefined;
  const key = (source: { policyId: string; leaveYear: number }) =>
    `${source.policyId}:${source.leaveYear}`;
  const entered = (allocation?.sources ?? []).flatMap((source) => {
    const raw = daysByBalance[key(source)];
    return raw ? [{ source, days: Number(raw) }] : [];
  });
  const total = entered.reduce((sum, row) => sum + row.days, 0);
  const invalidAllocation = Boolean(
    allocation &&
    (!pay ||
      total > allocation.requestedDays ||
      entered.length > 20 ||
      entered.some(
        ({ source, days }) =>
          !Number.isFinite(days) || days < 0 || days > source.balanceDays || (days * 2) % 1 !== 0,
      )),
  );
  const start = (decision: "approve" | "reject") => {
    setVersion(available.version);
    setComment("");
    setPay("");
    setDaysByBalance({});
    setDocumentAnswers(
      Object.fromEntries(document?.fields.map(({ key, value }) => [key, value]) ?? []),
    );
    setIntent(decision);
  };
  const stale = available.version !== version;
  const missingDocumentFields =
    intent === "approve" &&
    document?.fields.some(({ key, required }) => required && !documentAnswers[key]?.trim());
  const confirm = async () => {
    if (
      !intent ||
      saving ||
      refreshing ||
      stale ||
      invalidAllocation ||
      missingDocumentFields ||
      (requireComment && comment.trim().length < 5)
    )
      return;
    setSaving(true);
    try {
      await decideStaffProfileRequestFn({
        data: {
          actor,
          module: available.module,
          requestId: request.id,
          version,
          decision: intent,
          comment: comment.trim(),
          inline: true,
          ...(intent === "approve" && document ? { documentAnswers } : {}),
          ...(intent === "approve" && available.objectiveCompletion
            ? { objectiveCompletion: true as const }
            : {}),
          ...(available.travelBooking ? { travelBookingId: available.travelBooking.id } : {}),
          ...(allocation && pay
            ? {
                specialAllocation: {
                  allocations: entered
                    .filter(({ days }) => days > 0)
                    .map(({ source: { policyId, leaveYear }, days }) => ({
                      policyId,
                      leaveYear,
                      days,
                    })),
                  remainingPay: pay,
                },
              }
            : {}),
        },
      });
      setIntent(null);
      toast.success(
        delegated || self ? "Decision recorded under your name." : "Decision recorded.",
      );
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["request-detail"] }),
        queryClient.invalidateQueries({ queryKey: ["request-tracker"] }),
        queryClient.invalidateQueries({ queryKey: ["approval-inbox"] }),
        queryClient.invalidateQueries({ queryKey: ["approval-bulk-options"] }),
      ]);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "The decision could not be saved.");
      await queryClient.invalidateQueries({
        queryKey: ["request-detail", request.module, request.id],
      });
    } finally {
      setSaving(false);
    }
  };
  const approveLabel = self
    ? "Approve my request"
    : delegated
      ? "Approve on behalf"
      : document || certificate
        ? "Verify"
        : available.objectiveCompletion
          ? "Confirm completion"
          : available.travelClosure
            ? "Approve reimbursement"
            : "Approve";
  const rejectLabel =
    available.travelClosure ||
    ["Timesheets", "Objectives", "Profile updates", "Offers", "Payroll"].includes(available.module)
      ? "Return for changes"
      : "Decline";

  return (
    <div className="mt-5 flex flex-wrap gap-2 border-t pt-4" aria-label="Request decision">
      {(document || certificate) && (
        <Button
          type="button"
          variant="outline"
          onClick={() => void openEvidence()}
          disabled={opening}
        >
          <Paperclip aria-hidden="true" /> {opening ? "Opening…" : evidenceLabel}
        </Button>
      )}
      <Button type="button" onClick={() => start("approve")} disabled={saving || refreshing}>
        <Check aria-hidden="true" /> {approveLabel}
      </Button>
      {!self && (
        <Button
          type="button"
          variant="outline"
          onClick={() => start("reject")}
          disabled={saving || refreshing}
        >
          <X aria-hidden="true" /> {rejectLabel}
        </Button>
      )}
      <Dialog
        open={intent !== null}
        onOpenChange={(open) => {
          if (!open && !saving) setIntent(null);
        }}
      >
        <DialogContent className="max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{intent === "reject" ? rejectLabel : approveLabel}</DialogTitle>
            <DialogDescription>
              {self
                ? "This uses your configured exception. The decision and comment are recorded under your name."
                : delegated
                  ? `You are acting on behalf of ${request.waitingFor}. The decision and comment are recorded under your name.`
                  : (available.travelBooking?.name ?? request.title)}
            </DialogDescription>
          </DialogHeader>
          {stale && (
            <p role="alert" className="text-sm text-destructive">
              The request changed. Close and reopen the decision.
            </p>
          )}
          {intent === "approve" && document && document.fields.length > 0 && (
            <fieldset className="grid gap-3 rounded-xl border p-3 sm:grid-cols-2">
              <legend className="px-1 text-sm font-semibold">Document details</legend>
              {document.fields.map(({ key, label, required, kind }) => (
                <div key={key} className="space-y-1.5">
                  <Label htmlFor={`verify-document-${key}`}>
                    {label}
                    {required ? " *" : ""}
                  </Label>
                  <Input
                    id={`verify-document-${key}`}
                    type={kind === "date" ? "date" : "text"}
                    inputMode={kind === "year" ? "numeric" : undefined}
                    required={required}
                    maxLength={2000}
                    value={documentAnswers[key] ?? ""}
                    onChange={(event) =>
                      setDocumentAnswers((old) => ({ ...old, [key]: event.target.value }))
                    }
                  />
                </div>
              ))}
            </fieldset>
          )}
          {allocation && (
            <fieldset className="space-y-3 rounded-xl border p-3">
              <legend className="px-1 text-sm font-semibold">
                Special leave: {allocation.requestedDays} day(s)
              </legend>
              {allocation.sources.length > 0 && (
                <p className="text-sm text-muted-foreground">
                  Choose how many days to deduct from each balance, if any.
                </p>
              )}
              {allocation.sources.map((source, index) => (
                <div key={key(source)} className="grid grid-cols-[1fr_6rem] items-center gap-2">
                  <Label htmlFor={`request-allocation-${index}`}>
                    {source.policyName} {source.leaveYear} ({source.balanceDays} days;{" "}
                    {source.isPaid ? "paid" : "unpaid"})
                  </Label>
                  <Input
                    id={`request-allocation-${index}`}
                    type="number"
                    min={0}
                    max={source.balanceDays}
                    step={0.5}
                    value={daysByBalance[key(source)] ?? ""}
                    onChange={(event) =>
                      setDaysByBalance((old) => ({ ...old, [key(source)]: event.target.value }))
                    }
                  />
                </div>
              ))}
              <div className="space-y-1.5">
                <Label htmlFor="request-remaining-pay">
                  Pay treatment for remaining days (
                  {Number.isFinite(total) ? Math.max(0, allocation.requestedDays - total) : "—"})
                </Label>
                <select
                  id="request-remaining-pay"
                  className="w-full rounded-md border bg-background p-2 text-sm"
                  value={pay}
                  onChange={(event) => setPay(event.target.value as typeof pay)}
                >
                  <option value="">Choose paid or unpaid</option>
                  <option value="Paid">Paid</option>
                  <option value="Unpaid">Unpaid</option>
                </select>
              </div>
            </fieldset>
          )}
          <div className="space-y-1.5">
            <Label htmlFor="request-decision-comment">
              Comment {requireComment ? "(required)" : "(optional)"}
            </Label>
            <Textarea
              id="request-decision-comment"
              value={comment}
              maxLength={500}
              onChange={(event) => setComment(event.target.value)}
            />
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setIntent(null)}
              disabled={saving}
            >
              Cancel
            </Button>
            <Button
              type="button"
              disabled={
                saving ||
                refreshing ||
                stale ||
                invalidAllocation ||
                missingDocumentFields ||
                (requireComment && comment.trim().length < 5)
              }
              onClick={() => void confirm()}
            >
              {saving
                ? "Saving…"
                : intent === "reject"
                  ? `Confirm ${rejectLabel.toLowerCase()}`
                  : document || certificate
                    ? "Confirm verification"
                    : "Confirm approval"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
