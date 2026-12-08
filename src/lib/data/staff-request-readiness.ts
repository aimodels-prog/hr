import type { Employee } from "./types.ts";

type PersonalDetails = {
  dateOfBirth?: string | null | undefined;
  gender?: string | null | undefined;
  nationality?: string | null | undefined;
  maritalStatus?: string | null | undefined;
  phone?: string | null | undefined;
  address?: string | null | undefined;
  emergencyContacts?: readonly { name: string; relationship: string; phone: string }[];
};

export function hasRequiredPersonalDetails(details: PersonalDetails): boolean {
  return (
    [
      details.dateOfBirth,
      details.gender,
      details.nationality,
      details.maritalStatus,
      details.phone,
      details.address,
    ].every((value) => Boolean(value?.trim())) &&
    Boolean(details.emergencyContacts?.length) &&
    Boolean(
      details.emergencyContacts?.every(
        (contact) => contact.name.trim() && contact.relationship.trim() && contact.phone.trim(),
      ),
    )
  );
}

/** A finished payroll/document checklist isn't a prerequisite for ordinary staff requests. */
export function statusWhenReadyForStaffRequests(
  employee: {
    status: Employee["status"];
    employmentConfirmationStatus: string;
    startDate: string;
    probationEndDate?: string | null | undefined;
  },
  personalDetailsComplete: boolean,
  today: string,
): "Active" | "Probation" | undefined {
  if (
    employee.status !== "Onboarding" ||
    employee.employmentConfirmationStatus !== "Confirmed" ||
    !personalDetailsComplete ||
    employee.startDate > today
  )
    return undefined;
  return employee.probationEndDate && employee.probationEndDate > today ? "Probation" : "Active";
}
