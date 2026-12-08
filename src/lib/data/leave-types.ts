import type { BaseRecord, Gender, RecordId } from "./types";

export type LeaveAccrualMode = "Upfront" | "Monthly" | "Per Pay Period" | "Not Applicable";
export type LeaveTransactionType =
  | "Entitlement"
  | "Carry-Forward"
  | "Accrual"
  | "Approved Leave"
  | "Leave Amendment"
  | "Cancellation Restoration"
  | "Expiry"
  | "Manual Adjustment";

// How a policy's entitlement is scoped, per Labour Law Royal Decree 53/2023:
// - Annual: a fixed number of days auto-granted every year (Annual Leave, Sick Leave, Accompany-Patient, Exam Leave)
// - Once Per Service: a fixed number of days usable exactly once during the whole employment (Hajj, Art. 84.6) -
//   validated by a lifetime-use check, not the balance ledger
// - Per Event: a fixed statutory cap per occurrence, not auto-granted or annually reset - validated by a simple
//   per-request day-cap check (Maternity, Paternity, Marriage, Compassionate, Iddah)
// - Ledger: balance-tracked like Annual, but never auto-granted - only grows when HR credits it via a Manual
//   Adjustment or Accrual transaction (e.g. crediting overtime-earned time off, or approving an unpaid-leave case),
//   then drawn down through the normal balance ledger (Compensation Off, Unpaid Leave)
// - Not Tracked: no entitlement or balance at all - a record-keeping marker (Remote, Resignation)
export type LeaveScope = "Annual" | "Once Per Service" | "Per Event" | "Ledger" | "Not Tracked";

export type LeaveCategory = "Statutory" | "Company Policy" | "Attendance Marker";

export const LEAVE_TYPE_VALUES = [
  "Annual",
  "Sick",
  "Maternity",
  "Paternity",
  "Marriage",
  "Compassionate",
  "Hajj",
  "Exam",
  "Iddah",
  "AccompanyPatient",
  "CompensationOff",
  "Unpaid",
  "Emergency",
  "Remote",
  "Resignation",
  "Other",
] as const;
export type LeaveType = (typeof LEAVE_TYPE_VALUES)[number];

// Sick leave (Art. 82) pays a declining percentage of wage the longer it runs across the leave year.
export interface SickPayTier {
  fromDay: number; // 1-indexed, inclusive
  toDay: number; // inclusive
  payPercentage: number; // 0-100
}

// A single tier slice of a specific sick leave request, as computed by
// LeaveService.getSickLeavePayBreakdown - how many of the requested days fall into each
// declining pay-percentage tier, given what the employee has already taken this year.
export interface SickPayTierBreakdown {
  fromDay: number;
  toDay: number;
  payPercentage: number;
  days: number; // days of THIS request that fall within this tier
}

export interface LeaveEligibility {
  genderRestriction?: Gender | undefined; // e.g. Maternity = Female only, Paternity = Male only
  omaniOnly?: boolean | undefined; // Statutory Exam and Accompany-Patient leave are Omani-only, not Hajj.
  minimumServiceMonths?: number | undefined; // e.g. Hajj requires 1 continuous year of service first
}

export interface LeavePolicy extends BaseRecord {
  code: string; // short operational code shown on rosters/timesheets, e.g. "A/L", "Sick", "MAT"
  name: string;
  type: LeaveType;
  category: LeaveCategory;
  legalBasis?: string | undefined; // e.g. "Labour Law Art. 78" - undefined for non-statutory company policy
  description: string; // self-explanatory note shown to HR and employees wherever this policy appears
  isPaid: boolean;
  payTiers?: SickPayTier[] | undefined; // only Sick Leave uses this; overrides isPaid's flat 100%/0%
  baseEntitlementDays: number; // HR-editable - the single number that drives every balance calculation
  scope: LeaveScope;
  accrualMode: LeaveAccrualMode;
  carryForwardLimit: number;
  allowNegativeBalance: boolean;
  maxNegativeBalance?: number | undefined;
  requiresAttachment: boolean;
  // false for leave types that are inherently sudden (medical emergencies, bereavement) or that
  // are not a real absence at all (Remote, Resignation) - an employee must never be blocked from
  // submitting an urgent request just because they cannot immediately name a covering colleague.
  requiresHandoverContact: boolean;
  countsTowardGratuity: boolean; // false for unpaid leave per Art. 80/83 - excluded from end-of-service gratuity service period
  eligibility?: LeaveEligibility | undefined;
  approvalChain: string[]; // e.g. ["Line Manager", "HR"]
  noticeRules?: {
    enabled: boolean;
    shortLeaveMaxDays: number;
    shortLeaveNoticeDays: number;
    longLeaveNoticeDays: number;
  };
  isEnabled: boolean; // HR toggle in Settings - disabled policies are hidden from every leave request flow
  isStatutory: boolean; // legally mandated by the Labour Law - HR cannot disable these
  consumesBalance: boolean; // false for Attendance Marker types (Remote, Resignation) - no entitlement, always allowed
}

export interface LeaveTransaction extends BaseRecord {
  employeeId: RecordId;
  policyId: RecordId;
  date: string; // ISO date
  transactionType: LeaveTransactionType;
  days: number; // positive for adding balance, negative for taking leave
  reason: string;
  referenceId?: string; // ID of the leave request if applicable
  actorUserId: RecordId | null;
}

