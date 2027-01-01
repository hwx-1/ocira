import type { GroupStepClaim } from "../../group-plan/state.js";
import { environmentRequirement } from "../../group-plan/environment.js";
import { randomUUID } from "node:crypto";
import type { TaskModelChoice } from "@myagent/protocol-sdk";
import { daemonDb, type WorkerInstructionRow, type WorkerRow } from "../../db/sqlite.js";
import type { TaskModelSelection } from "../../orchestrator/dag-engine.js";
import { resolveTurnIntent } from "../../orchestrator/prompt-intent.js";
import type { DeliveryContract } from "../../delivery/contract.js";
import { bindRequest } from "../../system/group-requests.js";
import { taskToolRestrictions } from "../../orchestrator/tool-policy.js";
import { createWorktree } from "../../sandbox/git-worktree.js";
import { bindTaskWorkspace } from "../../system/task-workspace-lifecycle.js";
import { linkCheckTask } from "../../system/github-check.js";
import { buildFollowUpContext, followUpRoute } from "./task-context.js";
import type { TaskHost } from "./task-host.js";
import type { TaskRuntime } from "./task-runtime.js";

interface WorkerLaunch {
  request?: { mailId: number; owner: string; note?: string | null };
  deliveryContract?: DeliveryContract;
  desktopOwner?: string;
  /** Only set by a user dispatch from the local desktop Bot conversation. */
  autoWorkflow?: boolean;
  groupBeforeMessageId?: number;
  groupBoardMode?: boolean;
  groupStep?: GroupStepClaim;
  agentKind?: "builtin" | "cli";
  agent?: string | null;
  botId?: string | null;
  groupId?: string | null;
  groupThreadId?: string | null;
  projectPath: string;
  extraRoots?: string[];
  prompt: string;
  effectivePrompt: string;
  skillPrompt?: string;
  attachmentIds?: string[];
  groupVision?: string;
  expertId?: string;
  modelSelection?: TaskModelSelection;
  runId?: string | null;
  runTaskId?: string | null;
  keepOpen?: boolean;
  requirePlanApproval?: boolean;
  /** 含 Webhook 等不可信事件：禁止任务结束后自动提炼长期记忆。 */
  hasUntrustedEvent?: boolean;
  botRunId?: string;
  gitHubRunId?: string;
  /** 默认 local（直连原项目，外部编辑器实时可见）；显式选择 worktree 或受契约约束时启用独立工作树。 */
  isolation?: "worktree" | "local";
}

/** Bind a worker and its first instruction atomically before starting a Bot or Run task. */
export class WorkerTasks {
  constructor(
    private readonly host: Pick<TaskHost,
      | "broadcast" | "emit" | "emitWorkerStatus" | "groupTasks" | "workerCurrentInstruction" | "workerView"
      | "requireWorker" | "workerStarting" | "cliRuntime" | "resolveWorkerWaiters"
    >,
    private readonly tasks: Pick<TaskRuntime, "lifecycle" | "cli" | "state">
  ) {}

