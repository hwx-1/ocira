import { InvalidStructure } from "../../model-pool/gateway/structured-contract.js";
import { DEFAULT_GENERAL_EXPERT_ID, simplifyTaskTitle, type DagExecutionPlan } from "@myagent/protocol-sdk";
import { planContract, plannerResponse, planningBoundary, planningInput } from "./plan-contract.js";
import type { RetryListener } from "../../model-pool/model-retry.js";
import type { ContextSource } from "../../context/sources.js";
import {
  analyzeTurnIntent,
  decideOrchestration,
  INTERACTIVE_CLARIFICATION_CONSTRAINT,
  resolveTurnIntent,
  type TaskTurnIntent
} from "../prompt-intent.js";
import type { TaskModelSelection } from "../agent/contracts.js";
import type { DagEngineHooks } from "./contracts.js";
import type { WorkflowServices } from "./services.js";
import { describeRoots, GENERAL_ASSISTANT_EXPERT } from "./expert-prompts.js";
import { freshSessionCondition, operationVerification, singleTerminalCommand, standaloneNodeProbe } from "../../intent/terminal-request.js";
import { isValidationCommand } from "../dependency-handoff.js";
import { sessionVersionTarget } from "../operation-evidence.js";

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
  onStructuredPlan?: (fallback?: boolean) => void,
  round = 1,
  memoryContext: readonly ContextSource[] = [],
  groupHandoff?: ReturnType<WorkflowServices["handoff"]>,
  groupBotPrompt = ""
): Promise<DagExecutionPlan> {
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

  const taskRecord = host.services.tasks.getTask(taskId);
  const roundRecord = host.services.tasks.getTaskRound?.(taskId, round);
  const rawPrompt = roundRecord?.rawPrompt ?? userPrompt;
  const autoExperts = typeof host.services.experts.listAutoRoutableExperts === "function"
    ? host.services.experts.listAutoRoutableExperts()
    : host.services.experts.listExperts().filter((expert) => expert.invocationMode === "auto");

  const routing = {
    orchestratorMode: process.env.MYAGENT_ORCHESTRATOR_MODE,
    autoWorkflow: roundRecord?.autoWorkflow,
    requirePlanApproval: Boolean(taskRecord?.requirePlanApproval),
    untrustedEvent: Boolean(taskRecord?.untrustedEvent),
    groupId: taskRecord?.groupId,
    workerId: taskRecord?.workerId,
    parentTaskId: taskRecord?.parentTaskId,
    botId: taskRecord?.botId,
    forcedExpertId,
    hasRunContract: Boolean(host.hooks.getRunContract?.(taskId)),
    extraRootsCount: extraRoots.length,
    autoExpertsCount: autoExperts.length,
    disableDocumentOutput: roundRecord?.disableDocumentOutput
  };
  const skillBlock = round === 1 ? userPrompt : "";
  const analysis = analyzeTurnIntent({ prompt: rawPrompt, skillBlock, mode: roundRecord?.turnMode, orchestration: routing });
  const decision = intent === analysis.intent ? analysis.orchestration
    : decideOrchestration(rawPrompt, intent, analysis.mode, analysis.constraints, routing, skillBlock);
  if (forcedExpertId && !host.services.experts.getExpert(forcedExpertId)) {
    throw new Error(`指定的专家不存在或已停用: ${forcedExpertId}`);
  }
  const direct = (): DagExecutionPlan => {
    const match = !forcedExpertId && decision.strategy !== "native_swarm" && autoExperts.length
      ? host.services.rankExperts(autoExperts, rawPrompt, 1)[0] : undefined;
    const expertId = forcedExpertId ?? (match && match.score > 0 ? match.expert.id : DEFAULT_GENERAL_EXPERT_ID);
    const title = simplifyTaskTitle(roundRecord?.rawPrompt ?? (round === 1 ? taskRecord?.prompt : "") ?? "", 36)
      || (intent === "edit" ? "完成修改并验证" : "分析任务要求");
    const terminalAllowed = routing.autoWorkflow && !routing.groupId && !routing.workerId && !routing.parentTaskId &&
      !routing.untrustedEvent && !forcedExpertId && intent === "default" && !analysis.constraints.noTools &&
      !analysis.constraints.noTerminal;
    const command = terminalAllowed && singleTerminalCommand(rawPrompt);
    const code = !!command && isValidationCommand(command);
    const operation = !!command && !code && operationVerification(rawPrompt, "operation") ||
      !!terminalAllowed && standaloneNodeProbe(rawPrompt);
    const condition = command && operation && freshSessionCondition(rawPrompt);
    if (condition) {
      const session = /非交互|non[- ]?interactive/iu.test(condition) ? "非交互登录" : "交互";
      const target = sessionVersionTarget(condition);
      return { goalSummary: title, nodes: [
        { id: "step_1", title: "执行请求的设置", expertId, instruction: "执行 " + command,
          dependsOn: [], isVerificationStep: true, verificationKind: "operation" },
        { id: "step_2", title: "核对新会话中的实际结果", expertId, dependsOn: ["step_1"],
          instruction: "在新会话中只读核验以下预期，用当前默认 shell 新开" + session + "会话直接查询实际值。只需核验一次，不重复设置或追加无关检查。" +
            (/^nvm alias default\s/u.test(command) || target && /\bnode(?:\.js)?\b/iu.test(condition)
              ? "验证 Node 默认版本，直接查询 node -v。"
              : target && /^\.\/[\w./-]+$/u.test(command)
                ? "先用 fs_readFile 读取已执行的脚本 " + command + "，仅用它识别被设置的目标程序。核对该程序的版本，不查询 shell 自身的版本或环境变量。若目标仍不明确，请向用户询问，不猜测。"
                : "") + condition,
          isVerificationStep: true, verificationKind: "operation" }
      ] };
    }
    return { goalSummary: title, nodes: [
      { id: "step_1", title, expertId, instruction: userPrompt, dependsOn: [], isVerificationStep: code || operation,
        ...(operation && { verificationKind: "operation" as const }), ...(code && { verificationKind: "code" as const }) }
    ] };
  };
  if (decision.strategy !== "structured_dag") return direct();

  onStructuredPlan?.();
  const plannerDirectives = [
    "节点 id 按 step_1、step_2 顺序编号，dependsOn 引用对应编号。",
    "仅为互不重叠的并行写节点声明非空 writePaths（主项目相对路径）。需终端或浏览器的节点必须省略 writePaths。仅阅读源码或差异的静态审查填 writePaths: []。",
    "查证最新资料、阅读链接、预览本地页面时使用具备 browser 能力的角色。纯浏览请求由一个步骤完成，不创建或修改项目文件。",
    "若将多条文献/资料核验拆成并行分支，所有并行分支的 instruction 必须约定一致的核验与公开回退口径（如主站遇人机验证/登录拦截时立即改用 browser_search 检索公开期刊官网、镜像或学术索引，避免部分分支空手返回），并要求完整输出每条的编号、来源 URL、逐字段核对结论与风险项供最终汇总节点消费。",
    intent === "edit" ? "本轮要求修改项目。计划必须包含实际实现和验证，不能只安排调研或问题清单。" : "",
    host.services.directives()
  ].filter(Boolean).join("\n");
  let plannerSystem: string;

  if (autoExperts.length === 0 || forcedExpertId) {
    const owner = forcedExpertId ?? DEFAULT_GENERAL_EXPERT_ID;
    plannerSystem = `你是任务规划器。所有步骤由同一位助手执行，expertId 必须填 "${owner}"。`;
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
expertId 必须匹配目录。写代码需要 code 能力，运行命令需要 terminal 能力。`;
  }

  const textOnly = routing.autoWorkflow && analysis.constraints.noTools && intent === "default"
    && !analysis.deliverables.workspaceWrite && !routing.requirePlanApproval && !routing.untrustedEvent && !routing.groupId;
  const steps = routing.autoWorkflow ? [
    "为桌面执行视图生成可直接调度的工作流。单一目标优先用 1 步，完成操作并在同一步核对结果。仅有独立交付物或确需分阶段时拆为多步（最多 8 个）。",
    "每步用简短的动词和具体对象命名。instruction 写清本步要做的动作、输入、范围、交给下游的结果和完成条件。禁止用笼统的整轮标题、虚构路径、工具或执行结果。",
    "dependsOn 只填写缺少其结果就无法安全执行的直接前置步骤，不要仅因展示顺序添加依赖。独立分支并行，最后合并成一个交付节点，汇总各分支的实际结果。不得将同一次有副作用的操作分给多步。",
    "仅查阅项目文件的步骤明确写只读并填 writePaths: []。调用 MCP、浏览器或终端的步骤省略 writePaths。独立验收才标记 isVerificationStep: true。代码测试和构建标 verificationKind: code，静态审查标 static，命令执行或环境验收标 operation。禁止要求重复安装、写入或发送来证明上一步完成。",
    "内容核对、计算、写报告和汇总交付的 isVerificationStep 一律为 false。指令描述操作和验收标准，不能提前写出计算结果或代替执行者完成报告。",
    ...(textOnly ? ["本轮用户禁止调用任何工具。每个节点仅处理已提供的文本，省略 writePaths，isVerificationStep 必须为 false。"] : [])
  ] : [
    "按实际交付物拆解。单一目标用一个端到端步骤。仅独立模块或跨专业协作才拆分，通常 1–3 步，最多 5 步。",
    "相互独立的节点可并行。多分支集成验收或独立复核可设 isVerificationStep: true。问答、文档或调研不追加代码验证步骤。",
    "每个节点的 instruction 自包含，写清交付物、范围与验收标准。"
  ];
  plannerSystem = [plannerSystem, ...steps, "缺少外部前提时交付已有诊断，等待用户在本机处理。不得将汇总放在必须安装或修复成功才能运行的步骤之后。", plannerDirectives].join("\n");

  const generate = () => host.services.models.generateStructuredWithFallback({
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
    schema: plannerResponse,
    contract: planContract,
    ...(groupHandoff ? { groupHandoff } : {}),
    system: [plannerSystem, groupBotPrompt, planningBoundary].filter(Boolean).join("\n\n"),
    contextSources: memoryContext,
    prompt: planningInput(userPrompt, describeRoots(workspaceRoot, extraRoots), host.hooks.getResumeContext?.(taskId, round))
  });

  try {
    const { object } = await generate();
    const plan = plannerResponse.parse(object);
    // A text-only report is not a workspace check. Some models mark the
    // last aggregation as verification merely because it concludes the plan.
    // Never weaken execution evidence for code, commands or static audits.
    if (textOnly && !plan.nodes.some(n => n.writePaths?.length)) {
      for (const node of plan.nodes) {
        if (!/(?:代码|终端|命令|脚本|测试|编译|构建|静态审|静态核|审计|\b(?:test|build|lint|compile|audit|typecheck)\b)/iu
          .test([rawPrompt, node.title, node.instruction].join("\n"))) node.isVerificationStep = false;
      }
    }
    // Even a model returning a valid but different role cannot override a pin.
    if (forcedExpertId) for (const node of plan.nodes) node.expertId = forcedExpertId;
    return plan;
  } catch (error) {
    abortSignal?.throwIfAborted();
    const errName = error instanceof Error ? error.name : "";
    const isSchemaError = error instanceof InvalidStructure
      || errName === "AI_NoObjectGeneratedError"
      || errName === "AI_TypeValidationError"
      || errName === "ZodError";
    // Degrade cleanly to single-agent loop whenever an optional structured plan fails
    // schema validation, while never weakening explicit Plan Mode or security boundaries.
    const canDegrade = !routing.requirePlanApproval
      && !routing.untrustedEvent
      && !routing.groupId
      && decision.reason !== "explicit_plan_mode"
      && decision.reason !== "scoped_boundary";
    if (!isSchemaError || !canDegrade) throw error;
    onStructuredPlan?.(true);
    return direct();
  }
}

export type PlanArguments = Parameters<typeof planDag> extends [unknown, ...infer Args] ? Args : never;
