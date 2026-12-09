import { createServerFn } from "@tanstack/react-start";
import * as z from "zod";
import { getHrRecruitmentSummary } from "../db/repositories/hr-recruitment-dashboard.repository.server.ts";
import { resolveOrganisationIdForActor, verifyServerActorRole } from "../db/utils.server.ts";

export const getHrRecruitmentSummaryFn = createServerFn({ method: "GET" })
  .validator((input) =>
    z
      .object({
        actorId: z.string().min(1),
        actorEmail: z.string().email().optional(),
        activeRole: z.enum(["HR", "Super Admin"]),
      })
      .strict()
      .parse(input),
  )
  .handler(async ({ data }) => {
    const organisationId = await resolveOrganisationIdForActor(data.actorId, data.actorEmail);
    const result = await verifyServerActorRole(
      organisationId,
      data.actorId,
      data.activeRole,
      data.actorEmail,
    );
    if (!result.verified || !result.actor?.roles.includes(data.activeRole))
      throw new Error("Only authorised HR staff can view the recruitment summary.");
    return getHrRecruitmentSummary(organisationId);
  });
