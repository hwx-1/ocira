import { botMcpForAttempt } from "../bot-mcp-runtime.js";
import { sharedMcpPool } from "../../mcp/connection-pool.js";
import { executionContract } from "../../system/run-candidates.js";
import { namedAgentOwner } from "../named-agent-runtime.js";
import { daemonDb } from "../../db/sqlite.js";
import { MultiExpertDagOrchestrator, type TaskModelSelection } from "../../orchestrator/dag-engine.js";
import { pendingAttemptId } from "../../system/task-settlement.js";
import { recordNodeProgress } from "../../system/task-checkpoint.js";
import { recordWorkflow } from "../../system/workflow-checkpoint.js";
import { declinesDocuments } from "../../documents/document-intent.js";
import { taskToolRestrictions } from "../../orchestrator/tool-profile.js";
import { createCoreHarness } from "../../plugin-kernel/defaults.js";
import type { Harness } from "../../plugin-kernel/harness.js";
import type { AgentLoopExtension } from "../../plugin-kernel/extensions.js";
import { runAgentLoop } from "../../orchestrator/agent-loop.js";
import { taskExecutionKernelMode } from "../../plugin-kernel/switch.js";
import { pluginRuntime } from "../../plugin-runtime/manager.js";
import { resolveTaskTools } from "../../plugin-runtime/task-tools.js";
import { historySync } from "../../system/history-sync.js";
import type { TaskRuntime } from "./task-runtime.js";
import type { TaskHost } from "./task-host.js";
import { registerWorkflow } from "./task-workflow.js";

export class DagScheduler {
  constructor(
    private readonly host: Pick<TaskHost, "broadcast" | "openMcpOAuth" | "closeMcpOAuth" | "jobManager">,
    private readonly tasks: Pick<TaskRuntime, "approvals" | "context" | "preparation" | "queue" | "state" | "tools">
  ) {}

  private orchestrator!: MultiExpertDagOrchestrator;
  private coreKernel?: Harness;
  /** DeepSeek Harness 12 类内置核心插件就绪；任务派发默认等待它完成。 */
  private coreKernelReady: Promise<Harness | undefined> = Promise.resolve(undefined);
  private kernelError?: string;
  /** 仅统计真正经内核 dag 扩展分派的任务，用于证明切换生效。 */
  private kernelTaskDispatches = 0;
  private kernelNodeDispatches = 0;

