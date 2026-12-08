import { createServerFn } from "@tanstack/react-start";
import * as z from "zod";
import { ROLE_VALUES } from "../data/types.ts";
import {
  REQUEST_GROUPS,
  REQUEST_MODULES,
  isApprovalTask,
  type TrackedRequest,
} from "../data/request-tracking.ts";
import {
  isRequestDetailDecisionModule,
  matchingRequestApprovalTask,
  REQUEST_DETAIL_DECISION_MODULES,
  travelApprovalStage,
  TRAVEL_BOOKING_APPROVAL_PREFIX,
  type RequestDetailDecision,
} from "../data/request-detail-decision.ts";
import { resolveOrganisationIdForActor, verifyServerActorRole } from "../db/utils.server.ts";
import { listTrackedRequests } from "../db/repositories/request-tracking.repository.server.ts";
import { listTasksForActorInDatabase } from "../db/repositories/task.repository.server.ts";
import {
  decideTravelRequestInDatabase,
  closeTravelReimbursementInDatabase,
  changeTravelBookingInDatabase,
  listTravelRequestsForActor,
} from "../db/repositories/travel.repository.server.ts";
import { and, eq, gt, inArray, isNull } from "drizzle-orm";
import { getDatabaseClient } from "../db/client.ts";
import { travelRequests } from "../db/schema/travel-payroll.ts";
import { jobOffers } from "../db/schema/recruitment.ts";
import { decryptSensitiveJson } from "../db/encryption.server.ts";
import { hrIndependentReviewAssignments } from "../db/schema/hr-independent-review.ts";
import { leaveBalances, leavePolicies, leaveRequests } from "../db/schema/leave.ts";
import { approveLeaveRequestInDatabase } from "../db/repositories/leave.repository.server.ts";
import { decideTimesheetInDatabase } from "../db/repositories/timesheet.repository.server.ts";
import { decideOvertimeClaimInDatabase } from "../db/repositories/overtime.repository.server.ts";
import {
  decideAttendanceCorrectionInDatabase,
  decideSiteVisitInDatabase,
} from "../db/repositories/attendance.repository.server.ts";
import { decideTimeAway } from "../db/repositories/time-away.repository.server.ts";
import {
  decideTrainingRecordInDatabase,
  decideTrainingRequestInDatabase,
} from "../db/repositories/training.repository.server.ts";
import {
  listBulkApprovalOptions,
  recordBulkApprovals,
} from "../db/repositories/bulk-approval.repository.server.ts";
import { BULK_APPROVAL_CHUNK_SIZE } from "../data/bulk-approval.ts";
import { documentAnswersSchema } from "../data/document-requirements.ts";
import {
  resolveDocumentDecisionFields,
  decideEmployeeDocumentInDatabase,
  canFileOwnPendingHrDocument,
} from "../db/repositories/employee-document.repository.server.ts";
import { decideEmploymentDetailsInDatabase } from "../db/repositories/core-hr-lifecycle.repository.server.ts";
import { decideGoalInDatabase } from "../db/repositories/performance.repository.server.ts";
import { reviewEmployeeReferralInDatabase } from "../db/repositories/recruitment-referral.repository.server.ts";
import { reviewAssignedOfferInDatabase } from "../db/repositories/recruitment-offer.repository.server.ts";
import { approvePayrollPeriodInDatabase } from "../db/repositories/payroll.repository.server.ts";
import { STAFF_CANCELLATION_MODULES } from "../data/request-cancellation.ts";
import { cancelOwnPendingRequestInDatabase } from "../db/repositories/request-cancellation.repository.server.ts";
const Actor = z.object({
  actorId: z.string().min(1),
  actorEmail: z.string().email().optional(),
  activeRole: z.enum(ROLE_VALUES),
});
async function verify(actor: z.infer<typeof Actor>) {
  const organisationId = await resolveOrganisationIdForActor(actor.actorId, actor.actorEmail);
  const verified = await verifyServerActorRole(
    organisationId,
    actor.actorId,
    undefined,
    actor.actorEmail,
  );
  if (!verified.verified || !verified.actor?.roles.includes(actor.activeRole))
    throw new Error("Your VIA access could not be verified.");
  return { organisationId, actor: { ...verified.actor, activeRole: actor.activeRole } };
}

async function reviewerTasks(verified: Awaited<ReturnType<typeof verify>>, module: string) {
  if (
    !isRequestDetailDecisionModule(module) ||
    !["Line Manager", "HR", "Employee", "Accounts"].includes(verified.actor.activeRole)
  )
    return [];
  return listTasksForActorInDatabase(verified.organisationId, verified.actor);
}

