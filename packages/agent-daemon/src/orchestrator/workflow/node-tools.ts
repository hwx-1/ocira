import { runContractTools } from "../run-contract.js";
import { scopeTools } from "../../sandbox/write-scope.js";
import { tool } from "ai";
import { DEFAULT_GENERAL_EXPERT_ID, UserAskSchema, type ExpertConfig } from "@myagent/protocol-sdk";
import { sanitizeModelToolNames } from "../../model-pool/tool-names.js";
import type { EphemeralAgentSwarm } from "../ephemeral-swarm.js";
import { isReadOnlyTool } from "../agent/receipts.js";
import { NO_DELEGATION } from "../step-controls.js";
import { createOrdinaryToolProfile } from "../tool-profile.js";
import type { RuntimeDagNode, WorkflowHost } from "./contracts.js";
import type { WorkflowServices } from "./services.js";
import type { PreparedWorkflow } from "./prepare.js";

export function prepareNodeTools(host: WorkflowHost, run: PreparedWorkflow, node: RuntimeDagNode, expert: ExpertConfig,
  swarm: EphemeralAgentSwarm, taskRecord: ReturnType<WorkflowServices["tasks"]["getTask"]>,
  bot: ReturnType<WorkflowServices["tasks"]["getBot"]>) {
  const { taskId, round, workspaceRoot, groupHandoff, groupBotPrompt, allSystemTools, abortSignal, turn } = run;
  // A public/remote worker must not even have a path back to private skill
  // files. An explicitly summoned slash skill is already part of the request.
  const memoryRound = host.services.tasks.getTaskRound?.(taskId, round);
  const privateSkills = !taskRecord?.groupId && !taskRecord?.untrustedEvent && !taskRecord?.workerId
    && !taskRecord?.parentTaskId && !memoryRound?.disableDocumentOutput && !groupHandoff && !groupBotPrompt;
  const projectPath = taskRecord?.workspacePath ?? workspaceRoot;
  // Empty catalogs have nothing to read. Avoid advertising and budgeting two
  // unusable function schemas on every step of ordinary / small-window jobs.
  const skillSources = privateSkills ? host.services.skills.skillSources?.(projectPath) ?? [] : [];
  // 同上：工具名规范化与具体通道无关，始终开启（网关侧 sanitizeModelToolNames 也会兜底）。
  const execution = { round, nodeId: node.id, attemptId: host.hooks.getDelegationAttempt?.(taskId, abortSignal), abortSignal };
  const resolvedTools = host.services.resolveTools({
    taskId, execution,
    expert,
    allSystemTools, projectPath, includeSkills: skillSources.length > 0,
    normalizeModelNames: false
  });
  const contract = host.hooks.getRunContract?.(taskId);
  const noDelegation = NO_DELEGATION.test(memoryRound?.rawPrompt ?? taskRecord?.prompt ?? turn?.userPrompt ?? "");
  const canSwarmDelegate = Boolean(!noDelegation && !contract && !node.writePaths && !node.clarification && swarm && (expert.capabilities?.includes("delegate") || expert.capabilities?.includes("all")));
  const capabilityCeiling = (["read", "code", "terminal", "git", "browser"] as const).filter(cap => {
    if (turn?.limits?.noWrite && cap === "code" || turn?.limits?.noTerminal && cap === "terminal") return false;
    return expert.capabilities?.includes("all") || expert.capabilities?.includes(cap) || cap === "read" && expert.capabilities?.includes("code");
  });
  const rawSwarmTools = canSwarmDelegate && swarm
    ? swarm.createToolsForAgent({ agentId: node.id, depth: 0, canDelegate: true, capabilityCeiling, systemToolCeiling: new Set(Object.keys(resolvedTools.scopedSystemTools ?? {})) })
    : {};
  const swarmTools = rawSwarmTools;
  const ordinary = turn && expert.id === DEFAULT_GENERAL_EXPERT_ID && !node.clarification
    && !taskRecord?.groupId && !taskRecord?.workerId && !taskRecord?.parentTaskId
    && !taskRecord?.untrustedEvent && !taskRecord?.botId && !taskRecord?.expertId
    && !groupHandoff && !groupBotPrompt && !turn.userPrompt.includes("【用户通过 / 显式召唤的 Skill");
  const rootHistory = !node.id.includes("delivery_retry") && !node.id.startsWith("fix_")
    && !node.id.startsWith("reverify") && node.dependsOn.length === 0;
  const rawExtraTools = { ...host.hooks.getExtraTools?.(taskId) };
  // The private history reader is for the originating user turn only.
  if (!ordinary || !rootHistory || memoryRound?.disableDocumentOutput || memoryRound?.expertId) {
    delete rawExtraTools["history.readRound"];
  }
  const extraTools = rawExtraTools;

  // 对标 Codex update_plan + request_user_input：为执行节点提供原生的实时计划更新与主动向用户提问能力。
  const rawInteractiveTools: Record<string, any> = {};
  if (resolvedTools.toolNames.length > 0 || Object.keys(rawSwarmTools).length > 0 || Object.keys(rawExtraTools).length > 0) {
    // Progress is produced from dag.plan_created, node state transitions and
    // tool receipts. Advertising a write-only progress tool costs another model
    // round just to consume its own acknowledgement.
    rawInteractiveTools["user.ask"] = tool({
      description:
        "仅在遇到无法从代码自行核实、且会实质改变方向的关键决策（或本轮显式要求访谈）时调用。" +
        "给出简短、互斥的选项与推荐理由；这是需求澄清，不可索要密码、权限或代替操作审批。调用后本轮暂停；不要重复提问。",
      parameters: UserAskSchema,
      execute: async ({ summary, questions }) => {
        node.requestedUserInput = true;
        const formatted = [
          summary?.trim() ? summary.trim() : "",
          ...questions.map((q, idx) => {
            const label = q.id?.trim() || `Q${idx + 1}`;
            const opts = q.options?.length ? `\n选项：${q.options.join(" / ")}` : "";
            const rec = q.recommendation?.trim() ? `\n推荐：${q.recommendation.trim()}` : "";
            return `${label}: ${q.question}${opts}${rec}`;
          })
        ].filter(Boolean).join("\n\n");
        (node.inputSections ??= []).push({ nodeId: node.id, summary, questions });
        node.askedQuestionsText = [node.askedQuestionsText, formatted].filter(Boolean).join("\n\n");
        return {
          status: "waiting_for_user",
          message: "已记录待用户确认的问题。请停止继续调用其他工具，清晰整理上述问题和推荐方案后结束本轮回复，等待用户回答。"
        };
      }
    });
  }
  const interactiveTools = rawInteractiveTools;

  const scopedTools = contract
    ? runContractTools(resolvedTools.tools, workspaceRoot, contract)
    : scopeTools({ ...resolvedTools.tools, ...extraTools }, workspaceRoot, node.writePaths);
  if (noDelegation) {
    for (const name of Object.keys(scopedTools)) if (/^(?:task[._]spawn|worker[._]message)$/u.test(name)) delete scopedTools[name];
  }
  const rawNodeTools = node.clarification
    ? {
        ...Object.fromEntries(Object.entries(resolvedTools.tools).filter(([name]) => isReadOnlyTool(name) || name === "browser.fetch" || name === "browser_fetch")),
        ...interactiveTools
      }
    : { ...(canSwarmDelegate && swarm ? swarm.guardPublisherTools(scopedTools, isReadOnlyTool) : scopedTools),
        ...swarmTools, ...interactiveTools };
  const allNodeTools = sanitizeModelToolNames(rawNodeTools) ?? {};
  const toolProfile = ordinary && turn
    ? createOrdinaryToolProfile({
        catalog: allNodeTools,
        compact: true,
        userRequest: memoryRound?.rawPrompt ?? taskRecord?.prompt ?? turn.userPrompt,
        nodeInstruction: `${node.title}\n${node.instruction}`,
        edit: turn.intent === "edit" || turn.intent === "resume_edit",
        verify: node.isVerificationStep,
        signal: abortSignal
      })
    : undefined;
  const botAllowed = () => !turn?.limits?.noTerminal && !turn?.limits?.noWrite && !abortSignal?.aborted;
  const defaultBot = expert.id === DEFAULT_GENERAL_EXPERT_ID &&
    [bot?.expert_id, taskRecord?.expertId, memoryRound?.expertId].every(id => !id || id === DEFAULT_GENERAL_EXPERT_ID);
  const botCatalog = bot?.enabled && abortSignal && !contract && !node.clarification && !node.writePaths
    && !taskRecord?.groupId && !taskRecord?.untrustedEvent && !taskRecord?.parentTaskId
    && !memoryRound?.disableDocumentOutput && botAllowed()
    ? host.hooks.getBotMcpSession?.(taskId, abortSignal)?.forNode(
        { round, nodeId: node.id, attemptId: execution.attemptId }, defaultBot ? undefined : expert.allowedTools ?? [], botAllowed)
    : undefined;
  const botStepTools = botCatalog && (() => {
    const catalog = botCatalog();
    const guarded = canSwarmDelegate && swarm ? swarm.guardPublisherTools(catalog, isReadOnlyTool) : catalog;
    return { ...allNodeTools, ...guarded };
  });
  const tools = botStepTools?.() ?? toolProfile?.snapshot() ?? allNodeTools;
  const toolNames = botStepTools || contract || node.clarification || node.writePaths
    ? Object.keys(tools)
    : [...resolvedTools.toolNames, ...Object.keys(rawSwarmTools), ...Object.keys(rawExtraTools), ...Object.keys(rawInteractiveTools)];
  return { memoryRound, privateSkills, skillSources, contract, noDelegation, canSwarmDelegate, rootHistory, allNodeTools,
    toolProfile, botStepTools, tools, toolNames };
}
