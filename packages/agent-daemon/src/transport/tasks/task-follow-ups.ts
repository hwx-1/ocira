import fs from "node:fs";
import { TaskInputSchema, TaskInputKeySchema, type TaskInput } from "@myagent/protocol-sdk";
import { daemonDb } from "../../db/sqlite.js";
import type { TaskRpcContext, TaskRoutes } from "./rpc.js";
import type { TaskRuntime } from "./task-runtime.js";
import type { TaskHost } from "./task-host.js";
import { buildFollowUpContext, followUpRoute } from "./task-context.js";

export class TaskFollowUps {
  constructor(
    private readonly host: Pick<TaskHost, "broadcast" | "requireWorker" | "workerStarting">,
    private readonly tasks: Pick<TaskRuntime, "lifecycle" | "receipts" | "state">
  ) {}

  private queuedFollowUpViews(taskId: string) {
    return daemonDb.listQueuedFollowUps(taskId).map(({ context: _privateContext, ...item }) => item);
  }

  /** Resolve the daemon-owned, persisted question, never a client-supplied question or arbitrary prose. */
  requirePendingInput(taskId: string, key: unknown): TaskInput {
    const request = TaskInputKeySchema.parse(key);
    const task = daemonDb.getTask(taskId);
    const event = daemonDb.lastInputEvent(taskId);
    const input = TaskInputSchema.safeParse(event?.input);
    if (!task || task.archivedAt || task.status !== "waiting_input" || task.round !== request.round ||
        this.tasks.state.isBusy(taskId) ||
        event?.type !== "task.finished" || event.taskId !== taskId || event.status !== "waiting_input" ||
        !input.success || input.data.round !== task.round || input.data.requestId !== request.requestId) {
      throw new Error("问题已更新、取消或由其他窗口回答，请刷新任务");
    }
    if (task.workerId) {
      const worker = this.host.requireWorker(task.workerId);
      if (worker.task_id !== taskId || worker.agent_kind !== "builtin" || worker.released_at ||
          worker.paused || this.host.workerStarting.has(worker.id)) throw new Error("原智能体不可用，请刷新工作区");
    }
    return input.data;
  }

  /** 排队追问续跑：取出最早一条追问，按同任务续跑语义起下一轮（本轮结束后自动触发） */
  async continueQueuedFollowUp(taskId: string) {
    const next = daemonDb.shiftQueuedFollowUp(taskId);
    if (!next) return;
    this.host.broadcast({ type: "task.follow_ups_changed", taskId, reason: "shifted", followUpId: next.id });
    const task = daemonDb.getTask(taskId);
    if (!task) return;
    const worktreeGone = task.isolation === "worktree" && (
      task.worktreeState === "discarded" ||
      (task.worktreePath ? !fs.existsSync(task.worktreePath) : !task.requirePlanApproval)
    );
    if (worktreeGone) {
      this.tasks.receipts.recordOutcome(task, { status: "failed", discardQueued: true, betweenRounds: true });
      return;
    }
    const resuming = { cancelled: false };
    this.tasks.state.resumingFollowUps.set(taskId, resuming);
    try {
      const attachmentIds = next.attachmentIds ?? [];
      const { modelChoice, modelSelection } = await followUpRoute(
        daemonDb.getTaskRound(taskId, task.round), attachmentIds, next.modelChoice, next.context?.modelSelection
      );
      if (resuming.cancelled) return;
      const { prompt: effectivePrompt, turnIntent } = buildFollowUpContext(task, next.prompt, task.round + 1, next.context);
      const round = daemonDb.queueTaskFollowUp(taskId, task.round, {
        prompt: effectivePrompt, rawPrompt: next.prompt, turnIntent,
        expertId: next.expertId,
        attachmentIds,
        desktopOwner: next.context?.desktopOwner,
        disableDocumentOutput: next.context?.disableDocumentOutput,
        modelChoice,
        modelSelection
      });
      daemonDb.appendTaskTranscript({ taskId, round, role: "user", content: next.prompt });
      this.host.broadcast({ type: "task.follow_up", taskId, prompt: next.prompt, round, attachmentIds });
      this.tasks.lifecycle.launchTask(taskId, effectivePrompt, task.worktreePath ?? task.workspacePath, next.expertId, modelSelection, round, attachmentIds,
        task.extraRootsJson ? JSON.parse(task.extraRootsJson) as string[] : [], { guidanceOwner: next.context?.guidanceOwner });
    } catch (err) {
      if (resuming.cancelled) return;
      console.error(`[Daemon] 排队追问续跑失败（任务 ${taskId}）: ${String(err)}`);
      this.tasks.receipts.recordOutcome(daemonDb.getTask(taskId) ?? task, { status: "failed", betweenRounds: true });
    } finally {
      this.tasks.state.resumingFollowUps.delete(taskId);
    }
  }

