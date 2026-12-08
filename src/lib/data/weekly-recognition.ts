import { attendanceWeekStart, WEEKLY_ATTENDANCE_GOAL_HOURS } from "./weekly-goal-message.ts";
import { approvedLeaveFraction, type ApprovedLeaveDates } from "./approved-leave.ts";

export const RECOGNITION_MINUTES = 40 * 60;
export const RECOGNITION_MS_PER_MINUTE = 60_000;
export const LEADERBOARD_PERIODS = ["week", "month", "year"] as const;
export const LEADERBOARD_MONTH_PATTERN = /^(?:19|20)\d{2}-(?:0[1-9]|1[0-2])$/;
export type LeaderboardPeriod = (typeof LEADERBOARD_PERIODS)[number];
export type RecognitionAward = "star" | "trophy";
export type RecognitionDay = {
  date: string;
  durationMs: number;
  officeDurationMs: number;
  paidLeaveDurationMs?: number;
};
export type LeaderboardPersonTotal = {
  name: string;
  minutes: number;
  durationMs: number;
  isYou: boolean;
  paidLeaveDurationMs?: number;
  profileId?: string;
};
export type LeaderboardEntry = LeaderboardPersonTotal & { rank: number };
export type LeaderboardPerson = {
  id: string;
  name: string;
  days: RecognitionDay[];
};
export type LeaderboardWindow = {
  start: string;
  end: string;
};
export type AttendanceLeaderboardSettings = {
  enabled: boolean;
  hiddenEmployeeIds: string[];
  revision: number;
};

/** Default off: no organisation publishes staff names before configuring visibility. */
export function readLeaderboardSettings(
  additional: Record<string, unknown> | undefined,
): AttendanceLeaderboardSettings {
  const value = additional?.["attendanceLeaderboard"];
  if (!value || typeof value !== "object")
    return { enabled: false, hiddenEmployeeIds: [], revision: 0 };
  const entry = value as Partial<AttendanceLeaderboardSettings>;
  return {
    enabled: entry.enabled === true && Array.isArray(entry.hiddenEmployeeIds),
    hiddenEmployeeIds: Array.isArray(entry.hiddenEmployeeIds)
      ? [...new Set(entry.hiddenEmployeeIds.filter((id) => typeof id === "string"))]
      : [],
    revision:
      typeof entry.revision === "number" &&
      Number.isSafeInteger(entry.revision) &&
      entry.revision >= 0
        ? entry.revision
        : 0,
  };
}

export function shiftRecognitionDate(date: string, offset: number): string {
  const day = new Date(`${date}T12:00:00Z`);
  day.setUTCDate(day.getUTCDate() + offset);
  return day.toISOString().slice(0, 10);
}

export function readLeaderboardStartDate(additional: Record<string, unknown> | undefined) {
  const value = additional?.["attendanceLeaderboardStartsOn"];
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  const date = new Date(`${value}T12:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
    ? value
    : undefined;
}

/** Show only comparable dates, and read the full workweeks behind the selected period. */
export function leaderboardCoverage(
  requested: LeaderboardWindow,
  today: string,
  startsOn?: string,
) {
  const through = requested.end < today ? requested.end : today;
  if (startsOn && startsOn > through) return { window: requested, evidence: null };
  const start = startsOn && startsOn > requested.start ? startsOn : requested.start;
  const weekStart = attendanceWeekStart(start, 0);
  const weekEnd = shiftRecognitionDate(attendanceWeekStart(through, 0), 4);
  const evidenceStart = startsOn && startsOn > weekStart ? startsOn : weekStart;
  const evidenceEnd = weekEnd < today ? weekEnd : today;
  return {
    window: { start, end: requested.end },
    evidence: { start: evidenceStart, end: evidenceEnd > through ? evidenceEnd : through },
  };
}

export function recognitionWindows(today: string, weekStartDay: number) {
  const start = attendanceWeekStart(today, weekStartDay);
  return {
    last: { start: shiftRecognitionDate(start, -7), end: shiftRecognitionDate(start, -1) },
    current: { start, end: shiftRecognitionDate(start, 6) },
  };
}

export function leaderboardWindow(
  today: string,
  period: LeaderboardPeriod,
  selectedMonth?: string,
): LeaderboardWindow {
  switch (period) {
    case "week": {
      // The office ranking runs Sunday to Thursday regardless of payroll or award settings.
      const start = attendanceWeekStart(today, 0);
      return { start, end: shiftRecognitionDate(start, 4) };
    }
    case "month": {
      const currentMonth = today.slice(0, 7);
      const month = selectedMonth ?? currentMonth;
      if (!LEADERBOARD_MONTH_PATTERN.test(month) || month > currentMonth)
        throw new Error("Choose the current month or an earlier month.");
      const start = `${month}-01`;
      const end = shiftRecognitionDate(`${shiftLeaderboardMonth(month, 1)}-01`, -1);
      return { start, end };
    }
    case "year":
      return { start: `${today.slice(0, 4)}-01-01`, end: today };
  }
}

export function shiftLeaderboardMonth(month: string, offset: number) {
  const date = new Date(`${month}-01T12:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() + offset);
  return date.toISOString().slice(0, 7);
}

