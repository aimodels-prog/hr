import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import postgres from "postgres";
import { closeDatabaseConnection } from "../src/lib/db/client.ts";
import { listTrackedRequests } from "../src/lib/db/repositories/request-tracking.repository.server.ts";
import {
  decideAttendanceCorrectionInDatabase,
  decideSiteVisitInDatabase,
  saveAttendanceRecordInDatabase,
} from "../src/lib/db/repositories/attendance.repository.server.ts";
import type { AuditActorContext } from "../src/lib/db/repositories/master-data.repository.server.ts";
import {
  listBulkApprovalOptions,
  recordBulkApprovals,
} from "../src/lib/db/repositories/bulk-approval.repository.server.ts";
import {
  getAppSettings,
  saveAppSettings,
} from "../src/lib/db/repositories/settings.repository.server.ts";

const databaseUrl = process.env["VIA_HR_TEST_DATABASE_URL"]?.trim();
if (databaseUrl) process.env["DATABASE_URL"] = databaseUrl;

test(
  "attendance correction decisions are atomic, versioned and cannot overwrite newer attendance",
  { skip: !databaseUrl },
  async (t) => {
    assert.match(new URL(databaseUrl!).pathname.slice(1).toLowerCase(), /(test|scratch)/);
    const query = postgres(databaseUrl!, { max: 3, prepare: false });
    const org = randomUUID(),
      author = randomUUID();
    const department = randomUUID(),
      position = randomUUID(),
      location = randomUUID(),
      employmentType = randomUUID();
    try {
      await query`INSERT INTO organisations (id,name,slug,created_by,updated_by)
      VALUES (${org},'Attendance decision test',${`correction-${org}`},${author},${author})`;
      for (const [table, id] of [
        ["departments", department],
        ["positions", position],
        ["locations", location],
        ["employment_types", employmentType],
      ] as const) {
        await query.unsafe(
          `INSERT INTO ${table} (id,organisation_id,name,code,is_active,order_index,created_by,updated_by)
        VALUES ($1,$2,'Test','TEST',true,1,$3,$3)`,
          [id, org, author],
        );
      }
      const person = async (
        role: AuditActorContext["activeRole"],
        managerId: string | null = null,
      ): Promise<AuditActorContext> => {
        const employeeId = randomUUID(),
          userId = randomUUID();
        await query`INSERT INTO employees (id,organisation_id,employee_number,legal_name,preferred_name,work_email,
        department_id,position_id,location_id,employment_type_id,line_manager_id,status,start_date,created_by,updated_by)
        VALUES (${employeeId},${org},${employeeId},${role},${role},${`${employeeId}@viahr.test`},
          ${department},${position},${location},${employmentType},${managerId},'Active','2019-01-01',${author},${author})`;
        await query`INSERT INTO users (id,organisation_id,employee_id,display_name,workspace_email,status,created_by,updated_by)
        VALUES (${userId},${org},${employeeId},${role},${`${employeeId}@viahr.test`},'Active',${author},${author})`;
        await query`INSERT INTO user_roles (organisation_id,user_id,role_id,assigned_by,reason)
        SELECT ${org},${userId},id,${author},'Test role' FROM roles WHERE code::text IN ('Employee',${role}) ON CONFLICT DO NOTHING`;
        return {
          userId,
          employeeId,
          displayName: role,
          activeRole: role,
          roles: ["Employee", role],
        };
      };
      const manager = await person("Line Manager");
      const hr = await person("HR"),
        otherHr = await person("HR"),
        outsider = await person("Line Manager");
      const employee = await person("Employee", manager.employeeId!);
      let day = 1;
      const fixture = async (
        status: "Pending Manager" | "Pending HR" = "Pending HR",
        subject = employee,
      ) => {
        const recordId = randomUUID(),
          id = randomUUID();
        const date = new Date(Date.UTC(2020, 0, day++)).toISOString().slice(0, 10);
        const originalIn = `${date}T08:00:00Z`,
          originalOut = `${date}T16:00:00Z`;
        const proposedIn = `${date}T09:00:00Z`,
          proposedOut = `${date}T17:00:00Z`;
        const version = status === "Pending HR" ? 2 : 1;
        await query`INSERT INTO attendance_records (id,organisation_id,employee_id,date,source,status,clock_in_at,clock_out_at,calculated_hours,created_by,updated_by)
        VALUES (${recordId},${org},${subject.employeeId!},${date},'Manual Entry','Present',${originalIn},${originalOut},8,${author},${author})`;
        await query`INSERT INTO attendance_corrections (id,organisation_id,attendance_record_id,employee_id,correction_type,original_clock_in,original_clock_out,
        original_status,proposed_clock_in,proposed_clock_out,explanation,status,record_version,created_by,updated_by)
        VALUES (${id},${org},${recordId},${subject.employeeId!},'Punch Correction',${originalIn},${originalOut},'Present',${proposedIn},${proposedOut},'Correct the punches',${status},${version},${author},${author})`;
        return { id, recordId, version, proposedOut, date };
      };
      const record = async (id: string) =>
        (await query`SELECT * FROM attendance_records WHERE id=${id}`)[0]!;
      const correction = async (id: string) =>
        (await query`SELECT * FROM attendance_corrections WHERE id=${id}`)[0]!;
      const decisions = (id: string) =>
        query`SELECT * FROM audit_events WHERE entity_id=${id} AND entity_type='attendance-correction' AND action IN ('approve','reject')`;
      const decide = (
        item: { id: string; version: number },
        decision: "approve" | "reject",
        actor = hr,
      ) =>
        decideAttendanceCorrectionInDatabase(
          org,
          item.id,
          decision,
          `${actor.displayName} ${decision}`,
          actor,
          item.version,
        );
      const assertOneWinner = (results: PromiseSettledResult<void>[]) => {
        assert.equal(results.filter((item) => item.status === "fulfilled").length, 1);
        const rejected = results.find(
          (item) => item.status === "rejected",
        ) as PromiseRejectedResult;
        assert.match(rejected.reason.message, /changed|decided/);
      };

      await t.test(
        "opposing simultaneous HR decisions have one winner and consistent attendance, audit and notices",
        async () => {
          for (let attempt = 0; attempt < 4; attempt++) {
            const item = await fixture(),
              before = await record(item.recordId);
            const results = await Promise.allSettled([
              decide(item, "approve", hr),
              decide(item, "reject", otherHr),
            ]);
            assertOneWinner(results);
            const saved = await correction(item.id),
              attendance = await record(item.recordId);
            const approved = results[0]?.status === "fulfilled";
            assert.equal(saved.status, approved ? "Approved" : "Rejected");
            assert.equal(saved.hr_reviewed_by, approved ? hr.userId : otherHr.userId);
            assert.equal(saved.record_version, item.version + 1);
            if (approved) {
              assert.equal(attendance.status, "Corrected");
              assert.equal(
                new Date(attendance.clock_out_at).getTime(),
                Date.parse(item.proposedOut),
              );
              assert.equal(attendance.record_version, before.record_version + 1);
            } else assert.deepEqual(attendance, before);
            assert.equal((await decisions(item.id)).length, 1);
            const notices =
              await query`SELECT * FROM notifications WHERE organisation_id=${org} AND type='attendance.correction' AND link->>'entityId'=${item.id}`;
            assert.equal(notices.length, 1);
            assert.match(String(notices[0]?.title), approved ? /approved/ : /declined/);
          }
        },
      );

      await t.test("duplicate approvals and later retries do not apply punches twice", async () => {
        const item = await fixture();
        assertOneWinner(
          await Promise.allSettled([decide(item, "approve"), decide(item, "approve", otherHr)]),
        );
        const before = await record(item.recordId),
          saved = await correction(item.id);
        await assert.rejects(decide(item, "approve"), /changed|decided/);
        await assert.rejects(
          decide({ ...item, version: saved.record_version }, "reject"),
          /changed|decided/,
        );
        assert.deepEqual(await record(item.recordId), before);
        assert.deepEqual(await correction(item.id), saved);
        assert.equal((await decisions(item.id)).length, 1);
      });

      const manualEdit = async (
        item: { recordId: string; date: string },
        actor: AuditActorContext,
        clockIn = "09:12",
        clockOut = "17:35",
        subject = employee,
      ) =>
        saveAttendanceRecordInDatabase(
          org,
          {
            recordId: item.recordId,
            expectedVersion: (await record(item.recordId)).record_version,
            employeeId: subject.employeeId!,
            date: item.date,
            clockIn,
            clockOut,
            source: "Manual Entry",
            breakMinutes: 0,
          },
          "Verified the actual arrival and departure times",
          actor,
        );

      await t.test(
        "Super Admin edits settle matching manager and HR pending corrections using the saved punches",
        async () => {
          const admin = await person("Super Admin");
          for (const stage of ["Pending Manager", "Pending HR"] as const) {
            const item = await fixture(stage);
            await manualEdit(item, admin);
            const sheet = await correction(item.id);
            const saved = await record(item.recordId);
            assert.equal(sheet.status, "Approved");
            assert.equal(sheet.hr_reviewed_by, admin.userId);
            assert.equal(sheet.record_version, item.version + 1);
            assert.equal(Date.parse(sheet.approved_clock_in), Date.parse(saved.clock_in_at));
            assert.equal(Date.parse(sheet.approved_clock_out), Date.parse(saved.clock_out_at));
            assert.equal(Date.parse(sheet.proposed_clock_out), Date.parse(item.proposedOut));
            const [audit] = await decisions(item.id);
            assert.equal(audit?.actor_user_id, admin.userId);
            assert.equal(audit?.active_role, "Super Admin");
            assert.equal(audit?.after_summary.method, "manual-attendance-edit");
            assert.equal(audit?.after_summary.attendanceRecordId, item.recordId);
            const [tracked] = (
              await listTrackedRequests(org, employee, {
                scope: "my",
                module: "Attendance corrections",
                page: 1,
                requestId: item.id,
                includeDetails: true,
              })
            ).rows;
            assert.equal(tracked?.status, "Approved");
            assert.equal(tracked?.correctedByName, admin.displayName);
            assert.equal(tracked?.decisionVersion, undefined);
            const notices =
              await query`SELECT link FROM notifications WHERE organisation_id=${org} AND recipient_user_id=${employee.userId!}
              AND link->>'entityId'=${item.id} AND (title='Attendance correction approved' OR deduplication_key LIKE '%:Approved')`;
            assert.equal(notices.length, 1);
            assert.match(notices[0]?.link.path, /request-detail/);
            await assert.rejects(decide(item, "approve"), /changed|decided/);
            await manualEdit(item, admin);
            assert.equal((await decisions(item.id)).length, 1);
          }
        },
      );

      await t.test(
        "incomplete, HR-only, and unauthorised self-edits do not silently approve pending corrections",
        async () => {
          const admin = await person("Super Admin");
          const incomplete = await fixture();
          await manualEdit(incomplete, admin, "09:12", "16:00");
          assert.equal((await correction(incomplete.id)).status, "Pending HR");
          await manualEdit(incomplete, admin);
          assert.equal((await correction(incomplete.id)).status, "Approved");
          const hrOnly = await fixture();
          await manualEdit(hrOnly, hr);
          assert.equal((await correction(hrOnly.id)).status, "Pending HR");
          const self = await fixture("Pending HR", admin);
          await manualEdit(self, admin, "09:12", "17:35", admin);
          assert.equal((await correction(self.id)).status, "Pending HR");
        },
      );

      await t.test(
        "an HR approval and a Super Admin manual save can only finalise the correction once",
        async () => {
          const admin = await person("Super Admin");
          const item = await fixture();
          const outcomes = await Promise.allSettled([
            manualEdit(item, admin).then(() => undefined),
            decide(item, "approve", hr),
          ]);
          // If HR first approved before the edit read its version, a later manual edit may
          // still be valid. It must not create another correction decision in either order.
          assert.ok(outcomes.some(({ status }) => status === "fulfilled"));
          for (const outcome of outcomes)
            if (outcome.status === "rejected")
              assert.match(outcome.reason.message, /changed|decided/);
          assert.equal((await correction(item.id)).status, "Approved");
          assert.equal((await decisions(item.id)).length, 1);
        },
      );

      await t.test(
        "HR-adjusted approval preserves the employee's proposal and records the applied time",
        async () => {
          const item = await fixture();
          const requested = await correction(item.id);
          await decideAttendanceCorrectionInDatabase(
            org,
            item.id,
            "approve",
            "Machine evidence shows the employee left at 18:00",
            hr,
            item.version,
            { clockOut: "18:00" },
          );
          const saved = await correction(item.id);
          const attendance = await record(item.recordId);
          assert.equal(
            new Date(saved.proposed_clock_out).getTime(),
            new Date(requested.proposed_clock_out).getTime(),
          );
          assert.equal(
            new Date(saved.approved_clock_out).getTime(),
            Date.parse(`${item.date}T18:00:00Z`),
          );
          assert.equal(
            new Date(attendance.clock_out_at).getTime(),
            new Date(saved.approved_clock_out).getTime(),
          );
          assert.equal((await decisions(item.id)).length, 1);
        },
      );

      await t.test("line managers cannot change requested times while endorsing", async () => {
        const item = await fixture("Pending Manager");
        await assert.rejects(
          decideAttendanceCorrectionInDatabase(
            org,
            item.id,
            "approve",
            "Trying to change a time",
            manager,
            item.version,
            { clockOut: "18:00" },
          ),
          /Only HR can adjust times/,
        );
        assert.equal((await correction(item.id)).status, "Pending Manager");
      });

      await t.test(
        "manager decisions serialize and stale HR screens cannot skip a review stage",
        async () => {
          const racing = await fixture("Pending Manager"),
            before = await record(racing.recordId);
          assertOneWinner(
            await Promise.allSettled([
              decide(racing, "approve", manager),
              decide(racing, "reject", manager),
            ]),
          );
          assert.deepEqual(await record(racing.recordId), before);
          assert.equal((await decisions(racing.id)).length, 1);
          const item = await fixture("Pending Manager");
          await decide(item, "approve", manager);
          await assert.rejects(decide(item, "approve", hr), /changed/);
          assert.equal((await correction(item.id)).status, "Pending HR");
          await decide({ ...item, version: 2 }, "approve", hr);
          assert.equal((await correction(item.id)).record_version, 3);
          assert.equal((await decisions(item.id)).length, 2);
        },
      );

      await t.test(
        "two different corrections cannot overwrite each other's attendance changes",
        async () => {
          const first = await fixture(),
            second = { ...first, id: randomUUID() };
          await query`INSERT INTO attendance_corrections (id,organisation_id,attendance_record_id,employee_id,correction_type,original_clock_in,original_clock_out,
        original_status,proposed_clock_in,proposed_clock_out,explanation,status,record_version,created_by,updated_by)
        SELECT ${second.id},organisation_id,attendance_record_id,employee_id,correction_type,original_clock_in,original_clock_out,
          original_status,proposed_clock_in,proposed_clock_out + interval '1 hour',explanation,status,record_version,created_by,updated_by
        FROM attendance_corrections WHERE id=${first.id}`;
          const results = await Promise.allSettled([
            decide(first, "approve"),
            decide(second, "approve", otherHr),
          ]);
          assertOneWinner(results);
          const loser = results[0]?.status === "rejected" ? first : second;
          assert.equal((await correction(loser.id)).status, "Pending HR");
          assert.equal((await decisions(loser.id)).length, 0);
          const before = await record(first.recordId);
          await decide(loser, "reject");
          assert.deepEqual(
            await record(first.recordId),
            before,
            "Rejecting a stale correction must preserve the newer attendance",
          );
        },
      );

      await t.test(
        "changed or archived attendance cannot be overwritten by an old request",
        async () => {
          for (const change of ["punch", "status", "archive"] as const) {
            const item = await fixture();
            if (change === "punch")
              await query`UPDATE attendance_records SET clock_out_at=clock_out_at + interval '30 minutes' WHERE id=${item.recordId}`;
            if (change === "status")
              await query`UPDATE attendance_records SET status='On Leave' WHERE id=${item.recordId}`;
            if (change === "archive")
              await query`UPDATE attendance_records SET archived_at=now() WHERE id=${item.recordId}`;
            const before = await record(item.recordId),
              saved = await correction(item.id);
            await assert.rejects(decide(item, "approve"), /Attendance has changed/);
            assert.deepEqual(await record(item.recordId), before);
            assert.deepEqual(await correction(item.id), saved);
            assert.equal((await decisions(item.id)).length, 0);
          }
        },
      );

      await t.test(
        "permissions, self-approval, invalid versions and archived requests remain blocked",
        async () => {
          const item = await fixture("Pending Manager"),
            before = await correction(item.id);
          await assert.rejects(decide(item, "approve", outsider), /assigned/);
          await assert.rejects(decide(item, "approve", hr), /assigned/);
          await assert.rejects(
            decideAttendanceCorrectionInDatabase(
              randomUUID(),
              item.id,
              "approve",
              "Wrong organisation",
              manager,
              1,
            ),
            /not found/,
          );
          for (const version of [0, -1, 1.5, NaN])
            await assert.rejects(decide({ ...item, version }, "approve", manager), /Refresh/);
          assert.deepEqual(await correction(item.id), before);
          await query`UPDATE attendance_corrections SET archived_at=now() WHERE id=${item.id}`;
          await assert.rejects(decide(item, "approve", manager), /not found/);
          const self = await fixture();
          await assert.rejects(
            decide(self, "approve", { ...employee, activeRole: "HR" }),
            /own attendance/,
          );
          await assert.rejects(
            decideAttendanceCorrectionInDatabase(org, self.id, "reject", "", hr, self.version),
            /Explain why/,
          );
          assert.equal((await decisions(self.id)).length, 0);
        },
      );

      await t.test("assigned HR stand-in completes one correction decision", async () => {
        await query`UPDATE employees SET line_manager_id=${hr.employeeId!} WHERE id=${employee.employeeId!}`;
        const item = await fixture("Pending Manager");
        await assert.rejects(decide(item, "approve", otherHr), /assigned/);
        await assert.rejects(
          decide(item, "approve", { ...hr, activeRole: "Super Admin" }),
          /assigned/,
        );
        await decide(item, "approve", hr);
        const saved = await correction(item.id);
        assert.equal(saved.status, "Approved");
        assert.equal(saved.manager_reviewed_by, hr.userId);
        assert.equal(saved.hr_reviewed_by, hr.userId);
        assert.equal((await record(item.recordId)).status, "Corrected");
        assert.equal((await decisions(item.id)).length, 1);
        await assert.rejects(
          decide({ ...item, version: item.version + 1 }, "approve", hr),
          /changed|decided/,
        );
      });
      await t.test(
        "configured Super Admin can approve own HR-stage attendance with an attributed audit trail",
        async () => {
          await query`INSERT INTO user_roles (organisation_id,user_id,role_id,assigned_by,reason)
          SELECT ${org},${hr.userId!},id,${author},'Test super admin role' FROM roles WHERE code::text='Super Admin' ON CONFLICT DO NOTHING`;
          await query`INSERT INTO app_settings (organisation_id,timezone,base_currency,working_days,standard_daily_hours,standard_weekly_hours,leave_year_start,leave_year_end,document_reminder_days,employee_number_format,candidate_reference_format,additional_settings,created_by,updated_by)
          VALUES (${org},'UTC','OMR',ARRAY[0,1,2,3,4],8,40,'01-01','12-31',ARRAY[30],'EMP-{0000}','CAN-{00000}',${query.json({ approvalRouting: { hrOwnRequestReviewerEmployeeId: manager.employeeId! } })},${author},${author})`;
          const dualRole: AuditActorContext = {
            ...hr,
            displayName: "HR Administrator",
            activeRole: "Super Admin",
            roles: ["HR", "Super Admin"],
          };
          const note = "Approved using the configured own-attendance exception.";
          const item = await fixture("Pending HR", hr);
          const decideOwn = (
            request: typeof item,
            actor = dualRole,
            decision: "approve" | "reject" = "approve",
            comment = note,
          ) =>
            decideAttendanceCorrectionInDatabase(
              org,
              request.id,
              decision,
              comment,
              actor,
              request.version,
              {},
              { recordVersion: request.version },
            );
          await assert.rejects(decideOwn(item), /own request/);
          const settings = await getAppSettings(org);
          const change = {
            ...settings,
            approvalRouting: {
              ...settings.approvalRouting!,
              selfAttendanceApproverEmployeeId: hr.employeeId!,
            },
          };
          const separateAdmin = await person("Super Admin");
          await assert.rejects(saveAppSettings(org, change, dualRole), /separate Super Admin/);
          await assert.rejects(saveAppSettings(org, change, otherHr), /separate Super Admin/);
          await assert.rejects(
            saveAppSettings(
              org,
              {
                ...change,
                approvalRouting: {
                  ...change.approvalRouting,
                  selfAttendanceApproverEmployeeId: otherHr.employeeId!,
                },
              },
              separateAdmin,
            ),
            /both HR and Super Admin/,
          );
          assert.equal(
            (await saveAppSettings(org, change, separateAdmin)).approvalRouting
              ?.selfAttendanceApproverEmployeeId,
            hr.employeeId,
          );
          await assert.rejects(
            decideOwn(item, { ...dualRole, roles: ["Super Admin"] }),
            /own request/,
          );
          await assert.rejects(decideOwn(item, dualRole, "reject"), /own request/);
          await assert.rejects(decideOwn(item, dualRole, "approve", ""), /comment/);
          await assert.rejects(decideOwn(await fixture("Pending Manager", hr)), /own request/);
          await decideOwn(item);
          const [correctionAudit] = await decisions(item.id);
          assert.equal(correctionAudit?.actor_user_id, hr.userId);
          assert.equal(correctionAudit?.actor_display_name, dualRole.displayName);
          assert.equal(correctionAudit?.after_summary.selfApprovalException, true);
          assert.equal(correctionAudit?.reason, note);
          assert.equal((await correction(item.id)).hr_reviewed_by, hr.userId);
          await assert.rejects(decideOwn(item), /changed|decided/);

          const manualOwn = await fixture("Pending HR", hr);
          await manualEdit(manualOwn, dualRole, "09:12", "17:35", hr);
          assert.equal((await correction(manualOwn.id)).status, "Approved");
          const [manualOwnAudit] = await decisions(manualOwn.id);
          assert.equal(manualOwnAudit?.after_summary.selfApprovalException, true);
          assert.equal(manualOwnAudit?.actor_user_id, hr.userId);

          const visitId = randomUUID();
          await query`INSERT INTO site_visit_requests (id,organisation_id,employee_id,date,start_time,end_time,origin,destination,purpose,status,requested_at,created_by,updated_by)
          VALUES (${visitId},${org},${hr.employeeId!},'2020-01-01','10:00','11:00','Office','Test site','Official visit','Pending HR',now(),${hr.userId!},${hr.userId!})`;
          // The approved exception works even when the old visit has no saved independent reviewer.
          await decideSiteVisitInDatabase(
            org,
            visitId,
            "approve",
            note,
            dualRole,
            { recordVersion: 1 },
            1,
          );
          const [visit] =
            await query`SELECT status,hr_reviewed_by FROM site_visit_requests WHERE id=${visitId}`;
          assert.equal(visit?.status, "Approved");
          assert.equal(visit?.hr_reviewed_by, hr.userId);
          const [visitAudit] =
            await query`SELECT actor_user_id,actor_display_name,after_summary,reason FROM audit_events WHERE entity_id=${visitId} AND entity_type='site-visit' AND action='approve'`;
          assert.equal(visitAudit?.actor_user_id, hr.userId);
          assert.equal(visitAudit?.actor_display_name, dualRole.displayName);
          assert.equal(visitAudit?.after_summary.selfApprovalException, true);
          assert.equal(visitAudit?.reason, note);
        },
      );
      await t.test(
        "bulk approval uses the assigned role, preserves later steps, and audits each decision",
        async () => {
          await query`UPDATE employees SET line_manager_id=${manager.employeeId!} WHERE id=${employee.employeeId!}`;
          const attendance = await fixture("Pending HR");
          const managerAttendance = await fixture("Pending Manager");
          const visitId = randomUUID();
          const awayId = randomUUID();
          const extensionId = randomUUID();
          const self = await fixture("Pending HR", hr);
          for (const id of [visitId, extensionId]) {
            const details =
              id === extensionId ? { extension: { status: "Pending", endTime: "12:00" } } : {};
            await query`INSERT INTO site_visit_requests (id,organisation_id,employee_id,date,start_time,end_time,origin,destination,purpose,status,requested_at,created_by,updated_by,details)
            VALUES (${id},${org},${employee.employeeId!},'2020-02-01','10:00','11:00','Office','Test site','Project work',${id === extensionId ? "Approved" : "Pending HR"},now(),${employee.userId!},${employee.userId!},${query.json(details)})`;
          }
          await query`INSERT INTO time_away (id,organisation_id,employee_id,date,start_time,end_time,category,note,status,created_by,updated_by)
          VALUES (${awayId},${org},${employee.employeeId!},'2020-02-02','10:00','11:00','Personal matter','Test request','Pending HR',${employee.userId!},${employee.userId!})`;
          const hrOptions = await listBulkApprovalOptions(org, hr);
          const attendanceTask = `attendance-hr-${attendance.id}`;
          const managerTask = `attendance-manager-${managerAttendance.id}`;
          const visitTask = `site-visit-hr-${visitId}`;
          const awayTask = `time-away-hr-${awayId}`;
          const note = "Reviewed the attendance requests and supporting records.";
          assert.ok(
            hrOptions.find(
              ({ taskId, summary }) => taskId === attendanceTask && summary.includes("In 09:00"),
            ),
          );
          assert.ok(
            hrOptions.find(
              ({ taskId, summary }) => taskId === visitTask && summary.includes("Test site"),
            ),
          );
          assert.ok(
            hrOptions.find(
              ({ taskId, summary }) => taskId === awayTask && summary.includes("Paid time"),
            ),
          );
          assert.ok(
            !hrOptions.some(({ taskId }) =>
              [managerTask, `site-visit-hr-${extensionId}`, `attendance-hr-${self.id}`].includes(
                taskId,
              ),
            ),
          );
          assert.deepEqual(
            await listBulkApprovalOptions(org, { ...hr, activeRole: "Super Admin" }),
            [],
          );
          assert.deepEqual(
            await recordBulkApprovals(
              org,
              outsider,
              [{ taskId: managerTask, version: managerAttendance.version }],
              note,
            ),
            [{ taskId: managerTask, outcome: "changed" }],
          );
          assert.deepEqual(
            await recordBulkApprovals(
              org,
              manager,
              [{ taskId: managerTask, version: managerAttendance.version }],
              note,
            ),
            [{ taskId: managerTask, outcome: "recorded" }],
          );
          assert.equal((await correction(managerAttendance.id)).status, "Pending HR");
          assert.deepEqual(
            await recordBulkApprovals(
              org,
              hr,
              [
                { taskId: attendanceTask, version: attendance.version + 1 },
                { taskId: visitTask, version: 1 },
                { taskId: awayTask, version: 1 },
              ],
              note,
            ),
            [
              { taskId: attendanceTask, outcome: "changed" },
              { taskId: visitTask, outcome: "recorded" },
              { taskId: awayTask, outcome: "recorded" },
            ],
          );
          assert.equal((await correction(attendance.id)).status, "Pending HR");
          assert.deepEqual(
            await recordBulkApprovals(
              org,
              hr,
              [{ taskId: attendanceTask, version: attendance.version }],
              note,
            ),
            [{ taskId: attendanceTask, outcome: "recorded" }],
          );
          assert.equal((await correction(attendance.id)).status, "Approved");
          const events =
            await query`SELECT entity_id,actor_user_id,reason FROM audit_events WHERE organisation_id=${org} AND entity_id IN (${attendance.id},${visitId},${awayId}) AND action IN ('approve','time-away-approved')`;
          assert.equal(events.length, 3);
          assert.ok(
            events.every(
              (event) => event.actor_user_id === hr.userId && String(event.reason).includes(note),
            ),
          );
          assert.deepEqual(
            await recordBulkApprovals(org, hr, [{ taskId: visitTask, version: 1 }], note),
            [{ taskId: visitTask, outcome: "changed" }],
          );
        },
      );
      await t.test(
        "bulk annual leave preserves both reviewers and only debits the balance once",
        async () => {
          await query`UPDATE employees SET line_manager_id=${manager.employeeId!} WHERE id=${employee.employeeId!}`;
          const policy = randomUUID();
          const annual = randomUUID();
          const special = randomUUID();
          const insufficient = randomUUID();
          const chain = [
            { role: "Line Manager", status: "Pending" },
            { role: "HR", status: "Pending" },
          ];
          await query`INSERT INTO leave_policies (id,organisation_id,code,name,type,category,description,is_paid,scope,accrual_mode,created_by,updated_by)
          VALUES (${policy},${org},'AL','Annual Leave','Annual','Statutory','Routine leave',true,'Annual','Upfront',${hr.userId!},${hr.userId!})`;
          await query`INSERT INTO leave_balances (id,organisation_id,employee_id,policy_id,leave_year,balance_days,created_by,updated_by)
          VALUES (${randomUUID()},${org},${employee.employeeId!},${policy},2020,2,${hr.userId!},${hr.userId!})`;
          for (const id of [annual, special, insufficient]) {
            await query`INSERT INTO leave_requests (id,organisation_id,employee_id,policy_id,start_date,end_date,working_days_requested,reason,status,chain_approvals,policy_snapshot,created_by,updated_by)
            VALUES (${id},${org},${employee.employeeId!},${policy},'2020-02-10','2020-02-10',${id === insufficient ? 3 : 1},'Test request',
            ${id === insufficient ? "Pending HR" : "Pending Line Manager"},${query.json(id === insufficient ? chain.slice(1) : chain)},
            ${query.json(id === special ? { specialRequest: { reason: "Test exception" } } : {})},${employee.userId!},${employee.userId!})`;
          }
          const managerTask = `leave-manager-${annual}`;
          const specialTask = `leave-manager-${special}`;
          const hrTask = `leave-hr-${annual}`;
          const insufficientTask = `leave-hr-${insufficient}`;
          const managerOptions = await listBulkApprovalOptions(org, manager);
          assert.ok(
            managerOptions.some(
              ({ taskId, date }) => taskId === managerTask && date === "2020-02-10",
            ),
          );
          assert.ok(!managerOptions.some(({ taskId }) => taskId === specialTask));
          const comment = "Verified annual leave for this request.";
          assert.deepEqual(
            await recordBulkApprovals(org, manager, [{ taskId: managerTask, version: 1 }], comment),
            [{ taskId: managerTask, outcome: "recorded" }],
          );
          const [pending] =
            await query`SELECT status,record_version FROM leave_requests WHERE id=${annual}`;
          assert.equal(pending?.status, "Pending HR");
          assert.deepEqual(
            await recordBulkApprovals(
              org,
              hr,
              [
                { taskId: insufficientTask, version: 1 },
                { taskId: hrTask, version: Number(pending?.record_version) },
              ],
              comment,
            ),
            [
              { taskId: insufficientTask, outcome: "review" },
              { taskId: hrTask, outcome: "recorded" },
            ],
          );
          const [approved] =
            await query`SELECT status,chain_approvals FROM leave_requests WHERE id=${annual}`;
          assert.equal(approved?.status, "Approved");
          assert.equal(approved?.chain_approvals[0]?.approvedBy, manager.userId);
          assert.equal(approved?.chain_approvals[1]?.approvedBy, hr.userId);
          const [balance] =
            await query`SELECT balance_days FROM leave_balances WHERE organisation_id=${org} AND employee_id=${employee.employeeId!} AND policy_id=${policy}`;
          assert.equal(Number(balance?.balance_days), 1);
          const events =
            await query`SELECT actor_user_id,reason FROM audit_events WHERE entity_id=${annual} AND entity_type='leave-request' AND action='approve'`;
          assert.deepEqual(
            new Set(events.map(({ actor_user_id }) => actor_user_id)),
            new Set([manager.userId, hr.userId]),
          );
          assert.ok(events.every(({ reason }) => String(reason).includes(comment)));
        },
      );
    } finally {
      await query.end();
      await closeDatabaseConnection();
    }
  },
);
