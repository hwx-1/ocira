import { randomUUID } from "node:crypto";
import { tool, type CoreTool } from "ai";
import { z } from "zod";
import {
  expandExpertCapabilities,
  type ExpertCapability,
  type SystemToolName
} from "@myagent/protocol-sdk";
import { Semaphore } from "../system/semaphore.js";

export type EphemeralAgentRole = "lead" | "worker";
export type EphemeralAgentStatus = "idle" | "busy" | "destroyed";
export type BoardTaskStatus = "open" | "claimed" | "running" | "completed" | "failed" | "cancelled";

export interface BoardTaskProgress {
  phase: string;
  summary: string;
  percent?: number;
  timestamp: number;
}

export interface EphemeralAgentRecord {
  id: string;
  name: string;
  role: EphemeralAgentRole;
  parentAgentId: string;
  depth: number;
  systemPrompt: string;
  capabilities: ExpertCapability[];
  status: EphemeralAgentStatus;
  currentTaskId?: string;
  createdAt: number;
  destroyedAt?: number;
}

export interface BoardTaskRecord {
  id: string;
  title: string;
  instruction: string;
  publisherAgentId: string;
  assigneeAgentId?: string;
  requiredRole?: EphemeralAgentRole;
  dependsOn: string[];
  status: BoardTaskStatus;
  claimedByAgentId?: string;
  claimedByName?: string;
  progress: BoardTaskProgress[];
  output?: string;
  error?: string;
  createdAt: number;
  completedAt?: number;
}

export interface EphemeralSubagentRunnerInput {
  agent: EphemeralAgentRecord;
  boardTask: BoardTaskRecord;
  upstreamContext: string;
  tools: Record<string, CoreTool>;
  abortSignal: AbortSignal;
}

export interface EphemeralSwarmOptions {
  taskId: string;
  broadcast: (event: Record<string, unknown>) => void;
  /** 构建子 Agent 可用的工作区系统工具（不含动态 swarm 工具，swarm 工具由本模块按层级注入） */
  resolveScopedTools: (agent: EphemeralAgentRecord) => Record<string, CoreTool>;
  /** 实际驱动单个临时子 Agent 执行所认领任务的函数（可由单测注入 mock） */
  runSubagent: (input: EphemeralSubagentRunnerInput) => Promise<string>;
  parentAbortSignal?: AbortSignal;
  maxDepth?: number;
  maxAgents?: number;
  maxConcurrentPerDepth?: number;
}

const TERMINAL_TASK_STATES = new Set<BoardTaskStatus>(["completed", "failed", "cancelled"]);
const ALLOWED_SUBAGENT_CAPABILITIES = ["read", "code", "terminal", "git", "browser"] as const;

/**
 * 任务级临时多 Agent 协同运行时（一主多子 / 多主多子）：
 * - 按需创建个性化临时 Agent（不写入持久化专家库）
 * - 发布任务到任务板 → 空闲子 Agent 并发认领执行
 * - 子 Agent 阶段性汇报进度给父主控与前端 UI
 * - 任务/对话结束时自动销毁全部临时 Agent，不留僵尸状态
 */
export class EphemeralAgentSwarm {
  private readonly agents = new Map<string, EphemeralAgentRecord>();
  private readonly agentControllers = new Map<string, AbortController>();
  private readonly tasks = new Map<string, BoardTaskRecord>();
  private readonly depthSemaphores = new Map<number, Semaphore>();
  private readonly waiters = new Set<() => void>();
  private destroyed = false;
  private readonly maxDepth: number;
  private readonly maxAgents: number;
  private readonly maxConcurrentPerDepth: number;

  constructor(private readonly options: EphemeralSwarmOptions) {
    this.maxDepth = Math.max(1, options.maxDepth ?? 2);
    this.maxAgents = Math.max(1, options.maxAgents ?? 12);
    this.maxConcurrentPerDepth = Math.max(1, options.maxConcurrentPerDepth ?? 4);
  }

