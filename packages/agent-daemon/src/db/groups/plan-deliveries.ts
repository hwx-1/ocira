import { matchesGroupDelivery } from "../../group-plan/delivery.js";
import type Database from "better-sqlite3";
import type { DeliveryDiagnostic } from "../../system/delivery-diagnostic.js";
import { GROUP_BOARD_TASK_SELECT, parseGroupBoardTask, type GroupBoardTaskRaw, type GroupBoardTaskRow } from "./board-records.js";

/** Read-only evidence tied to the executor attempt and the exact Git commit. */
export function createPlanDeliveries(db: Database.Database) {
  /** The first terminal delivery can follow an input clarification. Later worker
   * conversations must not silently replace the commit that the lead reviewed. */
  function groupStepReceipt(taskId: string) {
    const row = db.prepare(`SELECT a.status, a.group_delivery_version AS groupDeliveryVersion,
      t.isolation AS isolation,
      t.base_ref AS baseRef, json_extract(a.receipt_json, '$.commitSha') AS commitSha,
      json_extract(w.event_json, '$.changedFiles') AS changedFiles,
      substr(json_extract(w.event_json, '$.diffStat'),1,1000) AS diffStat,
      json_extract(a.receipt_json, '$.delivery') AS delivery,
      json_extract(a.receipt_json, '$.evidence') AS evidence,
      json_extract(a.receipt_json, '$.files.outcome') AS fileOutcome,
      json_extract(a.receipt_json, '$.files.applied') AS appliedFiles,
      json_extract(a.receipt_json, '$.files.required') AS required,
      json_extract(a.receipt_json, '$.files.missing') AS missing,
      json_extract(a.receipt_json, '$.diagnostic') AS diagnosticJson,
      json_extract(e.event_json, '$.failure.stage') AS stage,
      json_extract(e.event_json, '$.failure.summary') AS summary,
      a.status='failed' AND NOT EXISTS (SELECT 1 FROM tool_calls WHERE task_id=a.task_id)
        AND NOT EXISTS (SELECT 1 FROM approvals WHERE task_id=a.task_id) AS noRecordedActions
      FROM task_attempts a JOIN tasks t ON t.id=a.task_id
      JOIN group_board_tasks b ON b.task_id=t.id AND b.group_id=t.group_id AND b.claimed_by_bot_id=t.bot_id
      LEFT JOIN task_events e ON e.seq=a.receipt_seq AND e.task_id=a.task_id
      LEFT JOIN task_events w ON w.seq=(
        SELECT seq FROM task_events WHERE task_id=a.task_id AND seq<a.receipt_seq AND json_valid(event_json)
          AND json_extract(event_json,'$.type')='worktree.committed'
          AND json_extract(event_json,'$.attemptId')=a.id
          AND json_extract(event_json,'$.commitSha')=json_extract(a.receipt_json,'$.commitSha')
        ORDER BY seq DESC LIMIT 1)
      WHERE a.task_id=? AND b.plan_source IS NOT NULL AND a.status IN ('completed','failed','interrupted','cancelled') AND a.receipt_json IS NOT NULL
        AND (b.delivery_attempt_id IS NULL OR a.id=b.delivery_attempt_id)
      ORDER BY a.round, a.receipt_seq DESC LIMIT 1`).get(taskId) as
        { status: string; groupDeliveryVersion: number; isolation?: "local" | "worktree"; baseRef?: string; commitSha?: string; delivery?: string; evidence?: string;
          fileOutcome?: string; appliedFiles?: number; required?: number; missing?: number; diagnosticJson?: string | null;
          changedFiles: number | null; diffStat: string | null; stage?: string; summary?: string; noRecordedActions: number } | undefined;
    if (!row) return;
    // CLI tools run outside tool_calls. Only a failed planning call may use that
    // log to rule out a retry. Completed work is described by its verified Git event.
    const { noRecordedActions, diagnosticJson, ...proof } = row;
    let diagnostic: DeliveryDiagnostic | undefined;
    if (diagnosticJson) {
      try {
        const parsed = JSON.parse(diagnosticJson) as DeliveryDiagnostic;
        if (parsed && typeof parsed === "object" && typeof parsed.cause === "string") diagnostic = parsed;
      } catch {
        diagnostic = undefined;
      }
    }
    const retryablePlanningFailure = row.status === "failed" && row.stage === "planning" && !!noRecordedActions &&
      !row.commitSha && ["请求超时", "无法连接到服务端点"].includes(row.summary ?? "");
    return {
      ...proof,
      ...(diagnostic && { diagnostic }),
      ...(retryablePlanningFailure && { retryablePlanningFailure })
    };
  }

  function verifiedGroupCommit(step: GroupBoardTaskRow) {
    const proof = step.taskId ? groupStepReceipt(step.taskId) : undefined;
    const required = step.deliveryContract?.outputs.length ?? 0;
    return step.status === "completed" && !!step.output?.trim() &&
      proof?.status === "completed" && proof.delivery === "task_branch" &&
      (!proof.fileOutcome || proof.fileOutcome === "satisfied") &&
      (!required || proof.required === required && proof.missing === 0 && proof.fileOutcome === "satisfied") &&
      (proof.evidence === "executor" || proof.evidence === "user_review") &&
      matchesGroupDelivery(step.planKind, proof) &&
      /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(proof.commitSha ?? "") ? proof.commitSha : undefined;
  }

  function validGroupDelivery(step: GroupBoardTaskRow) {
    if (verifiedGroupCommit(step)) return true;
    const proof = step.taskId ? groupStepReceipt(step.taskId) : undefined;
    if (!proof || proof.isolation !== "local") return false;
    const required = step.deliveryContract?.outputs.length ?? 0;
    const editSatisfied = step.planKind !== "edit" || (proof.appliedFiles ?? 0) > 0;
    return step.status === "completed" && !!step.output?.trim() &&
      proof.status === "completed" && proof.delivery === "workspace" &&
      (!proof.fileOutcome || proof.fileOutcome === "satisfied") &&
      (!required || (proof.required === required && proof.missing === 0 && proof.fileOutcome === "satisfied")) &&
      editSatisfied &&
      (proof.evidence === "executor" || proof.evidence === "user_review");
  }

  function groupDependencyCommits(taskId: string): string[] {
    const raw = db.prepare(GROUP_BOARD_TASK_SELECT + " WHERE task_id=? AND plan_source IS NOT NULL AND status='claimed'")
      .get(taskId) as GroupBoardTaskRaw | undefined;
    if (!raw) return [];
    const step = parseGroupBoardTask(raw);
    const parent = db.prepare(GROUP_BOARD_TASK_SELECT + " WHERE id=? AND group_id=? AND plan_source=?");
    return [...new Set((step.dependencyIds ?? []).map(id => {
      const row = parent.get(id, step.groupId, String(step.planSourceId)) as GroupBoardTaskRaw | undefined;
      const sha = row && verifiedGroupCommit(parseGroupBoardTask(row));
      if (!sha) throw new Error("前置任务缺少有效交付提交，已停止下游执行。");
      return sha;
    }))];
  }

  return { groupStepReceipt, validGroupDelivery, groupDependencyCommits };
}
