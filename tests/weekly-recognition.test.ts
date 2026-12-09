import assert from "node:assert/strict";
import test from "node:test";
import {
  approvedProgrammeDurationMs,
  creditedAttendanceDay,
  formatRecognitionDuration,
  formatRecognitionHours,
  leaderboardCoverage,
  leaderboardWindow,
  rankAttendanceLeaderboard,
  readLeaderboardSettings,
  readLeaderboardStartDate,
  recognitionAward,
  recognitionDayMs,
  recognitionHasMaternityLeave,
  recognitionOfficeInterval,
  recognitionPaidLeaveMs,
  recognitionPersonalInterval,
  recognitionTotalMs,
  recognitionWindows,
  RECOGNITION_MS_PER_MINUTE,
} from "../src/lib/data/weekly-recognition.ts";

const ms = (minutes: number) => minutes * RECOGNITION_MS_PER_MINUTE;
const day = (date: string, durationMs: number, officeDurationMs = durationMs) => ({
  date,
  durationMs,
  officeDurationMs,
});
const asMs = (intervals: readonly (readonly [number, number])[]) =>
  intervals.map(([start, end]) => [ms(start), ms(end)] as const);

test("recognition starts above 40 hours, with a trophy from 45 hours", () => {
  assert.equal(recognitionAward(40 * 60), null);
  assert.equal(recognitionAward(40 * 60 + 1), "star");
  assert.equal(recognitionAward(44 * 60 + 2), "star");
  assert.equal(recognitionAward(45 * 60), "trophy");
  assert.equal(recognitionAward(45 * 60 - 1 / 60_000), "star");
  assert.equal(recognitionAward(40 * 60 + 1 / 60_000), "star");
  assert.equal(formatRecognitionHours(44 * 60 + 2), "44h 02m");
});

test("the office leaderboard and personal awards both use Sunday to Thursday", () => {
  assert.deepEqual(recognitionWindows("2027-01-03"), {
    last: { start: "2026-12-27", end: "2026-12-31" },
    current: { start: "2027-01-03", end: "2027-01-07" },
  });
  assert.deepEqual(leaderboardWindow("2026-12-03", "week"), {
    start: "2026-11-29",
    end: "2026-12-03",
  });
  assert.deepEqual(leaderboardWindow("2026-12-05", "week"), {
    start: "2026-11-29",
    end: "2026-12-03",
  });
  assert.deepEqual(leaderboardWindow("2027-01-03", "week"), {
    start: "2027-01-03",
    end: "2027-01-07",
  });
});

test("monthly rankings use the first and last days of the selected calendar month", () => {
  assert.deepEqual(leaderboardWindow("2027-01-03", "month"), {
    start: "2027-01-01",
    end: "2027-01-31",
  });
  assert.deepEqual(leaderboardWindow("2027-01-03", "month", "2026-12"), {
    start: "2026-12-01",
    end: "2026-12-31",
  });
  assert.deepEqual(leaderboardWindow("2028-03-05", "month", "2028-02"), {
    start: "2028-02-01",
    end: "2028-02-29",
  });
  assert.throws(() => leaderboardWindow("2027-01-03", "month", "2027-02"), /earlier month/);
  assert.throws(() => leaderboardWindow("2027-01-03", "month", "2026-13"), /earlier month/);
  assert.deepEqual(leaderboardWindow("2027-01-03", "year"), {
    start: "2027-01-01",
    end: "2027-01-03",
  });
});

test("VIA's November coverage excludes earlier rankings and only reads worked dates through today", () => {
  const today = "2026-12-08";
  const startsOn = readLeaderboardStartDate({ attendanceLeaderboardStartsOn: "2026-11-01" });
  assert.equal(startsOn, "2026-11-01");
  assert.equal(
    readLeaderboardStartDate({ attendanceLeaderboardStartsOn: "2026-02-30" }),
    undefined,
  );
  assert.deepEqual(leaderboardCoverage(leaderboardWindow(today, "year"), today, startsOn), {
    window: { start: "2026-11-01", end: "2026-12-08" },
    evidence: { start: "2026-11-01", end: "2026-12-08" },
  });
  assert.equal(
    leaderboardCoverage(leaderboardWindow(today, "month", "2026-10"), today, startsOn).evidence,
    null,
  );
  assert.deepEqual(
    leaderboardCoverage(leaderboardWindow(today, "month", "2026-11"), today, startsOn),
    {
      window: { start: "2026-11-01", end: "2026-11-30" },
      evidence: { start: "2026-11-01", end: "2026-11-30" },
    },
  );
});

