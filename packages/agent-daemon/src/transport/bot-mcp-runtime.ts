import { daemonDb } from "../db/sqlite.js";
import { BotMcpSession } from "../mcp/bot-session.js";
import type { McpToolEventSink } from "../mcp/types.js";
import { groupWorkerScope } from "../system/group-handoff.js";
import { mcpAccess, mcpBlocker, mcpReview, mcpSources } from "./mcp-access.js";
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

/** A desktop task can borrow approved plugins and its own Bot servers. Re-check live
 * ownership and the current round before and after every approval. */
export function botMcpForAttempt(
  taskId: string, signal: AbortSignal, active: () => BotAttempt | undefined,
  approve: (params: BotApproval, signal?: AbortSignal) => Promise<{ approved: boolean }>,
  emit: McpToolEventSink, expertId?: string
): NodeToolSession | undefined {
  const entry = active();
  if (!entry?.localWorkspace || entry.controller.signal !== signal || signal.aborted) return;
  const task = daemonDb.getTask(taskId);
  if (!task) return;
  const botId = task.botId ?? undefined;
  const role = botId ? daemonDb.getBot(botId)?.expert_id : undefined;
  const live = () => {
    const current = daemonDb.getTask(taskId);
    const round = daemonDb.getTaskRound(taskId, task.round);
    if (signal.aborted || active() !== entry || !entry.localWorkspace || pendingAttemptId(taskId) !== entry.attemptId ||
        entry.delegationOwner !== namedAgentOwner() || round?.desktopOwner !== entry.delegationOwner ||
        !current || current.botId !== task.botId || current.round !== task.round || current.status !== "running" ||
        current.archivedAt || current.parentTaskId || current.untrustedEvent ||
        current.groupId !== task.groupId || current.groupId && !groupWorkerScope(current) ||
        round.disableDocumentOutput || !historySync.canUseTask(taskId, current.createdAt) || mcpBlocker()) return false;
    const bot = botId && daemonDb.getBot(botId);
    return !botId || !!bot && !!bot.enabled && bot.expert_id === role;
  };
  const sources = mcpSources(botId, task.workspacePath, live);
  if (!sources.servers().length && !sources.shared.tools().length) return;
  const access = mcpAccess([role, expertId, task.expertId, daemonDb.getTaskRound(taskId, task.round)?.expertId]);
  const session = entry.botMcp ??= new BotMcpSession({
    botId: botId ?? "", taskId, signal, cwd: task.worktreePath ?? task.workspacePath, ...sources, emit,
    record: (id, name) => daemonDb.recordToolCall(id, name),
    approve: async request => {
      const { command, summary } = mcpReview(request);
      const decision = await approve({
        taskId, actionType: "mcp.tool", riskLevel: "high", requireHuman: true, desktopOnly: true,
        summary,
        payload: { command, pluginId: request.pluginId, args: request.args, attemptId: entry.attemptId,
          round: task.round, nodeId: request.nodeId, toolCallId: request.toolCallId }
      }, request.abortSignal);
      return decision.approved;
    }
  });
  return {
    forNode(trace, allowed, permitted, direct) {
      const ceiling = allowed && access.allowed ? allowed.filter(id => access.allowed!.includes(id)) : allowed ?? access.allowed;
      return session.forNode(trace, ceiling, () => permitted() && live() && access.current(), { ...access, direct });
    }
  };
}
