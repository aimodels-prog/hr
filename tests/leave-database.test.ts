import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

import postgres from "postgres";
import {
  getAppSettings,
  saveAppSettings,
} from "../src/lib/db/repositories/settings.repository.server.ts";
import { processLeaveUsageReminders } from "../src/lib/db/repositories/leave-reminder.repository.server.ts";
import { listTasksForActorInDatabase } from "../src/lib/db/repositories/task.repository.server.ts";
import { listTrackedRequests } from "../src/lib/db/repositories/request-tracking.repository.server.ts";
import { cancelOwnPendingRequestInDatabase } from "../src/lib/db/repositories/request-cancellation.repository.server.ts";

import {
  approveLeaveRequestInDatabase,
  grantSickLeaveBackdatePermission,
  createLeaveRequestInDatabase,
  exportLeaveRequestsCsvInDatabase,
  listLeaveSnapshotForActor,
  quoteAnnualFundingForOwnRequest,
  processScheduledLeaveRollover,
  requestLeaveChangeInDatabase,
  rolloverLeaveBalancesInDatabase,
  setEmployeeLeaveBalanceInDatabase,
  updateLeavePolicyInDatabase,
} from "../src/lib/db/repositories/leave.repository.server.ts";

const testDatabaseUrl = process.env["VIA_HR_TEST_DATABASE_URL"]?.trim();
if (testDatabaseUrl) process.env["DATABASE_URL"] = testDatabaseUrl;

function isoDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function futureMonday(): Date {
  const date = new Date();
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCDate(date.getUTCDate() + 75);
  while (date.getUTCDay() !== 1) date.setUTCDate(date.getUTCDate() + 1);
  // This scenario also extends the request by a day; keep the fixture in one entitlement year.
  if (date.getUTCMonth() === 11 && date.getUTCDate() > 25) date.setUTCDate(date.getUTCDate() + 7);
  return date;
}

