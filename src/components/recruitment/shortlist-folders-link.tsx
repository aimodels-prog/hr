import { Link } from "@tanstack/react-router";
import { FolderOpen } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useCurrentUser } from "@/lib/auth";

export function ShortlistFoldersLink() {
  const user = useCurrentUser();
  if (!user.can("recruitment:manage_candidates")) return null;
  return (
    <Button asChild variant="outline">
      <Link to="/staff/shortlist-folders" search={{}}>
        <FolderOpen aria-hidden="true" className="size-4" /> Shortlist Folders
      </Link>
    </Button>
  );
}
