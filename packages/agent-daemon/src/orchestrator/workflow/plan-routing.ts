import { DEFAULT_GENERAL_EXPERT_ID, type DagExecutionPlan, type ExpertConfig } from "@myagent/protocol-sdk";
import { verificationObjective } from "../../intent/verification.js";
import { analyzeNodeConstraints } from "../../intent/constraints.js";
import type { WorkflowHost } from "./contracts.js";
import type { ResumedWorkflow } from "./resume.js";
import { GENERAL_ASSISTANT_EXPERT } from "./expert-prompts.js";

interface RoutePolicy {
  terminalAllowed: boolean;
  writeAllowed: boolean;
  forcedExpertId?: string;
  resumed?: ResumedWorkflow;
}

/** Choose one scope before selecting an expert, reviewing the plan or scheduling.
 * A narrow file assignment must never be expanded into a shell by a planner tag. */
export function normalizePlanRoutes(host: Pick<WorkflowHost, "services">, plan: DagExecutionPlan,
    userPrompt: string, { terminalAllowed, writeAllowed, forcedExpertId, resumed }: RoutePolicy): string[] {
  const autoExperts = resumed ? [] : typeof host.services.experts.listAutoRoutableExperts === "function"
    ? host.services.experts.listAutoRoutableExperts()
    : host.services.experts.listExperts().filter((expert) => expert.invocationMode === "auto");
  const notes: string[] = [];

  for (const node of plan.nodes) {
    const goal = resumed ? undefined : verificationObjective(node, plan.nodes.length === 1 ? userPrompt : undefined);
    if (resumed) {
      if (resumed.uncertain.includes(node.id)) node.writePaths = [];
      if (node.expertId !== DEFAULT_GENERAL_EXPERT_ID && !host.services.experts.getExpert(node.expertId)) {
        throw new Error("原步骤的专家已不可用，请重新确认执行计划");
      }
    } else if (goal === "report") {
      node.isVerificationStep = false;
      delete node.verificationKind;
      node.writePaths = [];
      notes.push(node.title + " 只汇总已有内容，无需另跑项目检查");
    } else if (goal === "static" || goal === "requestedReview") {
      if (goal === "requestedReview") {
        node.title = "按原要求静态核查";
        node.instruction = "仅做静态核查，依据下列需求检查相关源码或差异。\n" + userPrompt;
      }
      node.verificationKind = "static";
      node.writePaths = [];
      notes.push(node.title + " 以真实源码或差异读取记录核对");
    } else if (goal === "requested") {
      node.title = "按原要求执行项目检查";
      node.verificationKind = "code";
      node.instruction = "按用户原始请求实际执行项目检查，核对命令的输出与退出码。\n" + userPrompt;
      notes.push(node.title + " 保留用户要求的实际检查");
    } else if (goal === "operation") {
      if (node.verificationKind === "code") notes.push(`${node.title}: 按实际运行环境核验`);
      node.verificationKind = "operation";
    } else if (!node.isVerificationStep) delete node.verificationKind;
    else if (node.verificationKind === "static") node.verificationKind = "code";
    else if (node.verificationKind !== "code") delete node.verificationKind;

    const nodeInstruction = [node.title, node.instruction].join("\n");
    const needs = analyzeNodeConstraints(nodeInstruction);

    if (!writeAllowed && node.writePaths?.length) {
      // A nonempty scope is also a delivery obligation. No writer can fulfill
      // it on a host-enforced analysis turn, even if a planner assigned files.
      node.writePaths = [];
      notes.push(`${node.title}: 只读任务不要求文件交付`);
    }
    if (node.verificationKind === "operation") {
      if (!terminalAllowed || node.writePaths?.length || resumed && node.writePaths !== undefined) {
        node.isVerificationStep = false;
        node.writePaths ??= [];
        delete node.verificationKind;
        notes.push(`${node.title}: 保留原有文件范围，取消冲突的终端要求`);
      } else if (node.writePaths) {
        // Only an unapproved, empty planner default can become an exclusive slot.
        // Operation tools exclude file writers independently of the scheduler.
        delete node.writePaths;
        notes.push(`${node.title}: 使用独占终端核验，禁用文件写入`);
      }
    } else if (!resumed && node.verificationKind !== "static" && goal !== "report" && node.writePaths?.length === 0 &&
        (node.isVerificationStep && terminalAllowed || !needs.explicitReadOnly &&
          (writeAllowed && needs.needsWrite || terminalAllowed && needs.needsTerminal))) {
      delete node.writePaths;
      notes.push(`${node.title}: 移除误填的只读 writePaths 以保留编辑或验证能力`);
    }
    // Resumed steps retain the approved expert and never infer broader capabilities.
    if (resumed) continue;
    const needsWrite = writeAllowed && needs.needsWrite && node.writePaths?.length !== 0 && node.verificationKind !== "operation";
    // A verifier may have only a terse title. Its evidence requirement is
    // enough to select an expert even when no command verb was generated.
    const needsTerminal = terminalAllowed && !node.writePaths && (node.isVerificationStep || needs.needsTerminal);
    const needsSource = node.verificationKind === "static";
    const requested = node.expertId;
    if (requested === DEFAULT_GENERAL_EXPERT_ID) continue;
    // 用户显式指定的专家直通放行，不强行替换。
    if (forcedExpertId && requested === forcedExpertId && host.services.experts.getExpert(forcedExpertId)) continue;

    const instruction = `${nodeInstruction}\n${userPrompt}`;
    const requestedAuto = requested ? autoExperts.find((expert) => expert.id === requested) : undefined;
    let expert = requestedAuto
      ?? (autoExperts.length > 0 ? host.services.resolveExpertCandidate(autoExperts, requested, instruction, GENERAL_ASSISTANT_EXPERT) : GENERAL_ASSISTANT_EXPERT);
    if (!requestedAuto) {
      notes.push(`${node.title}: ${requested || "未指定"} → ${expert.name}`);
    }

    const capableOfStep = (candidate: ExpertConfig) =>
      (!needsWrite || host.services.hasCapability(candidate, "code")) &&
      (!needsTerminal || host.services.hasCapability(candidate, "terminal")) &&
      (!needsSource || candidate.allowedTools.some(name =>
        name === "fs.readFile" || name === "fs.readFiles" || name === "git.diff"));
    if (!capableOfStep(expert)) {
      const capable = autoExperts.filter(capableOfStep);
      const replacement = host.services.rankExperts(capable, instruction, 1)[0]?.expert
        ?? capable[0]
        ?? GENERAL_ASSISTANT_EXPERT;
      if (replacement.id !== expert.id) {
        const missing = [needsWrite ? "写入" : "", needsTerminal ? "终端" : "", needsSource ? "源码读取" : ""].filter(Boolean).join(" / ");
        notes.push(`${node.title}: ${expert.name} 缺少${missing}能力 → ${replacement.name}`);
        expert = replacement;
      }
    }
    node.expertId = expert.id;
  }
  return [...new Set(notes)];
}
