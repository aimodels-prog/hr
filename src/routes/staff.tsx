import { useEffect, useState } from "react";
import { createFileRoute, Link, Outlet } from "@tanstack/react-router";
import { ClipboardCheck, Sparkles } from "lucide-react";

import { HrSidebar } from "@/components/hr-sidebar";
import { SidebarSectionsProvider } from "@/components/layout/sidebar-sections-provider";
import { SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar";
import { NotificationDrawer } from "@/components/layout/notification-drawer";
import { ContextualHelpProvider, HelpShortcut, PageTip } from "@/components/help/contextual-help";
import { ApplicationBootScreen } from "@/components/layout/application-boot-screen";
import { DevRoleSwitcher } from "@/components/dev-role-switcher";
import { useCurrentUser } from "@/lib/auth";
import { SettingsService } from "@/lib/data/settings-service";
import { MasterDataService } from "@/lib/data/master-data";
import { EmployeeService } from "@/lib/data/employee-service";
import { type ActorContext } from "@/lib/data/types";
import { StaffModuleLoader } from "@/lib/data/staff-module-loader";
import { hydrateStaffModule } from "@/lib/data/staff-module-hydration";
import { getStaffWorkspaceReferenceDataFn } from "@/lib/server-functions/master-data.server";
import { StaffPageBoundary } from "@/components/layout/staff-data-boundary";
import { StaffDataContext } from "@/components/layout/staff-data-context";
import { Button } from "@/components/ui/button";
import { StaffProfileSearch } from "@/components/employees/staff-profile-search";
import { ApprovalInboxShortcut } from "@/components/requests/approval-inbox-shortcut";

export const Route = createFileRoute("/staff")({
  component: StaffLayout,
});

function isTransientFetchError(error: unknown): boolean {
  return (
    error instanceof TypeError && /failed to fetch|networkerror|load failed/i.test(error.message)
  );
}

async function retryTransientFetch<T>(operation: () => Promise<T>): Promise<T> {
  const maximumAttempts = 3;
  for (let attempt = 1; attempt <= maximumAttempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (!isTransientFetchError(error) || attempt === maximumAttempts) throw error;
      await new Promise<void>((resolve) => setTimeout(resolve, attempt * 300));
    }
  }
  throw new Error("VIA HR could not load organisation data.");
}

function StaffLayout() {
  const { getActorContext } = useCurrentUser();
  const actor = getActorContext();
  // Remount before showing another identity/role: old module responses must never become its cache.
  const scope = JSON.stringify(actor.actor);
  return <StaffWorkspace key={scope} actor={actor} />;
}

