import { SearchableSelect } from "@/components/ui/searchable-select";
import { COUNTRY_OPTIONS, locationCountryCode } from "@/lib/recruitment/countries";
import { CvZipDownload } from "@/components/candidates/cv-zip-download";
import { ExportMenu } from "@/components/ui/export-menu";
import { downloadCsvExport, type ExportFormat } from "@/lib/data/excel-export";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useState, useMemo } from "react";
import {
  Search,
  Filter,
  User,
  AlertTriangle,
  ShieldAlert,
  Archive,
  Upload,
  LayoutGrid,
  List,
} from "lucide-react";

import { CandidateKanban } from "@/components/candidates/candidate-kanban";
import { CandidateRemarkInline } from "@/components/recruitment/candidate-remark-dialog";
import {
  CandidatePoolActionButtons,
  CandidatePoolActionDialog,
  type PoolActionTarget,
} from "@/components/recruitment/candidate-pool-actions";
import { ShortlistFoldersLink } from "@/components/recruitment/shortlist-folders-link";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { CandidateService } from "@/lib/data/candidate-service";
import { applicationList } from "@/lib/recruitment/application-lists";
import { CandidatePoolService } from "@/lib/data/candidate-pool-service";
import { VacancyService } from "@/lib/data/vacancy-service";
import { EmployeeService } from "@/lib/data/employee-service";
import { getProjectRepository } from "@/lib/data/master-data";
import type { Candidate } from "@/lib/data/types";
import { RequirePermission, useCurrentUser } from "@/lib/auth";
import { toast } from "sonner";

function recommenderKey(recommendation: {
  recommenderEmail: string;
  recommenderPhone?: string | undefined;
  recommenderName: string;
}) {
  return (
    recommendation.recommenderEmail.trim().toLowerCase() ||
    recommendation.recommenderPhone?.replace(/\D/g, "") ||
    recommendation.recommenderName.trim().toLowerCase()
  );
}

export const Route = createFileRoute("/staff/candidates/")({
  component: CandidatesIndexWrapper,
});

function CandidatesIndexWrapper() {
  return (
    <RequirePermission permission="recruitment:view_candidates" resourceName="Candidate Database">
      <CandidatesIndex />
    </RequirePermission>
  );
}

