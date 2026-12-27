import type { GroupSendResult } from "@myagent/protocol-sdk";
import { daemonDb, type BotRow } from "../../db/sqlite.js";
import { modelPool } from "../../model-pool/gateway.js";
import { composeBotTaskInput } from "../../system/bot-store.js";
import { WorkerCircuitBreaker } from "../../system/worker-circuit-breaker.js";
import { buildGroupTaskPrompt, buildGroupCliPrompt } from "../context/bot-task-context.js";
import type { DaemonRuntime } from "./daemon-runtime.js";

export class GroupDispatch {
  constructor(private readonly services: Pick<DaemonRuntime, "events" | "instructions" | "tasks">) {}

  /** 群聊派发连续失败熔断器（对标 Orca 3-failure Dispatch circuit breaker） */
  private dispatchBreaker = new WorkerCircuitBreaker();
  /** 跨 Bot 自主协作调用链跳数（防循环调用） */
  taskCollabDepth = new Map<string, number>();

  /**
   * 群聊派发（task / board 模式）：为每个目标 Bot 建立独立 worktree worker 并启动第 1 轮执行。
   * board 模式会把任务板快照拼进提示词，Bot 据此用 group.claimTask 认领任务。
   * 用户手动派发与任务板自动派发共用同一条路径，保证两种入口行为一致。
   */
  async dispatchGroupWork(params: {
    desktopOwner?: string;
    groupStepId?: string;
    /** Keep policy/intent parsing on the user turn. Worker briefs and receipts are model context only. */
    userRequest?: string;
    groupId: string;
    projectPath: string;
    content: string;
    mode: "task" | "board";
    /** 本次要派发的 Bot（手动派发=命中 @ 的已启用成员；自动认领=当前空闲成员） */
    targets: BotRow[];
    sourceMessageId?: number;
    skillPrompt?: string;
    quoteBlock?: string;
    /** true 表示由自动认领/自动派活触发（受 3 次失败熔断器保护）；false 表示用户人工显式派发（会解除熔断并开启新序列） */
    auto?: boolean;
  }): Promise<GroupSendResult["dispatches"]> {
    const { groupId, projectPath, content, mode, targets } = params;
    const { effectivePrompt, skillPrompt } = buildGroupTaskPrompt(params);
    const dispatches: GroupSendResult["dispatches"] = [];
    for (const bot of targets) {
      const breakerKey = `group:${groupId}:bot:${bot.id}`;
      if (!params.auto) {
        this.dispatchBreaker.reopen(breakerKey);
      } else if (this.dispatchBreaker.isBroken(breakerKey)) {
        const error = `已触发派发熔断（连续失败 ${this.dispatchBreaker.inspect(breakerKey).consecutiveFailures} 次），自动派发已暂停，请人工检查后手动重新派活。`;
        dispatches.push({ botId: bot.id, botName: bot.name, workerId: "", taskId: "", status: "failed", error });
        continue;
      }
      try {
        // BYOS 异构 CLI Bot（codex / claude / gemini / kimi）：直接在独立 worktree + 真 PTY 中运行
        const runner = bot.agent_runner ?? "builtin";
        if (params.groupStepId && runner !== "builtin") throw new Error("总控计划需要受管执行器");
        if (runner !== "builtin") {
          const cliSpec = buildGroupCliPrompt(bot, groupId, projectPath, content, effectivePrompt);
          const cliDispatched = await this.services.tasks.cli.startCliWorker({
            agent: runner,
            spec: cliSpec,
            projectPath,
            groupId,
            botId: bot.id,
            keepOpen: true
          });
          this.dispatchBreaker.recordSuccess(breakerKey);
          dispatches.push({
            botId: bot.id,
            botName: bot.name,
            workerId: cliDispatched.workerId,
            taskId: cliDispatched.taskId,
            status: cliDispatched.state
          });
          continue;
        }
        // 每个 bot 一个 worker：强制独立 worktree（不共享、不落主工作区），首条指令即第 1 轮
        const dispatched = this.services.tasks.workers.createWorkerAndLaunch({
          // Only live desktop commands carry an owner. Autonomous board claims and mail never do.
          desktopOwner: params.desktopOwner,
          groupStepId: params.groupStepId,
          groupId,
          groupBeforeMessageId: params.sourceMessageId,
          groupBoardMode: mode === "board",
          botId: bot.id,
          projectPath,
          prompt: `[${bot.name}] ${params.userRequest ?? content}`,
          effectivePrompt,
          skillPrompt,
          expertId: bot.expert_id ?? undefined,
          modelSelection: modelPool.selectBotModel(bot.preferred_model_id, bot.reasoning_effort),
          // 群聊交互派活遵循群聊输入框所选的全局执行权限预设（只读 / 工作区可写 / 完全访问），
          // 不再因定时自动化默认的 approval_mode="manual" 退化为逐项手动审批。
          requirePlanApproval: false
        });
        this.dispatchBreaker.recordSuccess(breakerKey);
        dispatches.push({ botId: bot.id, botName: bot.name, workerId: dispatched.workerId, taskId: dispatched.taskId, status: dispatched.status });
      } catch (err) {
        // 单个机器人派发失败不阻断其他成员：失败原因作为系统消息落群，并计入 3 次失败熔断器
        const cb = this.dispatchBreaker.recordFailure(breakerKey, err instanceof Error ? err.message : String(err));
        // A thrown provider error can contain credentials or local paths.
        // Publish only a safe actionable status; keep it in the batch on replay.
        const error = cb.broken
          ? "连续 3 次派发失败，已自动触发熔断暂停自动派活；请排查成员配置或工作区状态后由人工重新派发。"
          : "未能创建任务，请检查成员配置和项目目录后重试。";
        const message = daemonDb.appendGroupMessage({
          groupId,
          sender: "system",
          botId: bot.id,
          kind: "text",
          content: `派发 ${bot.name} 失败：${error}`,
          taskId: null,
          meta: { error, ...(cb.broken ? { circuitBroken: true } : {}) }
        });
        this.services.events.emit({ type: "group.message", groupId, message });
        dispatches.push({ botId: bot.id, botName: bot.name, workerId: "", taskId: "", status: "failed", error });
      }
    }
    return dispatches;
  }

