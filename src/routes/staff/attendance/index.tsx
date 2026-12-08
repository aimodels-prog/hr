import { SearchableSelect } from "@/components/ui/searchable-select";
import { recordedAttendanceHours } from "@/lib/data/recorded-hours";
import { isGreenWorkday } from "@/lib/data/working-hours";
import { attendanceDayCredit } from "@/lib/data/attendance-day-credit";
import { siteVisitNeedsHrReview, siteVisitsForReview } from "@/lib/data/site-visit-review";
import { createFileRoute, Link, useLocation } from "@tanstack/react-router";
import { employeeSearch, useEmployeeFilter } from "@/components/employees/employee-filter";
import {
  ATTENDANCE_LIST_FILTERS,
  attendanceListSearch,
  dailyAttendanceStatus,
  defaultAttendanceLocation,
  matchesAttendanceListFilter,
} from "@/lib/data/attendance-list";
import { isApprovedRemoteWork, organisationDate } from "@/lib/data/approved-leave";
import { SettingsService } from "@/lib/data/settings-service";
import { AttendanceTrackingSettings } from "@/components/attendance/tracking-settings";
import { OfficeExceptions } from "@/components/attendance/office-exceptions";
import { ExportMenu } from "@/components/ui/export-menu";
import { downloadExcel, downloadCsvExport } from "@/lib/data/excel-export";
import { VIA_OFFICE_SCHEDULE } from "@/lib/data/office-schedule";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { format, parseISO } from "date-fns";
import {
  CheckCircle2,
  Copy,
  DoorOpen,
  FileUp,
  LocateFixed,
  MapPin,
  PencilLine,
  RefreshCw,
  Settings2,
  XCircle,
} from "lucide-react";
import { toast } from "sonner";

import { LocationMap } from "@/components/attendance/location-map";
import { RequirePermission, useCurrentUser } from "@/lib/auth";
import { AttendanceService } from "@/lib/data/attendance-service";
import { LeaveService } from "@/lib/data/leave-service";
import type {
  AttendanceExceptionCase,
  AttendanceDevice,
  AttendanceDeviceMapping,
  AttendanceImportPreview,
  AttendanceLocation,
  AttendanceSource,
  GeoReading,
  SiteVisitRequest,
  UnmatchedAttendancePunch,
} from "@/lib/data/attendance-types";
import { EmployeeService } from "@/lib/data/employee-service";
import type { ActorContext } from "@/lib/data/types";
import { withRequestTimeout } from "@/lib/data/request-timeout";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { usePublicHolidays } from "@/components/attendance/use-public-holidays";
import { publicHolidayOn } from "@/lib/data/public-holiday-calendar";
import { listTimeAwayMonthFn } from "@/lib/server-functions/time-away.server";
import { timeAwayMinutes } from "@/lib/data/time-away";
import {
  approvedLeaveCoversDate,
  approvedLeaveFraction,
  isAbsenceLeave,
  isEffectiveLeave,
} from "@/lib/data/approved-leave";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { PageHeader } from "@/components/ui/page-header";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  PageSections as Tabs,
  SectionPanel as TabsContent,
  SectionNavigation as TabsList,
  SectionLink as TabsTrigger,
} from "@/components/ui/page-sections";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";

export const Route = createFileRoute("/staff/attendance/")({
  validateSearch: (search: Record<string, unknown>) => ({
    ...employeeSearch(search),
    ...attendanceListSearch(search),
  }),
  component: AttendanceAdminRoute,
});

function getBrowserLocation(): Promise<GeoReading> {
  return new Promise((resolve, reject) => {
    if (typeof navigator === "undefined" || !navigator.geolocation) {
      reject(new Error("Location services are unavailable in this browser."));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (position) =>
        resolve({
          latitude: position.coords.latitude,
          longitude: position.coords.longitude,
          accuracyMeters: position.coords.accuracy,
        }),
      () =>
        reject(
          new Error("Location could not be captured. Allow browser location access and retry."),
        ),
      { enableHighAccuracy: true, timeout: 15_000, maximumAge: 0 },
    );
  });
}

function AttendanceAdminRoute() {
  return (
    <RequirePermission permission="attendance:manage_all" resourceName="Attendance Administration">
      <AttendanceAdminContent />
    </RequirePermission>
  );
}

