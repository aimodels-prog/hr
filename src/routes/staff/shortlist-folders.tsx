import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ArrowRight, Eye, Folder, FolderOpen, FolderPlus, Search } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { z } from "zod";
import { ShortlistFolderDialog } from "@/components/recruitment/shortlist-folder-dialog";
import {
  CandidatePoolActionDialog,
  type PoolActionTarget,
} from "@/components/recruitment/candidate-pool-actions";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PageHeader } from "@/components/ui/page-header";
import { StatusBadge } from "@/components/ui/status-badge";
import { RequirePermission, useCurrentUser } from "@/lib/auth";
import {
  createShortlistFolderFn,
  getShortlistFolderOverviewFn,
  setPoolCandidateFolderMembershipFn,
} from "@/lib/server-functions/candidate.server";

export const Route = createFileRoute("/staff/shortlist-folders")({
  validateSearch: (search: Record<string, unknown>): { folder?: string } => {
    const folder = z.string().uuid().safeParse(search["folder"]);
    return folder.success ? { folder: folder.data } : {};
  },
  component: ShortlistFoldersRoute,
});

function ShortlistFoldersRoute() {
  return (
    <RequirePermission permission="recruitment:manage_candidates" resourceName="Shortlist Folders">
      <ShortlistFoldersPage />
    </RequirePermission>
  );
}

function folderCount(folder: { applicationCount: number; poolCount: number }) {
  const { applicationCount, poolCount } = folder;
  const applications = `${applicationCount} ${applicationCount === 1 ? "application" : "applications"}`;
  if (!poolCount) return applications;
  const pooled = `${poolCount} ${poolCount === 1 ? "pool candidate" : "pool candidates"}`;
  return applicationCount ? `${pooled} · ${applications}` : pooled;
}

