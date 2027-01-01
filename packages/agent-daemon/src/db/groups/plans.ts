import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { defaultGroupThreadId, isBlockedReview } from "@myagent/protocol-sdk";
import { consecutiveFailures, readReviewRecord, resolveReview, type ReviewCorrection } from "../../group-plan/review.js";
import { readOnlyAssignment } from "../../group-plan/step-scope.js";
import { isLiveStep, isPendingStep, schedule, validateWorkGraph } from "../../group-plan/schedule.js";
import { planSnapshot, ReviewRecordSchema, StaleGroupPlan, transition,
  type GroupPlan, type GroupPlanGuidance, type GroupStepClaim, type PlannedWork, type PlanEvent } from "../../group-plan/state.js";
import type { StepFailureRecord } from "../../system/delivery-diagnostic.js";
import { GROUP_BOARD_TASK_SELECT, parseGroupBoardTask, type GroupBoardTaskRaw, type GroupBoardTaskRow } from "./board-records.js";
import type { createBoardRepository } from "./board.js";
import type { createGroupMessagesRepository, GroupMessageRow } from "./messages.js";
import { createPlanDeliveries } from "./plan-deliveries.js";

export type { GroupPlan, GroupPlanGuidance, GroupStepKind, PlannedWork } from "../../group-plan/state.js";
export type { GroupPlanState as PlanState } from "@myagent/protocol-sdk";

export type PlanNotice = { content: string; meta?: Record<string, unknown> };
export type PlanChange = { plan: GroupPlan; changed: GroupBoardTaskRow[]; message?: GroupMessageRow };

type RawPlan = Omit<GroupPlan, "guidance" | "lastReview" | "pauseReason"> & {
  guidanceJson: string;
  reviewJson: string | null;
  pauseReason: GroupPlan["pauseReason"] | null;
};

const PLAN_SELECT = `SELECT p.source_id AS sourceId,p.group_id AS groupId,p.thread_id AS threadId,
  p.coordinator_id AS coordinatorId,p.state,p.review_count AS reviewCount,p.version,
  COALESCE(p.last_message_id,p.source_id) AS lastMessageId,p.pause_reason AS pauseReason,
  p.review_json AS reviewJson,p.guidance_json AS guidanceJson,m.content AS request
  FROM group_plans p JOIN group_messages m ON m.id=p.source_id AND m.group_id=p.group_id
  AND m.thread_id=p.thread_id AND m.sender='user'`;

