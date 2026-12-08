export const STAFF_CANCELLATION_MODULES = [
  "Leave",
  "Time Away",
  "Visits",
  "Travel",
  "Training",
  "Attendance corrections",
  "Overtime",
  "Timesheets",
  "Profile updates",
] as const;

export type StaffCancellationModule = (typeof STAFF_CANCELLATION_MODULES)[number];

const eligible: Record<StaffCancellationModule, readonly string[]> = {
  Leave: [
    "Pending Line Manager",
    "Pending HR",
    "Pending Super Admin",
    "Cancellation Pending",
    "Amendment Pending Line Manager",
    "Amendment Pending HR",
  ],
  "Time Away": ["Pending HR"],
  Visits: ["Pending HR", "Extension Pending"],
  Travel: ["Pending HR and Accounts"],
  Training: ["Pending Supervisor", "Pending HR"],
  "Attendance corrections": ["Pending Manager", "Pending HR"],
  Overtime: ["Pending Pre-authorisation", "Pending Manager", "Pending HR"],
  Timesheets: ["Pending Manager", "Pending HR"],
  "Profile updates": ["Pending"],
};

export function isStaffCancellationModule(module: string): module is StaffCancellationModule {
  return (STAFF_CANCELLATION_MODULES as readonly string[]).includes(module);
}

export function staffCancellationAvailable(module: string, status: string) {
  return isStaffCancellationModule(module) && eligible[module].includes(status);
}
