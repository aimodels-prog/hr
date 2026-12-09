import {
  approvedLeaveCoversDate,
  approvedPaidLeaveFraction,
  isAbsenceLeave,
  isApprovedRemoteWork,
  isEffectiveLeave,
  type ApprovedLeaveDates,
} from "./approved-leave.ts";

export interface AttendanceLeaveDay {
  employeeId: string;
  leaveFraction: number;
  paidLeaveFraction: number;
  remote: boolean;
  requests: { id: string; label: string }[];
}

/** Preserve attendance credit rules without sending each employee's full leave history. */
export function attendanceLeaveOnDate(
  requests: readonly (ApprovedLeaveDates & { id: string; employeeId: string; status: string })[],
  date: string,
): AttendanceLeaveDay[] {
  const byEmployee = new Map<string, AttendanceLeaveDay>();
  const leaveByEmployee = new Map<string, ApprovedLeaveDates[]>();
  for (const request of requests) {
    if (!isEffectiveLeave(request) || !approvedLeaveCoversDate(request, date)) continue;
    const absence = isAbsenceLeave(request);
    const remote = isApprovedRemoteWork(request, date);
    if (!absence && !remote) continue;
    const day = byEmployee.get(request.employeeId) ?? {
      employeeId: request.employeeId,
      leaveFraction: 0,
      paidLeaveFraction: 0,
      remote: false,
      requests: [],
    };
    byEmployee.set(request.employeeId, day);
    if (remote) day.remote = true;
    if (!absence) continue;
    const fraction = request.isHalfDay ? 0.5 : 1;
    const policy = request.policySnapshot;
    day.leaveFraction = Math.min(1, day.leaveFraction + fraction);
    const leaves = leaveByEmployee.get(request.employeeId) ?? [];
    leaves.push(request);
    leaveByEmployee.set(request.employeeId, leaves);
    day.requests.push({ id: request.id, label: policy?.name ?? "Approved leave" });
  }
  for (const [employeeId, leaves] of leaveByEmployee)
    byEmployee.get(employeeId)!.paidLeaveFraction = approvedPaidLeaveFraction(leaves, date);
  return [...byEmployee.values()];
}
