import { encodeUploadFile } from "../upload-payload.ts";
import { SYSTEM_CONTEXT } from "./types.ts";
import { getApplicationDataServices } from "./application-data.ts";
import { LocalRepository, type NewRecord } from "./repository.ts";
import { POLICY_DEFINITIONS } from "./leave-policy-defaults.ts";
export { POLICY_DEFINITIONS } from "./leave-policy-defaults.ts";
import { carryExpiryDateForYear, carryPosition } from "./leave-carry.ts";
import type { ActorContext, Employee, User } from "./types.ts";
import { SYSTEM_ACTOR } from "./types.ts";
import { EmployeeService } from "./employee-service.ts";
import type {
  LeavePolicy,
  LeaveTransaction,
  LeaveBalanceReport,
  LeaveTransactionType,
  LeaveRequest,
  LeaveRequestStatus,
  SickPayTier,
  SickPayTierBreakdown,
  EmployeeLeaveEntitlementOverride,
} from "./leave-types.ts";
import { differenceInCalendarDays, format, parseISO, isValid } from "date-fns";
import { leaveWorkingDates } from "./leave-working-days.ts";
import { NotificationService } from "./notification-service.ts";
import { getMasterDataRepository } from "./master-data.ts";
import { SettingsService } from "./settings-service.ts";
import { siteVisitLocalNow } from "./site-visit.ts";
import { leaveNoticeAssessment, validateLeaveNoticeException } from "./leave-notice.ts";
import { getLeaveEligibility, isOmaniNationality } from "./leave-eligibility.ts";
import { isSupervisorOptionalPosition } from "./executive-reporting.ts";

// Recognises the different labels a policy's approvalChain might use for the line-manager
// step, matching the same tolerance approveRequest already applies when locating that step.
function isManagerRoleName(role: string): boolean {
  return role === "Line Manager" || role === "Supervisor" || role === "Manager";
}

/** Leadership without a supervisor goes straight to HR, never to a generic manager queue. */
function hasHrOnlyExecutiveLeaveRoute(employee?: Employee | null): boolean {
  return Boolean(
    employee &&
    !employee.lineManagerId &&
    employee.status === "Active" &&
    employee.employmentConfirmationStatus === "Confirmed" &&
    isSupervisorOptionalPosition(employee.position),
  );
}

export class LeaveService {
  private policyRepo: LocalRepository<LeavePolicy>;
  private transactionRepo: LocalRepository<LeaveTransaction>;
  private requestRepo: LocalRepository<LeaveRequest>;
  private entitlementOverrideRepo: LocalRepository<EmployeeLeaveEntitlementOverride>;

  constructor() {
    const { storage, audit } = getApplicationDataServices();
    this.policyRepo = new LocalRepository<LeavePolicy>("leave_policies", storage, audit, {
      module: "hr",
      entityType: "leave_policy",
    });
    this.transactionRepo = new LocalRepository<LeaveTransaction>(
      "leave_transactions",
      storage,
      audit,
      { module: "hr", entityType: "leave_transaction" },
    );
    this.requestRepo = new LocalRepository<LeaveRequest>("leave_requests", storage, audit, {
      module: "hr",
      entityType: "leave_request",
    });
    this.entitlementOverrideRepo = new LocalRepository<EmployeeLeaveEntitlementOverride>(
      "leave_entitlement_overrides",
      storage,
      audit,
      { module: "hr", entityType: "leave_entitlement_override" },
    );

    this.ensureSeedData();
  }

  private async serverActor(context: ActorContext) {
    const users = getApplicationDataServices().storage.readCollection<User>("users");
    const actorEmail =
      context.actor.workspaceEmail ??
      users.find((user) => user.id === context.actor.userId)?.workspaceEmail;
    return {
      actorId: context.actor.userId,
      ...(actorEmail ? { actorEmail } : {}),
      activeRole: context.actor.activeRole ?? context.actor.roles[0] ?? "Employee",
    } as const;
  }

  /** PostgreSQL is authoritative; these collections are a read-only compatibility projection. */
  async hydrateCompatibilityCache(
    context: ActorContext,
    canCommit = () => true,
    signal?: AbortSignal,
  ): Promise<void> {
    if (typeof window === "undefined") return;
    const { storage } = getApplicationDataServices();
    const employees = storage.readCollection<Employee & { databaseId?: string }>("employees");
    const users = storage.readCollection<User & { databaseId?: string }>("users");
    const employeeIdMap = new Map(
      employees.filter((item) => item.databaseId).map((item) => [item.databaseId!, item.id]),
    );
    const userIdMap = new Map(
      users.filter((item) => item.databaseId).map((item) => [item.databaseId!, item.id]),
    );
    const { getLeaveSnapshotFn } = await import("../server-functions/leave.server.ts");
    const snapshot = await getLeaveSnapshotFn({
      data: { actor: await this.serverActor(context) },
      ...(signal ? { signal } : {}),
    });
    if (!canCommit()) return;
    const mapEmployee = (id: string) => employeeIdMap.get(id) ?? id;
    storage.writeCollection("leave_policies", snapshot.policies);
    storage.writeCollection(
      "leave_requests",
      snapshot.requests.map((request) => ({
        ...request,
        employeeId: mapEmployee(request.employeeId),
        ...(request.independentReviewerEmployeeId
          ? { independentReviewerEmployeeId: mapEmployee(request.independentReviewerEmployeeId) }
          : {}),
        ...(request.handoverContactId
          ? { handoverContactId: mapEmployee(request.handoverContactId) }
          : {}),
        chainApprovals: request.chainApprovals.map((step) => ({
          ...step,
          ...(step.approvedBy
            ? { approvedBy: userIdMap.get(step.approvedBy) ?? step.approvedBy }
            : {}),
        })),
      })),
    );
    storage.writeCollection(
      "leave_transactions",
      snapshot.transactions.map((transaction) => ({
        ...transaction,
        employeeId: mapEmployee(transaction.employeeId),
        actorUserId: transaction.actorUserId
          ? (userIdMap.get(transaction.actorUserId) ?? transaction.actorUserId)
          : null,
      })),
    );
    storage.writeCollection(
      "leave_entitlement_overrides",
      snapshot.entitlementOverrides.map((override) => ({
        ...override,
        employeeId: mapEmployee(override.employeeId),
      })),
    );
    storage.writeCollection(
      "leave_database_balances",
      snapshot.balances.map((balance) => ({
        ...balance,
        employeeId: mapEmployee(balance.employeeId),
      })),
    );
  }

  private denyAccess(
    action: string,
    entityId: string,
    reason: string,
    context: ActorContext,
  ): never {
    getApplicationDataServices().audit.record({
      context,
      action: "access-denied",
      module: "leave",
      entityType: "leave_request",
      entityId,
      reason: `${action}: ${reason}`,
      riskLevel: "High",
    });
    throw new Error(reason);
  }

  private requireOrganisationRead(context: ActorContext, action: string): void {
    const activeRole = context.actor.activeRole ?? context.actor.roles[0];
    if (activeRole && ["HR", "Super Admin"].includes(activeRole)) return;
    this.denyAccess(
      "Leave read denied",
      "all-leave-records",
      `You are not authorised to ${action}.`,
      context,
    );
  }

  private requireEmployeeRead(employeeId: string, context: ActorContext, action: string): void {
    const activeRole = context.actor.activeRole ?? context.actor.roles[0];
    if (context.actor.employeeId === employeeId) return;
    if (activeRole && ["HR", "Super Admin"].includes(activeRole)) return;
    if (
      context.actor.employeeId &&
      this.requestRepo
        .list()
        .some(
          (request) =>
            request.employeeId === employeeId &&
            request.independentReviewerEmployeeId === context.actor.employeeId &&
            request.status === "Pending HR",
        )
    )
      return;
    if (activeRole === "Line Manager" && context.actor.employeeId) {
      const employee = new EmployeeService().getById(employeeId, SYSTEM_CONTEXT);
      if (employee?.lineManagerId === context.actor.employeeId) return;
    }
    this.denyAccess(
      "Leave read denied",
      employeeId,
      `You are not authorised to ${action}.`,
      context,
    );
  }

  async getAttachmentBlob(
    requestId: string,
    context: ActorContext,
  ): Promise<{ blob: Blob; fileName: string }> {
    const req = this.requestRepo.getById(requestId);
    if (!req) throw new Error("Request not found");
    if (!req.attachmentFileId) throw new Error("This request has no supporting attachment.");

    const isOwner = context.actor.employeeId === req.employeeId;
    const isHrOrAdmin =
      context.actor.activeRole === "HR" || context.actor.activeRole === "Super Admin";
    const employee = new EmployeeService().getById(req.employeeId, SYSTEM_CONTEXT);
    const isLineManager =
      Boolean(context.actor.employeeId) && employee?.lineManagerId === context.actor.employeeId;
    const isSpecialReviewer =
      req.status === "Pending HR" &&
      Boolean(context.actor.employeeId) &&
      (req.independentReviewerEmployeeId === context.actor.employeeId ||
        req.policySnapshot.specialRequest?.countryManagerEmployeeId === context.actor.employeeId ||
        req.policySnapshot.noticeException?.countryManagerEmployeeId === context.actor.employeeId);

    if (!isOwner && !isHrOrAdmin && !isLineManager && !isSpecialReviewer) {
      this.denyAccess(
        "Leave attachment access denied",
        req.id,
        "You are not authorised to view this employee's leave attachment.",
        context,
      );
    }

    if (typeof window !== "undefined") {
      const { readLeaveAttachmentFn } = await import("../server-functions/leave.server.ts");
      const result = await readLeaveAttachmentFn({
        data: { actor: await this.serverActor(context), requestId },
      });
      return {
        blob: new Blob([Uint8Array.from(result.bytes)], { type: result.metadata.mimeType }),
        fileName: result.metadata.name,
      };
    }
    const { files } = getApplicationDataServices();
    const [metadata, blob] = await Promise.all([
      files.getMetadata(req.attachmentFileId),
      files.getBlob(req.attachmentFileId),
    ]);
    if (!metadata || !blob) throw new Error("The supporting file could not be found.");

    getApplicationDataServices().audit.record({
      context,
      action: "leave_attachment_accessed",
      module: "leave",
      entityType: "leave_request",
      entityId: req.id,
      reason: `Viewed supporting attachment for leave request ${req.id}.`,
      riskLevel: "Medium",
    });

    return { blob, fileName: metadata.name ?? "attachment" };
  }

  private ensureSeedData() {
    // Production must never manufacture policies or balances in the browser. In particular,
    // imported history policies must not be mistaken for the active leave catalogue.
    if (typeof window !== "undefined" && import.meta.env?.PROD) return;

    const systemActor: ActorContext = {
      actor: { userId: "system", displayName: "System Initialization", roles: ["Super Admin"] },
    };

    const existingPolicies = this.policyRepo.list({ includeArchived: true });
    for (const definition of POLICY_DEFINITIONS) {
      const existing = existingPolicies.find(
        (policy) =>
          policy.code === definition.code ||
          policy.type === definition.type ||
          policy.name === definition.name,
      );

      if (!existing) {
        this.policyRepo.create({ ...definition }, systemActor);
        continue;
      }

      // Policies created by older browser schemas did not contain the newer
      // eligibility and visibility fields. Preserve every HR-edited value and
      // only fill fields that did not exist at the time the record was saved.
      const backfill: Partial<LeavePolicy> = {};
      for (const [key, value] of Object.entries(definition)) {
        const policyKey = key as keyof LeavePolicy;
        if (existing[policyKey] === undefined) {
          (backfill as Record<string, unknown>)[key] = structuredClone(value);
        }
      }

      if (definition.noticeRules && existing.noticeRules) {
        const noticeRules = {
          ...definition.noticeRules,
          ...existing.noticeRules,
        };
        if (JSON.stringify(noticeRules) !== JSON.stringify(existing.noticeRules)) {
          backfill.noticeRules = noticeRules;
        }
      }

      if (Object.keys(backfill).length > 0) {
        this.policyRepo.update(existing.id, backfill, {
          ...systemActor,
          reason: `Completed missing fields on the saved ${existing.name} policy`,
        });
      }
    }

    const policies = this.policyRepo.list();

    const transactions = this.transactionRepo.list();
    const wasFreshLeaveLedger = transactions.length === 0;
    const empService = new EmployeeService();
    const employees = empService
      .getEmployees(SYSTEM_CONTEXT)
      .filter((employee) => !["Inactive", "Archived"].includes(employee.status));
    const now = new Date().toISOString();
    const currentYear = new Date(now).getFullYear();

    // Reconcile each employee/policy pair independently. Previously this ran
    // only when the whole ledger was empty, which left employees added later
    // with no entitlement at all.
    for (const emp of employees) {
      for (const policy of policies) {
        if (policy.scope !== "Annual" || !policy.isEnabled) continue;
        if (!this.isEmployeeEligibleForPolicy(emp, policy)) continue;

        const alreadyGranted = this.transactionRepo
          .list()
          .some(
            (transaction) =>
              transaction.employeeId === emp.id &&
              transaction.policyId === policy.id &&
              transaction.transactionType === "Entitlement" &&
              new Date(transaction.date).getFullYear() === currentYear,
          );
        if (alreadyGranted) continue;

        this.transactionRepo.create(
          {
            employeeId: emp.id,
            policyId: policy.id,
            date: now,
            transactionType: "Entitlement",
            days: policy.baseEntitlementDays,
            reason: `${currentYear} ${policy.name} entitlement granted under VIA leave policy.`,
            actorUserId: "system",
          },
          systemActor,
        );
      }
    }

    if (wasFreshLeaveLedger) {
      // One realistic in-flight demo request so the HR and manager attention queues
      // have something genuine to show, rather than reading empty on a fresh install.
      const annualPolicy = policies.find((p) => p.type === "Annual");
      const omar = employees.find((e) => e.id === "employee-omar");
      if (annualPolicy && omar) {
        const start = new Date();
        start.setDate(start.getDate() + 10);
        const end = new Date(start);
        end.setDate(end.getDate() + 2);

        this.requestRepo.create(
          {
            employeeId: omar.id,
            policyId: annualPolicy.id,
            startDate: start.toISOString().slice(0, 10),
            endDate: end.toISOString().slice(0, 10),
            isHalfDay: false,
            workingDaysRequested: 3,
            reason: "Family travel",
            status: "Pending Line Manager",
            chainApprovals: [
              { role: "Line Manager", status: "Pending" },
              { role: "HR", status: "Pending" },
            ],
            policySnapshot: {
              name: annualPolicy.name,
              type: annualPolicy.type,
              isPaid: annualPolicy.isPaid,
              baseEntitlementDays: annualPolicy.baseEntitlementDays,
              accrualMode: annualPolicy.accrualMode,
            },
          },
          systemActor,
        );
      }
    }

    this.migrateLegacyAnnualPolicy(systemActor);
  }

