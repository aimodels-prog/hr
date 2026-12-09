import assert from "node:assert/strict";
import { test } from "node:test";
import {
  calculateAttendanceAnalytics,
  attendanceToday,
  attendanceTodayEmployeeIds,
  completedDateRange,
  attendanceChartDateRange,
  attendancePerformanceRows,
  attendancePerformanceSummary,
  type AnalyticsEmployee,
} from "../src/lib/data/workforce-analytics.ts";

const employee: AnalyticsEmployee = {
  id: "a",
  startDate: "2026-01-01",
  terminationDate: null,
  status: "Active",
  locationId: "office",
  department: "Operations",
};
const base = {
  dates: ["2026-09-14"],
  employees: [employee],
  workingDays: [1, 2, 3, 4, 5],
  dailyHours: 8,
  holidays: [],
  leave: [],
  records: [],
  pendingVisits: [],
};

test("approved full leave with a zero-punch record is not an absence or review warning; half days retain work expectations", () => {
  const leave = {
    employeeId: "a",
    startDate: "2026-09-14",
    endDate: "2026-09-14",
    isHalfDay: false,
  };
  const records = [
    {
      employeeId: "a",
      date: "2026-09-14",
      clockInAt: null,
      clockOutAt: null,
      calculatedHours: 0,
      status: "On Leave",
    },
  ];
  const [full] = calculateAttendanceAnalytics({ ...base, leave: [leave], records });
  assert.equal(full!.expected, 0);
  assert.equal(full!.worked, 0);
  assert.equal(full!.missing, 0);
  assert.equal(full!.review, 0);
  const [half] = calculateAttendanceAnalytics({ ...base, leave: [{ ...leave, isHalfDay: true }] });
  assert.equal(half!.expected, 4);
  assert.equal(half!.missing, 1);
});

test("remote-work days require timesheet hours but not a biometric attendance punch", () => {
  const [day] = calculateAttendanceAnalytics({
    ...base,
    remoteWork: [{ employeeId: "a", startDate: "2026-09-14", endDate: "2026-09-14" }],
  });
  assert.equal(day!.expected, 0);
  assert.equal(day!.leaveDays, 0);
  assert.equal(day!.missing, 0);
  assert.equal(day!.attendanceCredit, 8);
  assert.equal(day!.attendanceTarget, 8);
});

test("attendance completion credits paid leave and remote work but not unpaid leave", () => {
  const leave = {
    employeeId: "a",
    startDate: "2026-09-14",
    endDate: "2026-09-14",
    isHalfDay: false,
  };
  const [paid] = calculateAttendanceAnalytics({ ...base, leave: [leave] });
  const [unpaid] = calculateAttendanceAnalytics({
    ...base,
    leave: [{ ...leave, policySnapshot: { isPaid: false } }],
  });
  const [half] = calculateAttendanceAnalytics({
    ...base,
    leave: [{ ...leave, isHalfDay: true }],
  });
  assert.deepEqual([paid?.attendanceCredit, paid?.attendanceTarget], [9, 9]);
  assert.deepEqual([unpaid?.attendanceCredit, unpaid?.attendanceTarget], [0, 0]);
  assert.deepEqual([half?.attendanceCredit, half?.attendanceTarget], [4.5, 8.5]);
});

test("daily, weekly and monthly attendance comparisons exclude today's unfinished shift from the score", () => {
  const days = [
    {
      date: "2026-10-31",
      worked: 0,
      expected: 8,
      attendanceCredit: 4,
      attendanceTarget: 8,
      recorded: 1,
      review: 0,
      missing: 0,
      leaveDays: 0,
    },
    {
      date: "2026-11-01",
      worked: 0,
      expected: 8,
      attendanceCredit: 8,
      attendanceTarget: 8,
      recorded: 1,
      review: 0,
      missing: 0,
      leaveDays: 0,
    },
    {
      date: "2026-11-02",
      worked: 2,
      expected: 0,
      attendanceCredit: 2,
      attendanceTarget: 8,
      recorded: 1,
      review: 0,
      missing: 0,
      leaveDays: 0,
    },
  ];
  assert.equal(attendancePerformanceSummary(days, "2026-11-02").percentage, 75);
  assert.equal(attendancePerformanceRows(days, "daily", "2026-11-02").length, 3);
  assert.deepEqual(
    attendancePerformanceRows(days, "weekly", "2026-11-02").map((row) => row.credit),
    [4, 8],
  );
  assert.deepEqual(
    attendancePerformanceRows(days, "monthly", "2026-11-02").map((row) => row.credit),
    [4, 8],
  );
});