async function assignedTask(
  verified: Awaited<ReturnType<typeof verify>>,
  module: string,
  requestId: string,
  exactTaskId?: string,
) {
  return matchingRequestApprovalTask(
    await reviewerTasks(verified, module),
    module,
    requestId,
    verified.actor.employeeId,
    exactTaskId,
  );
}

const Allocation = z
  .object({
    allocations: z
      .array(
        z
          .object({
            policyId: z.uuid(),
            leaveYear: z.number().int().min(2000).max(2200),
            days: z.number().positive().multipleOf(0.5),
          })
          .strict(),
      )
      .max(20),
    remainingPay: z.enum(["Paid", "Unpaid"]),
  })
  .strict();

async function requestDetailDecision(
  verified: Awaited<ReturnType<typeof verify>>,
  request: TrackedRequest,
  assignedVersion?: number,
  taskId?: string,
): Promise<RequestDetailDecision | undefined> {
  if (
    request.archivedAt ||
    request.group !== "Waiting" ||
    !isRequestDetailDecisionModule(request.module)
  )
    return undefined;
  const { organisationId, actor } = verified;
  const self = request.employeeId === actor.employeeId;
  const delegated = actor.activeRole === "Super Admin";
  if (self && !(delegated && request.selfAttendanceApprovalAvailable)) return undefined;
  if (!delegated && !assignedVersion) return undefined;
  const mode = self ? "self-attendance" : delegated ? "delegated" : "assigned";
  if (request.module === "Documents") {
    if (actor.activeRole !== "HR" || !assignedVersion) return undefined;
    const document = await resolveDocumentDecisionFields(
      organisationId,
      request.id,
      assignedVersion,
    );
    return document ? { module: "Documents", version: assignedVersion, mode, document } : undefined;
  }
  if (request.module === "Offers") {
    if (actor.activeRole !== "Line Manager" || !actor.userId || !assignedVersion) return undefined;
    const [offer] = await getDatabaseClient()
      .select({
        salary: jobOffers.salaryEncrypted,
        currency: jobOffers.currencyEncrypted,
        allowances: jobOffers.allowancesEncrypted,
        benefits: jobOffers.benefitsEncrypted,
        probation: jobOffers.probation,
      })
      .from(jobOffers)
      .where(
        and(
          eq(jobOffers.organisationId, organisationId),
          eq(jobOffers.id, request.id),
          eq(jobOffers.approverUserId, actor.userId),
          eq(jobOffers.status, "Pending Approval"),
          eq(jobOffers.recordVersion, assignedVersion),
          isNull(jobOffers.archivedAt),
        ),
      )
      .limit(1);
    if (!offer) return undefined;
    return {
      module: "Offers",
      version: assignedVersion,
      mode,
      reviewDetails: {
        Salary: `${decryptSensitiveJson<number>(offer.salary)} ${decryptSensitiveJson<string>(offer.currency)}`,
        Allowances: decryptSensitiveJson<string>(offer.allowances),
        Benefits: decryptSensitiveJson<string>(offer.benefits),
        Probation: offer.probation,
      },
    };
  }
  if (request.module !== "Leave") {
    const version = delegated ? request.decisionVersion : assignedVersion;
    return version
      ? {
          module: request.module,
          version,
          mode,
          ...(request.module === "Travel" && taskId?.startsWith("travel-close-")
            ? { travelClosure: true }
            : {}),
          ...(request.module === "Objectives" && request.status === "Completion Pending"
            ? { objectiveCompletion: true }
            : {}),
        }
      : undefined;
  }
  const db = getDatabaseClient();
  const [leave] = await db
    .select({
      status: leaveRequests.status,
      chain: leaveRequests.chainApprovals,
      snapshot: leaveRequests.policySnapshot,
      version: leaveRequests.recordVersion,
      days: leaveRequests.workingDaysRequested,
      createdBy: leaveRequests.createdBy,
    })
    .from(leaveRequests)
    .where(
      and(
        eq(leaveRequests.organisationId, organisationId),
        eq(leaveRequests.id, request.id),
        isNull(leaveRequests.archivedAt),
      ),
    )
    .limit(1);
  if (
    !leave ||
    leave.createdBy === actor.userId ||
    (!delegated && assignedVersion !== leave.version) ||
    ![
      "Pending HR",
      "Pending Line Manager",
      "Amendment Pending HR",
      "Amendment Pending Line Manager",
      "Cancellation Pending",
    ].includes(leave.status)
  )
    return undefined;
  const result: RequestDetailDecision = { module: "Leave", version: leave.version, mode };
  const snapshot = leave.snapshot as { specialRequest?: unknown } | null;
  const chain = Array.isArray(leave.chain) ? leave.chain : [];
  if (
    leave.status === "Pending HR" &&
    snapshot?.specialRequest &&
    chain.some((step) => step.role === "HR" && step.status === "Pending") &&
    !chain.some((step) => step.role === "Country Manager" && step.status === "Pending")
  ) {
    if (!request.employeeId) return undefined;
    const rows = await db
      .select({
        policyId: leaveBalances.policyId,
        policyName: leavePolicies.name,
        leaveYear: leaveBalances.leaveYear,
        balanceDays: leaveBalances.balanceDays,
        isPaid: leavePolicies.isPaid,
        payTiers: leavePolicies.payTiers,
      })
      .from(leaveBalances)
      .innerJoin(
        leavePolicies,
        and(
          eq(leavePolicies.id, leaveBalances.policyId),
          eq(leavePolicies.organisationId, organisationId),
        ),
      )
      .where(
        and(
          eq(leaveBalances.organisationId, organisationId),
          eq(leaveBalances.employeeId, request.employeeId),
          isNull(leaveBalances.archivedAt),
          isNull(leavePolicies.archivedAt),
          gt(leaveBalances.balanceDays, "0"),
          eq(leavePolicies.isEnabled, true),
          eq(leavePolicies.consumesBalance, true),
          inArray(leavePolicies.scope, ["Annual", "Ledger"]),
        ),
      )
      .orderBy(leavePolicies.name, leaveBalances.leaveYear);
    result.allocation = {
      requestedDays: Number(leave.days),
      sources: rows
        .filter(({ payTiers }) => !Array.isArray(payTiers) || !payTiers.length)
        .map(({ payTiers: _payTiers, ...source }) => ({
          ...source,
          balanceDays: Number(source.balanceDays),
        })),
    };
  }
  return result;
}
export const getTrackedRequestsFn = createServerFn({ method: "GET" })
  .validator((input) =>
    z
      .object({
        actor: Actor,
        scope: z.enum(["my", "organisation", "reviewed"]),
        page: z.number().int().min(1).max(100000),
        query: z.string().max(160).optional(),
        module: z.enum(["All", ...REQUEST_MODULES]).optional(),
        group: z.enum(REQUEST_GROUPS).optional(),
        employeeId: z.uuid().optional(),
      })
      .strict()
      .parse(input),
  )
  .handler(async ({ data }) => {
    const verified = await verify(data.actor);
    return listTrackedRequests(verified.organisationId, verified.actor, data);
  });