  private migrateLegacyAnnualPolicy(context: ActorContext): void {
    const annualPolicy = this.policyRepo.list().find((policy) => policy.type === "Annual");
    if (
      !annualPolicy ||
      annualPolicy.baseEntitlementDays !== 25 ||
      annualPolicy.updatedBy !== "system"
    ) {
      return;
    }

    this.updatePolicy(
      annualPolicy.id,
      {
        baseEntitlementDays: 30,
        noticeRules: {
          enabled: true,
          shortLeaveMaxDays: 5,
          shortLeaveNoticeDays: 14,
          longLeaveNoticeDays: 60,
        },
      },
      {
        ...context,
        reason: "Legacy demo allowance aligned with the approved VIA annual leave policy",
      },
    );
  }

  isEmployeeEligibleForPolicy(employee: Employee, policy: LeavePolicy): boolean {
    const eligibility = getLeaveEligibility(policy);

    if (eligibility.genderRestriction) {
      if (employee.gender !== eligibility.genderRestriction) return false;
    }

    if (eligibility.omaniOnly) {
      if (!isOmaniNationality(employee.nationality)) return false;
    }

    // Minimum-service rules affect the first permissible leave date. Keep the policy visible so
    // employees can understand their future entitlement and plan ahead.

    return true;
  }

  getEligiblePolicies(employeeId: string, context: ActorContext): LeavePolicy[] {
    this.requireEmployeeRead(employeeId, context, "view this employee's leave eligibility");
    const empService = new EmployeeService();
    const employee = empService.getById(employeeId, SYSTEM_CONTEXT);
    const policies = this.getPolicies();

    if (!employee) {
      return [];
    }

    return policies.filter((p) => p.isEnabled && this.isEmployeeEligibleForPolicy(employee, p));
  }

  getPolicies(): LeavePolicy[] {
    return this.policyRepo
      .list()
      .map((policy) => ({ ...policy, eligibility: getLeaveEligibility(policy) }));
  }

  async updatePolicyAsync(policy: LeavePolicy, context: ActorContext): Promise<LeavePolicy> {
    if (typeof window === "undefined") return this.updatePolicy(policy.id, policy, context);
    const { updateLeavePolicyFn } = await import("../server-functions/leave.server.ts");
    await updateLeavePolicyFn({
      data: {
        actor: await this.serverActor(context),
        policyId: policy.id,
        policy: {
          recordVersion: policy.recordVersion,
          description: policy.description,
          isPaid: policy.isPaid,
          ...(policy.payTiers ? { payTiers: policy.payTiers } : {}),
          baseEntitlementDays: policy.baseEntitlementDays,
          accrualMode: policy.accrualMode,
          carryForwardLimit: policy.carryForwardLimit,
          allowNegativeBalance: policy.allowNegativeBalance,
          ...(policy.maxNegativeBalance !== undefined
            ? { maxNegativeBalance: policy.maxNegativeBalance }
            : {}),
          requiresAttachment: policy.requiresAttachment,
          requiresHandoverContact: policy.requiresHandoverContact,
          countsTowardGratuity: policy.countsTowardGratuity,
          ...(policy.eligibility ? { eligibility: policy.eligibility } : {}),
          approvalChain: ["Line Manager", "HR"],
          ...(policy.noticeRules ? { noticeRules: policy.noticeRules } : {}),
          isEnabled: policy.isEnabled,
          consumesBalance: policy.consumesBalance,
        },
      },
    });
    await this.hydrateCompatibilityCache(context);
    const updated = this.policyRepo.getById(policy.id);
    if (!updated) throw new Error("The leave policy was saved but could not be reloaded.");
    return updated;
  }

  updatePolicy(id: string, updates: Partial<LeavePolicy>, context: ActorContext): LeavePolicy {
    const activeRole = context.actor.activeRole ?? context.actor.roles[0];
    if (activeRole !== "HR" && activeRole !== "Super Admin") {
      getApplicationDataServices().audit.record({
        context,
        action: "leave_policy_access_denied",
        module: "leave",
        entityType: "leave_policy",
        entityId: id,
        reason: "Only HR or Super Admin may change organisation-wide leave policy.",
        riskLevel: "High",
      });
      throw new Error("Your active role is not authorised to change leave policy.");
    }

    const current = this.policyRepo.getById(id);
    if (!current) throw new Error("Leave policy was not found.");

    const candidate = { ...current, ...updates };
    candidate.eligibility = getLeaveEligibility(candidate);
    if (!candidate.name.trim() || !candidate.code.trim() || !candidate.description.trim()) {
      throw new Error("Policy name, code and explanation are required.");
    }
    if (!Number.isFinite(candidate.baseEntitlementDays) || candidate.baseEntitlementDays < 0) {
      throw new Error("Base entitlement days must be zero or greater.");
    }
    if (!Number.isFinite(candidate.carryForwardLimit) || candidate.carryForwardLimit < 0) {
      throw new Error("Carry-forward days must be zero or greater.");
    }
    if (
      !["Upfront", "Monthly", "Per Pay Period", "Not Applicable"].includes(candidate.accrualMode)
    ) {
      throw new Error("Select a valid balance method.");
    }
    if (candidate.allowNegativeBalance) {
      if (
        !Number.isFinite(candidate.maxNegativeBalance) ||
        (candidate.maxNegativeBalance ?? 0) <= 0
      ) {
        throw new Error("Enter the maximum number of advance leave days allowed.");
      }
    } else {
      candidate.maxNegativeBalance = undefined;
    }
    if (
      candidate.eligibility?.minimumServiceMonths !== undefined &&
      (!Number.isInteger(candidate.eligibility.minimumServiceMonths) ||
        candidate.eligibility.minimumServiceMonths < 0)
    ) {
      throw new Error("Minimum service must be a whole number of months.");
    }
    if (
      candidate.approvalChain.length !== 2 ||
      candidate.approvalChain[0] !== "Line Manager" ||
      candidate.approvalChain[1] !== "HR"
    ) {
      throw new Error("Leave approval must follow Supervisor, then HR.");
    }
    if (candidate.noticeRules?.enabled) {
      const noticeValues = [
        candidate.noticeRules.shortLeaveMaxDays,
        candidate.noticeRules.shortLeaveNoticeDays,
        candidate.noticeRules.longLeaveNoticeDays,
      ];
      if (noticeValues.some((value) => !Number.isInteger(value) || value < 0)) {
        throw new Error("Notice rules must use whole numbers of zero or greater.");
      }
      if (candidate.noticeRules.longLeaveNoticeDays < candidate.noticeRules.shortLeaveNoticeDays) {
        throw new Error("Long leave notice cannot be shorter than short leave notice.");
      }
    }
    if (candidate.payTiers?.length) {
      const tiers = [...candidate.payTiers].sort((a, b) => a.fromDay - b.fromDay);
      tiers.forEach((tier, index) => {
        if (
          !Number.isInteger(tier.fromDay) ||
          !Number.isInteger(tier.toDay) ||
          tier.fromDay < 1 ||
          tier.toDay < tier.fromDay ||
          !Number.isFinite(tier.payPercentage) ||
          tier.payPercentage < 0 ||
          tier.payPercentage > 100
        ) {
          throw new Error("Sick pay tiers must contain valid day ranges and percentages.");
        }
        if (index > 0 && tiers[index - 1]!.toDay + 1 !== tier.fromDay) {
          throw new Error("Sick pay tiers must be continuous without overlapping or missing days.");
        }
      });
      candidate.payTiers = tiers;
    }

    if (
      updates.baseEntitlementDays !== undefined &&
      (!Number.isFinite(updates.baseEntitlementDays) || updates.baseEntitlementDays < 0)
    ) {
      throw new Error("Base entitlement days must be zero or greater.");
    }
    if (
      updates.carryForwardLimit !== undefined &&
      (!Number.isFinite(updates.carryForwardLimit) || updates.carryForwardLimit < 0)
    ) {
      throw new Error("Carry-forward days must be zero or greater.");
    }
    if (updates.isEnabled === false) {
      if (current.isStatutory) {
        const basis = current.legalBasis || "the Labour Law";
        throw new Error(`${current.name} is required by ${basis} and cannot be disabled.`);
      }
    }

    const { storage } = getApplicationDataServices();
    const snapshot = storage.createRawSnapshot();
    try {
      const updated = this.policyRepo.update(id, candidate, context);
      if (
        current.scope === "Annual" &&
        updated.scope === "Annual" &&
        current.baseEntitlementDays !== updated.baseEntitlementDays
      ) {
        this.applyCurrentYearEntitlementChange(current, updated, context);
      }
      return updated;
    } catch (error) {
      storage.restoreRawSnapshot(snapshot);
      throw error;
    }
  }

  private applyCurrentYearEntitlementChange(
    previous: LeavePolicy,
    updated: LeavePolicy,
    context: ActorContext,
  ): void {
    const delta = updated.baseEntitlementDays - previous.baseEntitlementDays;
    if (delta === 0) return;

    const currentYear = new Date().getFullYear();
    const employees = new EmployeeService()
      .getEmployees(SYSTEM_CONTEXT)
      .filter((employee) => !["Inactive", "Archived"].includes(employee.status));

    for (const employee of employees) {
      if (!this.isEmployeeEligibleForPolicy(employee, updated)) continue;

      const currentYearEntitlement = this.getTransactionsForEmployee(
        employee.id,
        updated.id,
        context,
      ).find(
        (transaction) =>
          transaction.transactionType === "Entitlement" &&
          new Date(transaction.date).getFullYear() === currentYear,
      );

      if (!currentYearEntitlement) {
        this.recordTransaction(
          {
            employeeId: employee.id,
            policyId: updated.id,
            date: new Date().toISOString(),
            transactionType: "Entitlement",
            days: updated.baseEntitlementDays,
            reason: `${currentYear} entitlement created from the updated ${updated.name} policy.`,
          },
          { ...context, reason: `${updated.name} entitlement applied to all eligible staff` },
        );
        continue;
      }

      this.recordTransaction(
        {
          employeeId: employee.id,
          policyId: updated.id,
          date: new Date().toISOString(),
          transactionType: "Manual Adjustment",
          days: delta,
          reason: `HR updated the ${currentYear} ${updated.name} entitlement from ${previous.baseEntitlementDays} to ${updated.baseEntitlementDays} days.`,
        },
        { ...context, reason: `${updated.name} entitlement applied to all eligible staff` },
      );
    }
  }

  getTransactionsForEmployee(
    employeeId: string,
    policyId: string | undefined,
    context: ActorContext,
  ): LeaveTransaction[] {
    this.requireEmployeeRead(employeeId, context, "view this employee's leave balance activity");
    const list = this.transactionRepo.list().filter((t) => t.employeeId === employeeId);
    if (policyId) return list.filter((t) => t.policyId === policyId);
    return list;
  }

  getAllRequests(context: ActorContext): LeaveRequest[] {
    this.requireOrganisationRead(context, "view all leave requests");
    return this.requestRepo.list();
  }

  getPayrollLeaveRequests(context: ActorContext): LeaveRequest[] {
    if (context.actor.activeRole !== "Accounts" && context.actor.activeRole !== "Super Admin") {
      this.denyAccess(
        "Payroll leave read denied",
        "payroll-leave-records",
        "Only Accounts or Super Admin can view payroll leave inputs.",
        context,
      );
    }
    return this.requestRepo
      .list()
      .filter((request) => request.status === "Approved" || request.status === "Taken")
      .map((request) => {
        const payrollPolicySnapshot = { ...request.policySnapshot };
        delete payrollPolicySnapshot.noticeException;
        if (payrollPolicySnapshot.specialRequest)
          payrollPolicySnapshot.specialRequest = {
            ...payrollPolicySnapshot.specialRequest,
            reason: "Special leave approved",
          };
        const safeRequest = {
          ...request,
          reason: "Not included in payroll",
          policySnapshot: payrollPolicySnapshot,
        };
        delete safeRequest.attachmentFileId;
        delete safeRequest.handoverContactId;
        return safeRequest;
      });
  }

  getRequests(context: ActorContext): LeaveRequest[] {
    if (["HR", "Super Admin"].includes(context.actor.activeRole ?? "")) {
      return this.requestRepo.list().map((request) => this.presentRequest(request));
    }
    if (context.actor.activeRole === "Accounts") return this.getPayrollLeaveRequests(context);
    if (context.actor.activeRole === "Line Manager" && context.actor.employeeId) {
      const reportIds = new Set(
        new EmployeeService()
          .getEmployees(SYSTEM_CONTEXT)
          .filter((employee) => employee.lineManagerId === context.actor.employeeId)
          .map((employee) => employee.id),
      );
      return this.requestRepo
        .list()
        .filter(
          (request) =>
            request.employeeId === context.actor.employeeId ||
            request.independentReviewerEmployeeId === context.actor.employeeId ||
            reportIds.has(request.employeeId) ||
            (request.status === "Pending HR" &&
              (request.policySnapshot.specialRequest?.countryManagerEmployeeId ===
                context.actor.employeeId ||
                request.policySnapshot.noticeException?.countryManagerEmployeeId ===
                  context.actor.employeeId)),
        )
        .map((request) => this.presentRequest(request));
    }
    return context.actor.employeeId
      ? this.requestRepo
          .list()
          .filter(
            (request) =>
              request.employeeId === context.actor.employeeId ||
              request.independentReviewerEmployeeId === context.actor.employeeId,
          )
          .map((request) => this.presentRequest(request))
      : [];
  }

  getLeaveRequestsForEmployee(employeeId: string, context: ActorContext): LeaveRequest[] {
    this.requireEmployeeRead(employeeId, context, "view this employee's leave requests");
    return this.requestRepo
      .list()
      .filter((r) => r.employeeId === employeeId)
      .map((request) => this.presentRequest(request));
  }

