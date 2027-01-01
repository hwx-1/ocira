/**
 * Unified Codex-aligned Turn Intent Engine.
 *
 * Computes one immutable TurnIntentSnapshot per user turn from:
 * 1. Explicit protocol signals (collaboration mode, summoned skills, inputReply,
 *    plan approval, forced expert, prior turn status).
 * 2. Sanitized current user text (never retrieved memory, history prose, or pasted code).
 *
 * All downstream subsystems (planner, ToolPolicy, tool-profile, Governor,
 * workspace evidence gate, document delivery, and model reasoning-effort selection)
 * consume this single source of truth instead of re-parsing raw text inconsistently.
 */

import type { ExplicitReasoningEffort, TurnCollaborationMode } from "@myagent/protocol-sdk";
import { planDocuments, type DocumentPlan } from "../documents/document-intent.js";
import { hasExplicitWorkspaceFileTarget } from "../orchestrator/delivery-contract.js";
import { isComputerRequest } from "../orchestrator/computer-guidance.js";
import { analyzeConstraints, type TurnConstraints } from "./constraints.js";
import { sanitizeUserTurn } from "./sanitize.js";
import { singleTerminalCommand, standaloneNodeProbe } from "./terminal-request.js";

export type TaskTurnIntent = "default" | "clarify" | "edit" | "resume_edit";
export type OrchestrationStrategy = "single_loop" | "native_swarm" | "structured_dag";
export type IntentComplexity = "low" | "medium" | "high";

export interface TurnIntentInput {
  /** Clean current-round user prompt. */
  prompt: string;
  /** Optional explicit summoned skill block for this turn only. */
  skillBlock?: string;
  /** Prior real user messages in the same task (never assistant prose). */
  previousInputs?: readonly string[];
  /** Explicit collaboration mode chosen by UI / protocol (Codex-aligned). */
  mode?: TurnCollaborationMode;
  /** Status of the immediately preceding round, if known. */
  priorStatus?: "completed" | "waiting_input" | "failed" | "cancelled";
  /** True when this turn was submitted via the structured user.ask reply card. */
  explicitInputReply?: boolean;
  /** Optional orchestration context for deciding single_loop vs native_swarm vs structured_dag. */
  orchestration?: {
    orchestratorMode?: string;
    autoWorkflow?: boolean;
    requirePlanApproval?: boolean;
    untrustedEvent?: boolean;
    groupId?: string | null;
    workerId?: string | null;
    parentTaskId?: string | null;
    botId?: string | null;
    forcedExpertId?: string;
    hasRunContract?: boolean;
    extraRootsCount?: number;
    autoExpertsCount?: number;
    disableDocumentOutput?: boolean;
  };
}

export interface TurnIntentSnapshot {
  intent: TaskTurnIntent;
  mode: TurnCollaborationMode;
  constraints: TurnConstraints;
  deliverables: {
    workspaceWrite: boolean;
    explicitWorkspaceTarget: boolean;
    documentPlan?: DocumentPlan;
    computerUse: boolean;
  };
  orchestration: {
    strategy: OrchestrationStrategy;
    explicitDelegation: boolean;
    directEligible: boolean;
    reason: string;
  };
  complexity: IntentComplexity;
  /** Advisory reasoning effort when the user has not locked a specific effort. */
  recommendedEffort: Extract<ExplicitReasoningEffort, "low" | "medium" | "high">;
}

const SUMMONED_SKILL_HEADER = "【用户通过 / 显式召唤的 Skill";

export function isInteractiveClarificationPrompt(skillBlock: string): boolean {
  if (!skillBlock.trimStart().startsWith(SUMMONED_SKILL_HEADER)) return false;
  const spec = skillBlock.split(/【(?:任务指令|初始需求|本轮新指令)/, 1)[0];
  // 普通技能也可能提到 ask the user（例如遇到危险操作先确认），不能据此禁止整个任务执行。
  return /^### Skill: \/(?:grill-me|grilling)(?:[（\s]|$)|\binterview the user\b|\bwait for the user['’]s answers?\b|等待用户回答|(?:访谈|盘问)用户/im.test(spec);
}

