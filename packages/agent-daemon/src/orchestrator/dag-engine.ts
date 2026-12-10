import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  DagExecutionPlanSchema,
  type DagNodeStatus,
  type PlannedDagNode,
  type SystemToolName
} from "@myagent/protocol-sdk";
import { daemonConfig } from "../config.js";
import { daemonDb } from "../db/sqlite.js";
import { expertRegistry } from "../experts/loader.js";
import { modelPool } from "../model-pool/gateway.js";
import { Semaphore } from "../system/semaphore.js";
import { engineSettings } from "../system/settings.js";
import { buildDirectives } from "../system/directives.js";

export interface RuntimeDagNode extends PlannedDagNode {
  status: DagNodeStatus;
  output?: string;
  error?: string;
  retryCount: number;
}

/** 任务可访问的根目录：primary = 主目录（cwd / 工作树），extra = 附加根（各自独立 Git 仓库） */
export interface TaskRoots {
  primary: string;
  extra: string[];
}

export interface DagEngineHooks {
  broadcast: (event: Record<string, unknown>) => void;
  getAllSystemTools: (roots: TaskRoots, taskId: string, abortSignal?: AbortSignal) => Record<SystemToolName, any>;
}

/** 向模型描述多根工作区：主目录是 cwd，附加根需用工具的 root 参数显式指定 */
function describeRoots(primary: string, extra: string[]): string {
  const lines = [`当前项目工作目录（cwd、终端与命令执行位置）: ${primary}`];
  if (extra.length > 0) {
    lines.push("附加根（各自独立 Git 仓库，直接访问原目录、无工作树隔离；文件与 Git 工具可用 root 参数指定）:");
    for (const root of extra) lines.push(`- ${path.basename(root) || root} → ${root}`);
  }
  return lines.join("\n");
}

/** 用户在客户端显式选择的模型（覆盖专家默认偏好）；strict=true 时故障不降级 */
export interface TaskModelSelection {
  preferredModelId?: string;
  strict?: boolean;
  endpointId?: string;
  actualModelName?: string;
  displayName?: string;
  source?: "official" | "byok";
}

export class MultiExpertDagOrchestrator {
  private maxFixRetries = Number(process.env.DAG_MAX_FIX_RETRIES ?? 2);

  constructor(private hooks: DagEngineHooks) {}

  public async planDag(
    taskId: string,
    userPrompt: string,
    workspaceRoot: string,
    forcedExpertId?: string,
    modelSelection?: TaskModelSelection,
    abortSignal?: AbortSignal,
    extraRoots: string[] = []
  ) {
    const experts = expertRegistry.listExperts();
    if (experts.length === 0) {
      throw new Error("未检测到任何可用的自定义专家配置，请检查 experts/ 目录");
    }

    if (forcedExpertId && expertRegistry.getExpert(forcedExpertId)) {
      return {
        goalSummary: `指定专家直通执行: ${forcedExpertId}`,
        nodes: [
          {
            id: "step_1",
            title: "执行指定专家任务",
            expertId: forcedExpertId,
            instruction: userPrompt,
            dependsOn: [],
            isVerificationStep: false
          }
        ]
      };
    }

    const expertsCatalogText = experts
      .map(
        (e) =>
          `- ID: "${e.id}" | 名称: ${e.name} | 职责: ${e.description} | 允许工具: [${e.allowedTools.join(", ")}]`
      )
      .join("\n");

    const plannerDirectives = buildDirectives();
    const plannerSystem = `你是一个高级研发任务主控调度器（Orchestrator）。
你的职责是将用户的复杂工程需求拆解为一张有向无环图（DAG），合理分派给最合适的自定义专家协同完成。

【当前可用的自定义专家列表】
${expertsCatalogText}

【拆解规则】
1. 相互独立的子任务（如同时修改不同模块、或同时做代码搜索与依赖分析）必须设置相同的 dependsOn，以便调度器并发执行。
2. 涉及代码修改后，若存在验证/测试/安全审计专家，应追加一个依赖编码节点的验证节点（设 isVerificationStep: true）。
3. expertId 必须严格匹配上述可用专家列表中的 ID。${plannerDirectives ? `\n\n${plannerDirectives}` : ""}`;

    const { object: plan } = await modelPool.generateStructuredWithFallback({
      traceId: taskId,
      expertId: "system-orchestrator",
      tier: "reasoning",
      preferredModelId: modelSelection?.preferredModelId,
      strict: modelSelection?.strict,
      endpointId: modelSelection?.endpointId,
      actualModelName: modelSelection?.actualModelName,
      source: modelSelection?.source,
      abortSignal,
      schema: DagExecutionPlanSchema,
      system: plannerSystem,
      prompt: `${describeRoots(workspaceRoot, extraRoots)}\n用户需求: ${userPrompt}`
    });

    return plan;
  }

