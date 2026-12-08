import "@tanstack/react-start/server-only";
import { getReminderRules } from "./reminder-rules.repository.server.ts";
import { validateSupervisorAccount } from "./supervisor-access.repository.server.ts";

import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, isNull, lt, not, or, sql } from "drizzle-orm";

import { isSupervisorOptionalPosition } from "../../data/executive-reporting.ts";
import {
  travelApprovalComplete,
  type TravelApprovalRoute,
  type TravelRequest,
} from "../../data/travel-types.ts";
import { getDatabaseClient } from "../client.ts";
import { readObjectFile } from "../object-storage.server.ts";
import { fileMetadata } from "../schema/documents.ts";
import { employees, roles, userRoles, users } from "../schema/employee.ts";
import { costCentres, currencies, positions, projects } from "../schema/master-data.ts";
import { auditEvents, notifications } from "../schema/system.ts";
import { appSettings } from "../schema/organisation.ts";
import {
  expenseItems,
  payrollPeriods,
  reimbursements,
  travelApprovals,
  travelRequests,
} from "../schema/travel-payroll.ts";
import type { AuditActorContext } from "./master-data.repository.server.ts";
import { lockPayrollSourceAllocation } from "./payroll-allocation-lock.server.ts";
import { getApprovalRoutingSettingsInDatabase } from "./approval-routing.repository.server.ts";

type Tx = Parameters<Parameters<ReturnType<typeof getDatabaseClient>["transaction"]>[0]>[0];
type MasterTable = typeof projects | typeof costCentres | typeof currencies;

function role(actor: AuditActorContext) {
  return actor.activeRole ?? actor.roles?.[0] ?? "Employee";
}
function auditActor(actor: AuditActorContext) {
  return {
    actorUserId: actor.userId,
    actorEmployeeId: actor.employeeId,
    actorDisplayName: actor.displayName,
    activeRole: role(actor),
    actorRoles: actor.roles ?? [],
  };
}
async function activeReference(tx: Tx, table: MasterTable, org: string, id: string, label: string) {
  const [record] = await tx
    .select({ id: table.id })
    .from(table)
    .where(and(eq(table.organisationId, org), eq(table.id, id), eq(table.isActive, true)))
    .limit(1);
  if (!record) throw new Error(`Select an active ${label}.`);
}
async function userForEmployee(tx: Tx, org: string, employeeId: string) {
  const [user] = await tx
    .select({ id: users.id })
    .from(users)
    .where(
      and(
        eq(users.organisationId, org),
        eq(users.employeeId, employeeId),
        eq(users.status, "Active"),
      ),
    )
    .limit(1);
  return user?.id;
}
async function requireTravelSupervisor(tx: Tx, org: string, employeeId: string) {
  const [employee] = await tx
    .select({ supervisorId: employees.lineManagerId })
    .from(employees)
    .where(
      and(
        eq(employees.organisationId, org),
        eq(employees.id, employeeId),
        isNull(employees.archivedAt),
      ),
    )
    .limit(1);
  const account = await validateSupervisorAccount(tx, org, employeeId, employee?.supervisorId);
  const [access] = await tx
    .select({ roleId: userRoles.roleId })
    .from(userRoles)
    .innerJoin(roles, eq(roles.id, userRoles.roleId))
    .where(
      and(
        eq(userRoles.organisationId, org),
        eq(userRoles.userId, account.userId),
        inArray(roles.code, ["Line Manager", "HR"]),
      ),
    )
    .limit(1);
  if (!access)
    throw new Error("Ask HR to assign a supervisor with Line Manager or HR approval access.");
  return account;
}
async function organisationToday(tx: Tx, org: string): Promise<string> {
  const [settings] = await tx
    .select({ timezone: appSettings.timezone })
    .from(appSettings)
    .where(eq(appSettings.organisationId, org))
    .limit(1);
  if (!settings) throw new Error("Organisation working time is not configured.");
  const [row] = await tx.execute(
    sql`select (now() at time zone ${settings.timezone})::date::text as today`,
  );
  return String(row?.["today"]);
}
async function usersForRoles(tx: Tx, org: string, codes: string[]) {
  if (!codes.length) return [];
  const rows = await tx
    .select({ id: users.id })
    .from(users)
    .innerJoin(userRoles, eq(userRoles.userId, users.id))
    .innerJoin(roles, eq(roles.id, userRoles.roleId))
    .where(
      and(
        eq(users.organisationId, org),
        eq(users.status, "Active"),
        inArray(roles.code, codes as (typeof roles.code.enumValues)[number][]),
      ),
    );
  return [...new Set(rows.map((item) => item.id))];
}
async function notify(
  tx: Tx,
  org: string,
  recipients: string[],
  requestId: string,
  input: {
    title: string;
    message: string;
    key: string;
    path: string;
    priority?: "Normal" | "High";
  },
  actorUserId: string,
) {
  for (const recipientUserId of recipients)
    await tx
      .insert(notifications)
      .values({
        organisationId: org,
        recipientUserId,
        type: "Travel",
        title: input.title,
        message: input.message,
        priority: input.priority ?? "Normal",
        status: "Unread",
        deduplicationKey: input.key,
        link: { entityType: "travel-request", entityId: requestId, path: input.path },
        createdBy: actorUserId,
        updatedBy: actorUserId,
      } as typeof notifications.$inferInsert)
      .onConflictDoNothing();
}

function mapTravel(
  row: typeof travelRequests.$inferSelect,
  lines: (typeof expenseItems.$inferSelect)[],
): TravelRequest {
  return {
    id: row.id,
    databaseId: row.id,
    employeeId: row.employeeId,
    approvalRoute: row.approvalRoute,
    participants: row.participants,
    bookings: row.bookings,
    purpose: row.purpose,
    destination: row.destination,
    startDate: row.startDate,
    endDate: row.endDate,
    ...(row.projectId ? { projectId: row.projectId } : {}),
    ...(row.costCentreId ? { costCentreId: row.costCentreId } : {}),
    estTransport: Number(row.estTransport),
    estAccommodation: Number(row.estAccommodation),
    estPerDiem: Number(row.estPerDiem),
    estOther: Number(row.estOther),
    totalEstimate: Number(row.totalEstimate),
    currency: row.currency,
    ...(row.notes ? { notes: row.notes } : {}),
    ...(row.evidenceFileId ? { evidenceFileId: row.evidenceFileId } : {}),
    managerApprovalStatus: row.managerApprovalStatus,
    hrApprovalStatus: row.hrApprovalStatus,
    accountsApprovalStatus: row.accountsApprovalStatus,
    ...(row.hrNotes ? { hrNotes: row.hrNotes } : {}),
    ...(row.accountsNotes ? { accountsNotes: row.accountsNotes } : {}),
    ...(row.managerNotes ? { managerNotes: row.managerNotes } : {}),
    ...(row.managerApprovedAt ? { managerApprovedAt: row.managerApprovedAt } : {}),
    ...(row.managerApprovedBy ? { managerApprovedBy: row.managerApprovedBy } : {}),
    ...(row.hrApprovedAt ? { hrApprovedAt: row.hrApprovedAt } : {}),
    ...(row.hrApprovedBy ? { hrApprovedBy: row.hrApprovedBy } : {}),
    ...(row.accountsApprovedAt ? { accountsApprovedAt: row.accountsApprovedAt } : {}),
    ...(row.accountsApprovedBy ? { accountsApprovedBy: row.accountsApprovedBy } : {}),
    ...(row.preAuthorisedAt ? { preAuthorisedAt: row.preAuthorisedAt } : {}),
    ...(row.authorisedBudget
      ? { authorisedBudget: row.authorisedBudget as NonNullable<TravelRequest["authorisedBudget"]> }
      : {}),
    expenses: lines.map((line) => ({
      id: line.id,
      category: line.category as "Transport" | "Accommodation" | "Per Diem" | "Other",
      amount: Number(line.amount),
      currency: line.currency,
      ...(line.exchangeRate ? { exchangeRate: Number(line.exchangeRate) } : {}),
      reference: line.reference,
      date: line.date,
      ...(line.notes ? { notes: line.notes } : {}),
      ...(line.receiptFileId ? { receiptFileId: line.receiptFileId } : {}),
    })),
    ...(row.actualTotal !== null ? { actualTotal: Number(row.actualTotal) } : {}),
    ...(row.actualTotalOmr !== null ? { actualTotalOmr: Number(row.actualTotalOmr) } : {}),
    ...(row.varianceExplanation ? { varianceExplanation: row.varianceExplanation } : {}),
    ...(row.closureNotes ? { closureNotes: row.closureNotes } : {}),
    ...(row.closedAt ? { closedAt: row.closedAt } : {}),
    ...(row.closedBy ? { closedBy: row.closedBy } : {}),
    ...(row.payrollPeriodId ? { payrollPeriodId: row.payrollPeriodId } : {}),
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    createdBy: row.createdBy,
    updatedAt: row.updatedAt.toISOString(),
    updatedBy: row.updatedBy,
    ...(row.archivedAt ? { archivedAt: row.archivedAt.toISOString() } : {}),
    recordVersion: row.recordVersion,
  };
}

