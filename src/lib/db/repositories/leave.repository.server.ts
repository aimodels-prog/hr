import "@tanstack/react-start/server-only";
import { requireEmployeeSupervisor } from "./supervisor-access.repository.server.ts";

import { randomUUID } from "node:crypto";
import { sickLeaveBackdatePermissions } from "../schema/leave.ts";
import { siteVisitLocalNow } from "../../data/site-visit.ts";
import { leaveNoticeAssessment, validateLeaveNoticeException } from "../../data/leave-notice.ts";
import { organisationLeaveYear } from "./leave-year.repository.server.ts";
import { stageOfficeWorkOverlapsAfterLeaveApprovalInDatabase } from "./leave-attendance-reconciliation.repository.server.ts";
import { leaveYearForDate } from "../../data/leave-year.ts";
import { carryExpiryDateForYear, carryPosition } from "../../data/leave-carry.ts";
import { leaveWorkingDates } from "../../data/leave-working-days.ts";
import { allocateSpecialUnpaidDates } from "../../data/special-leave.ts";
import { specialLeaveSupervisorRouting } from "../../data/special-leave-routing.ts";
import { verifyDelegatedApproval } from "../../data/delegated-approval.ts";
import { delegatedReviewer } from "./delegated-approval.repository.server.ts";
import { validateSickPayTiers } from "../../data/sick-leave-payroll.ts";
import { getLeaveEligibility, isOmaniNationality } from "../../data/leave-eligibility.ts";
import { isSupervisorOptionalPosition } from "../../data/executive-reporting.ts";
import { canReadLeaveAttachment } from "../../data/leave-attachment-access.ts";
import { and, asc, desc, eq, gte, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { EFFECTIVE_LEAVE_STATUSES } from "../../data/approved-leave.ts";
import { attendanceLeaveOnDate } from "../../data/attendance-leave.ts";

import type {
  EmployeeLeaveEntitlementOverride,
  LeavePolicy,
  LeaveRequest,
  LeaveTransaction,
} from "../../data/leave-types.ts";

import { getDatabaseClient } from "../client.ts";
import { readObjectFile } from "../object-storage.server.ts";
import {
  employeeLeaveEntitlementOverrides,
  employees,
  leaveBalances,
  leavePolicies,
  leaveRequests,
  leaveTransactions,
} from "../schema/index.ts";
import { fileMetadata } from "../schema/documents.ts";
import { departments, positions, publicHolidays } from "../schema/master-data.ts";
import { appSettings, organisations } from "../schema/organisation.ts";
import { auditEvents, notifications } from "../schema/system.ts";
import { roles, userRoles, users } from "../schema/employee.ts";
import { hrIndependentReviewAssignments } from "../schema/hr-independent-review.ts";
import type { AuditActorContext } from "./master-data.repository.server.ts";
import {
  actorIsIndependentHrReviewer,
  assignIndependentHrReviewer,
  assignedIndependentHrReviewer,
  independentReviewerForHrEmployee,
  reviewerForExistingOrNewHrRequest,
} from "./independent-hr-review.repository.server.ts";

type LeaveTx = Parameters<Parameters<ReturnType<typeof getDatabaseClient>["transaction"]>[0]>[0];
type AnnualPolicy = Pick<
  typeof leavePolicies.$inferSelect,
  "id" | "carryForwardLimit" | "baseEntitlementDays"
>;
type LeaveYearSettings = Pick<
  typeof appSettings.$inferSelect,
  "leaveYearStart" | "timezone" | "additionalSettings"
>;
const pendingBudgetStatuses = [
  "Pending Line Manager",
  "Pending HR",
  "Pending Super Admin",
] as const;
const amendmentBudgetStatuses = ["Amendment Pending Line Manager", "Amendment Pending HR"] as const;
const approvedBudgetStatuses = ["Approved", "Taken", "Cancellation Pending"] as const;

async function lockLeaveBudget(tx: LeaveTx, orgId: string, employeeId: string) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`leave-budget:${orgId}:${employeeId}`}, 0))`,
  );
}

async function budgetRows(
  tx: LeaveTx,
  orgId: string,
  employeeId: string,
  policyId: string,
  year: number,
  yearStart: string,
) {
  return tx
    .select({
      id: leaveRequests.id,
      status: leaveRequests.status,
      startDate: leaveRequests.startDate,
      workingDaysRequested: leaveRequests.workingDaysRequested,
      policySnapshot: leaveRequests.policySnapshot,
      pendingAmendment: leaveRequests.pendingAmendment,
    })
    .from(leaveRequests)
    .where(
      and(
        eq(leaveRequests.organisationId, orgId),
        eq(leaveRequests.employeeId, employeeId),
        eq(leaveRequests.policyId, policyId),
        isNull(leaveRequests.archivedAt),
        sql`${leaveRequests.startDate} >= ${`${year}-${yearStart}`} AND ${leaveRequests.startDate} < ${`${year + 1}-${yearStart}`}`,
        inArray(leaveRequests.status, [
          ...pendingBudgetStatuses,
          ...approvedBudgetStatuses,
          ...amendmentBudgetStatuses,
        ]),
      ),
    );
}

type BudgetRow = Awaited<ReturnType<typeof budgetRows>>[number];
const budgetSnapshot = (row: BudgetRow) => row.policySnapshot as LeaveRequest["policySnapshot"];
const sumBookedDays = (rows: BudgetRow[]) =>
  rows.reduce((sum, row) => sum + Number(row.workingDaysRequested), 0);

function advanceCarryReserved(rows: BudgetRow[], sourceYear: number) {
  return rows.reduce((total, row) => {
    const snapshot = budgetSnapshot(row);
    if (snapshot.advanceCarryoverFromYear !== sourceYear || snapshot.specialRequest) return total;
    const amendment = row.pendingAmendment as LeaveRequest["pendingAmendment"];
    return (
      total +
      (snapshot.advanceCarryoverDays ??
        Math.max(Number(row.workingDaysRequested), amendment?.proposedWorkingDays ?? 0))
    );
  }, 0);
}

function advanceEntitlementReserved(rows: BudgetRow[], year: number) {
  return rows.reduce((total, row) => {
    const snapshot = budgetSnapshot(row);
    return snapshot.advanceEntitlementYear === year
      ? total + Number(row.workingDaysRequested) - (snapshot.advanceCarryoverDays ?? 0)
      : total;
  }, 0);
}

async function yearlyEntitlement(
  tx: LeaveTx,
  orgId: string,
  employeeId: string,
  policy: AnnualPolicy,
  startsOn: string,
) {
  const [override] = await tx
    .select({ days: employeeLeaveEntitlementOverrides.days })
    .from(employeeLeaveEntitlementOverrides)
    .where(
      and(
        eq(employeeLeaveEntitlementOverrides.organisationId, orgId),
        eq(employeeLeaveEntitlementOverrides.employeeId, employeeId),
        eq(employeeLeaveEntitlementOverrides.policyId, policy.id),
        sql`${employeeLeaveEntitlementOverrides.effectiveFrom} <= ${startsOn}`,
        isNull(employeeLeaveEntitlementOverrides.archivedAt),
      ),
    )
    .orderBy(desc(employeeLeaveEntitlementOverrides.effectiveFrom))
    .limit(1);
  return Number(override?.days ?? policy.baseEntitlementDays);
}

function ordinaryPendingDays(rows: BudgetRow[]) {
  return rows.reduce((sum, row) => {
    if (budgetSnapshot(row).specialRequest) return sum;
    const amendment = row.pendingAmendment as LeaveRequest["pendingAmendment"];
    if (amendment && amendmentBudgetStatuses.some((status) => status === row.status))
      return sum + Math.max(0, amendment.proposedWorkingDays - Number(row.workingDaysRequested));
    return (
      sum +
      (pendingBudgetStatuses.some((status) => status === row.status)
        ? Number(row.workingDaysRequested)
        : 0)
    );
  }, 0);
}

function pendingDrawingCurrentDays(
  rows: BudgetRow[],
  older: { remaining: number; expiryDate: string | null },
) {
  const pendingBeforeOldExpiry = ordinaryPendingDays(
    rows.filter((row) => {
      const amendment = row.pendingAmendment as LeaveRequest["pendingAmendment"];
      return (
        !older.expiryDate || (amendment?.proposedStartDate ?? row.startDate) <= older.expiryDate
      );
    }),
  );
  return ordinaryPendingDays(rows) - Math.min(older.remaining, pendingBeforeOldExpiry);
}

function approvedAdvanceRows(rows: BudgetRow[], year: number) {
  return rows.filter(
    (row) =>
      (budgetSnapshot(row).advanceCarryoverFromYear === year - 1 ||
        budgetSnapshot(row).advanceEntitlementYear === year) &&
      [...approvedBudgetStatuses, ...amendmentBudgetStatuses].some(
        (status) => status === row.status,
      ),
  );
}

async function budgetBalance(
  tx: LeaveTx,
  orgId: string,
  employeeId: string,
  policyId: string,
  year: number,
) {
  const [balance] = await tx
    .select({ days: leaveBalances.balanceDays })
    .from(leaveBalances)
    .where(
      and(
        eq(leaveBalances.organisationId, orgId),
        eq(leaveBalances.employeeId, employeeId),
        eq(leaveBalances.policyId, policyId),
        eq(leaveBalances.leaveYear, year),
        isNull(leaveBalances.archivedAt),
      ),
    )
    .limit(1);
  return balance;
}

function readCarrySettings(
  settings: Pick<LeaveYearSettings, "leaveYearStart" | "additionalSettings">,
) {
  return {
    leaveYearStart: settings.leaveYearStart,
    annualCarryExpiryDates: (settings.additionalSettings["annualCarryExpiryDates"] ?? {}) as Record<
      string,
      string | null
    >,
    annualCarryExpiryMonthDay: (settings.additionalSettings["annualCarryExpiryMonthDay"] ??
      null) as string | null,
  };
}

async function advanceDaysReserved(
  tx: LeaveTx,
  orgId: string,
  employeeId: string,
  policyId: string,
  sourceYear: number,
  yearStart: string,
) {
  if (await budgetBalance(tx, orgId, employeeId, policyId, sourceYear + 1)) {
    // A posted carry grant is no longer spendable from its source year, even though
    // the original balance row remains available for historical reporting.
    const [posted] = await tx
      .select({ days: sql<string>`coalesce(sum(${leaveTransactions.days}), 0)` })
      .from(leaveTransactions)
      .where(
        and(
          eq(leaveTransactions.organisationId, orgId),
          eq(leaveTransactions.employeeId, employeeId),
          eq(leaveTransactions.policyId, policyId),
          eq(leaveTransactions.date, `${sourceYear + 1}-${yearStart}`),
          eq(leaveTransactions.transactionType, "Carry-Forward"),
          isNull(leaveTransactions.archivedAt),
        ),
      );
    return Math.max(0, Number(posted?.days ?? 0));
  }
  return advanceCarryReserved(
    await budgetRows(tx, orgId, employeeId, policyId, sourceYear + 1, yearStart),
    sourceYear,
  );
}

async function projectedAdvanceCarry(
  tx: LeaveTx,
  orgId: string,
  employeeId: string,
  policy: AnnualPolicy,
  sourceYear: number,
  endDate: string,
  settings: LeaveYearSettings,
  excludeRequestId?: string,
) {
  const options = readCarrySettings(settings);
  const expiry = carryExpiryDateForYear(options, sourceYear + 1);
  if (expiry && endDate > expiry) return 0;
  const [sourceBalance, oldCarry, sourceRows, nextRows] = await Promise.all([
    budgetBalance(tx, orgId, employeeId, policy.id, sourceYear),
    annualCarryState(tx, orgId, employeeId, policy.id, sourceYear, options),
    budgetRows(tx, orgId, employeeId, policy.id, sourceYear, settings.leaveYearStart),
    budgetRows(tx, orgId, employeeId, policy.id, sourceYear + 1, settings.leaveYearStart),
  ]);
  const otherBookings = nextRows.filter((row) => row.id !== excludeRequestId);
  const pendingFromThisYear = pendingDrawingCurrentDays(sourceRows, oldCarry);
  return Math.max(
    0,
    Math.min(
      Number(policy.carryForwardLimit),
      Number(sourceBalance?.days ?? 0) - oldCarry.remaining - pendingFromThisYear,
    ) - advanceCarryReserved(otherBookings, sourceYear),
  );
}

async function readLeaveBudgetSettings(tx: LeaveTx, orgId: string): Promise<LeaveYearSettings> {
  const [settings] = await tx
    .select({
      leaveYearStart: appSettings.leaveYearStart,
      timezone: appSettings.timezone,
      additionalSettings: appSettings.additionalSettings,
    })
    .from(appSettings)
    .where(eq(appSettings.organisationId, orgId))
    .limit(1);
  if (!settings) throw new Error("Organisation leave settings are unavailable.");
  return settings;
}

async function annualFunding(
  tx: LeaveTx,
  orgId: string,
  employeeId: string,
  policy: AnnualPolicy,
  startDate: string,
  endDate: string,
  settings: LeaveYearSettings,
  excludeRequestId?: string,
) {
  const leaveYear = leaveYearForDate(startDate, settings.leaveYearStart);
  const currentYear = leaveYearForDate(
    siteVisitLocalNow(settings.timezone).date,
    settings.leaveYearStart,
  );
  const balance = await budgetBalance(tx, orgId, employeeId, policy.id, leaveYear);
  if (
    !balance &&
    (leaveYear === currentYear + 1 ||
      (leaveYear === currentYear &&
        (excludeRequestId ||
          (await budgetBalance(tx, orgId, employeeId, policy.id, leaveYear - 1)))))
  ) {
    const [carry, entitlement, bookings] = await Promise.all([
      projectedAdvanceCarry(
        tx,
        orgId,
        employeeId,
        policy,
        leaveYear - 1,
        endDate,
        settings,
        excludeRequestId,
      ),
      yearlyEntitlement(tx, orgId, employeeId, policy, `${leaveYear}-${settings.leaveYearStart}`),
      budgetRows(tx, orgId, employeeId, policy.id, leaveYear, settings.leaveYearStart),
    ]);
    const annual = Math.max(
      0,
      entitlement -
        advanceEntitlementReserved(
          bookings.filter((row) => row.id !== excludeRequestId),
          leaveYear,
        ),
    );
    return { leaveYear, advance: { carry, annual }, available: carry + annual };
  }
  const [rows, expiredCarry, reserved] = await Promise.all([
    budgetRows(tx, orgId, employeeId, policy.id, leaveYear, settings.leaveYearStart),
    carryReserveForRequest(tx, orgId, employeeId, policy.id, leaveYear, startDate),
    advanceDaysReserved(tx, orgId, employeeId, policy.id, leaveYear, settings.leaveYearStart),
  ]);
  return {
    leaveYear,
    advance: undefined,
    available:
      Number(balance?.days ?? 0) -
      ordinaryPendingDays(rows.filter((row) => row.id !== excludeRequestId)) -
      expiredCarry -
      reserved,
  };
}

export async function quoteAnnualFundingForOwnRequest(
  orgId: string,
  policyId: string,
  startDate: string,
  endDate: string,
  actor: AuditActorContext,
) {
  const employeeId = actor.employeeId;
  if (!employeeId) throw new Error("An employee profile is required to view leave balances.");
  return getDatabaseClient().transaction(
    async (tx) => {
      const [policy] = await tx
        .select()
        .from(leavePolicies)
        .where(
          and(
            eq(leavePolicies.organisationId, orgId),
            eq(leavePolicies.id, policyId),
            eq(leavePolicies.type, "Annual"),
            eq(leavePolicies.scope, "Annual"),
            eq(leavePolicies.consumesBalance, true),
            eq(leavePolicies.isEnabled, true),
            isNull(leavePolicies.archivedAt),
          ),
        )
        .limit(1);
      if (!policy) throw new Error("Annual leave policy not found.");
      const settings = await readLeaveBudgetSettings(tx, orgId);
      return annualFunding(tx, orgId, employeeId, policy, startDate, endDate, settings);
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

function payrollSafeLeaveSnapshot(
  snapshot: LeaveRequest["policySnapshot"],
): LeaveRequest["policySnapshot"] {
  const safe = { ...snapshot };
  delete safe.noticeException;
  if (safe.specialRequest)
    safe.specialRequest = { ...safe.specialRequest, reason: "Special leave approved" };
  return safe;
}

async function annualCarryState(
  tx: Parameters<Parameters<ReturnType<typeof getDatabaseClient>["transaction"]>[0]>[0],
  organisationId: string,
  employeeId: string,
  policyId: string,
  leaveYear: number,
  settings: {
    leaveYearStart: string;
    annualCarryExpiryDates?: Record<string, string | null>;
    annualCarryExpiryMonthDay?: string | null;
  },
) {
  const yearStart = `${leaveYear}-${settings.leaveYearStart}`;
  const nextStart = `${leaveYear + 1}-${settings.leaveYearStart}`;
  const entries = await tx
    .select({
      transactionType: leaveTransactions.transactionType,
      days: leaveTransactions.days,
      createdAt: leaveTransactions.createdAt,
      referenceId: leaveTransactions.referenceId,
    })
    .from(leaveTransactions)
    .where(
      and(
        eq(leaveTransactions.organisationId, organisationId),
        eq(leaveTransactions.employeeId, employeeId),
        eq(leaveTransactions.policyId, policyId),
        sql`${leaveTransactions.date} >= ${yearStart}`,
        sql`${leaveTransactions.date} < ${nextStart}`,
        isNull(leaveTransactions.archivedAt),
      ),
    );
  const requests = await tx
    .select({ id: leaveRequests.id, startDate: leaveRequests.startDate })
    .from(leaveRequests)
    .where(
      and(
        eq(leaveRequests.organisationId, organisationId),
        eq(leaveRequests.employeeId, employeeId),
        eq(leaveRequests.policyId, policyId),
        isNull(leaveRequests.archivedAt),
      ),
    );
  const expiryDate = carryExpiryDateForYear(settings, leaveYear);
  return {
    expiryDate,
    ...carryPosition(
      entries,
      new Map(requests.map((request) => [request.id, request.startDate])),
      expiryDate,
    ),
  };
}

async function carryReserveForRequest(
  tx: Parameters<Parameters<ReturnType<typeof getDatabaseClient>["transaction"]>[0]>[0],
  organisationId: string,
  employeeId: string,
  policyId: string,
  leaveYear: number,
  leaveStartDate: string,
) {
  const [settings] = await tx
    .select({
      timezone: appSettings.timezone,
      leaveYearStart: appSettings.leaveYearStart,
      additionalSettings: appSettings.additionalSettings,
    })
    .from(appSettings)
    .where(eq(appSettings.organisationId, organisationId))
    .limit(1);
  if (!settings) throw new Error("Organisation leave settings are unavailable.");
  const state = await annualCarryState(tx, organisationId, employeeId, policyId, leaveYear, {
    leaveYearStart: settings.leaveYearStart,
    annualCarryExpiryDates: (settings.additionalSettings["annualCarryExpiryDates"] ?? {}) as Record<
      string,
      string | null
    >,
    annualCarryExpiryMonthDay: (settings.additionalSettings["annualCarryExpiryMonthDay"] ??
      null) as string | null,
  });
  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: settings.timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
  return state.expiryDate && (leaveStartDate > state.expiryDate || today > state.expiryDate)
    ? state.remaining
    : 0;
}

function recordFields(row: {
  id: string;
  createdAt: Date;
  createdBy: string;
  updatedAt: Date;
  updatedBy: string;
  archivedAt: Date | null;
  recordVersion: number;
}) {
  return {
    id: row.id,
    createdAt: row.createdAt.toISOString(),
    createdBy: row.createdBy,
    updatedAt: row.updatedAt.toISOString(),
    updatedBy: row.updatedBy,
    archivedAt: row.archivedAt?.toISOString(),
    recordVersion: row.recordVersion,
  };
}

function mapPolicy(row: typeof leavePolicies.$inferSelect): LeavePolicy {
  return {
    ...recordFields(row),
    code: row.code,
    name: row.name,
    type: row.type as LeavePolicy["type"],
    category: row.category as LeavePolicy["category"],
    ...(row.legalBasis ? { legalBasis: row.legalBasis } : {}),
    description: row.description,
    isPaid: row.isPaid,
    ...((row.payTiers as unknown[]).length
      ? { payTiers: row.payTiers as NonNullable<LeavePolicy["payTiers"]> }
      : {}),
    baseEntitlementDays: Number(row.baseEntitlementDays),
    scope: row.scope,
    accrualMode: row.accrualMode,
    carryForwardLimit: Number(row.carryForwardLimit),
    allowNegativeBalance: row.allowNegativeBalance,
    ...(row.maxNegativeBalance !== null
      ? { maxNegativeBalance: Number(row.maxNegativeBalance) }
      : {}),
    requiresAttachment: row.requiresAttachment,
    requiresHandoverContact: row.requiresHandoverContact,
    countsTowardGratuity: row.countsTowardGratuity,
    eligibility: getLeaveEligibility(row),
    approvalChain: row.approvalChain,
    ...(row.noticeRules
      ? { noticeRules: row.noticeRules as NonNullable<LeavePolicy["noticeRules"]> }
      : {}),
    isEnabled: row.isEnabled,
    isStatutory: row.isStatutory,
    consumesBalance: row.consumesBalance,
  };
}

export interface LeaveDatabaseSnapshot {
  policies: LeavePolicy[];
  requests: LeaveRequest[];
  transactions: LeaveTransaction[];
  balances: Array<{
    id: string;
    employeeId: string;
    policyId: string;
    leaveYear: number;
    balanceDays: number;
    recordVersion: number;
  }>;
  entitlementOverrides: EmployeeLeaveEntitlementOverride[];
}

/** This projection contains no balances, private reasons, documents, or approval history. */
export async function listApprovedAttendanceLeaveOnDate(
  organisationId: string,
  date: string,
  actor: AuditActorContext,
) {
  if (!["HR", "Super Admin"].includes(actor.activeRole ?? ""))
    throw new Error("Attendance administration access is required.");
  const rows = await getDatabaseClient()
    .select({
      id: leaveRequests.id,
      employeeId: leaveRequests.employeeId,
      startDate: leaveRequests.startDate,
      endDate: leaveRequests.endDate,
      isHalfDay: leaveRequests.isHalfDay,
      status: leaveRequests.status,
      policySnapshot: leaveRequests.policySnapshot,
    })
    .from(leaveRequests)
    .innerJoin(
      employees,
      and(eq(employees.id, leaveRequests.employeeId), eq(employees.organisationId, organisationId)),
    )
    .where(
      and(
        eq(leaveRequests.organisationId, organisationId),
        isNull(leaveRequests.archivedAt),
        isNull(employees.archivedAt),
        inArray(leaveRequests.status, EFFECTIVE_LEAVE_STATUSES),
        lte(leaveRequests.startDate, date),
        gte(leaveRequests.endDate, date),
      ),
    )
    .orderBy(desc(leaveRequests.createdAt), asc(leaveRequests.id));
  return attendanceLeaveOnDate(
    rows.map((row) => ({
      ...row,
      policySnapshot: row.policySnapshot as LeaveRequest["policySnapshot"],
    })),
    date,
  );
}

export async function listLeaveSnapshotForActor(
  organisationId: string,
  actor: AuditActorContext,
): Promise<LeaveDatabaseSnapshot> {
  const db = getDatabaseClient();
  const privileged = actor.activeRole === "HR" || actor.activeRole === "Super Admin";
  const payrollReader = actor.activeRole === "Accounts";
  let employeeIds: string[] = [];
  if (privileged || payrollReader) {
    employeeIds = (
      await db
        .select({ id: employees.id })
        .from(employees)
        .where(and(eq(employees.organisationId, organisationId), isNull(employees.archivedAt)))
    ).map((item) => item.id);
  } else if (actor.activeRole === "Line Manager" && actor.employeeId) {
    employeeIds = (
      await db
        .select({ id: employees.id })
        .from(employees)
        .where(
          and(
            eq(employees.organisationId, organisationId),
            or(eq(employees.id, actor.employeeId), eq(employees.lineManagerId, actor.employeeId)),
            isNull(employees.archivedAt),
          ),
        )
    ).map((item) => item.id);
  } else if (actor.employeeId) {
    employeeIds = [actor.employeeId];
  }
  const policyRows = await db
    .select()
    .from(leavePolicies)
    .where(and(eq(leavePolicies.organisationId, organisationId), isNull(leavePolicies.archivedAt)))
    .orderBy(asc(leavePolicies.name));
  const independentAssignments =
    privileged || actor.employeeId
      ? await db
          .select({
            requestId: hrIndependentReviewAssignments.requestId,
            reviewerEmployeeId: hrIndependentReviewAssignments.reviewerEmployeeId,
            requesterEmployeeId: hrIndependentReviewAssignments.requesterEmployeeId,
          })
          .from(hrIndependentReviewAssignments)
          .where(
            and(
              eq(hrIndependentReviewAssignments.organisationId, organisationId),
              eq(hrIndependentReviewAssignments.module, "Leave"),
              ...(!privileged && actor.employeeId
                ? [
                    or(
                      eq(hrIndependentReviewAssignments.reviewerEmployeeId, actor.employeeId),
                      eq(hrIndependentReviewAssignments.requesterEmployeeId, actor.employeeId),
                    )!,
                  ]
                : []),
              isNull(hrIndependentReviewAssignments.archivedAt),
            ),
          )
      : [];
  const independentlyAssignedIds = independentAssignments.map((item) => item.requestId);
  const balanceEmployeeIds = [
    ...new Set([...employeeIds, ...independentAssignments.map((item) => item.requesterEmployeeId)]),
  ];
  if (!employeeIds.length) {
    return {
      policies: policyRows.map(mapPolicy),
      requests: [],
      transactions: [],
      balances: [],
      entitlementOverrides: [],
    };
  }
  const [requestRows, transactionRows, balanceRows, overrideRows] = await Promise.all([
    db
      .select()
      .from(leaveRequests)
      .where(
        and(
          eq(leaveRequests.organisationId, organisationId),
          actor.activeRole === "Line Manager" && actor.employeeId
            ? or(
                inArray(leaveRequests.employeeId, employeeIds),
                ...(independentlyAssignedIds.length
                  ? [inArray(leaveRequests.id, independentlyAssignedIds)]
                  : []),
                sql`${leaveRequests.policySnapshot}->'specialRequest'->>'countryManagerEmployeeId' = ${actor.employeeId}`,
                sql`${leaveRequests.policySnapshot}->'noticeException'->>'countryManagerEmployeeId' = ${actor.employeeId}`,
              )
            : actor.activeRole === "Employee" && actor.employeeId
              ? or(
                  inArray(leaveRequests.employeeId, employeeIds),
                  ...(independentlyAssignedIds.length
                    ? [inArray(leaveRequests.id, independentlyAssignedIds)]
                    : []),
                  and(
                    eq(leaveRequests.status, "Pending HR"),
                    sql`${leaveRequests.chainApprovals} @> '[{"role":"Country Manager","status":"Pending"}]'::jsonb`,
                    or(
                      sql`${leaveRequests.policySnapshot}->'specialRequest'->>'countryManagerEmployeeId' = ${actor.employeeId}`,
                      sql`${leaveRequests.policySnapshot}->'noticeException'->>'countryManagerEmployeeId' = ${actor.employeeId}`,
                    ),
                  ),
                )
              : inArray(leaveRequests.employeeId, employeeIds),
          ...(payrollReader
            ? [inArray(leaveRequests.status, ["Approved", "Taken", "Cancellation Pending"])]
            : []),
          isNull(leaveRequests.archivedAt),
        ),
      )
      .orderBy(desc(leaveRequests.createdAt)),
    db
      .select()
      .from(leaveTransactions)
      .where(
        and(
          eq(leaveTransactions.organisationId, organisationId),
          inArray(leaveTransactions.employeeId, employeeIds),
          isNull(leaveTransactions.archivedAt),
        ),
      )
      .orderBy(desc(leaveTransactions.date), desc(leaveTransactions.createdAt)),
    db
      .select()
      .from(leaveBalances)
      .where(
        and(
          eq(leaveBalances.organisationId, organisationId),
          inArray(leaveBalances.employeeId, balanceEmployeeIds),
          isNull(leaveBalances.archivedAt),
        ),
      ),
    db
      .select()
      .from(employeeLeaveEntitlementOverrides)
      .where(
        and(
          eq(employeeLeaveEntitlementOverrides.organisationId, organisationId),
          inArray(employeeLeaveEntitlementOverrides.employeeId, balanceEmployeeIds),
          isNull(employeeLeaveEntitlementOverrides.archivedAt),
        ),
      ),
  ]);
  const requestEmployeeIds = [...new Set(requestRows.map((row) => row.employeeId))];
  const requestPeople = requestEmployeeIds.length
    ? await db
        .select({
          id: employees.id,
          name: employees.preferredName,
          lineManagerId: employees.lineManagerId,
        })
        .from(employees)
        .where(
          and(
            eq(employees.organisationId, organisationId),
            inArray(employees.id, requestEmployeeIds),
          ),
        )
    : [];
  const requestPeopleById = new Map(requestPeople.map((person) => [person.id, person]));
  const managerIds = [
    ...new Set(
      [
        ...requestPeople.map((person) => person.lineManagerId),
        ...independentAssignments.map((item) => item.reviewerEmployeeId),
        ...requestRows.flatMap((row) => {
          const snapshot = row.policySnapshot as LeaveRequest["policySnapshot"];
          return [
            snapshot.specialRequest?.countryManagerEmployeeId,
            snapshot.noticeException?.countryManagerEmployeeId,
          ];
        }),
      ].filter((id): id is string => !!id),
    ),
  ];
  const managerNames = new Map(
    managerIds.length
      ? (
          await db
            .select({
              id: employees.id,
              legalName: employees.legalName,
              preferredName: employees.preferredName,
            })
            .from(employees)
            .where(
              and(eq(employees.organisationId, organisationId), inArray(employees.id, managerIds)),
            )
        ).map((person) => [person.id, person.preferredName || person.legalName])
      : [],
  );
  const decisionUserIds = new Set<string>();
  const addDecisionUser = (id?: string) => {
    if (id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))
      decisionUserIds.add(id);
  };
  for (const row of requestRows) {
    for (const step of (row.chainApprovals ?? []) as LeaveRequest["chainApprovals"])
      addDecisionUser(step.approvedBy);
    const amendment = row.pendingAmendment as LeaveRequest["pendingAmendment"];
    for (const step of amendment?.chainApprovals ?? []) addDecisionUser(step.approvedBy);
    for (const history of (row.amendmentHistory ?? []) as NonNullable<
      LeaveRequest["amendmentHistory"]
    >)
      addDecisionUser(history.decidedBy);
  }
  const decisionPeople = decisionUserIds.size
    ? await db
        .select({
          id: users.id,
          displayName: users.displayName,
          legalName: employees.legalName,
          preferredName: employees.preferredName,
        })
        .from(users)
        .innerJoin(employees, eq(employees.id, users.employeeId))
        .where(
          and(eq(users.organisationId, organisationId), inArray(users.id, [...decisionUserIds])),
        )
    : [];
  const decisionNames = new Map(
    decisionPeople.map((person) => [
      person.id,
      person.legalName?.trim() || person.preferredName?.trim() || person.displayName.trim(),
    ]),
  );
  const nameApprovalSteps = (steps: LeaveRequest["chainApprovals"]) =>
    steps.map((step) => ({
      ...step,
      ...(step.approvedBy && decisionNames.get(step.approvedBy)
        ? { approverName: decisionNames.get(step.approvedBy)! }
        : {}),
    }));
  return {
    policies: policyRows.map(mapPolicy),
    requests: requestRows.map((row) => ({
      ...recordFields(row),
      employeeId: row.employeeId,
      ...(independentAssignments.find((item) => item.requestId === row.id)
        ? {
            independentReviewerEmployeeId: independentAssignments.find(
              (item) => item.requestId === row.id,
            )!.reviewerEmployeeId,
            ...(managerNames.get(
              independentAssignments.find((item) => item.requestId === row.id)!.reviewerEmployeeId,
            )
              ? {
                  independentReviewerName: managerNames.get(
                    independentAssignments.find((item) => item.requestId === row.id)!
                      .reviewerEmployeeId,
                  )!,
                }
              : {}),
          }
        : {}),
      ...(!payrollReader &&
      managerNames.get(
        (row.policySnapshot as LeaveRequest["policySnapshot"]).specialRequest
          ?.countryManagerEmployeeId ??
          (row.policySnapshot as LeaveRequest["policySnapshot"]).noticeException
            ?.countryManagerEmployeeId ??
          "",
      )
        ? {
            countryManagerName: managerNames.get(
              (row.policySnapshot as LeaveRequest["policySnapshot"]).specialRequest
                ?.countryManagerEmployeeId ??
                (row.policySnapshot as LeaveRequest["policySnapshot"]).noticeException
                  ?.countryManagerEmployeeId ??
                "",
            )!,
          }
        : {}),
      ...(requestPeopleById.get(row.employeeId)?.name
        ? { requesterName: requestPeopleById.get(row.employeeId)!.name }
        : {}),
      ...(!payrollReader &&
      requestPeopleById.get(row.employeeId)?.lineManagerId &&
      managerNames.get(requestPeopleById.get(row.employeeId)!.lineManagerId!)
        ? {
            lineManagerName: managerNames.get(
              requestPeopleById.get(row.employeeId)!.lineManagerId!,
            )!,
          }
        : {}),
      policyId: row.policyId,
      startDate: row.startDate,
      endDate: row.endDate,
      isHalfDay: row.isHalfDay,
      workingDaysRequested: Number(row.workingDaysRequested),
      reason: payrollReader ? "Payroll leave record" : row.reason,
      ...(!payrollReader && row.handoverContactId
        ? { handoverContactId: row.handoverContactId }
        : {}),
      ...(!payrollReader && row.attachmentFileId ? { attachmentFileId: row.attachmentFileId } : {}),
      status: row.status,
      ...(row.refusalReason ? { refusalReason: row.refusalReason } : {}),
      ...(row.cancellationReason ? { cancellationReason: row.cancellationReason } : {}),
      ...(row.pendingAmendment
        ? {
            pendingAmendment: {
              ...(row.pendingAmendment as NonNullable<LeaveRequest["pendingAmendment"]>),
              chainApprovals: payrollReader
                ? (row.pendingAmendment as NonNullable<LeaveRequest["pendingAmendment"]>)
                    .chainApprovals
                : nameApprovalSteps(
                    (row.pendingAmendment as NonNullable<LeaveRequest["pendingAmendment"]>)
                      .chainApprovals,
                  ),
            },
          }
        : {}),
      amendmentHistory: (
        (row.amendmentHistory ?? []) as NonNullable<LeaveRequest["amendmentHistory"]>
      ).map((history) => ({
        ...history,
        ...(!payrollReader && decisionNames.get(history.decidedBy)
          ? { deciderName: decisionNames.get(history.decidedBy)! }
          : {}),
      })),
      ...((row.sickPayTiers as unknown[]).length
        ? { sickPayTiers: row.sickPayTiers as NonNullable<LeaveRequest["sickPayTiers"]> }
        : {}),
      chainApprovals: payrollReader
        ? (row.chainApprovals as LeaveRequest["chainApprovals"])
        : nameApprovalSteps(row.chainApprovals as LeaveRequest["chainApprovals"]),
      policySnapshot: payrollReader
        ? payrollSafeLeaveSnapshot(row.policySnapshot as LeaveRequest["policySnapshot"])
        : (row.policySnapshot as LeaveRequest["policySnapshot"]),
    })),
    transactions: transactionRows.map((row) => ({
      ...recordFields(row),
      employeeId: row.employeeId,
      policyId: row.policyId,
      date: row.date,
      transactionType: row.transactionType,
      days: Number(row.days),
      reason: payrollReader ? "Leave balance activity" : row.reason,
      ...(row.referenceId ? { referenceId: row.referenceId } : {}),
      actorUserId: row.actorUserId,
    })),
    balances: balanceRows.map((row) => ({
      id: row.id,
      employeeId: row.employeeId,
      policyId: row.policyId,
      leaveYear: row.leaveYear,
      balanceDays: Number(row.balanceDays),
      recordVersion: row.recordVersion,
    })),
    entitlementOverrides: overrideRows.map((row) => ({
      ...recordFields(row),
      employeeId: row.employeeId,
      policyId: row.policyId,
      days: Number(row.days),
      reason: row.reason,
      effectiveFrom: row.effectiveFrom,
    })),
  };
}

export async function readLeaveAttachmentInDatabase(
  organisationId: string,
  requestId: string,
  actor: AuditActorContext,
) {
  const db = getDatabaseClient();
  const [row] = await db
    .select({
      fileId: leaveRequests.attachmentFileId,
      employeeId: leaveRequests.employeeId,
      lineManagerId: employees.lineManagerId,
      policySnapshot: leaveRequests.policySnapshot,
      status: leaveRequests.status,
    })
    .from(leaveRequests)
    .innerJoin(employees, eq(employees.id, leaveRequests.employeeId))
    .where(
      and(
        eq(leaveRequests.organisationId, organisationId),
        eq(leaveRequests.id, requestId),
        isNull(leaveRequests.archivedAt),
      ),
    )
    .limit(1);
  if (!row?.fileId) throw new Error("This leave request has no supporting attachment.");
  const [independentAssignment] = await db
    .select({
      reviewerEmployeeId: hrIndependentReviewAssignments.reviewerEmployeeId,
    })
    .from(hrIndependentReviewAssignments)
    .where(
      and(
        eq(hrIndependentReviewAssignments.organisationId, organisationId),
        eq(hrIndependentReviewAssignments.module, "Leave"),
        eq(hrIndependentReviewAssignments.requestId, requestId),
        isNull(hrIndependentReviewAssignments.archivedAt),
      ),
    )
    .limit(1);
  const [historicalDecision] = actor.userId
    ? await db
        .select({ id: auditEvents.id })
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.organisationId, organisationId),
            eq(auditEvents.entityType, "leave-request"),
            eq(auditEvents.entityId, requestId),
            eq(auditEvents.actorUserId, actor.userId),
            sql`${auditEvents.action} ~* '^(approve|decline|reject|return)$'`,
          ),
        )
        .limit(1)
    : [];
  const snapshot = row.policySnapshot as LeaveRequest["policySnapshot"];
  const allowed = canReadLeaveAttachment({
    requesterEmployeeId: row.employeeId,
    actorEmployeeId: actor.employeeId,
    actorRole: actor.activeRole,
    assignedReviewerEmployeeId: independentAssignment?.reviewerEmployeeId,
    currentLineManagerEmployeeId: row.lineManagerId,
    specialReviewerEmployeeId:
      snapshot.specialRequest?.countryManagerEmployeeId ??
      snapshot.noticeException?.countryManagerEmployeeId,
    pendingHrReview: row.status === "Pending HR",
    actorMadeDecision: Boolean(historicalDecision),
  });
  if (!allowed) throw new Error("You do not have permission to open this leave attachment.");
  return readObjectFile(
    organisationId,
    row.fileId,
    actor,
    `Viewed supporting evidence for leave request ${requestId}`,
  );
}

export async function grantSickLeaveBackdatePermission(
  organisationId: string,
  input: { employeeId: string; startDate: string; endDate: string; reason: string },
  actor: AuditActorContext,
) {
  const grantedBy = actor.userId;
  if (!grantedBy) throw new Error("Sign in before granting permission.");
  if (actor.activeRole !== "HR") throw new Error("Only HR can authorise backdated sick leave.");
  if (actor.employeeId === input.employeeId)
    throw new Error("Another HR colleague must authorise your own backdated sick leave.");
  if (input.reason.trim().length < 5) throw new Error("Record the reason for this permission.");
  const db = getDatabaseClient();
  return db.transaction(async (tx) => {
    const [employee] = await tx
      .select()
      .from(employees)
      .where(
        and(
          eq(employees.organisationId, organisationId),
          eq(employees.id, input.employeeId),
          isNull(employees.archivedAt),
        ),
      )
      .limit(1);
    if (!employee || ["Inactive", "Archived"].includes(employee.status))
      throw new Error("Select an active employee in this organisation.");
    const [settings] = await tx
      .select({ timezone: appSettings.timezone })
      .from(appSettings)
      .where(eq(appSettings.organisationId, organisationId))
      .limit(1);
    if (!settings) throw new Error("Configure the organisation timezone first.");
    const today = siteVisitLocalNow(settings.timezone).date;
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(input.startDate) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(input.endDate) ||
      input.startDate >= today ||
      input.endDate > today ||
      input.endDate < input.startDate ||
      input.startDate < employee.startDate
    )
      throw new Error(
        "Choose past sick-leave dates within the employee's service, ending no later than today.",
      );
    const id = randomUUID();
    const expiresAt = new Date(Date.now() + 14 * 86_400_000);
    await tx.insert(sickLeaveBackdatePermissions).values({
      id,
      organisationId,
      ...input,
      reason: input.reason.trim(),
      grantedBy,
      expiresAt,
    });
    await tx.insert(auditEvents).values({
      organisationId,
      actorUserId: actor.userId,
      actorEmployeeId: actor.employeeId,
      actorDisplayName: actor.displayName,
      activeRole: actor.activeRole,
      actorRoles: actor.roles ?? [],
      action: "authorise-backdated-sick-leave",
      module: "leave",
      entityType: "sick-leave-backdate-permission",
      entityId: id,
      afterSummary: {
        employeeId: input.employeeId,
        startDate: input.startDate,
        endDate: input.endDate,
        expiresAt: expiresAt.toISOString(),
      },
      reason: input.reason.trim(),
      riskLevel: "Medium",
    });
    const recipients = await tx
      .select({ id: users.id })
      .from(users)
      .where(
        and(
          eq(users.organisationId, organisationId),
          eq(users.employeeId, input.employeeId),
          eq(users.status, "Active"),
        ),
      );
    for (const recipient of recipients)
      await tx.insert(notifications).values({
        organisationId,
        recipientUserId: recipient.id,
        type: "leave_backdate_permission",
        title: "HR has authorised a historical leave submission",
        message: `You may submit sick leave for ${input.startDate} to ${input.endDate} within 14 days. Supporting evidence and normal approvals still apply.`,
        priority: "Normal",
        status: "Unread",
        deduplicationKey: `sick-backdate-${id}-${recipient.id}`,
        createdBy: grantedBy,
        updatedBy: grantedBy,
        link: {
          path: "/staff/leave",
          entityType: "sick-leave-backdate-permission",
          entityId: id,
        },
      });
    return { id, expiresAt: expiresAt.toISOString() };
  });
}

export async function createLeaveRequestInDatabase(
  organisationId: string,
  input: {
    employeeId: string;
    policyId: string;
    startDate: string;
    endDate: string;
    reason: string;
    noticeExceptionReason?: string;
    specialRequestReason?: string;
    isHalfDay?: boolean;
    handoverContactId?: string;
    attachmentFileId?: string;
  },
  actor: AuditActorContext,
): Promise<string> {
  if (!actor.employeeId || actor.employeeId !== input.employeeId)
    throw new Error("Employees can only submit leave for themselves.");
  const db = getDatabaseClient();
  const requestId = randomUUID();
  return db.transaction(async (tx) => {
    await lockLeaveBudget(tx, organisationId, input.employeeId);
    const [employee] = await tx
      .select({
        id: employees.id,
        lineManagerId: employees.lineManagerId,
        positionName: positions.name,
        positionIsActive: positions.isActive,
        locationId: employees.locationId,
        preferredName: employees.preferredName,
        legalName: employees.legalName,
        gender: employees.gender,
        nationality: employees.nationality,
        startDate: employees.startDate,
        status: employees.status,
        profileSetupStatus: employees.profileSetupStatus,
        employmentConfirmationStatus: employees.employmentConfirmationStatus,
      })
      .from(employees)
      .leftJoin(
        positions,
        and(eq(positions.id, employees.positionId), eq(positions.organisationId, organisationId)),
      )
      .where(
        and(
          eq(employees.organisationId, organisationId),
          eq(employees.id, input.employeeId),
          isNull(employees.archivedAt),
        ),
      )
      .limit(1);
    const [policy] = await tx
      .select()
      .from(leavePolicies)
      .where(
        and(
          eq(leavePolicies.organisationId, organisationId),
          eq(leavePolicies.id, input.policyId),
          eq(leavePolicies.isEnabled, true),
        ),
      )
      .limit(1);
    if (!employee || !policy || ["Inactive", "Archived"].includes(employee.status))
      throw new Error("The employee or leave policy is not available.");
    const independentReviewer = await independentReviewerForHrEmployee(
      organisationId,
      employee.id,
      tx,
    );
    if (employee.employmentConfirmationStatus !== "Confirmed")
      throw new Error("HR must confirm your employment details before you can request leave.");
    if (input.endDate < input.startDate)
      throw new Error("Leave end date cannot be before the start date.");
    if (
      policy.type !== "Annual" &&
      input.reason.trim().length < 3 &&
      !input.specialRequestReason?.trim()
    )
      throw new Error("Explain the reason for this leave request.");
    if (policy.requiresAttachment && !input.attachmentFileId)
      throw new Error(`Supporting evidence is required for ${policy.name}.`);
    if (policy.requiresHandoverContact && !input.handoverContactId)
      throw new Error(`Select a covering colleague for ${policy.name}.`);
    const executiveHrOnly =
      employee.lineManagerId === null &&
      employee.status === "Active" &&
      employee.positionIsActive === true &&
      isSupervisorOptionalPosition(employee.positionName ?? "");
    if (!executiveHrOnly && !independentReviewer) {
      if (!employee.lineManagerId || employee.lineManagerId === employee.id)
        throw new Error("Ask HR to assign a valid supervisor before requesting leave.");
      await requireEmployeeSupervisor(tx, organisationId, employee.id, true);
    }
    if (input.handoverContactId) {
      const [handover] = await tx
        .select({ id: employees.id })
        .from(employees)
        .where(
          and(
            eq(employees.organisationId, organisationId),
            eq(employees.id, input.handoverContactId),
            sql`${employees.status} NOT IN ('Inactive', 'Archived')`,
          ),
        )
        .limit(1);
      if (!handover || handover.id === input.employeeId)
        throw new Error("Select an active colleague other than yourself for handover.");
    }
    if (input.attachmentFileId) {
      const [file] = await tx
        .select({
          id: fileMetadata.id,
          ownerEntityType: fileMetadata.ownerEntityType,
          ownerEntityId: fileMetadata.ownerEntityId,
          storageStatus: fileMetadata.storageStatus,
        })
        .from(fileMetadata)
        .where(
          and(
            eq(fileMetadata.organisationId, organisationId),
            eq(fileMetadata.id, input.attachmentFileId),
          ),
        )
        .limit(1);
      if (
        !file ||
        file.storageStatus !== "Available" ||
        file.ownerEntityType !== "leave-request-evidence" ||
        file.ownerEntityId !== input.employeeId
      )
        throw new Error("The attachment does not belong to this employee.");
    }
    const [settings] = await tx
      .select({
        workingDays: appSettings.workingDays,
        leaveYearStart: appSettings.leaveYearStart,
        timezone: appSettings.timezone,
        additionalSettings: appSettings.additionalSettings,
      })
      .from(appSettings)
      .where(eq(appSettings.organisationId, organisationId))
      .limit(1);
    if (!settings?.workingDays.length)
      throw new Error("Organisation working days are not configured.");
    let backdatePermission: typeof sickLeaveBackdatePermissions.$inferSelect | undefined;
    if (policy.type === "Sick" && input.startDate < siteVisitLocalNow(settings.timezone).date) {
      [backdatePermission] = await tx
        .select()
        .from(sickLeaveBackdatePermissions)
        .where(
          and(
            eq(sickLeaveBackdatePermissions.organisationId, organisationId),
            eq(sickLeaveBackdatePermissions.employeeId, employee.id),
            eq(sickLeaveBackdatePermissions.startDate, input.startDate),
            eq(sickLeaveBackdatePermissions.endDate, input.endDate),
            isNull(sickLeaveBackdatePermissions.usedByRequestId),
            sql`${sickLeaveBackdatePermissions.expiresAt} > now()`,
          ),
        )
        .orderBy(asc(sickLeaveBackdatePermissions.createdAt))
        .limit(1)
        .for("update");
      if (!backdatePermission)
        throw new Error(
          "Ask HR to authorise backdated sick leave for these exact dates before submitting.",
        );
    }
    const holidays = await tx
      .select({ date: publicHolidays.holidayDate })
      .from(publicHolidays)
      .where(
        and(
          eq(publicHolidays.organisationId, organisationId),
          eq(publicHolidays.isActive, true),
          or(isNull(publicHolidays.locationId), eq(publicHolidays.locationId, employee.locationId)),
        ),
      );
    const workingDates = leaveWorkingDates(
      input.startDate,
      input.endDate,
      new Set(holidays.map((h) => h.date)),
      settings.workingDays,
      input.isHalfDay ?? false,
      settings.additionalSettings["leaveIncludesWeekends"] !== false,
    );
    const days = workingDates.length * (input.isHalfDay ? 0.5 : 1);
    if (days <= 0) throw new Error("The selected dates contain no working days.");
    const eligibility = getLeaveEligibility(policy);
    if (eligibility.genderRestriction && employee.gender !== eligibility.genderRestriction)
      throw new Error(`${policy.name} is not available for this employee.`);
    if (eligibility.omaniOnly && !isOmaniNationality(employee.nationality))
      throw new Error(`${policy.name} is available only to Omani employees.`);
    if (eligibility.minimumServiceMonths !== undefined) {
      const eligibleFrom = new Date(`${employee.startDate}T00:00:00Z`);
      eligibleFrom.setUTCMonth(eligibleFrom.getUTCMonth() + eligibility.minimumServiceMonths);
      const eligibleFromDate = eligibleFrom.toISOString().slice(0, 10);
      if (input.startDate < eligibleFromDate)
        throw new Error(
          `${policy.name} can be taken from ${eligibleFromDate}, after ${eligibility.minimumServiceMonths} completed months of service.`,
        );
    }
    const overlapping = await tx
      .select({
        id: leaveRequests.id,
        startDate: leaveRequests.startDate,
        endDate: leaveRequests.endDate,
        policySnapshot: leaveRequests.policySnapshot,
      })
      .from(leaveRequests)
      .where(
        and(
          eq(leaveRequests.organisationId, organisationId),
          eq(leaveRequests.employeeId, input.employeeId),
          sql`${leaveRequests.status} NOT IN ('Declined', 'Automatically Refused', 'Cancelled', 'Cancellation Approved')`,
          sql`${leaveRequests.startDate} <= ${input.endDate}`,
          sql`${leaveRequests.endDate} >= ${input.startDate}`,
          isNull(leaveRequests.archivedAt),
        ),
      );
    if (
      overlapping.some((request) => {
        const recorded = (request.policySnapshot as { workingDates?: unknown }).workingDates;
        return workingDates.some(
          (date) =>
            request.startDate <= date &&
            request.endDate >= date &&
            (!Array.isArray(recorded) || recorded.includes(date)),
        );
      })
    )
      throw new Error("These dates overlap another active leave request.");
    const specialRequested = Boolean(input.specialRequestReason?.trim());
    let advanceFunding: Pick<
      LeaveRequest["policySnapshot"],
      "advanceEntitlementYear" | "advanceCarryoverFromYear" | "advanceCarryoverDays"
    > = {};
    if (policy.consumesBalance && !specialRequested) {
      if (policy.scope === "Once Per Service") {
        const used = await tx
          .select({ id: leaveRequests.id })
          .from(leaveRequests)
          .where(
            and(
              eq(leaveRequests.employeeId, input.employeeId),
              eq(leaveRequests.policyId, input.policyId),
              sql`${leaveRequests.status} NOT IN ('Declined', 'Automatically Refused', 'Cancelled', 'Cancellation Approved')`,
            ),
          )
          .limit(1);
        if (used.length) throw new Error(`${policy.name} can be used only once during employment.`);
      }
      if (policy.scope === "Once Per Service" || policy.scope === "Per Event") {
        const [override] = await tx
          .select({ days: employeeLeaveEntitlementOverrides.days })
          .from(employeeLeaveEntitlementOverrides)
          .where(
            and(
              eq(employeeLeaveEntitlementOverrides.employeeId, input.employeeId),
              eq(employeeLeaveEntitlementOverrides.policyId, input.policyId),
              sql`${employeeLeaveEntitlementOverrides.effectiveFrom} <= ${input.startDate}`,
              isNull(employeeLeaveEntitlementOverrides.archivedAt),
            ),
          )
          .orderBy(desc(employeeLeaveEntitlementOverrides.effectiveFrom))
          .limit(1);
        const limit = Number(override?.days ?? policy.baseEntitlementDays);
        if (days > limit)
          throw new Error(`${policy.name} is limited to ${limit} day(s) per request.`);
      } else if (policy.type === "Annual" && policy.scope === "Annual") {
        if (
          leaveYearForDate(input.startDate, settings.leaveYearStart) !==
          leaveYearForDate(input.endDate, settings.leaveYearStart)
        )
          throw new Error("Submit separate leave requests for each entitlement year.");
        const funding = await annualFunding(
          tx,
          organisationId,
          input.employeeId,
          policy,
          input.startDate,
          input.endDate,
          settings,
        );
        const minimum =
          funding.advance || !policy.allowNegativeBalance
            ? 0
            : -Number(policy.maxNegativeBalance ?? 0);
        if (funding.available - days < minimum)
          throw new Error(
            funding.advance
              ? `Only ${funding.available} day(s) are available to book for ${funding.leaveYear}.`
              : "There is not enough leave balance for this request.",
          );
        if (funding.advance) {
          const carry = Math.min(days, funding.advance.carry);
          advanceFunding = {
            advanceEntitlementYear: funding.leaveYear,
            ...(carry > 0
              ? { advanceCarryoverFromYear: funding.leaveYear - 1, advanceCarryoverDays: carry }
              : {}),
          };
        }
      } else {
        const leaveYear = await organisationLeaveYear(organisationId, input.startDate, tx);
        if (leaveYear !== (await organisationLeaveYear(organisationId, input.endDate, tx)))
          throw new Error("Submit separate leave requests for each entitlement year.");
        const [balance] = await tx
          .select({ days: leaveBalances.balanceDays })
          .from(leaveBalances)
          .where(
            and(
              eq(leaveBalances.employeeId, input.employeeId),
              eq(leaveBalances.policyId, input.policyId),
              eq(leaveBalances.leaveYear, leaveYear),
            ),
          )
          .limit(1);
        const pendingRows = await tx
          .select({
            days: leaveRequests.workingDaysRequested,
            snapshot: leaveRequests.policySnapshot,
          })
          .from(leaveRequests)
          .where(
            and(
              eq(leaveRequests.employeeId, input.employeeId),
              eq(leaveRequests.policyId, input.policyId),
              sql`${leaveRequests.status} IN ('Pending Line Manager', 'Pending HR', 'Pending Super Admin', 'Amendment Pending Line Manager', 'Amendment Pending HR')`,
            ),
          );
        const carryReserve =
          policy.type === "Annual"
            ? await carryReserveForRequest(
                tx,
                organisationId,
                input.employeeId,
                input.policyId,
                leaveYear,
                input.startDate,
              )
            : 0;
        const projected =
          Number(balance?.days ?? 0) -
          carryReserve -
          pendingRows.reduce(
            (sum, row) =>
              sum +
              ((row.snapshot as LeaveRequest["policySnapshot"]).specialRequest
                ? 0
                : Number(row.days)),
            0,
          ) -
          days;
        const minimum = policy.allowNegativeBalance ? -Number(policy.maxNegativeBalance ?? 0) : 0;
        if (projected < minimum)
          throw new Error("There is not enough leave balance for this request.");
      }
    }
    const notice = backdatePermission
      ? null
      : leaveNoticeAssessment(
          policy.noticeRules as LeavePolicy["noticeRules"],
          days,
          input.startDate,
          siteVisitLocalNow(settings.timezone).date,
        );
    if (executiveHrOnly && !independentReviewer && (notice || specialRequested))
      throw new Error(
        "Special or short-notice executive leave needs an independent approval arrangement. Ask HR for help.",
      );
    if (notice && !input.noticeExceptionReason?.trim() && !input.specialRequestReason?.trim())
      throw new Error(
        `This leave normally requires ${notice.requiredDays} days' notice. Choose the special request option and explain why shorter notice is needed.`,
      );
    const countryManagers =
      (notice || specialRequested) && !independentReviewer
        ? await tx
            .select({
              employeeId: employees.id,
              userId: users.id,
              workEmail: employees.workEmail,
              portalEmail: users.workspaceEmail,
            })
            .from(employees)
            .innerJoin(positions, eq(positions.id, employees.positionId))
            .innerJoin(
              users,
              and(
                eq(users.employeeId, employees.id),
                eq(users.organisationId, organisationId),
                eq(users.status, "Active"),
                isNull(users.archivedAt),
              ),
            )
            .where(
              and(
                eq(employees.organisationId, organisationId),
                inArray(employees.status, ["Active", "Probation", "Notice"]),
                isNull(employees.archivedAt),
                sql`lower(btrim(${positions.name})) IN ('country manager', 'country manager oman')`,
              ),
            )
        : [];
    const designatedEmail = (
      process.env["VIA_HR_SPECIAL_LEAVE_APPROVER_EMAIL"] || "r.centonze@via-int.com"
    )
      .trim()
      .toLowerCase();
    const matchingCountryManagers = countryManagers.filter(
      (item) =>
        item.workEmail.toLowerCase() === designatedEmail ||
        item.portalEmail.toLowerCase() === designatedEmail,
    );
    if (
      (notice || specialRequested) &&
      !independentReviewer &&
      matchingCountryManagers.length !== 1
    )
      throw new Error(
        "Ask HR to confirm Riccardo's active Country Manager account for special leave approvals.",
      );
    const countryManager = matchingCountryManagers[0];
    if (
      (notice || specialRequested) &&
      !independentReviewer &&
      countryManager?.employeeId === employee.id
    )
      throw new Error("Ask HR to arrange an independent approver for your special leave request.");
    const hrRecipients =
      !independentReviewer && (notice || specialRequested || executiveHrOnly)
        ? await tx
            .selectDistinct({ id: users.id, employeeId: users.employeeId })
            .from(users)
            .innerJoin(userRoles, eq(userRoles.userId, users.id))
            .innerJoin(roles, eq(roles.id, userRoles.roleId))
            .where(
              and(
                eq(users.organisationId, organisationId),
                eq(users.status, "Active"),
                isNull(users.archivedAt),
                eq(roles.code, "HR"),
                sql`${users.employeeId} <> ${employee.id}`,
              ),
            )
        : [];
    if (
      !independentReviewer &&
      (notice || specialRequested || executiveHrOnly) &&
      !hrRecipients.length
    )
      throw new Error(
        executiveHrOnly
          ? "Ask HR to activate an independent HR approver before requesting leave."
          : "Ask HR to activate an HR approver before sending a special leave request.",
      );
    const noticeException =
      notice && !specialRequested
        ? {
            ...notice,
            reason: validateLeaveNoticeException(input.noticeExceptionReason),
            countryManagerEmployeeId: (independentReviewer ?? countryManager)!.employeeId,
          }
        : undefined;
    const specialRouting = specialLeaveSupervisorRouting({
      supervisorId: employee.lineManagerId,
      countryManagerId: countryManager?.employeeId,
      hrReviewerIds: hrRecipients.map((item) => item.employeeId),
    });
    const specialRequest = specialRequested
      ? {
          reason: validateLeaveNoticeException(input.specialRequestReason),
          countryManagerEmployeeId: (independentReviewer ?? countryManager)!.employeeId,
          ...(!independentReviewer && specialRouting.excludedHrReviewerEmployeeId
            ? { excludedHrReviewerEmployeeId: specialRouting.excludedHrReviewerEmployeeId }
            : {}),
        }
      : undefined;
    // HR still makes the final payroll/balance decision, but a supervisor who belongs
    // to that same HR pool (or is the Country Manager) must not have a second turn.
    const skipSpecialSupervisor = Boolean(
      specialRequest && !independentReviewer && specialRouting.skipSupervisor,
    );
    const status =
      independentReviewer || noticeException || executiveHrOnly || skipSpecialSupervisor
        ? "Pending HR"
        : "Pending Line Manager";
    await tx.insert(leaveRequests).values({
      id: requestId,
      organisationId,
      employeeId: input.employeeId,
      policyId: input.policyId,
      startDate: input.startDate,
      endDate: input.endDate,
      isHalfDay: input.isHalfDay ?? false,
      workingDaysRequested: String(days),
      reason: input.reason.trim() || input.specialRequestReason?.trim() || "Annual leave requested",
      handoverContactId: input.handoverContactId,
      attachmentFileId: input.attachmentFileId,
      status,
      chainApprovals: independentReviewer
        ? [{ role: "HR", status: "Pending" }]
        : specialRequest
          ? [
              ...(skipSpecialSupervisor ? [] : [{ role: "Line Manager", status: "Pending" }]),
              { role: "Country Manager", status: "Pending" },
              { role: "HR", status: "Pending" },
            ]
          : noticeException
            ? [
                { role: "Country Manager", status: "Pending" },
                { role: "HR", status: "Pending" },
                { role: "Line Manager", status: "Pending" },
              ]
            : executiveHrOnly
              ? [{ role: "HR", status: "Pending" }]
              : [
                  { role: "Line Manager", status: "Pending" },
                  { role: "HR", status: "Pending" },
                ],
      policySnapshot: {
        workingDates,
        ...advanceFunding,
        payTiers: validateSickPayTiers(policy.payTiers),
        ...(noticeException ? { noticeException } : {}),
        ...(specialRequest ? { specialRequest } : {}),
        ...(backdatePermission
          ? {
              backdatePermissionId: backdatePermission.id,
              backdateAuthorisedBy: backdatePermission.grantedBy,
            }
          : {}),
        name: policy.name,
        type: policy.type,
        isPaid: policy.isPaid,
        baseEntitlementDays: Number(policy.baseEntitlementDays),
        accrualMode: policy.accrualMode,
      },
      createdBy: actor.userId,
      updatedBy: actor.userId,
    } as typeof leaveRequests.$inferInsert);
    if (independentReviewer)
      await assignIndependentHrReviewer(
        organisationId,
        "Leave",
        requestId,
        employee.id,
        independentReviewer.employeeId,
        actor.userId,
        tx,
      );
    if (backdatePermission)
      await tx
        .update(sickLeaveBackdatePermissions)
        .set({ usedByRequestId: requestId })
        .where(eq(sickLeaveBackdatePermissions.id, backdatePermission.id));
    await tx.insert(auditEvents).values({
      organisationId,
      actorUserId: actor.userId,
      actorEmployeeId: actor.employeeId,
      actorDisplayName: actor.displayName,
      activeRole: actor.activeRole ?? null,
      actorRoles: actor.roles ?? [],
      action: "submit",
      module: "leave",
      entityType: "leave-request",
      entityId: requestId,
      afterSummary: {
        status,
        days,
        ...advanceFunding,
        ...(noticeException ? { noticeException } : {}),
        ...(specialRequest ? { specialRequest } : {}),
        ...(backdatePermission ? { backdatePermissionId: backdatePermission.id } : {}),
      },
      reason: specialRequest
        ? "Submitted a special leave request"
        : noticeException
          ? "Submitted a short-notice special leave request"
          : "Submitted a leave request",
      riskLevel: "Medium",
    } as typeof auditEvents.$inferInsert);
    if (independentReviewer) {
      await tx
        .insert(notifications)
        .values({
          organisationId,
          recipientUserId: independentReviewer.userId,
          type: "leave_approval",
          title: "Leave awaiting your independent review",
          message: `${employee.preferredName || employee.legalName} requested ${days} day(s) of ${policy.name}: ${input.startDate} to ${input.endDate}.`,
          priority: "High",
          status: "Unread",
          deduplicationKey: `leave-independent-${requestId}-${independentReviewer.userId}`,
          link: {
            entityType: "leave-request",
            entityId: requestId,
            path: "/staff/leave-approvals",
          },
          createdBy: actor.userId,
          updatedBy: actor.userId,
        } as typeof notifications.$inferInsert)
        .onConflictDoNothing();
      return requestId;
    }
    if (skipSpecialSupervisor && countryManager) {
      await tx
        .insert(notifications)
        .values({
          organisationId,
          recipientUserId: countryManager.userId,
          type: "leave_approval",
          title: "Special leave awaiting your review",
          message: `${employee.preferredName || employee.legalName} requested ${days} day(s) of ${policy.name}: ${input.startDate} to ${input.endDate}.`,
          priority: "High",
          status: "Unread",
          deduplicationKey: `leave-special-country-${requestId}-${countryManager.userId}`,
          link: {
            entityType: "leave-request",
            entityId: requestId,
            path: "/staff/leave-approvals",
          },
          createdBy: actor.userId,
          updatedBy: actor.userId,
        } as typeof notifications.$inferInsert)
        .onConflictDoNothing();
      return requestId;
    }
    if (noticeException) {
      const recipients = new Set([countryManager!.userId, ...hrRecipients.map((item) => item.id)]);
      for (const recipientUserId of recipients) {
        await tx
          .insert(notifications)
          .values({
            organisationId,
            recipientUserId,
            type: "leave_approval",
            title: "Short-notice leave exception awaiting your approval",
            message: `${employee.preferredName || employee.legalName} requested ${days} day(s) of ${policy.name}: ${input.startDate} to ${input.endDate}. Reason: ${noticeException.reason}. Country Manager and HR review before the line manager.`,
            priority: "High",
            status: "Unread",
            deduplicationKey: `leave-special-${requestId}-${recipientUserId}`,
            link: {
              entityType: "leave-request",
              entityId: requestId,
              path: "/staff/leave-approvals",
            },
            createdBy: actor.userId,
            updatedBy: actor.userId,
          } as typeof notifications.$inferInsert)
          .onConflictDoNothing();
      }
      return requestId;
    }
    if (executiveHrOnly) {
      for (const recipient of hrRecipients) {
        await tx
          .insert(notifications)
          .values({
            organisationId,
            recipientUserId: recipient.id,
            type: "leave_approval",
            title: "Executive leave awaiting HR review",
            message: `${employee.preferredName || employee.legalName} requested ${days} day(s) of ${policy.name}: ${input.startDate} to ${input.endDate}. HR is the sole approver because this position has no supervisor.`,
            priority: "High",
            status: "Unread",
            deduplicationKey: `leave-executive-${requestId}-${recipient.id}`,
            link: {
              entityType: "leave-request",
              entityId: requestId,
              path: "/staff/leave-approvals",
            },
            createdBy: actor.userId,
            updatedBy: actor.userId,
          } as typeof notifications.$inferInsert)
          .onConflictDoNothing();
      }
      return requestId;
    }
    const recipientEmployeeId = employee.lineManagerId;
    if (!recipientEmployeeId)
      throw new Error("Ask HR to assign a valid supervisor before requesting leave.");
    const [recipient] = await tx
      .select({ id: users.id })
      .from(users)
      .where(
        and(
          eq(users.organisationId, organisationId),
          eq(users.employeeId, recipientEmployeeId),
          eq(users.status, "Active"),
        ),
      )
      .limit(1);
    if (recipient) {
      await tx
        .insert(notifications)
        .values({
          organisationId,
          recipientUserId: recipient.id,
          type: "leave_approval",
          title: "Leave request awaiting your review",
          message: `A ${days}-day ${policy.name} request is awaiting your supervisor decision.`,
          priority: "High",
          status: "Unread",
          deduplicationKey: `leave-submission-${requestId}-${recipient.id}`,
          link: {
            entityType: "leave-request",
            entityId: requestId,
            path: "/staff/leave-approvals",
          },
          createdBy: actor.userId,
          updatedBy: actor.userId,
        } as typeof notifications.$inferInsert)
        .onConflictDoNothing();
    }
    if (status === "Pending Line Manager") {
      const hrRecipients = await tx
        .selectDistinct({ id: users.id })
        .from(users)
        .innerJoin(
          userRoles,
          and(eq(userRoles.userId, users.id), eq(userRoles.organisationId, organisationId)),
        )
        .innerJoin(roles, eq(roles.id, userRoles.roleId))
        .where(
          and(
            eq(users.organisationId, organisationId),
            eq(users.status, "Active"),
            eq(roles.code, "HR"),
          ),
        );
      for (const hrRecipient of hrRecipients) {
        // An HR user who is also the assigned manager already has the actionable request.
        if (hrRecipient.id === recipient?.id) continue;
        await tx
          .insert(notifications)
          .values({
            organisationId,
            recipientUserId: hrRecipient.id,
            type: "leave_submitted",
            title: "New leave request — awaiting line manager",
            message: `${employee.preferredName || employee.legalName} requested ${days} day(s) of ${policy.name}: ${input.startDate} to ${input.endDate}. Awaiting line manager approval; no HR action is required yet.`,
            priority: "Normal",
            status: "Unread",
            deduplicationKey: `leave-submitted-hr-info-${requestId}-${hrRecipient.id}`,
            link: { entityType: "leave-request", entityId: requestId, path: "/staff/leave-admin" },
            createdBy: actor.userId,
            updatedBy: actor.userId,
          } as typeof notifications.$inferInsert)
          .onConflictDoNothing();
      }
    }
    return requestId;
  });
}