  /**
   * 群内事件驱动唤醒指定 Bot（用于 Bot 间提问/回信、决策门拍板、任务板退回修订）：
   * 优先复用该 Bot 在本群内尚未释放的活跃 worker（延续同一 worktree），否则自动新建独立 worktree worker。
   */
  wakeGroupBot(
    groupId: string,
    bot: BotRow,
    prompt: string,
    options: { actor: string; hopDepth?: number; preferredTaskId?: string }
  ): { queued: boolean; taskId?: string; reason?: string } {
    const group = daemonDb.getGroup(groupId);
    if (!group || !bot.enabled || !daemonDb.listGroupMembers(groupId).includes(bot.id)) {
      return { queued: false, reason: "目标成员不可用或已不在群内" };
    }
    const workers = daemonDb
      .listWorkers({ groupId, limit: 200 })
      .filter((w) => w.bot_id === bot.id && !w.released_at);
    const preferred = options.preferredTaskId
      ? workers.find((w) => w.task_id === options.preferredTaskId)
      : undefined;
    const reusable = preferred ?? workers[0];
    if (reusable) {
      if (reusable.task_id && options.hopDepth !== undefined) {
        this.taskCollabDepth.set(reusable.task_id, options.hopDepth);
      }
      void this.services.instructions.instructWorker(reusable.id, {
        prompt,
        source: "coordinator",
        actor: options.actor
      }).catch((err) => {
        console.error(`[GroupCollab] 唤醒已有 worker 失败 (${reusable.id}):`, err);
      });
      return { queued: true, taskId: reusable.task_id ?? undefined };
    }
    try {
      const dispatched = this.services.tasks.workers.createWorkerAndLaunch({
        groupId,
        groupBoardMode: false,
        botId: bot.id,
        projectPath: group.project_path,
        prompt: `[${bot.name}] ${prompt.slice(0, 160)}`,
        effectivePrompt: composeBotTaskInput({ instruction: prompt }),
        expertId: bot.expert_id ?? undefined,
        modelSelection: modelPool.selectBotModel(bot.preferred_model_id, bot.reasoning_effort),
        requirePlanApproval: false
      });
      if (options.hopDepth !== undefined) {
        this.taskCollabDepth.set(dispatched.taskId, options.hopDepth);
      }
      return { queued: true, taskId: dispatched.taskId };
    } catch (err) {
      return { queued: false, reason: err instanceof Error ? err.message : "无法启动目标 Bot" };
    }
  }

  /** 群内正在跑（running / queued）群任务的 Bot：任务板自动派发时据此挑空闲成员，避免重复派发 */
  busyGroupBotIds(groupId: string): Set<string> {
    const busy = new Set<string>();
    for (const worker of daemonDb.listWorkers({ groupId, limit: 200 })) {
      if (!worker.bot_id) continue;
      const task = worker.task_id ? daemonDb.getTask(worker.task_id) : undefined;
      if (task && (task.status === "running" || task.status === "queued" || task.status === "waiting_input")) busy.add(worker.bot_id);
    }
    return busy;
  }
}
