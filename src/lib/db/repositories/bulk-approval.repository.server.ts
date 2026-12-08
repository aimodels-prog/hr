import "@tanstack/react-start/server-only";

import { sql } from "drizzle-orm";
import { getDatabaseClient } from "../client.ts";
import type { AuditActorContext } from "./master-data.repository.server.ts";
import { listTasksForActorInDatabase } from "./task.repository.server.ts";
import {
  decideAttendanceCorrectionInDatabase,
  decideSiteVisitInDatabase,
} from "./attendance.repository.server.ts";
import { decideTimeAway } from "./time-away.repository.server.ts";
import { approveLeaveRequestInDatabase } from "./leave.repository.server.ts";
import { isApprovalTask } from "../../data/request-tracking.ts";
import {
  bulkApprovalRule,
  isCurrentBulkSelection,
  type BulkApprovalOption,
  type BulkApprovalResult,
  type BulkApprovalSelection,
} from "../../data/bulk-approval.ts";
import type { AppTask } from "../../data/task-service.ts";

type Candidate = { task: AppTask; option: BulkApprovalOption };

async function eligibleBulkApprovals(
  org: string,
  actor: AuditActorContext,
  requested?: ReadonlySet<string>,
) {
  if (!actor.userId || !actor.employeeId || !["HR", "Line Manager"].includes(actor.activeRole))
    return new Map<string, Candidate>();
  const tasks = (await listTasksForActorInDatabase(org, actor)).flatMap((task) => {
    if (!isApprovalTask(task) || (requested && !requested.has(task.id))) return [];
    const rule = bulkApprovalRule(task, actor.activeRole, actor.employeeId);
    return rule ? [{ task, rule }] : [];
  });
  if (!tasks.length) return new Map<string, Candidate>();
  const ids = [...new Set(tasks.map(({ task }) => task.sourceId))];
  const response = await getDatabaseClient().execute(sql`
    WITH targets AS (SELECT unnest(ARRAY[${sql.join(
      ids.map((id) => sql`${id}`),
      sql`, `,
    )}]::uuid[]) AS id),
    records AS (
      SELECT c.id, c.employee_id, c.created_by, c.record_version AS version, c.status::text AS stage,
        'Attendance Correction' AS kind, ar.date::text AS date,
        c.correction_type || ': ' || concat_ws(' · ',
          CASE WHEN c.proposed_clock_in IS NOT NULL THEN 'In ' || to_char(c.proposed_clock_in AT TIME ZONE coalesce(s.timezone,'Asia/Muscat'),'HH24:MI') END,
          CASE WHEN c.proposed_clock_out IS NOT NULL THEN 'Out ' || to_char(c.proposed_clock_out AT TIME ZONE coalesce(s.timezone,'Asia/Muscat'),'HH24:MI') END
        ) AS summary
      FROM targets t JOIN attendance_corrections c ON c.id=t.id
      JOIN attendance_records ar ON ar.id=c.attendance_record_id AND ar.organisation_id=c.organisation_id AND ar.archived_at IS NULL
      LEFT JOIN app_settings s ON s.organisation_id=c.organisation_id
      WHERE c.organisation_id=${org} AND c.archived_at IS NULL AND c.evidence_file_id IS NULL
        AND c.status IN ('Pending HR','Pending Manager')
      UNION ALL
      SELECT v.id, v.employee_id, v.created_by, v.record_version, v.status, 'Visit', v.date::text,
        v.start_time || '–' || v.end_time || ' · ' || v.destination
      FROM targets t JOIN site_visit_requests v ON v.id=t.id
      WHERE v.organisation_id=${org} AND v.archived_at IS NULL AND v.status='Pending HR'
        AND coalesce(v.details->'extension'->>'status','')<>'Pending'
      UNION ALL
      SELECT a.id, a.employee_id, a.created_by, a.record_version, a.status, 'Time Away', a.date::text,
        a.start_time || '–' || a.end_time || ' · ' || a.category || ' · Paid time on approval'
      FROM targets t JOIN time_away a ON a.id=t.id
      WHERE a.organisation_id=${org} AND a.archived_at IS NULL AND a.status='Pending HR'
      UNION ALL
      SELECT l.id, l.employee_id, l.created_by, l.record_version, l.status::text, 'Leave',
        CASE WHEN l.start_date=l.end_date THEN l.start_date::text ELSE l.start_date::text || ' to ' || l.end_date::text END,
        p.name || ' (' || trim_scale(l.working_days_requested)::text || ' working day(s))'
      FROM targets t JOIN leave_requests l ON l.id=t.id
      JOIN leave_policies p ON p.id=l.policy_id AND p.organisation_id=l.organisation_id
      WHERE l.organisation_id=${org} AND l.archived_at IS NULL AND l.attachment_file_id IS NULL
        AND p.type='Annual' AND p.archived_at IS NULL AND NOT p.requires_attachment
        AND l.pending_amendment IS NULL AND l.policy_snapshot->>'specialRequest' IS NULL
        AND l.policy_snapshot->>'noticeException' IS NULL
        AND ((l.status='Pending HR' AND l.chain_approvals @> '[{"role":"HR","status":"Pending"}]'::jsonb)
          OR (l.status='Pending Line Manager' AND l.chain_approvals @> '[{"role":"Line Manager","status":"Pending"}]'::jsonb))
    )
    SELECT r.id, r.employee_id, r.version, r.stage, r.kind, r.date, r.summary
    FROM records r JOIN employees e ON e.id=r.employee_id AND e.organisation_id=${org} AND e.archived_at IS NULL
    WHERE r.employee_id<>${actor.employeeId}::uuid AND r.created_by<>${actor.userId}::uuid
      AND NOT EXISTS (SELECT 1 FROM hr_independent_review_assignments a
        WHERE a.organisation_id=${org} AND a.request_id=r.id AND a.module=r.kind AND a.stage='HR' AND a.archived_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM users u JOIN user_roles ur ON ur.user_id=u.id AND ur.organisation_id=u.organisation_id
        JOIN roles ro ON ro.id=ur.role_id AND ro.code='HR' AND ro.archived_at IS NULL
        WHERE u.organisation_id=${org} AND u.employee_id=r.employee_id AND u.status='Active' AND u.archived_at IS NULL)
  `);
  const rows = response as unknown as Array<{
    id: string;
    employee_id: string;
    version: number;
    stage: string;
    kind: string;
    date: string;
    summary: string;
  }>;
  const byId = new Map(rows.map((row) => [`${row.kind}:${row.id}`, row]));
  return new Map<string, Candidate>(
    tasks.flatMap(({ task, rule }) => {
      const row = byId.get(`${rule.kind}:${task.sourceId}`);
      if (
        !row ||
        row.stage !== rule.stage ||
        row.employee_id !== task.subjectEmployeeId ||
        row.version !== task.sourceVersion
      )
        return [];
      return [
        [
          task.id,
          {
            task,
            option: { taskId: task.id, version: row.version, date: row.date, summary: row.summary },
          },
        ],
      ];
    }),
  );
}