export async function approveLeaveRequestInDatabase(
  organisationId: string,
  requestId: string,
  actor: AuditActorContext,
  decision: "approve" | "decline",
  reason?: string,
  specialAllocation?: {
    allocations: Array<{ policyId: string; leaveYear: number; days: number }>;
    remainingPay: "Paid" | "Unpaid";
  },
  onBehalf?: { recordVersion: number },
  basicVersion?: number,
  reviewVersion?: number,
): Promise<void> {
  if (!actor.userId) throw new Error("A verified user is required for leave decisions.");
  const actorUserId = actor.userId;
  const db = getDatabaseClient();
  await db.transaction(async (tx) => {
    const [request] = await tx
      .select()
      .from(leaveRequests)
      .where(and(eq(leaveRequests.organisationId, organisationId), eq(leaveRequests.id, requestId)))
      .for("update")
      .limit(1);
    if (!request || request.archivedAt) throw new Error("Leave request not found.");
    if (reviewVersion !== undefined && request.recordVersion !== reviewVersion)
      throw new Error("This leave request changed. Refresh it before recording the decision.");
    await lockLeaveBudget(tx, organisationId, request.employeeId);
    const [employee] = await tx
      .select({
        lineManagerId: employees.lineManagerId,
        locationId: employees.locationId,
        preferredName: employees.preferredName,
        nationality: employees.nationality,
        gender: employees.gender,
        startDate: employees.startDate,
      })
      .from(employees)
      .where(
        and(eq(employees.organisationId, organisationId), eq(employees.id, request.employeeId)),
      )
      .limit(1);
    const [policy] = await tx
      .select()
      .from(leavePolicies)
      .where(
        and(
          eq(leavePolicies.organisationId, organisationId),
          eq(leavePolicies.id, request.policyId),
        ),
      )
      .limit(1);
    if (!employee || !policy) throw new Error("The employee or leave policy is unavailable.");
    const role = actor.activeRole;
    const delegated = verifyDelegatedApproval({
      role,
      override: onBehalf,
      comment: reason,
      recordVersion: request.recordVersion,
      pending: [
        "Pending Line Manager",
        "Pending HR",
        "Cancellation Pending",
        "Amendment Pending Line Manager",
        "Amendment Pending HR",
      ].includes(request.status),
      self: actor.employeeId === request.employeeId || request.createdBy === actorUserId,
    });
    if (role === "Super Admin" && !delegated)
      throw new Error("Use the on-behalf decision and enter a comment.");
    const amendment =
      request.status === "Amendment Pending Line Manager" ||
      request.status === "Amendment Pending HR";
    const cancellation = request.status === "Cancellation Pending";
    const snapshot = request.policySnapshot as LeaveRequest["policySnapshot"];
    const noticeException = snapshot.noticeException;
    const specialRequest = snapshot.specialRequest;
    if (
      basicVersion !== undefined &&
      (request.recordVersion !== basicVersion ||
        specialRequest ||
        noticeException ||
        request.pendingAmendment ||
        request.attachmentFileId ||
        policy.type !== "Annual" ||
        policy.archivedAt ||
        policy.requiresAttachment ||
        !["Pending Line Manager", "Pending HR"].includes(request.status))
    )
      throw new Error("This request needs a fresh review in Leave Approvals.");
    const specialCountryStage =
      request.status === "Pending HR" &&
      Boolean(specialRequest) &&
      (request.chainApprovals as LeaveRequest["chainApprovals"]).some(
        (step) => step.role === "Country Manager" && step.status === "Pending",
      );
    const specialHrStage =
      request.status === "Pending HR" &&
      Boolean(specialRequest) &&
      !specialCountryStage &&
      (request.chainApprovals as LeaveRequest["chainApprovals"]).some(
        (step) => step.role === "HR" && step.status === "Pending",
      );
    const specialStage =
      request.status === "Pending HR" &&
      Boolean(noticeException) &&
      (request.chainApprovals as LeaveRequest["chainApprovals"]).some(
        (step) =>
          (step.role === "Country Manager" || step.role === "HR") && step.status === "Pending",
      );
    const managerStage =
      request.status === "Pending Line Manager" ||
      request.status === "Amendment Pending Line Manager";
    const hrStage =
      request.status === "Pending HR" || request.status === "Amendment Pending HR" || cancellation;
    const assignedReviewer = await assignedIndependentHrReviewer(
      organisationId,
      "Leave",
      request.id,
      request.employeeId,
      tx,
    );
    const independentReview = actorIsIndependentHrReviewer(
      actor,
      request.employeeId,
      assignedReviewer,
    );
    // An HR employee may also be the assigned line manager while using the HR view.
    // Identity, not the currently selected UI role, determines this stage.
    const isManager = Boolean(actor.employeeId) && actor.employeeId === employee?.lineManagerId;
    const specialRole = specialStage
      ? delegated
        ? ((request.chainApprovals as LeaveRequest["chainApprovals"]).find(
            (step) => step.status === "Pending" && ["Country Manager", "HR"].includes(step.role),
          )?.role ?? null)
        : actor.employeeId === noticeException?.countryManagerEmployeeId
          ? "Country Manager"
          : role === "HR"
            ? "HR"
            : null
      : null;
    const pendingSpecialStep = specialRole
      ? (request.chainApprovals as LeaveRequest["chainApprovals"]).find(
          (step) => step.role === specialRole && step.status === "Pending",
        )
      : undefined;
    if (
      !delegated &&
      ((specialCountryStage && actor.employeeId !== specialRequest?.countryManagerEmployeeId) ||
        (specialHrStage &&
          (assignedReviewer
            ? !independentReview
            : role !== "HR" ||
              Boolean(
                specialRequest?.excludedHrReviewerEmployeeId &&
                actor.employeeId === specialRequest.excludedHrReviewerEmployeeId,
              ))) ||
        (Boolean(specialRequest) &&
          request.status === "Pending HR" &&
          !specialCountryStage &&
          !specialHrStage) ||
        (specialStage && !pendingSpecialStep) ||
        (!specialStage && managerStage && !isManager) ||
        (!specialStage &&
          !specialCountryStage &&
          !specialHrStage &&
          hrStage &&
          (assignedReviewer ? !independentReview : role !== "HR")) ||
        (!specialStage && !managerStage && !hrStage))
    )
      throw new Error("You are not the assigned approver for this leave request.");
    if (delegated && !managerStage && !hrStage)
      throw new Error("This leave request is not waiting for an approval decision.");
    if (actor.employeeId === request.employeeId || request.createdBy === actorUserId)
      throw new Error("You cannot make a decision on your own leave request.");
    if (
      decision === "approve" &&
      !cancellation &&
      getLeaveEligibility(policy).omaniOnly &&
      !isOmaniNationality(employee.nationality)
    )
      throw new Error(
        `${policy.name} is available only to Omani employees. Ask HR to confirm the employee's nationality.`,
      );
    const pendingAmendment = request.pendingAmendment
      ? structuredClone(request.pendingAmendment as NonNullable<LeaveRequest["pendingAmendment"]>)
      : undefined;
    const sourceApprovals: LeaveRequest["chainApprovals"] = amendment
      ? (pendingAmendment?.chainApprovals ?? [])
      : (request.chainApprovals as LeaveRequest["chainApprovals"]);
    const chainApprovals = [...sourceApprovals];
    const currentStep = chainApprovals.find((step) =>
      specialCountryStage
        ? step.role === "Country Manager" && step.status === "Pending"
        : specialHrStage
          ? step.role === "HR" && step.status === "Pending"
          : specialStage
            ? step.role === specialRole && step.status === "Pending"
            : managerStage
              ? step.role === "Line Manager" && step.status === "Pending"
              : step.role === "HR" && step.status === "Pending",
    );
    if (basicVersion !== undefined && !currentStep)
      throw new Error("This request needs a fresh review in Leave Approvals.");
    let delegation: { role: string; employeeId?: string; name?: string } | undefined;
    if (delegated) {
      if (!currentStep && !cancellation) throw new Error("No current approval stage was found.");
      const stageRole = currentStep?.role ?? "HR";
      const represented =
        stageRole === "Line Manager"
          ? employee.lineManagerId
          : stageRole === "Country Manager"
            ? (specialRequest ?? noticeException)?.countryManagerEmployeeId
            : assignedReviewer?.employeeId;
      delegation = await delegatedReviewer(
        tx,
        organisationId,
        stageRole,
        represented,
        stageRole !== "HR",
      );
    }
    const [decisionMaker] = await tx
      .select({
        legalName: employees.legalName,
        preferredName: employees.preferredName,
        displayName: users.displayName,
      })
      .from(users)
      .innerJoin(employees, eq(employees.id, users.employeeId))
      .where(and(eq(users.organisationId, organisationId), eq(users.id, actorUserId)))
      .limit(1);
    const decisionMakerName =
      decisionMaker?.legalName?.trim() ||
      decisionMaker?.preferredName?.trim() ||
      decisionMaker?.displayName?.trim() ||
      "Approver";
    const decisionMakerLabel = `${decisionMakerName} (${managerStage && isManager && role === "HR" && !specialRequest && !noticeException ? "HR, assigned supervisor" : (currentStep?.role ?? role)})`;
    // A cancellation is a new decision about an already-approved request. Preserve the
    // original approval chain instead of rewriting the HR approval as a cancellation decision.
    if (currentStep && !cancellation) {
      currentStep.status = decision === "approve" ? "Approved" : "Declined";
      currentStep.approvedBy = actorUserId;
      currentStep.date = new Date().toISOString();
      if (delegation) currentStep.onBehalfOf = delegation;
    }
    // When HR is the named supervisor, one HR decision completes an ordinary request.
    // Never silently skip the Country Manager or other special-approval stages.
    const pendingAfterManager = chainApprovals.filter((step) => step.status === "Pending");
    const hrStandIn = role === "HR" && isManager && managerStage;
    const managerDecisionIsFinal =
      decision === "approve" &&
      managerStage &&
      Boolean(currentStep) &&
      !noticeException &&
      !specialRequest &&
      (pendingAfterManager.length === 0 ||
        (hrStandIn &&
          pendingAfterManager.every((step) => ["HR", "Super Admin"].includes(step.role))));
    if (managerDecisionIsFinal && hrStandIn)
      for (let index = chainApprovals.length - 1; index >= 0; index -= 1)
        if (
          chainApprovals[index]?.status === "Pending" &&
          ["HR", "Super Admin"].includes(chainApprovals[index]!.role)
        )
          chainApprovals.splice(index, 1);
    let nextStatus: (typeof leaveRequests.$inferSelect)["status"];
    let requestUpdateExtras: Partial<typeof leaveRequests.$inferInsert> = {};
    if (decision === "decline") {
      if (!reason?.trim()) throw new Error("A reason is required when declining leave.");
      if (cancellation) {
        nextStatus = "Approved";
        requestUpdateExtras = {
          cancellationReason: `Cancellation request declined: ${reason.trim()}`,
        };
      } else if (amendment && pendingAmendment) {
        nextStatus = "Approved";
        requestUpdateExtras = {
          pendingAmendment: null,
          amendmentHistory: [
            ...((request.amendmentHistory ?? []) as NonNullable<LeaveRequest["amendmentHistory"]>),
            {
              previousStartDate: request.startDate,
              previousEndDate: request.endDate,
              previousWorkingDays: Number(request.workingDaysRequested),
              newStartDate: pendingAmendment.proposedStartDate,
              newEndDate: pendingAmendment.proposedEndDate,
              newWorkingDays: pendingAmendment.proposedWorkingDays,
              reason: pendingAmendment.reason,
              decidedAt: new Date().toISOString(),
              decidedBy: actorUserId,
              outcome: "Declined",
              decisionReason: reason.trim(),
            },
          ],
        };
      } else {
        nextStatus = "Declined";
      }
    } else if (specialCountryStage) {
      nextStatus = "Pending HR";
    } else if (specialStage) {
      nextStatus = chainApprovals.some(
        (step) => step.role !== "Line Manager" && step.status === "Pending",
      )
        ? "Pending HR"
        : "Pending Line Manager";
    } else if (managerStage && (!noticeException || amendment) && !managerDecisionIsFinal) {
      nextStatus = amendment ? "Amendment Pending HR" : "Pending HR";
      if (amendment && pendingAmendment) {
        pendingAmendment.chainApprovals = chainApprovals;
        requestUpdateExtras = { pendingAmendment };
      }
    } else {
      nextStatus = cancellation ? "Cancellation Approved" : "Approved";
      if (specialRequest && !cancellation && !amendment) {
        if (
          (!specialHrStage && !independentReview && !(delegated && assignedReviewer)) ||
          !specialAllocation
        )
          throw new Error(
            "HR must choose the balance deductions and pay treatment before final approval.",
          );
        const requestedDays = Number(request.workingDaysRequested);
        const allocations = specialAllocation.allocations;
        if (
          allocations.some(
            (item) =>
              !Number.isInteger(item.leaveYear) ||
              !Number.isFinite(item.days) ||
              item.days <= 0 ||
              (item.days * 2) % 1 !== 0,
          )
        )
          throw new Error("Choose positive balance deductions in half-day increments.");
        const keys = allocations.map((item) => `${item.policyId}:${item.leaveYear}`);
        if (new Set(keys).size !== keys.length)
          throw new Error("Choose each leave balance only once.");
        const allocatedDays = allocations.reduce((sum, item) => sum + item.days, 0);
        if (!Number.isFinite(allocatedDays) || allocatedDays > requestedDays)
          throw new Error("Balance deductions cannot exceed the requested leave days.");
        let unpaidAllocatedDays = 0;
        for (const allocation of allocations) {
          const [sourcePolicy] = await tx
            .select()
            .from(leavePolicies)
            .where(
              and(
                eq(leavePolicies.organisationId, organisationId),
                eq(leavePolicies.id, allocation.policyId),
              ),
            )
            .limit(1);
          if (
            !sourcePolicy ||
            !sourcePolicy.isEnabled ||
            sourcePolicy.archivedAt ||
            !sourcePolicy.consumesBalance ||
            !["Annual", "Ledger"].includes(sourcePolicy.scope)
          )
            throw new Error("Choose an active annual or ledger leave balance for each deduction.");
          if (Array.isArray(sourcePolicy.payTiers) && sourcePolicy.payTiers.length)
            throw new Error(
              "A leave type with tiered pay cannot fund a special request. Choose another balance or mark remaining days paid or unpaid.",
            );
          if (!sourcePolicy.isPaid) unpaidAllocatedDays += allocation.days;
          const sourceEligibility = getLeaveEligibility(sourcePolicy);
          if (sourceEligibility.omaniOnly && !isOmaniNationality(employee.nationality))
            throw new Error(`${sourcePolicy.name} is available only to Omani employees.`);
          if (
            sourceEligibility.genderRestriction &&
            employee.gender !== sourceEligibility.genderRestriction
          )
            throw new Error(`${sourcePolicy.name} is not available for this employee.`);
          if (sourceEligibility.minimumServiceMonths !== undefined) {
            const eligibleFrom = new Date(`${employee.startDate}T00:00:00Z`);
            eligibleFrom.setUTCMonth(
              eligibleFrom.getUTCMonth() + sourceEligibility.minimumServiceMonths,
            );
            if (request.startDate < eligibleFrom.toISOString().slice(0, 10))
              throw new Error(`${sourcePolicy.name} is not yet available for this employee.`);
          }
          const carryReserve =
            sourcePolicy.type === "Annual"
              ? await carryReserveForRequest(
                  tx,
                  organisationId,
                  request.employeeId,
                  allocation.policyId,
                  allocation.leaveYear,
                  request.startDate,
                )
              : 0;
          const advanceReserve =
            sourcePolicy.type === "Annual" && sourcePolicy.scope === "Annual"
              ? await advanceDaysReserved(
                  tx,
                  organisationId,
                  request.employeeId,
                  sourcePolicy.id,
                  allocation.leaveYear,
                  (await readLeaveBudgetSettings(tx, organisationId)).leaveYearStart,
                )
              : 0;
          const updated = await tx
            .update(leaveBalances)
            .set({
              balanceDays: sql`${leaveBalances.balanceDays} - ${allocation.days}`,
              updatedAt: new Date(),
              updatedBy: actor.userId,
              recordVersion: sql`${leaveBalances.recordVersion} + 1`,
            })
            .where(
              and(
                eq(leaveBalances.organisationId, organisationId),
                eq(leaveBalances.employeeId, request.employeeId),
                eq(leaveBalances.policyId, allocation.policyId),
                eq(leaveBalances.leaveYear, allocation.leaveYear),
                isNull(leaveBalances.archivedAt),
                sql`${leaveBalances.balanceDays} - ${allocation.days} - ${carryReserve + advanceReserve} >= 0`,
              ),
            )
            .returning({ id: leaveBalances.id });
          if (!updated.length)
            throw new Error(
              `The selected ${sourcePolicy.name} ${allocation.leaveYear} balance is insufficient or expired.`,
            );
          const [yearSettings] = await tx
            .select({ leaveYearStart: appSettings.leaveYearStart })
            .from(appSettings)
            .where(eq(appSettings.organisationId, organisationId))
            .limit(1);
          await tx.insert(leaveTransactions).values({
            id: randomUUID(),
            organisationId,
            employeeId: request.employeeId,
            policyId: allocation.policyId,
            date: `${allocation.leaveYear}-${yearSettings?.leaveYearStart ?? "01-01"}`,
            transactionType: "Approved Leave",
            days: String(-allocation.days),
            reason: `Special leave: ${request.startDate} to ${request.endDate}; HR allocated ${allocation.days} day(s) from ${sourcePolicy.name} ${allocation.leaveYear}`,
            referenceId: request.id,
            actorUserId: actor.userId,
            createdBy: actor.userId,
            updatedBy: actor.userId,
          } as typeof leaveTransactions.$inferInsert);
        }
        const unpaidByDate = allocateSpecialUnpaidDates(
          snapshot.workingDates ?? [],
          request.isHalfDay,
          requestedDays,
          allocatedDays,
          specialAllocation.remainingPay,
          unpaidAllocatedDays,
        );
        requestUpdateExtras = {
          policySnapshot: {
            ...snapshot,
            specialRequest: {
              ...specialRequest,
              allocations,
              remainingPay: specialAllocation.remainingPay,
              unpaidByDate,
            },
          },
        };
      }
      if (specialRequest && cancellation) {
        const [yearSettings] = await tx
          .select({ leaveYearStart: appSettings.leaveYearStart })
          .from(appSettings)
          .where(eq(appSettings.organisationId, organisationId))
          .limit(1);
        for (const allocation of specialRequest.allocations ?? []) {
          const updated = await tx
            .update(leaveBalances)
            .set({
              balanceDays: sql`${leaveBalances.balanceDays} + ${allocation.days}`,
              updatedAt: new Date(),
              updatedBy: actor.userId,
              recordVersion: sql`${leaveBalances.recordVersion} + 1`,
            })
            .where(
              and(
                eq(leaveBalances.organisationId, organisationId),
                eq(leaveBalances.employeeId, request.employeeId),
                eq(leaveBalances.policyId, allocation.policyId),
                eq(leaveBalances.leaveYear, allocation.leaveYear),
              ),
            )
            .returning({ id: leaveBalances.id });
          if (!updated.length)
            throw new Error(
              "The original leave balance could not be restored. Ask HR to review this cancellation.",
            );
          await tx.insert(leaveTransactions).values({
            id: randomUUID(),
            organisationId,
            employeeId: request.employeeId,
            policyId: allocation.policyId,
            date: `${allocation.leaveYear}-${yearSettings?.leaveYearStart ?? "01-01"}`,
            transactionType: "Cancellation Restoration",
            days: String(allocation.days),
            reason: `Special leave cancellation: ${request.startDate} to ${request.endDate}`,
            referenceId: request.id,
            actorUserId: actor.userId,
            createdBy: actor.userId,
            updatedBy: actor.userId,
          } as typeof leaveTransactions.$inferInsert);
        }
      }
      if (
        !specialRequest &&
        !cancellation &&
        policy.consumesBalance &&
        ["Annual", "Ledger"].includes(policy.scope)
      ) {
        const entitlementYear = await organisationLeaveYear(organisationId, request.startDate, tx);
        const approvedStart = pendingAmendment?.proposedStartDate ?? request.startDate;
        const approvedEnd = pendingAmendment?.proposedEndDate ?? request.endDate;
        if (
          entitlementYear !== (await organisationLeaveYear(organisationId, approvedStart, tx)) ||
          entitlementYear !== (await organisationLeaveYear(organisationId, approvedEnd, tx))
        )
          throw new Error("Split this request into separate entitlement years before approval.");
      }
      const balanceChange = cancellation
        ? Number(request.workingDaysRequested)
        : amendment && pendingAmendment
          ? Number(request.workingDaysRequested) - pendingAmendment.proposedWorkingDays
          : -Number(request.workingDaysRequested);
      let deferAdvanceLedger = false;
      if (
        !specialRequest &&
        policy.consumesBalance &&
        (policy.scope === "Annual" || policy.scope === "Ledger")
      ) {
        const leaveYear = await organisationLeaveYear(organisationId, request.startDate, tx);
        const isAnnual = policy.type === "Annual" && policy.scope === "Annual";
        const annualSettings = isAnnual
          ? await readLeaveBudgetSettings(tx, organisationId)
          : undefined;
        const sourceYear = snapshot.advanceCarryoverFromYear;
        if (
          annualSettings &&
          (sourceYear === leaveYear - 1 || snapshot.advanceEntitlementYear === leaveYear) &&
          !(await budgetBalance(
            tx,
            organisationId,
            request.employeeId,
            request.policyId,
            leaveYear,
          ))
        ) {
          if (!cancellation) {
            const funding = await annualFunding(
              tx,
              organisationId,
              request.employeeId,
              policy,
              pendingAmendment?.proposedStartDate ?? request.startDate,
              pendingAmendment?.proposedEndDate ?? request.endDate,
              annualSettings,
              request.id,
            );
            const booked =
              pendingAmendment?.proposedWorkingDays ?? Number(request.workingDaysRequested);
            const carry = snapshot.advanceCarryoverDays ?? (sourceYear ? booked : 0);
            if (
              !funding.advance ||
              carry > funding.advance.carry ||
              booked - carry > funding.advance.annual
            )
              throw new Error(
                `The reserved annual leave funding for ${leaveYear} is no longer available. Review the allowance or carry-forward before approving.`,
              );
          }
          // Approval is final; only its balance posting waits for rollover.
          deferAdvanceLedger = true;
        } else if (balanceChange !== 0) {
          const advanceReserve =
            annualSettings && balanceChange < 0
              ? await advanceDaysReserved(
                  tx,
                  organisationId,
                  request.employeeId,
                  policy.id,
                  leaveYear,
                  annualSettings.leaveYearStart,
                )
              : 0;
          const minimum =
            policy.allowNegativeBalance && !advanceReserve
              ? -Number(policy.maxNegativeBalance ?? 0)
              : 0;
          const carryReserve =
            policy.type === "Annual" && balanceChange < 0
              ? await carryReserveForRequest(
                  tx,
                  organisationId,
                  request.employeeId,
                  request.policyId,
                  leaveYear,
                  pendingAmendment?.proposedStartDate ?? request.startDate,
                )
              : 0;
          const updated = await tx
            .update(leaveBalances)
            .set({
              balanceDays: sql`${leaveBalances.balanceDays} + ${balanceChange}`,
              updatedAt: new Date(),
              updatedBy: actor.userId,
              recordVersion: sql`${leaveBalances.recordVersion} + 1`,
            })
            .where(
              and(
                eq(leaveBalances.organisationId, organisationId),
                eq(leaveBalances.employeeId, request.employeeId),
                eq(leaveBalances.policyId, request.policyId),
                eq(leaveBalances.leaveYear, leaveYear),
                isNull(leaveBalances.archivedAt),
                sql`${leaveBalances.balanceDays} + ${balanceChange} - ${carryReserve + advanceReserve} >= ${minimum}`,
              ),
            )
            .returning({ id: leaveBalances.id });
          if (!updated.length) throw new Error("There is not enough leave balance available.");
        }
      }
      if (!specialRequest && !deferAdvanceLedger && policy.consumesBalance && balanceChange !== 0) {
        await tx.insert(leaveTransactions).values({
          id: randomUUID(),
          organisationId,
          employeeId: request.employeeId,
          policyId: request.policyId,
          date: request.startDate,
          transactionType: cancellation
            ? "Cancellation Restoration"
            : amendment
              ? "Leave Amendment"
              : "Approved Leave",
          days: String(balanceChange),
          reason: cancellation
            ? `Cancellation approved: ${request.cancellationReason ?? "Employee request"}`
            : amendment
              ? `Leave dates changed: ${pendingAmendment?.reason ?? "Employee request"}`
              : `${policy.name} approved by ${decisionMakerLabel}`,
          referenceId: request.id,
          actorUserId: actor.userId,
          createdBy: actor.userId,
          updatedBy: actor.userId,
        } as typeof leaveTransactions.$inferInsert);
      }
      if (amendment && pendingAmendment) {
        requestUpdateExtras = {
          startDate: pendingAmendment.proposedStartDate,
          endDate: pendingAmendment.proposedEndDate,
          workingDaysRequested: String(pendingAmendment.proposedWorkingDays),
          policySnapshot: {
            ...(request.policySnapshot as LeaveRequest["policySnapshot"]),
            // An older pending amendment has no snapshot; do not retain the old dates.
            workingDates: pendingAmendment.proposedWorkingDates,
          },
          pendingAmendment: null,
          amendmentHistory: [
            ...((request.amendmentHistory ?? []) as NonNullable<LeaveRequest["amendmentHistory"]>),
            {
              previousStartDate: request.startDate,
              previousEndDate: request.endDate,
              previousWorkingDays: Number(request.workingDaysRequested),
              newStartDate: pendingAmendment.proposedStartDate,
              newEndDate: pendingAmendment.proposedEndDate,
              newWorkingDays: pendingAmendment.proposedWorkingDays,
              reason: pendingAmendment.reason,
              decidedAt: new Date().toISOString(),
              decidedBy: actorUserId,
              outcome: "Approved",
            },
          ],
        };
      }
    }
    await tx
      .update(leaveRequests)
      .set({
        status: nextStatus,
        ...(amendment ? {} : { chainApprovals }),
        ...requestUpdateExtras,
        refusalReason:
          decision === "decline" && !cancellation && !amendment
            ? reason!.trim()
            : request.refusalReason,
        updatedAt: new Date(),
        updatedBy: actor.userId,
        recordVersion: sql`${leaveRequests.recordVersion} + 1`,
      })
      .where(and(eq(leaveRequests.id, requestId), eq(leaveRequests.status, request.status)));

    if (nextStatus === "Approved" && decision === "approve") {
      // Retrospective leave approvals must not conceal an office day recorded earlier.
      // Stage for HR review rather than silently changing a just-approved balance.
      await stageOfficeWorkOverlapsAfterLeaveApprovalInDatabase(tx, { organisationId, requestId });
    }

    const employeeUsers = await tx
      .select({ id: users.id, employeeId: users.employeeId })
      .from(users)
      .where(
        and(
          eq(users.organisationId, organisationId),
          eq(users.status, "Active"),
          nextStatus === "Approved" && decision === "approve"
            ? or(
                eq(users.employeeId, request.employeeId),
                eq(users.employeeId, request.handoverContactId ?? request.employeeId),
              )
            : eq(users.employeeId, request.employeeId),
        ),
      );
    let recipients = employeeUsers.map((item) => ({
      id: item.id,
      path: "/staff/me/leave-balances",
    }));
    if (specialStage && nextStatus === "Pending HR") {
      recipients = [];
    } else if (specialStage && nextStatus === "Pending Line Manager") {
      recipients = (
        await tx
          .select({ id: users.id })
          .from(users)
          .where(
            and(
              eq(users.organisationId, organisationId),
              eq(users.employeeId, employee.lineManagerId!),
              eq(users.status, "Active"),
            ),
          )
      ).map((item) => ({ id: item.id, path: "/staff/leave-approvals" }));
    } else if (specialRequest && managerStage && nextStatus === "Pending HR") {
      recipients = (
        await tx
          .select({ id: users.id })
          .from(users)
          .where(
            and(
              eq(users.organisationId, organisationId),
              eq(users.employeeId, specialRequest.countryManagerEmployeeId),
              eq(users.status, "Active"),
            ),
          )
      ).map((item) => ({ id: item.id, path: "/staff/leave-approvals" }));
    } else if (nextStatus === "Pending HR" || nextStatus === "Amendment Pending HR") {
      recipients = (
        await tx
          .select({ id: users.id })
          .from(users)
          .innerJoin(userRoles, eq(userRoles.userId, users.id))
          .innerJoin(roles, eq(roles.id, userRoles.roleId))
          .where(
            and(
              eq(users.organisationId, organisationId),
              eq(users.status, "Active"),
              eq(roles.code, "HR"),
              specialRequest?.excludedHrReviewerEmployeeId
                ? sql`${users.employeeId} IS DISTINCT FROM ${specialRequest.excludedHrReviewerEmployeeId}::uuid`
                : undefined,
            ),
          )
      ).map((item) => ({ id: item.id, path: "/staff/leave-approvals" }));
    }
    if (nextStatus === "Approved" && decision === "approve") {
      const officeUsers = await tx
        .select({ id: users.id })
        .from(users)
        .innerJoin(employees, eq(employees.id, users.employeeId))
        .where(
          and(
            eq(users.organisationId, organisationId),
            eq(users.status, "Active"),
            eq(employees.locationId, employee.locationId),
            sql`${employees.id} <> ${request.employeeId}`,
          ),
        );
      recipients.push(...officeUsers.map((item) => ({ id: item.id, path: "/staff" })));
    }
    for (const recipient of new Map(recipients.map((item) => [item.id, item])).values()) {
      await tx
        .insert(notifications)
        .values({
          organisationId,
          recipientUserId: recipient.id,
          type:
            decision === "decline"
              ? "leave_declined"
              : nextStatus === "Approved"
                ? "leave_approved"
                : nextStatus === "Cancellation Approved"
                  ? "leave_cancelled"
                  : "leave_approval",
          title:
            decision === "decline"
              ? cancellation
                ? "Leave cancellation declined"
                : amendment
                  ? "Leave date change declined"
                  : "Leave request declined"
              : nextStatus === "Approved"
                ? amendment
                  ? "Leave dates updated"
                  : "Approved leave"
                : nextStatus === "Cancellation Approved"
                  ? "Leave cancellation approved"
                  : specialRequest && nextStatus === "Pending HR"
                    ? specialCountryStage
                      ? "Special leave awaiting HR allocation and approval"
                      : "Special leave awaiting Country Manager approval"
                    : specialStage && nextStatus === "Pending Line Manager"
                      ? "Short-notice leave exception awaiting line manager"
                      : noticeException && !amendment
                        ? "Short-notice leave exception awaiting HR confirmation"
                        : "Leave request awaiting HR confirmation",
          message:
            decision === "decline"
              ? `${cancellation ? "Your leave cancellation" : amendment ? "Your leave date change" : `Your ${policy.name} leave request`} for ${request.startDate} to ${request.endDate} was declined by ${decisionMakerLabel}. Reason: ${reason!.trim()}`
              : nextStatus === "Approved"
                ? recipient.id ===
                  employeeUsers.find((user) => user.employeeId === request.employeeId)?.id
                  ? `Your ${policy.name} leave from ${request.startDate} to ${request.endDate} was approved by ${decisionMakerLabel}.`
                  : `${employee.preferredName} will be away from ${request.startDate} to ${request.endDate}.`
                : nextStatus === "Cancellation Approved"
                  ? `The approved leave from ${request.startDate} to ${request.endDate} has been cancelled.`
                  : specialRequest && nextStatus === "Pending HR"
                    ? `${employee.preferredName}'s special leave from ${request.startDate} to ${request.endDate} needs your review. ${specialRequest.reason}`
                    : specialStage && nextStatus === "Pending Line Manager"
                      ? `${employee.preferredName}'s short-notice leave was approved by the Country Manager and HR. The line manager now makes the final decision. Reason: ${noticeException!.reason}.`
                      : `${employee.preferredName}'s leave request was approved by ${decisionMakerLabel} and now needs HR confirmation.${noticeException && !amendment ? ` Short-notice reason: ${noticeException.reason}.` : ""}`,
          priority:
            nextStatus === "Pending HR" ||
            nextStatus === "Amendment Pending HR" ||
            nextStatus === "Pending Line Manager"
              ? "High"
              : "Normal",
          status: "Unread",
          deduplicationKey: `leave-decision-${request.id}-${recipient.id}-v${request.recordVersion + 1}`,
          link: { entityType: "leave-request", entityId: request.id, path: recipient.path },
          createdBy: actor.userId,
          updatedBy: actor.userId,
        } as typeof notifications.$inferInsert)
        .onConflictDoNothing();
    }
    if (specialRequest && (nextStatus === "Approved" || nextStatus === "Cancellation Approved")) {
      const financeUsers = await tx
        .selectDistinct({ id: users.id })
        .from(users)
        .innerJoin(userRoles, eq(userRoles.userId, users.id))
        .innerJoin(roles, eq(roles.id, userRoles.roleId))
        .where(
          and(
            eq(users.organisationId, organisationId),
            eq(users.status, "Active"),
            eq(roles.code, "Accounts"),
          ),
        );
      for (const financeUser of financeUsers) {
        await tx
          .insert(notifications)
          .values({
            organisationId,
            recipientUserId: financeUser.id,
            type: "leave_approved",
            title:
              nextStatus === "Approved"
                ? "Special leave approved - finance review"
                : "Special leave cancelled - finance review",
            message:
              nextStatus === "Approved"
                ? `${employee.preferredName}'s special leave from ${request.startDate} to ${request.endDate} was approved. Check the HR-approved paid and unpaid days in payroll.`
                : `${employee.preferredName}'s special leave from ${request.startDate} to ${request.endDate} was cancelled. Recheck payroll before processing.`,
            priority: "Normal",
            status: "Unread",
            deduplicationKey: `leave-special-finance-${nextStatus}-${request.id}-${financeUser.id}`,
            link: { entityType: "leave-request", entityId: request.id, path: "/staff/payroll" },
            createdBy: actor.userId,
            updatedBy: actor.userId,
          } as typeof notifications.$inferInsert)
          .onConflictDoNothing();
      }
    }
    await tx.insert(auditEvents).values({
      organisationId,
      actorUserId: actor.userId,
      actorEmployeeId: actor.employeeId,
      actorDisplayName: actor.displayName,
      activeRole: actor.activeRole ?? null,
      actorRoles: actor.roles ?? [],
      action: decision,
      module: "leave",
      entityType: "leave-request",
      entityId: requestId,
      beforeSummary: { status: request.status },
      afterSummary: {
        decision,
        status: nextStatus,
        ...(delegation ? { onBehalfOf: delegation } : {}),
        ...(specialRequest && nextStatus === "Approved" && specialAllocation
          ? { specialAllocation }
          : {}),
      },
      reason: reason?.trim() ?? "Leave approval decision",
      riskLevel: "High",
    } as typeof auditEvents.$inferInsert);
  });
}