const PROPOSAL_NOUN_RE = /(?:修改|修复|实现|重构|优化|改造|改动|补丁)(?:建议|方案|思路|计划|报告|清单|说明)/g;
/** Diagnostic phrasing like "解决我对报错的疑惑/疑问" is informational, not a code edit. */
const EPISTEMIC_OBJECT_RE = /(?:解决|消除|解答)[^，。；;\n]{0,16}(?:疑惑|疑问|困惑|问题的原因|为什么)/gu;

const EDIT_ACTION_RE = /(修改|修复|修好|修一下|实现|重构|新增|新建|创建|编写|完善|改造|解决|优化|更新|调整|调成|调为|调小|调大|调紧凑|挪到|移到|改成|改为|改代码|写代码|打通|落地|删除|移除|去掉|替换|\b(?:fix|implement|refactor|patch|modify|edit|build|add|update|create|replace|delete|move|adjust)\b)/i;
const EDIT_SCOPE_RE = /(代码|源码|程序|项目|工程|仓库|功能|组件|按钮|导航栏?|侧边栏|顶栏|底栏|样式|颜色|字体|间距|界面|页面|布局|弹窗|接口|记忆|菜单|面板|列表|架构|逻辑|链路|工具|模型|配置|设置|报错|错误|异常|问题|脚本|测试|bug|error|code|software|project|repo|feature|component|app|application|memory|tool|panel|modal|style|button|navbar|sidebar|layout|config|script|test)/i;

/** Explicit delegation phrasing (a task merely mentioning "Agent" or "AGENTS.md" is NOT delegation). */
export const EXPLICIT_DELEGATION_RE = /(?:并行分工|并行派发|派发子任务|多智能体协作|(?:派发|交给|分配给|启动|创建|调用|使用|安排|让|请|用).{0,18}(?:子智能体|子\s*agent|智能体团队)|(?:子智能体|子\s*agent).{0,12}(?:分工|并行|协作)|\b(?:delegate|spawn subagents?|parallel agents?)\b)/iu;

const COMPLEX_SIGNALS_RE = /[\n；;、]|\b(?:multiple|all|entire|restructure|migrate|deploy|release(?!\s+(?:date|time)s?\b)|commit|push|agent[s]?|parallel|plan|audit|refactor|architecture)\b|(?:两件|多[个项步端]|全部|所有|整个|全[局面]|整体|先.+再|然后|以及|同时|分别|并[且行发]|协[同作]|分工|规划|计划|重构|迁移|部署|发布(?!日期|时间)|提交|推送|审计|安全|鉴权|权限|删除|底层)/iu;

const SIMPLE_QA_LEAD_RE = /^(?:解释|说明|分析一下|查看|查找|找出|列出|概括|总结|翻译|怎么|为什么|如何|什么是|请问|what\b|why\b|how\b|explain\b|show\b|list\b|find\b|summari[sz]e\b|describe\b|translate\b)/iu;

/**
 * Conservative evidence requirement for workspace mutations.
 * Always operates on sanitized current-turn text (never pasted code/quotes or history).
 */
export function requiresWorkspaceChangeEvidence(prompt: string): boolean {
  const sanitized = sanitizeUserTurn(prompt);
  if (sanitized.isInlineEdit) {
    const c = analyzeConstraints(prompt);
    return Boolean(sanitized.text && !c.noWrite && !c.questionOnly);
  }
  if (isInteractiveClarificationPrompt(prompt)) return false;
  const constraints = analyzeConstraints(prompt);
  if (constraints.noWrite || constraints.readOnly || constraints.questionOnly || constraints.diagnosisOnly) {
    return false;
  }
  if (hasExplicitWorkspaceFileTarget(sanitized.text)) return true;
  // 剥离“修复建议 / 补丁方案”以及“解决疑惑”等非变更短语，避免纯诊断/提问误判为必须改文件。
  const request = sanitized.text.replace(PROPOSAL_NOUN_RE, "").replace(EPISTEMIC_OBJECT_RE, "");
  const normalized = request.includes("编写") && planDocuments(request)
    ? request.replace(/编写(?=[^，。；\n]{0,40}(?:文档|说明|指南|手册|报告|方案|纪要|PRD|PDF|Word|PPT|Markdown))/giu, "")
    : request;
  return EDIT_ACTION_RE.test(normalized) && EDIT_SCOPE_RE.test(normalized);
}

