import type { DocumentStatus } from "./types.ts";

/** Being on file is not an independent verification or an update to verified identity. */
export function employeeDocumentUploadStatus(input: {
  actorEmployeeId?: string | undefined;
  employeeId: string;
  actorIsHr: boolean;
  dependantId?: string | null | undefined;
}): "On file" | "Pending Verification" {
  return input.actorIsHr && input.actorEmployeeId === input.employeeId && !input.dependantId
    ? "On file"
    : "Pending Verification";
}

export function employeeDocumentIsCurrent(status: DocumentStatus): boolean {
  return status === "Valid" || status === "On file";
}