export function recognitionAward(minutes: number): RecognitionAward | null {
  if (minutes >= WEEKLY_ATTENDANCE_GOAL_HOURS * 60) return "trophy";
  return minutes > RECOGNITION_MINUTES ? "star" : null;
}

/** Preserve timestamp precision across the whole period, including for ties and awards. */
export function recognitionTotalMs(days: readonly RecognitionDay[], start: string, end: string) {
  return days.reduce(
    (sum, day) => (day.date >= start && day.date <= end ? sum + day.durationMs : sum),
    0,
  );
}

export function hasVerifiedOfficeAttendance(
  days: readonly RecognitionDay[],
  window: LeaderboardWindow,
) {
  return days.some(
    (day) => day.officeDurationMs > 0 && day.date >= window.start && day.date <= window.end,
  );
}

type RecognitionLeave = ApprovedLeaveDates & { policyType?: string | null };

function recognitionLeaveType(leave: RecognitionLeave) {
  const type = leave.policySnapshot?.type ?? leave.policyType ?? leave.policySnapshot?.name;
  return typeof type === "string" ? type.trim() : "";
}

/** Maternity is an absence for recognition, even if an imported row was marked half-day. */
export function recognitionHasMaternityLeave(leave: readonly RecognitionLeave[], date: string) {
  return leave.some(
    (row) =>
      /^maternity(?:\s+leave)?$/i.test(recognitionLeaveType(row)) &&
      approvedLeaveFraction([row], date) > 0,
  );
}

/** Only paid annual leave earns scheduled-hour recognition. Other leave is never ranked. */
export function recognitionPaidLeaveMs(input: {
  date: string;
  through: string;
  workingDays: readonly number[];
  dailyHours: number;
  holiday: boolean;
  leave: readonly RecognitionLeave[];
}) {
  if (
    input.date > input.through ||
    input.holiday ||
    recognitionHasMaternityLeave(input.leave, input.date) ||
    !Number.isFinite(input.dailyHours) ||
    input.dailyHours <= 0 ||
    !input.workingDays.includes(new Date(`${input.date}T12:00:00Z`).getUTCDay())
  )
    return 0;

  let paid = 0;
  let unpaid = 0;
  for (const leave of input.leave) {
    const covered = approvedLeaveFraction([leave], input.date);
    if (covered === 0) continue;
    const snapshot = leave.policySnapshot;
    const unpaidForDate = snapshot?.specialRequest?.unpaidByDate?.find(
      ({ date }) => date === input.date,
    )?.days;
    const unpaidFraction = snapshot?.specialRequest
      ? Math.min(covered, Math.max(0, Number(unpaidForDate) || 0))
      : snapshot?.isPaid === false || snapshot?.type === "Unpaid"
        ? covered
        : 0;
    if (/^annual(?:\s+leave)?$/i.test(recognitionLeaveType(leave))) {
      paid += covered - unpaidFraction;
    }
    unpaid += unpaidFraction;
  }
  return Math.round(
    Math.min(paid, Math.max(0, 1 - unpaid)) * input.dailyHours * 60 * RECOGNITION_MS_PER_MINUTE,
  );
}

export function rankAttendanceLeaderboard(
  window: LeaderboardWindow,
  people: readonly LeaderboardPerson[],
  viewer: { id: string; hr: boolean },
) {
  const totals = people.map(({ days, ...person }) => {
    const weeksWithOffice = new Set<string>();
    for (const day of days) {
      if (day.officeDurationMs <= 0) continue;
      const sunday = attendanceWeekStart(day.date, 0);
      if (day.date <= shiftRecognitionDate(sunday, 4)) weeksWithOffice.add(sunday);
    }
    let paidLeaveDurationMs = 0;
    let recordedLeaveDurationMs = 0;
    for (const day of days) {
      if (day.date < window.start || day.date > window.end || !day.paidLeaveDurationMs) continue;
      recordedLeaveDurationMs += day.paidLeaveDurationMs;
      const sunday = attendanceWeekStart(day.date, 0);
      if (day.date <= shiftRecognitionDate(sunday, 4) && weeksWithOffice.has(sunday))
        paidLeaveDurationMs += day.paidLeaveDurationMs;
    }
    return {
      ...person,
      paidLeaveDurationMs,
      recordedLeaveDurationMs,
      durationMs: recognitionTotalMs(days, window.start, window.end) + paidLeaveDurationMs,
      verifiedOffice: hasVerifiedOfficeAttendance(days, window),
    };
  });
  const display = ({
    id,
    name,
    durationMs,
    paidLeaveDurationMs,
  }: (typeof totals)[number]): LeaderboardPersonTotal => ({
    name: viewer.hr ? name : leaderboardDisplayName(name),
    durationMs,
    minutes: Math.round(durationMs / RECOGNITION_MS_PER_MINUTE),
    isYou: id === viewer.id,
    ...(id === viewer.id && paidLeaveDurationMs > 0 ? { paidLeaveDurationMs } : {}),
    ...(viewer.hr ? { profileId: id } : {}),
  });
  const ranked = totals
    .filter(({ verifiedOffice, durationMs }) => verifiedOffice && durationMs > 0)
    .sort(
      (a, b) =>
        b.durationMs - a.durationMs || a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
    );
  const unranked = totals
    .filter(
      ({ verifiedOffice, recordedLeaveDurationMs }) =>
        !verifiedOffice && recordedLeaveDurationMs > 0,
    )
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
    .map((person) =>
      display({
        ...person,
        durationMs: person.recordedLeaveDurationMs,
        paidLeaveDurationMs: person.recordedLeaveDurationMs,
      }),
    );
  let rank = 1;
  const entries = ranked.map((person, index): LeaderboardEntry => {
    if (index > 0 && person.durationMs !== ranked[index - 1]?.durationMs) rank = index + 1;
    return { ...display(person), rank };
  });
  return {
    ...window,
    entries: viewer.hr ? entries : entries.filter((row) => row.rank <= 3),
    own: entries.find((row) => row.isYou) ?? null,
    ownUnranked: unranked.find((row) => row.isYou) ?? null,
    unranked: unranked.filter((row) => !row.isYou),
  };
}

