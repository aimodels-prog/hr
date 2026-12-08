import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import postgres from "postgres";

async function openAs(
  page: Page,
  userId: string,
  activeRole: string,
  requestId: string,
  module = "Leave",
  title = /Annual Leave/,
) {
  await page.goto("/staff");
  await page.evaluate(
    (actor) => localStorage.setItem("via_hr:dev_preview_state", JSON.stringify(actor)),
    { userId, activeRole },
  );
  await page.goto(`/staff/request-detail/${module}/${requestId}`);
  await expect(page.getByRole("heading", { name: title })).toBeVisible({
    timeout: 60_000,
  });
}

test("assigned supervisors and delegated admins can decide leave from the detail page", async ({
  page,
}) => {
  test.setTimeout(300_000);
  const url = process.env["VIA_HR_TEST_DATABASE_URL"];
  test.skip(!url, "Requires the isolated browser database.");
  expect(new URL(url!).pathname).toMatch(/test|scratch/i);
  const sql = postgres(url!, { max: 1 });
  const ordinary = randomUUID();
  const special = randomUUID();
  try {
    const people = await sql<
      {
        id: string;
        user_id: string;
        organisation_id: string;
        line_manager_id: string | null;
        email: string;
      }[]
    >`
      SELECT e.id,u.id AS user_id,e.organisation_id,e.line_manager_id,u.workspace_email AS email
      FROM employees e JOIN users u ON u.employee_id=e.id AND u.organisation_id=e.organisation_id
      WHERE u.workspace_email IN (
        'omar.rahman@via-int.com','layla.harthy@via-int.com','rana.nair@via-int.com','yusuf.balushi@via-int.com'
      ) AND u.archived_at IS NULL
    `;
    const person = (name: string) => people.find((row) => row.email.startsWith(name))!;
    const omar = person("omar.");
    const layla = person("layla.");
    const rana = person("rana.");
    const yusuf = person("yusuf.");
    expect(omar.line_manager_id).toBe(layla.id);
    const org = omar.organisation_id;
    const [policy] = await sql<{ id: string }[]>`
      SELECT id FROM leave_policies WHERE organisation_id=${org} AND type='Annual'
        AND scope='Annual' AND archived_at IS NULL LIMIT 1
    `;
    const date = "2040-01-16";
    for (const [id, personRow, status, snapshot, chain] of [
      [
        ordinary,
        omar,
        "Pending Line Manager",
        { name: "Annual Leave", workingDates: [date] },
        [
          { role: "Line Manager", status: "Pending" },
          { role: "HR", status: "Pending" },
        ],
      ],
      [
        special,
        rana,
        "Pending HR",
        {
          name: "Annual Leave",
          isPaid: true,
          workingDates: [date],
          specialRequest: { reason: "Synthetic fixture" },
        },
        [{ role: "HR", status: "Pending" }],
      ],
    ] as const) {
      await sql`
        INSERT INTO leave_requests (
          id,organisation_id,employee_id,policy_id,start_date,end_date,working_days_requested,
          reason,status,policy_snapshot,chain_approvals,created_by,updated_by
        ) VALUES (
          ${id},${org},${personRow.id},${policy!.id},${date},${date},1,
          'Synthetic approval detail fixture',${status},${sql.json(snapshot)},${sql.json(chain)},
          ${personRow.user_id},${personRow.user_id}
        )
      `;
    }
    await sql`
      INSERT INTO hr_independent_review_assignments
        (organisation_id,module,request_id,requester_employee_id,reviewer_employee_id,created_by,updated_by)
      VALUES (${org},'Leave',${special},${rana.id},${layla.id},${yusuf.user_id},${yusuf.user_id})
    `;

    await openAs(page, "user-omar", "Employee", ordinary);
    await expect(page.getByRole("button", { name: "Approve", exact: true })).toHaveCount(0);
    await openAs(page, "user-layla", "Line Manager", ordinary);
    await page.getByRole("button", { name: "Approve", exact: true }).click();
    await page.getByRole("button", { name: "Confirm approval", exact: true }).click();
    await expect(page.getByText("Pending HR", { exact: true })).toBeVisible({ timeout: 45_000 });
    await expect(page.getByRole("button", { name: "Approve", exact: true })).toHaveCount(0);

    await openAs(page, "user-super-admin", "Super Admin", special);
    await expect(
      page.getByText("Independent reviewer · awaiting decision", { exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Approve on behalf", exact: true }).click();
    const confirmation = page.getByRole("button", { name: "Confirm approval", exact: true });
    await expect(confirmation).toBeDisabled();
    await page.getByLabel(/Pay treatment for remaining days/).selectOption("Paid");
    await expect(confirmation).toBeDisabled();
    await page.getByLabel("Comment (required)").fill("Approved after checking the request.");
    await confirmation.click();
    await expect(page.getByText("Approved", { exact: true })).toBeVisible({ timeout: 45_000 });
    const [decided] = await sql`SELECT status,updated_by FROM leave_requests WHERE id=${special}`;
    expect(decided).toMatchObject({ status: "Approved", updated_by: yusuf.user_id });
    const [audit] = await sql`
      SELECT actor_user_id, reason FROM audit_events WHERE organisation_id=${org}
        AND entity_type='leave-request' AND entity_id=${special} AND action='approve'
    `;
    expect(audit).toMatchObject({ actor_user_id: yusuf.user_id });
    expect(audit?.reason).toContain("Approved after checking the request.");
  } finally {
    await sql`DELETE FROM hr_independent_review_assignments WHERE request_id=${special}`;
    await sql`DELETE FROM leave_requests WHERE id IN (${ordinary},${special})`;
    await sql.end();
  }
});

test("employee documents can be verified or declined on the request detail only by HR", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const url = process.env["VIA_HR_TEST_DATABASE_URL"];
  test.skip(!url, "Requires the isolated browser database.");
  expect(new URL(url!).pathname).toMatch(/test|scratch/i);
  const sql = postgres(url!, { max: 1 });
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  const files = [randomUUID(), randomUUID(), randomUUID()];
  try {
    const people = await sql<
      { user_id: string; employee_id: string; organisation_id: string; workspace_email: string }[]
    >`
      SELECT id AS user_id, employee_id, organisation_id, workspace_email FROM users
      WHERE workspace_email IN ('omar.rahman@via-int.com','rana.nair@via-int.com') AND archived_at IS NULL
    `;
    const employee = people.find((person) => person.workspace_email.startsWith("omar."))!;
    const hr = people.find((person) => person.workspace_email.startsWith("rana."))!;
    for (const [i, id] of ids.entries()) {
      const owner = i === 2 ? hr : employee;
      await sql`
        INSERT INTO file_metadata (id, organisation_id, name, mime_type, size, storage_status, owner_entity_type, owner_entity_id, created_by, updated_by)
        VALUES (${files[i]!}, ${owner.organisation_id}, 'fixture.pdf', 'application/pdf', 10, 'Available', 'employee-document', ${id}, ${owner.user_id}, ${owner.user_id})
      `;
      await sql`
        INSERT INTO employee_documents (id, organisation_id, employee_id, type, file_id, status, created_by, updated_by)
        VALUES (${id}, ${owner.organisation_id}, ${owner.employee_id}, 'education_certificate', ${files[i]!}, 'Pending Verification', ${owner.user_id}, ${owner.user_id})
      `;
    }
    await openAs(page, "user-omar", "Employee", ids[0]!, "Documents", /Education Certificate/i);
    await expect(page.getByRole("button", { name: "Verify", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Decline", exact: true })).toHaveCount(0);
    await openAs(page, "user-rana", "HR", ids[0]!, "Documents", /Education Certificate/i);
    await expect(page.getByRole("button", { name: "View document" })).toBeVisible();
    await page.getByRole("button", { name: "Verify", exact: true }).click();
    await page.getByRole("button", { name: "Confirm verification" }).click();
    await expect(page.getByText("Verified", { exact: true })).toBeVisible({ timeout: 45_000 });
    await openAs(page, "user-rana", "HR", ids[1]!, "Documents", /Education Certificate/i);
    await page.getByRole("button", { name: "Decline", exact: true }).click();
    await expect(page.getByRole("button", { name: "Confirm decline" })).toBeDisabled();
    await page.getByLabel("Comment (required)").fill("Please upload the complete certificate.");
    await page.getByRole("button", { name: "Confirm decline" }).click();
    await expect(page.getByText("Rejected", { exact: true })).toBeVisible({ timeout: 45_000 });
    const audit =
      await sql`SELECT action, actor_user_id FROM audit_events WHERE entity_id IN (${ids[0]!}, ${ids[1]!}) AND action IN ('verify', 'reject') ORDER BY action`;
    expect(audit).toEqual([
      { action: "reject", actor_user_id: hr.user_id },
      { action: "verify", actor_user_id: hr.user_id },
    ]);
    await openAs(page, "user-rana", "HR", ids[2]!, "Documents", /Education Certificate/i);
    await expect(page.getByRole("button", { name: "Verify", exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "File this upload" }).click();
    await expect(page.getByText("On file", { exact: true })).toBeVisible({ timeout: 45_000 });
    const [filed] =
      await sql`SELECT action, actor_user_id FROM audit_events WHERE entity_id=${ids[2]!} AND action='file-self-upload'`;
    expect(filed).toEqual({ action: "file-self-upload", actor_user_id: hr.user_id });
  } finally {
    await sql`DELETE FROM employee_documents WHERE id IN (${ids[0]!}, ${ids[1]!}, ${ids[2]!})`;
    await sql`DELETE FROM file_metadata WHERE id IN (${files[0]!}, ${files[1]!}, ${files[2]!})`;
    await sql.end();
  }
});