  private presentRequest(request: LeaveRequest): LeaveRequest {
    const today = new Date().toISOString().slice(0, 10);
    return request.status === "Approved" && request.endDate < today
      ? { ...request, status: "Taken" }
      : request;
  }

  getPendingRequestsForManager(context: ActorContext): LeaveRequest[] {
    if (
      !context.actor.employeeId ||
      (context.actor.activeRole !== "Line Manager" &&
        context.actor.activeRole !== "HR" &&
        context.actor.activeRole !== "Super Admin" &&
        !context.actor.roles.includes("Line Manager"))
    ) {
      this.denyAccess(
        "Manager leave queue denied",
        "manager-queue",
        "Only a line manager can view their direct-report leave queue.",
        context,
      );
    }
    const empService = new EmployeeService();
    const allEmployees = empService.getEmployees(SYSTEM_CONTEXT);

    // Find employees who report directly to this manager
    const directReports = allEmployees.filter((e) => e.lineManagerId === context.actor.employeeId);
    const reportIds = new Set(directReports.map((e) => e.id));

    return this.requestRepo
      .list()
      .filter(
        (r) =>
          (r.status === "Pending Line Manager" || r.status === "Amendment Pending Line Manager") &&
          reportIds.has(r.employeeId),
      );
  }

  getPendingRequestsForCountryManager(context: ActorContext): LeaveRequest[] {
    const employeeId = context.actor.employeeId;
    if (!employeeId || context.actor.activeRole === "Super Admin") return [];
    return this.requestRepo
      .list()
      .filter(
        (request) =>
          request.status === "Pending HR" &&
          request.employeeId !== employeeId &&
          (request.policySnapshot.specialRequest?.countryManagerEmployeeId === employeeId ||
            request.policySnapshot.noticeException?.countryManagerEmployeeId === employeeId) &&
          request.chainApprovals.some(
            (step) => step.role === "Country Manager" && step.status === "Pending",
          ),
      )
      .map((request) => this.presentRequest(request));
  }

  getPendingRequestsForIndependentReviewer(context: ActorContext): LeaveRequest[] {
    const employeeId = context.actor.employeeId;
    if (!employeeId || context.actor.activeRole === "Super Admin") return [];
    return this.requestRepo
      .list()
      .filter(
        (request) =>
          ["Pending HR", "Amendment Pending HR", "Cancellation Pending"].includes(request.status) &&
          request.employeeId !== employeeId &&
          request.independentReviewerEmployeeId === employeeId &&
          (request.status !== "Pending HR" ||
            request.chainApprovals.some((step) => step.role === "HR" && step.status === "Pending")),
      )
      .map((request) => this.presentRequest(request));
  }

  getPendingRequestsForHr(context: ActorContext): LeaveRequest[] {
    if (context.actor.activeRole !== "HR" && context.actor.activeRole !== "Super Admin") {
      this.denyAccess(
        "HR leave queue denied",
        "hr-queue",
        "Only HR or Super Admin can view the final leave queue.",
        context,
      );
    }
    return this.requestRepo
      .list()
      .filter(
        (r) =>
          (!r.independentReviewerEmployeeId ||
            r.independentReviewerEmployeeId === context.actor.employeeId) &&
          ((r.status === "Pending HR" &&
            !(
              r.policySnapshot.specialRequest &&
              (context.actor.activeRole !== "HR" ||
                r.chainApprovals.some(
                  (step) => step.role === "Country Manager" && step.status === "Pending",
                ))
            ) &&
            !(
              r.policySnapshot.noticeException &&
              !r.chainApprovals.some((step) => step.role === "HR" && step.status === "Pending")
            )) ||
            r.status === "Pending Super Admin" ||
            r.status === "Cancellation Pending" ||
            r.status === "Amendment Pending Line Manager" ||
            r.status === "Amendment Pending HR"),
      );
  }

  /** Compatibility alias for older dashboard code and browser records. */
  getPendingRequestsForSuperAdmin(context: ActorContext): LeaveRequest[] {
    return this.getPendingRequestsForHr(context);
  }

  getTeamOverlaps(
    departmentId: string,
    startDate: string,
    endDate: string,
    context: ActorContext,
  ): LeaveRequest[] {
    if (!["Line Manager", "HR", "Super Admin"].includes(context.actor.activeRole ?? "")) {
      this.denyAccess(
        "Team leave overlap denied",
        departmentId,
        "You are not authorised to view team leave overlaps.",
        context,
      );
    }
    const start = parseISO(startDate);
    const end = parseISO(endDate);

    const empService = new EmployeeService();
    const allEmployees = empService.getEmployees(SYSTEM_CONTEXT);
    const deptEmployees = new Set(
      allEmployees
        .filter(
          (employee) =>
            employee.department === departmentId &&
            (context.actor.activeRole !== "Line Manager" ||
              employee.lineManagerId === context.actor.employeeId),
        )
        .map((e) => e.id),
    );

    return this.requestRepo.list().filter((r) => {
      if (!deptEmployees.has(r.employeeId)) return false;
      if (
        r.status !== "Approved" &&
        r.status !== "Pending Line Manager" &&
        r.status !== "Pending HR" &&
        r.status !== "Pending Super Admin" &&
        r.status !== "Amendment Pending Line Manager" &&
        r.status !== "Amendment Pending HR"
      )
        return false;

      const rStart = parseISO(r.startDate);
      const rEnd = parseISO(r.endDate);

      // A day later corrected from leave to office work is no longer a team absence.
      if (Array.isArray(r.policySnapshot.workingDates)) {
        const first = format(start, "yyyy-MM-dd");
        const last = format(end, "yyyy-MM-dd");
        return r.policySnapshot.workingDates.some((day) => day >= first && day <= last);
      }
      return start <= rEnd && end >= rStart;
    });
  }

  async decideRequestAsync(
    requestId: string,
    decision: "approve" | "decline",
    reason: string | undefined,
    context: ActorContext,
    specialAllocation?: {
      allocations: Array<{ policyId: string; leaveYear: number; days: number }>;
      remainingPay: "Paid" | "Unpaid";
    },
    onBehalf?: { recordVersion: number },
  ): Promise<LeaveRequest> {
    if (typeof window === "undefined") {
      if (specialAllocation || onBehalf)
        throw new Error("Special and delegated leave decisions require PostgreSQL.");
      return decision === "approve"
        ? this.approveRequest(requestId, context)
        : this.rejectRequest(requestId, reason ?? "", context);
    }
    const { decideLeaveRequestFn } = await import("../server-functions/leave.server.ts");
    await decideLeaveRequestFn({
      data: {
        actor: await this.serverActor(context),
        requestId,
        decision,
        ...(reason?.trim() ? { reason: reason.trim() } : {}),
        ...(specialAllocation ? { specialAllocation } : {}),
        ...(onBehalf ? { onBehalf } : {}),
      },
    });
    await this.hydrateCompatibilityCache(context);
    const updated = this.requestRepo.getById(requestId);
    if (!updated) throw new Error("Leave was updated but could not be reloaded.");
    return updated;
  }

  approveRequest(requestId: string, context: ActorContext): LeaveRequest {
    if (context.actor.activeRole === "Super Admin")
      throw new Error("Switch to your assigned HR or Line Manager role to decide leave.");
    const req = this.requestRepo.getById(requestId);
    if (!req) throw new Error("Request not found");
    const independentReviewer = Boolean(
      req.independentReviewerEmployeeId &&
      req.independentReviewerEmployeeId === context.actor.employeeId &&
      context.actor.employeeId !== req.employeeId &&
      context.actor.userId,
    );
    if (req.independentReviewerEmployeeId && !independentReviewer)
      throw new Error("Only the assigned independent reviewer can decide this leave request.");
    if (independentReviewer && req.policySnapshot.specialRequest)
      throw new Error("Special leave allocation must be completed in the live application.");

    if (req.status !== "Cancellation Pending") {
      const policy = this.policyRepo.getById(req.policyId);
      const employee = new EmployeeService().getById(req.employeeId, SYSTEM_CONTEXT);
      if (
        policy &&
        getLeaveEligibility(policy).omaniOnly &&
        !isOmaniNationality(employee?.nationality)
      ) {
        throw new Error(
          `${policy.name} is available only to Omani employees. Ask HR to confirm the employee's nationality.`,
        );
      }
    }

    if (req.status === "Amendment Pending Line Manager" || req.status === "Amendment Pending HR") {
      return this.approveAmendment(req, context);
    }

    if (
      req.status === "Pending HR" &&
      req.policySnapshot.specialRequest &&
      req.chainApprovals.some(
        (item) => item.role === "Country Manager" && item.status === "Pending",
      )
    ) {
      if (
        context.actor.employeeId === req.employeeId ||
        context.actor.employeeId !== req.policySnapshot.specialRequest.countryManagerEmployeeId
      )
        throw new Error("You are not the assigned Country Manager for this request.");
      const step = req.chainApprovals.find(
        (item) => item.role === "Country Manager" && item.status === "Pending",
      )!;
      step.status = "Approved";
      step.approvedBy = context.actor.userId;
      step.date = new Date().toISOString();
      const updated = this.requestRepo.update(req.id, req, context);
      this.notifySubmission(updated, context);
      return updated;
    }

    if (req.status === "Pending HR" && req.policySnapshot.noticeException && !independentReviewer) {
      if (context.actor.employeeId === req.employeeId)
        throw new Error("You cannot approve your own leave request.");
      const role =
        context.actor.employeeId === req.policySnapshot.noticeException.countryManagerEmployeeId
          ? "Country Manager"
          : context.actor.activeRole === "HR"
            ? "HR"
            : null;
      const step = req.chainApprovals.find((item) => item.role === role);
      if (!step || step.status !== "Pending")
        throw new Error("You are not a pending special approver for this request.");
      step.status = "Approved";
      step.approvedBy = context.actor.userId;
      step.date = new Date().toISOString();
      if (
        req.chainApprovals.some((item) => item.role !== "Line Manager" && item.status === "Pending")
      ) {
        return this.requestRepo.update(req.id, req, context);
      }
      req.status = "Pending Line Manager";
      const updated = this.requestRepo.update(req.id, req, context);
      this.notifySubmission(updated, context);
      return updated;
    }

    if (req.status === "Pending Line Manager") {
      if (context.actor.employeeId === req.employeeId)
        throw new Error("You cannot approve your own leave request.");
      const employee = new EmployeeService().getById(req.employeeId, SYSTEM_CONTEXT);
      const isAssignedManager =
        Boolean(context.actor.employeeId) && employee?.lineManagerId === context.actor.employeeId;
      const isRecoveryApprover = ["HR", "Super Admin"].includes(context.actor.activeRole ?? "");
      if (!isAssignedManager && !isRecoveryApprover) {
        this.denyAccess(
          "Leave approval denied",
          req.id,
          "Only the employee’s assigned line manager can complete this approval.",
          context,
        );
      }
      if (isRecoveryApprover && !isAssignedManager && (context.reason?.trim().length ?? 0) < 5) {
        throw new Error("Enter a reason for completing the unavailable supervisor's review.");
      }
      // Update chain
      const step = req.chainApprovals.find(
        (c) => c.role === "Supervisor" || c.role === "Line Manager" || c.role === "Manager",
      );
      if (step) {
        step.status = "Approved";
        step.approvedBy = context.actor.userId;
        step.date = new Date().toISOString();
      }

      if (
        step &&
        context.actor.activeRole === "HR" &&
        isAssignedManager &&
        !req.policySnapshot.noticeException &&
        !req.policySnapshot.specialRequest &&
        req.chainApprovals.every(
          (item) => item.status !== "Pending" || ["HR", "Super Admin"].includes(item.role),
        )
      ) {
        req.chainApprovals = req.chainApprovals.filter(
          (item) => !(item.status === "Pending" && ["HR", "Super Admin"].includes(item.role)),
        );
      }

      // Honor the policy's configured approval chain: only move to an HR step if one is
      // actually next in this request's chain (some policies are manager-only, single-step
      // approvals) - otherwise this manager approval is the final decision.
      const hasRemainingHrStep = req.chainApprovals.some(
        (c) => (c.role === "HR" || c.role === "Super Admin") && c.status === "Pending",
      );
      if (hasRemainingHrStep) {
        req.status = "Pending HR";
        const advancedReq = this.requestRepo.update(req.id, req, context);
        this.notifySubmission(advancedReq, context);
        return advancedReq;
      }

      req.status = "Approved";
      const updatedReq = this.requestRepo.update(req.id, req, context);
      this.finalizeApprovedLeave(updatedReq, context);
      return updatedReq;
    }

    if (req.status === "Pending HR" || req.status === "Pending Super Admin") {
      if (context.actor.activeRole !== "HR" && !independentReviewer) {
        this.denyAccess(
          "Final leave approval denied",
          req.id,
          "Only HR can complete final leave approval.",
          context,
        );
      }
      if (context.actor.employeeId === req.employeeId) {
        this.denyAccess(
          "Final leave approval denied",
          req.id,
          "You cannot approve your own leave request.",
          context,
        );
      }
      req.status = "Approved";
      // Update chain
      const step = req.chainApprovals.find((c) => c.role === "HR" || c.role === "Super Admin");
      if (step) {
        step.status = "Approved";
        step.approvedBy = context.actor.userId;
        step.date = new Date().toISOString();
      }

      const updatedReq = this.requestRepo.update(req.id, req, context);
      this.finalizeApprovedLeave(updatedReq, context);
      return updatedReq;
    }

    if (req.status === "Cancellation Pending") {
      if (context.actor.activeRole !== "HR" && !independentReviewer) {
        this.denyAccess(
          "Leave cancellation approval denied",
          req.id,
          "Only HR can approve a leave cancellation.",
          context,
        );
      }
      if (context.actor.employeeId === req.employeeId) {
        this.denyAccess(
          "Leave cancellation approval denied",
          req.id,
          "You cannot approve your own leave cancellation.",
          context,
        );
      }
      req.status = "Cancellation Approved";
      const updatedReq = this.requestRepo.update(req.id, req, context);

      // Restore ledger balance
      this.recordTransaction(
        {
          employeeId: req.employeeId,
          policyId: req.policyId,
          transactionType: "Cancellation Restoration",
          days: req.workingDaysRequested, // positive addition
          reason: `Cancellation approved: ${req.cancellationReason || "No reason provided"}`,
          referenceId: req.id,
        },
        context,
      );

      return updatedReq;
    }

    throw new Error("Cannot approve request in its current state.");
  }

