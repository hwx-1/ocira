import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { WorkerState } from "@myagent/protocol-sdk";
import { daemonDb, type WorkerRow, type WorkerInstructionRow } from "../../db/sqlite.js";
import { scanLocalAgents } from "../../model-pool/local-agents.js";
import { reviewWorktree, type WorktreeRevision, createWorktree } from "../../sandbox/git-worktree.js";
import { beginAttempt } from "../../system/task-settlement.js";
import { bindTaskWorkspace } from "../../system/task-workspace-lifecycle.js";
import { cliProtocol, type CliResult } from "../../workers/cli-result.js";
import { CLI_IDLE_MS, type CliSessionInfo } from "../../workers/cli-runtime.js";
import type { TaskRuntime } from "./task-runtime.js";
import type { TaskHost } from "./task-host.js";

// A polling window is not a deadline on the agent or on human review.
const OBSERVATION_MS = 60_000;

/** Interactive PTYs require explicit review. One-shot agents may supply
 * their native final event, bound to the same child process and revision. */
export class CliTasks {
  // Only an explicitly one-shot CLI can start a fresh process for an approved
  // follow-up. Interactive command lines are never replayed on exit.
  private readonly oneShots = new Map<string, { taskId: string; cwd: string; command: string[] }>();

  release(workerId: string) {
    this.oneShots.delete(workerId);
    this.host.cliRuntime.stop(workerId);
  }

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

    const cwd = worktree?.worktreePath ?? projectPath;
    let session: CliSessionInfo;
    try {
      session = this.host.cliRuntime.start({ workerId, cwd, command, spec, dispatch: { round: 1, instructionId: instruction.id } });
      if (cliProtocol(command)) this.oneShots.set(workerId, { taskId, cwd, command: [...command] });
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
    void this.watchCliTurn(workerId, instruction.id, 1, session);
    return {
      workerId,
      taskId,
      terminalId: `cli:${workerId}`,
      agent,
      state: this.host.workerView(daemonDb.getWorker(workerId)!).state
    };
  }

  /** 每个后续指令独立审批。只有当前轮已结算或尚未派发的指令被取消后才继续。 */
  async pumpCliWorker(worker: WorkerRow) {
    if (this.host.workerStarting.has(worker.id)) return;
    if (this.host.workerCurrentInstruction.has(worker.id)) return; // 仍有回合在跑
    const available = this.host.cliRuntime.info(worker.id) || this.oneShots.has(worker.id);
    const next = daemonDb.nextQueuedWorkerInstruction(worker.id);
    if (!next) {
      if (!available || worker.keep_open !== 1) this.tasks.workers.releaseWorker(worker.id, "queue-drained");
      else this.host.emitWorkerStatus(worker.id);
      return;
    }
    if (!available) {
      // The former TUI has no way to receive more input. Preserve the prompts
      // as unexecuted instructions and let the client redispatch them.
      let pending: WorkerInstructionRow | undefined;
      while ((pending = daemonDb.nextQueuedWorkerInstruction(worker.id))) {
        daemonDb.markWorkerInstruction(pending.id, { state: "failed", finishedAt: Date.now() });
        this.host.emit({ type: "worker.instruction_finished", workerId: worker.id, instructionId: pending.id, status: "failed", round: 0 });
      }
      this.tasks.workers.releaseWorker(worker.id, "terminal-exited");
      return;
    }
    this.host.workerStarting.add(worker.id);
    try {
      // An override may have cancelled the previous round just before its
      // one-shot process drains its pipes. Do not overlap processes or input.
      if (this.oneShots.has(worker.id) && this.host.cliRuntime.info(worker.id)) {
        if (await this.host.cliRuntime.waitForIdle(worker.id, Infinity, OBSERVATION_MS) !== "exit") {
          throw new Error("上一轮 CLI 仍在运行，未派发新指令");
        }
        if (daemonDb.getWorkerInstruction(next.id)?.state !== "queued") return;
      }
      await this.startCliTurn(worker, next);
    } catch (err) {
      console.error(`[WorkerCLI] 注入指令失败（worker ${worker.id}）: ${String(err)}`);
      // 审批后终端也可能退出。已开始的回合必须同时结束任务和指令。
      if (this.host.workerCurrentInstruction.get(worker.id) === next.id) {
        const round = daemonDb.getWorkerInstruction(next.id)?.round ?? 0;
        this.settleCliRound(worker.id, next.id, round, "failed", { unverifiable: true, detail: "外部 CLI 未确认收到指令" });
        return;
      }
      if (daemonDb.getWorkerInstruction(next.id)?.state !== "queued") return;
      daemonDb.markWorkerInstruction(next.id, { state: "failed", finishedAt: Date.now() });
      this.host.emit({ type: "worker.instruction_finished", workerId: worker.id, instructionId: next.id, status: "failed", round: 0 });
      this.host.emitWorkerStatus(worker.id);
    } finally {
      this.host.workerStarting.delete(worker.id);
      // A denied or replaced *queued* prompt is never sent. It must not
      // strand the next instruction or inherit its approval.
      const state = daemonDb.getWorkerInstruction(next.id)?.state;
      if (state === "cancelled" || state === "overridden") {
        void this.tasks.workers.continueWorkerInstructions(worker.id);
      }
    }
  }

