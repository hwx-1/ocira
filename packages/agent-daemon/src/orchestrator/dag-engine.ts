import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  DagExecutionPlanSchema,
  type DagExecutionPlan,
  type DagNodeStatus,
  type PlannedDagNode,
  type SystemToolName
} from "@myagent/protocol-sdk";
import { daemonConfig } from "../config.js";
import { daemonDb } from "../db/sqlite.js";
import { expertRegistry, rankExperts, resolveExpertCandidate, hasCapability } from "../experts/loader.js";
import { modelPool } from "../model-pool/gateway.js";
import { Semaphore } from "../system/semaphore.js";
import { engineSettings } from "../system/settings.js";
import { buildDirectives } from "../system/directives.js";
import { pluginRuntime } from "../plugin-runtime/manager.js";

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

export interface PlanReviewDecision {
  approved: boolean;
  feedback?: string;
}

export interface DagEngineHooks {
  broadcast: (event: Record<string, unknown>) => void;
  getAllSystemTools: (roots: TaskRoots, taskId: string, abortSignal?: AbortSignal) => Record<SystemToolName, any>;
  /** 可选：计划人工审批；未提供时保持旧的自动执行行为 */
  reviewPlan?: (params: {
    taskId: string;
    round: number;
    plan: DagExecutionPlan;
    abortSignal?: AbortSignal;
  }) => Promise<PlanReviewDecision>;
  /** 计划批准后、执行工具初始化前的延迟准备（如工作树、项目初始化脚本） */
  prepareExecution?: (params: {
    taskId: string;
    workspaceRoot: string;
    extraRoots: string[];
    abortSignal?: AbortSignal;
  }) => Promise<{ workspaceRoot?: string; extraRoots?: string[]; promptPrefix?: string } | void>;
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
  /** 路由前的逻辑模型 ID；Provider 与 Auto fallback 需要它，endpointId 可能是物理通道。 */
  logicalModelId?: string;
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