  rejectRequest(requestId: string, reason: string, context: ActorContext): LeaveRequest {
    if (context.actor.activeRole === "Super Admin")
      throw new Error("Switch to your assigned HR or Line Manager role to decide leave.");
    const req = this.requestRepo.getById(requestId);
    if (!req) throw new Error("Request not found");
    const independentReviewer = Boolean(
      req.independentReviewerEmployeeId &&
      req.independentReviewerEmployeeId === context.actor.employeeId &&
      context.actor.employeeId !== req.employeeId &&
      context.actor.userId,
    );
    if (req.independentReviewerEmployeeId && !independentReviewer)
      throw new Error("Only the assigned independent reviewer can decide this leave request.");

    if (req.status === "Amendment Pending Line Manager" || req.status === "Amendment Pending HR") {
      return this.rejectAmendment(req, reason, context);
    }

    if (
      req.status === "Pending HR" &&
      req.policySnapshot.specialRequest &&
      req.chainApprovals.some(
        (item) => item.role === "Country Manager" && item.status === "Pending",
      )
    ) {
      if (
        context.actor.employeeId === req.employeeId ||
        context.actor.employeeId !== req.policySnapshot.specialRequest.countryManagerEmployeeId
      )
        throw new Error("You are not the assigned Country Manager for this request.");
      if (reason.trim().length < 3) throw new Error("A reason is required to reject a request.");
      const step = req.chainApprovals.find(
        (item) => item.role === "Country Manager" && item.status === "Pending",
      )!;
      step.status = "Declined";
      step.approvedBy = context.actor.userId;
      step.date = new Date().toISOString();
      req.status = "Declined";
      req.refusalReason = reason.trim();
      return this.requestRepo.update(req.id, req, context);
    }

    if (req.status === "Pending HR" && req.policySnapshot.noticeException && !independentReviewer) {
      if (context.actor.employeeId === req.employeeId)
        throw new Error("You cannot decide your own leave request.");
      const role =
        context.actor.employeeId === req.policySnapshot.noticeException.countryManagerEmployeeId
          ? "Country Manager"
          : context.actor.activeRole === "HR"
            ? "HR"
            : null;
      const step = req.chainApprovals.find((item) => item.role === role);
      if (!step || step.status !== "Pending")
        throw new Error("You are not a pending special approver for this request.");
      if (reason.trim().length < 3) throw new Error("A reason is required to reject a request.");
      step.status = "Declined";
      step.approvedBy = context.actor.userId;
      step.date = new Date().toISOString();
      req.status = "Declined";
      req.refusalReason = reason.trim();
      return this.requestRepo.update(req.id, req, context);
    }

    if (req.status === "Pending Line Manager") {
      const employee = new EmployeeService().getById(req.employeeId, SYSTEM_CONTEXT);
      const isAssignedManager =
        Boolean(context.actor.employeeId) && employee?.lineManagerId === context.actor.employeeId;
      const isRecoveryApprover = ["HR", "Super Admin"].includes(context.actor.activeRole ?? "");
      if (!isAssignedManager && !isRecoveryApprover) {
        this.denyAccess(
          "Leave rejection denied",
          req.id,
          "Only the employee’s assigned line manager can decline this request at this stage.",
          context,
        );
      }
      if (isRecoveryApprover && !isAssignedManager && (context.reason?.trim().length ?? 0) < 5) {
        throw new Error("Enter a reason for completing the unavailable supervisor's review.");
      }
    } else if (
      req.status === "Pending HR" ||
      req.status === "Pending Super Admin" ||
      req.status === "Cancellation Pending"
    ) {
      if (context.actor.activeRole !== "HR" && !independentReviewer) {
        this.denyAccess(
          "Final leave decision denied",
          req.id,
          "Only HR can make this final leave decision.",
          context,
        );
      }
      if (context.actor.employeeId === req.employeeId) {
        this.denyAccess(
          "Final leave decision denied",
          req.id,
          "You cannot decide your own leave request.",
          context,
        );
      }
    } else {
      throw new Error("This leave request is not awaiting a decision.");
    }

    if (!reason || reason.trim().length < 3) {
      throw new Error("A reason is required to reject a request.");
    }

    if (req.status === "Cancellation Pending") {
      // Denying a cancellation request means HR wants the original approved leave
      // to stand as-is. The original "Approved Leave" balance deduction transaction
      // must NOT be reversed or touched - the leave itself was never declined.
      req.status = "Approved";
      req.cancellationReason = `Cancellation request denied: ${reason}`;
      return this.requestRepo.update(req.id, req, context);
    }

    req.status = "Declined";
    // Find the currently pending step to mark declined
    const step = req.chainApprovals.find((c) => c.status === "Pending");
    if (step) {
      step.status = "Declined";
      step.approvedBy = context.actor.userId;
      step.date = new Date().toISOString();
    }

    req.refusalReason = reason;

    return this.requestRepo.update(req.id, req, context);
  }

  // Shared by both approval paths - a manager-only policy finalizing right after the line
  // manager's decision, and a policy whose chain continues on to HR - so the balance deduction
  // and notifications happen exactly once, wherever in the chain the request actually finishes.
  private finalizeApprovedLeave(req: LeaveRequest, context: ActorContext): void {
    this.recordTransaction(
      {
        employeeId: req.employeeId,
        policyId: req.policyId,
        transactionType: "Approved Leave",
        days: -req.workingDaysRequested, // deduction
        reason: req.reason,
        referenceId: req.id,
      },
      context,
    );

    // Notify the backstop if one is assigned
    if (req.handoverContactId) {
      const { storage, audit } = getApplicationDataServices();
      const notifService = new NotificationService(storage, audit);
      const empService = new EmployeeService();
      const requester = empService.getById(req.employeeId, SYSTEM_CONTEXT);
      const handoverUser = storage
        .readCollection<User>("users")
        .find((user) => user.employeeId === req.handoverContactId && user.status === "Active");
      if (handoverUser) {
        notifService.create(
          {
            recipientUserId: handoverUser.id,
            type: "Info",
            title: "Leave Backstop Assignment",
            message: `${requester?.legalName || "A colleague"} has an approved leave from ${new Date(req.startDate).toLocaleDateString()} to ${new Date(req.endDate).toLocaleDateString()}. You are listed as their covering colleague.`,
            priority: "High",
            status: "Unread",
            deduplicationKey: `leave-handover-${req.id}-${handoverUser.id}`,
          },
          context,
        );
      }
    }

    this.notifyApprovedLeave(req, context);
  }

  private notifyApprovedLeave(request: LeaveRequest, context: ActorContext): void {
    const { storage, notifications } = getApplicationDataServices();
    const employees = new EmployeeService().getEmployees(SYSTEM_CONTEXT);
    const requester = employees.find((employee) => employee.id === request.employeeId);
    if (!requester) return;
    const users = storage.readCollection<User>("users").filter((user) => user.status === "Active");
    const requesterUser = users.find((user) => user.employeeId === requester.id);
    if (requesterUser) {
      notifications.create(
        {
          recipientUserId: requesterUser.id,
          type: "Success",
          title: "Leave approved",
          message: `HR approved your leave from ${request.startDate} to ${request.endDate}.`,
          priority: "High",
          status: "Unread",
          deduplicationKey: `leave-approved-${request.id}`,
          link: {
            entityType: "leave-request",
            entityId: request.id,
            path: "/staff/me/leave-balances",
          },
        },
        context,
      );
    }

    const colleagueIds = new Set(
      employees
        .filter(
          (employee) =>
            employee.id !== requester.id &&
            employee.location === requester.location &&
            !["Inactive", "Archived"].includes(employee.status),
        )
        .map((employee) => employee.id),
    );
    for (const user of users) {
      if (!user.employeeId || !colleagueIds.has(user.employeeId)) continue;
      notifications.create(
        {
          recipientUserId: user.id,
          type: "Info",
          title: "Team availability update",
          message: `${requester.preferredName || requester.legalName} will be away from ${request.startDate} to ${request.endDate}.`,
          priority: "Normal",
          status: "Unread",
          deduplicationKey: `leave-office-${request.id}-${user.id}`,
          link: { entityType: "leave-request", entityId: request.id, path: "/staff" },
        },
        context,
      );
    }
  }

  calculateWorkingDays(startDate: string, endDate: string, isHalfDay: boolean): number {
    return this.calculateWorkingDates(startDate, endDate, isHalfDay).length * (isHalfDay ? 0.5 : 1);
  }

  calculateWorkingDates(startDate: string, endDate: string, isHalfDay: boolean): string[] {
    const settings = new SettingsService().getAppSettingsSync();
    const workingDaysOfWeek = settings.workingDays;
    const publicHolidayDates = new Set(
      getMasterDataRepository("publicHolidays")
        .list()
        .filter((holiday) => holiday.isActive)
        .map((holiday) => {
          const record = holiday as typeof holiday & { date?: string };
          if (record.date) return record.date;
          if (/^\d{4}-\d{2}-\d{2}$/.test(holiday.description ?? "")) {
            return holiday.description;
          }
          return holiday.name.match(/\d{4}-\d{2}-\d{2}/)?.[0];
        })
        .filter((date): date is string => Boolean(date)),
    );
    return leaveWorkingDates(
      startDate,
      endDate,
      publicHolidayDates,
      workingDaysOfWeek,
      isHalfDay,
      settings.leaveIncludesWeekends !== false,
    );
  }