export async function updateLeavePolicyInDatabase(
  organisationId: string,
  policyId: string,
  updates: Pick<
    LeavePolicy,
    | "recordVersion"
    | "description"
    | "isPaid"
    | "payTiers"
    | "baseEntitlementDays"
    | "accrualMode"
    | "carryForwardLimit"
    | "allowNegativeBalance"
    | "maxNegativeBalance"
    | "requiresAttachment"
    | "requiresHandoverContact"
    | "countsTowardGratuity"
    | "eligibility"
    | "approvalChain"
    | "noticeRules"
    | "isEnabled"
    | "consumesBalance"
  >,
  actor: AuditActorContext,
): Promise<void> {
  if (actor.activeRole !== "HR" && actor.activeRole !== "Super Admin")
    throw new Error("Only HR or a Super Admin can change leave policies.");
  if (!actor.userId) throw new Error("A verified user is required.");
  if (updates.description.trim().length < 10) throw new Error("Add a clear policy explanation.");
  if (!Number.isFinite(updates.baseEntitlementDays) || updates.baseEntitlementDays < 0)
    throw new Error("The entitlement must be zero or greater.");
  if (!Number.isFinite(updates.carryForwardLimit) || updates.carryForwardLimit < 0)
    throw new Error("The carry-over limit must be zero or greater.");
  if (
    updates.approvalChain.length !== 2 ||
    updates.approvalChain[0] !== "Line Manager" ||
    updates.approvalChain[1] !== "HR"
  )
    throw new Error("Leave approval must follow Supervisor, then HR.");
  if (
    updates.allowNegativeBalance &&
    (!Number.isFinite(updates.maxNegativeBalance) || Number(updates.maxNegativeBalance) <= 0)
  )
    throw new Error("Enter a positive advance-leave limit.");
  if (updates.noticeRules?.enabled) {
    const values = [
      updates.noticeRules.shortLeaveMaxDays,
      updates.noticeRules.shortLeaveNoticeDays,
      updates.noticeRules.longLeaveNoticeDays,
    ];
    if (values.some((value) => !Number.isInteger(value) || value < 0))
      throw new Error("Notice periods must be whole numbers of zero or greater.");
    if (updates.noticeRules.longLeaveNoticeDays < updates.noticeRules.shortLeaveNoticeDays)
      throw new Error("Long-leave notice cannot be shorter than short-leave notice.");
  }
  const db = getDatabaseClient();
  await db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(leavePolicies)
      .where(
        and(
          eq(leavePolicies.organisationId, organisationId),
          eq(leavePolicies.id, policyId),
          isNull(leavePolicies.archivedAt),
        ),
      )
      .for("no key update")
      .limit(1);
    if (!current) throw new Error("Leave policy not found.");
    if (current.recordVersion !== updates.recordVersion)
      throw new Error("This policy changed after you opened it. Reload and try again.");
    if (current.isStatutory && !updates.isEnabled)
      throw new Error(`${current.name} is a statutory policy and cannot be turned off.`);
    const delta = updates.baseEntitlementDays - Number(current.baseEntitlementDays);
    if (
      current.type === "Annual" &&
      current.scope === "Annual" &&
      (delta < 0 ||
        updates.carryForwardLimit < Number(current.carryForwardLimit) ||
        !updates.isEnabled ||
        !updates.consumesBalance)
    ) {
      const settings = await readLeaveBudgetSettings(tx, organisationId);
      const year = leaveYearForDate(
        siteVisitLocalNow(settings.timezone).date,
        settings.leaveYearStart,
      );
      const nextYear = year + 1;
      const advanceEmployees = await tx
        .selectDistinct({ employeeId: leaveRequests.employeeId })
        .from(leaveRequests)
        .where(
          and(
            eq(leaveRequests.organisationId, organisationId),
            eq(leaveRequests.policyId, policyId),
            isNull(leaveRequests.archivedAt),
            sql`${leaveRequests.policySnapshot}->>'advanceEntitlementYear' = ${String(nextYear)}`,
            inArray(leaveRequests.status, [
              ...pendingBudgetStatuses,
              ...approvedBudgetStatuses,
              ...amendmentBudgetStatuses,
            ]),
          ),
        );
      const balances = await tx
        .select({ employeeId: leaveBalances.employeeId })
        .from(leaveBalances)
        .where(
          and(
            eq(leaveBalances.organisationId, organisationId),
            eq(leaveBalances.policyId, policyId),
            eq(leaveBalances.leaveYear, year),
            isNull(leaveBalances.archivedAt),
          ),
        )
        .orderBy(asc(leaveBalances.employeeId));
      const affectedEmployeeIds = [
        ...new Set([...balances, ...advanceEmployees].map((row) => row.employeeId)),
      ].sort();
      for (const employeeId of affectedEmployeeIds) {
        await lockLeaveBudget(tx, organisationId, employeeId);
        const nextPosted = await budgetBalance(tx, organisationId, employeeId, policyId, nextYear);
        if (!nextPosted && advanceEmployees.some((row) => row.employeeId === employeeId)) {
          const bookings = await budgetRows(
            tx,
            organisationId,
            employeeId,
            policyId,
            nextYear,
            settings.leaveYearStart,
          );
          const reservedAnnual = advanceEntitlementReserved(bookings, nextYear);
          const nextEntitlement = await yearlyEntitlement(
            tx,
            organisationId,
            employeeId,
            { ...current, baseEntitlementDays: String(updates.baseEntitlementDays) },
            `${nextYear}-${settings.leaveYearStart}`,
          );
          if (
            reservedAnnual > 0 &&
            (!updates.isEnabled || !updates.consumesBalance || nextEntitlement < reservedAnnual)
          )
            throw new Error(
              "This policy change would remove annual leave already reserved for next year.",
            );
        }
        const reserved = await advanceDaysReserved(
          tx,
          organisationId,
          employeeId,
          policyId,
          year,
          settings.leaveYearStart,
        );
        if (!reserved) continue;
        if (
          !nextPosted &&
          (!updates.isEnabled || !updates.consumesBalance || updates.carryForwardLimit < reserved)
        )
          throw new Error(
            "This policy change would remove carryover already reserved for next-year leave.",
          );
        if (delta < 0) {
          const currentBalance = await budgetBalance(
            tx,
            organisationId,
            employeeId,
            policyId,
            year,
          );
          const older = await annualCarryState(
            tx,
            organisationId,
            employeeId,
            policyId,
            year,
            readCarrySettings(settings),
          );
          if (Number(currentBalance?.days ?? 0) + delta - older.remaining < reserved)
            throw new Error(
              "This entitlement change would reduce leave already reserved for next year.",
            );
        }
      }
    }
    await tx
      .update(leavePolicies)
      .set({
        description: updates.description.trim(),
        isPaid: updates.isPaid,
        payTiers: updates.payTiers ?? [],
        baseEntitlementDays: String(updates.baseEntitlementDays),
        accrualMode: updates.accrualMode,
        carryForwardLimit: String(updates.carryForwardLimit),
        allowNegativeBalance: updates.allowNegativeBalance,
        maxNegativeBalance: updates.allowNegativeBalance
          ? String(updates.maxNegativeBalance)
          : null,
        requiresAttachment: updates.requiresAttachment,
        requiresHandoverContact: updates.requiresHandoverContact,
        countsTowardGratuity: updates.countsTowardGratuity,
        eligibility: getLeaveEligibility({
          ...current,
          eligibility: updates.eligibility ?? current.eligibility,
        }),
        approvalChain: updates.approvalChain,
        noticeRules: updates.noticeRules ?? null,
        isEnabled: updates.isEnabled,
        consumesBalance: updates.consumesBalance,
        updatedAt: new Date(),
        updatedBy: actor.userId,
        recordVersion: sql`${leavePolicies.recordVersion} + 1`,
      })
      .where(
        and(eq(leavePolicies.id, policyId), eq(leavePolicies.recordVersion, updates.recordVersion)),
      );
    if (delta !== 0 && current.scope === "Annual") {
      const year = await organisationLeaveYear(organisationId, undefined, tx);
      const balances = await tx
        .update(leaveBalances)
        .set({
          balanceDays: sql`${leaveBalances.balanceDays} + ${delta}`,
          updatedAt: new Date(),
          updatedBy: actor.userId,
          recordVersion: sql`${leaveBalances.recordVersion} + 1`,
        })
        .where(
          and(
            eq(leaveBalances.organisationId, organisationId),
            eq(leaveBalances.policyId, policyId),
            eq(leaveBalances.leaveYear, year),
            isNull(leaveBalances.archivedAt),
          ),
        )
        .returning({ employeeId: leaveBalances.employeeId, balanceId: leaveBalances.id });
      if (balances.length) {
        await tx.insert(leaveTransactions).values(
          balances.map((balance) => ({
            id: randomUUID(),
            organisationId,
            employeeId: balance.employeeId,
            policyId,
            date: new Date().toISOString().slice(0, 10),
            transactionType: "Manual Adjustment" as const,
            days: String(delta),
            reason: `HR changed the ${year} ${current.name} allowance from ${current.baseEntitlementDays} to ${updates.baseEntitlementDays} days`,
            referenceId: balance.balanceId,
            actorUserId: actor.userId!,
            createdBy: actor.userId!,
            updatedBy: actor.userId!,
          })),
        );
      }
    }
    await tx.insert(auditEvents).values({
      organisationId,
      actorUserId: actor.userId,
      actorEmployeeId: actor.employeeId,
      actorDisplayName: actor.displayName,
      activeRole: actor.activeRole,
      actorRoles: actor.roles ?? [actor.activeRole],
      action: "update-policy",
      module: "leave",
      entityType: "leave-policy",
      entityId: policyId,
      beforeSummary: {
        entitlement: Number(current.baseEntitlementDays),
        enabled: current.isEnabled,
      },
      afterSummary: { entitlement: updates.baseEntitlementDays, enabled: updates.isEnabled },
      reason: `Updated ${current.name} policy`,
      riskLevel: "High",
    } as typeof auditEvents.$inferInsert);
  });
}

