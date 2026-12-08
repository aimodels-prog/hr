import { and, eq, isNull, or, sql } from "drizzle-orm";
import { closeDatabaseConnection, getDatabaseClient } from "../src/lib/db/client.ts";
import { employees, roles, userRoles, users } from "../src/lib/db/schema/employee.ts";
import {
  departments,
  employmentTypes,
  grades,
  locations,
  positions,
} from "../src/lib/db/schema/master-data.ts";
import { organisations } from "../src/lib/db/schema/organisation.ts";
import { vacancies, vacancyVersions } from "../src/lib/db/schema/recruitment.ts";
import { auditEvents } from "../src/lib/db/schema/system.ts";

const systemId = "00000000-0000-0000-0000-000000000000";
const ownerEmail = "hr@via-int.com";
const reason = "Publication requested for the Oman positions on the VIA hiring flyer.";
const baseRequirements = ["Strong technical and communication skills."];
const adverts = [
  {
    title: "Structural Engineer – Buildings — Salalah",
    position: "Structural Engineer",
    location: "Salalah",
    slug: "structural-engineer-buildings-salalah",
    summary:
      "VIA International Engineering Consultancy is seeking a Structural Engineer for a project-based building assignment in Salalah, Oman. Apply online using the form on this page.",
    responsibilities: [
      "Review structural drawings and technical submissions for building works.",
      "Coordinate structural issues with the design and site teams and document technical decisions.",
    ],
    qualification: "Relevant qualification in structural or civil engineering.",
    experience: "Relevant experience with building structures.",
    eligibility: [],
  },
  {
    title: "Civil Engineer — Salalah",
    position: "Civil Engineer",
    location: "Salalah",
    slug: "civil-engineer-salalah",
    summary:
      "VIA International Engineering Consultancy is seeking a Civil Engineer for a project-based assignment in Salalah, Oman. Apply online using the form on this page.",
    responsibilities: [
      "Review civil engineering drawings and documentation.",
      "Coordinate civil works with the project team and report on progress and technical issues.",
    ],
    qualification: "Relevant qualification in civil engineering.",
    experience: "Relevant experience in civil engineering project delivery or site supervision.",
    eligibility: [],
  },
  {
    title: "HSE Engineer – Bridge — Sohar",
    position: "HSE Engineer",
    location: "Sohar",
    slug: "hse-engineer-bridge-sohar",
    summary:
      "VIA International Engineering Consultancy is seeking an HSE Engineer for a project-based bridge assignment in Sohar, Oman. This vacancy is open to Omani nationals only. Apply online using the form on this page.",
    responsibilities: [
      "Monitor health, safety and environmental practices on the bridge construction site.",
      "Review site risks and inspections, and follow up on corrective actions with the project team.",
    ],
    qualification:
      "Relevant qualification in health, safety and environment, engineering, or a related discipline.",
    experience: "Relevant HSE experience on bridge or civil infrastructure construction projects.",
    eligibility: ["Omani nationals only."],
  },
] as const;

