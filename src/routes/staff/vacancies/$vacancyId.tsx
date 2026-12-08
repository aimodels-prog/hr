import { SafeForm } from "@/components/ui/safe-form";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { createFileRoute, notFound, useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useState, useMemo } from "react";
import { RequirePermission, useCurrentUser } from "@/lib/auth";
import { VacancyService } from "@/lib/data/vacancy-service";
import { vacancyReasonRequired } from "@/lib/data/change-reason-policy";
import { CandidateService } from "@/lib/data/candidate-service";
import { ShortlistService } from "@/lib/data/shortlist-service";
import type {
  CandidateAssessmentBatch,
  CandidateAssessmentInclusion,
  CandidatePreparationRun,
  CandidateScoreRun,
  CandidateVacancyMatch,
  ShortlistOverride,
  ShortlistSnapshot,
  VacancyStatus,
} from "@/lib/data/types";
import { Link } from "@tanstack/react-router";
import { PageHeader } from "@/components/ui/page-header";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  PageSections as Tabs,
  SectionPanel as TabsContent,
  SectionNavigation as TabsList,
  SectionLink as TabsTrigger,
} from "@/components/ui/page-sections";
import { StatusBadge } from "@/components/ui/status-badge";
import { Badge, badgeVariants } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { updateVacancyOpportunitySettingsFn } from "@/lib/server-functions/vacancy.server";
import { skipInterviewToOfferFn } from "@/lib/server-functions/offer.server";
import {
  getCandidatePoolMatchesFn,
  scanCandidatePoolMatchesFn,
} from "@/lib/server-functions/candidate.server";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Slider } from "@/components/ui/slider";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useForm } from "react-hook-form";
import * as z from "zod";
import { zodResolver } from "@hookform/resolvers/zod";
import { toast } from "sonner";
import {
  MapPin,
  Building2,
  Copy,
  PauseCircle,
  PlayCircle,
  XCircle,
  Archive,
  Globe,
  SearchCheck,
  Eye,
  Folder,
} from "lucide-react";
import { AuditViewer } from "@/components/audit-viewer";
import { DecisionPanel } from "@/components/offers/decision-panel";
import { InterviewService } from "@/lib/data/interview-service";
import {
  interviewCalendarNeedsRetry,
  isRealGoogleMeetUrl,
} from "@/lib/data/interview-calendar-status";
import { CandidatePreparationService } from "@/lib/data/candidate-preparation-service";
import { CandidatePoolService } from "@/lib/data/candidate-pool-service";
import { PreliminaryScoreExplanation } from "@/components/recruitment/preliminary-score-explanation";
import { CandidateCvActions } from "@/components/recruitment/candidate-cv-actions";
import { CandidateRemarkInline } from "@/components/recruitment/candidate-remark-dialog";
import { ShortlistFoldersLink } from "@/components/recruitment/shortlist-folders-link";
import {
  ShortlistFolderDialog,
  type ShortlistFolder,
} from "@/components/recruitment/shortlist-folder-dialog";
import { COUNTRY_OPTIONS, locationCountryCode } from "@/lib/recruitment/countries";
import { applicationList } from "@/lib/recruitment/application-lists";
import {
  readCandidateReviewQueue,
  saveCandidateReviewQueue,
} from "@/lib/recruitment/candidate-review-queue";
import {
  setCandidateCvSuitabilityFn,
  declineFirstShortlistFn,
  selectCandidateForInterviewFn,
  unselectCandidateForInterviewFn,
  shortlistCandidateApplicationFn,
  unshortlistCandidateApplicationFn,
  getShortlistFoldersFn,
  createShortlistFolderFn,
  markCandidateViewedFn,
} from "@/lib/server-functions/candidate.server";

export const Route = createFileRoute("/staff/vacancies/$vacancyId")({
  component: VacancyDetailRoute,
});

const transitionSchema = z.object({
  reason: z.string().trim().max(1000),
});