export async function setEmployeeLeaveBalanceInDatabase(
  organisationId: string,
  input: { employeeId: string; policyId: string; newValue: number; reason: string },
  actor: AuditActorContext,
): Promise<void> {
  if (actor.activeRole !== "HR" && actor.activeRole !== "Super Admin")
    throw new Error("Only HR or a Super Admin can edit leave balances.");
  if (!actor.userId) throw new Error("A verified user is required.");
  if (!Number.isFinite(input.newValue)) throw new Error("Enter a valid leave balance.");
  if (actor.employeeId === input.employeeId)
    throw new Error(
      "Another authorised HR or Super Admin must review and adjust your leave balance.",
    );
  if (input.reason.trim().length < 5) throw new Error("Explain why the leave balance is changing.");
  const db = getDatabaseClient();
  await db.transaction(async (tx) => {
    const [policy] = await tx
      .select()
      .from(leavePolicies)
      .where(
        and(
          eq(leavePolicies.organisationId, organisationId),
          eq(leavePolicies.id, input.policyId),
          isNull(leavePolicies.archivedAt),
        ),
      )
      .limit(1);
    const [employee] = await tx
      .select({ id: employees.id })
      .from(employees)
      .where(and(eq(employees.organisationId, organisationId), eq(employees.id, input.employeeId)))
      .limit(1);
    if (!policy || !employee) throw new Error("The employee or leave policy is unavailable.");
    await lockLeaveBudget(tx, organisationId, input.employeeId);
    if (policy.scope === "Per Event" || policy.scope === "Once Per Service") {
      if (input.newValue < 0) throw new Error("An individual leave allowance cannot be negative.");
      await tx.insert(employeeLeaveEntitlementOverrides).values({
        id: randomUUID(),
        organisationId,
        employeeId: input.employeeId,
        policyId: input.policyId,
        days: String(input.newValue),
        reason: input.reason.trim(),
        effectiveFrom: new Date().toISOString().slice(0, 10),
        createdBy: actor.userId,
        updatedBy: actor.userId,
      } as typeof employeeLeaveEntitlementOverrides.$inferInsert);
    } else {
      const year = await organisationLeaveYear(organisationId, undefined, tx);
      const [balance] = await tx
        .select()
        .from(leaveBalances)
        .where(
          and(
            eq(leaveBalances.employeeId, input.employeeId),
            eq(leaveBalances.policyId, input.policyId),
            eq(leaveBalances.leaveYear, year),
          ),
        )
        .for("update")
        .limit(1);
      if (!balance)
        throw new Error("Run the annual entitlement rollover before editing this balance.");
      const delta = input.newValue - Number(balance.balanceDays);
      if (delta === 0) throw new Error("The new balance is the same as the current balance.");
      const minimum = policy.allowNegativeBalance ? -Number(policy.maxNegativeBalance ?? 0) : 0;
      if (input.newValue < minimum)
        throw new Error(`The balance cannot be lower than ${minimum} days.`);
      if (policy.type === "Annual" && policy.scope === "Annual" && delta < 0) {
        const settings = await readLeaveBudgetSettings(tx, organisationId);
        const reserved = await advanceDaysReserved(
          tx,
          organisationId,
          input.employeeId,
          policy.id,
          year,
          settings.leaveYearStart,
        );
        if (reserved > 0) {
          const carry = await annualCarryState(
            tx,
            organisationId,
            input.employeeId,
            policy.id,
            year,
            readCarrySettings(settings),
          );
          if (input.newValue - carry.remaining < reserved)
            throw new Error(
              "Some of this balance is reserved for approved or pending next-year leave.",
            );
        }
      }
      await tx
        .update(leaveBalances)
        .set({
          balanceDays: String(input.newValue),
          updatedAt: new Date(),
          updatedBy: actor.userId,
          recordVersion: sql`${leaveBalances.recordVersion} + 1`,
        })
        .where(eq(leaveBalances.id, balance.id));
      await tx.insert(leaveTransactions).values({
        id: randomUUID(),
        organisationId,
        employeeId: input.employeeId,
        policyId: input.policyId,
        date: new Date().toISOString().slice(0, 10),
        transactionType: "Manual Adjustment",
        days: String(delta),
        reason: input.reason.trim(),
        referenceId: balance.id,
        actorUserId: actor.userId,
        createdBy: actor.userId,
        updatedBy: actor.userId,
      } as typeof leaveTransactions.$inferInsert);
    }
    await tx.insert(auditEvents).values({
      organisationId,
      actorUserId: actor.userId,
      actorEmployeeId: actor.employeeId,
      actorDisplayName: actor.displayName,
      activeRole: actor.activeRole,
      actorRoles: actor.roles ?? [actor.activeRole],
      action: "adjust-balance",
      module: "leave",
      entityType: "leave-balance",
      entityId: input.employeeId,
      afterSummary: { policyId: input.policyId, newValue: input.newValue },
      reason: input.reason.trim(),
      riskLevel: "Critical",
    } as typeof auditEvents.$inferInsert);
  });
}