function ShortlistFoldersPage() {
  const { folder } = Route.useSearch();
  const navigate = Route.useNavigate();
  const user = useCurrentUser();
  const queryClient = useQueryClient();
  const [createOpen, setCreateOpen] = useState(false);
  const [poolAction, setPoolAction] = useState<PoolActionTarget | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const actor = {
    actorId: user.userId,
    ...(user.workspaceEmail ? { actorEmail: user.workspaceEmail } : {}),
    activeRole: user.activeRole,
  };
  const scope = [
    "shortlist-folder-overview",
    actor.actorId,
    actor.activeRole,
    user.workspaceEmail,
  ] as const;
  const overview = useQuery({
    queryKey: [...scope, folder ?? "all"],
    queryFn: () =>
      getShortlistFolderOverviewFn({ data: { actor, ...(folder ? { folderId: folder } : {}) } }),
  });
  const detail = overview.data?.selectedFolder;
  const folders = overview.data?.folders ?? [];

  return (
    <div className="mx-auto max-w-6xl px-4 py-6 sm:px-6">
      {folder && (
        <Link
          to="/staff/shortlist-folders"
          search={{}}
          className="mb-4 inline-flex items-center gap-2 text-sm font-medium text-primary hover:underline"
        >
          <ArrowLeft aria-hidden="true" className="size-4" /> All folders
        </Link>
      )}
      <PageHeader
        title={detail?.name ?? "Shortlist Folders"}
        description={
          detail
            ? folderCount(detail)
            : folder
              ? undefined
              : "Open a folder to see its candidates across vacancies."
        }
        actions={
          !folder && (
            <Button type="button" onClick={() => setCreateOpen(true)}>
              <FolderPlus aria-hidden="true" className="size-4" /> New folder
            </Button>
          )
        }
      />

      {overview.isPending ? (
        <p className="rounded-xl border bg-card p-6 text-sm text-muted-foreground" role="status">
          Loading {folder ? "folder" : "folders"}…
        </p>
      ) : overview.isError ? (
        <div className="space-y-3 rounded-xl border bg-card p-6" role="alert">
          <p className="text-sm">Shortlist folders couldn’t load.</p>
          <Button type="button" variant="outline" size="sm" onClick={() => void overview.refetch()}>
            Try again
          </Button>
        </div>
      ) : folder ? (
        detail ? (
          <FolderContents
            key={detail.id}
            folderId={detail.id}
            applications={overview.data.applications}
            poolCandidates={overview.data.poolCandidates}
            onAdd={(id, name) => setPoolAction({ id, name, action: "vacancy" })}
            removing={removing}
            onRemove={async (candidateId) => {
              setRemoving(candidateId);
              try {
                await setPoolCandidateFolderMembershipFn({
                  data: { actor, candidateId, folderId: detail.id, action: "remove" },
                });
                await queryClient.invalidateQueries({ queryKey: scope });
                toast.success("Removed from this folder. The CV is still in Candidate Pool.");
              } catch (error) {
                toast.error(
                  error instanceof Error ? error.message : "The folder could not be updated.",
                );
              } finally {
                setRemoving(null);
              }
            }}
          />
        ) : (
          <p className="rounded-xl border bg-card p-6 text-sm text-muted-foreground" role="status">
            This folder is no longer available.
          </p>
        )
      ) : folders.length ? (
        <ul aria-label="Shortlist folders" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {folders.map((entry) => (
            <li key={entry.id}>
              <Link
                to="/staff/shortlist-folders"
                search={{ folder: entry.id }}
                className="group flex h-full min-h-24 items-center gap-3 rounded-xl border bg-card px-4 py-4 transition-colors hover:border-primary/50 hover:bg-primary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="grid size-11 shrink-0 place-items-center rounded-lg bg-amber-100/70 text-amber-800">
                  <Folder aria-hidden="true" className="size-6 fill-amber-300/50" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block break-words text-sm font-semibold">{entry.name}</span>
                  <span className="mt-1 block text-xs text-muted-foreground">
                    {folderCount(entry)}
                  </span>
                </span>
                <ArrowRight
                  aria-hidden="true"
                  className="size-4 shrink-0 text-muted-foreground group-hover:text-primary"
                />
              </Link>
            </li>
          ))}
        </ul>
      ) : (
        <div className="grid justify-items-center gap-3 rounded-xl border border-dashed bg-card px-5 py-10 text-center">
          <span className="grid size-12 place-items-center rounded-xl bg-amber-100/70 text-amber-800">
            <FolderOpen aria-hidden="true" className="size-6" />
          </span>
          <h2 className="font-semibold">No shortlist folders yet</h2>
          <p className="text-sm text-muted-foreground">
            Create a folder such as Keep in View or Finalists.
          </p>
        </div>
      )}

      {poolAction && (
        <CandidatePoolActionDialog
          key={poolAction.id}
          target={poolAction}
          onClose={() => setPoolAction(null)}
        />
      )}
      {createOpen && (
        <ShortlistFolderDialog
          folders={folders}
          loading={false}
          folderLoadError={false}
          onRetry={() => void overview.refetch()}
          onChoose={async () => {}}
          onCreate={async (name) => {
            const created = await createShortlistFolderFn({ data: { actor, name } });
            void queryClient.invalidateQueries({ queryKey: scope });
            await navigate({ search: { folder: created.id } });
            toast.success(`Created ${created.name}.`);
            return created;
          }}
          onClose={() => setCreateOpen(false)}
        />
      )}
    </div>
  );
}

type FolderApplication = Awaited<
  ReturnType<typeof getShortlistFolderOverviewFn>
>["applications"][number];
type FolderPoolCandidate = Awaited<
  ReturnType<typeof getShortlistFolderOverviewFn>
>["poolCandidates"][number];

