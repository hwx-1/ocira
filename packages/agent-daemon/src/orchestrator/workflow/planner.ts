import { DEFAULT_GENERAL_EXPERT_ID, DagExecutionPlanSchema } from "@myagent/protocol-sdk";
import type { RetryListener } from "../../model-pool/model-retry.js";
import type { ContextSource } from "../../context/sources.js";
import {
  EXECUTION_GUIDE,
  INTERACTIVE_CLARIFICATION_CONSTRAINT,
  isDirectTask,
  resolveTurnIntent,
  type TaskTurnIntent
} from "../prompt-intent.js";
import type { TaskModelSelection } from "../agent/contracts.js";
import { NO_DELEGATION } from "../step-controls.js";
import type { DagEngineHooks } from "./contracts.js";
import type { WorkflowServices } from "./services.js";
import { describeRoots, GENERAL_ASSISTANT_EXPERT } from "./expert-prompts.js";

export async function planDag(
  host: { services: WorkflowServices; hooks: DagEngineHooks },
  taskId: string,
  userPrompt: string,
  workspaceRoot: string,
  forcedExpertId?: string,
  modelSelection?: TaskModelSelection,
  abortSignal?: AbortSignal,
  extraRoots: string[] = [],
  intent: TaskTurnIntent = resolveTurnIntent(userPrompt, userPrompt),
  onRetry?: RetryListener,
  onStructuredPlan?: () => void,
  round = 1,
  memoryContext: readonly ContextSource[] = [],
  groupHandoff?: ReturnType<WorkflowServices["handoff"]>,
  groupBotPrompt = ""
) {
  // Explicit interviews and answers to a concrete implementation proposal each need one owner.
  // Re-planning the latter from historical questions can turn the answer back into a questionnaire.
  if (intent === "clarify" || intent === "resume_edit") {
    if (forcedExpertId && !host.services.experts.getExpert(forcedExpertId)) {
      throw new Error(`指定的专家不存在或已停用: ${forcedExpertId}`);
    }
    const ask = intent === "clarify";
    return {
      goalSummary: ask ? "核实事实，列出待确认的问题" : "按已确认的方案完成修改并验证",
      nodes: [
        {
          id: "step_1",
          title: ask ? "向用户提问（本轮问题清单）" : "落实已确认的修改并验证",
          expertId: forcedExpertId ?? DEFAULT_GENERAL_EXPERT_ID,
          instruction: ask
            ? `${userPrompt}\n\n${INTERACTIVE_CLARIFICATION_CONSTRAINT}`
            : `${userPrompt}\n\n用户已确认此前方案。根据本轮答复完成相应实现并运行针对性检查，报告实际改动和验证结果。不要重新发起访谈或扩大修改范围。`,
          dependsOn: [],
          isVerificationStep: false
        }
      ]
    };
  }

  if (forcedExpertId) {
    const forcedExpert = host.services.experts.getExpert(forcedExpertId);
    if (!forcedExpert) {
      throw new Error(`指定的专家不存在或已停用: ${forcedExpertId}`);
    }
    const task = host.services.tasks.getTask(taskId);
    const bot = task?.botId ? host.services.tasks.getBot(task.botId) : undefined;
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

  // Route on the current user instruction, not injected code, memory or old turns.
  // Reuse the existing single-owner executor; approval, tool and evidence checks
  // remain downstream of planning, in both modes.
  const taskRecord = host.services.tasks.getTask(taskId);
  const orchestratorMode = (process.env.MYAGENT_ORCHESTRATOR_MODE ?? "").trim().toLowerCase();
  const rawPrompt = host.services.tasks.getTaskRound?.(taskId, round)?.rawPrompt ?? userPrompt;
  const direct = (!orchestratorMode || orchestratorMode === "auto") &&
    !taskRecord?.untrustedEvent && !taskRecord?.groupId && extraRoots.length === 0 &&
    !userPrompt.includes("【用户通过 / 显式召唤的 Skill") &&
    isDirectTask(rawPrompt, intent);
  // When the user explicitly asks to delegate, the live coordinator already
  // owns decomposition. In Auto, skip a second model-generated DAG before
  // the same agent.create / publish sequence. Explicit DAG and approvals win.
  const nativeDelegation = (!orchestratorMode || orchestratorMode === "auto")
    && !taskRecord?.untrustedEvent && !taskRecord?.groupId && !taskRecord?.workerId
    && !taskRecord?.parentTaskId && !taskRecord?.botId && !host.hooks.getRunContract?.(taskId)
    && !userPrompt.includes("【用户通过 / 显式召唤的 Skill")
    && !/^(?:如何|怎么|为什么|请问|how\b|why\b|what\b)/iu.test(rawPrompt.trim())
    && !NO_DELEGATION.test(rawPrompt)
    && /(?:并行分工|多智能体协作|(?:派发|交给|分配给|启动|创建|调用).{0,18}(?:子智能体|子\s*agent)|\b(?:delegate|spawn subagents)\b)/iu.test(rawPrompt);
  const needsStructuredDag = Boolean(taskRecord?.requirePlanApproval) || (orchestratorMode !== "single" && !direct && !nativeDelegation);
  if (!needsStructuredDag) {
    const autoExperts = typeof host.services.experts.listAutoRoutableExperts === "function"
      ? host.services.experts.listAutoRoutableExperts()
      : host.services.experts.listExperts().filter((expert) => expert.invocationMode === "auto");
    const topMatch = autoExperts.length > 0 ? host.services.rankExperts(autoExperts, rawPrompt, 1)[0] : undefined;
    const selectedExpertId = !nativeDelegation && topMatch && topMatch.score > 0 ? topMatch.expert.id : DEFAULT_GENERAL_EXPERT_ID;
    const title = intent === "edit" ? "分析需求并完成修改与验证" : "处理当前任务";
    const goalSummary = intent === "edit" ? "核实代码现状、落实修改并运行验证" : "围绕用户目标直接分析并处理任务";
    return {
      goalSummary,
      nodes: [
        {
          id: "step_1",
          title,
          expertId: selectedExpertId,
          instruction: userPrompt,
          dependsOn: [],
          isVerificationStep: false
        }
      ]
    };
  }

  const autoExperts = typeof host.services.experts.listAutoRoutableExperts === "function"
    ? host.services.experts.listAutoRoutableExperts()
    : host.services.experts.listExperts().filter((expert) => expert.invocationMode === "auto");

  onStructuredPlan?.();
  const plannerDirectives = [
    EXECUTION_GUIDE,
    "节点 id 按 step_1、step_2 顺序编号，dependsOn 引用对应编号。",
    "仅在并行拆分子任务时为互不重叠的写节点声明 writePaths（主项目相对路径）；单步节点、需要运行终端命令的节点、以及 isVerificationStep=true 的验证节点必须省略 writePaths（严禁填 []）。",
    intent === "edit" ? "本轮要求修改项目。计划必须包含实际实现和验证，不能只安排调研或问题清单。" : "",
    host.services.directives()
  ].filter(Boolean).join("\n");
  let plannerSystem: string;

  if (autoExperts.length === 0) {
    // 默认零侵入：用户未选择专家且没有开启自动路由专家时，不注入专家库，按标准通用模式拆解执行。
    plannerSystem = `你是一个高级任务规划器（Planner，对齐 Codex 单回合端到端工作流）。
你的职责是将用户需求拆解为精简的执行步骤图（DAG），由默认通用助手（expertId 固定填 "${DEFAULT_GENERAL_EXPERT_ID}"）完成。

【拆解规则】
1. 所有节点的 expertId 必须严格填 "${DEFAULT_GENERAL_EXPERT_ID}"。
2. 优先使用 1 个端到端节点（阅读代码 → 修改实现 → 运行针对性检查与修复），不要把单人可连续完成的修复或功能机械拆成“先调研再修改再独立验证”的串行多节点。
3. 仅当存在真正可并发的独立子模块时才拆分为多个节点（设置相同 dependsOn 并行）。只有多个并行实现节点需要事后集成验收，或用户明确要求独立复核时，才追加 1 个验证节点（设 isVerificationStep: true，且严禁填写 writePaths）；纯问答、文档或分析任务不追加验证节点。
4. 节点 instruction 必须自包含，写清交付物、范围与验收标准。
5. 子任务数量通常为 1-3 个节点（最多 5 个）。
6. ${plannerDirectives}`;
  } else {
    const rankedExperts = host.services.rankExperts(autoExperts, userPrompt, Math.max(8, autoExperts.length));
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
1. 单一目标的排障、修复或功能开发优先合并为 1 个端到端节点（读代码 → 改代码 → 自测验证），避免机械拆成串行三段。
2. 仅在存在真正独立的并行子模块或跨专业角色分工时再拆分（相互独立的子任务设相同 dependsOn 并发执行）。只有多个并行编码节点需要事后集成验收，或用户明确要求独立复核时，才追加验证节点（设 isVerificationStep: true，且必须省略 writePaths）。纯文档、分析或调研任务不要追加验证节点。
3. expertId 必须严格匹配上述目录中的 ID；节点 instruction 必须自包含，写清交付物、范围与验收标准。
4. 需要读写代码的节点必须选择具备 code 能力的角色；需要运行命令的节点必须具备 terminal 能力，且严禁给验证节点或命令节点填 writePaths。
5. 子任务数量保持必要且精简，通常 1-3 个节点（最多 5 个）；无需专家特化时直接使用 "${DEFAULT_GENERAL_EXPERT_ID}"。
6. ${plannerDirectives}`;
  }

  const { object: plan } = await host.services.models.generateStructuredWithFallback({
    traceId: taskId,
    expertId: "system-orchestrator",
    tier: "reasoning",
    preferredModelId: modelSelection?.preferredModelId,
    reasoningEffort: modelSelection?.reasoningEffort,
    logicalModelId: modelSelection?.logicalModelId,
    strict: modelSelection?.strict,
    // Auto 的首选端点只用于展示/首轮选择，故障时允许模型池重新解析 fallback。
    endpointId: modelSelection?.strict === false ? undefined : modelSelection?.endpointId,
    actualModelName: modelSelection?.strict === false ? undefined : modelSelection?.actualModelName,
    source: modelSelection?.source,
    abortSignal,
    onRetry,
    schema: DagExecutionPlanSchema,
    ...(groupHandoff ? { groupHandoff } : {}),
    system: [plannerSystem, groupBotPrompt].filter(Boolean).join("\n\n"),
    contextSources: memoryContext,
    prompt: [describeRoots(workspaceRoot, extraRoots), host.hooks.getResumeContext?.(taskId, round),
      "用户需求: " + userPrompt].filter(Boolean).join("\n")
  });

  return plan;
}

export type PlanArguments = Parameters<typeof planDag> extends [unknown, ...infer Args] ? Args : never;
