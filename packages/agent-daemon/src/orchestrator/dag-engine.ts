import { randomUUID } from "node:crypto";
import path from "node:path";
import type { CoreMessage } from "ai";
import {
  DEFAULT_GENERAL_EXPERT_ID,
  DagExecutionPlanSchema,
  expandExpertCapabilities,
  type DagExecutionPlan,
  type DagNodeStatus,
  type ExpertConfig,
  type PlannedDagNode,
  type SystemToolName
} from "@myagent/protocol-sdk";
import { daemonConfig } from "../config.js";
import { daemonDb } from "../db/sqlite.js";
import { expertRegistry, rankExperts, resolveExpertCandidate, hasCapability } from "../experts/loader.js";
import { modelPool } from "../model-pool/gateway.js";
import { ThinkStreamSplitter } from "../model-pool/think-stream.js";
import { loadBotPrompt } from "../system/bot-store.js";
import { Semaphore } from "../system/semaphore.js";
import { engineSettings } from "../system/settings.js";
import { buildDirectives } from "../system/directives.js";
import { pluginRuntime } from "../plugin-runtime/manager.js";
import { resolveTaskTools } from "../plugin-runtime/task-tools.js";
import { EphemeralAgentSwarm } from "./ephemeral-swarm.js";
import {
  assessNodeOutput,
  buildToolTranscript,
  describeNodeOutputProblem,
  isIntroOnlyOutput
} from "./output-guards.js";
import { INTERACTIVE_CLARIFICATION_CONSTRAINT, isInteractiveClarificationPrompt } from "./prompt-intent.js";

export interface RuntimeDagNode extends PlannedDagNode {
  status: DagNodeStatus;
  output?: string;
  error?: string;
  retryCount: number;
}

// 兼容既有引用（测试与外部调用从 dag-engine 直接取这个纯函数）。
export { isIntroOnlyOutput };

const CONTINUATION_NUDGE =
  "你刚才只输出了开场白就停止了，没有调用任何工具，也没有给出实际结果。请立即使用可用工具实际执行本节点任务；" +
  "完成后给出完整结论（实际做了什么、验证了什么、还有哪些风险）。不要只回复打算做什么。";

const FINALIZE_NUDGE =
  "你刚才已经执行了上面的工具调用，但还没有产出本节点的最终交付物。请不要再调用任何工具，" +
  "直接基于【工具调用记录】和已有上下文，写出满足【详细执行指令】交付要求的完整结论；" +
  "记录里没有覆盖到的部分请明确标注「未验证」，不要编造。";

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
  /** 可选：与专家能力包无关的任务级附加工具（如群任务板的认领 / 汇报），所有节点都会拿到 */
  getExtraTools?: (taskId: string) => Record<string, any>;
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
  source?: "official" | "byok" | "local";
}

/** 把工具调用转换成可读的阶段性进展文案，供桌面端实时汇报 */
function describeToolCall(toolName: string, args: unknown): string {
  const normalized = toolName.replace(/_/g, ".");
  const record = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
  const str = (key: string) => (typeof record[key] === "string" ? record[key].trim() : "");
  const target = str("filePath") || str("path") || str("dirPath") || str("command") || str("query") || str("pattern") || str("url");
  const shortTarget = target.length > 72 ? `${target.slice(0, 69)}...` : target;

  if (normalized.includes("readFile") || normalized.includes("read.file")) {
    return shortTarget ? `读取文件 ${shortTarget}` : "读取文件";
  }
  if (normalized.includes("writeFile") || normalized.includes("write.file") || normalized.includes("editFile")) {
    return shortTarget ? `修改文件 ${shortTarget}` : "修改文件";
  }
  if (normalized.includes("listDir") || normalized.includes("list.dir")) {
    return shortTarget ? `浏览目录 ${shortTarget}` : "浏览目录";
  }
  if (normalized.includes("search") || normalized.includes("grep") || normalized.includes("find")) {
    return shortTarget ? `检索内容 ${shortTarget}` : "检索代码与文件";
  }
  if (normalized.includes("exec") || normalized.includes("shell") || normalized.includes("terminal") || normalized.includes("pty")) {
    return shortTarget ? `执行命令 ${shortTarget}` : "执行终端命令";
  }
  if (normalized.includes("git")) {
    return shortTarget ? `检查 Git 状态 (${shortTarget})` : `执行 Git 操作 (${toolName})`;
  }
  if (normalized.includes("skill")) {
    return shortTarget ? `加载技能 ${shortTarget}` : "加载技能说明";
  }
  return shortTarget ? `调用工具 ${toolName}（${shortTarget}）` : `调用工具 ${toolName}`;
}

