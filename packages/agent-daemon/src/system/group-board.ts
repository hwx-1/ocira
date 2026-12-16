import { groupHandoffSnapshot, groupWorkerScope } from "./group-handoff.js";
import { randomUUID } from "node:crypto";
import { tool, type CoreTool } from "ai";
import { z } from "zod";
import { daemonDb, type GroupBoardTaskRow } from "../db/sqlite.js";

/**
 * 群任务板：把「谁做什么」从派发方的广播指令变成群内可认领的任务条目。
 * - 发布：用户（group.board.create）或 Bot（group.publishTask）
 * - 认领：group.claimTask 原子认领（先到先得），认领后绑定当前执行任务
 * - 汇报：group.report 追加阶段性进展并落群消息；group.completeTask 结算产出
 * 认领、汇报与结算都会落一条群消息（kind = board）并广播 group.board.updated。
 */
export interface GroupBoardDeps {
  /** 当前执行任务（worker task），认领后与任务板条目互相绑定 */
  taskId: string;
  groupId: string;
  botId: string;
  botName: string;
  /** 落一条群消息（调用方负责持久化 + 广播 group.message） */
  appendMessage: (row: {
    sender: "bot" | "system";
    botId: string | null;
    content: string;
    taskId: string | null;
    meta: Record<string, unknown>;
  }) => void;
  /** 广播任务板条目变化（group.board.updated） */
  boardUpdated: (task: GroupBoardTaskRow) => void;
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n…（内容已截断）` : text;
}

/** 任务板提示词标记，仅用于显示和兼容旧版派发。新任务由后台记录派发模式。 */
export const GROUP_BOARD_PROMPT_MARK = "【群任务板】";

/** 任务板快照：拼进 Bot 的执行提示词，让模型知道有哪些活可以认领 */
export function buildGroupBoardPrompt(groupId: string): string {
  const tasks = daemonDb.listGroupBoardTasks(groupId);
  if (tasks.length === 0) return "";
  const open = tasks.filter((task) => task.status === "open");
  const active = tasks.filter((task) => task.status === "claimed");
  const lines = [
    GROUP_BOARD_PROMPT_MARK,
    open.length > 0
      ? `待认领任务（${open.length} 条）：\n${open
          .map((task) => `- [${task.id}] ${task.title}\n  指令：${clip(task.instruction.trim(), 600)}`)
          .join("\n")}`
      : "待认领任务：无",
    active.length > 0
      ? `已认领进行中（${active.length} 条）：\n${active
          .map((task) => `- [${task.id}] ${task.title}（认领者：${task.claimedByBotId ?? "未知"}）`)
          .join("\n")}`
      : ""
  ].filter(Boolean);
  lines.push(
    "【认领与汇报规则】先用 group.claimTask 认领一条与你职责最匹配的任务（先到先得；没有合适任务时不要硬认领，直接说明原因）；认领成功后按该任务指令执行，关键节点用 group.report 汇报进展，完成后用 group.completeTask 提交产出摘要。需要把工作拆给其他成员时用 group.publishTask 发布新任务。"
  );
  return lines.join("\n\n");
}

export function createGroupBoardTools(deps: GroupBoardDeps): Record<string, CoreTool> {
  const { taskId, groupId, botId, botName } = deps;
  // A member can be removed between model steps; re-check at the actual tool call.
  const authorized = () => {
    const worker = daemonDb.getTask(taskId);
    return worker?.status === "running" && worker.botId === botId && groupWorkerScope(worker)?.id === groupId;
  };

  const post = (
    action: "published" | "claimed" | "progress" | "completed" | "failed" | "cancelled",
    task: GroupBoardTaskRow,
    content: string,
    extra: Record<string, unknown> = {}
  ) => {
    deps.appendMessage({
      sender: "bot",
      botId,
      content,
      taskId,
      meta: { boardTaskId: task.id, boardAction: action, boardTitle: task.title, ...extra }
    });
    deps.boardUpdated(task);
  };

  /** 当前执行任务已认领的任务板条目（report / complete 的默认目标） */
  const activeTask = (boardTaskId?: string): GroupBoardTaskRow | undefined => {
    if (!authorized()) return;
    if (boardTaskId) {
      const task = daemonDb.getGroupBoardTask(boardTaskId);
      return task && task.groupId === groupId && task.taskId === taskId && task.claimedByBotId === botId && task.status === "claimed" ? task : undefined;
    }
    const bound = daemonDb.findGroupBoardTaskByTaskId(taskId);
    return bound && bound.groupId === groupId && bound.claimedByBotId === botId && bound.status === "claimed" ? bound : undefined;
  };

  return {
    "group.boardStatus": tool({
      description: "查看本群任务板：全部任务的标题、状态、认领者与阶段性汇报。",
      parameters: z.object({}),
      execute: async () => ({
        tasks: (authorized() ? daemonDb.listGroupBoardTasks(groupId) : []).map((task) => ({
          id: task.id,
          title: task.title,
          status: task.status,
          claimedByBotId: task.claimedByBotId,
          instruction: clip(task.instruction, 1200),
          progress: task.progress.slice(-5),
          output: task.output ? clip(task.output, 1200) : null
        }))
      })
    }),

    "group.claimTask": tool({
      description:
        "从群任务板认领一条任务（原子认领，先到先得）。可传 boardTaskId 定向认领，留空则自动认领最早一条未认领任务；认领成功后请按返回的指令执行。",
      parameters: z.object({
        boardTaskId: z.string().optional().describe("可选：指定要认领的任务板条目 ID；留空自动认领最早一条")
      }),
      execute: async ({ boardTaskId }) => {
        if (!authorized()) {
          return { claimed: false, message: "当前任务没有本群的认领权限" };
        }
        const existing = activeTask();
        if (existing) {
          return { claimed: false, message: `你已经认领了任务「${existing.title}」，请先完成或汇报`, boardTaskId: existing.id };
        }
        const claimed = boardTaskId
          ? daemonDb.claimGroupBoardTask(boardTaskId, groupId, botId, taskId)
            ? daemonDb.getGroupBoardTask(boardTaskId)
            : undefined
          : daemonDb.claimNextGroupBoardTask(groupId, botId, taskId);
        if (!claimed) {
          return { claimed: false, message: "没有可认领的任务（可能已被其他成员认领或任务板为空）" };
        }
        post("claimed", claimed, `${botName} 认领了任务：${claimed.title}`);
        return {
          claimed: true,
          boardTaskId: claimed.id,
          title: claimed.title,
          instruction: claimed.instruction,
          // A queued worker can claim after the planning snapshot. Re-read confirmed
          // decisions and public receipt IDs here; no private history or raw logs.
          groupHandoff: groupHandoffSnapshot(groupId).core,
          hint: "现在按指令执行；关键节点用 group.report 汇报，完成后用 group.completeTask 提交产出摘要"
        };
      }
    }),

    "group.report": tool({
      description: "向群内汇报当前已认领任务的阶段性进展（会落成群消息并更新任务板）。",
      parameters: z.object({
        phase: z.string().min(1).max(60).describe("阶段名称，如「代码调研」「核心实现」「测试验证」"),
        summary: z.string().min(1).max(800).describe("本阶段的关键发现、已完成改动或下一步计划"),
        percent: z.number().int().min(0).max(100).optional().describe("可选完成进度百分比（0-100）"),
        boardTaskId: z.string().optional().describe("可选：指定任务板条目 ID；留空使用当前任务认领的条目")
      }),
      execute: async ({ phase, summary, percent, boardTaskId }) => {
        const target = activeTask(boardTaskId);
        if (!target) return { recorded: false, message: "还没有认领任务，请先调用 group.claimTask" };
        const entry = { phase: phase.trim(), summary: summary.trim(), percent, timestamp: Date.now() };
        const updated = daemonDb.appendGroupBoardTaskProgress(target.id, entry);
        if (!updated) return { recorded: false, message: "任务板条目不存在" };
        post("progress", updated, `【${entry.phase}】${entry.summary}`, { phase: entry.phase, percent: entry.percent });
        return { recorded: true, boardTaskId: updated.id, progressCount: updated.progress.length };
      }
    }),

    "group.completeTask": tool({
      description: "结算当前已认领的任务：提交产出摘要（失败时给出原因），群内会收到完成汇报。",
      parameters: z.object({
        output: z.string().min(1).max(6000).describe("产出摘要：实际做了什么、验证结果与剩余风险"),
        status: z.enum(["completed", "failed"]).optional().describe("默认 completed；无法完成时传 failed"),
        error: z.string().max(1000).optional().describe("失败原因（status = failed 时填写）"),
        boardTaskId: z.string().optional().describe("可选：指定任务板条目 ID；留空使用当前任务认领的条目")
      }),
      execute: async ({ output, status, error, boardTaskId }) => {
        const target = activeTask(boardTaskId);
        if (!target) return { finished: false, message: "还没有认领任务，无法结算" };
        const finalStatus = status === "failed" ? "failed" : "completed";
        const finished = daemonDb.finishGroupBoardTask(target.id, finalStatus, output, error ?? null);
        if (!finished) return { finished: false, message: "任务板条目已结算，无需重复提交" };
        post(finalStatus, finished, finalStatus === "completed" ? `完成任务：${finished.title}` : `任务失败：${finished.title}`, {
          result: output,
          error: error ?? undefined
        });
        return { finished: true, boardTaskId: finished.id, status: finalStatus };
      }
    }),

    "group.publishTask": tool({
      description: "向群任务板发布一条新任务，供其他成员认领（用于把工作拆给同伴）。",
      parameters: z.object({
        title: z.string().min(1).max(120).describe("任务简短标题"),
        instruction: z.string().min(1).max(8000).describe("自包含的执行指令与交付标准")
      }),
      execute: async ({ title, instruction }) => {
        if (!authorized()) return { published: false, message: "当前任务没有本群的发布权限" };
        const created = daemonDb.createGroupBoardTask({
          id: `bt_${randomUUID().slice(0, 8)}`,
          groupId,
          title: title.trim(),
          instruction: instruction.trim(),
          publisher: botId
        });
        post("published", created, `${botName} 发布了任务：${created.title}`);
        return { boardTaskId: created.id, title: created.title, status: created.status };
      }
    })
  };
}
