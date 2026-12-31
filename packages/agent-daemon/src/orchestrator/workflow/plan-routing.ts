import { DEFAULT_GENERAL_EXPERT_ID, type DagExecutionPlan } from "@myagent/protocol-sdk";
import { analyzeNodeConstraints } from "../../intent/constraints.js";
import { operationVerification, sessionProbeStep } from "../../intent/terminal-request.js";
import type { WorkflowHost } from "./contracts.js";
import { GENERAL_ASSISTANT_EXPERT } from "./expert-prompts.js";

/** 计划落库前纠正未知 ID 和明显的能力错配，避免执行中静默使用未授权的专家。 */
export function normalizePlanRoutes(host: Pick<WorkflowHost, "services">, plan: DagExecutionPlan, userPrompt: string, forcedExpertId?: string): string[] {
  const autoExperts = typeof host.services.experts.listAutoRoutableExperts === "function"
    ? host.services.experts.listAutoRoutableExperts()
    : host.services.experts.listExperts().filter((expert) => expert.invocationMode === "auto");
  const notes: string[] = [];

  for (const node of plan.nodes) {
    const nodeInstruction = `${node.title}\n${node.instruction}`;
    const needs = analyzeNodeConstraints(nodeInstruction);
    const { needsWrite, explicitReadOnly } = needs;
    if (!node.isVerificationStep) delete node.verificationKind;
    else if (operationVerification(nodeInstruction, node.verificationKind) || sessionProbeStep(nodeInstruction)) {
      if (node.verificationKind === "code") notes.push(`${node.title}: 按新会话中的运行时版本核验`);
      node.verificationKind = "operation";
    }
    else if (node.verificationKind !== "code") delete node.verificationKind;
    const needsTerminal = needs.needsTerminal || node.verificationKind === "operation";
    const actionWithoutReadOnlyBan = (needsWrite || needsTerminal) && !explicitReadOnly;

    // 防御规划器误填 writePaths 导致节点被 scopeTools 剥夺编辑或终端能力（常见于结构化输出模型给验证/修复节点填 []）
    if (node.isVerificationStep && node.writePaths !== undefined) {
      delete node.writePaths;
      notes.push(`${node.title}: 验证节点移除 writePaths 以保留终端验证能力`);
    } else if (Array.isArray(node.writePaths) && node.writePaths.length === 0 && actionWithoutReadOnlyBan) {
      delete node.writePaths;
      notes.push(`${node.title}: 移除误填的只读 writePaths 以保留编辑/终端能力`);
    }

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
