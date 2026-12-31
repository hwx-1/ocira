import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { WorkerState } from "@myagent/protocol-sdk";
import { daemonDb, type WorkerRow, type WorkerInstructionRow } from "../../db/sqlite.js";
import { scanLocalAgents } from "../../model-pool/local-agents.js";
import { reviewWorktree, type WorktreeRevision, createWorktree } from "../../sandbox/git-worktree.js";
import { beginAttempt } from "../../system/task-settlement.js";
import { bindTaskWorkspace } from "../../system/task-workspace-lifecycle.js";
import { CLI_IDLE_MS } from "../../workers/cli-runtime.js";
import type { TaskRuntime } from "./task-runtime.js";
import type { TaskHost } from "./task-host.js";

/** cli 运行时：单回合最长等待；超时按失败结算，不自动重试 */
const CLI_TURN_TIMEOUT_MS = 10 * 60_000;

/** PTY task rounds require explicit review of the current output and checkout before completion. */
export class CliTasks {
  constructor(
    private readonly host: Pick<TaskHost,
      | "broadcast" | "workerView" | "workerStarting" | "workerCurrentInstruction" | "cliRuntime"
      | "groupTasks" | "emit" | "emitWorkerStatus"
    >,
    private readonly tasks: Pick<TaskRuntime, "approvals" | "worktrees" | "receipts" | "workers">
  ) {}

  /** 解析外部 agent 命令：显式 command > 已知 agent（本机扫描到的 CLI） */
  private async resolveCliCommand(input: {
    agent?: string;
    command?: string[];
    model?: string;
    effort?: string;
  }): Promise<{ command: string[]; agent: string }> {
    if (input.command && input.command.length > 0) {
      return { command: input.command, agent: input.agent ?? "custom" };
    }
    if (!input.agent) throw new Error("需要指定 agent（claude / codex / gemini / kimi 等）或显式 command");
    const scan = await scanLocalAgents();
    const hit = scan.agents.find((a) => a.installed && a.binPath && (a.kind === input.agent || a.label.includes(input.agent!)));
    if (!hit?.binPath) throw new Error(`本机未安装可用的 ${input.agent} CLI（可改用显式 command）`);
    const args: string[] = [];
    if (input.model) args.push("--model", input.model);
    if (input.effort) args.push("--effort", input.effort);
    return { command: [hit.binPath, ...args], agent: hit.kind };
  }

