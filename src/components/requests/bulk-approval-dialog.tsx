import { useRef, useState } from "react";
import { ClipboardCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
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
import {
  BULK_APPROVAL_CHUNK_SIZE,
  type BulkApprovalOption,
  type BulkApprovalResult,
} from "@/lib/data/bulk-approval";
import type { AppTask } from "@/lib/data/task-service";
import type { Role } from "@/lib/data/types";
import { recordBulkApprovalsFn } from "@/lib/server-functions/request-tracking.server";

export type BulkReviewItem = { task: AppTask; option: BulkApprovalOption };

export function BulkApprovalDialog({
  items,
  actor,
  approverName,
  onClose,
  onComplete,
}: {
  items: readonly BulkReviewItem[];
  actor: { actorId: string; actorEmail?: string | undefined; activeRole: Role };
  approverName: string;
  onClose: () => void;
  onComplete: (results: readonly BulkApprovalResult[], interrupted: boolean) => void;
}) {
  const [comment, setComment] = useState("");
  const [processed, setProcessed] = useState<number | null>(null);
  const submitting = useRef(false);
  const approving = processed !== null;

  async function approve() {
    if (submitting.current || !items.length || comment.trim().length < 5) return;
    submitting.current = true;
    const results: BulkApprovalResult[] = [];
    let interrupted = false;
    setProcessed(0);
    try {
      for (let offset = 0; offset < items.length; offset += BULK_APPROVAL_CHUNK_SIZE) {
        const batch = items.slice(offset, offset + BULK_APPROVAL_CHUNK_SIZE);
        const decisions = await recordBulkApprovalsFn({
          data: {
            actor,
            comment: comment.trim(),
            items: batch.map(({ option }) => ({ taskId: option.taskId, version: option.version })),
          },
        });
        results.push(...decisions);
        setProcessed(results.length);
      }
    } catch {
      // A request can have reached the server before a disconnect. Refresh rather than automatically retrying.
      interrupted = true;
    } finally {
      onComplete(results, interrupted);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !approving) onClose();
      }}
    >
      <DialogContent
        className="max-h-[90vh] overflow-y-auto sm:max-w-xl"
        onEscapeKeyDown={(event) => {
          if (approving) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (approving) event.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>
            Review {items.length} selected {items.length === 1 ? "request" : "requests"}
          </DialogTitle>
          <DialogDescription>
            Check the details below. The app records each decision under your name, {approverName}.
            Only your approval step is completed; any later steps still apply.
          </DialogDescription>
        </DialogHeader>
        <ul
          aria-label="Selected requests"
          className="max-h-[36vh] divide-y overflow-y-auto rounded-lg border"
        >
          {items.map(({ task, option }) => (
            <li key={task.id} className="space-y-0.5 px-3 py-2.5 text-sm">
              <p className="font-semibold">
                {task.subjectName ?? "Employee"} · {task.title}
              </p>
              <p className="text-muted-foreground">
                <time dateTime={option.date}>{option.date}</time> · {option.summary}
              </p>
            </li>
          ))}
        </ul>
        <div className="space-y-2">
          <Label htmlFor="bulk-approval-comment">Decision comment (required)</Label>
          <Textarea
            id="bulk-approval-comment"
            value={comment}
            onChange={(event) => setComment(event.target.value)}
            maxLength={480}
            disabled={approving}
            placeholder="Why are these requests approved?"
          />
        </div>
        {approving && (
          <p className="text-sm text-muted-foreground" role="status">
            Processed {processed} of {items.length} requests…
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={approving}>
            Cancel
          </Button>
          <Button onClick={() => void approve()} disabled={approving || comment.trim().length < 5}>
            <ClipboardCheck aria-hidden="true" />{" "}
            {approving
              ? "Recording approvals…"
              : `Approve ${items.length} ${items.length === 1 ? "request" : "requests"}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