  /** 按协议启动一个新进程或向存活的交互终端发送指令。 */
  private async startCliTurn(worker: WorkerRow, instruction: WorkerInstructionRow) {
    const task = worker.task_id ? daemonDb.getTask(worker.task_id) : undefined;
    if (!task) throw new Error(`worker ${worker.id} 没有关联的执行记录`);
    const launch = this.oneShots.get(worker.id);
    const decision = await this.tasks.approvals.requestApproval({
      taskId: task.id,
      actionType: "terminal.input",
      riskLevel: "high",
      summary: launch ? "用同一外部 CLI 在原工作目录启动新进程，执行下一条指令" : `向 ${worker.agent ?? "外部 agent"} 的终端注入指令（worker ${worker.id}）`,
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
    if (launch && (this.oneShots.get(worker.id) !== launch || launch.taskId !== task.id ||
        launch.cwd !== (task.worktreePath ?? task.workspacePath) || this.host.cliRuntime.info(worker.id))) {
      throw new Error("外部 CLI 执行环境已变化，未启动新进程");
    }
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
    const session = launch ? this.host.cliRuntime.start({
      workerId: worker.id, cwd: launch.cwd, command: launch.command, spec: instruction.prompt,
      dispatch: { round, instructionId: instruction.id }
    }) : this.host.cliRuntime.info(worker.id);
    if (!launch && !this.host.cliRuntime.paste(worker.id, instruction.prompt)) {
      throw new Error("cli 终端已退出，无法注入指令");
    }
    this.host.emitWorkerStatus(worker.id);
    void this.watchCliTurn(worker.id, instruction.id, round, session);
  }

  async watchCliTurn(workerId: string, instructionId: number, round: number,
    initial = this.host.cliRuntime.info(workerId)) {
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
    // Hold the actual session object. The runtime removes it from the active
    // map on exit, but the exit code and final event belong to this attempt.
    const session = initial;
    const machine = session && cliProtocol(session.command);
    if (machine && (session?.dispatch?.round !== round || session.dispatch.instructionId !== instructionId)) {
      return fail("外部 CLI 进程与当前指令不匹配，草稿已保留");
    }
    // Non-interactive processes own an exit code, not an idle prompt.
    const idle = machine ? Number.POSITIVE_INFINITY : CLI_IDLE_MS;
    while (session && !session.exited && current()) {
      const cursor = session.outputBytes;
      const outcome = await this.host.cliRuntime.waitForIdle(workerId, idle, OBSERVATION_MS);
      if (!current()) return;
      if (outcome === "exit" || session.exited) break;
      if (!machine && outcome === "idle") break;
      if (this.host.cliRuntime.info(workerId) !== session) return fail("外部 CLI 会话已替换，未确认本轮结果");
      if (machine || session.outputBytes !== cursor) continue;
      return fail("外部 CLI 状态不可用，草稿已保留");
    }
    const task = current();
    if (!task) return;
    const live = this.host.cliRuntime.info(workerId);
    if (!session || (session.exited ? live || session.exitCode !== 0 || session.exitSignal : live !== session)) {
      return fail("外部 CLI 未正常结束或会话已变化，未确认本轮结果，草稿已保留");
    }
    const exited = session.exited;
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
    if (exited && machine && session.result?.protocol === machine) {
      this.settleCliRound(workerId, instructionId, round, "completed", { result: session.result, checkedRevision: reviewed });
      return;
    }
    const changed = () => this.host.cliRuntime.info(workerId) !== (exited ? null : session) ||
      exited !== session.exited || bytes !== session.outputBytes || lastOutputAt !== session.lastOutputAt;
    const resume = () => this.watchCliTurn(workerId, instructionId, round, session);
    const confirm = async () => {
      const state = exited ? "外部 CLI 正常退出，缺少可核实的完成回执。" : "外部 CLI 暂无输出，完成情况未知。";
      const stop = exited ? undefined : this.host.cliRuntime.onActivity(workerId, reason => {
        this.tasks.approvals.invalidateApproval(approvalId, reason);
      });
      try {
        const answer = await this.tasks.approvals.requestApproval({
          approvalId, taskId: task.id, actionType: "terminal.complete", riskLevel: "high",
          summary: reviewed
            ? `${state}请核对第 ${round} 轮终端、改动和检查结果。确认后将提交到任务分支 ${reviewed.branch}（文件树 ${reviewed.tree.slice(0, 12)}） 并继续下游任务，拒绝则保留草稿。`
            : `${state}请核对第 ${round} 轮终端、本地项目改动和检查结果。确认后将结束本轮并继续下游任务，拒绝则保留当前状态。`,
          payload: reviewed ? { workerId, instructionId, round, ...reviewed } : { workerId, instructionId, round }
        });
        if (!current()) return;
        if (changed()) return resume();
        if (!answer.approved) return fail("未确认外部 CLI 已完成，草稿已保留");
        this.settleCliRound(workerId, instructionId, round, "completed", { reviewed, localReview: task.isolation === "local" });
      } finally {
        stop?.();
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
    opts: { unverifiable?: boolean; detail?: string; reviewed?: WorktreeRevision; localReview?: boolean;
      result?: CliResult; checkedRevision?: WorktreeRevision } = {}
  ) {
    const worker = daemonDb.getWorker(workerId);
    const task = worker?.task_id ? daemonDb.getTask(worker.task_id) : undefined;
    const instruction = daemonDb.getWorkerInstruction(instructionId);
    if (!worker || !task || worker.released_at || task.workerId !== worker.id || task.round !== round ||
        instruction?.state !== "running" || instruction.worker_id !== worker.id || instruction.round !== round ||
        this.host.workerCurrentInstruction.get(workerId) !== instructionId) return;
    const receipt = this.tasks.receipts.recordOutcome(task, {
      status, instructionId, commit: true, reviewed: opts.reviewed, unverifiable: opts.unverifiable,
      localReview: opts.localReview, checkedRevision: opts.checkedRevision,
      cliResult: opts.result && { ...opts.result, instructionId, round },
      ...(opts.result && { transcript: { content: opts.result.text, publish: true } }),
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