  private semaphoreForDepth(depth: number): Semaphore {
    let sem = this.depthSemaphores.get(depth);
    if (!sem) {
      sem = new Semaphore(this.maxConcurrentPerDepth);
      this.depthSemaphores.set(depth, sem);
    }
    return sem;
  }

  private notifyWaiters(): void {
    for (const wake of [...this.waiters]) wake();
  }

  public get createdCount(): number {
    return this.agents.size;
  }

  public snapshot() {
    return {
      destroyed: this.destroyed,
      agents: Array.from(this.agents.values()).map((a) => ({
        id: a.id,
        name: a.name,
        role: a.role,
        parentAgentId: a.parentAgentId,
        depth: a.depth,
        capabilities: a.capabilities,
        status: a.status,
        currentTaskId: a.currentTaskId
      })),
      tasks: Array.from(this.tasks.values()).map((t) => ({
        id: t.id,
        title: t.title,
        publisherAgentId: t.publisherAgentId,
        assigneeAgentId: t.assigneeAgentId,
        dependsOn: [...t.dependsOn],
        status: t.status,
        claimedByAgentId: t.claimedByAgentId,
        claimedByName: t.claimedByName,
        progress: t.progress.map((entry) => ({ ...entry })),
        output: t.output?.slice(-2000),
        error: t.error
      }))
    };
  }

  public createAgent(params: {
    name: string;
    role?: EphemeralAgentRole;
    systemPrompt: string;
    capabilities?: ExpertCapability[];
    parentAgentId: string;
    parentDepth: number;
  }): EphemeralAgentRecord {
    if (this.destroyed) throw new Error("当前任务的临时 Agent 池已销毁，无法创建新 Agent");
    if (this.agents.size >= this.maxAgents) {
      throw new Error(`单次任务最多创建 ${this.maxAgents} 个临时 Agent，请复用已有 Agent`);
    }
    const nextDepth = params.parentDepth + 1;
    if (nextDepth > this.maxDepth) {
      throw new Error(`已达到最大协同层级（${this.maxDepth} 层），禁止继续嵌套创建子 Agent`);
    }
    // 到达最底层时强制降级为 worker，保证不会无限套娃。
    const role: EphemeralAgentRole = params.role === "lead" && nextDepth < this.maxDepth ? "lead" : "worker";
    const baseCaps = (params.capabilities?.length ? params.capabilities : ["read", "code"])
      .filter((c): c is ExpertCapability => c !== "all" && c !== "computer");
    const capabilities: ExpertCapability[] = role === "lead"
      ? [...new Set([...baseCaps, "delegate" as const])]
      : [...new Set(baseCaps.filter((c) => c !== "delegate"))];

    const id = `ea_${randomUUID().slice(0, 8)}`;
    const record: EphemeralAgentRecord = {
      id,
      name: params.name.trim() || `临时助手-${this.agents.size + 1}`,
      role,
      parentAgentId: params.parentAgentId,
      depth: nextDepth,
      systemPrompt: params.systemPrompt.trim(),
      capabilities,
      status: "idle",
      createdAt: Date.now()
    };
    this.agents.set(id, record);

    this.options.broadcast({
      type: "ephemeral.agent_created",
      taskId: this.options.taskId,
      agentId: record.id,
      name: record.name,
      role: record.role,
      parentAgentId: record.parentAgentId,
      capabilities: record.capabilities,
      depth: record.depth
    });

    this.dispatchReadyTasks();
    return record;
  }