  start(transport: "ws" | "stdio") {
    this.orchestrator = new MultiExpertDagOrchestrator({
      broadcast: (event) => this.host.broadcast(event),
      runAgentLoop: async (input) => {
        if (taskExecutionKernelMode() === "legacy") return runAgentLoop(input);
        const loop = this.coreKernel?.getDefault<AgentLoopExtension>("agent-loop");
        if (!loop) throw new Error("插件内核 agent-loop 扩展不可用，节点未执行");
        this.kernelNodeDispatches++;
        return loop.run(input);
      },
      onFailure: (taskId, signal, failure) => {
        const active = this.tasks.state.activeTasks.get(taskId);
        if (active && signal === active.controller.signal) active.failure = failure;
      },
      onNodeProgress: (taskId, signal, nodes) => {
        const active = this.tasks.state.activeTasks.get(taskId);
        if (active && signal === active.controller.signal) recordNodeProgress(taskId, active.attemptId, nodes);
      },
      ...this.tasks.context.hooks(),
      registerWorkflow: registerWorkflow(this.tasks.state, this.host),
      getCollaboratorOwner: (taskId, signal) => {
        const active = this.tasks.state.activeTasks.get(taskId);
        const owner = active?.collaboratorOwner;
        const task = owner && daemonDb.getTask(taskId);
        return task && active?.controller.signal === signal && owner === namedAgentOwner() && historySync.canUseTask(taskId, task.createdAt)
          ? owner : undefined;
      },
      getBotMcpSession: (taskId, signal, expertId) => botMcpForAttempt(
        taskId, signal, () => this.tasks.state.activeTasks.get(taskId),
        (request, abort) => this.tasks.approvals.requestApproval(request, abort),
        event => this.host.broadcast({ type: "plugin.tool", ...event }), expertId,
        {
          pool: sharedMcpPool,
          onBotUpdated: (botId) => this.host.broadcast({ type: "bot.updated", botId }),
          openBrowser: this.host.openMcpOAuth ? (owner, info) => this.host.openMcpOAuth!(owner, info) : undefined,
          onOAuthFinished: this.host.closeMcpOAuth ? (owner, info) => this.host.closeMcpOAuth!(owner, info) : undefined
        }
      ),
      getDelegationAttempt: (taskId, signal) => {
        const active = this.tasks.state.activeTasks.get(taskId);
        return active?.controller.signal === signal ? active?.attemptId : undefined;
      },
      delegationMaySteer: (taskId, signal) => {
        const active = this.tasks.state.activeTasks.get(taskId);
        return active?.controller.signal === signal && active?.delegationOwner === namedAgentOwner();
      },
      registerDelegation: (taskId, signal, swarm) => {
        const active = this.tasks.state.activeTasks.get(taskId);
        if (!active || active.controller.signal !== signal || signal.aborted) return;
        active.delegation = swarm;
        return () => { if (active.delegation === swarm) delete active.delegation; };
      },
      getRestoredDraft: (taskId, signal) => {
        const entry = this.tasks.state.activeTasks.get(taskId);
        if (entry && entry.controller.signal === signal && !signal.aborted) return entry.restoredDraft;
      },
      getRunContract: (taskId) => {
        const task = daemonDb.getTask(taskId);
        if (task?.workerId) return executionContract(task);
      },
      inspectTerminalJob: (taskId, id, signal, inspectLaunch) => {
        const active = this.tasks.state.activeTasks.get(taskId);
        if (!active || active.controller.signal !== signal || signal?.aborted) return;
        const row = daemonDb.getJob(id);
        if (row?.taskId !== taskId) return;
        if (inspectLaunch && row.status === "running" && this.host.jobManager.nativeLaunchReady(row)) {
          return { ...row, nativeLaunchReady: true };
        }
        if (row.status === "running" || row.status === "terminating") return row;
        try {
          const result = this.host.jobManager.status(taskId, id);
          if ("logTail" in result) return result;
        } catch { /* A missing log cannot erase a recorded exit code. */ }
        return row;
      },
      getCheckInvocation: (taskId, key, signal) => {
        const active = this.tasks.state.activeTasks.get(taskId);
        if (!active || active.controller.signal !== signal || signal?.aborted || active.checksForMemoryOnly) return;
        return active.checks?.invocationFor(key);
      },
      verifyWorkspaceChecks: async (taskId, signal) => {
        const active = this.tasks.state.activeTasks.get(taskId);
        if (!active || active.controller.signal !== signal || !active.checks?.size || active.checksForMemoryOnly) return;
        return active.checks.verify();
      },
      finalizeDocuments: (taskId, reply, signal) => {
        if (this.tasks.state.activeTasks.get(taskId)?.controller.signal !== signal) return;
        return this.tasks.state.taskDocuments.get(taskId)?.finish(reply);
      },
      fileAccess: (id, signal) => this.tasks.approvals.fileAccess(daemonDb.getTask(id), signal),
      deferFinalAnswer: true,
      onTurnCompleted: ({ taskId, round, status, assistantOutput, failureReport, interventions, workflow, followUp, sourceNodeId, toolSummary, input, signal, executionStop, executionTelemetry }) => {
        const active = this.tasks.state.activeTasks.get(taskId);
        if (!active || active.controller.signal !== signal || signal?.aborted) return;
        active.reported = status;
        if (workflow && active.localWorkspace && active.guidanceOwner) {
          recordWorkflow(taskId, round, { owner: active.guidanceOwner, attemptId: active.attemptId }, workflow);
        }
        active.executionStop = executionStop;
        active.executionTelemetry = executionTelemetry;
        if (status === "waiting_input" && input?.round === round) active.input = input;
        if (assistantOutput.trim() || toolSummary?.trim() || followUp || interventions) {
          active.transcript = {
            content: assistantOutput.trim(),
            ...(interventions && { interventions }),
            ...(status === "failed" && failureReport && { failureReport }),
            ...(followUp && (status === "completed" || status === "failed") ? { followUp, followUpStatus: status } : {}),
            sourceNodeId,
            publish: true,
            toolSummary: toolSummary?.trim() || undefined
          };
        }
      },
      consumePeerReplies: (taskId, signal) => {
        const active = this.tasks.state.activeTasks.get(taskId);
        if (!active || active.controller.signal !== signal || signal.aborted ||
            active.delegationOwner !== namedAgentOwner()) return [];
        const task = daemonDb.getTask(taskId);
        if (!task?.groupId || !historySync.canUseTask(taskId, task.createdAt)) return [];
        return daemonDb.consumeGroupReplies(taskId, active.attemptId, active.delegationOwner);
      },
      consumeSteeringMessages: (taskId, signal) => {
        const active = this.tasks.state.activeTasks.get(taskId);
        if (!active || signal?.aborted || active.controller.signal !== signal ||
            active.attemptId !== pendingAttemptId(taskId)) return [];
        const hasFollowUps = Boolean(active.steeringIds?.size);
        const hasGroupSteering = Boolean(active.groupSteering?.length);
        if (!hasFollowUps && !hasGroupSteering) return [];
        const round = daemonDb.getTask(taskId)?.round ?? 1;
        const prompts: string[] = [];
        if (active.steeringIds?.size) {
          const items = daemonDb.consumeSteering(taskId, round, [...active.steeringIds]);
          active.steeringIds.clear();
          for (const item of items) {
            if (declinesDocuments(item.prompt) || taskToolRestrictions(item.prompt).noWrite) this.tasks.state.taskDocuments.get(taskId)?.disable();
            this.host.broadcast({ type: "task.follow_ups_changed", taskId, reason: "shifted", followUpId: item.followUpId });
            prompts.push(item.prompt);
          }
        }
        if (active.groupSteering?.length) {
          const updates = active.groupSteering.splice(0, active.groupSteering.length);
          for (const text of updates) {
            daemonDb.appendTaskTranscript({ taskId, round, role: "user", content: text });
            if (declinesDocuments(text) || taskToolRestrictions(text).noWrite) this.tasks.state.taskDocuments.get(taskId)?.disable();
            prompts.push(text);
          }
        }
        return prompts;
      },
      prepareExecution: this.tasks.preparation.prepareExecution,
      reviewPlan: this.tasks.approvals.reviewPlan,
      ...this.tasks.tools.hooks()
    });
    // DeepSeek Harness「万物皆可插件」：12 类内置核心能力作为独立插件挂载到同一 Harness；
    // 默认任务链经 dag 插件分发；MYAGENT_TASK_KERNEL=legacy 为紧急回退。
    this.coreKernelReady = createCoreHarness({
      tools: {
        listTools: (taskId, allowed) => pluginRuntime.dynamicCoreTools(taskId, allowed),
        resolveTask: ({ taskId, expert, allSystemTools, normalizeModelNames }) => resolveTaskTools({
          taskId,
          expert,
          allSystemTools: allSystemTools as Parameters<typeof resolveTaskTools>[0]["allSystemTools"],
          normalizeModelNames
        }).tools,
        createSystemTools: (roots, taskId, abortSignal) =>
          this.orchestrator.createSystemTools(roots, taskId, abortSignal)
      },
      approvals: {
        request: async (request) => {
          if (!["fs.writeFile", "pty.execCommand", "terminal.input", "mcp.tool"].includes(request.actionType)) {
            return { approved: false, reason: `影子审批适配器不支持动作 ${request.actionType}` };
          }
          const decision = await this.tasks.approvals.requestApproval({
            ...request,
            actionType: request.actionType as "fs.writeFile" | "pty.execCommand" | "terminal.input" | "mcp.tool",
            payload: request.payload ?? {}
          });
          return { approved: decision.approved };
        }
      },
      dag: {
        executeTask: async (taskId, prompt, workspace, options) => {
          this.kernelTaskDispatches += 1;
          return this.orchestrator.executeTask(
            taskId,
            prompt,
            workspace,
            typeof options?.expertId === "string" ? options.expertId : undefined,
            options?.modelSelection as never,
            options?.signal as AbortSignal | undefined,
            typeof options?.round === "number" ? options.round : 1,
            Array.isArray(options?.extraRoots) ? options.extraRoots.map(String) : [],
            typeof options?.beforeTools === "function"
              ? options.beforeTools as (workspaceRoot: string) => void | { promptPrefix?: string } | Promise<void | { promptPrefix?: string }>
              : undefined
          );
        }
      },
      loop: { run: runAgentLoop },
      transport: { kind: transport, broadcast: (event) => this.host.broadcast(event) },
      scheduler: { sync: async () => this.tasks.queue.pumpQueue() }
    }).then((booted) => {
      this.coreKernel = booted.harness;
      return booted.harness;
    }).catch((error) => {
      this.kernelError = error instanceof Error ? error.message : String(error);
      console.warn(`[PluginKernel] DeepSeek Harness 核心插件启动失败: ${this.kernelError}`);
      return undefined;
    });
  }

