import { createServerFn } from "@tanstack/react-start";
import * as z from "zod";
import { ROLE_VALUES } from "../data/types.ts";
import { LEADERBOARD_MONTH_PATTERN, LEADERBOARD_PERIODS } from "../data/weekly-recognition.ts";
import { getWeeklyRecognition } from "../db/repositories/weekly-recognition.repository.server.ts";
import {
  getAttendanceLeaderboardSettings,
  saveAttendanceLeaderboardSettings,
} from "../db/repositories/attendance-leaderboard-settings.repository.server.ts";
import { resolveOrganisationIdForActor, verifyServerActorRole } from "../db/utils.server.ts";

export const getWeeklyRecognitionFn = createServerFn({ method: "GET" })
  .validator((input) =>
    z
      .object({
        actorId: z.string().min(1),
        actorEmail: z.string().email().optional(),
        activeRole: z.enum(ROLE_VALUES),
        scope: z.enum(["self", "team"]),
        period: z.enum(LEADERBOARD_PERIODS).default("week"),
        month: z.string().regex(LEADERBOARD_MONTH_PATTERN).optional(),
      })
      .strict()
      .parse(input),
  )
  .handler(async ({ data }) => {
    const organisationId = await resolveOrganisationIdForActor(data.actorId, data.actorEmail);
    const { verified, actor } = await verifyServerActorRole(
      organisationId,
      data.actorId,
      data.activeRole,
      data.actorEmail,
    );
    if (!verified || !actor?.employeeId) throw new Error("Your VIA access could not be verified.");
    return getWeeklyRecognition(
      organisationId,
      data.scope === "self"
        ? { scope: "self", id: actor.employeeId }
        : {
            scope: "team",
            id: actor.employeeId,
            hr: ["HR", "Super Admin"].includes(data.activeRole),
            period: data.period,
            ...(data.month ? { month: data.month } : {}),
          },
    );
  });

const settingsActor = z.object({
  actorId: z.string().min(1),
  actorEmail: z.string().email().optional(),
  activeRole: z.enum(["HR", "Super Admin"]),
});

async function verifySettingsActor(data: z.infer<typeof settingsActor>) {
  const organisationId = await resolveOrganisationIdForActor(data.actorId, data.actorEmail);
  const { verified, actor } = await verifyServerActorRole(
    organisationId,
    data.actorId,
    data.activeRole,
    data.actorEmail,
  );
  if (!verified || !actor)
    throw new Error("Only HR and Super Admin can manage leaderboard visibility.");
  return { organisationId, actor };
}

export const getLeaderboardSettingsFn = createServerFn({ method: "GET" })
  .validator((input) => settingsActor.strict().parse(input))
  .handler(async ({ data }) => {
    const { organisationId, actor } = await verifySettingsActor(data);
    return getAttendanceLeaderboardSettings(organisationId, actor);
  });

export const saveLeaderboardSettingsFn = createServerFn({ method: "POST" })
  .validator((input) =>
    settingsActor
      .extend({
        enabled: z.boolean(),
        hiddenEmployeeIds: z.array(z.string().uuid()).max(2000),
        revision: z.number().int().nonnegative(),
      })
      .strict()
      .parse(input),
  )
  .handler(async ({ data }) => {
    const { organisationId, actor } = await verifySettingsActor(data);
    return saveAttendanceLeaderboardSettings(organisationId, data, actor);
  });
