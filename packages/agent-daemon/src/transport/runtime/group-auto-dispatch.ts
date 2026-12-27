import { routeGroupTargets } from "@myagent/protocol-sdk";
import { daemonConfig } from "../../config.js";
import { daemonDb, type BotRow } from "../../db/sqlite.js";
import { DiscussionDispatcher, type DiscussionDispatchInput } from "../../system/discussion-dispatch.js";
import { GroupCoordinator } from "./group-coordinator.js";
import type { DaemonRuntime } from "./daemon-runtime.js";

/** 群任务板自动认领：自动派发给空闲 Bot 的指令（与用户手动「让 Bot 认领并开工」保持一致） */
const BOARD_AUTO_CLAIM_PROMPT = "请从群任务板认领一条与你职责最匹配的任务，执行并在群里汇报进展。";
/** 单轮自动派发最多唤起的空闲 Bot 数（避免一次拉起过多 worktree 与模型并发） */
export const MAX_BOARD_AUTO_DISPATCH_BOTS = 4;
/** 同一批待认领任务最多自动派发几轮；全部无人认领即停止，避免空转烧模型 */
const MAX_BOARD_AUTO_DISPATCH_ATTEMPTS = 2;

export class GroupAutoDispatch {
  readonly coordinator: GroupCoordinator;
  constructor(private readonly services: Pick<DaemonRuntime, "board" | "dispatch" | "events" | "discussion">) {
    this.coordinator = new GroupCoordinator(services);
  }

  /** 群任务板自动认领：群 -> 合并触发的防抖定时器 */
  private boardAutoDispatchTimers = new Map<string, NodeJS.Timeout>();
  /** 群任务板自动认领：群 -> 最近一次派发的待认领集合签名与轮次（防止无人认领时空转） */
  private boardAutoDispatchState = new Map<string, { signature: string; attempts: number; warned?: boolean }>();
  /** 群聊对话结论自动派活：群 -> 最近派发时间窗口（冷却与上限，避免连环派活） */
  private discussionDispatcher?: DiscussionDispatcher;
  private discussionAutoDispatchState = new Map<string, { lastDispatchedAt?: number; dispatchedAt: number[] }>();

  /**
   * 正在认领中的 Bot：跑着任务板模式任务、但还没绑定具体条目（还没 claimTask 成功）。
   * 它们已经能覆盖一部分待认领任务，重复派发只会让多个成员抢同一条。
   */
  boardClaimingBotIds(groupId: string): Set<string> {
    const claiming = new Set<string>();
    for (const worker of daemonDb.listWorkers({ groupId, limit: 200 })) {
      if (!worker.bot_id || !worker.task_id) continue;
      const task = daemonDb.getTask(worker.task_id);
      if (!task || (task.status !== "running" && task.status !== "queued")) continue;
      if (!this.services.board.isGroupBoardTask(worker.task_id)) continue;
      if (daemonDb.findGroupBoardTaskByTaskId(worker.task_id)) continue;
      claiming.add(worker.bot_id);
    }
    return claiming;
  }

