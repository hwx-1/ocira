import { DEFAULT_GENERAL_EXPERT_ID, type DagExecutionPlan } from "@myagent/protocol-sdk";
import { analyzeNodeConstraints } from "../../intent/constraints.js";
import { operationVerification, sessionProbeStep } from "../../intent/terminal-request.js";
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
    const nodeInstruction = `${node.title}\n${node.instruction}`;
    const needs = analyzeNodeConstraints(nodeInstruction);
    if (resumed) {
      if (resumed.uncertain.includes(node.id)) node.writePaths = [];
      if (node.expertId !== DEFAULT_GENERAL_EXPERT_ID && !host.services.experts.getExpert(node.expertId)) {
        throw new Error("原步骤的专家已不可用，请重新确认执行计划");
      }
    } else if (!node.isVerificationStep) delete node.verificationKind;
    else if (operationVerification(nodeInstruction, node.verificationKind) || sessionProbeStep(nodeInstruction)) {
      if (node.verificationKind === "code") notes.push(`${node.title}: 按新会话中的运行时版本核验`);
      node.verificationKind = "operation";
    } else if (node.verificationKind !== "code") delete node.verificationKind;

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
    } else if (!resumed && node.writePaths?.length === 0 &&
        (node.isVerificationStep && terminalAllowed || !needs.explicitReadOnly &&
          (writeAllowed && needs.needsWrite || terminalAllowed && needs.needsTerminal))) {
      delete node.writePaths;
      notes.push(`${node.title}: 移除误填的只读 writePaths 以保留编辑或验证能力`);
    }
    // Resumed steps retain the approved expert and never infer broader capabilities.
    if (resumed) continue;
    const needsWrite = writeAllowed && needs.needsWrite && node.writePaths?.length !== 0 && node.verificationKind !== "operation";
    const needsTerminal = terminalAllowed && !node.writePaths && (needs.needsTerminal || node.verificationKind === "operation");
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

    if ((needsWrite && !host.services.hasCapability(expert, "code")) || (needsTerminal && !host.services.hasCapability(expert, "terminal"))) {
      const capable = autoExperts.filter((candidate) =>
        (!needsWrite || host.services.hasCapability(candidate, "code")) &&
        (!needsTerminal || host.services.hasCapability(candidate, "terminal"))
      );
      const replacement = host.services.rankExperts(capable, instruction, 1)[0]?.expert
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
