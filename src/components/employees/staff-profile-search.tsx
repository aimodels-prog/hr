import { useMemo, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { ArrowUpRight, Search, UserRound } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { useCurrentUser } from "@/lib/auth";
import { EmployeeService } from "@/lib/data/employee-service";

export function StaffProfileSearch() {
  const user = useCurrentUser();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const service = useMemo(() => new EmployeeService(), []);
  if (
    !user.can("employee:view_directory") ||
    !["HR", "Super Admin", "Line Manager"].includes(user.activeRole)
  )
    return null;
  const employees = open
    ? service
        .getEmployees(user.getActorContext())
        .filter(
          (person) =>
            !person.archivedAt && person.status !== "Inactive" && person.status !== "Archived",
        )
        .sort((a, b) => a.legalName.localeCompare(b.legalName))
    : [];
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="outline" size="sm" aria-label="Find staff" className="gap-2">
          <Search className="size-4" aria-hidden="true" />{" "}
          <span className="hidden sm:inline">Find staff</span>
        </Button>
      </DialogTrigger>
      <DialogContent className="gap-3 p-4 sm:p-5">
        <DialogTitle>Find a staff profile</DialogTitle>
        <DialogDescription className="sr-only">
          Search by name, work email or position, then select a profile.
        </DialogDescription>
        <Command className="rounded-lg border">
          <CommandInput placeholder="Name, work email or position" aria-label="Search staff" />
          <CommandList>
            <CommandEmpty>No matching staff.</CommandEmpty>
            <CommandGroup heading="Staff profiles">
              {employees.map((person) => (
                <CommandItem
                  key={person.id}
                  value={person.id}
                  keywords={[
                    person.legalName,
                    person.preferredName,
                    person.workEmail,
                    person.position,
                  ]}
                  onSelect={() => {
                    setOpen(false);
                    void navigate({
                      to: "/staff/employees/$employeeId",
                      params: { employeeId: person.id },
                      search: {},
                    });
                  }}
                  className="cursor-pointer px-3 py-2.5"
                >
                  <UserRound className="text-primary" aria-hidden="true" />
                  <span className="min-w-0 flex-1">
                    <span className="block font-medium">{person.legalName}</span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {person.position || person.workEmail}
                    </span>
                  </span>
                  <ArrowUpRight aria-hidden="true" />
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </DialogContent>
    </Dialog>
  );
}
