import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { defaultGroupThreadId } from "@myagent/protocol-sdk";
import { GROUP_BOARD_TASK_SELECT, parseGroupBoardTask, type GroupBoardTaskRaw, type GroupBoardTaskRow } from "./board-records.js";

export type PlanState = "executing" | "reviewing" | "paused" | "completed" | "cancelled";
export interface GroupPlanGuidance {
  messageId: number;
  content: string;
  botIds?: string[];
  createdAt: number;
}
export interface GroupPlan {
  sourceId: number;
  groupId: string;
  threadId: string;
  coordinatorId: string;
  state: PlanState;
  reviewCount: number;
  request: string;
  guidance: GroupPlanGuidance[];
}
export type GroupStepKind = "analysis" | "edit" | "verify" | "general";
export interface PlannedWork {
  deliveryContract?: import("../../delivery/contract.js").DeliveryContract;
  kind?: GroupStepKind;
  key: string;
  botId: string;
  title: string;
  instruction: string;
  dependencies: string[];
}

function parsePlanGuidance(raw?: string | null): GroupPlanGuidance[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is GroupPlanGuidance =>
      Boolean(item && typeof item === "object" && typeof item.content === "string" && item.content.trim())
    );
  } catch {
    return [];
  }
}

/** Plan rows own scheduling. Board items reuse the normal task/receipt transaction,
 * but never enter the unrelated open-claim pool. No authority is saved in a plan. */
