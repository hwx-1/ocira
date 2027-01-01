import { FileSetupRequired } from "../delivery/authorization.js";
import type { DagFailure } from "@myagent/protocol-sdk";
import { nodeFailure, ReportedNodeFailure, summarizeDagError, unresolvedNodes } from "./dag-failure.js";
import { ModelConnectionError } from "../model-pool/model-retry.js";
import { ConversationCollaborators } from "./conversation-collaborators.js";
import type { EphemeralAgentSwarm } from "./ephemeral-swarm.js";
import type { TaskModelSelection } from "./agent-loop.js";
import type { RuntimeDagNode, TaskRoots, DagEngineHooks, WorkflowHost } from "./workflow/contracts.js";
import { type WorkflowServices, workflowServices } from "./workflow/services.js";
import { planDag, type PlanArguments } from "./workflow/planner.js";
import { emitNodeStatus } from "./workflow/events.js";
import { prepareWorkflow } from "./workflow/prepare.js";
import { createDelegation } from "./workflow/delegation.js";
import { scheduleNodes } from "./workflow/scheduler.js";
import { settleWorkflow } from "./workflow/settlement.js";
import { runSingleExpertNode } from "./workflow/node-runner.js";

export type { ToolLedgerEntry } from "./dependency-handoff.js";
export type { TaskModelSelection } from "./agent-loop.js";
export { isIntroOnlyOutput } from "./output-guards.js";
export { isTransientModelLinkError } from "./workflow/failure-policy.js";
export type { DagEngineHooks, PlanReviewDecision, RuntimeDagNode, TaskRoots } from "./workflow/contracts.js";

export class MultiExpertDagOrchestrator {
  private readonly host: WorkflowHost;

  constructor(private readonly hooks: DagEngineHooks, services?: Partial<WorkflowServices>) {
    this.host = {
      hooks,
      services: workflowServices(services),
      collaborators: new ConversationCollaborators(),
      maxFixRetries: Number(process.env.DAG_MAX_FIX_RETRIES ?? 2),
      planDag: (...args) => this.planDag(...args)
    };
  }

  clearCollaborators(taskId?: string) { this.host.collaborators.clear(taskId); }

  /** 供影子 tools 扩展复用同一内置工具工厂；不改变生产任务调用路径。 */
  public createSystemTools(roots: TaskRoots, taskId: string, abortSignal?: AbortSignal) {
    return this.hooks.getAllSystemTools(roots, taskId, abortSignal);
  }

  planDag(...args: PlanArguments) { return planDag(this.host, ...args); }

  public async executeTask(
    taskId: string,
    userPrompt: string,
    workspaceRoot: string,
    forcedExpertId?: string,
    modelSelection?: TaskModelSelection,
    abortSignal?: AbortSignal,
    /** 同任务续跑轮次：>1 时所有节点 ID 加 r{round}_ 前缀，避免与历史轮次冲突 */
    round = 1,
    extraRoots: string[] = [],
    beforeTools?: (workspaceRoot: string) => void | { promptPrefix?: string } | Promise<void | { promptPrefix?: string }>
  ) {
    const nid = (id: string) => (round > 1 ? `r${round}_${id}` : id);
    let nodes: Map<string, RuntimeDagNode> | undefined;
    let stage: DagFailure["stage"] = "planning";
    let swarm: EphemeralAgentSwarm | undefined;
    let detachDelegation: (() => void) | undefined;
    try {
      const run = await prepareWorkflow(this.host, {
        taskId, userPrompt, workspaceRoot, forcedExpertId, modelSelection, abortSignal, round, extraRoots, beforeTools
      }, nid, () => { stage = "preparation"; });
      nodes = run.nodeMap;
      stage = "orchestration";
      const delegation = createDelegation(this.host, run);
      swarm = delegation;
      detachDelegation = this.hooks.registerDelegation?.(taskId, abortSignal, swarm);
      const execute = (node: RuntimeDagNode, prefix: string) => runSingleExpertNode(this.host, run, delegation, node, prefix);
      await scheduleNodes({
        nodeMap: run.nodeMap, abortSignal, hasWriters: run.hasWriters, control: run.edits?.control,
        concurrency: this.host.services.settings.get().execution.maxNodesPerTask,
        onBlocked: (node, detail) => {
          emitNodeStatus(this.host, taskId, node, detail + "\n");
          this.hooks.onNodeProgress?.(taskId, abortSignal, run.nodeMap.values());
        },
        execute: node => execute(node, [run.executionContextPrefix, node.instruction.includes(userPrompt) ? "" : userPrompt].filter(Boolean).join("\n\n"))
      });
      return await settleWorkflow(this.host, run, node => execute(node, run.executionContextPrefix));
    } catch (err) {
      if (err instanceof FileSetupRequired) throw err;
      if (abortSignal?.aborted) {
        this.hooks.broadcast({
          type: "dag.node_update",
          taskId,
          nodeId: nid("orchestrator-cancelled"),
          expertId: "system-orchestrator",
          title: "任务已取消",
          status: "failed",
          outputChunk: "\n⏹ [任务已取消] 用户主动终止，未完成的节点已停止调度\n"
        });
      } else if (err instanceof ReportedNodeFailure) {
        this.hooks.onFailure?.(taskId, abortSignal, err.failure);
      } else {
        const origin = nodes && unresolvedNodes(nodes).find(node => !node.skipped);
        const failure: DagFailure = origin ? nodeFailure(origin) : {
          nodeId: nid(stage === "planning" ? "planner" : "orchestrator-error"),
          stage, summary: summarizeDagError(err)
        };
        this.hooks.onFailure?.(taskId, abortSignal, failure);
        this.hooks.broadcast({
          failure,
          type: "dag.node_update",
          taskId,
          nodeId: nid("orchestrator-error"),
          expertId: "system-orchestrator",
          title: err instanceof ModelConnectionError ? "模型连接失败" : "编排器异常",
          status: "failed",
          outputChunk: err instanceof ModelConnectionError
            ? `\n❌ ${err.message}已保留本轮操作记录，可在连接恢复后继续。\n`
            : `\n❌ [编排器异常] ${String(err)}\n`
        });
      }
      // 上抛给调用方（任务生命周期），确保任务终态被正确标记（cancelled / failed）而非 completed
      throw err;
    } finally {
      // A swarm may have queued work and an abort listener even before any Agent exists.
      detachDelegation?.();
      swarm?.destroyAll(abortSignal?.aborted ? "任务已取消，自动销毁临时 Agent" : "任务结束，自动销毁临时 Agent");
      await swarm?.drain();
    }
  }
}