test("the weekly ranking omits the previous week and Friday or Saturday hours", () => {
  const today = "2026-12-03";
  const weeks = recognitionWindows(today);
  const person = {
    id: "staff",
    name: "Amina Khalid",
    days: [
      day(weeks.last.end, ms(690)),
      day(weeks.current.start, ms(512)),
      day("2026-12-04", ms(600)),
      day("2026-12-05", ms(600)),
    ],
  };
  const result = rankAttendanceLeaderboard(leaderboardWindow(today, "week"), [person], {
    id: person.id,
    hr: false,
    period: "week",
  });
  assert.equal(result.own?.minutes, 512);
});

test("paid leave counts only for approved elapsed workdays, without holiday or double credit", () => {
  const leave = {
    startDate: "2026-11-29",
    endDate: "2026-12-05",
    status: "Approved",
    isHalfDay: false,
    policySnapshot: { type: "Annual", isPaid: true },
  };
  const settings = {
    date: "2026-12-01",
    through: "2026-12-03",
    workingDays: [0, 1, 2, 3, 4],
    holiday: false,
  };
  assert.equal(recognitionPaidLeaveMs({ ...settings, leave: [leave] }), ms(540));
  assert.equal(recognitionPaidLeaveMs({ ...settings, leave: [leave, leave] }), ms(540));
  for (const type of ["Sick", "Maternity", "Emergency", "Other", "Unpaid", "Remote"]) {
    assert.equal(
      recognitionPaidLeaveMs({
        ...settings,
        leave: [{ ...leave, policySnapshot: { type, isPaid: true } }],
      }),
      ["Unpaid", "Remote"].includes(type) ? 0 : ms(540),
      type,
    );
  }
  assert.equal(
    recognitionPaidLeaveMs({
      ...settings,
      leave: [{ ...leave, policySnapshot: null, policyType: "Annual" }],
    }),
    ms(540),
  );
  assert.equal(
    recognitionPaidLeaveMs({
      ...settings,
      leave: [{ ...leave, isHalfDay: true, status: "Taken" }],
    }),
    ms(270),
  );
  assert.equal(recognitionPaidLeaveMs({ ...settings, leave: [leave], holiday: true }), 0);
  assert.equal(
    recognitionPaidLeaveMs({
      ...settings,
      leave: [leave],
      date: "2026-12-04",
      through: "2026-12-04",
    }),
    0,
  );
  assert.equal(recognitionPaidLeaveMs({ ...settings, leave: [leave], through: "2026-11-30" }), 0);
  assert.equal(
    recognitionPaidLeaveMs({
      ...settings,
      leave: [
        { ...leave, status: "Pending HR" },
        { ...leave, status: "Cancelled" },
      ],
    }),
    0,
  );
  assert.equal(
    recognitionPaidLeaveMs({
      ...settings,
      leave: [
        { ...leave, policySnapshot: { type: "Unpaid" } },
        { ...leave, policySnapshot: { type: "Remote" } },
      ],
    }),
    0,
  );
  assert.equal(
    recognitionPaidLeaveMs({
      ...settings,
      leave: [
        { ...leave, policySnapshot: { ...leave.policySnapshot, workingDates: ["2026-11-30"] } },
      ],
    }),
    0,
  );
  assert.equal(
    recognitionPaidLeaveMs({
      ...settings,
      leave: [
        {
          ...leave,
          policySnapshot: {
            ...leave.policySnapshot,
            specialRequest: { unpaidByDate: [{ date: settings.date, days: 0.5 }] },
          },
        },
      ],
    }),
    ms(270),
  );
});

test("a full month of paid special leave accrues only elapsed workdays in credited hours", () => {
  const dates = Array.from(
    { length: 31 },
    (_, index) => `2026-12-${String(index + 1).padStart(2, "0")}`,
  );
  const through = "2026-12-09";
  const special = {
    startDate: "2026-11-10",
    endDate: "2026-12-31",
    isHalfDay: false,
    status: "Approved",
    policyType: "Annual",
    policySnapshot: { name: "Special Leave", type: "Annual", isPaid: true },
  };
  const annual = {
    ...special,
    policySnapshot: { ...special.policySnapshot, name: "Annual Leave" },
  };
  const credited = (leave: typeof special) =>
    dates.reduce(
      (sum, date) =>
        sum +
        recognitionPaidLeaveMs({
          date,
          through,
          workingDays: [0, 1, 2, 3, 4],
          holiday: false,
          leave: [leave],
        }),
      0,
    );
  assert.equal(credited(special), ms(63 * 60));
  assert.equal(credited(annual), ms(63 * 60));
});

