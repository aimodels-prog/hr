import { useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ChevronLeft, ChevronRight, Clock3, Star, Trophy } from "lucide-react";
import { useCurrentUser } from "@/lib/auth";
import { getWeeklyRecognitionFn } from "@/lib/server-functions/weekly-recognition.server";
import { AttendanceLeaderboardSettings } from "./attendance-leaderboard-settings";
import {
  formatRecognitionDuration,
  LEADERBOARD_MONTH_PATTERN,
  LEADERBOARD_PERIODS,
  RECOGNITION_MINUTES,
  RECOGNITION_MS_PER_MINUTE,
  shiftLeaderboardMonth,
  type LeaderboardEntry,
  type LeaderboardPersonTotal,
  type LeaderboardPeriod,
  type LeaderboardWindow,
  type RecognitionAward,
} from "@/lib/data/weekly-recognition";

function useRecognition(
  scope: "team" | "self",
  period: LeaderboardPeriod = "week",
  month?: string,
) {
  const user = useCurrentUser();
  return useQuery({
    queryKey: [
      "attendance-recognition",
      scope,
      period,
      month,
      user.id,
      user.workspaceEmail,
      user.activeRole,
    ],
    queryFn: () =>
      getWeeklyRecognitionFn({
        data: {
          scope,
          period,
          ...(month ? { month } : {}),
          actorId: user.id,
          ...(user.workspaceEmail ? { actorEmail: user.workspaceEmail } : {}),
          activeRole: user.activeRole,
        },
      }),
    enabled: Boolean(user.currentEmployee) && typeof window !== "undefined",
    staleTime: 60_000,
    refetchInterval: 60_000,
    ...(scope === "team" ? { placeholderData: keepPreviousData } : {}),
  });
}

function AwardIcon({ award, className }: { award: RecognitionAward; className: string }) {
  return award === "trophy" ? (
    <Trophy aria-hidden="true" className={className} />
  ) : (
    <Star aria-hidden="true" className={className} />
  );
}

export function PersonalWeeklyAward() {
  const { data } = useRecognition("self");
  if (data?.scope !== "self" || !data.last.award) return null;
  const { award, durationMs } = data.last;
  return (
    <span
      data-testid="personal-weekly-award"
      className="inline-flex max-w-full items-center gap-2 rounded-full border border-[#eabc64] bg-gradient-to-r from-[#fff0bf] to-[#fff8e7] py-1 pl-1 pr-3 text-[#643905] shadow-sm dark:border-amber-800 dark:from-amber-950 dark:to-stone-900 dark:text-amber-100"
    >
      <span className="grid size-8 shrink-0 place-items-center rounded-full bg-[#835009] text-white">
        <AwardIcon award={award} className="size-4" />
      </span>
      <span className="text-xs font-semibold">
        {award === "trophy" ? "45h milestone" : "Over 40h"}
        <span className="block font-normal">{formatRecognitionDuration(durationMs)} last week</span>
      </span>
    </span>
  );
}

const titles = { week: "This week", month: "Month", year: "Year" } as const;
const names = { week: "Weekly", month: "Monthly", year: "Yearly" } as const;
const noonUtc = (date: string) => new Date(`${date}T12:00:00Z`);
const shortDate = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
});
function windowLabel(period: LeaderboardPeriod, window: LeaderboardWindow) {
  const range = `${shortDate.format(noonUtc(window.start))} – ${shortDate.format(noonUtc(window.end))} ${window.end.slice(0, 4)}`;
  return period === "year" ? `${range} · year to date` : range;
}

function LeaderboardName({ entry }: { entry: LeaderboardPersonTotal }) {
  if (!entry.profileId) return <span className="min-w-0 break-words">{entry.name}</span>;
  return (
    <Link
      to="/staff/employees/$employeeId"
      params={{ employeeId: entry.profileId }}
      hash="attendance"
      aria-label={`View attendance for ${entry.name}`}
      className="inline-flex min-w-0 items-center gap-1 rounded-sm underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-primary"
    >
      <span className="break-words">{entry.name}</span>
      <ChevronRight aria-hidden="true" className="size-4 shrink-0 opacity-70" />
    </Link>
  );
}