export async function requestLeaveChangeInDatabase(
  organisationId: string,
  requestId: string,
  action:
    | { kind: "withdraw"; expectedVersion?: number }
    | { kind: "cancel"; reason: string }
    | { kind: "amend"; startDate: string; endDate: string; reason: string },
  actor: AuditActorContext,
): Promise<void> {
  if (!actor.userId || !actor.employeeId) throw new Error("A verified employee is required.");
  const db = getDatabaseClient();
  await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ request: leaveRequests, employee: employees })
      .from(leaveRequests)
      .innerJoin(employees, eq(employees.id, leaveRequests.employeeId))
      .where(
        and(
          eq(leaveRequests.organisationId, organisationId),
          eq(leaveRequests.id, requestId),
          isNull(leaveRequests.archivedAt),
        ),
      )
      .for("update", { of: leaveRequests })
      .limit(1);
    if (!row || row.request.employeeId !== actor.employeeId)
      throw new Error("You can only change your own leave request.");
    await lockLeaveBudget(tx, organisationId, row.request.employeeId);
    const independentReviewer =
      action.kind === "withdraw"
        ? null
        : await reviewerForExistingOrNewHrRequest(
            organisationId,
            "Leave",
            requestId,
            row.request.employeeId,
            tx,
          );
    let status: (typeof leaveRequests.$inferSelect)["status"];
    let values: Partial<typeof leaveRequests.$inferInsert>;
    if (action.kind === "withdraw") {
      if (
        action.expectedVersion !== undefined &&
        row.request.recordVersion !== action.expectedVersion
      )
        throw new Error("This request has changed. Refresh and try again.");
      if (
        row.request.status === "Cancellation Pending" ||
        amendmentBudgetStatuses.some((stage) => stage === row.request.status)
      ) {
        status = "Approved";
        values = { status, cancellationReason: null, pendingAmendment: null };
      } else {
        if (!pendingBudgetStatuses.some((stage) => stage === row.request.status))
          throw new Error("Only a pending leave request can be cancelled.");
        status = "Cancelled";
        values = { status, cancellationReason: "Cancelled by employee before final approval" };
      }
    } else if (action.kind === "cancel") {
      if (row.request.status !== "Approved")
        throw new Error("Only approved future leave can be cancelled.");
      if (row.request.endDate < new Date().toISOString().slice(0, 10))
        throw new Error("Past leave must be corrected by HR.");
      if (action.reason.trim().length < 5)
        throw new Error("Explain why the leave is being cancelled.");
      status = "Cancellation Pending";
      values = { status, cancellationReason: action.reason.trim() };
    } else {
      if (row.request.status !== "Approved")
        throw new Error("Only approved future leave can be changed.");
      if ((row.request.policySnapshot as LeaveRequest["policySnapshot"]).specialRequest)
        throw new Error(
          "Cancel this special leave and submit a new request. HR must choose the balance deductions again for changed dates.",
        );
      if (action.reason.trim().length < 5) throw new Error("Explain why the dates are changing.");
      const originalYear = await organisationLeaveYear(organisationId, row.request.startDate, tx);
      if (
        originalYear !== (await organisationLeaveYear(organisationId, action.startDate, tx)) ||
        originalYear !== (await organisationLeaveYear(organisationId, action.endDate, tx))
      )
        throw new Error(
          "Cancel and submit a separate request to move leave to another entitlement year.",
        );
      if (
        action.endDate < action.startDate ||
        action.startDate < new Date().toISOString().slice(0, 10)
      )
        throw new Error("Choose valid future leave dates.");
      const [settings] = await tx
        .select({
          workingDays: appSettings.workingDays,
          additionalSettings: appSettings.additionalSettings,
        })
        .from(appSettings)
        .where(eq(appSettings.organisationId, organisationId))
        .limit(1);
      const holidays = await tx
        .select({ date: publicHolidays.holidayDate })
        .from(publicHolidays)
        .where(
          and(
            eq(publicHolidays.organisationId, organisationId),
            eq(publicHolidays.isActive, true),
            or(
              isNull(publicHolidays.locationId),
              eq(publicHolidays.locationId, row.employee.locationId),
            ),
          ),
        );
      const proposedWorkingDates = leaveWorkingDates(
        action.startDate,
        action.endDate,
        new Set(holidays.map((item) => item.date)),
        settings?.workingDays ?? [],
        row.request.isHalfDay,
        settings?.additionalSettings["leaveIncludesWeekends"] !== false,
      );
      const proposedDays = proposedWorkingDates.length * (row.request.isHalfDay ? 0.5 : 1);
      if (proposedDays <= 0) throw new Error("The proposed dates contain no working days.");
      const snapshot = row.request.policySnapshot as LeaveRequest["policySnapshot"];
      const sourceYear = snapshot.advanceCarryoverFromYear;
      if (
        snapshot.advanceEntitlementYear === originalYear &&
        !(await budgetBalance(
          tx,
          organisationId,
          row.request.employeeId,
          row.request.policyId,
          originalYear,
        ))
      )
        throw new Error(
          "For leave booked before its allowance opens, cancel the approved dates and submit a new request to change them.",
        );
      if (
        sourceYear === originalYear - 1 &&
        !(await budgetBalance(
          tx,
          organisationId,
          row.request.employeeId,
          row.request.policyId,
          originalYear,
        ))
      ) {
        const [policy] = await tx
          .select()
          .from(leavePolicies)
          .where(
            and(
              eq(leavePolicies.organisationId, organisationId),
              eq(leavePolicies.id, row.request.policyId),
              isNull(leavePolicies.archivedAt),
            ),
          )
          .limit(1);
        if (!policy) throw new Error("Annual leave policy not found.");
        const available = await projectedAdvanceCarry(
          tx,
          organisationId,
          row.request.employeeId,
          policy,
          sourceYear,
          action.endDate,
          await readLeaveBudgetSettings(tx, organisationId),
          requestId,
        );
        if (proposedDays > available)
          throw new Error(
            `Only ${available} eligible carryover day(s) are available for the new dates.`,
          );
      }
      const overlap = await tx
        .select({
          id: leaveRequests.id,
          startDate: leaveRequests.startDate,
          endDate: leaveRequests.endDate,
          policySnapshot: leaveRequests.policySnapshot,
        })
        .from(leaveRequests)
        .where(
          and(
            eq(leaveRequests.employeeId, actor.employeeId),
            sql`${leaveRequests.id} <> ${requestId}`,
            sql`${leaveRequests.status} NOT IN ('Declined', 'Automatically Refused', 'Cancelled', 'Cancellation Approved')`,
            sql`${leaveRequests.startDate} <= ${action.endDate}`,
            sql`${leaveRequests.endDate} >= ${action.startDate}`,
            isNull(leaveRequests.archivedAt),
          ),
        );
      if (
        overlap.some((request) => {
          const recorded = (request.policySnapshot as { workingDates?: unknown }).workingDates;
          return proposedWorkingDates.some(
            (date) =>
              request.startDate <= date &&
              request.endDate >= date &&
              (!Array.isArray(recorded) || recorded.includes(date)),
          );
        })
      )
        throw new Error("The proposed dates overlap another leave request.");
      const [currentPosition] = await tx
        .select({ name: positions.name, isActive: positions.isActive })
        .from(positions)
        .where(
          and(
            eq(positions.organisationId, organisationId),
            eq(positions.id, row.employee.positionId),
          ),
        )
        .limit(1);
      const executiveHrOnly =
        row.employee.lineManagerId === null &&
        row.employee.status === "Active" &&
        row.employee.employmentConfirmationStatus === "Confirmed" &&
        row.employee.archivedAt === null &&
        currentPosition?.isActive === true &&
        isSupervisorOptionalPosition(currentPosition.name);
      status =
        executiveHrOnly || independentReviewer
          ? "Amendment Pending HR"
          : "Amendment Pending Line Manager";
      if (!executiveHrOnly && !independentReviewer)
        await requireEmployeeSupervisor(tx, organisationId, row.request.employeeId, true);
      values = {
        status,
        pendingAmendment: {
          proposedStartDate: action.startDate,
          proposedEndDate: action.endDate,
          proposedWorkingDays: proposedDays,
          proposedWorkingDates,
          reason: action.reason.trim(),
          requestedAt: new Date().toISOString(),
          requestedBy: actor.userId,
          chainApprovals:
            executiveHrOnly || independentReviewer
              ? [{ role: "HR", status: "Pending" }]
              : [
                  { role: "Line Manager", status: "Pending" },
                  { role: "HR", status: "Pending" },
                ],
        },
      };
    }
    await tx
      .update(leaveRequests)
      .set({
        ...values,
        updatedAt: new Date(),
        updatedBy: actor.userId,
        recordVersion: sql`${leaveRequests.recordVersion} + 1`,
      })
      .where(and(eq(leaveRequests.id, requestId), eq(leaveRequests.status, row.request.status)));
    if (independentReviewer) {
      await assignIndependentHrReviewer(
        organisationId,
        "Leave",
        requestId,
        row.request.employeeId,
        independentReviewer.employeeId,
        actor.userId,
        tx,
      );
    }
    const recipientEmployeeId =
      status === "Cancellation Pending" ? row.request.employeeId : row.employee.lineManagerId;
    let recipients: string[] = [];
    if (independentReviewer) {
      recipients = [independentReviewer.userId];
    } else if (status === "Cancellation Pending" || status === "Amendment Pending HR") {
      recipients = (
        await tx
          .select({ id: users.id })
          .from(users)
          .innerJoin(userRoles, eq(userRoles.userId, users.id))
          .innerJoin(roles, eq(roles.id, userRoles.roleId))
          .where(
            and(
              eq(users.organisationId, organisationId),
              eq(users.status, "Active"),
              isNull(users.archivedAt),
              eq(roles.code, "HR"),
              sql`${users.employeeId} <> ${row.employee.id}`,
            ),
          )
      ).map((item) => item.id);
      if (!recipients.length)
        throw new Error("Ask HR to activate an independent HR reviewer before changing leave.");
    } else if (status === "Amendment Pending Line Manager" && recipientEmployeeId) {
      recipients = (
        await tx
          .select({ id: users.id })
          .from(users)
          .where(
            and(
              eq(users.organisationId, organisationId),
              eq(users.employeeId, recipientEmployeeId),
              eq(users.status, "Active"),
            ),
          )
      ).map((item) => item.id);
    }
    for (const recipientUserId of recipients) {
      await tx
        .insert(notifications)
        .values({
          organisationId,
          recipientUserId,
          type: "leave_approval",
          title:
            status === "Cancellation Pending"
              ? "Leave cancellation awaiting HR review"
              : status === "Amendment Pending HR"
                ? "Executive leave date change awaiting HR review"
                : "Leave date change awaiting your review",
          message: `A change to leave from ${row.request.startDate} to ${row.request.endDate} needs review.`,
          priority: "High",
          status: "Unread",
          deduplicationKey: `leave-change-${requestId}-${status}-${recipientUserId}`,
          link: {
            entityType: "leave-request",
            entityId: requestId,
            path: "/staff/leave-approvals",
          },
          createdBy: actor.userId,
          updatedBy: actor.userId,
        } as typeof notifications.$inferInsert)
        .onConflictDoNothing();
    }
    await tx.insert(auditEvents).values({
      organisationId,
      actorUserId: actor.userId,
      actorEmployeeId: actor.employeeId,
      actorDisplayName: actor.displayName,
      activeRole: actor.activeRole,
      actorRoles: actor.roles ?? [actor.activeRole],
      action: action.kind,
      module: "leave",
      entityType: "leave-request",
      entityId: requestId,
      beforeSummary: { status: row.request.status },
      afterSummary: { status },
      reason: action.kind === "withdraw" ? "Withdrew leave request" : action.reason.trim(),
      riskLevel: "High",
    } as typeof auditEvents.$inferInsert);
  });
}

