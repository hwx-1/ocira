import { daemonDb } from "../db/sqlite.js";
import { BotMcpSession, type McpGrantHandler } from "../mcp/bot-session.js";
import type { McpConnectionPool } from "../mcp/connection-pool.js";
import {
  detectRequestedMcpPresets,
  MCP_GRANT_PRESETS,
  mcpPresetDetail,
  mcpPresetSaveInput,
  type McpGrantPreset,
  type McpGrantPresetConfig
} from "../mcp/presets.js";
import type { McpToolEventSink } from "../mcp/types.js";
import { saveBotMcpServer, saveUserMcpServer } from "../system/bot-mcp.js";
import { engineSettings } from "../system/settings.js";
import { decideApproval } from "../sandbox/policy.js";
import { groupWorkerScope } from "../system/group-handoff.js";
import { mcpAccess, mcpBlocker, mcpBlockerForServer, mcpReview, mcpSources } from "./mcp-access.js";
import type { NodeToolSession } from "../orchestrator/workflow/contracts.js";
import { pendingAttemptId } from "../system/task-settlement.js";
import { historySync } from "../system/history-sync.js";
import { namedAgentOwner } from "./named-agent-runtime.js";

interface BotAttempt {
  controller: AbortController;
  attemptId: string;
  localWorkspace?: boolean;
  delegationOwner: string;
  botMcp?: BotMcpSession;
  mcpGrants?: Set<string>;
}

interface BotApproval {
  actionType: "mcp.tool";
  taskId: string;
  riskLevel: "high";
  desktopOnly: true;
  readOnlyMcp?: boolean;
  mcpOperation?: "connect" | "tool" | "grant";
  summary: string;
  payload: { command?: string; [key: string]: unknown };
}

interface BotMcpAttemptOptions {
  presets?: Partial<Record<McpGrantPreset, McpGrantPresetConfig>>;
  pool?: McpConnectionPool;
  onBotUpdated?: (botId: string) => void;
  openBrowser?: (owner: string, info: { serverName: string; url: string; endpoint: string }) => void | Promise<void>;
  onOAuthFinished?: (owner: string, info: { serverName: string; endpoint: string }) => void;
}

/** A desktop task can borrow approved plugins and its own Bot servers. Re-check live
 * ownership and the current round before and after every approval. */
