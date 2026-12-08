import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import postgres from "postgres";

import { createPortalSession } from "../src/lib/db/repositories/portal-session.repository.server.ts";
import {
  decideEmploymentDetailsInDatabase,
  saveOnboardingSelfServiceInDatabase,
} from "../src/lib/db/repositories/core-hr-lifecycle.repository.server.ts";
import {
  createLeaveRequestInDatabase,
  rolloverLeaveBalancesInDatabase,
} from "../src/lib/db/repositories/leave.repository.server.ts";
import { clearDefaultOrganisationCacheForTests } from "../src/lib/db/utils.server.ts";
import { createTravelRequestInDatabase } from "../src/lib/db/repositories/travel.repository.server.ts";

const testDatabaseUrl = process.env["VIA_HR_TEST_DATABASE_URL"]?.trim();
if (testDatabaseUrl) process.env["DATABASE_URL"] = testDatabaseUrl;

function dateAfter(days: number): string {
  const value = new Date();
  value.setUTCHours(0, 0, 0, 0);
  value.setUTCDate(value.getUTCDate() + days);
  while (value.getUTCDay() === 0 || value.getUTCDay() === 6)
    value.setUTCDate(value.getUTCDate() + 1);
  return value.toISOString().slice(0, 10);
}

test(
  "verified VIA staff complete self-setup and receive policy-controlled leave",
  { skip: !testDatabaseUrl },
  async () => {
    assert.match(new URL(testDatabaseUrl!).pathname.slice(1).toLowerCase(), /(test|scratch)/);
    const sql = postgres(testDatabaseUrl!, { max: 2, prepare: false });
    const organisationId = randomUUID();
    const bootstrapId = randomUUID();
    const departmentId = randomUUID();
    const positionId = randomUUID();
    const locationId = randomUUID();
    const employmentTypeId = randomUUID();
    const policyId = randomUUID();
    const employeeEmail = `setup-${organisationId}@via-int.com`;
    const managerEmail = `manager-${organisationId}@via-int.com`;
    const priorOrg = process.env["VIA_HR_ORGANISATION_ID"];
    process.env["VIA_HR_ORGANISATION_ID"] = organisationId;
    clearDefaultOrganisationCacheForTests();

    try {
      await sql`
        INSERT INTO organisations (id, name, slug, is_active, created_by, updated_by)
        VALUES (${organisationId}, 'Employee Setup Test', ${`setup-${organisationId}`}, true,
          ${bootstrapId}, ${bootstrapId})
      `;
      for (const [table, id, name, code] of [
        ["departments", departmentId, "Engineering", "ENG"],
        ["positions", positionId, "Project Engineer", "PROJECT-ENG"],
        ["locations", locationId, "Dubai Office", "DXB"],
        ["employment_types", employmentTypeId, "Full Time", "FULL"],
      ] as const) {
        await sql.unsafe(
          `INSERT INTO ${table} (id, organisation_id, name, code, is_active, order_index, created_by, updated_by)
           VALUES ($1, $2, $3, $4, true, 1, $5, $5)`,
          [id, organisationId, name, code, bootstrapId],
        );
      }
      await sql`
        INSERT INTO app_settings (
          organisation_id, timezone, base_currency, working_days, standard_daily_hours,
          standard_weekly_hours, probation_duration_months, leave_year_start, leave_year_end, document_reminder_days,
          employee_number_format, candidate_reference_format, created_by, updated_by
        ) VALUES (
          ${organisationId}, 'Asia/Dubai', 'AED', ${[1, 2, 3, 4, 5]}, 8, 40, 6,
          '01-01', '12-31', ${[60, 30, 14, 7]}, 'EMAIL', 'CAN-{YYYY}-{SEQ}',
          ${bootstrapId}, ${bootstrapId}
        )
      `;
      await sql`
        INSERT INTO leave_policies (
          id, organisation_id, code, name, type, category, description, is_paid,
          base_entitlement_days, scope, accrual_mode, carry_forward_limit,
          allow_negative_balance, requires_attachment, requires_handover_contact,
          counts_toward_gratuity, eligibility, approval_chain, is_enabled, is_statutory,
          consumes_balance, created_by, updated_by
        ) VALUES (
          ${policyId}, ${organisationId}, 'A/L', 'Annual Leave', 'Annual', 'Statutory',
          'Annual leave after the configured joining wait', true, 30, 'Annual', 'Upfront', 0,
          false, false, false, true, ${sql.json({ minimumServiceMonths: 3 })},
          ${sql.json(["Line Manager", "HR"])}, true, true, true, ${bootstrapId}, ${bootstrapId}
        )
      `;

      const employeeSession = await createPortalSession(
        {
          email: employeeEmail,
          name: "New VIA Employee",
          portalRole: "user",
          mappedRole: "Employee",
          expiresAt: Math.floor(Date.now() / 1000) + 120,
        },
        { lifetimeSeconds: 28_800 },
      );
      const actor = {
        userId: employeeSession.user.id,
        employeeId: employeeSession.employee.id,
        displayName: employeeSession.user.displayName,
        workspaceEmail: employeeEmail,
        roles: ["Employee"] as const,
        activeRole: "Employee" as const,
      };
      const hrEmail = `hr-${organisationId}@via-int.com`;
      const hrSession = await createPortalSession(
        {
          email: hrEmail,
          name: "VIA HR Reviewer",
          portalRole: "hr",
          mappedRole: "HR",
          expiresAt: Math.floor(Date.now() / 1000) + 120,
        },
        { lifetimeSeconds: 28_800 },
      );
      const hrActor = {
        userId: hrSession.user.id,
        employeeId: hrSession.employee.id,
        displayName: hrSession.user.displayName,
        workspaceEmail: hrEmail,
        roles: ["Employee", "HR"] as const,
        activeRole: "HR" as const,
      };
      const [caseRow] = await sql<{ id: string }[]>`
        SELECT id FROM onboarding_cases WHERE employee_id = ${employeeSession.employee.id}
      `;
      const [employmentTask] = await sql<{ id: string }[]>`
        SELECT id FROM onboarding_tasks
        WHERE case_id = ${caseRow!.id} AND self_service_form_key = 'employment_details'
      `;
      const [temporaryAssignment] = await sql<
        Array<{
          department_id: string;
          position_id: string;
          location_id: string;
          employment_type_id: string;
        }>
      >`
        SELECT department_id, position_id, location_id, employment_type_id
        FROM employees WHERE id = ${employeeSession.employee.id}
      `;
      await assert.rejects(
        saveOnboardingSelfServiceInDatabase(
          organisationId,
          {
            caseId: caseRow!.id,
            taskId: employmentTask!.id,
            kind: "employment_details",
            details: {
              staffEntryType: "New Employee",
              legalName: "New VIA Employee",
              preferredName: "New",
              startDate: dateAfter(0),
              departmentId: temporaryAssignment!.department_id,
              positionId: temporaryAssignment!.position_id,
              locationId: temporaryAssignment!.location_id,
              employmentTypeId: temporaryAssignment!.employment_type_id,
              lineManagerEmail: managerEmail,
              visaRequired: false,
            },
          },
          actor,
        ),
        /Only HR/,
      );
      await saveOnboardingSelfServiceInDatabase(
        organisationId,
        {
          caseId: caseRow!.id,
          taskId: employmentTask!.id,
          kind: "employment_details",
          details: {
            staffEntryType: "New Employee",
            legalName: "New VIA Employee",
            preferredName: "New",
            startDate: dateAfter(0),
            departmentId,
            positionId,
            locationId,
            employmentTypeId,
            lineManagerEmail: managerEmail,
            visaRequired: false,
          },
        },
        hrActor,
      );
      const [pendingManager] = await sql`
        SELECT staff_entry_type, profile_setup_status, employment_confirmation_status,
               proposed_employment_details, proposed_line_manager_email, probation_end_date
        FROM employees WHERE id = ${employeeSession.employee.id}
      `;
      assert.equal(pendingManager?.staff_entry_type, null);
      assert.equal(pendingManager?.profile_setup_status, "In Progress");
      assert.equal(pendingManager?.employment_confirmation_status, "Pending HR Review");
      assert.equal(pendingManager?.proposed_employment_details?.staffEntryType, "New Employee");
      assert.equal(pendingManager?.proposed_employment_details?.visaRequired, false);
      assert.equal(pendingManager?.proposed_line_manager_email, managerEmail);
      assert.equal(pendingManager?.probation_end_date, null);

      const managerSession = await createPortalSession(
        {
          email: managerEmail,
          name: "VIA Supervisor",
          portalRole: "user",
          mappedRole: "Employee",
          expiresAt: Math.floor(Date.now() / 1000) + 120,
        },
        { lifetimeSeconds: 28_800 },
      );
      const [linked] = await sql`
        SELECT line_manager_id, proposed_line_manager_email, proposed_employment_details
        FROM employees WHERE id = ${employeeSession.employee.id}
      `;
      assert.equal(linked?.line_manager_id, null);
      assert.equal(linked?.proposed_line_manager_email, managerEmail);

      // Bulk-confirmed profiles can have a stale HR checklist task; confirmation repairs it.
      await sql`UPDATE onboarding_tasks SET status='Pending', completed_at=NULL, completed_by=NULL
        WHERE id=${employmentTask!.id}`;

      await assert.rejects(
        createLeaveRequestInDatabase(
          organisationId,
          {
            employeeId: employeeSession.employee.id,
            policyId,
            startDate: dateAfter(100),
            endDate: dateAfter(100),
            reason: "Profile must be complete first",
          },
          actor,
        ),
        /HR must confirm your employment details/,
      );

      // A newly registered supervisor is not yet eligible to approve requests.
      await assert.rejects(
        decideEmploymentDetailsInDatabase(
          organisationId,
          { employeeId: employeeSession.employee.id, decision: "Confirmed", note: "Checked" },
          hrActor,
        ),
        /active supervisor/,
      );
      await sql`UPDATE employees SET status='Active', employment_confirmation_status='Confirmed'
        WHERE id=${managerSession.employee.id}`;
      await decideEmploymentDetailsInDatabase(
        organisationId,
        { employeeId: employeeSession.employee.id, decision: "Confirmed", note: "Checked" },
        hrActor,
      );
      const [confirmedEmployment] = await sql`
        SELECT staff_entry_type, line_manager_id, employment_confirmation_status, status,
               proposed_employment_details, proposed_line_manager_email, probation_end_date
        FROM employees WHERE id = ${employeeSession.employee.id}
      `;
      assert.equal(confirmedEmployment?.staff_entry_type, "New Employee");
      assert.equal(confirmedEmployment?.line_manager_id, managerSession.employee.id);
      const managerRoles =
        await sql`SELECT r.code FROM user_roles ur JOIN roles r ON r.id=ur.role_id
        WHERE ur.user_id=${managerSession.user.id}`;
      assert.ok(managerRoles.some((row) => row.code === "Line Manager"));
      assert.ok(managerRoles.some((row) => row.code === "Employee"));
      assert.equal(confirmedEmployment?.employment_confirmation_status, "Confirmed");
      assert.equal(confirmedEmployment?.status, "Onboarding", "New hires still finish their setup");
      const [confirmedTask] = await sql`
        SELECT status FROM onboarding_tasks WHERE id=${employmentTask!.id}
      `;
      assert.equal(confirmedTask?.status, "Completed");
      assert.equal(confirmedEmployment?.proposed_employment_details, null);
      assert.equal(confirmedEmployment?.proposed_line_manager_email, null);
      const expectedProbation = new Date(`${dateAfter(0)}T00:00:00Z`);
      expectedProbation.setUTCMonth(expectedProbation.getUTCMonth() + 6);
      assert.equal(
        confirmedEmployment?.probation_end_date instanceof Date
          ? confirmedEmployment.probation_end_date.toISOString().slice(0, 10)
          : confirmedEmployment?.probation_end_date,
        expectedProbation.toISOString().slice(0, 10),
      );

      const [personalTask] = await sql<{ id: string }[]>`
        SELECT id FROM onboarding_tasks
        WHERE case_id = ${caseRow!.id} AND self_service_form_key = 'personal_details'
      `;
      const existing = await createPortalSession(
        {
          email: `existing-${organisationId}@via-int.com`,
          name: "Existing VIA Employee",
          portalRole: "user",
          mappedRole: "Employee",
          expiresAt: Math.floor(Date.now() / 1000) + 120,
        },
        { lifetimeSeconds: 28_800 },
      );
      const [existingTask] = await sql<{ case_id: string; id: string }[]>`
        SELECT t.case_id, t.id FROM onboarding_tasks t JOIN onboarding_cases c ON c.id=t.case_id
        WHERE c.employee_id=${existing.employee.id} AND t.self_service_form_key='employment_details'
      `;
      await saveOnboardingSelfServiceInDatabase(
        organisationId,
        {
          caseId: existingTask!.case_id,
          taskId: existingTask!.id,
          kind: "employment_details",
          details: {
            staffEntryType: "Existing Employee",
            legalName: "Existing VIA Employee",
            preferredName: "Existing VIA Employee",
            startDate: "2023-01-02",
            departmentId,
            positionId,
            locationId,
            employmentTypeId,
            lineManagerEmail: managerEmail,
            visaRequired: false,
          },
        },
        hrActor,
      );
      await decideEmploymentDetailsInDatabase(
        organisationId,
        {
          employeeId: existing.employee.id,
          decision: "Confirmed",
          note: "Verified existing employment",
        },
        hrActor,
      );
      const [existingRecord] =
        await sql`SELECT status, profile_setup_status, employment_confirmation_status, probation_end_date FROM employees WHERE id=${existing.employee.id}`;
      assert.equal(existingRecord?.status, "Active");
      assert.equal(existingRecord?.employment_confirmation_status, "Confirmed");
      assert.equal(existingRecord?.profile_setup_status, "In Progress");
      assert.equal(existingRecord?.probation_end_date, null);
      const [openChecklist] =
        await sql`SELECT status FROM onboarding_cases WHERE id=${existingTask!.case_id}`;
      assert.equal(openChecklist?.status, "In Progress");
      const [activationAudit] =
        await sql`SELECT actor_user_id, after_summary FROM audit_events WHERE entity_id=${existing.employee.id} AND action='confirm' AND entity_type='employee-employment-details'`;
      assert.equal(activationAudit?.actor_user_id, hrSession.user.id);
      assert.equal(activationAudit?.after_summary.employeeStatus, "Active");
      await saveOnboardingSelfServiceInDatabase(
        organisationId,
        {
          caseId: caseRow!.id,
          taskId: personalTask!.id,
          kind: "personal_details",
          details: {
            dateOfBirth: "1990-01-01",
            gender: "Male",
            nationality: "Emirati",
            maritalStatus: "Single",
            phone: "+971500000000",
            address: "Dubai, United Arab Emirates",
            emergencyContacts: [
              { name: "Emergency Contact", relationship: "Sibling", phone: "+971500000001" },
            ],
          },
        },
        actor,
      );
      const [readyBeforePaperwork] = await sql`
        SELECT status, profile_setup_status, line_manager_id FROM employees WHERE id=${employeeSession.employee.id}
      `;
      assert.equal(readyBeforePaperwork?.status, "Probation");
      assert.equal(readyBeforePaperwork?.profile_setup_status, "In Progress");
      assert.equal(readyBeforePaperwork?.line_manager_id, managerSession.employee.id);
      const [readyAudit] =
        await sql`SELECT actor_user_id, after_summary FROM audit_events WHERE entity_id=${personalTask!.id} AND action='submit'`;
      assert.equal(readyAudit?.actor_user_id, employeeSession.user.id);
      assert.equal(readyAudit?.after_summary.employeeStatus, "Probation");
      // Completed before this policy existed: signing back in updates access without re-entering details.
      await sql`UPDATE employees SET status='Onboarding' WHERE id=${employeeSession.employee.id}`;
      const resumed = await createPortalSession(
        {
          email: employeeEmail,
          name: "New VIA Employee",
          portalRole: "user",
          mappedRole: "Employee",
          expiresAt: Math.floor(Date.now() / 1000) + 120,
        },
        { lifetimeSeconds: 28_800 },
      );
      assert.equal(resumed.employee.status, "Probation");
      assert.equal(resumed.employee.profileSetupStatus, "In Progress");
      const currencyId = randomUUID();
      await sql`INSERT INTO currencies (id,organisation_id,name,code,created_by,updated_by)
        VALUES (${currencyId},${organisationId},'UAE dirham','AED',${bootstrapId},${bootstrapId})`;
      const travelId = await createTravelRequestInDatabase(
        organisationId,
        {
          employeeId: employeeSession.employee.id,
          purpose: "Attend a project meeting before the profile checklist is finished",
          destination: "Abu Dhabi",
          startDate: dateAfter(10),
          endDate: dateAfter(10),
          currencyId,
          estTransport: 50,
          estAccommodation: 0,
          estPerDiem: 0,
          estOther: 0,
        },
        actor,
      );
      const [travel] =
        await sql`SELECT manager_approval_status FROM travel_requests WHERE id=${travelId}`;
      assert.equal(travel?.manager_approval_status, "Pending");
      await sql`
        UPDATE onboarding_tasks
        SET status = 'Waived', waiver_reason = 'Test fixture supplies no identity documents',
            updated_at = now(), record_version = record_version + 1
        WHERE case_id = ${caseRow!.id} AND self_service_form_key = 'document_upload'
      `;
      const [bankTask] = await sql<{ id: string }[]>`
        SELECT id FROM onboarding_tasks
        WHERE case_id = ${caseRow!.id} AND self_service_form_key = 'bank_details'
      `;
      await saveOnboardingSelfServiceInDatabase(
        organisationId,
        {
          caseId: caseRow!.id,
          taskId: bankTask!.id,
          kind: "bank_details",
          details: {
            bankName: "VIA Test Bank",
            accountNumber: "123456789",
            iban: "AE070331234567890123456",
          },
        },
        actor,
      );
      const [completed] = await sql`
        SELECT profile_setup_status, status FROM employees WHERE id = ${employeeSession.employee.id}
      `;
      assert.equal(completed?.profile_setup_status, "Completed");
      assert.equal(completed?.status, "Probation");
      const [completionAudit] = await sql`
        SELECT count(*)::int AS count FROM audit_events
        WHERE entity_id = ${employeeSession.employee.id}
          AND entity_type = 'employee-profile-setup'
      `;
      assert.equal(Number(completionAudit?.count), 1);

      // The eligible request is 100 days ahead and may fall in the next leave year.
      const requestYear = Number(dateAfter(100).slice(0, 4));
      assert.equal(
        await rolloverLeaveBalancesInDatabase(
          organisationId,
          requestYear,
          actor,
          employeeSession.employee.id,
        ),
        1,
      );
      assert.equal(
        await rolloverLeaveBalancesInDatabase(
          organisationId,
          requestYear,
          actor,
          employeeSession.employee.id,
        ),
        0,
      );
      await assert.rejects(
        createLeaveRequestInDatabase(
          organisationId,
          {
            employeeId: employeeSession.employee.id,
            policyId,
            startDate: dateAfter(30),
            endDate: dateAfter(30),
            reason: "Too early during probation",
          },
          actor,
        ),
        /can be taken from/,
      );
      const requestId = await createLeaveRequestInDatabase(
        organisationId,
        {
          employeeId: employeeSession.employee.id,
          policyId,
          startDate: dateAfter(100),
          endDate: dateAfter(100),
          reason: "Eligible leave after the waiting period",
        },
        actor,
      );
      assert.match(requestId, /^[0-9a-f-]{36}$/i);
    } finally {
      clearDefaultOrganisationCacheForTests();
      if (priorOrg === undefined) delete process.env["VIA_HR_ORGANISATION_ID"];
      else process.env["VIA_HR_ORGANISATION_ID"] = priorOrg;
      await sql.end();
    }
  },
);