function csvCell(value: unknown): string {
  const text = String(value ?? "");
  return `"${text.replaceAll('"', '""')}"`;
}

export async function exportLeaveRequestsCsvInDatabase(
  organisationId: string,
  filters: {
    startDate?: string;
    endDate?: string;
    status?: string;
    departmentId?: string;
    employeeId?: string;
  },
  actor: AuditActorContext,
): Promise<{ fileName: string; content: string; rowCount: number }> {
  if (actor.activeRole !== "HR" && actor.activeRole !== "Super Admin")
    throw new Error("Only HR or a Super Admin can export leave records.");
  if (!actor.userId) throw new Error("A verified user is required.");
  const db = getDatabaseClient();
  const conditions = [
    eq(leaveRequests.organisationId, organisationId),
    isNull(leaveRequests.archivedAt),
  ];
  if (filters.startDate) conditions.push(sql`${leaveRequests.endDate} >= ${filters.startDate}`);
  if (filters.endDate) conditions.push(sql`${leaveRequests.startDate} <= ${filters.endDate}`);
  if (filters.status) conditions.push(sql`${leaveRequests.status}::text = ${filters.status}`);
  if (filters.departmentId) conditions.push(eq(employees.departmentId, filters.departmentId));
  if (filters.employeeId) conditions.push(eq(leaveRequests.employeeId, filters.employeeId));
  const rows = await db
    .select({
      employeeNumber: employees.employeeNumber,
      employeeName: employees.legalName,
      department: departments.name,
      policy: leavePolicies.name,
      startDate: leaveRequests.startDate,
      endDate: leaveRequests.endDate,
      days: leaveRequests.workingDaysRequested,
      status: leaveRequests.status,
      reason: leaveRequests.reason,
    })
    .from(leaveRequests)
    .innerJoin(employees, eq(employees.id, leaveRequests.employeeId))
    .innerJoin(leavePolicies, eq(leavePolicies.id, leaveRequests.policyId))
    .leftJoin(departments, eq(departments.id, employees.departmentId))
    .where(and(...conditions))
    .orderBy(desc(leaveRequests.startDate), asc(employees.employeeNumber));
  const headers = [
    "Employee Number",
    "Employee",
    "Department",
    "Leave Type",
    "Start Date",
    "End Date",
    "Working Days",
    "Status",
    "Reason",
  ];
  const content = [
    headers.map(csvCell).join(","),
    ...rows.map((row) =>
      [
        row.employeeNumber,
        row.employeeName,
        row.department,
        row.policy,
        row.startDate,
        row.endDate,
        row.days,
        row.status,
        row.reason,
      ]
        .map(csvCell)
        .join(","),
    ),
  ].join("\r\n");
  await db.insert(auditEvents).values({
    organisationId,
    actorUserId: actor.userId,
    actorEmployeeId: actor.employeeId,
    actorDisplayName: actor.displayName,
    activeRole: actor.activeRole,
    actorRoles: actor.roles ?? [actor.activeRole],
    action: "export",
    module: "leave",
    entityType: "leave-export",
    entityId: randomUUID(),
    afterSummary: { rowCount: rows.length, filters },
    reason: "Exported leave records",
    riskLevel: "High",
  } as typeof auditEvents.$inferInsert);
  return {
    fileName: `leave-requests-${new Date().toISOString().slice(0, 10)}.csv`,
    content,
    rowCount: rows.length,
  };
}