test("leave-only days never rank, and partial days rank only actual working time", () => {
  const date = "2026-12-02";
  const paid = day(date, 0);
  const half = day(date, ms(270));
  const people = [
    { id: "leave", name: "A Leave", days: [paid] },
    { id: "half", name: "B Half", days: [half] },
    { id: "office", name: "C Office", days: [day(date, ms(539))] },
    { id: "unpaid", name: "D Unpaid", days: [day(date, 0)] },
  ];
  for (const period of ["week", "month", "year"] as const) {
    const result = rankAttendanceLeaderboard(leaderboardWindow(date, period), people, {
      id: "leave",
      hr: false,
      period,
    });
    assert.deepEqual(
      result.entries.map(({ rank, minutes }) => [rank, minutes]),
      [
        [1, 539],
        [2, 270],
      ],
    );
    assert.equal(result.own, null);
    const worked = rankAttendanceLeaderboard(leaderboardWindow(date, period), people, {
      id: "half",
      hr: false,
      period,
    });
    assert.equal(worked.own?.rank, 2);
  }
});

test("paid maternity earns personal credit without counting overlapping leave twice", () => {
  const date = "2026-12-02";
  const daily = {
    date,
    through: date,
    workingDays: [0, 1, 2, 3, 4],
    holiday: false,
  };
  const maternity = {
    startDate: "2026-12-01",
    endDate: "2026-12-03",
    status: "Approved",
    isHalfDay: true,
    policySnapshot: { type: "Maternity", isPaid: true, workingDates: ["2026-12-01", date] },
  };
  const annual = { ...maternity, isHalfDay: false, policySnapshot: { type: "Annual" } };
  assert.equal(recognitionHasMaternityLeave([maternity], date), true);
  assert.equal(recognitionHasMaternityLeave([maternity], "2026-12-03"), false);
  assert.equal(recognitionHasMaternityLeave([{ ...maternity, status: "Pending HR" }], date), false);
  assert.equal(
    recognitionHasMaternityLeave(
      [{ ...maternity, policySnapshot: null, policyType: "Maternity" }],
      date,
    ),
    true,
  );
  assert.equal(recognitionPaidLeaveMs({ ...daily, leave: [maternity] }), ms(270));
  assert.equal(recognitionPaidLeaveMs({ ...daily, leave: [annual, maternity] }), ms(540));
  assert.equal(recognitionPaidLeaveMs({ ...daily, leave: [annual] }), ms(540));
});

test("monthly and yearly rankings ignore leave and exclude dates before November", () => {
  const today = "2026-12-08";
  const leave = (date: string) => ({ ...day(date, 0), paidLeaveDurationMs: ms(540) });
  const person = {
    id: "staff",
    name: "Mixed attendance",
    days: [
      day("2026-10-29", ms(480)),
      day("2026-11-01", ms(480)),
      leave("2026-11-03"),
      day("2026-11-09", ms(120), 0),
      leave("2026-11-12"),
      day("2026-11-13", ms(60)),
      leave("2026-11-22"),
      day("2026-11-30", ms(540)),
    ],
  };
  for (const period of ["month", "year"] as const) {
    const requested = leaderboardWindow(today, period, period === "month" ? "2026-11" : undefined);
    const { window } = leaderboardCoverage(requested, today, "2026-11-01");
    const result = rankAttendanceLeaderboard(window, [person], { id: person.id, hr: true, period });
    assert.equal(result.own?.minutes, 480 + 120 + 60 + 540);
  }
  const fullLeaveWeek = rankAttendanceLeaderboard(
    leaderboardWindow("2026-11-25", "week"),
    [person],
    { id: person.id, hr: true, period: "week" },
  );
  assert.equal(fullLeaveWeek.own, null);
});

test("monthly work rankings do not include work from an adjacent month or paid leave", () => {
  const person = {
    id: "staff",
    name: "Month boundary",
    days: [
      day("2026-11-30", ms(540)),
      { ...day("2026-12-01", 0), paidLeaveDurationMs: ms(540) },
      day("2026-12-06", ms(510)),
    ],
  };
  const result = rankAttendanceLeaderboard(leaderboardWindow("2026-12-08", "month"), [person], {
    id: person.id,
    hr: true,
    period: "month",
  });
  assert.equal(result.own?.minutes, 510);
});

