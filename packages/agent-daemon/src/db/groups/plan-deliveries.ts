import { verifiedHistory } from "../../sandbox/worktree-transaction.js";
import { matchesGroupDelivery } from "../../group-plan/delivery.js";
import type Database from "better-sqlite3";
import type { DeliveryDiagnostic } from "../../system/delivery-diagnostic.js";
import { GROUP_BOARD_TASK_SELECT, parseGroupBoardTask, type GroupBoardTaskRaw, type GroupBoardTaskRow } from "./board-records.js";

/** Read-only evidence tied to the executor attempt and the exact Git commit. */
export function createPlanDeliveries(db: Database.Database) {
  /** The first terminal delivery can follow an input clarification. Later worker
   * conversations must not silently replace the commit that the lead reviewed. */
  function groupStepReceipt(taskId: string) {
    const row = db.prepare(`SELECT a.id AS attemptId, a.status,
      json_extract(a.receipt_json, '$.snapshot') AS snapshotJson, a.group_delivery_version AS groupDeliveryVersion,
      t.isolation AS isolation, t.base_ref AS baseRef, json_extract(a.receipt_json, '$.commitSha') AS commitSha,
      json_extract(w.event_json, '$.changedFiles') AS changedFiles,
      substr(json_extract(w.event_json, '$.diffStat'),1,1000) AS diffStat,
      json_extract(a.receipt_json, '$.delivery') AS delivery,
      json_extract(a.receipt_json, '$.evidence') AS evidence,
      json_extract(a.receipt_json, '$.files.outcome') AS fileOutcome,
      json_extract(a.receipt_json, '$.files.applied') AS appliedFiles,
      json_extract(a.receipt_json, '$.files.required') AS required,
      json_extract(a.receipt_json, '$.files.missing') AS missing,
      json_extract(a.receipt_json, '$.diagnostic') AS diagnosticJson,
      json_extract(a.receipt_json, '$.checks') AS checksJson,
      json_extract(a.receipt_json, '$.interventions.actions') AS interventionsJson,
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
        { attemptId: string; snapshotJson?: string; status: string; groupDeliveryVersion: number; isolation?: "local" | "worktree"; baseRef?: string; commitSha?: string; delivery?: string; evidence?: string;
          fileOutcome?: string; appliedFiles?: number; required?: number; missing?: number; diagnosticJson?: string | null;
          checksJson?: string | null; interventionsJson?: string | null;
          changedFiles: number | null; diffStat: string | null; stage?: string; summary?: string; noRecordedActions: number } | undefined;
    if (!row) return;
    // CLI tools run outside tool_calls. Only a failed planning call may use that
    // log to rule out a retry. Completed work is described by its verified Git event.
    const { noRecordedActions, diagnosticJson, checksJson, interventionsJson, ...proof } = row;
    let diagnostic: DeliveryDiagnostic | undefined;
    if (diagnosticJson) {
      try {
        const parsed = JSON.parse(diagnosticJson) as DeliveryDiagnostic;
        if (parsed && typeof parsed === "object" && typeof parsed.cause === "string") diagnostic = parsed;
      } catch {
        diagnostic = undefined;
      }
    }
    // Host-observed command checks (strictly runner/status/exitCode, never raw command lines or secrets).
    let checks: Array<{ runner: string; status: string; exitCode?: number }> | undefined;
    if (checksJson) {
      try {
        const parsed = JSON.parse(checksJson) as unknown;
        if (Array.isArray(parsed)) {
          const list = parsed
            .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
            .map(item => ({
              runner: typeof item.runner === "string" ? item.runner.slice(0, 40) : "check",
              status: typeof item.status === "string" ? item.status.slice(0, 24) : "unknown",
              ...(typeof item.exitCode === "number" && Number.isFinite(item.exitCode) ? { exitCode: item.exitCode } : {})
            }))
            .slice(0, 12);
          if (list.length) checks = list;
        }
      } catch {
        checks = undefined;
      }
    }
    let interventions: string[] | undefined;
    if (interventionsJson) {
      try {
        const parsed = JSON.parse(interventionsJson) as unknown;
        if (Array.isArray(parsed)) {
          const unique = [...new Set(parsed.filter((item): item is string => typeof item === "string" && item.length <= 32))];
          if (unique.length) interventions = unique;
        }
      } catch {
        interventions = undefined;
      }
    }
    const toolStats = db.prepare(`SELECT
        COUNT(*) AS total,
        COALESCE(SUM(CASE WHEN tool_name IN ('pty.execCommand','pty_execCommand') THEN 1 ELSE 0 END), 0) AS terminalCommands,
        COALESCE(SUM(CASE WHEN tool_name IN ('fs.writeFile','fs_writeFile','fs.editFile','fs_editFile','fs.writeAsset','fs_writeAsset') THEN 1 ELSE 0 END), 0) AS fileWrites
      FROM tool_calls WHERE task_id=? AND (attempt_id=? OR attempt_id IS NULL)`).get(taskId, row.attemptId) as
      { total: number; terminalCommands: number; fileWrites: number } | undefined;
    const observedTools = toolStats && toolStats.total > 0
      ? {
          total: Number(toolStats.total) || 0,
          terminalCommands: Number(toolStats.terminalCommands) || 0,
          fileWrites: Number(toolStats.fileWrites) || 0
        }
      : undefined;
    const retryablePlanningFailure = row.status === "failed" && row.stage === "planning" && !!noRecordedActions &&
      !row.commitSha && ["请求超时", "无法连接到服务端点"].includes(row.summary ?? "");
    return {
      ...proof,
      ...(diagnostic && { diagnostic }),
      ...(checks && { checks }),
      ...(interventions && { interventions }),
      ...(observedTools && { observedTools }),
      ...(retryablePlanningFailure && { retryablePlanningFailure })
    };
  }

  function verifiedGroupCommit(step: GroupBoardTaskRow) {
    const proof = step.taskId ? groupStepReceipt(step.taskId) : undefined;
    const required = step.deliveryContract?.outputs.length ?? 0;
    if (!step.planKind || !proof?.commitSha || !proof.baseRef) return;
    if (proof.groupDeliveryVersion === 2 || step.planKind === "edit") {
      const binding = db.prepare(`SELECT t.workspace_path AS root, t.branch_name AS branch,
        json_extract(a.receipt_json,'$.revision.tree') AS tree, json_extract(a.receipt_json,'$.baseTree') AS baseTree,
        json_extract(a.receipt_json,'$.baseRef') AS original, json_extract(a.receipt_json,'$.revision.parent') AS parent,
        a.legacy_group_base AS legacyBase, a.operation_id AS operationId FROM group_board_tasks b JOIN tasks t ON b.task_id=t.id
        JOIN task_attempts a ON a.task_id=t.id AND a.id=b.delivery_attempt_id
        JOIN group_plans p ON p.group_id=b.group_id AND p.source_id=b.plan_source AND p.thread_id=t.group_thread_id
        WHERE b.id=? AND b.group_id=? AND b.plan_source=? AND b.plan_kind=? AND b.status='completed'
        AND b.task_id=? AND a.id=? AND json_extract(a.receipt_json,'$.status')='completed'`)
        .get(step.id, step.groupId, String(step.planSourceId), step.planKind, step.taskId, proof.attemptId) as
        {root: string; branch: string; tree: string; baseTree: string; original: string; legacyBase: string | null; parent: string; operationId: string} | undefined;
      const edit = step.planKind === "edit";
      if (!binding) return;
      const legacy = binding.legacyBase === proof.baseRef && binding.original == null && binding.baseTree == null;
      if (!legacy && (binding.original !== proof.baseRef ||
          edit && (!binding.operationId || !binding.parent || binding.parent === proof.commitSha))) return;
      if (edit && proof.fileOutcome !== "satisfied") return;
      if (!verifiedHistory(binding.root, binding.branch, proof.baseRef, proof.commitSha, binding.tree, binding.baseTree,
          step.deliveryContract?.outputs ?? [], edit, legacy)) return;
    }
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
    const dependencies = [...new Set((step.dependencyIds ?? []).map(id => {
      const row = parent.get(id, step.groupId, String(step.planSourceId)) as GroupBoardTaskRaw | undefined;
      const sha = row && verifiedGroupCommit(parseGroupBoardTask(row));
      if (!sha) throw new Error("前置任务缺少有效交付提交，已停止下游执行。");
      return sha;
    }))];
    // Reuse the exact original prerequisite merge (or root HEAD), never today's workspace tip.
    const original = step.failureHistory?.find(item => item.baseRef)?.baseRef;
    return original ? [original] : dependencies;
  }

  return { groupStepReceipt, validGroupDelivery, groupDependencyCommits };
}