function AttendanceAdminContent() {
  const currentUser = useCurrentUser();
  const queryClient = useQueryClient();
  const location = useLocation();
  const attendanceService = useMemo(() => new AttendanceService(), []);
  const employeeService = useMemo(() => new EmployeeService(), []);
  const [revision, setRevision] = useState(0);
  const [section, setSection] = useState("daily");
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const today = organisationDate(new Date(), new SettingsService().getAppSettingsSync().timezone);
  const date = search.date ?? today;
  const holidayCalendar = usePublicHolidays();
  const selectedHolidays = (holidayCalendar.data ?? []).filter((holiday) => holiday.date === date);
  const statusFilter = search.status ?? "All";
  const setDate = (date: string) =>
    void navigate({ search: (previous) => ({ ...previous, date }), replace: true });
  const setStatusFilter = (status: string) =>
    void navigate({ search: (previous) => ({ ...previous, status }), replace: true });
  const [manualOpen, setManualOpen] = useState(false);
  const [editingRecordId, setEditingRecordId] = useState<string | null>(null);
  const [editingRecordVersion, setEditingRecordVersion] = useState<number>();
  const [manualReason, setManualReason] = useState("");
  const [savingManualRecord, setSavingManualRecord] = useState(false);
  const [manualEmployeeId, setManualEmployeeId] = useState("");
  const [manualClockIn, setManualClockIn] = useState("09:00");
  const [manualClockOut, setManualClockOut] = useState("18:00");
  const [manualBreak, setManualBreak] = useState("60");
  const [manualShiftId, setManualShiftId] = useState("Standard Day");
  const [manualLocation, setManualLocation] = useState("");
  const [manualSource, setManualSource] =
    useState<Extract<AttendanceSource, "Hardware Terminal" | "Manual Entry">>("Manual Entry");
  const [csvPreview, setCsvPreview] = useState<AttendanceImportPreview | null>(null);
  const [reviewVisit, setReviewVisit] = useState<SiteVisitRequest | null>(null);
  const [visitFilter, setVisitFilter] = useState<"pending" | "all">("pending");
  const [visitQuery, setVisitQuery] = useState("");
  const [reviewSaving, setReviewSaving] = useState(false);
  const openedSectionLink = useRef("");
  const openedVisitLink = useRef("");
  const [decisionNotes, setDecisionNotes] = useState("");
  const [caseDialog, setCaseDialog] = useState<AttendanceExceptionCase | null>(null);
  const [caseNotes, setCaseNotes] = useState("");
  const [officeLocationId, setOfficeLocationId] = useState("");
  const [officeRadius, setOfficeRadius] = useState("150");
  const [capturingOffice, setCapturingOffice] = useState(false);
  const [officePreview, setOfficePreview] = useState<GeoReading | null>(null);
  const policy = attendanceService.getPolicy();
  const [policyReady, setPolicyReady] = useState(false);
  const [attendanceError, setAttendanceError] = useState("");
  const [standardHours, setStandardHours] = useState(String(policy.standardDailyHours));
  const [expectedIn, setExpectedIn] = useState(policy.expectedClockIn);
  const [expectedOut, setExpectedOut] = useState(policy.expectedClockOut);
  const [defaultBreak, setDefaultBreak] = useState(String(policy.defaultBreakMinutes));
  const [breakStart, setBreakStart] = useState(policy.breakStart ?? VIA_OFFICE_SCHEDULE.breakStart);
  const [lateGrace, setLateGrace] = useState(String(policy.lateGraceMinutes));
  const [maxAccuracy, setMaxAccuracy] = useState(String(policy.maximumLocationAccuracyMeters));
  const [approvedNetworks, setApprovedNetworks] = useState(
    policy.approvedNetworkCidrs?.join(", ") ?? "",
  );
  const [policyReason, setPolicyReason] = useState("");
  const [deduplicationMinutes, setDeduplicationMinutes] = useState(
    String(policy.punchDeduplicationMinutes),
  );
  const [deviceData, setDeviceData] = useState<{
    devices: AttendanceDevice[];
    mappings: AttendanceDeviceMapping[];
    unmatched: UnmatchedAttendancePunch[];
  }>({ devices: [], mappings: [], unmatched: [] });
  const [deviceLoading, setDeviceLoading] = useState(true);
  const [deviceError, setDeviceError] = useState("");
  const [deviceLoaded, setDeviceLoaded] = useState(false);
  const deviceRequest = useRef({ generation: 0 });
  const [savingDevice, setSavingDevice] = useState(false);
  const [savingMapping, setSavingMapping] = useState(false);
  const [deviceDialogOpen, setDeviceDialogOpen] = useState(false);
  const [editingDevice, setEditingDevice] = useState<AttendanceDevice | null>(null);
  const [deviceCode, setDeviceCode] = useState("");
  const [deviceName, setDeviceName] = useState("");
  const [deviceLocationId, setDeviceLocationId] = useState("");
  const [deviceSerial, setDeviceSerial] = useState("");
  const [deviceModel, setDeviceModel] = useState("ZKTeco F18/ID");
  const [deviceActive, setDeviceActive] = useState(true);
  const [deviceReason, setDeviceReason] = useState("");
  const [mappingPunch, setMappingPunch] = useState<UnmatchedAttendancePunch | null>(null);
  const [changeMatch, setChangeMatch] = useState<AttendanceDeviceMapping | null>(null);
  const [changeEmployeeId, setChangeEmployeeId] = useState("");
  const [matchSearch, setMatchSearch] = useState("");
  const [changePreview, setChangePreview] = useState<Awaited<
    ReturnType<AttendanceService["changeDeviceEmployeeAsync"]>
  > | null>(null);
  const [changingMatch, setChangingMatch] = useState(false);
  const [removeMatch, setRemoveMatch] = useState<AttendanceDeviceMapping | null>(null);
  const [removeMode, setRemoveMode] = useState<"keep" | "review">("keep");
  const [removePreview, setRemovePreview] = useState<Awaited<
    ReturnType<AttendanceService["removeDeviceEmployeeAsync"]>
  > | null>(null);
  const [removingMatch, setRemovingMatch] = useState(false);
  const [mappingEmployeeId, setMappingEmployeeId] = useState("");
  const [mappingReason, setMappingReason] = useState("");
  const [pairingDevice, setPairingDevice] = useState<AttendanceDevice | null>(null);
  const [pairingCode, setPairingCode] = useState("");
  const [pairingExpiresAt, setPairingExpiresAt] = useState("");
  const [creatingPairingCode, setCreatingPairingCode] = useState(false);
  // Hydration refreshes the user provider. Depend on identity/permissions, not
  // the provider object's reference, or every read starts another read.
  const actorKey = JSON.stringify(currentUser.getActorContext());
  const actorContext = useMemo<ActorContext>(() => JSON.parse(actorKey), [actorKey]);

  const loadDeviceAdministration = useCallback(async () => {
    const request = ++deviceRequest.current.generation;
    setDeviceLoading(true);
    setDeviceError("");
    try {
      const devices = await withRequestTimeout(
        attendanceService.listDeviceAdministrationAsync(actorContext),
        "Loading terminals timed out. Please try Refresh again. Your registration has not been changed.",
      );
      if (request !== deviceRequest.current.generation) return;
      setDeviceData(devices);
      setDeviceLoaded(true);
    } catch (error) {
      if (request !== deviceRequest.current.generation) return;
      const message =
        error instanceof Error ? error.message : "Door terminals could not be refreshed.";
      setDeviceError(message);
    } finally {
      if (request === deviceRequest.current.generation) setDeviceLoading(false);
    }
  }, [actorContext, attendanceService]);

  useEffect(() => {
    const requests = deviceRequest.current;
    setDeviceData({ devices: [], mappings: [], unmatched: [] });
    setDeviceLoaded(false);
    void loadDeviceAdministration();
    const timer = window.setInterval(() => void loadDeviceAdministration(), 60_000);
    return () => {
      requests.generation++;
      window.clearInterval(timer);
    };
  }, [loadDeviceAdministration]);

  useEffect(() => {
    let active = true;
    let refreshing = false;
    let initialPolicyLoaded = false;
    setPolicyReady(false);
    setAttendanceError("");
    const refresh = async () => {
      if (refreshing) return;
      refreshing = true;
      try {
        await withRequestTimeout(
          Promise.all([
            attendanceService.hydrateFromDatabase(actorContext),
            new LeaveService().hydrateCompatibilityCache(actorContext),
          ]),
          "Attendance refresh timed out. Please reload the page.",
        );
        if (active) {
          setAttendanceError("");
          if (!initialPolicyLoaded) {
            const saved = attendanceService.getPolicy();
            setStandardHours(String(saved.standardDailyHours));
            setExpectedIn(saved.expectedClockIn);
            setExpectedOut(saved.expectedClockOut);
            setDefaultBreak(String(saved.defaultBreakMinutes));
            setBreakStart(saved.breakStart ?? VIA_OFFICE_SCHEDULE.breakStart);
            setLateGrace(String(saved.lateGraceMinutes));
            setMaxAccuracy(String(saved.maximumLocationAccuracyMeters));
            setApprovedNetworks(saved.approvedNetworkCidrs?.join(", ") ?? "");
            setDeduplicationMinutes(String(saved.punchDeduplicationMinutes));
            initialPolicyLoaded = true;
            setPolicyReady(true);
          }
          setRevision((value) => value + 1);
        }
      } catch (error) {
        if (active) {
          const message =
            error instanceof Error ? error.message : "Attendance could not be refreshed.";
          setAttendanceError(message);
          toast.error(message);
        }
      }
      refreshing = false;
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 60_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [actorContext, attendanceService]);

  const employees = employeeService
    .getEmployees(actorContext)
    .filter((employee) => !["Archived", "Inactive"].includes(employee.status));
  const unmatchedDeviceUsers = [
    ...deviceData.unmatched
      .reduce((groups, punch) => {
        const key = `${punch.deviceId}:${punch.deviceUserId}`;
        const existing = groups.get(key);
        if (!existing) {
          groups.set(key, { punch, firstPunchAt: punch.occurredAt, waitingCount: 1 });
        } else {
          existing.waitingCount += 1;
          if (punch.occurredAt < existing.firstPunchAt) existing.firstPunchAt = punch.occurredAt;
          if (!existing.punch.deviceUserName && punch.deviceUserName) existing.punch = punch;
        }
        return groups;
      }, new Map<string, { punch: UnmatchedAttendancePunch; firstPunchAt: string; waitingCount: number }>())
      .values(),
  ];
  const headOffice = attendanceService.getTrackingPolicy()?.headOfficeLocationId;
  const defaultOffice = defaultAttendanceLocation(attendanceService.getLocations(), headOffice);
  const employeeFilter = useEmployeeFilter(section === "daily" ? defaultOffice : undefined);
  const allRecords = attendanceService
    .getAllRecords(actorContext)
    .filter((row) => employeeFilter.matchesEmployee(row.employeeId));
  const locations = attendanceService.getLocations();
  const clockInLocations = attendanceService.getClockInLocations();
  const siteVisits = attendanceService
    .getAllSiteVisits(actorContext)
    .filter((row) => employeeFilter.matchesEmployee(row.employeeId));
  const pendingSiteVisits = siteVisitsForReview(siteVisits, "pending");
  const canReviewSiteVisits = currentUser.activeRole === "HR";
  const canSwitchToHr = !canReviewSiteVisits && currentUser.assignedRoles.includes("HR");
  const visibleSiteVisits = siteVisitsForReview(siteVisits, visitFilter).filter((visit) => {
    const query = visitQuery.trim().toLowerCase();
    if (!query) return true;
    const employee = employees.find((item) => item.id === visit.employeeId);
    return [
      employee?.preferredName,
      employee?.legalName,
      visit.destination,
      visit.purpose,
      visit.date,
    ]
      .filter(Boolean)
      .some((value) => value!.toLowerCase().includes(query));
  });
  const visitEmptyMessage = visitQuery.trim()
    ? "No visits match your search."
    : visitFilter === "pending"
      ? "No site visits need review. Choose All visits to see previous requests."
      : "No site visits recorded.";
  useEffect(() => {
    const params = new URLSearchParams(location.hash.replace(/^#/, ""));
    if (params.get("section") !== "site-visits") return;
    if (openedSectionLink.current !== location.hash) {
      openedSectionLink.current = location.hash;
      setSection("site-visits");
      return;
    }
    if (section !== "site-visits") return;
    const id = params.get("visit");
    if (!id || openedVisitLink.current === id) return;
    const visit = pendingSiteVisits.find((item) => item.id === id || item.databaseId === id);
    if (!visit || visit.employeeId === currentUser.employeeId || !canReviewSiteVisits) return;
    openedVisitLink.current = id;
    setDecisionNotes("");
    setReviewVisit(visit);
  }, [location.hash, section, pendingSiteVisits, currentUser.employeeId, canReviewSiteVisits]);
  const exceptionCases = attendanceService
    .getExceptionCases(actorContext)
    .filter((row) => employeeFilter.matchesEmployee(row.employeeId));
  const openExceptionCases = exceptionCases.filter((item) => item.status !== "Resolved");
  const accountsByEmployeeId = new Map(
    employeeService
      .getUsers(actorContext, { includeArchived: true })
      .filter((account) => account.employeeId)
      .map((account) => [account.employeeId!, account]),
  );
  const remoteWorkEmployeeIds = new Set(
    new LeaveService()
      .getAllRequests(actorContext)
      .filter((request) => isApprovedRemoteWork(request, date))
      .map((request) => request.employeeId),
  );
  const leaveRequests = new LeaveService().getAllRequests(actorContext);
  const timeAwayQuery = useQuery({
    queryKey: [
      "attendance-approved-time-away",
      currentUser.id,
      currentUser.activeRole,
      date.slice(0, 7),
    ],
    queryFn: () =>
      listTimeAwayMonthFn({
        data: {
          actor: {
            actorId: currentUser.id,
            ...(currentUser.workspaceEmail ? { actorEmail: currentUser.workspaceEmail } : {}),
            activeRole: currentUser.activeRole,
          },
          month: date.slice(0, 7),
        },
      }),
    enabled: policyReady && ["HR", "Super Admin"].includes(currentUser.activeRole),
    staleTime: 30_000,
    refetchInterval: 60_000,
  });
  const approvedTimeAway = timeAwayQuery.data ?? [];
  const dailyReady = policyReady && timeAwayQuery.isSuccess;
  const approvedVisits = siteVisits.filter((visit) =>
    ["Approved", "Completed"].includes(visit.status),
  );
  const dayRows = employeeService
    .getEmployees(actorContext)
    .filter((employee) => {
      const account = accountsByEmployeeId.get(employee.id);
      const currentEmployee =
        !["Archived", "Inactive"].includes(employee.status) &&
        employee.startDate <= date &&
        (!employee.terminationDate || employee.terminationDate >= date) &&
        (date !== today || !account || (account.status === "Active" && !account.archivedAt));
      return (
        currentEmployee ||
        (date !== today &&
          allRecords.some((record) => record.employeeId === employee.id && record.date === date))
      );
    })
    .filter((employee) => employeeFilter.matchesEmployee(employee.id))
    .sort((a, b) => (a.preferredName || a.legalName).localeCompare(b.preferredName || b.legalName))
    .map((employee) => {
      const employeeDbId = employee.databaseId ?? employee.id;
      const leaveForDay = leaveRequests.filter(
        (request) =>
          request.employeeId === employee.id &&
          isEffectiveLeave(request) &&
          isAbsenceLeave(request) &&
          approvedLeaveCoversDate(request, date),
      );
      const visitsForDay = approvedVisits.filter(
        (visit) => visit.employeeId === employee.id && visit.date === date,
      );
      const awayForDay = approvedTimeAway.filter(
        (away) => away.employeeId === employeeDbId && away.date === date,
      );
      const activities = [
        ...leaveForDay.map((leave) => ({
          kind: "Leave",
          label: leave.policySnapshot?.name ?? "Approved leave",
          href: `/staff/leave-admin#request=${leave.id}`,
        })),
        ...visitsForDay.map((visit) => ({
          kind: "Site visit",
          label: `Official visit ${visit.startTime}–${visit.endTime}`,
          href: `/staff/attendance#section=site-visits&visit=${visit.id}`,
        })),
        ...awayForDay.map((away) => ({
          kind: "Time away",
          label: `Time away ${away.startTime}–${away.endTime}`,
          href: `/staff/time-away?date=${date}&review=${away.id}`,
        })),
      ];
      const record = allRecords.find(
        (item) => item.employeeId === employee.id && item.date === date,
      );
      const paidLeaveFraction = Math.min(
        1,
        leaveForDay.reduce((total, leave) => {
          const fraction = leave.isHalfDay ? 0.5 : 1;
          const unpaid = leave.policySnapshot.specialRequest?.unpaidByDate?.find(
            (item) => item.date === date,
          )?.days;
          return (
            total +
            Math.max(
              0,
              fraction -
                (leave.policySnapshot.specialRequest
                  ? Math.min(fraction, Math.max(0, unpaid ?? 0))
                  : leave.policySnapshot.isPaid
                    ? 0
                    : fraction),
            )
          );
        }, 0),
      );
      const dayCredit = attendanceDayCredit({
        actualWorkHours: recordedAttendanceHours(record),
        standardDailyHours: policy.standardDailyHours,
        clockIn: record?.clockIn,
        clockOut: record?.clockOut,
        approvedIntervals: [
          ...visitsForDay.map((visit) => ({ startTime: visit.startTime, endTime: visit.endTime })),
          ...awayForDay
            .filter((away) => away.treatment === "Paid time")
            .map((away) => ({ startTime: away.startTime, endTime: away.endTime })),
        ],
        unpaidIntervals: awayForDay
          .filter((away) => away.treatment !== "Paid time")
          .map((away) => ({ startTime: away.startTime, endTime: away.endTime })),
        paidLeaveFraction,
        approvedRemoteWork: remoteWorkEmployeeIds.has(employee.id),
      });
      // Eligibility controls inferred absence, never visibility of saved evidence.
      const reconciled = attendanceService.reconcileDailyStatus(employee.id, date, actorContext);
      if (record) {
        const completeRealPunch =
          record.source !== "Site Visit Auto" &&
          Boolean((record.clockIn || record.clockInAt) && (record.clockOut || record.clockOutAt));
        const status =
          !completeRealPunch && leaveForDay.length
            ? approvedLeaveFraction(leaveForDay, date) >= 1
              ? "On Leave"
              : "Half-day Leave"
            : (reconciled?.status ?? record.status);
        return {
          employee,
          ...record,
          activities,
          dayCredit,
          status: dailyAttendanceStatus(
            { ...record, status },
            date,
            today,
            remoteWorkEmployeeIds.has(employee.id),
            visitsForDay.length > 0,
            awayForDay.length > 0,
          ),
        };
      }
      if (!reconciled?.status && !attendanceService.isTrackingRequired(employee.id, date))
        return {
          employee,
          activities,
          dayCredit,
          id: `untracked-${employee.id}`,
          date,
          status: dailyAttendanceStatus(
            { status: "Not tracked" },
            date,
            today,
            remoteWorkEmployeeIds.has(employee.id),
            visitsForDay.length > 0,
            awayForDay.length > 0,
          ),
          clockIn: undefined,
          clockOut: undefined,
          calculatedHours: 0,
          source: "Not required",
        };
      return {
        employee,
        activities,
        dayCredit,
        id: `virtual-${employee.id}-${date}`,
        date,
        status: dailyAttendanceStatus(
          {
            status: leaveForDay.length
              ? approvedLeaveFraction(leaveForDay, date) >= 1
                ? "On Leave"
                : "Half-day Leave"
              : (reconciled?.status ?? "Absent"),
          },
          date,
          today,
          remoteWorkEmployeeIds.has(employee.id),
          visitsForDay.length > 0,
          awayForDay.length > 0,
        ),
        clockIn: undefined,
        clockOut: undefined,
        calculatedHours: 0,
        source: reconciled?.status === "Not tracked" ? "Not required" : "Updated automatically",
      };
    });
  const currentRows = dayRows.filter((row) => matchesAttendanceListFilter(row, statusFilter));
  const monthlyActivity = employees
    .filter((employee) => employeeFilter.matchesEmployee(employee.id))
    .map((employee) => {
      const timeAwayMinutesTotal = approvedTimeAway
        .filter((away) => away.employeeId === (employee.databaseId ?? employee.id))
        .reduce((total, away) => total + timeAwayMinutes(away.startTime, away.endTime), 0);
      const visitMinutesTotal = approvedVisits
        .filter(
          (visit) => visit.employeeId === employee.id && visit.date.startsWith(date.slice(0, 7)),
        )
        .reduce((total, visit) => total + timeAwayMinutes(visit.startTime, visit.endTime), 0);
      return { employee, timeAwayMinutesTotal, visitMinutesTotal };
    })
    .filter((row) => row.timeAwayMinutesTotal || row.visitMinutesTotal);

  const saveManualRecord = async () => {
    if (savingManualRecord) return;
    setSavingManualRecord(true);
    try {
      const recordData: Parameters<AttendanceService["saveRecord"]>[0] = {
        employeeId: manualEmployeeId,
        date,
        shiftId: manualShiftId || undefined,
        expectedClockIn: expectedIn,
        expectedClockOut: expectedOut,
        clockIn: manualClockIn || undefined,
        clockOut: manualClockOut || undefined,
        breakMinutes: Number(manualBreak),
        location: manualLocation || undefined,
        source: manualSource,
        workMode: "Office",
        status: "Present",
        calculatedHours: 0,
        isLate: false,
        isEarlyDeparture: false,
      };
      await attendanceService.saveRecordAsync(
        recordData,
        {
          ...actorContext,
          reason: editingRecordId ? manualReason.trim() : "Manual attendance entry",
        },
        editingRecordId ?? undefined,
        editingRecordVersion,
      );
      setManualOpen(false);
      setEditingRecordId(null);
      setRevision((value) => value + 1);
      toast.success("Attendance record saved.");
      if (editingRecordId && currentUser.activeRole === "Super Admin") {
        for (const key of [
          "request-detail",
          "request-tracker",
          "approval-inbox",
          "approval-bulk-options",
        ])
          void queryClient.invalidateQueries({ queryKey: [key] });
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Attendance record could not be saved.");
    } finally {
      setSavingManualRecord(false);
    }
  };

  const loadCsv = async (file: File | undefined) => {
    if (!file) return;
    try {
      setCsvPreview(attendanceService.previewCsv(await file.text()));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "CSV could not be read.");
    }
  };

  const commitCsv = async () => {
    if (!csvPreview || csvPreview.errors.length > 0) return;
    try {
      const imported = await attendanceService.importRowsAsync(csvPreview.validRows, {
        ...actorContext,
        reason: "Validated attendance CSV import",
      });
      setCsvPreview(null);
      setRevision((value) => value + 1);
      toast.success(`${imported} attendance records imported.`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Import failed.");
    }
  };

  const locateOffice = async () => {
    setCapturingOffice(true);
    try {
      const reading = await getBrowserLocation();
      setOfficePreview(reading);
      toast.success("Current location found. Confirm the point on the map before saving.");
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Current location could not be captured.",
      );
    } finally {
      setCapturingOffice(false);
    }
  };

  const captureOffice = async () => {
    if (!officeLocationId) {
      toast.error("Select the office location first.");
      return;
    }
    if (!officePreview) {
      toast.error("Show your current location on the map first.");
      return;
    }
    try {
      const location = await attendanceService.configureOfficeLocation(
        officeLocationId,
        officePreview,
        Number(officeRadius),
        actorContext,
      );
      setRevision((value) => value + 1);
      toast.success(`${location.name} is now the verified office attendance zone.`);
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Office location could not be captured.",
      );
    }
  };

  const savePolicy = async () => {
    try {
      await attendanceService.savePolicyAsync(
        {
          standardDailyHours: Number(standardHours),
          expectedClockIn: expectedIn,
          expectedClockOut: expectedOut,
          defaultBreakMinutes: Number(defaultBreak),
          breakStart,
          lateGraceMinutes: Number(lateGrace),
          maximumLocationAccuracyMeters: Number(maxAccuracy),
          signOutReminderOffsetsMinutes: policy.signOutReminderOffsetsMinutes,
          punchDeduplicationMinutes: Number(deduplicationMinutes),
        },
        approvedNetworks
          .split(",")
          .map((value) => value.trim())
          .filter(Boolean),
        policyReason,
        actorContext,
      );
      setPolicyReason("");
      setRevision((value) => value + 1);
      toast.success("Attendance policy updated.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Policy could not be saved.");
    }
  };

  const openNewDevice = () => {
    setEditingDevice(null);
    setDeviceCode("");
    setDeviceName("");
    setDeviceLocationId("");
    setDeviceSerial("");
    setDeviceModel("ZKTeco F18/ID");
    setDeviceActive(true);
    setDeviceReason("");
    setDeviceDialogOpen(true);
  };

  const openDeviceEdit = (device: AttendanceDevice) => {
    setEditingDevice(device);
    setDeviceCode(device.code);
    setDeviceName(device.name);
    setDeviceLocationId(device.locationId);
    setDeviceSerial(device.serialNumber ?? "");
    setDeviceModel(device.model ?? "");
    setDeviceActive(device.isActive);
    setDeviceReason("");
    setDeviceDialogOpen(true);
  };

  const saveDevice = async () => {
    setSavingDevice(true);
    try {
      await attendanceService.saveDeviceAsync(
        {
          ...(editingDevice
            ? { id: editingDevice.id, recordVersion: editingDevice.recordVersion }
            : {}),
          code: deviceCode,
          name: deviceName,
          locationId: deviceLocationId,
          ...(deviceSerial.trim() ? { serialNumber: deviceSerial } : {}),
          ...(deviceModel.trim() ? { model: deviceModel } : {}),
          isActive: deviceActive,
          reason: deviceReason,
        },
        actorContext,
      );
      await loadDeviceAdministration();
      setDeviceDialogOpen(false);
      toast.success(editingDevice ? "Door terminal updated." : "Door terminal registered.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "The terminal could not be saved.");
    } finally {
      setSavingDevice(false);
    }
  };

  const saveDeviceMapping = async () => {
    if (!mappingPunch) return;
    setSavingMapping(true);
    try {
      const applied = await attendanceService.mapDeviceUserAsync(
        {
          deviceId: mappingPunch.deviceId,
          deviceUserId: mappingPunch.deviceUserId,
          employeeId: mappingEmployeeId,
          reason: mappingReason,
        },
        actorContext,
      );
      await loadDeviceAdministration();
      setMappingPunch(null);
      setMappingEmployeeId("");
      setMappingReason("");
      setRevision((value) => value + 1);
      toast.success(
        applied
          ? `Employee matched and ${applied} waiting punch${applied === 1 ? "" : "es"} applied.`
          : "Terminal user matched to the employee.",
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "The employee could not be matched.");
    } finally {
      setSavingMapping(false);
    }
  };

  const changeMatchedEmployee = async (confirm: boolean) => {
    if (!changeMatch || !changeEmployeeId || (confirm && !changePreview)) return;
    setChangingMatch(true);
    try {
      const result = await attendanceService.changeDeviceEmployeeAsync(
        {
          mappingId: changeMatch.id,
          employeeId: changeEmployeeId,
          ...(confirm && changePreview ? { previewToken: changePreview.previewToken } : {}),
        },
        actorContext,
      );
      if (result.changed) {
        setChangeMatch(null);
        setChangePreview(null);
        await loadDeviceAdministration();
        setRevision((value) => value + 1);
        toast.success("Employee match corrected. Attendance for both employees has been updated.");
      } else setChangePreview(result);
    } catch (error) {
      setChangePreview(null);
      toast.error(
        error instanceof Error ? error.message : "The employee match could not be changed.",
      );
    } finally {
      setChangingMatch(false);
    }
  };

  const removeMatchedEmployee = async () => {
    if (!removeMatch) return;
    setRemovingMatch(true);
    try {
      const result = await attendanceService.removeDeviceEmployeeAsync(
        {
          mappingId: removeMatch.id,
          removeMode,
          ...(removePreview ? { previewToken: removePreview.previewToken } : {}),
        },
        actorContext,
      );
      if (result.changed) {
        setRemoveMatch(null);
        setRemovePreview(null);
        await loadDeviceAdministration();
        setRevision((value) => value + 1);
        toast.success(
          removeMode === "keep"
            ? "Match removed. Existing attendance was kept."
            : "Match removed. Punches are waiting to be matched again.",
        );
      } else setRemovePreview(result);
    } catch (error) {
      setRemovePreview(null);
      toast.error(error instanceof Error ? error.message : "The match could not be removed.");
    } finally {
      setRemovingMatch(false);
    }
  };

  const createPairingCode = async (device: AttendanceDevice) => {
    setPairingDevice(device);
    setPairingCode("");
    setPairingExpiresAt("");
    setCreatingPairingCode(true);
    try {
      const result = await attendanceService.createDevicePairingCodeAsync(device.id, actorContext);
      setPairingCode(result.code);
      setPairingExpiresAt(result.expiresAt);
      await loadDeviceAdministration();
    } catch (error) {
      setPairingDevice(null);
      toast.error(error instanceof Error ? error.message : "A pairing code could not be created.");
    } finally {
      setCreatingPairingCode(false);
    }
  };

  const decideVisit = async (approve: boolean) => {
    if (!reviewVisit || reviewSaving) return;
    setReviewSaving(true);
    try {
      await attendanceService.reviewSiteVisitAsync(
        reviewVisit.id,
        approve,
        decisionNotes,
        actorContext,
      );
      setReviewVisit(null);
      setDecisionNotes("");
      setRevision((value) => value + 1);
      toast.success(
        `${reviewVisit.details?.extension?.status === "Pending" ? "Visit extension" : "Site visit"} ${approve ? "approved" : "rejected"}.`,
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Decision could not be saved.");
    } finally {
      setReviewSaving(false);
    }
  };

  const renderVisitAction = (visit: SiteVisitRequest) => {
    if (!siteVisitNeedsHrReview(visit))
      return <span className="text-xs text-muted-foreground">No decision needed</span>;
    if (visit.employeeId === currentUser.employeeId)
      return <span className="text-xs text-muted-foreground">Another HR reviewer required</span>;
    if (canReviewSiteVisits)
      return (
        <Button
          size="sm"
          onClick={() => {
            setReviewVisit(visit);
            setDecisionNotes("");
          }}
        >
          Review request
        </Button>
      );
    if (canSwitchToHr)
      return (
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            currentUser.setActiveRole("HR");
            setReviewVisit(visit);
            setDecisionNotes("");
          }}
        >
          Review as HR
        </Button>
      );
    return <span className="text-xs text-muted-foreground">HR review only</span>;
  };

  const renderVisitStatus = (visit: SiteVisitRequest) => (
    <Badge
      variant={
        visit.status === "Rejected"
          ? "destructive"
          : siteVisitNeedsHrReview(visit)
            ? "outline"
            : visit.status === "Approved" || visit.status === "Completed"
              ? "default"
              : "secondary"
      }
      className={
        siteVisitNeedsHrReview(visit) ? "border-amber-300 bg-amber-50 text-amber-900" : undefined
      }
    >
      {visit.details?.extension?.status === "Pending" ? "Extension pending HR" : visit.status}
    </Badge>
  );

  const assignCaseToMe = async (item: AttendanceExceptionCase) => {
    try {
      await attendanceService.investigateExceptionCaseAsync(
        item.id,
        { assignToMe: true },
        actorContext,
      );
      setRevision((value) => value + 1);
      toast.success("Case assigned to you.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not assign case.");
    }
  };

  const saveCaseNotes = async () => {
    if (!caseDialog) return;
    try {
      await attendanceService.investigateExceptionCaseAsync(
        caseDialog.id,
        { notes: caseNotes },
        actorContext,
      );
      setCaseDialog(null);
      setCaseNotes("");
      setRevision((value) => value + 1);
      toast.success("Investigation notes saved.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not save notes.");
    }
  };

  const resolveCase = async () => {
    if (!caseDialog) return;
    try {
      await attendanceService.resolveExceptionCaseAsync(caseDialog.id, caseNotes, actorContext);
      setCaseDialog(null);
      setCaseNotes("");
      setRevision((value) => value + 1);
      toast.success("Case resolved.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not resolve case.");
    }
  };

  return (
    <div className="mx-auto flex max-w-7xl flex-col gap-6 pb-10" data-revision={revision}>
      {employeeFilter.control}
      <PageHeader
        title="Manage attendance"
        description="Check attendance, visits and missing records."
        actions={
          <Button asChild variant="outline">
            <Link to="/staff/attendance/corrections">Review Corrections</Link>
          </Button>
        }
      />

      <Button asChild variant="outline" className="self-start">
        <a href="/staff/time-away">Time away / HR review</a>
      </Button>
      <Tabs value={section} onValueChange={setSection}>
        <div className="overflow-x-auto pb-2">
          <TabsList>
            <TabsTrigger value="daily">Today's attendance</TabsTrigger>
            <TabsTrigger value="site-visits">Site Visits ({pendingSiteVisits.length})</TabsTrigger>
            <TabsTrigger value="exceptions">
              Needs attention ({openExceptionCases.length})
            </TabsTrigger>
            <TabsTrigger value="terminals">
              Door Terminals ({deviceData.unmatched.length})
            </TabsTrigger>
            <TabsTrigger value="import">Import & Manual Entry</TabsTrigger>
            <TabsTrigger value="setup">Office Setup</TabsTrigger>
            <TabsTrigger value="office-exceptions">Office Exceptions</TabsTrigger>
          </TabsList>
        </div>

        <TabsContent value="daily" className="space-y-4">
          {selectedHolidays.length > 0 && (
            <div className="rounded-xl border border-primary/20 bg-primary/5 px-4 py-3 text-sm">
              <strong>Public holiday</strong>
              {" · "}
              {selectedHolidays
                .map((item) => (item.location ? `${item.name} (${item.location})` : item.name))
                .join(" · ")}
            </div>
          )}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-7">
            {[
              { label: "People in view", value: dayRows.length, filter: "All" },
              {
                label: "Clocked in",
                value: dayRows.filter((row) => matchesAttendanceListFilter(row, "Clocked in"))
                  .length,
                filter: "Clocked in",
              },
              {
                label: date === today ? "Not clocked in" : "Absent",
                value: dayRows.filter((row) =>
                  matchesAttendanceListFilter(row, date === today ? "Not clocked in" : "Absent"),
                ).length,
                filter: date === today ? "Not clocked in" : "Absent",
              },
              {
                label: "On leave",
                value: dayRows.filter((row) => matchesAttendanceListFilter(row, "On Leave")).length,
                filter: "On Leave",
              },
              {
                label: "Working remotely",
                value: dayRows.filter((row) => row.status === "Working remotely").length,
                filter: "Working remotely",
              },
              {
                label: "Site visits",
                value: dayRows.filter((row) => matchesAttendanceListFilter(row, "Site visit"))
                  .length,
                filter: "Site visit",
              },
              {
                label: "Time away",
                value: dayRows.filter((row) => matchesAttendanceListFilter(row, "Time away"))
                  .length,
                filter: "Time away",
              },
            ].map(({ label, value, filter }) => (
              <button
                key={label}
                type="button"
                onClick={() => setStatusFilter(filter)}
                aria-label={`Show ${label.toLowerCase()}`}
                aria-pressed={statusFilter === filter}
                className="rounded-xl border bg-card p-4 text-left transition-colors hover:border-primary/50 aria-pressed:border-primary aria-pressed:bg-primary/5"
              >
                <span className="text-sm text-muted-foreground">{label}</span>
                <span className="mt-1 block text-2xl font-semibold tabular-nums">
                  {dailyReady ? value : "—"}
                </span>
              </button>
            ))}
          </div>
          {!dailyReady && (
            <div
              role={attendanceError ? "alert" : "status"}
              className="rounded-xl border p-4 text-sm"
            >
              {attendanceError ||
                (timeAwayQuery.isError
                  ? "Approved time away could not be loaded. Refresh before relying on this list."
                  : "Checking attendance and approved activities…")}
              {attendanceError && (
                <Button
                  variant="outline"
                  size="sm"
                  className="ml-3"
                  onClick={() => window.location.reload()}
                >
                  Retry
                </Button>
              )}
            </div>
          )}
          {date === today && (
            <p className="text-xs text-muted-foreground">
              Not clocked in means no punch is recorded yet; it is not a confirmed absence.
            </p>
          )}
          {timeAwayQuery.isError && (
            <p role="alert" className="text-sm text-destructive">
              Approved time away could not be loaded. Refresh before relying on this list.
            </p>
          )}
          {policyReady && !attendanceService.getTrackingPolicy() && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-card p-4">
              <p className="text-sm">
                Head Office tracking needs setup. Saved punches are shown; absence checks are off.
              </p>
              <Button variant="outline" onClick={() => setSection("setup")}>
                Set up tracking
              </Button>
            </div>
          )}
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-col gap-3 sm:flex-row">
              <Input
                aria-label="Attendance date"
                className="sm:w-48"
                type="date"
                value={date}
                onChange={(event) => setDate(event.target.value)}
              />
              <Select value={statusFilter} onValueChange={setStatusFilter}>
                <SelectTrigger className="sm:w-56" aria-label="Attendance status">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {ATTENDANCE_LIST_FILTERS.map((status) => (
                    <SelectItem key={status} value={status}>
                      {status}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <ExportMenu
              label="Export Date"
              onExport={async (exportFormat) => {
                try {
                  const employeeIds = currentRows.map((row) => row.employee.id);
                  const fileName = `via-attendance-${date}`;
                  if (exportFormat === "xlsx") {
                    await downloadExcel(
                      await attendanceService.exportTableAsync(date, actorContext, employeeIds),
                      fileName,
                      "Attendance",
                    );
                  } else {
                    await downloadCsvExport(
                      await attendanceService.exportCsvAsync(date, actorContext, employeeIds),
                      `${fileName}.csv`,
                      "csv",
                    );
                  }
                } catch (error) {
                  toast.error(
                    error instanceof Error ? error.message : "Could not export attendance.",
                  );
                }
              }}
            />
          </div>
          <Card className="overflow-hidden">
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Employee</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Clock In</TableHead>
                    <TableHead>Clock Out</TableHead>
                    <TableHead>Day total</TableHead>
                    <TableHead>Location</TableHead>
                    <TableHead>Source</TableHead>
                    <TableHead>Approved activity</TableHead>
                    <TableHead className="text-right">Action</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {dailyReady &&
                    currentRows.map((row) => (
                      <TableRow key={row.id}>
                        <TableCell>
                          <span className="font-medium">{row.employee.preferredName}</span>
                          <span className="block text-xs text-muted-foreground">
                            {row.employee.position}
                          </span>
                        </TableCell>
                        <TableCell>
                          <Badge
                            className={
                              row.source !== "Site Visit Auto" && row.clockIn
                                ? "border-blue-300 bg-blue-50 text-blue-800"
                                : row.status === "Not clocked in"
                                  ? "border-amber-300 bg-amber-50 text-amber-900"
                                  : ""
                            }
                            variant={
                              ["Absent", "Missing Punch"].includes(row.status)
                                ? "destructive"
                                : row.status === "Late"
                                  ? "secondary"
                                  : "outline"
                            }
                          >
                            {row.source !== "Site Visit Auto" &&
                              Boolean(row.clockIn || ("clockInAt" in row && row.clockInAt)) && (
                                <CheckCircle2
                                  className="mr-1 inline h-3.5 w-3.5 text-blue-600"
                                  aria-label="Clock-in recorded"
                                />
                              )}
                            {("officeExceptionLabel" in row && row.officeExceptionLabel) ||
                              row.status}
                          </Badge>
                          {publicHolidayOn(selectedHolidays, date, row.employee.location) && (
                            <span className="mt-1 block text-xs font-medium text-primary">
                              Public holiday
                            </span>
                          )}
                        </TableCell>
                        <TableCell>{row.clockIn ?? "—"}</TableCell>
                        <TableCell>{row.clockOut ?? "—"}</TableCell>
                        <TableCell>
                          {row.dayCredit.creditedHours ? (
                            <>
                              <span
                                className={`font-medium tabular-nums ${isGreenWorkday(row.dayCredit.creditedHours, policy.standardDailyHours) ? "text-emerald-700 dark:text-emerald-300" : ""}`}
                              >
                                {row.dayCredit.creditedHours}h
                              </span>
                              {row.dayCredit.complete && (
                                <span className="ml-1 text-xs text-emerald-700">Complete</span>
                              )}
                              {(row.dayCredit.approvedActivityHours > 0 ||
                                row.dayCredit.policyTopupHours > 0) && (
                                <span className="block text-xs text-muted-foreground">
                                  {row.dayCredit.officeWorkHours}h recorded work ·{" "}
                                  {row.dayCredit.approvedActivityHours}h approved
                                  {row.dayCredit.policyTopupHours > 0
                                    ? ` · ${row.dayCredit.policyTopupHours}h standard-day credit`
                                    : ""}
                                </span>
                              )}
                            </>
                          ) : (
                            "—"
                          )}
                        </TableCell>
                        <TableCell>{"location" in row ? (row.location ?? "—") : "—"}</TableCell>
                        <TableCell className="text-xs text-muted-foreground">
                          {"officeExceptionLabel" in row && row.officeExceptionLabel
                            ? "HR office exception"
                            : row.source}
                        </TableCell>
                        <TableCell className="min-w-44 text-xs">
                          {row.activities.length
                            ? row.activities.map((activity) => (
                                <a
                                  key={`${activity.kind}-${activity.href}-${activity.label}`}
                                  href={activity.href}
                                  className="block text-primary underline-offset-2 hover:underline"
                                >
                                  {activity.label}
                                </a>
                              ))
                            : "—"}
                        </TableCell>
                        <TableCell className="text-right">
                          {allRecords.some((record) => record.id === row.id) && (
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => {
                                const storedRecord = allRecords.find(
                                  (record) => record.id === row.id,
                                );
                                if (!storedRecord) return;
                                if (storedRecord.officeExceptionLabel) {
                                  toast.info(
                                    "Manage this day under Office Exceptions. Original punches are kept.",
                                  );
                                  return;
                                }
                                setEditingRecordId(row.id);
                                setEditingRecordVersion(storedRecord.recordVersion);
                                setManualReason("");
                                setManualEmployeeId(row.employee.id);
                                setManualClockIn(row.clockIn ?? "");
                                setManualClockOut(row.clockOut ?? "");
                                setManualBreak(String(storedRecord.breakMinutes ?? 0));
                                setManualShiftId(storedRecord.shiftId ?? "Standard Day");
                                setManualLocation(storedRecord.location ?? "");
                                setManualSource("Manual Entry");
                                setManualOpen(true);
                              }}
                            >
                              <PencilLine className="mr-1 h-3.5 w-3.5" /> Edit
                            </Button>
                          )}
                        </TableCell>
                      </TableRow>
                    ))}
                  {!dailyReady && (
                    <TableRow>
                      <TableCell colSpan={9} className="py-10 text-center text-muted-foreground">
                        Checking attendance…
                      </TableCell>
                    </TableRow>
                  )}
                  {dailyReady && !currentRows.length && (
                    <TableRow>
                      <TableCell colSpan={9} className="py-10 text-center text-muted-foreground">
                        {statusFilter === "Clocked in"
                          ? "No clock-ins recorded for this date and selection."
                          : "No employees match this selection."}
                      </TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </div>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className="text-base">
                Time away and official visits ·{" "}
                {format(parseISO(`${date.slice(0, 7)}-01`), "MMMM yyyy")}
              </CardTitle>
            </CardHeader>
            <CardContent>
              {!dailyReady ? (
                <p className="text-sm text-muted-foreground">Monthly totals are loading.</p>
              ) : monthlyActivity.length ? (
                <div className="overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Employee</TableHead>
                        <TableHead>Approved time away</TableHead>
                        <TableHead>Approved official visits</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {monthlyActivity.map(
                        ({ employee, timeAwayMinutesTotal, visitMinutesTotal }) => (
                          <TableRow key={employee.id}>
                            <TableCell>{employee.preferredName || employee.legalName}</TableCell>
                            <TableCell>
                              {Math.floor(timeAwayMinutesTotal / 60)} hr {timeAwayMinutesTotal % 60}{" "}
                              min
                            </TableCell>
                            <TableCell>
                              {Math.floor(visitMinutesTotal / 60)} hr {visitMinutesTotal % 60} min
                            </TableCell>
                          </TableRow>
                        ),
                      )}
                    </TableBody>
                  </Table>
                </div>
              ) : (
                <p className="text-sm text-muted-foreground">
                  No approved time away or official visits this month.
                </p>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="office-exceptions">
          <OfficeExceptions
            onSaved={async () => {
              await attendanceService.hydrateFromDatabase(currentUser.getActorContext());
              setRevision((v) => v + 1);
            }}
          />
        </TabsContent>
        <TabsContent value="terminals" className="space-y-4">
          <Alert>
            <DoorOpen className="h-4 w-4" />
            <AlertTitle>Office door attendance</AlertTitle>
            <AlertDescription>
              Door punches appear in the same attendance record as portal clock-ins. Employee
              numbers and VIA emails match automatically; unfamiliar terminal IDs wait here for HR
              review.
            </AlertDescription>
          </Alert>
          {deviceError ? (
            <Alert variant="destructive">
              <AlertTitle>Door terminals are unavailable</AlertTitle>
              <AlertDescription>{deviceError}</AlertDescription>
            </Alert>
          ) : null}
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <p className="font-medium">Registered terminals</p>
              <p className="text-sm text-muted-foreground">
                See each office terminal, its latest attendance and the employees matched to it.
              </p>
            </div>
            <div className="flex gap-2">
              <Button
                variant="outline"
                disabled={deviceLoading}
                onClick={() => loadDeviceAdministration()}
              >
                <RefreshCw className={`mr-2 h-4 w-4 ${deviceLoading ? "animate-spin" : ""}`} />
                Refresh
              </Button>
              <Button
                onClick={openNewDevice}
                disabled={deviceLoading || !deviceLoaded || Boolean(deviceError)}
              >
                <DoorOpen className="mr-2 h-4 w-4" /> Register Terminal
              </Button>
            </div>
          </div>
          <Card className="overflow-hidden">
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Terminal</TableHead>
                    <TableHead>Office</TableHead>
                    <TableHead>Serial / model</TableHead>
                    <TableHead>Last received</TableHead>
                    <TableHead>Staff matched</TableHead>
                    <TableHead>Connection</TableHead>
                    <TableHead className="text-right">Action</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {deviceData.devices.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={7} className="h-28 text-center text-muted-foreground">
                        {deviceError
                          ? "Terminal records could not be loaded. Use Refresh to try again."
                          : !deviceLoaded || deviceLoading
                            ? "Loading registered terminals…"
                            : "No door terminal has been registered yet."}
                      </TableCell>
                    </TableRow>
                  ) : (
                    deviceData.devices.map((device) => (
                      <TableRow key={device.id}>
                        <TableCell>
                          <span className="font-medium">{device.name}</span>
                          <span className="block font-mono text-xs text-muted-foreground">
                            {device.code}
                          </span>
                        </TableCell>
                        <TableCell>{device.locationName}</TableCell>
                        <TableCell>
                          {device.serialNumber ?? "Not confirmed"}
                          {device.model && (
                            <span className="block text-xs text-muted-foreground">
                              {device.model}
                            </span>
                          )}
                        </TableCell>
                        <TableCell>
                          {device.lastSuccessfulSyncAt
                            ? format(new Date(device.lastSuccessfulSyncAt), "dd MMM yyyy, HH:mm")
                            : "Waiting for first sync"}
                        </TableCell>
                        <TableCell>
                          {
                            deviceData.mappings.filter((mapping) => mapping.deviceId === device.id)
                              .length
                          }
                        </TableCell>
                        <TableCell>
                          <Badge variant={device.pairedAt ? "default" : "secondary"}>
                            {device.pairedAt ? "Connected" : "Not connected"}
                          </Badge>
                          {device.connectorVersion ? (
                            <span className="mt-1 block text-xs text-muted-foreground">
                              Connector {device.connectorVersion}
                            </span>
                          ) : null}
                        </TableCell>
                        <TableCell className="text-right">
                          <div className="flex justify-end gap-1">
                            <Button
                              variant="outline"
                              size="sm"
                              disabled={creatingPairingCode || !device.isActive}
                              onClick={() => createPairingCode(device)}
                            >
                              {device.pairedAt ? "Reconnect" : "Connect"}
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => openDeviceEdit(device)}
                            >
                              Edit
                            </Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
            </div>
          </Card>

          <div>
            <p className="font-medium">Terminal users needing review</p>
            <p className="text-sm text-muted-foreground">
              Matching a user applies all waiting punches for that terminal identity.
            </p>
          </div>
          <Card className="overflow-hidden">
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Terminal user ID</TableHead>
                    <TableHead>Name on machine</TableHead>
                    <TableHead>Terminal</TableHead>
                    <TableHead>First waiting punch</TableHead>
                    <TableHead>Waiting punches</TableHead>
                    <TableHead className="text-right">Action</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {deviceData.unmatched.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={6} className="h-24 text-center text-muted-foreground">
                        {deviceError
                          ? "Terminal users could not be loaded. Use Refresh to try again."
                          : !deviceLoaded || deviceLoading
                            ? "Loading terminal users…"
                            : "Every received terminal user is matched."}
                      </TableCell>
                    </TableRow>
                  ) : (
                    unmatchedDeviceUsers.map(({ punch, firstPunchAt, waitingCount }) => {
                      return (
                        <TableRow key={`${punch.deviceId}:${punch.deviceUserId}`}>
                          <TableCell className="font-mono font-medium">
                            {punch.deviceUserId}
                          </TableCell>
                          <TableCell className="font-medium">
                            {punch.deviceUserName || "Name not available"}
                          </TableCell>
                          <TableCell>{punch.deviceName}</TableCell>
                          <TableCell>
                            {format(new Date(firstPunchAt), "dd MMM yyyy, HH:mm")}
                          </TableCell>
                          <TableCell>{waitingCount}</TableCell>
                          <TableCell className="text-right">
                            <Button
                              size="sm"
                              onClick={() => {
                                setMappingPunch(punch);
                                setMappingEmployeeId("");
                                setMappingReason("");
                              }}
                            >
                              Match Employee
                            </Button>
                          </TableCell>
                        </TableRow>
                      );
                    })
                  )}
                </TableBody>
              </Table>
            </div>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>Matched employees</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <Input
                aria-label="Search matched employees"
                placeholder="Search employee or terminal user ID"
                value={matchSearch}
                onChange={(e) => setMatchSearch(e.target.value)}
              />
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Terminal user ID</TableHead>
                      <TableHead>Employee</TableHead>
                      <TableHead>Terminal</TableHead>
                      <TableHead className="text-right">Action</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {deviceData.mappings
                      .filter((m) =>
                        `${m.employeeName} ${m.deviceUserId}`
                          .toLowerCase()
                          .includes(matchSearch.toLowerCase()),
                      )
                      .map((m) => (
                        <TableRow key={m.id}>
                          <TableCell>{m.deviceUserId}</TableCell>
                          <TableCell>{m.employeeName}</TableCell>
                          <TableCell>
                            {deviceData.devices.find((d) => d.id === m.deviceId)?.name ??
                              "Terminal"}
                          </TableCell>
                          <TableCell className="text-right">
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => {
                                setChangeMatch(m);
                                setChangeEmployeeId("");
                                setChangePreview(null);
                              }}
                            >
                              Change employee
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              className="ml-2 text-destructive"
                              onClick={() => {
                                setRemoveMatch(m);
                                setRemoveMode("keep");
                                setRemovePreview(null);
                              }}
                            >
                              Remove match
                            </Button>
                          </TableCell>
                        </TableRow>
                      ))}
                    {!deviceData.mappings.some((m) =>
                      `${m.employeeName} ${m.deviceUserId}`
                        .toLowerCase()
                        .includes(matchSearch.toLowerCase()),
                    ) && (
                      <TableRow>
                        <TableCell colSpan={4} className="text-center text-muted-foreground">
                          No matching employees found.
                        </TableCell>
                      </TableRow>
                    )}
                  </TableBody>
                </Table>
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="site-visits" className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border bg-card p-4">
            <div>
              <h2 className="text-lg font-semibold">Site visit approvals</h2>
              <p className="text-sm text-muted-foreground">
                {pendingSiteVisits.length === 0
                  ? "No visits are waiting for HR."
                  : `${pendingSiteVisits.length} visit${pendingSiteVisits.length === 1 ? "" : "s"} waiting for HR. ${visitFilter === "pending" ? "Oldest requests first." : "Pending requests first, then recent history."}`}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Input
                className="w-full sm:w-56"
                aria-label="Search site visits"
                placeholder="Search employee or visit"
                value={visitQuery}
                onChange={(event) => setVisitQuery(event.target.value)}
              />
              <div className="flex gap-2" aria-label="Filter site visits">
                <Button
                  size="sm"
                  variant={visitFilter === "pending" ? "default" : "outline"}
                  aria-pressed={visitFilter === "pending"}
                  onClick={() => setVisitFilter("pending")}
                >
                  Needs review ({pendingSiteVisits.length})
                </Button>
                <Button
                  size="sm"
                  variant={visitFilter === "all" ? "default" : "outline"}
                  aria-pressed={visitFilter === "all"}
                  onClick={() => setVisitFilter("all")}
                >
                  All visits
                </Button>
              </div>
            </div>
          </div>
          {!canReviewSiteVisits && pendingSiteVisits.length > 0 && (
            <Alert>
              <AlertTitle>These requests need an HR decision</AlertTitle>
              <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
                <span>
                  {canSwitchToHr
                    ? "Switch to your HR workspace to approve or reject them."
                    : "Only a colleague with the HR role can approve or reject visits."}
                </span>
                {canSwitchToHr && (
                  <Button size="sm" onClick={() => currentUser.setActiveRole("HR")}>
                    Switch to HR
                  </Button>
                )}
              </AlertDescription>
            </Alert>
          )}
          <Card className="overflow-hidden">
            <div className="divide-y lg:hidden">
              {visibleSiteVisits.length === 0 ? (
                <p className="p-6 text-center text-sm text-muted-foreground">{visitEmptyMessage}</p>
              ) : (
                visibleSiteVisits.map((visit) => {
                  const employee = employees.find((item) => item.id === visit.employeeId);
                  return (
                    <div key={visit.id} className="space-y-3 p-4">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div>
                          <p className="font-semibold">
                            {employee?.preferredName ?? "Employee record unavailable"}
                          </p>
                          <p className="text-xs text-muted-foreground">
                            {format(parseISO(visit.date), "d MMM yyyy")} · {visit.startTime}–
                            {visit.endTime}
                          </p>
                        </div>
                        {renderVisitStatus(visit)}
                      </div>
                      <p className="text-sm">
                        <span className="text-muted-foreground">{visit.origin} → </span>
                        {visit.destination}
                      </p>
                      <p className="text-sm text-muted-foreground">{visit.purpose}</p>
                      {renderVisitAction(visit)}
                    </div>
                  );
                })
              )}
            </div>
            <div className="hidden overflow-x-auto lg:block">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Employee</TableHead>
                    <TableHead>Date / Time</TableHead>
                    <TableHead>Origin</TableHead>
                    <TableHead>Destination</TableHead>
                    <TableHead>Purpose</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="text-right">Action</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {visibleSiteVisits.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={7} className="h-28 text-center text-muted-foreground">
                        {visitEmptyMessage}
                      </TableCell>
                    </TableRow>
                  ) : (
                    visibleSiteVisits.map((visit) => {
                      const employee = employees.find((item) => item.id === visit.employeeId);
                      return (
                        <TableRow key={visit.id}>
                          <TableCell className="font-medium">
                            {employee?.preferredName ?? "Employee record unavailable"}
                          </TableCell>
                          <TableCell>
                            {format(parseISO(visit.date), "d MMM yyyy")}
                            <span className="block text-xs text-muted-foreground">
                              {visit.startTime}–{visit.endTime}
                            </span>
                          </TableCell>
                          <TableCell>{visit.origin}</TableCell>
                          <TableCell>{visit.destination}</TableCell>
                          <TableCell className="max-w-72 truncate" title={visit.purpose}>
                            {visit.purpose}
                          </TableCell>
                          <TableCell>{renderVisitStatus(visit)}</TableCell>
                          <TableCell className="text-right">{renderVisitAction(visit)}</TableCell>
                        </TableRow>
                      );
                    })
                  )}
                </TableBody>
              </Table>
            </div>
          </Card>
        </TabsContent>

        <TabsContent value="exceptions" className="space-y-4">
          <Alert>
            <MapPin className="h-4 w-4" />
            <AlertTitle>Exception cases</AlertTitle>
            <AlertDescription>
              An office-origin site visit that ended without a clock-in opens a persistent case here
              instead of only sending a notification - assign it, add investigation notes, and close
              it once resolved.
            </AlertDescription>
          </Alert>
          <Card className="overflow-hidden">
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Employee</TableHead>
                    <TableHead>Date</TableHead>
                    <TableHead>Destination</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Owner</TableHead>
                    <TableHead className="text-right">Action</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {exceptionCases.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={6} className="h-28 text-center text-muted-foreground">
                        No attendance issues to review.
                      </TableCell>
                    </TableRow>
                  ) : (
                    exceptionCases.map((item) => {
                      const emp = employees.find((e) => e.id === item.employeeId);
                      return (
                        <TableRow key={item.id}>
                          <TableCell className="font-medium">
                            {emp?.preferredName ?? item.employeeId}
                          </TableCell>
                          <TableCell>{item.date}</TableCell>
                          <TableCell>{item.destination}</TableCell>
                          <TableCell>
                            <Badge
                              variant={
                                item.status === "Resolved"
                                  ? "default"
                                  : item.status === "Investigating"
                                    ? "secondary"
                                    : "destructive"
                              }
                            >
                              {item.status}
                            </Badge>
                          </TableCell>
                          <TableCell className="text-xs text-muted-foreground">
                            {item.ownerId ?? "Unassigned"}
                          </TableCell>
                          <TableCell className="text-right whitespace-nowrap">
                            {item.status !== "Resolved" && !item.ownerId && (
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={() => assignCaseToMe(item)}
                              >
                                Assign to me
                              </Button>
                            )}
                            {item.status !== "Resolved" && (
                              <Button
                                size="sm"
                                onClick={() => {
                                  setCaseDialog(item);
                                  setCaseNotes(item.investigationNotes ?? "");
                                }}
                              >
                                Investigate
                              </Button>
                            )}
                          </TableCell>
                        </TableRow>
                      );
                    })
                  )}
                </TableBody>
              </Table>
            </div>
          </Card>
        </TabsContent>

        <TabsContent value="import" className="grid gap-4 lg:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-base">
                <FileUp className="h-4 w-4" /> Validated CSV Import
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <p className="text-sm text-muted-foreground">
                Required columns: Employee ID/Number/Email and Date. Optional: Clock In, Clock Out,
                Break Minutes and Location.
              </p>
              <Input
                type="file"
                accept=".csv,text/csv"
                onChange={(event) => void loadCsv(event.target.files?.[0])}
              />
              {csvPreview && (
                <div className="rounded-lg border p-3 text-sm">
                  <p className="font-medium">{csvPreview.validRows.length} valid rows</p>
                  <p className={csvPreview.errors.length ? "text-destructive" : "text-emerald-600"}>
                    {csvPreview.errors.length} errors
                  </p>
                  {csvPreview.errors.slice(0, 5).map((error) => (
                    <p
                      key={`${error.row}-${error.message}`}
                      className="mt-1 text-xs text-destructive"
                    >
                      Row {error.row}: {error.message}
                    </p>
                  ))}
                  <Button
                    className="mt-3"
                    disabled={csvPreview.errors.length > 0 || csvPreview.validRows.length === 0}
                    onClick={commitCsv}
                  >
                    Import Validated Rows
                  </Button>
                </div>
              )}
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-base">
                <PencilLine className="h-4 w-4" /> Manual Attendance Entry
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <p className="text-sm text-muted-foreground">
                Add a confirmed attendance record from a door terminal or information received by
                HR.
              </p>
              <Button
                onClick={() => {
                  setEditingRecordId(null);
                  setEditingRecordVersion(undefined);
                  setManualReason("");
                  setManualSource("Manual Entry");
                  setManualEmployeeId("");
                  setManualClockIn("09:00");
                  setManualClockOut("18:00");
                  setManualBreak("60");
                  setManualOpen(true);
                }}
              >
                New Manual Record
              </Button>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="setup" className="grid gap-4 lg:grid-cols-2">
          <AttendanceTrackingSettings />
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-base">
                <LocateFixed className="h-4 w-4" /> Capture Current Office
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <p className="text-sm text-muted-foreground">
                Stand at the VIA office, select its location record, then capture this device’s
                current position. This becomes the mandatory attendance zone.
              </p>
              <LocationMap reading={officePreview} title="Current office location preview" />
              <Select value={officeLocationId} onValueChange={setOfficeLocationId}>
                <SelectTrigger>
                  <SelectValue placeholder="Select office location" />
                </SelectTrigger>
                <SelectContent>
                  {locations.map((location) => (
                    <SelectItem key={location.id} value={location.id}>
                      {location.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <div className="space-y-2">
                <label htmlFor="office-radius" className="text-sm font-medium">
                  Allowed radius (metres)
                </label>
                <Input
                  id="office-radius"
                  type="number"
                  min="20"
                  max="10000"
                  value={officeRadius}
                  onChange={(event) => setOfficeRadius(event.target.value)}
                />
              </div>
              <div className="flex flex-col gap-2 sm:flex-row">
                <Button variant="outline" disabled={capturingOffice} onClick={() => locateOffice()}>
                  <MapPin className="mr-2 h-4 w-4" />
                  {capturingOffice ? "Finding location…" : "Show My Location"}
                </Button>
                <Button disabled={!officeLocationId || !officePreview} onClick={captureOffice}>
                  <LocateFixed className="mr-2 h-4 w-4" />
                  Save as Office Location
                </Button>
              </div>
              {clockInLocations.map((location: AttendanceLocation) => (
                <div
                  key={location.id}
                  className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-900"
                >
                  <strong>{location.name}</strong>
                  <span className="block">
                    {location.latitude?.toFixed(6)}, {location.longitude?.toFixed(6)} ·{" "}
                    {location.radiusMeters}m radius
                  </span>
                </div>
              ))}
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-base">
                <Settings2 className="h-4 w-4" /> Attendance Policy
              </CardTitle>
            </CardHeader>
            <CardContent className="grid gap-4 sm:grid-cols-2">
              <div className="sm:col-span-2">
                <Button
                  variant="outline"
                  onClick={() => {
                    setExpectedIn(VIA_OFFICE_SCHEDULE.start);
                    setExpectedOut(VIA_OFFICE_SCHEDULE.end);
                    setDefaultBreak(String(VIA_OFFICE_SCHEDULE.breakMinutes));
                    setBreakStart(VIA_OFFICE_SCHEDULE.breakStart);
                    setStandardHours(String(VIA_OFFICE_SCHEDULE.workingHours));
                    setPolicyReason("Apply VIA office hours: 08:30–17:30; lunch 13:00–14:00.");
                  }}
                >
                  Use VIA office hours
                </Button>
                <p className="mt-2 text-sm text-muted-foreground">
                  Daily hours use clock-in to clock-out. Changes also update company and timesheet
                  daily hours. Flexible finish times follow the saved hours and break.
                </p>
              </div>
              <div className="space-y-2">
                <label htmlFor="policy-standard-hours" className="text-sm font-medium">
                  Standard hours
                </label>
                <Input
                  id="policy-standard-hours"
                  type="number"
                  min="1"
                  max="24"
                  step="0.25"
                  value={standardHours}
                  onChange={(event) => setStandardHours(event.target.value)}
                />
              </div>
              <div className="space-y-2">
                <label htmlFor="policy-break-minutes" className="text-sm font-medium">
                  Default break minutes
                </label>
                <Input
                  id="policy-break-minutes"
                  type="number"
                  min="0"
                  max="360"
                  value={defaultBreak}
                  onChange={(event) => setDefaultBreak(event.target.value)}
                />
              </div>
              <div className="space-y-2">
                <label htmlFor="policy-break-start" className="text-sm font-medium">
                  Break starts at
                </label>
                <Input
                  id="policy-break-start"
                  type="time"
                  value={breakStart}
                  onChange={(event) => setBreakStart(event.target.value)}
                />
              </div>
              <div className="space-y-2">
                <label className="text-sm font-medium">Expected clock-in</label>
                <Input
                  type="time"
                  value={expectedIn}
                  onChange={(event) => setExpectedIn(event.target.value)}
                />
              </div>
              <div className="space-y-2">
                <label className="text-sm font-medium">Expected clock-out</label>
                <Input
                  type="time"
                  value={expectedOut}
                  onChange={(event) => setExpectedOut(event.target.value)}
                />
              </div>
              <div className="space-y-2">
                <label className="text-sm font-medium">Late grace minutes</label>
                <Input
                  type="number"
                  min="0"
                  value={lateGrace}
                  onChange={(event) => setLateGrace(event.target.value)}
                />
              </div>
              <details className="rounded-xl border p-3 sm:col-span-2">
                <summary className="min-h-8 cursor-pointer text-sm font-semibold">
                  Advanced location and network settings
                </summary>
                <p className="mb-4 mt-2 text-xs text-muted-foreground">
                  These settings control where staff can clock in. Ask your IT colleague for help
                  with GPS accuracy or office network addresses.
                </p>
                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="space-y-2">
                    <label className="text-sm font-medium">Maximum GPS uncertainty</label>
                    <Input
                      type="number"
                      min="10"
                      value={maxAccuracy}
                      onChange={(event) => setMaxAccuracy(event.target.value)}
                    />
                  </div>
                  <div className="space-y-2">
                    <label className="text-sm font-medium">Ignore repeat punches within</label>
                    <Input
                      type="number"
                      min="0"
                      max="15"
                      value={deduplicationMinutes}
                      onChange={(event) => setDeduplicationMinutes(event.target.value)}
                    />
                    <p className="text-xs text-muted-foreground">
                      Minutes. Repeat thumbs do not sign staff out; each day starts again at local
                      midnight.
                    </p>
                  </div>
                  <div className="space-y-2 sm:col-span-2">
                    <label htmlFor="policy-networks" className="text-sm font-medium">
                      Approved office networks
                    </label>
                    <Input
                      id="policy-networks"
                      value={approvedNetworks}
                      onChange={(event) => setApprovedNetworks(event.target.value)}
                      placeholder="Example: 203.0.113.24/32"
                    />
                    <p className="text-xs text-muted-foreground">
                      Enter the public IP address or network used by each VIA office, separated by
                      commas. Attendance requires both this network and the office location.
                    </p>
                  </div>
                </div>
              </details>
              <div className="space-y-2 sm:col-span-2">
                <label htmlFor="policy-reason" className="text-sm font-medium">
                  Reason for change
                </label>
                <Input
                  id="policy-reason"
                  value={policyReason}
                  onChange={(event) => setPolicyReason(event.target.value)}
                  placeholder="Why is the attendance policy changing?"
                />
              </div>
              <Alert className="sm:col-span-2">
                <Settings2 className="h-4 w-4" />
                <AlertTitle>Missing clock-outs</AlertTitle>
                <AlertDescription>
                  Follow-up is sent the next morning. Staff are not reminded to leave at the end of
                  the day.
                </AlertDescription>
              </Alert>
              <Button className="sm:col-span-2" onClick={savePolicy} disabled={!policyReady}>
                Save Attendance Policy
              </Button>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      <Dialog
        open={Boolean(pairingDevice)}
        onOpenChange={(open) => {
          if (!open && !creatingPairingCode) {
            setPairingDevice(null);
            setPairingCode("");
            setPairingExpiresAt("");
          }
        }}
      >
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Connect {pairingDevice?.name}</DialogTitle>
            <DialogDescription>
              Enter this one-time code in the VIA Attendance Connector on the office computer. No
              permanent secret needs to be copied.
            </DialogDescription>
          </DialogHeader>
          {creatingPairingCode ? (
            <div className="flex min-h-32 items-center justify-center text-sm text-muted-foreground">
              <RefreshCw className="mr-2 h-4 w-4 animate-spin" /> Creating a secure code…
            </div>
          ) : pairingCode ? (
            <div className="space-y-5">
              <div className="rounded-lg border bg-muted/30 p-5 text-center">
                <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                  Pairing code
                </p>
                <p className="mt-2 font-mono text-2xl font-semibold tracking-widest sm:text-3xl">
                  {pairingCode}
                </p>
                <p className="mt-2 text-xs text-muted-foreground">
                  Expires {format(new Date(pairingExpiresAt), "dd MMM yyyy, HH:mm")}
                </p>
              </div>
              <ol className="list-decimal space-y-2 pl-5 text-sm text-muted-foreground">
                <li>Open VIA Attendance Connector on the computer connected to the terminal.</li>
                <li>Select this terminal and choose “Connect to VIA HR”.</li>
                <li>Enter the code above. It can be used only once.</li>
              </ol>
            </div>
          ) : null}
          <DialogFooter>
            {pairingCode ? (
              <Button
                type="button"
                variant="outline"
                onClick={async () => {
                  await navigator.clipboard.writeText(pairingCode);
                  toast.success("Pairing code copied.");
                }}
              >
                <Copy className="mr-2 h-4 w-4" /> Copy code
              </Button>
            ) : null}
            <Button
              type="button"
              onClick={() => setPairingDevice(null)}
              disabled={creatingPairingCode}
            >
              Done
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={deviceDialogOpen} onOpenChange={setDeviceDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {editingDevice ? "Edit Door Terminal" : "Register Door Terminal"}
            </DialogTitle>
            <DialogDescription>
              Add the terminal used at this office. Its private access key is never entered here.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-4 py-2 sm:grid-cols-2">
            <div className="space-y-2">
              <label htmlFor="attendance-terminal-code" className="text-sm font-medium">
                Terminal code
              </label>
              <Input
                id="attendance-terminal-code"
                value={deviceCode}
                onChange={(event) => setDeviceCode(event.target.value)}
                placeholder="main-entrance"
              />
            </div>
            <div className="space-y-2">
              <label htmlFor="attendance-terminal-name" className="text-sm font-medium">
                Terminal name
              </label>
              <Input
                id="attendance-terminal-name"
                value={deviceName}
                onChange={(event) => setDeviceName(event.target.value)}
                placeholder="Main Entrance"
              />
            </div>
            <div className="space-y-2 sm:col-span-2">
              <label htmlFor="attendance-terminal-office" className="text-sm font-medium">
                Office
              </label>
              <Select value={deviceLocationId} onValueChange={setDeviceLocationId}>
                <SelectTrigger id="attendance-terminal-office">
                  <SelectValue placeholder="Select office" />
                </SelectTrigger>
                <SelectContent>
                  {locations
                    .filter((location) => location.isActive)
                    .map((location) => (
                      <SelectItem key={location.id} value={location.id}>
                        {location.name}
                      </SelectItem>
                    ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <label htmlFor="attendance-terminal-serial" className="text-sm font-medium">
                Serial number
              </label>
              <Input
                id="attendance-terminal-serial"
                value={deviceSerial}
                onChange={(event) => setDeviceSerial(event.target.value)}
                placeholder="Can be learned at first sync"
              />
            </div>
            <div className="space-y-2">
              <label htmlFor="attendance-terminal-model" className="text-sm font-medium">
                Model
              </label>
              <Input
                id="attendance-terminal-model"
                value={deviceModel}
                onChange={(event) => setDeviceModel(event.target.value)}
              />
            </div>
            <label className="flex items-center gap-2 text-sm sm:col-span-2">
              <input
                type="checkbox"
                checked={deviceActive}
                onChange={(event) => setDeviceActive(event.target.checked)}
              />
              Accept attendance from this terminal
            </label>
            <div className="space-y-2 sm:col-span-2">
              <label htmlFor="attendance-terminal-reason" className="text-sm font-medium">
                <span className="sr-only">Note (optional)</span>
              </label>
              <ChangeNote>
                <Textarea
                  id="attendance-terminal-reason"
                  value={deviceReason}
                  onChange={(event) => setDeviceReason(event.target.value)}
                  placeholder="Add a note if needed"
                />
              </ChangeNote>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeviceDialogOpen(false)}>
              Cancel
            </Button>
            <Button
              disabled={
                !deviceCode.trim() || !deviceName.trim() || !deviceLocationId || savingDevice
              }
              onClick={() => saveDevice()}
            >
              {savingDevice ? "Saving..." : "Save Terminal"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={Boolean(changeMatch)}
        onOpenChange={(open) => {
          if (!open && !changingMatch) setChangeMatch(null);
        }}
      >
        <DialogContent className="max-h-[85dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Change matched employee</DialogTitle>
            <DialogDescription>
              Terminal ID {changeMatch?.deviceUserId} is currently matched to{" "}
              {changeMatch?.employeeName}. Use this only to correct a wrong match, not to reuse a
              former employee’s terminal ID.
            </DialogDescription>
          </DialogHeader>
          <SearchableSelect
            aria-label="Correct employee"
            value={changeEmployeeId}
            disabled={changingMatch}
            onValueChange={(value) => {
              setChangeEmployeeId(value);
              setChangePreview(null);
            }}
            placeholder="Search for the correct employee"
            options={employees
              .filter((e) => e.id !== changeMatch?.employeeId)
              .map((e) => ({ value: e.id, label: `${e.preferredName} · ${e.workEmail}` }))}
          />
          {changePreview && (
            <div className="space-y-3 text-sm">
              <p>
                <strong>{changePreview.punchCount} punches</strong> across{" "}
                <strong>{changePreview.dates.length} days</strong> will be assigned to{" "}
                {employees.find((e) => e.id === changeEmployeeId)?.preferredName}. Attendance for
                both employees will be recalculated.
              </p>
              {changePreview.dates.length > 0 && (
                <div
                  className="max-h-36 overflow-y-auto rounded-md border p-3"
                  aria-label="Affected attendance dates"
                >
                  {changePreview.dates.map((date) => (
                    <div key={date}>{format(new Date(`${date}T12:00:00`), "dd MMM yyyy")}</div>
                  ))}
                </div>
              )}
              <p className="text-muted-foreground">
                Original punch times and fingerprints stay unchanged. Existing timesheet entries are
                not edited; review any saved drafts afterwards.
              </p>
              {changePreview.blocked.map((message) => (
                <Alert key={message} variant="destructive">
                  <AlertDescription>{message}</AlertDescription>
                </Alert>
              ))}
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" disabled={changingMatch} onClick={() => setChangeMatch(null)}>
              Cancel
            </Button>
            <Button
              disabled={changingMatch || !changeEmployeeId || !!changePreview?.blocked.length}
              onClick={() => changeMatchedEmployee(!!changePreview)}
            >
              {changingMatch
                ? "Please wait…"
                : changePreview
                  ? "Confirm correction"
                  : "Review affected attendance"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={Boolean(removeMatch)}
        onOpenChange={(open) => {
          if (!open && !removingMatch) setRemoveMatch(null);
        }}
      >
        <DialogContent className="max-h-[85dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Remove employee match</DialogTitle>
            <DialogDescription>
              Disconnect terminal ID {removeMatch?.deviceUserId} from {removeMatch?.employeeName}.
              New punches will wait for HR to match them. Fingerprints and machine records are not
              deleted.
            </DialogDescription>
          </DialogHeader>
          <fieldset disabled={removingMatch} className="space-y-3 text-sm">
            <legend className="mb-2 font-medium">Existing attendance</legend>
            <label className="flex items-start gap-3 rounded-md border p-3">
              <input
                type="radio"
                name="remove-history"
                value="keep"
                checked={removeMode === "keep"}
                onChange={() => {
                  setRemoveMode("keep");
                  setRemovePreview(null);
                }}
              />
              <span>Keep existing attendance (recommended)</span>
            </label>
            <label className="flex items-start gap-3 rounded-md border p-3">
              <input
                type="radio"
                name="remove-history"
                value="review"
                checked={removeMode === "review"}
                onChange={() => {
                  setRemoveMode("review");
                  setRemovePreview(null);
                }}
              />
              <span>The match was wrong — return its punches for review</span>
            </label>
          </fieldset>
          {removePreview && (
            <div className="space-y-3 text-sm">
              {removeMode === "keep" ? (
                <p>Only the match will be removed. Existing attendance will stay unchanged.</p>
              ) : (
                <>
                  <p>
                    {removePreview.punchCount} punches across {removePreview.dates.length} days will
                    return to the unmatched list. Attendance will be recalculated without these
                    punches. Saved timesheets are not changed.
                  </p>
                  <div className="max-h-32 overflow-y-auto">
                    {removePreview.dates.map((date) => (
                      <div key={date}>{format(new Date(`${date}T12:00:00`), "dd MMM yyyy")}</div>
                    ))}
                  </div>
                </>
              )}
              {removePreview.blocked.map((message) => (
                <Alert key={message} variant="destructive">
                  <AlertDescription>{message}</AlertDescription>
                </Alert>
              ))}
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" disabled={removingMatch} onClick={() => setRemoveMatch(null)}>
              Cancel
            </Button>
            <Button
              variant={removePreview ? "destructive" : "default"}
              disabled={removingMatch || !!removePreview?.blocked.length}
              onClick={() => removeMatchedEmployee()}
            >
              {removingMatch
                ? "Please wait…"
                : removePreview
                  ? "Confirm removal"
                  : "Review removal"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(mappingPunch)} onOpenChange={(open) => !open && setMappingPunch(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Match Terminal User</DialogTitle>
            <DialogDescription>
              Link {mappingPunch?.deviceUserName ? `${mappingPunch.deviceUserName}, ` : ""}terminal
              ID {mappingPunch?.deviceUserId} to exactly one VIA employee. Waiting punches will be
              applied immediately and the decision will be recorded.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <label htmlFor="attendance-terminal-employee" className="text-sm font-medium">
                Employee
              </label>
              <SearchableSelect
                value={mappingEmployeeId}
                onValueChange={setMappingEmployeeId}
                id="attendance-terminal-employee"
                placeholder={"Select employee"}
                options={[
                  ...employees.map((employee) => ({
                    value: employee.id,
                    label:
                      employee.preferredName +
                      " " +
                      "·" +
                      " " +
                      employee.employeeNumber +
                      " " +
                      "·" +
                      " " +
                      employee.workEmail,
                  })),
                ]}
              />
            </div>
            <ChangeNote>
              <label htmlFor="attendance-terminal-mapping-reason" className="text-sm font-medium">
                Note (required only when reassigning an existing identity)
              </label>
              <Textarea
                id="attendance-terminal-mapping-reason"
                value={mappingReason}
                onChange={(event) => setMappingReason(event.target.value)}
                placeholder="Confirm how this terminal identity was verified"
              />
            </ChangeNote>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setMappingPunch(null)}>
              Cancel
            </Button>
            <Button
              disabled={!mappingEmployeeId || savingMapping}
              onClick={() => saveDeviceMapping()}
            >
              {savingMapping ? "Matching..." : "Confirm Match"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={manualOpen} onOpenChange={(open) => !savingManualRecord && setManualOpen(open)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {editingRecordId ? "Edit Attendance Record" : "Manual Attendance Entry"}
            </DialogTitle>
            <DialogDescription>
              {editingRecordId
                ? currentUser.activeRole === "Super Admin"
                  ? "These become the official times. If your edit resolves a pending correction, it’s approved with your name in the history."
                  : "The times you save become the official attendance times. Original punches stay in the history."
                : "This entry is stored with your identity in the audit history."}
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-4 py-2 sm:grid-cols-2">
            <div className="space-y-2 sm:col-span-2">
              <label className="text-sm font-medium">Employee</label>
              <SearchableSelect
                value={manualEmployeeId}
                disabled={Boolean(editingRecordId)}
                onValueChange={setManualEmployeeId}
                placeholder={"Select employee"}
                options={[
                  ...employees.map((employee) => ({
                    value: employee.id,
                    label: employee.preferredName + " " + "·" + " " + employee.employeeNumber,
                  })),
                ]}
              />
            </div>
            <div className="space-y-2 sm:col-span-2">
              <label className="text-sm font-medium">Shift / Roster Code</label>
              <Input
                value={manualShiftId}
                onChange={(event) => setManualShiftId(event.target.value)}
                placeholder="e.g. Standard Day"
              />
            </div>
            <div className="space-y-2">
              <label className="text-sm font-medium">Clock In</label>
              <Input
                type="time"
                value={manualClockIn}
                onChange={(event) => setManualClockIn(event.target.value)}
              />
            </div>
            <div className="space-y-2">
              <label className="text-sm font-medium">Clock Out</label>
              <Input
                type="time"
                value={manualClockOut}
                onChange={(event) => setManualClockOut(event.target.value)}
              />
            </div>
            <div className="space-y-2">
              <label className="text-sm font-medium">Break Minutes</label>
              <Input
                type="number"
                value={manualBreak}
                onChange={(event) => setManualBreak(event.target.value)}
              />
            </div>
            {!editingRecordId && (
              <div className="space-y-2">
                <label className="text-sm font-medium">Source</label>
                <Select
                  value={manualSource}
                  onValueChange={(value) => setManualSource(value as typeof manualSource)}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="Manual Entry">Manual Entry</SelectItem>
                    <SelectItem value="Hardware Terminal">Hardware Terminal</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            )}
            {editingRecordId && (
              <div className="space-y-2 sm:col-span-2">
                <label htmlFor="attendance-edit-reason" className="text-sm font-medium">
                  Reason for edit *
                </label>
                <Textarea
                  id="attendance-edit-reason"
                  value={manualReason}
                  onChange={(event) => setManualReason(event.target.value)}
                  maxLength={1000}
                />
              </div>
            )}
            <div className="space-y-2 sm:col-span-2">
              <label className="text-sm font-medium">Location</label>
              <Input
                value={manualLocation}
                onChange={(event) => setManualLocation(event.target.value)}
              />
            </div>
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              disabled={savingManualRecord}
              onClick={() => setManualOpen(false)}
            >
              Cancel
            </Button>
            <Button
              disabled={
                savingManualRecord ||
                !manualEmployeeId ||
                !date ||
                Boolean(editingRecordId && manualReason.trim().length < 5)
              }
              onClick={saveManualRecord}
            >
              {savingManualRecord
                ? "Saving…"
                : editingRecordId
                  ? "Save corrected times"
                  : "Save Record"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(reviewVisit)} onOpenChange={(open) => !open && setReviewVisit(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Review site visit</DialogTitle>
            <DialogDescription>
              {reviewVisit?.details?.extension?.status === "Pending"
                ? "Check the reason and the proposed later finish before deciding. This does not approve overtime."
                : reviewVisit?.origin === "Home"
                  ? "Approval will authorise automatic scheduled attendance from home."
                  : "The employee must clock in inside the office before leaving."}
            </DialogDescription>
          </DialogHeader>
          {reviewVisit && (
            <div className="rounded-lg border bg-muted/20 p-4 text-sm">
              <p className="font-medium">
                {employees.find((item) => item.id === reviewVisit.employeeId)?.preferredName ??
                  "Employee"}
                {reviewVisit.details?.extension?.status === "Pending"
                  ? " · Visit extension"
                  : " · Site visit"}
              </p>
              <p>
                {format(parseISO(reviewVisit.date), "d MMM yyyy")} · {reviewVisit.startTime}–
                {reviewVisit.endTime}
              </p>
              <p className="mt-2">
                {reviewVisit.origin} → {reviewVisit.destination}
              </p>
              <p className="mt-2 text-muted-foreground">{reviewVisit.purpose}</p>
              {reviewVisit.details?.returnPlan && (
                <p className="mt-2">
                  Expected return:{" "}
                  {reviewVisit.details.returnPlan === "Time"
                    ? reviewVisit.details.expectedReturnTime
                    : reviewVisit.details.returnPlan}
                  . Estimate only; attendance closes at {reviewVisit.endTime} unless the employee
                  finishes earlier or returns.
                </p>
              )}
              {reviewVisit.details?.finishedAt && (
                <p>Actual finish: {new Date(reviewVisit.details.finishedAt).toLocaleString()}</p>
              )}
              {reviewVisit.details?.extension?.status === "Pending" && (
                <p className="mt-2 font-medium">
                  Extension requested until {reviewVisit.details.extension.endTime}:{" "}
                  {reviewVisit.details.extension.reason}. Approval confirms duty time, not overtime
                  pay.
                </p>
              )}
            </div>
          )}
          <div className="space-y-2">
            <label htmlFor="visit-decision-notes" className="text-sm font-medium">
              Decision note <span className="text-muted-foreground">(required to reject)</span>
            </label>
            <Textarea
              id="visit-decision-notes"
              value={decisionNotes}
              onChange={(event) => setDecisionNotes(event.target.value)}
              placeholder="Add a reason if rejecting this request"
            />
          </div>
          <DialogFooter>
            <Button
              variant="destructive"
              disabled={reviewSaving || decisionNotes.trim().length < 3}
              onClick={() => decideVisit(false)}
            >
              <XCircle className="mr-2 h-4 w-4" /> Reject
            </Button>
            <Button disabled={reviewSaving} onClick={() => decideVisit(true)}>
              <CheckCircle2 className="mr-2 h-4 w-4" /> Approve
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!caseDialog} onOpenChange={(open) => !open && setCaseDialog(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Attendance Exception Case</DialogTitle>
            <DialogDescription>
              Add investigation notes to keep this open, or resolve the case with a closing note.
            </DialogDescription>
          </DialogHeader>
          {caseDialog && (
            <div className="rounded-lg border bg-muted/20 p-4 text-sm">
              <p className="font-medium">{caseDialog.destination}</p>
              <p>{caseDialog.date}</p>
              <p className="mt-2 text-muted-foreground">
                Office-origin site visit ended without a clock-in.
              </p>
            </div>
          )}
          <Textarea
            value={caseNotes}
            onChange={(event) => setCaseNotes(event.target.value)}
            placeholder="Investigation notes, or a resolution note to close the case"
          />
          <DialogFooter>
            <Button
              variant="outline"
              onClick={saveCaseNotes}
              disabled={caseNotes.trim().length === 0}
            >
              Save Notes
            </Button>
            <Button onClick={resolveCase} disabled={caseNotes.trim().length < 5}>
              <CheckCircle2 className="mr-2 h-4 w-4" /> Resolve Case
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
import { ChangeNote } from "@/components/ui/change-note";