test("a worked date excluded from an approved leave range is neither on leave nor remote", () => {
  const date = "2026-09-14";
  const snapshot = { workingDates: ["2026-09-13", "2026-09-15"] };
  const leave = {
    employeeId: "a",
    startDate: "2026-09-13",
    endDate: "2026-09-15",
    isHalfDay: false,
    policySnapshot: snapshot,
  };
  const [day] = calculateAttendanceAnalytics({ ...base, leave: [leave] });
  assert.equal(day?.expected, 8);
  assert.equal(day?.leaveDays, 0);
  assert.equal(day?.missing, 1);
  const today = attendanceToday({
    date,
    now: new Date(`${date}T12:00:00Z`),
    people: [employee],
    records: [],
    leave: [leave],
    pendingVisits: [],
  });
  assert.equal(today.onLeave, 0);
  const [remoteDay] = calculateAttendanceAnalytics({ ...base, remoteWork: [leave] });
  assert.equal(remoteDay?.expected, 8);
  assert.equal(remoteDay?.missing, 1);
});

test("chart includes today with a fixed 7/30-day range across year boundaries", () => {
  assert.equal(attendanceChartDateRange("2026-10-06", 30).at(-1), "2026-10-06");
  assert.equal(attendanceChartDateRange("2026-10-06", 30).length, 30);
  assert.deepEqual(attendanceChartDateRange("2026-01-01", 2), ["2025-12-31", "2026-01-01"]);
});

test("today includes live presence with breaks without missing-punch or shortfall findings", () => {
  const date = "2026-10-06";
  const record = {
    employeeId: "a",
    date,
    clockInAt: `${date}T03:30:00Z`,
    clockOutAt: null,
    calculatedHours: 0,
    status: "Present",
  };
  const input = {
    ...base,
    dates: [date],
    today: date,
    now: new Date(`${date}T12:29:00Z`),
    records: [record],
  };
  const [live] = calculateAttendanceAnalytics(input);
  assert.equal(live!.worked, 8.98);
  assert.equal(live!.recorded, 1);
  assert.equal(live!.review, 0);
  assert.equal(live!.missing, 0);
  assert.equal(live!.expected, 0);
  const [empty] = calculateAttendanceAnalytics({ ...input, records: [] });
  assert.equal(empty!.missing, 0);
  const [closed] = calculateAttendanceAnalytics({
    ...input,
    records: [{ ...record, clockOutAt: `${date}T11:30:00Z` }],
  });
  assert.equal(closed!.worked, 8);
  const [future] = calculateAttendanceAnalytics({
    ...input,
    records: [{ ...record, clockInAt: `${date}T13:00:00Z` }],
  });
  assert.equal(future!.worked, 0);
  assert.equal(future!.recorded, 0);
  const [pending] = calculateAttendanceAnalytics({
    ...input,
    pendingVisits: [{ employeeId: "a", date }],
  });
  assert.equal(pending!.worked, 0);
});

test("saved attendance counts without tracking while missing days have no expected hours or absence", () => {
  const date = "2026-09-14";
  const record = {
    employeeId: employee.id,
    date,
    clockInAt: `${date}T04:24:27Z`,
    clockOutAt: `${date}T13:00:40Z`,
    calculatedHours: "7.60",
    status: "Present",
  };
  const days = calculateAttendanceAnalytics({
    ...base,
    tracking: null,
    records: [record],
    dates: [date, "2026-09-15"],
  });
  assert.equal(days[0]?.worked, 7.6);
  assert.equal(days[0]?.recorded, 1);
  assert.equal(days[0]?.expected, 0);
  assert.equal(days[1]?.missing, 0);
  assert.equal(days[1]?.review, 0);
  const today = attendanceToday({
    tracking: null,
    date,
    now: new Date(`${date}T14:00Z`),
    people: [employee, { ...employee, id: "no-punch" }],
    records: [record],
    leave: [],
    pendingVisits: [],
  });
  assert.equal(today.recorded, 1);
  assert.equal(today.headcount, 1);
});