const APPROVAL_CLAUSE_RE = /(?:(?:按照?|根据|采纳|用)(?:你的?|上述|上面|这个|这版|方案\s*[A-F1-6一二三])?(?:推荐|建议|方案|默认|说的)?(?:的?方案|选项|办)?(?:来|进行|去)?(?:开始|直接)?(?:动手)?(?:修改|执行|做|实施|实现|改代码|写代码|落地|推荐|吧)?|(?:开始|直接|立即|继续)(?:动手|修改|执行|实施|实现|改代码|写代码|落地|改吧|做吧|干吧)|(?:go\s*ahead|proceed|implement\s*it|do\s*it|lgtm|sounds\s*good|yes\s*proceed|use\s*(?:all|your)?\s*recommendations))/iu;

/**
 * Recognizes a user turn that confirms or answers an earlier proposal/interview.
 * Supports both short confirmations ("全部按推荐") and longer multi-clause
 * confirmations with added constraints (up to 480 chars) as well as structured
 * `user.ask` replies. Never infers permission from assistant prose.
 */
export function isDecisionReply(
  input: string,
  options?: { priorStatus?: TurnIntentInput["priorStatus"]; explicitInputReply?: boolean }
): boolean {
  const sanitized = sanitizeUserTurn(input);
  const text = sanitized.text;
  if (!text) return false;
  const constraints = analyzeConstraints(input);
  if (constraints.noWrite || constraints.readOnly || constraints.questionOnly) return false;

  // Structured reply card or direct answer to an active waiting_input interview.
  if (options?.explicitInputReply) return true;
  if (options?.priorStatus === "waiting_input" && text.length <= 600) {
    return true;
  }

  if (text.length <= 160) {
    const compact = text.replace(/[，。！,.!、？?/\s]+/g, "");
    if (/^(?:好的?|行|可以|同意|确认|请|那就|嗯)?(?:全部|全都|都|就|直接)?(?:按照?|根据|采纳|用)(?:你的?|上述|上面|这个|这版)?(?:推荐|建议|方案|默认|说的)?(?:的?方案|选项|办)?(?:来|进行|去)?(?:开始|直接)?(?:动手)?(?:修改|执行|做|实施|实现|改代码|写代码|落地|推荐|吧)?$/.test(compact)
      || (/^(?:请|现在|可以|那就|好的?|行|同意)?(?:直接|继续|立即|马上|赶紧|快)?(?:开始)?(?:动手|干吧)?(?:修改|执行|实施|实现|改代码|写代码|落地|改吧|做吧|吧)?$/.test(compact)
        && compact.length >= 2 && /(?:动手|修改|执行|实施|实现|改代码|写代码|落地|改吧|做吧|干吧)/.test(compact))
      || /^(?:开始动手|继续|继续做|继续执行|动手吧|goahead|proceed|implementit|doit|lgtm|soundsgood|yesproceed|use(?:all|your)?recommendations)$/i.test(compact)
      || /^(?:Q\d+(?:[a-z0-9]+|同意|推荐|选[a-z0-9]+))+$/i.test(compact)
      || /什么时候才?动手(?:改代码|实现|执行|修改)?/.test(compact)) {
      return true;
    }
  }

  // Multi-clause confirmation with extra conditions, e.g.
  // "方案 A 整体不错，但注意兼容旧数据库迁移并把提示文案改成中文，按这个开始做吧"
  if (text.length <= 480) {
    const hasApproval = APPROVAL_CLAUSE_RE.test(text);
    const hasConfirmationCue = /(?:方案\s*[A-F1-6一二三]|按(?:这个|此|上面|上述|你的?)|采纳|同意|可以|没问题|不错|就这样|就这么)/u.test(text)
      && /(?:开始|动手|执行|实现|修改|改吧|做吧|落地|proceed|implement|go\s*ahead)/iu.test(text);
    return hasApproval && hasConfirmationCue;
  }

  return false;
}

