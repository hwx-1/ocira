import { daemonDb } from "../../db/sqlite.js";
import { pluginRuntime } from "../../plugin-runtime/manager.js";
import type { TaskRuntime } from "./task-runtime.js";
import type { TaskHost } from "./task-host.js";

export class PluginApprovals {
  constructor(
    private readonly host: Pick<TaskHost, "broadcast">,
    private readonly tasks: Pick<TaskRuntime, "approvals">
  ) {}

  bind() {
    pluginRuntime.mcpApprovalHandler = async (request) => {
      if (!request.taskId) return false;
      const decision = await this.tasks.approvals.requestApproval({
        taskId: request.taskId,
        riskLevel: request.riskLevel ?? (request.readOnly ? "medium" : "high"),
        actionType: "mcp.tool",
        readOnlyMcp: request.readOnly === true,
        summary: `MCP 工具请求：${request.serverName}/${request.toolName}`,
        payload: {
          filePath: `mcp://${request.serverName}/${request.toolName}`, args: request.args, pluginId: request.pluginId,
          nodeId: request.nodeId, toolCallId: request.toolCallId, round: request.round, attemptId: request.attemptId
        }
      }, request.abortSignal);
      return decision.approved;
    };
    pluginRuntime.mcpToolEventHandler = (event) => {
      this.host.broadcast({ type: "plugin.tool", ...event });
    };
    pluginRuntime.processes.approvalHandler = async (request) => {
      // 通用 capability 审批尚未携带 taskId/session 指纹；没有任务上下文时不得自动放行。
      // 已持久化的 plugin-version/session 授权由 CapabilityBroker 自行匹配，不会走到这里。
      if (!request.params?.taskId) return false;
      const decision = await this.tasks.approvals.requestApproval({
        taskId: String(request.params.taskId),
        riskLevel: request.permission === "computer.use" ? "high" : "medium",
        actionType: request.permission === "computer.use" ? "terminal.input" : "mcp.tool",
        requireHuman: request.permission === "computer.use",
        summary: `插件能力请求：${request.pluginId}/${request.permission}`,
        payload: { pluginId: request.pluginId, permission: request.permission, ...request.params }
      });
      return decision.approved;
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