export const getTrackedRequestDetailFn = createServerFn({ method: "GET" })
  .validator((input) =>
    z
      .object({
        actor: Actor,
        module: z.enum(REQUEST_MODULES),
        requestId: z.uuid(),
        staffProfile: z.literal(true).optional(),
      })
      .strict()
      .parse(input),
  )
  .handler(async ({ data }) => {
    const verified = await verify(data.actor);
    if (data.staffProfile && !["HR", "Super Admin"].includes(verified.actor.activeRole))
      throw new Error("Staff review requires HR or Super Admin access.");
    const tasks = data.staffProfile ? [] : await reviewerTasks(verified, data.module);
    const matching = tasks.filter((task) =>
      matchingRequestApprovalTask([task], data.module, data.requestId, verified.actor.employeeId),
    );
    const task = matching.find((item) => !item.id.startsWith(TRAVEL_BOOKING_APPROVAL_PREFIX));
    const bookingTasks = matching.filter((item) =>
      item.id.startsWith(TRAVEL_BOOKING_APPROVAL_PREFIX),
    );
    const common = {
      page: 1,
      module: data.module,
      requestId: data.requestId,
      includeDetails: true,
      includeAssignedReview: matching.length > 0,
    };
    const scopes: Array<"my" | "reviewed" | "organisation"> = data.staffProfile
      ? ["organisation"]
      : [
          ...(verified.actor.employeeId ? (["my"] as const) : []),
          ...(["HR", "Line Manager", "Accounts", "Travel Admin", "Employee"].includes(
            verified.actor.activeRole ?? "",
          )
            ? (["reviewed"] as const)
            : []),
          ...(["HR", "Super Admin"].includes(verified.actor.activeRole ?? "")
            ? (["organisation"] as const)
            : []),
        ];
    for (const scope of scopes) {
      const result = await listTrackedRequests(verified.organisationId, verified.actor, {
        ...common,
        scope,
      });
      const request = result.rows[0];
      if (request) {
        // A reviewer may reopen the full trip only while the travel repository
        // independently confirms their access. A historical decision alone does
        // not grant access to a trip after its reviewer is reassigned.
        const canReadOriginalTravel =
          !request.archivedAt &&
          scope === "reviewed" &&
          request.module === "Travel" &&
          (await listTravelRequestsForActor(verified.organisationId, verified.actor)).some(
            (trip) => trip.id === request.id,
          );
        const sensitiveModule = request.actionUrl.startsWith("/staff/independent-record-reviews")
          ? request.module === "Training certificates"
            ? "Training Certificate"
            : request.module === "Profile updates"
              ? "Employment Confirmation"
              : null
          : null;
        const canReadAssignedSensitive =
          !request.archivedAt &&
          scope === "reviewed" &&
          verified.actor.activeRole === "Employee" &&
          !!verified.actor.employeeId &&
          !!sensitiveModule &&
          !!(
            await getDatabaseClient()
              .select({ id: hrIndependentReviewAssignments.id })
              .from(hrIndependentReviewAssignments)
              .where(
                and(
                  eq(hrIndependentReviewAssignments.organisationId, verified.organisationId),
                  eq(hrIndependentReviewAssignments.module, sensitiveModule),
                  eq(hrIndependentReviewAssignments.requestId, request.id),
                  eq(hrIndependentReviewAssignments.reviewerEmployeeId, verified.actor.employeeId),
                  isNull(hrIndependentReviewAssignments.archivedAt),
                ),
              )
              .limit(1)
          )[0];
        const bookingDecisions: RequestDetailDecision[] = [];
        if (
          bookingTasks.length &&
          verified.actor.activeRole === "Accounts" &&
          !request.archivedAt
        ) {
          const [trip] = await getDatabaseClient()
            .select({
              version: travelRequests.recordVersion,
              bookings: travelRequests.bookings,
              currency: travelRequests.currency,
            })
            .from(travelRequests)
            .where(
              and(
                eq(travelRequests.organisationId, verified.organisationId),
                eq(travelRequests.id, request.id),
                eq(travelRequests.status, "Pre-authorised"),
                isNull(travelRequests.archivedAt),
              ),
            )
            .limit(1);
          for (const booking of trip?.bookings ?? []) {
            if (
              booking.status !== "Pending Finance" ||
              !bookingTasks.some(
                (item) =>
                  item.id === TRAVEL_BOOKING_APPROVAL_PREFIX + booking.id &&
                  item.sourceVersion === trip?.version,
              ) ||
              !trip
            )
              continue;
            const { id, name, details, estimate } = booking;
            bookingDecisions.push({
              module: "Travel",
              version: trip.version,
              mode: "assigned",
              travelBooking: { id, name, details, estimate, currency: trip.currency },
            });
          }
        }
        return {
          request,
          bookingDecisions,
          canFileOwnDocument:
            scope === "my" &&
            request.module === "Documents" &&
            request.group === "Waiting" &&
            (await canFileOwnPendingHrDocument(
              verified.organisationId,
              verified.actor,
              request.id,
            )),
          decision: data.staffProfile
            ? undefined
            : await requestDetailDecision(verified, request, task?.sourceVersion, task?.id),
          canOpenOriginal:
            !request.archivedAt &&
            (scope !== "reviewed" ||
              verified.actor.activeRole === "HR" ||
              Boolean(task && data.module === "Payroll") ||
              canReadOriginalTravel ||
              canReadAssignedSensitive),
        };
      }
    }
    throw new Error("This request is not available to your account.");
  });