function CandidatesIndex() {
  const navigate = useNavigate();
  const currentUser = useCurrentUser();
  const [candidateService] = useState(() => new CandidateService());
  const [candidatePoolService] = useState(() => new CandidatePoolService());
  const [vacancyService] = useState(() => new VacancyService());
  const [empService] = useState(() => new EmployeeService());
  const [refreshKey, setRefreshKey] = useState(0);
  const [poolAction, setPoolAction] = useState<PoolActionTarget | null>(null);
  const renderPoolActions = (candidate: Candidate) =>
    currentUser.can("recruitment:manage_candidates") &&
    !candidate.doNotContact &&
    !candidate.mergedIntoId &&
    !["Archived", "Withdrawn", "Hired"].includes(candidate.stage) ? (
      <CandidatePoolActionButtons
        onAction={(action) =>
          setPoolAction({
            id: candidate.id,
            name: `${candidate.firstName} ${candidate.lastName}`,
            action,
          })
        }
      />
    ) : null;

  const candidatesWithApps = useMemo(
    () => candidateService.getDetailedCandidates(currentUser.getActorContext()),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [candidateService, currentUser, refreshKey],
  );
  const vacancies = useMemo(() => vacancyService.getVacancyRepository().list(), [vacancyService]);
  const projects = useMemo(() => getProjectRepository().list(), []);
  const projectNameById = useMemo(() => new Map(projects.map((p) => [p.id, p.name])), [projects]);
  const userById = useMemo(
    () =>
      new Map(empService.getUsers(currentUser.getActorContext()).map((u) => [u.id, u.displayName])),
    [empService, currentUser],
  );
  const userSearchLabelById = useMemo(
    () =>
      new Map(
        empService
          .getUsers(currentUser.getActorContext())
          .map((u) => [u.id, `${u.displayName} · ${u.workspaceEmail}`]),
      ),
    [empService, currentUser],
  );

  const sources = useMemo(
    () =>
      Array.from(
        new Set(candidatesWithApps.map((c) => c.source).filter(Boolean)),
      ).sort() as string[],
    [candidatesWithApps],
  );
  const positions = useMemo(
    () =>
      Array.from(
        new Set(candidatesWithApps.map((candidate) => candidate.currentTitle).filter(Boolean)),
      ).sort() as string[],
    [candidatesWithApps],
  );
  const talentPools = useMemo(
    () =>
      Array.from(
        new Set(candidatesWithApps.flatMap((candidate) => candidate.talentPools || [])),
      ).sort(),
    [candidatesWithApps],
  );
  const nationalities = useMemo(
    () =>
      Array.from(
        new Set(candidatesWithApps.map((candidate) => candidate.nationality).filter(Boolean)),
      ).sort() as string[],
    [candidatesWithApps],
  );
  const visaStatuses = useMemo(
    () =>
      Array.from(
        new Set(candidatesWithApps.map((candidate) => candidate.visaStatus).filter(Boolean)),
      ).sort() as string[],
    [candidatesWithApps],
  );
  const ownerIds = useMemo(
    () =>
      Array.from(
        new Set(candidatesWithApps.map((candidate) => candidate.hrOwnerId).filter(Boolean)),
      ).sort() as string[],
    [candidatesWithApps],
  );
  const recommenders = useMemo(() => {
    const values = new Map<string, string>();
    for (const candidate of candidatesWithApps) {
      for (const recommendation of candidate.recommendations) {
        values.set(
          recommenderKey(recommendation),
          `${recommendation.recommenderName}${recommendation.recommenderCompany ? ` — ${recommendation.recommenderCompany}` : ""}`,
        );
      }
    }
    return Array.from(values.entries()).sort((a, b) => a[1].localeCompare(b[1]));
  }, [candidatesWithApps]);

  const [searchQuery, setSearchQuery] = useState("");
  const [viewMode, setViewMode] = useState<"list" | "board">("list");
  const [stageFilter, setStageFilter] = useState("all");
  const [locationFilter, setLocationFilter] = useState("all");
  const [cityFilter, setCityFilter] = useState("");
  const [projectFilter, setProjectFilter] = useState("all");
  const [sourceFilter, setSourceFilter] = useState("all");
  const [positionFilter, setPositionFilter] = useState("all");
  const [talentPoolFilter, setTalentPoolFilter] = useState("all");
  const [nationalityFilter, setNationalityFilter] = useState("all");
  const [visaFilter, setVisaFilter] = useState("all");
  const [ownerFilter, setOwnerFilter] = useState("all");
  const [recommenderFilter, setRecommenderFilter] = useState("all");
  const [followUpFilter, setFollowUpFilter] = useState("all");
  const [lastContactFilter, setLastContactFilter] = useState("all");
  const [minimumExperience, setMinimumExperience] = useState("");
  const [maximumExperience, setMaximumExperience] = useState("");
  const [minimumScore, setMinimumScore] = useState("");
  const [showMoreFilters, setShowMoreFilters] = useState(false);
  const [myCandidatesOnly, setMyCandidatesOnly] = useState(false);
  const [hideDoNotContact, setHideDoNotContact] = useState(false);
  const interviewRecommendations = candidatePoolService.getAllInterviewRecommendations(
    currentUser.getActorContext(),
  );
  const recommendationStatusesByApplication = new Map<string, string[]>();
  for (const recommendation of interviewRecommendations) {
    const statuses = recommendationStatusesByApplication.get(recommendation.applicationId) ?? [];
    statuses.push(recommendation.status);
    recommendationStatusesByApplication.set(recommendation.applicationId, statuses);
  }
  const listForApplication = (
    application: (typeof candidatesWithApps)[number]["applications"][number],
  ) =>
    applicationList(
      application.status,
      recommendationStatusesByApplication.get(application.id) ?? [],
    );
  const selectedForInterview = new Set(
    candidatesWithApps
      .filter((candidate) =>
        candidate.applications.some(
          (application) => listForApplication(application) === "interview",
        ),
      )
      .map((candidate) => candidate.id),
  );
  const shortlistedCandidates = new Set(
    candidatesWithApps
      .filter(
        (candidate) =>
          candidate.applications.some(
            (application) => listForApplication(application) === "shortlisted",
          ) ||
          (candidate.stage === "Shortlisted" && !selectedForInterview.has(candidate.id)),
      )
      .map((candidate) => candidate.id),
  );

  const [archiveTarget, setArchiveTarget] = useState<{ id: string; name: string } | null>(null);

  const handleStageChange = async (candidateId: string, newStage: Candidate["stage"]) => {
    try {
      await candidateService.updateCandidateStageAsync(
        candidateId,
        newStage,
        currentUser.getActorContext(),
      );
      setRefreshKey((k) => k + 1);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to update candidate stage");
    }
  };

  const confirmArchiveCandidate = async () => {
    if (!archiveTarget) return;
    try {
      await candidateService.updateCandidateStageAsync(
        archiveTarget.id,
        "Archived",
        currentUser.getActorContext(),
      );
      toast.success(`${archiveTarget.name} archived`);
      setRefreshKey((k) => k + 1);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to archive candidate");
    } finally {
      setArchiveTarget(null);
    }
  };

  const filteredCandidates = candidatesWithApps.filter((candidate) => {
    const matchesSearch =
      `${candidate.firstName} ${candidate.lastName} ${candidate.email} ${candidate.currentTitle || ""}`
        .toLowerCase()
        .includes(searchQuery.toLowerCase());

    const matchesStage =
      stageFilter === "all" ||
      (stageFilter === "selected-for-interview"
        ? selectedForInterview.has(candidate.id)
        : stageFilter === "Shortlisted"
          ? shortlistedCandidates.has(candidate.id)
          : candidate.stage === stageFilter);
    const matchesLocation =
      (locationFilter === "all" || locationCountryCode(candidate.location) === locationFilter) &&
      (!cityFilter.trim() ||
        candidate.location.toLocaleLowerCase().includes(cityFilter.trim().toLocaleLowerCase()));
    const matchesProject = projectFilter === "all" || candidate.projectId === projectFilter;
    const matchesSource = sourceFilter === "all" || candidate.source === sourceFilter;
    const matchesPosition = positionFilter === "all" || candidate.currentTitle === positionFilter;
    const matchesTalentPool =
      talentPoolFilter === "all" || candidate.talentPools?.includes(talentPoolFilter);
    const matchesNationality =
      nationalityFilter === "all" || candidate.nationality === nationalityFilter;
    const matchesVisa = visaFilter === "all" || candidate.visaStatus === visaFilter;
    const matchesSelectedOwner =
      ownerFilter === "all"
        ? true
        : ownerFilter === "unassigned"
          ? !candidate.hrOwnerId
          : candidate.hrOwnerId === ownerFilter;
    const matchesOwner =
      matchesSelectedOwner && (!myCandidatesOnly || candidate.hrOwnerId === currentUser.userId);
    const matchesRecommender =
      recommenderFilter === "all" ||
      candidate.recommendations.some(
        (recommendation) => recommenderKey(recommendation) === recommenderFilter,
      );
    const minimumYears = minimumExperience === "" ? null : Number(minimumExperience);
    const maximumYears = maximumExperience === "" ? null : Number(maximumExperience);
    const matchesExperience =
      (minimumYears === null || candidate.yearsOfExperience >= minimumYears) &&
      (maximumYears === null || candidate.yearsOfExperience <= maximumYears);
    const parsedScore = Number.parseFloat(candidate.aiScoreRange || "");
    const matchesScore =
      minimumScore === "" || (Number.isFinite(parsedScore) && parsedScore >= Number(minimumScore));
    const latestContact = candidate.contacts[0];
    const followUpDate = latestContact?.nextFollowUpDate
      ? new Date(latestContact.nextFollowUpDate)
      : null;
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const matchesFollowUp =
      followUpFilter === "all" ||
      (followUpFilter === "none" && !followUpDate) ||
      (followUpFilter === "overdue" && !!followUpDate && followUpDate < todayStart) ||
      (followUpFilter === "due" &&
        !!followUpDate &&
        followUpDate.toDateString() === todayStart.toDateString()) ||
      (followUpFilter === "upcoming" && !!followUpDate && followUpDate > todayStart);
    const lastContactTime = candidate.lastContactAt
      ? new Date(candidate.lastContactAt).getTime()
      : null;
    const lastContactDays = Number(lastContactFilter);
    const matchesLastContact =
      lastContactFilter === "all" ||
      (lastContactFilter === "never" && lastContactTime === null) ||
      (Number.isFinite(lastContactDays) &&
        lastContactTime !== null &&
        Date.now() - lastContactTime <= lastContactDays * 24 * 60 * 60 * 1000);
    const matchesDnc = !hideDoNotContact || !candidate.doNotContact;

    return (
      matchesSearch &&
      matchesStage &&
      matchesLocation &&
      matchesProject &&
      matchesSource &&
      matchesPosition &&
      matchesTalentPool &&
      matchesNationality &&
      matchesVisa &&
      matchesOwner &&
      matchesRecommender &&
      matchesExperience &&
      matchesScore &&
      matchesFollowUp &&
      matchesLastContact &&
      matchesDnc
    );
  });

  const hiddenFilterCount = [
    locationFilter !== "all",
    Boolean(cityFilter.trim()),
    projectFilter !== "all",
    sourceFilter !== "all",
    positionFilter !== "all",
    talentPoolFilter !== "all",
    nationalityFilter !== "all",
    visaFilter !== "all",
    ownerFilter !== "all",
    recommenderFilter !== "all",
    followUpFilter !== "all",
    lastContactFilter !== "all",
    Boolean(minimumExperience),
    Boolean(maximumExperience),
    Boolean(minimumScore),
    myCandidatesOnly,
    hideDoNotContact,
  ].filter(Boolean).length;
  const hasActiveFilters = Boolean(
    searchQuery.trim() || stageFilter !== "all" || hiddenFilterCount,
  );

  const clearFilters = () => {
    setSearchQuery("");
    setStageFilter("all");
    setLocationFilter("all");
    setCityFilter("");
    setProjectFilter("all");
    setSourceFilter("all");
    setPositionFilter("all");
    setTalentPoolFilter("all");
    setNationalityFilter("all");
    setVisaFilter("all");
    setOwnerFilter("all");
    setRecommenderFilter("all");
    setFollowUpFilter("all");
    setLastContactFilter("all");
    setMinimumExperience("");
    setMaximumExperience("");
    setMinimumScore("");
    setMyCandidatesOnly(false);
    setHideDoNotContact(false);
  };

  const exportCsv = async (format: ExportFormat) => {
    let csvContent: string;
    try {
      csvContent = await candidateService.exportCandidatesAsync(
        filteredCandidates.map((c) => c.id),
        currentUser.getActorContext(),
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to export candidates");
      return;
    }

    await downloadCsvExport(
      csvContent,
      `candidates_export_${new Date().toISOString().slice(0, 10)}.csv`,
      format,
    );
  };

  return (
    <div className="flex h-full flex-col gap-6 p-3 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-semibold">Candidate Pool</h1>
          <p className="text-sm text-muted-foreground">
            One profile for every candidate, with every CV, application and recruitment activity
            connected.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <ShortlistFoldersLink />
          <ToggleGroup
            type="single"
            value={viewMode}
            onValueChange={(v) => v && setViewMode(v as "list" | "board")}
          >
            <ToggleGroupItem value="list" aria-label="List view">
              <List className="h-4 w-4" />
            </ToggleGroupItem>
            <ToggleGroupItem value="board" aria-label="Board view">
              <LayoutGrid className="h-4 w-4" />
            </ToggleGroupItem>
          </ToggleGroup>
          <ExportMenu onExport={exportCsv} />
          <CvZipDownload candidateIds={filteredCandidates.map((candidate) => candidate.id)} />
          <Button variant="outline" asChild>
            <Link to="/staff/candidates/intake">
              <Upload className="mr-2 h-4 w-4" /> Add Direct CV
            </Link>
          </Button>
          <Button asChild>
            <Link to="/staff/candidates/recommend">Add Recommended Candidate</Link>
          </Button>
        </div>
      </div>

      <nav aria-label="Candidate lists" className="grid gap-2 sm:grid-cols-3">
        {(
          [
            { value: "all", label: "All candidates", count: candidatesWithApps.length },
            { value: "Shortlisted", label: "Shortlisted", count: shortlistedCandidates.size },
            {
              value: "selected-for-interview",
              label: "Selected for interview",
              count: selectedForInterview.size,
            },
          ] as const
        ).map((item) => (
          <button
            key={item.value}
            type="button"
            aria-current={stageFilter === item.value ? "page" : undefined}
            onClick={() => setStageFilter(item.value)}
            className={`rounded-xl border bg-card p-4 text-left transition-colors hover:border-primary/60 ${stageFilter === item.value ? "border-primary bg-primary/5" : ""}`}
          >
            <span className="block text-sm font-medium">{item.label}</span>
            <span className="mt-1 block text-2xl font-semibold tabular-nums">{item.count}</span>
          </button>
        ))}
      </nav>

      <div className="flex flex-wrap gap-4 rounded-xl border bg-card p-4 shadow-sm">
        <div className="relative flex-1 min-w-[250px]">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            placeholder="Search by name, email, title..."
            className="pl-9 bg-background"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
        </div>

        <Select value={stageFilter} onValueChange={setStageFilter}>
          <SelectTrigger className="w-[180px] bg-background">
            <SelectValue placeholder="Stage" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All Stages</SelectItem>
            <SelectItem value="Sourced">Sourced</SelectItem>
            <SelectItem value="Applied">Applied</SelectItem>
            <SelectItem value="Screened">Screened</SelectItem>
            <SelectItem value="Shortlisted">Shortlisted</SelectItem>
            <SelectItem value="selected-for-interview">Selected for interview</SelectItem>
            <SelectItem value="Interview">Interview</SelectItem>
            <SelectItem value="Offer">Offer</SelectItem>
            <SelectItem value="On Hold">On Hold</SelectItem>
            <SelectItem value="Not Selected">Not Selected</SelectItem>
            <SelectItem value="Withdrawn">Withdrawn</SelectItem>
            <SelectItem value="Hired">Hired</SelectItem>
            <SelectItem value="Archived">Archived</SelectItem>
          </SelectContent>
        </Select>

        <Button
          type="button"
          variant={showMoreFilters ? "secondary" : "outline"}
          onClick={() => setShowMoreFilters((value) => !value)}
          aria-expanded={showMoreFilters}
          aria-controls="candidate-extra-filters"
        >
          <Filter className="mr-2 h-4 w-4" /> More filters
          {hiddenFilterCount > 0 && <span className="ml-1">({hiddenFilterCount})</span>}
        </Button>
        {hasActiveFilters && (
          <Button type="button" variant="ghost" onClick={clearFilters}>
            Clear filters
          </Button>
        )}

        {showMoreFilters && (
          <div
            id="candidate-extra-filters"
            className="grid w-full grid-cols-1 gap-3 border-t pt-4 sm:grid-cols-2 lg:grid-cols-4"
          >
            <Select value={projectFilter} onValueChange={setProjectFilter}>
              <SelectTrigger className="bg-background">
                <SelectValue placeholder="Project" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Projects</SelectItem>
                {projects.map((p) => (
                  <SelectItem key={p.id} value={p.id}>
                    {p.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <SearchableSelect
              value={locationFilter}
              onValueChange={setLocationFilter}
              options={[{ value: "all", label: "All countries" }, ...COUNTRY_OPTIONS]}
              placeholder="All countries"
              searchPlaceholder="Search countries"
            />
            <Input
              value={cityFilter}
              onChange={(event) => setCityFilter(event.target.value)}
              placeholder="Search city or region"
              aria-label="Search city or region"
            />
            <Select value={sourceFilter} onValueChange={setSourceFilter}>
              <SelectTrigger className="bg-background">
                <SelectValue placeholder="Source" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Sources</SelectItem>
                {sources.map((src) => (
                  <SelectItem key={src} value={src}>
                    {src}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <label className="flex min-h-10 items-center gap-2 rounded-md border bg-background px-3 text-sm">
              <Checkbox
                checked={myCandidatesOnly}
                onCheckedChange={(v) => setMyCandidatesOnly(v === true)}
              />
              My candidates
            </label>
            <label className="flex min-h-10 items-center gap-2 rounded-md border bg-background px-3 text-sm">
              <Checkbox
                checked={hideDoNotContact}
                onCheckedChange={(v) => setHideDoNotContact(v === true)}
              />
              Hide Do Not Contact
            </label>
            <Select value={positionFilter} onValueChange={setPositionFilter}>
              <SelectTrigger>
                <SelectValue placeholder="Position" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Positions</SelectItem>
                {positions.map((position) => (
                  <SelectItem key={position} value={position}>
                    {position}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={talentPoolFilter} onValueChange={setTalentPoolFilter}>
              <SelectTrigger>
                <SelectValue placeholder="Talent pool" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Talent Pools</SelectItem>
                {talentPools.map((pool) => (
                  <SelectItem key={pool} value={pool}>
                    {pool}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={nationalityFilter} onValueChange={setNationalityFilter}>
              <SelectTrigger>
                <SelectValue placeholder="Nationality" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Nationalities</SelectItem>
                {nationalities.map((nationality) => (
                  <SelectItem key={nationality} value={nationality}>
                    {nationality}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={visaFilter} onValueChange={setVisaFilter}>
              <SelectTrigger>
                <SelectValue placeholder="Visa status" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Visa Statuses</SelectItem>
                {visaStatuses.map((status) => (
                  <SelectItem key={status} value={status}>
                    {status}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <SearchableSelect
              value={ownerFilter}
              onValueChange={setOwnerFilter}
              placeholder={"HR owner"}
              options={[
                { value: "all", label: "All HR Owners" },
                { value: "unassigned", label: "Unassigned" },
                ...ownerIds.map((id) => ({
                  value: id,
                  label: userSearchLabelById.get(id) || "Unknown user",
                })),
              ]}
            />
            <SearchableSelect
              value={recommenderFilter}
              onValueChange={setRecommenderFilter}
              placeholder={"Recommender"}
              options={[
                { value: "all", label: "All Recommenders" },
                ...recommenders.map(([email, label]) => ({ value: email, label: label })),
              ]}
            />
            <Select value={followUpFilter} onValueChange={setFollowUpFilter}>
              <SelectTrigger>
                <SelectValue placeholder="Follow-up" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Follow-ups</SelectItem>
                <SelectItem value="overdue">Overdue</SelectItem>
                <SelectItem value="due">Due Today</SelectItem>
                <SelectItem value="upcoming">Upcoming</SelectItem>
                <SelectItem value="none">No Follow-up</SelectItem>
              </SelectContent>
            </Select>
            <Select value={lastContactFilter} onValueChange={setLastContactFilter}>
              <SelectTrigger>
                <SelectValue placeholder="Last contact" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Any Last Contact</SelectItem>
                <SelectItem value="7">Within 7 Days</SelectItem>
                <SelectItem value="30">Within 30 Days</SelectItem>
                <SelectItem value="90">Within 90 Days</SelectItem>
                <SelectItem value="never">Never Contacted</SelectItem>
              </SelectContent>
            </Select>
            <div className="grid grid-cols-3 gap-2">
              <Input
                type="number"
                min={0}
                placeholder="Min years"
                value={minimumExperience}
                onChange={(event) => setMinimumExperience(event.target.value)}
              />
              <Input
                type="number"
                min={0}
                placeholder="Max years"
                value={maximumExperience}
                onChange={(event) => setMaximumExperience(event.target.value)}
              />
              <Input
                type="number"
                min={0}
                max={100}
                placeholder="Min score"
                value={minimumScore}
                onChange={(event) => setMinimumScore(event.target.value)}
              />
            </div>
          </div>
        )}
      </div>

      <div
        className={`rounded-xl border bg-card shadow-sm overflow-hidden ${viewMode === "board" ? "p-4 bg-transparent border-0" : ""}`}
      >
        {viewMode === "board" ? (
          <CandidateKanban
            candidates={filteredCandidates}
            projectNameById={projectNameById}
            vacancies={vacancies}
            userById={userById}
            onStageChange={handleStageChange}
            onArchive={(c) => setArchiveTarget({ id: c.id, name: `${c.firstName} ${c.lastName}` })}
            canEditRemarks={currentUser.can("recruitment:manage_candidates")}
            renderPoolActions={renderPoolActions}
            onRemarkSaved={async () => {
              await candidateService.hydrateCompatibilityCache(currentUser.getActorContext());
              setRefreshKey((key) => key + 1);
            }}
          />
        ) : (
          <>
            <div className="grid gap-3 p-3 md:hidden">
              {filteredCandidates.length === 0 ? (
                <div className="py-10 text-center text-sm text-muted-foreground">
                  <p>No candidates found matching your criteria.</p>
                  {hasActiveFilters && (
                    <Button type="button" variant="link" onClick={clearFilters}>
                      Clear filters
                    </Button>
                  )}
                </div>
              ) : (
                filteredCandidates.map((candidate) => (
                  <article
                    key={candidate.id}
                    className={`space-y-3 rounded-xl border p-4 ${candidate.firstViewedAt || candidate.applications.some((application) => application.firstCvOpenedAt) ? "border-primary/20 bg-primary/5" : ""}`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <Link
                          to="/staff/candidates/$candidateId"
                          params={{ candidateId: candidate.id }}
                          className="text-base font-semibold text-primary hover:underline"
                        >
                          {candidate.firstName} {candidate.lastName}
                        </Link>
                        <p className="text-sm text-muted-foreground">
                          {candidate.currentTitle || "No title provided"}
                        </p>
                      </div>
                      <div className="flex flex-wrap justify-end gap-1.5">
                        <Badge variant="secondary">{candidate.stage}</Badge>
                        {(candidate.firstViewedAt ||
                          candidate.applications.some(
                            (application) => application.firstCvOpenedAt,
                          )) && <Badge variant="outline">Viewed</Badge>}
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-2 text-xs text-muted-foreground">
                      <span>{candidate.yearsOfExperience} years experience</span>
                      <span aria-hidden="true">&middot;</span>
                      <span>{candidate.applications.length} applications</span>
                      {candidate.location && (
                        <>
                          <span aria-hidden="true">&middot;</span>
                          <span>{candidate.location}</span>
                        </>
                      )}
                    </div>
                    {selectedForInterview.has(candidate.id) && (
                      <Badge variant="outline">Selected for interview</Badge>
                    )}
                    {candidate.doNotContact && (
                      <p className="text-xs font-medium text-destructive">Do not contact</p>
                    )}
                    <CandidateRemarkInline
                      candidate={{
                        id: candidate.id,
                        name: `${candidate.firstName} ${candidate.lastName}`,
                        remarks: candidate.remarks,
                      }}
                      canEdit={currentUser.can("recruitment:manage_candidates")}
                      onSaved={async () => {
                        await candidateService.hydrateCompatibilityCache(
                          currentUser.getActorContext(),
                        );
                        setRefreshKey((key) => key + 1);
                      }}
                    />
                    {renderPoolActions(candidate)}
                    <div className="flex items-center justify-between gap-2 border-t pt-3">
                      <Button asChild size="sm">
                        <Link
                          to="/staff/candidates/$candidateId"
                          params={{ candidateId: candidate.id }}
                        >
                          View candidate
                        </Link>
                      </Button>
                      {candidate.stage !== "Archived" && candidate.stage !== "Hired" && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          onClick={() =>
                            setArchiveTarget({
                              id: candidate.id,
                              name: `${candidate.firstName} ${candidate.lastName}`,
                            })
                          }
                        >
                          Archive
                        </Button>
                      )}
                    </div>
                  </article>
                ))
              )}
            </div>
            <div className="hidden md:block">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Candidate Name</TableHead>
                    <TableHead>Project</TableHead>
                    <TableHead>Stage</TableHead>
                    <TableHead>Experience</TableHead>
                    <TableHead>Active Applications</TableHead>
                    <TableHead>Location</TableHead>
                    <TableHead>Source</TableHead>
                    <TableHead>Owner</TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredCandidates.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={9} className="h-32 text-center text-muted-foreground">
                        <p>No candidates found matching your criteria.</p>
                        {hasActiveFilters && (
                          <Button type="button" variant="link" onClick={clearFilters}>
                            Clear filters
                          </Button>
                        )}
                      </TableCell>
                    </TableRow>
                  ) : (
                    filteredCandidates.map((candidate) => {
                      const viewed = Boolean(
                        candidate.firstViewedAt ||
                        candidate.applications.some((application) => application.firstCvOpenedAt),
                      );
                      const recentApp = [...candidate.applications].sort((a, b) =>
                        b.createdAt.localeCompare(a.createdAt),
                      )[0];
                      const vacancy = recentApp
                        ? vacancies.find((v) => v.id === recentApp.vacancyId)
                        : null;

                      return (
                        <TableRow
                          key={candidate.id}
                          className={`cursor-pointer hover:bg-muted/50 ${candidate.doNotContact ? "bg-red-500/5 hover:bg-red-500/10" : viewed ? "bg-primary/5 hover:bg-primary/10" : ""}`}
                          onClick={() => navigate({ to: `/staff/candidates/${candidate.id}` })}
                        >
                          <TableCell>
                            <div className="flex items-center gap-3">
                              <div className="flex h-10 w-10 items-center justify-center rounded-full bg-primary/10 font-semibold text-primary">
                                {candidate.firstName[0]}
                                {candidate.lastName[0]}
                              </div>
                              <div>
                                <div className="font-medium flex items-center gap-2">
                                  <Link
                                    to="/staff/candidates/$candidateId"
                                    params={{ candidateId: candidate.id }}
                                    onClick={(event) => event.stopPropagation()}
                                    className="rounded-sm text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                  >
                                    {candidate.firstName} {candidate.lastName}
                                  </Link>
                                  {viewed && <Badge variant="outline">Viewed</Badge>}
                                  {selectedForInterview.has(candidate.id) && (
                                    <Badge variant="secondary">Selected for interview</Badge>
                                  )}
                                  {candidate.doNotContact && (
                                    <span title="Do Not Contact">
                                      <ShieldAlert className="h-4 w-4 text-destructive" />
                                    </span>
                                  )}
                                </div>
                                <div className="text-xs text-muted-foreground">
                                  {candidate.currentTitle || "No title provided"}
                                </div>
                                <div className="max-w-[280px]">
                                  <CandidateRemarkInline
                                    candidate={{
                                      id: candidate.id,
                                      name: `${candidate.firstName} ${candidate.lastName}`,
                                      remarks: candidate.remarks,
                                    }}
                                    canEdit={currentUser.can("recruitment:manage_candidates")}
                                    onSaved={async () => {
                                      await candidateService.hydrateCompatibilityCache(
                                        currentUser.getActorContext(),
                                      );
                                      setRefreshKey((key) => key + 1);
                                    }}
                                  />
                                </div>
                              </div>
                            </div>
                          </TableCell>
                          <TableCell className="text-sm">
                            {candidate.projectId ? (
                              projectNameById.get(candidate.projectId) || "Unknown"
                            ) : (
                              <span className="text-muted-foreground">&mdash;</span>
                            )}
                          </TableCell>
                          <TableCell>
                            <Badge
                              variant={
                                candidate.stage === "Hired"
                                  ? "default"
                                  : candidate.stage === "Applied"
                                    ? "secondary"
                                    : candidate.stage === "Archived"
                                      ? "outline"
                                      : "default"
                              }
                            >
                              {candidate.stage}
                            </Badge>
                          </TableCell>
                          <TableCell>{candidate.yearsOfExperience} yrs</TableCell>
                          <TableCell>
                            {candidate.applications.length > 0 ? (
                              <div className="flex flex-col text-sm">
                                <span className="font-medium">
                                  {candidate.applications.length} application(s)
                                </span>
                                {vacancy && (
                                  <span className="text-xs text-muted-foreground truncate max-w-[150px]">
                                    {vacancy.title}
                                  </span>
                                )}
                              </div>
                            ) : (
                              <span className="text-muted-foreground">None</span>
                            )}
                          </TableCell>
                          <TableCell className="text-sm">{candidate.location}</TableCell>
                          <TableCell className="text-sm">{candidate.source || "Unknown"}</TableCell>
                          <TableCell className="text-sm">
                            {candidate.hrOwnerId ? (
                              userById.get(candidate.hrOwnerId) || "Unknown"
                            ) : (
                              <span className="text-muted-foreground">Unassigned</span>
                            )}
                          </TableCell>
                          <TableCell className="text-right">
                            <div className="flex flex-wrap justify-end gap-1">
                              {renderPoolActions(candidate)}
                              {candidate.stage !== "Archived" && candidate.stage !== "Hired" && (
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setArchiveTarget({
                                      id: candidate.id,
                                      name: `${candidate.firstName} ${candidate.lastName}`,
                                    });
                                  }}
                                >
                                  <Archive className="mr-1.5 h-3.5 w-3.5" /> Archive
                                </Button>
                              )}
                            </div>
                          </TableCell>
                        </TableRow>
                      );
                    })
                  )}
                </TableBody>
              </Table>
            </div>
          </>
        )}
      </div>

      {poolAction && (
        <CandidatePoolActionDialog
          key={`${poolAction.id}:${poolAction.action}`}
          target={poolAction}
          onClose={() => setPoolAction(null)}
          onAdded={() => {
            void candidateService
              .hydrateCompatibilityCache(currentUser.getActorContext())
              .then(() => setRefreshKey((key) => key + 1))
              .catch(() => {});
          }}
        />
      )}
      <AlertDialog open={!!archiveTarget} onOpenChange={(open) => !open && setArchiveTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Archive {archiveTarget?.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              They will be removed from active pipelines. This can be reversed later.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={confirmArchiveCandidate}>Archive</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
