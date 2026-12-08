import type { AnalyticsDay } from "./workforce-analytics.ts";

export {
  STANDARD_WORKDAY_HOURS as WEEKLY_ATTENDANCE_DAY_HOURS,
  STANDARD_WORKWEEK_HOURS as WEEKLY_ATTENDANCE_GOAL_HOURS,
} from "./working-hours.ts";

export type WeeklyGoalState =
  "needs-review" | "new-week" | "behind" | "on-track" | "approved-time" | "goal-met" | "above-goal";

const leads: Record<WeeklyGoalState, readonly string[]> = {
  "needs-review": [
    "Let's make sure your time is counted.",
    "A day needs a closer look.",
    "Make sure every day is accounted for.",
    "Check your records before judging your pace.",
    "Your hours may not tell the full story yet.",
    "Check the day that's still unresolved.",
    "Give your attendance a quick check.",
    "Your weekly total isn't final yet.",
  ],
  "new-week": [
    "A fresh week. One day at a time.",
    "Start steady. The hours will add up.",
    "Here's to a steady week ahead.",
    "Take the week one workday at a time.",
    "Start with the day in front of you.",
    "New week, new chance to find your rhythm.",
    "Set a pace that works for you.",
    "A new week starts with your first recorded day.",
  ],
  behind: [
    "A little behind pace? Start with your records.",
    "Below pace for now. Check what’s been counted.",
    "Behind pace doesn’t mean the week is decided.",
    "Start with what’s recorded, then look ahead.",
    "Check the daily breakdown for any gaps.",
    "Below pace? See which days make up your total.",
    "Take a look at the days behind your total.",
    "Check your hours before deciding what’s next.",
  ],
  "on-track": [
    "Nice pace. Keep it up.",
    "A steady week is taking shape.",
    "You're building toward your goal. Keep going.",
    "A good rhythm makes for a strong week.",
    "You're keeping pace. One day at a time.",
    "Solid progress toward your {goal} goal.",
    "You've made a good start. Build on it.",
    "Keep this rhythm. You're on track.",
  ],
  "approved-time": [
    "Your approved time counts toward your goal.",
    "Your week includes approved time, too.",
    "Both work and approved time count here.",
    "Your approved time is already counted.",
    "See where approved time fits into your week.",
    "Approved time is part of this week's progress.",
    "Your total includes more than clocked hours.",
    "Your goal reflects work and eligible approved time.",
  ],
  "goal-met": [
    "You made it. Well done!",
    "That's your weekly goal in the books.",
    "A strong week. Take the win.",
    "You hit your target. Nice work!",
    "Goal complete. Well done this week.",
    "You reached your {goal} goal!",
    "That’s a milestone worth celebrating.",
    "Your weekly goal is complete. Enjoy the win.",
  ],
  "above-goal": [
    "Goal met. Every credited hour still counts.",
    "You reached your goal. Here’s your full total.",
    "Well done. Your weekly target is complete.",
    "You hit {goal}. See your full week at a glance.",
    "Nice work reaching your weekly goal.",
    "Your goal is complete. Take the win.",
    "You made it. Here’s where your week stands.",
    "Weekly target reached. Well done!",
  ],
};

const factualEndings = [
  "Your current total is {credited} of {goal} hours.",
  "This week's recorded total stands at {credited} hours.",
  "Your daily breakdown shows how the {credited} hours were built.",
  "Your target is {goal} hours; {credited} are accounted for so far.",
  "Your week-to-date total includes {credited} of {goal} hours.",
  "Recorded work and eligible approved time are kept distinguishable in the detail view.",
  "Your recorded work is {worked} hours; eligible approved time is counted separately.",
  "Open attendance to see the days behind this total.",
] as const;

function formatHours(value: number): string {
  const totalMinutes = Math.max(0, Math.round(value * 60));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes ? `${hours}h ${String(minutes).padStart(2, "0")}m` : `${hours}h`;
}