/** 未选择任何专家时的默认通用执行身份：不注入专家库提示词，按常规通用助手模式执行。 */
const GENERAL_ASSISTANT_EXPERT: ExpertConfig = {
  id: DEFAULT_GENERAL_EXPERT_ID,
  name: "通用助手",
  description: "默认通用执行助手，直接围绕用户目标阅读代码、修改文件并执行验证。",
  domain: "general",
  skills: [],
  routingTriggers: [],
  capabilities: ["read", "code", "terminal", "git", "browser", "delegate"],
  allowedTools: expandExpertCapabilities(["read", "code", "terminal", "git", "browser", "delegate"]),
  verification: [],
  modelPreference: { tier: "coding", temperature: 0.2 },
  invocationMode: "auto",
  systemPrompt:
    "你是一个专业、务实的通用 AI 工程助手。请直接围绕用户目标分析问题、查阅代码、修改文件或运行必要命令，给出清晰准确的结果。不要主动套用特定领域专家人设，也不要声称调用过不可用的工具。",
  builtIn: true,
  source: "builtin",
  enabled: true,
  disabledBy: [],
  readOnly: true,
  modified: false,
  version: undefined,
  filePath: undefined,
  pluginId: undefined,
  updatedAt: undefined
};

export class MultiExpertDagOrchestrator {
  private maxFixRetries = Number(process.env.DAG_MAX_FIX_RETRIES ?? 2);

  constructor(private hooks: DagEngineHooks) {}

  /** 供影子 tools 扩展复用同一内置工具工厂；不改变生产任务调用路径。 */
  public createSystemTools(roots: TaskRoots, taskId: string, abortSignal?: AbortSignal) {
    return this.hooks.getAllSystemTools(roots, taskId, abortSignal);
  }

