import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { SignJWT } from "jose";
import postgres from "postgres";
import { textPdf } from "./pdf-fixture";
import { configureAttendanceFixture } from "./attendance-fixture";
import { selectApplicationLocation } from "./fixtures/application-location";
import {
  formatRecognitionDuration,
  leaderboardDisplayName,
  leaderboardWindow,
  recognitionWindows,
  RECOGNITION_MS_PER_MINUTE,
  shiftRecognitionDate,
} from "../../src/lib/data/weekly-recognition";
import { siteVisitLocalNow } from "../../src/lib/data/site-visit";

test.beforeAll(configureAttendanceFixture);

type ProductionRole = "Employee" | "Line Manager" | "HR" | "Accounts" | "Super Admin";

const portalSecret = process.env["PORTAL_SSO_SECRET"] ?? "";

test("production release smoke saves working hours and HR reminder settings", async ({ page }) => {
  test.skip(
    !portalSecret || process.env["PORTAL_SSO_ENABLED"] !== "true",
    "Requires isolated portal SSO",
  );
  const url = process.env["DATABASE_URL"]!;
  expect(new URL(url).pathname).toMatch(/test|scratch/);
  const sql = postgres(url, { max: 1 });
  const [user] =
    await sql`SELECT organisation_id FROM users WHERE workspace_email='rana.nair@via-int.com' LIMIT 1`;
  const org = user!.organisation_id;
  const [company] = await sql`SELECT * FROM app_settings WHERE organisation_id=${org}`;
  const [policy] = await sql`SELECT * FROM attendance_policies WHERE organisation_id=${org}`;
  const [timesheet] = await sql`SELECT * FROM timesheet_settings WHERE organisation_id=${org}`;
  try {
    await signInAs(page, "rana.nair@via-int.com", "Rana Nair", "/staff/settings?section=reminders");
    await page.getByLabel("Remind after waiting (hours)").fill("72");
    await page.getByLabel("Days before expiry", { exact: true }).fill("30, 3, 0");
    await page.getByRole("button", { name: "Save reminder settings", exact: true }).click();
    await expect(page.getByText("Reminder settings saved.", { exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByLabel("Remind after waiting (hours)")).toHaveValue("72", {
      timeout: 30000,
    });
    await expect(page.getByLabel("Days before expiry", { exact: true })).toHaveValue("30, 3, 0");
    await page.setViewportSize({ width: 390, height: 844 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
    await page.screenshot({
      path: test.info().outputPath("reminder-settings-mobile.png"),
      fullPage: true,
    });
    await page.goto("/staff/attendance#section=setup");
    await expect(
      page.getByRole("button", { name: "Save Attendance Policy", exact: true }),
    ).toBeEnabled({ timeout: 30000 });
    await page.getByLabel("Standard hours", { exact: true }).fill("7.5");
    await page.getByLabel("Default break minutes", { exact: true }).fill("30");
    await page.getByLabel("Break starts at", { exact: true }).fill("12:00");
    await page.getByText("Advanced location and network settings", { exact: true }).click();
    await page.getByLabel("Approved office networks", { exact: true }).fill("127.0.0.1/32");
    await page
      .getByLabel("Reason for change", { exact: true })
      .fill("Verify configurable working day");
    await page.getByRole("button", { name: "Save Attendance Policy", exact: true }).click();
    await expect(page.getByText("Attendance policy updated.", { exact: true })).toBeVisible();
    await page.reload();
    await expect(
      page.getByRole("button", { name: "Save Attendance Policy", exact: true }),
    ).toBeEnabled({ timeout: 30000 });
    await expect(page.getByLabel("Standard hours", { exact: true })).toHaveValue("7.5");
    await expect(page.getByLabel("Break starts at", { exact: true })).toHaveValue("12:00");
    const rows =
      await sql`SELECT standard_daily_hours FROM app_settings WHERE organisation_id=${org} UNION ALL SELECT standard_daily_hours FROM timesheet_settings WHERE organisation_id=${org}`;
    expect(rows.map((row) => Number(row.standard_daily_hours))).toEqual([7.5, 7.5]);
  } finally {
    if (company)
      await sql`UPDATE app_settings SET standard_daily_hours=${company.standard_daily_hours},additional_settings=${sql.json(company.additional_settings)} WHERE organisation_id=${org}`;
    if (policy)
      await sql`UPDATE attendance_policies SET standard_daily_hours=${policy.standard_daily_hours},break_start=${policy.break_start},default_break_minutes=${policy.default_break_minutes},approved_network_cidrs=${policy.approved_network_cidrs} WHERE organisation_id=${org}`;
    if (timesheet)
      await sql`UPDATE timesheet_settings SET standard_daily_hours=${timesheet.standard_daily_hours} WHERE organisation_id=${org}`;
    await sql.end();
  }
});

test("production release smoke recovers charts after a transient request failure", async ({
  page,
}) => {
  test.skip(
    !portalSecret || process.env["PORTAL_SSO_ENABLED"] !== "true",
    "Requires isolated portal SSO configuration",
  );
  let attempts = 0;
  let unavailable = true;
  await page.route("**/_serverFn/**", async (route) => {
    const url = decodeURIComponent(route.request().url());
    if (route.request().method() === "GET" && url.includes('"scope"') && url.includes('"days"')) {
      attempts += 1;
      if (unavailable) {
        await route.fulfill({
          status: 503,
          contentType: "text/plain",
          body: "Temporarily unavailable",
        });
        return;
      }
    }
    await route.continue();
  });
  await signInAs(page, "rana.nair@via-int.com", "Rana Nair", "/staff");
  await expect(page.getByText("Charts are temporarily unavailable.", { exact: false })).toBeVisible(
    { timeout: 30_000 },
  );
  expect(attempts).toBeGreaterThanOrEqual(3);
  unavailable = false;
  await page.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Recruitment pipeline" })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByText("Charts are temporarily unavailable.", { exact: false })).toHaveCount(
    0,
  );
});

test("production release smoke loads HR and employee charts through portal SSO", async ({
  page,
}) => {
  test.skip(
    !portalSecret || process.env["PORTAL_SSO_ENABLED"] !== "true",
    "Requires isolated portal SSO configuration",
  );
  await signInAs(page, "rana.nair@via-int.com", "Rana Nair", "/staff");
  await expect(page.getByRole("heading", { name: "Attendance trend" }).first()).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByRole("heading", { name: "Recruitment pipeline" })).toBeVisible();
  await expect(
    page.getByTestId("primary-dashboard-charts").locator(":scope > section"),
  ).toHaveCount(6);
  for (const name of [
    "Attendance trend",
    "Approvals waiting",
    "Leave usage and carryover",
    "Upcoming document expiries",
  ])
    await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Workforce distribution", exact: true }),
  ).toBeVisible();
  await page.getByLabel("Workforce grouping").selectOption("office");
  await expect(
    page
      .getByRole("region", { name: "Workforce distribution", exact: true })
      .locator(".recharts-pie"),
  ).toHaveCount(1);
  await expect(page.getByRole("img", { name: "Current employees by office" })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("hr-clean-desktop.png"), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page
    .getByTestId("primary-dashboard-charts")
    .screenshot({ path: test.info().outputPath("hr-priority-charts-mobile.png") });
  await page.getByLabel("Find an employee", { exact: true }).fill("rana.nair@via-int.com");
  await page.getByRole("list", { name: "Matching employees" }).getByRole("button").click();
  await expect(page.getByRole("status").filter({ hasText: /^Rana/ })).toBeVisible();
  await expect(page.getByRole("region", { name: "Employee insights", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Recruitment pipeline" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Employees by office" })).toHaveCount(0);
  await page.getByLabel("Chart period", { exact: true }).selectOption("7");
  await expect(page).toHaveURL(/days=7/);
  await page
    .getByRole("region", { name: "Attendance vs expected", exact: true })
    .getByRole("link", { name: "View details" })
    .click();
  await expect(page).toHaveURL(/days=7.*#attendance/);
  await expect(page.getByText(/Dashboard period:/)).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("status").filter({ hasText: /^Rana/ })).toBeVisible();
  await page.getByRole("button", { name: "Clear employee filter" }).click();
  await expect(page.getByRole("heading", { name: "Recruitment pipeline" })).toBeVisible();
  await page.goto("/staff/me/attendance");
  await expect(page.getByRole("heading", { name: "My attendance vs expected" })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByRole("heading", { name: "My attendance summary" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "My annual leave balance" })).toBeVisible();
  await expect(
    page
      .getByRole("region", { name: "My annual leave balance", exact: true })
      .locator(".recharts-pie"),
  ).toHaveCount(1);
  await expect(
    page.getByTestId("primary-dashboard-charts").locator(":scope > section"),
  ).toHaveCount(2);
  await expect(page.getByRole("heading", { name: "Approvals waiting" })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page
    .getByTestId("primary-dashboard-charts")
    .screenshot({ path: test.info().outputPath("personal-priority-charts-mobile.png") });
});

test("production release smoke retains employee filters across HR modules", async ({ page }) => {
  test.skip(
    !portalSecret || process.env["PORTAL_SSO_ENABLED"] !== "true",
    "Requires isolated portal SSO configuration",
  );
  await signInAs(page, "rana.nair@via-int.com", "Rana Nair", "/staff");
  await page.setViewportSize({ width: 390, height: 844 });
  for (const path of [
    "/staff/attendance",
    "/staff/leave-admin",
    "/staff/timesheet-monitoring",
    "/staff/files",
    "/staff/travel-hr-approvals",
    "/staff/training",
    "/staff/performance/team",
  ]) {
    await page.goto(path);
    const filter = page.getByRole("region", { name: "Filter by employee", exact: true });
    await expect(filter).toBeVisible({ timeout: 30_000 });
    await filter.getByRole("searchbox").fill("rana.nair@via-int.com");
    await filter.getByRole("button", { name: /Rana/ }).click();
    await expect(filter.getByText("Rana", { exact: true })).toBeVisible();
    await expect(page).toHaveURL(/employeeId=/);
    await page.reload();
    await expect(filter.getByText("Rana", { exact: true })).toBeVisible({ timeout: 30_000 });
    await filter.getByRole("button", { name: "Clear employee filter" }).click();
    await expect(filter.getByRole("button", { name: "Clear employee filter" })).toHaveCount(0);
    await expect(page).not.toHaveURL(/employeeId=/);
  }
});

test("production release smoke preserves employee charts when a refresh fails", async ({
  page,
}) => {
  test.skip(
    !portalSecret || process.env["PORTAL_SSO_ENABLED"] !== "true",
    "Requires isolated portal SSO configuration",
  );
  await signInAs(page, "rana.nair@via-int.com", "Rana Nair", "/staff/me/attendance");
  const chart = page.getByRole("heading", { name: "My attendance vs expected" });
  await expect(chart).toBeVisible({ timeout: 30_000 });
  let unavailable = true;
  await page.route("**/_serverFn/**", async (route) => {
    const url = decodeURIComponent(route.request().url());
    if (
      unavailable &&
      route.request().method() === "GET" &&
      url.includes('"scope"') &&
      url.includes('"days"')
    ) {
      await route.fulfill({
        status: 503,
        contentType: "text/plain",
        body: "Temporarily unavailable",
      });
      return;
    }
    await route.continue();
  });
  await page.getByRole("button", { name: "Refresh My working hours", exact: true }).click();
  await expect(page.getByText(/The latest refresh did not complete/)).toBeVisible({
    timeout: 30_000,
  });
  await expect(chart).toBeVisible();
  await expect(page.getByText(/Charts are temporarily unavailable/)).toHaveCount(0);
  unavailable = false;
  await page.getByRole("button", { name: "Retry refresh", exact: true }).click();
  await expect(page.getByText(/The latest refresh did not complete/)).toHaveCount(0);
  await expect(chart).toBeVisible();
});

test("production release smoke signs out without a blocked cross-origin form redirect", async ({
  page,
}) => {
  test.skip(
    !portalSecret || process.env["PORTAL_SSO_ENABLED"] !== "true",
    "Requires isolated portal SSO configuration",
  );
  const securityErrors: string[] = [];
  page.on("console", (message) => {
    if (/form-action|Content Security Policy/i.test(message.text()))
      securityErrors.push(message.text());
  });
  await signInAs(page, "rana.nair@via-int.com", "Rana Nair", "/staff");
  // Keep this regression test independent of the external portal service.
  await page.route("https://portal.via-int.com/", (route) =>
    route.fulfill({ contentType: "text/html", body: "<h1>VIA Portal</h1>" }),
  );
  await page.getByRole("button", { name: /Rana Nair,/ }).click();
  await page.getByRole("button", { name: "Sign out of VIA HR" }).click();
  await expect(page).toHaveURL("https://portal.via-int.com/");
  await expect(page.getByRole("heading", { name: "VIA Portal" })).toBeVisible();
  expect(
    (await page.context().cookies()).some((cookie) => cookie.name === "__Host-via_hr_session"),
  ).toBe(false);
  expect((await page.request.get("/auth/session")).status()).toBe(401);
  expect(securityErrors).toEqual([]);
});

async function signInAs(page: Page, email: string, name: string, path: string) {
  const token = await new SignJWT({ appSlug: "via-hr", email, name, role: "user" })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer("via-portal")
    .setAudience("via-hr")
    .setExpirationTime("120s")
    .sign(new TextEncoder().encode(portalSecret));
  await page.goto(`/auth/portal/callback?portal_token=${encodeURIComponent(token)}`);
  await expect(page).toHaveURL(/\/staff$/);
  await page.goto(path);
  await expect(page.getByText("VIA HR System is loading.", { exact: true })).toHaveCount(0, {
    timeout: 30_000,
  });
}

test("production release smoke keeps employee dashboard concise on desktop and phone", async ({
  page,
}) => {
  test.skip(
    !portalSecret || process.env["PORTAL_SSO_ENABLED"] !== "true",
    "Requires isolated portal SSO configuration",
  );
  await signInAs(page, "omar.rahman@via-int.com", "Omar Rahman", "/staff");
  const workspaceColors = await page.locator(".via-hr-app").evaluate((element) => {
    const styles = getComputedStyle(element);
    return {
      background: styles.getPropertyValue("--background").trim(),
      card: styles.getPropertyValue("--card").trim(),
    };
  });
  expect(workspaceColors).toEqual({ background: "#eaf2fa", card: "#f7fbff" });
  await expect(page.getByRole("heading", { name: "My attendance vs expected" })).toBeVisible({
    timeout: 30_000,
  });
  await expect(
    page.getByTestId("primary-dashboard-charts").locator(":scope > section"),
  ).toHaveCount(2);
  const weeklyGoal = page.getByTestId("weekly-goal-card");
  await expect(weeklyGoal).toBeVisible();
  await expect(weeklyGoal.getByText("of your 45h goal", { exact: true })).toBeVisible();
  await expect(weeklyGoal.getByRole("progressbar")).toHaveAttribute("aria-valuemax", "45");
  const sectionAfterWelcome = await page
    .locator(".via-dashboard-hero")
    .evaluate((element) => element.nextElementSibling?.getAttribute("data-testid"));
  expect(sectionAfterWelcome).toBe("weekly-goal-card");
  await expect(page.getByText("Viewing: All employees", { exact: false })).toHaveCount(0);
  await page.getByRole("button", { name: "Reporting period and timezone", exact: true }).click();
  await expect(
    page.getByRole("dialog").getByText(/\d{4}-\d{2}-\d{2} to \d{4}-\d{2}-\d{2}/),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await page.screenshot({ path: test.info().outputPath("employee-desktop.png"), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page.screenshot({ path: test.info().outputPath("employee-mobile.png"), fullPage: true });
});

test("attendance leaderboard counts office and visits, hides away staff, and respects visibility controls", async ({
  page,
}) => {
  const databaseUrl = process.env["VIA_HR_TEST_DATABASE_URL"];
  test.skip(
    !portalSecret || process.env["PORTAL_SSO_ENABLED"] !== "true" || !databaseUrl,
    "Requires isolated database and Portal SSO fixtures",
  );
  expect(new URL(databaseUrl!).pathname).toMatch(/test|scratch/);
  const sql = postgres(databaseUrl!, { max: 1 });
  const createdRows: string[] = [];
  const visitIds: string[] = [];
  const officeExceptionId = randomUUID();
  const leaveId = randomUUID();
  const travelId = randomUUID();
  let organisationId: string | undefined;
  let previousVisibility: unknown;
  let previousWeekStart: number | null = null;
  let timesheetSettingsId: string | undefined;
  try {
    const [settings] =
      await sql`SELECT s.organisation_id, s.timezone, t.weekly_period_start_day AS week_start,
        s.additional_settings->'attendanceLeaderboard' AS visibility
      FROM app_settings s LEFT JOIN timesheet_settings t USING (organisation_id)
      JOIN employees e ON e.organisation_id=s.organisation_id
      WHERE e.work_email='omar.rahman@via-int.com'`;
    organisationId = settings!.organisation_id;
    previousVisibility = settings!.visibility;
    previousWeekStart = settings!.week_start;
    await sql`UPDATE app_settings SET additional_settings=additional_settings-'attendanceLeaderboard' WHERE organisation_id=${organisationId!}`;
    const today = siteVisitLocalNow(settings!.timezone).date;
    // Keep the personal-award fixture independent of the fixed team workweek.
    const fixtureWeekStart = new Date(`${shiftRecognitionDate(today, 1)}T12:00:00Z`).getUTCDay();
    const { last } = recognitionWindows(today, fixtureWeekStart);
    const current = leaderboardWindow(today, "week");
    const currentDates = Array.from({ length: 5 }, (_, i) =>
      shiftRecognitionDate(current.start, i),
    ).filter((date) => date < today);
    const priorMonthEnd = shiftRecognitionDate(`${today.slice(0, 7)}-01`, -1);
    const priorMonth = priorMonthEnd.slice(0, 7);
    const historicalFixtureDate = `${priorMonth}-01`;
    const fixturePeople =
      await sql`SELECT e.id, e.legal_name, e.preferred_name, e.work_email, u.id AS user_id, l.timezone
      FROM employees e JOIN users u ON u.organisation_id=e.organisation_id AND u.employee_id=e.id
      JOIN locations l ON l.organisation_id=e.organisation_id AND l.id=e.location_id
      WHERE e.organisation_id=${settings!.organisation_id}
        AND e.work_email IN ('omar.rahman@via-int.com','layla.harthy@via-int.com','mariam.said@via-int.com','aisha.habsi@via-int.com','tariq.zadjali@via-int.com','yusuf.balushi@via-int.com')`;
    const omar = fixturePeople.find((item) => item.work_email === "omar.rahman@via-int.com")!;
    const layla = fixturePeople.find((item) => item.work_email === "layla.harthy@via-int.com")!;
    const remote = fixturePeople.find((item) => item.work_email === "mariam.said@via-int.com")!;
    const onLeave = fixturePeople.find((item) => item.work_email === "aisha.habsi@via-int.com")!;
    const travelling = fixturePeople.find(
      (item) => item.work_email === "tariq.zadjali@via-int.com",
    )!;
    const visitOnly = fixturePeople.find(
      (item) => item.work_email === "yusuf.balushi@via-int.com",
    )!;
    const [timesheetSettings] = await sql`INSERT INTO timesheet_settings
      (organisation_id,weekly_period_start_day,standard_daily_hours,submission_deadline_days,overtime_threshold_weekly,payroll_lock_behaviour,attendance_variance_tolerance_hours,created_by,updated_by)
      VALUES (${organisationId!},${fixtureWeekStart},8,5,40,'Manual by HR',0.5,${omar.user_id},${omar.user_id})
      ON CONFLICT (organisation_id) DO UPDATE SET weekly_period_start_day=excluded.weekly_period_start_day
      RETURNING id`;
    timesheetSettingsId = timesheetSettings!.id;
    for (const [person, clockOut] of [
      [omar, "17:20"],
      [layla, "16:20"],
      [remote, "19:00"],
      [onLeave, "19:00"],
      [travelling, "19:00"],
    ] as const) {
      const dates = new Set(currentDates);
      if (person === omar || person === layla) {
        for (let i = 0; i < 5; i++) dates.add(shiftRecognitionDate(last.start, i));
        dates.add(historicalFixtureDate);
      }
      for (const date of dates) {
        const id = randomUUID();
        await sql`INSERT INTO attendance_records
          (id,organisation_id,employee_id,date,clock_in_at,clock_out_at,source,status,work_mode,created_by,updated_by)
          VALUES (${id},${settings!.organisation_id},${person.id},${date},
            ${`${date}T08:00:00Z`},${`${date}T${clockOut}:00Z`},'Manual Entry','Corrected','Office',
            ${person.user_id},${person.user_id})`;
        createdRows.push(id);
      }
    }
    const [annual] =
      await sql`SELECT id FROM leave_policies WHERE organisation_id=${organisationId!} ORDER BY id LIMIT 1`;
    await sql`INSERT INTO leave_requests (id,organisation_id,employee_id,policy_id,start_date,end_date,working_days_requested,reason,status,policy_snapshot,created_by,updated_by)
      VALUES (${leaveId},${organisationId!},${onLeave.id},${annual!.id},${current.start},${today},1,'Private leave fixture','Approved','{}',${onLeave.user_id},${onLeave.user_id})`;
    await sql`INSERT INTO travel_requests (id,organisation_id,employee_id,purpose,destination,start_date,end_date,total_estimate,currency,status,created_by,updated_by)
      VALUES (${travelId},${organisationId!},${travelling.id},'Private travel fixture','Private destination',${current.start},${today},0,'OMR','Pending Super Admin Closure',${travelling.user_id},${travelling.user_id})`;
    await sql`INSERT INTO office_exceptions (id,organisation_id,title,kind,start_date,end_date,employee_ids,scope_label,daily_hours,count_as_worked,created_by,updated_by)
      VALUES (${officeExceptionId},${organisationId!},'Private remote fixture','Approved remote work',${current.start},${today},ARRAY[${remote.id}::uuid],'Synthetic test',9,true,${remote.user_id},${remote.user_id})`;
    for (const [person, date, start, end] of [
      [omar, current.start, "09:00", "10:00"],
      [omar, shiftRecognitionDate(current.start, 5), "10:00", "11:00"],
      ...Array.from(
        { length: 4 },
        (_, i) => [visitOnly, shiftRecognitionDate(current.start, i), "04:00", "16:00"] as const,
      ),
    ] as const) {
      const visitZone = person.timezone || settings!.timezone;
      const visitId = randomUUID();
      await sql`INSERT INTO site_visit_requests
        (id,organisation_id,employee_id,date,start_time,end_time,origin,destination,purpose,status,requested_at,created_by,updated_by)
        VALUES (${visitId},${organisationId!},${person.id},${date},
          ${siteVisitLocalNow(visitZone, new Date(`${date}T${start}:00Z`)).time},
          ${siteVisitLocalNow(visitZone, new Date(`${date}T${end}:00Z`)).time},
          'Home','Synthetic site','Quick visit fixture','Approved',now(),${person.user_id},${person.user_id})`;
      visitIds.push(visitId);
    }
    await signInAs(page, "rana.nair@via-int.com", "Rana Nair", "/staff");
    await expect(page.getByText("Attendance leaderboard is off")).toBeVisible();
    await page.getByRole("button", { name: "Leaderboard settings" }).click();
    let dialog = page.getByRole("dialog", { name: "Leaderboard settings" });
    await dialog.getByRole("checkbox", { name: "Show leaderboard and weekly awards" }).check();
    await dialog.getByRole("button", { name: "Save visibility" }).click();
    const board = page.getByTestId("attendance-leaderboard");
    await expect(board.getByRole("button", { name: "This week" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    const leader = board.getByRole("region", { name: "Weekly leader" });
    const fullDays = (minutes: number) =>
      formatRecognitionDuration(currentDates.length * minutes * RECOGNITION_MS_PER_MINUTE);
    if (currentDates.length > 0) {
      await expect(
        leader.getByRole("link", {
          name: `View attendance for ${omar.preferred_name || omar.legal_name}`,
        }),
      ).toHaveAttribute("href", /#attendance$/);
      // The office-overlapping Quick Visit counts once; a Friday visit is outside this week.
      await expect(leader).toContainText(fullDays(560));
      await expect(board.getByRole("list", { name: "Next positions" })).toContainText(
        fullDays(500),
      );
    }
    for (const person of [remote, onLeave, travelling, visitOnly])
      await expect(
        board.getByRole("link", {
          name: `View attendance for ${person.preferred_name || person.legal_name}`,
        }),
      ).toHaveCount(0);
    await signInAs(page, omar.work_email, omar.legal_name, "/staff");
    await expect(page.getByTestId("personal-weekly-award")).toContainText("45h milestone");
    await expect(page.getByTestId("personal-weekly-award")).toContainText("46h 40m last week");
    if (currentDates.length > 0) {
      await expect(leader).toContainText(fullDays(560));
      await expect(leader).toContainText(leaderboardDisplayName(omar.legal_name));
    }
    await expect(board.getByRole("link")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Leaderboard settings" })).toHaveCount(0);
    await board.getByRole("button", { name: "Month", exact: true }).click();
    await expect(board.getByRole("button", { name: "Month", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(board.getByLabel("Ranking month")).toHaveValue(today.slice(0, 7));
    await expect(board.getByRole("button", { name: "Next month" })).toBeDisabled();
    await board.getByRole("button", { name: "Previous month" }).click();
    await expect(board.getByLabel("Ranking month")).toHaveValue(priorMonth);
    await expect(board.getByText(/^You .*#\d+/)).toBeVisible();
    await board.getByRole("button", { name: "Back to this month" }).click();
    await expect(board.getByLabel("Ranking month")).toHaveValue(today.slice(0, 7));
    await expect(board.getByRole("status")).toHaveCount(0);
    await board.getByRole("button", { name: "Year" }).click();
    await expect(board.getByText(/year to date/)).toBeVisible();
    await signInAs(page, layla.work_email, layla.legal_name, "/staff");
    await expect(page.getByTestId("personal-weekly-award")).toContainText("Over 40h");
    // Five 08:00–16:20 shifts total exactly 2,500 minutes.
    await expect(page.getByTestId("personal-weekly-award")).toContainText("41h 40m last week");
    await signInAs(page, "yusuf.balushi@via-int.com", "Yusuf Al Balushi", "/staff");
    await page.getByRole("button", { name: "Leaderboard settings" }).click();
    dialog = page.getByRole("dialog", { name: "Leaderboard settings" });
    await dialog.getByRole("checkbox", { name: `Hide ${layla.legal_name}` }).check();
    await dialog.getByRole("button", { name: "Save visibility" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(
      board.getByRole("link", {
        name: `View attendance for ${layla.preferred_name || layla.legal_name}`,
      }),
    ).toHaveCount(0);
    await page.getByRole("button", { name: "Leaderboard settings" }).click();
    await dialog.getByRole("checkbox", { name: "Show leaderboard and weekly awards" }).uncheck();
    await dialog.getByRole("button", { name: "Save visibility" }).click();
    await expect(page.getByText("Attendance leaderboard is off")).toBeVisible();
    await signInAs(page, omar.work_email, omar.legal_name, "/staff");
    await expect(page.getByRole("heading", { name: /Welcome/ })).toBeVisible();
    await expect(board).toHaveCount(0);
  } finally {
    if (visitIds.length) await sql`DELETE FROM site_visit_requests WHERE id IN ${sql(visitIds)}`;
    if (createdRows.length)
      await sql`DELETE FROM attendance_records WHERE id IN ${sql(createdRows)}`;
    await sql`DELETE FROM office_exceptions WHERE id=${officeExceptionId}`;
    await sql`DELETE FROM leave_requests WHERE id=${leaveId}`;
    await sql`DELETE FROM travel_requests WHERE id=${travelId}`;
    if (timesheetSettingsId && previousWeekStart !== null)
      await sql`UPDATE timesheet_settings SET weekly_period_start_day=${previousWeekStart} WHERE id=${timesheetSettingsId}`;
    else if (timesheetSettingsId)
      await sql`DELETE FROM timesheet_settings WHERE id=${timesheetSettingsId}`;
    if (organisationId) {
      if (previousVisibility != null) {
        await sql`UPDATE app_settings SET additional_settings=jsonb_set(additional_settings,'{attendanceLeaderboard}',${sql.json(previousVisibility as never)}) WHERE organisation_id=${organisationId}`;
      } else
        await sql`UPDATE app_settings SET additional_settings=additional_settings-'attendanceLeaderboard' WHERE organisation_id=${organisationId}`;
    }
    await sql.end();
  }
});

test("production release smoke shows six charts for Super Admin on desktop and phone", async ({
  page,
}) => {
  test.skip(
    !portalSecret || process.env["PORTAL_SSO_ENABLED"] !== "true",
    "Requires isolated portal SSO configuration",
  );
  await signInAs(page, "yusuf.balushi@via-int.com", "Yusuf Al Balushi", "/staff");
  await expect(page.getByRole("heading", { name: /^Welcome, / })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Attendance trend", exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await expect(
    page.getByTestId("primary-dashboard-charts").locator(":scope > section"),
  ).toHaveCount(6);
  await expect(page.getByText("Attendance recorded today", { exact: true })).toBeVisible();
  const recruitmentMenu = page.getByRole("button", { name: "Recruitment", exact: true });
  await expect(recruitmentMenu).toHaveAttribute("aria-expanded", "false");
  await recruitmentMenu.click();
  await expect(page.getByRole("link", { name: "Job Vacancies", exact: true })).toBeVisible();
  await recruitmentMenu.click();
  await page.screenshot({
    path: test.info().outputPath("super-admin-desktop.png"),
    fullPage: true,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page.screenshot({ path: test.info().outputPath("super-admin-mobile.png"), fullPage: true });
});

test("production release smoke covers health, secure CV intake and all five roles", async ({
  page,
  request,
}) => {
  test.skip(
    process.env["VIA_HR_RUN_PRODUCTION_SMOKE"] !== "true",
    "Run against the deployed production stack with its worker and SSO secret.",
  );
  test.setTimeout(180_000);

  for (const [path, expected] of [
    ["/health/live", "ok"],
    ["/health/ready", "ready"],
    ["/health/worker", "healthy"],
  ] as const) {
    const response = await request.get(path);
    expect(response.ok(), `${path} should be healthy`).toBe(true);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body["status"]).toBe(expected);
  }

  const unique = Date.now().toString();
  await page.goto("/");
  await page.getByRole("link", { name: /Logistics Operations Lead/i }).click();
  await expect(page.getByRole("heading", { name: "Apply for this position" })).toBeVisible();
  for (const [name, value] of Object.entries({
    firstName: "Production",
    lastName: "Smoke",
    email: `production.smoke.${unique}@example.test`,
    phone: `+97150${unique.slice(-7)}`,
    yearsOfExperience: "8",
    noticePeriod: "30 days",
    currentCompany: "VIA Release Test",
    currentTitle: "Logistics Manager",
    currentSalary: "7000",
    salaryExpectation: "18000",
  })) {
    await page.locator(`input[name="${name}"]`).fill(value);
  }
  await page.getByRole("combobox", { name: /Current salary currency/ }).click();
  await page
    .locator("[data-radix-popper-content-wrapper]:visible")
    .last()
    .getByRole("option", { name: /^AED —/ })
    .click();
  await page.getByRole("combobox", { name: /Expected salary currency/ }).click();
  await page
    .locator("[data-radix-popper-content-wrapper]:visible")
    .last()
    .getByRole("option", { name: /^AED —/ })
    .click();
  await selectApplicationLocation(page, "United Arab Emirates", "Dubai");
  await page.locator('select[name="workEligibility"]').selectOption("Need employer sponsorship");
  const textareas = page.locator("textarea");
  for (let index = 0; index < (await textareas.count()); index += 1) {
    await textareas.nth(index).fill("Confirmed with evidence from international logistics work.");
  }
  await page.locator('input[type="file"]').setInputFiles({
    name: "Production-Smoke-CV.pdf",
    mimeType: "application/pdf",
    buffer: textPdf(
      "Production release candidate. Logistics operations and leadership. Eight years of experience in supply chain, customs clearance and regional freight operations. Bachelor of Business Administration. Languages: English.",
    ),
  });
  await page.getByRole("checkbox").click();
  await page.getByRole("button", { name: "Submit Application" }).click();
  await expect(page.getByText("Application Received")).toBeVisible({ timeout: 30_000 });

  const rolePages: Array<{
    email: string;
    name: string;
    role: ProductionRole;
    path: string;
    heading: string | RegExp;
  }> = [
    {
      email: "omar.rahman@via-int.com",
      name: "Omar Rahman",
      role: "Employee",
      path: "/staff",
      heading: /^Welcome, /i,
    },
    {
      email: "layla.harthy@via-int.com",
      name: "Layla Al Harthy",
      role: "Line Manager",
      path: "/staff/performance/team",
      heading: "Team Performance",
    },
    {
      email: "rana.nair@via-int.com",
      name: "Rana Nair",
      role: "HR",
      path: "/staff/candidates",
      heading: "Candidate Pool",
    },
    {
      email: "mariam.said@via-int.com",
      name: "Mariam Said",
      role: "Accounts",
      path: "/staff/payroll/overtime",
      heading: "Overtime Payroll Ledger",
    },
    {
      email: "yusuf.balushi@via-int.com",
      name: "Yusuf Al Balushi",
      role: "Super Admin",
      path: "/staff/users",
      heading: "User Management",
    },
  ];
  for (const rolePage of rolePages) {
    await signInAs(page, rolePage.email, rolePage.name, rolePage.path);
    await expect(page.getByRole("heading", { name: rolePage.heading }).first()).toBeVisible({
      timeout: 30_000,
    });
  }
});
test("production release smoke request centre loads HR tracking and personal approval inbox", async ({
  page,
}) => {
  test.skip(
    !portalSecret || process.env["PORTAL_SSO_ENABLED"] !== "true",
    "Requires isolated portal SSO configuration",
  );
  await signInAs(page, "rana.nair@via-int.com", "Rana Nair", "/staff/requests?view=organisation");
  await expect(page.getByRole("heading", { name: "Employee Requests", exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByText("Loading requests…")).toHaveCount(0, { timeout: 30_000 });
  await expect(page.getByText(/Requests could not be refreshed/)).toHaveCount(0);
  await page
    .getByRole("link", { name: /^Waiting for me/ })
    .last()
    .click();
  await expect(page.getByRole("heading", { name: "HR Approvals", exact: true })).toBeVisible();
  await expect(page.getByText("Loading requests…")).toHaveCount(0, { timeout: 30_000 });
  await expect(page.getByText(/Requests could not be refreshed/)).toHaveCount(0);
  await signInAs(page, "omar.rahman@via-int.com", "Omar Rahman", "/staff/requests?view=my");
  await expect(page.getByRole("heading", { name: "My Requests", exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByText("Loading requests…")).toHaveCount(0, { timeout: 30_000 });
  await expect(page.getByText(/Requests could not be refreshed/)).toHaveCount(0);
  await expect(page.getByRole("link", { name: "All employee requests", exact: true })).toHaveCount(
    0,
  );
});

test("production release smoke finds a person from the header and opens their pending approvals", async ({
  page,
}) => {
  test.skip(
    !portalSecret || process.env["PORTAL_SSO_ENABLED"] !== "true",
    "Requires isolated portal SSO configuration",
  );
  await signInAs(page, "rana.nair@via-int.com", "Rana Nair", "/staff");
  await page.getByRole("button", { name: "Find staff", exact: true }).click();
  const search = page.getByRole("dialog", { name: "Find a staff profile" });
  await search.getByRole("combobox", { name: "Search staff" }).fill("Omar Rahman");
  await search.getByRole("option", { name: /Omar Rahman/ }).click();
  await expect(page.getByRole("heading", { name: "Omar Rahman", exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await page.getByRole("button", { name: "Pending approvals", exact: true }).click();
  const approvals = page.getByRole("region", { name: "Pending staff approvals" });
  await expect(approvals).toBeVisible();
  await expect(approvals.getByRole("status")).toHaveCount(0, { timeout: 30_000 });
  await expect(approvals.getByRole("alert")).toHaveCount(0);
});