  public publishTask(params: {
    title: string;
    instruction: string;
    publisherAgentId: string;
    assigneeAgentId?: string;
    requiredRole?: EphemeralAgentRole;
    dependsOn?: string[];
  }): BoardTaskRecord {
    if (this.destroyed) throw new Error("当前任务的临时 Agent 池已销毁，无法发布任务");
    const dependsOn = [...new Set((params.dependsOn ?? []).filter(Boolean))];
    for (const depId of dependsOn) {
      if (!this.tasks.has(depId)) throw new Error(`前置依赖任务不存在: ${depId}`);
    }
    if (params.assigneeAgentId) {
      const target = this.agents.get(params.assigneeAgentId);
      if (!target || target.status === "destroyed" || target.parentAgentId !== params.publisherAgentId) {
        throw new Error(`指定的临时 Agent 不在本主控的下级或已销毁: ${params.assigneeAgentId}`);
      }
      if (params.requiredRole && target.role !== params.requiredRole) throw new Error("指定 Agent 与任务要求的角色不一致");
    }

    const id = `bt_${randomUUID().slice(0, 8)}`;
    const record: BoardTaskRecord = {
      id,
      title: params.title.trim(),
      instruction: params.instruction.trim(),
      publisherAgentId: params.publisherAgentId,
      assigneeAgentId: params.assigneeAgentId,
      requiredRole: params.requiredRole,
      dependsOn,
      status: "open",
      progress: [],
      createdAt: Date.now()
    };
    this.tasks.set(id, record);

    this.options.broadcast({
      type: "ephemeral.task_published",
      taskId: this.options.taskId,
      boardTaskId: record.id,
      title: record.title,
      publisherAgentId: record.publisherAgentId,
      assigneeAgentId: record.assigneeAgentId,
      dependsOn: record.dependsOn,
      timestamp: record.createdAt
    });

    this.dispatchReadyTasks();
    return record;
  }

  public reportProgress(params: {
    boardTaskId: string;
    agentId: string;
    phase: string;
    summary: string;
    percent?: number;
  }): BoardTaskProgress {
    const task = this.tasks.get(params.boardTaskId);
    const agent = this.agents.get(params.agentId);
    if (!task) throw new Error(`任务不存在: ${params.boardTaskId}`);
    if (!agent) throw new Error(`临时 Agent 不存在: ${params.agentId}`);
    if (task.status !== "running" || task.claimedByAgentId !== agent.id || agent.currentTaskId !== task.id) {
      throw new Error("仅允许当前执行者汇报正在执行的任务");
    }

    const entry: BoardTaskProgress = {
      phase: params.phase.trim() || "进展汇报",
      summary: params.summary.trim(),
      percent: typeof params.percent === "number" ? Math.max(0, Math.min(100, Math.round(params.percent))) : undefined,
      timestamp: Date.now()
    };
    task.progress.push(entry);

    this.options.broadcast({
      type: "ephemeral.progress",
      taskId: this.options.taskId,
      boardTaskId: task.id,
      agentId: agent.id,
      agentName: agent.name,
      phase: entry.phase,
      summary: entry.summary,
      percent: entry.percent,
      timestamp: entry.timestamp
    });
    return entry;
  }

  public destroyAgent(agentId: string, reason = "主控主动销毁"): boolean {
    const agent = this.agents.get(agentId);
    if (!agent || agent.status === "destroyed") return false;
    const ctrl = this.agentControllers.get(agentId);
    if (ctrl) {
      ctrl.abort();
      this.agentControllers.delete(agentId);
    }
    agent.status = "destroyed";
    agent.currentTaskId = undefined;
    agent.destroyedAt = Date.now();
    this.options.broadcast({
      type: "ephemeral.agent_destroyed",
      taskId: this.options.taskId,
      agentId: agent.id,
      name: agent.name,
      reason
    });
    this.dispatchReadyTasks();
    this.notifyWaiters();
    return true;
  }