/** Idempotent annual entitlement/carry-forward materialisation for a payroll year. */
export async function rolloverLeaveBalancesInDatabase(
  organisationId: string,
  leaveYear: number,
  actor: AuditActorContext,
  employeeScopeId?: string,
): Promise<number> {
  const isAdministrator = actor.activeRole === "HR" || actor.activeRole === "Super Admin";
  const isOwnSetup = Boolean(employeeScopeId && actor.employeeId === employeeScopeId);
  if (!isAdministrator && !isOwnSetup)
    throw new Error("Only HR or a Super Admin can run leave rollover.");
  const actorUserId = actor.userId;
  if (!actorUserId) throw new Error("A verified user is required for leave rollover.");
  const db = getDatabaseClient();
  let created = 0;
  await db.transaction(async (tx) => {
    const [settings] = await tx
      .select({ leaveYearStart: appSettings.leaveYearStart })
      .from(appSettings)
      .where(eq(appSettings.organisationId, organisationId))
      .limit(1);
    if (!settings) throw new Error("Organisation leave-year settings are unavailable.");
    const rolloverDate = `${leaveYear}-${settings.leaveYearStart}`;
    const policies = await tx
      .select()
      .from(leavePolicies)
      .where(
        and(
          eq(leavePolicies.organisationId, organisationId),
          eq(leavePolicies.isEnabled, true),
          eq(leavePolicies.consumesBalance, true),
          eq(leavePolicies.scope, "Annual"),
        ),
      );
    const staff = await tx
      .select({
        id: employees.id,
        gender: employees.gender,
        nationality: employees.nationality,
        startDate: employees.startDate,
        employmentConfirmationStatus: employees.employmentConfirmationStatus,
      })
      .from(employees)
      .where(
        and(
          eq(employees.organisationId, organisationId),
          sql`${employees.status} NOT IN ('Inactive', 'Archived')`,
          eq(employees.employmentConfirmationStatus, "Confirmed"),
          ...(employeeScopeId ? [eq(employees.id, employeeScopeId)] : []),
        ),
      )
      .orderBy(asc(employees.id));
    for (const employee of staff) {
      await lockLeaveBudget(tx, organisationId, employee.id);
      for (const policy of policies) {
        const eligibility = getLeaveEligibility(policy);
        if (eligibility.genderRestriction && employee.gender !== eligibility.genderRestriction)
          continue;
        if (eligibility.omaniOnly && !isOmaniNationality(employee.nationality)) continue;
        // Waiting periods control when leave can be taken, not whether the employee can see
        // the entitlement that will become available later in the leave year.
        const [existing] = await tx
          .select({ id: leaveBalances.id })
          .from(leaveBalances)
          .where(
            and(
              eq(leaveBalances.employeeId, employee.id),
              eq(leaveBalances.policyId, policy.id),
              eq(leaveBalances.leaveYear, leaveYear),
            ),
          )
          .limit(1);
        if (existing) continue;
        const [prior] = await tx
          .select({ balance: leaveBalances.balanceDays })
          .from(leaveBalances)
          .where(
            and(
              eq(leaveBalances.employeeId, employee.id),
              eq(leaveBalances.policyId, policy.id),
              eq(leaveBalances.leaveYear, leaveYear - 1),
            ),
          )
          .limit(1);
        const nextRows =
          policy.type === "Annual"
            ? await budgetRows(
                tx,
                organisationId,
                employee.id,
                policy.id,
                leaveYear,
                settings.leaveYearStart,
              )
            : [];
        const bookings = approvedAdvanceRows(nextRows, leaveYear);
        let priorYearCarry = 0;
        let priorYearPending = 0;
        if (policy.type === "Annual" && prior) {
          const [fullSettings] = await tx
            .select({ additionalSettings: appSettings.additionalSettings })
            .from(appSettings)
            .where(eq(appSettings.organisationId, organisationId))
            .limit(1);
          const carryState = await annualCarryState(
            tx,
            organisationId,
            employee.id,
            policy.id,
            leaveYear - 1,
            {
              leaveYearStart: settings.leaveYearStart,
              annualCarryExpiryDates: (fullSettings?.additionalSettings["annualCarryExpiryDates"] ??
                {}) as Record<string, string | null>,
              annualCarryExpiryMonthDay: (fullSettings?.additionalSettings[
                "annualCarryExpiryMonthDay"
              ] ?? null) as string | null,
            },
          );
          priorYearCarry = carryState.remaining;
          if (
            nextRows.some((row) => budgetSnapshot(row).advanceCarryoverFromYear === leaveYear - 1)
          ) {
            priorYearPending = pendingDrawingCurrentDays(
              await budgetRows(
                tx,
                organisationId,
                employee.id,
                policy.id,
                leaveYear - 1,
                settings.leaveYearStart,
              ),
              carryState,
            );
          }
        }
        const carry = Math.max(
          0,
          Math.min(
            Number(prior?.balance ?? 0) - priorYearCarry - priorYearPending,
            Number(policy.carryForwardLimit),
          ),
        );
        const entitlement = await yearlyEntitlement(
          tx,
          organisationId,
          employee.id,
          policy,
          rolloverDate,
        );
        const bookedDays = sumBookedDays(bookings);
        const bookedCarry = bookings.reduce((total, row) => {
          const snapshot = budgetSnapshot(row);
          return (
            total +
            (snapshot.advanceCarryoverFromYear === leaveYear - 1
              ? (snapshot.advanceCarryoverDays ?? Number(row.workingDaysRequested))
              : 0)
          );
        }, 0);
        if (bookedCarry > carry || bookedDays - bookedCarry > entitlement)
          throw new Error(
            "Approved advance leave exceeds the allowance or carryover available at rollover. HR must reconcile the balance before rollover.",
          );
        const total = entitlement + carry - bookedDays;
        if (total <= 0 && bookedDays === 0) continue;
        const balanceId = randomUUID();
        await tx.insert(leaveBalances).values({
          id: balanceId,
          organisationId,
          employeeId: employee.id,
          policyId: policy.id,
          leaveYear,
          balanceDays: String(total),
          createdBy: actor.userId,
          updatedBy: actor.userId,
        } as typeof leaveBalances.$inferInsert);
        if (entitlement > 0)
          await tx.insert(leaveTransactions).values({
            id: randomUUID(),
            organisationId,
            employeeId: employee.id,
            policyId: policy.id,
            date: rolloverDate,
            transactionType: "Entitlement",
            days: String(entitlement),
            reason: `Annual ${leaveYear} entitlement`,
            referenceId: balanceId,
            actorUserId: actor.userId,
            createdBy: actor.userId,
            updatedBy: actor.userId,
          } as typeof leaveTransactions.$inferInsert);
        if (carry > 0)
          await tx.insert(leaveTransactions).values({
            id: randomUUID(),
            organisationId,
            employeeId: employee.id,
            policyId: policy.id,
            date: rolloverDate,
            transactionType: "Carry-Forward",
            days: String(carry),
            reason: `Unused balance carried forward from ${leaveYear - 1}`,
            referenceId: balanceId,
            actorUserId: actor.userId,
            createdBy: actor.userId,
            updatedBy: actor.userId,
          } as typeof leaveTransactions.$inferInsert);
        for (const booking of bookings)
          await tx.insert(leaveTransactions).values({
            id: randomUUID(),
            organisationId,
            employeeId: employee.id,
            policyId: policy.id,
            date: booking.startDate,
            transactionType: "Approved Leave",
            days: String(-Number(booking.workingDaysRequested)),
            reason: `Posted approved advance leave for ${leaveYear} at rollover`,
            referenceId: booking.id,
            actorUserId,
            createdAt: sql`clock_timestamp()`,
            createdBy: actorUserId,
            updatedBy: actorUserId,
          });
        created += 1;
      }
    }
    if (created)
      await tx.insert(auditEvents).values({
        organisationId,
        actorUserId: actor.userId,
        actorEmployeeId: actor.employeeId,
        actorDisplayName: actor.displayName,
        activeRole: actor.activeRole ?? null,
        actorRoles: actor.roles ?? [],
        action: "rollover",
        module: "leave",
        entityType: "leave-balance",
        entityId: organisationId,
        afterSummary: { leaveYear, balancesCreated: created },
        reason: employeeScopeId
          ? `Prepared leave allowances after employee profile setup for ${leaveYear}`
          : `Initialised leave entitlements for ${leaveYear}`,
        riskLevel: "High",
      } as typeof auditEvents.$inferInsert);
  });
  return created;
}

