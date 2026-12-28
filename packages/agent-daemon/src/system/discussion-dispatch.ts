import type { GroupSendResult } from "@myagent/protocol-sdk";
import { daemonDb, type BotRow, type GroupMessageRow } from "../db/sqlite.js";
import { engineSettings } from "./settings.js";
import {
  GROUP_AUTO_DISPATCH_MAX_PER_WINDOW,
  GROUP_AUTO_DISPATCH_WINDOW_MS,
  groupGoalKey,
  planDiscussionAutoDispatch,
  type GroupDiscussionReply
} from "./group-auto-dispatch.js";

export interface DiscussionDispatchInput {
  groupId: string;
  threadId?: string;
  projectPath: string;
  /** 触发本轮讨论的用户消息 id，也是幂等键 */
  sourceMessageId: number;
  /** 触发本轮讨论的用户发言原文 */
  userContent?: string;
  desktopOwner?: string;
  replies: GroupDiscussionReply[];
}

interface DispatchHost {
  busyGroupBotIds(groupId: string): Set<string>;
  dispatchGroupWork(input: {
    groupId: string;
    threadId?: string;
    projectPath: string;
    content: string;
    mode: "task";
    targets: BotRow[];
    sourceMessageId: number;
    auto: true;
    desktopOwner?: string;
  }): Promise<GroupSendResult["dispatches"]>;
  emit(event: { type: "group.message"; groupId: string; threadId?: string; message: GroupMessageRow }): void;
}

/** Serialize the read, launch and receipt for one group, without blocking other groups. */
export class DiscussionDispatcher {
  private readonly pending = new Map<string, Promise<void>>();

  constructor(
    private readonly host: DispatchHost,
    private readonly windows = new Map<string, { lastDispatchedAt?: number; dispatchedAt: number[] }>()
  ) {}

  async dispatch(input: DiscussionDispatchInput): Promise<void> {
    const key = input.groupId;
    const previous = this.pending.get(key) ?? Promise.resolve();
    const current = previous.then(() => this.launch(input));
    // Keep a non-rejecting tail for the next request. The caller still sees its own failure.
    const tail = current.catch(() => {});
    this.pending.set(key, tail);
    try {
      await current;
    } finally {
      if (this.pending.get(key) === tail) this.pending.delete(key);
    }
  }