  /** 对话/任务结束时统一销毁全部临时 Agent 与未完成子任务（幂等）。 */
  public destroyAll(reason = "任务结束自动清理"): number {
    if (this.destroyed) return 0;
    this.destroyed = true;

    let destroyedCount = 0;
    for (const agent of this.agents.values()) {
      if (agent.status !== "destroyed") {
        const ctrl = this.agentControllers.get(agent.id);
        if (ctrl) ctrl.abort();
        agent.status = "destroyed";
        agent.currentTaskId = undefined;
        agent.destroyedAt = Date.now();
        destroyedCount += 1;
        this.options.broadcast({
          type: "ephemeral.agent_destroyed",
          taskId: this.options.taskId,
          agentId: agent.id,
          name: agent.name,
          reason
        });
      }
    }
    this.agentControllers.clear();

    for (const task of this.tasks.values()) {
      if (!TERMINAL_TASK_STATES.has(task.status)) {
        task.status = "cancelled";
        task.error = reason;
        task.completedAt = Date.now();
        this.options.broadcast({
          type: "ephemeral.task_finished",
          taskId: this.options.taskId,
          boardTaskId: task.id,
          agentId: task.claimedByAgentId ?? "",
          agentName: task.claimedByName ?? "",
          status: "cancelled",
          error: reason
        });
      }
    }

    if (this.agents.size > 0) {
      this.options.broadcast({
        type: "ephemeral.swarm_destroyed",
        taskId: this.options.taskId,
        destroyedCount: this.agents.size,
        reason
      });
    }
    this.notifyWaiters();
    return destroyedCount;
  }