function readPlan(row: RawPlan): GroupPlan {
  const { guidanceJson, reviewJson, pauseReason, ...plan } = row;
  let lastReview;
  if (reviewJson) {
    try { lastReview = ReviewRecordSchema.safeParse(JSON.parse(reviewJson)).data; }
    catch { /* A corrupt blocked review must stay paused for inspection. */ }
  }
  return { ...plan, pauseReason: pauseReason ?? undefined, lastReview, guidance: parsePlanGuidance(guidanceJson) };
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

export function createGroupPlansRepository(db: Database.Database,
  messages: Pick<ReturnType<typeof createGroupMessagesRepository>, "appendGroupMessage">,
  board: Pick<ReturnType<typeof createBoardRepository>, "finishGroupBoardTask" | "getGroupBoardTask">) {
  const evidence = createPlanDeliveries(db);
  function setGroupRestartScope(plan: GroupPlan, scope?: string) {
    db.prepare("UPDATE group_plans SET restart_scope=? WHERE source_id=? AND group_id=? AND thread_id=? AND version=? AND state='executing'")
      .run(scope ?? null, plan.sourceId, plan.groupId, plan.threadId, plan.version);
  }

  function currentGroupPlan(groupId: string, threadId?: string | null) {
    const row = db.prepare(PLAN_SELECT + " WHERE p.group_id=? AND p.thread_id=? ORDER BY p.source_id DESC LIMIT 1")
      .get(groupId, threadId?.trim() || defaultGroupThreadId(groupId)) as RawPlan | undefined;
    return row && readPlan(row);
  }

  function listActiveGroupPlans(groupId: string) {
    const rows = db.prepare(PLAN_SELECT + " WHERE p.group_id=? AND p.state NOT IN ('completed','cancelled')")
      .all(groupId) as RawPlan[];
    return rows.map(readPlan);
  }

  function getGroupPlanBySource(groupId: string, sourceId: number) {
    const row = db.prepare(PLAN_SELECT + " WHERE p.group_id=? AND p.source_id=?")
      .get(groupId, sourceId) as RawPlan | undefined;
    return row && readPlan(row);
  }

  function groupPlanSteps(plan: Pick<GroupPlan, "groupId" | "sourceId">) {
    const rows = db.prepare(GROUP_BOARD_TASK_SELECT + " WHERE group_id=? AND plan_source=? ORDER BY created_at,rowid")
      .all(plan.groupId, String(plan.sourceId)) as GroupBoardTaskRaw[];
    return rows.map(parseGroupBoardTask);
  }

  function record(plan: GroupPlan, changed: GroupBoardTaskRow[], notice?: PlanNotice): PlanChange {
    if (!notice) return { plan, changed };
    const { groupId, threadId, sourceId, state } = plan;
    const snapshot = planSnapshot(plan);
    const message = messages.appendGroupMessage({
      groupId, threadId, sender: "system", botId: null, kind: "text", content: notice.content, taskId: null,
      meta: { ...notice.meta, sourceMessageId: sourceId, planState: state, planSnapshot: snapshot,
        ...(isBlockedReview(snapshot) && { reviewBlocked: true }) }
    });
    db.prepare("UPDATE group_plans SET last_message_id=? WHERE source_id=?").run(message.id, sourceId);
    return { plan: { ...plan, lastMessageId: message.id }, changed, message };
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

  function insertSteps(groupId: string, sourceId: number, coordinatorId: string, steps: PlannedWork[], roots: string[] = []) {
    validateWorkGraph(steps);
    const now = Date.now();
    const ids = new Map(steps.map(s => [s.key, "bt_" + randomUUID().slice(0, 12)]));
    const insert = db.prepare(`INSERT INTO group_board_tasks(id,group_id,title,instruction,publisher,status,
      assignee_bot_id,plan_source,plan_dependencies,plan_kind,plan_contract,plan_recovery,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    for (const step of steps) {
      const deps = step.dependencies.map(key => {
        const id = ids.get(key);
        if (!id) throw new Error("找不到前置任务");
        return id;
      });
      if (!deps.length) deps.push(...roots);
      insert.run(ids.get(step.key), groupId, step.title, step.instruction, coordinatorId,
        deps.length ? "waiting_dependency" : "queued", step.botId, String(sourceId), JSON.stringify(deps), step.kind ?? "general",
        step.deliveryContract ? JSON.stringify(step.deliveryContract) : null, step.recovery ?? null, now, now);
    }
    return [...ids.values()];
  }

  function publishGroupPlan(groupId: string, sourceId: number, coordinatorId: string, steps: PlannedWork[],
    threadId?: string | null, options?: { replace?: GroupPlan; notice?: (steps: GroupBoardTaskRow[]) => PlanNotice }) {
    return db.transaction(() => {
      const source = db.prepare("SELECT thread_id AS threadId FROM group_messages WHERE group_id=? AND id=? AND sender='user'")
        .get(groupId, sourceId) as { threadId: string } | undefined;
      if (!source || (threadId && source.threadId !== threadId)) throw new Error("计划与用户指令不在同一对话");
      const prior = currentGroupPlan(groupId, source.threadId);
      const cancelled: GroupBoardTaskRow[] = [];
      if (prior && prior.sourceId >= sourceId) throw new StaleGroupPlan();
      if (options?.replace) {
        const { replace } = options;
        if (prior?.state !== "paused" || replace.sourceId !== prior.sourceId || replace.groupId !== groupId ||
            replace.threadId !== prior.threadId || groupPlanSteps(prior).some(isLiveStep)) throw new StaleGroupPlan();
        cancelled.push(...transitionGroupPlan(options.replace, { type: "cancel" }).changed);
      } else if (prior && !["completed", "cancelled"].includes(prior.state)) throw new Error("请先处理当前计划");
      db.prepare(`INSERT INTO group_plans(source_id,group_id,thread_id,coordinator_id,state,created_at)
        VALUES(?,?,?,?,'executing',?)`).run(sourceId, groupId, source.threadId, coordinatorId, Date.now());
      insertSteps(groupId, sourceId, coordinatorId, steps);
      const plan = getGroupPlanBySource(groupId, sourceId)!;
      const rows = groupPlanSteps(plan);
      return record(plan, [...cancelled, ...rows], options?.notice?.(rows));
    })();
  }

  /** Every transition, its changed steps and the public status are a single commit. No worker
   * is launched and no event is emitted until this transaction has returned successfully. */
  function transitionGroupPlan(expected: GroupPlan, event: PlanEvent, notice?: PlanNotice): PlanChange {
    return db.transaction(() => {
      const { groupId, sourceId, threadId, coordinatorId } = expected;
      const plan = currentGroupPlan(groupId, threadId);
      if (plan?.sourceId !== sourceId || plan.version !== expected.version || plan.state !== expected.state ||
          plan.coordinatorId !== coordinatorId) throw new StaleGroupPlan();
      const next = transition(plan, event);
      const prior = groupPlanSteps(plan);
      const changed: GroupBoardTaskRow[] = [];
      const retry = (step: GroupBoardTaskRow) => {
        if (!retryGroupStep(step, event.type === "recover" ? "restart" : event.type === "retry" ? "connection" : undefined)) throw new StaleGroupPlan();
        changed.push(board.getGroupBoardTask(step.id)!);
      };
      switch (event.type) {
        case "recover": {
          const consumed = db.prepare("UPDATE group_plans SET restart_scope=NULL WHERE source_id=? AND restart_scope=?")
            .run(sourceId, event.scope);
          if (!event.scope || consumed.changes !== 1) throw new StaleGroupPlan();
          for (const id of event.interrupted) {
            const step = prior.find(row => row.id === id);
            if (!step?.taskId || step.status !== "failed" || step.failureHistory?.length ||
              evidence.groupStepReceipt(step.taskId)?.status !== "interrupted") throw new StaleGroupPlan();
            retry(step);
          }
          break;
        }
        case "begin_review":
          if (schedule(prior, evidence.validGroupDelivery).kind !== "review") throw new StaleGroupPlan();
          break;
        case "cancel":
          for (const step of prior.filter(isPendingStep)) {
            const row = board.finishGroupBoardTask(step.id, "cancelled", null, "计划已取消");
            if (row) changed.push(row);
          }
          break;
        case "resume":
          if (prior.some(row => row.status === "cancelled")) throw new StaleGroupPlan();
          for (const step of prior.filter(row => row.status === "failed")) retry(step);
          break;
        case "retry": {
          const failed = prior.filter(row => row.status === "failed");
          const step = failed[0];
          if (failed.length !== 1 || step?.failureHistory?.length || step?.id !== event.stepId || !step.taskId ||
              !evidence.groupStepReceipt(step.taskId)?.retryablePlanningFailure) throw new StaleGroupPlan();
          retry(step);
          break;
        }
        case "block": case "accept": case "revise": {
          if (!prior.length || !prior.every(evidence.validGroupDelivery)) throw new Error("缺少已核验的前置交付");
          if (event.type !== "revise") break;
          const parents = new Set(prior.flatMap(row => row.dependencyIds ?? []));
          const tips = prior.filter(row => !parents.has(row.id)).map(row => row.id);
          if (!tips.length) throw new Error("缺少前置任务");
          const ids = insertSteps(groupId, sourceId, coordinatorId, event.steps, tips);
          changed.push(...ids.map(id => board.getGroupBoardTask(id)!));
          if (event.guidance) next.guidance = appendGroupPlanGuidance(sourceId, event.guidance);
          break;
        }
      }
      const saved = db.prepare(`UPDATE group_plans SET state=?,version=?,review_count=?,pause_reason=?,review_json=?,
        restart_scope=CASE WHEN ? IN ('executing','reviewing') THEN restart_scope ELSE NULL END
        WHERE source_id=? AND group_id=? AND thread_id=? AND version=? AND state=?`)
        .run(next.state, next.version, next.reviewCount, next.pauseReason ?? null,
          next.lastReview ? JSON.stringify(next.lastReview) : null, next.state, sourceId, groupId, threadId, plan.version, plan.state);
      if (saved.changes !== 1) throw new StaleGroupPlan();
      return record(next, changed, notice);
    })();
  }

  /** Bind the public answer and the private verdict to the same version. A crash or
   * a late callback cannot leave behind an orphan "PASS" or a lost repair directive. */
  function commitGroupReview(plan: GroupPlan, draft?: { botId: string; content: string; meta: Record<string, unknown> },
    correction?: ReviewCorrection) {
    return db.transaction(() => {
      if (plan.state !== "reviewing" || (draft && draft.botId !== plan.coordinatorId)) throw new StaleGroupPlan();
      const rows = groupPlanSteps(plan);
      const failed = rows.filter(row => row.status === "failed").map(row => {
        const receipt = row.taskId ? evidence.groupStepReceipt(row.taskId) : undefined;
        const history = row.failureHistory ?? [];
        const failureCount = consecutiveFailures(history, receipt?.diagnostic, row.error);
        const repeatedCause = failureCount >= 2;
        return {
          id: row.id,
          title: row.title,
          retryable: !!receipt?.retryablePlanningFailure,
          failureCount,
          repeatedCause,
          escalation: failureCount >= 3 ? [...history.slice(-2).map(item => item.summary),
            receipt?.diagnostic?.summary ?? row.error ?? "未知"].map(text => text.slice(0, 90)).join(" / ") +
            `；现场：${receipt?.diagnostic?.git?.branch ?? row.taskId ?? row.id}` : undefined,
          diagnosticSummary: receipt?.diagnostic?.summary ?? row.error ?? undefined
        };
      });
      const parsed = draft && readReviewRecord(draft.content, plan.reviewCount, undefined, rows);
      const review = correction && (failed.length || correction.blockedOnly && parsed?.verdict !== "BLOCKED")
        ? undefined : parsed;
      const groupRow = db.prepare("SELECT isolation FROM groups WHERE id=?").get(plan.groupId) as { isolation?: "local" | "worktree" } | undefined;
      const { event, notice } = resolveReview(review, rows.length, failed, groupRow?.isolation ?? "local");
      let reply: GroupMessageRow | undefined;
      if (draft) {
        const accepted = "review" in event ? event.review : undefined;
        const fallback = { PASS: "验收通过", RETRY: "需要重试", BLOCKED: "验收未通过" };
        const content = accepted ? accepted.body || fallback[accepted.verdict] :
          failed.length ? "执行回执中有失败项，未通过验收。" : "没有收到可核验的验收结论。";
        reply = messages.appendGroupMessage({
          groupId: plan.groupId, threadId: plan.threadId, sender: "bot", botId: plan.coordinatorId,
          taskId: null, kind: "text", content, meta: { ...draft.meta, mode: "chat", replyToId: plan.lastMessageId,
            ...(accepted && { reviewVerdict: accepted.verdict }) }
        });
        if (accepted) accepted.messageId = reply.id;
      }
      const repaired = event.type === "block" || event.type === "accept";
      const change = transitionGroupPlan(plan, event, correction && !failed.length ? {
        content: repaired ? "已自动补验。" + notice : "已保留 " + rows.length +
          " 项交付。总控补验后仍未给出一致、有效的结论。发送「继续」只重新验收，已交付步骤不会重做。",
        meta: { reviewCorrection: { issue: correction.issue, result: repaired ? event.review.verdict : "invalid" } }
      } : { content: notice });
      return { reply, change };
    })();
  }

  function retryGroupStep(step: GroupBoardTaskRow, recovery?: "restart" | "connection") {
    const receipt = step.taskId ? evidence.groupStepReceipt(step.taskId) : undefined;
    const diag = receipt?.diagnostic;
    const priorHistory = step.failureHistory ?? [];
    const entry: StepFailureRecord = {
      attempt: (priorHistory.at(-1)?.attempt ?? priorHistory.length) + 1,
      taskId: step.taskId, attemptId: receipt?.attemptId, git: diag?.git,
      ...(diag?.cause ? { cause: diag.cause } : {}),
      summary: diag?.summary ?? step.error ?? "上次执行失败",
      error: step.error ?? diag?.summary ?? "上次执行失败",
      ...(diag?.git?.baseRef ? { baseRef: diag.git.baseRef } : receipt?.baseRef ? { baseRef: receipt.baseRef } : {}),
      ...(diag?.git?.headSha ? { headSha: diag.git.headSha } : receipt?.commitSha ? { headSha: receipt.commitSha } : {}),
      ...(diag?.execution ? {
        toolCalls: diag.execution.toolCalls,
        fileWritesApplied: diag.execution.fileWritesApplied,
        rejectedApprovals: diag.execution.rejectedApprovals,
        ...(diag.execution.governorStopReason ? { governorStopReason: diag.execution.governorStopReason } : {})
      } : {}),
      ...(diag?.workerNote ? { workerNote: diag.workerNote } : {}),
      failedAt: step.completedAt ?? step.updatedAt ?? Date.now()
    };
    const nextHistory = [...priorHistory, entry];
    // Explicit continuation of an old, incorrectly typed non-writing task.
    // Keep the original failed receipt. The new attempt cannot write project files.
    const correction = receipt?.groupDeliveryVersion !== 2 && step.planKind === "edit" && !step.deliveryContract?.outputs.length
      ? readOnlyAssignment(step.title, step.instruction) : undefined;
    return db.prepare(`UPDATE group_board_tasks SET status='queued', task_id=NULL, claimed_by_bot_id=NULL,
      delivery_attempt_id=NULL, output=NULL, error=NULL, completed_at=NULL, failure_history=?, updated_at=?,
      plan_kind=COALESCE(?, plan_kind), plan_recovery=?
      WHERE id=? AND status='failed' AND plan_source=?`)
      .run(JSON.stringify(nextHistory), Date.now(), correction?.kind ?? null, correction?.recovery ?? recovery ?? null,
        step.id, String(step.planSourceId)).changes === 1;
  }

  function queueGroupStep(plan: GroupPlan, id: string) {
    const result = db.prepare(`UPDATE group_board_tasks SET status='queued',updated_at=?
      WHERE id=? AND group_id=? AND plan_source=? AND status='waiting_dependency'
        AND EXISTS (SELECT 1 FROM group_plans p WHERE p.source_id=? AND p.version=? AND p.state='executing')
        AND NOT EXISTS (SELECT 1 FROM json_each(plan_dependencies) dep WHERE NOT EXISTS (
          SELECT 1 FROM group_board_tasks parent WHERE parent.id=dep.value AND parent.plan_source=?
            AND parent.group_id=? AND parent.status='completed'))`)
      .run(Date.now(), id, plan.groupId, String(plan.sourceId), plan.sourceId, plan.version, String(plan.sourceId), plan.groupId);
    if (result.changes !== 1) throw new StaleGroupPlan();
  }

  /** Called in the same transaction that creates the worker and task, before any execution. */
  function bindGroupStep(claim: GroupStepClaim, groupId: string, botId: string, taskId: string) {
    const result = db.prepare(`UPDATE group_board_tasks SET status='claimed',task_id=?,claimed_by_bot_id=?,updated_at=?
      WHERE id=? AND group_id=? AND assignee_bot_id=? AND status='queued' AND task_id IS NULL
      AND plan_source=? AND EXISTS (SELECT 1 FROM group_plans p WHERE p.group_id=? AND p.thread_id=?
        AND p.source_id=? AND p.version=? AND p.state='executing')
      AND EXISTS (SELECT 1 FROM tasks t WHERE t.id=? AND t.group_id=? AND t.group_thread_id=? AND t.bot_id=?)
      AND NOT EXISTS (SELECT 1 FROM json_each(plan_dependencies) dep WHERE NOT EXISTS (
        SELECT 1 FROM group_board_tasks parent WHERE parent.id=dep.value AND parent.group_id=? AND parent.plan_source=group_board_tasks.plan_source AND parent.status='completed'))`)
      .run(taskId, botId, Date.now(), claim.id, groupId, botId, String(claim.sourceId), groupId, claim.threadId,
        claim.sourceId, claim.version, taskId, groupId, claim.threadId, botId, groupId);
    if (!result.changes) throw new Error("任务已认领、已暂停或前置任务未完成");
  }

  return { ...evidence, currentGroupPlan, listActiveGroupPlans, getGroupPlanBySource, groupPlanSteps, setGroupRestartScope,
    appendGroupPlanGuidance, publishGroupPlan, transitionGroupPlan, commitGroupReview, queueGroupStep, bindGroupStep };
}