function RankRow({ entry }: { entry: LeaderboardEntry }) {
  return (
    <li className="grid min-h-10 grid-cols-[2rem_minmax(0,1fr)_auto] items-center gap-1.5 px-2 py-2 text-sm sm:gap-3">
      <span className="text-xs font-semibold text-muted-foreground tabular-nums">
        #{entry.rank}
      </span>
      <LeaderboardName entry={entry} />
      <span className="font-semibold tabular-nums">
        {formatRecognitionDuration(entry.durationMs)}
      </span>
    </li>
  );
}

export function AttendanceLeaderboard() {
  const { activeRole } = useCurrentUser();
  const [period, setPeriod] = useState<LeaderboardPeriod>("week");
  const [view, setView] = useState<"office" | "credited">("office");
  const [month, setMonth] = useState<string>();
  const query = useRecognition("team", period, period === "month" ? month : undefined);
  const team = query.data?.scope === "team" ? query.data : undefined;
  const result = query.isPlaceholderData ? undefined : team?.leaderboard;
  const credited = result ? team?.credited : undefined;
  const creditedThrough = result ? team?.through : undefined;
  const shownWindow = view === "credited" && result ? team?.creditedWindow : result;
  const monthValue = month ?? team?.currentMonth;
  const currentMonth = team?.currentMonth;
  const earliestMonth = team?.earliestMonth ?? "1900-01";
  const canGoBack = Boolean(monthValue && monthValue > earliestMonth);
  const canGoForward = Boolean(monthValue && currentMonth && monthValue < currentMonth);
  const chooseMonth = (value: string) => {
    if (
      currentMonth &&
      LEADERBOARD_MONTH_PATTERN.test(value) &&
      value >= earliestMonth &&
      value <= currentMonth
    )
      setMonth(value === currentMonth ? undefined : value);
  };
  const canManage = activeRole === "HR" || activeRole === "Super Admin";
  const disabled = query.data?.scope === "disabled";
  const leaders = result?.entries.filter((row) => row.rank === 1) ?? [];
  const podium = result?.entries.filter((row) => row.rank > 1 && row.rank <= 3) ?? [];
  const more =
    result?.entries.filter(
      (row) =>
        row.rank > 3 &&
        (period !== "week" || row.durationMs > RECOGNITION_MINUTES * RECOGNITION_MS_PER_MINUTE),
    ) ?? [];
  if (disabled && !canManage) return null;
  if (disabled)
    return (
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-card p-3">
        <span className="text-sm font-medium">Attendance leaderboard is off</span>
        <AttendanceLeaderboardSettings disabled />
      </div>
    );
  return (
    <section
      data-testid="attendance-leaderboard"
      aria-labelledby="attendance-leaderboard-heading"
      className="overflow-hidden rounded-2xl border border-[#bdd8e9] bg-[#eff6fb] shadow-sm dark:border-sky-900 dark:bg-[#142a3a]"
    >
      <header className="flex flex-wrap items-center justify-between gap-3 bg-[#07558b] px-4 py-4 text-white sm:px-6 dark:bg-[#073352]">
        <div>
          <p className="text-xs font-bold tracking-wider text-sky-100 uppercase">
            Team recognition
          </p>
          <h2
            id="attendance-leaderboard-heading"
            className="mt-1 text-xl font-semibold tracking-tight sm:text-2xl"
          >
            Attendance leaderboard
          </h2>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label="Leaderboard period"
            className="flex shrink-0 gap-1 rounded-xl border border-white/30 bg-white/10 p-1"
          >
            {LEADERBOARD_PERIODS.map((value) => (
              <button
                key={value}
                type="button"
                aria-pressed={period === value}
                onClick={() => {
                  setPeriod(value);
                  if (value === "year") setView("credited");
                }}
                className={`min-h-10 rounded-lg px-3 text-sm font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white ${period === value ? "bg-white text-[#07558b] shadow-sm" : "text-white hover:bg-white/15"}`}
              >
                {titles[value]}
              </button>
            ))}
          </div>
          {canManage && <AttendanceLeaderboardSettings disabled={false} />}
        </div>
      </header>
      <div className="space-y-3 p-3 sm:px-6 sm:py-4">
        <div
          role="group"
          aria-label="Attendance view"
          className="grid grid-cols-2 gap-1 rounded-xl border bg-muted/60 p-1 sm:inline-grid"
        >
          {(
            [
              { id: "office", label: "Office attendance", Icon: Trophy },
              { id: "credited", label: "Total credited hours", Icon: Clock3 },
            ] as const
          ).map(({ id, label, Icon }) => (
            <button
              key={id}
              type="button"
              aria-pressed={view === id}
              onClick={() => setView(id)}
              className={`flex min-h-10 items-center justify-center gap-2 rounded-lg px-2 py-2 text-center text-sm font-semibold focus-visible:outline-2 focus-visible:outline-primary sm:px-4 ${view === id ? "bg-card text-primary shadow-sm" : "text-muted-foreground hover:text-foreground"}`}
            >
              <Icon aria-hidden="true" className="size-4 shrink-0" />
              {label}
            </button>
          ))}
        </div>
        {period === "month" && monthValue && currentMonth ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div
              role="group"
              aria-label="Choose leaderboard month"
              className="inline-flex max-w-full items-center gap-1 rounded-xl border bg-card p-1"
            >
              <button
                type="button"
                aria-label="Previous month"
                disabled={!canGoBack}
                className="grid size-9 shrink-0 place-items-center rounded-md text-primary hover:bg-muted disabled:opacity-35"
                onClick={() => chooseMonth(shiftLeaderboardMonth(monthValue, -1))}
              >
                <ChevronLeft className="size-4" aria-hidden="true" />
              </button>
              <input
                type="month"
                aria-label="Ranking month"
                min={earliestMonth}
                max={currentMonth}
                value={monthValue}
                onChange={(event) => chooseMonth(event.currentTarget.value)}
                className="min-w-0 rounded-md bg-transparent px-1 py-2 text-sm font-semibold sm:px-2"
              />
              <button
                type="button"
                aria-label="Next month"
                disabled={!canGoForward}
                className="grid size-9 shrink-0 place-items-center rounded-md text-primary hover:bg-muted disabled:opacity-35"
                onClick={() => chooseMonth(shiftLeaderboardMonth(monthValue, 1))}
              >
                <ChevronRight className="size-4" aria-hidden="true" />
              </button>
            </div>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              {shownWindow && (
                <p className="text-xs font-semibold text-muted-foreground">
                  {windowLabel(period, shownWindow)}
                </p>
              )}
              {canGoForward && (
                <button
                  type="button"
                  className="rounded-md px-2 py-2 text-xs font-semibold text-primary hover:underline"
                  onClick={() => setMonth(undefined)}
                >
                  Back to this month
                </button>
              )}
            </div>
          </div>
        ) : (
          shownWindow && (
            <p className="text-right text-xs font-semibold text-muted-foreground">
              {windowLabel(period, shownWindow)}
            </p>
          )
        )}
        <div aria-live="polite" className="space-y-3">
          {(query.isPending || (query.isPlaceholderData && query.isFetching)) && (
            <p role="status" className="py-2 text-sm text-muted-foreground">
              {view === "office" ? "Loading rankings…" : "Loading credited hours…"}
            </p>
          )}
          {query.isError && (
            <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
              {view === "office" ? "Rankings couldn’t load." : "Credited hours couldn’t load."}
              <button
                type="button"
                className="rounded-lg border bg-card px-3 py-2 font-semibold"
                onClick={() => void query.refetch()}
              >
                Retry
              </button>
            </div>
          )}
          {view === "credited" && credited && creditedThrough && (
            <section
              aria-label="My credited hours"
              className="rounded-xl border border-sky-200 bg-gradient-to-br from-card to-sky-100/60 p-4 dark:border-sky-900 dark:to-sky-950/50 sm:p-5"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <h3 className="font-semibold">My credited hours</h3>
                <span className="text-xs text-muted-foreground">
                  Through {shortDate.format(noonUtc(creditedThrough))} {creditedThrough.slice(0, 4)}
                </span>
              </div>
              <dl className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
                {[
                  { label: "Work", milliseconds: credited.workMs },
                  { label: "Approved paid leave", milliseconds: credited.paidLeaveMs },
                  { label: "Other paid time", milliseconds: credited.otherCreditMs },
                  { label: "Total credited", milliseconds: credited.totalMs },
                ].map(({ label, milliseconds }, index) => (
                  <div
                    key={label}
                    className={`rounded-lg border px-3 py-2.5 ${index === 3 ? "border-sky-800 bg-[#07558b] text-white" : "bg-card"}`}
                  >
                    <dt className="text-xs font-medium opacity-85">{label}</dt>
                    <dd className="mt-1 text-lg font-bold tabular-nums">
                      {milliseconds ? formatRecognitionDuration(milliseconds) : "0h"}
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          )}
          {view === "office" && (
            <>
              {result && !leaders.length && (
                <p className="rounded-xl border bg-card p-4 text-sm">
                  No ranked attendance for this period yet.
                </p>
              )}
              {leaders.length > 0 && (
                <section
                  aria-label={leaders.length === 1 ? `${names[period]} leader` : "Joint leaders"}
                  className="relative grid grid-cols-[auto_minmax(0,1fr)] items-start gap-3 overflow-hidden rounded-xl border border-[#dfbe74] bg-gradient-to-r from-[#fff0c6] to-[#fffcf4] p-3 text-[#513609] sm:gap-4 sm:p-4 dark:border-amber-800 dark:from-[#453015] dark:to-[#211b14] dark:text-amber-50"
                >
                  <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-[#8b5709] text-white sm:size-12">
                    <Trophy aria-hidden="true" className="size-5 sm:size-6" />
                  </span>
                  <div className="min-w-0">
                    <h3 className="text-xs font-bold tracking-wide uppercase">
                      {leaders.length === 1 ? `${names[period]} leader` : "Joint leaders"}
                    </h3>
                    <ul className="mt-0.5 space-y-1">
                      {leaders.map((entry, index) => (
                        <li
                          key={index}
                          className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 font-semibold"
                        >
                          <span className="min-w-0 text-lg sm:text-2xl">
                            <LeaderboardName entry={entry} />
                          </span>
                          <span className="shrink-0 text-base tabular-nums sm:text-xl">
                            {formatRecognitionDuration(entry.durationMs)}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                </section>
              )}
              {podium.length > 0 && (
                <ol aria-label="Next positions" className="divide-y divide-border/80">
                  {podium.map((entry, index) => (
                    <RankRow key={index} entry={entry} />
                  ))}
                </ol>
              )}
              {result?.own && (
                <p className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-xl border border-primary/20 bg-card px-3 py-2 text-sm text-primary">
                  <span className="font-semibold">You · #{result.own.rank}</span>
                  <span className="ml-auto font-semibold tabular-nums">
                    {formatRecognitionDuration(result.own.durationMs)}
                  </span>
                </p>
              )}
              {result && !result.own && leaders.length > 0 && (
                <p className="rounded-xl border bg-card px-3 py-2 text-sm text-muted-foreground">
                  You don’t have a rank for this period.
                </p>
              )}
              {canManage && more.length > 0 && (
                <details className="rounded-xl border bg-card p-2 text-sm">
                  <summary className="rounded-lg p-1 font-semibold text-primary">
                    {period === "week" ? "More staff over 40 hours" : "More rankings"} (
                    {more.length})
                  </summary>
                  <ol className="mt-1 divide-y">
                    {more.map((entry, index) => (
                      <RankRow key={index} entry={entry} />
                    ))}
                  </ol>
                </details>
              )}
            </>
          )}
        </div>
      </div>
    </section>
  );
}
