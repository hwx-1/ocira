import {
  TaskModelChoiceSchema, type WorkerAuditEntry, type WorkerInfo, type WorkerInstruction, type WorkerReadResult,
  type WorkerState, type WorkerTranscriptItem, type WorkerWaitResult
} from "@myagent/protocol-sdk";
import { daemonDb, type TaskRow, type WorkerAuditRow, type WorkerInstructionRow, type WorkerRow } from "../../db/sqlite.js";
import { TERMINAL_PROFILE_CHANGED } from "../tasks/approval-manager.js";
import type { DaemonRuntime } from "../runtime/daemon-runtime.js";
import type { RpcRoutes } from "./context.js";

/** 会引起 worker 状态变化的任务事件（其余过程流不触发状态广播，避免刷屏） */
const WORKER_STATUS_EVENTS = new Set([
  "task.queued",
  "task.started",
  "task.finished",
  "task.follow_up",
  "approval.required",
  "approval.resolved"
]);

/** worker.wait 等待者：按等待目标（回合结束 / worker 退出）分别唤醒 */
interface WorkerWaiter {
  kind: "turn_complete" | "exit";
  resolve: (outcome: "turn_complete" | "exit") => void;
  timer: NodeJS.Timeout;
}

export class WorkerRpc {
  constructor(private readonly services: Pick<DaemonRuntime, "events" | "instructions" | "mailbox" | "tasks" | "terminal">) {}

  /** worker 当前执行中的指令 id（回合结算时据此落指令状态并投递 worker_done） */
  workerCurrentInstruction = new Map<string, number>();
  /** worker 起轮互斥标记：避免并发 instruct / continue 重复起轮 */
  workerStarting = new Set<string>();
  /** worker.wait 等待者（按 worker + 等待目标分组） */
  private workerWaiters = new Map<string, Set<WorkerWaiter>>();

  requireWorker(workerId: string): WorkerRow {
    const worker = workerId ? daemonDb.getWorker(workerId) : undefined;
    if (!worker) throw new Error(`worker 不存在: ${workerId}`);
    return worker;
  }

  /** worker 状态事实来源：任务状态 + 挂起审批 + 队列暂停标记（不单独存状态，避免漂移） */
  private workerStateOf(row: WorkerRow, task: TaskRow | undefined): WorkerState {
    if (row.released_at) return "released";
    if (!task) return "idle";
    if (task.status === "running" || task.status === "queued") {
      const pending = this.services.tasks.approvals.hasPending(task.id);
      return pending ? "awaiting_approval" : task.status;
    }
    // 队列被暂停（interrupt / stop 之后）：排队指令保留，等待 instruct / override 恢复
    if (row.paused === 1) return "interrupted";
    return task.status;
  }

