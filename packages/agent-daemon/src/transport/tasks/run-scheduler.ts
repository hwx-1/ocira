import { candidatePrompt, createRunContract, readContract, runEvidence } from "../../system/run-candidates.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { RunDetail, RunInfo, RunTaskInfo } from "@myagent/protocol-sdk";
import { daemonDb, type RunRow, type RunTaskRow, type WorkerRow } from "../../db/sqlite.js";
import { expertRegistry, rankExperts, hasCapability } from "../../experts/loader.js";
import type { TaskModelSelection } from "../../orchestrator/dag-engine.js";
import { parseRunDeps, runDependencyDecision, runHandoff } from "../../orchestrator/run-dependencies.js";
import { persistRunOutcome } from "../../system/task-outcomes.js";
import { engineSettings } from "../../system/settings.js";
import type { TaskRoutes } from "./rpc.js";
import type { WorkerTasks } from "./worker-tasks.js";
import type { TaskHost } from "./task-host.js";

export class RunScheduler {
  constructor(
    private readonly host: Pick<TaskHost, "emit">,
    private readonly workers: Pick<WorkerTasks, "createWorkerAndLaunch">
  ) {}

  /** Run 推进互斥：同一 Run 同时只允许一个 pump（避免重复派发） */
  private readonly runPumping = new Set<string>();

  // ---------- 跨任务 Run / Task DAG（二期） ----------

