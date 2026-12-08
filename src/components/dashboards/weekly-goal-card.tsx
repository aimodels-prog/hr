import { Link } from "@tanstack/react-router";
import { isGreenWorkday } from "@/lib/data/working-hours";
import {
  ArrowUpRight,
  CalendarDays,
  CircleAlert,
  Clock3,
  Target,
  TrendingUp,
  Trophy,
} from "lucide-react";
import { useId } from "react";
import type { WorkforceAnalytics } from "@/lib/data/workforce-analytics";
import {
  weeklyGoalMessage,
  WEEKLY_ATTENDANCE_DAY_HOURS,
  WEEKLY_ATTENDANCE_GOAL_HOURS,
} from "@/lib/data/weekly-goal-message";
import { publicHolidayOn, type CalendarHoliday } from "@/lib/data/public-holiday-calendar";

const displayHours = (value: number) => {
  const minutes = Math.max(0, Math.round(value * 60));
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours}h ${String(rest).padStart(2, "0")}m` : `${hours}h`;
};
const dateAtNoon = (date: string) => new Date(`${date}T12:00:00Z`);
const shortDate = (date: string) =>
  new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" }).format(
    dateAtNoon(date),
  );

function weekLabel(start: string, end: string) {
  const startYear = start.slice(0, 4);
  const endYear = end.slice(0, 4);
  if (startYear !== endYear)
    return `${shortDate(start)} ${startYear} – ${shortDate(end)} ${endYear}`;
  if (start.slice(0, 7) === end.slice(0, 7)) {
    return `${Number(start.slice(8))}–${shortDate(end)} ${endYear}`;
  }
  return `${shortDate(start)} – ${shortDate(end)} ${endYear}`;
}

export function WeeklyGoalCard({
  data,
  employeeId,
  holidays = [],
  employeeLocation,
}: {
  data: WorkforceAnalytics;
  employeeId: string;
  holidays?: readonly CalendarHoliday[];
  employeeLocation?: string | undefined;
}) {
  const ringId = useId();
  const goal = WEEKLY_ATTENDANCE_GOAL_HOURS;
  if (!data.attendanceTracked) return null;
  const weeklyDays = data.weeklyAttendanceDays ?? data.days;

  const progress = weeklyGoalMessage({
    days: weeklyDays,
    today: data.today.date,
    goalHours: goal,
    weekStartDay: data.weekStartDay ?? 1,
    ...(data.workingDays ? { workingDays: data.workingDays } : {}),
    dailyHours: WEEKLY_ATTENDANCE_DAY_HOURS,
    employeeId,
  });
  const percent = Math.max(0, Math.min(100, (progress.creditedHours / goal) * 100));
  const complete = progress.state === "goal-met" || progress.state === "above-goal";
  const needsReview = progress.state === "needs-review";
  const behind = progress.state === "behind";
  const approvedHours = Math.max(0, progress.creditedHours - progress.workedHours);
  const overGoal = Math.max(0, progress.creditedHours - goal);
  const weekDays = Array.from({ length: 7 }, (_, offset) => {
    const date = dateAtNoon(progress.startDate);
    date.setUTCDate(date.getUTCDate() + offset);
    const key = date.toISOString().slice(0, 10);
    return {
      date: key,
      weekday: new Intl.DateTimeFormat("en-GB", { weekday: "short", timeZone: "UTC" }).format(date),
      day: weeklyDays.find((entry) => entry.date === key),
      scheduled: data.workingDays ? data.workingDays.includes(date.getUTCDay()) : true,
    };
  });
  const status = complete
    ? "Goal reached"
    : needsReview
      ? "Needs a check"
      : behind
        ? "Behind pace"
        : progress.state === "approved-time"
          ? "Approved time included"
          : progress.state === "new-week"
            ? "New week"
            : "On track";
  const statusColor = complete
    ? "border-emerald-200/80 bg-emerald-100/70 text-emerald-900 dark:border-emerald-700/50 dark:bg-emerald-950/50 dark:text-emerald-200"
    : needsReview || behind
      ? "border-amber-200/80 bg-amber-100/70 text-amber-950 dark:border-amber-700/50 dark:bg-amber-950/50 dark:text-amber-200"
      : "border-sky-200/90 bg-sky-100/75 text-[#084776] dark:border-sky-700/50 dark:bg-sky-950/60 dark:text-sky-200";
  const StatusIcon = complete ? Trophy : needsReview ? CircleAlert : TrendingUp;
  const remainingPace = progress.remainingScheduledDays
    ? progress.remainingHours / progress.remainingScheduledDays
    : null;
  const guidance =
    needsReview && progress.problemDate
      ? `First day to check: ${shortDate(progress.problemDate)}.`
      : behind && remainingPace !== null
        ? remainingPace > WEEKLY_ATTENDANCE_DAY_HOURS + 0.25
          ? "The pace needed is higher than a normal workday. Check your records with HR."
          : `About ${displayHours(remainingPace)} per workday after today would get you there.`
        : null;
  const resultLabel = complete ? (overGoal > 0 ? "Above goal" : "Goal completed") : "Time to goal";
  const resultValue = complete
    ? overGoal > 0
      ? `+${displayHours(overGoal)}`
      : displayHours(progress.creditedHours)
    : displayHours(progress.remainingHours);

  return (
    <section
      aria-label="My weekly attendance goal"
      data-testid="weekly-goal-card"
      className="overflow-hidden rounded-2xl border border-[#c1d8ea] bg-linear-to-br from-[#edf6ff] via-[#f3f8fd] to-[#eaf5f4] shadow-[0_18px_40px_-29px_#10549280] dark:border-[#345776] dark:from-[#162d48] dark:via-[#152a41] dark:to-[#153438]"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 pt-4 pb-3 sm:px-5">
        <div className="flex items-center gap-2.5">
          <span className="grid size-9 place-items-center rounded-xl bg-[#d8eafd] text-[#07558a] dark:bg-[#204868] dark:text-sky-200">
            <Target className="size-[18px]" aria-hidden="true" />
          </span>
          <h2 className="font-display text-base font-bold tracking-tight sm:text-lg">
            Weekly attendance
          </h2>
        </div>
        <span className="inline-flex items-center gap-1.5 rounded-full border border-[#cbdff0] bg-white/55 px-2.5 py-1 text-[11px] font-medium text-[#365979] tabular-nums dark:border-[#355975] dark:bg-black/10 dark:text-sky-100">
          <CalendarDays className="size-3.5" aria-hidden="true" />
          {weekLabel(progress.startDate, weekDays[6]!.date)}
        </span>
      </div>

      <div className="grid gap-4 px-4 pb-4 sm:px-5 md:grid-cols-[minmax(13.5rem,0.73fr)_minmax(0,2fr)] md:gap-6">
        <div
          className={`relative isolate grid min-h-44 place-items-center overflow-hidden rounded-xl bg-linear-to-br p-2.5 text-white md:min-h-48 ${complete ? "from-[#073d50] via-[#05605b] to-[#08786a]" : "from-[#082b53] via-[#084b80] to-[#116ba4]"}`}
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={goal}
          aria-valuenow={Math.max(0, Math.min(goal, progress.creditedHours))}
          aria-valuetext={`${displayHours(progress.creditedHours)} credited of a ${displayHours(goal)} weekly goal`}
          aria-label="Weekly goal progress"
        >
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 -z-10 bg-[radial-gradient(ellipse_at_50%_115%,#8ae9db40,transparent_65%)]"
          />
          <div
            aria-hidden="true"
            className="pointer-events-none absolute -right-16 -bottom-32 -z-10 size-72 rounded-full border border-white/15 shadow-[0_0_0_22px_#ffffff0c,0_0_0_48px_#ffffff09]"
          />
          <div className="relative grid size-40 place-items-center md:size-44">
            <svg viewBox="0 0 180 180" className="absolute inset-0 size-full" aria-hidden="true">
              <defs>
                <linearGradient id={ringId} x1="0" y1="0" x2="1" y2="1">
                  <stop stopColor={complete ? "#bbf7d0" : "#b9ebff"} />
                  <stop offset="1" stopColor={complete ? "#4de1ae" : "#65e3e6"} />
                </linearGradient>
              </defs>
              <circle
                cx="90"
                cy="90"
                r="85"
                fill="none"
                stroke="white"
                strokeOpacity=".35"
                strokeWidth="1"
                strokeDasharray="1 5"
              />
              <circle
                cx="90"
                cy="90"
                r="73"
                fill="#071f39"
                fillOpacity=".27"
                stroke="white"
                strokeOpacity=".19"
                strokeWidth="8"
              />
              {percent > 0 && (
                <circle
                  cx="90"
                  cy="90"
                  r="73"
                  pathLength="100"
                  fill="none"
                  stroke={`url(#${ringId})`}
                  strokeWidth="8"
                  strokeLinecap="round"
                  strokeDasharray="100"
                  strokeDashoffset={100 - percent}
                  transform="rotate(-90 90 90)"
                  className="motion-safe:transition-[stroke-dashoffset] motion-safe:duration-700 motion-safe:ease-out"
                />
              )}
            </svg>
            <div className="z-10 flex flex-col items-center gap-1 text-center">
              {complete && <Trophy className="size-[17px] text-emerald-100" aria-hidden="true" />}
              <strong className="font-display text-[1.72rem] leading-none font-bold tracking-tight tabular-nums md:text-[1.9rem]">
                {displayHours(progress.creditedHours)}
              </strong>
              <span className="text-[11px] font-medium text-sky-100">
                of your {displayHours(goal)} goal
              </span>
            </div>
          </div>
        </div>

        <div className="grid min-w-0 content-center gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(9rem,12.5rem)] lg:items-center lg:gap-5">
          <div className="min-w-0 px-0.5">
            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-semibold ${statusColor}`}
            >
              <StatusIcon className="size-3.5" aria-hidden="true" />
              {status}
            </span>
            <p className="mt-2.5 max-w-[30ch] font-display text-xl leading-[1.18] font-bold tracking-[-0.025em] text-foreground xl:text-[1.7rem]">
              {progress.headline}
            </p>
            {guidance && (
              <p className="mt-2 max-w-[52ch] text-xs leading-relaxed text-muted-foreground">
                {guidance}
              </p>
            )}
            <dl className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-xs">
              <div className="flex items-baseline gap-1.5">
                <dt className="text-muted-foreground">Recorded work</dt>
                <dd className="font-bold text-foreground tabular-nums">
                  {displayHours(progress.workedHours)}
                </dd>
              </div>
              {approvedHours > 0.01 && (
                <div className="flex items-baseline gap-1.5">
                  <dt className="text-muted-foreground">Approved time</dt>
                  <dd className="font-bold text-foreground tabular-nums">
                    {displayHours(approvedHours)}
                  </dd>
                </div>
              )}
            </dl>
            {needsReview && progress.problemDate ? (
              <Link
                to="/staff/me/attendance"
                search={{ correct: progress.problemDate }}
                className="mt-3.5 inline-flex min-h-8 items-center gap-1.5 rounded-lg bg-[#0b578f] px-3 text-xs font-semibold text-white transition-colors hover:bg-[#084476] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
              >
                Review day <ArrowUpRight className="size-3.5" aria-hidden="true" />
              </Link>
            ) : (
              <Link
                to="/staff/me/attendance"
                className="mt-3.5 inline-flex min-h-8 items-center gap-1.5 rounded-lg border border-[#b9d4ea] bg-white/65 px-3 text-xs font-semibold text-[#084b7c] transition-colors hover:bg-sky-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary dark:border-[#416780] dark:bg-[#183954] dark:text-sky-100 dark:hover:bg-[#214967]"
              >
                View attendance <ArrowUpRight className="size-3.5" aria-hidden="true" />
              </Link>
            )}
          </div>

          <div
            className={`flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border px-3 py-2.5 lg:grid lg:gap-2 lg:px-4 lg:py-3.5 ${complete ? "border-emerald-200 bg-emerald-50/75 dark:border-emerald-700/60 dark:bg-emerald-950/35" : "border-[#c8dfee] bg-[#e4f1fc]/70 dark:border-[#375c77] dark:bg-[#193950]"}`}
          >
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-muted-foreground">
              {complete ? (
                <Trophy
                  className="size-3.5 text-emerald-700 dark:text-emerald-200"
                  aria-hidden="true"
                />
              ) : (
                <Clock3 className="size-3.5 text-primary" aria-hidden="true" />
              )}
              {resultLabel}
            </span>
            <strong className="ml-auto font-display text-xl leading-none font-bold tracking-tight text-foreground tabular-nums lg:ml-0 lg:text-[1.85rem]">
              {resultValue}
            </strong>
            {needsReview && (
              <span className="basis-full text-[11px] font-medium text-amber-800 dark:text-amber-200">
                Provisional estimate
              </span>
            )}
            {!needsReview && !complete && progress.remainingScheduledDays > 0 && (
              <span className="basis-full text-[11px] text-muted-foreground">
                {progress.remainingScheduledDays}{" "}
                {progress.remainingScheduledDays === 1 ? "workday" : "workdays"} after today
              </span>
            )}
          </div>
        </div>
      </div>

      <div className="border-t border-[#cbdfef] bg-[#dbeaf6]/50 px-4 py-3 dark:border-[#365b79] dark:bg-[#10263a]/50 sm:px-5">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-1">
          <h3 className="text-xs font-semibold text-foreground">Daily breakdown</h3>
          <span className="text-[11px] text-muted-foreground">
            {WEEKLY_ATTENDANCE_DAY_HOURS}h per full workday
          </span>
        </div>
        <ul
          className="grid grid-cols-4 gap-1.5 sm:grid-cols-7 sm:gap-2"
          aria-label="This week's daily hours"
        >
          {weekDays.map(({ date, weekday, day, scheduled }) => {
            const future = date > data.today.date;
            const today = date === data.today.date;
            const holiday = publicHolidayOn(holidays, date, employeeLocation);
            const credited = day ? Math.max(day.worked, day.attendanceCredit) : 0;
            const review = !future && Boolean(day && (day.review > 0 || day.missing > 0));
            const target =
              (data.weeklyAttendanceDays ? day?.attendanceTarget : undefined) ||
              WEEKLY_ATTENDANCE_DAY_HOURS;
            const dailyPercent = Math.min(100, (credited / target) * 100);
            const label = review
              ? "Review"
              : credited > 0 && !future
                ? displayHours(credited)
                : holiday
                  ? "Public holiday"
                  : scheduled
                    ? future
                      ? "Upcoming"
                      : "—"
                    : "Day off";
            return (
              <li
                key={date}
                aria-current={today ? "date" : undefined}
                title={holiday?.name}
                className={`min-w-0 rounded-lg border px-1.5 py-1.5 sm:px-2.5 ${today ? "border-[#78b4e0] bg-[#ecf7ff] dark:border-sky-500/75 dark:bg-[#1f4564]" : "border-[#d1e1ef] bg-white/55 dark:border-[#31506b] dark:bg-white/5"}`}
              >
                <div className="flex items-center justify-between gap-1 text-[10px] font-medium text-muted-foreground sm:text-[11px]">
                  <time dateTime={date} className={today ? "font-bold text-foreground" : undefined}>
                    {weekday} {Number(date.slice(8))}
                  </time>
                  {today && (
                    <span
                      className="size-1.5 shrink-0 rounded-full bg-[#156eaa] dark:bg-sky-300"
                      aria-hidden="true"
                    />
                  )}
                </div>
                <div
                  className={`my-1.5 h-1 overflow-hidden rounded-full ${review ? "bg-amber-200 dark:bg-amber-900/70" : "bg-[#d1e2f0] dark:bg-[#314d67]"}`}
                  aria-hidden="true"
                >
                  <div
                    className={`h-full rounded-full ${review ? "bg-amber-600 dark:bg-amber-400" : isGreenWorkday(credited, target) ? "bg-emerald-600 dark:bg-emerald-400" : "bg-[#217eb7] dark:bg-sky-400"}`}
                    style={{ width: `${future ? 0 : dailyPercent}%` }}
                  />
                </div>
                <span
                  className={`block text-[11px] leading-tight font-semibold tabular-nums ${review ? "text-amber-800 dark:text-amber-200" : future || !credited ? "text-muted-foreground" : "text-foreground"}`}
                >
                  {label}
                </span>
                {holiday && label !== "Public holiday" && (
                  <span className="block text-[10px] font-medium text-primary">Public holiday</span>
                )}
              </li>
            );
          })}
        </ul>
      </div>
    </section>
  );
}
