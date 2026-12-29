import { DEFAULT_GENERAL_EXPERT_ID } from "@myagent/protocol-sdk";
import { daemonDb } from "../db/sqlite.js";
import { expertRegistry } from "../experts/loader.js";
import { pluginRuntime } from "../plugin-runtime/manager.js";
import { engineSettings } from "../system/settings.js";
import { listRunnableBotMcpServers, listRunnableUserMcpServers } from "../system/bot-mcp.js";
import type { McpApprovalHandler } from "../mcp/types.js";

export function mcpBlocker() {
  const { sandbox, approval } = engineSettings.get();
  if (sandbox.mode === "read-only") return "read-only";
  if (approval.policy === "never") return "never";
  const network = sandbox.networkMode ?? (sandbox.allowNetwork ? "full" : "off");
  if (network !== "full" && sandbox.mode !== "full-access") return "offline";
}

export function mcpAccess(ids: (string | null | undefined)[]) {
  const roles = ids.filter((id): id is string => !!id && id !== DEFAULT_GENERAL_EXPERT_ID);
  const policy = expertRegistry.mcpPolicy(roles);
  const snapshot = JSON.stringify(policy);
  return { ...policy, current: () => JSON.stringify(expertRegistry.mcpPolicy(roles)) === snapshot };
}

export function mcpBlockerReason(block: ReturnType<typeof mcpBlocker>): string {
  return block === "never" ? "审批策略为「从不询问」，需要审批的 MCP 服务已禁用；用户需在设置的审批策略中改为「按风险」或「全部询问」。"
    : block === "read-only" ? "当前沙箱为只读模式，无法连接 MCP；用户需在设置中允许写入。"
    : block === "offline" ? "当前网络策略禁止 MCP 连接；用户需在设置中放行网络。"
    : "当前沙箱或本轮操作限制不允许调用 MCP。";
}

/** Only live trusted registrations in the stable project are discoverable.
 * Re-read the record even after discovery, including on approval completion. */
export function mcpSources(botId: string | undefined, projectPath: string | undefined, live: () => boolean) {
  const servers = () => {
    if (!live()) return [];
    const userServers = listRunnableUserMcpServers();
    if (!botId) return userServers;
    const bot = daemonDb.getBot(botId);
    if (!bot?.enabled) return [];
    const botServers = listRunnableBotMcpServers(bot);
    if (!userServers.length) return botServers;
    // Bot-specific configurations override global user MCP servers of the same name.
    const seen = new Set(botServers.map(item => item.name.toLowerCase()));
    return [...botServers, ...userServers.filter(item => !seen.has(item.name.toLowerCase()))];
  };
  const tools = () => live() ? pluginRuntime.registeredMcpTools(projectPath) : [];
  return { servers, shared: { manager: pluginRuntime.mcp, tools } };
}

export function mcpReview(request: Parameters<McpApprovalHandler>[0]) {
  const command = request.startProcess ? JSON.stringify(request.startProcess) : request.endpoint;
  const summary = request.startProcess ? "启动本机 MCP 进程 " + request.serverName
    : request.endpoint ? "连接 HTTP MCP 服务 " + request.serverName
    : "调用 MCP 工具 " + request.serverName + "/" + request.toolName;
  return { command, summary };
}
