interface AttendanceProjectionRecord {
  source?: string | null | undefined;
  status?: string | null | undefined;
}

/** A manual entry or an approved correction is the official daily record, including blanks. */
export function hasOfficialAttendanceTimes(
  record: AttendanceProjectionRecord | null | undefined,
): boolean {
  return record?.source === "Manual Entry" || record?.status === "Corrected";
}

/** Pending corrections also pause automation, but only a human decision makes them official. */
export function protectsAttendanceFromAutomation(
  record: AttendanceProjectionRecord | null | undefined,
): boolean {
  return hasOfficialAttendanceTimes(record) || record?.status === "Correction Pending";
}