export const cancelOwnPendingRequestFn = createServerFn({ method: "POST" })
  .validator((input) =>
    z
      .object({
        actor: Actor,
        module: z.enum(STAFF_CANCELLATION_MODULES),
        requestId: z.uuid(),
        version: z.number().int().positive(),
      })
      .strict()
      .parse(input),
  )
  .handler(async ({ data }) => {
    const { organisationId, actor } = await verify(data.actor);
    await cancelOwnPendingRequestInDatabase(
      organisationId,
      data.module,
      data.requestId,
      data.version,
      actor,
    );
  });

export const getApprovalInboxFn = createServerFn({ method: "GET" })
  .validator((input) =>
    z.object({ actor: Actor, employeeId: z.uuid().optional() }).strict().parse(input),
  )
  .handler(async ({ data }) => {
    const verified = await verify(data.actor);
    if (verified.actor.activeRole === "Super Admin") return [];
    return (await listTasksForActorInDatabase(verified.organisationId, verified.actor)).filter(
      (task) =>
        isApprovalTask(task) &&
        (!data.employeeId || task.subjectEmployeeId === data.employeeId) &&
        (!task.subjectEmployeeId || task.subjectEmployeeId !== verified.actor.employeeId),
    );
  });

export const decideStaffProfileRequestFn = createServerFn({ method: "POST" })
  .validator((input) =>
    z
      .object({
        actor: Actor,
        module: z.enum(REQUEST_DETAIL_DECISION_MODULES),
        requestId: z.uuid(),
        version: z.number().int().positive(),
        decision: z.enum(["approve", "reject"]),
        comment: z.string().trim().max(500),
        inline: z.literal(true).optional(),
        specialAllocation: Allocation.optional(),
        documentAnswers: documentAnswersSchema.optional(),
        objectiveCompletion: z.literal(true).optional(),
        travelBookingId: z.uuid().optional(),
      })
      .strict()
      .parse(input),
  )
  .handler(async ({ data }) => {
    const verified = await verify(data.actor);
    const { organisationId: org, actor } = verified;
    if (!data.inline && actor.activeRole !== "HR" && actor.activeRole !== "Super Admin")
      throw new Error("Staff decisions are only available to HR and Super Admin.");
    const { module, requestId, version, decision, comment } = data;
    const approve = decision === "approve";
    if (data.travelBookingId && (module !== "Travel" || !data.inline))
      throw new Error("Arrangement decisions must be recorded from the travel request.");
    if (data.documentAnswers && (module !== "Documents" || !data.inline || !approve))
      throw new Error("Document fields are only available when verifying an employee document.");
    const override = actor.activeRole === "Super Admin" ? { recordVersion: version } : undefined;
    if (data.inline) {
      const task = await assignedTask(
        verified,
        module,
        requestId,
        data.travelBookingId ? TRAVEL_BOOKING_APPROVAL_PREFIX + data.travelBookingId : undefined,
      );
      if (!override && (!task || task.sourceVersion !== version))
        throw new Error("This request is no longer assigned to you or has changed. Refresh it.");
      if ((!approve || override || module === "Offers") && comment.length < 5)
        throw new Error("Enter a decision comment of at least five characters.");
      if (data.specialAllocation && (module !== "Leave" || !approve))
        throw new Error("Balance allocation is only available when approving special leave.");
      if (module === "Travel") {
        if (data.travelBookingId && task?.sourceVersion === version)
          return changeTravelBookingInDatabase(
            org,
            {
              requestId,
              bookingId: data.travelBookingId,
              action: decision,
              ...(comment ? { confirmation: comment } : {}),
            },
            actor,
            version,
          );
        if (task?.id.startsWith("travel-close-") && task.sourceVersion === version)
          return closeTravelReimbursementInDatabase(
            org,
            requestId,
            approve ? "close" : "reject",
            comment,
            actor,
            version,
          );
        const stage = task ? travelApprovalStage(task.id) : undefined;
        if (!stage || task?.sourceVersion !== version)
          throw new Error("This travel decision is no longer assigned to you.");
        return decideTravelRequestInDatabase(
          org,
          requestId,
          stage,
          decision,
          comment,
          actor,
          version,
        );
      }
    } else if (data.specialAllocation) {
      throw new Error("Open the full request to review and allocate special leave.");
    }
    if (data.objectiveCompletion && (module !== "Objectives" || !data.inline || !approve))
      throw new Error("Completion only applies to an objective awaiting completion.");
    switch (module) {
      case "Documents": {
        if (!data.inline || actor.activeRole !== "HR")
          throw new Error("Only HR can review employee documents.");
        const document = await resolveDocumentDecisionFields(org, requestId, version);
        if (!document) throw new Error("This document is no longer available to verify.");
        const answers = data.documentAnswers ?? {};
        return decideEmployeeDocumentInDatabase(
          org,
          requestId,
          approve ? "verify" : "reject",
          comment,
          actor,
          !approve
            ? undefined
            : document.configured
              ? { answers }
              : {
                  ...(answers["documentNumber"]
                    ? { documentNumber: answers["documentNumber"] }
                    : {}),
                  ...(answers["issuingAuthority"]
                    ? { issuingAuthority: answers["issuingAuthority"] }
                    : {}),
                  ...(answers["issueDate"]
                    ? { issueDate: z.iso.date().parse(answers["issueDate"]) }
                    : {}),
                  ...(answers["expiryDate"]
                    ? { expiryDate: z.iso.date().parse(answers["expiryDate"]) }
                    : {}),
                },
          version,
        );
      }
      case "Training certificates":
        if (!data.inline || override) break;
        return decideTrainingRecordInDatabase(
          org,
          requestId,
          approve ? "Verify" : "Reject",
          comment,
          actor,
          version,
        );
      case "Profile updates":
        if (!data.inline || override) break;
        return decideEmploymentDetailsInDatabase(
          org,
          {
            employeeId: requestId,
            decision: approve ? "Confirmed" : "Changes Requested",
            note: comment,
          },
          actor,
          version,
        );
      case "Objectives":
        if (!data.inline || override) break;
        return decideGoalInDatabase(
          org,
          requestId,
          approve ? (data.objectiveCompletion ? "complete" : "approve") : "return",
          comment,
          actor,
          version,
        );
      case "Referrals":
        if (!data.inline || override) break;
        return reviewEmployeeReferralInDatabase(
          org,
          {
            recommendationId: requestId,
            decision: approve ? "Approve" : "Decline",
            reason: comment,
          },
          actor,
          version,
        );
      case "Offers":
        if (!data.inline || override) break;
        return reviewAssignedOfferInDatabase(
          org,
          requestId,
          version,
          approve ? "approve" : "return",
          comment,
          actor,
        );
      case "Payroll":
        if (!data.inline || override) break;
        return approvePayrollPeriodInDatabase(
          org,
          requestId,
          comment,
          actor,
          version,
          approve ? "approve" : "return",
        );
      case "Leave":
        return approveLeaveRequestInDatabase(
          org,
          requestId,
          actor,
          approve ? "approve" : "decline",
          comment,
          data.specialAllocation,
          override,
          data.inline ? undefined : version,
          data.inline ? version : undefined,
        );
      case "Timesheets":
        return decideTimesheetInDatabase(
          org,
          requestId,
          approve ? "approve" : "return",
          comment,
          actor,
          override,
          version,
        );
      case "Overtime":
        return decideOvertimeClaimInDatabase(
          org,
          requestId,
          decision,
          comment,
          actor,
          override,
          version,
        );
      case "Attendance corrections":
        return decideAttendanceCorrectionInDatabase(
          org,
          requestId,
          decision,
          comment,
          actor,
          version,
          {},
          override,
        );
      case "Visits":
        return decideSiteVisitInDatabase(
          org,
          requestId,
          decision,
          comment,
          actor,
          override,
          version,
        );
      case "Training":
        return decideTrainingRequestInDatabase(
          org,
          requestId,
          null,
          approve ? "Approve" : "Reject",
          comment,
          actor,
          override,
          version,
        );
      case "Time Away":
        await decideTimeAway(
          org,
          {
            id: requestId,
            version,
            action: approve ? "Approve" : "Reject",
            note: comment,
            override,
          },
          actor,
        );
        return;
    }
    throw new Error("This decision is not available to your account.");
  });