  async submitLeaveRequest(
    payload: Partial<LeaveRequest> & {
      noticeExceptionReason?: string;
      specialRequestReason?: string;
    },
    context: ActorContext,
    attachment?: File,
  ): Promise<LeaveRequest> {
    if (!payload.employeeId || !payload.policyId || !payload.startDate || !payload.endDate) {
      throw new Error("Missing required fields for leave request.");
    }

    if (
      this.getPolicies().find((policy) => policy.id === payload.policyId)?.type !== "Annual" &&
      (payload.reason?.trim().length ?? 0) < 3 &&
      !payload.specialRequestReason
    ) {
      throw new Error("Explain the reason for this leave request.");
    }

    if (!context.actor.employeeId || context.actor.employeeId !== payload.employeeId) {
      this.denyAccess(
        "Leave request submission denied",
        payload.employeeId,
        "You can only submit a leave request for yourself.",
        context,
      );
    }

    if (typeof window !== "undefined") {
      const employees = getApplicationDataServices().storage.readCollection<
        Employee & { databaseId?: string }
      >("employees");
      const employeeById = new Map(employees.map((item) => [item.id, item]));
      const employee = employeeById.get(payload.employeeId);
      if (!employee?.databaseId)
        throw new Error("Your employee record is not linked to PostgreSQL.");
      const handover = payload.handoverContactId
        ? employeeById.get(payload.handoverContactId)
        : undefined;
      if (payload.handoverContactId && !handover?.databaseId)
        throw new Error("The covering colleague is not linked to PostgreSQL.");
      const { createLeaveRequestFn } = await import("../server-functions/leave.server.ts");
      const requestId = await createLeaveRequestFn({
        data: {
          actor: await this.serverActor(context),
          employeeId: employee.databaseId,
          policyId: payload.policyId,
          startDate: payload.startDate,
          endDate: payload.endDate,
          reason: payload.reason?.trim() || "",
          ...(payload.noticeExceptionReason
            ? { noticeExceptionReason: payload.noticeExceptionReason }
            : {}),
          ...(payload.specialRequestReason
            ? { specialRequestReason: payload.specialRequestReason }
            : {}),
          ...(payload.isHalfDay !== undefined ? { isHalfDay: payload.isHalfDay } : {}),
          ...(handover?.databaseId ? { handoverContactId: handover.databaseId } : {}),
          ...(attachment
            ? {
                attachment: {
                  fileName: attachment.name,
                  mimeType: attachment.type as "application/pdf" | "image/jpeg" | "image/png",
                  bytes: await encodeUploadFile(attachment),
                },
              }
            : {}),
        },
      });
      await this.hydrateCompatibilityCache(context);
      const created = this.requestRepo.getById(requestId);
      if (!created) throw new Error("Leave was submitted but could not be reloaded.");
      return created;
    }

    const policy = this.policyRepo.getById(payload.policyId);
    if (!policy) throw new Error("Policy not found.");
    if (payload.specialRequestReason)
      throw new Error("Special leave requests require the connected HR application.");
    if (policy.requiresAttachment && !payload.attachmentFileId) {
      throw new Error(`Supporting evidence is required for ${policy.name}.`);
    }
    if (policy.requiresHandoverContact && !payload.handoverContactId) {
      throw new Error(`A covering colleague is required for ${policy.name}.`);
    }
    // A caller could otherwise reference any file ID at all, including one belonging to a
    // different employee entirely - the file must actually exist and be tagged as evidence
    // owned by the person submitting this request.
    if (payload.attachmentFileId) {
      const meta = await getApplicationDataServices().files.getMetadata(payload.attachmentFileId);
      if (
        !meta ||
        meta.owner.entityType !== "leave-request-evidence" ||
        meta.owner.entityId !== payload.employeeId
      ) {
        throw new Error("The uploaded evidence file could not be verified. Please re-upload it.");
      }
    }

    const workingDays = this.calculateWorkingDays(
      payload.startDate,
      payload.endDate,
      !!payload.isHalfDay,
    );
    if (workingDays <= 0) {
      throw new Error("Requested period contains 0 working days.");
    }

    // Re-check eligibility server-side. The UI dropdown filtering is a convenience;
    // this is the real enforcement.
    const empServiceForEligibility = new EmployeeService();
    const employeeForEligibility = empServiceForEligibility.getById(
      payload.employeeId,
      SYSTEM_CONTEXT,
    );

    if (employeeForEligibility) {
      const eligibility = getLeaveEligibility(policy);
      const basis = policy.legalBasis ? ` (${policy.legalBasis})` : "";

      if (
        eligibility.genderRestriction &&
        employeeForEligibility.gender !== eligibility.genderRestriction
      ) {
        throw new Error(
          `${policy.name} is restricted to ${eligibility.genderRestriction} employees${basis}.`,
        );
      }

      if (eligibility.omaniOnly) {
        if (!isOmaniNationality(employeeForEligibility.nationality)) {
          throw new Error(`${policy.name} is an Omani-national entitlement${basis}.`);
        }
      }

      if (eligibility.minimumServiceMonths !== undefined) {
        const eligibleFrom = new Date(`${employeeForEligibility.startDate}T00:00:00Z`);
        eligibleFrom.setUTCMonth(eligibleFrom.getUTCMonth() + eligibility.minimumServiceMonths);
        const eligibleFromDate = eligibleFrom.toISOString().slice(0, 10);
        if (payload.startDate < eligibleFromDate) {
          throw new Error(
            `${policy.name} can be taken from ${eligibleFromDate}, after ${eligibility.minimumServiceMonths} completed months of service${basis}.`,
          );
        }
      }
    }

    // Scope-aware balance/cap validation
    if (policy.consumesBalance) {
      if (policy.scope === "Once Per Service") {
        const serviceLimit = this.getEmployeeEntitlementLimit(
          payload.employeeId,
          policy.id,
          context,
        );
        const activeStatuses: LeaveRequestStatus[] = [
          "Pending Line Manager",
          "Pending HR",
          "Pending Super Admin",
          "Approved",
          "Taken",
          "Amendment Pending Line Manager",
          "Amendment Pending HR",
        ];
        const alreadyUsed = this.requestRepo
          .list()
          .some(
            (r) =>
              r.employeeId === payload.employeeId &&
              r.policyId === payload.policyId &&
              activeStatuses.includes(r.status),
          );
        if (alreadyUsed) {
          const basis = policy.legalBasis ? ` (${policy.legalBasis})` : "";
          throw new Error(
            `${policy.name} can be used only one time in total for this employee${basis}. The entitlement has already been used or requested.`,
          );
        }
        if (workingDays > serviceLimit) {
          const basis = policy.legalBasis ? ` (${policy.legalBasis})` : "";
          throw new Error(
            `${policy.name} is capped at ${serviceLimit} days per occurrence${basis}. You requested ${workingDays} days.`,
          );
        }
      } else if (policy.scope === "Per Event") {
        const eventLimit = this.getEmployeeEntitlementLimit(payload.employeeId, policy.id, context);
        if (workingDays > eventLimit) {
          const basis = policy.legalBasis ? ` (${policy.legalBasis})` : "";
          throw new Error(
            `${policy.name} is capped at ${eventLimit} days per occurrence${basis}. You requested ${workingDays} days.`,
          );
        }
      } else {
        // Annual or Ledger: balance-ledger check, unchanged.
        const balance = this.calculateBalance(payload.employeeId, payload.policyId, context);
        const minimumBalance = policy.allowNegativeBalance ? -(policy.maxNegativeBalance ?? 0) : 0;
        const balanceAfterRequest = balance.projectedAvailable - workingDays;
        if (balanceAfterRequest < minimumBalance) {
          throw new Error(
            policy.allowNegativeBalance
              ? `This request would reduce the balance to ${balanceAfterRequest} days. The lowest permitted balance is ${minimumBalance} days.`
              : `Insufficient balance. You requested ${workingDays} days, but only have ${balance.projectedAvailable} days available.`,
          );
        }
      }
    }

    // Leave Notice Rules
    const chainIncludesManager = policy.approvalChain.some(isManagerRoleName);
    const chainStartsWithManager =
      chainIncludesManager && isManagerRoleName(policy.approvalChain[0] ?? "");
    let status: LeaveRequestStatus = chainStartsWithManager ? "Pending Line Manager" : "Pending HR";
    const today = siteVisitLocalNow(new SettingsService().getAppSettingsSync().timezone).date;
    const notice = leaveNoticeAssessment(policy.noticeRules, workingDays, payload.startDate, today);
    if (notice && !payload.noticeExceptionReason?.trim())
      throw new Error(
        `This leave normally requires ${notice.requiredDays} days' notice. Choose the special request option and explain why shorter notice is needed.`,
      );
    const empService = new EmployeeService();
    const requester = empService.getById(payload.employeeId, SYSTEM_CONTEXT);
    const countryManagers = notice
      ? empService
          .getEmployees(SYSTEM_CONTEXT)
          .filter(
            (item) =>
              ["country manager", "country manager oman"].includes(
                item.position.trim().toLowerCase(),
              ) && !["Inactive", "Archived"].includes(item.status),
          )
      : [];
    if (notice && countryManagers.length !== 1)
      throw new Error("Ask HR to confirm the active Country Manager for special leave approvals.");
    const specialApprover = countryManagers[0];
    if (notice && specialApprover?.id === payload.employeeId)
      throw new Error("Ask HR to arrange an independent approver for your special leave request.");
    const noticeException = notice
      ? {
          ...notice,
          reason: validateLeaveNoticeException(payload.noticeExceptionReason),
          countryManagerEmployeeId: specialApprover!.id,
        }
      : undefined;
    if (noticeException) status = "Pending HR";

    const executiveHrOnly =
      chainIncludesManager && !noticeException && hasHrOnlyExecutiveLeaveRoute(requester);
    if (executiveHrOnly) status = "Pending HR";

    // Built from the policy's own configured chain rather than a hardcoded two-step sequence,
    // so a manager-only policy (e.g. Compensation Off) stays a single approval and an HR-only
    // policy (e.g. Resignation) never waits on a line-manager step that was never meant to exist.
    const chainApprovals: LeaveRequest["chainApprovals"] = noticeException
      ? ["Country Manager", "HR", "Line Manager"].map((role) => ({ role, status: "Pending" }))
      : executiveHrOnly
        ? [{ role: "HR", status: "Pending" }]
        : policy.approvalChain.map((role) => ({ role, status: "Pending" }));

    if (chainIncludesManager && !requester?.lineManagerId && !executiveHrOnly) {
      throw new Error(
        "Your supervisor has not been assigned. Ask HR to update your reporting line before requesting leave.",
      );
    }
    if (chainIncludesManager && requester?.lineManagerId === payload.employeeId) {
      throw new Error("Your reporting line is invalid. Ask HR to assign a different supervisor.");
    }

    const policySnapshot = {
      payTiers: structuredClone(policy.payTiers ?? []),
      workingDates: this.calculateWorkingDates(
        payload.startDate,
        payload.endDate,
        !!payload.isHalfDay,
      ),
      name: policy.name,
      type: policy.type,
      isPaid: policy.isPaid,
      baseEntitlementDays: policy.baseEntitlementDays,
      accrualMode: policy.accrualMode,
      ...(noticeException ? { noticeException } : {}),
    };

    // Persist the sick-leave pay-percentage tier breakdown at submission time so payroll
    // has a stable record of which days fall into which declining-pay tier, rather than
    // having to recompute it later from mutable "already taken this year" state.
    const sickPayTiers: SickPayTierBreakdown[] | undefined =
      policy.payTiers && policy.payTiers.length > 0
        ? this.getSickLeavePayBreakdown(payload.employeeId, workingDays, context)
        : undefined;

    const request: NewRecord<LeaveRequest> = {
      employeeId: payload.employeeId,
      policyId: payload.policyId,
      startDate: payload.startDate,
      endDate: payload.endDate,
      isHalfDay: !!payload.isHalfDay,
      workingDaysRequested: workingDays,
      reason: payload.reason?.trim() || "Annual leave requested",
      ...(payload.handoverContactId ? { handoverContactId: payload.handoverContactId } : {}),
      ...(payload.attachmentFileId ? { attachmentFileId: payload.attachmentFileId } : {}),
      status,
      chainApprovals,
      policySnapshot,
      ...(payload.attachmentUrl ? { attachmentUrl: payload.attachmentUrl } : {}),
      ...(sickPayTiers ? { sickPayTiers } : {}),
    };
    const created = this.requestRepo.create(request, context);
    this.notifySubmission(created, context);
    return created;
  }

  // Notify the current approver, and keep HR informed of new manager-stage submissions.
  private notifySubmission(request: LeaveRequest, context: ActorContext): void {
    if (request.status === "Automatically Refused") return;
    const { storage, notifications } = getApplicationDataServices();
    const requester = new EmployeeService().getById(request.employeeId, SYSTEM_CONTEXT);
    const requesterName = requester
      ? `${requester.preferredName} ${requester.legalName}`
      : "An employee";

    const amendment = request.pendingAmendment;
    const specialNotice = amendment ? undefined : request.policySnapshot.noticeException;
    const specialStage =
      Boolean(specialNotice) &&
      request.status === "Pending HR" &&
      request.chainApprovals.some((step) => step.role === "Country Manager");
    if (specialStage && specialNotice) {
      const pendingManager = request.chainApprovals.find(
        (step) => step.role === "Country Manager" && step.status === "Pending",
      );
      const pendingHr = request.chainApprovals.find(
        (step) => step.role === "HR" && step.status === "Pending",
      );
      const users = storage.readCollection<User>("users");
      for (const recipient of users.filter(
        (user) =>
          user.status === "Active" &&
          ((pendingManager && user.employeeId === specialNotice.countryManagerEmployeeId) ||
            (pendingHr && user.roles.includes("HR"))),
      )) {
        notifications.create(
          {
            recipientUserId: recipient.id,
            type: "Approval",
            title: "Short-notice leave exception awaiting your approval",
            message: `${requesterName} requested ${request.workingDaysRequested} day(s) of ${request.policySnapshot.name}: ${request.startDate} to ${request.endDate}. Reason: ${specialNotice.reason}. Both Country Manager and HR must review before the line manager.`,
            priority: "High",
            status: "Unread",
            deduplicationKey: `leave-special-${request.id}-${recipient.id}`,
            link: {
              entityType: "leave-request",
              entityId: request.id,
              path: "/staff/leave-approvals",
            },
          },
          context,
        );
      }
      return;
    }
    const managerStage =
      request.status === "Pending Line Manager" ||
      request.status === "Amendment Pending Line Manager";
    const hrStage = request.status === "Pending HR" || request.status === "Amendment Pending HR";
    const dateSummary = amendment
      ? `${amendment.proposedStartDate} to ${amendment.proposedEndDate}`
      : `${request.startDate} to ${request.endDate}`;
    const actionLabel = amendment ? "requested a change to" : "requested";
    let managerRecipientId: string | undefined;

    if (managerStage && requester?.lineManagerId) {
      const managerUser = storage
        .readCollection<User>("users")
        .find((user) => user.employeeId === requester.lineManagerId && user.status === "Active");
      if (managerUser) {
        managerRecipientId = managerUser.id;
        notifications.create(
          {
            recipientUserId: managerUser.id,
            type: "Approval",
            title: amendment
              ? "Leave date change awaiting your approval"
              : specialNotice
                ? "Short-notice leave exception awaiting your approval"
                : "Leave request awaiting your approval",
            message: `${requesterName} ${actionLabel} ${amendment?.proposedWorkingDays ?? request.workingDaysRequested} day(s) of ${request.policySnapshot.name}: ${dateSummary}.${specialNotice ? ` Special request: ${specialNotice.reason}.` : ""}`,
            priority: "High",
            status: "Unread",
            deduplicationKey: amendment
              ? `leave-amendment-manager-${request.id}-${amendment.requestedAt}`
              : `leave-submitted-manager-${request.id}`,
            link: {
              entityType: "leave-request",
              entityId: request.id,
              path: "/staff/leave-approvals",
            },
          },
          context,
        );
      }
    } else if (hrStage) {
      const hrUsers = storage
        .readCollection<User>("users")
        .filter((user) => user.status === "Active" && user.roles.includes("HR"));
      for (const hrUser of hrUsers) {
        notifications.create(
          {
            recipientUserId: hrUser.id,
            type: "Approval",
            title: amendment
              ? "Leave date change awaiting HR approval"
              : specialNotice
                ? "Short-notice leave exception awaiting HR approval"
                : "Leave request awaiting HR approval",
            message: `${requesterName} ${actionLabel} ${amendment?.proposedWorkingDays ?? request.workingDaysRequested} day(s) of ${request.policySnapshot.name}: ${dateSummary}.${specialNotice ? ` Special request: ${specialNotice.reason}.` : ""}`,
            priority: "High",
            status: "Unread",
            deduplicationKey: amendment
              ? `leave-amendment-hr-${request.id}-${amendment.requestedAt}-${hrUser.id}`
              : `leave-submitted-hr-${request.id}-${hrUser.id}`,
            link: {
              entityType: "leave-request",
              entityId: request.id,
              path: "/staff/leave-approvals",
            },
          },
          context,
        );
      }
    }
    if (managerStage && !amendment) {
      const hrUsers = storage
        .readCollection<User>("users")
        .filter(
          (user) =>
            user.status === "Active" && user.roles.includes("HR") && user.id !== managerRecipientId,
        );
      for (const hrUser of hrUsers) {
        notifications.create(
          {
            recipientUserId: hrUser.id,
            type: "leave_submitted",
            title: "New leave request — awaiting line manager",
            message: `${requesterName} requested ${request.workingDaysRequested} day(s) of ${request.policySnapshot.name}: ${dateSummary}. Awaiting line manager approval; no HR action is required yet.`,
            priority: "Normal",
            status: "Unread",
            deduplicationKey: `leave-submitted-hr-info-${request.id}-${hrUser.id}`,
            link: { entityType: "leave-request", entityId: request.id, path: "/staff/leave-admin" },
          },
          context,
        );
      }
    }
  }

  withdrawRequest(requestId: string, context: ActorContext): LeaveRequest {
    const req = this.requestRepo.getById(requestId);
    if (!req) throw new Error("Request not found");
    if (!context.actor.employeeId || context.actor.employeeId !== req.employeeId) {
      this.denyAccess(
        "Leave withdrawal denied",
        req.id,
        "You can only withdraw your own leave request.",
        context,
      );
    }
    if (!req.status.startsWith("Pending")) {
      throw new Error("Only pending requests can be withdrawn.");
    }

    req.status = "Cancelled";
    req.cancellationReason = "Withdrawn by employee before approval";
    return this.requestRepo.update(req.id, req, context);
  }