/**
 * Strict allow-list for single-scope trivial turns (retained for diagnostics and
 * narrow direct-task classification). Notice that Codex-aligned default Auto mode
 * uses `decideOrchestration()` which defaults to `single_loop` without blind DAGs.
 */
export function isDirectTask(input: string, intent: TaskTurnIntent): boolean {
  const sanitized = sanitizeUserTurn(input);
  const request = sanitized.text;
  if (!request || request.length > 220 || COMPLEX_SIGNALS_RE.test(request) || /\band\b|\bthen\b/i.test(request)) {
    return false;
  }
  if (sanitized.isInlineEdit) return intent === "edit";
  const sentence = request.replace(/^(?:请帮我|请|麻烦|帮我)\s*/u, "");
  if (intent === "edit") {
    // The delivery classifier already recognizes explicit project paths in
    // both languages. A single target stays direct regardless of word order.
    const files = sentence.match(/[\p{L}\p{N}_./+-]+\.[a-z][a-z0-9]{0,10}\b/giu);
    return files?.length === 1 && (hasExplicitWorkspaceFileTarget(sentence) ||
      /^(?:修改|修复|更改|调整|优化|改[为成]|fix\b|edit\b|modify\b|change\b)/iu.test(sentence));
  }
  return intent === "default"
    && !/(?:改动|修复|修改|更改|实现|增加|新增|写入|执行|运行|优化|构建|生成|\b(?:edit|modify|fix|build|run|implement|create|generate|update|write)\b)/iu.test(sentence)
    && SIMPLE_QA_LEAD_RE.test(sentence);
}

// Plan for distinct deliverables, sequencing or broad scope. A request with
// one goal can still take hundreds of actual tool calls in the agent loop.
// Negative constraints and the presence of auto-routable experts are not steps.
function needsWorkflow(text: string, intent: TaskTurnIntent, constraints: TurnConstraints) {
  if (!text || constraints.questionOnly || constraints.diagnosisOnly) return false;
  if (intent === "default" && (singleTerminalCommand(text) || standaloneNodeProbe(text))) return false;
  if (constraints.phasedWrite || /(?:先.{1,60}再|然后|同时|分别|并行|依次|逐项|工作流|拆分|分步骤|两件|多个任务|\b(?:then|workflow|in parallel)\b)/iu.test(text)) return true;
  if (constraints.noTools) return false;
  const combined = /(?:之后|并且|并|再|[，,]|完成后|以及)\s*(?:请|帮我|独立)?(?:调用|连接|配置|执行|排查|生成|搭建|整理|核对|对比|验证|运行|检查|导出|实现|修改|交付|汇总|总结|补上|测试)|\band\s+(?:run|check|verify|build|fix|test|generate|compare|summari[sz]e|implement)\b/iu.test(text);
  if (combined) return true;
  if (intent === "default" && /(?:是什么|什么意思|有什么用|怎么用|如何使用|怎么配置|如何配置|有何区别|有什么区别)[呢吗\s?？。!！]*$|^(?:我想了解|我想知道|请问|请解释|请说明|解释一下|简述|介绍一下|what\b|how\b|why\b|explain\b)/iu.test(text)) return false;
  return COMPLEX_SIGNALS_RE.test(text) || (intent === "edit" && !isDirectTask(text, intent)) ||
    (text.length > 220 && /配置|排查|生成|搭建|整理|核对|验证|检查|实现|修改|执行/iu.test(text));
}

/**
 * Codex-aligned orchestration router:
 * - Default Auto mode runs a single end-to-end agent loop (`single_loop`) so the model
 *   reads real files before deciding edits or spawning subagents (no upfront blind DAG).
 * - Explicit delegation requests route to `native_swarm` (root coordinator with swarm tools).
 * - Desktop workflow turns request an actionable graph without an extra approval gate.
 * - Upfront `structured_dag` is also used for explicit Plan Mode (`plan` / `requirePlanApproval`),
 *   security/multi-root/group boundaries (`untrustedEvent`, `groupId`, `extraRoots`),
 *   opted-in multi-expert routing (`autoExpertsCount > 0`), or explicit `MYAGENT_ORCHESTRATOR_MODE=dag`.
 */
