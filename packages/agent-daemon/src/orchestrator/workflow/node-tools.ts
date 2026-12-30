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
import { commandKey, independentVersionQuery, interactiveRetry, matchesRequestedCommand,
  repeatsOperation, sessionVersionTarget } from "../operation-evidence.js";
import { freshSessionCondition, singleTerminalCommand } from "../../intent/terminal-request.js";

/** Reserve a single explicitly requested invocation before awaiting approval.
 * Parallel tool calls can otherwise dispatch the same operation twice before
 * the ledger sees its first result. Never manufacture or rewrite a command. */
export function singleInvocation(terminal: CoreTool, command: string): CoreTool {
  const execute = terminal.execute;
  if (!execute) return terminal;
  let dispatched = false;
  let retry: string | undefined;
  return { ...terminal, async execute(args, options) {
    if (dispatched) return { status: "rejected", code: "ALREADY_DISPATCHED",
      output: "已发起过该操作，忽略重复请求。请依据原始调用的回执判断结果。" };
    if (retry && args.command !== retry) {
      return { status: "rejected", code: "COMMAND_SCOPE", exitCode: -1,
        output: "首次调用没有启动目标程序。仅可在初始化后的同一 shell 中重试原命令一次。", retryCommand: retry };
    }
    if (typeof args.command !== "string" || !matchesRequestedCommand(args.command, command)) {
      return { status: "rejected", code: "COMMAND_SCOPE", exitCode: -1,
        output: "当前步骤只执行用户指定的一条命令。此次未执行，请原样调用，不要拼接其他操作，工具会自动返回输出和退出码。" };
    }
    dispatched = true;
    const result = await execute(args, options);
    // Hand a single retry back through the normal tool/approval boundary. Do
    // not run a second shell implicitly or let a failing subcommand replay work.
    const fallback = !retry && args.command === command && !args.background && interactiveRetry(command, result);
    if (fallback) {
      retry = fallback;
      dispatched = false;
      return { ...result, shellRetry: true, retryCommand: retry,
        hint: "目标程序尚未启动。下一次直接用 pty_execCommand 执行 retryCommand，一次性加载本机交互 shell 后运行同一命令。无需探测文件、另查 PATH 或询问用户。仍需正常审批。" };
    }
    return result;
  } };
}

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
  const noDelegation = !!requestScope || !!node.requestedCommand || !policy.permits("agent_create");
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
  const allNodeTools = sanitizeModelToolNames(node.inspectOnly
    ? Object.fromEntries(Object.entries(rawNodeTools).filter(([name]) => isReadOnlyTool(name)))
    : rawNodeTools) ?? {};
  // A downstream verifier or summary can still propose a completed command.
  // Block it before approval, including after its producer was retired on resume.
  const terminal = allNodeTools.pty_execCommand;
  if (terminal?.execute && !node.requestedCommand) {
    const done = new Set(run.resumed?.completedCommandKeys);
    for (const prior of run.nodeMap.values()) {
      if (prior.status === "completed" && prior.verification === "operation" && prior.requestedCommand) {
        done.add(commandKey(prior.requestedCommand));
      }
    }
    if (done.size) {
      const original = run.resumed?.originalRequest ?? roundRecord?.rawPrompt ?? "";
      const versionOnly = node.verificationKind === "operation" && node.isVerificationStep &&
        singleTerminalCommand(original) && freshSessionCondition(original) && sessionVersionTarget(node.instruction);
      const execute = terminal.execute;
      allNodeTools.pty_execCommand = { ...terminal, async execute(args, options) {
        if (typeof args.command === "string" && repeatsOperation(args.command, done)) {
          return { status: "rejected", code: "COMMAND_SCOPE", exitCode: -1,
            output: "该操作已由先前步骤完成，本次未重复执行。请直接查询当前实际状态，仅做独立核验或汇总。" };
        }
        if (versionOnly && !independentVersionQuery(args.command)) {
          return { status: "rejected", code: "COMMAND_SCOPE", exitCode: -1,
            output: "本次未执行。只需用当前交互 shell 直接查询目标程序的版本（-v、--version、version 或 current）。禁止拼接 echo、重定向、额外初始化和修改 PATH。请单独调用，工具自动提供退出码。" };
        }
        return execute(args, options);
      } };
    }
  }
  if (node.requestedCommand) {
    // A dedicated shell invocation cannot double as a file edit, external
    // dispatch or document creation. Keep normal policy and approval checks.
    for (const name of Object.keys(allNodeTools)) {
      if (!isReadOnlyTool(name) && !/^(?:pty_execCommand|job_(?:status|output|kill))$/u.test(name)) delete allNodeTools[name];
    }
    const terminal = allNodeTools.pty_execCommand;
    if (terminal) allNodeTools.pty_execCommand = singleInvocation(terminal, node.requestedCommand);
  }
  if (turn.analysis && turn.analysis.constraints.browser.intent !== "none") {
    presentBrowserReads(allNodeTools, () => policy.permits("browser_open"));
  }
  if (!writable()) for (const name of Object.keys(allNodeTools)) {
    if (isWorkspaceWriteTool(name)) delete allNodeTools[name];
  }
  const botAllowed = () => policy.permits("bot_mcp_connect") && !abortSignal?.aborted;
  const botCatalog = !requestScope && !node.requestedCommand && (!taskRecord?.botId || bot?.enabled) && abortSignal && !contract && !node.clarification && !node.writePaths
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
  const toolNames = requestScope || !writable() || analysis || botCatalog || contract || node.clarification || node.writePaths || node.requestedCommand
    ? Object.keys(controls.getStepTools())
    : [...resolvedTools.toolNames, ...Object.keys(swarmTools), ...Object.keys(extraTools), ...Object.keys(interactiveTools)]
      .filter(name => policy.permits(name));
  return { canSwarmDelegate, rootHistory, controls, compact: controls.compact, toolNames };
}