  readonly routes: TaskRoutes = {
    "task.followUp.list": ({ params, reply }) => {
      const taskId = String(params.taskId || "");
      if (!daemonDb.getTask(taskId)) throw new Error(`任务不存在: ${taskId}`);
      reply({ items: this.queuedFollowUpViews(taskId) });
    },
    "task.followUp.update": rpc => this.editQueued(rpc),
    "task.followUp.delete": rpc => this.editQueued(rpc),
    "task.followUp.prioritize": rpc => this.editQueued(rpc),
    "task.followUp.sendNow": ({ params, reply }) => {
      const taskId = String(params.taskId || "");
      if (!daemonDb.getTask(taskId)) throw new Error(`任务不存在: ${taskId}`);
      const rawFollowUpId = params.followUpId !== undefined ? Number(params.followUpId) : undefined;
      if (rawFollowUpId !== undefined) {
        if (!Number.isInteger(rawFollowUpId) || rawFollowUpId <= 0) throw new Error("追问记录 id 非法");
        const existing = daemonDb.getQueuedFollowUp(taskId, rawFollowUpId);
        if (!existing) throw new Error("这条追问已执行或不存在，请刷新队列");
        daemonDb.prioritizeQueuedFollowUp(taskId, rawFollowUpId);
      } else {
        const collapsed = daemonDb.collapseQueuedFollowUps(taskId);
        if (!collapsed) throw new Error("当前没有等待发送的消息");
      }
      const taskEntry = this.tasks.state.activeTasks.get(taskId);
      let stoppedCurrent = false;
      if (taskEntry?.started) {
        // 停止尚未完成的当前任务轮次，并立即切入执行最新队列消息
        // （本轮结算会保留等待区，由 finally 里的 continueQueuedFollowUp 续跑队首）
        this.tasks.lifecycle.abortTaskRound(taskId, "task-steered");
        stoppedCurrent = true;
      } else if (!taskEntry && !this.tasks.state.resumingFollowUps.has(taskId)) {
        void this.continueQueuedFollowUp(taskId);
      }
      this.host.broadcast({ type: "task.follow_ups_changed", taskId, reason: "prioritized", followUpId: rawFollowUpId });
      reply({ items: this.queuedFollowUpViews(taskId), stoppedCurrent });
    }
  };

  private editQueued({ method, params, clientOwner, reply }: TaskRpcContext) {
    const taskId = String(params.taskId || "");
    const followUpId = Number(params.followUpId);
    if (!Number.isInteger(followUpId) || followUpId <= 0) throw new Error("追问记录 id 非法");
    const existing = daemonDb.getQueuedFollowUp(taskId, followUpId);
    if (!existing) throw new Error("这条追问已执行或不存在，请刷新队列");
    if (method === "task.followUp.update") {
      const prompt = String(params.prompt ?? "").trim();
      if (!prompt) throw new Error("追问内容不能为空");
      if (prompt.length > 4000) throw new Error("追问最多 4000 个字符");
      if (existing.context?.guidanceOwner && clientOwner() !== existing.context.guidanceOwner) {
        throw new Error("请在发起追问的桌面账号中修改");
      }
      daemonDb.updateQueuedFollowUp(taskId, followUpId, prompt);
    } else if (method === "task.followUp.delete") {
      daemonDb.deleteQueuedFollowUp(taskId, followUpId);
      this.tasks.state.activeTasks.get(taskId)?.steeringIds?.delete(followUpId);
    } else {
      daemonDb.prioritizeQueuedFollowUp(taskId, followUpId);
    }
    const reason = method === "task.followUp.update" ? "updated" : method === "task.followUp.delete" ? "deleted" : "prioritized";
    this.host.broadcast({ type: "task.follow_ups_changed", taskId, reason, followUpId });
    reply({ items: this.queuedFollowUpViews(taskId) });
  }
}
