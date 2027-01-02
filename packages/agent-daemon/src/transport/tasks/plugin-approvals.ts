import { HostCapabilities } from "../../plugin-runtime/host-capabilities.js";
import { PluginPanelBridge } from "../../plugin-panels/bridge.js";
import { modelPool } from "../../model-pool/gateway.js";
import { daemonDb } from "../../db/sqlite.js";
import { pluginRuntime } from "../../plugin-runtime/manager.js";
import { mcpBlockerForServer } from "../mcp-access.js";
import { decideApproval } from "../../sandbox/policy.js";
import { historySync } from "../../system/history-sync.js";
import { namedAgentOwner } from "../named-agent-runtime.js";
import type { TaskRuntime } from "./task-runtime.js";
import type { TaskHost } from "./task-host.js";

export class PluginApprovals {
  constructor(
    private readonly host: Pick<TaskHost, "broadcast">,
    private readonly tasks: Pick<TaskRuntime, "approvals" | "state">
  ) {}

  bind() {
    pluginRuntime.mcpOpenBrowser = (info) => {
      this.host.broadcast({
        type: "mcp.oauth.open",
        serverName: info.serverName,
        url: info.url,
        endpoint: info.endpoint
      });
    };
    pluginRuntime.mcpApprovalHandler = async (request) => {
      if (!request.taskId) return false;
      const taskId = request.taskId;
      const attempt = this.tasks.state.activeTasks.get(taskId);
      const registered = () => {
        const task = daemonDb.getTask(taskId);
        const blocker = mcpBlockerForServer(undefined, { readOnlyOnly: request.readOnly });
        if (!attempt?.localWorkspace || !task || task.archivedAt || task.status !== "running" ||
            task.parentTaskId || task.untrustedEvent || blocker ||
            attempt.controller.signal.aborted || this.tasks.state.activeTasks.get(taskId) !== attempt ||
            attempt.attemptId !== request.attemptId || attempt.delegationOwner !== namedAgentOwner() ||
            task.round !== request.round || !historySync.canUseTask(taskId, task.createdAt)) return false;
        return pluginRuntime.registeredMcpTools(task.workspacePath)
          .some(item => item.pluginId === request.pluginId && item.name === request.toolName);
      };
      if (!registered()) return false;
      const policyOutcome = decideApproval({
        actionType: "mcp.tool",
        readOnlyMcp: request.readOnly,
        mcpOperation: "tool"
      });
      if (
        policyOutcome.decision === "ask" &&
        attempt?.delegationOwner &&
        daemonDb.hasMcpRule(attempt.delegationOwner, [request.pluginId, request.serverName], request.toolName, request.readOnly)
      ) {
        this.host.broadcast({
          type: "approval.resolved",
          taskId,
          approvalId: `mcp_grant_${request.toolCallId ?? Date.now()}`,
          approved: true,
          resolvedBy: "policy:mcp-grant",
          timestamp: Date.now()
        });
        return true;
      }
      const decision = await this.tasks.approvals.requestApproval({
        taskId: request.taskId,
        // readOnlyMcp is gated explicitly by approval.mcpApproval ("read-only" / "auto") in policy.ts.
        riskLevel: "high", actionType: "mcp.tool", desktopOnly: true,
        readOnlyMcp: request.readOnly, mcpOperation: "tool",
        summary: `MCP 工具请求：${request.serverName}/${request.toolName}`,
        payload: {
          filePath: `mcp://${request.serverName}/${request.toolName}`,
          serverName: request.serverName,
          toolName: request.toolName,
          readOnlyMcp: request.readOnly,
          args: request.args,
          pluginId: request.pluginId,
          nodeId: request.nodeId,
          toolCallId: request.toolCallId,
          round: request.round,
          attemptId: request.attemptId
        }
      }, request.abortSignal);
      if (decision.approved && registered()) {
        if (decision.scope === "permanent-readonly" && request.readOnly) {
          return { approved: true, scope: "permanent-readonly" };
        }
        if (decision.scope === "permanent-tool") {
          return { approved: true, scope: "permanent-tool" };
        }
        if (decision.scope === "server-readonly" && request.readOnly) {
          return { approved: true, scope: "server-readonly" };
        }
        if (decision.scope === "tool") {
          return { approved: true, scope: "tool" };
        }
        return true;
      }
      return { approved: false, ...(decision.blockedByPolicy && decision.feedback ? { reason: decision.feedback } : {}) };
    };
    pluginRuntime.mcpToolEventHandler = (event) => {
      this.host.broadcast({ type: "plugin.tool", ...event });
    };
    const panels = new PluginPanelBridge({ getPlugin: id => daemonDb.pluginRegistry.get(id) });
    pluginRuntime.processes.capabilities = new HostCapabilities({
      getTask: id => daemonDb.getTask(id),
      storage: daemonDb.pluginRegistry,
      panel: (id, method) => panels.invoke(id, method),
      note: ({ taskId, round, nodeId, toolCallId, attemptId }, pluginId, note) => {
        this.host.broadcast({ type: "plugin.tool", taskId, round, nodeId, toolCallId, attemptId,
          pluginId, toolName: "task.write", phase: "completed", result: { note } });
      },
      notify: (taskId, pluginId, message) => this.host.broadcast({ type: "plugin.notification", taskId, pluginId, message }),
      generate: async (call, task, prompt) => {
        const round = daemonDb.getTaskRound(task.id, task.round);
        const selection = round?.modelSelection;
        if (!selection?.preferredModelId && !selection?.logicalModelId && !selection?.endpointId) {
          throw new Error("当前任务未指定可用于插件的模型");
        }
        const result = await modelPool.generateWithFallback({
          traceId: task.id, expertId: round?.expertId ?? "plugin",
          preferredModelId: selection.preferredModelId, logicalModelId: selection.logicalModelId,
          pluginRoute: { endpointId: selection.endpointId, actualModelName: selection.actualModelName, source: selection.source },
          strict: true,
          prompt, system: "仅根据本条提示返回文本。", maxSteps: 1, abortSignal: call.abortSignal
        });
        return result.text;
      }
    });
    pluginRuntime.processes.approvalHandler = async (request) => {
      // The child controls all of params, including any taskId or permission it places there.
      if (!request.taskId || request.signal?.aborted) return false;
      const task = daemonDb.getTask(request.taskId);
      if (!task || task.status !== "running" || task.archivedAt || task.untrustedEvent) return false;
      const decision = await this.tasks.approvals.requestApproval({
        taskId: task.id, riskLevel: "high", actionType: "mcp.tool", mcpOperation: "grant",
        summary: `插件能力请求：${request.pluginId}/${request.permission}`,
        payload: { pluginId: request.pluginId, permission: request.permission, args: request.params }
      }, request.signal);
      const latest = daemonDb.getTask(task.id);
      return decision.approved && !request.signal?.aborted && latest?.status === "running" && latest.round === task.round;
    };
    pluginRuntime.processes.auditSink = (entry) => {
      daemonDb.pluginRegistry.audit({
        pluginId: entry.pluginId,
        action: entry.decision === "denied" || entry.decision === "rejected" ? "ipc_denied" : "tool_called",
        decision: entry.decision,
        summary: entry.summary,
        metadata: entry.metadata
      });
    };
    pluginRuntime.processes.onUnexpectedExit = (pluginId, error) => {
      this.host.broadcast({ type: "pluginV2.changed", pluginId, phase: "runtime", status: "error" });
      try {
        daemonDb.pluginRegistry.audit({
          pluginId,
          action: "process_exited",
          decision: "denied",
          summary: error.slice(0, 2000)
        });
      } catch {
        // 进程退出审计失败不影响其他插件。
      }
    };
  }
}
