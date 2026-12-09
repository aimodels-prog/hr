import assert from "node:assert/strict";
import test from "node:test";
import { sql } from "drizzle-orm";
import { countDashboardInterviews } from "../src/lib/data/hr-recruitment-dashboard.ts";

test("HR's compact interview metrics only count relevant appointments and outstanding scorecards", () => {
  const now = new Date("2026-12-09T09:00:00Z");
  const scheduled = {
    status: "Scheduled",
    startTime: "2026-12-09T14:00:00+04:00",
    templateId: "template",
    scorecardsComplete: false,
  };
  const past = { ...scheduled, startTime: "2026-12-09T12:30:00+04:00" };
  const counts = countDashboardInterviews(
    [
      scheduled,
      past,
      { ...past, scorecardsComplete: true },
      { ...past, templateId: null },
      { ...past, status: "Cancelled" },
      { ...past, status: "No Show" },
      { ...scheduled, status: "Proposed" },
      { ...past, startTime: null, status: "Completed" },
      { ...past, startTime: "invalid" },
    ],
    now,
  );
  assert.deepEqual(counts, { upcomingInterviews: 1, interviewsAwaitingScorecards: 2 });
});

const testDatabaseUrl = process.env["VIA_HR_TEST_DATABASE_URL"]?.trim();

test(
  "the PostgreSQL HR summary matches recruitment counts without returning applicant records",
  {
    skip: !testDatabaseUrl,
  },
  async () => {
    const url = new URL(testDatabaseUrl!);
    assert.match(url.pathname, /test|scratch/i);
    url.searchParams.set("default_transaction_read_only", "on");
    const originalDatabaseUrl = process.env["DATABASE_URL"];
    process.env["DATABASE_URL"] = url.toString();
    const { closeDatabaseConnection, getDatabaseClient } = await import("../src/lib/db/client.ts");
    try {
      const { getHrRecruitmentSummary } =
        await import("../src/lib/db/repositories/hr-recruitment-dashboard.repository.server.ts");
      const { listRecruitmentReadSnapshot } =
        await import("../src/lib/db/repositories/recruitment-read.repository.server.ts");
      const [org] = await getDatabaseClient().execute<{ id: string }>(
        sql`SELECT id FROM organisations WHERE slug = 'via-international'`,
      );
      assert.ok(org);
      const [summary, snapshot] = await Promise.all([
        getHrRecruitmentSummary(org.id),
        listRecruitmentReadSnapshot(org.id),
      ]);
      const candidates = new Set(
        snapshot.candidates.filter((candidate) => !candidate.archivedAt).map((row) => row.id),
      );
      assert.equal(
        summary.activeApplications,
        snapshot.applications.filter(
          (row) =>
            candidates.has(row.candidateId) &&
            !row.archivedAt &&
            !["Rejected", "Withdrawn", "Hired"].includes(row.status),
        ).length,
      );
      assert.equal(
        summary.offersAwaitingResponse,
        snapshot.jobOffers.filter((row) => !row.archivedAt && row.status === "Sent").length,
      );
      assert.deepEqual(Object.keys(summary).sort(), [
        "activeApplications",
        "activeOffers",
        "interviewsAwaitingScorecards",
        "offersAwaitingResponse",
        "openVacancies",
        "upcomingInterviews",
      ]);
      assert.ok(Object.values(summary).every(Number.isSafeInteger));
    } finally {
      await closeDatabaseConnection();
      if (originalDatabaseUrl === undefined) delete process.env["DATABASE_URL"];
      else process.env["DATABASE_URL"] = originalDatabaseUrl;
    }
  },
);