  /** worker.start：拉起 cli 运行时 worker（默认直连原项目，显式选择 worktree 时隔离执行） */
  async startCliWorker(params: {
    spec: string;
    agent?: string;
    command?: string[];
    model?: string;
    effort?: string;
    projectPath?: string;
    groupId?: string;
    groupThreadId?: string;
    botId?: string;
    runId?: string;
    runTaskId?: string;
    keepOpen?: boolean;
    isolation?: "local" | "worktree";
  }): Promise<{ workerId: string; taskId: string; terminalId: string; agent: string; state: WorkerState }> {
    const spec = params.spec.trim();
    if (!spec) throw new Error("指令不能为空");
    const projectPath = params.projectPath
      ? path.resolve(params.projectPath)
      : params.groupId
        ? (daemonDb.getGroup(params.groupId)?.project_path ?? null)
        : (daemonDb.listProjects()[0]?.path ?? null);
    if (!projectPath || !fs.existsSync(projectPath)) {
      throw new Error("项目目录不存在（请传 projectPath，或先注册项目）");
    }
    const { command, agent } = await this.resolveCliCommand(params);

    const workerId = `worker_${randomUUID().slice(0, 8)}`;
    const taskId = `task_${randomUUID().slice(0, 8)}`;
    const isolation = params.isolation ?? (params.groupId ? daemonDb.getGroup(params.groupId)?.isolation : undefined) ?? "local";
    const worktree = isolation === "worktree" ? createWorktree(projectPath, workerId) : null;
    daemonDb.createWorker({
      id: workerId,
      agentKind: "cli",
      agent,
      botId: params.botId ?? null,
      groupId: params.groupId ?? null,
      projectPath,
      taskId,
      runId: params.runId ?? null,
      runTaskId: params.runTaskId ?? null,
      worktreePath: worktree?.worktreePath ?? null,
      branchName: worktree?.branch ?? null,
      baseRef: worktree?.baseRef ?? null
    });
    daemonDb.createTask({
      id: taskId,
      prompt: spec,
      workspacePath: projectPath,
      isolation,
      worktreePath: worktree?.worktreePath,
      branchName: worktree?.branch,
      baseRef: worktree?.baseRef,
      worktreeState: worktree ? "active" : undefined,
      groupId: params.groupId ?? undefined,
      groupThreadId: params.groupThreadId ?? undefined,
      botId: params.botId ?? undefined,
      workerId,
      execution: { prompt: spec, attachmentIds: [] }
    });
    if (params.keepOpen) daemonDb.setWorkerFlags(workerId, { keepOpen: true });
    if (params.groupId && params.botId) {
      this.host.groupTasks.set(taskId, { groupId: params.groupId, threadId: params.groupThreadId, botId: params.botId });
    }
    bindTaskWorkspace(daemonDb.db, taskId, { worktree: worktree ?? undefined });

    const { instruction } = daemonDb.enqueueWorkerInstruction(workerId, { prompt: spec, source: params.runId ? "run" : "user" });
    daemonDb.markWorkerInstruction(instruction.id, { state: "running", round: 1, startedAt: Date.now() });
    this.host.workerCurrentInstruction.set(workerId, instruction.id);
    beginAttempt(taskId, 1, instruction.id);

    // 首条指令走 argv 槽位（`<cmd> [args] -- "<spec>"`），后续指令才走 bracketed paste 注入
    try {
      this.host.cliRuntime.start({ workerId, cwd: worktree?.worktreePath ?? projectPath, command, spec });
    } catch (err) {
      this.settleCliRound(workerId, instruction.id, 1, "failed", { unverifiable: true, detail: "外部 CLI 启动失败" });
      this.tasks.workers.releaseWorker(workerId, "launch-failed");
      throw err;
    }
    daemonDb.setWorkerTerminal(workerId, `cli:${workerId}`);
    daemonDb.updateTaskStatus(taskId, "running");
    if (worktree) {
      this.host.broadcast({
        type: "worktree.created",
        taskId,
        worktreePath: worktree.worktreePath,
        branch: worktree.branch,
        baseRef: worktree.baseRef
      });
    }
    this.host.broadcast({ type: "task.started", taskId });
    this.host.emit({ type: "worker.created", worker: this.host.workerView(daemonDb.getWorker(workerId)!) });
    this.host.emit({ type: "worker.instruction_started", workerId, instructionId: instruction.id, taskId, round: 1 });
    this.host.emitWorkerStatus(workerId);
    void this.watchCliTurn(workerId, instruction.id, 1);
    return {
      workerId,
      taskId,
      terminalId: `cli:${workerId}`,
      agent,
      state: this.host.workerView(daemonDb.getWorker(workerId)!).state
    };
  }

  /** cli worker 续跑：队列有指令就注入（走审批），队列清空按默认语义释放 */
  async pumpCliWorker(worker: WorkerRow) {
    if (this.host.workerStarting.has(worker.id)) return;
    if (!this.host.cliRuntime.info(worker.id)) return; // 进程已退出：不再注入
    if (this.host.workerCurrentInstruction.has(worker.id)) return; // 仍有回合在跑
    const next = daemonDb.nextQueuedWorkerInstruction(worker.id);
    if (!next) {
      if (worker.keep_open !== 1) this.tasks.workers.releaseWorker(worker.id, "queue-drained");
      else this.host.emitWorkerStatus(worker.id);
      return;
    }
    this.host.workerStarting.add(worker.id);
    try {
      await this.startCliTurn(worker, next);
    } catch (err) {
      console.error(`[WorkerCLI] 注入指令失败（worker ${worker.id}）: ${String(err)}`);
      // 审批后终端也可能退出。已开始的回合必须同时结束任务和指令。
      if (this.host.workerCurrentInstruction.get(worker.id) === next.id) {
        const round = daemonDb.getWorkerInstruction(next.id)?.round ?? 0;
        this.settleCliRound(worker.id, next.id, round, "failed", { unverifiable: true, detail: "外部 CLI 未确认收到指令" });
        return;
      }
      daemonDb.markWorkerInstruction(next.id, { state: "failed", finishedAt: Date.now() });
      this.host.emit({ type: "worker.instruction_finished", workerId: worker.id, instructionId: next.id, status: "failed", round: 0 });
      this.host.emitWorkerStatus(worker.id);
    } finally {
      this.host.workerStarting.delete(worker.id);
    }
  }

