import "@tanstack/react-start/server-only";
import { and, eq, isNull } from "drizzle-orm";
import { getDatabaseClient } from "../client.ts";
import { employees } from "../schema/employee.ts";

type Transaction = Parameters<
  Parameters<ReturnType<typeof getDatabaseClient>["transaction"]>[0]
>[0];

export async function delegatedReviewer(
  tx: Transaction,
  organisationId: string,
  role: string,
  employeeId?: string | null,
  requireNamed = false,
) {
  const [reviewer] = employeeId
    ? await tx
        .select({ id: employees.id, name: employees.legalName })
        .from(employees)
        .where(
          and(
            eq(employees.organisationId, organisationId),
            eq(employees.id, employeeId),
            isNull(employees.archivedAt),
          ),
        )
        .limit(1)
    : [];
  if (requireNamed && !reviewer)
    throw new Error("Assign a reviewer before deciding on their behalf.");
  return { role, ...(reviewer ? { employeeId: reviewer.id, name: reviewer.name } : {}) };
}