export async function listBulkApprovalOptions(
  org: string,
  actor: AuditActorContext,
): Promise<BulkApprovalOption[]> {
  return [...(await eligibleBulkApprovals(org, actor)).values()].map(({ option }) => option);
}

export async function recordBulkApprovals(
  org: string,
  actor: AuditActorContext,
  items: readonly BulkApprovalSelection[],
  comment: string,
): Promise<BulkApprovalResult[]> {
  const eligible = await eligibleBulkApprovals(
    org,
    actor,
    new Set(items.map(({ taskId }) => taskId)),
  );
  const results: BulkApprovalResult[] = [];
  for (const item of items) {
    const candidate = eligible.get(item.taskId);
    if (!candidate || !isCurrentBulkSelection(candidate.option, item)) {
      results.push({ taskId: item.taskId, outcome: "changed" });
      continue;
    }
    const { task } = candidate;
    const note = `Bulk approval: ${comment}`;
    try {
      // No override: each existing decision path must authorize the signed-in actor and lock its own row.
      if (task.sourceType === "leave-request")
        await approveLeaveRequestInDatabase(
          org,
          task.sourceId,
          actor,
          "approve",
          note,
          undefined,
          undefined,
          item.version,
        );
      else if (task.sourceType === "attendance-correction")
        await decideAttendanceCorrectionInDatabase(
          org,
          task.sourceId,
          "approve",
          note,
          actor,
          item.version,
        );
      else if (task.sourceType === "site-visit-request")
        await decideSiteVisitInDatabase(
          org,
          task.sourceId,
          "approve",
          note,
          actor,
          undefined,
          item.version,
        );
      else if (task.sourceType === "time-away")
        await decideTimeAway(
          org,
          { id: task.sourceId, version: item.version, action: "Approve", note },
          actor,
        );
      else throw new Error("Unsupported bulk approval type.");
      results.push({ taskId: item.taskId, outcome: "recorded" });
    } catch {
      // Leave the record in its normal queue so the reviewer can see the exact validation details there.
      results.push({ taskId: item.taskId, outcome: "review" });
    }
  }
  return results;
}