  createWorkerAndLaunch(params: WorkerLaunch): { workerId: string; taskId: string; status: string } {
    const workerId = `worker_${randomUUID().slice(0, 8)}`;
    const taskId = `task_${randomUUID().slice(0, 8)}`;
    const desktopOwner = params.botRunId || params.runId || params.hasUntrustedEvent ? undefined : params.desktopOwner;
    const autoWorkflow = Boolean(params.autoWorkflow && desktopOwner && params.botId && !params.groupId &&
      !params.request && !params.groupStep && !params.requirePlanApproval && !params.runTaskId && !params.agentKind);
    const isolation = params.isolation ?? "local";
    // 默认直接在原项目目录执行（外部编辑器实时可见）；显式指定 worktree 时创建独立工作树。
    const worktree = isolation === "worktree" && !params.groupId && !params.runId && !params.botRunId && params.requirePlanApproval !== true
      ? createWorktree(params.projectPath, workerId)
      : { worktreePath: null, branch: null, baseRef: null };
    // A queued task must be linked to its cycle before any observer, checkout
    // or queue pump can see it. A crash then leaves one identifiable task, never a stray retry.
    const prepareWorker = () => {
      if (params.botRunId) {
        const binding = daemonDb.db.prepare(`UPDATE bot_runs SET task_id=?, worker_id=?, project_path=?, updated_at=?
          WHERE id=? AND bot_id=? AND status='queued' AND task_id IS NULL
            AND EXISTS (SELECT 1 FROM bot_automations a JOIN bots b ON b.id=a.bot_id
              WHERE a.id=bot_runs.automation_id AND a.bot_id=bot_runs.bot_id AND a.enabled=1 AND b.enabled=1)`)
          .run(taskId, workerId, params.projectPath, Date.now(), params.botRunId, params.botId);
        if (binding.changes !== 1) throw new Error("自动化已停用或该运行已关联任务");
      }
      daemonDb.createWorker({
        id: workerId,
        agentKind: params.agentKind ?? "builtin",
        agent: params.agent ?? null,
        botId: params.botId ?? null,
        groupId: params.groupId ?? null,
        projectPath: params.projectPath,
        taskId,
        runId: params.runId ?? null,
        runTaskId: params.runTaskId ?? null,
        worktreePath: worktree.worktreePath,
        branchName: worktree.branch,
        baseRef: worktree.baseRef
      });
      const step = params.groupStep ? daemonDb.getGroupBoardTask(params.groupStep.id) : undefined;
      const request = params.request && daemonDb.getGroupRequest(params.request.mailId);
      if (params.request && (!request || params.groupStep || params.groupBoardMode ||
        (request.kind === "question" ? !!desktopOwner : request.owner !== desktopOwner))) throw new Error("无效的协作派发");
      const groupStepKind = request ? request.kind === "question" ? "analysis" : "edit" : step?.planKind;
      const userIntent = resolveTurnIntent(params.prompt, params.skillPrompt);
      const files = request ? request.contract : step ? step.deliveryContract :
        !taskToolRestrictions(params.prompt).noWrite && userIntent !== "clarify" ? params.deliveryContract : undefined;
      daemonDb.createTask({
        id: taskId,
        prompt: params.prompt,
        workspacePath: params.projectPath,
        extraRoots: params.extraRoots,
        isolation,
        worktreePath: worktree.worktreePath ?? undefined,
        branchName: worktree.branch ?? undefined,
        baseRef: worktree.baseRef ?? undefined,
        worktreeState: worktree.worktreePath ? "active" : undefined,
        expertId: params.expertId,
        groupId: params.groupId ?? undefined,
        groupThreadId: params.groupThreadId ?? undefined,
        botId: params.botId ?? undefined,
        workerId,
        attachmentIds: params.attachmentIds,
        requirePlanApproval: params.requirePlanApproval === true,
        untrustedEvent: params.hasUntrustedEvent === true,
        execution: {
          desktopOwner,
          autoWorkflow,
          prompt: params.effectivePrompt,
          rawPrompt: params.prompt,
          ...(params.groupId ? { groupBeforeMessageId: params.groupBeforeMessageId, groupBoardMode: params.groupBoardMode === true } : {}),
          // Restrictive policy is derived from the user message. Delivery evidence is per step.
          groupStepKind,
          groupEnvironment: environmentRequirement(step),
          ...(request && { groupRequestId: request.mailId }),
          deliveryContract: files,
          turnIntent: userIntent === "clarify" ? userIntent : groupStepKind === "edit" || files?.outputs.length ? "edit"
            : groupStepKind === "analysis" || groupStepKind === "verify" ? "default" : userIntent,
          expertId: params.expertId,
          attachmentIds: params.attachmentIds ?? [],
          modelSelection: params.modelSelection
        }
      });
      if (params.groupVision && params.attachmentIds) {
        daemonDb.saveTaskVision({ taskId, round: 1, summary: params.groupVision, attachmentIds: params.attachmentIds });
      }
      if (params.groupStep) daemonDb.bindGroupStep(params.groupStep, params.groupId!, params.botId!, taskId);
      if (params.request) bindRequest(params.request.mailId, taskId, workerId, params.request.owner, params.request.note);
      if (params.gitHubRunId) linkCheckTask(params.gitHubRunId, taskId);
      if (params.runTaskId && daemonDb.getRunTask(params.runTaskId)?.contract_json) {
        const claimed = daemonDb.db.prepare("UPDATE run_tasks SET task_id=?,worker_id=?,status='dispatched',updated_at=? WHERE id=? AND run_id=? AND status='ready'")
          .run(taskId, workerId, Date.now(), params.runTaskId, params.runId);
        if (claimed.changes !== 1) throw new Error("候选任务已被其他执行者认领");
      }
      daemonDb.appendTaskTranscript({ taskId, round: 1, role: "user", content: params.prompt });
      if (params.keepOpen) daemonDb.setWorkerFlags(workerId, { keepOpen: true });
      const { instruction } = daemonDb.enqueueWorkerInstruction(workerId, {
        prompt: params.prompt,
        desktopOwner: autoWorkflow ? desktopOwner : undefined,
        source: params.runId ? "run" : "user",
        expertId: params.expertId ?? null,
        attachmentIds: params.attachmentIds ?? []
      });
      daemonDb.markWorkerInstruction(instruction.id, { state: "running", round: 1, startedAt: Date.now() });
      return instruction;
    };
    const instruction = daemonDb.transaction(prepareWorker);
    // 成员（worker/bot/group）派发的任务：记录仓库身份、成员、分支与工作树绑定。
    if (isolation === "worktree") {
      bindTaskWorkspace(daemonDb.db, taskId, {
        worktree: worktree.worktreePath && worktree.branch && worktree.baseRef
          ? { worktreePath: worktree.worktreePath, branch: worktree.branch, baseRef: worktree.baseRef }
          : null
      });
    }
    this.host.workerCurrentInstruction.set(workerId, instruction.id);
    if (params.groupId && params.botId) {
      this.host.groupTasks.set(taskId, { groupId: params.groupId, threadId: params.groupThreadId, botId: params.botId });
    }
    if (worktree.worktreePath) {
      this.host.broadcast({
        type: "worktree.created",
        taskId,
        worktreePath: worktree.worktreePath,
        branch: worktree.branch,
        baseRef: worktree.baseRef
      });
    }
    this.host.emit({ type: "worker.created", worker: this.host.workerView(daemonDb.getWorker(workerId)!) });
    this.host.emit({ type: "worker.instruction_started", workerId, instructionId: instruction.id, taskId, round: 1 });
    // Group workers use the same model/IO backpressure as other tasks.
    const status = this.tasks.lifecycle.launchTask(taskId, params.effectivePrompt, worktree.worktreePath ?? params.projectPath,
      params.expertId, params.modelSelection, 1, params.attachmentIds ?? [], params.extraRoots ?? [], { workspaceOwner: desktopOwner });
    this.host.emitWorkerStatus(workerId);
    return { workerId, taskId, status };
  }