  async requestChangeAsync(
    requestId: string,
    action:
      | { kind: "withdraw" }
      | { kind: "cancel"; reason: string }
      | { kind: "amend"; startDate: string; endDate: string; reason: string },
    context: ActorContext,
  ): Promise<LeaveRequest> {
    if (typeof window === "undefined") {
      if (action.kind === "withdraw") return this.withdrawRequest(requestId, context);
      if (action.kind === "cancel")
        return this.requestCancellation(requestId, action.reason, context);
      return this.requestAmendment(
        requestId,
        action.startDate,
        action.endDate,
        action.reason,
        context,
      );
    }
    const { requestLeaveChangeFn } = await import("../server-functions/leave.server.ts");
    await requestLeaveChangeFn({
      data: { actor: await this.serverActor(context), requestId, ...action },
    });
    await this.hydrateCompatibilityCache(context);
    const updated = this.requestRepo.getById(requestId);
    if (!updated) throw new Error("Leave was changed but could not be reloaded.");
    return updated;
  }

  requestCancellation(requestId: string, reason: string, context: ActorContext): LeaveRequest {
    const req = this.requestRepo.getById(requestId);
    if (!req) throw new Error("Request not found");
    if (!context.actor.employeeId || context.actor.employeeId !== req.employeeId) {
      this.denyAccess(
        "Leave cancellation denied",
        req.id,
        "You can only cancel your own approved leave.",
        context,
      );
    }
    if (req.status !== "Approved") {
      throw new Error("Only approved requests can be cancelled.");
    }

    // Check if it's already in the past
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const end = parseISO(req.endDate);
    if (end < today) {
      throw new Error("Cannot cancel past leave. Contact HR for historical corrections.");
    }

    req.status = "Cancellation Pending";
    req.cancellationReason = reason;
    return this.requestRepo.update(req.id, req, context);
  }

  requestAmendment(
    requestId: string,
    proposedStartDate: string,
    proposedEndDate: string,
    reason: string,
    context: ActorContext,
  ): LeaveRequest {
    const req = this.requestRepo.getById(requestId);
    if (!req) throw new Error("Request not found");
    if (!context.actor.employeeId || context.actor.employeeId !== req.employeeId) {
      this.denyAccess(
        "Leave amendment denied",
        req.id,
        "You can only change your own approved leave.",
        context,
      );
    }
    if (req.status !== "Approved") throw new Error("Only approved future leave can be changed.");
    if (reason.trim().length < 3) throw new Error("Explain why the leave dates need to change.");
    const start = parseISO(proposedStartDate);
    const end = parseISO(proposedEndDate);
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(proposedStartDate) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(proposedEndDate) ||
      !isValid(start) ||
      !isValid(end) ||
      end < start
    ) {
      throw new Error("Enter a valid new leave date range.");
    }
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    if (parseISO(req.startDate) <= today || start <= today) {
      throw new Error(
        "Leave that has started or is in the past cannot be changed here. Contact HR.",
      );
    }
    if (req.startDate === proposedStartDate && req.endDate === proposedEndDate) {
      throw new Error("Choose dates that are different from the current approved leave.");
    }
    const policy = this.policyRepo.getById(req.policyId);
    if (!policy || !policy.isEnabled) throw new Error("This leave policy is no longer available.");
    const workingDays = this.calculateWorkingDays(
      proposedStartDate,
      proposedEndDate,
      req.isHalfDay,
    );
    if (workingDays <= 0) throw new Error("The proposed period contains no working days.");

    if (policy.noticeRules?.enabled) {
      const noticeDays = differenceInCalendarDays(start, today);
      const rules = policy.noticeRules;
      const requiredNotice =
        workingDays > rules.shortLeaveMaxDays
          ? rules.longLeaveNoticeDays
          : rules.shortLeaveNoticeDays;
      if (noticeDays < requiredNotice) {
        throw new Error(
          `${workingDays > rules.shortLeaveMaxDays ? "Long" : "Short"} leave changes require at least ${requiredNotice} calendar days' notice.`,
        );
      }
    }
    if (policy.scope === "Per Event") {
      const limit = this.getEmployeeEntitlementLimit(req.employeeId, policy.id, context);
      if (workingDays > limit) throw new Error(`${policy.name} is limited to ${limit} days.`);
    } else if (policy.scope === "Once Per Service") {
      const limit = this.getEmployeeEntitlementLimit(req.employeeId, policy.id, context);
      if (workingDays > limit) throw new Error(`${policy.name} is limited to ${limit} days.`);
    } else if (policy.consumesBalance) {
      const balance = this.calculateBalance(req.employeeId, req.policyId, context);
      const minimum = policy.allowNegativeBalance ? -(policy.maxNegativeBalance ?? 0) : 0;
      const availableAfterChange = balance.available + req.workingDaysRequested - workingDays;
      if (availableAfterChange < minimum) {
        throw new Error("The proposed dates exceed the available leave balance.");
      }
    }

    const proposedWorkingDates = this.calculateWorkingDates(
      proposedStartDate,
      proposedEndDate,
      req.isHalfDay,
    );
    const overlapping = this.requestRepo
      .list()
      .some(
        (other) =>
          other.id !== req.id &&
          other.employeeId === req.employeeId &&
          [
            "Pending Line Manager",
            "Pending HR",
            "Pending Super Admin",
            "Approved",
            "Taken",
            "Amendment Pending Line Manager",
            "Amendment Pending HR",
          ].includes(other.status) &&
          proposedWorkingDates.some((date) =>
            Array.isArray(other.policySnapshot.workingDates)
              ? other.policySnapshot.workingDates.includes(date)
              : date >= other.startDate && date <= other.endDate,
          ),
      );
    if (overlapping) throw new Error("The proposed dates overlap another active leave request.");

