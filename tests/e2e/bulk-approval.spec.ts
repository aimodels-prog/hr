import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import postgres from "postgres";

test("HR opens approvals from the top bar and confirms an audited selection across pages", async ({
  page,
}) => {
  const url = process.env.VIA_HR_TEST_DATABASE_URL;
  test.skip(!url, "Requires an isolated HR test database");
  expect(new URL(url!).pathname).toMatch(/test|scratch/i);
  const sql = postgres(url!, { max: 1 });
  const ids = Array.from({ length: 21 }, () => randomUUID());
  try {
    const [person] = await sql`
      SELECT e.id, e.organisation_id, u.id as user_id, coalesce(e.preferred_name,e.legal_name) AS name
      FROM employees e JOIN users u ON u.employee_id=e.id AND u.organisation_id=e.organisation_id
      WHERE e.archived_at IS NULL AND u.archived_at IS NULL AND u.status='Active'
        AND lower(e.work_email) LIKE 'omar.%@via-int.com' LIMIT 1`;
    expect(person).toBeTruthy();
    await sql`INSERT INTO time_away (id,organisation_id,employee_id,date,start_time,end_time,category,note,status,created_by,updated_by)
      SELECT r.id,${person!.organisation_id},${person!.id},'2026-01-01'::date + (r.day-1)::int,'10:00','11:00','Personal matter','Bulk approval browser fixture','Pending HR',${person!.user_id},${person!.user_id}
      FROM unnest(${ids}::uuid[]) WITH ORDINALITY AS r(id,day)`;

    await page.addInitScript(() =>
      localStorage.setItem(
        "via_hr:dev_preview_state",
        JSON.stringify({ userId: "user-rana", activeRole: "HR" }),
      ),
    );
    await page.goto("/staff/my-tasks");
    const link = page.getByRole("link", { name: /^My approvals(?:: \d+ waiting)?$/ });
    await expect(link).toBeVisible({ timeout: 45_000 });
    await link.click();
    await expect(page.getByRole("heading", { name: "HR Approvals", exact: true })).toBeVisible();
    await page.getByRole("searchbox", { name: "Search" }).fill(String(person!.name));
    await page.getByRole("button", { name: "Show bulk-eligible only" }).click();
    await expect(page.getByRole("checkbox")).toHaveCount(20);
    await page.getByRole("button", { name: "Select all eligible (21)", exact: true }).click();
    await page.getByRole("button", { name: "Bulk approve (21)", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Review 21 selected requests" });
    await expect(dialog.getByRole("listitem")).toHaveCount(21);
    const approve = dialog.getByRole("button", { name: "Approve 21 requests", exact: true });
    await expect(approve).toBeDisabled();
    await dialog
      .getByLabel("Decision comment (required)")
      .fill("Verified requests for the HR test backlog.");
    await approve.click();
    await expect(page.getByText("21 approvals recorded.", { exact: true })).toBeVisible({
      timeout: 30_000,
    });
    const approved =
      await sql`SELECT DISTINCT status,treatment,reviewed_by FROM time_away WHERE id=ANY(${ids}::uuid[])`;
    expect(approved).toHaveLength(1);
    expect(approved[0]).toMatchObject({ status: "Approved", treatment: "Paid time" });
    const audit =
      await sql`SELECT count(*)::int AS count FROM audit_events WHERE entity_id=ANY(${ids}::uuid[]) AND action='time-away-approved' AND actor_user_id=${approved[0]!.reviewed_by}`;
    expect(audit[0]?.count).toBe(21);
  } finally {
    await sql`DELETE FROM time_away WHERE id=ANY(${ids}::uuid[])`;
    await sql.end();
  }
});
