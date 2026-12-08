import { addMonths, eachDayOfInterval, endOfMonth, format, parseISO, startOfMonth } from "date-fns";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { LeaveCalendarLabel, LeaveCalendarLegend } from "@/components/leave/leave-calendar-labels";
import {
  leaveCalendarEventsByDate,
  type CalendarLeaveRequest,
} from "@/lib/data/leave-calendar-labels";
import { publicHolidayOn, type CalendarHoliday } from "@/lib/data/public-holiday-calendar";
import { cn } from "@/lib/utils";

export function TeamLeaveCalendar({
  month,
  onMonthChange,
  employees,
  requests,
  workingDays,
  holidays,
}: {
  month: Date;
  onMonthChange: (month: Date) => void;
  employees: readonly { id: string; preferredName: string; location?: string | null }[];
  requests: readonly (CalendarLeaveRequest & { employeeId: string })[];
  workingDays: readonly number[];
  holidays: readonly CalendarHoliday[];
}) {
  const monthStart = startOfMonth(month);
  const monthLabel = format(monthStart, "MMMM yyyy");
  const days = eachDayOfInterval({ start: monthStart, end: endOfMonth(monthStart) }).map((day) => ({
    number: day.getDate(),
    date: format(day, "yyyy-MM-dd"),
    weekday: format(day, "EEE"),
    weekend: !workingDays.includes(day.getDay()),
  }));
  const dates = days.map((day) => day.date);
  const monthHolidays = holidays.filter((holiday) =>
    holiday.date.startsWith(format(monthStart, "yyyy-MM")),
  );
  const requestsByEmployee = new Map<string, CalendarLeaveRequest[]>();
  for (const request of requests) {
    if (request.startDate > dates.at(-1)! || request.endDate < dates[0]!) continue;
    const list = requestsByEmployee.get(request.employeeId) ?? [];
    list.push(request);
    requestsByEmployee.set(request.employeeId, list);
  }
  const rows = employees.flatMap((employee) => {
    const eventsByDate = leaveCalendarEventsByDate(
      requestsByEmployee.get(employee.id) ?? [],
      dates,
    );
    return eventsByDate.size ? [{ employee, eventsByDate }] : [];
  });
  const categories = rows.flatMap(({ eventsByDate }) =>
    Array.from(eventsByDate.values())
      .flat()
      .map((event) => event.category),
  );

  return (
    <Card className="min-w-0">
      <CardHeader className="flex flex-wrap items-center justify-between gap-3 sm:flex-row">
        <CardTitle role="heading" aria-level={2}>
          Team leave calendar
        </CardTitle>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="icon"
            aria-label="Previous month"
            onClick={() => onMonthChange(addMonths(monthStart, -1))}
          >
            <ChevronLeft aria-hidden="true" />
          </Button>
          <span aria-live="polite" className="min-w-28 text-center text-sm font-semibold">
            {monthLabel}
          </span>
          <Button
            type="button"
            variant="outline"
            size="icon"
            aria-label="Next month"
            onClick={() => onMonthChange(addMonths(monthStart, 1))}
          >
            <ChevronRight aria-hidden="true" />
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        <LeaveCalendarLegend categories={categories} compact />
        {monthHolidays.length > 0 && (
          <ul aria-label="Public holidays this month" className="flex flex-wrap gap-2">
            {monthHolidays.map((holiday) => (
              <li key={holiday.id}>
                <LeaveCalendarLabel
                  category="Holiday"
                  label={`${format(parseISO(holiday.date), "d MMM")} · ${holiday.name}${holiday.location ? ` (${holiday.location})` : ""}`}
                />
              </li>
            ))}
          </ul>
        )}
        <div
          role="region"
          aria-label={`${monthLabel} leave calendar`}
          tabIndex={0}
          className="relative max-w-full min-w-0 overflow-x-auto overscroll-x-contain rounded-lg border focus-visible:outline-2 focus-visible:outline-ring"
        >
          <table className="w-full min-w-max border-separate border-spacing-0 text-sm">
            <caption className="sr-only">Approved leave and remote work for {monthLabel}</caption>
            <thead className="bg-muted/40">
              <tr>
                <th
                  scope="col"
                  className="sticky left-0 z-10 min-w-36 border-r border-b bg-card px-3 py-2 text-left"
                >
                  Employee
                </th>
                {days.map((day) => (
                  <th
                    key={day.date}
                    scope="col"
                    className={cn(
                      "min-w-10 border-b px-1 py-2 text-center",
                      day.weekend && "bg-muted",
                    )}
                  >
                    <span className="block text-[11px] font-medium text-muted-foreground">
                      {day.weekday}
                    </span>
                    <time dateTime={day.date} className="block tabular-nums">
                      {day.number}
                    </time>
                    {day.weekend && <LeaveCalendarLabel category="Weekend" compact />}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map(({ employee, eventsByDate }) => (
                <tr key={employee.id} className="[&:not(:last-child)>*]:border-b">
                  <th
                    scope="row"
                    className="sticky left-0 z-10 max-w-48 border-r bg-card px-3 py-2 text-left text-xs font-medium [overflow-wrap:anywhere]"
                  >
                    {employee.preferredName}
                  </th>
                  {days.map((day) => {
                    const holiday = publicHolidayOn(monthHolidays, day.date, employee.location);
                    return (
                      <td
                        key={day.date}
                        className={cn(
                          "border-r border-border/60 px-0.5 py-1 text-center",
                          day.weekend && "bg-muted/50",
                        )}
                      >
                        <div className="flex flex-col items-center gap-0.5">
                          {holiday && (
                            <LeaveCalendarLabel
                              category="Holiday"
                              label={`Public holiday · ${holiday.name}`}
                              compact
                            />
                          )}
                          {eventsByDate.get(day.date)?.map((event) => (
                            <LeaveCalendarLabel
                              key={`${event.category}-${event.label}-${event.halfDay}`}
                              category={event.category}
                              label={event.label}
                              halfDay={event.halfDay}
                              compact
                            />
                          ))}
                        </div>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
          {rows.length === 0 && (
            <p className="px-4 py-6 text-center text-sm text-muted-foreground">
              No approved leave or remote work this month.
            </p>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
