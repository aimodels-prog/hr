export interface CalendarHoliday {
  id: string;
  date: string;
  name: string;
  /** Null means the holiday applies to every office. */
  location: string | null;
}

const locationKey = (value?: string | null) => value?.trim().toLowerCase() ?? "";

export function publicHolidayOn(
  holidays: readonly CalendarHoliday[],
  date: string,
  location?: string | null,
) {
  const key = locationKey(location);
  return (
    holidays.find(
      (holiday) => holiday.date === date && key && locationKey(holiday.location) === key,
    ) ?? holidays.find((holiday) => holiday.date === date && holiday.location === null)
  );
}

export function nextPublicHoliday(
  holidays: readonly CalendarHoliday[],
  onOrAfter: string,
  location?: string | null,
) {
  const upcomingDates = [
    ...new Set(holidays.filter((day) => day.date >= onOrAfter).map((day) => day.date)),
  ].sort();
  for (const date of upcomingDates) {
    const match = publicHolidayOn(holidays, date, location);
    if (match) return match;
  }
  return undefined;
}
