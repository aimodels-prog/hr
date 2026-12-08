import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

import postgres from "postgres";
import {
  decideAttendanceCorrectionInDatabase,
  requestAttendanceCorrectionInDatabase,
  saveAttendanceRecordInDatabase,
} from "../src/lib/db/repositories/attendance.repository.server.ts";

import {
  createAttendanceConnectorPairingCode,
  changeAttendanceDeviceEmployee,
  ingestZktecoPunchBatch,
  listAttendanceDeviceAdministration,
  mapAttendanceDeviceUserInDatabase,
  redeemAttendanceConnectorPairingCode,
  resolveAttendanceDeviceCredential,
  saveAttendanceDeviceInDatabase,
} from "../src/lib/db/repositories/zkteco.repository.server.ts";

const testDatabaseUrl = process.env["VIA_HR_TEST_DATABASE_URL"]?.trim();
if (testDatabaseUrl) process.env["DATABASE_URL"] = testDatabaseUrl;

test(
  "ZKTeco batches are idempotent, exactly mapped and recover unmatched punches",
  { skip: !testDatabaseUrl },
  async () => {
    assert.match(new URL(testDatabaseUrl!).pathname.slice(1).toLowerCase(), /(test|scratch)/);
    const sql = postgres(testDatabaseUrl!, { max: 1, prepare: false });
    const organisationId = randomUUID();
    const departmentId = randomUUID();
    const positionId = randomUUID();
    const employmentTypeId = randomUUID();
    const locationId = randomUUID();
    const hrEmployeeId = randomUUID();
    const hrUserId = randomUUID();
    const employeeId = randomUUID();
    const secondEmployeeId = randomUUID();
    const createdAt = new Date();
    const hrActor = {
      userId: hrUserId,
      employeeId: hrEmployeeId,
      displayName: "HR Device Administrator",
      activeRole: "HR" as const,
      roles: ["Employee", "HR"] as const,
    };

    try {
      await sql`
        INSERT INTO organisations (id, name, slug, is_active, created_by, updated_by, created_at, updated_at)
        VALUES (${organisationId}, 'ZKTeco Database Test', ${`zkteco-${organisationId}`}, true,
          ${hrUserId}, ${hrUserId}, ${createdAt}, ${createdAt})
      `;
      await sql`
        INSERT INTO app_settings (organisation_id,timezone,base_currency,working_days,
          standard_daily_hours,standard_weekly_hours,leave_year_start,leave_year_end,
          document_reminder_days,employee_number_format,candidate_reference_format,created_by,updated_by)
        VALUES (${organisationId},'Asia/Muscat','OMR',ARRAY[1,2,3,4,5],8,40,'01-01','12-31',
          ARRAY[30,7],'TEST-{####}','CAN-{####}',${hrUserId},${hrUserId})
      `;
      for (const [table, id, name] of [
        ["departments", departmentId, "Operations"],
        ["positions", positionId, "Coordinator"],
        ["employment_types", employmentTypeId, "Full-time"],
      ] as const) {
        await sql.unsafe(
          `INSERT INTO ${table} (id, organisation_id, name, code, is_active, order_index, created_by, updated_by, created_at, updated_at)
           VALUES ($1, $2, $3, $4, true, 1, $5, $5, $6, $6)`,
          [id, organisationId, name, name.slice(0, 3).toUpperCase(), hrUserId, createdAt],
        );
      }
      await sql`
        INSERT INTO locations (
          id, organisation_id, name, code, is_active, order_index, latitude, longitude,
          radius_meters, is_clock_in_site, created_by, updated_by, created_at, updated_at
        ) VALUES (
          ${locationId}, ${organisationId}, 'Main Office', 'HQ', true, 1, 25.2048, 55.2708,
          150, true, ${hrUserId}, ${hrUserId}, ${createdAt}, ${createdAt}
        )
      `;
      for (const [id, number, name] of [
        [hrEmployeeId, "HR-DEVICE", "HR Device Administrator"],
        [employeeId, "VIA-TERM-101", "Terminal Employee"],
        [secondEmployeeId, "VIA-TERM-102", "Unmatched Employee"],
      ] as const) {
        await sql`
          INSERT INTO employees (
            id, organisation_id, employee_number, legal_name, preferred_name, work_email,
            department_id, position_id, location_id, employment_type_id, status, start_date,
            created_by, updated_by, created_at, updated_at
          ) VALUES (
            ${id}, ${organisationId}, ${number}, ${name}, ${name}, ${`${number.toLowerCase()}@via-int.com`},
            ${departmentId}, ${positionId}, ${locationId}, ${employmentTypeId}, 'Active', '2026-01-01',
            ${hrUserId}, ${hrUserId}, ${createdAt}, ${createdAt}
          )
        `;
      }
      await sql`
        INSERT INTO users (
          id, organisation_id, employee_id, display_name, workspace_email, status,
          created_by, updated_by, created_at, updated_at
        ) VALUES (
          ${hrUserId}, ${organisationId}, ${hrEmployeeId}, 'HR Device Administrator',
          'hr.device@via-int.com', 'Active', ${hrUserId}, ${hrUserId}, ${createdAt}, ${createdAt}
        )
      `;

      const deviceId = await saveAttendanceDeviceInDatabase(
        organisationId,
        {
          code: "front-door",
          name: "Front Door Terminal",
          locationId,
          serialNumber: "SN-TEST-001",
          model: "ZKTeco F18",
          isActive: true,
        },
        "",
        hrActor,
      );
      const previousKeyId = process.env["VIA_HR_ACTIVE_FIELD_ENCRYPTION_KEY_ID"];
      await assert.doesNotReject(
        saveAttendanceDeviceInDatabase(
          organisationId,
          {
            id: deviceId,
            recordVersion: 1,
            code: "front-door",
            name: "Renamed terminal",
            locationId,
            serialNumber: "SN-TEST-001",
            model: "ZKTeco F18",
            isActive: true,
          },
          "",
          hrActor,
        ),
      );
      const previousKeys = process.env["VIA_HR_FIELD_ENCRYPTION_KEYS"];
      process.env["VIA_HR_ACTIVE_FIELD_ENCRYPTION_KEY_ID"] = "test";
      process.env["VIA_HR_FIELD_ENCRYPTION_KEYS"] = JSON.stringify({
        test: Buffer.alloc(32, 7).toString("base64"),
      });
      try {
        await assert.rejects(
          createAttendanceConnectorPairingCode(organisationId, deviceId, {
            userId: randomUUID(),
            employeeId,
            displayName: "Terminal Employee",
            activeRole: "Employee",
            roles: ["Employee"],
          }),
          /Only HR or a Super Admin/,
        );
        const pairing = await createAttendanceConnectorPairingCode(
          organisationId,
          deviceId,
          hrActor,
        );
        assert.match(pairing.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
        const redeemed = await redeemAttendanceConnectorPairingCode(pairing.code, {
          connectorVersion: "1.1",
          connectorPlatform: "Windows",
          serialNumber: "SN-TEST-001",
        });
        assert.equal(redeemed.deviceCode, "front-door");
        assert.equal(
          await resolveAttendanceDeviceCredential(organisationId, "front-door"),
          redeemed.credential,
        );
        await assert.rejects(
          redeemAttendanceConnectorPairingCode(pairing.code, {}),
          /invalid or expired/,
        );
      } finally {
        if (previousKeyId === undefined)
          delete process.env["VIA_HR_ACTIVE_FIELD_ENCRYPTION_KEY_ID"];
        else process.env["VIA_HR_ACTIVE_FIELD_ENCRYPTION_KEY_ID"] = previousKeyId;
        if (previousKeys === undefined) delete process.env["VIA_HR_FIELD_ENCRYPTION_KEYS"];
        else process.env["VIA_HR_FIELD_ENCRYPTION_KEYS"] = previousKeys;
      }
      const pairedAdministration = await listAttendanceDeviceAdministration(
        organisationId,
        hrActor,
      );
      const pairedDeviceVersion = pairedAdministration.devices.find(
        ({ device }) => device.id === deviceId,
      )?.device.recordVersion;
      assert.ok(pairedDeviceVersion);
      await saveAttendanceDeviceInDatabase(
        organisationId,
        {
          id: deviceId,
          recordVersion: pairedDeviceVersion,
          code: "front-door",
          name: "Front Door Terminal",
          locationId,
          serialNumber: "SN-TEST-001",
          model: "ZKTeco F18/ID",
          isActive: true,
        },
        "",
        hrActor,
      );
      await assert.rejects(
        saveAttendanceDeviceInDatabase(
          organisationId,
          {
            id: deviceId,
            recordVersion: pairedDeviceVersion,
            code: "front-door",
            name: "Stale terminal edit",
            locationId,
            serialNumber: "SN-TEST-001",
            model: "ZKTeco F18/ID",
            isActive: true,
          },
          "Reject an out-of-date edit",
          hrActor,
        ),
        /changed by someone else/,
      );
      const yesterday = new Date();
      yesterday.setUTCDate(yesterday.getUTCDate() - 1);
      yesterday.setUTCHours(8, 0, 0, 0);
      const clockOut = new Date(yesterday.getTime() + 8 * 3_600_000);
      const repeatedTap = new Date(yesterday.getTime() + 60_000);
      const batch = {
        serialNumber: "SN-TEST-001",
        punches: [
          {
            externalEventId: "terminal-event-1",
            deviceUserId: "VIA-TERM-101",
            occurredAt: yesterday.toISOString(),
            status: 0,
            punchMethod: 1,
          },
          {
            externalEventId: "terminal-event-repeat",
            deviceUserId: "VIA-TERM-101",
            occurredAt: repeatedTap.toISOString(),
            status: 0,
            punchMethod: 1,
          },
          {
            externalEventId: "terminal-event-2",
            deviceUserId: "VIA-TERM-101",
            occurredAt: clockOut.toISOString(),
            status: 1,
            punchMethod: 1,
          },
        ],
      };
      assert.deepEqual(await ingestZktecoPunchBatch(organisationId, "front-door", batch), {
        accepted: 3,
        duplicates: 0,
        unmatched: 0,
        rejected: 0,
      });
      assert.deepEqual(await ingestZktecoPunchBatch(organisationId, "front-door", batch), {
        accepted: 0,
        duplicates: 3,
        unmatched: 0,
        rejected: 0,
      });
      const [record] = await sql`
        SELECT source, clock_in_at, clock_out_at, calculated_hours
        FROM attendance_records
        WHERE organisation_id = ${organisationId} AND employee_id = ${employeeId}
      `;
      assert.equal(record?.source, "Hardware Terminal");
      assert.ok(record?.clock_in_at);
      assert.ok(record?.clock_out_at);
      assert.equal(Number(record?.calculated_hours), 7, "Deduct the 13:00–14:00 lunch overlap");
      const directions = await sql<{ direction: string }[]>`
        SELECT direction FROM attendance_punch_events
        WHERE organisation_id = ${organisationId} AND employee_id = ${employeeId}
        ORDER BY occurred_at
      `;
      assert.deepEqual(
        directions.map((item) => item.direction),
        ["in", "in", "out"],
      );

      const unknownAt = new Date(yesterday.getTime() + 60_000);
      const unknownResult = await ingestZktecoPunchBatch(organisationId, "front-door", {
        punches: [
          {
            externalEventId: "terminal-event-unknown",
            deviceUserId: "terminal-unknown-7",
            deviceUserName: "Unmatched Employee",
            occurredAt: unknownAt.toISOString(),
          },
        ],
      });
      assert.equal(unknownResult.unmatched, 1);
      const beforeMapping = await listAttendanceDeviceAdministration(organisationId, hrActor);
      assert.equal(beforeMapping.unmatched.length, 1);
      assert.equal(beforeMapping.unmatched[0]?.punch.deviceUserName, "Unmatched Employee");

      await mapAttendanceDeviceUserInDatabase(
        organisationId,
        {
          deviceId,
          deviceUserId: "terminal-unknown-7",
          employeeId: secondEmployeeId,
        },
        "",
        hrActor,
      );
      await assert.rejects(
        mapAttendanceDeviceUserInDatabase(
          organisationId,
          {
            deviceId,
            deviceUserId: "terminal-unknown-7",
            employeeId,
          },
          "",
          hrActor,
        ),
        /reassigned/,
      );
      const afterMapping = await listAttendanceDeviceAdministration(organisationId, hrActor);
      assert.equal(afterMapping.unmatched.length, 0);
      const [recovered] = await sql`
        SELECT status, employee_id, attendance_record_id, punch_event_id
        FROM attendance_device_punches
        WHERE organisation_id = ${organisationId} AND external_event_id = 'terminal-event-unknown'
      `;
      assert.equal(recovered?.status, "Applied");
      assert.equal(recovered?.employee_id, secondEmployeeId);
      assert.ok(recovered?.attendance_record_id);
      assert.ok(recovered?.punch_event_id);
      await assert.rejects(
        sql`UPDATE attendance_device_punches
            SET device_user_name = 'Tampered Name'
            WHERE organisation_id = ${organisationId}
              AND external_event_id = 'terminal-event-unknown'`,
        /terminal punch evidence cannot be changed/,
      );

      await assert.rejects(
        listAttendanceDeviceAdministration(organisationId, {
          ...hrActor,
          activeRole: "Employee",
          roles: ["Employee"],
        }),
        /Only HR or a Super Admin/,
      );

      const match = afterMapping.mappings.find(
        (m) => m.mapping.deviceUserId === "terminal-unknown-7",
      )!.mapping;
      const changeInput = { mappingId: match.id, employeeId: hrEmployeeId };
      await assert.rejects(
        changeAttendanceDeviceEmployee(organisationId, changeInput, {
          ...hrActor,
          activeRole: "Employee",
        }),
        /Only HR/,
      );
      await assert.rejects(
        changeAttendanceDeviceEmployee(randomUUID(), changeInput, hrActor),
        /no longer exists/,
      );
      await assert.rejects(
        changeAttendanceDeviceEmployee(organisationId, { ...changeInput, employeeId }, hrActor),
        /already has a user ID/,
      );
      const preview = await changeAttendanceDeviceEmployee(organisationId, changeInput, hrActor);
      assert.equal(preview.changed, false);
      assert.equal(preview.punchCount, 1);
      assert.deepEqual(preview.blocked, []);
      const [unchanged] =
        await sql`SELECT employee_id FROM attendance_device_employee_mappings WHERE id=${match.id}`;
      assert.equal(unchanged.employee_id, secondEmployeeId, "Preview must not change the match");
      await ingestZktecoPunchBatch(organisationId, "front-door", {
        punches: [
          {
            externalEventId: "unknown-second-punch",
            deviceUserId: "terminal-unknown-7",
            occurredAt: clockOut.toISOString(),
          },
        ],
      });
      await assert.rejects(
        changeAttendanceDeviceEmployee(
          organisationId,
          { ...changeInput, previewToken: preview.previewToken },
          hrActor,
        ),
        /changed since your preview/,
      );
      await sql`UPDATE attendance_records SET status='Corrected' WHERE id=${recovered.attendance_record_id}`;
      const blockedPreview = await changeAttendanceDeviceEmployee(
        organisationId,
        changeInput,
        hrActor,
      );
      assert.ok(blockedPreview.blocked.some((b) => b.includes("HR corrections")));
      await assert.rejects(
        changeAttendanceDeviceEmployee(
          organisationId,
          { ...changeInput, previewToken: blockedPreview.previewToken },
          hrActor,
        ),
        /HR corrections/,
      );
      await sql`UPDATE attendance_records SET status='Present' WHERE id=${recovered.attendance_record_id}`;
      const periodId = randomUUID();
      const sheetId = randomUUID();
      const date = preview.dates[0]!;
      await sql`INSERT INTO timesheet_periods (id, organisation_id, start_date, end_date, created_by, updated_by)
        VALUES (${periodId}, ${organisationId}, ${date}, ${date}, ${hrUserId}, ${hrUserId})`;
      await sql`INSERT INTO timesheets (id, organisation_id, employee_id, period_id, status, expected_hours, total_hours, created_by, updated_by)
        VALUES (${sheetId}, ${organisationId}, ${secondEmployeeId}, ${periodId}, 'Pending HR', 8, 8, ${hrUserId}, ${hrUserId})`;
      const sheetPreview = await changeAttendanceDeviceEmployee(
        organisationId,
        changeInput,
        hrActor,
      );
      assert.ok(sheetPreview.blocked.some((b) => b.includes("timesheet")));
      await sql`UPDATE timesheets SET status='Draft' WHERE id=${sheetId}`;
      const ready = await changeAttendanceDeviceEmployee(organisationId, changeInput, hrActor);
      const decisions = await Promise.allSettled(
        [0, 1].map(() =>
          changeAttendanceDeviceEmployee(
            organisationId,
            { ...changeInput, previewToken: ready.previewToken },
            hrActor,
          ),
        ),
      );
      assert.equal(decisions.filter((d) => d.status === "fulfilled" && d.value.changed).length, 1);
      assert.equal(
        decisions.filter((d) => d.status === "rejected").length,
        1,
        "Concurrent confirmation cannot apply twice",
      );
      const [oldRecord] =
        await sql`SELECT clock_in_at, clock_out_at, calculated_hours FROM attendance_records WHERE id=${recovered.attendance_record_id}`;
      assert.equal(oldRecord.clock_in_at, null);
      assert.equal(oldRecord.clock_out_at, null);
      assert.equal(Number(oldRecord.calculated_hours), 0);
      const [newRecord] =
        await sql`SELECT clock_in_at, clock_out_at FROM attendance_records WHERE organisation_id=${organisationId} AND employee_id=${hrEmployeeId} AND date=${date}`;
      assert.ok(newRecord.clock_in_at);
      assert.equal(new Date(newRecord.clock_out_at).toISOString(), clockOut.toISOString());
      const [retained] =
        await sql`SELECT employee_id, punch_event_id, device_user_id FROM attendance_device_punches WHERE organisation_id=${organisationId} AND external_event_id='terminal-event-unknown'`;
      assert.equal(retained.employee_id, hrEmployeeId);
      assert.equal(
        retained.punch_event_id,
        recovered.punch_event_id,
        "Original punch IDs are retained",
      );
      assert.equal(retained.device_user_id, "terminal-unknown-7");
      const [audit] =
        await sql`SELECT before_summary, after_summary FROM audit_events WHERE organisation_id=${organisationId} AND action='correct-device-user-match'`;
      assert.equal(audit.before_summary.employeeId, secondEmployeeId);
      assert.equal(audit.after_summary.employeeId, hrEmployeeId);
      await assert.rejects(
        changeAttendanceDeviceEmployee(
          organisationId,
          { ...changeInput, previewToken: ready.previewToken },
          hrActor,
        ),
        /different employee/,
      );
      const [sheet] = await sql`SELECT total_hours FROM timesheets WHERE id=${sheetId}`;
      assert.equal(Number(sheet.total_hours), 8, "Never silently edit saved timesheet entries");

      const atMuscat = (day: string, time: string) =>
        new Date(`${day}T${time}:00+04:00`).toISOString();
      const siteDay = new Date(yesterday);
      siteDay.setUTCDate(siteDay.getUTCDate() - 5);
      const siteDate = siteDay.toISOString().slice(0, 10);
      const siteRecordId = randomUUID();
      await sql`INSERT INTO attendance_records (id, organisation_id, employee_id, date, clock_in_at, source, status, created_by, updated_by)
        VALUES (${siteRecordId}, ${organisationId}, ${employeeId}, ${siteDate}, ${atMuscat(siteDate, "08:00")}, 'Site Visit Auto', 'Present', ${hrUserId}, ${hrUserId})`;
      await sql`INSERT INTO site_visit_requests (organisation_id, employee_id, date, start_time, end_time, origin, destination, purpose, status, requested_at, details, created_by, updated_by)
        VALUES (${organisationId}, ${employeeId}, ${siteDate}, '08:00', '17:00', 'Home', 'Client site', 'Approved site duty', 'Approved', now(), '{"returnPlan":"Unknown"}'::jsonb, ${hrUserId}, ${hrUserId})`;
      await ingestZktecoPunchBatch(organisationId, "front-door", {
        punches: [
          {
            externalEventId: "site-return",
            deviceUserId: "VIA-TERM-101",
            occurredAt: atMuscat(siteDate, "14:00"),
            status: 0,
          },
        ],
      });
      const [returnedFromSite] =
        await sql`SELECT clock_in_at, clock_out_at FROM attendance_records WHERE id=${siteRecordId}`;
      assert.equal(
        new Date(returnedFromSite.clock_in_at).toISOString(),
        atMuscat(siteDate, "08:00"),
        "Keep the approved home-origin start",
      );
      assert.equal(returnedFromSite.clock_out_at, null, "Terminal IN marks return, not clock-out");
      const [siteVisit] =
        await sql`SELECT details FROM site_visit_requests WHERE employee_id=${employeeId} AND date=${siteDate}`;
      assert.equal(
        new Date(siteVisit.details.returnedAt).toISOString(),
        atMuscat(siteDate, "14:00"),
      );
      await ingestZktecoPunchBatch(organisationId, "front-door", {
        punches: [
          {
            externalEventId: "site-office-out",
            deviceUserId: "VIA-TERM-101",
            occurredAt: atMuscat(siteDate, "17:30"),
            status: 1,
          },
        ],
      });
      const [finishedOffice] =
        await sql`SELECT clock_in_at, clock_out_at FROM attendance_records WHERE id=${siteRecordId}`;
      assert.equal(new Date(finishedOffice.clock_in_at).toISOString(), atMuscat(siteDate, "08:00"));
      assert.equal(
        new Date(finishedOffice.clock_out_at).toISOString(),
        atMuscat(siteDate, "17:30"),
      );
      const homeVisitDay = new Date(siteDay);
      homeVisitDay.setUTCDate(homeVisitDay.getUTCDate() - 2);
      const homeVisitDate = homeVisitDay.toISOString().slice(0, 10);
      const homeVisitRecordId = randomUUID();
      await sql`INSERT INTO attendance_records (id, organisation_id, employee_id, date, clock_in_at, source, work_mode, status, created_by, updated_by)
        VALUES (${homeVisitRecordId}, ${organisationId}, ${employeeId}, ${homeVisitDate}, ${atMuscat(homeVisitDate, "07:00")}, 'Site Visit Auto', 'Approved Site Visit', 'Present', ${hrUserId}, ${hrUserId})`;
      await sql`INSERT INTO site_visit_requests (organisation_id, employee_id, date, start_time, end_time, origin, destination, purpose, status, requested_at, details, created_by, updated_by)
        VALUES (${organisationId}, ${employeeId}, ${homeVisitDate}, '07:00', '17:00', 'Home', 'Ministry', 'Approved official visit', 'Approved', now(), '{"returnPlan":"Time","expectedReturnTime":"10:00"}'::jsonb, ${hrUserId}, ${hrUserId})`;
      for (const [suffix, time, status] of [
        ["arrival", "10:00", 1], // The terminal may mark the first physical scan as OUT.
        ["finish", "17:00", 0], // Other terminals use IN for every scan.
      ] as const) {
        await ingestZktecoPunchBatch(organisationId, "front-door", {
          punches: [
            {
              externalEventId: `home-visit-${suffix}`,
              deviceUserId: "VIA-TERM-101",
              occurredAt: atMuscat(homeVisitDate, time),
              status,
            },
          ],
        });
        const [record] =
          await sql`SELECT clock_in_at, clock_out_at FROM attendance_records WHERE id=${homeVisitRecordId}`;
        assert.equal(new Date(record.clock_in_at).toISOString(), atMuscat(homeVisitDate, "07:00"));
        assert.equal(
          record.clock_out_at ? new Date(record.clock_out_at).toISOString() : null,
          suffix === "finish" ? atMuscat(homeVisitDate, "17:00") : null,
        );
      }
      const [homeVisit] =
        await sql`SELECT details FROM site_visit_requests WHERE employee_id=${employeeId} AND date=${homeVisitDate}`;
      assert.equal(
        new Date(homeVisit.details.returnedAt).toISOString(),
        atMuscat(homeVisitDate, "10:00"),
      );
      const awayDay = new Date(siteDay);
      awayDay.setUTCDate(awayDay.getUTCDate() - 1);
      const awayDate = awayDay.toISOString().slice(0, 10);
      const awayId = randomUUID();
      await sql`INSERT INTO time_away (id, organisation_id, employee_id, date, start_time, end_time,
        category, status, treatment, reviewed_by, created_by, updated_by)
        VALUES (${awayId}, ${organisationId}, ${employeeId}, ${awayDate}, '09:00', '10:00',
          'Personal matter', 'Approved', 'Paid time', ${hrUserId}, ${hrUserId}, ${hrUserId})`;
      for (const [suffix, time, status] of [
        ["first-in", "08:00", 0],
        ["departure-out", "09:00", 1],
        ["return-in", "10:00", 0],
        ["final-out", "17:00", 0], // Some terminals send the same marker for every thumb.
      ] as const) {
        await ingestZktecoPunchBatch(organisationId, "front-door", {
          punches: [
            {
              externalEventId: `away-${suffix}`,
              deviceUserId: "VIA-TERM-101",
              occurredAt: atMuscat(awayDate, time),
              status,
            },
          ],
        });
        const [attendance] = await sql`
          SELECT clock_in_at, clock_out_at FROM attendance_records
          WHERE organisation_id=${organisationId} AND employee_id=${employeeId} AND date=${awayDate}
        `;
        assert.equal(new Date(attendance.clock_in_at).toISOString(), atMuscat(awayDate, "08:00"));
        assert.equal(
          attendance.clock_out_at ? new Date(attendance.clock_out_at).toISOString() : null,
          suffix === "final-out"
            ? atMuscat(awayDate, "17:00")
            : suffix === "departure-out"
              ? atMuscat(awayDate, "09:00")
              : null,
          `${suffix} must not become a premature final exit`,
        );
      }
      const [machineReturn] = await sql`
        SELECT count(*)::int AS count FROM audit_events
        WHERE organisation_id=${organisationId} AND entity_id=${awayId}
          AND entity_type='time-away' AND action='time-away-return'
      `;
      assert.equal(machineReturn.count, 1);

      const homeAwayDay = new Date(awayDay);
      homeAwayDay.setUTCDate(homeAwayDay.getUTCDate() - 2);
      const homeAwayDate = homeAwayDay.toISOString().slice(0, 10);
      const homeAwayId = randomUUID();
      await sql`INSERT INTO time_away (id, organisation_id, employee_id, date, start_time, end_time,
        category, status, treatment, reviewed_by, created_by, updated_by)
        VALUES (${homeAwayId}, ${organisationId}, ${employeeId}, ${homeAwayDate}, '07:00', '10:00',
          'Personal matter', 'Approved', 'Paid time', ${hrUserId}, ${hrUserId}, ${hrUserId})`;
      for (const [suffix, time] of [
        ["first-office-arrival", "10:00"],
        ["end-of-day", "17:00"],
      ] as const)
        await ingestZktecoPunchBatch(organisationId, "front-door", {
          punches: [
            {
              externalEventId: `home-away-${suffix}`,
              deviceUserId: "VIA-TERM-101",
              occurredAt: atMuscat(homeAwayDate, time),
              status: 0,
            },
          ],
        });
      const [homeArrival] = await sql`
        SELECT clock_in_at, clock_out_at FROM attendance_records
        WHERE organisation_id=${organisationId} AND employee_id=${employeeId} AND date=${homeAwayDate}
      `;
      assert.equal(
        new Date(homeArrival.clock_in_at).toISOString(),
        atMuscat(homeAwayDate, "10:00"),
      );
      assert.equal(
        new Date(homeArrival.clock_out_at).toISOString(),
        atMuscat(homeAwayDate, "17:00"),
      );
      const [homeArrivalAudit] = await sql`
        SELECT count(*)::int AS count FROM audit_events
        WHERE entity_id=${homeAwayId} AND action='time-away-return'
      `;
      assert.equal(homeArrivalAudit.count, 1);
      // Keep history: stop exact-ID automatic rematching without touching approved/site records.
      const [mainMatch] =
        await sql`SELECT id FROM attendance_device_employee_mappings WHERE device_id=${deviceId} AND device_user_id='VIA-TERM-101'`;
      const removeMain = { mappingId: mainMatch.id, removeMode: "keep" as const };
      const unsafeRemoval = await changeAttendanceDeviceEmployee(
        organisationId,
        { ...removeMain, removeMode: "review" },
        hrActor,
      );
      assert.ok(
        unsafeRemoval.blocked.length,
        "Returning history cannot overwrite protected site visits",
      );
      await assert.rejects(
        changeAttendanceDeviceEmployee(
          organisationId,
          { ...removeMain, removeMode: "review", previewToken: unsafeRemoval.previewToken },
          hrActor,
        ),
        /site visit|HR corrections/,
      );
      const removal = await changeAttendanceDeviceEmployee(organisationId, removeMain, hrActor);
      assert.deepEqual(removal.blocked, []);
      await assert.rejects(
        changeAttendanceDeviceEmployee(organisationId, removeMain, {
          ...hrActor,
          activeRole: "Employee",
        }),
        /Only HR/,
      );
      await changeAttendanceDeviceEmployee(
        organisationId,
        { ...removeMain, previewToken: removal.previewToken },
        hrActor,
      );
      const [kept] =
        await sql`SELECT clock_in_at, clock_out_at FROM attendance_records WHERE id=${siteRecordId}`;
      assert.deepEqual(kept, finishedOffice);
      const afterRemoval = await ingestZktecoPunchBatch(organisationId, "front-door", {
        punches: [
          {
            externalEventId: "after-removal",
            deviceUserId: "VIA-TERM-101",
            occurredAt: new Date().toISOString(),
          },
        ],
      });
      assert.equal(
        afterRemoval.unmatched,
        1,
        "A deliberately removed exact-ID match must not return automatically",
      );
      await mapAttendanceDeviceUserInDatabase(
        organisationId,
        { deviceId, deviceUserId: "replacement-id", employeeId },
        "",
        hrActor,
      );
      const [replacement] =
        await sql`SELECT id FROM attendance_device_employee_mappings WHERE device_id=${deviceId} AND device_user_id='replacement-id'`;
      const replacementPreview = await changeAttendanceDeviceEmployee(
        organisationId,
        { mappingId: replacement.id, removeMode: "keep" },
        hrActor,
      );
      await changeAttendanceDeviceEmployee(
        organisationId,
        {
          mappingId: replacement.id,
          removeMode: "keep",
          previewToken: replacementPreview.previewToken,
        },
        hrActor,
      );
      await mapAttendanceDeviceUserInDatabase(
        organisationId,
        { deviceId, deviceUserId: "VIA-TERM-101", employeeId },
        "",
        hrActor,
      );
      const [reattached] =
        await sql`SELECT employee_id,status FROM attendance_device_punches WHERE device_id=${deviceId} AND external_event_id='after-removal'`;
      assert.equal(reattached.employee_id, employeeId);
      assert.equal(reattached.status, "Applied");

      // Incorrect history: raw punches remain, while only calculated assignment is removed.
      const removeWrong = { mappingId: match.id, removeMode: "review" as const };
      const wrongPreview = await changeAttendanceDeviceEmployee(
        organisationId,
        removeWrong,
        hrActor,
      );
      assert.equal(wrongPreview.punchCount, 2);
      const rawBefore =
        await sql`SELECT id,device_user_id,occurred_at,external_event_id FROM attendance_device_punches WHERE device_id=${deviceId} AND device_user_id='terminal-unknown-7' ORDER BY id`;
      await changeAttendanceDeviceEmployee(
        organisationId,
        { ...removeWrong, previewToken: wrongPreview.previewToken },
        hrActor,
      );
      const rawAfter =
        await sql`SELECT id,device_user_id,occurred_at,external_event_id FROM attendance_device_punches WHERE device_id=${deviceId} AND device_user_id='terminal-unknown-7' ORDER BY id`;
      assert.deepEqual(rawAfter, rawBefore);
      const [cleared] =
        await sql`SELECT clock_in_at,calculated_hours FROM attendance_records WHERE employee_id=${hrEmployeeId} AND date=${date}`;
      assert.equal(cleared.clock_in_at, null);
      assert.equal(Number(cleared.calculated_hours), 0);
      const pendingAgain = await listAttendanceDeviceAdministration(organisationId, hrActor);
      assert.equal(
        pendingAgain.unmatched.filter((x) => x.punch.deviceUserId === "terminal-unknown-7").length,
        2,
      );
      assert.equal(
        pendingAgain.mappings.some((x) => x.mapping.id === match.id),
        false,
      );
      const appliedAgain = await mapAttendanceDeviceUserInDatabase(
        organisationId,
        { deviceId, deviceUserId: "terminal-unknown-7", employeeId: secondEmployeeId },
        "",
        hrActor,
      );
      assert.equal(
        appliedAgain,
        2,
        "Returned punches can be matched to a different employee without duplicates",
      );
      const [eventCount] =
        await sql`SELECT count(*)::int AS count FROM attendance_punch_events WHERE device_id=${deviceId} AND device_user_id='terminal-unknown-7'`;
      assert.equal(eventCount.count, 2);
      const [removedAudit] =
        await sql`SELECT before_summary FROM audit_events WHERE entity_id=${match.id} AND action='remove-device-user-match'`;
      assert.equal(removedAudit.before_summary.projectedEvents.length, 2);

      // A current name must not be hidden by the first historical waiting punch.
      const oldNameAt = new Date(yesterday);
      oldNameAt.setUTCDate(oldNameAt.getUTCDate() - 365);
      oldNameAt.setUTCHours(11, 38, 57, 0);
      const currentNameAt = new Date(yesterday);
      currentNameAt.setUTCDate(currentNameAt.getUTCDate() - 30);
      currentNameAt.setUTCHours(4, 6, 20, 0);
      await ingestZktecoPunchBatch(organisationId, "front-door", {
        punches: [
          {
            externalEventId: "name-old",
            deviceUserId: "4",
            deviceUserName: "Stephen",
            occurredAt: oldNameAt.toISOString(),
          },
          {
            externalEventId: "name-new",
            deviceUserId: "4",
            deviceUserName: "Vahid",
            occurredAt: currentNameAt.toISOString(),
          },
          {
            externalEventId: "name-blank",
            deviceUserId: "4",
            occurredAt: new Date(currentNameAt.getTime() + 8 * 60_000 + 3_000).toISOString(),
          },
        ],
      });
      const renamed = await listAttendanceDeviceAdministration(organisationId, hrActor);
      const waitingForFour = renamed.unmatched.filter((row) => row.punch.deviceUserId === "4");
      assert.equal(waitingForFour.length, 3);
      assert.ok(waitingForFour.every((row) => row.punch.deviceUserName === "Vahid"));
      assert.equal(
        renamed.mappings.some((row) => row.mapping.deviceUserId === "4"),
        false,
      );
      const originals = await sql`
        SELECT device_user_name, employee_id FROM attendance_device_punches
        WHERE device_id=${deviceId} AND device_user_id='4' ORDER BY occurred_at
      `;
      assert.deepEqual(
        originals.map((row) => row.device_user_name),
        ["Stephen", "Vahid", null],
      );
      assert.ok(originals.every((row) => row.employee_id === null));

      // A second morning thumb must not close attendance. The final valid thumb
      // belongs to the same local day, and the next local midnight starts anew.
      const morning = new Date(yesterday);
      morning.setUTCDate(morning.getUTCDate() - 30);
      morning.setUTCHours(4, 0, 0, 0); // 08:00 in Asia/Muscat.
      const morningDate = morning.toISOString().slice(0, 10);
      const nextLocalDate = new Date(morning.getTime() + 86_400_000).toISOString().slice(0, 10);
      const repeatedAt = new Date(morning.getTime() + 5 * 60_000);
      const afternoonAt = new Date(morning.getTime() + 8 * 3_600_000);
      const afterMidnightAt = new Date(morning.getTime() + 16 * 3_600_000 + 5 * 60_000);
      const repeatedMorning = await ingestZktecoPunchBatch(organisationId, "front-door", {
        serialNumber: "SN-TEST-001",
        punches: [
          {
            externalEventId: "morning-first",
            deviceUserId: "VIA-TERM-101",
            occurredAt: morning.toISOString(),
            status: 0,
          },
          {
            externalEventId: "morning-repeat-five-minutes",
            deviceUserId: "VIA-TERM-101",
            occurredAt: repeatedAt.toISOString(),
            status: 0,
          },
        ],
      });
      assert.equal(repeatedMorning.accepted, 2);
      const [stillClockedIn] = await sql`
        SELECT clock_in_at,clock_out_at FROM attendance_records
        WHERE organisation_id=${organisationId} AND employee_id=${employeeId} AND date=${morningDate}
      `;
      assert.equal(new Date(stillClockedIn.clock_in_at).toISOString(), morning.toISOString());
      assert.equal(stillClockedIn.clock_out_at, null);
      await ingestZktecoPunchBatch(organisationId, "front-door", {
        serialNumber: "SN-TEST-001",
        punches: [
          {
            externalEventId: "afternoon-last",
            deviceUserId: "VIA-TERM-101",
            occurredAt: afternoonAt.toISOString(),
            status: 1,
          },
          {
            externalEventId: "next-local-day-first",
            deviceUserId: "VIA-TERM-101",
            occurredAt: afterMidnightAt.toISOString(),
            status: 0,
          },
        ],
      });
      const [finishedDay] = await sql`
        SELECT clock_out_at FROM attendance_records
        WHERE organisation_id=${organisationId} AND employee_id=${employeeId} AND date=${morningDate}
      `;
      assert.equal(new Date(finishedDay.clock_out_at).toISOString(), afternoonAt.toISOString());
      const [newDay] = await sql`
        SELECT id,clock_in_at,clock_out_at FROM attendance_records
        WHERE organisation_id=${organisationId} AND employee_id=${employeeId} AND date=${nextLocalDate}
      `;
      assert.equal(new Date(newDay.clock_in_at).toISOString(), afterMidnightAt.toISOString());
      assert.equal(newDay.clock_out_at, null);

      const [beforeEdit] = await sql`
        SELECT id, record_version FROM attendance_records
        WHERE organisation_id=${organisationId} AND employee_id=${employeeId} AND date=${morningDate}
      `;
      const superAdmin = {
        ...hrActor,
        activeRole: "Super Admin" as const,
        roles: ["Employee", "Super Admin"] as const,
      };
      const edit = {
        recordId: String(beforeEdit?.id),
        expectedVersion: Number(beforeEdit?.record_version),
        employeeId,
        date: morningDate,
        clockIn: "08:00",
        clockOut: "17:00",
        breakMinutes: 60,
        source: "Hardware Terminal" as const,
      };
      const editReason = "Verified the employee's departure time.";
      await saveAttendanceRecordInDatabase(organisationId, edit, editReason, superAdmin);
      await assert.rejects(
        saveAttendanceRecordInDatabase(organisationId, edit, editReason, superAdmin),
        /Attendance has changed/,
      );
      await ingestZktecoPunchBatch(organisationId, "front-door", {
        serialNumber: "SN-TEST-001",
        punches: [
          {
            externalEventId: "late-sync-after-admin-edit",
            deviceUserId: "VIA-TERM-101",
            occurredAt: new Date(afternoonAt.getTime() + 2 * 3_600_000).toISOString(),
            status: 1,
          },
        ],
      });
      const [official] =
        await sql`SELECT clock_in_at, clock_out_at, calculated_hours, status, source FROM attendance_records WHERE id=${edit.recordId}`;
      const correctedClockOut = new Date(afternoonAt.getTime() + 3_600_000).toISOString();
      assert.equal(new Date(official?.clock_in_at).toISOString(), morning.toISOString());
      assert.equal(new Date(official?.clock_out_at).toISOString(), correctedClockOut);
      assert.equal(Number(official?.calculated_hours), 8);
      assert.equal(official?.status, "Corrected");
      assert.equal(official?.source, "Manual Entry");
      const punches =
        await sql`SELECT occurred_at FROM attendance_punch_events WHERE attendance_record_id=${edit.recordId} ORDER BY occurred_at`;
      assert.ok(
        punches.some(
          (punch) => new Date(punch.occurred_at).toISOString() === afternoonAt.toISOString(),
        ),
      );
      assert.equal(punches.length, 4);
      const [editAudit] =
        await sql`SELECT actor_user_id, active_role, reason, before_summary, after_summary FROM audit_events WHERE entity_id=${edit.recordId} AND action='update'`;
      assert.equal(editAudit?.active_role, "Super Admin");
      assert.equal(editAudit?.actor_user_id, hrUserId);
      assert.equal(editAudit?.reason, editReason);
      assert.equal(
        new Date(editAudit?.before_summary.clockOutAt).toISOString(),
        afternoonAt.toISOString(),
      );
      assert.equal(new Date(editAudit?.after_summary.clockOutAt).toISOString(), correctedClockOut);

      const employeeUserId = randomUUID();
      await sql`INSERT INTO users (id,organisation_id,employee_id,display_name,workspace_email,status,created_by,updated_by)
        VALUES (${employeeUserId},${organisationId},${employeeId},'Terminal Employee','via-term-101@via-int.com','Active',${hrUserId},${hrUserId})`;
      const approvedMissingOut = await requestAttendanceCorrectionInDatabase(
        organisationId,
        {
          attendanceRecordId: String(newDay.id),
          proposedClockOut: "17:00",
          explanation: "I forgot to clock out at the office.",
        },
        {
          userId: employeeUserId,
          employeeId,
          displayName: "Terminal Employee",
          activeRole: "Employee",
          roles: ["Employee"],
        },
      );
      await decideAttendanceCorrectionInDatabase(
        organisationId,
        approvedMissingOut,
        "approve",
        "Reviewed the missing clock-out.",
        hrActor,
        1,
      );
      const confirmed =
        await sql`SELECT clock_in_at,clock_out_at,calculated_hours,record_version,status,source FROM attendance_records WHERE id=${String(newDay.id)}`;
      assert.equal(confirmed[0]?.status, "Corrected");
      assert.equal(confirmed[0]?.source, "Hardware Terminal");
      assert.equal(
        new Date(confirmed[0]?.clock_out_at).toISOString(),
        `${nextLocalDate}T13:00:00.000Z`,
      );
      await ingestZktecoPunchBatch(organisationId, "front-door", {
        serialNumber: "SN-TEST-001",
        punches: [
          {
            externalEventId: "late-sync-after-hr-approval",
            deviceUserId: "VIA-TERM-101",
            occurredAt: `${nextLocalDate}T14:00:00.000Z`,
            status: 1,
          },
        ],
      });
      const afterSync =
        await sql`SELECT clock_in_at,clock_out_at,calculated_hours,record_version,status,source FROM attendance_records WHERE id=${String(newDay.id)}`;
      assert.deepEqual(afterSync, confirmed);
      const [lateEvidence] =
        await sql`SELECT count(*)::int AS count FROM attendance_punch_events WHERE attendance_record_id=${String(newDay.id)} AND external_event_id='late-sync-after-hr-approval'`;
      assert.equal(
        lateEvidence?.count,
        1,
        "Late sync is kept as evidence, not as a new official time",
      );
    } finally {
      await sql.end();
    }
  },
);