export async function listTravelRequestsForActor(org: string, actor: AuditActorContext) {
  if (!actor.employeeId) throw new Error("A verified employee is required.");
  const db = getDatabaseClient();
  const canReview = ["HR", "Accounts", "Super Admin"].includes(role(actor));
  const directReports =
    role(actor) === "Line Manager"
      ? db
          .select({ id: employees.id })
          .from(employees)
          .where(
            and(
              eq(employees.organisationId, org),
              eq(employees.lineManagerId, actor.employeeId),
              isNull(employees.archivedAt),
            ),
          )
      : undefined;
  const rows = await db
    .select()
    .from(travelRequests)
    .where(
      and(
        eq(travelRequests.organisationId, org),
        isNull(travelRequests.archivedAt),
        ...(canReview
          ? []
          : role(actor) === "Line Manager" && directReports
            ? [
                or(
                  eq(travelRequests.employeeId, actor.employeeId),
                  inArray(travelRequests.employeeId, directReports),
                  sql`${travelRequests.participants} @> ${JSON.stringify([{ managerId: actor.employeeId }])}::jsonb`,
                  sql`${travelRequests.participants} @> ${JSON.stringify([{ employeeId: actor.employeeId }])}::jsonb`,
                  sql`${travelRequests.approvalRoute} @> ${JSON.stringify({ kind: "HR Own Travel", reviewerEmployeeId: actor.employeeId })}::jsonb`,
                )!,
              ]
            : [
                or(
                  eq(travelRequests.employeeId, actor.employeeId),
                  sql`${travelRequests.participants} @> ${JSON.stringify([{ employeeId: actor.employeeId }])}::jsonb`,
                  sql`${travelRequests.approvalRoute} @> ${JSON.stringify({ kind: "HR Own Travel", reviewerEmployeeId: actor.employeeId })}::jsonb`,
                )!,
              ]),
      ),
    )
    .orderBy(desc(travelRequests.createdAt));
  const ids = rows.map((item) => item.id);
  const lines = ids.length
    ? await db
        .select()
        .from(expenseItems)
        .where(
          and(
            eq(expenseItems.organisationId, org),
            inArray(expenseItems.travelRequestId, ids),
            isNull(expenseItems.archivedAt),
          ),
        )
        .orderBy(expenseItems.date, expenseItems.createdAt)
    : [];
  return rows.map((item) =>
    mapTravel(
      item,
      lines.filter((line) => line.travelRequestId === item.id),
    ),
  );
}

