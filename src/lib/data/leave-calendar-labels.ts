import {
  approvedLeaveCoversDate,
  isAbsenceLeave,
  isEffectiveLeave,
  isRemoteWorkMarker,
} from "./approved-leave.ts";
import { leaveDisplayType } from "./leave-presentation.ts";

export const LEAVE_CALENDAR_LABELS = {
  Weekend: { short: "WE", label: "Weekend" },
  Annual: { short: "AL", label: "Annual leave" },
  Remote: { short: "RW", label: "Remote work" },
  Holiday: { short: "PH", label: "Public holiday" },
  Sick: { short: "SL", label: "Sick leave" },
  Maternity: { short: "MAT", label: "Maternity leave" },
  Paternity: { short: "PAT", label: "Paternity leave" },
  Marriage: { short: "ML", label: "Marriage leave" },
  Compassionate: { short: "CL", label: "Compassionate leave" },
  Hajj: { short: "HJ", label: "Hajj leave" },
  Exam: { short: "EX", label: "Exam leave" },
  Iddah: { short: "ID", label: "Iddah leave" },
  AccompanyPatient: { short: "AP", label: "Accompany patient" },
  CompensationOff: { short: "TO", label: "Time off in lieu" },
  Unpaid: { short: "UL", label: "Unpaid leave" },
  Emergency: { short: "EL", label: "Emergency leave" },
  Special: { short: "SP", label: "Special leave" },
  HalfDay: { short: "HD", label: "Half-day leave" },
  Other: { short: "LV", label: "Other leave" },
} as const;

export type LeaveCalendarCategory = keyof typeof LEAVE_CALENDAR_LABELS;
export type CalendarLeaveRequest = {
  startDate: string;
  endDate: string;
  status: string;
  isHalfDay: boolean;
  policySnapshot?: { name?: string; type?: string; workingDates?: string[] } | null;
};

export function leaveCalendarEvent(request: CalendarLeaveRequest) {
  if (!isEffectiveLeave(request)) return;
  if (!isRemoteWorkMarker(request) && !isAbsenceLeave(request)) return;

  const type = request.policySnapshot?.type;
  const recordedLabel = leaveDisplayType(request);
  const remote =
    isRemoteWorkMarker(request) || (!type && /^remote work(?: day)?$/i.test(recordedLabel));
  const label = remote ? "Remote Work" : recordedLabel;
  let category: LeaveCalendarCategory = "Other";
  if (remote) category = "Remote";
  else if (/^special leave\b/i.test(label)) category = "Special";
  else if (request.isHalfDay && /^half[ -]day\b/i.test(label)) category = "HalfDay";
  else if (
    type &&
    type !== "Weekend" &&
    type !== "Holiday" &&
    Object.hasOwn(LEAVE_CALENDAR_LABELS, type)
  ) {
    category = type as LeaveCalendarCategory;
  } else if (!type) {
    category =
      (Object.keys(LEAVE_CALENDAR_LABELS) as LeaveCalendarCategory[]).find(
        (key) =>
          key !== "Weekend" &&
          key !== "Holiday" &&
          LEAVE_CALENDAR_LABELS[key].label.toLowerCase() === label.toLowerCase(),
      ) ?? "Other";
  }
  return {
    label,
    category,
    halfDay: request.isHalfDay,
    kind: remote ? "Remote Work" : "Leave",
  } as const;
}

export function leaveCalendarEventsByDate(
  requests: readonly CalendarLeaveRequest[],
  dates: readonly string[],
) {
  const eventsByDate = new Map<string, NonNullable<ReturnType<typeof leaveCalendarEvent>>[]>();
  for (const request of requests) {
    const event = leaveCalendarEvent(request);
    if (!event) continue;
    for (const date of dates) {
      if (!approvedLeaveCoversDate(request, date)) continue;
      const events = eventsByDate.get(date) ?? [];
      if (
        !events.some(
          (item) =>
            item.label === event.label &&
            item.category === event.category &&
            item.halfDay === event.halfDay,
        )
      ) {
        events.push(event);
        eventsByDate.set(date, events);
      }
    }
  }
  return eventsByDate;
}
