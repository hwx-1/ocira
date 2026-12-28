import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { GroupBoardTaskView } from "@myagent/protocol-sdk";
import { daemonDb, type GroupBoardTaskRow } from "../../db/sqlite.js";
import type { BoardMessage } from "../tasks/task-host.js";
import type { DaemonRuntime } from "../runtime/daemon-runtime.js";
import type { RpcRoutes } from "./context.js";

export class GroupBoardRpc {
  constructor(private readonly services: Pick<DaemonRuntime, "autoDispatch" | "dispatch" | "events">) {}

  /** New launches persist trusted host metadata; never grant board tools from quoted group text. */
  isGroupBoardTask(taskId: string): boolean {
    const first = daemonDb.getTaskRound(taskId, 1);
    // Pre-upgrade workers may continue only an actual previously bound board item.
    return first?.groupBoardMode ?? Boolean(daemonDb.findGroupBoardTaskByTaskId(taskId));
  }

  /** 任务板卡片落群（持久化 + 广播），Bot 认领 / 汇报工具与任务板 RPC 共用 */
  appendGroupBoardMessage(row: BoardMessage) {
    const message = daemonDb.appendGroupMessage({ ...row, kind: "board" });
    this.services.events.emit({ type: "group.message", groupId: row.groupId, threadId: message.threadId, message });
    // 任务板自动认领的两个触发点：
    // ① 新任务发布（用户 group.board.create / Bot group.publishTask）→ 唤醒空闲 Bot 认领，任务不再滞留 open；
    // ② 条目结算（completed / failed）→ 认领者即将空闲，接续评估剩余的待认领任务。
    const boardAction = row.meta.boardAction;
    if (boardAction === "published") {
      this.services.autoDispatch.scheduleBoardAutoDispatch(row.groupId, "board_task_published");
    } else if (boardAction === "completed" || boardAction === "failed") {
      this.services.autoDispatch.scheduleBoardAutoDispatch(row.groupId, "board_task_settled");
    }
  }

  boardTaskView(row: GroupBoardTaskRow): GroupBoardTaskView {
    return {
      id: row.id,
      groupId: row.groupId,
      title: row.title,
      instruction: row.instruction,
      publisher: row.publisher,
      status: row.status,
      planSourceId: row.planSourceId, planThreadId: row.planThreadId, dependencyIds: row.dependencyIds,
      prerequisiteId: row.prerequisiteId,
      assigneeBotId: row.assigneeBotId,
      claimedByBotId: row.claimedByBotId,
      taskId: row.taskId,
      progress: row.progress,
      output: row.output,
      error: row.error,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      completedAt: row.completedAt
    };
  }

  emitBoardUpdated(task: GroupBoardTaskRow) {
    const { groupId } = task;
    this.services.events.emit({ type: "group.board.updated", groupId, task: this.boardTaskView(task) });
    if (["completed", "failed", "cancelled"].includes(task.status)) {
      for (const child of daemonDb.resolveGroupBoardDependencies(groupId)) {
        this.services.events.emit({ type: "group.board.updated", groupId, task: this.boardTaskView(child) });
        this.appendGroupBoardMessage({
          groupId, sender: "system", botId: null, taskId: null,
          content: child.error ? `${child.title}：${child.error}` : `前置任务已完成，等待认领：${child.title}`,
          meta: { boardTaskId: child.id, boardTitle: child.title, boardAction: child.status === "open" ? "published" : "failed" }
        });
      }
    }
  }

