import { expect, test, type Route } from "@playwright/test";

function serverFunctionName(route: Route): string {
  const id = new URL(route.request().url()).pathname.split("/").at(-1)!;
  return String(JSON.parse(Buffer.from(id, "base64url").toString("utf8")).export);
}

test("the HR roster uses date-scoped leave and keeps the displayed roster through a failed refresh", async ({
  page,
}) => {
  await page.clock.install();
  await page.addInitScript(() => {
    localStorage.setItem(
      "via_hr:dev_preview_state",
      JSON.stringify({ userId: "user-rana", activeRole: "HR" }),
    );
  });
  const calls: string[] = [];
  let failAttendance = false;
  await page.route("**/_serverFn/**", async (route) => {
    const name = serverFunctionName(route);
    calls.push(name);
    if (failAttendance && name.includes("listAttendanceFn")) {
      await route.fulfill({ status: 503, contentType: "text/plain", body: "Refresh unavailable" });
    } else await route.continue();
  });

  await page.goto("/staff/attendance?date=2026-12-06");
  await expect(page.getByRole("heading", { name: "Manage attendance" })).toBeVisible({
    timeout: 45_000,
  });
  const table = page
    .getByRole("table")
    .filter({ has: page.getByRole("columnheader", { name: "Clock Out" }) });
  const employee = table.getByRole("row").filter({ hasText: /Rana/ });
  await expect(employee).toBeVisible({ timeout: 30_000 });
  expect(calls.filter((name) => name.includes("listAttendanceFn"))).toHaveLength(1);
  expect(calls.some((name) => name.includes("getApprovedAttendanceLeaveOnDateFn"))).toBe(true);
  expect(calls.some((name) => name.includes("getLeaveSnapshotFn"))).toBe(false);

  failAttendance = true;
  await page.clock.fastForward(60_001);
  const warning = page.getByText("Some data couldn’t refresh. Showing the last loaded attendance.");
  await expect(warning).toHaveCount(1);
  await expect(employee).toBeVisible();
  await expect(page.getByText(/please reload the page/i)).toHaveCount(0);

  failAttendance = false;
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(warning).toHaveCount(0);
  await expect(employee).toBeVisible();
});