  public async planDag(
    taskId: string,
    userPrompt: string,
    workspaceRoot: string,
    forcedExpertId?: string,
    modelSelection?: TaskModelSelection,
    abortSignal?: AbortSignal,
    extraRoots: string[] = []
  ) {
    if (forcedExpertId) {
      const forcedExpert = expertRegistry.getExpert(forcedExpertId);
      if (!forcedExpert) {
        throw new Error(`指定的专家不存在或已停用: ${forcedExpertId}`);
      }
      const task = daemonDb.getTask(taskId);
      const bot = task?.botId ? daemonDb.getBot(task.botId) : undefined;
      const executorLabel = bot ? bot.name : forcedExpert.name;
      return {
        goalSummary: bot ? `${bot.name} 执行任务` : `指定专家执行: ${forcedExpert.name}`,
        nodes: [
          {
            id: "step_1",
            title: bot ? `${executorLabel}：执行任务` : `${forcedExpert.name}执行任务`,
            expertId: forcedExpertId,
            instruction: userPrompt,
            dependsOn: [],
            isVerificationStep: false
          }
        ]
      };
    }

    // 访谈/盘问类 Skill（/grilling 等）必须单节点收口：多节点 DAG 的后续节点拿不到用户回答，
    // 模型只能自问自答或跳过提问。这里不交给规划模型自由发挥。
    if (isInteractiveClarificationPrompt(userPrompt)) {
      return {
        goalSummary: "交互澄清：先向用户提出本轮问题，等待回答后再继续",
        nodes: [
          {
            id: "step_1",
            title: "向用户提问（本轮问题清单）",
            expertId: DEFAULT_GENERAL_EXPERT_ID,
            instruction: `${userPrompt}\n\n${INTERACTIVE_CLARIFICATION_CONSTRAINT}`,
            dependsOn: [],
            isVerificationStep: false
          }
        ]
      };
    }

    const autoExperts = typeof expertRegistry.listAutoRoutableExperts === "function"
      ? expertRegistry.listAutoRoutableExperts()
      : expertRegistry.listExperts().filter((expert) => expert.invocationMode === "auto");

    const plannerDirectives = buildDirectives();
    let plannerSystem: string;

    if (autoExperts.length === 0) {
      // 默认零侵入：用户未选择专家且没有开启自动路由专家时，不注入专家库，按标准通用模式拆解执行。
      plannerSystem = `你是一个高级任务规划器（Planner）。
你的职责是将用户需求拆解为清晰、精简的执行步骤图（DAG），由默认通用助手（expertId 固定填 "${DEFAULT_GENERAL_EXPERT_ID}"）完成。

【拆解规则】
1. 所有节点的 expertId 必须严格填 "${DEFAULT_GENERAL_EXPERT_ID}"。
2. 相互独立的子任务可设置相同的 dependsOn 以并发执行；简单或单步任务只需 1 个节点，不要过度拆解。
3. 涉及代码修改时，可追加一个依赖实现节点的验证节点（设 isVerificationStep: true）；纯问答、文档或分析任务不要强行追加验证节点。
4. 节点 instruction 必须自包含，写清交付物、范围与验收标准。
5. 子任务数量通常为 1-5 个节点。
6. 【交互/澄清类需求必须单节点】当需求本质是向用户提问、访谈、盘问、澄清或等待用户确认（例如用户召唤了 /grilling、/grill-me 这类「先问、再等回答」的 Skill），只生成 1 个节点，并在 instruction 中明确「先输出完整问题清单与推荐答案，然后结束本轮等待用户回答；禁止自行假设用户答案、禁止直接开始实现」。绝不要把这类需要用户回答的问题拆成后续节点，因为后续节点拿不到用户答案。${plannerDirectives ? `\n\n${plannerDirectives}` : ""}`;
    } else {
      const rankedExperts = rankExperts(autoExperts, userPrompt, Math.max(8, autoExperts.length));
      const candidates = rankedExperts.slice(0, 8).map((match) => match.expert);
      for (const domain of Array.from(new Set(autoExperts.map((expert) => expert.domain)))) {
        if (candidates.some((expert) => expert.domain === domain)) continue;
        const representative = rankedExperts.find((match) => match.expert.domain === domain)?.expert;
        if (representative && candidates.length < 12) candidates.push(representative);
      }
      const catalogExperts = [GENERAL_ASSISTANT_EXPERT, ...(candidates.length > 0 ? candidates : autoExperts.slice(0, 8))];
      const expertsCatalogText = catalogExperts
        .map(
          (e) =>
            `- ID: "${e.id}" | 名称: ${e.name} | 领域: ${e.domain} | 职责: ${e.description}`
            + ` | 擅长: [${e.skills.slice(0, 10).join(", ")}] | 能力: [${e.capabilities.join(", ")}]`
        )
        .join("\n");
      const domainSummary = Array.from(new Set(catalogExperts.map((e) => e.domain))).join(", ");
      const routeHints = rankedExperts
        .slice(0, 3)
        .map((match) => `${match.expert.name}（${match.reasons.join("；")}）`)
        .join("、");

      plannerSystem = `你是一个高级任务主控调度器（Orchestrator）。
你的职责是将用户需求拆解为一张有向无环图（DAG），优先使用通用助手 "${DEFAULT_GENERAL_EXPERT_ID}"，仅在需求明确匹配已启用自动路由的专家时才分派对应专家。

【当前任务的推荐候选（仅包含允许自动路由的专家）】
${routeHints || "无明显关键词命中，优先使用通用助手"}

【可用执行角色目录】
${expertsCatalogText}
覆盖领域: ${domainSummary}。

【拆解规则】
1. 相互独立的子任务必须设置相同的 dependsOn，以便调度器并发执行。
2. 涉及代码修改后，可追加一个依赖编码节点的验证节点（设 isVerificationStep: true）。纯文档、分析或调研任务不要强行追加测试节点。
3. expertId 必须严格匹配上述目录中的 ID；节点 instruction 必须自包含，写清交付物、范围与验收标准。
4. 需要读写代码的节点必须选择具备 code 能力的角色；需要运行命令的节点必须具备 terminal 能力。
5. 子任务数量保持必要且精简，通常 1-5 个节点；无需专家特化时直接使用 "${DEFAULT_GENERAL_EXPERT_ID}"。
6. 【交互/澄清类需求必须单节点】当需求本质是向用户提问、访谈、盘问、澄清或等待用户确认（例如用户召唤了 /grilling、/grill-me 这类「先问、再等回答」的 Skill），只生成 1 个节点，并在 instruction 中明确「先输出完整问题清单与推荐答案，然后结束本轮等待用户回答；禁止自行假设用户答案、禁止直接开始实现」。绝不要把这类需要用户回答的问题拆成后续节点，因为后续节点拿不到用户答案。${plannerDirectives ? `\n\n${plannerDirectives}` : ""}`;
    }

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
    let swarm: EphemeralAgentSwarm | undefined;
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
      const routeNotes = this.normalizePlanRoutes(normalizedPlan, userPrompt, forcedExpertId);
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
      const normalizeToolNames = Boolean(modelSelection?.endpointId);
      const maxConcurrent = Math.max(4, engineSettings.get().execution.maxNodesPerTask * 2);
      swarm = new EphemeralAgentSwarm({
        taskId,
        broadcast: this.hooks.broadcast,
        parentAbortSignal: abortSignal,
        maxConcurrentPerDepth: maxConcurrent,
        resolveScopedTools: (agent) => EphemeralAgentSwarm.filterSystemTools(agent.capabilities, allSystemTools),
        runSubagent: async ({ agent, boardTask, upstreamContext, tools: rawTools, abortSignal: subSignal }) => {
          const tools = normalizeToolNames
            ? Object.fromEntries(Object.entries(rawTools).map(([name, entry]) => [name.replaceAll(".", "_"), entry]))
            : rawTools;
          const toolNames = Object.keys(rawTools);
          const roleHint = agent.role === "lead"
            ? "你是本次协同的子主控（lead）：如需并发拆解，可用 agent.create(role='worker') 创建下级个性化执行者，用 agent.publishTask 发布任务，用 agent.waitTasks 等待汇报并汇总结果。"
            : "你是本次协同的临时执行者（worker）：请专注完成认领的子任务。";
          const subSystem = [
            agent.systemPrompt,
            roleHint,
            "执行过程中请在关键里程碑主动调用 agent.reportProgress 向主控和用户汇报阶段性进展（如调研完成、核心改动完成、验证结果）。",
            describeRoots(workspaceRoot, extraRoots),
            normalizeToolNames ? "调用工具时，工具名称中的点对应下划线；mcp:source:tool 对应 mcp_source_tool。" : "",
            buildDirectives()
          ]
            .filter(Boolean)
            .join("\n\n");
          const subPrompt = [
            executionContextPrefix,
            `【认领任务】${boardTask.title}`,
            `【执行指令】${boardTask.instruction}`,
            `【可用工具】${toolNames.join(", ") || "无系统工具"}`,
            upstreamContext ? `【前置任务产出】\n${upstreamContext}` : "",
            "【交付要求】完成后输出简洁清晰的结果摘要、修改/检查的文件与剩余风险。"
          ]
            .filter(Boolean)
            .join("\n\n");

          const stream = modelPool.streamWithFallback({
            traceId: taskId,
            expertId: agent.id,
            tier: "coding",
            preferredModelId: modelSelection?.preferredModelId,
            logicalModelId: modelSelection?.logicalModelId ?? (modelSelection?.endpointId?.startsWith("provider:")
              ? modelSelection.endpointId
              : undefined),
            strict: modelSelection?.strict,
            endpointId: modelSelection?.strict === false ? undefined : modelSelection?.endpointId,
            actualModelName: modelSelection?.strict === false ? undefined : modelSelection?.actualModelName,
            source: modelSelection?.source,
            temperature: 0.2,
            cwd: workspaceRoot,
            allowWrite: true,
            system: subSystem,
            prompt: subPrompt,
            tools,
            maxSteps: daemonConfig.taskNodeMaxSteps,
            abortSignal: subSignal
          });

          let fullOutput = "";
          let subFinishReason: string | undefined;
          for await (const part of stream.fullStream) {
            if (part.type === "error") {
              throw part.error instanceof Error ? part.error : new Error(String(part.error));
            }
            if (part.type === "finish" && "finishReason" in part && typeof part.finishReason === "string") {
              subFinishReason = part.finishReason;
            }
            if (part.type === "text-delta") {
              fullOutput += part.textDelta;
            }
          }
          if (!assessNodeOutput(fullOutput, { finishReason: subFinishReason }).ok) {
            // 子 Agent 空转不能当完成：明确失败，让主控看到并重派，而不是把空结果当成前置产出。
            throw new Error(`子 Agent「${agent.name}」未产出有效结果（只有开场白、空内容或步数耗尽），请重试或拆小任务`);
          }
          return fullOutput;
        }
      });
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
              await this.runSingleExpertNode(taskId, node, nodeMap, workspaceRoot, allSystemTools, modelSelection, abortSignal, extraRoots, executionContextPrefix, swarm);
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
    } finally {
      if (swarm && swarm.createdCount > 0) {
        swarm.destroyAll(abortSignal?.aborted ? "任务已取消，自动销毁临时 Agent" : "任务结束，自动销毁临时 Agent");
      }
    }
  }

  private throwIfAborted(signal?: AbortSignal) {
    if (signal?.aborted) {
      throw new DOMException("任务已被用户取消", "AbortError");
    }
  }

  /** 计划落库前纠正未知 ID 和明显的能力错配，避免执行中静默使用未授权的专家。 */
  private normalizePlanRoutes(plan: DagExecutionPlan, userPrompt: string, forcedExpertId?: string): string[] {
    const autoExperts = typeof expertRegistry.listAutoRoutableExperts === "function"
      ? expertRegistry.listAutoRoutableExperts()
      : expertRegistry.listExperts().filter((expert) => expert.invocationMode === "auto");
    const notes: string[] = [];
    const writeIntent = /(修改|修复|实现|编写|重构|新增|写入|落地|生成.{0,8}(?:文件|代码|文档)|fix|implement|refactor|write|create|patch)/i;
    const commandIntent = /(运行|执行|测试|构建|类型检查|安装依赖|跑一下|run\s|test\s|build\s|typecheck|pnpm|npm|cargo)/i;
    const readOnlyIntent = /(只读|不要修改|禁止修改|严禁修改|不得修改|无需修改|仅审查|仅分析|只输出建议|代码评审|代码审查|评审|审阅|审查|审计|不要运行|无需运行)/;

    for (const node of plan.nodes) {
      const requested = node.expertId;
      if (requested === DEFAULT_GENERAL_EXPERT_ID) continue;
      // 用户显式指定的专家直通放行，不强行替换。
      if (forcedExpertId && requested === forcedExpertId && expertRegistry.getExpert(forcedExpertId)) continue;

      const nodeInstruction = `${node.title}\n${node.instruction}`;
      const instruction = `${nodeInstruction}\n${userPrompt}`;
      const requestedAuto = requested ? autoExperts.find((expert) => expert.id === requested) : undefined;
      let expert = requestedAuto
        ?? (autoExperts.length > 0 ? resolveExpertCandidate(autoExperts, requested, instruction, GENERAL_ASSISTANT_EXPERT) : GENERAL_ASSISTANT_EXPERT);
      if (!requestedAuto) {
        notes.push(`${node.title}: ${requested || "未指定"} → ${expert.name}`);
      }

      const needsWrite = writeIntent.test(nodeInstruction) && !readOnlyIntent.test(nodeInstruction);
      const needsTerminal = commandIntent.test(nodeInstruction) && !readOnlyIntent.test(nodeInstruction);
      if ((needsWrite && !hasCapability(expert, "code")) || (needsTerminal && !hasCapability(expert, "terminal"))) {
        const capable = autoExperts.filter((candidate) =>
          (!needsWrite || hasCapability(candidate, "code")) &&
          (!needsTerminal || hasCapability(candidate, "terminal"))
        );
        const replacement = rankExperts(capable, instruction, 1)[0]?.expert
          ?? capable[0]
          ?? GENERAL_ASSISTANT_EXPERT;
        if (replacement.id !== expert.id) {
          const missing = [needsWrite ? "写入" : "", needsTerminal ? "终端" : ""].filter(Boolean).join(" / ");
          notes.push(`${node.title}: ${expert.name} 缺少${missing}能力 → ${replacement.name}`);
          expert = replacement;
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
    contextPrefix = "",
    swarm?: EphemeralAgentSwarm
  ) {
    const expert = node.expertId === DEFAULT_GENERAL_EXPERT_ID
      ? GENERAL_ASSISTANT_EXPERT
      : (expertRegistry.getExpert(node.expertId) ?? GENERAL_ASSISTANT_EXPERT);
    node.expertId = expert.id;
    node.status = "running";
    const taskRecord = daemonDb.getTask(taskId);
    const bot = taskRecord?.botId ? daemonDb.getBot(taskRecord.botId) : undefined;
    const executorLabel = bot ? `${bot.name} (${expert.name})` : expert.name;
    this.emitNodeStatus(taskId, node, `\n▶ [启动节点 ${node.id}: ${node.title}] 执行角色: ${executorLabel}\n`);

    const upstreamContext = node.dependsOn
      .map((depId) => {
        const dep = nodeMap.get(depId);
        return dep ? `### 前置节点 [${dep.id} - ${dep.title}] 产出结果:\n${dep.output || "(无输出)"}` : "";
      })
      .filter(Boolean)
      .join("\n\n");

    // Skill 读取是所有节点的基础能力；MCP/插件工具仍必须出现在专家 allowedTools 中。
    const normalizeModelNames = Boolean(modelSelection?.endpointId);
    const resolvedTools = resolveTaskTools({
      taskId,
      expert,
      allSystemTools,
      normalizeModelNames
    });
    const canSwarmDelegate = Boolean(swarm && (expert.capabilities?.includes("delegate") || expert.capabilities?.includes("all")));
    const rawSwarmTools = canSwarmDelegate && swarm
      ? swarm.createToolsForAgent({ agentId: node.id, depth: 0, canDelegate: true })
      : {};
    const swarmTools = normalizeModelNames
      ? Object.fromEntries(Object.entries(rawSwarmTools).map(([name, entry]) => [name.replaceAll(".", "_"), entry]))
      : rawSwarmTools;
    const rawExtraTools = this.hooks.getExtraTools?.(taskId) ?? {};
    const extraTools = normalizeModelNames
      ? Object.fromEntries(Object.entries(rawExtraTools).map(([name, entry]) => [name.replaceAll(".", "_"), entry]))
      : rawExtraTools;
    const tools = { ...resolvedTools.tools, ...swarmTools, ...extraTools };
    const toolNames = [...resolvedTools.toolNames, ...Object.keys(rawSwarmTools), ...Object.keys(rawExtraTools)];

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
          + "如果本节点需要用户做决策或回答（访谈、盘问、澄清、方案确认），本轮只输出完整的问题/结论并结束等待用户回答，"
          + "禁止自行假设用户答案继续执行；用户回答会作为下一轮指令再续跑。"
    ]
      .filter(Boolean)
      .join("\n\n");

    const swarmGuide = canSwarmDelegate
      ? "\n\n【多 Agent 并发协同指引】简单任务请直接完成；当需求包含多个可并行的独立子模块或需要多角色分工时，可用 agent.create 创建个性化临时子 Agent（一主多子用 role='worker'，多主多子用 role='lead' 让子组长再带下级执行者），用 agent.publishTask 发布任务让子 Agent 并发认领并阶段性汇报进度，最后用 agent.waitTasks 收集汇总结果。任务完成后系统会自动销毁全部临时 Agent。"
      : "";
    const botPersonaPrompt = bot ? loadBotPrompt(bot, { projectPath: workspaceRoot }) : "";
    const systemPrompt = (botPersonaPrompt
      ? `${botPersonaPrompt}\n\n【底层能力角色参考（仅工具权限与交付风格参考，优先遵循上述 Bot 身份与职责）】\n${expert.systemPrompt}`
      : expert.systemPrompt)
      + `${swarmGuide}\n\n${describeRoots(workspaceRoot, extraRoots)}`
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
      let fullOutput = "";
      let sawToolCall = false;
      let finishReason: string | undefined;
      const toolTranscript: Array<{ toolName: string; output: string }> = [];
      const messages: CoreMessage[] = [{ role: "user", content: promptWithContext }];
      const maxContinuations = 1;
      const maxSteps = daemonConfig.taskNodeMaxSteps;

      for (let attempt = 0; ; attempt++) {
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
        cwd: workspaceRoot,
        allowWrite: hasCapability(expert, "code") || hasCapability(expert, "terminal"),
        temperature: expert.modelPreference.temperature,
        system: systemPrompt,
        messages,
        tools,
        maxSteps,
        abortSignal
      });

      let pendingThinking = "";
      let pendingText = "";
      let flushTimer: NodeJS.Timeout | null = null;
      const thinkSplitter = new ThinkStreamSplitter();
      const clearFlushTimer = () => {
        if (flushTimer) {
          clearTimeout(flushTimer);
          flushTimer = null;
        }
      };
      const flushThinking = () => {
        if (!pendingThinking) return;
        const chunk = pendingThinking;
        pendingThinking = "";
        this.hooks.broadcast({
          type: "dag.node_update",
          taskId,
          nodeId: node.id,
          expertId: expert.id,
          title: node.title,
          status: "running",
          thinkingChunk: chunk
        });
      };
      const flushText = () => {
        if (!pendingText) return;
        const chunk = pendingText;
        pendingText = "";
        this.hooks.broadcast({
          type: "dag.node_update",
          taskId,
          nodeId: node.id,
          expertId: expert.id,
          title: node.title,
          status: "running",
          chunkKind: "text",
          outputChunk: chunk
        });
      };
      const flushBuffers = () => {
        clearFlushTimer();
        flushThinking();
        flushText();
      };
      const scheduleFlush = () => {
        if (flushTimer) return;
        flushTimer = setTimeout(() => {
          flushTimer = null;
          flushThinking();
          flushText();
        }, 50);
      };

      // fullStream 显式处理 error / reasoning / tool-call / text-delta：
      // 50ms 微批合流避免每个 token 单独落库把 task_events 撑爆，同时保持流畅实时输出。
      try {
        for await (const part of stream.fullStream) {
          if (part.type === "error") {
            flushBuffers();
            throw part.error instanceof Error ? part.error : new Error(String(part.error));
          }
          if (part.type === "reasoning" && "textDelta" in part && typeof part.textDelta === "string" && part.textDelta) {
            flushText();
            pendingThinking += part.textDelta;
            if (pendingThinking.length >= 256) {
              clearFlushTimer();
              flushThinking();
            } else {
              scheduleFlush();
            }
            continue;
          }
          if (part.type === "tool-call" && "toolName" in part && typeof part.toolName === "string") {
            sawToolCall = true;
            flushBuffers();
            const toolArgs = "args" in part ? part.args : undefined;
            const toolCallId = "toolCallId" in part && typeof part.toolCallId === "string" ? part.toolCallId : undefined;
            this.hooks.broadcast({
              type: "dag.node_update",
              taskId,
              nodeId: node.id,
              expertId: expert.id,
              title: node.title,
              status: "running",
              phase: describeToolCall(part.toolName, toolArgs),
              ...(toolCallId ? { toolCallId } : {}),
              timestamp: Date.now()
            });
            continue;
          }
          // 工具返回：前端据此把对应步骤从「进行中」切到「完成 / 失败」，并计算单步耗时
          if ((part as { type: string }).type === "tool-result") {
            flushBuffers();
            const resultPart = part as unknown as { toolCallId?: unknown; toolName?: unknown; result?: unknown };
            const toolCallId = typeof resultPart.toolCallId === "string" ? resultPart.toolCallId : "";
            const result = resultPart.result;
            if (typeof resultPart.toolName === "string" && result !== undefined) {
              let rendered: string;
              try {
                rendered = typeof result === "string" ? result : JSON.stringify(result);
              } catch {
                rendered = String(result);
              }
              toolTranscript.push({ toolName: resultPart.toolName, output: rendered.slice(0, 8_000) });
            }
            if (toolCallId) {
              const failed = Boolean(
                result && typeof result === "object" &&
                ((result as Record<string, unknown>).isError === true || typeof (result as Record<string, unknown>).error === "string")
              );
              this.hooks.broadcast({
                type: "dag.node_update",
                taskId,
                nodeId: node.id,
                expertId: expert.id,
                title: node.title,
                status: "running",
                toolCallId,
                toolStatus: failed ? "failed" : "completed",
                timestamp: Date.now()
              });
            }
            continue;
          }
          if (part.type === "finish" && "finishReason" in part && typeof part.finishReason === "string") {
            finishReason = part.finishReason;
            continue;
          }
          if (part.type !== "text-delta") continue;
          const split = thinkSplitter.push(part.textDelta);
          if (split.thinking) {
            flushText();
            pendingThinking += split.thinking;
            if (pendingThinking.length >= 256) {
              clearFlushTimer();
              flushThinking();
            } else {
              scheduleFlush();
            }
          }
          if (split.text) {
            fullOutput += split.text;
            flushThinking();
            pendingText += split.text;
            if (pendingText.length >= 256) {
              clearFlushTimer();
              flushText();
            } else {
              scheduleFlush();
            }
          }
        }
        const tail = thinkSplitter.flush();
        if (tail.thinking) pendingThinking += tail.thinking;
        if (tail.text) {
          fullOutput += tail.text;
          pendingText += tail.text;
        }
      } finally {
        flushBuffers();
      }

        // 只输出开场白就停止（未调用任何工具、无实际结论）时，追加引导让模型真正执行并给出完整结果，避免「假完成」
        const introOnlyStop =
          !sawToolCall &&
          toolNames.length > 0 &&
          attempt < maxContinuations &&
          !abortSignal?.aborted &&
          isIntroOnlyOutput(fullOutput);
        if (introOnlyStop) {
          messages.push({ role: "assistant", content: fullOutput });
          messages.push({ role: "user", content: CONTINUATION_NUDGE });
          continue;
        }
        break;
      }

      // 步数/长度耗尽或只有开场白：模型已经做完调查却没有落结论，先做一次「禁用工具的收尾」，
      // 用已捕获的工具调用记录补出交付物；收尾后仍无内容则显式失败，绝不伪装成完成。
      let assessment = assessNodeOutput(fullOutput, { finishReason });
      if (!assessment.ok && !abortSignal?.aborted) {
        const finalized = await this.finalizeNodeOutput({
          taskId,
          node,
          expert,
          systemPrompt,
          promptWithContext,
          partialOutput: fullOutput,
          transcript: buildToolTranscript(toolTranscript),
          modelSelection,
          abortSignal
        });
        if (finalized.trim()) {
          fullOutput = `${fullOutput.trim()}\n\n${finalized.trim()}`.trim();
          // 以「收尾产出」单独判定：拼接后仍以上一句开场白开头，长度短时会被误判为空转。
          assessment = assessNodeOutput(finalized);
        }
      }
      if (!assessment.ok) {
        node.status = "failed";
        node.output = fullOutput;
        node.error = describeNodeOutputProblem(assessment.problem ?? "empty");
        this.emitNodeStatus(
          taskId,
          node,
          `\n❌ [节点未完成 ${node.id}] ${describeNodeOutputProblem(assessment.problem ?? "empty")}；本轮不作成功处理。\n`
        );
        return;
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

  /**
   * 收尾补救：节点在工具步数上限内跑完调查、却没写结论时，用一次「禁用工具」的调用，
   * 把已捕获的工具调用记录喂回模型，逼它产出交付物。失败不抛错，交给上层统一判空。
   */
  private async finalizeNodeOutput(params: {
    taskId: string;
    node: RuntimeDagNode;
    expert: ExpertConfig;
    systemPrompt: string;
    promptWithContext: string;
    partialOutput: string;
    transcript: string;
    modelSelection?: TaskModelSelection;
    abortSignal?: AbortSignal;
  }): Promise<string> {
    const { taskId, node, expert, systemPrompt, promptWithContext, partialOutput, transcript, modelSelection, abortSignal } = params;
    this.emitNodeStatus(taskId, node, `\n🩹 [节点收尾 ${node.id}] 已触达步数/长度上限，正在基于工具记录补写交付物…\n`);
    let text = "";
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
        endpointId: modelSelection?.strict === false ? undefined : modelSelection?.endpointId,
        actualModelName: modelSelection?.strict === false ? undefined : modelSelection?.actualModelName,
        source: modelSelection?.source,
        temperature: expert.modelPreference.temperature,
        system: `${systemPrompt}\n\n【收尾模式】本轮禁止调用任何工具，只输出最终交付物。`,
        messages: [
          { role: "user", content: promptWithContext },
          { role: "assistant", content: partialOutput.trim() || "（已执行工具调用，但还没有输出结论）" },
          {
            role: "user",
            content: `【已完成工具调用记录（自动摘录，按时间顺序，可能被截断）】\n${transcript || "(无工具调用记录)"}\n\n${FINALIZE_NUDGE}`
          }
        ],
        maxSteps: 1,
        abortSignal
      });
      let pendingText = "";
      let pendingThinking = "";
      let flushTimer: NodeJS.Timeout | null = null;
      const splitter = new ThinkStreamSplitter();
      const flush = () => {
        if (flushTimer) {
          clearTimeout(flushTimer);
          flushTimer = null;
        }
        if (pendingThinking) {
          this.hooks.broadcast({
            type: "dag.node_update",
            taskId,
            nodeId: node.id,
            expertId: expert.id,
            title: node.title,
            status: "running",
            thinkingChunk: pendingThinking
          });
          pendingThinking = "";
        }
        if (pendingText) {
          this.hooks.broadcast({
            type: "dag.node_update",
            taskId,
            nodeId: node.id,
            expertId: expert.id,
            title: node.title,
            status: "running",
            chunkKind: "text",
            outputChunk: pendingText
          });
          pendingText = "";
        }
      };
      try {
        for await (const part of stream.fullStream) {
          if (part.type === "error") {
            throw part.error instanceof Error ? part.error : new Error(String(part.error));
          }
          if (part.type === "reasoning" && "textDelta" in part && typeof part.textDelta === "string") {
            pendingThinking += part.textDelta;
          } else if (part.type === "text-delta") {
            const split = splitter.push(part.textDelta);
            if (split.thinking) pendingThinking += split.thinking;
            if (split.text) {
              text += split.text;
              pendingText += split.text;
            }
          }
          if (pendingThinking.length + pendingText.length >= 256 && !flushTimer) {
            flushTimer = setTimeout(flush, 50);
          }
        }
        const tail = splitter.flush();
        if (tail.thinking) pendingThinking += tail.thinking;
        if (tail.text) {
          text += tail.text;
          pendingText += tail.text;
        }
      } finally {
        flush();
      }
    } catch (err) {
      this.emitNodeStatus(taskId, node, `\n⚠️ [节点收尾失败 ${node.id}] ${String(err)}\n`);
      return text;
    }
    return text;
  }

  private spawnAutoFixLoop(
    taskId: string,
    failedNode: RuntimeDagNode,
    errorDetail: string,
    nodeMap: Map<string, RuntimeDagNode>
  ) {
    // 禁止对修复节点/复测节点本身再次套娃触发自动修复
    if (failedNode.id.startsWith("fix_") || failedNode.id.startsWith("reverify")) {
      return;
    }
    // 模型调用 / 鉴权 / 网络 / 配额异常不是代码缺陷，不应派发代码修复节点
    if (!failedNode.isVerificationStep && /(API|401|403|404|429|500|502|503|timeout|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|rate.?limit|quota|unauthorized|model.*not|没有可用模型|未配置模型)/i.test(errorDetail)) {
      return;
    }
    // 工具执行 / 越权 / 审批 / 沙箱拦截同样不是代码缺陷：派「修复节点」只会换个模型再撞一次墙，
    // 还会把一次可解释的失败放大成多节点连环失败。直接保留失败原因给用户看。
    if (!failedNode.isVerificationStep && /(AI_ToolExecutionError|Error executing tool|工具参数|未知的根目录|拒绝访问|越权|Security|sandbox|沙箱|审批|批准|approval|permission denied)/i.test(errorDetail)) {
      return;
    }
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

    const originalExpert = failedNode.expertId === DEFAULT_GENERAL_EXPERT_ID
      ? GENERAL_ASSISTANT_EXPERT
      : expertRegistry.getExpert(failedNode.expertId);
    const autoExperts = typeof expertRegistry.listAutoRoutableExperts === "function"
      ? expertRegistry.listAutoRoutableExperts()
      : expertRegistry.listExperts().filter((expert) => expert.invocationMode === "auto");
    const fixCandidates = autoExperts.filter((expert) => hasCapability(expert, "code"));
    const fixerExpert =
      (originalExpert && hasCapability(originalExpert, "code") ? originalExpert : undefined)
      ?? rankExperts(fixCandidates, `修复 ${failedNode.title} ${errorDetail.slice(-1000)}`, 1)[0]?.expert
      ?? fixCandidates[0]
      ?? GENERAL_ASSISTANT_EXPERT;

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
      chunkKind: "status",
      outputChunk: chunk
    });
  }
}
