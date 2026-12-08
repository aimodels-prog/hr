import { expect, test } from "@playwright/test";

test("HR leave calendar labels its days and keeps month navigation usable on a phone", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    localStorage.setItem(
      "via_hr:dev_preview_state",
      JSON.stringify({ userId: "user-rana", activeRole: "HR" }),
    );
  });
  await page.goto("/staff/leave-admin#section=calendar");

  await expect(page.getByRole("heading", { name: "Team leave calendar" })).toBeVisible({
    timeout: 45_000,
  });
  const legend = page.getByRole("list", { name: "Calendar legend" });
  for (const label of ["Weekend", "Annual leave", "Remote work", "Public holiday"]) {
    await expect(legend.getByText(label, { exact: true })).toBeVisible();
  }
  const calendar = page.getByRole("region", { name: /leave calendar/ });
  const month = await calendar.getAttribute("aria-label");
  await expect(calendar.getByRole("columnheader", { name: /Fri.*Weekend/ }).first()).toBeAttached();
  await expect(calendar.getByRole("columnheader", { name: /Sat.*Weekend/ }).first()).toBeAttached();
  await page.getByRole("button", { name: "Previous month" }).click();
  await expect(calendar).not.toHaveAttribute("aria-label", month!);
  await page.getByRole("button", { name: "Next month" }).click();
  await expect(calendar).toHaveAttribute("aria-label", month!);
  expect(await calendar.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(
    true,
  );
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391);
});