function dateOrdinal(date: string): number {
  return Math.floor(Date.parse(`${date}T12:00:00Z`) / 86_400_000);
}

export function attendanceWeekStart(date: string, startDay: number): string {
  const day = new Date(`${date}T12:00:00Z`);
  day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() - startDay + 7) % 7));
  return day.toISOString().slice(0, 10);
}

function personalOffset(identity: string): number {
  let hash = 0;
  for (const character of identity) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  return hash % 64;
}

/** A stable daily message: eight state-specific leads × eight factual endings = 64 variants. */
export function weeklyGoalMessage(input: {
  days: readonly AnalyticsDay[];
  today: string;
  goalHours: number;
  weekStartDay: number;
  workingDays?: readonly number[];
  dailyHours?: number;
  employeeId: string;
}) {
  const start = attendanceWeekStart(input.today, input.weekStartDay);
  const days = input.days.filter((day) => day.date >= start && day.date <= input.today);
  const worked = days.reduce((sum, day) => sum + day.worked, 0);
  // Attendance credit includes paid leave, remote work and approved duty. Actual
  // presence above the daily target must still count toward this weekly goal.
  const credited = days.reduce((sum, day) => sum + Math.max(day.worked, day.attendanceCredit), 0);
  const completedDays = days.filter((day) => day.date < input.today);
  const expectedToDate = completedDays.reduce((sum, day) => sum + day.attendanceTarget, 0);
  const problemDay = completedDays.find((day) => day.review > 0 || day.missing > 0);
  const remaining = Math.max(0, input.goalHours - credited);
  const remainingScheduledDays = input.workingDays
    ? Array.from({ length: 7 }, (_, offset) => {
        const date = new Date(`${start}T12:00:00Z`);
        date.setUTCDate(date.getUTCDate() + offset);
        return date;
      }).filter(
        (date) =>
          date.toISOString().slice(0, 10) > input.today &&
          input.workingDays!.includes(date.getUTCDay()),
      ).length
    : 0;
  const state: WeeklyGoalState = problemDay
    ? "needs-review"
    : credited > input.goalHours + 0.01
      ? "above-goal"
      : credited >= input.goalHours - 0.01
        ? "goal-met"
        : credited + 0.25 < expectedToDate
          ? "behind"
          : credited < 0.01
            ? "new-week"
            : credited > worked + 0.5
              ? "approved-time"
              : "on-track";
  // Lead changes daily; the second line changes every eight days. The same
  // complete message cannot recur within 64 calendar days for one state/user.
  const variant = (dateOrdinal(input.today) + personalOffset(input.employeeId)) % 64;
  const facts = {
    credited: formatHours(credited),
    worked: formatHours(worked),
    goal: formatHours(input.goalHours),
  };
  const fill = (copy: string) =>
    copy.replace(/\{(credited|worked|goal)\}/g, (_, key: keyof typeof facts) => facts[key]);
  return {
    state,
    startDate: start,
    creditedHours: Number(credited.toFixed(2)),
    workedHours: Number(worked.toFixed(2)),
    remainingHours: Number(remaining.toFixed(2)),
    remainingScheduledDays,
    paceGuidance:
      state === "behind" && remainingScheduledDays > 0
        ? `${formatHours(remaining)} remains across ${remainingScheduledDays} scheduled ${remainingScheduledDays === 1 ? "day" : "days"} after today - about ${formatHours(remaining / remainingScheduledDays)} per day.${input.dailyHours && remaining / remainingScheduledDays > input.dailyHours + 0.25 ? " This exceeds a normal day; check your records with HR rather than working extra without approval." : " This is a guide, not an overtime request."}`
        : null,
    goalHours: input.goalHours,
    problemDate: problemDay?.date,
    provisional: Boolean(problemDay),
    headline: fill(leads[state][variant % 8]!),
    detail: fill(factualEndings[Math.floor(variant / 8)]!),
  };
}