export function leaderboardDisplayName(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const first = words[0] ?? "Staff member";
  const lastInitial = [...(words.at(-1) ?? "")][0];
  return words.length > 1 && lastInitial ? `${first} ${lastInitial}.` : first;
}

export type RecognitionInterval = readonly [startMs: number, endMs: number];

/** Recognition uses the verified return when available; pay still uses the approved request. */
export function recognitionPersonalInterval(
  start: number,
  scheduledEnd: number,
  verifiedReturn: number | undefined,
  asOf: number,
): RecognitionInterval | null {
  if (!Number.isFinite(start) || !Number.isFinite(scheduledEnd) || scheduledEnd <= start)
    return null;
  const end =
    verifiedReturn !== undefined &&
    Number.isFinite(verifiedReturn) &&
    verifiedReturn > start &&
    verifiedReturn <= asOf
      ? verifiedReturn
      : scheduledEnd;
  return [start, end];
}

/** Today's verified clock-in can run to the same as-of time as Weekly attendance.
 * An older missing clock-out cannot be used to infer an end time. */
export function recognitionOfficeInterval(
  start: string,
  end: string | null,
  asOf: number,
  liveToday: boolean,
): RecognitionInterval | null {
  const clockIn = Date.parse(start);
  const clockOut = end ? Date.parse(end) : Number.NaN;
  const effectiveEnd = liveToday ? (end ? Math.min(clockOut, asOf) : asOf) : clockOut;
  return Number.isFinite(clockIn) &&
    Number.isFinite(effectiveEnd) &&
    effectiveEnd <= asOf &&
    effectiveEnd > clockIn &&
    effectiveEnd - clockIn <= 24 * 60 * RECOGNITION_MS_PER_MINUTE
    ? [clockIn, effectiveEnd]
    : null;
}

/** Union office and visit evidence first, then subtract personal time once. */
export function recognitionDayMs(
  work: readonly RecognitionInterval[],
  personal: readonly RecognitionInterval[],
  asOf: number,
) {
  const merge = (intervals: readonly RecognitionInterval[]) => {
    const sorted = intervals
      .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end > start)
      .sort(([a], [b]) => a - b);
    const merged: [number, number][] = [];
    for (const [start, end] of sorted) {
      const last = merged.at(-1);
      if (last && last[1] >= start) last[1] = Math.max(last[1], end);
      else merged.push([start, end]);
    }
    return merged;
  };
  const away = merge(personal);
  let durationMs = 0;
  for (const [start, end] of merge(work.filter(([, end]) => end <= asOf))) {
    durationMs += end - start;
    for (const [awayStart, awayEnd] of away)
      durationMs -= Math.max(0, Math.min(end, awayEnd) - Math.max(start, awayStart));
  }
  return Math.min(24 * 60 * RECOGNITION_MS_PER_MINUTE, Math.max(0, durationMs));
}

/** Keep seconds visible so two different rankings don't both look rounded to the same minute. */
export function formatRecognitionDuration(durationMs: number): string {
  const seconds = Math.floor(durationMs / 1000);
  if (durationMs > 0 && seconds === 0) return "<1s";
  if (seconds < 60) return `${seconds}s`;
  const remainder = seconds % 60;
  const minutes = Math.floor(seconds / 60);
  const duration = formatRecognitionHours(minutes);
  return remainder ? `${duration} ${String(remainder).padStart(2, "0")}s` : duration;
}

export function formatRecognitionHours(minutes: number): string {
  const hours = new Intl.NumberFormat("en-GB").format(Math.floor(minutes / 60));
  const remainder = minutes % 60;
  return remainder ? `${hours}h ${String(remainder).padStart(2, "0")}m` : `${hours}h`;
}