export function createGroupPlansRepository(db: Database.Database) {
  function currentGroupPlan(groupId: string, threadId?: string | null): GroupPlan | undefined {
    const scopedThreadId = threadId?.trim() || defaultGroupThreadId(groupId);
    const row = db.prepare(`SELECT p.source_id AS sourceId,p.group_id AS groupId,
      COALESCE(p.thread_id, m.thread_id, 'gth_' || p.group_id) AS threadId,
      p.coordinator_id AS coordinatorId,
      p.state,p.review_count AS reviewCount,p.guidance_json AS guidanceJson,m.content AS request FROM group_plans p JOIN group_messages m
      ON m.id=p.source_id AND m.group_id=p.group_id AND m.sender='user'
      WHERE p.group_id=? AND COALESCE(p.thread_id, m.thread_id, 'gth_' || p.group_id)=?
      ORDER BY p.source_id DESC LIMIT 1`).get(groupId, scopedThreadId) as
      (Omit<GroupPlan, "guidance"> & { guidanceJson?: string | null }) | undefined;
    if (!row) return undefined;
    const { guidanceJson, ...rest } = row;
    return { ...rest, guidance: parsePlanGuidance(guidanceJson) };
  }

  function listActiveGroupPlans(groupId: string): GroupPlan[] {
    const rows = db.prepare(`SELECT p.source_id AS sourceId,p.group_id AS groupId,
      COALESCE(p.thread_id, m.thread_id, 'gth_' || p.group_id) AS threadId,
      p.coordinator_id AS coordinatorId,
      p.state,p.review_count AS reviewCount,p.guidance_json AS guidanceJson,m.content AS request FROM group_plans p JOIN group_messages m
      ON m.id=p.source_id AND m.group_id=p.group_id AND m.sender='user'
      WHERE p.group_id=? AND p.state NOT IN ('completed','cancelled')
      ORDER BY p.source_id DESC`).all(groupId) as
      Array<Omit<GroupPlan, "guidance"> & { guidanceJson?: string | null }>;
    return rows.map(({ guidanceJson, ...rest }) => ({ ...rest, guidance: parsePlanGuidance(guidanceJson) }));
  }

  function getGroupPlanBySource(groupId: string, sourceId: number): GroupPlan | undefined {
    const row = db.prepare(`SELECT p.source_id AS sourceId,p.group_id AS groupId,
      COALESCE(p.thread_id, m.thread_id, 'gth_' || p.group_id) AS threadId,
      p.coordinator_id AS coordinatorId,
      p.state,p.review_count AS reviewCount,p.guidance_json AS guidanceJson,m.content AS request FROM group_plans p JOIN group_messages m
      ON m.id=p.source_id AND m.group_id=p.group_id AND m.sender='user'
      WHERE p.group_id=? AND p.source_id=?`).get(groupId, sourceId) as
      (Omit<GroupPlan, "guidance"> & { guidanceJson?: string | null }) | undefined;
    if (!row) return undefined;
    const { guidanceJson, ...rest } = row;
    return { ...rest, guidance: parsePlanGuidance(guidanceJson) };
  }

  function appendGroupPlanGuidance(
    sourceId: number,
    entry: { messageId: number; content: string; botIds?: string[]; createdAt?: number }
  ): GroupPlanGuidance[] {
    return db.transaction(() => {
      const row = db.prepare("SELECT guidance_json AS guidanceJson FROM group_plans WHERE source_id=? AND state NOT IN ('completed','cancelled')")
        .get(sourceId) as { guidanceJson?: string | null } | undefined;
      if (!row) return [];
      const current = parsePlanGuidance(row.guidanceJson);
      if (current.some(item => item.messageId === entry.messageId)) return current;
      const next: GroupPlanGuidance[] = [
        ...current,
        {
          messageId: entry.messageId,
          content: entry.content.trim(),
          ...(entry.botIds && entry.botIds.length > 0 ? { botIds: [...new Set(entry.botIds)] } : {}),
          createdAt: entry.createdAt ?? Date.now()
        }
      ].slice(-24);
      db.prepare("UPDATE group_plans SET guidance_json=? WHERE source_id=?").run(JSON.stringify(next), sourceId);
      return next;
    })();
  }

  function publishGroupPlan(groupId: string, sourceId: number, coordinatorId: string, steps: PlannedWork[], threadId?: string | null) {
    db.transaction(() => {
      const msgThread = (db.prepare("SELECT thread_id AS threadId FROM group_messages WHERE group_id=? AND id=?")
        .get(groupId, sourceId) as { threadId?: string | null } | undefined)?.threadId;
      const scopedThreadId = threadId?.trim() || msgThread || defaultGroupThreadId(groupId);
      const prior = currentGroupPlan(groupId, scopedThreadId);
      if (prior && !["completed", "cancelled"].includes(prior.state)) throw new Error("请先处理当前计划");
      const now = Date.now();
      const ids = new Map(steps.map(s => [s.key, "bt_" + randomUUID().slice(0, 12)]));
      db.prepare(`INSERT INTO group_plans(source_id,group_id,thread_id,coordinator_id,state,created_at)
        VALUES(?,?,?,?,'executing',?)`).run(sourceId, groupId, scopedThreadId, coordinatorId, now);
      const insert = db.prepare(`INSERT INTO group_board_tasks(id,group_id,title,instruction,publisher,status,
        assignee_bot_id,plan_source,plan_dependencies,plan_kind,plan_contract,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`);
      for (const step of steps) {
        const deps = step.dependencies.map(key => {
          const id = ids.get(key);
          if (!id) throw new Error("找不到前置任务");
          return id;
        });
        insert.run(ids.get(step.key), groupId, step.title, step.instruction, coordinatorId,
          deps.length ? "waiting_dependency" : "queued", step.botId, String(sourceId), JSON.stringify(deps), step.kind ?? "general",
          step.deliveryContract ? JSON.stringify(step.deliveryContract) : null, now, now);
      }
    })();
  }

  function setGroupPlanState(sourceId: number, state: PlanState) {
    db.prepare(`UPDATE group_plans SET state=?, review_count=review_count+? WHERE source_id=?
      AND state NOT IN ('completed','cancelled')`).run(state, state === "reviewing" ? 1 : 0, sourceId);
  }

  function retryGroupStep(step: GroupBoardTaskRow) {
    return db.prepare(`UPDATE group_board_tasks SET status='queued', task_id=NULL, claimed_by_bot_id=NULL,
      delivery_attempt_id=NULL, output=NULL, error=NULL, completed_at=NULL, updated_at=? WHERE id=? AND status='failed' AND plan_source=?`)
      .run(Date.now(), step.id, String(step.planSourceId)).changes === 1;
  }

  function queueGroupStep(id: string) {
    db.prepare(`UPDATE group_board_tasks SET status='queued',updated_at=? WHERE id=?
      AND plan_source IS NOT NULL AND status='waiting_dependency'`).run(Date.now(), id);
  }

  /** Called in the same transaction that creates the worker and task, before any execution. */
  function bindGroupStep(id: string, groupId: string, botId: string, taskId: string) {
    const result = db.prepare(`UPDATE group_board_tasks SET status='claimed',task_id=?,claimed_by_bot_id=?,updated_at=?
      WHERE id=? AND group_id=? AND assignee_bot_id=? AND status='queued' AND task_id IS NULL
      AND EXISTS (SELECT 1 FROM group_plans p WHERE p.group_id=? AND p.source_id=plan_source AND p.state='executing')
      AND NOT EXISTS (SELECT 1 FROM json_each(plan_dependencies) dep WHERE NOT EXISTS (
        SELECT 1 FROM group_board_tasks parent WHERE parent.id=dep.value AND parent.group_id=? AND parent.status='completed'))`)
      .run(taskId, botId, Date.now(), id, groupId, botId, groupId, groupId);
    if (!result.changes) throw new Error("任务已认领、已暂停或前置任务未完成");
  }
  /** The first terminal delivery can follow an input clarification. Later worker
   * conversations must not silently replace the commit that the lead reviewed. */
  function groupStepReceipt(taskId: string) {
    const row = db.prepare(`SELECT a.status, t.base_ref AS baseRef, json_extract(a.receipt_json, '$.commitSha') AS commitSha,
      json_extract(w.event_json, '$.changedFiles') AS changedFiles,
      substr(json_extract(w.event_json, '$.diffStat'),1,1000) AS diffStat,
      json_extract(a.receipt_json, '$.delivery') AS delivery,
      json_extract(a.receipt_json, '$.evidence') AS evidence,
      json_extract(a.receipt_json, '$.files.outcome') AS fileOutcome,
      json_extract(a.receipt_json, '$.files.required') AS required,
      json_extract(a.receipt_json, '$.files.missing') AS missing,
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
        { status: string; baseRef?: string; commitSha?: string; delivery?: string; evidence?: string;
          fileOutcome?: string; required?: number; missing?: number;
          changedFiles: number | null; diffStat: string | null; stage?: string; summary?: string; noRecordedActions: number } | undefined;
    if (!row) return;
    // CLI tools run outside tool_calls. Only a failed planning call may use that
    // log to rule out a retry. Completed work is described by its verified Git event.
    const { noRecordedActions, ...proof } = row;
    const retryablePlanningFailure = row.status === "failed" && row.stage === "planning" && !!noRecordedActions &&
      !row.commitSha && ["请求超时", "无法连接到服务端点"].includes(row.summary ?? "");
    return { ...proof, ...(retryablePlanningFailure && { retryablePlanningFailure }) };
  }

  function verifiedGroupCommit(step: GroupBoardTaskRow) {
    const proof = step.taskId ? groupStepReceipt(step.taskId) : undefined;
    const required = step.deliveryContract?.outputs.length ?? 0;
    return step.status === "completed" && !!step.output?.trim() &&
      proof?.status === "completed" && proof.delivery === "task_branch" &&
      (!proof.fileOutcome || proof.fileOutcome === "satisfied") &&
      (!required || proof.required === required && proof.missing === 0 && proof.fileOutcome === "satisfied") &&
      (proof.evidence === "executor" || proof.evidence === "user_review") &&
      (step.planKind !== "edit" || (proof.commitSha !== proof.baseRef && (proof.changedFiles ?? 0) > 0)) &&
      /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(proof.commitSha ?? "") ? proof.commitSha : undefined;
  }

  function validGroupDelivery(step: GroupBoardTaskRow) {
    return !!verifiedGroupCommit(step);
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

  return { groupStepReceipt, validGroupDelivery, groupDependencyCommits, currentGroupPlan, listActiveGroupPlans, getGroupPlanBySource, appendGroupPlanGuidance, publishGroupPlan, setGroupPlanState, retryGroupStep, queueGroupStep, bindGroupStep };
}