export const getBulkApprovalOptionsFn = createServerFn({ method: "GET" })
  .validator((input) => z.object({ actor: Actor }).strict().parse(input))
  .handler(async ({ data }) => {
    const { organisationId, actor } = await verify(data.actor);
    if (actor.activeRole !== "HR" && actor.activeRole !== "Line Manager") return [];
    return listBulkApprovalOptions(organisationId, actor);
  });

export const recordBulkApprovalsFn = createServerFn({ method: "POST" })
  .validator((input) =>
    z
      .object({
        actor: Actor,
        items: z
          .array(
            z
              .object({ taskId: z.string().min(1).max(100), version: z.number().int().positive() })
              .strict(),
          )
          .min(1)
          .max(BULK_APPROVAL_CHUNK_SIZE)
          .refine((items) => new Set(items.map(({ taskId }) => taskId)).size === items.length),
        comment: z.string().trim().min(5).max(480),
      })
      .strict()
      .parse(input),
  )
  .handler(async ({ data }) => {
    const { organisationId, actor } = await verify(data.actor);
    if (actor.activeRole !== "HR" && actor.activeRole !== "Line Manager")
      throw new Error("Bulk approval is available only in HR and Line Manager views.");
    return recordBulkApprovals(organisationId, actor, data.items, data.comment);
  });
