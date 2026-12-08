import type { BaseRecord, RecordId } from "./types";

export interface TimesheetSettings {
  periodFrequency: "Monthly" | "Weekly";
  weeklyPeriodStartDay: number; // 0 = Sunday, 1 = Monday, etc.
  standardDailyHours: number;
  /** Read from attendance policy, not a second editable copy of the break. */
  recordedBreakMinutes?: number;
  submissionDeadlineDays: number; // e.g. 2 days after period end
  overtimeThresholdWeekly: number; // e.g. 40
  allowCopyPreviousWeek: boolean;
  payrollLockBehaviour: "Manual by HR" | "Automatic on Approval";
  requireHrOvertimeVerification: boolean;
  overtimePreauthorisationRequired: boolean;
  overtimeMaxDailyHours: number;
  overtimeMaxWeeklyHours: number;
  overtimeMaxMonthlyHours: number;
  attendanceVarianceToleranceHours: number;
}

export type AttendanceReconciliationStatus =
  | "Matched"
  | "Variance"
  | "Missing Attendance"
  | "Missing Timesheet"
  | "Incomplete Attendance"
  | "Leave"
  | "Holiday"
  | "Rest Day";

export interface DailyAttendanceReconciliation {
  date: string;
  attendanceHours: number;
  timesheetWorkHours: number;
  /** Optional manual project allocation. Older approved snapshots may not have this field. */
  projectHours?: number;
  leaveHours: number;
  holidayHours: number;
  varianceHours: number;
  attendanceStatus: string;
  status: AttendanceReconciliationStatus;
  requiresExplanation: boolean;
  explanation?: string | undefined;
  resolved: boolean;
}

export interface TimesheetAttendanceReconciliation {
  generatedAt: string;
  expectedWorkHours?: number;
  periodSummary?: TimesheetPeriodSummary;
  toleranceHours: number;
  attendanceHours: number;
  timesheetWorkHours: number;
  varianceHours: number;
  unresolvedCount: number;
  days: DailyAttendanceReconciliation[];
}

export interface TimesheetPeriodSummary {
  workedHours: number;
  paidLeaveHours: number;
  unpaidLeaveHours: number;
  holidayHours: number;
  creditedHours: number;
  requiredWorkHours: number;
}

export interface TimesheetPeriod extends BaseRecord {
  databaseId?: string;
  startDate: string; // YYYY-MM-DD
  endDate: string; // YYYY-MM-DD
  status: "Open" | "Closed";
}

export type TimesheetStatus =
  | "Draft"
  | "Pending Manager"
  | "Pending HR"
  | "Returned"
  | "Approved"
  | "Payroll Locked"
  | "Corrected";

export interface Timesheet extends BaseRecord {
  independentReviewerEmployeeId?: string;
  databaseId?: string;
  employeeId: RecordId;
  periodId: RecordId;
  status: TimesheetStatus;
  expectedHours: number; // computed based on workweek & holidays
  totalHours: number;
  submittedAt?: string;
  approvedAt?: string;
  approvedBy?: RecordId;
  supervisorReviewedAt?: string;
  supervisorReviewedBy?: RecordId;
  managerNotes?: string;
  attendanceDiscrepancyExplanations?: Record<string, string> | undefined;
  attendanceReconciliationSnapshot?: TimesheetAttendanceReconciliation | undefined;
  originalTimesheetId?: RecordId | undefined;
  payrollPeriodId?: RecordId | undefined;
}

export interface TimesheetEntry {
  id: string; // UUID just for entry uniqueness inside the timesheet
  databaseId?: string;
  projectId: RecordId;
  costCentreId: RecordId;
  activityCodeId: RecordId;
  locationCodeId: RecordId;
  hours: Record<string, number>; // key: YYYY-MM-DD date string, value: hours worked
  total: number;
  notes?: string;
  isLeave?: boolean;
  /** Covers an approved absence but contributes no paid/credited hours. */
  isUnpaidLeave?: boolean;
  isHoliday?: boolean;
  /** Approved work arrangement: scheduled work credit, not a biometric punch or leave. */
  isRemoteWork?: boolean;
}

// We will embed entries directly into the Timesheet record for simplicity in this prototype,
// rather than separate relational tables.
export interface TimesheetWithEntries extends Timesheet {
  entries: TimesheetEntry[];
}