  public async waitTasks(params: {
    taskIds?: string[];
    publisherAgentId?: string;
    timeoutMs?: number;
  }): Promise<{
    completed: boolean;
    timedOut: boolean;
    tasks: Array<{
      id: string;
      title: string;
      status: BoardTaskStatus;
      claimedByName?: string;
      progress: BoardTaskProgress[];
      output?: string;
      error?: string;
    }>;
  }> {
    if (params.taskIds?.some((id) => !this.tasks.has(id))) {
      throw new Error("无法等待不存在的子任务");
    }
    const targetIds = params.taskIds?.length
      ? params.taskIds
      : Array.from(this.tasks.values())
          .filter((t) => !params.publisherAgentId || t.publisherAgentId === params.publisherAgentId)
          .map((t) => t.id);

    const isDone = () =>
      this.destroyed ||
      Boolean(this.options.parentAbortSignal?.aborted) ||
      targetIds.every((id) => {
        const t = this.tasks.get(id);
        return !t || TERMINAL_TASK_STATES.has(t.status);
      });

    let timedOut = false;
    if (!isDone()) {
      const timeoutMs = Math.max(1_000, Math.min(params.timeoutMs ?? 180_000, 300_000));
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          this.waiters.delete(check);
          this.options.parentAbortSignal?.removeEventListener("abort", finish);
          resolve();
        };
        const check = () => {
          if (isDone()) finish();
        };
        const timer = setTimeout(() => {
          timedOut = true;
          finish();
        }, timeoutMs);
        this.waiters.add(check);
        this.options.parentAbortSignal?.addEventListener("abort", finish, { once: true });
        check();
      });
    }

    const summary = targetIds
      .map((id) => this.tasks.get(id))
      .filter((t): t is BoardTaskRecord => Boolean(t))
      .map((t) => ({
        id: t.id,
        title: t.title,
        status: t.status,
        claimedByName: t.claimedByName,
        progress: t.progress,
        output: t.output,
        error: t.error
      }));

    return {
      completed: summary.every((t) => TERMINAL_TASK_STATES.has(t.status)),
      timedOut,
      tasks: summary
    };
  }

  private findClaimant(task: BoardTaskRecord): EphemeralAgentRecord | undefined {
    const idleAgents = Array.from(this.agents.values()).filter((a) => a.status === "idle" && a.parentAgentId === task.publisherAgentId);
    if (task.assigneeAgentId) {
      return idleAgents.find((a) => a.id === task.assigneeAgentId);
    }
    const matchesRole = (a: EphemeralAgentRecord) => !task.requiredRole || a.role === task.requiredRole;
    return idleAgents.find(matchesRole);
  }

  private dispatchReadyTasks(): void {
    if (this.destroyed || this.options.parentAbortSignal?.aborted) return;
    for (const task of this.tasks.values()) {
      if (task.status !== "open") continue;

      const failedDep = task.dependsOn
        .map((id) => this.tasks.get(id))
        .find((dep) => dep && (dep.status === "failed" || dep.status === "cancelled"));
      if (failedDep) {
        task.status = "failed";
        task.error = `前置依赖任务「${failedDep.title}」未成功完成`;
        task.completedAt = Date.now();
        this.options.broadcast({
          type: "ephemeral.task_finished",
          taskId: this.options.taskId,
          boardTaskId: task.id,
          agentId: "",
          agentName: "",
          status: "failed",
          error: task.error
        });
        this.notifyWaiters();
        continue;
      }

      const depsReady = task.dependsOn.every((id) => this.tasks.get(id)?.status === "completed");
      if (!depsReady) continue;

      if (task.assigneeAgentId) {
        const assigned = this.agents.get(task.assigneeAgentId);
        if (!assigned || assigned.status === "destroyed") {
          task.status = "failed";
          task.error = `指派的临时 Agent 已销毁: ${task.assigneeAgentId}`;
          task.completedAt = Date.now();
          this.options.broadcast({
            type: "ephemeral.task_finished",
            taskId: this.options.taskId,
            boardTaskId: task.id,
            agentId: task.assigneeAgentId,
            agentName: assigned?.name ?? "",
            status: "failed",
            error: task.error
          });
          this.notifyWaiters();
          continue;
        }
      }

      const claimant = this.findClaimant(task);
      if (!claimant) continue;

      task.status = "claimed";
      task.claimedByAgentId = claimant.id;
      task.claimedByName = claimant.name;
      claimant.status = "busy";
      claimant.currentTaskId = task.id;

      this.options.broadcast({
        type: "ephemeral.task_claimed",
        taskId: this.options.taskId,
        boardTaskId: task.id,
        agentId: claimant.id,
        agentName: claimant.name,
        timestamp: Date.now()
      });

      void this.executeClaimedTask(claimant, task);
    }
  }

  private async executeClaimedTask(agent: EphemeralAgentRecord, task: BoardTaskRecord): Promise<void> {
    const sem = this.semaphoreForDepth(agent.depth);
    await sem.acquire();
    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    this.options.parentAbortSignal?.addEventListener("abort", onParentAbort, { once: true });
    this.agentControllers.set(agent.id, controller);

    try {
      if (TERMINAL_TASK_STATES.has(task.status)) return;
      if (this.destroyed || agent.status === "destroyed" || controller.signal.aborted || this.options.parentAbortSignal?.aborted) {
        controller.abort();
        throw new Error("任务已取消或 Agent 已销毁");
      }

      task.status = "running";
      this.options.broadcast({
        type: "ephemeral.task_started",
        taskId: this.options.taskId,
        boardTaskId: task.id,
        agentId: agent.id,
        agentName: agent.name,
        timestamp: Date.now()
      });
      const upstreamContext = task.dependsOn
        .map((depId) => this.tasks.get(depId))
        .filter((dep): dep is BoardTaskRecord => Boolean(dep))
        .map((dep) => `### 前置任务 [${dep.id} - ${dep.title}]（执行者：${dep.claimedByName ?? "未知"}）\n${dep.output ?? "(无输出)"}`)
        .join("\n\n");

      const baseTools = this.options.resolveScopedTools(agent);
      const swarmTools = this.createToolsForAgent({
        agentId: agent.id,
        depth: agent.depth,
        canDelegate: agent.role === "lead" && agent.depth < this.maxDepth,
        activeBoardTaskId: task.id
      });
      const mergedTools = { ...baseTools, ...swarmTools };

      const output = await this.options.runSubagent({
        agent,
        boardTask: task,
        upstreamContext,
        tools: mergedTools,
        abortSignal: controller.signal
      });

      if (TERMINAL_TASK_STATES.has(task.status)) return;
      if (controller.signal.aborted || this.destroyed) {
        task.status = "cancelled";
        task.error = "任务已取消";
      } else {
        task.status = "completed";
        task.output = output;
      }
      task.completedAt = Date.now();
      this.options.broadcast({
        type: "ephemeral.task_finished",
        taskId: this.options.taskId,
        boardTaskId: task.id,
        agentId: agent.id,
        agentName: agent.name,
        status: task.status === "completed" ? "completed" : "cancelled",
        outputSummary: task.output?.slice(-600),
        error: task.error
      });
    } catch (err) {
      if (TERMINAL_TASK_STATES.has(task.status)) return;
      const cancelled = controller.signal.aborted || this.destroyed || agent.status === "destroyed";
      task.status = cancelled ? "cancelled" : "failed";
      task.error = err instanceof Error ? err.message : String(err);
      task.completedAt = Date.now();
      this.options.broadcast({
        type: "ephemeral.task_finished",
        taskId: this.options.taskId,
        boardTaskId: task.id,
        agentId: agent.id,
        agentName: agent.name,
        status: task.status === "cancelled" ? "cancelled" : "failed",
        error: task.error
      });
    } finally {
      this.options.parentAbortSignal?.removeEventListener("abort", onParentAbort);
      this.agentControllers.delete(agent.id);
      if (agent.status !== "destroyed") {
        agent.status = "idle";
        agent.currentTaskId = undefined;
      }
      sem.release();
      this.dispatchReadyTasks();
      this.notifyWaiters();
    }
  }

  /** 为主控、子组长或执行子 Agent 生成受控的临时协同工具集 */
  public createToolsForAgent(context: {
    agentId: string;
    depth: number;
    canDelegate: boolean;
    activeBoardTaskId?: string;
  }): Record<string, CoreTool> {
    const tools: Record<string, CoreTool> = {};

    if (context.canDelegate && context.depth < this.maxDepth) {
      tools["agent.create"] = tool({
        description:
          "动态创建一个个性化临时子 Agent（仅本次任务有效，结束后自动销毁）。" +
          "支持一主多子（role='worker'）和多主多子（role='lead'，子组长可继续创建自己的下级执行者并分配子任务）。",
        parameters: z.object({
          name: z.string().min(1).max(60).describe("个性化角色名，如「鉴权排查员」「前端改造组长」「单测补齐员」"),
          role: z.enum(["worker", "lead"]).default("worker").describe("worker=直接执行子任务；lead=子主控，可进一步拆解并创建下级子 Agent（多主多子）"),
          systemPrompt: z.string().min(1).max(8000).describe("为该临时 Agent 定制的个性化角色指令、工作范围与输出要求"),
          capabilities: z.array(z.enum(ALLOWED_SUBAGENT_CAPABILITIES)).optional().describe("授予该 Agent 的最小权限能力包，默认 ['read', 'code']")
        }),
        execute: async ({ name, role, systemPrompt, capabilities }) => {
          const created = this.createAgent({
            name,
            role,
            systemPrompt,
            capabilities,
            parentAgentId: context.agentId,
            parentDepth: context.depth
          });
          return {
            agentId: created.id,
            name: created.name,
            role: created.role,
            depth: created.depth,
            capabilities: created.capabilities,
            status: created.status
          };
        }
      });

      tools["agent.publishTask"] = tool({
        description:
          "向共享任务板发布一个子任务。空闲的子 Agent 会自动认领并并发执行，同时阶段性汇报进度。" +
          "可指定 assigneeAgentId 定向指派，或留空由空闲子 Agent 自动认领；可通过 dependsOn 声明任务依赖。",
        parameters: z.object({
          title: z.string().min(1).max(120).describe("任务简短标题"),
          instruction: z.string().min(1).max(12_000).describe("自包含的任务执行指令与交付标准"),
          assigneeAgentId: z.string().optional().describe("可选：定向指派给指定临时 Agent ID；留空由空闲子 Agent 自动认领"),
          requiredRole: z.enum(["worker", "lead"]).optional().describe("可选：限定认领角色"),
          dependsOn: z.array(z.string()).optional().describe("可选：前置依赖的 boardTaskId 列表")
        }),
        execute: async ({ title, instruction, assigneeAgentId, requiredRole, dependsOn }) => {
          const published = this.publishTask({
            title,
            instruction,
            publisherAgentId: context.agentId,
            assigneeAgentId,
            requiredRole,
            dependsOn
          });
          return {
            boardTaskId: published.id,
            title: published.title,
            status: published.status,
            claimedByAgentId: published.claimedByAgentId,
            claimedByName: published.claimedByName
          };
        }
      });

      tools["agent.boardStatus"] = tool({
        description: "查看当前任务板上全部临时 Agent 的状态、各任务认领情况及阶段性汇报进度。",
        parameters: z.object({}),
        execute: async () => this.snapshot()
      });

      tools["agent.waitTasks"] = tool({
        description: "等待已发布的子任务并发执行完毕，并返回所有子任务的阶段性汇报与最终产出摘要。",
        parameters: z.object({
          taskIds: z.array(z.string()).optional().describe("要等待的 boardTaskId 列表；留空则等待当前主控发布的全部任务"),
          timeoutMs: z.number().int().min(1000).max(300_000).optional().describe("可选超时毫秒数，默认 180000")
        }),
        execute: async ({ taskIds, timeoutMs }) =>
          this.waitTasks({ taskIds, publisherAgentId: context.agentId, timeoutMs })
      });

      tools["agent.destroy"] = tool({
        description: "提前销毁不再需要的临时 Agent（任务结束时系统也会自动销毁全部剩余临时 Agent）。",
        parameters: z.object({
          agentId: z.string().min(1).describe("要销毁的临时 Agent ID"),
          reason: z.string().optional().describe("销毁原因")
        }),
        execute: async ({ agentId, reason }) => ({
          destroyed: this.agents.get(agentId)?.parentAgentId === context.agentId && this.destroyAgent(agentId, reason || "主控提前释放")
        })
      });
    }

    if (context.activeBoardTaskId) {
      const boardTaskId = context.activeBoardTaskId;
      tools["agent.reportProgress"] = tool({
        description: "向主控和用户阶段性汇报当前子任务的工作进度（建议在关键节点主动调用）。",
        parameters: z.object({
          phase: z.string().min(1).max(60).describe("当前阶段名称，如「代码调研」「核心实现」「测试验证」"),
          summary: z.string().min(1).max(600).describe("本阶段的关键发现、已完成改动或下一步计划"),
          percent: z.number().int().min(0).max(100).optional().describe("可选完成进度百分比（0-100）")
        }),
        execute: async ({ phase, summary, percent }) => {
          const progress = this.reportProgress({
            boardTaskId,
            agentId: context.agentId,
            phase,
            summary,
            percent
          });
          return { recorded: true, ...progress };
        }
      });
    }

    return tools;
  }

  /** 根据临时 Agent 的能力包，从全量系统工具中裁剪出该 Agent 可用的工具 */
  public static filterSystemTools(
    capabilities: ExpertCapability[],
    allSystemTools: Record<SystemToolName, CoreTool>
  ): Record<string, CoreTool> {
    const allowed = expandExpertCapabilities(capabilities);
    const scoped: Record<string, CoreTool> = {};
    for (const name of allowed) {
      if (name.startsWith("agent.")) continue;
      if (allSystemTools[name]) scoped[name] = allSystemTools[name];
    }
    return scoped;
  }
}