test(
  "leave is scoped, policy-driven and concurrency-safe in PostgreSQL",
  { skip: !testDatabaseUrl },
  async () => {
    assert.match(new URL(testDatabaseUrl!).pathname.slice(1).toLowerCase(), /(test|scratch)/);
    const sql = postgres(testDatabaseUrl!, { max: 5, prepare: false });
    const organisationId = randomUUID();
    const departmentId = randomUUID();
    const positionId = randomUUID();
    const locationId = randomUUID();
    const employmentTypeId = randomUUID();
    const managerEmployeeId = randomUUID();
    const managerUserId = randomUUID();
    const hrEmployeeId = randomUUID();
    const hrUserId = randomUUID();
    const employeeId = randomUUID();
    const employeeUserId = randomUUID();
    const colleagueEmployeeId = randomUUID();
    const colleagueUserId = randomUUID();
    const annualPolicyId = randomUUID();
    const sickPolicyId = randomUUID();
    const balanceId = randomUUID();
    const createdAt = new Date();
    const start = futureMonday();
    const updatedYearEntitlement = start.getUTCFullYear() === createdAt.getUTCFullYear() ? 35 : 30;
    const end = new Date(start);
    end.setUTCDate(end.getUTCDate() + 4);
    const holiday = new Date(start);
    holiday.setUTCDate(holiday.getUTCDate() + 2);
    const actor = (userId: string, employee: string, role: "Employee" | "Line Manager" | "HR") => ({
      userId,
      employeeId: employee,
      displayName: `${role} database test`,
      roles: role === "Employee" ? (["Employee"] as const) : (["Employee", role] as const),
      activeRole: role,
    });

    try {
      await sql`
        INSERT INTO organisations (id, name, slug, is_active, created_by, updated_by, created_at, updated_at)
        VALUES (${organisationId}, 'Leave Database Test', ${`leave-${organisationId}`}, true,
          ${hrUserId}, ${hrUserId}, ${createdAt}, ${createdAt})
      `;
      for (const [table, id, name, code] of [
        ["departments", departmentId, "Operations", "OPS"],
        ["positions", positionId, "Coordinator", "COORD"],
        ["employment_types", employmentTypeId, "Full-time", "FT"],
      ] as const) {
        await sql.unsafe(
          `INSERT INTO ${table} (id, organisation_id, name, code, is_active, order_index, created_by, updated_by, created_at, updated_at)
           VALUES ($1, $2, $3, $4, true, 1, $5, $5, $6, $6)`,
          [id, organisationId, name, code, hrUserId, createdAt],
        );
      }
      await sql`
        INSERT INTO locations (
          id, organisation_id, name, code, is_active, order_index, latitude, longitude,
          radius_meters, is_clock_in_site, created_by, updated_by, created_at, updated_at
        ) VALUES (
          ${locationId}, ${organisationId}, 'Muscat Office', 'MCT', true, 1, 23.588, 58.383,
          150, true, ${hrUserId}, ${hrUserId}, ${createdAt}, ${createdAt}
        )
      `;
      const people = [
        [managerEmployeeId, managerUserId, "Manager", null],
        [hrEmployeeId, hrUserId, "HR Reviewer", null],
        [employeeId, employeeUserId, "Employee", managerEmployeeId],
        [colleagueEmployeeId, colleagueUserId, "Colleague", managerEmployeeId],
      ] as const;
      for (const [personEmployeeId, personUserId, name, lineManagerId] of people) {
        await sql`
          INSERT INTO employees (
            id, organisation_id, employee_number, legal_name, preferred_name, work_email,
            department_id, position_id, location_id, employment_type_id, line_manager_id,
            status, start_date, gender, nationality, created_by, updated_by, created_at, updated_at
          ) VALUES (
            ${personEmployeeId}, ${organisationId}, ${`LV-${personEmployeeId.slice(0, 6)}`}, ${name}, ${name},
            ${`${personEmployeeId}@viahr.test`}, ${departmentId}, ${positionId}, ${locationId},
            ${employmentTypeId}, ${lineManagerId}, 'Active', '2020-01-01', 'Male', 'Omani',
            ${hrUserId}, ${hrUserId}, ${createdAt}, ${createdAt}
          )
        `;
        await sql`
          INSERT INTO users (
            id, organisation_id, employee_id, display_name, workspace_email, status,
            created_by, updated_by, created_at, updated_at
          ) VALUES (
            ${personUserId}, ${organisationId}, ${personEmployeeId}, ${name},
            ${`${personEmployeeId}@viahr.test`}, 'Active', ${hrUserId}, ${hrUserId}, ${createdAt}, ${createdAt}
          )
        `;
      }
      const roleRows = await sql<{ id: string; code: "Employee" | "Line Manager" | "HR" }[]>`
        SELECT id, code FROM roles WHERE code IN ('Employee', 'Line Manager', 'HR')
      `;
      const roleIds = Object.fromEntries(roleRows.map((row) => [row.code, row.id])) as Record<
        "Employee" | "Line Manager" | "HR",
        string
      >;
      for (const [userId, role] of [
        [managerUserId, "Line Manager"],
        [hrUserId, "HR"],
      ] as const) {
        await sql`
          INSERT INTO user_roles (organisation_id, user_id, role_id, assigned_by)
          VALUES (${organisationId}, ${userId}, ${roleIds[role]}, ${hrUserId})
        `;
      }
      await sql`
        INSERT INTO app_settings (
          organisation_id, timezone, base_currency, working_days, standard_daily_hours,
          standard_weekly_hours, leave_year_start, leave_year_end, document_reminder_days,
          employee_number_format, candidate_reference_format, created_by, updated_by
        ) VALUES (
          ${organisationId}, 'Asia/Muscat', 'OMR', ${[1, 2, 3, 4, 5]}, 8, 40,
          '01-01', '12-31', ${[60, 30, 14, 7]}, 'VIA-{YYYY}-{SEQ}', 'CAN-{YYYY}-{SEQ}',
          ${hrUserId}, ${hrUserId}
        )
      `;
      assert.equal(
        (await getAppSettings(organisationId)).leaveIncludesWeekends,
        true,
        "unset defaults to including weekends",
      );
      await sql`UPDATE app_settings SET additional_settings='{"leaveIncludesWeekends":false}'::jsonb WHERE organisation_id=${organisationId}`;
      await sql`
        INSERT INTO public_holidays (
          id, organisation_id, name, code, holiday_date, location_id, is_active, order_index,
          created_by, updated_by, created_at, updated_at
        ) VALUES (
          ${randomUUID()}, ${organisationId}, 'Test Public Holiday', 'TPH', ${isoDate(holiday)},
          ${locationId}, true, 1, ${hrUserId}, ${hrUserId}, ${createdAt}, ${createdAt}
        )
      `;
      await sql`
        INSERT INTO leave_policies (
          id, organisation_id, code, name, type, category, description, is_paid,
          base_entitlement_days, scope, accrual_mode, carry_forward_limit,
          allow_negative_balance, requires_attachment, requires_handover_contact,
          counts_toward_gratuity, approval_chain, notice_rules, is_enabled, is_statutory,
          consumes_balance, created_by, updated_by, created_at, updated_at
        ) VALUES
        (${annualPolicyId}, ${organisationId}, 'AL', 'Annual Leave', 'Annual', 'Statutory',
          'Annual leave policy used by the database test', true, 30, 'Annual', 'Upfront', 10,
          false, false, true, true, ${sql.json(["Line Manager", "HR"])},
          ${sql.json({ enabled: true, shortLeaveMaxDays: 5, shortLeaveNoticeDays: 14, longLeaveNoticeDays: 60 })},
          true, true, true, ${hrUserId}, ${hrUserId}, ${createdAt}, ${createdAt}),
        (${sickPolicyId}, ${organisationId}, 'SICK', 'Sick Leave', 'Sick', 'Statutory',
          'Sick leave evidence policy used by the database test', true, 14, 'Annual', 'Upfront', 0,
          false, true, false, true, ${sql.json(["Line Manager", "HR"])}, null,
          true, true, true, ${hrUserId}, ${hrUserId}, ${createdAt}, ${createdAt})
      `;
      await sql`
        INSERT INTO leave_balances (
          id, organisation_id, employee_id, policy_id, leave_year, balance_days,
          created_by, updated_by, created_at, updated_at
        ) VALUES (${balanceId}, ${organisationId}, ${employeeId}, ${annualPolicyId},
          ${start.getUTCFullYear()}, 30, ${hrUserId}, ${hrUserId}, ${createdAt}, ${createdAt})
      `;
      await sql`
        INSERT INTO leave_transactions (
          id, organisation_id, employee_id, policy_id, date, transaction_type, days, reason,
          reference_id, actor_user_id, created_by, updated_by, created_at, updated_at
        ) VALUES (${randomUUID()}, ${organisationId}, ${employeeId}, ${annualPolicyId},
          ${`${start.getUTCFullYear()}-01-01`}, 'Entitlement', 30, 'Annual leave allowance',
          ${balanceId}, ${hrUserId}, ${hrUserId}, ${hrUserId}, ${createdAt}, ${createdAt})
      `;

      const employeeActor = actor(employeeUserId, employeeId, "Employee");
      const managerActor = actor(managerUserId, managerEmployeeId, "Line Manager");
      const hrActor = actor(hrUserId, hrEmployeeId, "HR");
      await sql`UPDATE employees SET profile_setup_status = 'In Progress', employment_confirmation_status = 'Pending HR Review' WHERE id = ${employeeId}`;
      await assert.rejects(
        createLeaveRequestInDatabase(
          organisationId,
          {
            employeeId,
            policyId: annualPolicyId,
            startDate: isoDate(start),
            endDate: isoDate(end),
            reason: "Profile setup bypass check",
            handoverContactId: colleagueEmployeeId,
          },
          employeeActor,
        ),
        /HR must confirm your employment details/,
      );
      await sql`UPDATE employees SET profile_setup_status = 'Completed', employment_confirmation_status = 'Confirmed' WHERE id = ${employeeId}`;
      await assert.rejects(
        createLeaveRequestInDatabase(
          organisationId,
          {
            employeeId,
            policyId: sickPolicyId,
            startDate: isoDate(start),
            endDate: isoDate(start),
            reason: "Medical appointment",
          },
          employeeActor,
        ),
        /Supporting evidence is required/,
      );
      const secondHrUserId = randomUUID();
      const inactiveHrUserId = randomUUID();
      const foreignHrUserId = randomUUID();
      const foreignOrgId = randomUUID();
      await sql`INSERT INTO organisations (id, name, slug, is_active, created_by, updated_by)
        VALUES (${foreignOrgId}, 'Other leave organisation', ${`leave-other-${foreignOrgId}`}, true, ${hrUserId}, ${hrUserId})`;
      for (const [id, org, status] of [
        [secondHrUserId, organisationId, "Active"],
        [inactiveHrUserId, organisationId, "Suspended"],
        [foreignHrUserId, foreignOrgId, "Active"],
      ] as const) {
        const noticeEmployeeId = randomUUID();
        const noticeMasterIds = [departmentId, positionId, locationId, employmentTypeId];
        if (org !== organisationId) {
          for (const [index, table] of [
            "departments",
            "positions",
            "locations",
            "employment_types",
          ].entries()) {
            const masterId = randomUUID();
            noticeMasterIds[index] = masterId;
            await sql.unsafe(
              `INSERT INTO ${table} (id, organisation_id, name, code, is_active, order_index, created_by, updated_by)
              VALUES ($1, $2, 'Other organisation master', 'OTHER', true, 1, $3, $3)`,
              [masterId, org, hrUserId],
            );
          }
        }
        await sql`INSERT INTO employees (id, organisation_id, employee_number, legal_name, preferred_name, work_email,
          department_id, position_id, location_id, employment_type_id, status, start_date, created_by, updated_by)
          VALUES (${noticeEmployeeId}, ${org}, ${`HR-${id.slice(0, 6)}`}, 'HR notification test', 'HR', ${`${id}@viahr.test`},
          ${noticeMasterIds[0]!}, ${noticeMasterIds[1]!}, ${noticeMasterIds[2]!}, ${noticeMasterIds[3]!}, 'Active', '2020-01-01', ${hrUserId}, ${hrUserId})`;
        await sql`INSERT INTO users (id, organisation_id, employee_id, display_name, workspace_email, status, created_by, updated_by)
          VALUES (${id}, ${org}, ${noticeEmployeeId}, 'HR notification test', ${`${id}@viahr.test`}, ${status}, ${hrUserId}, ${hrUserId})`;
        await sql`INSERT INTO user_roles (organisation_id, user_id, role_id, assigned_by)
          VALUES (${org}, ${id}, ${roleIds.HR}, ${hrUserId})`;
      }
      const requestId = await createLeaveRequestInDatabase(
        organisationId,
        {
          employeeId,
          policyId: annualPolicyId,
          startDate: isoDate(start),
          endDate: isoDate(end),
          reason: "",
          handoverContactId: colleagueEmployeeId,
        },
        employeeActor,
      );
      let snapshot = await listLeaveSnapshotForActor(organisationId, employeeActor);
      const submitted = snapshot.requests.find((item) => item.id === requestId);
      assert.equal(submitted?.workingDaysRequested, 4, "the public holiday must not count");
      assert.equal(submitted?.policySnapshot.workingDates?.length, 4);
      assert.ok(!submitted?.policySnapshot.workingDates?.includes(isoDate(holiday)));
      assert.equal(submitted?.status, "Pending Line Manager");
      assert.equal(submitted?.lineManagerName, "Manager");
      const submissionNotices = await sql`
        SELECT recipient_user_id, type, message, priority, link FROM notifications
        WHERE organisation_id = ${organisationId} AND link->>'entityId' = ${requestId}
      `;
      assert.deepEqual(
        submissionNotices.map((item) => item.recipient_user_id).sort(),
        [employeeUserId, managerUserId, hrUserId, secondHrUserId].sort(),
        "Acknowledge the employee and notify only the assigned manager and this organisation's active HR users",
      );
      const ownerNotice = submissionNotices.find(
        (item) => item.recipient_user_id === employeeUserId,
      );
      assert.equal(ownerNotice?.type, "workflow.request_update");
      assert.equal(ownerNotice?.link.path, "/staff/requests?view=my");
      assert.equal(
        submissionNotices.find((item) => item.recipient_user_id === managerUserId)?.type,
        "leave_approval",
      );
      for (const notice of submissionNotices.filter((item) => item.type === "leave_submitted")) {
        assert.equal(notice.priority, "Normal");
        assert.match(notice.message, /Awaiting line manager approval/);
        assert.doesNotMatch(notice.message, /Family travel arrangements/);
        assert.equal(notice.link.path, "/staff/leave-admin");
      }
      await assert.rejects(
        approveLeaveRequestInDatabase(organisationId, requestId, hrActor, "approve"),
        /assigned approver/,
      );
      await approveLeaveRequestInDatabase(organisationId, requestId, managerActor, "approve");
      snapshot = await listLeaveSnapshotForActor(organisationId, hrActor);
      assert.equal(snapshot.requests.find((item) => item.id === requestId)?.status, "Pending HR");
      assert.equal(
        snapshot.requests.find((item) => item.id === requestId)?.chainApprovals[0]?.approverName,
        "Manager",
      );
      const [hrApprovalNotice] = await sql`SELECT count(*)::int AS count FROM notifications
        WHERE recipient_user_id = ${hrUserId} AND type = 'leave_approval' AND link->>'entityId' = ${requestId}`;
      assert.equal(
        hrApprovalNotice.count,
        1,
        "The later actionable HR approval notice is separate from the submission FYI",
      );
      const decisions = await Promise.allSettled([
        approveLeaveRequestInDatabase(organisationId, requestId, hrActor, "approve"),
        approveLeaveRequestInDatabase(organisationId, requestId, hrActor, "approve"),
      ]);
      assert.equal(decisions.filter((item) => item.status === "fulfilled").length, 1);
      const [balance] = await sql`SELECT balance_days FROM leave_balances WHERE id = ${balanceId}`;
      assert.equal(Number(balance?.balance_days), 26);
      const [officeNotice] = await sql`
        SELECT count(*)::int AS count FROM notifications
        WHERE recipient_user_id = ${colleagueUserId} AND type = 'leave_approved'
      `;
      assert.ok(Number(officeNotice?.count) >= 1);
      const approvedForEmployee = (
        await listLeaveSnapshotForActor(organisationId, employeeActor)
      ).requests.find((item) => item.id === requestId);
      assert.equal(approvedForEmployee?.chainApprovals[0]?.approverName, "Manager");
      assert.equal(approvedForEmployee?.chainApprovals[1]?.approverName, "HR Reviewer");

      const declinedDate = new Date(start);
      declinedDate.setUTCDate(declinedDate.getUTCDate() + 14);
      if (declinedDate.getUTCFullYear() !== start.getUTCFullYear()) {
        declinedDate.setTime(start.getTime());
        declinedDate.setUTCDate(declinedDate.getUTCDate() - 14);
      }
      const declinedRequestId = await createLeaveRequestInDatabase(
        organisationId,
        {
          employeeId,
          policyId: annualPolicyId,
          startDate: isoDate(declinedDate),
          endDate: isoDate(declinedDate),
          reason: "Personal obligation",
          handoverContactId: colleagueEmployeeId,
        },
        employeeActor,
      );
      await approveLeaveRequestInDatabase(
        organisationId,
        declinedRequestId,
        managerActor,
        "decline",
        "Insufficient handover",
      );
      const declinedForEmployee = (
        await listLeaveSnapshotForActor(organisationId, employeeActor)
      ).requests.find((item) => item.id === declinedRequestId);
      assert.equal(declinedForEmployee?.status, "Declined");
      assert.equal(declinedForEmployee?.chainApprovals[0]?.approverName, "Manager");
      assert.equal(declinedForEmployee?.refusalReason, "Insufficient handover");
      const [declineNotice] = await sql`
        SELECT type, message, link FROM notifications
        WHERE organisation_id=${organisationId} AND recipient_user_id=${employeeUserId}
          AND link->>'entityId'=${declinedRequestId} AND type='leave_declined'
      `;
      assert.equal(declineNotice?.type, "leave_declined");
      assert.match(declineNotice?.message ?? "", /declined by Manager \(Line Manager\)/);
      assert.match(declineNotice?.message ?? "", /Insufficient handover/);
      assert.equal(declineNotice?.link.entityId, declinedRequestId);
      const [policy] =
        await sql`SELECT record_version FROM leave_policies WHERE id = ${annualPolicyId}`;
      await updateLeavePolicyInDatabase(
        organisationId,
        annualPolicyId,
        {
          recordVersion: Number(policy?.record_version),
          description: "Updated annual leave policy used by the database test",
          isPaid: true,
          baseEntitlementDays: 35,
          accrualMode: "Upfront",
          carryForwardLimit: 10,
          allowNegativeBalance: false,
          requiresAttachment: false,
          requiresHandoverContact: true,
          countsTowardGratuity: true,
          approvalChain: ["Line Manager", "HR"],
          noticeRules: {
            enabled: true,
            shortLeaveMaxDays: 5,
            shortLeaveNoticeDays: 14,
            longLeaveNoticeDays: 60,
          },
          isEnabled: true,
          consumesBalance: true,
        },
        hrActor,
      );
      const [adjusted] = await sql`SELECT balance_days FROM leave_balances WHERE id = ${balanceId}`;
      assert.equal(
        Number(adjusted?.balance_days),
        updatedYearEntitlement - 4,
        "Policy changes adjust the current entitlement year, not a different year's balance",
      );
      const exported = await exportLeaveRequestsCsvInDatabase(organisationId, {}, hrActor);
      assert.equal(exported.rowCount, 2, "The export includes approved and declined requests");
      assert.match(exported.content, /Annual leave requested/);
      assert.match(exported.content, /"Declined"/);
      const [storedRequest] = await sql`SELECT reason FROM leave_requests WHERE id = ${requestId}`;
      assert.equal(storedRequest?.reason, "Annual leave requested");
      const [exportAudit] = await sql`
        SELECT count(*)::int AS count FROM audit_events
        WHERE organisation_id = ${organisationId} AND entity_type = 'leave-export'
      `;
      assert.equal(Number(exportAudit?.count), 1);
      assert.ok(
        (await rolloverLeaveBalancesInDatabase(organisationId, start.getUTCFullYear(), hrActor)) >
          0,
      );
      assert.equal(
        await rolloverLeaveBalancesInDatabase(organisationId, start.getUTCFullYear(), hrActor),
        0,
      );
      const worker = await processScheduledLeaveRollover(new Date());
      assert.ok(worker.organisations >= 1);

      const amendedEnd = new Date(start);
      amendedEnd.setUTCDate(amendedEnd.getUTCDate() + 1);
      await requestLeaveChangeInDatabase(
        organisationId,
        requestId,
        {
          kind: "amend",
          startDate: isoDate(start),
          endDate: isoDate(amendedEnd),
          reason: "Shorter family travel",
        },
        employeeActor,
      );
      const pending = (
        await listLeaveSnapshotForActor(organisationId, employeeActor)
      ).requests.find((item) => item.id === requestId)!;
      assert.equal(
        pending.policySnapshot.workingDates?.length,
        4,
        "Proposals must not change approved dates",
      );
      assert.deepEqual(pending.pendingAmendment?.proposedWorkingDates, [
        isoDate(start),
        isoDate(amendedEnd),
      ]);
      await approveLeaveRequestInDatabase(organisationId, requestId, managerActor, "approve");
      await approveLeaveRequestInDatabase(organisationId, requestId, hrActor, "approve");
      const amended = (
        await listLeaveSnapshotForActor(organisationId, employeeActor)
      ).requests.find((item) => item.id === requestId)!;
      assert.deepEqual(amended.policySnapshot.workingDates, [isoDate(start), isoDate(amendedEnd)]);
      assert.equal(amended.workingDaysRequested, 2);

      await requestLeaveChangeInDatabase(
        organisationId,
        requestId,
        { kind: "cancel", reason: "Family travel plans changed" },
        employeeActor,
      );
      await approveLeaveRequestInDatabase(organisationId, requestId, hrActor, "approve");
      const [restored] = await sql`SELECT balance_days FROM leave_balances WHERE id = ${balanceId}`;
      assert.equal(Number(restored?.balance_days), updatedYearEntitlement);

      // Short-notice leave is an explicit exception request, never an automatic refusal.
      const countryManagerPositionId = randomUUID();
      await sql`INSERT INTO positions (id, organisation_id, name, code, is_active, order_index,
        created_by, updated_by) VALUES (${countryManagerPositionId}, ${organisationId},
        'Country Manager', 'CM', true, 2, ${hrUserId}, ${hrUserId})`;
      await sql`UPDATE employees SET position_id=${countryManagerPositionId}
        WHERE id=${colleagueEmployeeId}`;
      await sql`UPDATE employees SET work_email='r.centonze@via-int.com'
        WHERE id=${colleagueEmployeeId}`;
      await sql`UPDATE users SET workspace_email='r.centonze@via-int.com'
        WHERE id=${colleagueUserId}`;
      await sql`UPDATE leave_policies SET notice_rules=${sql.json({
        enabled: true,
        shortLeaveMaxDays: 5,
        shortLeaveNoticeDays: 120,
        longLeaveNoticeDays: 120,
      })} WHERE id=${annualPolicyId}`;
      const specialInput = {
        employeeId,
        policyId: annualPolicyId,
        startDate: isoDate(start),
        endDate: isoDate(start),
        reason: "",
        handoverContactId: colleagueEmployeeId,
      };
      await assert.rejects(
        createLeaveRequestInDatabase(organisationId, specialInput, employeeActor),
        /Choose the special request option/,
      );
      await assert.rejects(
        createLeaveRequestInDatabase(
          organisationId,
          { ...specialInput, noticeExceptionReason: "short" },
          employeeActor,
        ),
        /at least 10 characters/,
      );
      const specialId = await createLeaveRequestInDatabase(
        organisationId,
        { ...specialInput, noticeExceptionReason: "Urgent family appointment" },
        employeeActor,
      );
      const specialRequest = (
        await listLeaveSnapshotForActor(organisationId, employeeActor)
      ).requests.find((item) => item.id === specialId);
      assert.equal(specialRequest?.status, "Pending HR");
      assert.equal(specialRequest?.policySnapshot.noticeException?.requiredDays, 120);
      assert.equal(
        specialRequest?.policySnapshot.noticeException?.countryManagerEmployeeId,
        colleagueEmployeeId,
      );
      assert.equal(
        specialRequest?.policySnapshot.noticeException?.reason,
        "Urgent family appointment",
      );
      const [specialCountryManagerNotice] = await sql`SELECT title FROM notifications
        WHERE link->>'entityId'=${specialId} AND recipient_user_id=${colleagueUserId}`;
      assert.match(specialCountryManagerNotice.title, /Short-notice leave exception/);
      const [prematureManagerNotice] = await sql`SELECT count(*)::int AS count FROM notifications
        WHERE link->>'entityId'=${specialId} AND recipient_user_id=${managerUserId}`;
      assert.equal(prematureManagerNotice.count, 0);
      await assert.rejects(
        approveLeaveRequestInDatabase(organisationId, specialId, managerActor, "approve"),
        /assigned approver/,
      );
      const countryManagerActor = actor(colleagueUserId, colleagueEmployeeId, "Employee");
      assert.ok(
        (await listLeaveSnapshotForActor(organisationId, countryManagerActor)).requests.some(
          (item) => item.id === specialId,
        ),
        "the named reviewer can load the request while using the Employee role",
      );
      assert.ok(
        (await listTasksForActorInDatabase(organisationId, countryManagerActor)).some(
          (task) => task.id === `leave-country-manager-${specialId}`,
        ),
        "the named reviewer can open the decision from their task inbox",
      );
      await approveLeaveRequestInDatabase(
        organisationId,
        specialId,
        countryManagerActor,
        "approve",
      );
      assert.ok(
        !(await listTasksForActorInDatabase(organisationId, countryManagerActor)).some(
          (task) => task.id === `leave-country-manager-${specialId}`,
        ),
        "the review task closes after the Country Manager decides",
      );
      assert.equal(
        (await listLeaveSnapshotForActor(organisationId, hrActor)).requests.find(
          (item) => item.id === specialId,
        )?.status,
        "Pending HR",
      );
      await approveLeaveRequestInDatabase(organisationId, specialId, hrActor, "approve");
      const [exceptionBeforeManager] = await sql`
        SELECT status, chain_approvals FROM leave_requests WHERE id=${specialId}
      `;
      assert.equal(exceptionBeforeManager.status, "Pending Line Manager");
      assert.deepEqual(
        exceptionBeforeManager.chain_approvals.map((step: { role: string; status: string }) => [
          step.role,
          step.status,
        ]),
        [
          ["Country Manager", "Approved"],
          ["HR", "Approved"],
          ["Line Manager", "Pending"],
        ],
        "the exception reviewers finish before the supervisor decides",
      );
      assert.equal(
        (await listLeaveSnapshotForActor(organisationId, managerActor)).requests.find(
          (item) => item.id === specialId,
        )?.status,
        "Pending Line Manager",
      );
      const [finalManagerNotice] = await sql`SELECT title FROM notifications
        WHERE link->>'entityId'=${specialId} AND recipient_user_id=${managerUserId}`;
      assert.match(finalManagerNotice.title, /line manager/);
      await approveLeaveRequestInDatabase(
        organisationId,
        specialId,
        managerActor,
        "decline",
        "Unable to accommodate this date",
      );
      await sql`UPDATE leave_policies SET notice_rules=${sql.json({
        enabled: true,
        shortLeaveMaxDays: 5,
        shortLeaveNoticeDays: 14,
        longLeaveNoticeDays: 60,
      })} WHERE id=${annualPolicyId}`;

      // Old or incorrectly configured statutory policies must still enforce nationality.
      const statutoryPolicyIds: string[] = [];
      for (const type of ["Exam", "AccompanyPatient", "Hajj"]) {
        const policyId = randomUUID();
        statutoryPolicyIds.push(policyId);
        await sql`INSERT INTO leave_policies (id, organisation_id, code, name, type, category,
          description, is_paid, scope, accrual_mode, is_statutory, consumes_balance,
          requires_handover_contact, eligibility, approval_chain, created_by, updated_by)
          VALUES (${policyId}, ${organisationId}, ${type}, ${type}, ${type}, 'Statutory',
          'Nationality eligibility regression', true, 'Annual', 'Upfront', true, false,
          false, ${sql.json({ omaniOnly: type === "Hajj", minimumServiceMonths: 12 })},
          '["Line Manager", "HR"]'::jsonb, ${hrUserId}, ${hrUserId})`;
        for (const nationality of ["Indian", ""]) {
          await sql`UPDATE employees SET nationality = ${nationality} WHERE id = ${employeeId}`;
          if (type !== "Hajj") {
            await assert.rejects(
              createLeaveRequestInDatabase(
                organisationId,
                {
                  employeeId,
                  policyId,
                  startDate: isoDate(start),
                  endDate: isoDate(start),
                  reason: "Nationality restriction test",
                },
                employeeActor,
              ),
              /only to Omani employees/,
            );
          }
        }
        await sql`UPDATE employees SET nationality = ${type === "Hajj" ? "Indian" : "OMN"} WHERE id = ${employeeId}`;
        const eligibleRequestId = await createLeaveRequestInDatabase(
          organisationId,
          {
            employeeId,
            policyId,
            startDate: isoDate(start),
            endDate: isoDate(start),
            reason: "Eligible nationality test",
          },
          employeeActor,
        );
        if (type !== "Hajj") {
          await sql`UPDATE employees SET nationality = 'Indian' WHERE id = ${employeeId}`;
          await assert.rejects(
            approveLeaveRequestInDatabase(
              organisationId,
              eligibleRequestId,
              managerActor,
              "approve",
            ),
            /only to Omani employees/,
          );
        }
        await approveLeaveRequestInDatabase(
          organisationId,
          eligibleRequestId,
          managerActor,
          "decline",
          "Regression test complete",
        );
      }

      // Correct existing metadata, audit the correction, preserve ledger/history, and remain idempotent.
      const [beforeMigration] = await sql`SELECT
        (SELECT count(*) FROM leave_requests WHERE organisation_id = ${organisationId}) AS requests,
        (SELECT count(*) FROM leave_transactions WHERE organisation_id = ${organisationId}) AS transactions`;
      const migration = await readFile(
        new URL("../drizzle/0038_omani_leave_eligibility.sql", import.meta.url),
        "utf8",
      );
      await sql.unsafe(migration);
      const correctedPolicies =
        await sql`SELECT type, eligibility FROM leave_policies WHERE id IN ${sql(statutoryPolicyIds)}`;
      for (const policy of correctedPolicies) {
        assert.equal(policy.eligibility.omaniOnly, policy.type !== "Hajj");
        assert.equal(policy.eligibility.minimumServiceMonths, 12);
      }
      await sql.unsafe(migration);
      const [auditCount] = await sql`SELECT count(*)::int AS count FROM audit_events
        WHERE organisation_id = ${organisationId} AND action = 'correct-statutory-nationality'`;
      assert.equal(auditCount.count, 3);
      const [afterMigration] = await sql`SELECT
        (SELECT count(*) FROM leave_requests WHERE organisation_id = ${organisationId}) AS requests,
        (SELECT count(*) FROM leave_transactions WHERE organisation_id = ${organisationId}) AS transactions`;
      assert.deepEqual(afterMigration, beforeMigration);
      const [preservedBalance] =
        await sql`SELECT balance_days FROM leave_balances WHERE id = ${balanceId}`;
      assert.equal(Number(preservedBalance.balance_days), updatedYearEntitlement);
      const past = new Date();
      past.setUTCDate(past.getUTCDate() - 14);
      while (past.getUTCDay() !== 1) past.setUTCDate(past.getUTCDate() - 1);
      const pastDate = isoDate(past);
      const permissionInput = {
        employeeId,
        startDate: pastDate,
        endDate: pastDate,
        reason: "Too unwell to apply at the time",
      };
      await assert.rejects(
        grantSickLeaveBackdatePermission(organisationId, permissionInput, employeeActor),
        /Only HR/,
      );
      await assert.rejects(
        grantSickLeaveBackdatePermission(organisationId, permissionInput, {
          ...hrActor,
          activeRole: "Super Admin",
          roles: ["HR", "Super Admin"],
        }),
        /Only HR/,
      );
      await assert.rejects(
        grantSickLeaveBackdatePermission(
          organisationId,
          { ...permissionInput, employeeId: hrEmployeeId },
          hrActor,
        ),
        /Another HR/,
      );
      await assert.rejects(
        grantSickLeaveBackdatePermission(
          organisationId,
          { ...permissionInput, employeeId: randomUUID() },
          hrActor,
        ),
        /active employee/,
      );
      // Evidence is tested above; disable only for these isolated authorisation scenarios.
      await sql`UPDATE leave_policies SET requires_attachment=false, consumes_balance=false,
        notice_rules=${sql.json({ enabled: true, shortLeaveMaxDays: 5, shortLeaveNoticeDays: 14, longLeaveNoticeDays: 60 })}
        WHERE id=${sickPolicyId}`;
      const lateInput = { ...permissionInput, policyId: sickPolicyId };
      await assert.rejects(
        createLeaveRequestInDatabase(organisationId, lateInput, employeeActor),
        /Ask HR to authorise/,
      );
      const permission = await grantSickLeaveBackdatePermission(
        organisationId,
        permissionInput,
        hrActor,
      );
      await assert.rejects(
        createLeaveRequestInDatabase(
          organisationId,
          { ...lateInput, endDate: isoDate(new Date(past.getTime() + 86400000)) },
          employeeActor,
        ),
        /exact dates/,
      );
      const submissions = await Promise.allSettled([
        createLeaveRequestInDatabase(organisationId, lateInput, employeeActor),
        createLeaveRequestInDatabase(organisationId, lateInput, employeeActor),
      ]);
      assert.equal(submissions.filter((result) => result.status === "fulfilled").length, 1);
      const [used] =
        await sql`SELECT p.used_by_request_id, r.status, r.policy_snapshot FROM sick_leave_backdate_permissions p JOIN leave_requests r ON r.id=p.used_by_request_id WHERE p.id=${permission.id}`;
      assert.equal(used.status, "Pending Line Manager");
      assert.equal(used.policy_snapshot.backdatePermissionId, permission.id);
      await assert.rejects(
        createLeaveRequestInDatabase(organisationId, lateInput, employeeActor),
        /Ask HR to authorise/,
      );
      const expired = await grantSickLeaveBackdatePermission(
        organisationId,
        permissionInput,
        hrActor,
      );
      await sql`UPDATE sick_leave_backdate_permissions SET expires_at=now()-interval '1 second' WHERE id=${expired.id}`;
      await assert.rejects(
        createLeaveRequestInDatabase(organisationId, lateInput, employeeActor),
        /Ask HR to authorise/,
      );
      const [notice] =
        await sql`SELECT link FROM notifications WHERE organisation_id=${organisationId} AND recipient_user_id=${employeeUserId} AND deduplication_key=${`sick-backdate-${permission.id}-${employeeUserId}`}`;
      assert.equal(notice.link.path, "/staff/leave");
      // Scheduled reminders are role-independent, private, repeat-safe and read-only for balances.
      await sql`UPDATE app_settings SET leave_year_start='01-01', timezone='Asia/Muscat' WHERE organisation_id=${organisationId}`;
      const reminderBalanceId = randomUUID();
      await sql`INSERT INTO leave_balances (id, organisation_id, employee_id, policy_id, leave_year, balance_days, created_by, updated_by)
        VALUES (${reminderBalanceId}, ${organisationId}, ${employeeId}, ${annualPolicyId}, 2090, 40, ${hrUserId}, ${hrUserId})`;
      await sql`INSERT INTO leave_transactions (organisation_id, employee_id, policy_id, date, transaction_type, days, reason, actor_user_id, created_by, updated_by)
        VALUES (${organisationId}, ${employeeId}, ${annualPolicyId}, '2090-01-01', 'Carry-Forward', 10, 'Test old leave', ${hrUserId}, ${hrUserId}, ${hrUserId})`;
      await Promise.all([
        processLeaveUsageReminders(new Date("2090-04-15T08:00:00Z")),
        processLeaveUsageReminders(new Date("2090-04-15T08:00:00Z")),
      ]);
      const reminders =
        await sql`SELECT * FROM notifications WHERE organisation_id=${organisationId} AND deduplication_key=${`leave-use:${reminderBalanceId}:carry:2090-04-15`}`;
      assert.equal(reminders.length, 1);
      assert.equal(reminders[0].recipient_user_id, employeeUserId);
      assert.equal(reminders[0].priority, "Normal");
      assert.equal(reminders[0].link.path, "/staff/leave");
      assert.match(reminders[0].message, /10 carried-over days/);
      assert.doesNotMatch(reminders[0].message, /30 April 2090/);
      await processLeaveUsageReminders(new Date("2090-05-01T08:00:00Z"));
      const annualReminder =
        await sql`SELECT * FROM notifications WHERE organisation_id=${organisationId} AND deduplication_key=${`leave-use:${reminderBalanceId}:annual:2090-05`}`;
      assert.equal(annualReminder.length, 1);
      const [unchanged] =
        await sql`SELECT balance_days FROM leave_balances WHERE id=${reminderBalanceId}`;
      assert.equal(Number(unchanged.balance_days), 40);
      await sql`UPDATE leave_balances SET balance_days=0 WHERE id=${reminderBalanceId}`;
      await processLeaveUsageReminders(new Date("2090-06-01T08:00:00Z"));
      const none =
        await sql`SELECT * FROM notifications WHERE organisation_id=${organisationId} AND deduplication_key=${`leave-use:${reminderBalanceId}:annual:2090-06`}`;
      assert.equal(none.length, 0);
      // Count weekends from the saved PostgreSQL setting, preserve unrelated settings
      // and keep submitted totals stable when the setting subsequently changes.
      await sql`UPDATE app_settings SET additional_settings='{"unrelatedSetting":"keep"}'::jsonb WHERE organisation_id=${organisationId}`;
      const currentSettings = await getAppSettings(organisationId);
      const enabled = await saveAppSettings(
        organisationId,
        { ...currentSettings, leaveIncludesWeekends: true },
        hrActor,
      );
      assert.equal(enabled.leaveIncludesWeekends, true);
      const [storedSettings] =
        await sql`SELECT additional_settings FROM app_settings WHERE organisation_id=${organisationId}`;
      assert.equal(storedSettings.additional_settings.unrelatedSetting, "keep");
      const weekendRequest = await createLeaveRequestInDatabase(
        organisationId,
        {
          employeeId,
          policyId: sickPolicyId,
          startDate: "2091-09-13",
          endDate: "2091-10-01",
          reason: "Weekend counting test",
        },
        employeeActor,
      );
      const [counted] =
        await sql`SELECT working_days_requested, policy_snapshot FROM leave_requests WHERE id=${weekendRequest}`;
      assert.equal(Number(counted.working_days_requested), 19);
      assert.equal(counted.policy_snapshot.workingDates.length, 19);
      await approveLeaveRequestInDatabase(organisationId, weekendRequest, managerActor, "approve");
      await approveLeaveRequestInDatabase(organisationId, weekendRequest, hrActor, "approve");
      await requestLeaveChangeInDatabase(
        organisationId,
        weekendRequest,
        {
          kind: "amend",
          startDate: "2091-10-10",
          endDate: "2091-10-16",
          reason: "New dates",
        },
        employeeActor,
      );
      const proposed = (
        await listLeaveSnapshotForActor(organisationId, employeeActor)
      ).requests.find((item) => item.id === weekendRequest)!;
      assert.equal(proposed.pendingAmendment?.proposedWorkingDays, 7);
      await saveAppSettings(organisationId, { ...enabled, leaveIncludesWeekends: false }, hrActor);
      assert.equal((await getAppSettings(organisationId)).leaveIncludesWeekends, false);
      const [preserved] =
        await sql`SELECT working_days_requested FROM leave_requests WHERE id=${weekendRequest}`;
      assert.equal(Number(preserved.working_days_requested), 19);
      const workingWeekRequest = await createLeaveRequestInDatabase(
        organisationId,
        {
          employeeId,
          policyId: sickPolicyId,
          startDate: "2092-09-13",
          endDate: "2092-09-19",
          reason: "Working-day counting test",
        },
        employeeActor,
      );
      const [workingWeek] =
        await sql`SELECT working_days_requested FROM leave_requests WHERE id=${workingWeekRequest}`;
      assert.equal(Number(workingWeek.working_days_requested), 5);

      // HR is temporarily the assigned supervisor: one decision must complete ordinary leave.
      await sql`UPDATE employees SET line_manager_id=${hrEmployeeId} WHERE id=${employeeId}`;
      const standInDay = new Date(start);
      standInDay.setUTCDate(standInDay.getUTCDate() + 35);
      const standInNewDay = new Date(standInDay);
      standInNewDay.setUTCDate(standInNewDay.getUTCDate() + 7);
      const standInRequest = await createLeaveRequestInDatabase(
        organisationId,
        {
          employeeId,
          policyId: sickPolicyId,
          startDate: isoDate(standInDay),
          endDate: isoDate(standInDay),
          reason: "Ordinary leave with HR as supervisor",
        },
        employeeActor,
      );
      await approveLeaveRequestInDatabase(organisationId, standInRequest, hrActor, "approve");
      const [standInApproved] = await sql`
        SELECT status, chain_approvals FROM leave_requests WHERE id=${standInRequest}
      `;
      assert.equal(standInApproved.status, "Approved");
      assert.equal(standInApproved.chain_approvals.length, 1);
      assert.equal(standInApproved.chain_approvals[0].approvedBy, hrUserId);
      const [firstDecision] = await sql`
        SELECT count(*)::int AS count FROM audit_events
        WHERE organisation_id=${organisationId} AND entity_id=${standInRequest} AND action='approve'
      `;
      assert.equal(firstDecision.count, 1);
      await requestLeaveChangeInDatabase(
        organisationId,
        standInRequest,
        {
          kind: "amend",
          startDate: isoDate(standInNewDay),
          endDate: isoDate(standInNewDay),
          reason: "Move the planned day",
        },
        employeeActor,
      );
      await approveLeaveRequestInDatabase(organisationId, standInRequest, hrActor, "approve");
      const [standInAmended] = await sql`
        SELECT status, start_date::text AS start_date, pending_amendment
        FROM leave_requests WHERE id=${standInRequest}
      `;
      assert.equal(standInAmended.status, "Approved");
      assert.equal(standInAmended.start_date, isoDate(standInNewDay));
      assert.equal(standInAmended.pending_amendment, null);
      const [bothDecisions] = await sql`
        SELECT count(*)::int AS count FROM audit_events
        WHERE organisation_id=${organisationId} AND entity_id=${standInRequest} AND action='approve'
      `;
      assert.equal(bothDecisions.count, 2);

      // A current CEO or Country Manager without a supervisor has one independent HR
      // decision for ordinary leave. Other managerless staff must still be blocked.
      const executiveDay = new Date(start);
      executiveDay.setUTCDate(executiveDay.getUTCDate() + 98);
      const movedExecutiveDay = new Date(executiveDay);
      movedExecutiveDay.setUTCDate(movedExecutiveDay.getUTCDate() + 7);
      const executiveYear = executiveDay.getUTCFullYear();
      const executiveInput = (personId: string) => ({
        employeeId: personId,
        policyId: annualPolicyId,
        startDate: isoDate(executiveDay),
        endDate: isoDate(executiveDay),
        reason: "Planned annual leave",
        handoverContactId: employeeId,
      });
      await sql`UPDATE employees SET employment_confirmation_status='Confirmed',
        profile_setup_status='Completed' WHERE id IN (${managerEmployeeId},${colleagueEmployeeId})`;
      await assert.rejects(
        createLeaveRequestInDatabase(
          organisationId,
          executiveInput(managerEmployeeId),
          actor(managerUserId, managerEmployeeId, "Employee"),
        ),
        /assign a valid supervisor/,
        "a managerless Coordinator cannot use the executive HR-only path",
      );

      const ceoPositionId = randomUUID();
      await sql`INSERT INTO positions (id, organisation_id, name, code, is_active, order_index,
        created_by, updated_by) VALUES (${ceoPositionId}, ${organisationId},
        'CEO', 'CEO', true, 3, ${hrUserId}, ${hrUserId})`;
      await sql`UPDATE employees SET position_id=${ceoPositionId} WHERE id=${managerEmployeeId}`;
      await sql`UPDATE employees SET line_manager_id=NULL WHERE id=${colleagueEmployeeId}`;
      for (const personId of [managerEmployeeId, colleagueEmployeeId]) {
        await sql`INSERT INTO leave_balances (id, organisation_id, employee_id, policy_id,
          leave_year, balance_days, created_by, updated_by)
          VALUES (${randomUUID()}, ${organisationId}, ${personId}, ${annualPolicyId},
            ${executiveYear}, 30, ${hrUserId}, ${hrUserId})
          ON CONFLICT (employee_id, policy_id, leave_year)
          DO UPDATE SET balance_days=30`;
      }
      const ceoActor = actor(managerUserId, managerEmployeeId, "Employee");
      const ceoRequestId = await createLeaveRequestInDatabase(
        organisationId,
        executiveInput(managerEmployeeId),
        ceoActor,
      );
      const countryManagerRequestId = await createLeaveRequestInDatabase(
        organisationId,
        executiveInput(colleagueEmployeeId),
        countryManagerActor,
      );
      for (const requestId of [ceoRequestId, countryManagerRequestId]) {
        const [row] =
          await sql`SELECT status,chain_approvals FROM leave_requests WHERE id=${requestId}`;
        assert.equal(row.status, "Pending HR");
        assert.deepEqual(row.chain_approvals, [{ role: "HR", status: "Pending" }]);
        assert.ok(
          (await listTasksForActorInDatabase(organisationId, hrActor)).some(
            (task) => task.id === `leave-hr-${requestId}`,
          ),
          "HR sees an actionable executive request",
        );
        const [notice] = await sql`SELECT title FROM notifications
          WHERE link->>'entityId'=${requestId} AND recipient_user_id=${hrUserId}`;
        assert.match(notice.title, /Executive leave awaiting HR review/);
        await approveLeaveRequestInDatabase(organisationId, requestId, hrActor, "approve");
        const [approved] =
          await sql`SELECT status,chain_approvals FROM leave_requests WHERE id=${requestId}`;
        assert.equal(approved.status, "Approved");
        assert.equal(approved.chain_approvals.length, 1);
        assert.equal(approved.chain_approvals[0].approvedBy, hrUserId);
      }
      await requestLeaveChangeInDatabase(
        organisationId,
        ceoRequestId,
        {
          kind: "amend",
          startDate: isoDate(movedExecutiveDay),
          endDate: isoDate(movedExecutiveDay),
          reason: "Move the planned day",
        },
        ceoActor,
      );
      const [executiveAmendment] = await sql`
        SELECT status,pending_amendment FROM leave_requests WHERE id=${ceoRequestId}
      `;
      assert.equal(executiveAmendment.status, "Amendment Pending HR");
      assert.deepEqual(executiveAmendment.pending_amendment.chainApprovals, [
        { role: "HR", status: "Pending" },
      ]);
      await approveLeaveRequestInDatabase(organisationId, ceoRequestId, hrActor, "approve");
      const [executiveAmended] = await sql`
        SELECT status,start_date::text AS start_date,pending_amendment
        FROM leave_requests WHERE id=${ceoRequestId}
      `;
      assert.equal(executiveAmended.status, "Approved");
      assert.equal(executiveAmended.start_date, isoDate(movedExecutiveDay));
      assert.equal(executiveAmended.pending_amendment, null);
      const specialExecutiveDay = new Date(movedExecutiveDay);
      specialExecutiveDay.setUTCDate(specialExecutiveDay.getUTCDate() + 7);
      await assert.rejects(
        createLeaveRequestInDatabase(
          organisationId,
          {
            ...executiveInput(managerEmployeeId),
            startDate: isoDate(specialExecutiveDay),
            endDate: isoDate(specialExecutiveDay),
            specialRequestReason: "An exceptional executive leave request",
          },
          ceoActor,
        ),
        /independent approval arrangement/,
        "the HR-only ordinary route must not bypass special approval safeguards",
      );

      await sql`UPDATE employees SET line_manager_id=${hrEmployeeId} WHERE id=${employeeId}`;
      const alternateHrDay = new Date(specialExecutiveDay);
      alternateHrDay.setUTCDate(alternateHrDay.getUTCDate() + 7);
      const withSeparateHr = await createLeaveRequestInDatabase(
        organisationId,
        {
          ...executiveInput(employeeId),
          startDate: isoDate(alternateHrDay),
          endDate: isoDate(alternateHrDay),
          handoverContactId: colleagueEmployeeId,
          specialRequestReason: "A second HR reviewer is available",
        },
        employeeActor,
      );
      const [separate] =
        await sql`SELECT status,chain_approvals,policy_snapshot FROM leave_requests WHERE id=${withSeparateHr}`;
      assert.equal(separate.status, "Pending Line Manager");
      assert.equal(separate.chain_approvals.length, 3);
      assert.equal(
        separate.policy_snapshot.specialRequest.excludedHrReviewerEmployeeId,
        hrEmployeeId,
      );
      // Leave only the assigned supervisor in the HR pool for the duplicate case.
      await sql`UPDATE users SET status='Suspended' WHERE organisation_id=${organisationId} AND id=${secondHrUserId}`;
      const deduplicated = await createLeaveRequestInDatabase(
        organisationId,
        {
          ...executiveInput(employeeId),
          startDate: isoDate(specialExecutiveDay),
          endDate: isoDate(specialExecutiveDay),
          handoverContactId: colleagueEmployeeId,
          specialRequestReason: "Verified urgent family appointment",
        },
        employeeActor,
      );
      const [routed] =
        await sql`SELECT status,chain_approvals,record_version FROM leave_requests WHERE id=${deduplicated}`;
      assert.equal(routed.status, "Pending HR");
      assert.deepEqual(routed.chain_approvals, [
        { role: "Country Manager", status: "Pending" },
        { role: "HR", status: "Pending" },
      ]);
      const superAdmin = {
        ...hrActor,
        activeRole: "Super Admin" as const,
        roles: ["HR", "Super Admin"] as const,
        displayName: "Acting administrator",
      };
      await assert.rejects(
        approveLeaveRequestInDatabase(
          organisationId,
          deduplicated,
          superAdmin,
          "approve",
          "",
          undefined,
          { recordVersion: routed.record_version },
        ),
        /comment/,
      );
      const reason = "Recorded on behalf of the Country Manager";
      await approveLeaveRequestInDatabase(
        organisationId,
        deduplicated,
        superAdmin,
        "approve",
        reason,
        undefined,
        { recordVersion: routed.record_version },
      );
      const [recorded] =
        await sql`SELECT status,chain_approvals FROM leave_requests WHERE id=${deduplicated}`;
      assert.equal(recorded.status, "Pending HR");
      assert.equal(recorded.chain_approvals[0].approvedBy, hrUserId);
      assert.equal(recorded.chain_approvals[0].onBehalfOf.employeeId, colleagueEmployeeId);
      assert.equal(recorded.chain_approvals[1].status, "Pending");
      const [decisionAudit] =
        await sql`SELECT actor_display_name,reason,after_summary FROM audit_events WHERE organisation_id=${organisationId} AND entity_id=${deduplicated} AND action='approve'`;
      assert.equal(decisionAudit.actor_display_name, "Acting administrator");
      assert.equal(decisionAudit.reason, reason);
      assert.equal(decisionAudit.after_summary.onBehalfOf.employeeId, colleagueEmployeeId);
      const profile = await listTrackedRequests(organisationId, superAdmin, {
        scope: "organisation",
        employeeId,
        page: 1,
        group: "Waiting",
      });
      assert.ok(profile.rows.some((row) => row.id === deduplicated));
      assert.ok(profile.rows.every((row) => row.employeeId === employeeId));

      {
        // Book leave more than two months ahead without moving the current balance early.
        const carryPolicy = randomUUID();
        const sourceYear = Number(
          new Intl.DateTimeFormat("en", { year: "numeric", timeZone: "Asia/Muscat" }).format(
            new Date(),
          ),
        );
        const nextYear = sourceYear + 1;
        const applicant = actor(colleagueUserId, colleagueEmployeeId, "Employee");
        await sql`UPDATE employees SET position_id=${positionId},line_manager_id=${managerEmployeeId},
        employment_confirmation_status='Confirmed' WHERE id=${colleagueEmployeeId}`;
        await sql`UPDATE app_settings SET leave_year_start='01-01', leave_year_end='12-31',
        working_days=ARRAY[1,2,3,4,5],
        additional_settings=jsonb_set(additional_settings-'annualCarryExpiryDates'-'annualCarryExpiryMonthDay','{leaveIncludesWeekends}', 'false')
        WHERE organisation_id=${organisationId}`;
        await sql`INSERT INTO leave_policies
        (id,organisation_id,code,name,type,category,description,is_paid,base_entitlement_days,scope,accrual_mode,
         carry_forward_limit,requires_attachment,requires_handover_contact,notice_rules,approval_chain,created_by,updated_by)
        VALUES (${carryPolicy},${organisationId},'ADV','Advance Annual Leave','Annual','Statutory','Advance leave fixture',true,
          30,'Annual','Upfront',8,false,true,
          ${sql.json({ enabled: true, shortLeaveMaxDays: 5, shortLeaveNoticeDays: 14, longLeaveNoticeDays: 60 })},
          ${sql.json(["Line Manager", "HR"])},${hrUserId},${hrUserId})`;
        await sql`INSERT INTO leave_balances (organisation_id,employee_id,policy_id,leave_year,balance_days,created_by,updated_by)
        VALUES (${organisationId},${colleagueEmployeeId},${carryPolicy},${sourceYear},10,${hrUserId},${hrUserId})`;
        const firstMonday = new Date(Date.UTC(nextYear, 2, 10));
        while (firstMonday.getUTCDay() !== 1) firstMonday.setUTCDate(firstMonday.getUTCDate() + 1);
        const dates = (offset: number) => ({
          startDate: isoDate(new Date(firstMonday.getTime() + offset * 86400000)),
          endDate: isoDate(new Date(firstMonday.getTime() + (offset + 7) * 86400000)),
        });
        const quote = (offset = 0) => {
          const { startDate, endDate } = dates(offset);
          return quoteAnnualFundingForOwnRequest(
            organisationId,
            carryPolicy,
            startDate,
            endDate,
            applicant,
          );
        };
        const apply = (offset: number) =>
          createLeaveRequestInDatabase(
            organisationId,
            {
              ...dates(offset),
              employeeId: colleagueEmployeeId,
              policyId: carryPolicy,
              reason: "Book eligible carryover before the next leave year",
              handoverContactId: employeeId,
            },
            applicant,
          );
        await sql`UPDATE app_settings SET additional_settings=jsonb_set(additional_settings, '{annualCarryExpiryDates}',
        ${sql.json({ [String(sourceYear)]: `${nextYear}-02-28` })}::jsonb) WHERE organisation_id=${organisationId}`;
        assert.deepEqual(
          (await quote()).advance,
          { carry: 0, annual: 30 },
          "Expired carry is not offered, but the next allowance is",
        );
        await sql`UPDATE app_settings SET additional_settings=additional_settings-'annualCarryExpiryDates'
        WHERE organisation_id=${organisationId}`;
        assert.deepEqual(await quote(), {
          leaveYear: nextYear,
          advance: { carry: 8, annual: 30 },
          available: 38,
        });
        const advanceId = await apply(0);
        const toCancel = await apply(14);
        assert.deepEqual((await quote()).advance, { carry: 0, annual: 26 });
        const [pending] = await sql`SELECT record_version FROM leave_requests WHERE id=${toCancel}`;
        await assert.rejects(
          cancelOwnPendingRequestInDatabase(
            organisationId,
            "Leave",
            toCancel,
            pending.record_version,
            employeeActor,
          ),
        );
        await approveLeaveRequestInDatabase(organisationId, toCancel, managerActor, "approve");
        await assert.rejects(
          cancelOwnPendingRequestInDatabase(
            organisationId,
            "Leave",
            toCancel,
            pending.record_version,
            applicant,
          ),
          /changed/,
        );
        const [reviewed] =
          await sql`SELECT record_version FROM leave_requests WHERE id=${toCancel}`;
        assert.ok(
          (await listTasksForActorInDatabase(organisationId, hrActor)).some(
            (item) => item.sourceId === toCancel,
          ),
        );
        await cancelOwnPendingRequestInDatabase(
          organisationId,
          "Leave",
          toCancel,
          reviewed.record_version,
          applicant,
        );
        const cancelled = await listTrackedRequests(organisationId, applicant, {
          scope: "my",
          page: 1,
          module: "Leave",
          requestId: toCancel,
          includeDetails: true,
        });
        assert.equal(cancelled.rows[0]?.status, "Cancelled");
        assert.ok(
          !(await listTasksForActorInDatabase(organisationId, hrActor)).some(
            (item) => item.sourceId === toCancel,
          ),
        );
        assert.equal(cancelled.rows[0]?.cancellationVersion, undefined);
        assert.ok(cancelled.rows[0]?.events.some((item) => /cancelled/i.test(item.label)));
        assert.deepEqual((await quote()).advance, { carry: 2, annual: 30 });
        const booked =
          await sql`SELECT status,policy_snapshot,working_days_requested FROM leave_requests WHERE id=${advanceId}`;
        assert.equal(booked[0]?.status, "Pending Line Manager");
        assert.equal(booked[0]?.policy_snapshot.specialRequest, undefined);
        assert.equal(Number(booked[0]?.working_days_requested), 6);
        await assert.rejects(
          setEmployeeLeaveBalanceInDatabase(
            organisationId,
            {
              employeeId: colleagueEmployeeId,
              policyId: carryPolicy,
              newValue: 5,
              reason: "Try to spend reserved days",
            },
            hrActor,
          ),
          /reserved/,
        );
        await approveLeaveRequestInDatabase(organisationId, advanceId, managerActor, "approve");
        await approveLeaveRequestInDatabase(organisationId, advanceId, hrActor, "approve");
        const status = await sql`SELECT status FROM leave_requests WHERE id=${advanceId}`;
        assert.equal(status[0]?.status, "Approved");
        assert.deepEqual(
          (
            await sql`SELECT leave_year,balance_days FROM leave_balances WHERE policy_id=${carryPolicy}`
          ).map((row) => [row.leave_year, Number(row.balance_days)]),
          [[sourceYear, 10]],
          "Approval does not open the next balance or deduct early",
        );
        const ledger = () =>
          sql`SELECT days FROM leave_transactions WHERE reference_id=${advanceId} AND transaction_type='Approved Leave'`;
        assert.equal((await ledger()).length, 0);
        const { startDate: shortDate } = dates(35);
        const cancelledBeforeRollover = await createLeaveRequestInDatabase(
          organisationId,
          {
            employeeId: colleagueEmployeeId,
            policyId: carryPolicy,
            startDate: shortDate,
            endDate: shortDate,
            reason: "Reserve one more carryover day",
            handoverContactId: employeeId,
          },
          applicant,
        );
        await approveLeaveRequestInDatabase(
          organisationId,
          cancelledBeforeRollover,
          managerActor,
          "approve",
        );
        await approveLeaveRequestInDatabase(
          organisationId,
          cancelledBeforeRollover,
          hrActor,
          "approve",
        );
        assert.equal((await quote(49)).available, 31);
        await requestLeaveChangeInDatabase(
          organisationId,
          cancelledBeforeRollover,
          { kind: "cancel", reason: "The plans have changed" },
          applicant,
        );
        await approveLeaveRequestInDatabase(
          organisationId,
          cancelledBeforeRollover,
          hrActor,
          "approve",
        );
        assert.equal(
          (await quote(49)).available,
          32,
          "Cancellation releases the advance reservation",
        );
        assert.equal(
          (
            await sql`SELECT id FROM leave_transactions WHERE reference_id=${cancelledBeforeRollover}`
          ).length,
          0,
        );
        // A second Annual policy isolates the case with no current-year balance at all.
        const freshPolicy = randomUUID();
        await sql`INSERT INTO leave_policies
          (id,organisation_id,code,name,type,category,description,is_paid,base_entitlement_days,scope,accrual_mode,
           carry_forward_limit,requires_attachment,requires_handover_contact,notice_rules,approval_chain,created_by,updated_by)
          SELECT ${freshPolicy},organisation_id,'FRESH','Next-year allowance','Annual',category,description,true,6,scope,accrual_mode,
            carry_forward_limit,requires_attachment,requires_handover_contact,notice_rules,approval_chain,created_by,updated_by
          FROM leave_policies WHERE id=${carryPolicy}`;
        await sql`INSERT INTO leave_balances (organisation_id,employee_id,policy_id,leave_year,balance_days,created_by,updated_by)
          VALUES (${organisationId},${colleagueEmployeeId},${freshPolicy},${sourceYear},0,${hrUserId},${hrUserId})`;
        const fundedFromNextYear = await createLeaveRequestInDatabase(
          organisationId,
          {
            ...dates(63),
            employeeId: colleagueEmployeeId,
            policyId: freshPolicy,
            reason: "Use next year's allocation",
            handoverContactId: employeeId,
          },
          applicant,
        );
        await assert.rejects(
          createLeaveRequestInDatabase(
            organisationId,
            {
              ...dates(105),
              employeeId: colleagueEmployeeId,
              policyId: freshPolicy,
              reason: "Same allocation already reserved",
              handoverContactId: employeeId,
            },
            applicant,
          ),
          /Only 0 day/,
        );
        await approveLeaveRequestInDatabase(
          organisationId,
          fundedFromNextYear,
          managerActor,
          "approve",
        );
        await approveLeaveRequestInDatabase(organisationId, fundedFromNextYear, hrActor, "approve");
        const [fresh] =
          await sql`SELECT status,policy_snapshot FROM leave_requests WHERE id=${fundedFromNextYear}`;
        assert.equal(fresh.status, "Approved");
        assert.equal(fresh.policy_snapshot.advanceEntitlementYear, nextYear);
        assert.equal(fresh.policy_snapshot.advanceCarryoverFromYear, undefined);
        const noEarlyDebit =
          await sql`SELECT leave_year,balance_days FROM leave_balances WHERE policy_id=${freshPolicy}`;
        assert.deepEqual(
          noEarlyDebit.map((row) => [row.leave_year, Number(row.balance_days)]),
          [[sourceYear, 0]],
        );
        assert.ok(
          await rolloverLeaveBalancesInDatabase(
            organisationId,
            nextYear,
            hrActor,
            colleagueEmployeeId,
          ),
        );
        assert.deepEqual(
          (await ledger()).map((row) => Number(row.days)),
          [-6],
        );
        const [posted] =
          await sql`SELECT balance_days FROM leave_balances WHERE policy_id=${carryPolicy} AND leave_year=${nextYear}`;
        assert.equal(Number(posted?.balance_days), 32);
        const [freshPosted] =
          await sql`SELECT balance_days FROM leave_balances WHERE policy_id=${freshPolicy} AND leave_year=${nextYear}`;
        assert.equal(Number(freshPosted?.balance_days), 0);
        assert.equal(
          await rolloverLeaveBalancesInDatabase(
            organisationId,
            nextYear,
            hrActor,
            colleagueEmployeeId,
          ),
          0,
        );
        assert.equal((await ledger()).length, 1, "Rollover cannot charge the approved leave twice");
        await assert.rejects(
          setEmployeeLeaveBalanceInDatabase(
            organisationId,
            {
              employeeId: colleagueEmployeeId,
              policyId: carryPolicy,
              newValue: 7,
              reason: "Try to reuse transferred days",
            },
            hrActor,
          ),
          /reserved/,
        );
        await requestLeaveChangeInDatabase(
          organisationId,
          advanceId,
          { kind: "cancel", reason: "No longer travelling" },
          applicant,
        );
        await approveLeaveRequestInDatabase(organisationId, advanceId, hrActor, "approve");
        const [restored] =
          await sql`SELECT balance_days FROM leave_balances WHERE policy_id=${carryPolicy} AND leave_year=${nextYear}`;
        assert.equal(
          Number(restored?.balance_days),
          38,
          "After rollover the cancellation restores the funded year once",
        );
      }
    } finally {
      await sql.end();
    }
  },
);