async function publish(organisationId: string, apply: boolean) {
  return getDatabaseClient().transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL lock_timeout = '5s'`);
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${"vacancy-public-slug:" + organisationId},0))`,
    );
    const [organisation] = await tx
      .select({ id: organisations.id })
      .from(organisations)
      .where(
        and(
          eq(organisations.id, organisationId),
          eq(organisations.name, "VIA International"),
          eq(organisations.isActive, true),
          isNull(organisations.archivedAt),
        ),
      );
    if (!organisation) throw new Error("Expected active VIA International organisation not found.");

    const owners = await tx
      .selectDistinct({ id: employees.id })
      .from(employees)
      .innerJoin(
        users,
        and(eq(users.employeeId, employees.id), eq(users.organisationId, organisationId)),
      )
      .innerJoin(
        userRoles,
        and(eq(userRoles.userId, users.id), eq(userRoles.organisationId, organisationId)),
      )
      .innerJoin(
        roles,
        and(eq(roles.id, userRoles.roleId), eq(roles.code, "HR"), isNull(roles.archivedAt)),
      )
      .where(
        and(
          eq(employees.organisationId, organisationId),
          eq(employees.workEmail, ownerEmail),
          eq(users.workspaceEmail, ownerEmail),
          eq(employees.status, "Active"),
          eq(users.status, "Active"),
          isNull(employees.archivedAt),
          isNull(users.archivedAt),
        ),
      );
    if (owners.length !== 1) throw new Error("Expected exactly one active HR vacancy owner.");

    type MasterTable =
      | typeof locations
      | typeof positions
      | typeof departments
      | typeof employmentTypes
      | typeof grades;
    async function findMaster(table: MasterTable, name: string) {
      const rows = await tx
        .select({ id: table.id, active: table.isActive, archivedAt: table.archivedAt })
        .from(table)
        .where(
          and(eq(table.organisationId, organisationId), sql`lower(${table.name}) = lower(${name})`),
        );
      if (rows.length > 1 || (rows[0] && (!rows[0].active || rows[0].archivedAt)))
        throw new Error(`Review the existing master record for ${name}.`);
      return rows[0]?.id;
    }

    const departmentId = await findMaster(departments, "Engineering");
    const gradeId = await findMaster(grades, "Engineers");
    const employmentTypeId = await findMaster(employmentTypes, "Project Assignment");
    const salalahId = await findMaster(locations, "Salalah");
    let soharId = await findMaster(locations, "Sohar");
    if (!departmentId || !gradeId || !employmentTypeId || !salalahId)
      throw new Error("Required recruitment settings are missing.");

    const plan = [];
    for (const advert of adverts) {
      const positionId = await findMaster(positions, advert.position);
      if (!positionId) throw new Error(`Missing active position: ${advert.position}.`);
      const locationId = advert.location === "Salalah" ? salalahId : soharId;
      const existing = await tx
        .select({
          title: vacancies.title,
          slug: vacancies.publicSlug,
          status: vacancies.status,
          archivedAt: vacancies.archivedAt,
          locationId: vacancies.locationId,
          positionId: vacancies.positionId,
        })
        .from(vacancies)
        .where(
          and(
            eq(vacancies.organisationId, organisationId),
            or(
              eq(vacancies.publicSlug, advert.slug),
              and(
                isNull(vacancies.archivedAt),
                or(
                  sql`lower(${vacancies.title}) = lower(${advert.title})`,
                  locationId
                    ? and(
                        eq(vacancies.locationId, locationId),
                        eq(vacancies.positionId, positionId),
                      )
                    : undefined,
                ),
              ),
            ),
          ),
        );
      if (
        existing.length > 0 &&
        !(
          existing.length === 1 &&
          existing[0]!.slug === advert.slug &&
          existing[0]!.status === "Open" &&
          !existing[0]!.archivedAt &&
          existing[0]!.locationId === locationId &&
          existing[0]!.positionId === positionId
        )
      ) {
        throw new Error(
          `A related record exists for ${advert.title}. Review it before publishing: ${existing.map((job) => job.status + " " + job.title).join(", ")}`,
        );
      }
      plan.push({ advert, positionId, alreadyLive: existing.length === 1 });
    }

    if (!apply)
      return {
        mode: "dry-run",
        createSoharLocation: !soharId,
        adverts: plan.map(({ advert, alreadyLive }) => ({
          title: advert.title,
          slug: advert.slug,
          alreadyLive,
        })),
      };

    if (!soharId) {
      const [location] = await tx
        .insert(locations)
        .values({
          organisationId,
          name: "Sohar",
          city: "Sohar",
          country: "Oman",
          timezone: "Asia/Muscat",
          isClockInSite: false,
          createdBy: systemId,
          updatedBy: systemId,
        })
        .returning({ id: locations.id });
      if (!location) throw new Error("Could not create the Sohar project location.");
      soharId = location.id;
      await tx.insert(auditEvents).values({
        organisationId,
        actorUserId: systemId,
        actorDisplayName: "VIA publication script",
        activeRole: "System",
        actorRoles: ["System"],
        action: "create",
        module: "settings",
        entityType: "location",
        entityId: soharId,
        afterSummary: { name: "Sohar", isClockInSite: false },
        reason,
        riskLevel: "Medium",
      });
    }

    for (const { advert, positionId, alreadyLive } of plan) {
      if (alreadyLive) continue;
      const responsibilities = [...advert.responsibilities];
      const mandatoryCriteria = [...advert.eligibility, advert.qualification];
      const requirements = [...mandatoryCriteria, advert.experience, ...baseRequirements];
      const [vacancy] = await tx
        .insert(vacancies)
        .values({
          organisationId,
          title: advert.title,
          positionId,
          gradeId,
          departmentId,
          employmentTypeId,
          locationId: advert.location === "Salalah" ? salalahId : soharId,
          assignedOwnerId: owners[0]!.id,
          status: "Open",
          summary: advert.summary,
          responsibilities,
          requirements,
          mandatoryCriteria,
          headcount: 1,
          applicantCount: 0,
          salaryVisibleToPublic: false,
          hiringReason: "Project-based recruitment",
          education: advert.qualification,
          minimumExperience: advert.experience,
          skills: { required: [advert.experience, ...baseRequirements], preferred: [] },
          certifications: [],
          languages: [],
          screeningQuestions: [],
          notes: "",
          acceptsInternalApplications: true,
          acceptsEmployeeReferrals: true,
          createdBy: systemId,
          updatedBy: systemId,
        })
        .returning({ id: vacancies.id, slug: vacancies.publicSlug });
      if (vacancy?.slug !== advert.slug)
        throw new Error(`Public URL conflict for ${advert.title}; publication rolled back.`);
      await tx.insert(vacancyVersions).values({
        organisationId,
        vacancyId: vacancy.id,
        versionNumber: 1,
        responsibilities,
        requirements,
        mandatoryCriteria,
        createdBy: systemId,
      });
      await tx.insert(auditEvents).values({
        organisationId,
        actorUserId: systemId,
        actorDisplayName: "VIA publication script",
        activeRole: "System",
        actorRoles: ["System"],
        action: "publish",
        module: "recruitment",
        entityType: "vacancy",
        entityId: vacancy.id,
        afterSummary: {
          title: advert.title,
          location: advert.location,
          publicSlug: vacancy.slug,
          status: "Open",
        },
        reason,
        riskLevel: "High",
      });
    }
    return {
      mode: "applied",
      adverts: plan.map(({ advert, alreadyLive }) => ({
        title: advert.title,
        slug: advert.slug,
        alreadyLive,
      })),
    };
  });
}

const [mode, ...extra] = process.argv.slice(2);
const organisationId = process.env.VIA_HR_ORGANISATION_ID;
try {
  if (
    extra.length ||
    (mode !== "--dry-run" && mode !== "--apply") ||
    !organisationId ||
    !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(organisationId)
  )
    throw new Error("Run with --dry-run or --apply and the configured VIA organisation ID.");
  console.log(JSON.stringify(await publish(organisationId, mode === "--apply")));
} finally {
  await closeDatabaseConnection();
}
