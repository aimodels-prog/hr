import { useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { BriefcaseBusiness, FolderPlus } from "lucide-react";
import { useState } from "react";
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
import { SearchableSelect } from "@/components/ui/searchable-select";
import {
  ShortlistFolderDialog,
  type ShortlistFolder,
} from "@/components/recruitment/shortlist-folder-dialog";
import { useCurrentUser } from "@/lib/auth";
import {
  addPoolCandidateToVacancyFn,
  createShortlistFolderFn,
  getShortlistFoldersFn,
  getVacanciesForPoolCandidateFn,
  setPoolCandidateFolderMembershipFn,
} from "@/lib/server-functions/candidate.server";

export type PoolAction = "vacancy" | "folder";
export type PoolActionTarget = { id: string; name: string; action: PoolAction };

export function CandidatePoolActionButtons({
  onAction,
}: {
  onAction: (action: PoolAction) => void;
}) {
  return (
    <div className="flex flex-wrap gap-1.5">
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={(event) => {
          event.stopPropagation();
          onAction("vacancy");
        }}
      >
        <BriefcaseBusiness aria-hidden="true" className="size-3.5" /> Add to vacancy
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        onClick={(event) => {
          event.stopPropagation();
          onAction("folder");
        }}
      >
        <FolderPlus aria-hidden="true" className="size-3.5" /> Save to folder
      </Button>
    </div>
  );
}

export function CandidatePoolActionDialog({
  target,
  onClose,
  onAdded,
}: {
  target: PoolActionTarget;
  onClose: () => void;
  onAdded?: () => void;
}) {
  return target.action === "folder" ? (
    <PoolFolderDialog target={target} onClose={onClose} />
  ) : (
    <PoolVacancyDialog target={target} onClose={onClose} {...(onAdded ? { onAdded } : {})} />
  );
}

function useRecruitmentActor() {
  const user = useCurrentUser();
  return {
    actorId: user.userId,
    activeRole: user.activeRole,
    ...(user.workspaceEmail ? { actorEmail: user.workspaceEmail } : {}),
  };
}

function PoolFolderDialog({ target, onClose }: { target: PoolActionTarget; onClose: () => void }) {
  const actor = useRecruitmentActor();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const key = ["shortlist-folder-options", actor.actorId, actor.activeRole] as const;
  const options = useQuery({
    queryKey: key,
    queryFn: () => getShortlistFoldersFn({ data: actor }),
  });
  return (
    <ShortlistFolderDialog
      candidateName={target.name}
      poolSave
      folders={options.data ?? []}
      loading={options.isPending}
      folderLoadError={options.isError}
      onRetry={() => void options.refetch()}
      onCreate={async (name) => {
        const created = await createShortlistFolderFn({ data: { actor, name } });
        queryClient.setQueryData<ShortlistFolder[]>(key, (previous) =>
          [...(previous ?? []), created].sort((a, b) => a.name.localeCompare(b.name)),
        );
        void queryClient.invalidateQueries({ queryKey: ["shortlist-folder-overview"] });
        return created;
      }}
      onChoose={async (folder) => {
        await setPoolCandidateFolderMembershipFn({
          data: { actor, candidateId: target.id, folderId: folder.id, action: "save" },
        });
        void queryClient.invalidateQueries({ queryKey: ["shortlist-folder-overview"] });
        onClose();
        toast.success(`Saved to ${folder.name}.`, {
          action: {
            label: "Open folder",
            onClick: () =>
              void navigate({ to: "/staff/shortlist-folders", search: { folder: folder.id } }),
          },
        });
      }}
      onClose={onClose}
    />
  );
}

function PoolVacancyDialog({
  target,
  onClose,
  onAdded,
}: {
  target: PoolActionTarget;
  onClose: () => void;
  onAdded?: () => void;
}) {
  const actor = useRecruitmentActor();
  const queryClient = useQueryClient();
  const key = ["recruitment-pool-vacancies", actor.actorId, actor.activeRole, target.id] as const;
  const options = useQuery({
    queryKey: key,
    queryFn: () => getVacanciesForPoolCandidateFn({ data: { actor, candidateId: target.id } }),
  });
  const [vacancyId, setVacancyId] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [chosen] = (options.data?.vacancies ?? []).filter(
    (vacancy) => vacancy.id === vacancyId && !vacancy.existingApplicationId,
  );
  async function add() {
    if (!chosen || saving) return;
    setSaving(true);
    setError("");
    try {
      const result = await addPoolCandidateToVacancyFn({
        data: { actor, candidateId: target.id, vacancyId: chosen.id },
      });
      void queryClient.invalidateQueries({ queryKey: key });
      toast.success(
        result.alreadyAdded
          ? `Already added to ${result.vacancyTitle}.`
          : `Added to ${result.vacancyTitle}.`,
      );
      onAdded?.();
      onClose();
    } catch (error) {
      setError(error instanceof Error ? error.message : "The candidate could not be added.");
    } finally {
      setSaving(false);
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Add to vacancy</DialogTitle>
          <DialogDescription>
            Choose an open role for {target.name}. The CV already on file will be used.
          </DialogDescription>
        </DialogHeader>
        {options.isPending ? (
          <p className="text-sm text-muted-foreground" role="status">
            Loading vacancies…
          </p>
        ) : options.isError ? (
          <Button type="button" variant="outline" size="sm" onClick={() => void options.refetch()}>
            Retry loading vacancies
          </Button>
        ) : options.data.reason ? (
          <p className="text-sm text-muted-foreground">{options.data.reason}</p>
        ) : options.data.vacancies.length ? (
          <SearchableSelect
            aria-label="Open vacancy"
            placeholder="Select a vacancy"
            searchPlaceholder="Search open vacancies…"
            value={vacancyId}
            onValueChange={setVacancyId}
            disabled={saving}
            options={options.data.vacancies.map((vacancy) => ({
              value: vacancy.id,
              label: [
                vacancy.title,
                vacancy.location,
                vacancy.existingApplicationId ? "Already added" : null,
              ]
                .filter(Boolean)
                .join(" · "),
              disabled: Boolean(vacancy.existingApplicationId),
            }))}
          />
        ) : (
          <p className="text-sm text-muted-foreground">There are no open vacancies.</p>
        )}
        {error && (
          <p className="text-sm text-destructive" role="alert">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button type="button" disabled={!chosen || saving} onClick={() => void add()}>
            Add candidate
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
