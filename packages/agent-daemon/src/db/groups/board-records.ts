import type { GroupStepKind } from "./plans.js";
import type { GroupBoardTaskProgress, GroupBoardTaskStatus } from "@myagent/protocol-sdk";
import type { StepFailureRecord } from "../../system/delivery-diagnostic.js";

export const GROUP_BOARD_TASK_SELECT =
  "SELECT id, group_id as groupId, title, instruction, publisher, status, plan_source as planSource, CASE WHEN plan_source IS NOT NULL THEN COALESCE((SELECT COALESCE(p.thread_id, 'gth_' || p.group_id) FROM group_plans p WHERE p.source_id = CAST(group_board_tasks.plan_source AS INTEGER) AND p.group_id = group_board_tasks.group_id), (SELECT t.group_thread_id FROM tasks t WHERE t.id = group_board_tasks.task_id AND t.group_id = group_board_tasks.group_id)) ELSE NULL END as planThreadId, plan_kind as planKind, plan_contract as planContract, plan_dependencies as planDependencies, prerequisite_id as prerequisiteId, assignee_bot_id as assigneeBotId, claimed_by_bot_id as claimedByBotId, task_id as taskId, progress, output, error, failure_history as failureHistory, created_at as createdAt, updated_at as updatedAt, completed_at as completedAt FROM group_board_tasks";

export interface GroupBoardTaskRow {
  id: string;
  groupId: string;
  title: string;
  instruction: string;
  /** 发布者：user 或 Bot ID */
  publisher: string;
  status: GroupBoardTaskStatus;
  planSourceId?: number;
  planThreadId?: string | null;
  planKind?: GroupStepKind;
  deliveryContract?: import("../../delivery/contract.js").DeliveryContract;
  dependencyIds?: string[];
  prerequisiteId: string | null;
  assigneeBotId: string | null;
  claimedByBotId: string | null;
  /** 认领后绑定的执行任务（worker task） */
  taskId: string | null;
  progress: GroupBoardTaskProgress[];
  output: string | null;
  error: string | null;
  /** 历史失败诊断记录（跨重试保留，供总控识别重复失败与重试上下文接续）。 */
  failureHistory?: StepFailureRecord[];
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
}

export type GroupBoardTaskRaw = Omit<GroupBoardTaskRow, "progress" | "failureHistory"> & {
  progress: string;
  failureHistory?: string | null;
  planSource?: string;
  planDependencies?: string;
  planContract?: string;
};

export function parseGroupBoardTask(row: GroupBoardTaskRaw): GroupBoardTaskRow {
  let progress: GroupBoardTaskProgress[] = [];
  try {
    const parsed = JSON.parse(row.progress) as unknown;
    if (Array.isArray(parsed)) progress = parsed as GroupBoardTaskProgress[];
  } catch {
    progress = [];
  }
  let failureHistory: StepFailureRecord[] | undefined;
  if (row.failureHistory) {
    try {
      const parsed = JSON.parse(row.failureHistory) as unknown;
      if (Array.isArray(parsed) && parsed.length > 0) failureHistory = parsed as StepFailureRecord[];
    } catch {
      failureHistory = undefined;
    }
  }
  const { planSource, planKind, planDependencies, planContract, failureHistory: _rawHistory, ...rest } = row;
  return {
    ...rest,
    progress,
    ...(failureHistory ? { failureHistory } : {}),
    ...(planSource ? {
      planSourceId: Number(planSource), planKind: planKind ?? "general",
      dependencyIds: JSON.parse(planDependencies || "[]") as string[],
      ...(planContract && { deliveryContract: JSON.parse(planContract) })
    } : {})
  };
}