  private runView(row: RunRow): RunInfo {
    return {
      id: row.id,
      objective: row.objective,
      projectPath: row.project_path,
      status: row.status as RunInfo["status"],
      taskCount: daemonDb.listRunTasks(row.id).length,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  private runTaskView(row: RunTaskRow): RunTaskInfo {
    const deps = parseRunDeps(row.deps) ?? [];
    return {
      id: row.id,
      runId: row.run_id,
      ...(row.contract_json && { contract: readContract(row), evidence: runEvidence(row) }),
      spec: row.spec,
      deps,
      status: row.status as RunTaskInfo["status"],
      expertId: row.expert_id,
      preferredModelId: row.preferred_model_id,
      workerId: row.worker_id,
      taskId: row.task_id,
      retryOf: row.retry_of,
      attempts: row.attempts,
      note: row.note,
      result: row.result,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  emitRunTaskUpdate(row: RunTaskRow) {
    this.host.emit({
      type: "run.task_update",
      runId: row.run_id,
      runTaskId: row.id,
      status: row.status,
      workerId: row.worker_id,
      note: row.note
    });
  }

  /** Run 的工作目录：显式指定 > 首个已注册项目 */
  private runProjectPath(run: RunRow): string | null {
    if (run.project_path) return fs.existsSync(run.project_path) ? run.project_path : null;
    return daemonDb.listProjects()[0]?.path ?? null;
  }

  /** 引擎自动推进：依赖满足 → ready；ready → 派发 worker；无活任务时结算 Run 终态 */
  async pumpRun(runId: string) {
    if (this.runPumping.has(runId)) return;
    this.runPumping.add(runId);
    try {
      const run = daemonDb.getRun(runId);
      if (!run || run.status !== "active") return;
      // Recompute in the same pump after a dispatch fails, so grandchildren
      // don't stay pending forever when there is no worker left to wake the run.
      const tasks = daemonDb.listRunTasks(runId);
      const byId = new Map(tasks.map((row) => [row.id, row] as const));
      const update = (row: RunTaskRow, status: "ready" | "pending" | "blocked", note: string | null) => {
        daemonDb.updateRunTask(row.id, { status, note });
        row.status = status;
        row.note = note;
        this.emitRunTaskUpdate(row);
      };
      let changed: boolean;
      do {
        changed = false;
        for (const row of tasks) {
          const dependencyBlocked = row.status === "blocked" &&
            (row.note?.startsWith("上游任务未完成：") || row.note === "上游任务失败或已熔断");
          if (row.status !== "pending" && row.status !== "ready" && !dependencyBlocked) continue;
          const decision = runDependencyDecision(row, byId);
          if (row.status !== decision.status) {
            update(row, decision.status, decision.note);
            changed = true;
          }
          if (row.status !== "ready") continue;
          if (row.contract_json && tasks.filter(t => t.contract_json && t.status === "dispatched").length >=
              Math.min(2, Math.max(1, engineSettings.get().execution.maxNodesPerTask))) continue;
          try {
            this.dispatchRunTask(run, row);
          } catch {
            daemonDb.updateRunTask(row.id, { status: "failed", note: "派发初始化失败，请核对项目与专家配置后重试。" });
            this.emitRunTaskUpdate(daemonDb.getRunTask(row.id)!);
          }
          const fresh = daemonDb.getRunTask(row.id)!;
          Object.assign(row, fresh);
          changed = true;
        }
      } while (changed);
      // No executable roots means the stored graph is invalid (e.g. old/cyclic).
      if (tasks.length && tasks.every((row) => row.status !== "dispatched" && row.status !== "ready")) {
        for (const row of tasks) {
          if (row.status === "pending") update(row, "blocked", "没有可执行的上游任务；请核对依赖链");
        }
      }
      const alive = tasks.some((t) => t.status === "pending" || t.status === "ready" || t.status === "dispatched");
      if (!alive && tasks.length > 0) {
        // 已确认 run 为 active（上方守卫），无活任务即进入终态
        const next = tasks.every((t) => t.status === "completed") ? "completed" : "failed";
        daemonDb.setRunStatus(runId, next);
        this.host.emit({ type: "run.updated", runId, status: next });
      }
    } finally {
      this.runPumping.delete(runId);
    }
  }

  recoverRunDependencies() {
    daemonDb.settleInterruptedRunTasks();
    for (const row of daemonDb.listUnsettledCompletedRunTasks()) {
      if (row.contract_json) {
        daemonDb.updateRunTask(row.id, { status: "failed", note: "重启未取得完整的候选结算记录，保留草稿，请重新验收。" });
        continue;
      }
      daemonDb.updateRunTask(row.id, { status: "completed", result: daemonDb.getLatestTaskOutput(row.task_id!)?.slice(-6000) ?? null, note: null });
    }
    // Re-evaluate persisted dependencies and failures without replaying
    // interrupted workers. Existing queued tasks are restored by pumpQueue.
    for (const runId of daemonDb.listActiveRunIds()) void this.pumpRun(runId);
  }

  /** 派发一个 ready 的 Run 任务：建 worker（独立 worktree）+ 起第 1 轮 */
  dispatchRunTask(run: RunRow, runTask: RunTaskRow) {
    const projectPath = this.runProjectPath(run);
    const fail = (note: string) => {
      daemonDb.updateRunTask(runTask.id, { status: "failed", note });
      this.emitRunTaskUpdate(daemonDb.getRunTask(runTask.id)!);
    };
    if (!projectPath) {
      fail("Run 没有可用的项目目录（run.create 需带 projectPath，或先注册项目）");
      return;
    }
    const contract = readContract(runTask);
    const experts = expertRegistry.listExperts().filter(expert =>
      !contract || (hasCapability(expert, "terminal") && (contract.kind !== "candidate" || hasCapability(expert, "code"))));
    if (!contract && !experts.length) {
      fail("没有可用的专家配置");
      return;
    }
    if (contract && runTask.expert_id && !experts.some(e => e.id === runTask.expert_id)) {
      fail("指定专家缺少所需的文件或终端能力");
      return;
    }
    const expertId = runTask.expert_id && experts.some(e => e.id === runTask.expert_id)
      ? runTask.expert_id
      : rankExperts(experts, runTask.spec + "\n" + run.objective, 1)[0]?.expert.id ?? experts[0]?.id;
    // 指定模型优先（与群聊 bot 的首选模型同语义）；缺省按专家档位自动路由
    const modelSelection: TaskModelSelection | undefined = runTask.preferred_model_id
      ? { preferredModelId: runTask.preferred_model_id, strict: false }
      : undefined;
    const dependencies = daemonDb.listRunTasks(run.id);
    const handoff = contract ? candidatePrompt(runTask) : runHandoff(runTask, new Map(dependencies.map((row) => [row.id, row])));
    const effectivePrompt = [`【Run 目标】${run.objective}`, handoff, `【本任务指令】${runTask.spec}`]
      .filter(Boolean)
      .join("\n\n");
    try {
      const dispatched = this.workers.createWorkerAndLaunch({
        projectPath,
        prompt: runTask.spec,
        effectivePrompt,
        expertId,
        modelSelection,
        runId: run.id,
        runTaskId: runTask.id,
        isolation: contract ? "worktree" : "local"
      });
      if (!contract) daemonDb.updateRunTask(runTask.id, {
        status: "dispatched",
        workerId: dispatched.workerId,
        taskId: dispatched.taskId,
        note: null
      });
    } catch (err) {
      daemonDb.updateRunTask(runTask.id, {
        status: "failed",
        note: `派发失败：${err instanceof Error ? err.message : String(err)}`
      });
    }
    this.emitRunTaskUpdate(daemonDb.getRunTask(runTask.id)!);
  }

  /**
   * worker 回合结算 → 结算 Run 任务：
   * - 完成：解锁下游（pumpRun 继续推进）
   * - 失败 / 取消 / unverifiable：保留工作区和结果，通过人工检查后再尝试，避免重放副作用。
   */
  settleRunTask(
    worker: WorkerRow,
    outcome: "completed" | "failed" | "cancelled",
    opts: { unverifiable?: boolean; detail?: string } = {}
  ) {
    const updated = persistRunOutcome(worker, outcome, opts);
    if (!updated) return;
    this.emitRunTaskUpdate(updated);
    void this.pumpRun(updated.run_id);
  }

  readonly routes: TaskRoutes = {
    "run.create": ({ params, reply }) => {
      const objective = String(params.objective || "").trim();
      if (!objective) throw new Error("Run 目标不能为空");
      const projectPath = params.projectPath ? path.resolve(String(params.projectPath)) : null;
      if (projectPath && (!fs.existsSync(projectPath) || !fs.statSync(projectPath).isDirectory())) {
        throw new Error(`项目目录不存在: ${projectPath}`);
      }
      const runId = `run_${randomUUID().slice(0, 8)}`;
      daemonDb.createRun({ id: runId, objective, projectPath });
      this.host.emit({ type: "run.updated", runId, status: "active" });
      reply(this.runView(daemonDb.getRun(runId)!));
    },
    "run.list": ({ params, reply }) => {
      reply(daemonDb.listRuns(Number(params.limit || 50)).map((r) => this.runView(r)));
    },
    "run.taskCreate": async ({ params, reply }) => {
      const run = daemonDb.getRun(String(params.runId || ""));
      if (!run) throw new Error("Run 不存在");
      const spec = String(params.spec || "").trim();
      if (!spec) throw new Error("任务指令不能为空");
      const deps = params.deps === undefined ? [] : parseRunDeps(JSON.stringify(params.deps));
      if (!deps || deps.length > 32) throw new Error("依赖必须是有效的任务列表（最多 32 项）");
      if (Array.isArray(params.deps) && params.deps.length !== deps.length) throw new Error("不能重复选择依赖");
      const contractFields = createRunContract(run, params.contract, deps, spec);
      const retryOf = params.retryOf ? String(params.retryOf) : null;
      if (retryOf && daemonDb.getRunTask(retryOf)?.run_id !== run.id) throw new Error("重试任务不存在或不属于该 Run");
      if (run.status === "cancelled") throw new Error("已取消的 Run 不能添加任务");
      for (const dep of deps) {
        const depRow = daemonDb.getRunTask(dep);
        if (!depRow || depRow.run_id !== run.id) throw new Error(`依赖任务不存在或不属于该 Run: ${dep}`);
      }
      const runTaskId = `rt_${randomUUID().slice(0, 8)}`;
      daemonDb.createRunTask({
        id: runTaskId,
        ...contractFields,
        runId: run.id,
        spec,
        deps,
        expertId: params.expertId ? String(params.expertId) : null,
        preferredModelId: params.preferredModelId ? String(params.preferredModelId) : null,
        retryOf
      });
      if (run.status !== "active") {
        daemonDb.setRunStatus(run.id, "active");
        this.host.emit({ type: "run.updated", runId: run.id, status: "active" });
      }
      this.emitRunTaskUpdate(daemonDb.getRunTask(runTaskId)!);
      await this.pumpRun(run.id);
      reply(this.runTaskView(daemonDb.getRunTask(runTaskId)!));
    },
    "run.taskList": ({ params, reply }) => {
      const run = daemonDb.getRun(String(params.runId || ""));
      if (!run) throw new Error("Run 不存在");
      const detail: RunDetail = {
        run: this.runView(run),
        tasks: daemonDb.listRunTasks(run.id).map((t) => this.runTaskView(t))
      };
      reply(detail);
    },
    "run.taskUpdate": async ({ params, reply }) => {
      const runTask = daemonDb.getRunTask(String(params.id || ""));
      if (!runTask) throw new Error("Run 任务不存在");
      const status = params.status ? String(params.status) : undefined;
      if (status && !["pending", "ready", "completed", "failed", "blocked"].includes(status)) {
        throw new Error(`非法状态: ${status}`);
      }
      if (runTask.contract_json && (params.result !== undefined || status === "completed" ||
          runTask.status === "completed" || (status && !["ready", "pending"].includes(status)))) {
        throw new Error("已确认接口与验收回执不能人工覆盖，请对失败项重新验收");
      }
      if (status && runTask.status === "dispatched") throw new Error("先停止或等待当前 worker 结算，不可绕过正在执行的任务");
      if (status && daemonDb.getRun(runTask.run_id)?.status === "cancelled") throw new Error("该 Run 已取消");
      const retry = status === "pending" || status === "ready";
      daemonDb.updateRunTask(runTask.id, {
        status: retry ? "pending" : status,
        ...(retry ? { workerId: null, taskId: null } : {}),
        note: params.note !== undefined ? (params.note ? String(params.note) : null) : undefined,
        result: retry ? null : params.result !== undefined ? (params.result ? String(params.result) : null) : undefined
      });
      if ((retry || status === "completed") && daemonDb.getRun(runTask.run_id)?.status !== "active") {
        daemonDb.setRunStatus(runTask.run_id, "active");
        this.host.emit({ type: "run.updated", runId: runTask.run_id, status: "active" });
      }
      this.emitRunTaskUpdate(daemonDb.getRunTask(runTask.id)!);
      await this.pumpRun(runTask.run_id);
      reply(this.runTaskView(daemonDb.getRunTask(runTask.id)!));
    }
  };
}