  workerView(row: WorkerRow): WorkerInfo {
    const task = row.task_id ? daemonDb.getTask(row.task_id) : undefined;
    return {
      id: row.id,
      agentKind: row.agent_kind === "cli" ? "cli" : "builtin",
      agent: row.agent,
      botId: row.bot_id,
      groupId: row.group_id,
      ...(task?.groupThreadId && { groupThreadId: task.groupThreadId }),
      projectPath: row.project_path,
      taskId: row.task_id,
      runId: row.run_id,
      runTaskId: row.run_task_id,
      worktreePath: row.worktree_path,
      branchName: row.branch_name,
      baseRef: row.base_ref,
      state: this.workerStateOf(row, task),
      round: task?.round ?? 0,
      keepOpen: row.keep_open === 1,
      paused: row.paused === 1,
      queuedInstructions: daemonDb.countQueuedWorkerInstructions(row.id),
      currentInstructionId: this.workerCurrentInstruction.get(row.id) ?? null,
      terminalId: row.terminal_id,
      releasedAt: row.released_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  instructionView(row: WorkerInstructionRow): WorkerInstruction {
    return {
      id: row.id,
      workerId: row.worker_id,
      prompt: row.prompt,
      source: row.source === "coordinator" || row.source === "run" ? row.source : "user",
      state: row.state as WorkerInstruction["state"],
      requestId: row.request_id,
      round: row.round,
      createdAt: row.created_at,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      overriddenBy: row.overridden_by,
      overriddenAt: row.overridden_at
    };
  }

  private auditView(row: WorkerAuditRow): WorkerAuditEntry {
    return {
      id: row.id,
      workerId: row.worker_id,
      action: row.action as WorkerAuditEntry["action"],
      actor: row.actor,
      originalInstructionId: row.original_instruction_id,
      originalPrompt: row.original_prompt,
      newPrompt: row.new_prompt,
      reason: row.reason,
      createdAt: row.created_at
    };
  }

  emitWorkerStatus(workerId: string) {
    const row = daemonDb.getWorker(workerId);
    if (!row) return;
    const view = this.workerView(row);
    this.services.events.emit({ type: "worker.status", workerId, state: view.state, taskId: view.taskId, round: view.round });
  }

  /** 任务关键事件 → worker 状态广播（过程流不触发，避免刷屏） */
  relayWorkerEvent(taskId: string, event: Record<string, unknown>) {
    if (!WORKER_STATUS_EVENTS.has(String(event.type ?? ""))) return;
    const task = daemonDb.getTask(taskId);
    if (!task?.workerId) return;
    this.emitWorkerStatus(task.workerId);
  }

  /** worker.read：转录级读取（游标 = task_events 全局 seq），不依赖屏幕 */
  private readWorkerTranscript(worker: WorkerRow, cursor: number, limit: number): WorkerReadResult {
    const rows = worker.task_id ? daemonDb.getTaskEvents({ taskId: worker.task_id, sinceSeq: cursor, limit }) : [];
    const items: WorkerTranscriptItem[] = [];
    for (const row of rows) {
      const text = this.transcriptText(row.event);
      if (!text) continue;
      items.push({
        cursor: row.seq,
        taskId: row.taskId,
        type: String(row.event.type ?? ""),
        text,
        createdAt: row.createdAt
      });
    }
    const latestCursor = daemonDb.getMaxTaskEventSeq();
    const nextCursor = rows.length > 0 ? rows[rows.length - 1].seq : cursor;
    const limited = rows.length >= limit;
    return {
      workerId: worker.id,
      source: "transcript",
      items,
      oldestCursor: items.length > 0 ? items[0].cursor : cursor,
      nextCursor,
      latestCursor,
      truncated: limited,
      limited
    };
  }

  /** 任务事件 → 可读转录文本（无文本的过程事件返回空串，读取时过滤） */
  private transcriptText(event: Record<string, unknown>): string {
    switch (String(event.type ?? "")) {
      case "dag.plan_created": {
        const goal = (event.plan as { goalSummary?: string } | undefined)?.goalSummary;
        return goal ? `计划：${goal}` : "已生成执行计划";
      }
      case "dag.node_update": {
        const status = String(event.status ?? "");
        const title = typeof event.title === "string" && event.title ? event.title : String(event.nodeId ?? "");
        const chunk = typeof event.outputChunk === "string" ? event.outputChunk : "";
        return `[${status}] ${title}${chunk ? `\n${chunk}` : ""}`;
      }
      case "pty.stdout":
        return String(event.chunk ?? "");
      case "job.started":
        return `$ ${String(event.command ?? "")}`;
      case "job.finished":
        return `后台命令 ${String(event.jobId ?? "")} ${String(event.status ?? "")}`;
      case "approval.required":
        return `待审批：${String(event.summary ?? "")}`;
      case "approval.resolved":
        if (event.resolvedBy === TERMINAL_PROFILE_CHANGED) return "终端权限已变化，旧命令未执行";
        return `审批${event.approved ? "已允许" : "已拒绝"}`;
      case "task.model_selected":
        return `模型：${String(event.modelName ?? "")}`;
      case "task.follow_up":
        return `第 ${Number(event.round ?? 1)} 轮指令：${String(event.prompt ?? "")}`;
      case "task.started":
        return "回合开始";
      case "task.finished":
        return `回合结束：${String(event.status ?? "")}`;
      case "worktree.created":
        return `工作树已创建：${String(event.branch ?? "")}`;
      case "worktree.committed":
        return `工作树已提交（${Number(event.changedFiles ?? 0)} 个文件）\n${String(event.diffStat ?? "")}`;
      case "task.vision_analyzed":
        return String(event.summary ?? "");
      default:
        return "";
    }
  }

  waitForWorker(workerId: string, kind: "turn_complete" | "exit", timeoutMs: number): Promise<"turn_complete" | "exit" | "timed_out"> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.workerWaiters.get(workerId)?.delete(entry);
        resolve("timed_out");
      }, timeoutMs);
      const entry: WorkerWaiter = {
        kind,
        timer,
        resolve: (outcome) => {
          clearTimeout(timer);
          resolve(outcome);
        }
      };
      const set = this.workerWaiters.get(workerId) ?? new Set<WorkerWaiter>();
      set.add(entry);
      this.workerWaiters.set(workerId, set);
    });
  }

  resolveWorkerWaiters(workerId: string, outcome: "turn_complete" | "exit") {
    const set = this.workerWaiters.get(workerId);
    if (!set) return;
    for (const entry of [...set]) {
      if (entry.kind !== outcome) continue;
      set.delete(entry);
      entry.resolve(outcome);
    }
    if (set.size === 0) this.workerWaiters.delete(workerId);
  }

  readonly routes: RpcRoutes = {
    "worker.list": ({ params, reply }) => {
      const workers = daemonDb
        .listWorkers({
          groupId: params.groupId ? String(params.groupId) : undefined,
          includeReleased: params.includeReleased === true,
          limit: Number(params.limit || 200)
        })
        .map((row) => this.workerView(row));
      reply(workers);
    },
    "worker.show": ({ params, reply }) => {
      const worker = this.requireWorker(String(params.workerId || ""));
      const limit = Number(params.limit || 100);
      reply({
        worker: this.workerView(worker),
        instructions: daemonDb.listWorkerInstructions(worker.id, limit).map((r) => this.instructionView(r)),
        audit: daemonDb.listWorkerAudit(worker.id, limit).map((r) => this.auditView(r)),
        mailbox: daemonDb.listMailboxMessages({ workerId: worker.id, limit }).map((r) => this.services.mailbox.mailboxView(r))
      });
    },
    "worker.read": ({ params, reply }) => {
      const worker = this.requireWorker(String(params.workerId || ""));
      if (params.source === "screen") {
        const screen = this.services.terminal.cliRuntime.screen(worker.id, Number(params.maxLines || 200));
        if (screen === null) {
          throw new Error("该 worker 没有可用的屏幕帧（仅 cli 运行时提供；内置运行时请用转录读取）");
        }
        const bytes = this.services.terminal.cliRuntime.info(worker.id)?.outputBytes ?? 0;
        const screenResult: WorkerReadResult = {
          workerId: worker.id,
          source: "screen",
          items: [],
          screen,
          oldestCursor: 0,
          nextCursor: bytes,
          latestCursor: bytes,
          truncated: false,
          limited: false
        };
        reply(screenResult);
        return;
      }
      const result = this.readWorkerTranscript(worker, Number(params.cursor || 0), Math.max(1, Math.min(500, Number(params.limit || 200))));
      reply(result);
    },
    "worker.wait": async ({ params, reply }) => {
      const worker = this.requireWorker(String(params.workerId || ""));
      const timeoutMs = Math.max(1000, Math.min(55_000, Number(params.timeoutMs ?? 30_000)));
      let outcome: WorkerWaitResult["outcome"];
      if (params.for === "tui-idle") {
        // 仅显式请求 tui-idle 时返回静默状态。
        const idleMs = Math.max(200, Number(params.idleMs ?? 1500));
        const waited = await this.services.terminal.cliRuntime.waitForIdle(worker.id, idleMs, timeoutMs);
        outcome = waited === "idle" ? "tui_idle" : waited === "exit" ? "exit" : "timed_out";
      } else {
        const kind: "turn_complete" | "exit" = params.for === "exit" ? "exit" : "turn_complete";
        const view = this.workerView(worker);
        const busy = view.state === "running" || view.state === "queued" || view.state === "awaiting_approval";
        if (kind === "exit" && worker.released_at) outcome = "exit";
        else if (kind === "turn_complete" && !busy) outcome = "turn_complete";
        else outcome = await this.waitForWorker(worker.id, kind, timeoutMs);
      }
      const latest = this.workerView(daemonDb.getWorker(worker.id)!);
      const result: WorkerWaitResult = { workerId: worker.id, outcome, state: latest.state, round: latest.round };
      reply(result);
    },
    "worker.instruct": async ({ params, clientOwner, reply }) => {
      const workerId = String(params.workerId || "");
      const result = await this.services.instructions.instructWorker(workerId, {
        desktopOwner: clientOwner(),
        prompt: String(params.prompt || ""),
        source: params.source === "coordinator" || params.source === "run" ? params.source : "user",
        requestId: params.requestId ? String(params.requestId) : null,
        expertId: params.expertId ? String(params.expertId) : undefined,
        attachmentIds: Array.isArray(params.attachmentIds) ? params.attachmentIds.map(String) : [],
        modelChoice: params.modelChoice !== undefined ? TaskModelChoiceSchema.parse(params.modelChoice) : undefined,
        actor: params.actor ? String(params.actor) : "user"
      });
      reply({ workerId, instruction: result.instruction, position: result.position, duplicated: result.duplicated });
    },
    "worker.override": async ({ params, clientOwner, reply }) => {
      const result = await this.services.instructions.overrideWorker(String(params.workerId || ""), {
        desktopOwner: clientOwner(),
        prompt: String(params.prompt || ""),
        reason: params.reason ? String(params.reason) : undefined,
        actor: params.actor ? String(params.actor) : "user",
        requestId: params.requestId ? String(params.requestId) : null
      });
      reply(result);
    },
    "worker.interrupt": ({ params, reply }) => {
      const worker = this.requireWorker(String(params.workerId || ""));
      daemonDb.setWorkerFlags(worker.id, { paused: true });
      daemonDb.appendWorkerAudit({
        workerId: worker.id,
        action: "interrupt",
        actor: params.actor ? String(params.actor) : "user",
        reason: params.reason ? String(params.reason) : null
      });
      const interrupted = this.services.tasks.workers.abortWorkerTurn(worker);
      this.emitWorkerStatus(worker.id);
      reply({ workerId: worker.id, interrupted, paused: true });
    },
    "worker.stop": ({ params, reply }) => {
      const result = this.services.tasks.workers.stopWorker(String(params.workerId || ""), {
        reason: params.reason ? String(params.reason) : undefined,
        actor: params.actor ? String(params.actor) : "user"
      });
      reply(result);
    },
    "worker.abandon": ({ params, reply }) => {
      const worker = this.requireWorker(String(params.workerId || ""));
      const cancelled = daemonDb.cancelQueuedWorkerInstructions(worker.id);
      daemonDb.appendWorkerAudit({
        workerId: worker.id,
        action: "abandon",
        actor: params.actor ? String(params.actor) : "user",
        reason: params.reason ? String(params.reason) : null
      });
      const interrupted = this.services.tasks.workers.abortWorkerTurn(worker);
      if (worker.agent_kind === "cli") this.services.terminal.cliRuntime.stop(worker.id);
      this.services.tasks.workers.releaseWorker(worker.id, params.reason ? String(params.reason) : "abandon");
      reply({ workerId: worker.id, abandoned: true, cancelledInstructions: cancelled, interrupted });
    },
    "worker.release": ({ params, reply }) => {
      const worker = this.requireWorker(String(params.workerId || ""));
      if (worker.task_id && this.services.tasks.state.isActive(worker.task_id)) {
        throw new Error("worker 仍在执行回合，请先 stop / interrupt 再释放");
      }
      if (worker.agent_kind === "cli" && this.workerCurrentInstruction.has(worker.id)) {
        throw new Error("worker 仍在执行回合，请先 stop / interrupt 再释放");
      }
      const cancelled = daemonDb.cancelQueuedWorkerInstructions(worker.id);
      daemonDb.appendWorkerAudit({
        workerId: worker.id,
        action: "release",
        actor: params.actor ? String(params.actor) : "user",
        reason: params.reason ? String(params.reason) : null
      });
      if (worker.agent_kind === "cli") this.services.terminal.cliRuntime.stop(worker.id);
      this.services.tasks.workers.releaseWorker(worker.id, params.reason ? String(params.reason) : "release");
      reply({ workerId: worker.id, released: true, cancelledInstructions: cancelled });
    },
    "worker.keepOpen": ({ params, reply }) => {
      const worker = this.requireWorker(String(params.workerId || ""));
      const keepOpen = params.keepOpen !== false;
      daemonDb.setWorkerFlags(worker.id, { keepOpen });
      daemonDb.appendWorkerAudit({
        workerId: worker.id,
        action: "keep_open",
        actor: params.actor ? String(params.actor) : "user",
        newPrompt: keepOpen ? "on" : "off"
      });
      this.emitWorkerStatus(worker.id);
      // 关掉 keepOpen 且队列已空、当前无回合：按默认语义自动释放
      if (!keepOpen) void this.services.tasks.workers.continueWorkerInstructions(worker.id);
      reply({ workerId: worker.id, keepOpen });
    },
    "worker.audit": ({ params, reply }) => {
      const worker = this.requireWorker(String(params.workerId || ""));
      reply(daemonDb.listWorkerAudit(worker.id, Number(params.limit || 100)).map((r) => this.auditView(r)));
    },
    "worker.start": async ({ params, reply }) => {
      if (params.runTaskId && daemonDb.getRunTask(String(params.runTaskId))?.contract_json) {
        throw new Error("候选任务只能通过 Run 调度");
      }
      const started = await this.services.tasks.cli.startCliWorker({
        spec: String(params.spec || ""),
        agent: params.agent ? String(params.agent) : undefined,
        command: Array.isArray(params.command) ? params.command.map(String) : undefined,
        model: params.model ? String(params.model) : undefined,
        effort: params.effort ? String(params.effort) : undefined,
        projectPath: params.projectPath ? String(params.projectPath) : undefined,
        groupId: params.groupId ? String(params.groupId) : undefined,
        botId: params.botId ? String(params.botId) : undefined,
        runId: params.runId ? String(params.runId) : undefined,
        runTaskId: params.runTaskId ? String(params.runTaskId) : undefined,
        keepOpen: params.keepOpen === true
      });
      reply(started);
    }
  };
}
