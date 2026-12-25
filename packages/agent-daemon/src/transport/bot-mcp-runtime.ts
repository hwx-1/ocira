import { daemonDb } from "../db/sqlite.js";
import { BotMcpSession } from "../mcp/bot-session.js";
import type { McpToolEventSink } from "../mcp/types.js";
import { listRunnableBotMcpServers } from "../system/bot-mcp.js";
import { engineSettings } from "../system/settings.js";
import { pendingAttemptId } from "../system/task-settlement.js";
import { historySync } from "../system/history-sync.js";
import { namedAgentOwner } from "./named-agent-runtime.js";

interface BotAttempt {
  controller: AbortController;
  attemptId: string;
  localWorkspace?: boolean;
  delegationOwner: string;
  botMcp?: BotMcpSession;
}

interface BotApproval {
  actionType: "mcp.tool";
  taskId: string;
  riskLevel: "high";
  requireHuman: true;
  desktopOnly: true;
  summary: string;
  payload: { command?: string; [key: string]: unknown };
}

/** A private desktop Bot task can use its own local servers. Re-check live
 * ownership and the current round before and after every approval. */
export function botMcpForAttempt(
  taskId: string, signal: AbortSignal, active: () => BotAttempt | undefined,
  approve: (params: BotApproval, signal?: AbortSignal) => Promise<{ approved: boolean }>,
  emit: McpToolEventSink
) {
  const entry = active();
  if (!entry?.localWorkspace || entry.controller.signal !== signal || signal.aborted) return;
  const task = daemonDb.getTask(taskId);
  const botId = task?.botId;
  if (!task || !botId) return;
  const servers = () => {
    const current = daemonDb.getTask(taskId);
    const round = daemonDb.getTaskRound(taskId, task.round);
    const settings = engineSettings.get();
    if (signal.aborted || active() !== entry || pendingAttemptId(taskId) !== entry.attemptId ||
        entry.delegationOwner !== namedAgentOwner() || round?.desktopOwner !== entry.delegationOwner ||
        !current || current.botId !== botId || current.round !== task.round || current.status !== "running" ||
        current.archivedAt || current.groupId || current.parentTaskId || current.untrustedEvent ||
        round.disableDocumentOutput || !historySync.canUseTask(taskId, current.createdAt) ||
        settings.sandbox.mode === "read-only" || settings.approval.policy === "never") return [];
    const bot = daemonDb.getBot(botId);
    return bot?.enabled ? listRunnableBotMcpServers(bot) : [];
  };
  if (!servers().length) return;
  return entry.botMcp ??= new BotMcpSession({
    botId, taskId, signal, cwd: task.worktreePath ?? task.workspacePath, servers, emit,
    record: (id, name) => daemonDb.recordToolCall(id, name),
    approve: async request => {
      const command = request.startProcess ? JSON.stringify(request.startProcess) : undefined;
      const decision = await approve({
        taskId, actionType: "mcp.tool", riskLevel: "high", requireHuman: true, desktopOnly: true,
        summary: command ? "启动本机 Bot MCP 进程 " + request.serverName
          : "调用 Bot MCP 工具 " + request.serverName + "/" + request.toolName,
        payload: { command, pluginId: request.pluginId, args: request.args, attemptId: entry.attemptId,
          round: task.round, nodeId: request.nodeId, toolCallId: request.toolCallId }
      }, request.abortSignal);
      return decision.approved;
    }
  });
}