    if (forcedExpertId) {
      if (!expertRegistry.getExpert(forcedExpertId)) {
        throw new Error(`指定的专家不存在或已停用: ${forcedExpertId}`);
      }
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

    const rankedExperts = rankExperts(experts, userPrompt, Math.max(8, experts.length));
    const candidates = rankedExperts.slice(0, 8).map((match) => match.expert);
    // 混合任务（例如“做产品调研并实现落地页”）不能被单一领域占满候选目录。
    for (const domain of Array.from(new Set(experts.map((expert) => expert.domain)))) {
      if (candidates.some((expert) => expert.domain === domain)) continue;
      const representative = rankedExperts.find((match) => match.expert.domain === domain)?.expert;
      if (representative && candidates.length < 12) candidates.push(representative);
    }
    const catalogExperts = candidates.length > 0 ? candidates : experts.slice(0, 8);
    const expertsCatalogText = catalogExperts
      .map(
        (e) =>
          `- ID: "${e.id}" | 名称: ${e.name} | 领域: ${e.domain} | 职责: ${e.description}`
          + ` | 擅长: [${e.skills.slice(0, 10).join(", ")}] | 能力: [${e.capabilities.join(", ")}]`
      )
      .join("\n");
    const domainSummary = Array.from(new Set(experts.map((e) => e.domain))).join(", ");
    const routeHints = rankedExperts
      .slice(0, 3)
      .map((match) => `${match.expert.name}（${match.reasons.join("；")}）`)
      .join("、");

    const plannerDirectives = buildDirectives();
    const plannerSystem = `你是一个高级任务主控调度器（Orchestrator）。
你的职责是将用户需求拆解为一张有向无环图（DAG），按子任务性质分派给最合适的专家协同完成。
你不仅能调度研发专家，也能调度 AI 数据、产品设计、经营通用类专家；不要给非研发任务强行安排代码修改或终端命令。

【当前任务的推荐候选（本地语义预排序，最终仍由你判断）】
${routeHints || "无明显关键词命中，请根据职责选择"}

【可用专家目录】
${expertsCatalogText}
${experts.length > catalogExperts.length ? `\n另有 ${experts.length - catalogExperts.length} 个专家未列入本次候选；如确有需要可使用已知 ID，但优先从上述目录选择。` : ""}
覆盖领域: ${domainSummary}。

【拆解规则】
1. 相互独立的子任务（如同时修改不同模块、或同时做资料研究与数据分析）必须设置相同的 dependsOn，以便调度器并发执行。
2. 涉及代码修改后，若存在验证/测试/安全审计专家，应追加一个依赖编码节点的验证节点（设 isVerificationStep: true）。纯文档、分析或调研任务不要强行追加测试节点。
3. expertId 必须严格匹配上述可用专家列表中的 ID；节点 instruction 必须自包含，写清交付物、范围与验收标准。
4. 需要读写代码的节点优先选择具备 code 能力的专家；需要运行命令的节点必须具备 terminal 能力。只读研究、评审和合规审阅不要授予写入职责。
5. 子任务数量保持必要且精简，通常 1-5 个节点；无需协作时直接使用一个最匹配的专家。${plannerDirectives ? `\n\n${plannerDirectives}` : ""}`;

    const { object: plan } = await modelPool.generateStructuredWithFallback({
      traceId: taskId,
      expertId: "system-orchestrator",
      tier: "reasoning",
      preferredModelId: modelSelection?.preferredModelId,
      logicalModelId: modelSelection?.logicalModelId,
      strict: modelSelection?.strict,
      // Auto 的首选端点只用于展示/首轮选择，故障时允许模型池重新解析 fallback。
      endpointId: modelSelection?.strict === false ? undefined : modelSelection?.endpointId,
      actualModelName: modelSelection?.strict === false ? undefined : modelSelection?.actualModelName,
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
    extraRoots: string[] = [],
    beforeTools?: (workspaceRoot: string) => void | { promptPrefix?: string } | Promise<void | { promptPrefix?: string }>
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
      const normalizedPlan = DagExecutionPlanSchema.parse(rawPlan);
      const routeNotes = this.normalizePlanRoutes(normalizedPlan, userPrompt);
      const plan: DagExecutionPlan =
        round > 1
          ? {
              ...normalizedPlan,
              nodes: normalizedPlan.nodes.map((n) => ({
                ...n,
                id: nid(n.id),
                dependsOn: n.dependsOn.map((dep) => nid(dep))
              }))
            }
          : normalizedPlan;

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
          + (routeNotes.length > 0 ? `🧭 [路由纠正] ${routeNotes.join("；")}\n` : "")
      });

      // 计划批准是执行前的硬阻断：此时尚未创建任何专家节点或系统工具。
      if (this.hooks.reviewPlan) {
        const review = await this.hooks.reviewPlan({ taskId, round, plan, abortSignal });
        this.throwIfAborted(abortSignal);
        if (!review.approved) {
          this.hooks.broadcast({
            type: "dag.node_update",
            taskId,
            nodeId: nid("planner"),
            expertId: "system-orchestrator",
            title: "计划已驳回",
            status: "failed",
            outputChunk: `\n⏸ [计划已驳回，未执行任何节点]${review.feedback ? `\n审阅意见：${review.feedback}` : ""}\n`
          });
          throw new Error(`计划已被驳回，未执行任务${review.feedback ? `：${review.feedback}` : ""}`);
        }
      }

      let executionContextPrefix = "";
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

      if (this.hooks.prepareExecution) {
        const prepared = await this.hooks.prepareExecution({ taskId, workspaceRoot, extraRoots, abortSignal });
        if (prepared?.workspaceRoot) workspaceRoot = prepared.workspaceRoot;
        if (prepared?.extraRoots) extraRoots = prepared.extraRoots;
        if (prepared?.promptPrefix) executionContextPrefix = prepared.promptPrefix;
        this.throwIfAborted(abortSignal);
      }
      const beforeToolsResult = await beforeTools?.(workspaceRoot);
      if (beforeToolsResult?.promptPrefix) {
        executionContextPrefix = [executionContextPrefix, beforeToolsResult.promptPrefix].filter(Boolean).join("\n\n");
      }
      this.throwIfAborted(abortSignal);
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
              await this.runSingleExpertNode(taskId, node, nodeMap, workspaceRoot, allSystemTools, modelSelection, abortSignal, extraRoots, executionContextPrefix);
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

  /** 计划落库前纠正未知 ID 和明显的能力错配，避免执行中静默使用第一个专家。 */
  private normalizePlanRoutes(plan: DagExecutionPlan, userPrompt: string): string[] {
    const experts = expertRegistry.listExperts();
    const notes: string[] = [];
    const writeIntent = /(修改|修复|实现|编写|重构|新增|写入|落地|生成.{0,8}(?:文件|代码|文档)|fix|implement|refactor|write|create|patch)/i;
    const commandIntent = /(运行|执行|测试|构建|类型检查|安装依赖|跑一下|run\s|test\s|build\s|typecheck|pnpm|npm|cargo)/i;
    const readOnlyIntent = /(只读|不要修改|禁止修改|严禁修改|不得修改|无需修改|仅审查|仅分析|只输出建议|代码评审|代码审查|评审|审阅|审查|审计|不要运行|无需运行)/;

    for (const node of plan.nodes) {
      const requested = node.expertId;
      const nodeInstruction = `${node.title}\n${node.instruction}`;
      const instruction = `${nodeInstruction}\n${userPrompt}`;
      const requestedExpert = requested ? experts.find((expert) => expert.id === requested) : undefined;
      let expert = requestedExpert ?? resolveExpertCandidate(experts, requested, instruction);
      if (!requestedExpert) {
        notes.push(`${node.title}: ${requested || "未指定"} → ${expert.name}`);
      }

      const needsWrite = writeIntent.test(nodeInstruction) && !readOnlyIntent.test(nodeInstruction);
      const needsTerminal = commandIntent.test(nodeInstruction) && !readOnlyIntent.test(nodeInstruction);
      if ((needsWrite && !hasCapability(expert, "code")) || (needsTerminal && !hasCapability(expert, "terminal"))) {
        const capable = experts.filter((candidate) =>
          (!needsWrite || hasCapability(candidate, "code")) &&
          (!needsTerminal || hasCapability(candidate, "terminal"))
        );
        const replacement = rankExperts(capable, instruction, 1)[0]?.expert
          ?? capable.find((candidate) => candidate.id === "expert-fullstack-coder")
          ?? capable[0];
        if (replacement && replacement.id !== expert.id) {
          const missing = [needsWrite ? "写入" : "", needsTerminal ? "终端" : ""].filter(Boolean).join(" / ");
          notes.push(`${node.title}: ${expert.name} 缺少${missing}能力 → ${replacement.name}`);
          expert = replacement;
        } else if (!replacement) {
          throw new Error(`节点「${node.title}」需要${needsWrite ? "代码写入" : ""}${needsWrite && needsTerminal ? "与" : ""}${needsTerminal ? "终端执行" : ""}能力，但当前没有启用的匹配专家`);
        }
      }
      node.expertId = expert.id;
    }
    return [...new Set(notes)];
  }

  private async runSingleExpertNode(
    taskId: string,
    node: RuntimeDagNode,
    nodeMap: Map<string, RuntimeDagNode>,
    workspaceRoot: string,
    allSystemTools: Record<SystemToolName, any>,
    modelSelection?: TaskModelSelection,
    abortSignal?: AbortSignal,
    extraRoots: string[] = [],
    contextPrefix = ""
  ) {
    const registered = expertRegistry.getExpert(node.expertId);
    const expert = registered ?? resolveExpertCandidate(expertRegistry.listExperts(), undefined, `${node.title}\n${node.instruction}`);
    if (!expert) throw new Error("没有可用的专家，无法执行任务");
    node.expertId = expert.id;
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
    // Skill 读取是所有节点的基础能力；MCP/插件工具仍必须出现在专家 allowedTools 中。
    const skillTools = pluginRuntime.skillTools(taskId);
    const allowedDynamic = (expert.allowedTools ?? []).filter((name) => name.includes(":"));
    const dynamicTools = pluginRuntime.dynamicCoreTools(taskId, allowedDynamic);
    const mergedTools = { ...scopedTools, ...skillTools, ...dynamicTools };
    const toolNames = Object.keys(mergedTools);
    // 模型 API 的函数名使用下划线，保留工具本身的权限与执行回调。
    const tools = modelSelection?.endpointId
      ? Object.fromEntries(Object.entries(mergedTools).map(([name, tool]) => [name.replaceAll(".", "_"), tool]))
      : mergedTools;

    const promptWithContext = [
      contextPrefix,
      `【当前子任务目标】${node.title}`,
      `【详细执行指令】${node.instruction}`,
      `【本节点可用工具】${toolNames.length > 0 ? toolNames.join(", ") : "无系统工具，只能基于已有上下文输出"}`,
      expert.verification.length > 0
        ? `【交付验收清单】\n${expert.verification.map((item, index) => `${index + 1}. ${item}`).join("\n")}`
        : "",
      upstreamContext ? `【上游协同节点上下文】\n${upstreamContext}` : "",
      node.isVerificationStep
        ? "【验证规范】如果运行测试、类型检查或代码审计发现任何严重错误，请在回复末尾明确输出标记 [VERIFY_FAILED] 并附上完整错误堆栈，否则输出 [VERIFY_PASSED]。未实际执行的检查不得声称通过。"
        : "【完成要求】完成后简要说明实际做了什么、验证了什么、还有哪些风险；不要声称调用过不可用的工具。"
    ]
      .filter(Boolean)
      .join("\n\n");

    const systemPrompt = `${expert.systemPrompt}\n\n${describeRoots(workspaceRoot, extraRoots)}`
      + (() => {
          const skillContext = pluginRuntime.skillPrompt();
          return skillContext ? `\n\n${skillContext}` : "";
        })()
      + (modelSelection?.endpointId ? "\n调用工具时，工具名称中的点对应下划线；mcp:source:tool 对应 mcp_source_tool。" : "")
      + (() => {
          const directives = buildDirectives();
          return directives ? `\n\n${directives}` : "";
        })();

    try {
      const stream = modelPool.streamWithFallback({
        traceId: taskId,
        expertId: expert.id,
        tier: expert.modelPreference.tier,
        preferredModelId: modelSelection?.preferredModelId ?? expert.modelPreference.preferredModelId,
        logicalModelId: modelSelection?.logicalModelId ?? (modelSelection?.endpointId?.startsWith("provider:")
          ? modelSelection.endpointId
          : undefined),
        strict: modelSelection?.strict,
        // Auto 不锁定首选物理通道；手动选择仍由 endpointId 严格限定。
        endpointId: modelSelection?.strict === false ? undefined : modelSelection?.endpointId,
        actualModelName: modelSelection?.strict === false ? undefined : modelSelection?.actualModelName,
        source: modelSelection?.source,
        temperature: expert.modelPreference.temperature,
        system: systemPrompt,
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
    const originalExpert = experts.find((expert) => expert.id === failedNode.expertId);
    const fixCandidates = experts.filter((expert) => hasCapability(expert, "code"));
    const fixerExpert =
      (originalExpert && hasCapability(originalExpert, "code") ? originalExpert : undefined)
      ?? rankExperts(fixCandidates, `修复 ${failedNode.title} ${errorDetail.slice(-1000)}`, 1)[0]?.expert
      ?? fixCandidates[0]
      ?? experts[0];
    if (!fixerExpert) {
      this.hooks.broadcast({
        type: "dag.node_update",
        taskId,
        nodeId: failedNode.id,
        expertId: failedNode.expertId,
        status: "failed",
        outputChunk: "\n🛑 [无法自动修复] 没有启用且具备代码写入能力的专家，请人工介入。\n"
      });
      return;
    }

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