  clearCollaborators(taskId?: string) {
    this.orchestrator.clearCollaborators(taskId);
  }

  shutdown() {
    return this.coreKernel?.shutdown();
  }

  health() {
    const info = this.coreKernel?.inspect();
    return {
      mode: taskExecutionKernelMode(),
      dagReady: Boolean(this.coreKernel?.getDefault("dag")),
      dispatchedTasks: this.kernelTaskDispatches,
      loopReady: Boolean(this.coreKernel?.getDefault("agent-loop")),
      dispatchedNodes: this.kernelNodeDispatches,
      ...(info && {
        harness: {
          activePlugins: info.activeCount,
          pendingPlugins: info.pendingCount,
          errorPlugins: info.errorCount,
          services: info.services
        }
      })
    };
  }

  async diagnostics() {
    const kernel = await this.coreKernelReady.catch(() => undefined);
    const configured = taskExecutionKernelMode();
    const dagReady = Boolean(kernel?.getDefault("dag"));
    const loopReady = Boolean(kernel?.getDefault("agent-loop"));
    const harnessInfo = kernel?.inspect();
    return {
      taskExecution: configured,
      effective: configured === "legacy" ? "legacy" : dagReady && loopReady ? "v2" : "unavailable",
      dagExtension: dagReady,
      dispatchedTasks: this.kernelTaskDispatches,
      loopExtension: loopReady,
      dispatchedNodes: this.kernelNodeDispatches,
      ...(this.kernelError ? { error: this.kernelError } : {}),
      ...(harnessInfo
        ? {
            harness: {
              activePlugins: harnessInfo.activeCount,
              pendingPlugins: harnessInfo.pendingCount,
              errorPlugins: harnessInfo.errorCount,
              services: harnessInfo.services,
              plugins: harnessInfo.root.children.map((scope) => ({
                name: scope.name,
                status: scope.status,
                provides: scope.provides,
                inject: scope.inject.required
              }))
            }
          }
        : {})
    } as const;
  }