export async function createTravelRequestInDatabase(
  org: string,
  input: {
    employeeId: string;
    participantIds?: string[] | undefined;
    purpose: string;
    destination: string;
    startDate: string;
    endDate: string;
    estTransport: number;
    estAccommodation: number;
    estPerDiem: number;
    estOther: number;
    currencyId: string;
    projectId?: string;
    costCentreId?: string;
    notes?: string;
    evidenceFileId?: string;
  },
  actor: AuditActorContext,
) {
  if (!actor.userId || !actor.employeeId || actor.employeeId !== input.employeeId)
    throw new Error("You can only request travel for yourself.");
  if (!input.purpose.trim() || !input.destination.trim())
    throw new Error("Enter the business purpose and destination.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(input.endDate))
    throw new Error("Choose valid travel dates.");
  if (input.endDate < input.startDate)
    throw new Error("The end date cannot be before the start date.");
  const estimates = [input.estTransport, input.estAccommodation, input.estPerDiem, input.estOther];
  if (estimates.some((value) => !Number.isFinite(value) || value < 0))
    throw new Error("Estimated costs must be valid non-negative amounts.");
  const db = getDatabaseClient();
  const id = randomUUID();
  await db.transaction(async (tx) => {
    if (input.startDate < (await organisationToday(tx, org)))
      throw new Error("Travel must be requested before it starts. Ask HR about a past trip.");
    const [employee] = await tx
      .select({
        id: employees.id,
        status: employees.status,
        preferredName: employees.preferredName,
        lineManagerId: employees.lineManagerId,
        employmentConfirmationStatus: employees.employmentConfirmationStatus,
        positionName: positions.name,
        positionIsActive: positions.isActive,
      })
      .from(employees)
      .leftJoin(
        positions,
        and(eq(positions.id, employees.positionId), eq(positions.organisationId, org)),
      )
      .where(and(eq(employees.organisationId, org), eq(employees.id, input.employeeId)))
      .limit(1);
    if (!employee || !["Active", "Probation", "Notice"].includes(employee.status))
      throw new Error("An active employee profile is required.");
    if (employee.employmentConfirmationStatus !== "Confirmed")
      throw new Error(
        "HR must confirm your employment details before you can request business travel.",
      );
    const managerlessExecutive =
      !employee.lineManagerId &&
      employee.positionIsActive === true &&
      isSupervisorOptionalPosition(employee.positionName ?? "");
    const [hrMembership] = await tx
      .select({ id: userRoles.userId })
      .from(userRoles)
      .innerJoin(roles, eq(roles.id, userRoles.roleId))
      .where(
        and(
          eq(userRoles.organisationId, org),
          eq(userRoles.userId, actor.userId!),
          eq(roles.code, "HR"),
        ),
      )
      .limit(1);
    const hrOwnTravel = !managerlessExecutive && Boolean(hrMembership);
    if (!employee.lineManagerId && !managerlessExecutive && !hrOwnTravel)
      throw new Error("Ask HR to assign your supervisor before requesting business travel.");
    if (employee.lineManagerId && !hrOwnTravel)
      await requireTravelSupervisor(tx, org, input.employeeId);
    const routingSettings =
      managerlessExecutive || hrOwnTravel
        ? await getApprovalRoutingSettingsInDatabase(org, tx)
        : null;
    const approvalRoute: TravelApprovalRoute =
      managerlessExecutive && routingSettings
        ? {
            kind: "Managerless Executive",
            reviewerRole: routingSettings.managerlessExecutiveTravelReviewerRole,
            notifyHr: routingSettings.managerlessExecutiveTravelNotifyHr,
          }
        : hrOwnTravel && routingSettings
          ? {
              kind: "HR Own Travel",
              reviewerEmployeeId: routingSettings.hrOwnRequestReviewerEmployeeId ?? "",
            }
          : { kind: "Standard" };
    if (approvalRoute.kind === "HR Own Travel") {
      if (!approvalRoute.reviewerEmployeeId)
        throw new Error(
          "Ask HR to choose an independent reviewer for HR staff requests in Company Setup.",
        );
      if (approvalRoute.reviewerEmployeeId === employee.id)
        throw new Error(
          "You cannot review your own travel request. Ask HR to choose another reviewer.",
        );
      const [reviewer] = await tx
        .select({ id: employees.id, status: employees.status, name: employees.preferredName })
        .from(employees)
        .where(
          and(
            eq(employees.organisationId, org),
            eq(employees.id, approvalRoute.reviewerEmployeeId),
            isNull(employees.archivedAt),
          ),
        )
        .limit(1);
      if (!reviewer || !["Active", "Probation", "Notice"].includes(reviewer.status))
        throw new Error("The selected independent reviewer is not an active employee.");
      approvalRoute.reviewerName = reviewer.name;
    }
    const routeReviewerIds =
      approvalRoute.kind === "Managerless Executive"
        ? (await usersForRoles(tx, org, [approvalRoute.reviewerRole])).filter(
            (userId) => userId !== actor.userId,
          )
        : approvalRoute.kind === "HR Own Travel"
          ? [await userForEmployee(tx, org, approvalRoute.reviewerEmployeeId)].filter(
              (userId): userId is string => Boolean(userId) && userId !== actor.userId,
            )
          : [];
    if (approvalRoute.kind !== "Standard") {
      if (!routeReviewerIds.length)
        throw new Error(
          "No independent travel reviewer is active. Ask HR to check approval routing.",
        );
      if (approvalRoute.kind === "HR Own Travel") {
        const financeReviewers = await usersForRoles(tx, org, ["Accounts"]);
        if (
          !financeReviewers.some(
            (userId) => userId !== actor.userId && !routeReviewerIds.includes(userId),
          )
        )
          throw new Error("No separate Finance reviewer is active for this trip.");
      }
    }
    const participants: NonNullable<TravelRequest["participants"]> = [];
    const participantIds = [...new Set(input.participantIds ?? [])].filter(
      (id) => id !== input.employeeId,
    );
    if (participantIds.length > 50) throw new Error("A trip can include up to 50 colleagues.");
    // Serialise overlapping requests for every traveller, including shared trips.
    for (const employeeId of [input.employeeId, ...participantIds].sort()) {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${org + ":travel:" + employeeId}))`,
      );
      const [overlap] = await tx
        .select({ id: travelRequests.id })
        .from(travelRequests)
        .where(
          and(
            eq(travelRequests.organisationId, org),
            isNull(travelRequests.archivedAt),
            not(inArray(travelRequests.status, ["Rejected", "Withdrawn"])),
            sql`${travelRequests.startDate} <= ${input.endDate}`,
            sql`${travelRequests.endDate} >= ${input.startDate}`,
            or(
              eq(travelRequests.employeeId, employeeId),
              sql`${travelRequests.participants} @> ${JSON.stringify([{ employeeId }])}::jsonb`,
            ),
          ),
        )
        .limit(1);
      if (overlap) throw new Error("A traveller already has a trip on these dates.");
      if (employeeId === input.employeeId) continue;
      const [person] = await tx
        .select()
        .from(employees)
        .where(
          and(
            eq(employees.organisationId, org),
            eq(employees.id, employeeId),
            isNull(employees.archivedAt),
          ),
        )
        .limit(1);
      if (
        !person ||
        !["Active", "Probation", "Notice"].includes(person.status) ||
        person.employmentConfirmationStatus !== "Confirmed"
      )
        throw new Error("Select colleagues with confirmed, active employment details.");
      await requireTravelSupervisor(tx, org, employeeId);
      participants.push({
        employeeId,
        name: person.preferredName,
        managerId: person.lineManagerId!,
        status: "Pending",
      });
    }
    const travellerIds = new Set([input.employeeId, ...participantIds]);
    if (
      (approvalRoute.kind === "Standard" &&
        employee.lineManagerId &&
        travellerIds.has(employee.lineManagerId)) ||
      (approvalRoute.kind === "HR Own Travel" &&
        travellerIds.has(approvalRoute.reviewerEmployeeId)) ||
      participants.some((participant) => travellerIds.has(participant.managerId))
    )
      throw new Error(
        "A traveller cannot also approve this trip as another traveller's supervisor. Submit separate trips or ask HR to confirm an independent supervisor.",
      );
    await activeReference(tx, currencies, org, input.currencyId, "currency");
    const [currency] = await tx
      .select({ code: currencies.code })
      .from(currencies)
      .where(eq(currencies.id, input.currencyId));
    if (!currency?.code) throw new Error("The selected currency has no ISO code.");
    if (input.projectId) await activeReference(tx, projects, org, input.projectId, "project");
    if (input.costCentreId)
      await activeReference(tx, costCentres, org, input.costCentreId, "cost centre");
    const [overlap] = await tx
      .select({ id: travelRequests.id })
      .from(travelRequests)
      .where(
        and(
          eq(travelRequests.organisationId, org),
          eq(travelRequests.employeeId, input.employeeId),
          isNull(travelRequests.archivedAt),
          not(inArray(travelRequests.status, ["Rejected", "Withdrawn"])),
          sql`${travelRequests.startDate} <= ${input.endDate}`,
          sql`${travelRequests.endDate} >= ${input.startDate}`,
        ),
      )
      .limit(1);
    if (overlap) throw new Error("These dates overlap an existing active travel request.");
    if (input.evidenceFileId) {
      const [file] = await tx
        .select()
        .from(fileMetadata)
        .where(and(eq(fileMetadata.organisationId, org), eq(fileMetadata.id, input.evidenceFileId)))
        .limit(1);
      if (
        !file ||
        file.storageStatus !== "Available" ||
        file.ownerEntityType !== "travel-request-evidence" ||
        file.ownerEntityId !== input.employeeId
      )
        throw new Error("The supporting file does not belong to this employee.");
    }
    const total = estimates.reduce((sum, value) => sum + value, 0);
    await tx.insert(travelRequests).values({
      id,
      organisationId: org,
      employeeId: input.employeeId,
      approvalRoute,
      managerApprovalStatus:
        managerlessExecutive && participants.length === 0 ? "Not Required" : "Pending",
      hrApprovalStatus:
        approvalRoute.kind === "HR Own Travel" ||
        (managerlessExecutive &&
          approvalRoute.kind === "Managerless Executive" &&
          approvalRoute.reviewerRole !== "HR")
          ? "Not Required"
          : "Pending",
      accountsApprovalStatus:
        managerlessExecutive &&
        approvalRoute.kind === "Managerless Executive" &&
        approvalRoute.reviewerRole !== "Accounts"
          ? "Not Required"
          : "Pending",
      purpose: input.purpose.trim(),
      participants,
      destination: input.destination.trim(),
      startDate: input.startDate,
      endDate: input.endDate,
      estTransport: String(input.estTransport),
      estAccommodation: String(input.estAccommodation),
      estPerDiem: String(input.estPerDiem),
      estOther: String(input.estOther),
      totalEstimate: String(total),
      currency: currency.code,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      ...(input.costCentreId ? { costCentreId: input.costCentreId } : {}),
      ...(input.notes?.trim() ? { notes: input.notes.trim() } : {}),
      ...(input.evidenceFileId ? { evidenceFileId: input.evidenceFileId } : {}),
      status: "Pending HR and Accounts",
      createdBy: actor.userId,
      updatedBy: actor.userId,
    } as typeof travelRequests.$inferInsert);
    const managerUserId = employee.lineManagerId
      ? await userForEmployee(tx, org, employee.lineManagerId)
      : undefined;
    for (const participant of participants) {
      const manager = await userForEmployee(tx, org, participant.managerId);
      if (manager)
        await notify(
          tx,
          org,
          [manager],
          id,
          {
            title: "Shared trip needs your approval",
            message: `${participant.name} was added to a trip to ${input.destination}. Review their participation.`,
            key: `travel-participant-${id}-${participant.employeeId}`,
            path: "/staff/travel-approvals",
          },
          actor.userId!,
        );
      const colleague = await userForEmployee(tx, org, participant.employeeId);
      if (colleague)
        await notify(
          tx,
          org,
          [colleague],
          id,
          {
            title: "You were added to a trip",
            message: `${employee.preferredName} included you in the trip to ${input.destination}. Open the trip to see its current approval steps.`,
            key: `travel-added-${id}`,
            path: `/staff/travel/${id}`,
          },
          actor.userId!,
        );
    }
    if (approvalRoute.kind === "Standard") {
      if (!managerUserId) throw new Error("Your assigned supervisor does not have active access.");
      await notify(
        tx,
        org,
        [managerUserId],
        id,
        {
          title: "Travel request awaiting review",
          message: `${employee.preferredName} requested travel to ${input.destination.trim()}.`,
          key: `travel-submitted-${id}`,
          path: "/staff/travel-approvals",
          priority: "High",
        },
        actor.userId!,
      );
      await notify(
        tx,
        org,
        await usersForRoles(tx, org, ["HR"]),
        id,
        {
          title: "Travel request submitted",
          message: `${employee.preferredName} requested travel to ${input.destination.trim()}. Supervisor approval is pending.`,
          key: `travel-submitted-${id}`,
          path: "/staff/travel-hr-approvals",
          priority: "High",
        },
        actor.userId!,
      );
    } else if (approvalRoute.kind === "Managerless Executive") {
      if (approvalRoute.notifyHr && approvalRoute.reviewerRole !== "HR")
        await notify(
          tx,
          org,
          (await usersForRoles(tx, org, ["HR"])).filter(
            (userId) => userId !== actor.userId && !routeReviewerIds.includes(userId),
          ),
          id,
          {
            title: "Executive trip submitted",
            message: `${employee.preferredName} requested travel to ${input.destination.trim()}. HR is informed; ${approvalRoute.reviewerRole === "Accounts" ? "Finance" : "HR"} will decide.`,
            key: `travel-executive-hr-info-${id}`,
            path: `/staff/travel/${id}`,
          },
          actor.userId!,
        );
      if (participants.length === 0)
        await notify(
          tx,
          org,
          routeReviewerIds,
          id,
          {
            title: "Executive trip needs your decision",
            message: `${employee.preferredName} requested travel to ${input.destination.trim()}.`,
            key: `travel-executive-review-${id}`,
            path:
              approvalRoute.reviewerRole === "Accounts"
                ? "/staff/travel-accounts-approvals"
                : "/staff/travel-hr-approvals",
            priority: "High",
          },
          actor.userId!,
        );
    } else {
      await notify(
        tx,
        org,
        routeReviewerIds,
        id,
        {
          title: "HR colleague’s travel needs your review",
          message: `${employee.preferredName} requested travel to ${input.destination.trim()}. Review the trip as the assigned independent reviewer.`,
          key: `travel-hr-own-review-${id}`,
          path: `/staff/travel/${id}`,
          priority: "High",
        },
        actor.userId!,
      );
    }
    await tx.insert(auditEvents).values({
      organisationId: org,
      ...auditActor(actor),
      action: "submit",
      module: "travel",
      entityType: "travel-request",
      entityId: id,
      afterSummary: {
        status: "Pending HR and Accounts",
        approvalRoute,
        totalEstimate: total,
        currency: currency.code,
      },
      reason: "Submitted a travel pre-authorisation request",
      riskLevel: "Medium",
    } as typeof auditEvents.$inferInsert);
  });
  return id;
}

export async function withdrawTravelRequestInDatabase(
  org: string,
  requestId: string,
  actor: AuditActorContext,
  expectedVersion?: number,
) {
  const db = getDatabaseClient();
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`select id from travel_requests where organisation_id=${org} and id=${requestId} for update`,
    );
    const [request] = await tx
      .select()
      .from(travelRequests)
      .where(
        and(
          eq(travelRequests.organisationId, org),
          eq(travelRequests.id, requestId),
          isNull(travelRequests.archivedAt),
        ),
      )
      .limit(1);
    if (!request || request.employeeId !== actor.employeeId)
      throw new Error("You can only withdraw your own travel request.");
    if (
      expectedVersion !== undefined &&
      (request.recordVersion !== expectedVersion || request.status !== "Pending HR and Accounts")
    )
      throw new Error("This request has changed. Refresh and try again.");
    if (!["Pending HR and Accounts", "Pre-authorised"].includes(request.status))
      throw new Error("This trip can no longer be cancelled.");
    if (
      request.status !== "Pending HR and Accounts" &&
      request.startDate < (await organisationToday(tx, org))
    )
      throw new Error("A trip that has already started needs HR assistance to cancel.");
    if (request.bookings.some((booking) => booking.status === "Confirmed"))
      throw new Error(
        "Ask the booking desk to cancel confirmed arrangements before cancelling this trip.",
      );
    await tx
      .update(travelRequests)
      .set({
        status: "Withdrawn",
        updatedAt: new Date(),
        updatedBy: actor.userId,
        recordVersion: sql`${travelRequests.recordVersion} + 1`,
      })
      .where(eq(travelRequests.id, requestId));
    const recipients = await usersForRoles(tx, org, ["HR", "Accounts", "Travel Admin"]);
    const [traveller] = await tx
      .select({ lineManagerId: employees.lineManagerId })
      .from(employees)
      .where(and(eq(employees.organisationId, org), eq(employees.id, request.employeeId)))
      .limit(1);
    if (traveller?.lineManagerId) {
      const manager = await userForEmployee(tx, org, traveller.lineManagerId);
      if (manager) recipients.push(manager);
    }
    for (const participant of request.participants) {
      const colleague = await userForEmployee(tx, org, participant.employeeId);
      if (colleague) recipients.push(colleague);
    }
    await notify(
      tx,
      org,
      [...new Set(recipients)].filter((id) => id !== actor.userId),
      requestId,
      {
        title: "Trip cancelled",
        message: `The trip to ${request.destination} on ${request.startDate} has been cancelled. Do not make further arrangements.`,
        key: `travel-cancelled-${requestId}`,
        path: `/staff/travel/${requestId}`,
      },
      actor.userId!,
    );
    await tx.insert(auditEvents).values({
      organisationId: org,
      ...auditActor(actor),
      action: "withdraw",
      module: "travel",
      entityType: "travel-request",
      entityId: requestId,
      beforeSummary: { status: request.status },
      afterSummary: { status: "Withdrawn" },
      reason: "Employee cancelled the travel request",
      riskLevel: "Medium",
    } as typeof auditEvents.$inferInsert);
  });
}

export async function decideTravelRequestInDatabase(
  org: string,
  requestId: string,
  stage: "Manager" | "HR" | "Accounts",
  decision: "approve" | "reject",
  reason: string | undefined,
  actor: AuditActorContext,
  expectedVersion?: number,
) {
  const db = getDatabaseClient();
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`select id from travel_requests where organisation_id=${org} and id=${requestId} for update`,
    );
    const [request] = await tx
      .select()
      .from(travelRequests)
      .where(and(eq(travelRequests.organisationId, org), eq(travelRequests.id, requestId)))
      .limit(1);
    if (!request || request.archivedAt) throw new Error("Travel request not found.");
    if (expectedVersion !== undefined && request.recordVersion !== expectedVersion)
      throw new Error("This travel request changed. Refresh before recording the decision.");
    if (
      request.employeeId === actor.employeeId ||
      request.participants.some((p) => p.employeeId === actor.employeeId)
    )
      throw new Error("You cannot approve your own travel request.");
    if (request.status !== "Pending HR and Accounts")
      throw new Error("This request is no longer awaiting approval.");
    const approvalRoute = request.approvalRoute;
    if (approvalRoute.kind === "Managerless Executive") {
      if (stage !== "Manager" && stage !== approvalRoute.reviewerRole)
        throw new Error("This stage is not required for this trip.");
      if (stage === "Manager" && request.participants.length === 0)
        throw new Error("This trip does not require a supervisor decision.");
    }
    if (approvalRoute.kind === "HR Own Travel" && stage === "HR")
      throw new Error(
        "HR cannot review its own travel request; the independent reviewer is assigned.",
      );
    const hrApprovalStatusBefore = request.hrApprovalStatus;
    if (stage === "Manager") {
      const [employee] = await tx
        .select({ lineManagerId: employees.lineManagerId })
        .from(employees)
        .where(and(eq(employees.organisationId, org), eq(employees.id, request.employeeId)))
        .limit(1);
      const assignedIndependentReviewer =
        approvalRoute.kind === "HR Own Travel" &&
        approvalRoute.reviewerEmployeeId === actor.employeeId &&
        role(actor) !== "Super Admin";
      const standardOwnerReviewer =
        approvalRoute.kind === "Standard" &&
        employee?.lineManagerId === actor.employeeId &&
        ["Line Manager", "HR"].includes(role(actor));
      const participantSupervisor =
        ["Line Manager", "HR"].includes(role(actor)) &&
        request.participants.some(
          (participant) =>
            participant.managerId === actor.employeeId && participant.status === "Pending",
        );
      if (!assignedIndependentReviewer && !standardOwnerReviewer && !participantSupervisor)
        throw new Error(
          "Only the assigned trip reviewer or a traveller's supervisor can decide this step.",
        );
      const ownerDecision = assignedIndependentReviewer || standardOwnerReviewer;
      if (
        ownerDecision &&
        request.managerApprovedBy &&
        !request.participants.some(
          (p) => p.status === "Pending" && p.managerId === actor.employeeId,
        )
      )
        throw new Error("You have already approved your assigned travellers.");
      const participants = request.participants.map((p) =>
        p.status === "Pending" && p.managerId === actor.employeeId
          ? {
              ...p,
              status: decision === "approve" ? ("Approved" as const) : ("Rejected" as const),
              decidedBy: actor.userId!,
              decidedAt: new Date().toISOString(),
            }
          : p,
      );
      // Keep the organiser's decision separately until every traveller's supervisor has decided.
      const ownerApproved =
        approvalRoute.kind === "Managerless Executive"
          ? true
          : ownerDecision
            ? decision === "approve"
            : !!request.managerApprovedBy;
      const hrStandInReview =
        approvalRoute.kind === "Standard" &&
        role(actor) === "HR" &&
        decision === "approve" &&
        request.hrApprovalStatus === "Pending";
      const hrStandInReviewerId = hrStandInReview ? actor.userId : request.hrApprovedBy;
      const hrStandInReviewedAt = hrStandInReview ? new Date().toISOString() : request.hrApprovedAt;
      const completeHrStandInReview =
        decision === "approve" &&
        ownerApproved &&
        participants.every((participant) => participant.status === "Approved") &&
        request.hrApprovalStatus === "Pending" &&
        Boolean(hrStandInReviewerId);
      await tx
        .update(travelRequests)
        .set({
          participants,
          ...(hrStandInReview || completeHrStandInReview
            ? {
                ...(completeHrStandInReview ? { hrApprovalStatus: "Approved" as const } : {}),
                hrNotes: "HR reviewed the trip as the assigned supervisor.",
                hrApprovedAt: hrStandInReviewedAt,
                hrApprovedBy: hrStandInReviewerId,
              }
            : {}),
          ...(decision === "reject" && request.hrApprovalStatus === "Pending"
            ? { hrNotes: null, hrApprovedAt: null, hrApprovedBy: null }
            : {}),
          updatedAt: new Date(),
          updatedBy: actor.userId!,
          recordVersion: sql`${travelRequests.recordVersion} + 1`,
          ...(ownerDecision && decision === "approve" ? { managerApprovedBy: actor.userId } : {}),
        })
        .where(eq(travelRequests.id, requestId));
      request.participants = participants;
      if (completeHrStandInReview) {
        request.hrApprovalStatus = "Approved";
        await tx.insert(travelApprovals).values({
          id: randomUUID(),
          organisationId: org,
          travelRequestId: requestId,
          stage: "HR",
          state: "Approved",
          decidedBy: hrStandInReviewerId!,
          decidedAt: hrStandInReviewedAt ?? new Date().toISOString(),
          reason: "HR reviewed the trip as the assigned supervisor.",
        } as typeof travelApprovals.$inferInsert);
      }
      if (
        decision === "approve" &&
        (!ownerApproved || participants.some((p) => p.status !== "Approved"))
      ) {
        await tx.insert(auditEvents).values({
          organisationId: org,
          ...auditActor(actor),
          action:
            approvalRoute.kind === "HR Own Travel" && ownerDecision
              ? "approve-independent-review"
              : "approve-participation",
          module: "travel",
          entityType: "travel-request",
          entityId: requestId,
          afterSummary: {
            participants,
            ...(approvalRoute.kind === "HR Own Travel" && ownerDecision
              ? { managerApprovedBy: actor.userId, independentReviewerEmployeeId: actor.employeeId }
              : {}),
          },
          reason:
            approvalRoute.kind === "HR Own Travel" && ownerDecision
              ? "Independent reviewer approved; participant supervisors still pending"
              : "A trip review was completed; other assigned reviewers are still pending",
          riskLevel: "Medium",
        } as typeof auditEvents.$inferInsert);
        return;
      }
    }
    if (
      stage !== "Manager" &&
      ![
        "Approved",
        ...(approvalRoute.kind === "Managerless Executive" ? ["Not Required"] : []),
      ].includes(request.managerApprovalStatus)
    )
      throw new Error("All travellers' supervisors must approve first.");
    if (
      stage !== "Manager" &&
      [request.managerApprovedBy, ...request.participants.map((p) => p.decidedBy)].includes(
        actor.userId,
      )
    )
      throw new Error(
        "A supervisor who approved this trip cannot complete another approval stage.",
      );
    if (
      stage === "Accounts" &&
      approvalRoute.kind === "Standard" &&
      request.hrApprovalStatus !== "Approved"
    )
      throw new Error("HR must approve before Finance reviews the budget.");
    if (stage === "Accounts" && request.hrApprovedBy === actor.userId)
      throw new Error("A different Finance reviewer must approve the budget.");
    if (stage === "HR" && role(actor) !== "HR")
      throw new Error("Only HR can complete the HR review.");
    if (stage === "Accounts" && role(actor) !== "Accounts")
      throw new Error("Only Accounts can complete the budget review.");
    if (decision === "reject" && (reason?.trim().length ?? 0) < 3)
      throw new Error("A clear rejection reason is required.");
    const current =
      stage === "Manager"
        ? request.managerApprovalStatus
        : stage === "HR"
          ? request.hrApprovalStatus
          : request.accountsApprovalStatus;
    if (current !== "Pending") throw new Error(`${stage} has already decided this request.`);
    const nextManager =
      stage === "Manager"
        ? decision === "approve"
          ? "Approved"
          : "Rejected"
        : request.managerApprovalStatus;
    const nextHr =
      stage === "HR"
        ? decision === "approve"
          ? "Approved"
          : "Rejected"
        : request.hrApprovalStatus;
    const nextAccounts =
      stage === "Accounts"
        ? decision === "approve"
          ? "Approved"
          : "Rejected"
        : request.accountsApprovalStatus;
    const nextStatus =
      decision === "reject"
        ? "Rejected"
        : travelApprovalComplete(approvalRoute, nextManager, nextHr, nextAccounts)
          ? "Pre-authorised"
          : "Pending HR and Accounts";
    const decidedAt = new Date().toISOString();
    const authorisedBudget =
      nextStatus === "Pre-authorised"
        ? {
            estTransport: Number(request.estTransport),
            estAccommodation: Number(request.estAccommodation),
            estPerDiem: Number(request.estPerDiem),
            estOther: Number(request.estOther),
            totalEstimate: Number(request.totalEstimate),
            currency: request.currency,
            capturedAt: decidedAt,
          }
        : request.authorisedBudget;
    await tx
      .update(travelRequests)
      .set({
        ...(stage === "Manager"
          ? {
              managerApprovalStatus: nextManager,
              managerNotes: reason?.trim() ?? null,
              managerApprovedAt: decision === "approve" ? decidedAt : null,
              managerApprovedBy:
                decision === "approve" && approvalRoute.kind !== "Managerless Executive"
                  ? (request.managerApprovedBy ?? actor.userId)
                  : null,
            }
          : {}),
        ...(stage === "HR"
          ? {
              hrApprovalStatus: nextHr,
              hrNotes: reason?.trim() ?? null,
              hrApprovedAt: decision === "approve" ? decidedAt : null,
              hrApprovedBy: decision === "approve" ? actor.userId : null,
            }
          : {}),
        ...(stage === "Accounts"
          ? {
              accountsApprovalStatus: nextAccounts,
              accountsNotes: reason?.trim() ?? null,
              accountsApprovedAt: decision === "approve" ? decidedAt : null,
              accountsApprovedBy: decision === "approve" ? actor.userId : null,
            }
          : {}),
        status: nextStatus,
        ...(nextStatus === "Pre-authorised"
          ? { preAuthorisedAt: decidedAt, authorisedBudget }
          : {}),
        updatedAt: new Date(),
        updatedBy: actor.userId!,
        recordVersion: sql`${travelRequests.recordVersion} + 1`,
      } as unknown as typeof travelRequests.$inferInsert)
      .where(eq(travelRequests.id, requestId));
    await tx.insert(travelApprovals).values({
      id: randomUUID(),
      organisationId: org,
      travelRequestId: requestId,
      stage,
      state: decision === "approve" ? "Approved" : "Rejected",
      decidedBy: actor.userId,
      reason: reason?.trim(),
    } as typeof travelApprovals.$inferInsert);
    if (decision === "approve" && nextStatus !== "Pre-authorised") {
      const nextReviewRole =
        approvalRoute.kind === "Managerless Executive"
          ? approvalRoute.reviewerRole
          : approvalRoute.kind === "HR Own Travel"
            ? "Accounts"
            : stage === "Manager" && nextHr !== "Approved"
              ? "HR"
              : "Accounts";
      await notify(
        tx,
        org,
        (await usersForRoles(tx, org, [nextReviewRole])).filter(
          (userId) => userId !== actor.userId,
        ),
        requestId,
        {
          title:
            nextReviewRole === "HR"
              ? "Travel ready for HR approval"
              : "Travel ready for Finance review",
          message: `Review the trip to ${request.destination}, ${request.startDate} to ${request.endDate}.`,
          key: `travel-next-stage-${requestId}-${stage}`,
          path:
            nextReviewRole === "HR"
              ? "/staff/travel-hr-approvals"
              : "/staff/travel-accounts-approvals",
        },
        actor.userId!,
      );
    }
    if (
      decision === "approve" &&
      approvalRoute.kind === "Standard" &&
      (stage === "HR" || (stage === "Manager" && nextHr === "Approved"))
    ) {
      const organiser = await userForEmployee(tx, org, request.employeeId);
      if (organiser)
        await notify(
          tx,
          org,
          [organiser],
          requestId,
          {
            title: "You can request travel arrangements",
            message: `Your supervisor and HR approved your trip to ${request.destination}. Request a car, flight, hotel or other arrangement if needed. Finance must approve costs before booking.`,
            key: `travel-arrangements-ready-${requestId}`,
            path: `/staff/travel/${requestId}`,
          },
          actor.userId!,
        );
    }
    const [independentReviewer] =
      approvalRoute.kind === "HR Own Travel"
        ? await tx
            .select({ name: employees.preferredName })
            .from(employees)
            .where(
              and(
                eq(employees.organisationId, org),
                eq(employees.id, approvalRoute.reviewerEmployeeId),
              ),
            )
            .limit(1)
        : [];
    const traveller = await userForEmployee(tx, org, request.employeeId);
    if (traveller)
      await notify(
        tx,
        org,
        [traveller],
        requestId,
        {
          title:
            nextStatus === "Pre-authorised"
              ? "Travel request pre-authorised"
              : decision === "reject"
                ? "Travel request rejected"
                : approvalRoute.kind === "HR Own Travel" && stage === "Manager"
                  ? "Independent travel review completed"
                  : `${stage} review completed`,
          message:
            nextStatus === "Pre-authorised"
              ? approvalRoute.kind === "Managerless Executive"
                ? `Your trip to ${request.destination} was approved by ${approvalRoute.reviewerRole === "Accounts" ? "Finance" : "HR"}. You can request arrangements now.`
                : approvalRoute.kind === "HR Own Travel"
                  ? `Your trip to ${request.destination} was approved by ${independentReviewer?.name ?? "the independent reviewer"} and Finance. You can request arrangements now.`
                  : `Your trip to ${request.destination} is pre-authorised by your supervisor, HR and Accounts.`
              : decision === "reject"
                ? `Your trip to ${request.destination} was rejected. ${reason?.trim()}`
                : approvalRoute.kind === "HR Own Travel" && stage === "Manager"
                  ? `${independentReviewer?.name ?? "The independent reviewer"} completed the first review. Finance will review costs next.`
                  : `${stage} completed its review. The remaining approvals are still required.`,
          key: `travel-decision-${requestId}-${stage}`,
          path: `/staff/travel/${requestId}`,
          priority: decision === "reject" ? "High" : "Normal",
        },
        actor.userId!,
      );
    await tx.insert(auditEvents).values({
      organisationId: org,
      ...auditActor(actor),
      action:
        approvalRoute.kind === "HR Own Travel" && stage === "Manager"
          ? actor.employeeId === approvalRoute.reviewerEmployeeId
            ? decision === "approve"
              ? "approve-independent-review"
              : "reject-independent-review"
            : decision === "approve"
              ? "approve-participation"
              : "reject-participation"
          : decision === "approve"
            ? `approve-${stage.toLowerCase()}`
            : `reject-${stage.toLowerCase()}`,
      module: "travel",
      entityType: "travel-request",
      entityId: requestId,
      beforeSummary: {
        status: request.status,
        manager: request.managerApprovalStatus,
        hr: hrApprovalStatusBefore,
        accounts: request.accountsApprovalStatus,
      },
      afterSummary: {
        status: nextStatus,
        manager: nextManager,
        hr: nextHr,
        accounts: nextAccounts,
      },
      reason: reason?.trim() ?? `${stage} approved the travel request`,
      riskLevel: "High",
    } as typeof auditEvents.$inferInsert);
  });
}

export interface TravelExpenseInput {
  id: string;
  category: "Transport" | "Accommodation" | "Per Diem" | "Other";
  amount: number;
  currencyId: string;
  exchangeRate?: number;
  reference: string;
  date: string;
  notes?: string;
  receiptFileId: string;
}

export async function submitTravelExpensesInDatabase(
  org: string,
  requestId: string,
  lines: TravelExpenseInput[],
  varianceExplanation: string,
  actor: AuditActorContext,
) {
  if (!lines.length) throw new Error("Add at least one expense line.");
  if (new Set(lines.map((line) => line.id)).size !== lines.length)
    throw new Error("Expense lines must have unique IDs.");
  const db = getDatabaseClient();
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`select id from travel_requests where organisation_id=${org} and id=${requestId} for update`,
    );
    const [request] = await tx
      .select()
      .from(travelRequests)
      .where(and(eq(travelRequests.organisationId, org), eq(travelRequests.id, requestId)))
      .limit(1);
    if (!request || request.employeeId !== actor.employeeId)
      throw new Error("You can only submit expenses for your own trip.");
    if (request.status !== "Pre-authorised")
      throw new Error("Only a pre-authorised trip can submit expenses.");
    if ((await organisationToday(tx, org)) <= request.endDate)
      throw new Error("Expenses can be submitted from the day after the trip ends.");
    let actualTotal = 0;
    let actualTotalOmr = 0;
    const inserts: (typeof expenseItems.$inferInsert)[] = [];
    for (const line of lines) {
      if (!Number.isFinite(line.amount) || line.amount <= 0)
        throw new Error("Every expense amount must be greater than zero.");
      if (!line.reference.trim())
        throw new Error("Every expense needs a bill or invoice reference.");
      if (line.category === "Other" && !line.notes?.trim())
        throw new Error("Give each Other expense a name in its description.");
      if (line.date < request.startDate || line.date > request.endDate)
        throw new Error("Every expense date must fall within the trip dates.");
      if (
        line.exchangeRate !== undefined &&
        (!Number.isFinite(line.exchangeRate) || line.exchangeRate <= 0)
      )
        throw new Error("Exchange rates must be greater than zero.");
      await activeReference(tx, currencies, org, line.currencyId, "currency");
      const [currency] = await tx
        .select({ code: currencies.code })
        .from(currencies)
        .where(eq(currencies.id, line.currencyId));
      if (!currency?.code) throw new Error("An expense currency is invalid.");
      if (currency.code !== request.currency)
        throw new Error(
          `Expense amounts must use the approved trip currency (${request.currency}). Convert foreign receipts to that currency and note the original amount and rate.`,
        );
      const rate = currency.code === "OMR" ? 1 : line.exchangeRate;
      if (!rate)
        throw new Error(`Enter the exchange rate to OMR for the ${currency.code} expense.`);
      const [file] = await tx
        .select()
        .from(fileMetadata)
        .where(and(eq(fileMetadata.organisationId, org), eq(fileMetadata.id, line.receiptFileId)))
        .limit(1);
      if (
        !file ||
        file.storageStatus !== "Available" ||
        file.ownerEntityType !== "travel-expense-receipt" ||
        file.ownerEntityId !== line.id
      )
        throw new Error("Each receipt must exist and belong to its expense line.");
      actualTotal += line.amount;
      actualTotalOmr += line.amount * rate;
      inserts.push({
        id: line.id,
        organisationId: org,
        travelRequestId: requestId,
        category: line.category,
        amount: String(line.amount),
        currency: currency.code,
        exchangeRate: String(rate),
        reference: line.reference.trim(),
        date: line.date,
        notes: line.notes?.trim(),
        receiptFileId: line.receiptFileId,
        createdBy: actor.userId,
        updatedBy: actor.userId,
      } as typeof expenseItems.$inferInsert);
    }
    const budget =
      (request.authorisedBudget as { totalEstimate?: number } | null)?.totalEstimate ??
      Number(request.totalEstimate);
    if (actualTotal > budget * 1.1 && varianceExplanation.trim().length < 5)
      throw new Error(
        "Explain why actual expenses exceed the authorised estimate by more than 10%.",
      );
    await tx
      .delete(expenseItems)
      .where(
        and(eq(expenseItems.organisationId, org), eq(expenseItems.travelRequestId, requestId)),
      );
    await tx.insert(expenseItems).values(inserts);
    await tx
      .update(travelRequests)
      .set({
        actualTotal: String(actualTotal),
        actualTotalOmr: String(actualTotalOmr),
        varianceExplanation: varianceExplanation.trim() || null,
        status: "Pending Super Admin Closure",
        closureNotes: null,
        updatedAt: new Date(),
        updatedBy: actor.userId,
        recordVersion: sql`${travelRequests.recordVersion} + 1`,
      })
      .where(eq(travelRequests.id, requestId));
    const admins = await usersForRoles(tx, org, ["Accounts"]);
    await notify(
      tx,
      org,
      admins,
      requestId,
      {
        title: "Reimbursement awaiting closure",
        message: `Expenses for ${request.destination} are ready for final review.`,
        key: `travel-closure-${requestId}-${request.recordVersion + 1}`,
        path: "/staff/travel-closures",
        priority: "High",
      },
      actor.userId!,
    );
    await tx.insert(auditEvents).values({
      organisationId: org,
      ...auditActor(actor),
      action: "submit-expenses",
      module: "travel",
      entityType: "travel-request",
      entityId: requestId,
      afterSummary: {
        status: "Pending Super Admin Closure",
        lineCount: lines.length,
        actualTotal,
        actualTotalOmr,
      },
      reason: "Submitted post-trip expenses and receipts",
      riskLevel: "High",
    } as typeof auditEvents.$inferInsert);
  });
}

export async function closeTravelWithoutExpensesInDatabase(
  org: string,
  requestId: string,
  actor: AuditActorContext,
) {
  await getDatabaseClient().transaction(async (tx) => {
    const [request] = await tx
      .select()
      .from(travelRequests)
      .where(
        and(
          eq(travelRequests.organisationId, org),
          eq(travelRequests.id, requestId),
          isNull(travelRequests.archivedAt),
        ),
      )
      .for("update")
      .limit(1);
    if (!request || request.employeeId !== actor.employeeId)
      throw new Error("Only the trip organiser can confirm that no expenses are due.");
    if (request.status !== "Pre-authorised")
      throw new Error("This trip is not ready to be completed.");
    if ((await organisationToday(tx, org)) <= request.endDate)
      throw new Error("Complete the trip before confirming that no expenses are due.");
    const closedAt = new Date().toISOString();
    await tx
      .update(travelRequests)
      .set({
        status: "Closed",
        actualTotal: "0",
        actualTotalOmr: "0",
        closureNotes: "No expenses to reimburse",
        closedAt,
        closedBy: actor.userId,
        updatedAt: new Date(),
        updatedBy: actor.userId,
        recordVersion: sql`${travelRequests.recordVersion} + 1`,
      })
      .where(eq(travelRequests.id, requestId));
    await tx.insert(auditEvents).values({
      organisationId: org,
      ...auditActor(actor),
      action: "complete-no-expenses",
      module: "travel",
      entityType: "travel-request",
      entityId: requestId,
      beforeSummary: { status: request.status },
      afterSummary: { status: "Closed", actualTotalOmr: 0 },
      reason: "Trip organiser confirmed no reimbursement is due",
      riskLevel: "Medium",
    } as typeof auditEvents.$inferInsert);
  });
}

export async function closeTravelReimbursementInDatabase(
  org: string,
  requestId: string,
  decision: "close" | "reject",
  notes: string | undefined,
  actor: AuditActorContext,
  expectedVersion?: number,
) {
  if (role(actor) !== "Accounts")
    throw new Error("Only Finance can settle or return reimbursements.");
  if (decision === "reject" && (notes?.trim().length ?? 0) < 3)
    throw new Error("A clear return reason is required.");
  const db = getDatabaseClient();
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`select id from travel_requests where organisation_id=${org} and id=${requestId} for update`,
    );
    const [request] = await tx
      .select()
      .from(travelRequests)
      .where(and(eq(travelRequests.organisationId, org), eq(travelRequests.id, requestId)))
      .limit(1);
    if (!request || request.archivedAt) throw new Error("Travel request not found.");
    if (expectedVersion !== undefined && request.recordVersion !== expectedVersion)
      throw new Error("This travel reimbursement changed. Refresh and review it again.");
    if (
      request.employeeId === actor.employeeId ||
      request.participants.some((participant) => participant.employeeId === actor.employeeId)
    )
      throw new Error("You cannot close a reimbursement for a trip you joined.");
    if (request.status !== "Pending Super Admin Closure")
      throw new Error("This reimbursement is no longer awaiting closure.");
    const traveller = await userForEmployee(tx, org, request.employeeId);
    if (decision === "close") {
      if (request.actualTotalOmr === null)
        throw new Error("The reimbursement has no verified OMR total.");
      const closedAt = new Date().toISOString();
      await tx
        .update(travelRequests)
        .set({
          status: "Closed",
          closureNotes: notes?.trim() ?? null,
          closedAt,
          closedBy: actor.userId,
          updatedAt: new Date(),
          updatedBy: actor.userId,
          recordVersion: sql`${travelRequests.recordVersion} + 1`,
        })
        .where(eq(travelRequests.id, requestId));
      await tx
        .insert(reimbursements)
        .values({
          organisationId: org,
          travelRequestId: requestId,
          employeeId: request.employeeId,
          amount: request.actualTotalOmr,
          currency: "OMR",
          status: "Ready for Payroll",
          closedAt,
          closedBy: actor.userId,
          createdBy: actor.userId,
          updatedBy: actor.userId,
        } as typeof reimbursements.$inferInsert)
        .onConflictDoUpdate({
          target: reimbursements.travelRequestId,
          set: {
            amount: request.actualTotalOmr,
            currency: "OMR",
            status: "Ready for Payroll",
            closedAt,
            closedBy: actor.userId,
            rejectionReason: null,
            updatedAt: new Date(),
            updatedBy: actor.userId,
            recordVersion: sql`${reimbursements.recordVersion} + 1`,
          },
        });
    } else {
      await tx
        .delete(expenseItems)
        .where(
          and(eq(expenseItems.organisationId, org), eq(expenseItems.travelRequestId, requestId)),
        );
      await tx
        .update(travelRequests)
        .set({
          status: "Pre-authorised",
          actualTotal: null,
          actualTotalOmr: null,
          varianceExplanation: null,
          closureNotes: notes!.trim(),
          closedAt: null,
          closedBy: null,
          updatedAt: new Date(),
          updatedBy: actor.userId,
          recordVersion: sql`${travelRequests.recordVersion} + 1`,
        })
        .where(eq(travelRequests.id, requestId));
      await tx
        .delete(reimbursements)
        .where(
          and(
            eq(reimbursements.organisationId, org),
            eq(reimbursements.travelRequestId, requestId),
          ),
        );
    }
    if (traveller)
      await notify(
        tx,
        org,
        [traveller],
        requestId,
        {
          title: decision === "close" ? "Reimbursement closed" : "Expense claim returned",
          message:
            decision === "close"
              ? `Your ${request.destination} reimbursement is ready for payroll.`
              : `Correct and resubmit the expenses for ${request.destination}. ${notes!.trim()}`,
          key: `travel-final-${requestId}-${request.recordVersion + 1}`,
          path: `/staff/travel/${requestId}`,
          priority: decision === "reject" ? "High" : "Normal",
        },
        actor.userId!,
      );
    await tx.insert(auditEvents).values({
      organisationId: org,
      ...auditActor(actor),
      action: decision,
      module: "travel",
      entityType: "travel-request",
      entityId: requestId,
      beforeSummary: { status: request.status, actualTotalOmr: request.actualTotalOmr },
      afterSummary: {
        status: decision === "close" ? "Closed" : "Pre-authorised",
        actualsCleared: decision === "reject",
      },
      reason: notes?.trim() ?? "Closed the reimbursement",
      riskLevel: "High",
    } as typeof auditEvents.$inferInsert);
  });
}

export async function readTravelFileInDatabase(
  org: string,
  requestId: string,
  expenseLineId: string | undefined,
  actor: AuditActorContext,
  bookingId?: string,
) {
  const db = getDatabaseClient();
  const [request] = await db
    .select()
    .from(travelRequests)
    .where(and(eq(travelRequests.organisationId, org), eq(travelRequests.id, requestId)))
    .limit(1);
  if (!request) throw new Error("Travel request not found.");
  if (
    request.employeeId !== actor.employeeId &&
    !request.participants.some((p) => p.employeeId === actor.employeeId) &&
    !(
      request.approvalRoute.kind === "HR Own Travel" &&
      request.approvalRoute.reviewerEmployeeId === actor.employeeId
    ) &&
    !(
      role(actor) === "Travel Admin" &&
      bookingId &&
      !expenseLineId &&
      request.bookings.some((b) => b.id === bookingId && b.status === "Confirmed")
    ) &&
    !["HR", "Accounts", "Super Admin"].includes(role(actor))
  )
    throw new Error("You are not authorised to view this travel file.");
  let fileId: string | null = request.evidenceFileId;
  if (expenseLineId) {
    const [line] = await db
      .select({ receiptFileId: expenseItems.receiptFileId })
      .from(expenseItems)
      .where(
        and(
          eq(expenseItems.organisationId, org),
          eq(expenseItems.travelRequestId, requestId),
          eq(expenseItems.id, expenseLineId),
        ),
      )
      .limit(1);
    fileId = line?.receiptFileId ?? null;
  }
  if (bookingId) fileId = request.bookings.find((b) => b.id === bookingId)?.documentFileId ?? null;
  if (!fileId) throw new Error("The requested travel file is not available.");
  return readObjectFile(
    org,
    fileId,
    {
      ...(actor.userId ? { userId: actor.userId } : {}),
      ...(actor.employeeId ? { employeeId: actor.employeeId } : {}),
      displayName: actor.displayName,
      activeRole: role(actor),
      ...(actor.roles ? { roles: actor.roles } : {}),
    },
    expenseLineId
      ? `Viewed receipt for travel expense ${expenseLineId}`
      : `Viewed supporting evidence for travel request ${requestId}`,
  );
}

export async function assignTravelReimbursementsToPayrollInDatabase(
  org: string,
  requestIds: string[],
  payrollPeriodId: string,
  actor: AuditActorContext,
) {
  if (!["Accounts", "Super Admin"].includes(role(actor)))
    throw new Error("Only Accounts or Super Admin can assign reimbursements to payroll.");
  const uniqueIds = [...new Set(requestIds)];
  if (!uniqueIds.length) throw new Error("Select at least one reimbursement.");
  const db = getDatabaseClient();
  await db.transaction(async (tx) => {
    await lockPayrollSourceAllocation(tx, org);
    const [period] = await tx
      .select()
      .from(payrollPeriods)
      .where(and(eq(payrollPeriods.organisationId, org), eq(payrollPeriods.id, payrollPeriodId)))
      .for("update")
      .limit(1);
    if (
      !period ||
      period.archivedAt ||
      !["Draft", "Collecting Inputs", "Exceptions"].includes(period.status)
    )
      throw new Error("Select a payroll period that is still collecting inputs.");
    await tx.execute(
      sql`select id from travel_requests where organisation_id=${org} and id in ${uniqueIds} for update`,
    );
    const rows = await tx
      .select()
      .from(travelRequests)
      .where(and(eq(travelRequests.organisationId, org), inArray(travelRequests.id, uniqueIds)));
    if (rows.length !== uniqueIds.length)
      throw new Error("A selected reimbursement was not found.");
    for (const request of rows) {
      if (request.archivedAt || request.status !== "Closed" || request.actualTotalOmr === null)
        throw new Error("Only closed reimbursements with a verified OMR total can enter payroll.");
      if (request.payrollPeriodId && request.payrollPeriodId !== payrollPeriodId)
        throw new Error("A reimbursement is already assigned to another payroll period.");
    }
    const activeReimbursements = await tx
      .select({ id: reimbursements.travelRequestId })
      .from(reimbursements)
      .where(
        and(
          eq(reimbursements.organisationId, org),
          inArray(reimbursements.travelRequestId, uniqueIds),
          isNull(reimbursements.archivedAt),
        ),
      );
    if (activeReimbursements.length !== uniqueIds.length)
      throw new Error("A selected reimbursement is missing or archived.");
    await tx
      .update(travelRequests)
      .set({
        payrollPeriodId,
        updatedAt: new Date(),
        updatedBy: actor.userId,
        recordVersion: sql`${travelRequests.recordVersion} + 1`,
      })
      .where(
        and(
          eq(travelRequests.organisationId, org),
          inArray(travelRequests.id, uniqueIds),
          isNull(travelRequests.payrollPeriodId),
        ),
      );
    await tx
      .update(reimbursements)
      .set({
        status: "Included in Payroll",
        updatedAt: new Date(),
        updatedBy: actor.userId,
        recordVersion: sql`${reimbursements.recordVersion} + 1`,
      })
      .where(
        and(
          eq(reimbursements.organisationId, org),
          inArray(reimbursements.travelRequestId, uniqueIds),
        ),
      );
    await tx.insert(auditEvents).values({
      organisationId: org,
      ...auditActor(actor),
      action: "assign-payroll",
      module: "travel",
      entityType: "travel-reimbursement-batch",
      entityId: payrollPeriodId,
      afterSummary: { requestIds: uniqueIds, count: uniqueIds.length },
      reason: "Assigned closed reimbursements to payroll",
      riskLevel: "High",
    } as typeof auditEvents.$inferInsert);
  });
}

export async function listTravelBookingQueue(org: string, actor: AuditActorContext) {
  if (!["Travel Admin", "Accounts", "HR", "Super Admin"].includes(role(actor)))
    throw new Error("Booking queue access is not permitted.");
  const rows = await getDatabaseClient()
    .select({
      id: travelRequests.id,
      destination: travelRequests.destination,
      startDate: travelRequests.startDate,
      endDate: travelRequests.endDate,
      status: travelRequests.status,
      currency: travelRequests.currency,
      bookings: travelRequests.bookings,
      organiser: employees.preferredName,
      participants: travelRequests.participants,
    })
    .from(travelRequests)
    .innerJoin(
      employees,
      and(eq(employees.id, travelRequests.employeeId), eq(employees.organisationId, org)),
    )
    .where(
      and(
        eq(travelRequests.organisationId, org),
        isNull(travelRequests.archivedAt),
        not(inArray(travelRequests.status, ["Rejected", "Withdrawn"])),
      ),
    )
    .orderBy(desc(travelRequests.createdAt));
  return rows
    .map(({ participants, ...r }) => ({
      ...r,
      travellers: [r.organiser, ...participants.map((p) => p.name)],
      bookings: r.bookings.filter(
        (b) => role(actor) !== "Travel Admin" || ["Approved", "Confirmed"].includes(b.status),
      ),
    }))
    .filter((r) => r.bookings.length);
}

export async function changeTravelBookingInDatabase(
  org: string,
  input: {
    requestId: string;
    action: "request" | "approve" | "reject" | "confirm" | "cancel";
    bookingId?: string | undefined;
    kind?: "Car" | "Flight" | "Hotel" | "Other" | undefined;
    name?: string | undefined;
    details?: string | undefined;
    estimate?: number | undefined;
    confirmation?: string | undefined;
    documentFileId?: string | undefined;
  },
  actor: AuditActorContext,
  expectedVersion?: number,
) {
  return getDatabaseClient().transaction(async (tx) => {
    const [trip] = await tx
      .select()
      .from(travelRequests)
      .where(
        and(
          eq(travelRequests.organisationId, org),
          eq(travelRequests.id, input.requestId),
          isNull(travelRequests.archivedAt),
        ),
      )
      .for("update")
      .limit(1);
    if (
      !trip ||
      ["Rejected", "Withdrawn", "Closed", "Pending Super Admin Closure"].includes(trip.status)
    )
      throw new Error("This trip is not open for booking changes.");
    if (expectedVersion !== undefined && trip.recordVersion !== expectedVersion)
      throw new Error("This travel arrangement changed. Refresh and review it again.");
    if (trip.endDate < (await organisationToday(tx, org)))
      throw new Error("Arrangements cannot be changed after the trip has ended.");
    if (
      trip.approvalRoute.kind !== "Standard"
        ? trip.status !== "Pre-authorised"
        : trip.managerApprovalStatus !== "Approved" || trip.hrApprovalStatus !== "Approved"
    )
      throw new Error(
        trip.approvalRoute.kind !== "Standard"
          ? "The trip reviewer must approve before arrangements can be requested."
          : "Supervisor and HR approval are required before requesting arrangements.",
      );
    const bookings = [...trip.bookings];
    let recipients: string[] = [];
    let title = "";
    if (input.action === "request") {
      if (trip.employeeId !== actor.employeeId)
        throw new Error("Only the trip organiser can request shared arrangements.");
      if (
        !input.kind ||
        !input.name?.trim() ||
        !input.details?.trim() ||
        input.estimate === undefined ||
        !Number.isFinite(input.estimate) ||
        input.estimate < 0
      )
        throw new Error("Enter the arrangement name, details and estimated cost.");
      if (bookings.length >= 50) throw new Error("This trip has reached its arrangement limit.");
      const committed = bookings
        .filter((booking) => !["Rejected", "Cancelled"].includes(booking.status))
        .reduce((sum, booking) => sum + booking.estimate, 0);
      const budget = Number(trip.totalEstimate);
      if (Math.round((committed + input.estimate) * 1000) > Math.round(budget * 1000))
        throw new Error(
          `Arrangement estimates exceed the ${trip.currency} ${budget.toFixed(3)} trip budget. Ask Finance to review the budget before requesting more.`,
        );
      bookings.push({
        id: randomUUID(),
        kind: input.kind,
        name: input.name.trim(),
        details: input.details.trim(),
        estimate: input.estimate,
        status: "Pending Finance",
        requestedBy: actor.userId!,
        requestedAt: new Date().toISOString(),
      });
      recipients = await usersForRoles(tx, org, ["Accounts"]);
      title = "Travel arrangement needs Finance approval";
    } else {
      const booking = bookings.find((b) => b.id === input.bookingId);
      if (!booking) throw new Error("Arrangement not found.");
      if (input.action === "cancel") {
        if (role(actor) !== "Travel Admin")
          throw new Error("Only Travel Admin can cancel booked arrangements.");
        if (!["Approved", "Confirmed"].includes(booking.status))
          throw new Error("Only an approved or confirmed booking can be cancelled here.");
        if (!input.confirmation?.trim())
          throw new Error("Record the provider cancellation reference or outcome.");
        booking.status = "Cancelled";
        booking.cancellationNote = input.confirmation.trim();
        title = "Travel arrangement cancelled";
        recipients = await usersForRoles(tx, org, ["Accounts"]);
      } else if (input.action === "confirm") {
        if (role(actor) !== "Travel Admin") throw new Error("Travel Admin must confirm bookings.");
        if (trip.status !== "Pre-authorised")
          throw new Error("The full trip budget must be approved before booking is confirmed.");
        if (booking.status !== "Approved")
          throw new Error("Finance must approve this arrangement first.");
        if (!input.confirmation?.trim())
          throw new Error("Enter the booking reference and instructions for the travellers.");
        booking.status = "Confirmed";
        booking.confirmation = input.confirmation.trim();
        if (input.documentFileId) {
          const [file] = await tx
            .select()
            .from(fileMetadata)
            .where(
              and(eq(fileMetadata.organisationId, org), eq(fileMetadata.id, input.documentFileId)),
            )
            .limit(1);
          if (
            !file ||
            file.storageStatus !== "Available" ||
            file.ownerEntityType !== "travel-booking-document" ||
            file.ownerEntityId !== trip.id ||
            file.createdBy !== actor.userId
          )
            throw new Error("The booking document is not available for this trip.");
          booking.documentFileId = input.documentFileId;
        }
        title = "Your travel booking is confirmed";
      } else {
        if (role(actor) !== "Accounts") throw new Error("Finance must review arrangement costs.");
        if (input.action === "approve" && trip.status !== "Pre-authorised")
          throw new Error(
            "Approve the full travel budget before approving individual arrangements.",
          );
        if (
          trip.employeeId === actor.employeeId ||
          trip.participants.some((p) => p.employeeId === actor.employeeId) ||
          booking.requestedBy === actor.userId
        )
          throw new Error("You cannot approve your own trip's costs.");
        if (booking.status !== "Pending Finance")
          throw new Error("Finance has already reviewed this arrangement.");
        if (input.action === "reject" && !input.confirmation?.trim())
          throw new Error("Explain why this arrangement is declined.");
        booking.status = input.action === "approve" ? "Approved" : "Rejected";
        if (input.confirmation?.trim()) booking.confirmation = input.confirmation.trim();
        if (booking.status === "Approved")
          recipients = await usersForRoles(tx, org, ["Travel Admin"]);
        title =
          booking.status === "Approved"
            ? "Travel arrangement approved — ready to book"
            : "Travel arrangement declined";
      }
      booking.decidedBy = actor.userId!;
      booking.decidedAt = new Date().toISOString();
    }
    for (const employeeId of [trip.employeeId, ...trip.participants.map((p) => p.employeeId)]) {
      const user = await userForEmployee(tx, org, employeeId);
      if (user) recipients.push(user);
    }
    await tx
      .update(travelRequests)
      .set({
        bookings,
        updatedAt: new Date(),
        updatedBy: actor.userId!,
        recordVersion: sql`${travelRequests.recordVersion} + 1`,
      })
      .where(eq(travelRequests.id, trip.id));
    const affectedBooking =
      input.action === "request"
        ? bookings.at(-1)
        : bookings.find((booking) => booking.id === input.bookingId);
    if (!affectedBooking) throw new Error("Arrangement not found.");
    await notify(
      tx,
      org,
      [...new Set(recipients)],
      trip.id,
      {
        title,
        message: `${trip.destination}, ${trip.startDate} to ${trip.endDate}. ${input.name ?? bookings.find((b) => b.id === input.bookingId)?.name ?? ""}`,
        key: `travel-booking-${trip.id}-${trip.recordVersion + 1}`,
        path:
          input.action === "request"
            ? `/staff/request-detail/Travel/${trip.id}#booking-${affectedBooking.id}`
            : `/staff/travel/${trip.id}#booking-${affectedBooking.id}`,
      },
      actor.userId!,
    );
    await tx.insert(auditEvents).values({
      organisationId: org,
      ...auditActor(actor),
      action: `booking-${input.action}`,
      module: "travel",
      entityType: "travel-request",
      entityId: trip.id,
      beforeSummary: { bookings: trip.bookings },
      afterSummary: { bookings },
      reason: "Travel arrangement workflow",
      riskLevel: "Medium",
    } as typeof auditEvents.$inferInsert);
  });
}