  /** 起下一轮：沿用任务轮次机制（queueTaskFollowUp + launchTask），上下文聚合历史轮次 */
  async startWorkerInstruction(worker: WorkerRow, instruction: WorkerInstructionRow) {
    const task = worker.task_id ? daemonDb.getTask(worker.task_id) : undefined;
    if (!task) throw new Error(`worker ${worker.id} 没有关联的执行记录`);
    const attachmentIds = JSON.parse(instruction.attachment_ids) as string[];
    // 模型沿用：显式选择 > 上一轮的选择 > 上一轮实际落地的通道（保持与首轮一致）
    const { modelChoice, modelSelection } = await followUpRoute(
      daemonDb.getTaskRound(task.id, task.round), attachmentIds,
      instruction.model_choice ? JSON.parse(instruction.model_choice) as TaskModelChoice : undefined
    );
    const { prompt: effectivePrompt, turnIntent, step } = buildFollowUpContext(task, instruction.prompt, task.round + 1);
    const desktopOwner = instruction.source === "user" ? instruction.desktop_owner ?? undefined : undefined;
    const origin = desktopOwner && task.botId && !task.groupId && !worker.run_id && !task.untrustedEvent
      ? daemonDb.getTaskRound(task.id, 1) : undefined;
    const round = daemonDb.queueTaskFollowUp(task.id, task.round, {
      desktopOwner,
      autoWorkflow: origin?.autoWorkflow === true && origin.desktopOwner === desktopOwner,
      prompt: effectivePrompt, rawPrompt: instruction.prompt, turnIntent, ...step,
      expertId: instruction.expert_id ?? undefined,
      attachmentIds,
      modelChoice,
      modelSelection
    });
    daemonDb.appendTaskTranscript({ taskId: task.id, round, role: "user", content: instruction.prompt });
    this.host.broadcast({ type: "task.follow_up", taskId: task.id, prompt: instruction.prompt, round });
    this.markWorkerStarted(worker.id, task.id, instruction.id, round);
    this.tasks.lifecycle.launchTask(
      task.id,
      effectivePrompt,
      task.worktreePath ?? task.workspacePath,
      instruction.expert_id ?? undefined,
      modelSelection,
      round,
      attachmentIds,
      task.extraRootsJson ? (JSON.parse(task.extraRootsJson) as string[]) : [],
      { workspaceOwner: desktopOwner }
    );
    this.host.emitWorkerStatus(worker.id);
  }