export function decideOrchestration(
  rawPrompt: string,
  intent: TaskTurnIntent,
  mode: TurnCollaborationMode,
  constraints: TurnConstraints,
  ctx: NonNullable<TurnIntentInput["orchestration"]> = {},
  skillBlock = ""
): TurnIntentSnapshot["orchestration"] {
  const sanitized = sanitizeUserTurn(rawPrompt);
  const text = sanitized.text;
  const directEligible = !needsWorkflow(text, intent, constraints);
  const explicitDelegation = !constraints.noDelegation
    && !constraints.questionOnly
    && EXPLICIT_DELEGATION_RE.test(text);

  if (intent === "clarify" || intent === "resume_edit") {
    return { strategy: "single_loop", explicitDelegation: false, directEligible, reason: `intent:${intent}` };
  }
  if (ctx.hasRunContract) {
    return { strategy: "single_loop", explicitDelegation: false, directEligible: false, reason: "run_contract" };
  }

  const envMode = (ctx.orchestratorMode ?? "").trim().toLowerCase();
  // Use the current request only. A pasted log or an earlier long task must not
  // turn a quick question into another workflow. Keep native delegation intact.
  const workflow = ctx.autoWorkflow && envMode !== "single" && (!ctx.workerId || !!ctx.botId) && !ctx.parentTaskId
    && !ctx.groupId && !ctx.untrustedEvent && !sanitized.isInlineEdit && !explicitDelegation
    && !directEligible;
  if (ctx.forcedExpertId && !workflow) {
    return { strategy: "single_loop", explicitDelegation, directEligible, reason: "forced_expert" };
  }
  if (ctx.requirePlanApproval || mode === "plan") {
    return { strategy: "structured_dag", explicitDelegation, directEligible, reason: "explicit_plan_mode" };
  }
  if (envMode === "single") {
    return {
      strategy: explicitDelegation ? "native_swarm" : "single_loop",
      explicitDelegation,
      directEligible,
      reason: "env_single"
    };
  }
  if (ctx.untrustedEvent || ctx.groupId || (ctx.extraRootsCount ?? 0) > 0) {
    return { strategy: "structured_dag", explicitDelegation, directEligible: false, reason: "scoped_boundary" };
  }

  const hasSummonedSkill = skillBlock.includes(SUMMONED_SKILL_HEADER) || rawPrompt.includes(SUMMONED_SKILL_HEADER);
  const eligibleNativeSwarm = explicitDelegation
    && !ctx.workerId && !ctx.parentTaskId && !ctx.botId
    && !hasSummonedSkill;

  if (eligibleNativeSwarm) {
    return { strategy: "native_swarm", explicitDelegation: true, directEligible, reason: "native_swarm_delegation" };
  }
  if (envMode === "dag") {
    return {
      strategy: directEligible ? "single_loop" : "structured_dag",
      explicitDelegation,
      directEligible,
      reason: directEligible ? "dag_direct_fastpath" : "env_dag"
    };
  }
  if ((ctx.autoExpertsCount ?? 0) > 0 && !directEligible) {
    return { strategy: "structured_dag", explicitDelegation, directEligible, reason: "auto_experts_multi_route" };
  }
  if (workflow) return { strategy: "structured_dag", explicitDelegation, directEligible, reason: "desktop_workflow" };
  return { strategy: "single_loop", explicitDelegation, directEligible, reason: "codex_single_loop_default" };
}

function estimateComplexity(
  text: string,
  intent: TaskTurnIntent,
  constraints: TurnConstraints,
  explicitDelegation: boolean,
  hasDocument: boolean
): { complexity: IntentComplexity; recommendedEffort: TurnIntentSnapshot["recommendedEffort"] } {
  if (intent === "clarify") return { complexity: "medium", recommendedEffort: "medium" };
  if (explicitDelegation || constraints.phasedWrite) return { complexity: "high", recommendedEffort: "high" };
  const isComplexText = text.length > 260 || COMPLEX_SIGNALS_RE.test(text);
  if ((intent === "edit" || intent === "resume_edit") && isComplexText) {
    return { complexity: "high", recommendedEffort: "high" };
  }
  if (intent === "edit" || intent === "resume_edit" || hasDocument) {
    return { complexity: "medium", recommendedEffort: "medium" };
  }
  if (isComplexText) {
    return { complexity: "medium", recommendedEffort: "medium" };
  }
  return { complexity: "low", recommendedEffort: "low" };
}