  private async launch(params: DiscussionDispatchInput) {
    if (!engineSettings.get().execution.groupChatAutoDispatch) return;
    const group = daemonDb.getGroup(params.groupId);
    if (!group) return;
    const members = daemonDb
      .listGroupMembers(params.groupId)
      .map((id) => daemonDb.getBot(id))
      .filter((bot): bot is BotRow => Boolean(bot));
    if (members.length === 0) return;

    const threadId = daemonDb.resolveGroupThreadId(params.groupId, params.threadId);
    // 幂等事实来自持久化群消息（daemon 重启后仍然成立），限流窗口来自内存。
    const dispatchedSourceIds = new Set<number>();
    const dispatchedGoals = new Set<string>();
    for (const message of daemonDb.getGroupMessages(params.groupId, 500, undefined, threadId)) {
      if (message.meta?.autoDispatchFromChat !== true) continue;
      if (typeof message.meta.sourceMessageId === "number") dispatchedSourceIds.add(message.meta.sourceMessageId);
      if (typeof message.meta.goal === "string") dispatchedGoals.add(groupGoalKey(message.meta.goal));
      if (Array.isArray(message.meta.goals)) {
        for (const goal of message.meta.goals) {
          if (typeof goal === "string") dispatchedGoals.add(groupGoalKey(goal));
        }
      }
    }
    // A retry may arrive after the source has left the recent goal window.
    if (!dispatchedSourceIds.has(params.sourceMessageId)
      && daemonDb.hasDiscussionDispatch(params.groupId, params.sourceMessageId)) return;
    const decision = planDiscussionAutoDispatch({
      sourceMessageId: params.sourceMessageId,
      userContent: params.userContent,
      replies: params.replies,
      members,
      busyBotIds: this.host.busyGroupBotIds(params.groupId),
      boardTasks: daemonDb.listGroupBoardTasks(params.groupId).map((task) => ({ id: task.id, title: task.title })),
      dispatchedSourceIds,
      dispatchedGoals,
      now: Date.now(),
      window: this.windows.get(params.groupId)
    });

    if (decision.kind === "skip") {
      // 只有「结论存在但撞上窗口上限」才提示用户，其余跳过原因保持安静。
      if (decision.reason === "window-cap" && !dispatchedSourceIds.has(params.sourceMessageId)) {
        const message = daemonDb.appendGroupMessage({
          groupId: params.groupId,
          threadId,
          sender: "system",
          botId: null,
          kind: "text",
          content: `自动派活已暂停：${Math.round(GROUP_AUTO_DISPATCH_WINDOW_MS / 60_000)} 分钟内已自动派活 ${GROUP_AUTO_DISPATCH_MAX_PER_WINDOW} 次，请手动派活或稍后再试。`,
          taskId: null,
          meta: { autoDispatchFromChat: true, stopped: true, sourceMessageId: params.sourceMessageId }
        });
        this.host.emit({ type: "group.message", groupId: params.groupId, threadId, message });
      }
      return;
    }

    // 支持单成员或多成员并行自动派活：每位成员按各自独立指令创建独立 worktree，合并展示在同一个批次卡片中。
    const dispatches: GroupSendResult["dispatches"] = [];
    const launchedGoals: string[] = [];
    const prompts: string[] = [];
    for (const item of decision.items) {
      if (daemonDb.hasNewerGroupInstruction(params.groupId, params.sourceMessageId, threadId)) return;
      const target = members.find((bot) => bot.id === item.botId);
      if (!target) continue;
      const content = `【依据群聊讨论结论自动派活】\n${item.instruction}`;
      const batch = await this.host.dispatchGroupWork({
        groupId: params.groupId,
        threadId,
        projectPath: params.projectPath,
        content,
        mode: "task",
        targets: [target],
        sourceMessageId: params.sourceMessageId,
        desktopOwner: params.desktopOwner,
        auto: true
      });
      dispatches.push(...batch);
      if (batch.some((d) => Boolean(d.taskId))) {
        launchedGoals.push(item.plan.goal);
        prompts.push(`${item.botName}：${item.plan.goal}`);
      }
    }

    const active = dispatches.filter((item) => Boolean(item.taskId));
    if (active.length === 0) {
      const failed = daemonDb.appendGroupMessage({
        groupId: params.groupId,
        threadId,
        sender: "system",
        botId: null,
        kind: "text",
        content: `自动派活未能启动：${decision.plan.goal}（请检查成员配置与项目目录）`,
        taskId: null,
        meta: {
          autoDispatchFromChat: true,
          failed: true,
          sourceMessageId: params.sourceMessageId,
          goal: decision.plan.goal
        }
      });
      this.host.emit({ type: "group.message", groupId: params.groupId, threadId, message: failed });
      return;
    }

    const now = Date.now();
    const state = this.windows.get(params.groupId);
    const goalSummary = launchedGoals.length > 1
      ? `${launchedGoals[0]} 等 ${launchedGoals.length} 项并行任务`
      : decision.plan.goal;
    const batchPrompt = decision.items.length === 1
      ? `【依据群聊讨论结论自动派活】\n${decision.instruction}`
      : `【依据群聊讨论结论自动并行派活】\n${prompts.join("\n")}`;
    const message = daemonDb.appendGroupMessage({
      groupId: params.groupId,
      threadId,
      sender: "system",
      botId: null,
      kind: "text",
      content: `根据群聊结论自动派活：${active.map((item) => item.botName).join("、")} 开始执行「${goalSummary}」`,
      taskId: null,
      meta: {
        autoDispatchFromChat: true,
        sourceMessageId: params.sourceMessageId,
        goal: decision.plan.goal,
        goals: launchedGoals,
        // 复用并行协作分屏：单人或多人自动派活统一以「批次」展示过程与结论。
        taskSessionBatch: true,
        mode: "task",
        prompt: batchPrompt,
        replyToId: params.sourceMessageId,
        dispatches
      }
    });
    this.host.emit({ type: "group.message", groupId: params.groupId, threadId, message });
    this.windows.set(params.groupId, {
      lastDispatchedAt: now,
      dispatchedAt: [...(state?.dispatchedAt ?? []), now]
        .filter((at) => now - at < GROUP_AUTO_DISPATCH_WINDOW_MS)
    });
  }
}