  markWorkerStarted(workerId: string, taskId: string, instructionId: number, round: number) {
    daemonDb.markWorkerInstruction(instructionId, { state: "running", round, startedAt: Date.now() });
    this.host.workerCurrentInstruction.set(workerId, instructionId);
    this.host.emit({ type: "worker.instruction_started", workerId, instructionId, taskId, round });
  }

  abortWorkerTurn(worker: WorkerRow): boolean {
    if (worker.agent_kind === "cli") return this.tasks.cli.abortCliTurn(worker);
    return worker.task_id ? this.tasks.lifecycle.abortTaskRound(worker.task_id) : false;
  }

  /** 停止 worker：取消排队指令 + 打断当前回合；worker 与 worktree 保留（仍可读转录、审阅 diff） */
  stopWorker(
    workerId: string,
    opts: { reason?: string; actor?: string } = {}
  ): { workerId: string; stopped: true; cancelledInstructions: number; interrupted: boolean } {
    const worker = this.host.requireWorker(workerId);
    const cancelled = daemonDb.cancelQueuedWorkerInstructions(workerId);
    daemonDb.setWorkerFlags(workerId, { paused: true });
    daemonDb.appendWorkerAudit({ workerId, action: "stop", actor: opts.actor ?? "user", reason: opts.reason ?? null });
    const interrupted = this.abortWorkerTurn(worker);
    if (worker.agent_kind === "cli") this.host.cliRuntime.stop(worker.id);
    this.host.emitWorkerStatus(workerId);
    return { workerId, stopped: true, cancelledInstructions: cancelled, interrupted };
  }

  releaseWorker(workerId: string, reason: string) {
    if (!daemonDb.releaseWorker(workerId)) return;
    if (daemonDb.getWorker(workerId)?.agent_kind === "cli") this.tasks.cli.release(workerId);
    this.host.workerCurrentInstruction.delete(workerId);
    this.host.emit({ type: "worker.released", workerId, reason });
    this.host.emitWorkerStatus(workerId);
    this.host.resolveWorkerWaiters(workerId, "exit");
  }

  /** 回合结算后按指令队列续跑；队列清空则按默认语义自动释放（keepOpen 的 worker 保留待命） */
  async continueWorkerInstructions(workerId: string) {
    if (this.host.workerStarting.has(workerId)) return;
    const worker = daemonDb.getWorker(workerId);
    if (!worker || worker.released_at || worker.paused === 1) return;
    if (worker.agent_kind === "cli") {
      await this.tasks.cli.pumpCliWorker(worker);
      return;
    }
    if (worker.task_id && this.tasks.state.isActive(worker.task_id)) return;
    const next = daemonDb.nextQueuedWorkerInstruction(workerId);
    if (!next) {
      if (worker.keep_open !== 1) this.releaseWorker(workerId, "queue-drained");
      else this.host.emitWorkerStatus(workerId);
      return;
    }
    this.host.workerStarting.add(workerId);
    try {
      await this.startWorkerInstruction(worker, next);
    } catch (err) {
      console.error(`[Worker] 指令起轮失败（worker ${workerId}）: ${String(err)}`);
      daemonDb.markWorkerInstruction(next.id, { state: "failed", finishedAt: Date.now() });
      this.host.emit({ type: "worker.instruction_finished", workerId, instructionId: next.id, status: "failed", round: 0 });
      this.host.emitWorkerStatus(workerId);
    } finally {
      this.host.workerStarting.delete(workerId);
    }
  }
}
