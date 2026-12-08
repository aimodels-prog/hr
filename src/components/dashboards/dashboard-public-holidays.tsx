import { CalendarDays } from "lucide-react";
import { addDays, format, parseISO } from "date-fns";
import { usePublicHolidays } from "@/components/attendance/use-public-holidays";
import { useCurrentUser } from "@/lib/auth";
import { publicHolidayOn } from "@/lib/data/public-holiday-calendar";
import { organisationDate } from "@/lib/data/approved-leave";
import { SettingsService } from "@/lib/data/settings-service";

export function DashboardPublicHolidays() {
  const user = useCurrentUser();
  const { data } = usePublicHolidays();
  const today = organisationDate(new Date(), new SettingsService().getAppSettingsSync().timezone);
  const last = format(addDays(parseISO(today), 6), "yyyy-MM-dd");
  const visible = (data ?? []).filter(
    (item) =>
      item.date >= today &&
      item.date <= last &&
      (["HR", "Super Admin"].includes(user.activeRole) ||
        publicHolidayOn(data ?? [], item.date, user.currentEmployee?.location)?.id === item.id),
  );
  if (!visible.length) return null;
  return (
    <section
      aria-label="Public holidays this week"
      className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border border-primary/20 bg-primary/5 px-4 py-3"
    >
      <h2 className="inline-flex items-center gap-2 text-sm font-semibold">
        <CalendarDays className="size-4 text-primary" aria-hidden="true" /> Public holidays
      </h2>
      <ul className="flex flex-wrap gap-2">
        {visible.map((item) => (
          <li
            key={item.id}
            className="rounded-md border border-primary/15 bg-card px-2 py-1 text-xs"
          >
            <time dateTime={item.date} className="font-semibold text-primary">
              {item.date === today ? "Today" : format(parseISO(item.date), "d MMM")}
            </time>
            {" · "}
            {item.name}
            {item.location ? ` (${item.location})` : ""}
          </li>
        ))}
      </ul>
    </section>
  );
}
