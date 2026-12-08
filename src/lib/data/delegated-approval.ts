export interface DelegatedApproval {
  recordVersion: number;
}

export function canUseSelfAttendanceException(input: {
  activeRole?: string | undefined;
  roles?: readonly string[] | undefined;
  actorEmployeeId?: string | undefined;
  allowedEmployeeId: string | null;
  requestEmployeeId: string | null;
  hrStage: boolean;
}): boolean {
  return (
    input.activeRole === "Super Admin" &&
    !!input.roles?.includes("Super Admin") &&
    input.roles.includes("HR") &&
    Boolean(input.actorEmployeeId) &&
    input.actorEmployeeId === input.allowedEmployeeId &&
    input.actorEmployeeId === input.requestEmployeeId &&
    input.hrStage
  );
}

/** Call after locking the actual request; never impersonate the person represented. */
export function verifyDelegatedApproval(input: {
  role?: string | null | undefined;
  override?: DelegatedApproval | undefined;
  comment?: string | undefined;
  recordVersion: number;
  pending: boolean;
  self: boolean;
  selfAttendanceException?: boolean;
}) {
  const { role, override, comment, recordVersion, pending, self } = input;
  if (!override) return false;
  if (role !== "Super Admin")
    throw new Error("Only a Super Admin can decide on behalf of an approver.");
  if (self && !input.selfAttendanceException)
    throw new Error("You cannot decide your own request.");
  if (!comment || comment.trim().length < 5)
    throw new Error("Enter a decision comment of at least five characters.");
  if (!pending || recordVersion !== override.recordVersion)
    throw new Error("This request has changed. Refresh before recording the decision.");
  return true;
}