function StaffWorkspace({ actor }: { actor: ActorContext }) {
  const { currentEmployee, isDevelopmentPreview } = useCurrentUser();
  const [actorContext] = useState(actor);
  const [settingsService] = useState(() => new SettingsService());
  const [masterDataService] = useState(() => new MasterDataService());
  const [employeeService] = useState(() => new EmployeeService());
  const [moduleLoader, setModuleLoader] = useState<StaffModuleLoader | null>(null);
  const [settings, setSettings] = useState<Awaited<
    ReturnType<SettingsService["getAppSettings"]>
  > | null>(null);
  const [bootstrapError, setBootstrapError] = useState<string | null>(null);
  const [bootstrapAttempt, setBootstrapAttempt] = useState(0);

  // Menus and dialogs render under body, outside the staff workspace.
  useEffect(() => {
    document.body.classList.add("via-hr-portal-theme");
    return () => document.body.classList.remove("via-hr-portal-theme");
  }, []);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    setBootstrapError(null);
    const loader = new StaffModuleLoader((module, canCommit, signal) =>
      hydrateStaffModule(module, actorContext, canCommit, signal),
    );
    const timeout = setTimeout(() => {
      cancelled = true;
      controller.abort();
      setBootstrapError("The workspace took too long to load. Try again.");
    }, 20_000);
    const referenceData = retryTransientFetch(() =>
      getStaffWorkspaceReferenceDataFn({ signal: controller.signal }),
    ).then((snapshot) => {
      if (cancelled) return undefined;
      masterDataService.applyWorkspaceReferenceData(
        snapshot as unknown as Parameters<MasterDataService["applyWorkspaceReferenceData"]>[0],
      );
      return settingsService.applyWorkspaceSettings(snapshot.settings);
    });
    // Fetch both startup datasets together, but map employee project IDs only after reference data is applied.
    const employeeData = retryTransientFetch(async () => {
      if (cancelled) return;
      await employeeService.hydrateCompatibilityCache(
        actorContext,
        async () => Boolean(await referenceData) && !cancelled,
        controller.signal,
      );
    });
    Promise.all([referenceData, employeeData])
      .then(([loadedSettings]) => {
        if (!cancelled && loadedSettings) {
          setSettings(loadedSettings);
          setModuleLoader(loader);
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          cancelled = true;
          controller.abort();
          setBootstrapError(
            error instanceof Error ? error.message : "VIA HR could not load organisation data.",
          );
        }
      })
      .finally(() => clearTimeout(timeout));
    return () => {
      cancelled = true;
      controller.abort();
      clearTimeout(timeout);
      loader.dispose();
    };
  }, [actorContext, bootstrapAttempt, employeeService, masterDataService, settingsService]);

  const setupNeedsAttention =
    currentEmployee?.profileSetupStatus === "In Progress" ||
    currentEmployee?.employmentConfirmationStatus === "Pending HR Review" ||
    currentEmployee?.employmentConfirmationStatus === "Changes Requested";
  const employmentChangesRequested =
    currentEmployee?.employmentConfirmationStatus === "Changes Requested";
  const awaitingEmploymentConfirmation =
    currentEmployee?.employmentConfirmationStatus === "Pending HR Review";
  const employmentNotSubmitted = currentEmployee?.employmentConfirmationStatus === "Not Submitted";
  const employmentConfirmedForWork =
    currentEmployee?.employmentConfirmationStatus === "Confirmed" &&
    ["Active", "Probation", "Notice"].includes(currentEmployee.status);

  if (!settings && bootstrapError) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background p-6">
        <div className="w-full max-w-lg rounded-2xl border bg-card p-8 text-center shadow-sm">
          <h1 className="text-xl font-semibold">Organisation data is unavailable</h1>
          <p className="mt-2 text-sm text-muted-foreground">{bootstrapError}</p>
          <Button className="mt-6" onClick={() => setBootstrapAttempt((value) => value + 1)}>
            Try again
          </Button>
        </div>
      </div>
    );
  }

  if (!settings || !moduleLoader) {
    return <ApplicationBootScreen />;
  }

  return (
    <StaffDataContext.Provider value={moduleLoader}>
      <SidebarProvider className="via-hr-app">
        <ContextualHelpProvider>
          <SidebarSectionsProvider>
            <div className="flex min-h-screen w-full bg-background">
              <HrSidebar />
              <div className="min-w-0 flex flex-1 flex-col">
                <header className="sticky top-0 z-20 flex h-16 items-center gap-3 border-b border-border/60 bg-background/95 px-4 backdrop-blur-xl sm:px-6">
                  <SidebarTrigger className="h-9 w-9 rounded-lg border border-border bg-card shadow-sm" />
                  <StaffProfileSearch />

                  <div className="ml-auto flex items-center gap-2">
                    {isDevelopmentPreview && (
                      <div className="hidden items-center gap-1.5 rounded-full border border-primary/10 bg-primary/5 px-2.5 py-1 text-[10px] font-bold uppercase tracking-[0.12em] text-primary xl:flex">
                        <Sparkles className="h-3 w-3" /> Demo workspace
                      </div>
                    )}
                    <ApprovalInboxShortcut />
                    <HelpShortcut />
                    <NotificationDrawer />
                    <DevRoleSwitcher />
                  </div>
                </header>
                <main className="via-workspace-main flex-1 bg-background p-4 sm:p-6 lg:p-8">
                  {setupNeedsAttention && (
                    <div className="mx-auto mb-5 flex max-w-7xl flex-wrap items-center gap-3 rounded-xl border border-primary/20 bg-primary/5 px-3 py-2.5 sm:px-4">
                      <ClipboardCheck className="size-5 shrink-0 text-primary" aria-hidden="true" />
                      <p className="min-w-0 flex-1 text-sm font-medium">
                        {employmentChangesRequested
                          ? currentEmployee?.employmentReviewNote ||
                            "HR asked you to update your employment details."
                          : awaitingEmploymentConfirmation
                            ? "Your employment details are with HR for review."
                            : employmentNotSubmitted
                              ? "HR needs to confirm your employment details before you can submit leave, travel, timesheets or overtime."
                              : employmentConfirmedForWork
                                ? "You can use your staff tools while you complete the remaining profile items."
                                : "Complete the remaining items in your profile."}
                      </p>
                      <Button asChild size="sm" className="shrink-0">
                        <Link to="/staff/me/onboarding">
                          {employmentChangesRequested ? "Review changes" : "Profile checklist"}
                        </Link>
                      </Button>
                    </div>
                  )}
                  <StaffPageBoundary>
                    <PageTip />
                    <Outlet />
                  </StaffPageBoundary>
                </main>
              </div>
            </div>
          </SidebarSectionsProvider>
        </ContextualHelpProvider>
      </SidebarProvider>
    </StaffDataContext.Provider>
  );
}