  public async executeTask(
    taskId: string,
    userPrompt: string,
    workspaceRoot: string,
    forcedExpertId?: string,
    modelSelection?: TaskModelSelection,
    abortSignal?: AbortSignal,
    /** 同任务续跑轮次：>1 时所有节点 ID 加 r{round}_ 前缀，避免与历史轮次冲突 */
    round = 1,
    extraRoots: string[] = []
  ) {
    const nid = (id: string) => (round > 1 ? `r${round}_${id}` : id);
    try {
      this.throwIfAborted(abortSignal);
      this.hooks.broadcast({
        type: "dag.node_update",
        taskId,
        nodeId: nid("planner"),
        expertId: "system-orchestrator",
        title: round > 1 ? `主控调度器（第 ${round} 轮续跑）` : "主控调度器",
        status: "running",
        outputChunk: "🧠 [主控强模型] 正在分析需求并拆解多专家 DAG 协同计划...\n"
      });

      const rawPlan = await this.planDag(taskId, userPrompt, workspaceRoot, forcedExpertId, modelSelection, abortSignal, extraRoots);
      const plan =
        round > 1
          ? {
              ...rawPlan,
              nodes: rawPlan.nodes.map((n) => ({
                ...n,
                id: nid(n.id),
                dependsOn: (n.dependsOn ?? []).map((dep) => nid(dep))
              }))
            }
          : rawPlan;

      this.hooks.broadcast({
        type: "dag.plan_created",
        taskId,
        plan
      });

      this.hooks.broadcast({
        type: "dag.node_update",
        taskId,
        nodeId: nid("planner"),
        expertId: "system-orchestrator",
        title: round > 1 ? `主控调度器（第 ${round} 轮续跑）` : "主控调度器",
        status: "completed",
        outputChunk: `📋 [计划生成完毕] ${plan.goalSummary} (共 ${plan.nodes.length} 个协同节点)\n`
      });

      const nodeMap = new Map<string, RuntimeDagNode>();
      for (const n of plan.nodes) {
        // FIX: 显式兜底 dependsOn / isVerificationStep，避免 zod default() 推断出的 optional 与 RuntimeDagNode 必填冲突
        const runtimeNode: RuntimeDagNode = {
          ...n,
          dependsOn: n.dependsOn ?? [],
          isVerificationStep: n.isVerificationStep ?? false,
          status: "pending",
          retryCount: 0
        };
        nodeMap.set(n.id, runtimeNode);
        daemonDb.upsertDagNode({
          id: `${taskId}:${n.id}`,
          taskId,
          expertId: n.expertId,
          status: "pending",
          inputPayload: JSON.stringify(n)
        });
      }

      const allSystemTools = this.hooks.getAllSystemTools({ primary: workspaceRoot, extra: extraRoots }, taskId, abortSignal);
      // 节点级并发上限：依赖就绪的节点超过上限时排队获取许可
      const nodeSemaphore = new Semaphore(engineSettings.get().execution.maxNodesPerTask);

      while (true) {
        this.throwIfAborted(abortSignal);
        const allNodes = Array.from(nodeMap.values());
        const pendingNodes = allNodes.filter((n) => n.status === "pending");
        if (pendingNodes.length === 0) break;

        const readyNodes = pendingNodes.filter((node) =>
          node.dependsOn.every((depId) => nodeMap.get(depId)?.status === "completed")
        );

        if (readyNodes.length === 0) {
          for (const blocked of pendingNodes) {
            blocked.status = "failed";
            this.emitNodeStatus(taskId, blocked, "⚠️ 前置依赖节点执行失败，当前节点已跳过\n");
          }
          break;
        }

        await Promise.all(
          readyNodes.map(async (node) => {
            await nodeSemaphore.acquire();
            try {
              if (abortSignal?.aborted) {
                node.status = "failed";
                this.emitNodeStatus(taskId, node, "⏹ 任务已取消，节点未执行\n");
                return;
              }
              await this.runSingleExpertNode(taskId, node, nodeMap, workspaceRoot, allSystemTools, modelSelection, abortSignal, extraRoots);
            } finally {
              nodeSemaphore.release();
            }
          })
        );
      }

      // 本轮结算语义（对齐 Orca：报告里有问题也算成功，但「什么都没跑成」必须算失败）：
      // 全部节点失败（含自愈终止）时抛错，让上层把本轮标记为 failed，而不是被汇总节点伪装成 completed。
      const workNodes = Array.from(nodeMap.values());
      const succeeded = workNodes.filter((n) => n.status === "completed").length;
      const failed = workNodes.filter((n) => n.status === "failed").length;
      if (workNodes.length > 0 && succeeded === 0 && failed > 0) {
        this.hooks.broadcast({
          type: "dag.node_update",
          taskId,
          nodeId: nid("orchestrator-failed"),
          expertId: "system-orchestrator",
          title: "本轮失败",
          status: "failed",
          outputChunk: `\n❌ [本轮全部节点失败] ${failed} 个节点失败、0 个成功\n`
        });
        throw new Error(`本轮全部节点执行失败（${failed} 个失败，0 个成功）`);
      }

      this.hooks.broadcast({
        type: "dag.node_update",
        taskId,
        nodeId: nid("summary"),
        expertId: "system-orchestrator",
        title: "编排汇总",
        status: "completed",
        outputChunk: "\n🏁 [DAG 编排流水线全部执行完毕]\n"
      });
    } catch (err) {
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
      } else {
        this.hooks.broadcast({
          type: "dag.node_update",
          taskId,
          nodeId: nid("orchestrator-error"),
          expertId: "system-orchestrator",
          title: "编排器异常",
          status: "failed",
          outputChunk: `\n❌ [编排器异常] ${String(err)}\n`
        });
      }
      // 上抛给调用方（ws-server），确保任务终态被正确标记（cancelled / failed）而非 completed
      throw err;
    }
  }

  private throwIfAborted(signal?: AbortSignal) {
    if (signal?.aborted) {
      throw new DOMException("任务已被用户取消", "AbortError");
    }
  }

  private async runSingleExpertNode(
    taskId: string,
    node: RuntimeDagNode,
    nodeMap: Map<string, RuntimeDagNode>,
    workspaceRoot: string,
    allSystemTools: Record<SystemToolName, any>,
    modelSelection?: TaskModelSelection,
    abortSignal?: AbortSignal,
    extraRoots: string[] = []
  ) {
    const expert = expertRegistry.getExpert(node.expertId) || expertRegistry.listExperts()[0];
    node.status = "running";
    this.emitNodeStatus(taskId, node, `\n▶ [启动节点 ${node.id}: ${node.title}] 分配专家: ${expert.name}\n`);

    const upstreamContext = node.dependsOn
      .map((depId) => {
        const dep = nodeMap.get(depId);
        return dep ? `### 前置节点 [${dep.id} - ${dep.title}] 产出结果:\n${dep.output || "(无输出)"}` : "";
      })
      .filter(Boolean)
      .join("\n\n");

    const scopedTools = expertRegistry.filterToolsForExpert(expert, allSystemTools);
    // 模型 API 的函数名使用下划线，保留工具本身的权限与执行回调。
    const tools = modelSelection?.endpointId
      ? Object.fromEntries(Object.entries(scopedTools).map(([name, tool]) => [name.replaceAll(".", "_"), tool]))
      : scopedTools;

    const promptWithContext = [
      `【当前子任务目标】${node.title}`,
      `【详细执行指令】${node.instruction}`,
      upstreamContext ? `【上游协同节点上下文】\n${upstreamContext}` : "",
      node.isVerificationStep
        ? "【验证规范】如果运行测试、类型检查或代码审计发现任何严重错误，请在回复末尾明确输出标记 [VERIFY_FAILED] 并附上完整错误堆栈，否则输出 [VERIFY_PASSED]。"
        : ""
    ]
      .filter(Boolean)
      .join("\n\n");

    try {
      const stream = modelPool.streamWithFallback({
        traceId: taskId,
        expertId: expert.id,
        tier: expert.modelPreference.tier,
        preferredModelId: modelSelection?.preferredModelId ?? expert.modelPreference.preferredModelId,
        strict: modelSelection?.strict,
        endpointId: modelSelection?.endpointId,
        actualModelName: modelSelection?.actualModelName,
        source: modelSelection?.source,
        temperature: expert.modelPreference.temperature,
        system: `${expert.systemPrompt}\n\n${describeRoots(workspaceRoot, extraRoots)}`
          + (modelSelection?.endpointId ? "\n调用工具时，工具名称中的点对应下划线。" : "")
          + (() => {
              const directives = buildDirectives();
              return directives ? `\n\n${directives}` : "";
            })(),
        prompt: promptWithContext,
        tools,
        maxSteps: 10,
        abortSignal
      });

      let fullOutput = "";
      // fullStream 显式处理 error part：textStream 会吞错，导致模型故障被误判为节点完成
      for await (const part of stream.fullStream) {
        if (part.type === "error") {
          throw part.error instanceof Error ? part.error : new Error(String(part.error));
        }
        if (part.type !== "text-delta") continue;
        const delta = part.textDelta;
        fullOutput += delta;
        this.hooks.broadcast({
          type: "dag.node_update",
          taskId,
          nodeId: node.id,
          expertId: expert.id,
          title: node.title,
          status: "running",
          outputChunk: delta
        });
      }

      const verifyFailed = node.isVerificationStep && fullOutput.includes("[VERIFY_FAILED]");
      if (verifyFailed) {
        node.status = "failed";
        node.output = fullOutput;
        this.emitNodeStatus(taskId, node, `\n⚠️ [验证未通过] 节点 ${node.id} 检测到错误，准备触发自动修复循环...\n`);
        this.spawnAutoFixLoop(taskId, node, fullOutput, nodeMap);
        return;
      }

      node.status = "completed";
      node.output = fullOutput;
      this.emitNodeStatus(taskId, node, `\n✅ [节点完成 ${node.id}]\n`);
    } catch (err) {
      node.status = "failed";
      node.error = String(err);
      if (abortSignal?.aborted) {
        // 用户取消：不触发自动修复闭环
        this.emitNodeStatus(taskId, node, `\n⏹ [节点已取消 ${node.id}] 任务被用户终止\n`);
        return;
      }
      this.emitNodeStatus(taskId, node, `\n❌ [节点执行异常 ${node.id}] ${String(err)}\n`);
      this.spawnAutoFixLoop(taskId, node, String(err), nodeMap);
    }
  }

  private spawnAutoFixLoop(
    taskId: string,
    failedNode: RuntimeDagNode,
    errorDetail: string,
    nodeMap: Map<string, RuntimeDagNode>
  ) {
    if (failedNode.retryCount >= this.maxFixRetries) {
      this.hooks.broadcast({
        type: "dag.node_update",
        taskId,
        nodeId: failedNode.id,
        expertId: failedNode.expertId,
        status: "failed",
        outputChunk: `\n🛑 [自愈终止] 已达到最大自动修复次数 (${this.maxFixRetries} 次)，请人工介入检查。\n`
      });
      return;
    }

    const experts = expertRegistry.listExperts();
    const fixerExpert =
      experts.find((e) => e.allowedTools.includes("fs.writeFile")) || experts[0];

    const fixNodeId = `fix_${failedNode.id}${randomUUID().slice(0, 4)}`;
    const reverifyNodeId = `reverify${failedNode.id}_${randomUUID().slice(0, 4)}`;

    const fixNode: RuntimeDagNode = {
      id: fixNodeId,
      title: `自动修复: ${failedNode.title} 报错`,
      expertId: fixerExpert.id,
      instruction: `上游任务或验证步骤发生以下报错，请定位根因并修改代码修复问题：\n\n${errorDetail.slice(-4000)}`,
      dependsOn: [],
      isVerificationStep: false,
      status: "pending",
      retryCount: failedNode.retryCount + 1
    };

    const reverifyNode: RuntimeDagNode = {
      ...failedNode,
      id: reverifyNodeId,
      title: `复测验证: ${failedNode.title}`,
      dependsOn: [fixNodeId],
      status: "pending",
      output: undefined,
      error: undefined,
      retryCount: failedNode.retryCount + 1
    };

    nodeMap.set(fixNodeId, fixNode);
    nodeMap.set(reverifyNodeId, reverifyNode);

    this.hooks.broadcast({
      type: "dag.node_update",
      taskId,
      nodeId: fixNodeId,
      expertId: fixerExpert.id,
      status: "pending",
      outputChunk: `\n🔄 [触发自动修复闭环] 已动态插入修复节点 (${fixNodeId}) -> 复测节点 (${reverifyNodeId})\n`
    });
  }

  private emitNodeStatus(taskId: string, node: RuntimeDagNode, chunk?: string) {
    daemonDb.upsertDagNode({
      id: `${taskId}:${node.id}`,
      taskId,
      expertId: node.expertId,
      status: node.status,
      outputPayload: node.output ?? node.error
    });

    this.hooks.broadcast({
      type: "dag.node_update",
      taskId,
      nodeId: node.id,
      expertId: node.expertId,
      title: node.title,
      status: node.status,
      outputChunk: chunk
    });
  }
}