export function botMcpForAttempt(
  taskId: string, signal: AbortSignal, active: () => BotAttempt | undefined,
  approve: (params: BotApproval, signal?: AbortSignal) => Promise<{
    approved: boolean;
    blockedByPolicy?: boolean;
    feedback?: string;
    scope?: "once" | "session" | "plugin-version" | "server-readonly" | "tool" | "permanent-readonly" | "permanent-tool";
  }>,
  emit: McpToolEventSink, expertId?: string, options?: BotMcpAttemptOptions
): NodeToolSession | undefined {
  const entry = active();
  if (!entry?.localWorkspace || entry.controller.signal !== signal || signal.aborted) return;
  const task = daemonDb.getTask(taskId);
  if (!task) return;
  const botId = task.botId ?? undefined;
  const role = botId ? daemonDb.getBot(botId)?.expert_id : undefined;
  const liveBase = () => {
    const current = daemonDb.getTask(taskId);
    const round = daemonDb.getTaskRound(taskId, task.round);
    if (signal.aborted || active() !== entry || !entry.localWorkspace || pendingAttemptId(taskId) !== entry.attemptId ||
        entry.delegationOwner !== namedAgentOwner() || round?.desktopOwner !== entry.delegationOwner ||
        !current || current.botId !== task.botId || current.round !== task.round || current.status !== "running" ||
        current.archivedAt || current.parentTaskId || current.untrustedEvent ||
        current.groupId !== task.groupId || current.groupId && !groupWorkerScope(current) ||
        round.disableDocumentOutput || !historySync.canUseTask(taskId, current.createdAt)) return false;
    const bot = botId && daemonDb.getBot(botId);
    return !botId || !!bot && !!bot.enabled && bot.expert_id === role;
  };
  const isReadOnlySandbox = () => engineSettings.get().sandbox.mode === "read-only";
  const live = () => liveBase() && !mcpBlockerForServer(undefined, { readOnlyOnly: isReadOnlySandbox() });
  const round = daemonDb.getTaskRound(taskId, task.round);
  const rawSources = mcpSources(botId, task.workspacePath, live);
  const sources = {
    servers: () => rawSources.servers().filter((s) => !mcpBlockerForServer(s, { readOnlyOnly: isReadOnlySandbox() })),
    shared: rawSources.shared
  };
  const configuredServers = sources.servers();
  const sharedTools = sources.shared.tools();
  const requestText = [round?.rawPrompt, round?.prompt, task.prompt].filter(Boolean).join("\n");
  const requestedPresets = live() && !mcpBlocker() ? detectRequestedMcpPresets(requestText, configuredServers, sharedTools) : [];
  const canGrant = requestedPresets.length > 0;
  if (!configuredServers.length && !sharedTools.length && !canGrant) return;
  const access = mcpAccess([role, expertId, task.expertId, round?.expertId]);
  if (access.allowed?.length === 0) return;
  const effectiveReadOnly = access.readOnly || isReadOnlySandbox();
  const presets = options?.presets ? { ...MCP_GRANT_PRESETS, ...options.presets } : MCP_GRANT_PRESETS;
  const grant: McpGrantHandler | undefined = canGrant ? async (target, grantSignal) => {
    grantSignal.throwIfAborted();
    if (!live()) return { granted: false, message: "任务状态或权限已变更，无法申请授权。" };
    const preset = presets[target as McpGrantPreset];
    if (!preset) return { granted: false, message: "不支持该 MCP 预设。" };
    const detail = mcpPresetDetail(preset);
    const decision = await approve({
      taskId, actionType: "mcp.tool", riskLevel: "high", desktopOnly: true, mcpOperation: "grant",
      summary: preset.summary,
      payload: { command: detail, service: target, attemptId: entry.attemptId, round: task.round }
    }, grantSignal);
    grantSignal.throwIfAborted();
    if (!decision.approved) {
      return {
        granted: false,
        message: decision.blockedByPolicy && decision.feedback
          ? decision.feedback
          : "用户未授权配置该服务；如需使用可在 Bot 工具或插件中心手动添加。"
      };
    }
    if (!live()) return { granted: false, message: "任务状态或权限已变更，未能保存服务。" };
    const saved = botId
      ? (() => {
          const currentBot = daemonDb.getBot(botId);
          if (!currentBot?.enabled) return undefined;
          const record = saveBotMcpServer(currentBot, mcpPresetSaveInput(preset, botId));
          options?.onBotUpdated?.(botId);
          return record;
        })()
      : saveUserMcpServer(mcpPresetSaveInput(preset));
    if (!saved) return { granted: false, message: "Bot 已停用或不存在，未能保存服务。" };
    return { granted: true, serverId: saved.id, serverName: saved.name };
  } : undefined;
  const attemptGrants = entry.mcpGrants ??= new Set<string>();
  const session = entry.botMcp ??= new BotMcpSession({
    botId: botId ?? "", taskId, signal, cwd: task.worktreePath ?? task.workspacePath, ...sources,
    pool: options?.pool, emit,
    openBrowser: options?.openBrowser
      ? (info) => options.openBrowser!(entry.delegationOwner, info)
      : undefined,
    onOAuthFinished: options?.onOAuthFinished
      ? (info) => options.onOAuthFinished!(entry.delegationOwner, info)
      : undefined,
    record: (id, name) => daemonDb.recordToolCall(id, name),
    approve: async request => {
      if (request.phase !== "connect") {
        if (isReadOnlySandbox() && !request.readOnly) {
          return { approved: false, reason: "当前沙箱为只读模式，仅允许调用声明为只读的 MCP 工具。" };
        }
        const policyOutcome = decideApproval({
          actionType: "mcp.tool",
          readOnlyMcp: request.readOnly,
          mcpOperation: "tool"
        });
        if (policyOutcome.decision === "ask") {
          if (attemptGrants.has(`tool:${request.pluginId}:${request.toolName}`)) {
            return { approved: true, scope: "tool" };
          }
          if (request.readOnly && attemptGrants.has(`server-readonly:${request.pluginId}`)) {
            return { approved: true, scope: "server-readonly" };
          }
          if (daemonDb.hasMcpRule(entry.delegationOwner, [request.pluginId, request.serverName], request.toolName, request.readOnly)) {
            return true;
          }
        }
      }
      const { command, summary } = mcpReview(request);
      const decision = await approve({
        taskId, actionType: "mcp.tool", riskLevel: "high", desktopOnly: true,
        readOnlyMcp: request.readOnly,
        mcpOperation: request.phase === "connect" ? "connect" : "tool",
        summary,
        payload: {
          command,
          pluginId: request.pluginId,
          serverName: request.serverName,
          toolName: request.toolName,
          readOnlyMcp: request.readOnly,
          args: request.args,
          attemptId: entry.attemptId,
          round: task.round,
          nodeId: request.nodeId,
          toolCallId: request.toolCallId
        }
      }, request.abortSignal);
      if (decision.approved) {
        if (request.phase !== "connect") {
          if (decision.scope === "permanent-readonly" && request.readOnly) {
            return { approved: true, scope: "permanent-readonly" };
          }
          if (decision.scope === "permanent-tool") {
            return { approved: true, scope: "permanent-tool" };
          }
          if (decision.scope === "server-readonly" && request.readOnly) {
            attemptGrants.add(`server-readonly:${request.pluginId}`);
            return { approved: true, scope: "server-readonly" };
          }
          if (decision.scope === "tool") {
            attemptGrants.add(`tool:${request.pluginId}:${request.toolName}`);
            return { approved: true, scope: "tool" };
          }
        }
        return true;
      }
      return { approved: false, ...(decision.blockedByPolicy && decision.feedback ? { reason: decision.feedback } : {}) };
    }
  });
  return {
    forNode(trace, allowed, permitted, direct) {
      const ceiling = allowed && access.allowed ? allowed.filter(id => access.allowed!.includes(id)) : allowed ?? access.allowed;
      return session.forNode(trace, ceiling, () => permitted() && live() && access.current(), {
        ...access, readOnly: effectiveReadOnly, direct, grant: ceiling?.length === 0 ? undefined : grant,
        grantTargets: ceiling?.length === 0 ? undefined : requestedPresets
      });
    }
  };
}