test("annual credit does not unlock visit-only work when there is no office attendance", () => {
  const weekend = "2026-12-05";
  const person = {
    id: "staff",
    name: "Annual and a visit",
    days: [
      day("2026-12-01", ms(210), 0),
      { ...day("2026-12-02", 0), paidLeaveDurationMs: ms(540) },
    ],
  };
  for (const period of ["week", "month", "year"] as const) {
    const result = rankAttendanceLeaderboard(leaderboardWindow(weekend, period), [person], {
      id: person.id,
      hr: true,
      period,
    });
    assert.equal(result.own, null);
  }
});

test("credit does not double count approved remote work, leave or paid personal time", () => {
  assert.deepEqual(
    creditedAttendanceDay({
      verifiedWorkMs: ms(300),
      approvedOffsiteWorkMs: ms(240),
      paidLeaveMs: ms(270),
      paidPersonalMs: ms(60),
      holidayMs: 0,
    }),
    { workMs: ms(300), paidLeaveMs: ms(240), otherCreditMs: 0, totalMs: ms(540) },
  );
  assert.deepEqual(
    creditedAttendanceDay({
      verifiedWorkMs: ms(600),
      approvedOffsiteWorkMs: 0,
      paidLeaveMs: ms(270),
      paidPersonalMs: ms(60),
      holidayMs: 0,
    }),
    { workMs: ms(600), paidLeaveMs: 0, otherCreditMs: 0, totalMs: ms(600) },
  );
});

test("approved work programmes do not stack or count personal time", () => {
  const input = { eligible: true, approvedHours: [4, 9], leaveFraction: 0.5, personalMs: ms(20) };
  assert.equal(approvedProgrammeDurationMs(input), ms(250));
  assert.equal(approvedProgrammeDurationMs({ ...input, eligible: false }), 0);
  assert.equal(approvedProgrammeDurationMs({ ...input, leaveFraction: 1 }), 0);
});

test("staff see joint leaders, their own rank, and no peer profile identifiers", () => {
  const window = recognitionWindows("2026-12-03").last;
  const person = (id: string, name: string, minutes: number, officeMinutes = 60) => ({
    id,
    name,
    days: [day(window.start, ms(minutes), ms(officeMinutes)), day("2026-12-01", ms(600))],
  });
  const people = [
    person("z", "Zoya Rahman", 2800),
    person("a", "Alex Jones", 2800),
    person("s", "Sam", 2642),
    person("p", "Pat", 2400),
    person("x", "Private low position", 1),
    person("v", "Visit only", 3000, 0),
  ];
  const result = rankAttendanceLeaderboard(window, people, { id: "p", hr: false, period: "week" });
  assert.deepEqual(
    result.entries.map(({ name, rank }) => [name, rank]),
    [
      ["Alex J.", 1],
      ["Zoya R.", 1],
      ["Sam", 3],
    ],
  );
  assert.equal(result.own?.rank, 4);
  assert.equal(
    result.entries.some((entry) => "profileId" in entry),
    false,
  );
  assert.equal(
    rankAttendanceLeaderboard(window, people, { id: "p", hr: true, period: "week" }).entries[0]
      ?.profileId,
    "a",
  );
  assert.deepEqual(
    rankAttendanceLeaderboard(window, [], { id: "p", hr: false, period: "week" }).entries,
    [],
  );
  assert.equal(
    rankAttendanceLeaderboard(window, people, { id: "v", hr: false, period: "week" }).own,
    null,
  );
});

test("overlapping visits and punches count once, with no personal or unfinished hours", () => {
  const work = [
    [480, 1020],
    [600, 720],
    [960, 1080],
    [1080, 1200],
  ] as const;
  const personal = [
    [660, 720],
    [700, 735],
  ] as const;
  assert.equal(recognitionDayMs(asMs(work), asMs(personal), ms(1100)), ms(525));
  assert.equal(recognitionDayMs(asMs([[480, NaN]]), [], ms(1100)), 0);
  assert.equal(recognitionDayMs(asMs([[120, 200]]), [], ms(1100)), ms(80));
  assert.equal(recognitionDayMs([], asMs([[600, 660]]), ms(1100)), 0);
  assert.equal(recognitionDayMs(asMs([[120, 730]]), [], ms(1100)), ms(610));
});

