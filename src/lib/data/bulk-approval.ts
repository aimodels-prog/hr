import type { AppTask } from "./task-service.ts";

export const BULK_APPROVAL_CHUNK_SIZE = 20;
export const BULK_APPROVAL_SELECTION_LIMIT = 100;

export interface BulkApprovalSelection {
  taskId: string;
  version: number;
}

export interface BulkApprovalOption extends BulkApprovalSelection {
  date: string;
  summary: string;
}

export interface BulkApprovalResult {
  taskId: string;
  outcome: "recorded" | "changed" | "review";
}

const rules = {
  "leave-hr-": { source: "leave-request", kind: "Leave", stage: "Pending HR", roles: ["HR"] },
  "leave-manager-": {
    source: "leave-request",
    kind: "Leave",
    stage: "Pending Line Manager",
    roles: ["HR", "Line Manager"],
  },
  "attendance-hr-": {
    source: "attendance-correction",
    kind: "Attendance Correction",
    stage: "Pending HR",
    roles: ["HR"],
  },
  "attendance-manager-": {
    source: "attendance-correction",
    kind: "Attendance Correction",
    stage: "Pending Manager",
    roles: ["HR", "Line Manager"],
  },
  "site-visit-hr-": {
    source: "site-visit-request",
    kind: "Visit",
    stage: "Pending HR",
    roles: ["HR"],
  },
  "time-away-hr-": { source: "time-away", kind: "Time Away", stage: "Pending HR", roles: ["HR"] },
} as const;

/** The queue defines the actor's current step. Never trust a client-supplied module or target ID. */
export function bulkApprovalRule(task: AppTask, role: string, employeeId: string | undefined) {
  if (
    !employeeId ||
    !task.subjectEmployeeId ||
    task.subjectEmployeeId === employeeId ||
    task.state === "Blocked" ||
    !Number.isSafeInteger(task.sourceVersion) ||
    (task.sourceVersion ?? 0) < 1
  )
    return null;
  for (const [prefix, rule] of Object.entries(rules)) {
    if (
      task.id === `${prefix}${task.sourceId}` &&
      task.sourceType === rule.source &&
      (rule.roles as readonly string[]).includes(role)
    )
      return rule;
  }
  return null;
}

export function isCurrentBulkSelection(
  option: BulkApprovalOption | undefined,
  item: BulkApprovalSelection,
) {
  return option?.taskId === item.taskId && option.version === item.version;
}