  /** 注入一条指令（bracketed paste）：先过审批（terminal.input，by-risk 下一律询问） */
  private async startCliTurn(worker: WorkerRow, instruction: WorkerInstructionRow) {
    const task = worker.task_id ? daemonDb.getTask(worker.task_id) : undefined;
    if (!task) throw new Error(`worker ${worker.id} 没有关联的执行记录`);
    const decision = await this.tasks.approvals.requestApproval({
      taskId: task.id,
      actionType: "terminal.input",
      riskLevel: "high",
      summary: `向 ${worker.agent ?? "外部 agent"} 的终端注入指令（worker ${worker.id}）`,
      payload: { command: instruction.prompt.slice(0, 500) }
    });
    if (daemonDb.getWorkerInstruction(instruction.id)?.state !== "queued") return;
    if (!decision.approved) {
      daemonDb.markWorkerInstruction(instruction.id, { state: "cancelled", finishedAt: Date.now() });
      this.host.emit({ type: "worker.instruction_finished", workerId: worker.id, instructionId: instruction.id, status: "cancelled", round: 0 });
      this.host.emitWorkerStatus(worker.id);
      return;
    }
    const latest = daemonDb.getWorker(worker.id);
    if (!latest || latest.paused || latest.released_at || latest.task_id !== task.id ||
        daemonDb.getWorkerInstruction(instruction.id)?.state !== "queued") return;
    const round = task.round + 1;
    daemonDb.db.transaction(() => {
      daemonDb.db.prepare("UPDATE tasks SET round = ?, status = 'running', updated_at = ? WHERE id = ?")
        .run(round, Date.now(), task.id);
      daemonDb.markWorkerInstruction(instruction.id, { state: "running", round, startedAt: Date.now() });
      beginAttempt(task.id, round, instruction.id);
    })();
    this.host.workerCurrentInstruction.set(worker.id, instruction.id);
    this.host.broadcast({ type: "task.started", taskId: task.id });
    this.host.emit({ type: "worker.instruction_started", workerId: worker.id, instructionId: instruction.id, taskId: task.id, round });
    if (!this.host.cliRuntime.paste(worker.id, instruction.prompt)) {
      throw new Error("cli 终端已退出，无法注入指令");
    }
    this.host.emitWorkerStatus(worker.id);
    void this.watchCliTurn(worker.id, instruction.id, round);
  }