/** An employee-specific statutory/event allowance approved by HR. */
export interface EmployeeLeaveEntitlementOverride extends BaseRecord {
  employeeId: RecordId;
  policyId: RecordId;
  days: number;
  reason: string;
  effectiveFrom: string;
}

export interface LeaveBalanceReport {
  employeeId: string;
  policyId: string;
  entitlement: number;
  carriedForward: number;
  carryRemaining?: number;
  carryExpiryDate?: string | null;
  accrued: number;
  adjustments: number;
  taken: number;
  approvedFuture: number;
  pending: number;
  reservedForNextYear?: number;
  available: number; // The official balance
  projectedAvailable: number; // Available - pending - reserved carryover
}

export type LeaveRequestStatus =
  | "Pending Line Manager"
  | "Pending HR"
  /** Retained so existing browser records can be upgraded safely. */
  | "Pending Super Admin"
  | "Approved"
  | "Taken"
  | "Declined"
  | "Automatically Refused"
  | "Cancelled"
  | "Cancellation Pending"
  | "Cancellation Approved"
  | "Amendment Pending Line Manager"
  | "Amendment Pending HR";

export interface LeaveAmendmentRequest {
  proposedStartDate: string;
  proposedEndDate: string;
  proposedWorkingDays: number;
  proposedWorkingDates?: string[];
  reason: string;
  requestedAt: string;
  requestedBy: RecordId;
  chainApprovals: Array<{
    role: string;
    approvedBy?: RecordId;
    onBehalfOf?: { role: string; employeeId?: string; name?: string };
    /** Resolved by the server for viewers permitted to see this request. */
    approverName?: string;
    date?: string;
    status: "Pending" | "Approved" | "Declined";
  }>;
}

export interface LeaveAmendmentHistory {
  previousStartDate: string;
  previousEndDate: string;
  previousWorkingDays: number;
  newStartDate: string;
  newEndDate: string;
  newWorkingDays: number;
  reason: string;
  decidedAt: string;
  decidedBy: RecordId;
  /** Resolved by the server for viewers permitted to see this request. */
  deciderName?: string;
  outcome: "Approved" | "Declined";
  decisionReason?: string;
}

export interface LeaveRequest extends BaseRecord {
  employeeId: RecordId;
  /** Display name supplied only with a request the viewer may already access. */
  requesterName?: string;
  /** Current assigned supervisor, resolved by the server for this visible request. */
  lineManagerName?: string;
  /** Snapshot reviewer for an HR employee's own request, visible only to authorised viewers. */
  independentReviewerEmployeeId?: string;
  /** Named independent reviewer for an HR employee's own request, when assigned. */
  independentReviewerName?: string;
  /** The named Country Manager assigned to a special or short-notice review. */
  countryManagerName?: string;
  policyId: RecordId;
  startDate: string;
  endDate: string;
  isHalfDay: boolean;
  workingDaysRequested: number;
  reason: string;
  handoverContactId?: RecordId;
  attachmentFileId?: RecordId;
  /** Kept for older imported records; new requests store evidence in IndexedDB by file ID. */
  attachmentUrl?: string;
  status: LeaveRequestStatus;
  refusalReason?: string; // human decline or automatic refusal
  cancellationReason?: string;
  pendingAmendment?: LeaveAmendmentRequest;
  amendmentHistory?: LeaveAmendmentHistory[];
  // Sick-leave pay-percentage tier breakdown at the time this request was submitted, from
  // LeaveService.getSickLeavePayBreakdown. This is a submission-time preview only;
  // payroll uses approved dates in chronological order and policySnapshot.payTiers,
  // so pending, cancelled and backdated requests do not leave stale pay allocations.
  sickPayTiers?: SickPayTierBreakdown[];
  chainApprovals: Array<{
    role: string;
    approvedBy?: RecordId;
    onBehalfOf?: { role: string; employeeId?: string; name?: string };
    /** Resolved by the server for viewers permitted to see this request. */
    approverName?: string;
    date?: string;
    status: "Pending" | "Approved" | "Declined";
  }>;
  policySnapshot: {
    /** Ordinary next-year leave funded by unused days reserved from the previous year. */
    advanceCarryoverFromYear?: number;
    advanceCarryoverDays?: number;
    advanceEntitlementYear?: number;
    /** Dates used to calculate the approved total; unchanged by later calendar edits. */
    workingDates?: string[];
    /** Audited office-attendance evidence for an approved leave day subsequently removed. */
    officeWorkCorrections?: Array<{
      date: string;
      attendanceRecordId: string;
      correctedAt: string;
      restoredDays: number;
      decisionSource: "Biometric" | "HR";
      reason?: string;
    }>;
    payTiers?: SickPayTier[];
    noticeException?: {
      requiredDays: number;
      actualDays: number;
      reason: string;
      countryManagerEmployeeId?: RecordId;
    };
    specialRequest?: {
      reason: string;
      countryManagerEmployeeId: RecordId;
      /** Preserve separate supervisor and HR decisions where a different HR reviewer exists. */
      excludedHrReviewerEmployeeId?: RecordId;
      allocations?: Array<{ policyId: RecordId; leaveYear: number; days: number }>;
      remainingPay?: "Paid" | "Unpaid";
      /** The portion of each approved date that payroll must treat as unpaid. */
      unpaidByDate?: Array<{ date: string; days: number }>;
    };
    name: string;
    type: string;
    isPaid: boolean;
    baseEntitlementDays: number;
    accrualMode: string;
  };
}
