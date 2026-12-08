import { Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { ClipboardCheck } from "lucide-react";
import { useCurrentUser } from "@/lib/auth";
import { getApprovalInboxFn } from "@/lib/server-functions/request-tracking.server";
import { Button } from "@/components/ui/button";

export function ApprovalInboxShortcut() {
  const user = useCurrentUser();
  const actor = {
    actorId: user.id,
    ...(user.workspaceEmail ? { actorEmail: user.workspaceEmail } : {}),
    activeRole: user.activeRole,
  };
  const inbox = useQuery({
    queryKey: ["approval-inbox", actor],
    queryFn: () => getApprovalInboxFn({ data: { actor } }),
    enabled: typeof window !== "undefined" && user.activeRole !== "Super Admin",
    staleTime: 15_000,
    refetchInterval: 60_000,
  });
  const count = inbox.data?.length ?? 0;
  const regularReviewer = ["HR", "Line Manager", "Accounts", "Travel Admin"].includes(
    user.activeRole,
  );
  if (!regularReviewer && !count) return null;

  return (
    <Button
      variant={count ? "default" : "outline"}
      size="sm"
      asChild
      className="relative min-h-9 shrink-0 gap-2 px-2 sm:px-3"
    >
      <Link
        to="/staff/requests"
        search={{ view: "approvals" }}
        aria-label={count ? `My approvals: ${count} waiting` : "My approvals"}
      >
        <ClipboardCheck className="size-4" aria-hidden="true" />
        <span className="hidden lg:inline">Approvals</span>
        {count > 0 && (
          <span
            aria-hidden="true"
            className="absolute -right-1 -top-1 rounded-full bg-card px-1.5 py-0.5 text-[10px] leading-none text-foreground shadow-sm lg:static lg:bg-primary-foreground/20 lg:text-primary-foreground lg:shadow-none"
          >
            {count > 99 ? "99+" : count}
          </span>
        )}
      </Link>
    </Button>
  );
}
