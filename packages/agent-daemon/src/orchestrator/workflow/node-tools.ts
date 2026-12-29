import { runContractTools } from "../run-contract.js";
import { scopeTools } from "../../sandbox/write-scope.js";
import { isWorkspaceWriteTool } from "../../sandbox/workspace-write-path.js";
import type { CoreTool } from "ai";
import { DEFAULT_GENERAL_EXPERT_ID, type ExpertConfig } from "@myagent/protocol-sdk";
import { sanitizeModelToolNames } from "../../model-pool/tool-names.js";
import type { EphemeralAgentSwarm } from "../ephemeral-swarm.js";
import { isReadOnlyTool } from "../agent/receipts.js";
import { createToolSession } from "../tool-session.js";
import { presentBrowserReads } from "../browser-guidance.js";
import { userQuestionTool } from "./questions.js";
import type { RuntimeDagNode, WorkflowHost } from "./contracts.js";
import type { WorkflowServices } from "./services.js";
import type { PreparedWorkflow } from "./prepare.js";

export function prepareNodeTools(host: WorkflowHost, run: PreparedWorkflow, node: RuntimeDagNode, expert: ExpertConfig,
  swarm: EphemeralAgentSwarm, taskRecord: ReturnType<WorkflowServices["tasks"]["getTask"]>,
  bot: ReturnType<WorkflowServices["tasks"]["getBot"]>) {
  const { taskId, round, workspaceRoot, groupHandoff, groupBotPrompt, allSystemTools, abortSignal, turn } = run;
  const { roundRecord, retrieval } = run;
  const policy = run.edits?.policyFor(node, turn.policy) ?? turn.policy;
  const projectPath = retrieval.projectPath ?? workspaceRoot;
  const skillSources = retrieval.skills();
  const execution = { round, nodeId: node.id, attemptId: host.hooks.getDelegationAttempt?.(taskId, abortSignal), abortSignal };
  // Resolve lazily so a nested host call is restricted by the final step policy too.
  let stepTools: () => Record<string, CoreTool> = () => ({});
  const resolvedTools = host.services.resolveTools({
    taskId, execution: { ...execution, getTools: () => stepTools() },
    expert,
    allSystemTools, projectPath, includeSkills: skillSources.length > 0,
    mcpScope: host.hooks.getBotMcpSession ? "session" : undefined,
    normalizeModelNames: false
  });
  const contract = host.hooks.getRunContract?.(taskId);
  const analysis = roundRecord?.groupStepKind === "analysis";
  const requestScope = roundRecord?.groupRequestId ? roundRecord.deliveryContract?.outputs ?? [] : undefined;
  const noDelegation = !!requestScope || !policy.permits("agent_create");
  // A failed publisher is permanently retired. Never reclaim or replay its old board tasks.
  const canSwarmDelegate = Boolean(!noDelegation && !contract && !node.manualRetries && !node.writePaths && !node.clarification && swarm && (expert.capabilities?.includes("delegate") || expert.capabilities?.includes("all")));
  const capabilityCeiling = (["read", "code", "terminal", "git", "browser"] as const).filter(cap => {
    if (policy.limits.noWrite && cap === "code" || policy.limits.noTerminal && cap === "terminal") return false;
    return expert.capabilities?.includes("all") || expert.capabilities?.includes(cap) || cap === "read" && expert.capabilities?.includes("code");
  });
  const swarmTools = canSwarmDelegate && swarm
    ? swarm.createToolsForAgent({ agentId: node.id, depth: 0, canDelegate: true, capabilityCeiling, systemToolCeiling: new Set(Object.keys(resolvedTools.scopedSystemTools ?? {})) })
    : {};
  // Explicit skills remain in the user request. They do not require advertising
  // every installed tool, or access to the private history reader.
  const summoned = turn.userPrompt.includes("【用户通过 / 显式召唤的 Skill");
  const ordinary = turn && expert.id === DEFAULT_GENERAL_EXPERT_ID && !node.clarification
    && !taskRecord?.groupId && !taskRecord?.workerId && !taskRecord?.parentTaskId
    && !taskRecord?.untrustedEvent && !taskRecord?.botId && !taskRecord?.expertId
    && !groupHandoff && !groupBotPrompt;
  const rootHistory = !node.id.includes("delivery_retry") && !node.id.startsWith("fix_")
    && !node.id.startsWith("reverify") && node.dependsOn.length === 0;
  const extraTools = { ...host.hooks.getExtraTools?.(taskId) };
  // The private history reader is for the originating user turn only.
  if (!ordinary || summoned || !rootHistory || roundRecord?.disableDocumentOutput || roundRecord?.expertId) {
    delete extraTools["history.readRound"];
  }

  const interactiveTools: Record<string, CoreTool> = {};
  if (resolvedTools.toolNames.length || Object.keys(swarmTools).length || Object.keys(extraTools).length) {
    interactiveTools["user.ask"] = userQuestionTool(node);
  }

  const scopedTools = contract
    ? runContractTools(resolvedTools.tools, workspaceRoot, contract)
    : scopeTools({ ...resolvedTools.tools, ...extraTools }, workspaceRoot, node.writePaths);
  const rawNodeTools = requestScope
    ? { ...scopeTools(scopedTools, workspaceRoot, requestScope),
        ...Object.fromEntries(Object.entries(extraTools).filter(([name]) => name === "group.readSource" || name === "collab.replyMail")) }
    : analysis
    ? { ...Object.fromEntries(Object.entries(scopedTools).filter(([name]) => isReadOnlyTool(name) || name === "group.readSource")), ...interactiveTools }
    : node.clarification
    ? {
        ...Object.fromEntries(Object.entries(resolvedTools.tools).filter(([name]) => isReadOnlyTool(name))),
        ...interactiveTools
      }
    : { ...(canSwarmDelegate && swarm ? swarm.guardPublisherTools(scopedTools, isReadOnlyTool) : scopedTools),
        ...swarmTools, ...interactiveTools };
  const writable = () => {
    const access = host.hooks.fileAccess?.(taskId, abortSignal);
    return access !== "blocked" && access !== "read-only" && host.services.settings.get().sandbox?.mode !== "read-only";
  };
  const allNodeTools = sanitizeModelToolNames(rawNodeTools) ?? {};
  if (turn.analysis && turn.analysis.constraints.browser.intent !== "none") {
    presentBrowserReads(allNodeTools, () => policy.permits("browser_open"));
  }
  if (!writable()) for (const name of Object.keys(allNodeTools)) {
    if (isWorkspaceWriteTool(name)) delete allNodeTools[name];
  }
  const botAllowed = () => policy.permits("bot_mcp_connect") && !abortSignal?.aborted;
  const botCatalog = !requestScope && (!taskRecord?.botId || bot?.enabled) && abortSignal && !contract && !node.clarification && !node.writePaths
    && !taskRecord?.untrustedEvent && !taskRecord?.parentTaskId && !roundRecord?.disableDocumentOutput && botAllowed()
    ? host.hooks.getBotMcpSession?.(taskId, abortSignal, expert.id)?.forNode(
        { round, nodeId: node.id, attemptId: execution.attemptId }, undefined, botAllowed,
        !taskRecord?.botId && !taskRecord?.groupId && !policy.limits.noTerminal
          ? expert.allowedTools?.filter(name => name.startsWith("mcp:")) : undefined)
    : undefined;
  const expertCanWrite = host.services.hasCapability(expert, "code") || host.services.hasCapability(expert, "terminal");
  const controls = createToolSession({
    policy, catalog: allNodeTools, signal: abortSignal,
    sandboxWritable: writable,
    nativeTools: Object.keys(allSystemTools).length === 0 && expertCanWrite,
    writeScope: contract || node.clarification ? "disabled" : requestScope ? requestScope.length ? "scoped" : "disabled" : node.writePaths?.length ? "scoped"
      : node.writePaths || !expertCanWrite ? "disabled" : "workspace",
    selection: ordinary ? {
      userRequest: retrieval.query,
      nodeInstruction: [node.title, node.instruction].join("\n"),
      edit: turn.intent === "edit" || turn.intent === "resume_edit",
      verify: node.isVerificationStep
    } : undefined,
    discover: botCatalog && (() => {
      const page = botCatalog();
      return canSwarmDelegate ? swarm.guardPublisherTools(page, isReadOnlyTool) : page;
    })
  });
  stepTools = () => controls.getStepTools();
  const toolNames = requestScope || !writable() || analysis || botCatalog || contract || node.clarification || node.writePaths
    ? Object.keys(controls.getStepTools())
    : [...resolvedTools.toolNames, ...Object.keys(swarmTools), ...Object.keys(extraTools), ...Object.keys(interactiveTools)]
      .filter(name => policy.permits(name));
  return { canSwarmDelegate, rootHistory, controls, compact: controls.compact, toolNames };
}
