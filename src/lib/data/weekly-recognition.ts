import { attendanceWeekStart, WEEKLY_ATTENDANCE_GOAL_HOURS } from "./weekly-goal-message.ts";
import {
  approvedLeaveFraction,
  approvedPaidLeaveFraction,
  isScheduledCreditDay,
  type ApprovedLeaveDates,
} from "./approved-leave.ts";
import { STANDARD_WORKDAY_HOURS } from "./working-hours.ts";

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
};
export type LeaderboardPersonTotal = {
  name: string;
  minutes: number;
  durationMs: number;
  isYou: boolean;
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

/** Show only comparable dates and never read beyond today. */
export function leaderboardCoverage(
  requested: LeaderboardWindow,
  today: string,
  startsOn?: string,
) {
  const through = requested.end < today ? requested.end : today;
  if (startsOn && startsOn > through) return { window: requested, evidence: null };
  const start = startsOn && startsOn > requested.start ? startsOn : requested.start;
  return {
    window: { start, end: requested.end },
    evidence: { start, end: through },
  };
}

export function recognitionWindows(today: string) {
  return {
    last: leaderboardWindow(shiftRecognitionDate(today, -7), "week"),
    current: leaderboardWindow(today, "week"),
  };
}

export function leaderboardWindow(
  today: string,
  period: LeaderboardPeriod,
  selectedMonth?: string,
): LeaderboardWindow {
  switch (period) {
    case "week": {
      // Team ranking and personal recognition use the same Sunday–Thursday office week.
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

type RecognitionLeave = ApprovedLeaveDates;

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

/** Paid leave belongs in personal credited totals, never in the ranking. */
export function recognitionPaidLeaveMs(input: {
  date: string;
  through: string;
  workingDays: readonly number[];
  holiday: boolean;
  leave: readonly RecognitionLeave[];
}) {
  if (!isScheduledCreditDay(input.date, input.through, input.workingDays, input.holiday)) return 0;
  return Math.round(
    approvedPaidLeaveFraction(input.leave, input.date) *
      STANDARD_WORKDAY_HOURS *
      60 *
      RECOGNITION_MS_PER_MINUTE,
  );
}

export type CreditedAttendance = {
  workMs: number;
  paidLeaveMs: number;
  otherCreditMs: number;
  totalMs: number;
};

export function creditedAttendanceDay(input: {
  verifiedWorkMs: number;
  approvedOffsiteWorkMs: number;
  paidLeaveMs: number;
  paidPersonalMs: number;
  holidayMs: number;
}): CreditedAttendance {
  const target = STANDARD_WORKDAY_HOURS * 60 * RECOGNITION_MS_PER_MINUTE;
  // Remote/travel approvals cover scheduled hours; they do not stack over clocked work.
  const workMs = Math.max(input.verifiedWorkMs, input.approvedOffsiteWorkMs);
  const paidLeaveMs = Math.min(input.paidLeaveMs, Math.max(0, target - workMs));
  const otherCreditMs = Math.max(
    Math.min(input.paidPersonalMs, Math.max(0, target - workMs - paidLeaveMs)),
    Math.max(0, input.holidayMs - workMs - paidLeaveMs),
  );
  return { workMs, paidLeaveMs, otherCreditMs, totalMs: workMs + paidLeaveMs + otherCreditMs };
}

/** Full/partial programme approvals record a daily amount, not punch intervals. */
export function approvedProgrammeDurationMs(input: {
  eligible: boolean;
  approvedHours: readonly number[];
  leaveFraction: number;
  personalMs: number;
}): number {
  if (!input.eligible) return 0;
  const scheduledHours = STANDARD_WORKDAY_HOURS * Math.max(0, 1 - input.leaveFraction);
  const programmeHours = Math.max(0, ...input.approvedHours.filter(Number.isFinite));
  return Math.max(
    0,
    Math.min(scheduledHours, programmeHours) * 60 * RECOGNITION_MS_PER_MINUTE - input.personalMs,
  );
}

export function rankAttendanceLeaderboard(
  window: LeaderboardWindow,
  people: readonly LeaderboardPerson[],
  viewer: { id: string; hr: boolean; period: LeaderboardPeriod },
) {
  const totals = people.map(({ days, ...person }) => {
    const verifiedOffice = hasVerifiedOfficeAttendance(days, window);
    const verifiedWorkDurationMs = verifiedOffice
      ? recognitionTotalMs(days, window.start, window.end)
      : 0;
    return {
      ...person,
      durationMs: verifiedWorkDurationMs,
    };
  });
  const display = ({ id, name, durationMs }: (typeof totals)[number]): LeaderboardPersonTotal => ({
    name: viewer.hr ? name : leaderboardDisplayName(name),
    durationMs,
    minutes: Math.round(durationMs / RECOGNITION_MS_PER_MINUTE),
    isYou: id === viewer.id,
    ...(viewer.hr ? { profileId: id } : {}),
  });
  const ranked = totals
    .filter(({ durationMs }) => durationMs > 0)
    .sort(
      (a, b) =>
        b.durationMs - a.durationMs || a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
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
