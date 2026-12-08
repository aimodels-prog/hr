import type { MasterRecord } from "./types.ts";

type Option = Pick<
  MasterRecord,
  "id" | "databaseId" | "name" | "departmentId" | "isActive" | "archivedAt" | "code"
>;

export function isEmploymentOption(record: Option): boolean {
  return record.isActive && !record.archivedAt && record.code !== "SELF-SETUP";
}

export function matchesEmploymentOptionId(record: Option, id: string): boolean {
  return record.id === id || record.databaseId === id;
}

export function positionBelongsToDepartment(
  positionDepartmentId: string | null | undefined,
  department: { id: string; databaseId?: string },
): boolean {
  return (
    !positionDepartmentId ||
    positionDepartmentId === department.id ||
    positionDepartmentId === department.databaseId
  );
}

export function getEmploymentPositionOptions<T extends Option>(
  positions: readonly T[],
  department: Option | undefined,
): T[] {
  if (!department || !isEmploymentOption(department)) return [];
  return positions.filter(
    (position) =>
      isEmploymentOption(position) &&
      positionBelongsToDepartment(position.departmentId, department),
  );
}

export function employmentPositionIssue(
  department: Option | undefined,
  position: Option | undefined,
  departments: readonly Option[],
): string | undefined {
  if (!department || !isEmploymentOption(department)) return "Choose an active department.";
  if (!position || !isEmploymentOption(position)) return "Choose an active position.";
  if (positionBelongsToDepartment(position.departmentId, department)) return undefined;
  const owner = departments.find(
    (option) => position.departmentId && matchesEmploymentOptionId(option, position.departmentId),
  );
  return owner
    ? `${position.name} is listed under ${owner.name}, not ${department.name}. Change the department or choose another position.`
    : `${position.name} is not listed under ${department.name}. Change the department or choose another position.`;
}