  /** Silence is not completion. A manual decision binds one live instruction and one reviewed Git tree. */
  async watchCliTurn(workerId: string, instructionId: number, round: number, deadline = Date.now() + CLI_TURN_TIMEOUT_MS) {
    const current = () => {
      const worker = daemonDb.getWorker(workerId);
      const instruction = daemonDb.getWorkerInstruction(instructionId);
      if (!worker?.task_id || worker.released_at || instruction?.state !== "running" ||
          instruction.worker_id !== workerId || instruction.round !== round ||
          this.host.workerCurrentInstruction.get(workerId) !== instructionId) return;
      const task = daemonDb.getTask(worker.task_id);
      return task?.status === "running" && task.round === round && task.workerId === workerId ? task : undefined;
    };
    const fail = (detail: string) => this.settleCliRound(workerId, instructionId, round, "failed", { unverifiable: true, detail });
    const outcome = await this.host.cliRuntime.waitForIdle(workerId, CLI_IDLE_MS, Math.max(0, deadline - Date.now()));
    const task = current();
    if (!task) return;
    const session = this.host.cliRuntime.info(workerId);
    if (outcome === "exit" || !session) return fail("外部 CLI 已退出，无法确认本轮结果，草稿已保留");
    if (outcome === "timed_out" || Date.now() >= deadline) return fail("回合超时未确认完成，草稿已保留");
    const bytes = session.outputBytes;
    const lastOutputAt = session.lastOutputAt;
    const approvalId = `cli_${randomUUID()}`;
    let reviewed: WorktreeRevision | undefined;
    if (task.isolation === "worktree") {
      try {
        reviewed = reviewWorktree(this.tasks.worktrees.worktreeInfoOf(task));
      } catch {
        return fail("无法核对外部 CLI 的工作树，请检查任务分支");
      }
    }
    const changed = () => this.host.cliRuntime.info(workerId) !== session ||
      bytes !== session.outputBytes || lastOutputAt !== session.lastOutputAt;
    const resume = () => this.watchCliTurn(workerId, instructionId, round, deadline);
    const confirm = async () => {
      const stop = this.host.cliRuntime.onActivity(workerId, deadline, reason => {
        this.tasks.approvals.invalidateApproval(approvalId, reason);
      });
      try {
        const answer = await this.tasks.approvals.requestApproval({
          approvalId, taskId: task.id, actionType: "terminal.complete", riskLevel: "high",
          summary: reviewed
            ? `外部 CLI 暂无输出，完成情况未知。请核对第 ${round} 轮终端、改动和检查结果。确认后将提交到任务分支 ${reviewed.branch}（文件树 ${reviewed.tree.slice(0, 12)}） 并继续下游任务，拒绝则保留草稿。`
            : `外部 CLI 暂无输出，完成情况未知。请核对第 ${round} 轮终端、本地项目改动和检查结果。确认后将结束本轮并继续下游任务，拒绝则保留当前状态。`,
          payload: reviewed ? { workerId, instructionId, round, ...reviewed } : { workerId, instructionId, round }
        });
        if (!current()) return;
        if (Date.now() >= deadline) return fail("回合超时未确认完成，草稿已保留");
        if (changed()) return resume();
        if (!answer.approved) return fail("未确认外部 CLI 已完成，草稿已保留");
        this.settleCliRound(workerId, instructionId, round, "completed", { reviewed });
      } finally {
        stop();
      }
    };
    void confirm().catch((err) => {
      console.error("[WorkerCLI] 无法确认执行结果", err);
      if (current()) fail("外部 CLI 的验收未完成，草稿已保留");
    });
  }

  /** CLI 回合结算同样先完成工作树操作，再发布最终状态。 */
  settleCliRound(
    workerId: string, instructionId: number, round: number,
    status: "completed" | "failed" | "cancelled",
    opts: { unverifiable?: boolean; detail?: string; reviewed?: WorktreeRevision } = {}
  ) {
    const worker = daemonDb.getWorker(workerId);
    const task = worker?.task_id ? daemonDb.getTask(worker.task_id) : undefined;
    const instruction = daemonDb.getWorkerInstruction(instructionId);
    if (!worker || !task || worker.released_at || task.workerId !== worker.id || task.round !== round ||
        instruction?.state !== "running" || instruction.worker_id !== worker.id || instruction.round !== round ||
        this.host.workerCurrentInstruction.get(workerId) !== instructionId) return;
    const receipt = this.tasks.receipts.recordOutcome(task, {
      status, instructionId, commit: true, reviewed: opts.reviewed, unverifiable: opts.unverifiable,
      error: status === "failed" ? opts.detail : undefined
    });
    if (receipt?.status === "completed" && !receipt.unverifiable) void this.tasks.workers.continueWorkerInstructions(workerId);
  }

  /** 打断 cli 回合：发中断键 + 拒绝该任务挂起审批 + 作废当前指令（已覆盖的保持 overridden） */
  abortCliTurn(worker: WorkerRow): boolean {
    const interrupted = this.host.cliRuntime.interrupt(worker.id);
    if (worker.task_id) this.tasks.approvals.invalidateTask(worker.task_id, "worker-interrupt");
    const currentId = this.host.workerCurrentInstruction.get(worker.id);
    if (currentId !== undefined) {
      const instruction = daemonDb.getWorkerInstruction(currentId);
      if (instruction?.state === "running") {
        this.settleCliRound(worker.id, currentId, instruction.round ?? 0, "cancelled");
      } else if (instruction?.state === "overridden" && worker.task_id) {
        // The replacement may still be rejected at its own input prompt. Close the old turn now.
        const task = daemonDb.getTask(worker.task_id);
        if (task) this.tasks.receipts.recordOutcome(task, { status: "cancelled", instructionId: currentId });
      } else {
        this.host.workerCurrentInstruction.delete(worker.id);
      }
    }
    return interrupted;
  }
}