  /** 任务板自动认领：合并同批次的多次触发，避免一次发布 N 条任务引发 N 轮派发 */
  scheduleBoardAutoDispatch(groupId: string, reason: string, delayMs = 800) {
    // Managed plans are independent of the optional open-board auto-claim switch.
    void this.coordinator.pump(groupId);
    if (!daemonConfig.groupBoardAutoDispatch) return;
    const existing = this.boardAutoDispatchTimers.get(groupId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.boardAutoDispatchTimers.delete(groupId);
      void this.autoDispatchBoardTasks(groupId, reason).catch((err) => {
        console.error(`[Daemon] 群任务板自动派发失败: ${String(err)}`);
      });
    }, delayMs);
    timer.unref?.();
    this.boardAutoDispatchTimers.set(groupId, timer);
  }

  /**
   * 任务板自动认领：把「待认领任务」自动派发给群内空闲 Bot。
   * - 只有存在 open 任务且存在空闲 Bot 才会派发，派发数量 = min(待认领数, 空闲数, 上限)，每个 Bot 认领一条。
   * - 群内 Bot 全忙时不派发，等任务结算事件再次触发（形成认领闭环）。
   * - 同一批待认领任务连续多轮派发仍无人认领时停止并提示，避免空转烧模型。
   */
  private async autoDispatchBoardTasks(groupId: string, reason: string): Promise<number> {
    if (!daemonConfig.groupBoardAutoDispatch) return 0;
    const group = daemonDb.getGroup(groupId);
    if (!group) return 0;
    const openTasks = daemonDb.listGroupBoardTasks(groupId).filter((task) => task.status === "open");
    if (openTasks.length === 0) {
      this.boardAutoDispatchState.delete(groupId);
      return 0;
    }
    const members = daemonDb
      .listGroupMembers(groupId)
      .map((id) => daemonDb.getBot(id))
      .filter((bot): bot is BotRow => Boolean(bot));
    const targets = routeGroupTargets(members, "", "board", {
      boardSlots: MAX_BOARD_AUTO_DISPATCH_BOTS,
      boardItems: openTasks, busyIds: this.services.dispatch.busyGroupBotIds(groupId),
      claimingIds: this.boardClaimingBotIds(groupId)
    });
    if (!targets.length) return 0;

    const signature = openTasks.map((task) => task.id).sort().join(",");
    const state = this.boardAutoDispatchState.get(groupId);
    const attempts = state && state.signature === signature ? state.attempts : 0;
    if (attempts >= MAX_BOARD_AUTO_DISPATCH_ATTEMPTS) {
      if (!state?.warned) {
        this.boardAutoDispatchState.set(groupId, { signature, attempts, warned: true });
        const message = daemonDb.appendGroupMessage({
          groupId,
          sender: "system",
          botId: null,
          kind: "text",
          content: `任务板自动认领已停止：连续 ${MAX_BOARD_AUTO_DISPATCH_ATTEMPTS} 轮派发后仍有 ${openTasks.length} 条任务无人认领，请手动点「让 Bot 认领并开工」或调整任务指令。`,
          taskId: null,
          meta: { boardAutoDispatch: true, stopped: true, openCount: openTasks.length }
        });
        this.services.events.emit({ type: "group.message", groupId, message });
      }
      return 0;
    }

    this.boardAutoDispatchState.set(groupId, { signature, attempts: attempts + 1 });

    const dispatches = await this.services.dispatch.dispatchGroupWork({
      groupId,
      projectPath: group.project_path,
      content: BOARD_AUTO_CLAIM_PROMPT,
      mode: "board",
      targets,
      auto: true
    });
    const active = dispatches.filter((dispatched) => Boolean(dispatched.taskId));
    const message = daemonDb.appendGroupMessage({
      groupId,
      sender: "system",
      botId: null,
      kind: "text",
      content:
        active.length > 0
          ? `任务板自动派发：${active.length} 个空闲 Bot 开始认领待认领任务（共 ${openTasks.length} 条待认领）`
          : "任务板自动派发失败：空闲 Bot 未能启动任务，请检查模型与工作区配置",
      taskId: null,
      meta: {
        boardAutoDispatch: true,
        reason,
        openCount: openTasks.length,
        dispatches: active.map((dispatched) => ({
          botId: dispatched.botId,
          botName: dispatched.botName,
          taskId: dispatched.taskId,
          workerId: dispatched.workerId
        }))
      }
    });
    this.services.events.emit({ type: "group.message", groupId, message });
    return active.length;
  }

  maybeAutoDispatchFromDiscussion(input: DiscussionDispatchInput) {
    this.discussionDispatcher ??= new DiscussionDispatcher({
      busyGroupBotIds: id => this.services.dispatch.busyGroupBotIds(id),
      dispatchGroupWork: params => this.services.dispatch.dispatchGroupWork(params),
      emit: event => this.services.events.emit(event)
    }, this.discussionAutoDispatchState);
    return this.discussionDispatcher.dispatch(input);
  }

  /** daemon 启动恢复：任务板上仍有待认领任务时补一次自动派发（覆盖重启前已发布、重启后无人认领的情况） */
  sweepGroupBoardAutoDispatch() {
    for (const group of daemonDb.listGroups()) {
      for (const task of daemonDb.recoverGroupBoardClaims(group.id)) this.services.board.emitBoardUpdated(task);
      this.coordinator.recover(group.id);
      const hasOpen = daemonDb.listGroupBoardTasks(group.id).some((task) => task.status === "open");
      if (hasOpen) this.scheduleBoardAutoDispatch(group.id, "startup", 300);
    }
  }
}