/** Reconcile unused carried days against HR's expiry date without erasing history. */
export async function reconcileAnnualCarryExpiryInDatabase(
  organisationId: string,
  actor: AuditActorContext,
  now = new Date(),
): Promise<number> {
  const db = getDatabaseClient();
  return db.transaction(async (tx) => {
    const [settings] = await tx
      .select({
        leaveYearStart: appSettings.leaveYearStart,
        timezone: appSettings.timezone,
        additionalSettings: appSettings.additionalSettings,
      })
      .from(appSettings)
      .where(eq(appSettings.organisationId, organisationId))
      .limit(1);
    if (!settings) throw new Error("Organisation leave settings are unavailable.");
    const localDate = new Intl.DateTimeFormat("en-CA", {
      timeZone: settings.timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(now);
    const leaveYear = leaveYearForDate(localDate, settings.leaveYearStart);
    const carrySettings = {
      leaveYearStart: settings.leaveYearStart,
      annualCarryExpiryDates: (settings.additionalSettings["annualCarryExpiryDates"] ??
        {}) as Record<string, string | null>,
      annualCarryExpiryMonthDay: (settings.additionalSettings["annualCarryExpiryMonthDay"] ??
        null) as string | null,
    };
    const balances = await tx
      .select({
        id: leaveBalances.id,
        employeeId: leaveBalances.employeeId,
        policyId: leaveBalances.policyId,
      })
      .from(leaveBalances)
      .innerJoin(leavePolicies, eq(leavePolicies.id, leaveBalances.policyId))
      .where(
        and(
          eq(leaveBalances.organisationId, organisationId),
          eq(leaveBalances.leaveYear, leaveYear),
          eq(leavePolicies.type, "Annual"),
          isNull(leaveBalances.archivedAt),
        ),
      );
    let changed = 0;
    for (const balance of balances) {
      await tx.execute(sql`SELECT id FROM leave_balances WHERE id=${balance.id} FOR UPDATE`);
      const carry = await annualCarryState(
        tx,
        organisationId,
        balance.employeeId,
        balance.policyId,
        leaveYear,
        carrySettings,
      );
      const delta =
        carry.expiryDate && localDate > carry.expiryDate
          ? -carry.remaining
          : -carry.expiryAdjustment;
      if (Math.abs(delta) < 0.005) continue;
      await tx
        .update(leaveBalances)
        .set({
          balanceDays: sql`${leaveBalances.balanceDays} + ${delta}`,
          updatedAt: now,
          updatedBy: actor.userId,
          recordVersion: sql`${leaveBalances.recordVersion} + 1`,
        })
        .where(eq(leaveBalances.id, balance.id));
      await tx.insert(leaveTransactions).values({
        organisationId,
        employeeId: balance.employeeId,
        policyId: balance.policyId,
        date: localDate,
        transactionType: "Expiry",
        days: String(delta),
        reason:
          delta < 0
            ? `Unused carried annual leave expired after ${carry.expiryDate}`
            : "Carried annual leave restored after expiry date changed",
        referenceId: balance.id,
        actorUserId: actor.userId,
        createdBy: actor.userId,
        updatedBy: actor.userId,
      } as typeof leaveTransactions.$inferInsert);
      changed += 1;
    }
    if (changed)
      await tx.insert(auditEvents).values({
        organisationId,
        actorUserId: actor.userId,
        actorEmployeeId: actor.employeeId,
        actorDisplayName: actor.displayName,
        activeRole: actor.activeRole,
        actorRoles: actor.roles ?? [actor.activeRole],
        action: "reconcile-carry-expiry",
        module: "leave",
        entityType: "leave-balance",
        entityId: organisationId,
        afterSummary: { leaveYear, balancesChanged: changed },
        reason: "Reconciled the unused carried annual leave against the saved expiry date",
        riskLevel: "High",
      } as typeof auditEvents.$inferInsert);
    return changed;
  });
}

/** Durable idempotent rollover entry point for the background worker. */
/** Repair only untouched pending routes; never rewrite a real approval decision. */
async function repairDuplicateSpecialLeaveRoutes(
  organisationId: string,
  actor: { userId: string; employeeId: string | null; role: string },
) {
  const db = getDatabaseClient();
  const [pending, hrAccounts] = await Promise.all([
    db
      .select({ request: leaveRequests, supervisorId: employees.lineManagerId })
      .from(leaveRequests)
      .innerJoin(
        employees,
        and(
          eq(employees.id, leaveRequests.employeeId),
          eq(employees.organisationId, organisationId),
          isNull(employees.archivedAt),
        ),
      )
      .where(
        and(
          eq(leaveRequests.organisationId, organisationId),
          isNull(leaveRequests.archivedAt),
          eq(leaveRequests.status, "Pending Line Manager"),
          sql`${leaveRequests.policySnapshot} ? 'specialRequest'`,
        ),
      ),
    db
      .selectDistinct({ employeeId: users.employeeId })
      .from(users)
      .innerJoin(userRoles, eq(userRoles.userId, users.id))
      .innerJoin(roles, eq(roles.id, userRoles.roleId))
      .where(
        and(
          eq(users.organisationId, organisationId),
          eq(users.status, "Active"),
          isNull(users.archivedAt),
          eq(roles.code, "HR"),
        ),
      ),
  ]);
  for (const { request, supervisorId } of pending) {
    if (!supervisorId) continue;
    const snapshot = request.policySnapshot as LeaveRequest["policySnapshot"];
    const countryManagerId = snapshot.specialRequest?.countryManagerEmployeeId;
    if (!snapshot.specialRequest || !countryManagerId || countryManagerId === request.employeeId)
      continue;
    const chain = request.chainApprovals as LeaveRequest["chainApprovals"];
    if (
      chain.map((step) => `${step.role}:${step.status}`).join("|") !==
      "Line Manager:Pending|Country Manager:Pending|HR:Pending"
    )
      continue;
    const eligibleHrIds = hrAccounts.flatMap((item) =>
      item.employeeId && item.employeeId !== request.employeeId ? [item.employeeId] : [],
    );
    if (eligibleHrIds.length === 0) continue;
    const routing = specialLeaveSupervisorRouting({
      supervisorId,
      countryManagerId,
      hrReviewerIds: eligibleHrIds,
    });
    if (!routing.skipSupervisor) continue;
    const special = { ...snapshot.specialRequest };
    if (eligibleHrIds.every((id) => id === supervisorId))
      delete special.excludedHrReviewerEmployeeId;
    await db.transaction(async (tx) => {
      const [recipient] = await tx
        .select({ id: users.id })
        .from(users)
        .where(
          and(
            eq(users.organisationId, organisationId),
            eq(users.employeeId, countryManagerId),
            eq(users.status, "Active"),
            isNull(users.archivedAt),
          ),
        )
        .limit(1);
      if (!recipient) return;
      const changed = await tx
        .update(leaveRequests)
        .set({
          status: "Pending HR",
          chainApprovals: chain.slice(1),
          policySnapshot: { ...snapshot, specialRequest: special },
          updatedAt: new Date(),
          updatedBy: actor.userId,
          recordVersion: request.recordVersion + 1,
        })
        .where(
          and(
            eq(leaveRequests.organisationId, organisationId),
            eq(leaveRequests.id, request.id),
            eq(leaveRequests.status, "Pending Line Manager"),
            eq(leaveRequests.recordVersion, request.recordVersion),
            isNull(leaveRequests.archivedAt),
          ),
        )
        .returning({ id: leaveRequests.id });
      if (!changed.length) return;
      await tx
        .insert(notifications)
        .values({
          organisationId,
          recipientUserId: recipient.id,
          type: "leave_approval",
          title: "Special leave awaiting your review",
          message: "A special leave request is ready for your decision.",
          priority: "High",
          status: "Unread",
          deduplicationKey: `leave-repair-country-${request.id}-${recipient.id}`,
          link: {
            entityType: "leave-request",
            entityId: request.id,
            path: "/staff/leave-approvals",
          },
          createdBy: actor.userId,
          updatedBy: actor.userId,
        })
        .onConflictDoNothing();
      await tx.insert(auditEvents).values({
        organisationId,
        actorUserId: actor.userId,
        actorEmployeeId: actor.employeeId,
        actorDisplayName: "VIA background worker",
        activeRole: actor.role,
        actorRoles: [actor.role],
        action: "deduplicate-approval-routing",
        module: "leave",
        entityType: "leave-request",
        entityId: request.id,
        beforeSummary: { status: request.status, chain },
        afterSummary: {
          status: "Pending HR",
          chain: chain.slice(1),
          duplicateSupervisorEmployeeId: supervisorId,
        },
        reason:
          "Removed a duplicate pending supervisor stage for the same person. No decision changed.",
        riskLevel: "Medium",
      });
    });
  }
}

export async function processScheduledLeaveRollover(now = new Date()): Promise<{
  organisations: number;
  balancesCreated: number;
  requestsMarkedTaken: number;
}> {
  const db = getDatabaseClient();
  const rows = await db
    .select({ organisation: organisations, settings: appSettings })
    .from(organisations)
    .innerJoin(appSettings, eq(appSettings.organisationId, organisations.id))
    .where(eq(organisations.isActive, true));
  let balancesCreated = 0;
  let requestsMarkedTaken = 0;
  for (const row of rows) {
    const [workerUser] = await db
      .select({ userId: users.id, employeeId: users.employeeId, role: roles.code })
      .from(users)
      .innerJoin(userRoles, eq(userRoles.userId, users.id))
      .innerJoin(roles, eq(userRoles.roleId, roles.id))
      .where(
        and(
          eq(users.organisationId, row.organisation.id),
          eq(users.status, "Active"),
          isNull(users.archivedAt),
          inArray(roles.code, ["Super Admin", "HR"]),
        ),
      )
      .orderBy(sql`CASE WHEN ${roles.code} = 'Super Admin' THEN 0 ELSE 1 END`)
      .limit(1);
    if (!workerUser) continue;
    await repairDuplicateSpecialLeaveRoutes(row.organisation.id, workerUser);
    const localDate = new Intl.DateTimeFormat("en-CA", {
      timeZone: row.settings.timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(now);
    const leaveYear = leaveYearForDate(localDate, row.settings.leaveYearStart);
    const taken = await db
      .update(leaveRequests)
      .set({
        status: "Taken",
        updatedAt: new Date(),
        updatedBy: workerUser.userId,
        recordVersion: sql`${leaveRequests.recordVersion} + 1`,
      })
      .where(
        and(
          eq(leaveRequests.organisationId, row.organisation.id),
          eq(leaveRequests.status, "Approved"),
          sql`${leaveRequests.endDate} < ${localDate}`,
        ),
      )
      .returning({ id: leaveRequests.id });
    requestsMarkedTaken += taken.length;
    if (taken.length) {
      await db.insert(auditEvents).values({
        organisationId: row.organisation.id,
        actorUserId: workerUser.userId,
        actorEmployeeId: workerUser.employeeId,
        actorDisplayName: "VIA background worker",
        activeRole: workerUser.role,
        actorRoles: [workerUser.role],
        action: "mark-taken",
        module: "leave",
        entityType: "leave-request",
        entityId: row.organisation.id,
        afterSummary: { requestIds: taken.map((item) => item.id), date: localDate },
        reason: "Updated completed approved leave to taken",
        riskLevel: "Low",
      } as typeof auditEvents.$inferInsert);
    }
    const start = `${leaveYear}-${row.settings.leaveYearStart}`;
    if (localDate < start) continue;
    const workerActor = {
      userId: workerUser.userId,
      employeeId: workerUser.employeeId,
      displayName: "VIA background worker",
      roles: [workerUser.role],
      activeRole: workerUser.role,
    };
    balancesCreated += await rolloverLeaveBalancesInDatabase(
      row.organisation.id,
      leaveYear,
      workerActor,
    );
    await reconcileAnnualCarryExpiryInDatabase(row.organisation.id, workerActor, now);
  }
  return { organisations: rows.length, balancesCreated, requestsMarkedTaken };
}
