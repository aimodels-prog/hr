/** A role may have more than one authorised person. Only collapse an actual duplicate. */
export function specialLeaveSupervisorRouting(input: {
  supervisorId?: string | null | undefined;
  countryManagerId?: string | null | undefined;
  hrReviewerIds: readonly (string | null | undefined)[];
}): { skipSupervisor: boolean; excludedHrReviewerEmployeeId?: string } {
  const { supervisorId, countryManagerId } = input;
  const hr = new Set(input.hrReviewerIds.filter(Boolean));
  if (!supervisorId || supervisorId === countryManagerId || (hr.size === 1 && hr.has(supervisorId)))
    return { skipSupervisor: true };
  if (hr.has(supervisorId))
    return { skipSupervisor: false, excludedHrReviewerEmployeeId: supervisorId };
  return { skipSupervisor: false };
}
