import assert from "node:assert/strict";
import { saveOfficeException } from "../src/lib/db/repositories/office-exception.repository.server.ts";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

import postgres from "postgres";
import { cancelOwnPendingRequestInDatabase } from "../src/lib/db/repositories/request-cancellation.repository.server.ts";

import {
  decideTimesheetInDatabase,
  generateTimesheetPeriodsInDatabase,
  getOrCreateTimesheetInDatabase,
  getOwnCurrentTimesheetReview,
  getOwnTimesheetPeriodSummaries,
  listTimesheetSnapshotForActor,
  lockTimesheetForPayrollInDatabase,
  processTimesheetWorker,
  reopenTimesheetInDatabase,
  saveTimesheetDraftInDatabase,
  submitTimesheetInDatabase,
  updateTimesheetSettingsInDatabase,
} from "../src/lib/db/repositories/timesheet.repository.server.ts";

const testDatabaseUrl = process.env["VIA_HR_TEST_DATABASE_URL"]?.trim();
if (testDatabaseUrl) process.env["DATABASE_URL"] = testDatabaseUrl;

test(
  "timesheets use PostgreSQL for scoped drafts, approvals, locks and corrections",
  { skip: !testDatabaseUrl },
  async () => {
    assert.match(new URL(testDatabaseUrl!).pathname.slice(1).toLowerCase(), /(test|scratch)/);
    const sql = postgres(testDatabaseUrl!, { max: 5, prepare: false });
    const organisationId = randomUUID();
    const departmentId = randomUUID();
    const positionId = randomUUID();
    const employmentTypeId = randomUUID();
    const locationId = randomUUID();
    const projectId = randomUUID();
    const costCentreId = randomUUID();
    const activityCodeId = randomUUID();
    const managerEmployeeId = randomUUID();
    const managerUserId = randomUUID();
    const otherManagerEmployeeId = randomUUID();
    const otherManagerUserId = randomUUID();
    const hrEmployeeId = randomUUID();
    const hrUserId = randomUUID();
    const accountsEmployeeId = randomUUID();
    const accountsUserId = randomUUID();
    const employeeId = randomUUID();
    const employeeUserId = randomUUID();
    const createdAt = new Date();
    const monday = new Date();
    monday.setUTCDate(monday.getUTCDate() + ((8 - monday.getUTCDay()) % 7));
    const startDate = monday.toISOString().slice(0, 10);
    const end = new Date(monday);
    end.setUTCDate(end.getUTCDate() + 6);
    const endDate = end.toISOString().slice(0, 10);
    const actor = (
      userId: string,
      personId: string,
      activeRole: "Employee" | "Line Manager" | "HR" | "Accounts",
    ) => ({
      userId,
      employeeId: personId,
      displayName: `${activeRole} test actor`,
      activeRole,
      roles: ["Employee", activeRole] as const,
    });

    try {
      await sql`INSERT INTO organisations (id,name,slug,is_active,created_by,updated_by,created_at,updated_at) VALUES (${organisationId},'Timesheet Test',${`timesheet-${organisationId}`},true,${hrUserId},${hrUserId},${createdAt},${createdAt})`;
      for (const [table, id, name, code] of [
        ["departments", departmentId, "Operations", "OPS"],
        ["positions", positionId, "Coordinator", "COORD"],
        ["employment_types", employmentTypeId, "Full-time", "FT"],
        ["cost_centres", costCentreId, "Operations", "CC-OPS"],
        ["activity_codes", activityCodeId, "Client delivery", "DELIVERY"],
      ] as const) {
        await sql.unsafe(
          `INSERT INTO ${table} (id,organisation_id,name,code,is_active,order_index,created_by,updated_by,created_at,updated_at) VALUES ($1,$2,$3,$4,true,1,$5,$5,$6,$6)`,
          [id, organisationId, name, code, hrUserId, createdAt],
        );
      }
      await sql`INSERT INTO locations (id,organisation_id,name,code,is_active,order_index,latitude,longitude,radius_meters,is_clock_in_site,created_by,updated_by,created_at,updated_at) VALUES (${locationId},${organisationId},'Dubai Office','DXB',true,1,25.2,55.27,150,true,${hrUserId},${hrUserId},${createdAt},${createdAt})`;
      await sql`INSERT INTO projects (id,organisation_id,name,code,is_active,order_index,cost_centre_id,created_by,updated_by,created_at,updated_at) VALUES (${projectId},${organisationId},'Trade Operations','TRADE',true,1,${costCentreId},${hrUserId},${hrUserId},${createdAt},${createdAt})`;
      for (const [personId, userId, name, managerId] of [
        [managerEmployeeId, managerUserId, "Manager", null],
        [otherManagerEmployeeId, otherManagerUserId, "Other Manager", null],
        [hrEmployeeId, hrUserId, "HR", null],
        [accountsEmployeeId, accountsUserId, "Accounts", null],
        [employeeId, employeeUserId, "Employee", managerEmployeeId],
      ] as const) {
        await sql`INSERT INTO employees (id,organisation_id,employee_number,legal_name,preferred_name,work_email,department_id,position_id,location_id,employment_type_id,line_manager_id,status,start_date,created_by,updated_by,created_at,updated_at) VALUES (${personId},${organisationId},${`TS-${personId.slice(0, 6)}`},${name},${name},${`${personId}@viahr.test`},${departmentId},${positionId},${locationId},${employmentTypeId},${managerId},'Active','2020-01-01',${hrUserId},${hrUserId},${createdAt},${createdAt})`;
        await sql`INSERT INTO users (id,organisation_id,employee_id,display_name,workspace_email,status,created_by,updated_by,created_at,updated_at) VALUES (${userId},${organisationId},${personId},${name},${`${personId}@viahr.test`},'Active',${hrUserId},${hrUserId},${createdAt},${createdAt})`;
      }
      await sql`INSERT INTO app_settings (organisation_id,timezone,base_currency,working_days,standard_daily_hours,standard_weekly_hours,leave_year_start,leave_year_end,document_reminder_days,employee_number_format,candidate_reference_format,created_by,updated_by) VALUES (${organisationId},'Asia/Dubai','AED',${[1, 2, 3, 4, 5]},9,45,'01-01','12-31',${[60, 30, 14, 7]},'VIA-{SEQ}','CAN-{SEQ}',${hrUserId},${hrUserId})`;

      for (const userId of [managerUserId, otherManagerUserId]) {
        await sql`INSERT INTO user_roles (organisation_id,user_id,role_id,assigned_by,reason)
          SELECT ${organisationId},${userId},id,${hrUserId},'Assigned test supervisor'
          FROM roles WHERE code='Line Manager' ON CONFLICT DO NOTHING`;
      }
      await sql`INSERT INTO user_roles (organisation_id,user_id,role_id,assigned_by,reason)
        SELECT ${organisationId},${hrUserId},id,${hrUserId},'HR stand-in reviewer'
        FROM roles WHERE code='HR' ON CONFLICT DO NOTHING`;
      const employeeActor = actor(employeeUserId, employeeId, "Employee");
      const managerActor = actor(managerUserId, managerEmployeeId, "Line Manager");
      const otherManagerActor = actor(otherManagerUserId, otherManagerEmployeeId, "Line Manager");
      const hrActor = actor(hrUserId, hrEmployeeId, "HR");
      const accountsActor = actor(accountsUserId, accountsEmployeeId, "Accounts");
      await updateTimesheetSettingsInDatabase(
        organisationId,
        {
          periodFrequency: "Weekly",
          weeklyPeriodStartDay: 1,
          standardDailyHours: 9,
          submissionDeadlineDays: 2,
          overtimeThresholdWeekly: 45,
          allowCopyPreviousWeek: true,
          payrollLockBehaviour: "Manual by HR",
          requireHrOvertimeVerification: false,
          attendanceVarianceToleranceHours: 0.25,
        },
        hrActor,
      );
      assert.equal(
        await generateTimesheetPeriodsInDatabase(organisationId, startDate, endDate, hrActor),
        1,
      );
      const snapshot = await listTimesheetSnapshotForActor(organisationId, employeeActor);
      const periodId = snapshot.periods[0]!.id;
      const timesheetId = await getOrCreateTimesheetInDatabase(
        organisationId,
        employeeId,
        periodId,
        employeeActor,
      );
      const hours: Record<string, number> = {};
      for (let offset = 0; offset < 5; offset += 1) {
        const date = new Date(monday);
        date.setUTCDate(date.getUTCDate() + offset);
        const workDate = date.toISOString().slice(0, 10);
        hours[workDate] = 9;
        if (offset === 0) {
          await saveOfficeException(
            organisationId,
            {
              title: "Team training day",
              kind: "Training",
              startDate: workDate,
              endDate: workDate,
              scope: "Employees",
              employeeIds: [employeeId],
              countAsWorked: true,
            },
            hrActor,
          );
          continue;
        }
        await sql`INSERT INTO attendance_records (id,organisation_id,employee_id,date,clock_in_at,clock_out_at,break_minutes,source,status,calculated_hours,created_by,updated_by) VALUES (${randomUUID()},${organisationId},${employeeId},${workDate},${`${workDate}T08:00:00.000Z`},${offset === 4 ? null : `${workDate}T17:00:00.000Z`},60,'Web','Present',${offset === 4 ? 0 : 8},${employeeUserId},${employeeUserId})`;
      }
      const correctedDate = Object.keys(hours).at(-1)!;
      const beforeReview = await getOwnCurrentTimesheetReview(
        organisationId,
        timesheetId,
        employeeActor,
      );
      assert.equal(
        beforeReview?.reconciliation.days.find((day) => day.date === correctedDate)?.status,
        "Incomplete Attendance",
      );
      assert.equal(beforeReview?.reconciliation.timesheetWorkHours, 36);
      await assert.rejects(
        getOwnCurrentTimesheetReview(organisationId, timesheetId, otherManagerActor),
        /not available/,
      );
      await sql`UPDATE attendance_records SET clock_out_at=${`${correctedDate}T17:00:00.000Z`}, calculated_hours=8, updated_by=${hrUserId} WHERE organisation_id=${organisationId} AND employee_id=${employeeId} AND date=${correctedDate}`;
      const afterReview = await getOwnCurrentTimesheetReview(
        organisationId,
        timesheetId,
        employeeActor,
      );
      assert.equal(
        afterReview?.reconciliation.days.find((day) => day.date === correctedDate)?.status,
        "Matched",
      );
      assert.equal(afterReview?.reconciliation.timesheetWorkHours, 45);
      const awayId = randomUUID();
      await sql`UPDATE attendance_records SET clock_out_at=${`${correctedDate}T16:30:00.000Z`}, calculated_hours=7.5, updated_by=${hrUserId} WHERE organisation_id=${organisationId} AND employee_id=${employeeId} AND date=${correctedDate}`;
      await sql`INSERT INTO time_away (id,organisation_id,employee_id,date,start_time,end_time,category,note,status,created_by,updated_by)
        VALUES (${awayId},${organisationId},${employeeId},${correctedDate},'20:30','21:00','Personal matter','Refresh test','Pending HR',${employeeUserId},${employeeUserId})`;
      const pendingSummary = (
        await getOwnTimesheetPeriodSummaries(organisationId, [periodId], employeeActor)
      )[0];
      assert.equal(pendingSummary?.summary?.workedHours, 44.5);
      await sql`UPDATE time_away SET status='Approved', treatment='Paid time', reviewed_by=${hrUserId}, updated_by=${hrUserId} WHERE id=${awayId}`;
      const approvedSummary = (
        await getOwnTimesheetPeriodSummaries(organisationId, [periodId], employeeActor)
      )[0];
      const approvedDetail = await getOwnCurrentTimesheetReview(
        organisationId,
        timesheetId,
        employeeActor,
      );
      assert.equal(approvedSummary?.summary?.workedHours, 45);
      assert.deepEqual(approvedSummary?.summary, approvedDetail?.reconciliation.periodSummary);
      const notStarted = (
        await getOwnTimesheetPeriodSummaries(organisationId, [periodId], otherManagerActor)
      )[0];
      assert.equal(notStarted?.status, "Not Started");
      const [managerDraft] =
        await sql`SELECT count(*)::int AS count FROM timesheets WHERE employee_id=${otherManagerEmployeeId} AND period_id=${periodId}`;
      assert.equal(managerDraft?.count, 0);
      await sql`DELETE FROM time_away WHERE id=${awayId}`;
      await sql`UPDATE attendance_records SET clock_out_at=${`${correctedDate}T17:00:00.000Z`}, calculated_hours=8, updated_by=${hrUserId} WHERE organisation_id=${organisationId} AND employee_id=${employeeId} AND date=${correctedDate}`;
      await saveTimesheetDraftInDatabase(
        organisationId,
        timesheetId,
        [
          {
            id: randomUUID(),
            projectId,
            costCentreId,
            activityCodeId,
            locationId,
            hours,
            notes: "Client delivery and operational coordination",
          },
        ],
        {},
        employeeActor,
      );
      await submitTimesheetInDatabase(organisationId, timesheetId, employeeActor);
      const [recordedTotals] =
        await sql`SELECT expected_hours,total_hours,attendance_reconciliation_snapshot FROM timesheets WHERE id=${timesheetId}`;
      assert.equal(Number(recordedTotals!.expected_hours), 45);
      assert.equal(Number(recordedTotals!.total_hours), 45);
      const reconciliation = recordedTotals!.attendance_reconciliation_snapshot as {
        attendanceHours: number;
        days: Array<{ date: string; attendanceHours: number }>;
      };
      assert.ok(
        reconciliation.days.some((day) => day.attendanceHours > 0),
        "recorded attendance remains visible without a tracking policy",
      );
      assert.equal(
        reconciliation.days.find((day) => day.date === startDate)?.attendanceHours,
        9,
        "the office exception credits exactly the nine-hour target",
      );
      assert.ok(reconciliation.attendanceHours > 0);
      await assert.rejects(
        decideTimesheetInDatabase(
          organisationId,
          timesheetId,
          "approve",
          undefined,
          otherManagerActor,
        ),
        /assigned timesheet approver/,
      );
      const managerRace = await Promise.allSettled([
        decideTimesheetInDatabase(organisationId, timesheetId, "approve", undefined, managerActor),
        decideTimesheetInDatabase(organisationId, timesheetId, "approve", undefined, managerActor),
      ]);
      assert.equal(managerRace.filter((result) => result.status === "fulfilled").length, 1);
      const [routineApproval] = await sql`
        SELECT status, approved_by, record_version FROM timesheets WHERE id = ${timesheetId}
      `;
      assert.equal(routineApproval?.status, "Pending HR");
      assert.equal(routineApproval?.approved_by, null, "Final approval waits for HR");
      const [beforeCancel] =
        await sql`SELECT count(*)::int AS entries FROM timesheet_entries WHERE timesheet_id=${timesheetId} AND archived_at IS NULL`;
      await cancelOwnPendingRequestInDatabase(
        organisationId,
        "Timesheets",
        timesheetId,
        routineApproval!.record_version,
        employeeActor,
      );
      const [withdrawn] =
        await sql`SELECT status, submitted_at, supervisor_reviewed_by FROM timesheets WHERE id=${timesheetId}`;
      assert.deepEqual(
        { ...withdrawn },
        { status: "Draft", submitted_at: null, supervisor_reviewed_by: null },
      );
      const [afterCancel] =
        await sql`SELECT count(*)::int AS entries FROM timesheet_entries WHERE timesheet_id=${timesheetId} AND archived_at IS NULL`;
      assert.equal(afterCancel?.entries, beforeCancel?.entries);
      await assert.rejects(
        decideTimesheetInDatabase(organisationId, timesheetId, "approve", undefined, hrActor),
      );
      await submitTimesheetInDatabase(organisationId, timesheetId, employeeActor);
      await decideTimesheetInDatabase(
        organisationId,
        timesheetId,
        "approve",
        undefined,
        managerActor,
      );
      await assert.rejects(lockTimesheetForPayrollInDatabase(organisationId, timesheetId, hrActor));
      await decideTimesheetInDatabase(organisationId, timesheetId, "approve", undefined, hrActor);
      const [hrApproval] =
        await sql`SELECT status, approved_by FROM timesheets WHERE id = ${timesheetId}`;
      assert.equal(hrApproval?.status, "Approved");
      assert.equal(hrApproval?.approved_by, hrActor.userId);
      assert.deepEqual(
        await getOwnTimesheetPeriodSummaries(organisationId, [periodId], employeeActor),
        [{ periodId, status: "Approved", summary: null }],
      );
      assert.equal(
        await getOwnCurrentTimesheetReview(organisationId, timesheetId, employeeActor),
        null,
      );
      const decisionAudits = await sql`
        SELECT action, after_summary FROM audit_events
        WHERE organisation_id = ${organisationId}
          AND entity_type = 'timesheet'
          AND entity_id = ${timesheetId}
          AND action = 'approve'
        ORDER BY occurred_at
      `;
      assert.equal(
        decisionAudits.length,
        3,
        "the withdrawn cycle and both final reviews stay in history",
      );
      for (const audit of decisionAudits) {
        const decisionSnapshot = audit.after_summary.decisionSnapshot;
        assert.equal(decisionSnapshot.version, 1);
        assert.deepEqual(decisionSnapshot.period, { startDate, endDate });
        assert.equal(decisionSnapshot.totals.workedHours, 45);
        assert.equal(decisionSnapshot.workEntries[0].projectName, "Trade Operations");
        assert.equal(
          decisionSnapshot.workEntries[0].notes,
          "Client delivery and operational coordination",
        );
        assert.equal(decisionSnapshot.truncated, false);
      }
      await lockTimesheetForPayrollInDatabase(organisationId, timesheetId, hrActor);
      const correctionId = await reopenTimesheetInDatabase(
        organisationId,
        timesheetId,
        "Correct the approved client allocation",
        accountsActor,
      );
      const [correction] =
        await sql`SELECT period_id, original_timesheet_id, status FROM timesheets WHERE id = ${correctionId}`;
      assert.equal(correction?.period_id, periodId);
      assert.equal(correction?.original_timesheet_id, timesheetId);
      assert.equal(correction?.status, "Returned");
      const [copied] =
        await sql`SELECT min(work_date) AS first_date, max(work_date) AS last_date, count(*)::int AS count FROM timesheet_entries WHERE timesheet_id = ${correctionId}`;
      assert.equal(
        new Date(copied?.first_date as string | Date).toISOString().slice(0, 10),
        startDate,
      );
      assert.equal(copied?.count, 5);
      const employeeView = await listTimesheetSnapshotForActor(organisationId, employeeActor);
      assert.equal(employeeView.timesheets.length, 1);
      assert.equal(employeeView.timesheets[0]?.id, correctionId);
      const itSelfView = await listTimesheetSnapshotForActor(organisationId, {
        ...employeeActor,
        activeRole: "IT",
        roles: ["Employee", "IT"],
      });
      assert.deepEqual(
        itSelfView.timesheets.map((sheet) => sheet.id),
        [correctionId],
      );
      await sql`UPDATE employees SET line_manager_id=${hrEmployeeId} WHERE id=${employeeId}`;
      const standInStart = new Date(`${endDate}T00:00:00.000Z`);
      standInStart.setUTCDate(standInStart.getUTCDate() + 1);
      const standInEnd = new Date(standInStart);
      standInEnd.setUTCDate(standInEnd.getUTCDate() + 6);
      const standInStartDate = standInStart.toISOString().slice(0, 10);
      const standInEndDate = standInEnd.toISOString().slice(0, 10);
      await generateTimesheetPeriodsInDatabase(
        organisationId,
        standInStartDate,
        standInEndDate,
        hrActor,
      );
      const [standInPeriod] = await sql`
        SELECT id FROM timesheet_periods
        WHERE organisation_id=${organisationId} AND start_date=${standInStartDate}
      `;
      assert.ok(standInPeriod?.id);
      const standInSheetId = await getOrCreateTimesheetInDatabase(
        organisationId,
        employeeId,
        standInPeriod.id,
        employeeActor,
      );
      const standInHours: Record<string, number> = {};
      for (let offset = 0; offset < 5; offset += 1) {
        const day = new Date(standInStart);
        day.setUTCDate(day.getUTCDate() + offset);
        const workDate = day.toISOString().slice(0, 10);
        standInHours[workDate] = 8;
        await sql`INSERT INTO attendance_records (id,organisation_id,employee_id,date,clock_in_at,clock_out_at,break_minutes,source,status,calculated_hours,created_by,updated_by) VALUES (${randomUUID()},${organisationId},${employeeId},${workDate},${`${workDate}T08:00:00.000Z`},${`${workDate}T17:00:00.000Z`},60,'Web','Present',8,${employeeUserId},${employeeUserId})`;
      }
      await saveTimesheetDraftInDatabase(
        organisationId,
        standInSheetId,
        [
          {
            id: randomUUID(),
            projectId,
            costCentreId,
            activityCodeId,
            locationId,
            hours: standInHours,
            notes: "HR-supervised delivery",
          },
        ],
        {},
        employeeActor,
      );
      await submitTimesheetInDatabase(organisationId, standInSheetId, employeeActor);
      await assert.rejects(
        decideTimesheetInDatabase(
          organisationId,
          standInSheetId,
          "approve",
          undefined,
          managerActor,
        ),
        /assigned timesheet approver/,
      );
      await decideTimesheetInDatabase(
        organisationId,
        standInSheetId,
        "approve",
        undefined,
        hrActor,
      );
      const [standInApproval] = await sql`
        SELECT status, supervisor_reviewed_by, approved_by
        FROM timesheets WHERE id=${standInSheetId}
      `;
      assert.equal(standInApproval?.status, "Approved");
      assert.equal(standInApproval?.supervisor_reviewed_by, hrUserId);
      assert.equal(standInApproval?.approved_by, hrUserId);
      await assert.rejects(
        decideTimesheetInDatabase(organisationId, standInSheetId, "approve", undefined, hrActor),
        /assigned timesheet approver/,
      );
      const workerAt = new Date(`${endDate}T12:00:00.000Z`);
      workerAt.setUTCDate(workerAt.getUTCDate() + 3);
      const firstWorkerRun = await processTimesheetWorker(workerAt);
      const secondWorkerRun = await processTimesheetWorker(workerAt);
      assert.ok(firstWorkerRun.reminders > 0);
      assert.equal(secondWorkerRun.reminders, 0, "worker reminders must be idempotent");
    } finally {
      await sql.end({ timeout: 5 });
    }
  },
);
