export const STANDARD_WORKDAY_HOURS = 9;
export const STANDARD_WORKWEEK_HOURS = 5 * STANDARD_WORKDAY_HOURS;
export const GREEN_WORKDAY_HOURS = 8.5;

/** A display threshold only. Never use it to round, credit or approve work hours. */
export function isGreenWorkday(hours: number, target = STANDARD_WORKDAY_HOURS): boolean {
  return (
    Number.isFinite(hours) &&
    Number.isFinite(target) &&
    target > 0 &&
    hours >= Math.min(target, GREEN_WORKDAY_HOURS)
  );
}
