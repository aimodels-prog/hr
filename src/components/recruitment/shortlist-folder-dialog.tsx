import { useState } from "react";
import { Folder, FolderPlus } from "lucide-react";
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
import { SafeForm } from "@/components/ui/safe-form";

export type ShortlistFolder = { id: string; name: string };

export function ShortlistFolderDialog({
  folders,
  candidateName,
  poolSave = false,
  currentFolderId,
  loading,
  folderLoadError,
  onRetry,
  onCreate,
  onChoose,
  onClose,
}: {
  folders: ShortlistFolder[];
  candidateName?: string;
  poolSave?: boolean;
  currentFolderId?: string | undefined;
  loading: boolean;
  folderLoadError: boolean;
  onRetry: () => void;
  onCreate: (name: string) => Promise<ShortlistFolder>;
  onChoose: (folder: ShortlistFolder) => Promise<void>;
  onClose: () => void;
}) {
  const [selected, setSelected] = useState(currentFolderId ?? "");
  const [newFolder, setNewFolder] = useState(!candidateName);
  const [name, setName] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const picked = folders.find((folder) => folder.id === selected);

  async function perform(action: () => Promise<void>) {
    setPending(true);
    setError("");
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The change could not be saved.");
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            {candidateName
              ? poolSave
                ? "Save to folder"
                : currentFolderId
                  ? "Move to folder"
                  : "Shortlist to a folder"
              : "New shortlist folder"}
          </DialogTitle>
          <DialogDescription>
            {candidateName
              ? `Choose a folder for ${candidateName}.`
              : "Folders are shared with your recruitment team."}
          </DialogDescription>
        </DialogHeader>
        {candidateName && (
          <div className="space-y-2">
            {loading ? (
              <p className="text-sm text-muted-foreground" role="status">
                Loading folders…
              </p>
            ) : folderLoadError ? (
              <Button variant="outline" size="sm" onClick={onRetry}>
                Retry loading folders
              </Button>
            ) : folders.length ? (
              <fieldset className="grid max-h-56 gap-1.5 overflow-y-auto p-1">
                <legend className="sr-only">Shortlist folder</legend>
                {folders.map((folder) => (
                  <label
                    key={folder.id}
                    className="flex cursor-pointer items-center gap-2.5 rounded-lg border px-3 py-2 text-sm hover:bg-primary/5 has-checked:border-primary/50 has-checked:bg-primary/5"
                  >
                    <input
                      type="radio"
                      name="shortlist-folder"
                      checked={selected === folder.id}
                      disabled={pending}
                      onChange={() => setSelected(folder.id)}
                      className="accent-primary"
                    />
                    <Folder
                      aria-hidden="true"
                      className="size-4 shrink-0 fill-amber-200/60 text-amber-700"
                    />
                    <span className="min-w-0 break-words">{folder.name}</span>
                  </label>
                ))}
              </fieldset>
            ) : (
              <p className="text-sm text-muted-foreground">
                No folders yet. Create one to get started.
              </p>
            )}
            {!newFolder && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  setError("");
                  setNewFolder(true);
                }}
              >
                <FolderPlus className="size-4" /> New folder
              </Button>
            )}
          </div>
        )}
        {newFolder && (
          <SafeForm
            className="space-y-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (!name.trim() || pending) return;
              return perform(async () => {
                const folder = await onCreate(name.trim());
                if (!candidateName) {
                  onClose();
                  return;
                }
                setSelected(folder.id);
                setName("");
                setNewFolder(false);
              });
            }}
          >
            <Label htmlFor="shortlist-folder-name">Folder name</Label>
            <div className="flex flex-wrap gap-2">
              <Input
                id="shortlist-folder-name"
                className="min-w-40 flex-1"
                maxLength={80}
                required
                value={name}
                disabled={pending}
                onChange={(event) => setName(event.target.value)}
                placeholder="e.g. Finalists"
              />
              <Button type="submit" disabled={!name.trim() || pending}>
                Create folder
              </Button>
            </div>
          </SafeForm>
        )}
        {error && (
          <p className="text-sm text-destructive" role="alert">
            {error}
          </p>
        )}
        {candidateName && (
          <DialogFooter>
            <Button type="button" variant="outline" disabled={pending} onClick={onClose}>
              Cancel
            </Button>
            <Button
              type="button"
              disabled={!picked || pending || picked.id === currentFolderId}
              onClick={() => {
                if (picked) void perform(() => onChoose(picked));
              }}
            >
              {poolSave ? "Save here" : currentFolderId ? "Move to folder" : "Shortlist here"}
            </Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}