  /**
   * 任务执行链唯一派发点：默认经插件内核 `dag` 默认扩展；
   * `MYAGENT_TASK_KERNEL=legacy` 立即回退旧链路，无需数据迁移，也不双写。
   */
  async executeTaskWithKernel(
    taskId: string,
    prompt: string,
    workspace: string,
    expertId: string | undefined,
    modelSelection: TaskModelSelection | undefined,
    signal: AbortSignal,
    round: number,
    extraRoots: string[],
    beforeTools?: (workspaceRoot: string) => void | { promptPrefix?: string } | Promise<void | { promptPrefix?: string }>
  ): Promise<unknown> {
    if (taskExecutionKernelMode() === "legacy") {
      return this.orchestrator.executeTask(
        taskId, prompt, workspace, expertId, modelSelection, signal, round, extraRoots, beforeTools
      );
    }
    const kernel = await this.coreKernelReady;
    const dag = kernel?.getDefault<{
      executeTask: (taskId: string, prompt: string, workspace: string, options?: Record<string, unknown>) => Promise<unknown>;
    }>("dag");
    if (!dag) {
      throw new Error("插件内核 DAG 扩展不可用；请检查启动日志，或设置 MYAGENT_TASK_KERNEL=legacy 紧急回退");
    }
    return dag.executeTask(taskId, prompt, workspace, { expertId, modelSelection, signal, round, extraRoots, beforeTools });
  }
}