  readonly routes: RpcRoutes = {
    "group.board.list": ({ params, reply }) => {
      const groupId = String(params.groupId || "");
      if (!daemonDb.getGroup(groupId)) throw new Error("群聊不存在");
      reply(daemonDb.listGroupBoardTasks(groupId).map((task) => this.boardTaskView(task)));
    },
    "group.board.create": ({ params, reply }) => {
      const groupId = String(params.groupId || "");
      if (!daemonDb.getGroup(groupId)) throw new Error("群聊不存在");
      const items = z.array(z.object({
        title: z.string().trim().min(1).max(120),
        instruction: z.string().trim().min(1).max(8000),
        prerequisiteId: z.string().trim().min(1).max(128).optional(),
        assigneeBotId: z.string().trim().min(1).max(128).optional()
      })).min(1).max(100).parse(Array.isArray(params.tasks) ? params.tasks : [params]);
      // Validate and insert the entire batch before publishing any events.
      const created = daemonDb.db.transaction(() => items.map(item => daemonDb.createGroupBoardTask({
        ...item, id: `bt_${randomUUID().slice(0, 8)}`, groupId, publisher: "user"
      })))();
      const threadId = typeof params.threadId === "string" && params.threadId.trim()
        ? daemonDb.resolveGroupThreadId(groupId, params.threadId) : undefined;
      for (const task of created) {
        this.appendGroupBoardMessage({
          groupId,
          threadId,
          sender: "system",
          botId: null,
          content: `发布了任务：${task.title}`,
          taskId: null,
          meta: { boardTaskId: task.id, boardAction: "published", boardTitle: task.title }
        });
        this.emitBoardUpdated(task);
      }
      reply({ tasks: created.map(task => this.boardTaskView(task)) });
    },
    "group.board.review": async ({ params, reply, remote, clientOwner }) => {
      const boardTaskId = String(params.boardTaskId || "");
      const existing = daemonDb.getGroupBoardTask(boardTaskId);
      if (!existing) throw new Error("任务不存在");
      const decision = params.decision === "revising" ? "revising" : "approved";
      const note = typeof params.note === "string" && params.note.trim() ? params.note.trim().slice(0, 2000) : null;
      const reviewed = daemonDb.reviewGroupBoardTask(boardTaskId, decision, note);
      if (!reviewed) throw new Error("当前任务状态不支持审批操作");
      const threadId = (reviewed.taskId ? daemonDb.getTask(reviewed.taskId)?.groupThreadId : undefined)
        ?? reviewed.planThreadId ?? undefined;
      this.appendGroupBoardMessage({
        groupId: reviewed.groupId,
        threadId,
        sender: "system",
        botId: reviewed.claimedByBotId ?? reviewed.assigneeBotId ?? null,
        content: decision === "approved"
          ? `审批通过：${reviewed.title}${note ? `（${note}）` : ""}`
          : `退回修订：${reviewed.title}${note ? `（${note}）` : ""}`,
        taskId: reviewed.taskId,
        meta: {
          boardTaskId: reviewed.id,
          boardAction: decision === "approved" ? "approved" : "revising",
          boardTitle: reviewed.title
        }
      });
      this.emitBoardUpdated(reviewed);

      let wokenTaskId: string | null = null;
      const targetBotId = reviewed.claimedByBotId ?? reviewed.assigneeBotId;
      if (decision === "revising" && targetBotId) {
        const targetBot = daemonDb.getBot(targetBotId);
        if (targetBot && targetBot.enabled) {
          const wakePrompt = [
            `【群任务板退回修订】任务：${reviewed.title}（${reviewed.id}）`,
            note ? `审核反馈：${note}` : "请按群主反馈复核并修订实现。",
            "修订完成后请调用 group.report 汇报进展并重新验证。"
          ].join("\n");
          wokenTaskId = await this.services.dispatch.resumeGroupTask(reviewed.groupId, targetBot, wakePrompt, reviewed.taskId,
            { owner: remote ? undefined : clientOwner() });
        }
      }
      reply({ task: this.boardTaskView(reviewed), wokenTaskId });
    },
    "group.board.cancel": ({ params, reply }) => {
      const boardTaskId = String(params.boardTaskId || "");
      const existing = daemonDb.getGroupBoardTask(boardTaskId);
      if (!existing) throw new Error("任务不存在");
      const cancelled = daemonDb.finishGroupBoardTask(boardTaskId, "cancelled", null, "用户取消");
      if (cancelled) {
        const threadId = (cancelled.taskId ? daemonDb.getTask(cancelled.taskId)?.groupThreadId : undefined)
          ?? cancelled.planThreadId ?? undefined;
        this.appendGroupBoardMessage({
          groupId: cancelled.groupId,
          threadId,
          sender: "system",
          botId: null,
          content: `任务已取消：${cancelled.title}`,
          taskId: null,
          meta: { boardTaskId: cancelled.id, boardAction: "cancelled", boardTitle: cancelled.title }
        });
        this.emitBoardUpdated(cancelled);
        const plan = cancelled.planSourceId ? daemonDb.getGroupPlanBySource(existing.groupId, cancelled.planSourceId) : undefined;
        if (plan && cancelled.planSourceId === daemonDb.currentGroupPlan(existing.groupId, plan.threadId)?.sourceId) {
          this.services.autoDispatch.coordinator.control(existing.groupId, "cancel", plan.threadId);
        }
      }
      reply({ cancelled: Boolean(cancelled), task: cancelled ? this.boardTaskView(cancelled) : null });
    },
    "group.board.delete": ({ params, reply }) => {
      const boardTaskId = String(params.boardTaskId || "");
      const existing = daemonDb.getGroupBoardTask(boardTaskId);
      if (!existing) throw new Error("任务不存在");
      const deleted = daemonDb.deleteGroupBoardTask(boardTaskId);
      if (!deleted) throw new Error("任务尚未结束或仍有后续任务依赖它，暂不能删除");
      reply({ deleted, groupId: existing.groupId, boardTaskId });
    }
  };
}
