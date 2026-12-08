import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Settings2 } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { useCurrentUser } from "@/lib/auth";
import type { AttendanceLeaderboardSettings as VisibilitySettings } from "@/lib/data/weekly-recognition";
import {
  getLeaderboardSettingsFn,
  saveLeaderboardSettingsFn,
} from "@/lib/server-functions/weekly-recognition.server";

type VisibilityActor = { actorId: string; actorEmail?: string; activeRole: "HR" | "Super Admin" };

function VisibilityForm({
  actor,
  settings,
  people,
  onSaved,
}: {
  actor: VisibilityActor;
  settings: VisibilitySettings;
  people: { id: string; name: string }[];
  onSaved: () => void;
}) {
  const [enabled, setEnabled] = useState(settings.enabled);
  const [hidden, setHidden] = useState(new Set(settings.hiddenEmployeeIds));
  const [search, setSearch] = useState("");
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: () =>
      saveLeaderboardSettingsFn({
        data: { ...actor, enabled, hiddenEmployeeIds: [...hidden], revision: settings.revision },
      }),
    onSuccess: async (saved) => {
      if (!saved.enabled)
        queryClient.setQueriesData({ queryKey: ["attendance-recognition"] }, { scope: "disabled" });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["attendance-recognition"] }),
        queryClient.invalidateQueries({ queryKey: ["leaderboard-visibility"] }),
      ]);
      onSaved();
    },
  });
  const staff = people
    .filter(({ name }) => name.toLowerCase().includes(search.trim().toLowerCase()))
    .sort(
      (a, b) => Number(hidden.has(b.id)) - Number(hidden.has(a.id)) || a.name.localeCompare(b.name),
    );
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        mutation.mutate();
      }}
      className="space-y-4"
    >
      <label className="flex min-h-11 cursor-pointer items-center gap-3 rounded-xl border bg-card px-3 py-2 text-sm font-semibold">
        <input
          type="checkbox"
          className="size-4 accent-primary"
          checked={enabled}
          onChange={(event) => setEnabled(event.target.checked)}
        />
        Show leaderboard and weekly awards
      </label>
      <fieldset className="space-y-2">
        <legend className="text-sm font-semibold">
          Hide from rankings{" "}
          <span className="font-normal text-muted-foreground">· {hidden.size} selected</span>
        </legend>
        <input
          type="search"
          aria-label="Find someone to hide"
          placeholder="Search staff names"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          className="h-10 w-full rounded-lg border bg-background px-3 text-sm"
        />
        <div className="max-h-[38dvh] divide-y overflow-y-auto rounded-xl border bg-card">
          {staff.map((person) => (
            <label
              key={person.id}
              className="flex min-h-10 cursor-pointer items-center gap-3 px-3 text-sm"
            >
              <input
                type="checkbox"
                className="size-4 accent-primary"
                checked={hidden.has(person.id)}
                aria-label={`Hide ${person.name}`}
                onChange={(event) => {
                  const checked = event.target.checked;
                  setHidden((before) => {
                    const next = new Set(before);
                    if (checked) next.add(person.id);
                    else next.delete(person.id);
                    return next;
                  });
                }}
              />
              {person.name}
            </label>
          ))}
          {!staff.length && <p className="p-3 text-sm text-muted-foreground">No matching staff.</p>}
        </div>
      </fieldset>
      {mutation.isError && (
        <p role="alert" className="text-sm text-destructive">
          {mutation.error.message}
        </p>
      )}
      <div className="flex justify-end">
        <button
          type="submit"
          disabled={mutation.isPending}
          className="min-h-10 rounded-lg bg-primary px-4 text-sm font-semibold text-primary-foreground disabled:opacity-60"
        >
          {mutation.isPending ? "Saving…" : "Save visibility"}
        </button>
      </div>
    </form>
  );
}

export function AttendanceLeaderboardSettings({ disabled }: { disabled: boolean }) {
  const user = useCurrentUser();
  const [open, setOpen] = useState(false);
  const activeRole = user.activeRole;
  const canManage = activeRole === "HR" || activeRole === "Super Admin";
  const actor: VisibilityActor | undefined = canManage
    ? {
        actorId: user.id,
        ...(user.workspaceEmail ? { actorEmail: user.workspaceEmail } : {}),
        activeRole,
      }
    : undefined;
  const query = useQuery({
    queryKey: ["leaderboard-visibility", user.id, user.workspaceEmail, user.activeRole],
    queryFn: () => getLeaderboardSettingsFn({ data: actor! }),
    enabled: open && canManage && typeof window !== "undefined",
    staleTime: 0,
  });
  if (!actor) return null;
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <button
          type="button"
          className={
            disabled
              ? "inline-flex min-h-10 items-center gap-2 rounded-lg border bg-card px-3 text-sm font-semibold text-primary"
              : "inline-flex min-h-10 items-center gap-2 rounded-lg border border-white/40 px-3 text-sm font-semibold text-white hover:bg-white/15"
          }
        >
          <Settings2 aria-hidden="true" className="size-4" />
          Leaderboard settings
        </button>
      </DialogTrigger>
      <DialogContent className="w-[calc(100%-1.5rem)] max-w-lg rounded-xl p-4 sm:p-6">
        <DialogHeader className="pr-8 text-left">
          <DialogTitle>Leaderboard settings</DialogTitle>
          <DialogDescription>
            Choose whether staff can see the leaderboard and who appears in it.
          </DialogDescription>
        </DialogHeader>
        {query.isPending && (
          <p role="status" className="text-sm">
            Loading visibility…
          </p>
        )}
        {query.isError && (
          <p role="alert" className="text-sm">
            {query.error.message}
          </p>
        )}
        {query.data && open && (
          <VisibilityForm
            key={query.data.settings.revision}
            actor={actor}
            settings={query.data.settings}
            people={query.data.people}
            onSaved={() => setOpen(false)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