/**
 * Single authoritative analyzer for a user turn.
 * Pure, deterministic, zero daemon/DB singleton dependencies.
 */
export function analyzeTurnIntent(input: TurnIntentInput): TurnIntentSnapshot {
  const skillBlock = input.skillBlock ?? "";
  const sanitized = sanitizeUserTurn(input.prompt);
  const constraints = analyzeConstraints(input.prompt);
  const explicitMode = input.mode ?? "auto";
  const isClarify = explicitMode === "clarify" || isInteractiveClarificationPrompt(skillBlock);
  const previousInputs = input.previousInputs ?? [];
  const wantsEdit = requiresWorkspaceChangeEvidence(input.prompt);
  const explicitWorkspaceTarget = !constraints.noWrite && !isClarify && hasExplicitWorkspaceFileTarget(sanitized.text);

  let intent: TaskTurnIntent;
  if (isClarify) {
    intent = "clarify";
  } else if (sanitized.isInlineEdit) {
    intent = wantsEdit ? "edit" : "default";
  } else if (constraints.noWrite || constraints.readOnly || constraints.questionOnly) {
    intent = "default";
  } else if (explicitMode === "execute") {
    const priorGoal = [...previousInputs].reverse().find(p => !isDecisionReply(p));
    intent = wantsEdit ? "edit" : (priorGoal && requiresWorkspaceChangeEvidence(priorGoal)) ? "resume_edit" : "edit";
  } else if (
    previousInputs.length > 0 &&
    isDecisionReply(input.prompt, {
      priorStatus: input.priorStatus,
      explicitInputReply: input.explicitInputReply
    })
  ) {
    const goal = [...previousInputs].reverse().find(p => !isDecisionReply(p));
    intent = wantsEdit || (goal && requiresWorkspaceChangeEvidence(goal)) ? "resume_edit" : "default";
  } else {
    intent = wantsEdit ? "edit" : "default";
  }

  const effectiveMode: TurnCollaborationMode = isClarify
    ? "clarify"
    : explicitMode !== "auto"
      ? explicitMode
      : input.orchestration?.requirePlanApproval
        ? "plan"
        : "auto";

  const canOutputDocuments = !isClarify
    && !constraints.noWrite
    && !input.orchestration?.disableDocumentOutput
    && !input.orchestration?.untrustedEvent
    && !input.orchestration?.groupId
    && !input.orchestration?.workerId
    && !input.orchestration?.parentTaskId;
  const documentPlan = canOutputDocuments ? planDocuments(sanitized.text) : undefined;
  const computerUse = !constraints.noTerminal && isComputerRequest(sanitized.text);

  const orchestration = decideOrchestration(
    input.prompt,
    intent,
    effectiveMode,
    constraints,
    input.orchestration,
    skillBlock
  );

  const { complexity, recommendedEffort } = estimateComplexity(
    sanitized.text,
    intent,
    constraints,
    orchestration.explicitDelegation,
    Boolean(documentPlan)
  );

  return {
    intent,
    mode: effectiveMode,
    constraints,
    deliverables: {
      workspaceWrite: intent === "edit" || intent === "resume_edit" || explicitWorkspaceTarget,
      explicitWorkspaceTarget,
      documentPlan,
      computerUse
    },
    orchestration,
    complexity,
    recommendedEffort
  };
}

export function resolveTurnIntent(
  prompt: string,
  skillBlock = "",
  previousInputs: readonly string[] = [],
  options?: Pick<TurnIntentInput, "mode" | "priorStatus" | "explicitInputReply">
): TaskTurnIntent {
  return analyzeTurnIntent({ prompt, skillBlock, previousInputs, ...options }).intent;
}
