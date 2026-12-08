import {
  LEAVE_CALENDAR_LABELS,
  type LeaveCalendarCategory,
} from "@/lib/data/leave-calendar-labels";
import { cn } from "@/lib/utils";

const tones: Record<LeaveCalendarCategory, string> = {
  Weekend: "bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200",
  Annual: "bg-blue-100 text-blue-900 dark:bg-blue-950 dark:text-blue-200",
  Remote: "bg-teal-100 text-teal-900 dark:bg-teal-950 dark:text-teal-200",
  Holiday: "bg-violet-100 text-violet-900 dark:bg-violet-950 dark:text-violet-200",
  Sick: "bg-amber-100 text-amber-950 dark:bg-amber-950 dark:text-amber-200",
  Maternity: "bg-pink-100 text-pink-900 dark:bg-pink-950 dark:text-pink-200",
  Paternity: "bg-cyan-100 text-cyan-950 dark:bg-cyan-950 dark:text-cyan-200",
  Marriage: "bg-fuchsia-100 text-fuchsia-900 dark:bg-fuchsia-950 dark:text-fuchsia-200",
  Compassionate: "bg-indigo-100 text-indigo-900 dark:bg-indigo-950 dark:text-indigo-200",
  Hajj: "bg-green-100 text-green-900 dark:bg-green-950 dark:text-green-200",
  Exam: "bg-sky-100 text-sky-950 dark:bg-sky-950 dark:text-sky-200",
  Iddah: "bg-purple-100 text-purple-900 dark:bg-purple-950 dark:text-purple-200",
  AccompanyPatient: "bg-lime-100 text-lime-950 dark:bg-lime-950 dark:text-lime-200",
  CompensationOff: "bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200",
  Unpaid: "bg-stone-200 text-stone-900 dark:bg-stone-800 dark:text-stone-200",
  Emergency: "bg-red-100 text-red-900 dark:bg-red-950 dark:text-red-200",
  Special: "bg-orange-100 text-orange-900 dark:bg-orange-950 dark:text-orange-200",
  HalfDay: "bg-yellow-100 text-yellow-950 dark:bg-yellow-950 dark:text-yellow-200",
  Other: "bg-zinc-100 text-zinc-900 dark:bg-zinc-800 dark:text-zinc-200",
};

export function LeaveCalendarLabel({
  category,
  label = LEAVE_CALENDAR_LABELS[category].label,
  compact = false,
  halfDay = false,
  decorative = false,
}: {
  category: LeaveCalendarCategory;
  label?: string;
  compact?: boolean;
  halfDay?: boolean;
  decorative?: boolean;
}) {
  const showHalfDaySuffix = halfDay && category !== "HalfDay";
  const text = showHalfDaySuffix ? `${label} · Half day` : label;
  return (
    <span
      className={cn(
        "inline-flex max-w-full items-center rounded px-1.5 py-0.5 text-[11px] font-semibold leading-tight",
        compact ? "whitespace-nowrap px-1" : "whitespace-normal [overflow-wrap:anywhere]",
        tones[category],
      )}
      aria-hidden={decorative || undefined}
      title={compact && !decorative ? text : undefined}
    >
      {compact ? (
        <>
          <span aria-hidden="true">
            {LEAVE_CALENDAR_LABELS[category].short}
            {showHalfDaySuffix ? "½" : ""}
          </span>
          {!decorative && <span className="sr-only">{text}</span>}
        </>
      ) : (
        text
      )}
    </span>
  );
}

export function LeaveCalendarLegend({
  categories,
  compact = false,
}: {
  categories: Iterable<LeaveCalendarCategory>;
  compact?: boolean;
}) {
  const included = new Set<LeaveCalendarCategory>([
    "Weekend",
    "Annual",
    "Remote",
    "Holiday",
    ...categories,
  ]);
  return (
    <ul aria-label="Calendar legend" className="flex flex-wrap gap-x-4 gap-y-2">
      {(Object.keys(LEAVE_CALENDAR_LABELS) as LeaveCalendarCategory[])
        .filter((category) => included.has(category))
        .map((category) => (
          <li key={category} className="flex items-center gap-1.5 text-xs text-muted-foreground">
            {compact ? (
              <>
                <LeaveCalendarLabel category={category} compact decorative />
                <span>{LEAVE_CALENDAR_LABELS[category].label}</span>
              </>
            ) : (
              <LeaveCalendarLabel category={category} />
            )}
          </li>
        ))}
    </ul>
  );
}
