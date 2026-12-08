import { isApprovalTask, PROFILE_DECISION_MODULES } from "./request-tracking.ts";
import type { AppTask } from "./task-service.ts";

export const REQUEST_DETAIL_DECISION_MODULES = [
  ...PROFILE_DECISION_MODULES,
  "Travel",
  "Documents",
  "Training certificates",
  "Profile updates",
  "Objectives",
  "Referrals",
  "Offers",
  "Payroll",
] as const;
type DecisionModule = (typeof REQUEST_DETAIL_DECISION_MODULES)[number];

const decisionSource: Record<DecisionModule, string> = {
  Leave: "leave-request",
  Timesheets: "timesheet",
  Overtime: "overtime-claim",
  "Attendance corrections": "attendance-correction",
  "Time Away": "time-away",
  Visits: "site-visit-request",
  Training: "training-request",
  Travel: "travel-request",
  Documents: "employee-document",
  "Training certificates": "training-record",
  "Profile updates": "employee",
  Objectives: "employee-goal",
  Referrals: "candidate-recommendation",
  Offers: "offer",
  Payroll: "payroll-period",
};

export function isRequestDetailDecisionModule(module: string): module is DecisionModule {
  return (REQUEST_DETAIL_DECISION_MODULES as readonly string[]).includes(module);
}

export function travelApprovalStage(taskId: string) {
  if (taskId.startsWith("travel-manager-") || taskId.startsWith("independent-hr-review-Travel-"))
    return "Manager";
  if (taskId.startsWith("travel-hr-")) return "HR";
  if (taskId.startsWith("travel-accounts-")) return "Accounts";
  return undefined;
}
export const TRAVEL_BOOKING_APPROVAL_PREFIX = "travel-booking-accounts-";

export function requestDetailModuleForTask(task: Pick<AppTask, "id" | "sourceType" | "title">) {
  const module = REQUEST_DETAIL_DECISION_MODULES.find(
    (module) => decisionSource[module] === task.sourceType,
  );
  if (!module || !isApprovalTask(task)) return undefined;
  if (
    module === "Travel" &&
    !travelApprovalStage(task.id) &&
    !task.id.startsWith("travel-close-") &&
    !task.id.startsWith(TRAVEL_BOOKING_APPROVAL_PREFIX)
  )
    return undefined;
  if (module === "Documents" && !task.id.startsWith("document-verify-")) return undefined;
  if (
    module === "Profile updates" &&
    !/^(employment-hr-|independent-hr-review-Employment Confirmation-)/.test(task.id)
  )
    return undefined;
  return module;
}

export function matchingRequestApprovalTask(
  tasks: readonly AppTask[],
  module: string,
  requestId: string,
  viewerEmployeeId?: string,
  exactTaskId?: string,
) {
  if (!isRequestDetailDecisionModule(module)) return undefined;
  return tasks.find(
    (task) =>
      task.sourceId === requestId &&
      (!exactTaskId || task.id === exactTaskId) &&
      requestDetailModuleForTask(task) === module &&
      (!viewerEmployeeId || task.subjectEmployeeId !== viewerEmployeeId) &&
      Number.isSafeInteger(task.sourceVersion) &&
      (task.sourceVersion ?? 0) > 0,
  );
}

export type RequestDetailDecision = {
  module: DecisionModule;
  version: number;
  mode: "assigned" | "delegated" | "self-attendance";
  objectiveCompletion?: boolean;
  reviewDetails?: Record<string, string>;
  travelClosure?: boolean;
  travelBooking?: { id: string; name: string; details: string; estimate: number; currency: string };
  document?: {
    fileId: string;
    fields: {
      key: string;
      label: string;
      kind: "text" | "date" | "year";
      required: boolean;
      value: string;
    }[];
    configured: boolean;
  };
  allocation?: {
    requestedDays: number;
    sources: {
      policyId: string;
      policyName: string;
      leaveYear: number;
      balanceDays: number;
      isPaid: boolean;
    }[];
  };
};