function FolderContents({
  folderId,
  applications,
  poolCandidates,
  onAdd,
  onRemove,
  removing,
}: {
  folderId: string;
  applications: FolderApplication[];
  poolCandidates: FolderPoolCandidate[];
  onAdd: (id: string, name: string) => void;
  onRemove: (id: string) => Promise<void>;
  removing: string | null;
}) {
  const [search, setSearch] = useState("");
  const filter = search.trim().toLocaleLowerCase();
  const visible = applications.filter((application) =>
    `${application.firstName} ${application.lastName} ${application.vacancyTitle} ${application.referenceId}`
      .toLocaleLowerCase()
      .includes(filter),
  );
  const matchingPool = poolCandidates.filter((candidate) =>
    `${candidate.firstName} ${candidate.lastName} Candidate Pool`
      .toLocaleLowerCase()
      .includes(filter),
  );
  if (!applications.length && !poolCandidates.length)
    return (
      <div className="grid justify-items-center gap-3 rounded-xl border border-dashed bg-card px-5 py-10 text-center">
        <FolderOpen aria-hidden="true" className="size-7 text-amber-700" />
        <h2 className="font-semibold">This folder is empty</h2>
        <p className="text-sm text-muted-foreground">
          Save someone from Candidate Pool, or choose this folder when you shortlist a candidate.
        </p>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" asChild>
            <Link to="/staff/candidates">Open Candidate Pool</Link>
          </Button>
          <Button variant="outline" size="sm" asChild>
            <Link to="/staff/vacancies">Go to vacancies</Link>
          </Button>
        </div>
      </div>
    );

  return (
    <section aria-label="Folder applications" className="space-y-3">
      <div className="relative max-w-sm">
        <Search
          aria-hidden="true"
          className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
        />
        <Input
          type="search"
          aria-label="Search this folder"
          placeholder="Search name or vacancy"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          className="pl-9"
        />
      </div>
      {visible.length || matchingPool.length ? (
        <ul className="overflow-hidden rounded-xl border bg-card">
          {matchingPool.map((candidate) => {
            const name = `${candidate.firstName} ${candidate.lastName}`;
            return (
              <li
                key={candidate.membershipId}
                className={`flex flex-wrap items-center gap-x-4 gap-y-2 border-b px-4 py-3.5 last:border-b-0 ${candidate.viewed ? "bg-primary/5" : ""}`}
              >
                <Link
                  to="/staff/candidates/$candidateId"
                  params={{ candidateId: candidate.candidateId }}
                  search={{ fromFolder: folderId }}
                  className="min-w-40 flex-1 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span className="block text-sm font-semibold hover:underline">{name}</span>
                  <span className="block text-xs text-muted-foreground">Candidate Pool</span>
                </Link>
                {candidate.viewed && (
                  <Badge variant="outline">
                    <Eye aria-hidden="true" className="mr-1 size-3" /> Viewed
                  </Badge>
                )}
                {!candidate.doNotContact && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => onAdd(candidate.candidateId, name)}
                  >
                    Add to vacancy
                  </Button>
                )}
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-label={`Remove ${name} from folder`}
                  disabled={removing !== null}
                  onClick={() => void onRemove(candidate.candidateId)}
                >
                  Remove
                </Button>
              </li>
            );
          })}
          {visible.map((application) => (
            <li key={application.applicationId} className="border-b last:border-b-0">
              <Link
                to="/staff/candidates/$candidateId"
                params={{ candidateId: application.candidateId }}
                search={{ fromFolder: folderId }}
                hash="section=applications"
                className={`flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3.5 hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${application.viewed ? "bg-primary/5" : ""}`}
              >
                <span className="min-w-40 flex-1">
                  <span className="block text-sm font-semibold">
                    {application.firstName} {application.lastName}
                  </span>
                  <span className="block text-xs text-muted-foreground">
                    {application.vacancyTitle} · {application.referenceId}
                  </span>
                </span>
                {application.viewed && (
                  <Badge variant="outline">
                    <Eye aria-hidden="true" className="mr-1 size-3" /> Viewed
                  </Badge>
                )}
                <StatusBadge status={application.status} />
                <ArrowRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
              </Link>
            </li>
          ))}
        </ul>
      ) : (
        <p className="rounded-xl border bg-card p-6 text-sm text-muted-foreground" role="status">
          No matches in this folder.
        </p>
      )}
    </section>
  );
}