function VacancyDetailRoute() {
  const { vacancyId } = Route.useParams();
  const currentUser = useCurrentUser();
  const navigate = useNavigate();
  const vacancyService = useMemo(() => new VacancyService(), []);
  const candidateService = useMemo(() => new CandidateService(), []);
  const shortlistService = useMemo(() => new ShortlistService(), []);
  const preparationService = useMemo(() => new CandidatePreparationService(), []);
  const poolService = useMemo(() => new CandidatePoolService(), []);
  const interviewService = useMemo(() => new InterviewService(), []);
  const vacancy = vacancyService.getVacancyRepository().getById(vacancyId);
  if (!vacancy) throw notFound();
  const context = currentUser.getActorContext();
  const canManageCandidates = currentUser.can("recruitment:manage_candidates");
  const initialScores = candidateService.getLatestScoresForVacancy(vacancy.id, context);
  const candidates = candidateService.getDetailedCandidates(context);
  const applications = candidateService
    .getApplicationRepository()
    .list()
    .filter((application) => application.vacancyId === vacancy.id);
  const interviews = interviewService.getInterviewsForVacancy(vacancy.id, context);
  const initialShortlist =
    shortlistService.getDraftForVacancy(vacancy.id) ||
    shortlistService.getFinalizedForVacancy(vacancy.id);
  const compulsoryCriteria = vacancy.mandatoryCriteria ?? [];
  const compulsoryCriteriaSet = new Set(
    compulsoryCriteria.map((criterion) => criterion.trim().toLowerCase()),
  );
  const otherRequirements = vacancy.requirements.filter(
    (requirement) => !compulsoryCriteriaSet.has(requirement.trim().toLowerCase()),
  );

  const [activeTab, setActiveTab] = useState("overview");
  const [acceptsInternalApplications, setAcceptsInternalApplications] = useState(
    vacancy.acceptsInternalApplications ?? true,
  );
  const [acceptsEmployeeReferrals, setAcceptsEmployeeReferrals] = useState(
    vacancy.acceptsEmployeeReferrals ?? true,
  );
  const [vacancyVersion, setVacancyVersion] = useState(vacancy.recordVersion);
  const [savingOpportunitySettings, setSavingOpportunitySettings] = useState(false);
  const [transitionDialog, setTransitionDialog] = useState<{
    open: boolean;
    action: string;
    status: VacancyStatus | null;
  }>({ open: false, action: "", status: null });
  const [scores, setScores] = useState<CandidateScoreRun[]>(initialScores);
  const [isPreparing, setIsPreparing] = useState(false);
  const [isAssessing, setIsAssessing] = useState(false);
  const [selectedScore, setSelectedScore] = useState<CandidateScoreRun | null>(null);
  const [preparationRuns, setPreparationRuns] = useState<CandidatePreparationRun[]>(() =>
    preparationService.getRunsForVacancy(vacancy.id, currentUser.getActorContext()),
  );
  const [inclusions, setInclusions] = useState<CandidateAssessmentInclusion[]>(() =>
    preparationService.getInclusions(vacancy.id, currentUser.getActorContext()),
  );
  const [assessmentBatch, setAssessmentBatch] = useState<CandidateAssessmentBatch | undefined>(() =>
    preparationService.getLatestBatch(vacancy.id, currentUser.getActorContext()),
  );
  const assessmentScores = assessmentBatch
    ? scores.filter((score) => assessmentBatch.detailedScoreIds.includes(score.id))
    : scores;
  const [poolDialogOpen, setPoolDialogOpen] = useState(false);
  const [poolCandidateId, setPoolCandidateId] = useState("");
  const [poolCvRecordId, setPoolCvRecordId] = useState("");
  const [poolReason, setPoolReason] = useState("");
  const [addingFromPool, setAddingFromPool] = useState(false);
  const [poolMatches, setPoolMatches] = useState<CandidateVacancyMatch[]>([]);
  const [scanningPool, setScanningPool] = useState(false);
  const [editingAssessmentGroup, setEditingAssessmentGroup] = useState(false);
  const [assessmentSelection, setAssessmentSelection] = useState<Set<string>>(
    () => new Set(assessmentBatch?.selectedCandidateIds || []),
  );
  const [assessmentChangeReason, setAssessmentChangeReason] = useState("");
  const [reviewSearch, setReviewSearch] = useState("");
  const [reviewFilter, setReviewFilter] = useState<"active" | "recommended" | "not-suitable">(
    "active",
  );
  const [rejectCandidateId, setRejectCandidateId] = useState<string | null>(null);
  const [rejectionRemark, setRejectionRemark] = useState("");
  const [savingSuitability, setSavingSuitability] = useState(false);
  const [declineShortlistCandidateId, setDeclineShortlistCandidateId] = useState<string | null>(
    null,
  );
  const [declineShortlistRemark, setDeclineShortlistRemark] = useState("");
  const [decliningShortlist, setDecliningShortlist] = useState(false);
  const [contactCandidateId, setContactCandidateId] = useState<string | null>(null);
  const [contactChannel, setContactChannel] = useState<"Phone" | "In-Person">("Phone");
  const [contactOutcome, setContactOutcome] = useState<
    "Interested" | "Not Interested" | "Follow-up Required" | "Interview Arranged"
  >("Follow-up Required");
  const [contactDate, setContactDate] = useState("");
  const [contactNotes, setContactNotes] = useState("");
  const [savingContact, setSavingContact] = useState(false);
  const [skipInterviewCandidateId, setSkipInterviewCandidateId] = useState<string | null>(null);
  const [skipInterviewReason, setSkipInterviewReason] = useState("");
  const [firstRoundCandidateId, setFirstRoundCandidateId] = useState<string | null>(null);
  const [firstRoundRemark, setFirstRoundRemark] = useState("");
  const [firstRoundMethod, setFirstRoundMethod] = useState<
    "Phone" | "In-Person" | "Waived" | "Scheduled"
  >("Phone");
  const [secondRoundMethod, setSecondRoundMethod] = useState<
    "Phone" | "In-Person" | "Waived" | "Scheduled"
  >("Phone");
  const [roundDate, setRoundDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [skippingInterview, setSkippingInterview] = useState(false);
  const [applicationSearch, setApplicationSearch] = useState("");
  const [applicationSource, setApplicationSource] = useState("all");
  const [applicationView, setApplicationView] = useState("all");
  const [applicationSort, setApplicationSort] = useState("newest");
  const [selectingCandidateId, setSelectingCandidateId] = useState<string | null>(null);
  const [shortlistingCandidateId, setShortlistingCandidateId] = useState<string | null>(null);
  const [pipelineView, setPipelineView] = useState<
    | "all"
    | "review"
    | "shortlisted"
    | "first_interview"
    | "second"
    | "interview"
    | "offer"
    | "closed"
  >("all");
  const [pipelineSearch, setPipelineSearch] = useState("");
  const [pipelineCountry, setPipelineCountry] = useState("all");
  const [pipelineArea, setPipelineArea] = useState("");
  const [previewApplicationId, setPreviewApplicationId] = useState<string | null>(null);
  const [shortlistFolders, setShortlistFolders] = useState<ShortlistFolder[]>([]);
  const [folderLoading, setFolderLoading] = useState(false);
  const [folderLoadError, setFolderLoadError] = useState(false);
  const [folderFilter, setFolderFilter] = useState("all");
  const [folderDialog, setFolderDialog] = useState<{
    candidateId: string;
    applicationId: string;
  } | null>(null);
  const [viewedCandidates, setViewedCandidates] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    const saved = readCandidateReviewQueue(vacancy.id);
    if (!saved) return;
    setActiveTab("applications");
    setApplicationSearch(saved.applicationSearch);
    setApplicationSource(saved.applicationSource);
    setApplicationView(saved.applicationView);
    setApplicationSort(saved.applicationSort);
    setPipelineView(saved.pipelineView);
    setPipelineSearch(saved.pipelineSearch);
    setFolderFilter(saved.folderFilter ?? "all");
    const timer = window.setTimeout(() => {
      window.scrollTo({ top: saved.scrollY, behavior: "auto" });
      const list = document.getElementById("vacancy-application-list");
      if (list) list.scrollTop = saved.listScrollTop;
    }, 100);
    return () => window.clearTimeout(timer);
  }, [vacancy.id]);

  const serverActor = useMemo(
    () => ({
      actorId: currentUser.userId,
      ...(currentUser.workspaceEmail ? { actorEmail: currentUser.workspaceEmail } : {}),
      activeRole: currentUser.activeRole,
    }),
    [currentUser.activeRole, currentUser.userId, currentUser.workspaceEmail],
  );
  const databaseVacancyId = vacancy.databaseId ?? vacancy.id;

  const loadShortlistFolders = useCallback(async () => {
    if (!canManageCandidates) return;
    setFolderLoading(true);
    setFolderLoadError(false);
    try {
      setShortlistFolders(await getShortlistFoldersFn({ data: serverActor }));
    } catch {
      setFolderLoadError(true);
    } finally {
      setFolderLoading(false);
    }
  }, [canManageCandidates, serverActor]);

  useEffect(() => {
    void loadShortlistFolders();
  }, [loadShortlistFolders]);

  const chooseFolderFor = (candidateId: string, applicationId: string) => {
    setFolderDialog({ candidateId, applicationId });
    void loadShortlistFolders();
  };

  useEffect(() => {
    let cancelled = false;
    void getCandidatePoolMatchesFn({
      data: { actor: serverActor, vacancyId: databaseVacancyId },
    })
      .then((matches) => {
        if (!cancelled) setPoolMatches(matches as CandidateVacancyMatch[]);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [databaseVacancyId, serverActor]);

  const scanCandidatePool = async () => {
    setScanningPool(true);
    try {
      const result = await scanCandidatePoolMatchesFn({
        data: { actor: serverActor, vacancyId: databaseVacancyId },
      });
      setPoolMatches(result.matches as CandidateVacancyMatch[]);
      toast.success(
        result.eligibleCount > 0
          ? `${result.eligibleCount} eligible Candidate Pool profile${result.eligibleCount === 1 ? "" : "s"} ranked for this role.`
          : "No additional eligible Candidate Pool profiles were found.",
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Candidate Pool matching failed.");
    } finally {
      setScanningPool(false);
    }
  };

  const addMatchedCandidate = async (match: CandidateVacancyMatch) => {
    setAddingFromPool(true);
    try {
      await preparationService.includeCandidateAsync(
        {
          vacancyId: vacancy.id,
          candidateId: match.candidateId,
          cvRecordId: match.cvRecordId,
          source: "HR Added",
          reason: `Candidate Pool match: ${match.band}, ${match.preliminaryScore}/100`,
        },
        getActorContext("Added a role-specific Candidate Pool match to vacancy screening"),
      );
      refreshScreening();
      setPoolMatches((current) =>
        current.map((item) =>
          item.id === match.id ? { ...item, status: "Added to Screening" } : item,
        ),
      );
      toast.success("Candidate added to this vacancy's screening group.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Candidate could not be added.");
    } finally {
      setAddingFromPool(false);
    }
  };

  const saveOpportunitySettings = async () => {
    const databaseId = vacancy.databaseId ?? vacancy.id;
    setSavingOpportunitySettings(true);
    try {
      const newVersion = await updateVacancyOpportunitySettingsFn({
        data: {
          actor: {
            actorId: context.actor.userId,
            ...(context.actor.workspaceEmail ? { actorEmail: context.actor.workspaceEmail } : {}),
            activeRole: context.actor.activeRole ?? context.actor.roles[0] ?? "Employee",
          },
          vacancyId: databaseId,
          expectedVersion: vacancyVersion,
          acceptsInternalApplications,
          acceptsEmployeeReferrals,
        },
      });
      setVacancyVersion(newVersion);
      toast.success("Staff opportunity settings saved.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "The settings could not be saved.");
    } finally {
      setSavingOpportunitySettings(false);
    }
  };

  // Shortlist State
  const [shortlist, setShortlist] = useState<ShortlistSnapshot | undefined>(initialShortlist);
  const [isShortlistMode, setIsShortlistMode] = useState(false);
  const [targetSize, setTargetSize] = useState(Math.max(1, initialShortlist?.targetSize ?? 5));
  const [cvSourceFilter, setCvSourceFilter] =
    useState<import("@/lib/recruitment/cv-source-filter").CvSourceFilter>("all");
  const [selectedCandidateIds, setSelectedCandidateIds] = useState<Set<string>>(
    new Set(initialShortlist?.selectedCandidateIds || []),
  );
  const [overrideDialog, setOverrideDialog] = useState<{
    open: boolean;
    candidateId: string;
    type: "excluded_top" | "included_low" | "included_unscored";
    resolve: (reason: string) => void;
    reject: () => void;
  } | null>(null);
  const [overrideReason, setOverrideReason] = useState("");
  const [finalizeDialog, setFinalizeDialog] = useState(false);
  const [unselectedAction, setUnselectedAction] = useState<"On Hold" | "Not Selected">("On Hold");

  const [overrides, setOverrides] = useState<ShortlistOverride[]>(
    initialShortlist?.overrides || [],
  );
  const pinnedCandidateIds = new Set([...(assessmentBatch?.hrAddedCandidateIds || [])]);
  const applicationByCandidate = new Map(applications.map((item) => [item.candidateId, item]));
  const latestRuns = new Map<string, CandidatePreparationRun>();
  for (const run of [...preparationRuns].sort(
    (a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
  )) {
    if (!latestRuns.has(run.candidateId)) latestRuns.set(run.candidateId, run);
  }
  const reviewRuns = [...latestRuns.values()].sort(
    (a, b) => (b.preliminaryScore ?? -1) - (a.preliminaryScore ?? -1),
  );
  const activeReviewRuns = reviewRuns.filter((run) => {
    const status = applicationByCandidate.get(run.candidateId)?.status;
    return status !== "Rejected" && status !== "Withdrawn";
  });
  const interviewSelections = poolService
    .getAllInterviewRecommendations(context)
    .filter(
      (item) =>
        item.vacancyId === vacancy.id &&
        ["Ready to Schedule", "Interview Scheduled"].includes(item.status),
    );
  const selectedInterviewIds = new Set(interviewSelections.map((item) => item.candidateId));
  const applicationStage = (application: (typeof applications)[number]) =>
    applicationList(
      application.status,
      interviewSelections
        .filter(
          (item) =>
            item.applicationId === application.id || item.candidateId === application.candidateId,
        )
        .map((item) => item.status),
    );
  const pipelineStage = (application: (typeof applications)[number]) => {
    if (["Offered", "Hired"].includes(application.status)) return "offer";
    if (["Rejected", "Withdrawn"].includes(application.status)) return "closed";
    const selection = interviewSelections.find((item) => item.applicationId === application.id);
    if (selection?.screeningDecision === "First interview pending") return "first_interview";
    if (
      selection?.screeningDecision === "First round complete" &&
      selection.status === "Ready to Schedule"
    )
      return "second";
    const stage = applicationStage(application);
    if (stage !== "interview") return stage;
    const hasInterview =
      application.status === "Interviewing" ||
      interviewSelections.some(
        (item) =>
          item.candidateId === application.candidateId && item.status === "Interview Scheduled",
      ) ||
      interviews.some(
        (item) => item.candidateId === application.candidateId && item.status !== "Cancelled",
      );
    return hasInterview ? "interview" : "second";
  };
  const reviewApplications = applications.filter(
    (application) => pipelineStage(application) === "review",
  );
  const shortlistedApplications = applications.filter(
    (application) => pipelineStage(application) === "shortlisted",
  );
  const firstInterviewApplications = applications.filter(
    (application) => pipelineStage(application) === "first_interview",
  );
  const secondShortlistApplications = applications.filter(
    (application) => pipelineStage(application) === "second",
  );
  const interviewApplications = applications.filter(
    (application) => pipelineStage(application) === "interview",
  );
  const offerApplications = applications.filter(
    (application) => pipelineStage(application) === "offer",
  );
  const closedApplications = applications.filter(
    (application) => pipelineStage(application) === "closed",
  );
  const pipelineApplications = applications
    .filter((application) => pipelineView === "all" || pipelineStage(application) === pipelineView)
    .filter(
      (application) =>
        pipelineView !== "shortlisted" ||
        folderFilter === "all" ||
        (application.shortlistFolderId ?? "unfiled") === folderFilter,
    )
    .filter((application) => {
      const candidate = candidates.find((item) => item.id === application.candidateId);
      if (
        !`${candidate?.firstName ?? ""} ${candidate?.lastName ?? ""} ${candidate?.email ?? ""}`
          .toLowerCase()
          .includes(pipelineSearch.trim().toLowerCase())
      )
        return false;
      if (
        pipelineCountry !== "all" &&
        locationCountryCode(candidate?.location ?? "") !== pipelineCountry
      )
        return false;
      return (
        !pipelineArea.trim() ||
        (candidate?.location ?? "")
          .toLocaleLowerCase()
          .includes(pipelineArea.trim().toLocaleLowerCase())
      );
    })
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  const previewApplication = applications.find((item) => item.id === previewApplicationId);
  const previewCandidate = candidates.find((item) => item.id === previewApplication?.candidateId);
  const filingApplication = applications.find((item) => item.id === folderDialog?.applicationId);
  const filingCandidate = candidates.find((item) => item.id === folderDialog?.candidateId);
  const filingCandidateName = filingCandidate
    ? `${filingCandidate.firstName} ${filingCandidate.lastName}`
    : "this candidate";
  const applicationSources = [...new Set(applications.map((item) => item.source))].sort();
  const filteredApplications = applications
    .filter((application) => {
      const candidate = candidates.find((item) => item.id === application.candidateId);
      const text =
        `${candidate?.firstName ?? ""} ${candidate?.lastName ?? ""} ${candidate?.email ?? ""}`.toLowerCase();
      if (!text.includes(applicationSearch.trim().toLowerCase())) return false;
      if (applicationSource !== "all" && application.source !== applicationSource) return false;
      const selected = selectedInterviewIds.has(application.candidateId);
      const unsuitable =
        application.status === "Rejected" &&
        application.screeningDecision?.startsWith("Not suitable: ");
      if (applicationView === "selected" && !selected) return false;
      if (
        applicationView === "review" &&
        (selected || !["New", "On Hold"].includes(application.status))
      )
        return false;
      if (applicationView === "not-suitable" && !unsuitable) return false;
      return true;
    })
    .sort((a, b) => {
      if (applicationSort === "name") {
        const name = (candidateId: string) => {
          const item = candidates.find((candidate) => candidate.id === candidateId);
          return `${item?.firstName ?? ""} ${item?.lastName ?? ""}`;
        };
        return name(a.candidateId).localeCompare(name(b.candidateId));
      }
      if (applicationSort === "score") {
        return (
          (latestRuns.get(b.candidateId)?.preliminaryScore ?? -1) -
          (latestRuns.get(a.candidateId)?.preliminaryScore ?? -1)
        );
      }
      return b.createdAt.localeCompare(a.createdAt);
    });
  const visibleReviewRuns = reviewRuns.filter((run) => {
    const application = applicationByCandidate.get(run.candidateId);
    const manualRejection =
      application?.status === "Rejected" &&
      application.screeningDecision?.startsWith("Not suitable: ");
    if (reviewFilter === "not-suitable" && !manualRejection) return false;
    if (
      reviewFilter !== "not-suitable" &&
      ["Rejected", "Withdrawn"].includes(application?.status ?? "")
    )
      return false;
    if (
      reviewFilter === "recommended" &&
      !inclusions.some(
        (item) => item.candidateId === run.candidateId && item.source === "Recommended",
      )
    )
      return false;
    const candidate = candidates.find((item) => item.id === run.candidateId);
    return `${candidate?.firstName ?? ""} ${candidate?.lastName ?? ""}`
      .toLowerCase()
      .includes(reviewSearch.trim().toLowerCase());
  });

  const rememberReviewQueue = (orderedIds: string[], tab: "pipeline" | "applications") => {
    saveCandidateReviewQueue({
      vacancyId: vacancy.id,
      candidateIds: orderedIds,
      tab,
      applicationSearch,
      applicationSource,
      applicationView,
      applicationSort,
      pipelineView,
      pipelineSearch,
      folderFilter,
      scrollY: window.scrollY,
      listScrollTop: document.getElementById("vacancy-application-list")?.scrollTop ?? 0,
    });
  };

  const form = useForm<z.infer<typeof transitionSchema>>({
    resolver: zodResolver(transitionSchema),
    defaultValues: { reason: "" },
  });

  const getActorContext = (reason: string) => ({
    actor: {
      userId: currentUser!.userId,
      employeeId: currentUser!.employeeId,
      displayName: currentUser!.displayName,
      roles: currentUser!.assignedRoles,
      activeRole: currentUser!.activeRole,
    },
    reason,
  });

  const transitionNeedsReason = (action: string) =>
    vacancyReasonRequired(
      vacancy.status,
      action === "Pause"
        ? "Paused"
        : action === "Close"
          ? "Closed"
          : action === "Archive"
            ? "Archived"
            : action === "Submit"
              ? "Pending Approval"
              : "Open",
      applications.filter((item) => item.status === "Hired" && !item.archivedAt).length,
      vacancy.headcount,
    );

  const onTransition = async (values: z.infer<typeof transitionSchema>) => {
    try {
      const act = transitionDialog.action;
      if (transitionNeedsReason(act) && values.reason.trim().length < 3) {
        form.setError("reason", { message: "Explain this vacancy status change." });
        return;
      }
      const status =
        act === "Pause"
          ? "Paused"
          : act === "Close"
            ? "Closed"
            : act === "Archive"
              ? "Archived"
              : act === "Submit"
                ? "Pending Approval"
                : "Open";
      await vacancyService.transitionStatusAsync(
        vacancy.id,
        status,
        values.reason,
        getActorContext(values.reason || `${act} vacancy`),
      );

      toast.success(`Vacancy ${act.toLowerCase()}d`);
      setTransitionDialog({ open: false, action: "", status: null });
      navigate({ to: "/staff/vacancies" }); // Redirect to list or reload
    } catch (e) {
      toast.error("Transition failed");
    }
  };

  const onDuplicate = async () => {
    try {
      const newVac = await vacancyService.duplicateVacancyAsync(
        vacancy.id,
        getActorContext("Duplicated vacancy"),
      );
      toast.success("Vacancy duplicated");
      navigate({ to: "/staff/vacancies/$vacancyId", params: { vacancyId: newVac.id } });
    } catch (e) {
      toast.error("Duplication failed");
    }
  };

  const refreshScreening = () => {
    const context = currentUser.getActorContext();
    setPreparationRuns(preparationService.getRunsForVacancy(vacancy.id, context));
    setInclusions(preparationService.getInclusions(vacancy.id, context));
    setAssessmentBatch(preparationService.getLatestBatch(vacancy.id, context));
    setScores(candidateService.getLatestScoresForVacancy(vacancy.id, context));
    setShortlist(
      shortlistService.getDraftForVacancy(vacancy.id) ||
        shortlistService.getFinalizedForVacancy(vacancy.id),
    );
  };

  const saveSuitability = async (candidateId: string, decision: "not-suitable" | "restore") => {
    setSavingSuitability(true);
    try {
      await setCandidateCvSuitabilityFn({
        data: {
          actor: serverActor,
          vacancyId: databaseVacancyId,
          candidateId,
          decision,
          remark: decision === "not-suitable" ? rejectionRemark.trim() : "",
        },
      });
      await candidateService.hydrateCompatibilityCache(context);
      refreshScreening();
      if (decision === "restore") setPipelineView("review");
      setRejectCandidateId(null);
      setRejectionRemark("");
      toast.success(
        decision === "not-suitable"
          ? "CV marked not suitable. Your remark is saved privately."
          : "Application restored to review.",
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "The CV decision could not be saved.");
    } finally {
      setSavingSuitability(false);
    }
  };

  const selectForInterview = async (candidateId: string) => {
    setSelectingCandidateId(candidateId);
    try {
      await selectCandidateForInterviewFn({
        data: {
          actor: serverActor,
          vacancyId: databaseVacancyId,
          candidateId,
          firstRound: {
            method: firstRoundMethod,
            remark: firstRoundRemark.trim(),
            ...(!["Waived", "Scheduled"].includes(firstRoundMethod) ? { date: roundDate } : {}),
          },
        },
      });
      await candidateService.hydrateCompatibilityCache(context);
      refreshScreening();
      setPipelineView(
        firstRoundMethod === "Scheduled" &&
          !interviewSelections.some(
            (item) =>
              item.candidateId === candidateId &&
              item.screeningDecision === "First interview pending",
          )
          ? "first_interview"
          : "second",
      );
      setActiveTab("applications");
      setFirstRoundCandidateId(null);
      setFirstRoundRemark("");
      toast.success(
        firstRoundMethod === "Scheduled" &&
          !interviewSelections.some(
            (item) =>
              item.candidateId === candidateId &&
              item.screeningDecision === "First interview pending",
          )
          ? "First interview selected. Schedule it from the candidate profile."
          : "First-round outcome saved. Candidate moved to the second shortlist.",
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not select this candidate.");
    } finally {
      setSelectingCandidateId(null);
    }
  };

  const declineFirstShortlist = async () => {
    if (!declineShortlistCandidateId) return;
    setDecliningShortlist(true);
    try {
      await declineFirstShortlistFn({
        data: {
          actor: serverActor,
          vacancyId: databaseVacancyId,
          candidateId: declineShortlistCandidateId,
          remark: declineShortlistRemark.trim(),
        },
      });
      await candidateService.hydrateCompatibilityCache(context);
      refreshScreening();
      setDeclineShortlistCandidateId(null);
      setDeclineShortlistRemark("");
      setPipelineView("closed");
      toast.success("Decision saved. This candidate is now in Closed.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not save the decision.");
    } finally {
      setDecliningShortlist(false);
    }
  };

  const openContactLog = (candidateId: string) => {
    setContactCandidateId(candidateId);
    setContactChannel("Phone");
    setContactOutcome("Follow-up Required");
    setContactDate(
      new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 16),
    );
    setContactNotes("");
  };

  const saveContactLog = async () => {
    if (!contactCandidateId) return;
    setSavingContact(true);
    try {
      await candidateService.logContactAsync(
        {
          candidateId: contactCandidateId,
          vacancyId: vacancy.id,
          channel: contactChannel,
          outcome: contactOutcome,
          occurredAt: contactDate,
          notes: contactNotes.trim(),
        },
        context,
      );
      await candidateService.hydrateCompatibilityCache(context);
      setContactCandidateId(null);
      setContactNotes("");
      toast.success("Conversation saved. You can now choose the next stage.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not save the conversation.");
    } finally {
      setSavingContact(false);
    }
  };

  const skipInterviewToOffer = async () => {
    if (!skipInterviewCandidateId) return;
    setSkippingInterview(true);
    try {
      await skipInterviewToOfferFn({
        data: {
          actor: serverActor,
          vacancyId: databaseVacancyId,
          candidateId: skipInterviewCandidateId,
          secondRound: {
            method: secondRoundMethod,
            ...(!["Waived", "Scheduled"].includes(secondRoundMethod) ? { date: roundDate } : {}),
          },
          remark: skipInterviewReason.trim(),
        },
      });
      await candidateService.hydrateCompatibilityCache(context);
      refreshScreening();
      setSkipInterviewCandidateId(null);
      setSkipInterviewReason("");
      setPipelineView("offer");
      setActiveTab("decision");
      toast.success(
        "Second-round outcome saved. Prepare the offer; onboarding waits for acceptance.",
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not proceed to offer.");
    } finally {
      setSkippingInterview(false);
    }
  };

  const unselectForInterview = async (candidateId: string) => {
    setSelectingCandidateId(candidateId);
    try {
      await unselectCandidateForInterviewFn({
        data: { actor: serverActor, vacancyId: databaseVacancyId, candidateId },
      });
      await candidateService.hydrateCompatibilityCache(context);
      refreshScreening();
      setPipelineView("shortlisted");
      toast.success("Removed from interview selection. The candidate remains shortlisted.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not remove interview selection.");
    } finally {
      setSelectingCandidateId(null);
    }
  };

  const shortlistApplication = async (candidateId: string, folder: ShortlistFolder) => {
    setShortlistingCandidateId(candidateId);
    try {
      await shortlistCandidateApplicationFn({
        data: {
          actor: serverActor,
          vacancyId: databaseVacancyId,
          candidateId,
          folderId: folder.id,
        },
      });
      await candidateService.hydrateCompatibilityCache(context);
      refreshScreening();
      setFolderFilter(folder.id);
      setPipelineView("shortlisted");
      setFolderDialog(null);
      toast.success(`Candidate saved to ${folder.name}.`, {
        action: {
          label: "Open folder",
          onClick: () =>
            void navigate({ to: "/staff/shortlist-folders", search: { folder: folder.id } }),
        },
      });
    } finally {
      setShortlistingCandidateId(null);
    }
  };

  const openApplicationPreview = (applicationId: string, candidateId: string) => {
    setPreviewApplicationId(applicationId);
    if (viewedCandidates.has(candidateId)) return;
    void markCandidateViewedFn({ data: { actor: serverActor, candidateId, applicationId } })
      .then(() => setViewedCandidates((current) => new Set([...current, candidateId])))
      .catch(() => {
        /* The preview remains open if view tracking cannot be saved. */
      });
  };

  const unshortlistApplication = async (candidateId: string) => {
    setShortlistingCandidateId(candidateId);
    try {
      await unshortlistCandidateApplicationFn({
        data: { actor: serverActor, vacancyId: databaseVacancyId, candidateId },
      });
      await candidateService.hydrateCompatibilityCache(context);
      refreshScreening();
      setPipelineView("all");
      toast.success("Removed from shortlist. The application is back in review.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not remove this shortlist.");
    } finally {
      setShortlistingCandidateId(null);
    }
  };

  const handlePrepareCandidates = async () => {
    setIsPreparing(true);
    try {
      const prepared = await preparationService.refreshPreparedCandidatesAsync(
        vacancy.id,
        getActorContext("Prepared vacancy applications for preliminary review"),
      );
      refreshScreening();
      toast.success(`${prepared.length} application${prepared.length === 1 ? "" : "s"} prepared.`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Candidate preparation failed.");
    } finally {
      setIsPreparing(false);
    }
  };

  const handleCreateAssessmentGroup = async () => {
    try {
      const batch = await preparationService.createAssessmentBatchAsync(
        vacancy.id,
        targetSize,
        getActorContext("Selected the group for detailed assessment"),
        cvSourceFilter,
      );
      setAssessmentBatch(batch);
      setSelectedCandidateIds(new Set(batch.selectedCandidateIds));
      setAssessmentSelection(new Set(batch.selectedCandidateIds));
      toast.success(
        `${batch.selectedCandidateIds.length} candidates selected for detailed assessment.`,
      );
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Assessment group could not be created.",
      );
    }
  };

  const handleRunDetailedAssessment = async () => {
    if (!assessmentBatch) return;
    setIsAssessing(true);
    try {
      const completed = await preparationService.runDetailedAssessmentAsync(
        assessmentBatch.id,
        getActorContext("Completed detailed assessment for the HR-selected group"),
      );
      setAssessmentBatch(completed);
      refreshScreening();
      toast.success("Detailed assessment completed. The shortlist is ready for HR review.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Detailed assessment failed.");
    } finally {
      setIsAssessing(false);
    }
  };

  const saveAssessmentGroupChanges = async () => {
    if (!assessmentBatch) return;
    try {
      const updated = await preparationService.updateAssessmentSelectionAsync(
        assessmentBatch.id,
        Array.from(assessmentSelection),
        assessmentChangeReason,
        getActorContext(assessmentChangeReason),
      );
      setAssessmentBatch(updated);
      setSelectedCandidateIds(new Set(updated.selectedCandidateIds));
      setEditingAssessmentGroup(false);
      setAssessmentChangeReason("");
      toast.success("Assessment group updated.");
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Assessment group could not be updated.",
      );
    }
  };

  const poolCandidateCvs = poolCandidateId
    ? poolService.getCandidateCvs(poolCandidateId, currentUser.getActorContext())
    : [];

  const handleAddFromPool = async () => {
    setAddingFromPool(true);
    try {
      await preparationService.includeCandidateAsync(
        {
          vacancyId: vacancy.id,
          candidateId: poolCandidateId,
          cvRecordId: poolCvRecordId,
          source: "HR Added",
          reason: poolReason,
        },
        getActorContext(poolReason),
      );
      refreshScreening();
      setPoolDialogOpen(false);
      setPoolCandidateId("");
      setPoolCvRecordId("");
      setPoolReason("");
      toast.success("Candidate added to this vacancy's assessment group.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Candidate could not be added.");
    } finally {
      setAddingFromPool(false);
    }
  };

  const handleToggleShortlistCandidate = async (candidateId: string) => {
    const isCurrentlySelected = selectedCandidateIds.has(candidateId);
    if (isCurrentlySelected && pinnedCandidateIds.has(candidateId)) {
      toast.error("Recommended and HR-added candidates must remain in this assessment group.");
      return;
    }
    const scoreIndex = assessmentScores.findIndex((s) => s.candidateId === candidateId);
    const isTopN = scoreIndex >= 0 && scoreIndex < targetSize;
    const hasScore = scoreIndex >= 0;

    let overrideType: "excluded_top" | "included_low" | "included_unscored" | null = null;

    if (isCurrentlySelected && isTopN) {
      overrideType = "excluded_top";
    } else if (!isCurrentlySelected && !isTopN && hasScore) {
      overrideType = "included_low";
    } else if (!isCurrentlySelected && !hasScore) {
      overrideType = "included_unscored";
    }

    if (overrideType) {
      try {
        const reason = await new Promise<string>((resolve, reject) => {
          setOverrideDialog({
            open: true,
            candidateId,
            type: overrideType,
            resolve,
            reject,
          });
        });
        setOverrides((prev) => [
          ...prev.filter((o) => o.candidateId !== candidateId),
          { candidateId, type: overrideType, reason },
        ]);
      } catch (e) {
        // user cancelled
        return;
      }
    } else {
      // Remove override if they revert
      setOverrides((prev) => prev.filter((o) => o.candidateId !== candidateId));
    }

    setSelectedCandidateIds((prev) => {
      const next = new Set(prev);
      if (isCurrentlySelected) next.delete(candidateId);
      else next.add(candidateId);
      return next;
    });
  };

  const startShortlistBuilder = () => {
    setIsShortlistMode(true);
    if (!shortlist) {
      const initialTop =
        assessmentBatch?.selectedCandidateIds ||
        assessmentScores.slice(0, targetSize).map((s) => s.candidateId);
      setSelectedCandidateIds(new Set(initialTop));
      setOverrides([]);
    }
  };

  const saveShortlistDraft = async () => {
    const payload = {
      vacancyId: vacancy.id,
      targetSize,
      rankedCandidateIds: assessmentScores.map((s) => s.candidateId),
      selectedCandidateIds: Array.from(selectedCandidateIds),
      pinnedCandidateIds: Array.from(pinnedCandidateIds),
      unselectedAction: null,
      overrides,
      status: "Draft" as const,
    };
    try {
      const saved = await shortlistService.saveDraftAsync(
        payload,
        getActorContext("Saved Shortlist Draft"),
      );
      setShortlist(saved);
      toast.success("Shortlist draft saved");
      setIsShortlistMode(false);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Shortlist draft could not be saved.");
    }
  };

  const confirmFinalizeShortlist = async () => {
    if (!shortlist) return; // Should have saved draft first
    try {
      const saved = await shortlistService.saveDraftAsync(
        {
          vacancyId: vacancy.id,
          targetSize,
          rankedCandidateIds: assessmentScores.map((s) => s.candidateId),
          selectedCandidateIds: Array.from(selectedCandidateIds),
          pinnedCandidateIds: Array.from(pinnedCandidateIds),
          unselectedAction: null,
          overrides,
          status: "Draft" as const,
        },
        getActorContext("Saved final draft before finalization"),
      );

      const final = await shortlistService.finalizeShortlistAsync(
        saved.id,
        unselectedAction,
        getActorContext("Finalized shortlist"),
      );
      setShortlist(final);
      setIsShortlistMode(false);
      setFinalizeDialog(false);
      toast.success("Shortlist confirmed");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to finalize shortlist");
    }
  };

  // Recompute Top N if targetSize changes while building without manual edits for those newly in/out bounds?
  // We will leave manual choices untouched when resizing, only affecting future override rules.

  return (
    <RequirePermission permission="recruitment:view_vacancies" resourceName="Vacancy Details">
      <div className="flex flex-col gap-6 max-w-[1400px] mx-auto pb-10">
        <PageHeader
          title={vacancy.title}
          description={`${vacancy.department} • ${vacancy.location}`}
          actions={
            <div className="flex items-center gap-2">
              <Button variant="outline" onClick={onDuplicate} title="Duplicate">
                <Copy className="h-4 w-4" />
              </Button>

              <Dialog
                open={transitionDialog.open}
                onOpenChange={(open) => setTransitionDialog((prev) => ({ ...prev, open }))}
              >
                <DialogContent>
                  <DialogHeader>
                    <DialogTitle>{transitionDialog.action} Vacancy</DialogTitle>
                  </DialogHeader>
                  <Form {...form}>
                    <SafeForm onSubmit={form.handleSubmit(onTransition)} className="space-y-4">
                      <FormField
                        control={form.control}
                        name="reason"
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel>
                              {!transitionNeedsReason(transitionDialog.action)
                                ? "Note (optional)"
                                : "Reason for change"}
                            </FormLabel>
                            <FormControl>
                              <Input
                                {...field}
                                placeholder={
                                  !transitionNeedsReason(transitionDialog.action)
                                    ? "Add a note if needed"
                                    : "Explain this change"
                                }
                              />
                            </FormControl>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                      <DialogFooter>
                        <Button type="submit">Confirm</Button>
                      </DialogFooter>
                    </SafeForm>
                  </Form>
                </DialogContent>
              </Dialog>

              {vacancy.status === "Draft" && (
                <Button
                  onClick={() =>
                    setTransitionDialog({
                      open: true,
                      action: "Submit",
                      status: "Pending Approval",
                    })
                  }
                >
                  Submit
                </Button>
              )}
              {vacancy.status === "Pending Approval" && (
                <Button
                  onClick={() =>
                    setTransitionDialog({ open: true, action: "Publish", status: "Open" })
                  }
                >
                  Publish
                </Button>
              )}
              {vacancy.status === "Open" && (
                <Button
                  variant="outline"
                  onClick={() =>
                    setTransitionDialog({ open: true, action: "Pause", status: "Paused" })
                  }
                >
                  <PauseCircle className="mr-2 h-4 w-4" /> Take offline
                </Button>
              )}
              {vacancy.status === "Paused" && (
                <Button
                  onClick={() =>
                    setTransitionDialog({ open: true, action: "Reopen", status: "Open" })
                  }
                >
                  <PlayCircle className="mr-2 h-4 w-4" /> Put online
                </Button>
              )}
              {["Open", "Paused", "Draft"].includes(vacancy.status) && (
                <Button
                  variant="destructive"
                  onClick={() =>
                    setTransitionDialog({ open: true, action: "Close", status: "Closed" })
                  }
                >
                  <XCircle className="mr-2 h-4 w-4" /> Close vacancy
                </Button>
              )}
              {vacancy.status === "Closed" && (
                <Button
                  variant="outline"
                  onClick={() =>
                    setTransitionDialog({ open: true, action: "Archive", status: "Archived" })
                  }
                >
                  <Archive className="mr-2 h-4 w-4" /> Archive
                </Button>
              )}
            </div>
          }
        />

        <Tabs value={activeTab} onValueChange={setActiveTab} className="w-full">
          <TabsList className="mb-4 flex-wrap">
            <TabsTrigger value="overview">Overview</TabsTrigger>
            <TabsTrigger value="description">Job Description</TabsTrigger>
            <TabsTrigger value="requirements">Requirements</TabsTrigger>
            <TabsTrigger value="applications">Applications ({vacancy.applicantCount})</TabsTrigger>
            <TabsTrigger value="shortlist">CV analysis (optional)</TabsTrigger>
            <TabsTrigger value="interviews">Interviews</TabsTrigger>
            <TabsTrigger value="decision">Hiring Decision</TabsTrigger>
            <TabsTrigger value="activity">Status History</TabsTrigger>
            <TabsTrigger value="versions">Versions</TabsTrigger>
            <TabsTrigger value="audit">Audit Log</TabsTrigger>
          </TabsList>

          <TabsContent value="overview">
            <Card>
              <CardHeader>
                <CardTitle>Vacancy Overview</CardTitle>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <div className="text-sm text-muted-foreground">Title</div>
                    <div className="font-medium">{vacancy.title}</div>
                  </div>
                  <div>
                    <div className="text-sm text-muted-foreground">Department</div>
                    <div className="font-medium">{vacancy.department}</div>
                  </div>
                  <div>
                    <div className="text-sm text-muted-foreground">Target Start Date</div>
                    <div className="font-medium">{vacancy.targetStartDate || "Not specified"}</div>
                  </div>
                  <div>
                    <div className="text-sm text-muted-foreground">Employment Type</div>
                    <div className="font-medium">{vacancy.employmentType}</div>
                  </div>
                  <div>
                    <div className="text-sm text-muted-foreground">Status</div>
                    <div className="font-medium mt-1 flex items-center gap-2">
                      <StatusBadge status={vacancy.status} />
                      {vacancy.status === "Open" && (
                        <span className="flex items-center gap-1 text-blue-600 font-medium">
                          <Globe className="h-4 w-4" /> Published externally
                        </span>
                      )}
                    </div>
                  </div>
                </div>
                <div className="space-y-3 border-t pt-4">
                  <div>
                    <h3 className="font-medium">Staff opportunities</h3>
                    <p className="text-sm text-muted-foreground">
                      Choose how this position appears to people already working at VIA.
                    </p>
                  </div>
                  <div className="grid gap-3 md:grid-cols-2">
                    <div className="flex items-center justify-between rounded-lg border p-4">
                      <div>
                        <Label htmlFor="allow-internal-applications">Staff applications</Label>
                        <p className="text-xs text-muted-foreground">Allow employees to apply.</p>
                      </div>
                      <Switch
                        id="allow-internal-applications"
                        checked={acceptsInternalApplications}
                        onCheckedChange={setAcceptsInternalApplications}
                      />
                    </div>
                    <div className="flex items-center justify-between rounded-lg border p-4">
                      <div>
                        <Label htmlFor="allow-employee-referrals">Staff recommendations</Label>
                        <p className="text-xs text-muted-foreground">
                          Allow employees to recommend someone.
                        </p>
                      </div>
                      <Switch
                        id="allow-employee-referrals"
                        checked={acceptsEmployeeReferrals}
                        onCheckedChange={setAcceptsEmployeeReferrals}
                      />
                    </div>
                  </div>
                  <Button
                    type="button"
                    onClick={() => saveOpportunitySettings()}
                    disabled={savingOpportunitySettings}
                  >
                    {savingOpportunitySettings ? "Saving..." : "Save staff access"}
                  </Button>
                </div>
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="description">
            <Card>
              <CardHeader>
                <CardTitle>Job Description</CardTitle>
              </CardHeader>
              <CardContent>
                <p className="mb-6 whitespace-pre-wrap">{vacancy.summary}</p>
                <h3 className="font-semibold text-lg mb-2">Key Responsibilities</h3>
                <ul className="list-disc pl-5 space-y-2">
                  {vacancy.responsibilities.map((r, i) => (
                    <li key={i}>{r}</li>
                  ))}
                </ul>
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="requirements">
            <Card>
              <CardHeader>
                <CardTitle>Requirements</CardTitle>
              </CardHeader>
              <CardContent className="space-y-6">
                {compulsoryCriteria.length > 0 && (
                  <div className="rounded-lg border border-primary/25 bg-primary/5 p-4">
                    <h3 className="font-medium">Compulsory Criteria</h3>
                    <p className="mt-1 text-sm text-muted-foreground">
                      These requirements must remain in the published job description.
                    </p>
                    <ul className="mt-3 list-disc space-y-2 pl-5">
                      {compulsoryCriteria.map((criterion) => (
                        <li key={criterion}>{criterion}</li>
                      ))}
                    </ul>
                  </div>
                )}
                {otherRequirements.length > 0 && (
                  <div>
                    {compulsoryCriteria.length > 0 && (
                      <h3 className="mb-3 font-medium">Other Requirements</h3>
                    )}
                    <ul className="list-disc space-y-2 pl-5">
                      {otherRequirements.map((requirement) => (
                        <li key={requirement}>{requirement}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="applications" className="pt-4">
            <Card>
              <CardHeader className="flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <CardTitle>Candidates for this role</CardTitle>
                </div>
                <div className="flex flex-wrap gap-2">
                  <ShortlistFoldersLink />
                  <Button variant="outline" onClick={() => setActiveTab("shortlist")}>
                    Optional CV analysis
                  </Button>
                </div>
              </CardHeader>
              <CardContent className="space-y-3">
                <nav
                  aria-label="Candidate lists"
                  className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4"
                >
                  {(
                    [
                      { value: "all", label: "All applications", count: applications.length },
                      { value: "review", label: "To review", count: reviewApplications.length },
                      {
                        value: "shortlisted",
                        label: "First shortlist",
                        count: shortlistedApplications.length,
                      },
                      {
                        value: "first_interview",
                        label: "First interview",
                        count: firstInterviewApplications.length,
                      },
                      {
                        value: "second",
                        label: "Second shortlist",
                        count: secondShortlistApplications.length,
                      },
                      {
                        value: "interview",
                        label: "Interviews",
                        count: interviewApplications.length,
                      },
                      { value: "offer", label: "Offer / hired", count: offerApplications.length },
                      { value: "closed", label: "Closed", count: closedApplications.length },
                    ] as const
                  ).map((item) => (
                    <button
                      key={item.value}
                      type="button"
                      aria-current={pipelineView === item.value ? "page" : undefined}
                      onClick={() => setPipelineView(item.value)}
                      className={`rounded-lg border p-3 text-left transition-colors hover:border-primary/60 ${pipelineView === item.value ? "border-primary bg-primary/5" : ""}`}
                    >
                      <span className="block text-sm font-medium">{item.label}</span>
                      <span className="text-xl font-semibold tabular-nums">{item.count}</span>
                    </button>
                  ))}
                </nav>
                {pipelineView === "shortlisted" && canManageCandidates && (
                  <nav
                    aria-label="Shortlist folders"
                    className="flex flex-wrap gap-2 rounded-lg border bg-muted/30 p-2.5"
                  >
                    {[
                      { id: "all", name: "All shortlisted" },
                      ...shortlistFolders,
                      { id: "unfiled", name: "No folder" },
                    ].map((folder) => (
                      <Button
                        key={folder.id}
                        type="button"
                        size="sm"
                        variant={folderFilter === folder.id ? "secondary" : "ghost"}
                        aria-pressed={folderFilter === folder.id}
                        onClick={() => setFolderFilter(folder.id)}
                      >
                        <Folder aria-hidden="true" className="size-4 text-primary" />
                        {folder.name}
                        <span className="text-xs tabular-nums text-muted-foreground">
                          {
                            shortlistedApplications.filter(
                              (application) =>
                                folder.id === "all" ||
                                (application.shortlistFolderId ?? "unfiled") === folder.id,
                            ).length
                          }
                        </span>
                      </Button>
                    ))}
                    {folderLoadError && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => void loadShortlistFolders()}
                      >
                        Retry loading folders
                      </Button>
                    )}
                  </nav>
                )}
                {applications.length > 0 && (
                  <div className="grid gap-2 sm:grid-cols-3">
                    <Input
                      type="search"
                      aria-label="Search candidates for this role"
                      placeholder="Search name or email"
                      value={pipelineSearch}
                      onChange={(event) => setPipelineSearch(event.target.value)}
                    />
                    <SearchableSelect
                      options={[{ value: "all", label: "All countries" }, ...COUNTRY_OPTIONS]}
                      value={pipelineCountry}
                      onValueChange={setPipelineCountry}
                      placeholder="All countries"
                      searchPlaceholder="Search countries"
                    />
                    <Input
                      type="search"
                      aria-label="Filter candidates by city or region"
                      placeholder="City or region"
                      value={pipelineArea}
                      onChange={(event) => setPipelineArea(event.target.value)}
                    />
                  </div>
                )}
                {applications.length === 0 ? (
                  <p className="text-sm text-muted-foreground">
                    No applications have been submitted for this vacancy.
                  </p>
                ) : pipelineApplications.length === 0 ? (
                  <p className="rounded-lg border p-6 text-center text-sm text-muted-foreground">
                    {pipelineSearch || pipelineCountry !== "all" || pipelineArea
                      ? "No candidates match this search."
                      : pipelineView === "shortlisted"
                        ? folderFilter === "all"
                          ? "No candidates in the first shortlist yet."
                          : "No candidates in this folder for this vacancy yet."
                        : pipelineView === "first_interview"
                          ? "No candidates awaiting a first interview."
                          : pipelineView === "second"
                            ? "No candidates in the second shortlist yet."
                            : `No candidates in ${pipelineView} yet.`}
                  </p>
                ) : (
                  pipelineApplications.map((application) => {
                    const candidate = candidates.find(
                      (item) => item.id === application.candidateId,
                    );
                    const stage = applicationStage(application);
                    const viewed = Boolean(
                      candidate?.firstViewedAt ||
                      application.firstCvOpenedAt ||
                      viewedCandidates.has(application.candidateId),
                    );
                    const folder = shortlistFolders.find(
                      (item) => item.id === application.shortlistFolderId,
                    );
                    const canProgress =
                      canManageCandidates &&
                      ["New", "On Hold", "Shortlisted"].includes(application.status) &&
                      !candidate?.doNotContact &&
                      !candidate?.mergedIntoId &&
                      candidate?.stage !== "Archived" &&
                      vacancy.status === "Open";
                    const scheduled = interviews.some(
                      (item) =>
                        item.candidateId === application.candidateId &&
                        item.vacancyId === vacancy.id &&
                        ["Proposed", "Awaiting Candidate", "Scheduled"].includes(item.status),
                    );
                    const completedInterviewCount = interviews.filter(
                      (item) =>
                        item.candidateId === application.candidateId &&
                        item.vacancyId === vacancy.id &&
                        item.status === "Completed",
                    ).length;
                    const firstRoundSelection = interviewSelections.find(
                      (item) => item.applicationId === application.id,
                    );
                    const secondInterviewComplete =
                      firstRoundSelection?.screeningDecision === "First round complete" &&
                      completedInterviewCount >=
                        (firstRoundSelection.reason.startsWith("First round Scheduled") ? 2 : 1);
                    return (
                      <div
                        key={application.id}
                        className={`flex flex-col gap-2 rounded-md border p-4 sm:flex-row sm:items-center sm:justify-between ${viewed ? "border-primary/20 bg-primary/5" : ""}`}
                      >
                        <div>
                          <Link
                            to="/staff/candidates/$candidateId"
                            params={{ candidateId: application.candidateId }}
                            search={{ fromVacancy: vacancy.id }}
                            hash="applications"
                            onClick={() =>
                              rememberReviewQueue(
                                pipelineApplications.map((item) => item.candidateId),
                                "pipeline",
                              )
                            }
                            className="font-medium hover:underline"
                          >
                            {candidate
                              ? `${candidate.firstName} ${candidate.lastName}`
                              : application.referenceId}
                          </Link>
                          {viewed && (
                            <Badge variant="secondary" className="ml-2">
                              <Eye aria-hidden="true" className="mr-1 size-3" /> Viewed
                            </Badge>
                          )}
                          {folder && (
                            <Link
                              to="/staff/shortlist-folders"
                              search={{ folder: folder.id }}
                              className={badgeVariants({
                                variant: "outline",
                                className:
                                  "ml-2 border-primary/25 text-primary hover:bg-primary/10 hover:underline",
                              })}
                            >
                              <Folder aria-hidden="true" className="mr-1 size-3" /> {folder.name}
                            </Link>
                          )}
                          <p className="text-xs text-muted-foreground">
                            {application.firstCvOpenedAt
                              ? `CV opened by ${application.firstCvOpenedBy ?? "HR"}`
                              : "No recorded CV open"}
                          </p>
                          <p className="text-sm text-muted-foreground">
                            {application.referenceId} · {application.source}
                          </p>
                          {interviewSelections
                            .find((item) => item.applicationId === application.id)
                            ?.reason?.startsWith("First round") && (
                            <p className="mt-1 text-sm text-muted-foreground">
                              {
                                interviewSelections.find(
                                  (item) => item.applicationId === application.id,
                                )?.reason
                              }
                            </p>
                          )}
                          {application.screeningDecision?.startsWith("HR review: ") && (
                            <p className="text-sm text-muted-foreground">
                              HR decision:{" "}
                              {application.screeningDecision.slice("HR review: ".length)}
                            </p>
                          )}
                          {candidate && (
                            <CandidateRemarkInline
                              candidate={{
                                id: candidate.id,
                                name: `${candidate.firstName} ${candidate.lastName}`,
                                remarks: candidate.remarks,
                              }}
                              canEdit={canManageCandidates}
                              onSaved={async () => {
                                await candidateService.hydrateCompatibilityCache(context);
                                refreshScreening();
                              }}
                            />
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          {(stage === "shortlisted" || stage === "interview") &&
                            canManageCandidates && (
                              <Button
                                size="sm"
                                variant="outline"
                                onClick={() => openContactLog(application.candidateId)}
                              >
                                Record call / interview
                              </Button>
                            )}
                          {canManageCandidates && (
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() =>
                                openApplicationPreview(application.id, application.candidateId)
                              }
                            >
                              Preview application
                            </Button>
                          )}
                          {stage === "interview" ? (
                            <Badge>{scheduled ? "Interview scheduled" : "Second shortlist"}</Badge>
                          ) : application.status === "Rejected" &&
                            (application.screeningDecision?.startsWith("Not suitable: ") ||
                              application.screeningDecision?.startsWith("HR review: ")) ? (
                            <Badge variant="secondary">Not suitable</Badge>
                          ) : (
                            <StatusBadge status={application.status} />
                          )}
                          {stage === "review" && canProgress && (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={
                                shortlistingCandidateId !== null || selectingCandidateId !== null
                              }
                              onClick={() =>
                                chooseFolderFor(application.candidateId, application.id)
                              }
                            >
                              {shortlistingCandidateId === application.candidateId
                                ? "Shortlisting..."
                                : "Shortlist"}
                            </Button>
                          )}
                          {stage === "shortlisted" &&
                            canManageCandidates &&
                            vacancy.status === "Open" && (
                              <Button
                                size="sm"
                                variant="outline"
                                disabled={shortlistingCandidateId !== null}
                                onClick={() =>
                                  chooseFolderFor(application.candidateId, application.id)
                                }
                              >
                                <Folder className="size-4" />{" "}
                                {folder ? "Move folder" : "Add to folder"}
                              </Button>
                            )}
                          {stage === "shortlisted" &&
                            canManageCandidates &&
                            vacancy.status === "Open" && (
                              <Button
                                size="sm"
                                variant="outline"
                                disabled={
                                  shortlistingCandidateId !== null || selectingCandidateId !== null
                                }
                                onClick={() => void unshortlistApplication(application.candidateId)}
                              >
                                {shortlistingCandidateId === application.candidateId
                                  ? "Removing..."
                                  : "Remove shortlist"}
                              </Button>
                            )}
                          {stage === "shortlisted" &&
                            canProgress &&
                            currentUser.activeRole === "HR" && (
                              <Button
                                size="sm"
                                disabled={
                                  selectingCandidateId !== null || shortlistingCandidateId !== null
                                }
                                onClick={() => {
                                  setFirstRoundCandidateId(application.candidateId);
                                  setFirstRoundMethod("Phone");
                                  setFirstRoundRemark("");
                                  setRoundDate(new Date().toISOString().slice(0, 10));
                                }}
                              >
                                Record first-round decision
                              </Button>
                            )}
                          {(stage === "shortlisted" || (stage === "interview" && !scheduled)) &&
                            canProgress && (
                              <Button
                                size="sm"
                                variant="outline"
                                onClick={() =>
                                  setDeclineShortlistCandidateId(application.candidateId)
                                }
                              >
                                Not suitable
                              </Button>
                            )}
                          {stage === "interview" && (
                            <Button asChild size="sm" variant="outline">
                              <Link
                                to="/staff/candidates/$candidateId"
                                params={{ candidateId: application.candidateId }}
                                search={{ fromVacancy: vacancy.id }}
                                hash="applications"
                                onClick={() =>
                                  rememberReviewQueue(
                                    pipelineApplications.map((item) => item.candidateId),
                                    "pipeline",
                                  )
                                }
                              >
                                {scheduled ? "View interview" : "Schedule interview"}
                              </Link>
                            </Button>
                          )}
                          {pipelineStage(application) === "first_interview" &&
                            !scheduled &&
                            completedInterviewCount === 0 && (
                              <Button asChild size="sm" variant="outline">
                                <Link
                                  to="/staff/candidates/$candidateId"
                                  params={{ candidateId: application.candidateId }}
                                  search={{ fromVacancy: vacancy.id }}
                                  hash="interviews"
                                >
                                  Schedule first interview
                                </Link>
                              </Button>
                            )}
                          {pipelineStage(application) === "first_interview" &&
                            interviews.some(
                              (item) =>
                                item.candidateId === application.candidateId &&
                                item.vacancyId === vacancy.id &&
                                item.status === "Completed",
                            ) &&
                            currentUser.activeRole === "HR" && (
                              <Button
                                size="sm"
                                onClick={() => {
                                  setFirstRoundCandidateId(application.candidateId);
                                  setFirstRoundMethod("Scheduled");
                                  setFirstRoundRemark("");
                                }}
                              >
                                Record first interview outcome
                              </Button>
                            )}
                          {stage === "interview" && !scheduled && canManageCandidates && (
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={selectingCandidateId !== null}
                              onClick={() => void unselectForInterview(application.candidateId)}
                            >
                              {selectingCandidateId === application.candidateId
                                ? "Removing..."
                                : "Unselect"}
                            </Button>
                          )}
                          {pipelineStage(application) === "second" &&
                            !scheduled &&
                            application.status === "Shortlisted" &&
                            currentUser.activeRole === "HR" &&
                            vacancy.status === "Open" && (
                              <Button
                                size="sm"
                                variant="outline"
                                onClick={() => {
                                  setSkipInterviewCandidateId(application.candidateId);
                                  setSecondRoundMethod("Phone");
                                  setSkipInterviewReason("");
                                  setRoundDate(new Date().toISOString().slice(0, 10));
                                }}
                              >
                                Record second-round decision
                              </Button>
                            )}
                          {pipelineStage(application) === "second" &&
                            !scheduled &&
                            currentUser.activeRole === "HR" && (
                              <Button asChild size="sm" variant="outline">
                                <Link
                                  to="/staff/candidates/$candidateId"
                                  params={{ candidateId: application.candidateId }}
                                  search={{ fromVacancy: vacancy.id }}
                                  hash="interviews"
                                >
                                  Schedule second interview
                                </Link>
                              </Button>
                            )}
                          {secondInterviewComplete &&
                            !scheduled &&
                            currentUser.activeRole === "HR" &&
                            pipelineStage(application) === "interview" && (
                              <Button
                                size="sm"
                                onClick={() => {
                                  setSkipInterviewCandidateId(application.candidateId);
                                  setSecondRoundMethod("Scheduled");
                                  setSkipInterviewReason("");
                                }}
                              >
                                Record second interview outcome
                              </Button>
                            )}
                          {application.status === "Rejected" &&
                            application.screeningDecision?.startsWith("HR review: ") &&
                            canManageCandidates &&
                            vacancy.status === "Open" && (
                              <Button
                                size="sm"
                                variant="outline"
                                disabled={savingSuitability}
                                onClick={() =>
                                  void saveSuitability(application.candidateId, "restore")
                                }
                              >
                                Restore to review
                              </Button>
                            )}
                        </div>
                      </div>
                    );
                  })
                )}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="interviews" className="pt-4">
            <Card>
              <CardHeader>
                <CardTitle>Interviews</CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                {interviewSelections.filter((item) => item.status === "Ready to Schedule").length >
                  0 && (
                  <div className="rounded-lg border p-4">
                    <h3 className="font-semibold">Selected, awaiting a time</h3>
                    <p className="mb-3 text-sm text-muted-foreground">
                      These candidates were selected for interview but have not been scheduled yet.
                    </p>
                    <div className="flex flex-wrap gap-2">
                      {interviewSelections
                        .filter((item) => item.status === "Ready to Schedule")
                        .map((item) => {
                          const candidate = candidates.find(
                            (person) => person.id === item.candidateId,
                          );
                          return (
                            <Button key={item.id} size="sm" variant="outline" asChild>
                              <Link
                                to="/staff/candidates/$candidateId"
                                params={{ candidateId: item.candidateId }}
                                search={{ fromVacancy: vacancy.id }}
                                hash="interviews"
                              >
                                {candidate
                                  ? `${candidate.firstName} ${candidate.lastName}`
                                  : "Open candidate"}
                              </Link>
                            </Button>
                          );
                        })}
                    </div>
                  </div>
                )}
                {interviews.length === 0 ? (
                  <p className="text-sm text-muted-foreground">
                    No interviews have been scheduled. Schedule one from a shortlisted candidate
                    profile.
                  </p>
                ) : (
                  interviews.map((interview) => {
                    const candidate = candidates.find((item) => item.id === interview.candidateId);
                    return (
                      <div key={interview.id} className="rounded-md border p-4">
                        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                          <div>
                            <Link
                              to="/staff/candidates/$candidateId"
                              params={{ candidateId: interview.candidateId }}
                              search={{ fromVacancy: vacancy.id }}
                              hash="interviews"
                              className="font-medium hover:underline"
                            >
                              {candidate
                                ? `${candidate.firstName} ${candidate.lastName}`
                                : "Candidate"}
                            </Link>
                            <p className="text-sm text-muted-foreground">
                              {interview.stageName}
                              {interview.confirmedSlot
                                ? ` · ${new Date(interview.confirmedSlot.startTime).toLocaleString()}`
                                : " · Time pending"}
                            </p>
                          </div>
                          <StatusBadge status={interview.status} />
                        </div>
                        {interviewCalendarNeedsRetry(interview) && (
                          <p className="mt-2 text-sm text-destructive">
                            Google invitation pending. Retry from Interviews.
                          </p>
                        )}
                        {isRealGoogleMeetUrl(interview.meetingJoinUrl) &&
                          !interviewCalendarNeedsRetry(interview) &&
                          interview.status === "Scheduled" && (
                            <a
                              href={interview.meetingJoinUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="mt-2 inline-block text-sm text-primary hover:underline"
                            >
                              Open meeting details
                            </a>
                          )}
                      </div>
                    );
                  })
                )}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="decision" className="pt-4">
            <DecisionPanel
              vacancyId={vacancy.id}
              managedInApplications={interviewSelections.some((item) =>
                ["First interview pending", "First round complete"].includes(
                  item.screeningDecision ?? "",
                ),
              )}
            />
          </TabsContent>

          <TabsContent value="shortlist" className="pt-4">
            <Card>
              <CardHeader className="flex flex-row items-center justify-between">
                <div>
                  <CardTitle>Candidate Screening & Shortlist</CardTitle>
                  <p className="text-sm text-muted-foreground mt-1">
                    Prepare every application first, then choose how many people receive the
                    detailed assessment.
                  </p>
                </div>
                <div className="flex gap-2">
                  {assessmentBatch?.status === "Assessment Completed" &&
                    shortlist?.status !== "Finalized" &&
                    !isShortlistMode && (
                      <Button variant="outline" onClick={startShortlistBuilder}>
                        Review Shortlist
                      </Button>
                    )}
                  {isShortlistMode && (
                    <>
                      <Button variant="outline" onClick={saveShortlistDraft}>
                        Save Draft
                      </Button>
                      <Button onClick={() => setFinalizeDialog(true)}>Finalize...</Button>
                    </>
                  )}
                  <Button variant="outline" onClick={() => setPoolDialogOpen(true)}>
                    Add from Candidate Pool
                  </Button>
                  <Button variant="outline" onClick={scanCandidatePool} disabled={scanningPool}>
                    <SearchCheck className="mr-2 h-4 w-4" />
                    {scanningPool ? "Matching Pool..." : "Find Pool Matches"}
                  </Button>
                  <Button
                    onClick={handlePrepareCandidates}
                    disabled={isPreparing || isShortlistMode}
                  >
                    {isPreparing ? "Preparing..." : "Prepare Applications"}
                  </Button>
                </div>
              </CardHeader>
              <CardContent className="space-y-6">
                <div className="rounded-lg border">
                  <div className="flex flex-col gap-1 border-b p-4">
                    <h3 className="font-semibold">Applications</h3>
                    <p className="text-sm text-muted-foreground">
                      Select for interview directly. CV analysis is optional; selecting does not
                      send an invitation.
                    </p>
                  </div>
                  <div className="grid gap-2 border-b p-4 sm:grid-cols-2 xl:grid-cols-4">
                    <Input
                      aria-label="Search applications"
                      placeholder="Search name or email"
                      value={applicationSearch}
                      onChange={(event) => setApplicationSearch(event.target.value)}
                    />
                    <select
                      aria-label="Filter applications by status"
                      className="h-10 rounded-md border bg-background px-3 text-sm"
                      value={applicationView}
                      onChange={(event) => setApplicationView(event.target.value)}
                    >
                      <option value="all">All applications</option>
                      <option value="review">To review</option>
                      <option value="selected">Selected for interview</option>
                      <option value="not-suitable">Not suitable</option>
                    </select>
                    <select
                      aria-label="Filter applications by CV source"
                      className="h-10 rounded-md border bg-background px-3 text-sm"
                      value={applicationSource}
                      onChange={(event) => setApplicationSource(event.target.value)}
                    >
                      <option value="all">All CV sources</option>
                      {applicationSources.map((source) => (
                        <option key={source} value={source}>
                          {source}
                        </option>
                      ))}
                    </select>
                    <select
                      aria-label="Sort applications"
                      className="h-10 rounded-md border bg-background px-3 text-sm"
                      value={applicationSort}
                      onChange={(event) => setApplicationSort(event.target.value)}
                    >
                      <option value="newest">Newest first</option>
                      <option value="score">Highest preliminary score</option>
                      <option value="name">Name A–Z</option>
                    </select>
                  </div>
                  <div
                    id="vacancy-application-list"
                    className="max-h-[30rem] divide-y overflow-y-auto"
                  >
                    {filteredApplications.length === 0 ? (
                      <p className="p-6 text-center text-sm text-muted-foreground">
                        No applications match these filters.
                      </p>
                    ) : (
                      filteredApplications.map((application) => {
                        const candidate = candidates.find(
                          (item) => item.id === application.candidateId,
                        );
                        const selected = selectedInterviewIds.has(application.candidateId);
                        const scheduled =
                          interviewSelections.some(
                            (item) =>
                              item.candidateId === application.candidateId &&
                              item.status === "Interview Scheduled",
                          ) ||
                          interviews.some(
                            (item) =>
                              item.candidateId === application.candidateId &&
                              item.status !== "Cancelled",
                          );
                        const canSelect =
                          ["New", "On Hold", "Shortlisted"].includes(application.status) &&
                          !candidate?.doNotContact &&
                          !candidate?.mergedIntoId &&
                          candidate?.stage !== "Archived";
                        const score = latestRuns.get(application.candidateId)?.preliminaryScore;
                        const viewed = Boolean(
                          candidate?.firstViewedAt ||
                          application.firstCvOpenedAt ||
                          viewedCandidates.has(application.candidateId),
                        );
                        return (
                          <div
                            key={application.id}
                            className={`flex flex-wrap items-center justify-between gap-3 p-4 ${viewed ? "bg-primary/5" : ""}`}
                          >
                            <div className="min-w-0">
                              <Link
                                to="/staff/candidates/$candidateId"
                                params={{ candidateId: application.candidateId }}
                                search={{ fromVacancy: vacancy.id }}
                                hash="applications"
                                onClick={() =>
                                  rememberReviewQueue(
                                    filteredApplications.map((item) => item.candidateId),
                                    "applications",
                                  )
                                }
                                className="font-medium hover:underline"
                              >
                                {candidate
                                  ? `${candidate.firstName} ${candidate.lastName}`
                                  : application.referenceId}
                              </Link>
                              {viewed && (
                                <Badge variant="secondary" className="ml-2">
                                  <Eye aria-hidden="true" className="mr-1 size-3" /> Viewed
                                </Badge>
                              )}
                              <p className="text-xs text-muted-foreground">
                                {application.firstCvOpenedAt
                                  ? `CV opened by ${application.firstCvOpenedBy ?? "HR"}`
                                  : "No recorded CV open"}
                              </p>
                              <p className="text-xs text-muted-foreground">
                                {application.source} · {candidate?.email ?? ""}
                                {score !== undefined ? ` · Score ${score}/100` : " · Not assessed"}
                              </p>
                              {candidate && (
                                <CandidateRemarkInline
                                  candidate={{
                                    id: candidate.id,
                                    name: `${candidate.firstName} ${candidate.lastName}`,
                                    remarks: candidate.remarks,
                                  }}
                                  canEdit={canManageCandidates}
                                  onSaved={async () => {
                                    await candidateService.hydrateCompatibilityCache(context);
                                    refreshScreening();
                                  }}
                                />
                              )}
                            </div>
                            <div className="flex flex-wrap items-center gap-2">
                              {selected ? (
                                <Badge>Selected for interview</Badge>
                              ) : application.status === "Rejected" &&
                                application.screeningDecision?.startsWith("Not suitable: ") ? (
                                <Badge variant="secondary">Not suitable</Badge>
                              ) : (
                                <StatusBadge status={application.status} />
                              )}
                              {!selected && canSelect && (
                                <Button
                                  size="sm"
                                  variant="outline"
                                  disabled={selectingCandidateId !== null}
                                  onClick={() => void selectForInterview(application.candidateId)}
                                >
                                  {selectingCandidateId === application.candidateId
                                    ? "Selecting..."
                                    : "Select for interview"}
                                </Button>
                              )}
                              {selected && !scheduled && canManageCandidates && (
                                <Button
                                  size="sm"
                                  variant="outline"
                                  disabled={selectingCandidateId !== null}
                                  onClick={() => void unselectForInterview(application.candidateId)}
                                >
                                  {selectingCandidateId === application.candidateId
                                    ? "Removing..."
                                    : "Unselect"}
                                </Button>
                              )}
                              {!selected &&
                                application.status === "Shortlisted" &&
                                canManageCandidates &&
                                vacancy.status === "Open" && (
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    disabled={shortlistingCandidateId !== null}
                                    onClick={() =>
                                      void unshortlistApplication(application.candidateId)
                                    }
                                  >
                                    {shortlistingCandidateId === application.candidateId
                                      ? "Removing..."
                                      : "Remove shortlist"}
                                  </Button>
                                )}
                            </div>
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
                  {[
                    ["Applications", applications.length],
                    ["Prepared", activeReviewRuns.filter((run) => run.status === "Ready").length],
                    [
                      "Needs review",
                      activeReviewRuns.filter((run) => run.status === "Needs Review").length,
                    ],
                    [
                      "Processing issues",
                      activeReviewRuns.filter((run) => run.status === "Processing Failed").length,
                    ],
                    [
                      "Not suitable",
                      reviewRuns.filter((run) =>
                        applicationByCandidate
                          .get(run.candidateId)
                          ?.screeningDecision?.startsWith("Not suitable: "),
                      ).length,
                    ],
                  ].map(([label, value]) => (
                    <div key={label} className="rounded-lg border bg-muted/20 p-3">
                      <div className="text-xs text-muted-foreground">{label}</div>
                      <div className="mt-1 text-2xl font-semibold">{value}</div>
                    </div>
                  ))}
                </div>

                {poolMatches.filter((match) => match.status !== "Dismissed").length > 0 && (
                  <div className="rounded-lg border border-sky-200 bg-sky-50/40">
                    <div className="border-b border-sky-200 p-4">
                      <h3 className="font-semibold">Candidate Pool Matches</h3>
                      <p className="text-sm text-muted-foreground">
                        Existing candidates ranked specifically against this vacancy. Nobody is
                        added to the recruitment process until HR confirms it here.
                      </p>
                    </div>
                    <div className="divide-y divide-sky-100">
                      {poolMatches
                        .filter((match) => match.status !== "Dismissed")
                        .map((match, index) => {
                          const candidate = candidates.find(
                            (item) => item.id === match.candidateId,
                          );
                          const missingCompulsory = match.compulsoryChecks.filter(
                            (check) => check.status !== "Confirmed",
                          ).length;
                          return (
                            <div
                              key={match.id}
                              className="grid gap-3 p-4 md:grid-cols-[3rem_1fr_auto_auto] md:items-center"
                            >
                              <span className="font-semibold text-muted-foreground">
                                #{index + 1}
                              </span>
                              <div>
                                <Link
                                  to="/staff/candidates/$candidateId"
                                  params={{ candidateId: match.candidateId }}
                                  search={{ fromVacancy: vacancy.id }}
                                  hash="applications"
                                  className="font-medium hover:underline"
                                >
                                  {candidate
                                    ? `${candidate.firstName} ${candidate.lastName}`
                                    : "Candidate"}
                                </Link>
                                <div className="mt-1 flex flex-wrap gap-2 text-xs text-muted-foreground">
                                  <Badge variant="outline">{match.band}</Badge>
                                  {match.matchedSkills.slice(0, 4).map((skill) => (
                                    <span key={skill}>{skill}</span>
                                  ))}
                                  {missingCompulsory > 0 && (
                                    <span className="text-amber-700">
                                      {missingCompulsory} compulsory item
                                      {missingCompulsory === 1 ? "" : "s"} to verify
                                    </span>
                                  )}
                                </div>
                              </div>
                              <div className="text-right">
                                <div className="text-xs text-muted-foreground">Match score</div>
                                <div className="text-lg font-semibold">
                                  {match.preliminaryScore}/100
                                </div>
                              </div>
                              {match.status === "Added to Screening" ? (
                                <Badge>Added to Screening</Badge>
                              ) : (
                                <Button
                                  size="sm"
                                  variant="outline"
                                  disabled={addingFromPool}
                                  onClick={() => addMatchedCandidate(match)}
                                >
                                  Add to Screening
                                </Button>
                              )}
                              <PreliminaryScoreExplanation
                                result={match}
                                vacancyTitle={vacancy.title}
                                currentVacancyVersion={vacancy.recordVersion}
                              />
                            </div>
                          );
                        })}
                    </div>
                  </div>
                )}

                <div className="rounded-lg border">
                  <div className="flex flex-col gap-4 border-b p-4 lg:flex-row lg:items-end lg:justify-between">
                    <div>
                      <h3 className="font-semibold">Preliminary review</h3>
                      <p className="text-sm text-muted-foreground">
                        CV text is reused where possible. OCR is reserved for scanned documents;
                        detailed AI is not used at this stage. Recommended CVs are ranked against
                        the same job requirements; a recommendation does not guarantee selection.
                      </p>
                    </div>
                    <div className="flex flex-wrap items-end gap-3">
                      <div className="w-44">
                        <label className="mb-1 block text-xs font-medium">People to assess</label>
                        <Input
                          type="number"
                          min={1}
                          max={Math.max(1, activeReviewRuns.length)}
                          value={targetSize}
                          onChange={(event) => {
                            const value = Number(event.target.value);
                            setTargetSize(Number.isFinite(value) ? Math.max(1, value) : 1);
                          }}
                        />
                      </div>
                      <div className="w-52">
                        <label
                          className="mb-1 block text-xs font-medium"
                          htmlFor="assessment-source"
                        >
                          CV source
                        </label>
                        <select
                          id="assessment-source"
                          className="h-10 w-full rounded-md border bg-background px-3 text-sm"
                          value={cvSourceFilter}
                          onChange={(event) =>
                            setCvSourceFilter(event.target.value as typeof cvSourceFilter)
                          }
                        >
                          <option value="all">All sources</option>
                          <option value="portal">Portal applications</option>
                          <option value="email">Email CVs</option>
                          <option value="manual">Manual / other uploads</option>
                          <option value="referral">Employee referrals</option>
                        </select>
                      </div>
                      <Button
                        variant="outline"
                        onClick={handleCreateAssessmentGroup}
                        disabled={activeReviewRuns.length === 0 || isPreparing}
                      >
                        Choose Assessment Group
                      </Button>
                      <Button
                        onClick={handleRunDetailedAssessment}
                        disabled={
                          !assessmentBatch ||
                          assessmentBatch.status !== "Draft" ||
                          isAssessing ||
                          editingAssessmentGroup
                        }
                      >
                        {isAssessing ? "Assessing..." : "Run Detailed Assessment"}
                      </Button>
                    </div>
                  </div>
                  {reviewRuns.length > 0 && (
                    <div className="flex flex-wrap gap-3 border-b p-4">
                      <Input
                        className="max-w-xs"
                        aria-label="Search CVs by name"
                        placeholder="Search candidate name"
                        value={reviewSearch}
                        onChange={(event) => setReviewSearch(event.target.value)}
                      />
                      <select
                        aria-label="Filter CV reviews"
                        className="h-10 rounded-md border bg-background px-3 text-sm"
                        value={reviewFilter}
                        onChange={(event) =>
                          setReviewFilter(event.target.value as typeof reviewFilter)
                        }
                      >
                        <option value="active">CVs to review</option>
                        <option value="recommended">Recommended CVs</option>
                        <option value="not-suitable">Not suitable</option>
                      </select>
                    </div>
                  )}
                  {reviewRuns.length === 0 ? (
                    <div className="p-8 text-center text-sm text-muted-foreground">
                      Applications are safely stored. Choose Prepare Applications to build the
                      preliminary review.
                    </div>
                  ) : visibleReviewRuns.length === 0 ? (
                    <div className="p-8 text-center text-sm text-muted-foreground">
                      No CVs match this view.
                    </div>
                  ) : (
                    <div className="divide-y">
                      {visibleReviewRuns.map((run, index) => {
                        const candidate = candidates.find((item) => item.id === run.candidateId);
                        const application = applicationByCandidate.get(run.candidateId);
                        const isNotSuitable =
                          application?.status === "Rejected" &&
                          application.screeningDecision?.startsWith("Not suitable: ");
                        const inclusion = inclusions.find(
                          (item) => item.candidateId === run.candidateId,
                        );
                        const selected = editingAssessmentGroup
                          ? assessmentSelection.has(run.candidateId)
                          : assessmentBatch?.selectedCandidateIds.includes(run.candidateId);
                        return (
                          <div
                            key={run.id}
                            className="grid gap-3 p-4 md:grid-cols-[3rem_1fr_auto_auto] md:items-center"
                          >
                            <span className="text-sm font-semibold text-muted-foreground">
                              #{index + 1}
                            </span>
                            <div>
                              <Link
                                to="/staff/candidates/$candidateId"
                                params={{ candidateId: run.candidateId }}
                                search={{ fromVacancy: vacancy.id }}
                                hash="applications"
                                className="font-medium hover:underline"
                              >
                                {candidate
                                  ? `${candidate.firstName} ${candidate.lastName}`
                                  : "Candidate"}
                              </Link>
                              <div className="mt-1 flex flex-wrap gap-2 text-xs text-muted-foreground">
                                <span>{run.documentRoute}</span>
                                <span>•</span>
                                <span>{run.band || run.status}</span>
                                {inclusion && <Badge variant="outline">{inclusion.source}</Badge>}
                                {selected && <Badge>Selected for assessment</Badge>}
                                {isNotSuitable && <Badge variant="secondary">Not suitable</Badge>}
                              </div>
                              {isNotSuitable && (
                                <p className="mt-2 text-sm text-muted-foreground">
                                  HR remark:{" "}
                                  {application.screeningDecision?.slice("Not suitable: ".length)}
                                </p>
                              )}
                            </div>
                            <StatusBadge status={run.status} />
                            <div className="flex items-center justify-end gap-3 text-right">
                              {editingAssessmentGroup && assessmentBatch?.status === "Draft" && (
                                <Button
                                  size="sm"
                                  variant={selected ? "secondary" : "outline"}
                                  disabled={selected && pinnedCandidateIds.has(run.candidateId)}
                                  onClick={() =>
                                    setAssessmentSelection((current) => {
                                      const next = new Set(current);
                                      if (next.has(run.candidateId)) next.delete(run.candidateId);
                                      else next.add(run.candidateId);
                                      return next;
                                    })
                                  }
                                >
                                  {selected ? "Remove" : "Select"}
                                </Button>
                              )}
                              {isNotSuitable ? (
                                <Button
                                  size="sm"
                                  variant="outline"
                                  disabled={savingSuitability}
                                  onClick={() => void saveSuitability(run.candidateId, "restore")}
                                >
                                  Restore
                                </Button>
                              ) : ["New", "On Hold"].includes(application?.status ?? "") ? (
                                <Button
                                  size="sm"
                                  variant="outline"
                                  disabled={savingSuitability || Boolean(selected)}
                                  onClick={() => {
                                    setRejectCandidateId(run.candidateId);
                                    setRejectionRemark("");
                                  }}
                                >
                                  Not suitable
                                </Button>
                              ) : null}
                              <div>
                                <div className="text-xs text-muted-foreground">
                                  Preliminary score
                                </div>
                                <div className="font-semibold">
                                  {run.preliminaryScore ?? "—"}/100
                                </div>
                              </div>
                            </div>
                            {run.preliminaryScore !== undefined && (
                              <PreliminaryScoreExplanation
                                result={run}
                                vacancyTitle={vacancy.title}
                                currentVacancyVersion={vacancy.recordVersion}
                              />
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                {assessmentBatch && (
                  <div className="rounded-lg border border-primary/20 bg-primary/5 p-4">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <div className="font-semibold">Detailed assessment group</div>
                        <p className="text-sm text-muted-foreground">
                          {assessmentBatch.selectedCandidateIds.length} people selected, including{" "}
                          {assessmentBatch.recommendedCandidateIds.length} recommended and{" "}
                          {assessmentBatch.hrAddedCandidateIds.length} explicitly added by HR.
                        </p>
                      </div>
                      <div className="flex items-center gap-2">
                        <StatusBadge status={assessmentBatch.status} />
                        {assessmentBatch.status === "Draft" && !editingAssessmentGroup && (
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => {
                              setAssessmentSelection(new Set(assessmentBatch.selectedCandidateIds));
                              setEditingAssessmentGroup(true);
                            }}
                          >
                            Adjust Group
                          </Button>
                        )}
                      </div>
                    </div>
                    {editingAssessmentGroup && (
                      <div className="mt-4 flex flex-col gap-3 border-t border-primary/15 pt-4 md:flex-row md:items-end">
                        <div className="flex-1">
                          <Label>Reason for changing the group</Label>
                          <Input
                            className="mt-1"
                            value={assessmentChangeReason}
                            onChange={(event) => setAssessmentChangeReason(event.target.value)}
                            placeholder="Why is HR replacing or changing the proposed candidates?"
                          />
                        </div>
                        <div className="text-sm font-medium">
                          {assessmentSelection.size} / {assessmentBatch.targetSize} selected
                        </div>
                        <Button
                          variant="outline"
                          onClick={() => {
                            setEditingAssessmentGroup(false);
                            setAssessmentSelection(new Set(assessmentBatch.selectedCandidateIds));
                            setAssessmentChangeReason("");
                          }}
                        >
                          Cancel
                        </Button>
                        <Button
                          onClick={saveAssessmentGroupChanges}
                          disabled={
                            assessmentSelection.size !== assessmentBatch.targetSize ||
                            assessmentChangeReason.trim().length < 5
                          }
                        >
                          Save Changes
                        </Button>
                      </div>
                    )}
                  </div>
                )}

                {isShortlistMode && (
                  <div className="mb-6 p-4 bg-muted/30 border rounded-md">
                    <div className="flex items-center justify-between">
                      <div className="w-1/2">
                        <label className="text-sm font-medium mb-2 block">
                          Target Shortlist Size
                        </label>
                        <div className="flex items-center gap-3">
                          <Slider
                            value={[targetSize]}
                            min={1}
                            max={Math.max(1, assessmentScores.length)}
                            step={1}
                            onValueChange={(v) => setTargetSize(v[0] ?? 5)}
                            className="flex-1"
                          />
                          <Input
                            type="number"
                            min={1}
                            max={Math.max(1, assessmentScores.length)}
                            value={targetSize}
                            onChange={(e) => {
                              const n = parseInt(e.target.value, 10);
                              setTargetSize(Number.isFinite(n) ? Math.max(1, n) : 1);
                            }}
                            className="w-20 text-center"
                          />
                        </div>
                        <p className="mt-1 text-xs text-muted-foreground">
                          {`Pre-selects the top ${targetSize} scored candidate${targetSize === 1 ? "" : "s"}. You can adjust the selection, but the final shortlist must contain this number and every ranking override needs a reason.`}
                        </p>
                      </div>
                      <div className="text-right">
                        <div className="text-sm text-muted-foreground">Currently Selected</div>
                        <div
                          className={`text-2xl font-bold ${selectedCandidateIds.size > targetSize ? "text-amber-600" : ""}`}
                        >
                          {selectedCandidateIds.size}{" "}
                          <span className="text-lg text-muted-foreground font-normal">
                            / {targetSize}
                          </span>
                        </div>
                      </div>
                    </div>
                  </div>
                )}

                {shortlist?.status === "Finalized" && !isShortlistMode && (
                  <div className="mb-6 p-4 bg-emerald-50 border border-emerald-200 rounded-md text-emerald-900">
                    <h4 className="font-semibold flex items-center gap-2">
                      <StatusBadge status="Finalized" /> Shortlist Finalized
                    </h4>
                    <p className="text-sm mt-1">
                      This shortlist was confirmed on{" "}
                      {new Date(shortlist.updatedAt).toLocaleString()}. Candidates have been moved
                      to the appropriate stages.
                    </p>
                  </div>
                )}

                {assessmentScores.length === 0 ? (
                  <div className="text-center py-10 text-muted-foreground">
                    No detailed assessments yet. Prepare the applications, choose the assessment
                    group and run the detailed assessment.
                  </div>
                ) : (
                  <div className="space-y-4">
                    {assessmentScores.map((score, idx) => {
                      const candidate = candidates.find((c) => c.id === score.candidateId);
                      if (!candidate) return null;

                      const isTopN = idx < targetSize;
                      const isSelected = selectedCandidateIds.has(candidate.id);

                      // Only show outside top N if in Shortlist Builder or if selected
                      if (!isShortlistMode && idx >= targetSize && !isSelected) return null;

                      return (
                        <div
                          key={score.id}
                          className={`flex items-center justify-between p-4 border rounded-md transition-colors ${isSelected ? "bg-primary/5 border-primary/20" : ""}`}
                        >
                          <div className="flex items-center gap-4">
                            <div
                              className={`flex h-10 w-10 items-center justify-center rounded-full font-bold ${isSelected ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground"}`}
                            >
                              #{idx + 1}
                            </div>
                            <div>
                              <Link
                                to="/staff/candidates/$candidateId"
                                params={{ candidateId: candidate.id }}
                                search={{ fromVacancy: vacancy.id }}
                                hash="applications"
                                className="font-medium hover:underline"
                              >
                                {candidate.firstName} {candidate.lastName}
                              </Link>
                              <div className="text-sm text-muted-foreground flex gap-3 mt-1 items-center">
                                <span>{candidate.currentTitle || "No Title"}</span>
                                <span>•</span>
                                <span>
                                  Score:{" "}
                                  <strong
                                    className={
                                      score.overallScore >= 80
                                        ? "text-emerald-600"
                                        : score.overallScore >= 60
                                          ? "text-amber-600"
                                          : "text-red-600"
                                    }
                                  >
                                    {score.overallScore}/100
                                  </strong>
                                </span>
                                {candidate.doNotContact && (
                                  <Badge variant="destructive" className="ml-2">
                                    Do Not Contact
                                  </Badge>
                                )}
                                {score.missingData.length > 0 && (
                                  <span className="text-amber-600 flex items-center gap-1">
                                    <XCircle className="h-3 w-3" /> Incomplete
                                  </span>
                                )}
                              </div>
                            </div>
                          </div>
                          <div className="flex gap-2 items-center">
                            {isShortlistMode && (
                              <Button
                                variant={isSelected ? "secondary" : "outline"}
                                onClick={() => handleToggleShortlistCandidate(candidate.id)}
                              >
                                {isSelected ? "Remove" : "Select"}
                              </Button>
                            )}
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => setSelectedScore(score)}
                            >
                              View
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </CardContent>
            </Card>

            <Dialog open={poolDialogOpen} onOpenChange={setPoolDialogOpen}>
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>Add from Candidate Pool</DialogTitle>
                </DialogHeader>
                <div className="space-y-4">
                  <div className="space-y-2">
                    <Label>Candidate</Label>
                    <SearchableSelect
                      value={poolCandidateId}
                      onValueChange={(value) => {
                        setPoolCandidateId(value);
                        const candidate = candidates.find((item) => item.id === value);
                        setPoolCvRecordId(candidate?.latestCvRecordId || "");
                      }}
                      placeholder={"Select a candidate"}
                      options={[
                        ...candidates
                          .filter(
                            (candidate) =>
                              !candidate.mergedIntoId && candidate.stage !== "Archived",
                          )
                          .map((candidate) => ({
                            value: candidate.id,
                            label:
                              candidate.firstName +
                              " " +
                              candidate.lastName +
                              " " +
                              "·" +
                              " " +
                              candidate.email,
                          })),
                      ]}
                    />
                  </div>
                  <div className="space-y-2">
                    <Label>CV version</Label>
                    <Select value={poolCvRecordId} onValueChange={setPoolCvRecordId}>
                      <SelectTrigger>
                        <SelectValue placeholder="Select the CV to use" />
                      </SelectTrigger>
                      <SelectContent>
                        {poolCandidateCvs.map((record) => (
                          <SelectItem key={record.id} value={record.id}>
                            {record.originalFileName} ·{" "}
                            {new Date(record.receivedAt).toLocaleDateString()}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-2">
                    <Label>Reason for adding this person</Label>
                    <Input
                      value={poolReason}
                      onChange={(event) => setPoolReason(event.target.value)}
                      placeholder="Relevant previous interview or experience"
                    />
                  </div>
                </div>
                <DialogFooter>
                  <Button variant="outline" onClick={() => setPoolDialogOpen(false)}>
                    Cancel
                  </Button>
                  <Button
                    onClick={handleAddFromPool}
                    disabled={
                      addingFromPool ||
                      !poolCandidateId ||
                      !poolCvRecordId ||
                      poolReason.trim().length < 5
                    }
                  >
                    {addingFromPool ? "Adding..." : "Add to Screening"}
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>

            <Dialog
              open={firstRoundCandidateId !== null}
              onOpenChange={(open) => {
                if (!open && selectingCandidateId === null) {
                  setFirstRoundCandidateId(null);
                  setFirstRoundRemark("");
                }
              }}
            >
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>
                    {firstRoundCandidateId &&
                    interviewSelections.some(
                      (item) =>
                        item.candidateId === firstRoundCandidateId &&
                        item.screeningDecision === "First interview pending",
                    )
                      ? "First interview outcome"
                      : "First-round decision"}
                  </DialogTitle>
                </DialogHeader>
                <p className="text-sm text-muted-foreground">
                  Record what happened. A scheduled interview stays in the first-interview list
                  until HR records its completed outcome.
                </p>
                <div className="space-y-2">
                  <Label htmlFor="first-round-method">How was the first interview handled?</Label>
                  <Select
                    value={firstRoundMethod}
                    onValueChange={(value) => setFirstRoundMethod(value as typeof firstRoundMethod)}
                  >
                    <SelectTrigger id="first-round-method">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="Scheduled">
                        {firstRoundCandidateId &&
                        interviewSelections.some(
                          (item) =>
                            item.candidateId === firstRoundCandidateId &&
                            item.screeningDecision === "First interview pending",
                        )
                          ? "Completed in app"
                          : "Schedule in app"}
                      </SelectItem>
                      <SelectItem value="Phone">Phone call completed</SelectItem>
                      <SelectItem value="In-Person">In-person interview completed</SelectItem>
                      <SelectItem value="Waived">Interview waived</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                {firstRoundMethod !== "Waived" && firstRoundMethod !== "Scheduled" && (
                  <div className="space-y-2">
                    <Label htmlFor="first-round-date">Conversation date</Label>
                    <Input
                      id="first-round-date"
                      type="date"
                      value={roundDate}
                      max={new Date().toISOString().slice(0, 10)}
                      onChange={(event) => setRoundDate(event.target.value)}
                    />
                  </div>
                )}
                <div className="space-y-2">
                  <Label htmlFor="first-round-remark">HR remark *</Label>
                  <Textarea
                    id="first-round-remark"
                    value={firstRoundRemark}
                    maxLength={2000}
                    onChange={(event) => setFirstRoundRemark(event.target.value)}
                    placeholder="Record the discussion and why this candidate should continue; if waived, explain why."
                  />
                </div>
                <DialogFooter>
                  <Button
                    variant="outline"
                    disabled={selectingCandidateId !== null}
                    onClick={() => setFirstRoundCandidateId(null)}
                  >
                    Cancel
                  </Button>
                  <Button
                    disabled={
                      selectingCandidateId !== null ||
                      firstRoundRemark.trim().length < 5 ||
                      (firstRoundMethod !== "Waived" &&
                        firstRoundMethod !== "Scheduled" &&
                        !roundDate)
                    }
                    onClick={() =>
                      firstRoundCandidateId && void selectForInterview(firstRoundCandidateId)
                    }
                  >
                    {selectingCandidateId !== null
                      ? "Saving..."
                      : firstRoundMethod === "Scheduled" &&
                          !interviewSelections.some(
                            (item) =>
                              item.candidateId === firstRoundCandidateId &&
                              item.screeningDecision === "First interview pending",
                          )
                        ? "Continue to scheduling"
                        : "Move to second shortlist"}
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>

            <Dialog
              open={skipInterviewCandidateId !== null}
              onOpenChange={(open) => {
                if (!open && !skippingInterview) {
                  setSkipInterviewCandidateId(null);
                  setSkipInterviewReason("");
                }
              }}
            >
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>Second-round decision</DialogTitle>
                </DialogHeader>
                <p className="text-sm text-muted-foreground">
                  Record whether the interview happened in the app, outside it, or was waived. A
                  remark is required. Moving to Offer does not send an offer or start onboarding.
                </p>
                <div className="space-y-2">
                  <Label htmlFor="second-round-method">How was the second interview handled?</Label>
                  <Select
                    value={secondRoundMethod}
                    onValueChange={(value) =>
                      setSecondRoundMethod(value as typeof secondRoundMethod)
                    }
                  >
                    <SelectTrigger id="second-round-method">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="Phone">Phone call completed</SelectItem>
                      <SelectItem value="In-Person">In-person interview completed</SelectItem>
                      <SelectItem value="Waived">Interview waived</SelectItem>
                      <SelectItem value="Scheduled">Completed in this app</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                {secondRoundMethod !== "Waived" && secondRoundMethod !== "Scheduled" && (
                  <div className="space-y-2">
                    <Label htmlFor="second-round-date">Conversation date</Label>
                    <Input
                      id="second-round-date"
                      type="date"
                      value={roundDate}
                      max={new Date().toISOString().slice(0, 10)}
                      onChange={(event) => setRoundDate(event.target.value)}
                    />
                  </div>
                )}
                <div className="space-y-2">
                  <Label htmlFor="skip-interview-reason">HR decision remark</Label>
                  <Textarea
                    id="skip-interview-reason"
                    value={skipInterviewReason}
                    maxLength={2000}
                    onChange={(event) => setSkipInterviewReason(event.target.value)}
                    placeholder="Record the outcome and why this candidate should proceed to Offer; if waived, explain why."
                  />
                </div>
                <DialogFooter>
                  <Button
                    variant="outline"
                    disabled={skippingInterview}
                    onClick={() => setSkipInterviewCandidateId(null)}
                  >
                    Cancel
                  </Button>
                  <Button
                    disabled={
                      skippingInterview ||
                      skipInterviewReason.trim().length < 10 ||
                      (!["Waived", "Scheduled"].includes(secondRoundMethod) && !roundDate)
                    }
                    onClick={() => void skipInterviewToOffer()}
                  >
                    {skippingInterview ? "Saving..." : "Proceed to offer"}
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>

            <Dialog
              open={rejectCandidateId !== null}
              onOpenChange={(open) => {
                if (!open && !savingSuitability) {
                  setRejectCandidateId(null);
                  setRejectionRemark("");
                }
              }}
            >
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>Mark CV as not suitable</DialogTitle>
                </DialogHeader>
                <div className="space-y-2">
                  <Label htmlFor="cv-rejection-remark">Private HR remark</Label>
                  <Textarea
                    id="cv-rejection-remark"
                    value={rejectionRemark}
                    maxLength={500}
                    onChange={(event) => setRejectionRemark(event.target.value)}
                    placeholder="For example: required infrastructure project experience is not shown"
                  />
                  <p className="text-xs text-muted-foreground">
                    State a job-related reason. This stays in HR review and is not emailed to the
                    candidate. You can restore the CV later.
                  </p>
                </div>
                <DialogFooter>
                  <Button
                    variant="outline"
                    disabled={savingSuitability}
                    onClick={() => setRejectCandidateId(null)}
                  >
                    Cancel
                  </Button>
                  <Button
                    variant="destructive"
                    disabled={savingSuitability || rejectionRemark.trim().length < 5}
                    onClick={() => {
                      if (rejectCandidateId)
                        void saveSuitability(rejectCandidateId, "not-suitable");
                    }}
                  >
                    {savingSuitability ? "Saving..." : "Mark not suitable"}
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>

            <Dialog
              open={declineShortlistCandidateId !== null}
              onOpenChange={(open) => {
                if (!open && !decliningShortlist) {
                  setDeclineShortlistCandidateId(null);
                  setDeclineShortlistRemark("");
                }
              }}
            >
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>Mark this application not suitable?</DialogTitle>
                </DialogHeader>
                <div className="space-y-2">
                  <Label htmlFor="first-shortlist-decision">HR review remark</Label>
                  <Textarea
                    id="first-shortlist-decision"
                    value={declineShortlistRemark}
                    maxLength={500}
                    onChange={(event) => setDeclineShortlistRemark(event.target.value)}
                    placeholder="Briefly note the job-related reason after your call or review"
                  />
                  <p className="text-xs text-muted-foreground">
                    This closes this vacancy application, not the candidate's shared profile or CV.
                    Do not use age or other protected characteristics as the reason.
                  </p>
                </div>
                <DialogFooter>
                  <Button
                    variant="outline"
                    disabled={decliningShortlist}
                    onClick={() => setDeclineShortlistCandidateId(null)}
                  >
                    Cancel
                  </Button>
                  <Button
                    variant="destructive"
                    disabled={decliningShortlist || declineShortlistRemark.trim().length < 5}
                    onClick={() => void declineFirstShortlist()}
                  >
                    {decliningShortlist ? "Saving..." : "Mark not suitable"}
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>

            <Dialog
              open={contactCandidateId !== null}
              onOpenChange={(open) => {
                if (!open && !savingContact) setContactCandidateId(null);
              }}
            >
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>Record a call or offline interview</DialogTitle>
                </DialogHeader>
                <p className="text-sm text-muted-foreground">
                  Record what happened, then decide whether to move this application to the second
                  shortlist. No meeting invitation will be sent.
                </p>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label htmlFor="vacancy-contact-channel">Conversation</Label>
                    <Select
                      value={contactChannel}
                      onValueChange={(value) => setContactChannel(value as "Phone" | "In-Person")}
                    >
                      <SelectTrigger id="vacancy-contact-channel">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="Phone">Phone call</SelectItem>
                        <SelectItem value="In-Person">In person</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="vacancy-contact-outcome">Outcome</Label>
                    <Select
                      value={contactOutcome}
                      onValueChange={(value) => setContactOutcome(value as typeof contactOutcome)}
                    >
                      <SelectTrigger id="vacancy-contact-outcome">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="Interested">Interested</SelectItem>
                        <SelectItem value="Not Interested">Not interested</SelectItem>
                        <SelectItem value="Follow-up Required">Follow-up needed</SelectItem>
                        <SelectItem value="Interview Arranged">
                          Interview arranged elsewhere
                        </SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="vacancy-contact-date">When</Label>
                  <Input
                    id="vacancy-contact-date"
                    type="datetime-local"
                    value={contactDate}
                    onChange={(event) => setContactDate(event.target.value)}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="vacancy-contact-notes">HR remark</Label>
                  <Textarea
                    id="vacancy-contact-notes"
                    value={contactNotes}
                    onChange={(event) => setContactNotes(event.target.value)}
                    placeholder="What did you discuss and what should happen next?"
                  />
                </div>
                <DialogFooter>
                  <Button
                    variant="outline"
                    disabled={savingContact}
                    onClick={() => setContactCandidateId(null)}
                  >
                    Cancel
                  </Button>
                  <Button
                    disabled={savingContact || !contactDate || contactNotes.trim().length < 5}
                    onClick={() => void saveContactLog()}
                  >
                    {savingContact ? "Saving..." : "Save conversation"}
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>

            {/* Override Intercept Dialog */}
            <Dialog
              open={!!overrideDialog?.open}
              onOpenChange={(open) => {
                if (!open && overrideDialog) {
                  overrideDialog.reject();
                  setOverrideDialog(null);
                  setOverrideReason("");
                }
              }}
            >
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>Override Required</DialogTitle>
                </DialogHeader>
                <div className="space-y-4">
                  <p className="text-sm">
                    {overrideDialog?.type === "excluded_top" &&
                      "You are removing a top-ranked candidate from the shortlist. Please provide a justification."}
                    {overrideDialog?.type === "included_low" &&
                      "You are adding a lower-ranked candidate to the shortlist. Please provide a justification."}
                    {overrideDialog?.type === "included_unscored" &&
                      "You are adding an unscored candidate to the shortlist. Please provide a justification."}
                  </p>
                  <Input
                    placeholder="Enter reason..."
                    value={overrideReason}
                    onChange={(e) => setOverrideReason(e.target.value)}
                    autoFocus
                  />
                </div>
                <DialogFooter>
                  <Button
                    variant="outline"
                    onClick={() => {
                      overrideDialog?.reject();
                      setOverrideDialog(null);
                      setOverrideReason("");
                    }}
                  >
                    Cancel
                  </Button>
                  <Button
                    disabled={overrideReason.trim().length < 3}
                    onClick={() => {
                      overrideDialog?.resolve(overrideReason);
                      setOverrideDialog(null);
                      setOverrideReason("");
                    }}
                  >
                    Confirm
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>

            {/* Finalize Dialog */}
            <Dialog open={finalizeDialog} onOpenChange={setFinalizeDialog}>
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>Finalize Shortlist</DialogTitle>
                </DialogHeader>
                <div className="space-y-4">
                  <p className="text-sm">
                    You have selected <strong>{selectedCandidateIds.size}</strong> candidates for
                    the shortlist.
                  </p>
                  <div className="space-y-2">
                    <Label>Action for Unselected Candidates</Label>
                    <Select
                      value={unselectedAction}
                      onValueChange={(value: "On Hold" | "Not Selected") =>
                        setUnselectedAction(value)
                      }
                    >
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="On Hold">Place On Hold</SelectItem>
                        <SelectItem value="Not Selected">Mark Not Selected</SelectItem>
                      </SelectContent>
                    </Select>
                    <p className="text-xs text-muted-foreground">
                      Unselected candidates will be moved to this stage. They are never deleted.
                    </p>
                  </div>
                </div>
                <DialogFooter>
                  <Button variant="outline" onClick={() => setFinalizeDialog(false)}>
                    Cancel
                  </Button>
                  <Button onClick={confirmFinalizeShortlist}>Finalize & Update Stages</Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>

            <Dialog open={!!selectedScore} onOpenChange={(open) => !open && setSelectedScore(null)}>
              <DialogContent className="max-w-2xl max-h-[85vh] overflow-y-auto">
                <DialogHeader>
                  <DialogTitle>Score Breakdown</DialogTitle>
                </DialogHeader>
                {selectedScore && (
                  <div className="space-y-6">
                    <div className="grid grid-cols-3 gap-4">
                      <div className="p-4 border rounded-md bg-muted/30">
                        <div className="text-sm text-muted-foreground">Overall Score</div>
                        <div className="text-3xl font-bold">{selectedScore.overallScore}</div>
                      </div>
                      <div className="p-4 border rounded-md bg-muted/30 col-span-2">
                        <div className="text-sm text-muted-foreground mb-2">Categories</div>
                        <div className="space-y-1 text-sm">
                          <div className="flex justify-between">
                            <span>Experience (40%)</span>{" "}
                            <strong>{selectedScore.categoryScores.Experience}</strong>
                          </div>
                          <div className="flex justify-between">
                            <span>Profile Match (40%)</span>{" "}
                            <strong>{selectedScore.categoryScores.Profile}</strong>
                          </div>
                          <div className="flex justify-between">
                            <span>Location (20%)</span>{" "}
                            <strong>{selectedScore.categoryScores.Location}</strong>
                          </div>
                        </div>
                      </div>
                    </div>

                    <div className="p-4 bg-primary/5 border border-primary/20 rounded-md">
                      <h4 className="font-semibold mb-1 text-primary">Evidence & Explanation</h4>
                      <p className="text-sm">{selectedScore.evidence}</p>
                    </div>

                    {selectedScore.strengths.length > 0 && (
                      <div>
                        <h4 className="font-semibold text-emerald-700 mb-2 flex items-center gap-2">
                          <PlayCircle className="h-4 w-4" /> Strengths
                        </h4>
                        <ul className="list-disc pl-5 text-sm space-y-1">
                          {selectedScore.strengths.map((s, i) => (
                            <li key={i}>{s}</li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {selectedScore.risks.length > 0 && (
                      <div>
                        <h4 className="font-semibold text-amber-700 mb-2 flex items-center gap-2">
                          <PauseCircle className="h-4 w-4" /> Risks & Watch-outs
                        </h4>
                        <ul className="list-disc pl-5 text-sm space-y-1">
                          {selectedScore.risks.map((s, i) => (
                            <li key={i}>{s}</li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {selectedScore.missingData.length > 0 && (
                      <div className="p-3 bg-muted border rounded-md">
                        <h4 className="font-semibold text-muted-foreground mb-2 flex items-center gap-2">
                          <XCircle className="h-4 w-4" /> Missing Data
                        </h4>
                        <ul className="list-disc pl-5 text-sm space-y-1 text-muted-foreground">
                          {selectedScore.missingData.map((s, i) => (
                            <li key={i}>{s}</li>
                          ))}
                        </ul>
                        <p className="text-xs mt-2 text-muted-foreground italic">
                          Missing data negatively impacts the score. Values are never inferred if
                          absent.
                        </p>
                      </div>
                    )}

                    <div className="text-xs text-muted-foreground pt-4 border-t flex justify-between">
                      <span>Model: {selectedScore.modelRulesVersion}</span>
                      <span>Run Time: {new Date(selectedScore.timestamp).toLocaleString()}</span>
                    </div>
                  </div>
                )}
                <DialogFooter>
                  <Button onClick={() => setSelectedScore(null)}>Close</Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>
          </TabsContent>

          <TabsContent value="activity" className="min-h-[500px] pt-4">
            <AuditViewer entityId={vacancy.id} entityType="vacancy" />
          </TabsContent>

          <TabsContent value="versions" className="pt-4">
            <Card>
              <CardHeader>
                <CardTitle>Vacancy Version History</CardTitle>
              </CardHeader>
              <CardContent>
                <p className="mb-4 text-sm text-muted-foreground">
                  Every saved vacancy change appears below. This is revision {vacancy.recordVersion}
                  .
                </p>
                <AuditViewer entityId={vacancy.id} entityType="vacancy" />
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="audit" className="min-h-[500px]">
            <AuditViewer entityId={vacancy.id} entityType="vacancy" />
          </TabsContent>
        </Tabs>
        {folderDialog && (
          <ShortlistFolderDialog
            key={folderDialog.applicationId}
            folders={shortlistFolders}
            candidateName={filingCandidateName}
            currentFolderId={filingApplication?.shortlistFolderId}
            loading={folderLoading}
            folderLoadError={folderLoadError}
            onRetry={() => void loadShortlistFolders()}
            onCreate={async (name) => {
              const created = await createShortlistFolderFn({ data: { actor: serverActor, name } });
              setShortlistFolders((current) =>
                [...current, created].sort((left, right) => left.name.localeCompare(right.name)),
              );
              return created;
            }}
            onChoose={(folder) => shortlistApplication(folderDialog.candidateId, folder)}
            onClose={() => setFolderDialog(null)}
          />
        )}
        <Dialog
          open={Boolean(previewApplication)}
          onOpenChange={(open) => !open && setPreviewApplicationId(null)}
        >
          <DialogContent className="max-h-[90dvh] max-w-2xl overflow-y-auto">
            <DialogHeader>
              <DialogTitle>
                {previewCandidate
                  ? `${previewCandidate.firstName} ${previewCandidate.lastName}`
                  : "Application preview"}
              </DialogTitle>
            </DialogHeader>
            {previewApplication && (
              <div className="space-y-5 text-sm">
                <p className="text-muted-foreground">
                  {previewApplication.referenceId} · {previewApplication.source}
                </p>
                <dl className="grid grid-cols-1 gap-3 rounded-lg border p-4 sm:grid-cols-2">
                  {(
                    [
                      ["Email", previewCandidate?.email],
                      ["Phone", previewCandidate?.phone],
                      ["Current company", previewCandidate?.currentCompany],
                      ["Current title", previewCandidate?.currentTitle],
                      ["Current location", previewCandidate?.location],
                      ["Nationality", previewCandidate?.nationality],
                      [
                        "Experience",
                        previewCandidate?.yearsOfExperience == null
                          ? undefined
                          : `${previewCandidate.yearsOfExperience} years`,
                      ],
                      ["Work authorisation", previewCandidate?.workEligibility],
                      ["Notice period", previewApplication.noticePeriod],
                      ["Current salary", previewCandidate?.currentSalary],
                      [
                        "Expected salary",
                        previewApplication.salaryExpectation ?? previewCandidate?.expectedSalary,
                      ],
                    ] as const
                  ).map(([label, value]) => (
                    <div key={label}>
                      <dt className="text-muted-foreground">{label}</dt>
                      <dd className="font-medium">{value || "Not provided"}</dd>
                    </div>
                  ))}
                </dl>
                {previewApplication.screeningAnswers.length > 0 && (
                  <section className="space-y-2">
                    <h3 className="font-semibold">Application answers</h3>
                    {previewApplication.screeningAnswers.map((answer, index) => (
                      <div key={`${answer.question}-${index}`} className="rounded-lg border p-3">
                        <p className="font-medium">{answer.question}</p>
                        <p className="mt-1 text-muted-foreground">{answer.answer}</p>
                      </div>
                    ))}
                  </section>
                )}
                {previewApplication.coverNote && (
                  <section>
                    <h3 className="font-semibold">Cover note</h3>
                    <p className="mt-1 whitespace-pre-wrap">{previewApplication.coverNote}</p>
                  </section>
                )}
                <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-4">
                  <CandidateCvActions
                    applicationId={previewApplication.id}
                    fileName="Candidate CV"
                    firstOpenedAt={previewApplication.firstCvOpenedAt}
                    firstOpenedBy={previewApplication.firstCvOpenedBy}
                  />
                  {canManageCandidates &&
                    vacancy.status === "Open" &&
                    ["New", "On Hold"].includes(previewApplication.status) &&
                    !previewCandidate?.doNotContact &&
                    !previewCandidate?.mergedIntoId &&
                    previewCandidate?.stage !== "Archived" && (
                      <Button
                        type="button"
                        size="sm"
                        onClick={() => {
                          setPreviewApplicationId(null);
                          chooseFolderFor(previewApplication.candidateId, previewApplication.id);
                        }}
                      >
                        <Folder className="size-4" /> Shortlist
                      </Button>
                    )}
                  <Button asChild variant="outline" size="sm">
                    <Link
                      to="/staff/candidates/$candidateId"
                      params={{ candidateId: previewApplication.candidateId }}
                      search={{ fromVacancy: vacancy.id }}
                      hash="applications"
                      onClick={() =>
                        rememberReviewQueue(
                          pipelineApplications.map((item) => item.candidateId),
                          "pipeline",
                        )
                      }
                    >
                      Full profile
                    </Link>
                  </Button>
                </div>
              </div>
            )}
          </DialogContent>
        </Dialog>
      </div>
    </RequirePermission>
  );
}
