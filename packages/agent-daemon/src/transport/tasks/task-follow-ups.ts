import fs from "node:fs";
import { TaskModelChoiceSchema, type TaskModelChoice, TaskInputSchema, TaskInputKeySchema, type TaskInput } from "@myagent/protocol-sdk";
import { requireAttachments } from "../../system/attachments.js";
import { redactProviderText } from "../../model-provider-runtime/protocol.js";
import { daemonDb } from "../../db/sqlite.js";
import type { TaskRpcContext, TaskRoutes } from "./rpc.js";
import type { TaskRuntime } from "./task-runtime.js";
import type { TaskHost } from "./task-host.js";
import { buildFollowUpContext, followUpRoute } from "./task-context.js";
import { deferredGitCheckout, gitTaskCommand } from "./git-turn.js";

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

  /** Keep the editable head until model selection and the entire new turn have succeeded. */
  async continueQueuedFollowUp(taskId: string, retryChoice?: TaskModelChoice) {
    if (this.tasks.state.isBusy(taskId)) return;
    const task = daemonDb.getTask(taskId);
    if (!task || task.archivedAt || ["waiting_input", "interrupted", "running", "queued"].includes(task.status)) return;
    const next = daemonDb.listQueuedFollowUps(taskId)[0];
    if (!next) return;
    const resuming = { cancelled: false };
    this.tasks.state.resumingFollowUps.set(taskId, resuming);
    let committed = false;
    let changed = false;
    const sameHead = () => {
      const head = daemonDb.listQueuedFollowUps(taskId)[0];
      // Editing only changes prompt. Merging creates a fresh ID.
      return head?.id === next.id && head.prompt === next.prompt;
    };
    try {
      const previous = daemonDb.getTaskRound(taskId, task.round);
      if (task.isolation === "worktree" && (task.worktreeState === "discarded" ||
          (task.worktreePath ? !fs.existsSync(task.worktreePath) : !task.requirePlanApproval && !deferredGitCheckout(task)))) {
        throw new Error("隔离工作树已不可用，请复制追问到新任务");
      }
      const extraRoots = task.extraRootsJson ? JSON.parse(task.extraRootsJson) as string[] : [];
      const { attachmentIds, expertId, prompt, context } = next;
      const git = context?.desktopOwner && !context.disableDocumentOutput && gitTaskCommand(prompt, {
        expertId, attachmentIds, skillIds: context.skillIds, summonedBotId: context.summonedBotId
      }, task);
      const route = await followUpRoute(previous, attachmentIds,
        retryChoice ?? next.modelChoice, retryChoice ? undefined : context?.modelSelection, Boolean(git));
      if (resuming.cancelled) return;
      const saved = daemonDb.transaction(() => {
        if (!sameHead()) return;
        requireAttachments(attachmentIds);
        const current = daemonDb.getTask(taskId);
        if (!current || current.archivedAt || current.round !== task.round || current.status !== task.status) {
          throw new Error("任务状态已变化，请刷新后重试");
        }
        const turn = buildFollowUpContext(current, prompt, task.round + 1, context);
        const round = daemonDb.queueTaskFollowUp(taskId, task.round, {
          ...turn, ...route, rawPrompt: prompt, expertId, attachmentIds,
          autoWorkflow: context?.autoWorkflow,
          sandboxMode: context?.sandboxMode ?? daemonDb.getTaskRound(taskId, task.round)?.sandboxMode,
          skillIds: context?.skillIds, summonedBotId: context?.summonedBotId,
          desktopOwner: context?.desktopOwner, disableDocumentOutput: context?.disableDocumentOutput
        });
        daemonDb.appendTaskTranscript({ taskId, round, role: "user", content: prompt });
        if (!daemonDb.deleteQueuedFollowUp(taskId, next.id)) throw new Error("队列已更新，请刷新");
        const event = { type: "task.follow_up", taskId, prompt, round, attachmentIds, followUpId: next.id };
        return { round, turn, event, seq: daemonDb.appendTaskEvent(taskId, event) };
      });
      if (!saved) { changed = true; return; }
      committed = true;
      this.host.broadcast(saved.event, saved.seq);
      this.host.broadcast({ type: "task.follow_ups_changed", taskId, reason: "shifted", followUpId: next.id });
      this.tasks.lifecycle.launchTask(taskId, saved.turn.prompt, task.worktreePath ?? task.workspacePath,
        expertId, route.modelSelection, saved.round, attachmentIds, extraRoots, { guidanceOwner: context?.guidanceOwner });
    } catch (err) {
      if (resuming.cancelled) return;
      if (!committed && !sameHead()) { changed = true; return; }
      const error = redactProviderText(err instanceof Error ? err.message : String(err)).slice(0, 600) || "无法发送追问";
      console.error(`[Daemon] 排队追问续跑失败（任务 ${taskId}）: ${error}`);
      if (committed) {
        this.tasks.receipts.recordOutcome(daemonDb.getTask(taskId)!, { status: "failed", betweenRounds: true, error });
      } else {
        daemonDb.markQueuedFollowUpFailed(taskId, next.id, error);
        this.host.broadcast({ type: "task.follow_ups_changed", taskId, reason: "failed", followUpId: next.id });
      }
    } finally {
      this.tasks.state.resumingFollowUps.delete(taskId);
      if (changed && !resuming.cancelled) void this.continueQueuedFollowUp(taskId);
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
    "task.followUp.sendNow": ({ params, clientOwner, reply }) => {
      const taskId = String(params.taskId || "");
      const task = daemonDb.getTask(taskId);
      if (!task) throw new Error(`任务不存在: ${taskId}`);
      if (task.archivedAt || task.status === "waiting_input" || task.status === "interrupted") {
        throw new Error("请先恢复任务或处理当前问题");
      }
      if (this.tasks.state.resumingFollowUps.has(taskId)) throw new Error("正在发送追问，请稍候");
      const retryChoice = params.modelChoice === undefined ? undefined : TaskModelChoiceSchema.parse(params.modelChoice);
      if (retryChoice && params.followUpId === undefined) throw new Error("请选择一条失败的追问重试");
      const rawFollowUpId = params.followUpId !== undefined ? Number(params.followUpId) : undefined;
      if (rawFollowUpId !== undefined) {
        if (!Number.isInteger(rawFollowUpId) || rawFollowUpId <= 0) throw new Error("追问记录 id 非法");
        const existing = daemonDb.getQueuedFollowUp(taskId, rawFollowUpId);
        if (!existing) throw new Error("这条追问已执行或不存在，请刷新队列");
        if (retryChoice && (!existing.lastError || this.tasks.state.isActive(taskId) ||
            (existing.context?.guidanceOwner && existing.context.guidanceOwner !== clientOwner()))) {
          throw new Error("请在原窗口选择尚未发出的失败追问重试");
        }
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
        void this.continueQueuedFollowUp(taskId, retryChoice);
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