    const startsWithManager = isManagerRoleName(policy.approvalChain[0] ?? "");
    const employee = new EmployeeService().getById(req.employeeId, SYSTEM_CONTEXT);
    const executiveHrOnly =
      startsWithManager &&
      !req.policySnapshot.noticeException &&
      !req.policySnapshot.specialRequest &&
      hasHrOnlyExecutiveLeaveRoute(employee);
    if (startsWithManager && !employee?.lineManagerId && !executiveHrOnly) {
      throw new Error(
        "Your supervisor has not been assigned. Ask HR to update your reporting line.",
      );
    }
    const chainApprovals = executiveHrOnly
      ? [{ role: "HR", status: "Pending" as const }]
      : policy.approvalChain.map((role) => ({ role, status: "Pending" as const }));
    req.status =
      startsWithManager && !executiveHrOnly
        ? "Amendment Pending Line Manager"
        : "Amendment Pending HR";
    req.pendingAmendment = {
      proposedStartDate,
      proposedEndDate,
      proposedWorkingDays: workingDays,
      proposedWorkingDates,
      reason: reason.trim(),
      requestedAt: new Date().toISOString(),
      requestedBy: context.actor.userId,
      chainApprovals,
    };
    const updated = this.requestRepo.update(req.id, req, context);
    this.notifySubmission(updated, context);
    return updated;
  }

  private approveAmendment(req: LeaveRequest, context: ActorContext): LeaveRequest {
    const amendment = req.pendingAmendment;
    if (!amendment) throw new Error("The proposed leave change could not be found.");
    if (req.status === "Amendment Pending Line Manager") {
      if (context.actor.employeeId === req.employeeId)
        throw new Error("You cannot approve your own leave date change.");
      const employee = new EmployeeService().getById(req.employeeId, SYSTEM_CONTEXT);
      const isManager =
        Boolean(context.actor.employeeId) && employee?.lineManagerId === context.actor.employeeId;
      const isRecovery = ["HR", "Super Admin"].includes(context.actor.activeRole ?? "");
      if (!isManager && !isRecovery) {
        this.denyAccess(
          "Leave amendment approval denied",
          req.id,
          "Only the assigned supervisor can approve this leave date change.",
          context,
        );
      }
      if (isRecovery && !isManager && (context.reason?.trim().length ?? 0) < 5) {
        throw new Error("Enter a reason for completing the unavailable supervisor's review.");
      }
      const step = amendment.chainApprovals.find(
        (item) => isManagerRoleName(item.role) && item.status === "Pending",
      );
      if (step) {
        step.status = "Approved";
        step.approvedBy = context.actor.userId;
        step.date = new Date().toISOString();
      }
      if (
        step &&
        context.actor.activeRole === "HR" &&
        isManager &&
        !req.policySnapshot.noticeException &&
        !req.policySnapshot.specialRequest &&
        amendment.chainApprovals.every(
          (item) => item.status !== "Pending" || ["HR", "Super Admin"].includes(item.role),
        )
      ) {
        amendment.chainApprovals = amendment.chainApprovals.filter(
          (item) => !(item.status === "Pending" && ["HR", "Super Admin"].includes(item.role)),
        );
      }
      const hasHrStep = amendment.chainApprovals.some(
        (item) => ["HR", "Super Admin"].includes(item.role) && item.status === "Pending",
      );
      if (hasHrStep) {
        req.status = "Amendment Pending HR";
        const updated = this.requestRepo.update(req.id, req, context);
        this.notifySubmission(updated, context);
        return updated;
      }
      return this.finalizeAmendment(req, context);
    }
    if (
      !["HR", "Super Admin"].includes(context.actor.activeRole ?? "") &&
      req.independentReviewerEmployeeId !== context.actor.employeeId
    ) {
      this.denyAccess(
        "Leave amendment approval denied",
        req.id,
        "Only HR can complete this leave date change.",
        context,
      );
    }
    if (context.actor.employeeId === req.employeeId) {
      this.denyAccess(
        "Leave amendment approval denied",
        req.id,
        "You cannot approve your own leave date change.",
        context,
      );
    }
    const step = amendment.chainApprovals.find(
      (item) => ["HR", "Super Admin"].includes(item.role) && item.status === "Pending",
    );
    if (step) {
      step.status = "Approved";
      step.approvedBy = context.actor.userId;
      step.date = new Date().toISOString();
    }
    return this.finalizeAmendment(req, context);
  }

  private finalizeAmendment(req: LeaveRequest, context: ActorContext): LeaveRequest {
    const amendment = req.pendingAmendment;
    if (!amendment) throw new Error("The proposed leave change could not be found.");
    // Approval can happen days after the employee proposed the change. Recheck the facts that may
    // have changed in the meantime so HR cannot approve stale dates, a new overlap, or an
    // overdrawn balance.
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    if (parseISO(amendment.proposedStartDate) <= today) {
      throw new Error(
        "These proposed dates have already started or passed. The employee must submit a new request.",
      );
    }
    const policy = this.policyRepo.getById(req.policyId);
    if (!policy || !policy.isEnabled) {
      throw new Error("This leave policy is no longer available.");
    }
    const currentWorkingDays = this.calculateWorkingDays(
      amendment.proposedStartDate,
      amendment.proposedEndDate,
      req.isHalfDay,
    );
    if (currentWorkingDays !== amendment.proposedWorkingDays) {
      throw new Error(
        "The working-day calendar changed while this request was awaiting approval. The employee must submit the new dates again.",
      );
    }
    const nowOverlaps = this.requestRepo
      .list()
      .some(
        (other) =>
          other.id !== req.id &&
          other.employeeId === req.employeeId &&
          [
            "Pending Line Manager",
            "Pending HR",
            "Pending Super Admin",
            "Approved",
            "Taken",
            "Amendment Pending Line Manager",
            "Amendment Pending HR",
          ].includes(other.status) &&
          (
            amendment.proposedWorkingDates ??
            this.calculateWorkingDates(
              amendment.proposedStartDate,
              amendment.proposedEndDate,
              req.isHalfDay,
            )
          ).some((date) =>
            Array.isArray(other.policySnapshot.workingDates)
              ? other.policySnapshot.workingDates.includes(date)
              : date >= other.startDate && date <= other.endDate,
          ),
      );
    if (nowOverlaps) {
      throw new Error(
        "These proposed dates now overlap another leave request. Review the dates with the employee.",
      );
    }
    if (policy.scope === "Per Event" || policy.scope === "Once Per Service") {
      const limit = this.getEmployeeEntitlementLimit(req.employeeId, policy.id, context);
      if (amendment.proposedWorkingDays > limit) {
        throw new Error(`${policy.name} is limited to ${limit} days.`);
      }
    } else if (policy.consumesBalance) {
      const balance = this.calculateBalance(req.employeeId, req.policyId, context);
      const minimum = policy.allowNegativeBalance ? -(policy.maxNegativeBalance ?? 0) : 0;
      const availableAfterChange =
        balance.available + req.workingDaysRequested - amendment.proposedWorkingDays;
      if (availableAfterChange < minimum) {
        throw new Error(
          "The employee no longer has enough leave for these dates. Review the balance before approving.",
        );
      }
    }
    const { storage, audit } = getApplicationDataServices();
    const snapshot = storage.createRawSnapshot();
    try {
      const dayDifference = amendment.proposedWorkingDays - req.workingDaysRequested;
      if (dayDifference !== 0) {
        this.recordTransaction(
          {
            employeeId: req.employeeId,
            policyId: req.policyId,
            transactionType: "Leave Amendment",
            days: -dayDifference,
            reason: `Approved date change: ${req.startDate} to ${req.endDate} changed to ${amendment.proposedStartDate} to ${amendment.proposedEndDate}.`,
            referenceId: `amendment:${req.id}:${amendment.requestedAt}`,
          },
          context,
        );
      }
      const history = [
        ...(req.amendmentHistory ?? []),
        {
          previousStartDate: req.startDate,
          previousEndDate: req.endDate,
          previousWorkingDays: req.workingDaysRequested,
          newStartDate: amendment.proposedStartDate,
          newEndDate: amendment.proposedEndDate,
          newWorkingDays: amendment.proposedWorkingDays,
          reason: amendment.reason,
          decidedAt: new Date().toISOString(),
          decidedBy: context.actor.userId,
          outcome: "Approved" as const,
        },
      ];
      const updated = this.requestRepo.update(
        req.id,
        {
          startDate: amendment.proposedStartDate,
          endDate: amendment.proposedEndDate,
          workingDaysRequested: amendment.proposedWorkingDays,
          policySnapshot: { ...req.policySnapshot, workingDates: amendment.proposedWorkingDates },
          status: "Approved",
          amendmentHistory: history,
          pendingAmendment: undefined,
        } as never,
        context,
      );
      this.notifyAmendmentOutcome(updated, amendment.reason, true, context);
      return updated;
    } catch (error) {
      storage.restoreRawSnapshot(snapshot);
      try {
        audit.record({
          context,
          action: "leave_amendment_rolled_back",
          module: "leave",
          entityType: "leave-request",
          entityId: req.id,
          reason: `The leave date change was not completed and all records were restored: ${error instanceof Error ? error.message : "unknown error"}.`,
          riskLevel: "High",
        });
      } catch {
        // Preserve the original workflow error.
      }
      throw error;
    }
  }

  private rejectAmendment(req: LeaveRequest, reason: string, context: ActorContext): LeaveRequest {
    const amendment = req.pendingAmendment;
    if (!amendment) throw new Error("The proposed leave change could not be found.");
    if (reason.trim().length < 3)
      throw new Error("A reason is required to decline the date change.");
    if (req.status === "Amendment Pending Line Manager") {
      const employee = new EmployeeService().getById(req.employeeId, SYSTEM_CONTEXT);
      const isManager =
        Boolean(context.actor.employeeId) && employee?.lineManagerId === context.actor.employeeId;
      const isRecovery = ["HR", "Super Admin"].includes(context.actor.activeRole ?? "");
      if (!isManager && !isRecovery) {
        this.denyAccess(
          "Leave amendment rejection denied",
          req.id,
          "Only the assigned supervisor can decline this leave date change.",
          context,
        );
      }
    } else if (
      !["HR", "Super Admin"].includes(context.actor.activeRole ?? "") &&
      req.independentReviewerEmployeeId !== context.actor.employeeId
    ) {
      this.denyAccess(
        "Leave amendment rejection denied",
        req.id,
        "Only HR can decline this leave date change.",
        context,
      );
    }
    if (context.actor.employeeId === req.employeeId) {
      this.denyAccess(
        "Leave amendment rejection denied",
        req.id,
        "You cannot decide your own leave date change.",
        context,
      );
    }
    const history = [
      ...(req.amendmentHistory ?? []),
      {
        previousStartDate: req.startDate,
        previousEndDate: req.endDate,
        previousWorkingDays: req.workingDaysRequested,
        newStartDate: amendment.proposedStartDate,
        newEndDate: amendment.proposedEndDate,
        newWorkingDays: amendment.proposedWorkingDays,
        reason: amendment.reason,
        decidedAt: new Date().toISOString(),
        decidedBy: context.actor.userId,
        outcome: "Declined" as const,
        decisionReason: reason.trim(),
      },
    ];
    const updated = this.requestRepo.update(
      req.id,
      { status: "Approved", amendmentHistory: history, pendingAmendment: undefined } as never,
      context,
    );
    this.notifyAmendmentOutcome(updated, reason.trim(), false, context);
    return updated;
  }

  private notifyAmendmentOutcome(
    request: LeaveRequest,
    reason: string,
    approved: boolean,
    context: ActorContext,
  ): void {
    const { storage, notifications } = getApplicationDataServices();
    const user = storage
      .readCollection<User>("users")
      .find(
        (candidate) => candidate.employeeId === request.employeeId && candidate.status === "Active",
      );
    if (!user) return;
    notifications.create(
      {
        recipientUserId: user.id,
        type: approved ? "Success" : "Warning",
        title: approved ? "Leave dates changed" : "Leave date change declined",
        message: approved
          ? `Your approved leave now runs from ${request.startDate} to ${request.endDate}.`
          : `Your original approved leave remains unchanged. ${reason}`,
        priority: "High",
        status: "Unread",
        deduplicationKey: `leave-amendment-outcome-${request.id}-${request.recordVersion}`,
        link: {
          entityType: "leave-request",
          entityId: request.id,
          path: "/staff/me/leave-balances",
        },
      },
      context,
    );
  }

  reconcileLeaveStates(context: ActorContext): void {
    if (context.actor.activeRole !== "HR" && context.actor.activeRole !== "Super Admin") {
      this.denyAccess(
        "Leave state reconciliation denied",
        "leave-reconcile",
        "Only HR or Super Admin can reconcile leave states.",
        context,
      );
    }
    const allRequests = this.requestRepo.list();
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    for (const req of allRequests) {
      if (req.status === "Approved") {
        const end = parseISO(req.endDate);
        if (end < today) {
          req.status = "Taken";
          this.requestRepo.update(req.id, req, context);
        }
      }
    }
  }

  // Grants Compensation Leave (Overtime Off-in-Lieu) days when HR/Super Admin verifies an
  // overtime claim submitted for time-off-in-lieu rather than payment - the C/OFF policy's own
  // description promises this ("Days are credited by HR when overtime worked... is approved"),
  // but nothing ever actually called it until the Overtime module was wired up to do so.
  creditCompensationLeave(
    employeeId: string,
    days: number,
    reason: string,
    context: ActorContext,
    referenceId?: string,
  ): LeaveTransaction {
    if (context.actor.activeRole !== "HR" && context.actor.activeRole !== "Super Admin") {
      this.denyAccess(
        "Compensation leave credit denied",
        employeeId,
        "Only HR or Super Admin can credit compensation leave.",
        context,
      );
    }
    if (!Number.isFinite(days) || days <= 0) {
      throw new Error("Compensation leave days must be a positive number.");
    }
    const policy = this.getPolicies().find((p) => p.code === "C/OFF");
    if (!policy) {
      throw new Error("The Compensation Leave (Overtime Off-in-Lieu) policy is not configured.");
    }
    return this.recordTransaction(
      {
        employeeId,
        policyId: policy.id,
        transactionType: "Manual Adjustment",
        days,
        reason,
        ...(referenceId ? { referenceId } : {}),
      },
      context,
    );
  }

  reverseCompensationLeaveCredit(
    employeeId: string,
    overtimeClaimId: string,
    reason: string,
    context: ActorContext,
  ): LeaveTransaction {
    if (!["HR", "Super Admin"].includes(context.actor.activeRole ?? "")) {
      this.denyAccess(
        "Compensation leave reversal denied",
        overtimeClaimId,
        "Only HR or Super Admin can reverse compensation leave.",
        context,
      );
    }
    const original = this.transactionRepo
      .list()
      .find(
        (transaction) =>
          transaction.employeeId === employeeId &&
          transaction.referenceId === overtimeClaimId &&
          transaction.days > 0,
      );
    if (!original) throw new Error("The original time-off credit could not be found.");
    const reversalReference = `reversal:${overtimeClaimId}`;
    const existing = this.transactionRepo
      .list()
      .find((transaction) => transaction.referenceId === reversalReference);
    if (existing) return existing;
    return this.recordTransaction(
      {
        employeeId,
        policyId: original.policyId,
        transactionType: "Manual Adjustment",
        days: -original.days,
        reason: reason.trim(),
        referenceId: reversalReference,
      },
      context,
    );
  }

  // Not exposed outside this class - every legitimate way to move a leave balance goes through
  // a method here that carries its own authorization check first (approveRequest,
  // setEmployeeAvailableBalance, creditCompensationLeave, runAnnualRollover, etc.). Keeping this
  // private closes off a path that let any caller mutate balances with no check at all.
  private recordTransaction(
    payload: Partial<LeaveTransaction>,
    context: ActorContext,
  ): LeaveTransaction {
    if (
      !payload.employeeId ||
      !payload.policyId ||
      !payload.transactionType ||
      payload.days === undefined
    ) {
      throw new Error("Missing required fields for leave transaction.");
    }

    if (
      payload.transactionType === "Manual Adjustment" &&
      (!payload.reason || payload.reason.trim().length < 5)
    ) {
      throw new Error("A detailed reason is required for manual adjustments.");
    }

    const transaction: NewRecord<LeaveTransaction> = {
      employeeId: payload.employeeId,
      policyId: payload.policyId,
      transactionType: payload.transactionType,
      days: payload.days,
      reason: payload.reason?.trim() || "Leave balance transaction",
      date: payload.date || new Date().toISOString(),
      actorUserId: context.actor.userId,
      ...(payload.referenceId ? { referenceId: payload.referenceId } : {}),
    };
    return this.transactionRepo.create(transaction, context);
  }

  setEmployeeAvailableBalance(
    employeeId: string,
    policyId: string,
    newAvailableBalance: number,
    reason: string,
    context: ActorContext,
  ): LeaveTransaction | EmployeeLeaveEntitlementOverride {
    const activeRole = context.actor.activeRole ?? context.actor.roles[0];
    if (activeRole !== "HR" && activeRole !== "Super Admin") {
      getApplicationDataServices().audit.record({
        context,
        action: "leave_balance_adjustment_access_denied",
        module: "leave",
        entityType: "leave_balance",
        entityId: `${employeeId}:${policyId}`,
        reason: "Only HR or Super Admin may correct employee leave balances.",
        riskLevel: "High",
      });
      throw new Error("Your active role is not authorised to adjust leave balances.");
    }

    if (!Number.isFinite(newAvailableBalance)) {
      throw new Error("Enter a valid available balance.");
    }
    if (reason.trim().length < 5) {
      throw new Error("A detailed reason is required for the audit history.");
    }

    const employee = new EmployeeService().getById(employeeId, SYSTEM_CONTEXT);
    if (!employee) throw new Error("The employee record was not found.");
    const policy = this.policyRepo.getById(policyId);
    if (!policy || !policy.isEnabled) throw new Error("The leave policy is not available.");
    if (!this.isEmployeeEligibleForPolicy(employee, policy)) {
      throw new Error(`${employee.preferredName} is not eligible for ${policy.name}.`);
    }
    if (policy.scope === "Per Event" || policy.scope === "Once Per Service") {
      return this.setEmployeeEntitlementLimit(
        employeeId,
        policyId,
        newAvailableBalance,
        reason,
        context,
      );
    }
    if (policy.scope !== "Annual" && policy.scope !== "Ledger") {
      throw new Error(`${policy.name} does not have an editable allowance.`);
    }

    const minimumBalance = policy.allowNegativeBalance ? -(policy.maxNegativeBalance ?? 0) : 0;
    if (newAvailableBalance < minimumBalance) {
      throw new Error(
        policy.allowNegativeBalance
          ? `The lowest permitted balance for ${policy.name} is ${minimumBalance} days.`
          : `${policy.name} cannot have a negative balance.`,
      );
    }

    const current = this.calculateBalance(employeeId, policyId, context);
    const adjustment = Number((newAvailableBalance - current.available).toFixed(2));
    if (adjustment === 0) {
      throw new Error("The new balance is the same as the current balance.");
    }

    return this.recordTransaction(
      {
        employeeId,
        policyId,
        transactionType: "Manual Adjustment",
        days: adjustment,
        reason: reason.trim(),
      },
      {
        ...context,
        reason: `Corrected ${employee.preferredName}'s ${policy.name} balance from ${current.available} to ${newAvailableBalance} days: ${reason.trim()}`,
      },
    );
  }

  async setEmployeeAvailableBalanceAsync(
    employeeId: string,
    policyId: string,
    newBalance: number,
    reason: string,
    context: ActorContext,
  ): Promise<void> {
    if (typeof window === "undefined") {
      this.setEmployeeAvailableBalance(employeeId, policyId, newBalance, reason, context);
      return;
    }
    const employee = getApplicationDataServices()
      .storage.readCollection<Employee & { databaseId?: string }>("employees")
      .find((item) => item.id === employeeId);
    if (!employee?.databaseId) throw new Error("The employee is not linked to PostgreSQL.");
    const { adjustEmployeeLeaveBalanceFn } = await import("../server-functions/leave.server.ts");
    await adjustEmployeeLeaveBalanceFn({
      data: {
        actor: await this.serverActor(context),
        employeeId: employee.databaseId,
        policyId,
        newValue: newBalance,
        reason: reason.trim(),
      },
    });
    await this.hydrateCompatibilityCache(context);
  }

  getEmployeeEntitlementLimit(employeeId: string, policyId: string, context: ActorContext): number {
    this.requireEmployeeRead(employeeId, context, "view this employee's leave allowance");
    const policy = this.policyRepo.getById(policyId);
    if (!policy) throw new Error("The leave policy was not found.");
    const latest = this.entitlementOverrideRepo
      .list()
      .filter((item) => item.employeeId === employeeId && item.policyId === policyId)
      .sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom))[0];
    return latest?.days ?? policy.baseEntitlementDays;
  }

  setEmployeeEntitlementLimit(
    employeeId: string,
    policyId: string,
    days: number,
    reason: string,
    context: ActorContext,
  ): EmployeeLeaveEntitlementOverride {
    const role = context.actor.activeRole ?? context.actor.roles[0];
    if (!role || !["HR", "Super Admin"].includes(role)) {
      this.denyAccess(
        "Leave allowance exception denied",
        `${employeeId}:${policyId}`,
        "Only HR or Super Admin can set an employee-specific allowance.",
        context,
      );
    }
    if (!Number.isFinite(days) || days < 0) throw new Error("Enter a valid allowance.");
    if (reason.trim().length < 5) throw new Error("Explain why this allowance is different.");
    const employee = new EmployeeService().getById(employeeId, SYSTEM_CONTEXT);
    const policy = this.policyRepo.getById(policyId);
    if (!employee || !policy) throw new Error("The employee or leave policy was not found.");
    if (policy.scope !== "Per Event" && policy.scope !== "Once Per Service") {
      throw new Error("This leave type uses a running balance instead of an individual limit.");
    }
    const existing = this.entitlementOverrideRepo
      .list()
      .find((item) => item.employeeId === employeeId && item.policyId === policyId);
    const values = {
      employeeId,
      policyId,
      days,
      reason: reason.trim(),
      effectiveFrom: new Date().toISOString(),
    };
    return existing
      ? this.entitlementOverrideRepo.update(existing.id, values, { ...context, reason })
      : this.entitlementOverrideRepo.create(values, { ...context, reason });
  }

  calculateBalance(
    employeeId: string,
    policyId: string,
    context: ActorContext,
  ): LeaveBalanceReport {
    this.requireEmployeeRead(employeeId, context, "view this employee's leave balance");
    const settings = new SettingsService().getAppSettingsSync();
    const today = new Date();
    const todayKey = new Intl.DateTimeFormat("en-CA", {
      timeZone: settings.timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(today);
    const leaveYear = leaveYearForDate(todayKey, settings.leaveYearStart);
    const leaveYearStartKey = `${leaveYear}-${settings.leaveYearStart}`;
    const nextLeaveYearStartKey = `${leaveYear + 1}-${settings.leaveYearStart}`;
    const txs = this.getTransactionsForEmployee(employeeId, policyId, context).filter((item) => {
      const date = item.date.slice(0, 10);
      return date >= leaveYearStartKey && date < nextLeaveYearStartKey;
    });

    let entitlement = 0;
    let carriedForward = 0;
    let accrued = 0;
    let adjustments = 0;
    let taken = 0;
    let approvedFuture = 0;
    let pending = 0;

    // Get all requests for this policy
    const allRequests = this.getLeaveRequestsForEmployee(employeeId, context);
    const requests = allRequests.filter(
      (request) =>
        request.policyId === policyId &&
        request.startDate >= leaveYearStartKey &&
        request.startDate < nextLeaveYearStartKey,
    );
    for (const req of requests) {
      if (
        req.status === "Pending Line Manager" ||
        req.status === "Pending HR" ||
        req.status === "Pending Super Admin"
      ) {
        if (!req.policySnapshot.specialRequest) pending += req.workingDaysRequested;
      } else if (
        (req.status === "Amendment Pending Line Manager" ||
          req.status === "Amendment Pending HR") &&
        req.pendingAmendment
      ) {
        pending += Math.max(0, req.pendingAmendment.proposedWorkingDays - req.workingDaysRequested);
      }
    }

    today.setHours(0, 0, 0, 0);

    const usageByReference = new Map<string, number>();
    for (const tx of txs) {
      if (tx.transactionType === "Entitlement") entitlement += tx.days;
      else if (tx.transactionType === "Carry-Forward") carriedForward += tx.days;
      else if (tx.transactionType === "Accrual") accrued += tx.days;
      else if (tx.transactionType === "Manual Adjustment") adjustments += tx.days;
      else if (
        tx.transactionType === "Approved Leave" ||
        tx.transactionType === "Leave Amendment" ||
        tx.transactionType === "Cancellation Restoration"
      ) {
        if (tx.referenceId) {
          usageByReference.set(
            tx.referenceId,
            (usageByReference.get(tx.referenceId) ?? 0) + tx.days,
          );
        } else if (tx.transactionType === "Approved Leave") {
          taken += Math.abs(tx.days);
        } else {
          adjustments += tx.days;
        }
      } else if (tx.transactionType === "Expiry") {
        adjustments += tx.days;
      }
    }
    for (const [referenceId, netDays] of usageByReference) {
      if (netDays >= 0) {
        adjustments += netDays;
        continue;
      }
      if (allRequests.find((request) => request.id === referenceId)?.status === "Taken") {
        taken += -netDays;
      } else {
        approvedFuture += -netDays;
      }
    }

    const carryExpiryDate = carryExpiryDateForYear(settings, leaveYear);
    const carry = carryPosition(
      txs,
      new Map(requests.map((request) => [request.id, request.startDate])),
      carryExpiryDate,
    );
    const pendingExpiryChange =
      carryExpiryDate && todayKey > carryExpiryDate ? -carry.remaining : -carry.expiryAdjustment;
    adjustments += pendingExpiryChange;

    // Available = (Entitlement + Carried + Accrued + Adjustments) - Taken - ApprovedFuture
    const available = entitlement + carriedForward + accrued + adjustments - taken - approvedFuture;

    const nextYearPosted = getApplicationDataServices()
      .storage.readCollection<{
        employeeId: string;
        policyId: string;
        leaveYear: number;
      }>("leave_database_balances")
      .some(
        (row) =>
          row.employeeId === employeeId &&
          row.policyId === policyId &&
          row.leaveYear === leaveYear + 1,
      );
    const reservedForNextYear = nextYearPosted
      ? 0
      : allRequests.reduce((total, request) => {
          if (
            request.policyId !== policyId ||
            request.policySnapshot.advanceCarryoverFromYear !== leaveYear ||
            ![
              "Pending Line Manager",
              "Pending HR",
              "Pending Super Admin",
              "Approved",
              "Taken",
              "Cancellation Pending",
              "Amendment Pending Line Manager",
              "Amendment Pending HR",
            ].includes(request.status)
          )
            return total;
          return (
            total +
            Math.max(
              request.workingDaysRequested,
              request.pendingAmendment?.proposedWorkingDays ?? 0,
            )
          );
        }, 0);
    return {
      employeeId,
      policyId,
      entitlement,
      carriedForward,
      carryRemaining: Math.max(0, carry.remaining + pendingExpiryChange),
      carryExpiryDate,
      accrued,
      adjustments,
      taken,
      approvedFuture,
      pending,
      reservedForNextYear,
      available,
      projectedAvailable: available - pending - reservedForNextYear,
    };
  }

  getAllBalancesForEmployee(employeeId: string, context: ActorContext): LeaveBalanceReport[] {
    return this.getEligiblePolicies(employeeId, context).map((policy) =>
      this.calculateBalance(employeeId, policy.id, context),
    );
  }

  /** HR-only choices for final special-leave allocation; PostgreSQL rechecks every balance. */
  getSpecialAllocationSources(employeeId: string, context: ActorContext) {
    if (
      context.actor.activeRole !== "HR" &&
      context.actor.activeRole !== "Super Admin" &&
      !this.getPendingRequestsForIndependentReviewer(context).some(
        (request) =>
          request.employeeId === employeeId && Boolean(request.policySnapshot.specialRequest),
      )
    )
      throw new Error("Only the assigned reviewer can allocate special leave balances.");
    const policies = new Map(
      this.getEligiblePolicies(employeeId, context).map((policy) => [policy.id, policy]),
    );
    return getApplicationDataServices()
      .storage.readCollection<{
        employeeId: string;
        policyId: string;
        leaveYear: number;
        balanceDays: number;
      }>("leave_database_balances")
      .filter((row) => row.employeeId === employeeId && row.balanceDays > 0)
      .flatMap((row) => {
        const policy = policies.get(row.policyId);
        return policy?.isEnabled &&
          policy.consumesBalance &&
          !policy.payTiers?.length &&
          ["Annual", "Ledger"].includes(policy.scope)
          ? [{ ...row, policyName: policy.name, isPaid: policy.isPaid }]
          : [];
      });
  }

  /**
   * Grants next-year entitlement and carries forward unused balance for every employee
   * eligible for every Annual-scoped policy. Nothing else in the system ever creates a
   * Carry-Forward or a fresh Entitlement transaction after the initial seed, so this is
   * the method that must be invoked (manually by HR, or by a future scheduled job) once
   * per calendar year to actually roll balances forward.
   *
   * Idempotent per employee+policy+targetYear: if an Entitlement transaction already
   * exists dated within targetYear, that employee/policy pair is skipped entirely so
   * calling this repeatedly (or for employees added mid-cycle) never double-grants.
   */
  runAnnualRollover(
    targetYear: number,
    context: ActorContext,
  ): Array<{
    employeeId: string;
    policyId: string;
    carriedForward: number;
    entitlementGranted: number;
  }> {
    if (context.actor.activeRole !== "HR" && context.actor.activeRole !== "Super Admin") {
      this.denyAccess(
        "Annual leave rollover denied",
        "leave-rollover",
        "Only HR or Super Admin can run the annual leave rollover.",
        context,
      );
    }
    const empService = new EmployeeService();
    const employees = empService.getEmployees(SYSTEM_CONTEXT);
    const annualPolicies = this.getPolicies().filter((p) => p.scope === "Annual" && p.isEnabled);
    const allTransactions = this.transactionRepo.list();
    const rolloverDate = new Date(Date.UTC(targetYear, 0, 1)).toISOString();

    const results: Array<{
      employeeId: string;
      policyId: string;
      carriedForward: number;
      entitlementGranted: number;
    }> = [];

    for (const emp of employees) {
      for (const policy of annualPolicies) {
        if (!this.isEmployeeEligibleForPolicy(emp, policy)) continue;

        // Idempotency guard: never grant a second Entitlement transaction for the same
        // employee/policy/year, no matter how many times this method is invoked.
        const alreadyRolled = allTransactions.some(
          (t) =>
            t.employeeId === emp.id &&
            t.policyId === policy.id &&
            t.transactionType === "Entitlement" &&
            new Date(t.date).getFullYear() === targetYear,
        );
        if (alreadyRolled) continue;

        const balanceBeforeRollover = this.calculateBalance(emp.id, policy.id, context);
        const unused = Math.max(0, balanceBeforeRollover.available);
        const carryForwardLimit = policy.carryForwardLimit ?? 0;
        const carriedForward = Math.min(unused, carryForwardLimit);

        if (carriedForward > 0) {
          this.recordTransaction(
            {
              employeeId: emp.id,
              policyId: policy.id,
              date: rolloverDate,
              transactionType: "Carry-Forward",
              days: carriedForward,
              reason: `Annual rollover ${targetYear}: carried forward ${carriedForward} unused day(s) from the prior year (policy carry-forward limit: ${carryForwardLimit}).`,
            },
            context,
          );
        }

        this.recordTransaction(
          {
            employeeId: emp.id,
            policyId: policy.id,
            date: rolloverDate,
            transactionType: "Entitlement",
            days: policy.baseEntitlementDays,
            reason: `Annual rollover ${targetYear}: new year entitlement grant.`,
          },
          context,
        );

        results.push({
          employeeId: emp.id,
          policyId: policy.id,
          carriedForward,
          entitlementGranted: policy.baseEntitlementDays,
        });
      }
    }

    return results;
  }

  async runAnnualRolloverAsync(targetYear: number, context: ActorContext): Promise<number> {
    if (typeof window === "undefined") return this.runAnnualRollover(targetYear, context).length;
    const { rolloverLeaveBalancesFn } = await import("../server-functions/leave.server.ts");
    const created = await rolloverLeaveBalancesFn({
      data: { actor: await this.serverActor(context), leaveYear: targetYear },
    });
    await this.hydrateCompatibilityCache(context);
    return created;
  }

  async exportRequestsCsv(
    filters: { status?: string; departmentId?: string; employeeId?: string },
    context: ActorContext,
  ): Promise<{ fileName: string; content: string; rowCount: number }> {
    if (typeof window === "undefined")
      throw new Error("Leave exports must run through the server.");
    const { exportLeaveRequestsFn } = await import("../server-functions/leave.server.ts");
    return exportLeaveRequestsFn({
      data: {
        actor: await this.serverActor(context),
        ...(filters.status ? { status: filters.status } : {}),
        ...(filters.departmentId ? { departmentId: filters.departmentId } : {}),
        ...(filters.employeeId ? { employeeId: filters.employeeId } : {}),
      },
    });
  }

  /**
   * Opportunistic, unattended trigger for the current calendar year's rollover - called from the
   * app shell (see OperationsAutomation in staff.tsx) alongside the other background reconciliation
   * jobs, so HR no longer has to remember to open Leave Admin and run it by hand every January.
   * This is still not a true server-side scheduled job (there is no backend to run one on): it only
   * fires when someone, any authenticated user, has the app open, exactly like the existing
   * attendance/onboarding reconciliation calls it sits alongside. runAnnualRollover's own
   * idempotency guard (skips any employee/policy/year that already has an Entitlement transaction)
   * makes it safe to call this on every reconciliation tick without ever double-granting.
   */
  autoRunAnnualRollover(): void {
    const systemContext: ActorContext = {
      actor: { ...SYSTEM_ACTOR, activeRole: "Super Admin" },
      reason: "Automatic annual leave rollover check",
    };
    try {
      this.runAnnualRollover(new Date().getFullYear(), systemContext);
    } catch (error) {
      getApplicationDataServices().audit.record({
        context: systemContext,
        action: "leave_auto_rollover_failed",
        module: "leave",
        entityType: "leave_policy",
        entityId: "annual-rollover",
        reason:
          error instanceof Error
            ? error.message
            : "Unknown error running automatic annual rollover",
        riskLevel: "Medium",
      });
    }
  }

  getSickLeavePayBreakdown(
    employeeId: string,
    additionalDays: number,
    context: ActorContext,
  ): SickPayTierBreakdown[] {
    this.requireEmployeeRead(employeeId, context, "view this employee's sick-leave calculation");
    const sickPolicy = this.getPolicies().find((p) => p.type === "Sick");
    if (!sickPolicy || !sickPolicy.payTiers || sickPolicy.payTiers.length === 0) {
      return [];
    }

    const activeStatuses: LeaveRequestStatus[] = [
      "Taken",
      "Approved",
      "Pending Line Manager",
      "Pending HR",
      "Pending Super Admin",
      "Amendment Pending Line Manager",
      "Amendment Pending HR",
    ];
    const currentYear = new Date().getFullYear();

    const alreadyTaken = this.getLeaveRequestsForEmployee(employeeId, context)
      .filter((r) => r.policyId === sickPolicy.id)
      .filter((r) => activeStatuses.includes(r.status))
      .filter((r) => parseISO(r.startDate).getFullYear() === currentYear)
      .reduce((sum, r) => sum + r.workingDaysRequested, 0);

    const result: Array<{ fromDay: number; toDay: number; payPercentage: number; days: number }> =
      [];
    const consumed = alreadyTaken;
    let remainingToAllocate = additionalDays;

    for (const tier of sickPolicy.payTiers as SickPayTier[]) {
      if (remainingToAllocate <= 0) break;

      const tierCapacity = tier.toDay - tier.fromDay + 1;
      const consumedInTier = Math.min(Math.max(consumed - (tier.fromDay - 1), 0), tierCapacity);
      const remainingCapacityInTier = tierCapacity - consumedInTier;

      if (remainingCapacityInTier <= 0) continue;

      const allocated = Math.min(remainingCapacityInTier, remainingToAllocate);
      if (allocated > 0) {
        result.push({
          fromDay: tier.fromDay,
          toDay: tier.toDay,
          payPercentage: tier.payPercentage,
          days: allocated,
        });
        remainingToAllocate -= allocated;
      }
    }

    return result;
  }
}
import { leaveYearForDate } from "./leave-year.ts";
