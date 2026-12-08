import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import postgres from "postgres";

const databaseUrl = process.env["VIA_HR_TEST_DATABASE_URL"];

test("HR can create a custom folder and open it from recruitment shortcuts", async ({ page }) => {
  test.skip(!databaseUrl, "Requires the seeded browser test database");
  expect(new URL(databaseUrl!).pathname).toMatch(/test|scratch/);
  const sql = postgres(databaseUrl!, { max: 1 });
  const candidateId = randomUUID();
  const suffix = candidateId.slice(0, 8);
  const candidateName = `Folder Test ${suffix}`;
  const folderName = `Keep in View ${suffix}`;
  const fileId = randomUUID();
  let organisationId: string | undefined;
  try {
    const [fixture] = await sql`
      SELECT u.id AS hr, u.organisation_id, v.id AS vacancy, v.title
      FROM users u JOIN vacancies v ON v.organisation_id=u.organisation_id
      WHERE u.workspace_email='rana.nair@via-int.com' AND v.status='Open' AND v.archived_at IS NULL
      ORDER BY v.id LIMIT 1`;
    expect(fixture, "The browser database needs Rana and an open vacancy").toBeTruthy();
    organisationId = String(fixture!.organisation_id);
    await sql`INSERT INTO candidates (id,organisation_id,first_name,last_name,email,phone,location,stage,created_by,updated_by)
      VALUES (${candidateId},${organisationId},'Folder Test',${suffix},${`folder-${suffix}@example.test`},${`+971${parseInt(suffix, 16)}`},'Muscat','Applied',${fixture!.hr},${fixture!.hr})`;
    await sql`INSERT INTO recruitment_documents (id,organisation_id,name,mime_type,size,owner_entity_type,owner_entity_id,created_by,updated_by)
      VALUES (${fileId},${organisationId},'Test.pdf','application/pdf',100,'candidate',${candidateId},${fixture!.hr},${fixture!.hr})`;
    await sql`INSERT INTO candidate_applications (organisation_id,reference_id,candidate_id,vacancy_id,status,cv_file_id,notice_period,source,consent_given,consented_at,created_by,updated_by)
      VALUES (${organisationId},${`TEST-FOLDER-${suffix}`},${candidateId},${fixture!.vacancy},'New',${fileId},'30 days','HR Upload',true,now(),${fixture!.hr},${fixture!.hr})`;

    await page.addInitScript(() =>
      localStorage.setItem(
        "via_hr:dev_preview_state",
        JSON.stringify({ userId: "user-rana", activeRole: "HR" }),
      ),
    );
    await page.goto("/staff/vacancies");
    const navigation = page.getByRole("navigation", { name: "Main navigation", exact: true });
    const folderShortcut = page
      .getByRole("main")
      .getByRole("link", { name: "Shortlist Folders", exact: true });
    await expect(
      navigation.getByRole("link", { name: "Shortlist Folders", exact: true }),
    ).toBeVisible({ timeout: 45_000 });
    await folderShortcut.click();
    await page.getByRole("button", { name: "New folder", exact: true }).click();
    const createFolder = page.getByRole("dialog", { name: "New shortlist folder" });
    await createFolder.getByLabel("Folder name").fill(folderName);
    await createFolder.getByRole("button", { name: "Create folder", exact: true }).click();
    await expect(page.getByRole("heading", { name: folderName, exact: true })).toBeVisible();
    await expect(page.getByText("This folder is empty", { exact: true })).toBeVisible();
    await page.getByRole("link", { name: "Go to vacancies", exact: true }).click();
    await page
      .getByRole("cell", { name: String(fixture!.title), exact: true })
      .click({ timeout: 45_000 });
    await page.getByRole("link", { name: /^Applications \(/ }).click({ timeout: 20_000 });
    await expect(page.getByRole("region", { name: "applications section" })).toBeVisible({
      timeout: 45_000,
    });
    await expect(folderShortcut).toBeVisible();
    await page
      .getByRole("searchbox", { name: "Search candidates for this role" })
      .fill(candidateName);
    const row = page.getByRole("link", { name: candidateName, exact: true }).locator("../..");
    await expect(row.getByText("Viewed", { exact: true })).toHaveCount(0);
    await row.getByRole("button", { name: "Preview application", exact: true }).click();
    await expect(page.getByRole("dialog", { name: candidateName })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(row.getByText("Viewed", { exact: true })).toBeVisible();
    await expect(row).toHaveClass(/bg-primary\/5/);

    await row.getByRole("button", { name: "Shortlist", exact: true }).click();
    const picker = page.getByRole("dialog", { name: "Shortlist to a folder" });
    await picker.getByRole("radio", { name: folderName, exact: true }).check();
    await picker.getByRole("button", { name: "Shortlist here", exact: true }).click();
    await expect(page.getByRole("button", { name: "Open folder", exact: true })).toBeVisible();
    await row.getByRole("link", { name: folderName, exact: true }).click();
    const entries = page.getByRole("region", { name: "Folder applications" });
    await expect(entries.getByRole("link", { name: new RegExp(candidateName) })).toContainText(
      String(fixture!.title),
    );
    await expect(entries.getByText("Viewed", { exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByRole("heading", { name: folderName, exact: true })).toBeVisible();
    await expect(entries.getByRole("link", { name: new RegExp(candidateName) })).toBeVisible();
    await entries.getByRole("link", { name: new RegExp(candidateName) }).click();
    await page.getByRole("link", { name: "Back to folder", exact: true }).click();
    await expect(page.getByRole("heading", { name: folderName, exact: true })).toBeVisible();
    await page.getByRole("link", { name: "All folders", exact: true }).click();
    await expect(
      page
        .getByRole("list", { name: "Shortlist folders" })
        .getByRole("link", { name: new RegExp(folderName) }),
    ).toBeVisible();
    await navigation.getByRole("link", { name: "Candidate Pool", exact: true }).click();
    await folderShortcut.click();
    await expect(
      page.getByRole("heading", { name: "Shortlist Folders", exact: true }),
    ).toBeVisible();
  } finally {
    if (organisationId) {
      await sql`DELETE FROM candidate_applications WHERE organisation_id=${organisationId} AND candidate_id=${candidateId}`;
      await sql`DELETE FROM recruitment_documents WHERE organisation_id=${organisationId} AND id=${fileId}`;
      await sql`DELETE FROM candidates WHERE organisation_id=${organisationId} AND id=${candidateId}`;
      await sql`DELETE FROM candidate_shortlist_folders WHERE organisation_id=${organisationId} AND name=${folderName}`;
    }
    await sql.end();
  }
});