test("today's verified open shift contributes live time, but older open shifts do not", () => {
  const now = Date.parse("2026-12-03T12:25:00Z");
  const clockIn = "2026-12-03T04:00:00Z";
  const interval = recognitionOfficeInterval(clockIn, null, now, true);
  assert.ok(interval);
  assert.equal(recognitionDayMs([interval], [], now), ms(505));
  assert.equal(recognitionOfficeInterval(clockIn, null, now, false), null);
  assert.equal(recognitionOfficeInterval("2026-12-02T04:00:00Z", null, now, false), null);
  assert.equal(recognitionOfficeInterval("2026-12-02T04:00:00Z", null, now, true), null);
  assert.equal(recognitionOfficeInterval("2026-12-03T13:00:00Z", null, now, true), null);
  assert.deepEqual(recognitionOfficeInterval(clockIn, "2026-12-03T13:00:00Z", now, true), interval);
  assert.ok(recognitionOfficeInterval(clockIn, "2026-12-03T12:00:00Z", now, false));
});

test("personal Time Away loses ranking minutes even with a complete office clock span", () => {
  const office = asMs([[480, 1020]]);
  const minutes = (returnedAt?: number) => {
    const away = recognitionPersonalInterval(
      ms(720),
      ms(780),
      returnedAt === undefined ? undefined : ms(returnedAt),
      ms(1020),
    );
    assert.ok(away);
    return recognitionDayMs(office, [away], ms(1020)) / RECOGNITION_MS_PER_MINUTE;
  };
  assert.equal(recognitionDayMs(office, [], ms(1020)), ms(540));
  assert.equal(minutes(), 480);
  assert.equal(minutes(750), 510, "A verified early return restores 30 office minutes");
  assert.equal(minutes(795), 465, "A verified late return remains personal time");
  assert.equal(minutes(1050), 480, "A future return cannot alter an as-of ranking");
  assert.equal(minutes(719), 480, "A return before departure is not valid evidence");
  const away = recognitionPersonalInterval(ms(720), ms(780), ms(795), ms(1020));
  assert.ok(away);
  assert.equal(
    recognitionDayMs(asMs([[795, 1020]]), [away], ms(1020)),
    ms(225),
    "The first clock-in after Time Away needs no second deduction",
  );
});

test("leaderboard sums exact timestamps, not daily minute or decimal-hour values", () => {
  const week = leaderboardWindow("2026-12-03", "week");
  const dates = ["2026-11-29", "2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03"];
  const shifts = dates.map((date) => day(date, ms(560) + 18_250));
  const total = recognitionTotalMs(shifts, week.start, week.end);
  assert.equal(total, ms(2_800) + 91_250);
  assert.equal(formatRecognitionDuration(total), "46h 41m 31s");
  assert.equal(formatRecognitionDuration(ms(540)), "9h");
  assert.equal(formatRecognitionDuration(ms(535)), "8h 55m");
});

test("a shorter total cannot tie just because it rounds to the same minute", () => {
  const week = leaderboardWindow("2026-12-03", "week");
  const leaders = rankAttendanceLeaderboard(
    week,
    [
      { id: "a", name: "Alex", days: [day(week.start, ms(500) + 190)] },
      { id: "z", name: "Zoe", days: [day(week.start, ms(500) + 12_430)] },
      { id: "j", name: "Jo", days: [day(week.start, ms(500) + 12_430)] },
    ],
    { id: "a", hr: false, period: "week" },
  );
  assert.deepEqual(
    leaders.entries.map(({ name, rank, minutes }) => [name, rank, minutes]),
    [
      ["Jo", 1, 500],
      ["Zoe", 1, 500],
      ["Alex", 3, 500],
    ],
  );
});

test("seconds on verified punches and personal returns survive the interval calculation", () => {
  const now = Date.parse("2026-12-03T13:00:00Z");
  const office = recognitionOfficeInterval(
    "2026-12-03T04:00:15.750Z",
    "2026-12-03T12:55:35.410Z",
    now,
    false,
  );
  assert.ok(office);
  const away = recognitionPersonalInterval(
    Date.parse("2026-12-03T09:00:00Z"),
    Date.parse("2026-12-03T09:30:00Z"),
    Date.parse("2026-12-03T09:05:21.125Z"),
    now,
  );
  assert.ok(away);
  assert.equal(recognitionDayMs([office], [away], now), ms(529) + 58_535);
});

test("a new or incomplete visibility policy is off, and a saved policy deduplicates hidden IDs", () => {
  assert.equal(readLeaderboardSettings({}).enabled, false);
  assert.equal(
    readLeaderboardSettings({ attendanceLeaderboard: { enabled: true } }).enabled,
    false,
  );
  assert.deepEqual(
    readLeaderboardSettings({
      attendanceLeaderboard: {
        enabled: true,
        hiddenEmployeeIds: ["one", "one", "two"],
        revision: 4,
      },
    }),
    { enabled: true, hiddenEmployeeIds: ["one", "two"], revision: 4 },
  );
});