test("attendance evidence remains visible without tracking, on holidays and before eligibility starts", () => {
  const date = base.dates[0]!;
  const record = {
    employeeId: employee.id,
    date,
    clockInAt: `${date}T04:30:00Z`,
    clockOutAt: `${date}T13:30:00Z`,
    calculatedHours: "8",
    status: "Present",
  };
  for (const overrides of [
    { tracking: null },
    { workingDays: [] },
    { holidays: [{ date, locationId: null }] },
    { leave: [{ employeeId: employee.id, startDate: date, endDate: date, isHalfDay: false }] },
    {
      tracking: {
        headOfficeLocationId: "office",
        effectiveFrom: "2026-09-15",
        revision: 1,
        assignments: [],
      },
    },
  ]) {
    const input = { ...base, ...overrides };
    const complete = calculateAttendanceAnalytics({ ...input, records: [record] })[0]!;
    assert.equal(complete.recorded, 1);
    assert.equal(complete.worked, 8);
    assert.equal(complete.expected, 0);
    assert.equal(complete.missing, 0);
    const open = calculateAttendanceAnalytics({
      ...input,
      records: [{ ...record, clockOutAt: null }],
    })[0]!;
    assert.equal(open.review, 1);
    assert.equal(open.recorded, 0);
    assert.equal(open.worked, 0);
    assert.equal(calculateAttendanceAnalytics(input)[0]!.missing, 0);
  }
});

test("historical expectations survive a later change to not-required attendance", () => {
  const result = calculateAttendanceAnalytics({
    ...base,
    dates: ["2026-09-14", "2026-09-15"],
    tracking: {
      headOfficeLocationId: "office",
      effectiveFrom: "2026-09-14",
      revision: 2,
      assignments: [
        {
          employeeId: "a",
          effectiveFrom: "2026-09-14",
          mode: "Head Office biometric",
          source: "override",
        },
        { employeeId: "a", effectiveFrom: "2026-09-15", mode: "Not required", source: "override" },
      ],
    },
  });
  assert.deepEqual(
    result.map((day) => day.expected),
    [8, 0],
  );
  assert.deepEqual(
    result.map((day) => day.missing),
    [1, 0],
  );
});

test("untracked pending or incomplete punches are not counted as completed hours", () => {
  const record = {
    employeeId: employee.id,
    date: base.dates[0]!,
    clockInAt: "2026-09-14T04:00Z",
    clockOutAt: "2026-09-14T13:00Z",
    calculatedHours: "8",
    status: "Correction Pending",
  };
  assert.equal(
    calculateAttendanceAnalytics({ ...base, tracking: null, records: [record] })[0]?.worked,
    0,
  );
  assert.equal(
    calculateAttendanceAnalytics({
      ...base,
      tracking: null,
      records: [{ ...record, status: "Present", clockOutAt: null }],
    })[0]?.worked,
    0,
  );
});

test("today counts unique recorded people, not everyone who is off leave", () => {
  const date = "2026-09-14";
  const people = [
    employee,
    { ...employee, id: "b" },
    { ...employee, id: "future", startDate: "2026-10-01" },
  ];
  const records = [
    { employeeId: "a", date, clockInAt: `${date}T06:00:00Z`, status: "Present" },
    { employeeId: "a", date, clockInAt: `${date}T06:00:00Z`, status: "Present" },
    { employeeId: "b", date, clockInAt: `${date}T16:00:00Z`, status: "Present" },
    { employeeId: "future", date, clockInAt: `${date}T06:00:00Z`, status: "Present" },
  ];
  const input = {
    date,
    now: new Date(`${date}T12:00:00Z`),
    people,
    records,
    leave: [{ employeeId: "b", startDate: date, endDate: date }],
    pendingVisits: [],
  };
  assert.deepEqual(attendanceToday(input), { date, headcount: 2, recorded: 1, onLeave: 1 });
  assert.equal(
    attendanceToday({ ...input, pendingVisits: [{ employeeId: "a", date }] }).recorded,
    0,
  );
});

