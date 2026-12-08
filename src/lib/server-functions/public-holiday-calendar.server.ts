import { createServerFn } from "@tanstack/react-start";
import { and, asc, eq, isNotNull, isNull, or } from "drizzle-orm";
import * as z from "zod";
import type { CalendarHoliday } from "../data/public-holiday-calendar.ts";
import { getDatabaseClient } from "../db/client.ts";
import { locations, publicHolidays } from "../db/schema/master-data.ts";
import { resolveOrganisationIdForActor, verifyServerActorRole } from "../db/utils.server.ts";

export const getPublicHolidayCalendarFn = createServerFn({ method: "GET" })
  .validator((input) =>
    z
      .object({ actorId: z.string().min(1), actorEmail: z.email().optional() })
      .strict()
      .parse(input),
  )
  .handler(async ({ data }): Promise<CalendarHoliday[]> => {
    const organisationId = await resolveOrganisationIdForActor(data.actorId, data.actorEmail);
    const verification = await verifyServerActorRole(
      organisationId,
      data.actorId,
      undefined,
      data.actorEmail,
    );
    if (!verification.verified || !verification.actor)
      throw new Error("Your VIA access could not be verified.");
    return getDatabaseClient()
      .select({
        id: publicHolidays.id,
        date: publicHolidays.holidayDate,
        name: publicHolidays.name,
        location: locations.name,
      })
      .from(publicHolidays)
      .leftJoin(
        locations,
        and(
          eq(locations.organisationId, organisationId),
          eq(locations.id, publicHolidays.locationId),
        ),
      )
      .where(
        and(
          eq(publicHolidays.organisationId, organisationId),
          eq(publicHolidays.isActive, true),
          isNull(publicHolidays.archivedAt),
          or(isNull(publicHolidays.locationId), isNotNull(locations.id)),
        ),
      )
      .orderBy(asc(publicHolidays.holidayDate), asc(publicHolidays.name));
  });
