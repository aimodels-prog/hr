import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import postgres from "postgres";

const databaseUrl = process.env["VIA_HR_TEST_DATABASE_URL"];

test("a pool CV can be saved to a folder and later added to an open vacancy", async ({ page }) => {
  test.skip(!databaseUrl, "Requires the seeded browser test database");
  expect(new URL(databaseUrl!).pathname).toMatch(/test|scratch/);
  const sql = postgres(databaseUrl!, { max: 1 });
  const candidateId = randomUUID();
  const fileId = randomUUID();
  const suffix = candidateId.slice(0, 8);
  const name = `Manual CV ${suffix}`;
  const folderName = `Keep in View ${suffix}`;
  let org: string | undefined;
  try {
    const [fixture] = await sql`SELECT u.id AS hr, u.organisation_id, v.id AS vacancy, v.title
      FROM users u JOIN vacancies v ON v.organisation_id=u.organisation_id
      WHERE u.workspace_email='rana.nair@via-int.com' AND v.status='Open' AND v.archived_at IS NULL ORDER BY v.id LIMIT 1`;
    expect(fixture, "Seed HR and vacancies first").toBeTruthy();
    org = String(fixture!.organisation_id);
    await sql`INSERT INTO recruitment_documents (id,organisation_id,name,mime_type,size,owner_entity_type,owner_entity_id,created_by,updated_by)
      VALUES (${fileId},${org},'Manual CV.pdf','application/pdf',100,'candidate',${candidateId},${fixture!.hr},${fixture!.hr})`;
    await sql`INSERT INTO candidates (id,organisation_id,first_name,last_name,email,phone,location,stage,source,cv_file_id,consent_status,consent_updated_at,created_by,updated_by)
      VALUES (${candidateId},${org},'Manual CV',${suffix},${`manual-${suffix}@example.test`},${`+968${parseInt(suffix, 16)}`},'Muscat','Sourced','HR Upload',${fileId},'Confirmed',now(),${fixture!.hr},${fixture!.hr})`;

    await page.addInitScript(() =>
      localStorage.setItem(
        "via_hr:dev_preview_state",
        JSON.stringify({ userId: "user-rana", activeRole: "HR" }),
      ),
    );
    await page.goto("/staff/candidates");
    await page.getByPlaceholder("Search by name, email, title...").fill(name, { timeout: 45_000 });
    const row = page
      .getByRole("row")
      .filter({ has: page.getByRole("link", { name, exact: true }) });
    await expect(row.getByRole("button", { name: "Add to vacancy", exact: true })).toBeVisible();
    await row.getByRole("button", { name: "Save to folder", exact: true }).click();
    const folderDialog = page.getByRole("dialog", { name: "Save to folder" });
    await folderDialog.getByRole("button", { name: "New folder", exact: true }).click();
    await folderDialog.getByLabel("Folder name").fill(folderName);
    await folderDialog.getByRole("button", { name: "Create folder", exact: true }).click();
    await folderDialog.getByRole("button", { name: "Save here", exact: true }).click();
    await page.getByRole("button", { name: "Open folder", exact: true }).click();
    await expect(page.getByRole("heading", { name: folderName, exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: new RegExp(name) })).toContainText(
      "Candidate Pool",
    );
    expect(
      (
        await sql`SELECT count(*)::int AS count FROM candidate_applications WHERE candidate_id=${candidateId}`
      )[0]?.count,
    ).toBe(0);
    await page.getByRole("button", { name: "Add to vacancy", exact: true }).click();
    const vacancyDialog = page.getByRole("dialog", { name: "Add to vacancy" });
    await vacancyDialog.getByRole("combobox", { name: "Open vacancy" }).click();
    await page.getByRole("option", { name: new RegExp(String(fixture!.title)) }).click();
    await vacancyDialog.getByRole("button", { name: "Add candidate", exact: true }).click();
    await expect(vacancyDialog).toBeHidden();
    const [application] =
      await sql`SELECT vacancy_id, cv_file_id, source, status FROM candidate_applications WHERE candidate_id=${candidateId}`;
    expect(application).toMatchObject({
      vacancy_id: fixture!.vacancy,
      cv_file_id: fileId,
      source: "Candidate Pool",
      status: "New",
    });
    await expect(page.getByRole("link", { name: new RegExp(name) })).toBeVisible();
  } finally {
    if (org) {
      await sql`DELETE FROM candidate_applications WHERE organisation_id=${org} AND candidate_id=${candidateId}`;
      await sql`DELETE FROM candidates WHERE organisation_id=${org} AND id=${candidateId}`;
      await sql`DELETE FROM recruitment_documents WHERE organisation_id=${org} AND id=${fileId}`;
      await sql`DELETE FROM candidate_shortlist_folders WHERE organisation_id=${org} AND name=${folderName}`;
    }
    await sql.end();
  }
});