test("dashboard drill-down names can be drawn from the same attendance and leave sets as the totals", () => {
  const date = "2026-09-14";
  const input = {
    date,
    now: new Date(`${date}T12:00:00Z`),
    people: ["a", "credit", "leave", "pending"].map((id) => ({ ...employee, id })),
    records: [
      { employeeId: "a", date, clockInAt: `${date}T06:00:00Z`, status: "Present" },
      { employeeId: "credit", date, clockInAt: null, status: "Present", creditedHours: 8 },
      { employeeId: "pending", date, clockInAt: `${date}T07:00:00Z`, status: "Present" },
    ],
    leave: [{ employeeId: "leave", startDate: date, endDate: date }],
    pendingVisits: [{ employeeId: "pending", date }],
  };
  const ids = attendanceTodayEmployeeIds(input);
  const totals = attendanceToday(input);
  assert.deepEqual([...ids.recorded].sort(), ["a", "credit"]);
  assert.deepEqual([...ids.onLeave], ["leave"]);
  assert.equal(ids.recorded.size, totals.recorded);
  assert.equal(ids.onLeave.size, totals.onLeave);
});
test("analytics excludes today and handles year boundaries", () => {
  assert.deepEqual(completedDateRange("2026-01-02", 3), ["2025-12-30", "2025-12-31", "2026-01-01"]);
});
test("expected hours honour holidays, leave and employment dates", () => {
  assert.equal(calculateAttendanceAnalytics(base)[0]?.expected, 8);
  for (const locationId of [null, "office"])
    assert.equal(
      calculateAttendanceAnalytics({ ...base, holidays: [{ date: base.dates[0]!, locationId }] })[0]
        ?.expected,
      0,
    );
  assert.equal(
    calculateAttendanceAnalytics({
      ...base,
      holidays: [{ date: base.dates[0]!, locationId: "other" }],
    })[0]?.expected,
    8,
  );
  assert.equal(calculateAttendanceAnalytics({ ...base, dates: ["2026-09-13"] })[0]?.expected, 0);
  const leave = {
    employeeId: "a",
    startDate: base.dates[0]!,
    endDate: base.dates[0]!,
    isHalfDay: true,
  };
  assert.equal(calculateAttendanceAnalytics({ ...base, leave: [leave] })[0]?.expected, 4);
  assert.equal(
    calculateAttendanceAnalytics({ ...base, leave: [{ ...leave, isHalfDay: false }] })[0]?.expected,
    0,
  );
  for (const person of [
    { ...employee, startDate: "2026-09-15" },
    { ...employee, terminationDate: "2026-09-13" },
  ])
    assert.equal(calculateAttendanceAnalytics({ ...base, employees: [person] })[0]?.expected, 0);
});

test("a public holiday credits its configured hours toward weekly attendance", () => {
  const day = calculateAttendanceAnalytics({
    ...base,
    holidays: [{ date: base.dates[0]!, locationId: null, creditedHours: "9" }],
  })[0]!;
  assert.equal(day.expected, 0);
  assert.equal(day.attendanceTarget, 9);
  assert.equal(day.attendanceCredit, 9);
  assert.equal(day.missing, 0);
});
test("only closed valid attendance counts; missing and provisional records remain distinct", () => {
  const record = {
    employeeId: "a",
    date: base.dates[0]!,
    clockInAt: "2026-09-14T08:00:00Z",
    clockOutAt: "2026-09-14T16:00:00Z",
    calculatedHours: "8",
    status: "Present",
  };
  assert.equal(calculateAttendanceAnalytics({ ...base, records: [record] })[0]?.worked, 8);
  assert.equal(calculateAttendanceAnalytics(base)[0]?.missing, 1);
  for (const invalid of [
    { ...record, clockOutAt: null },
    { ...record, status: "Correction Pending" },
    { ...record, calculatedHours: "NaN" },
    { ...record, calculatedHours: "-1" },
    { ...record, calculatedHours: "25" },
  ]) {
    const day = calculateAttendanceAnalytics({ ...base, records: [invalid] })[0]!;
    assert.equal(day.worked, 0);
    assert.equal(day.review, 1);
    assert.equal(day.missing, 0);
  }
  const pending = calculateAttendanceAnalytics({
    ...base,
    records: [record],
    pendingVisits: [{ employeeId: "a", date: base.dates[0]! }],
  })[0]!;
  assert.equal(pending.worked, 0);
  assert.equal(pending.review, 1);
});