export async function processTravelWorker(now = new Date()) {
  const db = getDatabaseClient();
  const cutoff = new Date(now.getTime() - 60 * 60 * 1000);
  const pending = await db
    .select()
    .from(travelRequests)
    .where(
      and(
        isNull(travelRequests.archivedAt),
        or(
          and(
            eq(travelRequests.status, "Pending HR and Accounts"),
            lt(travelRequests.createdAt, cutoff),
          ),
          and(
            eq(travelRequests.status, "Pending Super Admin Closure"),
            lt(travelRequests.updatedAt, cutoff),
          ),
        ),
      ),
    );
  let reminders = 0;
  const rulesByOrg = new Map<string, Awaited<ReturnType<typeof getReminderRules>>>();
  for (const pendingRequest of pending) {
    let rules = rulesByOrg.get(pendingRequest.organisationId);
    if (!rules) {
      rules = await getReminderRules(pendingRequest.organisationId);
      rulesByOrg.set(pendingRequest.organisationId, rules);
    }
    const waitingSince =
      pendingRequest.status === "Pending Super Admin Closure"
        ? pendingRequest.updatedAt
        : pendingRequest.createdAt;
    if (
      !rules.travelEnabled ||
      now.getTime() - waitingSince.getTime() < rules.travelAfterHours * 3600000
    )
      continue;
    await db.transaction(async (tx) => {
      const [request] = await tx
        .select()
        .from(travelRequests)
        .where(
          and(
            eq(travelRequests.organisationId, pendingRequest.organisationId),
            eq(travelRequests.id, pendingRequest.id),
            isNull(travelRequests.archivedAt),
          ),
        )
        .for("update")
        .limit(1);
      if (!request || request.recordVersion !== pendingRequest.recordVersion) return;
      const stages: { name: string; recipients: string[]; path: string }[] = [];
      if (request.status === "Pending Super Admin Closure") {
        stages.push({
          name: "reimbursement closure",
          recipients: await usersForRoles(tx, request.organisationId, ["Accounts"]),
          path: "/staff/travel-closures",
        });
      } else if (request.status === "Pending HR and Accounts") {
        if (request.managerApprovalStatus === "Pending") {
          let manager: string | undefined;
          if (request.approvalRoute.kind === "Standard") {
            const [employee] = await tx
              .select({ manager: employees.lineManagerId })
              .from(employees)
              .where(
                and(
                  eq(employees.organisationId, request.organisationId),
                  eq(employees.id, request.employeeId),
                ),
              )
              .limit(1);
            if (employee?.manager)
              manager = await userForEmployee(tx, request.organisationId, employee.manager);
          }
          const managers = new Set<string>();
          if (manager && !request.managerApprovedBy) managers.add(manager);
          for (const participant of request.participants.filter((p) => p.status === "Pending")) {
            const user = await userForEmployee(tx, request.organisationId, participant.managerId);
            if (user) managers.add(user);
          }
          if (managers.size)
            stages.push({
              name: "manager approval",
              recipients: [...managers],
              path: "/staff/travel-approvals",
            });
          if (request.approvalRoute.kind === "HR Own Travel" && !request.managerApprovedBy) {
            const independentReviewer = await userForEmployee(
              tx,
              request.organisationId,
              request.approvalRoute.reviewerEmployeeId,
            );
            if (independentReviewer)
              stages.push({
                name: "independent travel review",
                recipients: [independentReviewer],
                path: `/staff/travel/${request.id}`,
              });
          }
        }
        if (
          request.hrApprovalStatus === "Pending" &&
          ["Approved", "Not Required"].includes(request.managerApprovalStatus) &&
          (request.approvalRoute.kind === "Standard" ||
            (request.approvalRoute.kind === "Managerless Executive" &&
              request.approvalRoute.reviewerRole === "HR"))
        )
          stages.push({
            name: "HR approval",
            recipients: await usersForRoles(tx, request.organisationId, ["HR"]),
            path: "/staff/travel-hr-approvals",
          });
        if (
          request.accountsApprovalStatus === "Pending" &&
          ["Approved", "Not Required"].includes(request.managerApprovalStatus) &&
          (request.approvalRoute.kind === "Standard"
            ? request.hrApprovalStatus === "Approved"
            : request.approvalRoute.kind === "HR Own Travel"
              ? request.hrApprovalStatus === "Not Required"
              : request.approvalRoute.reviewerRole === "Accounts")
        )
          stages.push({
            name: "Finance approval",
            recipients: await usersForRoles(tx, request.organisationId, ["Accounts"]),
            path: "/staff/travel-accounts-approvals",
          });
      }
      const traveller = await userForEmployee(tx, request.organisationId, request.employeeId);
      for (const stage of stages) {
        const recipients = [...new Set(stage.recipients)].filter((id) => id !== traveller);
        const key = `travel-worker-${request.id}-${stage.name}-${request.recordVersion}`;
        const existing = await tx
          .select({ id: notifications.id })
          .from(notifications)
          .where(
            and(
              eq(notifications.organisationId, request.organisationId),
              eq(notifications.deduplicationKey, key),
            ),
          )
          .limit(1);
        await notify(
          tx,
          request.organisationId,
          recipients,
          request.id,
          {
            title: "Travel action overdue",
            message: `The ${request.destination} travel request is awaiting ${stage.name}.`,
            key,
            path: stage.path,
            priority: "High",
          },
          request.updatedBy,
        );
        if (!existing.length) reminders += recipients.length;
      }
    });
  }
  const completedTrips = await db
    .select()
    .from(travelRequests)
    .innerJoin(appSettings, eq(appSettings.organisationId, travelRequests.organisationId))
    .where(
      and(
        eq(travelRequests.status, "Pre-authorised"),
        lt(
          travelRequests.endDate,
          sql`(${now.toISOString()}::timestamptz at time zone ${appSettings.timezone})::date`,
        ),
        isNull(travelRequests.archivedAt),
      ),
    );
  for (const { travel_requests: request } of completedTrips) {
    await db.transaction(async (tx) => {
      const traveller = await userForEmployee(tx, request.organisationId, request.employeeId);
      if (!traveller) return;
      const key = `travel-expenses-due-${request.id}`;
      const existing = await tx
        .select({ id: notifications.id })
        .from(notifications)
        .where(
          and(
            eq(notifications.organisationId, request.organisationId),
            eq(notifications.deduplicationKey, key),
          ),
        )
        .limit(1);
      await notify(
        tx,
        request.organisationId,
        [traveller],
        request.id,
        {
          title: "Submit your travel expenses",
          message: `Your trip to ${request.destination} has ended. Add bills and receipts for reimbursement.`,
          key,
          path: `/staff/travel/${request.id}`,
        },
        request.updatedBy,
      );
      if (!existing.length) reminders += 1;
    });
  }
  return { reviewed: pending.length + completedTrips.length, reminders };
}
